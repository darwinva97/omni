import type { Sql } from "postgres";
import type { Bus } from "../ports/bus.port.js";
import { MemoryBus } from "../memory/bus.js";

/** Lo que viaja por `NOTIFY`: la carga entera, o un trozo de ella. */
type Sobre =
  | { readonly o: string; readonly p: unknown }
  | { readonly o: string; readonly t: string; readonly i: number; readonly n: number; readonly d: string };

/**
 * Bus sobre `LISTEN`/`NOTIFY` de Postgres. Abanica eventos entre procesos sin
 * Redis, que es lo que hace viable el perfil de coste cero.
 *
 * Dentro de ESTE proceso no pasa por la base: se entrega en el acto, y lo que
 * vuelve por `LISTEN` con nuestra propia firma se ignora.
 *
 * `NOTIFY` no admite más de 8000 bytes. Antes una carga mayor lanzaba un
 * error, y quien publicaba lo tragaba: una foto con miniatura o un mensaje
 * largo se guardaban y nunca llegaban al panel en vivo. En los datos reales
 * era el 18 % de las fotos y el 27 % de los vídeos recibidos. Ahora se parte en
 * trozos, en una sola transacción, y quien escucha los junta.
 */
export class PostgresBus implements Bus {
  static readonly MAX_PAYLOAD_BYTES = 7900;
  /** Bytes crudos por trozo: en base64 y con su cabecera caben en el límite. */
  static readonly BYTES_POR_TROZO = 5700;
  /** Cuánto se espera a los trozos que falten antes de darlos por perdidos. */
  static readonly ESPERA_TROZOS_MS = 30_000;

  readonly #sql: Sql;
  readonly #local = new MemoryBus();
  /** Firma de este proceso, para no entregar dos veces lo que publicó él. */
  readonly #origen = crypto.randomUUID();
  readonly #unlisten = new Set<() => Promise<void>>();
  readonly #aMedias = new Map<string, { trozos: string[]; faltan: number; reloj: NodeJS.Timeout }>();

  constructor(sql: Sql) { this.#sql = sql; }

  #channel(topic: string): string {
    // Los identificadores de canal de Postgres no admiten cualquier carácter.
    return `omni_${topic.replace(/[^a-zA-Z0-9_]/g, "_")}`;
  }

  async publish<T>(topic: string, payload: T): Promise<void> {
    await this.#local.publish(topic, payload);

    const canal = this.#channel(topic);
    const entero = JSON.stringify({ o: this.#origen, p: payload } satisfies Sobre);
    if (Buffer.byteLength(entero, "utf8") <= PostgresBus.MAX_PAYLOAD_BYTES) {
      await this.#sql.notify(canal, entero);
      return;
    }

    const bytes = Buffer.from(JSON.stringify(payload), "utf8");
    const t = crypto.randomUUID();
    const n = Math.ceil(bytes.length / PostgresBus.BYTES_POR_TROZO);
    const trozos = Array.from({ length: n }, (_, i) => JSON.stringify({
      o: this.#origen, t, i, n,
      d: bytes.subarray(i * PostgresBus.BYTES_POR_TROZO, (i + 1) * PostgresBus.BYTES_POR_TROZO)
        .toString("base64"),
    } satisfies Sobre));
    // En una sola sentencia: salen todos o ninguno, y cuestan una transacción.
    await this.#sql`SELECT pg_notify(${canal}, d) FROM unnest(${trozos}::text[]) AS d`;
  }

  /** Junta un trozo con los suyos. Devuelve la carga cuando están todos. */
  #juntar(s: Extract<Sobre, { t: string }>): { carga: unknown } | null {
    let grupo = this.#aMedias.get(s.t);
    if (!grupo) {
      const reloj = setTimeout(() => this.#aMedias.delete(s.t), PostgresBus.ESPERA_TROZOS_MS);
      reloj.unref?.();
      grupo = { trozos: [], faltan: s.n, reloj };
      this.#aMedias.set(s.t, grupo);
    }
    if (grupo.trozos[s.i] === undefined) {
      grupo.trozos[s.i] = s.d;
      grupo.faltan--;
    }
    if (grupo.faltan > 0) return null;
    clearTimeout(grupo.reloj);
    this.#aMedias.delete(s.t);
    const bytes = Buffer.concat(grupo.trozos.map((d) => Buffer.from(d, "base64")));
    return { carga: JSON.parse(bytes.toString("utf8")) };
  }

  async subscribe<T>(topic: string, handler: (p: T) => void | Promise<void>): Promise<() => Promise<void>> {
    const offLocal = await this.#local.subscribe(topic, handler);
    const listener = await this.#sql.listen(this.#channel(topic), (raw) => {
      /*
       * Ni una carga corrupta ni un manejador que falle pueden tumbar la
       * suscripción. El `try` de antes no veía el rechazo de un manejador
       * asíncrono, y un rechazo sin nadie que lo espere tumba el proceso.
       */
      void Promise.resolve()
        .then(() => {
          const sobre = JSON.parse(raw) as Sobre;
          if (sobre.o === this.#origen) return;
          if (!("t" in sobre)) return handler(sobre.p as T);
          const listo = this.#juntar(sobre);
          return listo ? handler(listo.carga as T) : undefined;
        })
        .catch(() => {});
    });
    const off = async (): Promise<void> => { await listener.unlisten(); };
    this.#unlisten.add(off);
    return async () => {
      this.#unlisten.delete(off);
      await offLocal();
      await off();
    };
  }

  async close(): Promise<void> {
    for (const g of this.#aMedias.values()) clearTimeout(g.reloj);
    this.#aMedias.clear();
    await this.#local.close();
    await Promise.all([...this.#unlisten].map((off) => off().catch(() => {})));
    this.#unlisten.clear();
  }
}
