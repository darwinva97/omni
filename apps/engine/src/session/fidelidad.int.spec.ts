import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { parseAddress, type EventEnvelope } from "@omni/shared";
import {
  aComoSeGuarda, BaileysDriver, createFakeSocket, TelefonoFalso, type FakeSocketControl,
} from "@omni/channels";
import { MemoryBus, MemoryJobQueue, MemoryKv } from "@omni/platform";
import { WebhookDispatcher } from "@omni/core";
import {
  authKeyTable, authStateTable, chatTable, createDatabase, encuestasDe, groupInfoTable, identityMapTable, lineTable,
  messageTable, migrate, orgTable, pollVoteTable, reaccionesDe, reactionTable, type DbHandle,
} from "@omni/db";
import { LocalStorage } from "@omni/storage";
import { SecretBox } from "../crypto/secret-box.js";
import { EngineRuntime } from "./runtime.js";

/*
 * Que lo que se ve aquí sea lo que se ve en WhatsApp.
 *
 * El driver de verdad con un socket falso debajo, el motor de verdad y Postgres
 * de verdad. Los mensajes los arma un teléfono falso con el cifrado de
 * WhatsApp, escritos desde SU lado: es donde estaban los fallos, y con mensajes
 * hechos a mano desde el nuestro no se veían.
 *
 * Casi todas comprueban lo mismo tres veces: lo que se publica en vivo, lo que
 * se lee al recargar, y que son iguales.
 */

const URL = process.env["OMNI_TEST_DATABASE_URL"];
const run = URL ? describe : describe.skip;

const ORG = "org-fiel";
const LINE = "line-fiel";
const YO = { id: "51999888777:4@s.whatsapp.net", lid: "300000000000009:4@lid", name: "Línea" };
const MI_PN = "51999888777@s.whatsapp.net";
const MI_LID = "300000000000009@lid";
const GRUPO = "120363405888628569@g.us";
const T0 = Date.parse("2026-12-10T10:00:00Z");

const ana = new TelefonoFalso("200000000000001@lid", "51900111222@s.whatsapp.net", "Ana");
const luis = new TelefonoFalso("200000000000002@lid", "51911222333@s.whatsapp.net", "Luis");
const eva = new TelefonoFalso("200000000000003@lid", "51922333444@s.whatsapp.net", "Eva");
/** Nuestro propio teléfono: lo que se hace en él llega como `fromMe`. */
const miMovil = new TelefonoFalso(MI_LID, MI_PN, "Línea");

let h: DbHandle;
let fake: FakeSocketControl;
let driver: BaileysDriver;
let runtime: EngineRuntime;
let queue: MemoryJobQueue;
let eventos: EventEnvelope[];
let opcionesDelSocket: Record<string, unknown>;

beforeAll(async () => {
  if (!URL) return;
  await migrate(URL);
  h = createDatabase(URL);
});
afterAll(async () => { await h?.close(); });

const box = new SecretBox("a".repeat(64));

/** Un motor con su driver recién creado: lo que hay al arrancar el proceso. */
async function arrancar(): Promise<void> {
  fake = createFakeSocket(YO);
  fake.grupo = {
    addressingMode: "lid",
    participants: [
      { id: MI_LID, admin: null }, { id: ana.lid, admin: "admin" }, { id: luis.lid, admin: null }, { id: eva.lid, admin: null },
    ],
  } as never;
  driver = new BaileysDriver({
    makeSocket: (o) => { opcionesDelSocket = o as Record<string, unknown>; return fake.socket; },
    fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
    linkWaitMs: 0, credsDebounceMs: 5,
  });
  queue = new MemoryJobQueue();
  const bus = new MemoryBus();
  runtime = new EngineRuntime({
    db: h.db, queue, kv: new MemoryKv(), bus, box, esperaAcusesMs: 20,
    dispatcher: new WebhookDispatcher(queue, { endpointsFor: async () => [], recordDelivery: async () => {} }),
    storage: new LocalStorage({
      directory: await mkdtemp(join(tmpdir(), "omni-fiel-")), signingSecret: "secreto-de-firma-de-pruebas",
    }),
  });
  runtime.registerDriver(driver);
  runtime.start();
  eventos = [];
  await bus.subscribe<EventEnvelope>(`org:${ORG}`, (e) => { eventos.push(e); });
  await runtime.connect(LINE);
  fake.emitConnection({ connection: "open" });
  // El volcado de lo pendiente ha terminado: a partir de aquí, todo es en vivo.
  fake.emitNodo("CB:ib,,offline");
}

beforeEach(async () => {
  if (!URL) return;
  for (const t of ["message", "chat", "contact", "identity_map", "reaction", "poll", "message_receipt", "group_info"]) {
    await h.sql`DELETE FROM ${h.sql(t)} WHERE line_id = ${LINE}`;
  }
  await h.sql`DELETE FROM line WHERE id = ${LINE}`;
  await h.sql`DELETE FROM org WHERE id = ${ORG}`;
  await h.db.insert(orgTable).values({ id: ORG, name: "Fiel", slug: "fiel" });
  await h.db.insert(lineTable).values({
    id: LINE, orgId: ORG, channelKind: "whatsapp.baileys", name: "Línea", slug: "linea-fiel", sendRatePerMinute: 6000,
  });
  await arrancar();
  await quieto();
});
afterEach(async () => { await runtime?.stop(); await queue?.close(); });

/** Espera a que esté todo ingerido y no pase nada más. */
async function quieto(): Promise<void> {
  for (let quietas = 0, antes = -1; quietas < 3; antes = eventos.length) {
    await driver.enReposo();
    await new Promise((r) => setTimeout(r, 15));
    quietas = eventos.length === antes ? quietas + 1 : 0;
  }
}

