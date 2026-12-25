import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Sql } from "postgres";
import { runJobQueueContract, runKvContract } from "../contract/queue-suite.js";
import { hasTestDatabase, testSql, truncatePlatform } from "../testing.js";
import { ensurePlatformSchema, limpiarPlataforma } from "./ddl.js";
import { PostgresJobQueue } from "./queue.js";
import { PostgresKv } from "./kv.js";
import { PostgresBus } from "./bus.js";

const run = hasTestDatabase ? describe : describe.skip;
let sql: Sql;

beforeAll(async () => {
  if (!hasTestDatabase) return;
  sql = testSql();
  await ensurePlatformSchema(sql);
  await truncatePlatform(sql);
});
afterAll(async () => { await sql?.end({ timeout: 5 }); });

// Exactamente la misma batería que corre contra memoria. Si divergen, se ve aquí.
if (hasTestDatabase) {
  runJobQueueContract("postgres", async () => {
    await truncatePlatform(sql);
    return new PostgresJobQueue(sql);
  });
  runKvContract("postgres", async () => {
    await truncatePlatform(sql);
    return new PostgresKv(sql);
  });
}

run("bus de Postgres (LISTEN/NOTIFY)", () => {
  it("entrega a los suscriptores del tema", async () => {
    const own = testSql();
    const bus = new PostgresBus(own);
    const got: unknown[] = [];
    const off = await bus.subscribe("t_demo", (p) => void got.push(p));
    await new Promise((r) => setTimeout(r, 150));
    await bus.publish("t_demo", { hola: "mundo" });
    await new Promise((r) => setTimeout(r, 500));
    await off();
    await bus.close();
    await own.end({ timeout: 5 });
    expect(got).toEqual([{ hola: "mundo" }]);
  });

  it("dentro del mismo proceso entrega una sola vez y sin esperar a la base", async () => {
    const own = testSql();
    const bus = new PostgresBus(own);
    const got: unknown[] = [];
    const off = await bus.subscribe("t_local", (p) => void got.push(p));
    await bus.publish("t_local", { n: 1 });
    // Ya está aquí: no ha hecho falta el viaje de ida y vuelta.
    expect(got).toEqual([{ n: 1 }]);
    // Y lo que vuelve por LISTEN con nuestra firma no se entrega otra vez.
    await new Promise((r) => setTimeout(r, 400));
    expect(got).toHaveLength(1);
    await off();
    await bus.close();
    await own.end({ timeout: 5 });
  });

  it("una carga mayor que el límite de NOTIFY llega entera a otro proceso", async () => {
    /*
     * Una foto con miniatura pasa de los 8000 bytes. Antes `publish` lanzaba,
     * quien publicaba se tragaba el error y el mensaje no salía nunca en vivo.
     * Dos conexiones distintas: lo mismo que dos procesos.
     */
    const sqlA = testSql();
    const sqlB = testSql();
    const emisor = new PostgresBus(sqlA);
    const receptor = new PostgresBus(sqlB);
    const got: { x: string; n: number }[] = [];
    await receptor.subscribe<{ x: string; n: number }>("t_grande", (p) => void got.push(p));
    await new Promise((r) => setTimeout(r, 150));

    // Con acentos, emojis y comillas: lo que se rompe al partir por el medio.
    const grande = "áé\"\\🙂".repeat(6000);
    await emisor.publish("t_grande", { x: grande, n: 1 });
    await emisor.publish("t_grande", { x: "corta", n: 2 });
    const limite = Date.now() + 5000;
    while (got.length < 2 && Date.now() < limite) await new Promise((r) => setTimeout(r, 25));

    expect(got.map((g) => g.n).sort()).toEqual([1, 2]);
    expect(got.find((g) => g.n === 1)!.x === grande).toBe(true);
    await emisor.close();
    await receptor.close();
    await sqlA.end({ timeout: 5 });
    await sqlB.end({ timeout: 5 });
  });
});

run("lo que ya no sirve no se queda en la base", () => {
  it("un trabajo hecho se borra; uno que agotó sus intentos se guarda con su error", async () => {
    const own = testSql();
    const cola = new PostgresJobQueue(own);
    let hechos = 0;
    const sub = cola.process<{ mal?: boolean }>("q_limpia", async (p) => {
      if (p.mal) throw new Error("no hay manera");
      hechos++;
    });
    await cola.enqueue("q_limpia", {});
    await cola.enqueue("q_limpia", { mal: true }, { maxAttempts: 1 });
    const filas = async () => own<{ done: boolean; last_error: string | null }[]>`
      SELECT done, last_error FROM omni_job WHERE queue = 'q_limpia'`;
    const limite = Date.now() + 5000;
    while (Date.now() < limite && !(hechos === 1 && (await filas()).every((f) => f.done))) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await sub.stop();
    expect(await filas()).toEqual([{ done: true, last_error: "no hay manera" }]);

    // El mantenimiento conserva los muertos recientes y tira los viejos.
    await limpiarPlataforma(own, { diasDeMuertos: 30 });
    expect(await filas()).toHaveLength(1);
    await own`UPDATE omni_job SET run_at = now() - interval '31 days' WHERE queue = 'q_limpia'`;
    await limpiarPlataforma(own, { diasDeMuertos: 30 });
    expect(await filas()).toHaveLength(0);
    await cola.close();
    await own.end({ timeout: 5 });
  });

  it("las claves caducadas del KV se borran y las vivas no", async () => {
    const own = testSql();
    const kv = new PostgresKv(own);
    await kv.set("limpia:viva", "1", 60);
    await kv.set("limpia:siempre", "1");
    await kv.set("limpia:vieja", "1", 60);
    await own`UPDATE omni_kv SET expires_at = now() - interval '1 second' WHERE key = 'limpia:vieja'`;
    await limpiarPlataforma(own);
    const quedan = await own<{ key: string }[]>`SELECT key FROM omni_kv WHERE key LIKE 'limpia:%' ORDER BY key`;
    expect(quedan.map((q) => q.key)).toEqual(["limpia:siempre", "limpia:viva"]);
    await own.end({ timeout: 5 });
  });
});

