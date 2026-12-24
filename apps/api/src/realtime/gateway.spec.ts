import { describe, it, expect } from "vitest";
import { MemoryBus, MemoryKv } from "@omni/platform";
import type { EventEnvelope } from "@omni/shared";
import { CIERRE_LENTA, RealtimeGateway, pasaSuscripcion, parseMensajeCliente, visibleFor, SUSCRIPCION_TODO } from "./gateway.js";
import { issueTicket, redeemTicket } from "./tickets.js";
import type { TicketPayload } from "./tickets.js";

const evento = (over: Partial<EventEnvelope> = {}): EventEnvelope => ({
  id: "e1", event: "message.received", orgId: "org1", lineId: "l1",
  timestamp: Date.now(),
  data: { key: { id: "m1", remoteJid: "51999000111@s.whatsapp.net", fromMe: false }, text: "hola" },
  ...over,
});

const billete = (over: Partial<TicketPayload> = {}): TicketPayload => ({
  orgId: "org1", kind: "api-key", apiKeyId: "k1",
  allowedLines: [], allowedChats: [], ...over,
});

describe("qué puede ver una conexión", () => {
  it("nunca eventos de otra organización", () => {
    expect(visibleFor(billete(), evento({ orgId: "otra" }))).toBe(false);
  });

  it("respeta el alcance por línea", () => {
    const b = billete({ allowedLines: ["l1"] });
    expect(visibleFor(b, evento({ lineId: "l1" }))).toBe(true);
    expect(visibleFor(b, evento({ lineId: "l2" }))).toBe(false);
  });

  it("respeta el alcance por chat", () => {
    const b = billete({ allowedChats: ["51999000111@s.whatsapp.net"] });
    expect(visibleFor(b, evento())).toBe(true);
    expect(visibleFor(b, evento({
      data: { key: { remoteJid: "51900000000@s.whatsapp.net" } },
    }))).toBe(false);
  });

  it("un cambio de conversación se filtra por su chat", () => {
    const b = billete({ allowedChats: ["51999000111@s.whatsapp.net"] });
    const conversacion = (chatId: string) => evento({
      event: "conversation.updated", data: { id: "conv-1", chatId, status: "resolved" },
    });
    expect(visibleFor(b, conversacion("51999000111@s.whatsapp.net"))).toBe(true);
    expect(visibleFor(b, conversacion("51900000000@s.whatsapp.net"))).toBe(false);
  });

  it("una nota interna no llega a una clave acotada a chats, ni de su propio chat", () => {
    const b = billete({ allowedChats: ["51999000111@s.whatsapp.net"] });
    const nota = evento({
      event: "note.created", data: { id: "nota-1", chatId: "51999000111@s.whatsapp.net", body: "ojo" },
    });
    expect(visibleFor(b, nota)).toBe(false);
    expect(visibleFor(billete(), nota)).toBe(true);
  });

  it("un evento sin chat identificable NO se entrega a una credencial acotada", () => {
    // El estado de la sesión no pertenece a ningún chat. En la duda, no se
    // enseña: es el mismo criterio que en el guard REST.
    const b = billete({ allowedChats: ["51999000111@s.whatsapp.net"] });
    expect(visibleFor(b, evento({ event: "session.connected", data: { state: "connected" } }))).toBe(false);
    // Sin acotar por chat, sí lo ve.
    expect(visibleFor(billete(), evento({ event: "session.connected", data: {} }))).toBe(true);
  });
});

