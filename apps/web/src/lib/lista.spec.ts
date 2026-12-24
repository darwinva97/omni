import { describe, expect, it } from "vitest";
import type { Chat } from "./api";
import { adelanto, aplicarALista, ponerListaAlDia } from "./lista";

const T = Date.parse("2026-12-10T10:00:00Z");
const chat = (address: string, over: Partial<Chat> = {}): Chat => ({
  address, kind: "pn", displayName: address, title: null, savedName: null, pushName: null, avatarUrl: null,
  phone: null, lastMessageAt: new Date(T).toISOString(), unreadCount: 0, ultimo: "antes", ultimoPropio: false, ...over,
});
const llega = (chatId: string, over: Record<string, unknown> = {}) =>
  ({ chatId, key: { id: "M" }, kind: "text", text: "hola", timestamp: T + 1000, ...over });

describe("la lista en vivo", () => {
  it("lo que llega sube, con su adelanto y los pendientes que cuenta el servidor", () => {
    const lista = aplicarALista([chat("a"), chat("b", { unreadCount: 3 })], "message.received", llega("b", { unreadCount: 7 }), null);
    expect(lista.map((c) => c.address)).toEqual(["b", "a"]);
    expect(lista[0]).toMatchObject({ ultimo: "hola", ultimoPropio: false, unreadCount: 7 });
  });

  it("la que se está mirando no acumula", () => {
    expect(aplicarALista([chat("a")], "message.received", llega("a", { unreadCount: 1 }), "a")[0]!.unreadCount).toBe(0);
  });

  it("una reacción, un voto o un acuse no la mueven", () => {
    const lista = [chat("a"), chat("b")];
    for (const e of ["message.reaction", "poll.vote", "message.receipt", "message.updated"]) {
      expect(aplicarALista(lista, e, llega("b"), null), e).toBe(lista);
    }
  });

  it("lo que llega tarde cuenta como pendiente y no se pone de último", () => {
    const [c] = aplicarALista([chat("a")], "message.received", llega("a", { timestamp: T - 3600_000, unreadCount: 1 }), null);
    expect(c).toMatchObject({ ultimo: "antes", unreadCount: 1, lastMessageAt: new Date(T).toISOString() });
  });

  it("lo leído y lo silenciado en el teléfono se ven aquí, y lo repetido no repinta", () => {
    let lista = [chat("a", { unreadCount: 5 })];
    lista = aplicarALista(lista, "chat.read", { chatId: "a", unreadCount: 2 }, null);
    expect(lista[0]!.unreadCount).toBe(2);
    expect(aplicarALista(lista, "chat.read", { chatId: "a", unreadCount: 2 }, null)).toBe(lista);
    lista = aplicarALista(lista, "chat.updated", { chatId: "a", mutedUntil: T, archived: true }, null);
    expect(lista[0]).toMatchObject({ mutedUntil: new Date(T).toISOString(), archived: true, unreadCount: 2 });
  });
});

describe("la lista puesta al día", () => {
  const vieja = [chat("a"), chat("b", { unreadCount: 1 }), chat("c")];

  it("con todas, es la que dice el servidor: las que no vengan ya no existen", () => {
    expect(ponerListaAlDia(vieja, [chat("b"), chat("a")], 200).map((c) => c.address)).toEqual(["b", "a"]);
  });

  it("con solo las últimas, esas mandan y las demás siguen", () => {
    const nueva = chat("d", { lastMessageAt: new Date(T + 5000).toISOString() });
    const lista = ponerListaAlDia(vieja, [nueva, chat("b", { unreadCount: 4, lastMessageAt: new Date(T + 1000).toISOString() })], 2);
    expect(lista.map((c) => [c.address, c.unreadCount])).toEqual([["d", 0], ["b", 4], ["a", 0], ["c", 0]]);
  });
});

describe("el adelanto", () => {
  it("dice qué es lo que no es texto, y a quién se menciona", () => {
    expect(adelanto({ kind: "image", text: null })).toBe("Foto");
    expect(adelanto({ kind: "text", text: "hola @120238196658384", mentionNames: { "120238196658384": "Ana" } })).toBe("hola @Ana");
    expect(adelanto({ kind: "contact", text: "BEGIN:VCARD", contacts: [{ name: "Luis" }] })).toBe("Contacto: Luis");
    expect(adelanto({ kind: "poll", text: "¿Vamos?" })).toBe("¿Vamos?");
  });
});