run("un trabajo más largo que su arrendamiento", () => {
  it("no lo empieza otro proceso mientras sigue en marcha", async () => {
    /*
     * Un vídeo grande. Se cogía por segunda vez a los sesenta segundos y salía
     * repetido, o los dos se quitaban la línea de subida el uno al otro.
     * Dos conexiones distintas: lo mismo que dos procesos.
     */
    const sqlA = testSql();
    const sqlB = testSql();
    const colas = [sqlA, sqlB].map((s) => new PostgresJobQueue(s, { leaseSeconds: 1, idleListeningMs: 1000 }));
    let empezados = 0;
    let acabados = 0;
    const subs = colas.map((c) => c.process("q_larga", async () => {
      empezados++;
      await new Promise((r) => setTimeout(r, 3000));
      acabados++;
    }));
    await colas[0]!.enqueue("q_larga", {}, { partitionKey: "linea" });
    const limite = Date.now() + 8000;
    while (acabados === 0 && Date.now() < limite) await new Promise((r) => setTimeout(r, 25));
    expect({ empezados, acabados }).toEqual({ empezados: 1, acabados: 1 });
    await Promise.all(subs.map((s) => s.stop()));
    expect(await colas[0]!.depth("q_larga")).toBe(0);
    for (const c of colas) await c.close();
    await sqlA.end({ timeout: 5 });
    await sqlB.end({ timeout: 5 });
  }, 15_000);

  it("si se queda colgado, suelta su sitio y su partición: sale lo siguiente, y él se reintenta", async () => {
    // Cuatro descargas esperando a un teléfono que no contestaba pararon todas las demás.
    const own = testSql();
    const cola = new PostgresJobQueue(own, { leaseSeconds: 1, maxRunSeconds: 1, idleListeningMs: 1000 });
    const intentos: string[] = [];
    const sub = cola.process<{ id: string }>("q_colgada", async ({ id }, ctx) => {
      intentos.push(`${id} ${ctx.attempt}`);
      if (id === "colgado" && ctx.attempt === 1) await new Promise(() => {});
    }, { concurrency: 1 });
    await cola.enqueue("q_colgada", { id: "colgado" }, { partitionKey: "linea", backoffMs: 300 });
    await cola.enqueue("q_colgada", { id: "siguiente" }, { partitionKey: "linea" });
    const limite = Date.now() + 8000;
    while (intentos.length < 3 && Date.now() < limite) await new Promise((r) => setTimeout(r, 25));
    expect(intentos).toEqual(["colgado 1", "siguiente 1", "colgado 2"]);
    // Y parar no se queda esperándolo.
    await sub.stop();
    expect(await cola.depth("q_colgada")).toBe(0);
    await cola.close();
    await own.end({ timeout: 5 });
  }, 15_000);
});

run("cola de Postgres con la base cerrándose", () => {
  it("un trabajo que falla mientras se cierra la conexión no deja un rechazo suelto", async () => {
    /*
     * Lo que tumbaba CI de vez en cuando —y en producción tumbaría el
     * proceso—: el trabajo falla, `#run` intenta apuntar el fallo y la
     * conexión ya se está cerrando. Ese UPDATE rechazaba sin que nadie lo
     * esperara.
     */
    const own = testSql();
    const cola = new PostgresJobQueue(own);
    const sueltos: unknown[] = [];
    const anotar = (e: unknown): void => { sueltos.push(e); };
    process.on("unhandledRejection", anotar);
    try {
      let empezo!: () => void;
      const enMarcha = new Promise<void>((r) => { empezo = r; });
      await cola.enqueue("q_cierre", { n: 1 });
      cola.process("q_cierre", async () => {
        empezo();
        // Falla DESPUÉS de que la conexión empiece a cerrarse.
        await new Promise((r) => setTimeout(r, 100));
        throw new Error("falla a propósito");
      });
      await enMarcha;
      await own.end({ timeout: 1 });
      await new Promise((r) => setTimeout(r, 400));
      expect(sueltos).toEqual([]);
    } finally {
      process.off("unhandledRejection", anotar);
    }
  });
});