describe("suscripción del cliente", () => {
  it("vacía significa todo", () => {
    expect(pasaSuscripcion(SUSCRIPCION_TODO, evento())).toBe(true);
  });

  it("filtra por patrón de evento y por línea", () => {
    expect(pasaSuscripcion([{ events: ["message.*"], lines: [] }], evento())).toBe(true);
    expect(pasaSuscripcion([{ events: ["session.*"], lines: [] }], evento())).toBe(false);
    expect(pasaSuscripcion([{ events: [], lines: ["l2"] }], evento())).toBe(false);
  });

  it("con varios filtros basta con uno: los mensajes de esta línea y las caídas de todas", () => {
    // Un socket para toda la pantalla, sin tragarse los mensajes de las demás líneas.
    const pantalla = [{ events: ["message.*"], lines: ["l1"] }, { events: ["session.*"], lines: [] }];
    expect(pasaSuscripcion(pantalla, evento({ lineId: "l1" }))).toBe(true);
    expect(pasaSuscripcion(pantalla, evento({ lineId: "l2" }))).toBe(false);
    expect(pasaSuscripcion(pantalla, evento({ lineId: "l2", event: "session.disconnected" }))).toBe(true);
    expect(pasaSuscripcion([], evento())).toBe(false);
  });

  it("solo acepta los mensajes que entiende", () => {
    expect(parseMensajeCliente('{"type":"ping"}')).toEqual({ type: "ping" });
    expect(parseMensajeCliente('{"type":"subscribe","events":["message.*"]}'))
      .toEqual({ type: "subscribe", filters: [{ events: ["message.*"], lines: [] }] });
    expect(parseMensajeCliente('{"type":"subscribe","filters":[{"events":["call.*"]},{"lines":["l1",7]}]}'))
      .toEqual({ type: "subscribe", filters: [{ events: ["call.*"], lines: [] }, { events: [], lines: ["l1"] }] });
    expect(parseMensajeCliente('{"type":"enviar","text":"hola"}')).toBeNull();
    expect(parseMensajeCliente("no es json")).toBeNull();
    expect(parseMensajeCliente("null")).toBeNull();
  });
});

describe("reparto", () => {
  const abrir = async () => {
    const bus = new MemoryBus();
    const gateway = new RealtimeGateway(bus);
    return { bus, gateway };
  };

  it("entrega a quien puede verlo y a nadie más", async () => {
    const { bus, gateway } = await abrir();
    const deA: string[] = [];
    const deB: string[] = [];
    await gateway.añadir("a", billete({ allowedLines: ["l1"] }), { enviar: (t) => { deA.push(t); } });
    await gateway.añadir("b", billete({ allowedLines: ["l2"] }), { enviar: (t) => { deB.push(t); } });

    await bus.publish("org:org1", evento({ lineId: "l1" }));
    expect(deA).toHaveLength(1);
    expect(deB).toHaveLength(0);
    expect(JSON.parse(deA[0]!)).toMatchObject({ type: "event", event: "message.received" });
  });

  it("una suscripción estrecha recibe menos", async () => {
    const { bus, gateway } = await abrir();
    const recibidos: string[] = [];
    await gateway.añadir("a", billete(), { enviar: (t) => { recibidos.push(t); } });
    gateway.suscribir("a", [{ events: ["session.*"], lines: [] }]);

    await bus.publish("org:org1", evento({ event: "message.received" }));
    expect(recibidos).toHaveLength(0);
    await bus.publish("org:org1", evento({ event: "session.connected", data: {} }));
    expect(recibidos).toHaveLength(1);
  });

  it("se suscribe UNA vez al bus por organización, no una por conexión", async () => {
    // Con doscientas pestañas abiertas, doscientas suscripciones a Postgres
    // serían doscientas conexiones LISTEN contra la base.
    const bus = new MemoryBus();
    const temas: string[] = [];
    const original = bus.subscribe.bind(bus);
    bus.subscribe = (async (t: string, h: never) => { temas.push(t); return original(t, h); }) as typeof bus.subscribe;

    const gateway = new RealtimeGateway(bus);
    for (const id of ["a", "b", "c"]) await gateway.añadir(id, billete(), { enviar: () => {} });
    // Dos temas por organización —sus eventos y los cambios de acceso de su
    // gente—, y los mismos dos con tres conexiones que con una.
    expect(temas).toEqual(["org:org1", "acceso:org1"]);
    expect(gateway.conexionesAbiertas).toBe(3);
  });

  it("al cerrarse la última conexión se suelta la suscripción", async () => {
    const { gateway } = await abrir();
    await gateway.añadir("a", billete(), { enviar: () => {} });
    await gateway.añadir("b", billete(), { enviar: () => {} });
    await gateway.quitar("a");
    await gateway.quitar("b");
    expect(gateway.conexionesAbiertas).toBe(0);
  });

  it("una conexión rota no impide que el resto reciba", async () => {
    const { bus, gateway } = await abrir();
    const buenos: string[] = [];
    await gateway.añadir("rota", billete(), { enviar: () => { throw new Error("socket cerrado"); } });
    await gateway.añadir("buena", billete(), { enviar: (t) => { buenos.push(t); } });
    await bus.publish("org:org1", evento());
    expect(buenos).toHaveLength(1);
  });
});

