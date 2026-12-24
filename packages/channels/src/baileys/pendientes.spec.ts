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
    seguirPidiendoPendientes(fake.socket as never, { intervaloMs: 1000 });
    fake.emitNodo("CB:ib,,offline_preview");
    await vi.advanceTimersByTimeAsync(3500);
    expect(lotes(fake.nodos)).toBe(3);

    fake.emitNodo("CB:ib,,offline");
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

  it("deja de insistir si no llega nada, y sigue mientras llegue", async () => {
    // Con un tope fijo, tras semanas sin conexión se dejaba de pedir a medias.
    vi.useFakeTimers();
    const fake = createFakeSocket();
    seguirPidiendoPendientes(fake.socket as never, { intervaloMs: 1000, maximoMs: 2500 });
    fake.emitNodo("CB:ib,,offline_preview");
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      fake.emitNodo("CB:message", { attrs: { id: `P${i}`, offline: "0" } });
    }
    expect(lotes(fake.nodos)).toBe(6);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lotes(fake.nodos)).toBe(8);
  });

  it("parar corta las peticiones", async () => {
    vi.useFakeTimers();
    const fake = createFakeSocket();
    const p = seguirPidiendoPendientes(fake.socket as never, { intervaloMs: 1000 });
    fake.emitNodo("CB:ib,,offline_preview");
    p.parar();
    await vi.advanceTimersByTimeAsync(5000);
    expect(lotes(fake.nodos)).toBe(0);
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

  /** WhatsApp lo entrega marcado; Baileys lo cuenta después, cuando lo descifra. */
  const entrega = (fake: ReturnType<typeof createFakeSocket>, id: string): void => {
    fake.emitNodo("CB:message", { attrs: { id, offline: "0" } });
  };

  it("se guarda, aunque se descifre después de que WhatsApp diga que ya está todo", async () => {
    /*
     * El 24 de diciembre, tras catorce días sin conexión: WhatsApp entregó
     * veinte mil cosas en medio minuto, dijo que no quedaba nada, y Baileys
     * tardó una hora en descifrarlas. Todo lo recibido de esa hora se tiraba.
     */
    const { fake, eventos } = await conectado();
    entrega(fake, "A1");
    entrega(fake, "A2");
    fake.emitRaw("messages.upsert", { type: "append", messages: [ajeno("A1")] });
    fake.emitNodo("CB:ib,,offline");
    fake.emitRaw("messages.upsert", { type: "append", messages: [ajeno("A2")] });
    await new Promise((r) => setTimeout(r, 20));
    expect(recibidos(eventos)).toEqual(["A1", "A2"]);
  });

  it("un append ajeno que WhatsApp no tenía pendiente es relleno y se ignora", async () => {
    const { fake, eventos } = await conectado();
    fake.emitNodo("CB:message", { attrs: { id: "A3" } });
    fake.emitRaw("messages.upsert", { type: "append", messages: [ajeno("A3"), ajeno("A4")] });
    await new Promise((r) => setTimeout(r, 20));
    expect(recibidos(eventos)).toEqual([]);
  });

  it("el que no se pudo descifrar conserva su hora cuando lo repiten", async () => {
    // La copia llega con la hora de cuando se repite: lo de hace diez días salía como de ahora.
    const { fake, eventos } = await conectado();
    entrega(fake, "C1");
    fake.emitRaw("messages.upsert", { type: "append", messages: [
      { ...ajeno("C1"), message: undefined, messageStubType: 2, messageStubParameters: ["Bad MAC"] },
    ] });
    fake.emitRaw("messages.upsert", { type: "notify", messages: [
      { ...ajeno("C1"), messageTimestamp: 1_766_600_000 }, { ...ajeno("C2"), messageTimestamp: 1_766_600_001 },
    ] });
    await new Promise((r) => setTimeout(r, 20));
    expect(eventos.filter((e) => e.event === "message.received").map((e) => (e.data as { timestamp: number }).timestamp))
      .toEqual([1_765_000_000_000, 1_766_600_001_000]);
  });

  it("ni los avisos de grupo ni los canales cuentan como pendientes", async () => {
    const { fake, eventos } = await conectado();
    entrega(fake, "N1");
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
