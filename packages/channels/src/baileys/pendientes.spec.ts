import { afterEach, describe, expect, it, vi } from "vitest";
import { asLineId, type EventEnvelope } from "@omni/shared";
import { BaileysDriver } from "./driver.js";
import { createFakeSocket } from "./fake-socket.js";
import { seguirPidiendoPendientes } from "./pendientes.js";

/*
 * Desde el 1 de diciembre de 2026 las líneas salían «conectadas» y no
 * recibían nada: Baileys pedía UN lote de lo pendiente y WhatsApp se guardaba
 * el resto, incluido lo que llegaba en vivo. Y lo pendiente que sí llegaba
 * (marcado `offline`, entregado como `append`) se tiraba.
 */

const lotes = (nodos: { tag: string; content?: unknown }[]) =>
  nodos.filter((n) => n.tag === "ib"
    && JSON.stringify(n.content).includes("offline_batch")).length;

afterEach(() => { vi.useRealTimers(); });

describe("puesta al día de lo pendiente", () => {
  it("sigue pidiendo lotes hasta que WhatsApp dice que no queda nada", async () => {
    vi.useFakeTimers();
    const fake = createFakeSocket();
    const p = seguirPidiendoPendientes(fake.socket as never, { intervaloMs: 1000 });

    expect(p.recuperando()).toBe(true);
    fake.emitNodo("CB:ib,,offline_preview");
    await vi.advanceTimersByTimeAsync(3500);
    expect(lotes(fake.nodos)).toBe(3);

    fake.emitNodo("CB:ib,,offline");
    expect(p.recuperando()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(lotes(fake.nodos)).toBe(3);
  });

  it("no pide nada si WhatsApp no avisa de pendientes", async () => {
    vi.useFakeTimers();
    const fake = createFakeSocket();
    seguirPidiendoPendientes(fake.socket as never, { intervaloMs: 1000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(lotes(fake.nodos)).toBe(0);
  });

  it("deja de insistir pasado el máximo", async () => {
    vi.useFakeTimers();
    const fake = createFakeSocket();
    const p = seguirPidiendoPendientes(fake.socket as never, { intervaloMs: 1000, maximoMs: 2500 });
    fake.emitNodo("CB:ib,,offline_preview");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lotes(fake.nodos)).toBe(2);
    expect(p.recuperando()).toBe(false);
  });

  it("parar corta las peticiones", async () => {
    vi.useFakeTimers();
    const fake = createFakeSocket();
    const p = seguirPidiendoPendientes(fake.socket as never, { intervaloMs: 1000 });
    fake.emitNodo("CB:ib,,offline_preview");
    p.parar();
    await vi.advanceTimersByTimeAsync(5000);
    expect(lotes(fake.nodos)).toBe(0);
    expect(p.recuperando()).toBe(false);
  });
});

describe("lo pendiente que llega como append", () => {
  const LINE = asLineId("l1");

  async function conectado() {
    const fake = createFakeSocket();
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
      reconnectBaseMs: 10,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({ lineId: LINE, credentials: null, saveCredentials: async () => {}, config: { orgId: "org1" } });
    fake.emitConnection({ connection: "open" });
    await new Promise((r) => setTimeout(r, 20));
    return { fake, eventos };
  }

  const ajeno = (id: string, remoteJid = "51911111111@s.whatsapp.net") => ({
    key: { id, remoteJid, fromMe: false },
    message: { conversation: `hola ${id}` },
    messageTimestamp: 1_765_000_000,
  });

  const recibidos = (eventos: EventEnvelope[]) =>
    eventos.filter((e) => e.event === "message.received")
      .map((e) => (e.data as { key: { id: string } }).key.id);

  it("se guarda mientras el socket se pone al día", async () => {
    const { fake, eventos } = await conectado();
    fake.emitRaw("messages.upsert", { type: "append", messages: [ajeno("A1")] });
    await new Promise((r) => setTimeout(r, 20));
    expect(recibidos(eventos)).toEqual(["A1"]);
  });

  it("después de ponerse al día, un append ajeno sigue siendo relleno y se ignora", async () => {
    const { fake, eventos } = await conectado();
    fake.emitNodo("CB:ib,,offline");
    fake.emitRaw("messages.upsert", { type: "append", messages: [ajeno("A2")] });
    await new Promise((r) => setTimeout(r, 20));
    expect(recibidos(eventos)).toEqual([]);
  });

  it("ni los avisos de grupo ni los canales cuentan como pendientes", async () => {
    const { fake, eventos } = await conectado();
    fake.emitRaw("messages.upsert", {
      type: "append",
      messages: [
        { ...ajeno("G1", "123@g.us"), message: undefined, messageStubType: 27 },
        ajeno("N1", "120363000000000000@newsletter"),
      ],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(recibidos(eventos)).toEqual([]);
  });

  it("lo que llega en vivo sigue entrando como siempre", async () => {
    const { fake, eventos } = await conectado();
    fake.emitNodo("CB:ib,,offline");
    fake.emitRaw("messages.upsert", { type: "notify", messages: [ajeno("V1")] });
    await new Promise((r) => setTimeout(r, 20));
    expect(recibidos(eventos)).toEqual(["V1"]);
  });
});
