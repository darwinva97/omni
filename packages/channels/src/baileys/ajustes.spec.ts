import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proto } from "baileys";
import { asLineId } from "@omni/shared";
import { BaileysDriver } from "./driver.js";
import { createFakeSocket } from "./fake-socket.js";

/*
 * El 24 de diciembre de 2026, una línea que volvía tras catorce días no podía
 * archivar ni silenciar: el teléfono había cambiado la clave de los ajustes, el
 * mensaje que la traía no se pudo abrir, y Baileys no la pide.
 */

const LINE = asLineId("l1");
const ESPERA = 10_000;
const DIA = 24 * 3600_000;
/** Un identificador de verdad: dos bytes del dispositivo y cuatro de la vuelta. */
const id = (vuelta: number): string => {
  const b = Buffer.alloc(6);
  b.writeUInt32BE(vuelta, 2);
  return b.toString("base64");
};
const CLAVE = { keyData: Buffer.alloc(32, 7), timestamp: 1 };

interface Llaves {
  get(tipo: string, ids: string[]): Promise<Record<string, unknown>>;
  set(d: Record<string, Record<string, unknown>>): Promise<void>;
}

/** Una línea conectada. `vinculada`: si ya había terminado su primera carga. */
async function conLinea({ vinculada = true } = {}) {
  const fake = createFakeSocket({ id: "51999888777:4@s.whatsapp.net", name: "Prueba" });
  Object.assign(fake.socket.authState.creds, { accountSyncCounter: vinculada ? 1 : 0 });
  let llaves: Llaves | null = null;
  const driver = new BaileysDriver({
    makeSocket: (o) => { llaves = o.auth.keys as never; return fake.socket; },
    fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
    linkWaitMs: 0, ajustesMs: ESPERA,
  });
  await driver.connect({
    lineId: LINE, credentials: null, config: { orgId: "org1" }, saveCredentials: async () => {},
  });
  const abrir = (): void => { fake.emitConnection({ connection: "open" }); };
  abrir();
  return {
    fake, driver, abrir, llaves: llaves! as Llaves,
    cerrar: () => { fake.emitConnection({ connection: "close" }); },
    /** El teléfono reparte una clave: Baileys la guarda y avisa. */
    llega: async (vuelta: number) => {
      await llaves!.get("app-state-sync-key", [id(vuelta)]);
      await llaves!.set({ "app-state-sync-key": { [id(vuelta)]: CLAVE } });
      fake.emitRaw("creds.update", { myAppStateKeyId: id(vuelta) });
    },
    /** Las claves que se le han pedido al teléfono, petición a petición. */
    pedidas: () => fake.relayed.map(({ message }) =>
      ((message as proto.IMessage).protocolMessage?.appStateSyncKeyRequest?.keyIds ?? [])
        .map((k) => Buffer.from(k.keyId!).toString("base64"))),
  };
}

