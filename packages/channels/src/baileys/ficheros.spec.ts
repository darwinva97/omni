import { afterEach, describe, expect, it, vi } from "vitest";
import { asLineId } from "@omni/shared";
import { BaileysDriver } from "./driver.js";
import { createFakeSocket } from "./fake-socket.js";

/*
 * Un fichero que WhatsApp ya no tiene se le pide al teléfono. El 25 de diciembre
 * de 2026, tras volver a enlazar una línea, cuatro de noviembre se quedaron
 * esperando su respuesta y no bajó ninguno más, tampoco los recién llegados.
 */

const LINE = asLineId("l1");
const RUTA = "/v/t62.7118-24/viejo.enc?ccb=11-4";
const video = (nodo: object) => ({
  key: { id: "V1", remoteJid: "200000000000001@lid", fromMe: false },
  message: { videoMessage: { mediaKey: Buffer.alloc(32, 7).toString("base64"), mimetype: "video/mp4", directPath: RUTA, ...nodo } },
});

/** Una línea conectada, con WhatsApp contestando `estado` a cada descarga. */
async function conDescarga(estado: number) {
  const pedidos: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    pedidos.push(String(url));
    return new Response(estado === 200 ? Buffer.alloc(64) : null, { status: estado });
  });
  const fake = createFakeSocket();
  const resubidas: string[] = [];
  Object.assign(fake.socket, {
    // Como un teléfono apagado: la petición sale y nadie contesta.
    updateMediaMessage: (m: { key: { id: string } }) => { resubidas.push(m.key.id); return new Promise(() => {}); },
  });
  const driver = new BaileysDriver({
    makeSocket: () => fake.socket, fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
    linkWaitMs: 0, reenvioMs: 30,
  });
  await driver.connect({ lineId: LINE, credentials: null, config: {}, saveCredentials: async () => {} });
  fake.emitConnection({ connection: "open" });
  return { driver, pedidos, resubidas };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("bajar un fichero", () => {
  it("si WhatsApp ya no lo tiene y el teléfono no contesta, se deja de esperar y se dice", async () => {
    const { driver, resubidas } = await conDescarga(410);
    await expect(driver.downloadMedia(LINE, video({ url: `https://mmg.whatsapp.net${RUTA}` })))
      .rejects.toThrow("el teléfono no ha vuelto a subir el fichero");
    expect(resubidas).toEqual(["V1"]);
  });

  it("sin `url` pero con su ruta también es un fichero: se pide al servidor de siempre", async () => {
    const { driver, pedidos } = await conDescarga(410);
    // Falla después, porque aquí no hay fichero que descifrar: lo que importa es que se ha pedido.
    await expect(driver.downloadMedia(LINE, video({}))).rejects.toThrow("el teléfono no ha vuelto");
    expect(pedidos[0]).toBe(`https://mmg.whatsapp.net${RUTA}`);
  });
});
