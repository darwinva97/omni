import { describe, it, expect } from "vitest";
import { proto, WAMessageStatus } from "baileys";
import { ackToState, estadoDeRecibo, horaDeRecibo } from "./acuses.js";

describe("acuses de WhatsApp", () => {
  it("traduce cada estado de Baileys por su NOMBRE, no por un número a mano", () => {
    /*
     * La versión anterior de esta prueba afirmaba 1 = enviado, 2 = entregado,
     * 3 = leído. Esa es la escala de whatsapp-web.js; la de Baileys empieza en
     * PENDING y va una por detrás. Todo salía un puesto por delante —lo
     * entregado como leído, lo leído como reproducido— y la prueba lo daba por
     * bueno porque repetía el error del código.
     */
    expect(ackToState(WAMessageStatus.ERROR)).toBe("failed");
    expect(ackToState(WAMessageStatus.SERVER_ACK)).toBe("sent");
    expect(ackToState(WAMessageStatus.DELIVERY_ACK)).toBe("delivered");
    expect(ackToState(WAMessageStatus.READ)).toBe("read");
    expect(ackToState(WAMessageStatus.PLAYED)).toBe("played");
  });

  it("«pendiente» no es un avance: todavía no lo tiene nadie", () => {
    expect(ackToState(WAMessageStatus.PENDING)).toBeNull();
  });

  it("la escala es la del protocolo", () => {
    // Si una versión de la librería la cambiara, los acuses se correrían otra vez.
    expect(WAMessageStatus).toEqual(proto.WebMessageInfo.Status);
    expect([WAMessageStatus.SERVER_ACK, WAMessageStatus.DELIVERY_ACK, WAMessageStatus.READ, WAMessageStatus.PLAYED])
      .toEqual([2, 3, 4, 5]);
  });

  it("un código desconocido no inventa un estado", () => {
    expect(ackToState(99)).toBeNull();
    expect(ackToState(null)).toBeNull();
    expect(ackToState(undefined)).toBeNull();
  });

  it("de un acuse cuenta lo más lejos que llegó, con su hora en milisegundos", () => {
    expect(estadoDeRecibo({ receiptTimestamp: 10 })).toBe("delivered");
    expect(estadoDeRecibo({ receiptTimestamp: 10, readTimestamp: 20 })).toBe("read");
    expect(estadoDeRecibo({ readTimestamp: 20, playedTimestamp: 30 })).toBe("played");
    expect(horaDeRecibo({ receiptTimestamp: 10, readTimestamp: 20 })).toBe(20_000);
    // Releído de la base llega como texto.
    expect(horaDeRecibo({ receiptTimestamp: "1800000000" })).toBe(1_800_000_000_000);
  });
});