const pasan = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("la clave de los ajustes que falta", () => {
  it("se le pide al teléfono, como hace WhatsApp Web", async () => {
    const { fake, llaves, pedidas } = await conLinea();
    await llaves.get("app-state-sync-key", [id(16921), `${id(16921)}.1`, `${id(16921)}.2`]);
    await pasan(ESPERA);

    expect(pedidas()).toEqual([[id(16921)]]);
    // Va al propio teléfono, sin número de dispositivo, y no es un mensaje de nadie.
    expect(fake.relayed[0]).toMatchObject({
      jid: "51999888777@s.whatsapp.net",
      message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST } },
      options: { additionalAttributes: { category: "peer" } },
    });
  });

  it("si llega sola mientras tanto, no se pide", async () => {
    // Al vincular una línea, la clave viene de camino.
    const { llega, pedidas } = await conLinea();
    await llega(16921);
    await pasan(ESPERA * 3);
    expect(pedidas()).toEqual([]);
  });

  it("se pide una vez, no cada vez que Baileys la busca; y otra al día siguiente", async () => {
    const { llaves, pedidas } = await conLinea();
    for (let i = 0; i < 5; i++) {
      await llaves.get("app-state-sync-key", [id(16921)]);
      await pasan(60_000);
    }
    expect(pedidas()).toHaveLength(1);
    await pasan(DIA);
    await llaves.get("app-state-sync-key", [id(16921)]);
    await pasan(ESPERA);
    expect(pedidas()).toHaveLength(2);
  });

  it("sin conexión no se pide: queda para cuando vuelva", async () => {
    const { abrir, cerrar, llaves, pedidas } = await conLinea();
    await llaves.get("app-state-sync-key", [id(16921)]);
    cerrar();
    await pasan(ESPERA);
    expect(pedidas()).toEqual([]);
    abrir();
    await pasan(ESPERA);
    expect(pedidas()).toEqual([[id(16921)]]);
  });

  it("si la petición no sale, se repite al volver", async () => {
    const { fake, abrir, cerrar, llaves, pedidas } = await conLinea();
    await llaves.get("app-state-sync-key", [id(16921)]);
    fake.failWith = new Error("Connection Closed");
    await pasan(ESPERA);
    fake.failWith = null;
    cerrar();
    abrir();
    await pasan(ESPERA);
    expect(pedidas()).toEqual([[id(16921)]]);
  });

  it("cuando llega, se trae lo que había cambiado, aunque se haya reconectado", async () => {
    const { fake, abrir, cerrar, llaves, llega } = await conLinea();
    await pasan(ESPERA);
    await llaves.get("app-state-sync-key", [id(16921)]);
    await pasan(ESPERA);
    // Baileys olvida qué tenía bloqueado en cada reconexión: no se puede contar con él.
    cerrar();
    abrir();
    await pasan(ESPERA);
    expect(fake.ajustesTraidos).toHaveLength(1);

    await llega(16921);
    await pasan(ESPERA);
    expect(fake.ajustesTraidos).toHaveLength(2);
    // Una clave que nadie echaba en falta la gestiona Baileys.
    await llega(16922);
    await pasan(ESPERA);
    expect(fake.ajustesTraidos).toHaveLength(2);
  });
});

describe("al arrancar", () => {
  it("se trae los cambios una vez, no en cada reconexión", async () => {
    // Lo hecho en el teléfono con Omni parado no lo repite nadie.
    const { fake, abrir, cerrar } = await conLinea();
    expect(fake.ajustesTraidos).toEqual([]);
    await pasan(ESPERA);
    expect(fake.ajustesTraidos).toEqual([
      { colecciones: expect.arrayContaining(["regular_low", "regular_high", "critical_unblock_low"]) as never, primera: false },
    ]);
    cerrar();
    abrir();
    await pasan(ESPERA * 3);
    expect(fake.ajustesTraidos).toHaveLength(1);
  });

  it("recién vinculada los trae Baileys con el historial: no se le adelanta", async () => {
    const { fake } = await conLinea({ vinculada: false });
    await pasan(ESPERA * 3);
    expect(fake.ajustesTraidos).toEqual([]);
  });

  it("si se cae antes de acabar, se repite al volver", async () => {
    const { fake, abrir, cerrar } = await conLinea();
    let soltar!: () => void;
    const lenta = new Promise<void>((r) => { soltar = r; });
    const traer = fake.socket.resyncAppState;
    (fake.socket as { resyncAppState: unknown }).resyncAppState = async (...a: Parameters<typeof traer>) => {
      await lenta;
      return traer(...a);
    };
    await pasan(ESPERA);
    cerrar();
    soltar();
    await pasan(0);
    (fake.socket as { resyncAppState: unknown }).resyncAppState = traer;
    abrir();
    await pasan(ESPERA);
    expect(fake.ajustesTraidos).toHaveLength(2);
  });

  it("al desconectar la línea no queda nada programado", async () => {
    const { fake, driver, llaves, pedidas } = await conLinea();
    await llaves.get("app-state-sync-key", [id(16921)]);
    await driver.disconnect(LINE);
    await pasan(DIA);
    expect(fake.ajustesTraidos).toEqual([]);
    expect(pedidas()).toEqual([]);
  });
});
