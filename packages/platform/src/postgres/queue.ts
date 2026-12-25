import type { Sql } from "postgres";
import { conPlazo } from "@omni/shared";
import {
  backoffDelay,
  type EnqueueOptions, type JobContext, type JobHandler, type JobId,
  type JobQueue, type ProcessOptions, type Subscription,
} from "../ports/job-queue.port.js";
import { ensurePlatformSchema } from "./ddl.js";

interface Row {
  id: string; payload: unknown; partition_key: string | null;
  attempt: number; max_attempts: number; backoff_ms: number;
  /**
   * Puede llegar como `Date` o como cadena: los parseadores de tipo de
   * postgres.js dependen de cómo se haya configurado la conexión, y la API
   * comparte la suya con Drizzle. No se da por supuesto el tipo.
   */
  enqueued_at: Date | string | number;
}

function toMillis(v: Date | string | number): number {
  if (v instanceof Date) return v.getTime();
  const parsed = new Date(v).getTime();
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/** Canal de `NOTIFY` por el que se avisa de un trabajo nuevo; la carga es el nombre de la cola. */
const WAKE_CHANNEL = "omni.job";

export interface PostgresJobQueueOptions {
  /**
   * Duración del arrendamiento de un trabajo reclamado. Si el proceso muere, es
   * lo que tarda otro en recogerlo; mientras el trabajo corre, se renueva.
   */
  readonly leaseSeconds?: number;
  /**
   * Lo más que puede durar. Uno que tarda más es que se ha quedado colgado: se
   * da por fallido, y deja libres su partición y su sitio. Sin soltar el sitio,
   * cuatro descargas esperando a un teléfono que no contestaba pararon todas.
   */
  readonly maxRunSeconds?: number;
  /** Primera espera tras encontrar la cola vacía. Se duplica en cada vuelta sin trabajo. */
  readonly idleMinMs?: number;
  /**
   * Tope de la espera sin trabajo cuando NO se puede escuchar `NOTIFY`. Es la
   * red de seguridad: sin avisos, ningún trabajo tarda más que esto.
   */
  readonly idleMaxMs?: number;
  /**
   * Tope de la espera mientras el `LISTEN` está vivo. Ahí el sondeo solo cubre
   * un aviso perdido, así que puede ser mucho más largo.
   */
  readonly idleListeningMs?: number;
  /**
   * Avisar entre procesos con `LISTEN`/`NOTIFY`. Ocupa una conexión dedicada
   * por proceso (la de `listen` de postgres.js), no una por cola.
   */
  readonly notifications?: boolean;
}

/** Un consumidor despierta ya (`0`) o dentro de `delayMs`, lo que llegue antes. */
type Waker = (delayMs: number) => void;

/**
 * Cola sobre Postgres. Es lo que permite el perfil "sin más dependencias":
 * ni Redis ni broker, solo la base de datos que ya hace falta.
 *
 * El reclamo usa `FOR UPDATE SKIP LOCKED`, que es la forma correcta de que N
 * trabajadores compitan sin bloquearse ni repartirse el mismo trabajo.
 *
 * Cuándo se reclama:
 *
 * - Con trabajo, sin pausa: se reclama hasta llenar `concurrency` y cada
 *   trabajo que termina vuelve a reclamar.
 * - Sin trabajo, la espera crece de `idleMinMs` a su tope duplicándose. Antes
 *   era un `setInterval` de 20 ms por cola: con Omni ocioso, cien o doscientas
 *   consultas por segundo contra `omni_job` y un tercio de núcleo en la API y
 *   otro tanto en Postgres, sin hacer nada.
 * - Encolar despierta: en el mismo proceso, directamente; entre procesos
 *   (API y worker separados), con `NOTIFY`. Por eso, mientras se escucha, el
 *   tope es largo (`idleListeningMs`). Si el `LISTEN` se cae baja a
 *   `idleMaxMs`, y el trabajo se recoge igual, solo que más tarde.
 * - Antes de una espera larga se mira a qué hora vence el próximo trabajo
 *   diferido, para no recoger tarde un reintento de antes de reiniciar.
 *
 * Un trabajo hecho se BORRA. Antes se quedaba marcado, con su carga entera: en
 * un mes eran dieciséis mil filas y 45 MB que nadie volvía a leer, y que cada
 * reclamo tenía que esquivar. Solo se quedan los que agotan sus intentos, con
 * su error, hasta que los purga el mantenimiento (`limpiarPlataforma`).
 */
export class PostgresJobQueue implements JobQueue {
  readonly #sql: Sql;
  readonly #leaseSeconds: number;
  readonly #maxRunSeconds: number;
  readonly #idleMinMs: number;
  readonly #idleMaxMs: number;
  readonly #idleListeningMs: number;
  readonly #notifications: boolean;
  /** Consumidores vivos de cada cola en este proceso. */
  readonly #wakers = new Map<string, Set<Waker>>();
  /** Cierre de cada suscripción viva, para que `close()` no deje temporizadores. */
  readonly #halts = new Set<() => void>();
  #ready: Promise<void> | null = null;
  #listener: Promise<{ unlisten(): Promise<void> } | null> | null = null;
  /** Una consulta de reclamo falló: al volver la base se rehace el `LISTEN`. */
  #dbTrouble = false;
  /** El `LISTEN` está puesto: lo que encole otro proceso nos va a avisar. */
  #listening = false;
  #closed = false;

  constructor(sql: Sql, opts: PostgresJobQueueOptions = {}) {
    this.#sql = sql;
    this.#leaseSeconds = opts.leaseSeconds ?? 60;
    this.#maxRunSeconds = opts.maxRunSeconds ?? 600;
    this.#idleMinMs = Math.max(1, opts.idleMinMs ?? 20);
    this.#idleMaxMs = Math.max(this.#idleMinMs, opts.idleMaxMs ?? 1000);
    this.#idleListeningMs = Math.max(this.#idleMaxMs, opts.idleListeningMs ?? 15_000);
    this.#notifications = opts.notifications ?? true;
  }

  #ensure(): Promise<void> {
    // Un fallo pasajero no se queda guardado: sin esto, una vez rechazada, la
    // cola no volvía a encolar nada hasta reiniciar el proceso.
    this.#ready ??= ensurePlatformSchema(this.#sql).catch((err: unknown) => {
      this.#ready = null;
      throw err;
    });
    return this.#ready;
  }

  /** Despierta a los consumidores de `queue` en este proceso. */
  #wake(queue: string, delayMs = 0): void {
    for (const w of this.#wakers.get(queue) ?? []) w(delayMs);
  }

  #wakeAll(): void {
    for (const ws of this.#wakers.values()) for (const w of ws) w(0);
  }

  /**
   * Arranca (o rehace) el `LISTEN`. Nunca rechaza: si no se puede escuchar, la
   * cola sigue funcionando por sondeo y se reintenta cuando la base responda.
   *
   * postgres.js ya reconecta solo la conexión de `listen` y vuelve a llamar a
   * `onlisten`; aquí se despierta a todos en ese momento, porque mientras no
   * se escuchaba se pudo perder algún aviso.
   */
  #listen(): void {
    if (!this.#notifications || this.#closed) return;
    const previous = this.#listener;
    this.#listening = false;
    this.#listener = (async () => {
      const old = await previous;
      await old?.unlisten().catch(() => {});
      try {
        const l = await this.#sql.listen(WAKE_CHANNEL, (queue) => this.#wake(queue), () => this.#wakeAll());
        if (this.#closed) { await l.unlisten().catch(() => {}); return null; }
        this.#listening = true;
        return l;
      } catch {
        this.#dbTrouble = true;
        return null;
      }
    })();
  }

  /** Tras un reclamo que fue bien: si el `LISTEN` está caído o es sospechoso, se rehace. */
  #keepListening(): void {
    if (!this.#dbTrouble) return;
    this.#dbTrouble = false;
    this.#listen();
  }

  async enqueue<T>(queue: string, payload: T, opts: EnqueueOptions = {}): Promise<JobId> {
    await this.#ensure();
    const id = `job-${crypto.randomUUID()}`;
    // Igual que en el KV: se manda un desplazamiento en milisegundos y la suma
    // la hace Postgres, para que todos los nodos compartan un solo reloj.
    const delayMs = Math.max(0, (opts.runAt ?? Date.now()) - Date.now());

    /*
     * El payload viaja como TEXTO y Postgres lo convierte a jsonb.
     *
     * Pasar el objeto y dejar que el cliente infiera el tipo funcionaba solo a
     * veces: postgres.js deduce el tipo de la descripción de la sentencia
     * preparada, y cuando esa descripción no está disponible manda el objeto en
     * crudo y revienta. Serializar a cadena SIN el cast tampoco vale: entonces
     * el cliente la codifica otra vez y el trabajador recibe una cadena en vez
     * de su objeto. Con el parámetro declarado texto no hay inferencia que
     * pueda fallar ni doble codificación.
     */
    /*
     * Se avisa EN LA MISMA sentencia en que se guarda: una transacción y no
     * dos. Un trabajo diferido no avisa a otros procesos (despertarían para no
     * encontrar nada): lo recogen a su hora, que miran antes de dormirse.
     */
    const avisar = this.#notifications && delayMs === 0;
    const rows = await this.#sql<{ id: string }[]>`
      WITH nuevo AS (
        INSERT INTO omni_job (id, queue, payload, partition_key, max_attempts, backoff_ms, run_at, idempotency_key)
        VALUES (${id}, ${queue}, ${JSON.stringify(payload)}::text::jsonb, ${opts.partitionKey ?? null},
                ${opts.maxAttempts ?? 5}, ${opts.backoffMs ?? 1000},
                now() + ${delayMs}::bigint * interval '1 millisecond', ${opts.idempotencyKey ?? null})
        ON CONFLICT DO NOTHING
        RETURNING id
      )
      SELECT id, CASE WHEN ${avisar}::boolean THEN pg_notify(${WAKE_CHANNEL}, ${queue}) END FROM nuevo`;

    if (rows.length > 0) {
      // En este proceso se despierta directamente, y a su hora si es diferido.
      this.#wake(queue, delayMs);
      return rows[0]!.id;
    }

    // El índice único rechazó el insert: ya hay un trabajo vivo con esa clave.
    const existing = await this.#sql<{ id: string }[]>`
      SELECT id FROM omni_job
      WHERE queue = ${queue} AND idempotency_key = ${opts.idempotencyKey ?? null} AND NOT done
      LIMIT 1`;
    if (existing.length > 0) return existing[0]!.id;
    throw new Error("no se pudo encolar el trabajo");
  }

  process<T>(queue: string, handler: JobHandler<T>, opts: ProcessOptions = {}): Subscription {
    const concurrency = opts.concurrency ?? 4;
    let stopped = false;
    let running = 0;
    let idleMs = this.#idleMinMs;
    let timer: NodeJS.Timeout | null = null;
    let timerDue = 0;
    let ticking: Promise<void> | null = null;
    /** Llegó un despertar mientras se reclamaba: hay que volver a mirar. */
    let again = false;
    /**
     * Hora del despertar diferido más próximo (reintento o `runAt` encolado en
     * este proceso). Un despertar inmediato no debe borrarlo.
     */
    let deferredDue = Number.POSITIVE_INFINITY;

    const clearTimer = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
    };

    /** Programa la próxima vuelta; si ya hay una antes, gana la más temprana. */
    const schedule = (delayMs: number): void => {
      if (stopped || this.#closed) return;
      const due = Date.now() + delayMs;
      if (timer && timerDue <= due) return;
      clearTimer();
      timerDue = due;
      timer = setTimeout(() => { timer = null; void tick(); }, delayMs);
    };

    const wake: Waker = (delayMs) => {
      if (stopped || this.#closed) return;
      // Un despertar diferido más allá del tope no aporta: el sondeo llega antes.
      if (delayMs > this.#tope()) return;
      if (delayMs > 0) {
        const ahora = Date.now();
        // Uno ya vencido no cuenta: ganaba al nuevo por ser antes, se daba por
        // atendido en la vuelta siguiente y el nuevo se olvidaba.
        const vigente = deferredDue > ahora ? deferredDue : Number.POSITIVE_INFINITY;
        deferredDue = Math.min(vigente, ahora + delayMs);
      }
      if (delayMs <= 0 && ticking) { again = true; return; }
      schedule(Math.max(0, delayMs));
    };

    const claimLoop = async (): Promise<void> => {
      let claimedAny = false;
      let failed = false;
      try {
        await this.#ensure();
        while (!stopped && !this.#closed && running < concurrency) {
          const row = await this.#claim(queue).catch(() => { failed = true; return null; });
          if (!row) break;
          claimedAny = true;
          running++;
          /*
           * Sin nadie que espere esta promesa, un rechazo suyo tumba el
           * proceso. `#run` captura lo que lance el trabajo, pero no lo que
           * falle al APUNTAR el resultado —la base caída o cerrándose—. Ese
           * trabajo no se pierde: su arrendamiento vence y se vuelve a reclamar.
           *
           * Al terminar, se vuelve a reclamar enseguida: puede haber más
           * trabajo, o el siguiente de la misma partición acaba de quedar libre.
           * Si salió a reintentar, se despierta a la hora del reintento.
           */
          void this.#run(row, handler as JobHandler<unknown>, opts)
            .then((retryInMs) => { if (retryInMs !== null) wake(retryInMs); })
            .catch(() => {})
            .finally(() => { running--; wake(0); });
        }
      } catch {
        failed = true; // el esquema no está listo: se reintenta tras la espera
      }

      if (failed) this.#dbTrouble = true;
      else this.#keepListening();

      if (stopped || this.#closed) return;
      if (again) { again = false; schedule(0); return; }
      // Lleno: no hace falta temporizador, cada trabajo que termina despierta.
      if (running >= concurrency) return;
      if (claimedAny) idleMs = this.#idleMinMs;
      let wait = Math.min(idleMs, this.#tope());
      const untilDeferred = deferredDue - Date.now();
      if (untilDeferred > 0) {
        wait = Math.min(wait, untilDeferred);
      } else if (deferredDue !== Number.POSITIVE_INFINITY) {
        /*
         * Su hora ha pasado. Si no se ha cogido nada es que se ha mirado una
         * pizca antes de tiempo —el reloj de Node y el de Postgres no van al
         * milisegundo—: se vuelve a mirar enseguida, y no tras otra espera
         * larga, que es lo que retrasaba un reintento de cada tres.
         */
        deferredDue = Number.POSITIVE_INFINITY;
        if (!claimedAny) wait = idleMs = this.#idleMinMs;
      }
      if (wait > this.#idleMaxMs) {
        const proximo = await this.#proximo(queue).catch(() => null);
        // Vencido y sin poder cogerlo: espera a otro de su partición. Si ese es
        // nuestro, al terminar nos despierta; si es de otro proceso, no.
        if (proximo !== null) wait = Math.min(wait, proximo > 0 ? proximo : this.#idleMaxMs);
        // Mientras se preguntaba pudo llegar trabajo.
        if (again) { again = false; schedule(0); return; }
      }
      schedule(wait);
      idleMs = Math.min(idleMs * 2, this.#idleListeningMs);
    };

    const tick = (): Promise<void> => {
      if (stopped || this.#closed) return Promise.resolve();
      if (ticking) { again = true; return ticking; }
      clearTimer();
      ticking = claimLoop().finally(() => { ticking = null; });
      return ticking;
    };

    const halt = (): void => {
      stopped = true;
      clearTimer();
      this.#wakers.get(queue)?.delete(wake);
      if (this.#wakers.get(queue)?.size === 0) this.#wakers.delete(queue);
      this.#halts.delete(halt);
    };

    let ws = this.#wakers.get(queue);
    if (!ws) this.#wakers.set(queue, (ws = new Set()));
    ws.add(wake);
    this.#halts.add(halt);
    if (this.#listener === null) this.#listen();
    void tick();

    return {
      stop: async () => {
        halt();
        // Un reclamo en vuelo puede traer un trabajo: se espera a que arranque
        // y a que termine, como antes.
        await ticking?.catch(() => {});
        while (running > 0) await new Promise((r) => setTimeout(r, 10));
      },
    };
  }

  /** Lo más que se duerme sin mirar: mucho si nos avisan, poco si no. */
  #tope(): number {
    return this.#listening && !this.#dbTrouble ? this.#idleListeningMs : this.#idleMaxMs;
  }

  /** En cuántos ms vence el próximo trabajo diferido de la cola, o `null` si no hay. */
  async #proximo(queue: string): Promise<number | null> {
    const rows = await this.#sql<{ ms: number | null }[]>`
      SELECT (extract(epoch FROM min(greatest(run_at, coalesce(claimed_until, run_at))) - now()) * 1000)::float8 AS ms
      FROM omni_job WHERE queue = ${queue} AND NOT done`;
    return rows[0]?.ms ?? null;
  }

  /**
   * Reclama un trabajo. Las dos condiciones sobre `partition_key` son las que
   * dan orden dentro de una partición: no se toca una partición que ya tiene
   * algo en vuelo, y dentro de ella solo se coge el más antiguo.
   *
   * La partición es de CADA cola. Sin comparar la cola, los envíos, las
   * descargas y las fotos de perfil de una línea —que comparten clave— iban
   * todos en la misma fila: un mensaje recién escrito esperaba a que bajaran
   * las fotos que hubiera delante.
   */
  async #claim(queue: string): Promise<Row | null> {
    const rows = await this.#sql<Row[]>`
      UPDATE omni_job SET
        claimed_until = now() + ${this.#leaseSeconds} * interval '1 second',
        attempt = attempt + 1
      WHERE id = (
        SELECT j.id FROM omni_job j
        WHERE j.queue = ${queue}
          AND NOT j.done
          AND j.run_at <= now()
          AND (j.claimed_until IS NULL OR j.claimed_until < now())
          AND (
            j.partition_key IS NULL
            OR NOT EXISTS (
              SELECT 1 FROM omni_job b
              WHERE b.queue = j.queue AND b.partition_key = j.partition_key AND NOT b.done
                AND b.claimed_until IS NOT NULL AND b.claimed_until >= now()
            )
          )
          AND (
            j.partition_key IS NULL
            OR j.seq = (
              SELECT MIN(o.seq) FROM omni_job o
              WHERE o.queue = j.queue AND o.partition_key = j.partition_key
                AND NOT o.done AND o.run_at <= now()
            )
          )
        ORDER BY j.run_at, j.seq
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      RETURNING id, payload, partition_key, attempt, max_attempts, backoff_ms, enqueued_at`;
    return rows[0] ?? null;
  }

  /** Ejecuta un trabajo. Devuelve en cuántos ms toca reintentarlo, o `null` si no se reintenta. */
  async #run(row: Row, handler: JobHandler<unknown>, opts: ProcessOptions): Promise<number | null> {
    /*
     * TODO lo que pueda lanzar va DENTRO del try.
     *
     * Con la construcción del contexto fuera, un fallo ahí dejaba el trabajo
     * reclamado para siempre: sin ejecutarse, sin error anotado y sin volver a
     * la cola cuando venciera el arrendamiento. Los trabajos se filtraban de uno
     * en uno y en silencio, que es la peor forma de perderlos.
     */
    let ctx: JobContext = { id: row.id, attempt: row.attempt, maxAttempts: row.max_attempts, enqueuedAt: 0 };
    /*
     * Subir un vídeo grande tarda más que un arrendamiento. Sin renovarlo, a
     * los sesenta segundos lo cogía otro consumidor y empezaba a subirlo TAMBIÉN,
     * con lo que los dos iban más lentos, y a los otros sesenta un tercero.
     */
    const renovar = setInterval(() => {
      // Solo si sigue siendo NUESTRO: una renovación que se cruzara con el final
      // de este intento volvería a arrendar un trabajo que ya espera el siguiente.
      void this.#sql`
        UPDATE omni_job SET claimed_until = now() + ${this.#leaseSeconds} * interval '1 second'
        WHERE id = ${row.id} AND attempt = ${row.attempt} AND claimed_until IS NOT NULL`.catch(() => {});
    }, this.#leaseSeconds * 500);
    renovar.unref();
    try {
      ctx = { ...ctx, enqueuedAt: toMillis(row.enqueued_at) };
      await conPlazo(handler(row.payload, ctx), this.#maxRunSeconds * 1000,
        `no terminó en ${this.#maxRunSeconds} segundos`);
      await this.#sql`DELETE FROM omni_job WHERE id = ${row.id}`;
      return null;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (row.attempt >= row.max_attempts) {
        await this.#sql`
          UPDATE omni_job SET done = true, claimed_until = NULL, last_error = ${error.message}
          WHERE id = ${row.id} AND attempt = ${row.attempt}`;
        await opts.onDead?.(row.payload, ctx, error);
        return null;
      } else {
        const delayMs = backoffDelay(row.attempt, row.backoff_ms);
        await this.#sql`
          UPDATE omni_job SET
            run_at = now() + ${delayMs}::bigint * interval '1 millisecond',
            claimed_until = NULL, last_error = ${error.message}
          WHERE id = ${row.id} AND attempt = ${row.attempt}`;
        return delayMs;
      }
    } finally {
      clearInterval(renovar);
    }
  }

  async depth(queue: string): Promise<number> {
    await this.#ensure();
    const rows = await this.#sql<{ n: string }[]>`
      SELECT count(*)::text AS n FROM omni_job WHERE queue = ${queue} AND NOT done`;
    return Number(rows[0]?.n ?? 0);
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const halt of [...this.#halts]) halt();
    const listener = this.#listener;
    this.#listener = null;
    const l = await listener?.catch(() => null);
    await l?.unlisten().catch(() => {});
  }
}
