import { describe, it, expect } from "vitest";
import { agruparReacciones, esUnEmoji, REACTOR_DESCONOCIDO, REACTOR_PROPIO } from "./reacciones.js";
import { contarVotos } from "./encuestas.js";

describe("reacciones de un mensaje", () => {
  const ana = "51900000001@s.whatsapp.net";
  const luis = "51900000002@s.whatsapp.net";

  it("junta por emoji, dice cuál es la mía y de quién son las demás", () => {
    expect(agruparReacciones([
      { reactor: ana, emoji: "👍", at: 1 },
      { reactor: REACTOR_PROPIO, emoji: "👍", at: 2 },
      { reactor: luis, emoji: "❤️", at: 3 },
    ], new Map([[ana, "Ana"]]))).toEqual([
      { emoji: "👍", cuantas: 2, mia: true, de: [{ address: ana, name: "Ana" }] },
      { emoji: "❤️", cuantas: 1, mia: false, de: [{ address: luis, name: "51900000002" }] },
    ]);
  });

  it("la más repetida va primero, y a igual número la que apareció antes", () => {
    const orden = agruparReacciones([
      { reactor: "a@lid", emoji: "😂", at: 1 },
      { reactor: "b@lid", emoji: "❤️", at: 2 },
      { reactor: "c@lid", emoji: "👍", at: 3 },
      { reactor: "d@lid", emoji: "👍", at: 4 },
    ]).map((r) => r.emoji);
    expect(orden).toEqual(["👍", "😂", "❤️"]);
  });

  it("una retirada no se enseña ni cuenta", () => {
    expect(agruparReacciones([{ reactor: ana, emoji: "", at: 5 }])).toEqual([]);
  });

  it("una de autor desconocido cuenta, pero no se atribuye a nadie", () => {
    expect(agruparReacciones([{ reactor: `${REACTOR_DESCONOCIDO}${ana}`, emoji: "🔥", at: 1 }]))
      .toEqual([{ emoji: "🔥", cuantas: 1, mia: false, de: [] }]);
  });
});

describe("qué vale como reacción", () => {
  it("cualquier emoji de WhatsApp, también los que se componen de varios", () => {
    for (const e of ["👍", "❤️", "👍🏽", "🏳️‍🌈", "👨‍👩‍👧‍👦", "👩🏽‍❤️‍💋‍👨🏿", "🇵🇪", "1️⃣"]) {
      expect(esUnEmoji(e), e).toBe(true);
    }
  });

  it("vacío la retira; dos emojis o un texto no son una reacción", () => {
    expect(esUnEmoji("")).toBe(true);
    for (const e of ["👍👍", "ok", "a", "7"]) expect(esUnEmoji(e), e).toBe(false);
  });
});

describe("recuento de una encuesta", () => {
  const yo = "51999888777@s.whatsapp.net";
  const encuesta = { question: "¿Qué día?", allowMultiple: true, options: ["Lunes", "Martes"] };

  it("cuenta votantes y no marcas, y separa lo mío de lo de los demás", () => {
    const r = contarVotos(encuesta, [
      { voter: yo, selected: [0, 1] },
      { voter: "1@lid", selected: [1] },
      // Lo retiró: ni vota ni cuenta como votante.
      { voter: "2@lid", selected: [] },
    ], new Set([yo]), new Map([["1@lid", "Ana"]]));
    expect(r.totalVotes).toBe(2);
    expect(r.options).toEqual([
      { name: "Lunes", votes: 1, mine: true, voters: [] },
      { name: "Martes", votes: 2, mine: true, voters: [{ address: "1@lid", name: "Ana" }] },
    ]);
  });

  it("reconoce el voto propio por cualquiera de sus direcciones", () => {
    const r = contarVotos(encuesta, [{ voter: "999@lid", selected: [0] }], new Set([yo, "999@lid"]));
    expect(r.options[0]).toMatchObject({ votes: 1, mine: true, voters: [] });
  });
});