/** Los acuses de un grupo se juntan un momento: se espera al aviso que los cuenta. */
async function acusan(mensajes: number, emitir: () => void): Promise<void> {
  const antes = de("message.receipt").length;
  emitir();
  for (let i = 0; i < 500 && de("message.receipt").length < antes + mensajes; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await quieto();
}

/** Manda algo y espera a que haya salido. Devuelve el identificador de la red. */
async function enviar(input: Parameters<EngineRuntime["send"]>[1]): Promise<string> {
  const { clientMessageId } = await runtime.send(LINE, input);
  for (;;) {
    const [f] = await h.db.select({ p: messageTable.providerMessageId, s: messageTable.state }).from(messageTable)
      .where(and(eq(messageTable.lineId, LINE), eq(messageTable.clientMessageId, clientMessageId)));
    if (f?.p) { await quieto(); return f.p; }
    if (f?.s === "failed") throw new Error("no salió");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function llegan(...messages: unknown[]): Promise<void> {
  fake.emitRaw("messages.upsert", { type: "notify", messages });
  await quieto();
}
const desdeElTelefono = async (...messages: unknown[]): Promise<void> => {
  fake.emitRaw("messages.upsert", { type: "append", messages });
  await quieto();
};

const de = <T = Record<string, unknown>>(event: string): T[] =>
  eventos.filter((e) => e.event === event).map((e) => e.data as T);
/** Las reacciones de un mensaje como se leen al recargar. */
const reacciones = async (id: string) => (await reaccionesDe(h.db, LINE, [id])).get(id) ?? [];
const encuesta = async (id: string) => (await encuestasDe(h.db, LINE, [id])).get(id)!;
const resumen = (r: { emoji: string; cuantas: number; mia: boolean }[]) =>
  Object.fromEntries(r.map((x) => [x.emoji, x.mia ? `${x.cuantas} (una mía)` : x.cuantas]));
const chat = async (address: string) => (await h.db.select().from(chatTable)
  .where(and(eq(chatTable.lineId, LINE), eq(chatTable.address, address))))[0];
const mensaje = async (id: string) => (await h.db.select().from(messageTable)
  .where(and(eq(messageTable.lineId, LINE), eq(messageTable.providerMessageId, id))))[0];

run("reacciones", () => {
  beforeEach(async () => {
    await llegan(ana.mensaje(YO, GRUPO, "M1", { conversation: "¿quedamos?" }));
  });
  const M1 = { id: "M1", autor: ana };

  it("es de quien reacciona, no de quien escribió, y todos los sitios cuentan lo mismo", async () => {
    await llegan(luis.reaccion(YO, GRUPO, "R1", M1, "👍", T0));
    await llegan(eva.reaccion(YO, GRUPO, "R2", M1, "👍", T0 + 1000));
    await llegan(ana.reaccion(YO, GRUPO, "R3", M1, "❤️", T0 + 2000));

    const [pulgar, corazon] = await reacciones("M1");
    expect(pulgar).toMatchObject({ emoji: "👍", cuantas: 2, mia: false });
    expect(pulgar!.de.map((q) => q.address)).toEqual([luis.pn, eva.pn]);
    expect(corazon).toMatchObject({ emoji: "❤️", cuantas: 1, de: [{ address: ana.pn }] });

    // El evento lleva el estado entero: el panel no suma, sustituye.
    const ultimo = de<{ chatId: string; reacciones: unknown }>("message.reaction").at(-1)!;
    expect(ultimo.chatId).toBe(GRUPO);
    expect(ultimo.reacciones).toEqual(await reacciones("M1"));
    // Y no han dejado ninguna burbuja en el hilo.
    expect((await chat(GRUPO))!.unreadCount).toBe(1);
  });

  it("cambiar de emoji sustituye, y quitarla la quita", async () => {
    await llegan(luis.reaccion(YO, GRUPO, "R1", M1, "👍", T0));
    await llegan(luis.reaccion(YO, GRUPO, "R2", M1, "😂", T0 + 1000));
    expect(resumen(await reacciones("M1"))).toEqual({ "😂": 1 });

    await llegan(luis.reaccion(YO, GRUPO, "R3", M1, "", T0 + 2000));
    expect(await reacciones("M1")).toEqual([]);
    expect(de<{ reacciones: unknown }>("message.reaction").at(-1)!.reacciones).toEqual([]);
  });

  it("repetida no se cuenta ni se anuncia otra vez", async () => {
    const r = luis.reaccion(YO, GRUPO, "R1", M1, "👍", T0);
    await llegan(r);
    await llegan(r);
    await desdeElTelefono(r);
    expect(resumen(await reacciones("M1"))).toEqual({ "👍": 1 });
    expect(de("message.reaction")).toHaveLength(1);
  });

  it("si llegan desordenadas manda la hora de quien la puso, no la de llegada", async () => {
    await llegan(luis.reaccion(YO, GRUPO, "R2", M1, "❤️", T0 + 5000));
    await llegan(luis.reaccion(YO, GRUPO, "R1", M1, "👍", T0));
    expect(resumen(await reacciones("M1"))).toEqual({ "❤️": 1 });
    // Tampoco resucita una que ya se quitó.
    await llegan(luis.reaccion(YO, GRUPO, "R4", M1, "", T0 + 9000));
    await llegan(luis.reaccion(YO, GRUPO, "R3", M1, "😮", T0 + 7000));
    expect(await reacciones("M1")).toEqual([]);
  });

  it("la misma persona por su LID y por su teléfono es UNA, aunque se sepa después", async () => {
    const porTelefono = luis.reaccion(YO, GRUPO, "R2", M1, "🔥", T0 + 1000);
    Object.assign(porTelefono.key, { participant: luis.pn, participantAlt: undefined });
    const porLid = luis.reaccion(YO, GRUPO, "R1", M1, "👍", T0);
    Object.assign(porLid.key, { participantAlt: undefined });
    await llegan(porLid);
    await llegan(porTelefono);
    // Nadie ha dicho todavía que sean la misma persona: se cuentan dos.
    expect(resumen(await reacciones("M1"))).toEqual({ "👍": 1, "🔥": 1 });

    fake.emitRaw("lid-mapping.update", { lid: luis.lid, pn: luis.pn });
    await quieto();
    expect(resumen(await reacciones("M1"))).toEqual({ "🔥": 1 });
  });

  it("la que se pone desde aquí sale señalando bien el mensaje, y su eco no la duplica", async () => {
    await runtime.acciones.reaccionar(LINE, parseAddress(GRUPO), "M1", "🙏");
    await quieto();
    expect(fake.sent.at(-1)!.content).toEqual({
      react: { text: "🙏", key: expect.objectContaining({ id: "M1", remoteJid: GRUPO, fromMe: false, participant: ana.lid }) },
    });
    expect(resumen(await reacciones("M1"))).toEqual({ "🙏": "1 (una mía)" });
    expect(de("message.reaction")).toHaveLength(1);

    // El eco de WhatsApp, un instante después, y como cosa nuestra.
    await desdeElTelefono(miMovil.mensaje(YO, GRUPO, "ECO", {
      reactionMessage: {
        key: { id: "M1", remoteJid: GRUPO, fromMe: false, participant: ana.lid }, text: "🙏", senderTimestampMs: Date.now() + 50,
      },
    }, { clave: { fromMe: true } }));
    expect(resumen(await reacciones("M1"))).toEqual({ "🙏": "1 (una mía)" });
    expect(de("message.reaction")).toHaveLength(1);

    // Y cambiarla en el teléfono la cambia aquí.
    await desdeElTelefono(miMovil.mensaje(YO, GRUPO, "ECO2", {
      reactionMessage: {
        key: { id: "M1", remoteJid: GRUPO, fromMe: false, participant: ana.lid }, text: "😂", senderTimestampMs: Date.now() + 5000,
      },
    }, { clave: { fromMe: true }, segundos: Math.floor(Date.now() / 1000) + 10 }));
    expect(resumen(await reacciones("M1"))).toEqual({ "😂": "1 (una mía)" });
  });

  it("en un chat de dos, la del otro a algo que le mandamos nosotros", async () => {
    const id = await enviar({ to: ana.pn, text: "va" });
    await llegan(ana.reaccion(YO, ana.lid, "R1", { id, autor: null }, "❤️", T0));
    // Su chat está abierto por el teléfono y la reacción viene por el LID.
    expect(de<{ chatId: string; fromMe: boolean }>("message.reaction")[0]).toMatchObject({ chatId: ana.pn, fromMe: false });
    expect(await reacciones(id)).toMatchObject([{ emoji: "❤️", cuantas: 1, mia: false, de: [{ address: ana.pn, name: "Ana" }] }]);
  });

  it("de unas que se guardaron sin saber de quién eran, no se cuentan dos veces", async () => {
    await h.db.insert(reactionTable).values({
      lineId: LINE, providerMessageId: "M1", reactor: `?${ana.pn}`, emoji: "🎉", at: new Date(T0 - 1000),
    });
    expect(resumen(await reacciones("M1"))).toEqual({ "🎉": 1 });
    await llegan(luis.reaccion(YO, GRUPO, "R1", M1, "👍", T0));
    expect(resumen(await reacciones("M1"))).toEqual({ "👍": 1 });
  });
});

run("votaciones", () => {
  const OPCIONES = ["Lunes", "Martes", "Miércoles"];
  const votos = async (id: string) => {
    const e = await encuesta(id);
    return { total: e.totalVotes, ...Object.fromEntries(e.options.map((o) => [o.name, o.votes])) };
  };

  it("cada persona un voto, el último, y el recuento es el mismo en vivo y al recargar", async () => {
    const { mensaje: m, encuesta: enc } = ana.encuesta(YO, GRUPO, "E1", "¿Qué día?", OPCIONES);
    await llegan(m);
    await llegan(luis.voto(YO, GRUPO, "V1", enc, ["Lunes"], T0), eva.voto(YO, GRUPO, "V2", enc, ["Martes"], T0 + 10));
    expect(await votos("E1")).toEqual({ total: 2, Lunes: 1, Martes: 1, "Miércoles": 0 });

    // Luis cambia de opinión; Eva lo retira.
    await llegan(luis.voto(YO, GRUPO, "V3", enc, ["Martes"], T0 + 1000));
    await llegan(eva.voto(YO, GRUPO, "V4", enc, [], T0 + 2000));
    expect(await votos("E1")).toEqual({ total: 1, Lunes: 0, Martes: 1, "Miércoles": 0 });

    const ultimo = de<{ chatId: string; poll: { id: string } }>("poll.vote").at(-1)!;
    expect(ultimo.chatId).toBe(GRUPO);
    expect(ultimo.poll).toEqual({ id: "E1", ...await encuesta("E1") });
    expect((await encuesta("E1")).options[1]!.voters).toEqual([{ address: luis.pn, name: expect.any(String) }]);
    // Ni un voto se ha colado como mensaje.
    expect((await chat(GRUPO))!.unreadCount).toBe(1);
  });

  it("quien crea la encuesta vota en la suya", async () => {
    const { mensaje: m, encuesta: enc } = ana.encuesta(YO, GRUPO, "E1", "¿Vamos?", ["Sí", "No"]);
    await llegan(m, ana.voto(YO, GRUPO, "V1", enc, ["Sí"], T0));
    expect(await votos("E1")).toEqual({ total: 1, "Sí": 1, No: 0 });
  });

  it("un voto repetido o atrasado no cambia nada", async () => {
    const { mensaje: m, encuesta: enc } = ana.encuesta(YO, GRUPO, "E1", "¿Vamos?", ["Sí", "No"]);
    await llegan(m, luis.voto(YO, GRUPO, "V2", enc, ["No"], T0 + 1000));
    await llegan(luis.voto(YO, GRUPO, "V2", enc, ["No"], T0 + 1000));
    await llegan(luis.voto(YO, GRUPO, "V1", enc, ["Sí"], T0));
    expect(await votos("E1")).toEqual({ total: 1, "Sí": 0, No: 1 });
    expect(de("poll.vote")).toHaveLength(1);
  });

  it("votar antes de que llegue la encuesta cuenta igual", async () => {
    const { mensaje: m, encuesta: enc } = ana.encuesta(YO, GRUPO, "E1", "¿Vamos?", ["Sí", "No"]);
    await llegan(luis.voto(YO, GRUPO, "V1", enc, ["Sí"], T0));
    expect(de("poll.vote")).toEqual([]);
    await llegan(m);
    expect(await votos("E1")).toEqual({ total: 1, "Sí": 1, No: 0 });
  });

  it("el nuestro, desde aquí y desde el teléfono, es el mismo voto", async () => {
    const { mensaje: m, encuesta: enc } = ana.encuesta(YO, GRUPO, "E1", "¿Qué día?", OPCIONES, { varias: true });
    await llegan(m);
    await runtime.acciones.votar(LINE, parseAddress(GRUPO), "E1", ["Lunes", "Martes"]);
    await quieto();
    expect((await encuesta("E1")).options.filter((o) => o.mine).map((o) => o.name)).toEqual(["Lunes", "Martes"]);
    const { pollVote } = fake.sent.at(-1)!.content as { pollVote: { key: unknown; messageSecret: Uint8Array } };
    expect(pollVote.key).toMatchObject({ id: "E1", participant: ana.lid, fromMe: false });
    expect(Buffer.from(pollVote.messageSecret).equals(Buffer.from(enc.secreto))).toBe(true);

    // Cambiado en el móvil, que firma con el LID.
    const at = Date.now() + 5000;
    const v = miMovil.voto(YO, GRUPO, "V9", enc, ["Miércoles"], at);
    Object.assign(v.key, { fromMe: true });
    await desdeElTelefono(v);
    const e = await encuesta("E1");
    expect(e.totalVotes).toBe(1);
    expect(e.options.filter((o) => o.mine).map((o) => o.name)).toEqual(["Miércoles"]);
    expect(await h.db.select().from(pollVoteTable).where(eq(pollVoteTable.pollId, `p-${LINE}-E1`))).toHaveLength(1);
  });

  it("en una encuesta mandada desde aquí se ven los votos", async () => {
    /*
     * No se veían nunca: lo que sale de aquí ya tiene su fila desde que se
     * encola, y con el eco no se registraba la encuesta ni se guardaba el
     * secreto que abre sus votos.
     */
    const id = await enviar({
      to: GRUPO, poll: { question: "¿Pizza?", options: ["Sí", "No"], allowMultipleAnswers: false },
    });
    const { mensaje: eco, encuesta: enc } = miMovil.encuesta(YO, GRUPO, id, "¿Pizza?", ["Sí", "No"]);
    Object.assign(eco.key, { fromMe: true });
    await desdeElTelefono(eco);
    await llegan(luis.voto(YO, GRUPO, "V1", enc, ["Sí"], T0));
    expect(await votos(id)).toEqual({ total: 1, "Sí": 1, No: 0 });
    // Y la encuesta es un solo mensaje, no el encolado y el eco.
    expect(await h.db.select().from(messageTable).where(eq(messageTable.lineId, LINE))).toHaveLength(1);
  });

  it("si la línea se vuelve a enlazar con otro número, su voto sigue siendo el nuestro", async () => {
    // Se quedaba con el número viejo: lo votado con el nuevo salía como de otro.
    await h.db.update(lineTable).set({ address: "51911111111@s.whatsapp.net" }).where(eq(lineTable.id, LINE));
    fake.emitConnection({ connection: "open" });
    const { mensaje: m, encuesta: enc } = ana.encuesta(YO, GRUPO, "E1", "¿Vamos?", ["Sí", "No"]);
    await llegan(m);
    const v = miMovil.voto(YO, GRUPO, "V1", enc, ["Sí"], T0);
    Object.assign(v.key, { fromMe: true });
    await desdeElTelefono(v);
    expect((await encuesta("E1")).options[0]).toMatchObject({ votes: 1, mine: true, voters: [] });
  });

  it("en una anónima se cuenta y no se dice quién; en una cerrada no se vota", async () => {
    const con = (id: string, extra: object) => {
      const { mensaje: m, encuesta: enc } = ana.encuesta(YO, GRUPO, id, "¿Vamos?", ["Sí", "No"]);
      Object.assign(m.message!.pollCreationMessageV3!, extra);
      return { m, enc };
    };
    const anonima = con("E1", { hideParticipantName: true });
    const cerrada = con("E2", { endTime: Math.floor(T0 / 1000) });
    await llegan(anonima.m, cerrada.m, luis.voto(YO, GRUPO, "V1", anonima.enc, ["Sí"], T0));
    expect(await encuesta("E1")).toMatchObject({ anonymous: true, totalVotes: 1, options: [{ votes: 1, voters: [] }, { votes: 0 }] });
    expect(de("poll.vote")[0]!["poll"]).toEqual({ id: "E1", ...await encuesta("E1") });

    expect((await encuesta("E2")).closesAt).toBe(new Date(T0).toISOString());
    await expect(runtime.acciones.votar(LINE, parseAddress(GRUPO), "E2", ["Sí"])).rejects.toThrow(/cerró/);
    expect(fake.sent).toEqual([]);
    await runtime.acciones.votar(LINE, parseAddress(GRUPO), "E1", ["No"]);
    expect((await encuesta("E1")).totalVotes).toBe(2);
  });

  it("un voto a una opción que no tenemos no borra el que había", async () => {
    const { mensaje: m, encuesta: enc } = ana.encuesta(YO, GRUPO, "E1", "¿Vamos?", ["Sí", "No"]);
    await llegan(m, luis.voto(YO, GRUPO, "V1", enc, ["Sí"], T0));
    await llegan(luis.voto(YO, GRUPO, "V2", enc, ["Quizá"], T0 + 1000));
    expect(await votos("E1")).toEqual({ total: 1, "Sí": 1, No: 0 });
  });
});

run("ediciones y retiradas", () => {
  beforeEach(async () => { await llegan(luis.mensaje(YO, GRUPO, "M1", { conversation: "a las ocho" })); });

  it("quien lo escribió lo corrige, y se anuncia ya corregido", async () => {
    await llegan(luis.edicion(YO, GRUPO, "ED1", "M1", "a las nueve", Date.now()));
    expect(await mensaje("M1")).toMatchObject({ body: "a las nueve", editedAt: expect.any(Date) });
    expect(de("message.updated")[0]).toMatchObject({ chatId: GRUPO, text: "a las nueve", key: { id: "M1" } });
  });

  it("otro no puede cambiar lo que dijo Luis, ni retirarlo si no administra", async () => {
    await llegan(eva.edicion(YO, GRUPO, "ED1", "M1", "a las tres de la mañana", Date.now()));
    await llegan(eva.retirada(YO, GRUPO, "X1", { id: "M1", autor: luis }));
    expect(await mensaje("M1")).toMatchObject({ body: "a las ocho", deletedAt: null });
    expect(de("message.updated")).toEqual([]);
    expect(de("message.deleted")).toEqual([]);
  });

  it("quien administra el grupo sí lo retira, y se guarda lo que decía", async () => {
    await llegan(ana.retirada(YO, GRUPO, "X1", { id: "M1", autor: luis }));
    expect(await mensaje("M1")).toMatchObject({ body: "a las ocho", deletedAt: expect.any(Date) });
    expect(de("message.deleted")).toHaveLength(1);
  });

  it("retirar lo propio vale aunque el sobre lo nombre por su otra dirección", async () => {
    // Dentro dice que el mensaje es de un teléfono, y Luis firma con su LID: sin
    // saber que son el mismo, parece que retira lo de otro y no administra.
    const m = luis.retirada(YO, GRUPO, "X1", { id: "M1", autor: luis });
    Object.assign(m.key, { participantAlt: undefined });
    Object.assign(m.message!.protocolMessage!.key!, { participant: luis.pn, fromMe: false });
    await llegan(m);
    expect((await mensaje("M1"))!.deletedAt).toEqual(expect.any(Date));
  });

  it("el de otro no se da por borrado: WhatsApp no lo borraría", async () => {
    await expect(runtime.acciones.retirar(LINE, parseAddress(GRUPO), "M1")).rejects.toThrow(/propios/);
    expect(fake.sent).toEqual([]);
    expect((await mensaje("M1"))!.deletedAt).toBeNull();
  });

  it("una edición atrasada no deshace la última", async () => {
    const ahora = Date.now();
    await llegan(luis.edicion(YO, GRUPO, "ED2", "M1", "a las diez", ahora));
    await llegan(luis.edicion(YO, GRUPO, "ED1", "M1", "a las nueve", ahora - 5000));
    expect((await mensaje("M1"))!.body).toBe("a las diez");
  });
});

run("acuses y no leídos", () => {
  it("en un chat de dos, cada estado es el que es", async () => {
    const id = await enviar({ to: ana.pn, text: "hola" });
    const key = { id, remoteJid: ana.pn, fromMe: true };
    // Los del dispositivo de Ana, con su número de dispositivo.
    fake.emitRaw("messages.update", [{ key: { ...key, remoteJid: "51900111222:7@s.whatsapp.net" }, update: { status: 3 } }]);
    await quieto();
    expect((await mensaje(id))!.state).toBe("delivered");
    fake.emitRaw("messages.update", [{ key, update: { status: 4 } }]);
    await quieto();
    expect((await mensaje(id))!.state).toBe("read");
    fake.emitRaw("messages.update", [{ key, update: { status: 3 } }]);
    await quieto();
    expect((await mensaje(id))!.state).toBe("read");
    expect(de("message.receipt").map((d) => d["state"])).toEqual(["sent", "delivered", "read"]);
  });

  it("en un grupo no está leído hasta que lo han leído todos", async () => {
    await h.db.insert(groupInfoTable).values({ lineId: LINE, address: GRUPO, subject: "Amigos", size: 4 });
    const id = await enviar({ to: GRUPO, text: "hola" });
    eventos.length = 0;
    const acuse = (quien: TelefonoFalso, campo: "receiptTimestamp" | "readTimestamp") => acusan(1, () => {
      fake.emitRaw("message-receipt.update", [{
        key: { id, remoteJid: GRUPO, fromMe: true, participant: quien.lid },
        receipt: { userJid: quien.lid, [campo]: Math.floor(T0 / 1000) },
      }]);
    });
    const estado = async () => (await mensaje(id))!.state;

    await acuse(ana, "readTimestamp");
    expect(await estado()).toBe("sent");
    await acuse(luis, "receiptTimestamp");
    expect(await estado()).toBe("sent");
    await acuse(eva, "receiptTimestamp");
    expect(await estado()).toBe("delivered");
    await acuse(luis, "readTimestamp");
    expect(await estado()).toBe("delivered");
    await acuse(eva, "readTimestamp");
    expect(await estado()).toBe("read");

    // Cada aviso dice hasta dónde ha llegado el MENSAJE, y de quién son los nuevos.
    expect(de<{ state: string; receipts: { participant: string }[] }>("message.receipt")
      .map((d) => [d.state, d.receipts.map((r) => r.participant)])).toEqual([
      ["sent", [expect.any(String)]], ["sent", [expect.any(String)]], ["delivered", [expect.any(String)]],
      ["delivered", [expect.any(String)]], ["read", [expect.any(String)]],
    ]);
  });

  it("se cuentan todos los que llegan, y leer en el teléfono descuenta los leídos", async () => {
    // Se quedaba siempre en uno: se guardaba «cuántos sumar» como si fuera el total.
    await llegan(...[1, 2, 3, 4].map((n) =>
      ana.mensaje(YO, ana.lid, `A${n}`, { conversation: `mensaje ${n}` }, { segundos: Math.floor(T0 / 1000) + n })));
    fake.emitRaw("chats.update", [{ id: ana.lid, unreadCount: 1 }]);
    await quieto();
    expect((await chat(ana.lid))!.unreadCount).toBe(4);
    // El evento de cada mensaje lleva cuántos van.
    expect(de<{ unreadCount: number }>("message.received").map((d) => d.unreadCount)).toEqual([1, 2, 3, 4]);

    fake.emitRaw("messages.update", [{ key: { id: "A2", remoteJid: ana.lid, fromMe: false }, update: { status: 4 } }]);
    await quieto();
    expect((await chat(ana.lid))!.unreadCount).toBe(2);
    expect(de("chat.read")).toMatchObject([{ chatId: ana.lid, unreadCount: 2 }]);

    fake.emitRaw("chats.update", [{ id: ana.lid, unreadCount: 0 }]);
    await quieto();
    expect((await chat(ana.lid))!.unreadCount).toBe(0);
  });

  it("que nuestro teléfono reciba lo que mandamos no es haber leído el grupo", async () => {
    await llegan(ana.mensaje(YO, GRUPO, "G1", { conversation: "¿alguien?" }));
    const id = await enviar({ to: GRUPO, text: "hola" });
    fake.emitRaw("message-receipt.update", [{
      key: { id, remoteJid: GRUPO, fromMe: true, participant: MI_LID },
      receipt: { userJid: MI_LID, readTimestamp: Math.floor(Date.now() / 1000) },
    }]);
    await quieto();
    // Lo mandó un programa y nadie ha mirado lo de Ana.
    expect((await chat(GRUPO))!.unreadCount).toBe(1);
    expect(de("chat.read")).toEqual([]);
  });

  it("leer desde aquí manda el «leído» de lo pendiente a quien lo escribió, una vez", async () => {
    await llegan(ana.mensaje(YO, GRUPO, "G1", { conversation: "uno" }), luis.mensaje(YO, GRUPO, "G2", { conversation: "dos" }));
    expect(await runtime.acciones.leer(LINE, parseAddress(GRUPO))).toBe(2);
    await quieto();
    expect(fake.read.flat().map((k) => [k.id, k.participant]).sort()).toEqual([["G1", ana.lid], ["G2", luis.lid]]);
    expect((await chat(GRUPO))!.unreadCount).toBe(0);
    // Volver a abrirla no manda nada: ya está leído.
    expect(await runtime.acciones.leer(LINE, parseAddress(GRUPO))).toBe(0);
    expect(fake.read).toHaveLength(1);
  });

  it("un aviso en medio no le quita el «leído» a un mensaje de verdad", async () => {
    await llegan(
      ana.mensaje(YO, GRUPO, "G1", { conversation: "uno" }),
      luis.mensaje(YO, GRUPO, "AV", { pinInChatMessage: { key: { id: "G1", remoteJid: GRUPO, fromMe: false, participant: ana.lid }, type: 1 } }),
    );
    expect((await chat(GRUPO))!.unreadCount).toBe(1);
    expect(await runtime.acciones.leer(LINE, parseAddress(GRUPO))).toBe(1);
    await quieto();
    expect(fake.read.flat().map((k) => k.id)).toEqual(["G1"]);
  });
});

run("la base se corta un momento", () => {
  /** Hace fallar UNA consulta, la enésima a partir de ahora, como al reiniciar Postgres. */
  function cortarEn(n: number): { readonly cortada: boolean; soltar: () => void } {
    const sql = h.sql as unknown as Record<"unsafe" | "begin", (...a: unknown[]) => unknown>;
    const { unsafe, begin } = sql;
    let van = 0;
    const falla = () => Promise.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    sql.unsafe = (...a) => (++van === n
      ? { values: falla, then: (ok: never, no: never) => falla().then(ok, no) } : unsafe.apply(h.sql, a));
    sql.begin = (...a) => (++van === n ? falla() : begin.apply(h.sql, a));
    return { get cortada() { return van >= n; }, soltar: () => { Object.assign(sql, { unsafe, begin }); } };
  }

  it("da igual en qué consulta: todo se guarda, se pide y se cuenta una vez", async () => {
    /*
     * WhatsApp no repite nada, así que lo que falle a medias no tiene arreglo
     * después. Lo peor era que la fila entrara y fallara lo siguiente: al
     * repetir ya estaba, se tomaba por una reentrega y no se le contaba a nadie.
     */
    await h.db.insert(groupInfoTable).values({ lineId: LINE, address: GRUPO, subject: "Amigos", size: 4 });
    const pedidos: string[] = [];
    const encolar = queue.enqueue.bind(queue);
    queue.enqueue = ((cola: string, carga: { providerMessageId?: string }, o: never) => {
      if (cola === "inbound-media") pedidos.push(carga.providerMessageId!);
      return encolar(cola, carga, o);
    }) as typeof queue.enqueue;

    for (let n = 1, seguir = true; seguir; n++) {
      const id = (que: string): string => `${que}-${n}`;
      const nuestro = await enviar({ to: GRUPO, text: `vuelta ${n}` });
      const { mensaje: m, encuesta: enc } = luis.encuesta(YO, GRUPO, id("E"), "¿Vamos?", ["Sí", "No"]);
      eventos.length = pedidos.length = 0;
      const corte = cortarEn(n);
      try {
        await llegan(
          ana.mensaje(YO, GRUPO, id("FOTO"), { imageMessage: { caption: "mirad", mimetype: "image/jpeg" } }), m,
          luis.reaccion(YO, GRUPO, id("R"), { id: id("FOTO"), autor: ana }, "👍", T0),
          eva.voto(YO, GRUPO, id("V"), enc, ["Sí"], T0),
          luis.mensaje(YO, GRUPO, id("T"), { conversation: "a las ocho" }),
          luis.edicion(YO, GRUPO, id("ED"), id("T"), "a las nueve", Date.now()),
        );
        await acusan(1, () => {
          fake.emitRaw("message-receipt.update", [ana, luis, eva].map((quien) => ({
            key: { id: nuestro, remoteJid: GRUPO, fromMe: true, participant: quien.lid },
            receipt: { userJid: quien.lid, readTimestamp: Math.floor(T0 / 1000) },
          })));
        });
      } finally {
        corte.soltar();
      }
      seguir = corte.cortada;

      const que = `fallando la consulta ${n}`;
      expect(de<{ key: { id: string } }>("message.received").map((d) => d.key.id), que).toEqual([id("FOTO"), id("E"), id("T")]);
      expect(pedidos, que).toEqual([id("FOTO")]);
      expect(de("message.reaction"), que).toMatchObject([{ chatId: GRUPO, reacciones: [{ emoji: "👍", cuantas: 1 }] }]);
      expect(de("poll.vote"), que).toMatchObject([{ chatId: GRUPO, poll: { totalVotes: 1 }, selected: ["Sí"] }]);
      expect(de("message.updated").filter((d) => d["text"]), que).toMatchObject([{ text: "a las nueve" }]);
      expect(de("message.receipt"), que).toMatchObject([{ state: "read" }]);
      expect((await mensaje(nuestro))!.state, que).toBe("read");
      expect(resumen(await reacciones(id("FOTO"))), que).toEqual({ "👍": 1 });
      expect((await encuesta(id("E"))).totalVotes, que).toBe(1);
      expect((await chat(GRUPO))!.unreadCount, que).toBe(3 * n);
    }
  }, 120_000);
});

run("mensajes", () => {
  it("entregado otra vez con otra hora, es el mismo", async () => {
    const segundos = Math.floor(T0 / 1000);
    await llegan(ana.mensaje(YO, ana.lid, "M1", { conversation: "hola" }, { segundos }));
    await llegan(ana.mensaje(YO, ana.lid, "M1", { conversation: "hola" }, { segundos: segundos + 180 }));
    expect(await h.db.select().from(messageTable).where(eq(messageTable.lineId, LINE))).toHaveLength(1);
    expect((await chat(ana.lid))!.unreadCount).toBe(1);
    expect(de("message.received")).toHaveLength(1);
  });

  it("una persona, una conversación, escriba por el LID o por el teléfono", async () => {
    await llegan(ana.mensaje(YO, ana.pn, "M1", { conversation: "por el teléfono" }, { clave: { remoteJidAlt: ana.lid } }));
    await llegan(ana.mensaje(YO, ana.lid, "M2", { conversation: "por el LID" }));
    const chats = await h.db.select().from(chatTable).where(eq(chatTable.lineId, LINE));
    expect(chats).toHaveLength(1);
    expect(chats[0]!.unreadCount).toBe(2);
    expect(de<{ chatId: string }>("message.received").map((d) => d.chatId)).toEqual([ana.pn, ana.pn]);
  });

  it("con un carácter que Postgres no admite, se guarda sin él y no se pierde", async () => {
    await llegan(ana.mensaje(YO, ana.lid, "M1", { conversation: "ho\0la" }));
    expect((await mensaje("M1"))!.body).toBe("hola");
  });

  it("lo que sale en vivo no lleva el nodo original, que trae sus secretos", async () => {
    await llegan(ana.encuesta(YO, GRUPO, "E1", "¿Vamos?", ["Sí", "No"]).mensaje);
    const [recibido] = de("message.received");
    expect(recibido).not.toHaveProperty("raw");
    expect(JSON.stringify(eventos)).not.toContain("messageSecret");
    // Pero sí la encuesta ya leída, para pintarla sin recargar.
    expect(recibido!["poll"]).toMatchObject({ id: "E1", question: "¿Vamos?", totalVotes: 0 });
  });

  it("los mensajes temporales que pone el otro lado se apuntan en el chat", async () => {
    // Es la única forma de saberlo: WhatsApp no deja preguntarlo.
    await llegan(ana.mensaje(YO, ana.lid, "M1", { conversation: "hola" }));
    fake.emitRaw("chats.update", [{ id: ana.lid, ephemeralExpiration: 86400 }]);
    await quieto();
    expect((await chat(ana.lid))!.ephemeralSeconds).toBe(86400);
    fake.emitRaw("chats.update", [{ id: ana.lid, ephemeralExpiration: 86400 }]);
    await quieto();
    expect(de("chat.updated")).toHaveLength(1);
  });

  it("a quien no pudo descifrar uno nuestro se le vuelve a dar, también tras reiniciar", async () => {
    const id = await enviar({ to: ana.pn, text: "léeme" });
    await desdeElTelefono(miMovil.mensaje(YO, ana.pn, id, { conversation: "léeme" }, { clave: { fromMe: true, remoteJidAlt: ana.lid } }));

    await runtime.stop();
    await arrancar();
    const pedir = opcionesDelSocket["getMessage"] as (k: object) => Promise<{ conversation?: string } | undefined>;
    // Lo pide un dispositivo suyo, por su LID, y el chat está por el teléfono.
    expect((await pedir({ id, remoteJid: "200000000000001:9@lid", fromMe: true }))?.conversation).toBe("léeme");
    expect(await pedir({ id, remoteJid: luis.pn, fromMe: true })).toBeUndefined();
  });

  it("el historial del teléfono corrige las reacciones y los votos que se perdieron", async () => {
    const { mensaje: m, encuesta: enc } = ana.encuesta(YO, GRUPO, "E1", "¿Vamos?", ["Sí", "No"]);
    await llegan(m, luis.voto(YO, GRUPO, "V1", enc, ["Sí"], T0));
    eventos.length = 0;
    const { createHash } = await import("node:crypto");
    fake.emitRaw("messaging-history.set", { chats: [], contacts: [], messages: [{
      ...m,
      reactions: [{ key: { participant: eva.lid, fromMe: false }, text: "👏", senderTimestampMs: T0 }],
      pollUpdates: [{
        pollUpdateMessageKey: { participant: luis.lid, fromMe: false }, senderTimestampMs: T0 + 60_000,
        vote: { selectedOptions: [createHash("sha256").update("No").digest()] },
      }],
    }] });
    await quieto();
    expect(resumen(await reacciones("E1"))).toEqual({ "👏": 1 });
    expect((await encuesta("E1")).options.map((o) => o.votes)).toEqual([0, 1]);
    // Se ve en la pantalla abierta, y no como algo que acaba de pasar.
    expect(eventos.map((e) => e.event).sort()).toEqual(["message.reaction", "poll.vote"]);
  });

  it("lo que pasó mientras la línea no estaba entra callado, y una vez", async () => {
    // Catorce días sin conexión: al volver a enlazar, el teléfono manda el historial.
    const seg = Math.floor(T0 / 1000);
    await llegan(ana.mensaje(YO, ana.lid, "A1", { conversation: "antes" }, { segundos: seg }));
    eventos.length = 0;
    const pedidos: string[] = [];
    const encolar = queue.enqueue.bind(queue);
    queue.enqueue = ((cola: string, carga: { providerMessageId?: string }, o: never) => {
      if (cola === "history-media") pedidos.push(carga.providerMessageId!);
      return encolar(cola, carga, o);
    }) as typeof queue.enqueue;
    const historial = { contacts: [], messages: [
      // Por el teléfono de Ana: su chat está abierto por el LID.
      { key: { id: "H3", remoteJid: ana.pn, fromMe: true }, message: { conversation: "voy" }, messageTimestamp: seg + 300, status: 4 },
      { key: { id: "H2", remoteJid: ana.pn, fromMe: false }, message: { imageMessage: { caption: "mira", mimetype: "image/jpeg" } }, messageTimestamp: seg + 200 },
      { key: { id: "A1", remoteJid: ana.pn, fromMe: false }, message: { conversation: "antes" }, messageTimestamp: seg },
      { key: { id: "H0", remoteJid: ana.pn, fromMe: false }, message: { conversation: "de antes de enlazar" }, messageTimestamp: seg - 9000 },
      { key: { id: "H4", remoteJid: GRUPO, fromMe: false }, participant: luis.lid, message: { conversation: "en el grupo" }, messageTimestamp: seg + 400 },
    ] };
    fake.emitRaw("messaging-history.set", historial);
    await quieto();

    const filas = await h.db.select().from(messageTable).where(eq(messageTable.lineId, LINE)).orderBy(messageTable.timestamp);
    expect(filas.map((f) => [f.providerMessageId, f.chatId, f.senderAddress, f.state, f.timestamp.getTime() / 1000 - seg])).toEqual([
      ["A1", ana.lid, ana.lid, "delivered", 0], ["H2", ana.lid, ana.pn, "delivered", 200],
      ["H3", ana.lid, ana.pn, "read", 300], ["H4", GRUPO, luis.lid, "delivered", 400],
    ]);
    expect(pedidos).toEqual(["H2"]);
    // Ni pendientes nuevos ni avisos de mensaje: solo que hay historial.
    expect((await chat(ana.lid))!.unreadCount).toBe(1);
    expect(eventos.map((e) => [e.event, (e.data as { chatId: string; count: number }).chatId, (e.data as { count: number }).count]))
      .toEqual([["history.synced", ana.lid, 2], ["history.synced", GRUPO, 1]]);

    fake.emitRaw("messaging-history.set", historial);
    await quieto();
    expect(eventos).toHaveLength(2);
  });

  it("al volver a enlazar, sin leer queda lo que dice el teléfono y lo que llegue después", async () => {
    // Cuando se cortó había tres. Allí se leyeron, y llegaron dos más.
    const seg = Math.floor(T0 / 1000);
    for (let i = 0; i < 3; i++) await llegan(ana.mensaje(YO, ana.lid, `S${i}`, { conversation: "antes" }, { segundos: seg + i }));
    await llegan(luis.mensaje(YO, GRUPO, "SG", { conversation: "leído en el teléfono" }, { segundos: seg }));
    expect([(await chat(ana.lid))!.unreadCount, (await chat(GRUPO))!.unreadCount]).toEqual([3, 1]);
    // Mientras viene el historial entra otro en vivo, y le contestamos a otra persona.
    await llegan(ana.mensaje(YO, ana.lid, "VIVO", { conversation: "¿sigues?" }, { segundos: seg + 900 }));
    eventos.length = 0;

    fake.emitRaw("messaging-history.set", { syncType: 0, contacts: [], messages: [
      { key: { id: "S8", remoteJid: ana.pn, fromMe: false }, message: { conversation: "ocho" }, messageTimestamp: seg + 800 },
      { key: { id: "S7", remoteJid: ana.pn, fromMe: false }, message: { conversation: "siete" }, messageTimestamp: seg + 700 },
      { key: { id: "E1", remoteJid: eva.lid, fromMe: false }, message: { conversation: "no se ha abierto" }, messageTimestamp: seg + 600 },
    ], chats: [
      // Por el teléfono de Ana: su chat está abierto por el LID.
      { id: ana.pn, unreadCount: 2, conversationTimestamp: seg + 800 },
      { id: GRUPO, unreadCount: 0, conversationTimestamp: seg },
      { id: eva.lid, unreadCount: 1, conversationTimestamp: seg + 600 },
      { id: "51900000001@s.whatsapp.net", unreadCount: 4 },
    ] });
    await quieto();
    expect([(await chat(ana.lid))!.unreadCount, (await chat(GRUPO))!.unreadCount, (await chat(eva.lid))!.unreadCount]).toEqual([3, 0, 1]);
    // De un chat que aquí no existe no se abre uno vacío, y a la lista solo va lo que cambia.
    expect(await chat("51900000001@s.whatsapp.net")).toBeUndefined();
    const avisos = de<{ chatId: string }>("chat.updated").sort((a, b) => a.chatId.localeCompare(b.chatId));
    expect(avisos).toEqual([
      { chat: GRUPO, chatId: GRUPO, unreadCount: 0 }, { chat: ana.pn, chatId: ana.lid, unreadCount: 3 },
      { chat: eva.lid, chatId: eva.lid, unreadCount: 1 },
    ]);
  });

  it("lo que se pide de más atrás se pide desde el más antiguo que hay, y entra", async () => {
    const seg = Math.floor(T0 / 1000);
    await llegan(luis.mensaje(YO, GRUPO, "B1", { conversation: "el primero de aquí" }, { segundos: seg }),
      ana.mensaje(YO, GRUPO, "B2", { conversation: "el segundo" }, { segundos: seg + 60 }));
    await runtime.acciones.historial(LINE, parseAddress(GRUPO), null, 50);
    expect(fake.historial).toEqual([{ count: 50, at: T0, key: expect.objectContaining({ id: "B1", remoteJid: GRUPO, fromMe: false, participant: luis.lid }) }]);
    await runtime.acciones.historial(LINE, parseAddress(GRUPO), T0 + 1000, 20);
    expect(fake.historial[1]).toMatchObject({ count: 20, at: T0 + 60_000, key: { id: "B2" } });

    fake.emitRaw("messaging-history.set", { syncType: 6, messages: [
      { key: { id: "B0", remoteJid: GRUPO, fromMe: false }, participant: eva.lid, message: { conversation: "de hace un mes" }, messageTimestamp: seg - 30 * 86400 },
    ] });
    await quieto();
    expect(await mensaje("B0")).toMatchObject({ body: "de hace un mes", timestamp: new Date(T0 - 30 * 86400_000) });
  });
});

run("ficheros", () => {
  it("con la línea caída no se gasta un intento: se deja para luego", async () => {
    // La cola arranca antes que las líneas, y cada reinicio gastaba uno de todos los pendientes.
    let bajadas = 0;
    driver.downloadMedia = async () => (++bajadas === 1 ? null : { bytes: Buffer.from("foto"), mimeType: "image/jpeg" });
    await llegan(ana.mensaje(YO, ana.lid, "F1", { imageMessage: { mimetype: "image/jpeg" } }));
    const { id } = (await mensaje("F1"))!;
    type Trabajo = { cola: string; carga: { messageId: string; esperas?: number }; runAt: number | undefined };
    const trabajos: Trabajo[] = [];
    const encolar = queue.enqueue.bind(queue);
    queue.enqueue = ((cola: string, carga: Trabajo["carga"], o: { runAt?: number }) => {
      trabajos.push({ cola, carga, runAt: o.runAt });
      return encolar(cola, carga, o);
    }) as typeof queue.enqueue;
    const hasta = async (n: number) => { for (let i = 0; i < 200 && trabajos.length < n; i++) await new Promise((r) => setTimeout(r, 10)); };

    fake.emitConnection({ connection: "close" });
    await runtime.reintentarMedio(LINE, id);
    await hasta(2);
    expect(trabajos).toMatchObject([
      { cola: "inbound-media", carga: { messageId: id } }, { cola: "inbound-media", carga: { messageId: id, esperas: 1 } },
    ]);
    expect(trabajos[1]!.runAt! - Date.now()).toBeGreaterThan(10_000);
    expect(bajadas).toBe(1);
    expect((await mensaje("F1"))!.failureReason).toBeNull();

    // Cuando toca, con la línea ya de vuelta, se baja.
    fake.emitConnection({ connection: "open" });
    await encolar("inbound-media", trabajos[1]!.carga);
    for (let i = 0; i < 200 && !(await mensaje("F1"))!.mediaKey; i++) await new Promise((r) => setTimeout(r, 10));
    expect(await mensaje("F1")).toMatchObject({ mediaMime: "image/jpeg", mediaSize: 4 });
  });
});

run("credenciales", () => {
  type Claves = {
    set(d: Record<string, Record<string, unknown>>): Promise<void>;
    get(tipo: string, ids: string[]): Promise<Record<string, unknown>>;
  };
  const claves = () => (opcionesDelSocket["auth"] as { keys: Claves }).keys;

  it("se guardan selladas, una a una, y al reiniciar vuelven", async () => {
    await claves().set({
      session: { "51900111222.0": Buffer.from("sesión de Ana") },
      "lid-mapping": { "51900111222": "200000000000001" },
    });
    await new Promise((r) => setTimeout(r, 150));
    const filas = await h.db.select().from(authKeyTable).where(eq(authKeyTable.lineId, LINE));
    expect(filas.map((f) => `${f.type}/${f.keyId}`).sort()).toEqual(["lid-mapping/51900111222", "session/51900111222.0"]);
    expect(filas.every((f) => !Buffer.from(f.sealed).includes("Ana"))).toBe(true);

    await runtime.stop();
    await arrancar();
    const { "51900111222.0": sesion } = await claves().get("session", ["51900111222.0"]);
    expect(Buffer.from(sesion as Uint8Array).toString()).toBe("sesión de Ana");
    expect(await claves().get("lid-mapping", ["51900111222"])).toEqual({ "51900111222": "200000000000001" });
  });

  it("una clave copiada en el sitio de otra no se abre: no vale en otra sesión", async () => {
    await claves().set({ session: { a: Buffer.from("una"), b: Buffer.from("otra") } });
    await new Promise((r) => setTimeout(r, 150));
    await h.sql`UPDATE auth_key SET sealed = (SELECT sealed FROM auth_key WHERE line_id = ${LINE} AND key_id = 'a')
                WHERE line_id = ${LINE} AND key_id = 'b'`;
    await runtime.stop();
    await expect(arrancar()).rejects.toThrow(/clave incorrecta o contenido manipulado/);
  });

  it("cerrar sesión las borra todas, y volver a conectar pide el QR", async () => {
    await claves().set({ session: { a: Buffer.from("una") } });
    await new Promise((r) => setTimeout(r, 150));
    await runtime.logout(LINE);
    expect(await h.db.select().from(authKeyTable).where(eq(authKeyTable.lineId, LINE))).toEqual([]);
    expect(await h.db.select().from(authStateTable).where(eq(authStateTable.lineId, LINE))).toEqual([]);
    // Con la memoria del mismo proceso, que aún tiene la sesión vieja.
    await runtime.connect(LINE);
    expect(await claves().get("session", ["a"])).toEqual({});
  });
});

run("lo guardado como no compatible", () => {
  it("una reacción cifrada de un grupo de avisos se abre y deja de ser una burbuja", async () => {
    const secreto = Buffer.alloc(32, 9);
    await llegan(ana.mensaje(YO, GRUPO, "AV1", {
      conversation: "Corte de agua", messageContextInfo: { messageSecret: secreto },
    }));
    // Como la dejó la versión anterior: tal cual llegó, con la clave de dentro
    // escrita desde el lado de Luis, que creía que el mensaje era nuestro.
    const m = luis.reaccionCifrada(YO, GRUPO, "RC1", { id: "AV1", autor: ana, secreto }, "🙏", T0);
    Object.assign(m.message!.encReactionMessage!.targetMessageKey!, { fromMe: true, participant: undefined });
    const raw = { key: m.key, kind: "unknown", raw: aComoSeGuarda(m) };
    await h.db.insert(messageTable).values({
      id: "m-vieja", timestamp: new Date(T0), lineId: LINE, chatId: GRUPO, providerMessageId: "RC1",
      senderAddress: luis.lid, fromMe: false, kind: "unknown", state: "delivered", raw,
    });
    await h.db.insert(identityMapTable).values({ lineId: LINE, lid: MI_LID, phone: MI_PN }).onConflictDoNothing();

    expect(await runtime.releerIncompatibles()).toMatchObject({ leidos: expect.any(Number) });
    await quieto();
    expect(resumen(await reacciones("AV1"))).toEqual({ "🙏": 1 });
    expect((await mensaje("RC1"))!.kind).toBe("system");
  });
});