describe("conexiones que ya no están", () => {
  it("la que no contesta a un latido se cierra, y la que contesta sigue", async () => {
    // Un portátil que se cierra no se despide: el socket parece abierto horas,
    // y se le seguía mandando todo.
    const gateway = new RealtimeGateway(new MemoryBus(), { latidoMs: 20 });
    const cerradas: string[] = [];
    await gateway.añadir("dormida", billete(), {
      enviar: () => {}, latir: () => {}, cerrar: () => { cerradas.push("dormida"); },
    });
    await gateway.añadir("despierta", billete(), {
      enviar: () => {}, latir: () => { gateway.vivo("despierta"); }, cerrar: () => { cerradas.push("despierta"); },
    });
    for (let i = 0; i < 100 && cerradas.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(cerradas).toEqual(["dormida"]);
    expect(gateway.conexionesAbiertas).toBe(1);
    await gateway.cerrar();
  });

  it("la que no da abasto se cierra en vez de acumular en memoria", async () => {
    const bus = new MemoryBus();
    const gateway = new RealtimeGateway(bus);
    const codigos: number[] = [];
    await gateway.añadir("lenta", billete(), {
      enviar: () => { throw new Error("no debería mandarle nada más"); },
      cerrar: (c) => { codigos.push(c); }, porSalir: () => 64 * 1024 * 1024,
    });
    await bus.publish("org:org1", evento());
    expect(codigos).toEqual([CIERRE_LENTA]);
    expect(gateway.conexionesAbiertas).toBe(0);
  });

  it("dos que entran a la vez comparten la suscripción, y ninguna se queda sin ella", async () => {
    const bus = new MemoryBus();
    const original = bus.subscribe.bind(bus);
    let n = 0;
    bus.subscribe = (async (t: string, h: never) => {
      n++;
      await new Promise((r) => setTimeout(r, 10));
      return original(t, h);
    }) as typeof bus.subscribe;
    const gateway = new RealtimeGateway(bus);
    const llegan: string[] = [];
    await Promise.all(["a", "b"].map((id) => gateway.añadir(id, billete(), { enviar: () => { llegan.push(id); } })));
    await bus.publish("org:org1", evento());
    expect(llegan.sort()).toEqual(["a", "b"]);
    expect(n).toBe(2);
  });
});

describe("billetes", () => {
  it("se canjean una sola vez", async () => {
    // Capturarlo de un registro de acceso después ya no sirve de nada.
    const kv = new MemoryKv();
    const { ticket } = await issueTicket(kv, {
      kind: "api-key", apiKeyId: "k1", orgId: "org1",
      keyRole: "operator", allowedLines: ["l1"], allowedChats: [],
    });
    const payload = await redeemTicket(kv, ticket);
    expect(payload.allowedLines).toEqual(["l1"]);
    await expect(redeemTicket(kv, ticket)).rejects.toMatchObject({ status: 401 });
  });

  it("uno inventado no vale", async () => {
    await expect(redeemTicket(new MemoryKv(), "inventado")).rejects.toMatchObject({ status: 401 });
  });

  it("lleva el alcance de la credencial, no solo su identidad", async () => {
    const kv = new MemoryKv();
    const { ticket } = await issueTicket(kv, {
      kind: "api-key", apiKeyId: "k1", orgId: "org1", keyRole: "operator",
      allowedLines: [], allowedChats: ["51999000111@s.whatsapp.net"],
    });
    expect((await redeemTicket(kv, ticket)).allowedChats).toEqual(["51999000111@s.whatsapp.net"]);
  });
});
