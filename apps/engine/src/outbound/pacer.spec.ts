import { describe, it, expect } from "vitest";
import { SendPacer } from "./pacer.js";

describe("marcapasos de envío", () => {
  const harness = (rate: number) => {
    let now = 1_000_000;
    const slept: number[] = [];
    const pacer = new SendPacer({
      now: () => now,
      sleep: async (ms) => { slept.push(ms); now += ms; },
    });
    return { pacer, slept, advance: (ms: number) => { now += ms; }, rate };
  };

  it("el primer envío no espera", async () => {
    const h = harness(12);
    expect(await h.pacer.pace("l1", 12)).toBe(0);
  });

  it("espacia los envíos al ritmo configurado", async () => {
    // 12 por minuto = uno cada 5 segundos.
    const h = harness(12);
    await h.pacer.pace("l1", 12);
    expect(await h.pacer.pace("l1", 12)).toBe(5000);
    expect(await h.pacer.pace("l1", 12)).toBe(5000);
  });

  it("no espera si ya pasó el intervalo", async () => {
    const h = harness(12);
    await h.pacer.pace("l1", 12);
    h.advance(9000);
    expect(await h.pacer.pace("l1", 12)).toBe(0);
  });

  it("cada línea lleva su propio ritmo", async () => {
    const h = harness(12);
    await h.pacer.pace("l1", 12);
    expect(await h.pacer.pace("l2", 12)).toBe(0);
  });

  it("ritmo cero o negativo desactiva la espera", async () => {
    const h = harness(0);
    await h.pacer.pace("l1", 0);
    expect(await h.pacer.pace("l1", 0)).toBe(0);
  });

  it("un ritmo alto espacia menos", async () => {
    const h = harness(60);
    await h.pacer.pace("l1", 60);
    expect(await h.pacer.pace("l1", 60)).toBe(1000);
  });

  it("con margen, unos pocos salen seguidos y luego vuelve al ritmo", async () => {
    // Quien contesta a mano manda varias frases seguidas: esperaba cinco
    // segundos entre una y otra después de darle a enviar.
    const h = harness(12);
    const esperas = [];
    for (let i = 0; i < 6; i++) esperas.push(await h.pacer.pace("l1", 12, 3));
    expect(esperas).toEqual([0, 0, 0, 5000, 5000, 5000]);
  });

  it("el margen se recupera callando, y a la larga el ritmo es el mismo", async () => {
    const h = harness(12);
    for (let i = 0; i < 3; i++) await h.pacer.pace("l1", 12, 3);
    h.advance(10_000); // dos huecos de cinco segundos
    expect([await h.pacer.pace("l1", 12, 3), await h.pacer.pace("l1", 12, 3), await h.pacer.pace("l1", 12, 3)])
      .toEqual([0, 0, 5000]);
  });

  it("lo que manda un programa no aprovecha el margen de una persona", async () => {
    const h = harness(12);
    await h.pacer.pace("l1", 12, 3);
    await h.pacer.pace("l1", 12, 3);
    expect(await h.pacer.pace("l1", 12)).toBe(10_000);
  });
});
