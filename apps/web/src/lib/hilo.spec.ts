import { describe, expect, it } from "vitest";
import type { Encuesta, Mensaje, Reaccion } from "./api";
import {
  aplicarAlHilo, conEnviado, conMiReaccion, conMiVoto, ponerAlDia, quienes,
} from "./hilo";

const CHAT = "120@g.us";
const T = Date.parse("2026-12-10T10:00:00Z");
const m = (id: string, over: Partial<Mensaje> = {}): Mensaje => ({
  id: `m-${id}`, providerMessageId: id, fromMe: false, kind: "text", body: `texto ${id}`,
  state: "delivered", timestamp: new Date(T).toISOString(), ...over,
});
const ana = { address: "51900111222@s.whatsapp.net", name: "Ana" };
const luis = { address: "51911222333@s.whatsapp.net", name: "Luis" };
const aplicar = (hilo: Mensaje[], evento: string, d: Record<string, unknown>) => aplicarAlHilo(hilo, evento, d, CHAT);

describe("reacciones y votos en vivo", () => {
  const reaccion = (reacciones: Reaccion[]) => ({ key: { id: "A" }, chatId: CHAT, reacciones });

  it("llegan enteras y sustituyen: repetirlas o cambiar de emoji no suma", () => {
    const pulgar = reaccion([{ emoji: "👍", cuantas: 1, mia: false, de: [ana] }]);
    let hilo = [m("A"), m("B")];
    hilo = aplicar(hilo, "message.reaction", pulgar);
    hilo = aplicar(hilo, "message.reaction", pulgar);
    expect(hilo[0]!.reacciones).toEqual([{ emoji: "👍", cuantas: 1, mia: false, de: [ana] }]);

    hilo = aplicar(hilo, "message.reaction", reaccion([{ emoji: "❤️", cuantas: 1, mia: false, de: [ana] }]));
    expect(hilo[0]!.reacciones).toEqual([{ emoji: "❤️", cuantas: 1, mia: false, de: [ana] }]);
    hilo = aplicar(hilo, "message.reaction", reaccion([]));
    expect(hilo[0]!.reacciones).toEqual([]);
    expect(hilo[1]!.reacciones).toBeUndefined();
  });

  it("se aplican por el mensaje, venga el chat como venga", () => {
    // WhatsApp nombra la misma conversación de dos formas.
    const d = { key: { id: "A", remoteJid: "777@lid" }, chatId: "otra-forma@s.whatsapp.net",
      reacciones: [{ emoji: "👍", cuantas: 1, mia: true, de: [] }] };
    expect(aplicar([m("A")], "message.reaction", d)[0]!.reacciones).toHaveLength(1);
  });

  it("un voto trae el recuento entero", () => {
    const poll: Encuesta = {
      question: "¿Vamos?", allowMultiple: false, totalVotes: 1,
      options: [{ name: "Sí", votes: 1, mine: false, voters: [ana] }, { name: "No", votes: 0, mine: false, voters: [] }],
    };
    const hilo = aplicar([m("A", { kind: "poll", poll: { ...poll, totalVotes: 7 } })], "poll.vote",
      { key: { id: "A" }, chatId: CHAT, poll: { id: "A", ...poll } });
    expect(hilo[0]!.poll).toMatchObject({ totalVotes: 1, options: [{ voters: [ana] }, {}] });
  });

  it("de un mensaje que no está cargado no hace nada, ni repinta", () => {
    const hilo = [m("B")];
    expect(aplicar(hilo, "message.reaction", reaccion([]))).toBe(hilo);
  });
});

