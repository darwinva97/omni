import { describe, expect, it } from "vitest";
import { proto } from "baileys";
import { asLineId, type EventEnvelope } from "@omni/shared";
import { contenido, messageKind } from "./contenido.js";
import { BaileysDriver } from "./driver.js";
import { createFakeSocket } from "./fake-socket.js";

/*
 * Un sticker con audio, con la forma en que llega de verdad (7 de diciembre de
 * 2026): un envoltorio `audioStickerMessage` con un sticker de siempre dentro,
 * y el sonido en su `audioMessage`. Sin desenvolver salía como «Mensaje no
 * compatible».
 */
const comoLlega = () => ({
  key: { id: "ACEA0120", remoteJid: "248975076663346@lid", fromMe: false },
  messageTimestamp: 1_796_670_857,
  message: {
    messageContextInfo: { deviceListMetadataVersion: 2 },
    audioStickerMessage: {
      message: {
        stickerMessage: {
          mimetype: "image/webp", isAnimated: true, directPath: "/v/t62.15575-24/s.enc",
          audioMessage: {
            mimetype: "audio/ogg; codecs=opus", seconds: 5, directPath: "/v/t62.7114-24/a.enc",
          },
        },
      },
    },
  },
});

describe("sticker con audio", () => {
  it("es un sticker con su sonido dentro", () => {
    const m = comoLlega();
    const sticker = contenido(m)?.["stickerMessage"] as { audioMessage?: { seconds?: number } };
    expect(sticker.audioMessage?.seconds).toBe(5);
    expect(messageKind(m as never)).toBe("sticker");
  });

  it("el protocolo de la librería lo conoce: no se pierde al releerlo de la base", () => {
    // Un campo que `proto` no conoce desaparece al pasar por él, sin avisar.
    const m = { message: proto.Message.fromObject(comoLlega().message) };
    expect(messageKind(m as never)).toBe("sticker");
    expect((contenido(m)?.["stickerMessage"] as { audioMessage?: { seconds?: number } }).audioMessage?.seconds)
      .toBe(5);
  });

  it("llega a la ingesta como sticker, no como mensaje no compatible", async () => {
    const fake = createFakeSocket();
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({
      lineId: asLineId("l-sticker-audio"), credentials: null, saveCredentials: async () => {},
      config: { orgId: "org1" },
    });
    fake.emitConnection({ connection: "open" });
    fake.emitRaw("messages.upsert", { type: "notify", messages: [comoLlega()] });
    await new Promise((r) => setTimeout(r, 20));

    const recibido = eventos.find((e) => e.event === "message.received");
    expect((recibido?.data as { kind?: string } | undefined)?.kind).toBe("sticker");
  });
});