describe("mensajes en vivo", () => {
  const llega = (id: string, over: Record<string, unknown> = {}) => ({
    key: { id, remoteJid: "777@lid", participant: "9@lid", fromMe: false }, messageId: `m-l1-${id}`, chatId: CHAT,
    kind: "text", text: `texto ${id}`, timestamp: T + 1000, senderName: "Ana", ...over,
  });

  it("entra con el mismo identificador que al recargar, una vez", () => {
    let hilo = aplicar([], "message.received", llega("A"));
    hilo = aplicar(hilo, "message.received", llega("A"));
    expect(hilo).toHaveLength(1);
    expect(hilo[0]).toMatchObject({ id: "m-l1-A", providerMessageId: "A", senderName: "Ana", senderAddress: "9@lid" });
  });

  it("el de otra conversación no entra", () => {
    const hilo: Mensaje[] = [];
    expect(aplicar(hilo, "message.received", llega("A", { chatId: "otro@g.us" }))).toBe(hilo);
  });

  it("una encuesta llega ya con sus opciones", () => {
    const poll = { question: "¿Vamos?", allowMultiple: false, totalVotes: 0, options: [] };
    expect(aplicar([], "message.received", llega("A", { kind: "poll", poll }))[0]!.poll).toEqual(poll);
  });

  it("lo que llega tarde va donde le toca; una respuesta inmediata, detrás", () => {
    const hilo = [m("A", { timestamp: new Date(T).toISOString() }), m("C", { timestamp: new Date(T + 3600_000).toISOString() })];
    expect(aplicar(hilo, "message.received", llega("B", { timestamp: T + 1800_000 })).map((x) => x.providerMessageId))
      .toEqual(["A", "B", "C"]);
    // WhatsApp da la hora sin milésimas: la respuesta «es» anterior por un pelo.
    const mio = [m("X", { fromMe: true, timestamp: new Date(T + 5_700).toISOString() })];
    expect(aplicar(mio, "message.received", llega("Y", { timestamp: T + 5_000 })).map((x) => x.providerMessageId))
      .toEqual(["X", "Y"]);
  });

  it("un mensaje propio: el eco completa el que ya se pintó, no añade otro", () => {
    const enviado = m("?", { id: "m-panel-1", providerMessageId: null, clientMessageId: "panel-1", fromMe: true, state: "queued" });
    const eco = { ...llega("3EB0", { messageId: "m-panel-1", clientMessageId: "panel-1" }), key: { id: "3EB0", fromMe: true } };
    let hilo = aplicar([enviado], "message.sent", eco);
    expect(hilo).toHaveLength(1);
    expect(hilo[0]).toMatchObject({ providerMessageId: "3EB0", state: "sent" });

    // Y si el eco llega ANTES que la respuesta de la API, tampoco.
    const cita = { id: "A", fromMe: false, senderName: "Ana", kind: "text", body: "¿?", thumbUrl: null, disponible: true };
    hilo = conEnviado(aplicar([], "message.sent", eco), { ...enviado, replyTo: cita });
    expect(hilo).toHaveLength(1);
    expect(hilo[0]).toMatchObject({ providerMessageId: "3EB0", state: "sent", replyTo: cita });
  });
});

describe("estados, ediciones y ficheros", () => {
  const mio = m("A", { fromMe: true, state: "sent", clientMessageId: "c1" });

  it("un acuse atrasado no hace retroceder, y vale por cualquiera de los dos identificadores", () => {
    let hilo = aplicar([mio], "message.receipt", { key: { id: "A" }, state: "read" });
    hilo = aplicar(hilo, "message.receipt", { key: { id: "A" }, state: "delivered" });
    expect(hilo[0]!.state).toBe("read");
    const sinId = { ...mio, providerMessageId: null, state: "queued" };
    expect(aplicar([sinId], "message.receipt", { key: { id: "A" }, clientMessageId: "c1", state: "sent" })[0])
      .toMatchObject({ state: "sent", providerMessageId: "A" });
  });

  it("uno que falla dice por qué, y puede volver a salir", () => {
    let hilo = aplicar([mio], "message.failed", { clientMessageId: "c1", reason: "sin conexión" });
    expect(hilo[0]).toMatchObject({ state: "failed", failureReason: "sin conexión" });
    hilo = aplicar(hilo, "message.receipt", { key: { id: "A" }, state: "sent" });
    expect(hilo[0]).toMatchObject({ state: "sent", failureReason: null });
  });

  it("una edición cambia el texto; un fichero que llega o que falla, solo el fichero", () => {
    const foto = m("F", { kind: "image", body: "pie" });
    expect(aplicar([foto], "message.updated", { key: { id: "F" }, text: "otro", editedAt: "2026-12-10T10:01:00Z" })[0])
      .toMatchObject({ body: "otro", editedAt: "2026-12-10T10:01:00Z" });
    const media = { url: "https://x/f.jpg", mimeType: "image/jpeg", fileName: null, size: 3 };
    const con = aplicar([{ ...foto, mediaError: "antes" }], "message.updated", { key: { id: "F" }, media });
    expect(con[0]).toMatchObject({ body: "pie", media, mediaError: null });
    expect(aplicar([foto], "message.updated", { key: { id: "F" }, mediaError: "caducó" })[0]!.mediaError).toBe("caducó");
  });

  it("uno retirado se marca y no desaparece", () => {
    expect(aplicar([mio], "message.deleted", { key: { id: "A" } })[0]).toMatchObject({ deleted: true, body: "texto A" });
  });
});

describe("ponerse al día al volver", () => {
  const en = (id: string, min: number, over: Partial<Mensaje> = {}) =>
    m(id, { timestamp: new Date(T + min * 60_000).toISOString(), ...over });

  it("lo pedido manda, y se conserva lo antiguo y lo que está saliendo", () => {
    const hilo = [en("A", 0), en("B", 5, { reacciones: [] }), en("Z", 9, { fromMe: true, state: "queued", providerMessageId: null })];
    const reacciones = [{ emoji: "👍", cuantas: 1, mia: false, de: [ana] }];
    const pedidos = [en("B", 5, { reacciones }), en("C", 8)];
    const dia = ponerAlDia(hilo, pedidos, 100);
    expect(dia.map((x) => x.id)).toEqual(["m-A", "m-B", "m-C", "m-Z"]);
    // Es donde se recupera la reacción que llegó mientras no había conexión.
    expect(dia[1]!.reacciones).toEqual(reacciones);
  });

  it("lo que ya no está en el servidor se va: vaciaron el chat o lo borraron", () => {
    expect(ponerAlDia([en("A", 0), en("B", 5), en("C", 8)], [en("A", 0), en("C", 8)], 100).map((x) => x.id))
      .toEqual(["m-A", "m-C"]);
  });

  it("si han pasado más de los que caben, lo viejo se suelta en vez de esconder un hueco", () => {
    const pedidos = [en("X", 500), en("Y", 501)];
    expect(ponerAlDia([en("A", 0)], pedidos, 2).map((x) => x.id)).toEqual(["m-X", "m-Y"]);
    expect(ponerAlDia([en("A", 0)], pedidos, 100).map((x) => x.id)).toEqual(["m-A", "m-X", "m-Y"]);
  });
});

describe("lo mío, antes de que conteste el servidor", () => {
  it("cambiar de emoji descuenta el anterior y se junta con los demás", () => {
    const antes: Reaccion[] = [
      { emoji: "👍", cuantas: 2, mia: true, de: [ana] }, { emoji: "❤️", cuantas: 1, mia: false, de: [luis] },
    ];
    expect(conMiReaccion(antes, "❤️")).toEqual([
      { emoji: "👍", cuantas: 1, mia: false, de: [ana] }, { emoji: "❤️", cuantas: 2, mia: true, de: [luis] },
    ]);
    expect(conMiReaccion(antes, "")).toEqual([
      { emoji: "👍", cuantas: 1, mia: false, de: [ana] }, { emoji: "❤️", cuantas: 1, mia: false, de: [luis] },
    ]);
    // La última que quedaba desaparece, no se queda en cero.
    expect(conMiReaccion([{ emoji: "👍", cuantas: 1, mia: true, de: [] }], "")).toEqual([]);
    expect(conMiReaccion(undefined, "🙏")).toEqual([{ emoji: "🙏", cuantas: 1, mia: true, de: [] }]);
  });

  it("votar cuenta una persona, no una marca", () => {
    const e: Encuesta = { question: "?", allowMultiple: true, totalVotes: 1, options: [
      { name: "A", votes: 1, mine: false, voters: [ana] }, { name: "B", votes: 0, mine: false, voters: [] },
    ] };
    const votada = conMiVoto(e, ["A", "B"]);
    expect(votada).toMatchObject({ totalVotes: 2, options: [{ votes: 2, mine: true }, { votes: 1, mine: true }] });
    expect(conMiVoto(votada, [])).toMatchObject({ totalVotes: 1, options: [{ votes: 1, mine: false }, { votes: 0, mine: false }] });
  });
});

describe("quién ha sido", () => {
  it("se dice como lo diría una persona", () => {
    expect(quienes(false, [ana], 1)).toBe("Ana");
    expect(quienes(true, [ana, luis], 3)).toBe("Tú, Ana y Luis");
    expect(quienes(true, [], 1)).toBe("Tú");
    expect(quienes(false, Array.from({ length: 20 }, (_, i) => ({ name: `P${i}` })), 20)).toBe("P0, P1, P2, P3, P4 y 15 más");
    // De una guardada sin saber de quién era.
    expect(quienes(false, [], 1)).toBe("Alguien");
    expect(quienes(false, [ana], 2)).toBe("Ana y 1 más");
  });
});
