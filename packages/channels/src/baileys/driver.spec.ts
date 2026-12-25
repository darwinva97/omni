import { describe, it, expect } from "vitest";
import { getMessageSecret, messageSecretCrypto, proto, type WAMessage } from "baileys";
import { asLineId, parseAddress, type EventEnvelope } from "@omni/shared";
import type { ConnectRequest, MessageSnapshot } from "../port.js";
import { abrirCifrado, huellaDeOpcion } from "./anexos.js";
import { BaileysDriver } from "./driver.js";
import { createFakeSocket, type FakeSocketControl } from "./fake-socket.js";

const LINE = asLineId("l1");

async function conectado(
  user?: Parameters<typeof createFakeSocket>[0], extra: Partial<ConnectRequest> = {},
): Promise<{
  driver: BaileysDriver; fake: FakeSocketControl; eventos: EventEnvelope[];
  opciones: Record<string, unknown>;
}> {
  const fake = createFakeSocket(user);
  let opciones: Record<string, unknown> = {};
  const driver = new BaileysDriver({
    makeSocket: (o) => { opciones = o as Record<string, unknown>; return fake.socket; },
    fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
    linkWaitMs: 0,
    reconnectBaseMs: 10,
  });
  const eventos: EventEnvelope[] = [];
  driver.subscribe((e) => void eventos.push(e));
  await driver.connect({
    lineId: LINE, credentials: null, saveCredentials: async () => {}, config: { orgId: "org1" }, ...extra,
  });
  fake.emitConnection({ connection: "open" });
  await new Promise((r) => setTimeout(r, 20));
  return { driver, fake, eventos, opciones };
}

describe("driver de Baileys: conexión", () => {
  it("emite el QR y no se da por conectado hasta que abre", async () => {
    const fake = createFakeSocket();
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({ lineId: LINE, credentials: null, saveCredentials: async () => {}, config: {} });

    fake.emitConnection({ qr: "QR-DE-PRUEBA" });
    await new Promise((r) => setTimeout(r, 10));
    expect(driver.status(LINE).state).toBe("awaiting-link");
    expect(eventos.some((e) => e.event === "session.qr")).toBe(true);

    fake.emitConnection({ connection: "open" });
    await new Promise((r) => setTimeout(r, 10));
    expect(driver.status(LINE).state).toBe("connected");
  });

  it("ante una desvinculación NO reintenta: las credenciales ya no valen", async () => {
    const fake = createFakeSocket();
    let sockets = 0;
    const driver = new BaileysDriver({
      makeSocket: () => { sockets++; return fake.socket; },
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
    linkWaitMs: 0,
      reconnectBaseMs: 5,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({ lineId: LINE, credentials: null, saveCredentials: async () => {}, config: {} });

    const boom = Object.assign(new Error("logged out"), { output: { statusCode: 401 } });
    fake.emitConnection({ connection: "close", lastDisconnect: { error: boom as Error } });
    await new Promise((r) => setTimeout(r, 60));

    expect(driver.status(LINE).state).toBe("logged-out");
    expect(eventos.some((e) => e.event === "session.logged_out")).toBe(true);
    expect(sockets, "reintentó pese a estar desvinculado").toBe(1);
  });

  it("ante una caída normal sí reintenta, con retardo creciente", async () => {
    const fake = createFakeSocket();
    let sockets = 0;
    const driver = new BaileysDriver({
      makeSocket: () => { sockets++; return fake.socket; },
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
    linkWaitMs: 0,
      reconnectBaseMs: 5, maxReconnectAttempts: 2,
    });
    await driver.connect({ lineId: LINE, credentials: null, saveCredentials: async () => {}, config: {} });
    const boom = Object.assign(new Error("caída"), { output: { statusCode: 500 } });
    fake.emitConnection({ connection: "close", lastDisconnect: { error: boom as Error } });
    await new Promise((r) => setTimeout(r, 80));
    expect(sockets).toBeGreaterThan(1);
  });
});

describe("driver de Baileys: ingesta", () => {
  it("un mensaje entrante sale como message.received con su texto y tipo", async () => {
    const { fake, eventos } = await conectado();
    fake.emitRaw("messages.upsert", {
      type: "notify",
      messages: [{
        key: { id: "ABC", remoteJid: "51988777666@s.whatsapp.net", fromMe: false },
        message: { extendedTextMessage: { text: "hola con formato" } },
        pushName: "Ada", messageTimestamp: 1_800_000_000,
      }],
    });
    await new Promise((r) => setTimeout(r, 20));

    const recibido = eventos.find((e) => e.event === "message.received")!;
    const data = recibido.data as { text: string; kind: string; pushName: string };
    expect(data.text).toBe("hola con formato");
    expect(data.kind).toBe("text");
    expect(data.pushName).toBe("Ada");
  });

  it("un mensaje propio sale como message.sent, no como recibido", async () => {
    const { fake, eventos } = await conectado();
    fake.emitRaw("messages.upsert", {
      type: "notify",
      messages: [{ key: { id: "X", remoteJid: "51988777666@s.whatsapp.net", fromMe: true }, message: { conversation: "mío" } }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(eventos.some((e) => e.event === "message.sent")).toBe(true);
    expect(eventos.some((e) => e.event === "message.received")).toBe(false);
  });

  it("ignora los mensajes que no son notificaciones nuevas", async () => {
    // `append` es historial que llega al sincronizar: tratarlo como entrante
    // dispararía respuestas automáticas a conversaciones de hace meses.
    // Una vez puesto al día el socket: lo PENDIENTE también llega como
    // `append`, y eso sí se guarda (ver `pendientes.spec.ts`).
    const { fake, eventos } = await conectado();
    fake.emitNodo("CB:ib,,offline");
    fake.emitRaw("messages.upsert", {
      type: "append",
      messages: [{ key: { id: "VIEJO", remoteJid: "x@s.whatsapp.net", fromMe: false }, message: { conversation: "antiguo" } }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(eventos.some((e) => e.event === "message.received")).toBe(false);
  });

  it("traduce los acuses a recibos", async () => {
    const { fake, eventos } = await conectado();
    fake.emitRaw("messages.update", [
      { key: { id: "ABC", remoteJid: "x@s.whatsapp.net", fromMe: true }, update: { status: 3 } },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    const recibo = eventos.find((e) => e.event === "message.receipt")!;
    // 3 es DELIVERY_ACK: entregado, no leído.
    expect((recibo.data as { state: string }).state).toBe("delivered");
  });

  it("una llamada entrante se publica y se puede rechazar", async () => {
    const { driver, fake, eventos } = await conectado();
    fake.emitRaw("call", [{ id: "CALL1", from: "51988777666@s.whatsapp.net", status: "offer" }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(eventos.some((e) => e.event === "call.received")).toBe(true);
    await expect(driver.rejectCall(LINE, "CALL1", { kind: "pn", local: "51988777666", value: "51988777666@s.whatsapp.net" }))
      .resolves.not.toThrow();
  });
});

describe("driver de Baileys: acciones", () => {
  it("el retardo de escritura anuncia y luego pausa", async () => {
    const { driver, fake } = await conectado();
    await driver.send({
      lineId: LINE, to: { kind: "pn", local: "51988777666", value: "51988777666@s.whatsapp.net" },
      clientMessageId: "t1", kind: "text",
      input: { to: "51988777666", text: "hola", typingMs: 10 },
    });
    expect(fake.presence.map((p) => p.presence)).toEqual(["composing", "paused"]);
  });

  it("comprueba si un número existe", async () => {
    const { driver } = await conectado();
    const si = await driver.checkContact(LINE, { kind: "pn", local: "51999000111", value: "51999000111@s.whatsapp.net" });
    expect(si.exists).toBe(true);
    const no = await driver.checkContact(LINE, { kind: "pn", local: "10000000", value: "10000000@s.whatsapp.net" });
    expect(no.exists).toBe(false);
  });

  it("informa por participante al gestionar un grupo", async () => {
    const { driver } = await conectado();
    const res = await driver.updateParticipants(
      LINE, { kind: "group", local: "120", value: "120@g.us" },
      [
        { kind: "pn", local: "51988777666", value: "51988777666@s.whatsapp.net" },
        { kind: "pn", local: "51900000000", value: "51900000000@s.whatsapp.net" },
      ],
      "add",
    );
    expect(res[0]!.ok).toBe(true);
    expect(res[1]!.ok).toBe(false);
    expect(res[1]!.reason).toContain("403");
  });

  it("lee los datos de un grupo con sus roles", async () => {
    const { driver } = await conectado();
    const meta = await driver.groupMetadata(LINE, { kind: "group", local: "120", value: "120@g.us" });
    expect(meta.subject).toBe("Grupo falso");
    expect(meta.participants[0]!.role).toBe("superadmin");
    expect(meta.participants[1]!.role).toBe("member");
  });
});

describe("capacidades declaradas", () => {
  it("NO declara lo que el núcleo oficial no sabe hacer", async () => {
    // Declararlas haría que la API aceptara peticiones que no llegan a ninguna
    // parte. Es preferible un 422 honesto.
    const { driver } = await conectado();
    expect(driver.descriptor.capabilities.has("send.buttons")).toBe(false);
    expect(driver.descriptor.capabilities.has("send.list")).toBe(false);
    expect(driver.descriptor.capabilities.has("label.manage")).toBe(false);
  });

  it("se declara como transporte NO oficial", () => {
    const driver = new BaileysDriver();
    expect(driver.descriptor.risk).toBe("unofficial");
  });
});

describe("reconocer el mensaje propio cuando vuelve", () => {
  it("el eco y el acuse llevan el identificador que pusimos nosotros", async () => {
    /*
     * WhatsApp devuelve SU identificador, y lo que vuelve por los eventos solo
     * lleva ese. Sin este puente, quien envió no reconoce su propio mensaje al
     * volver: el panel dejaba las notas de voz en «queued» para siempre,
     * porque emparejaba por el texto y un audio no tiene.
     */
    const fake = createFakeSocket({ id: "51999888777:1@s.whatsapp.net" });
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    const line = asLineId("l-eco");
    await driver.connect({
      lineId: line, credentials: null, saveCredentials: async () => {},
      config: { orgId: "org1" },
    });
    fake.emitConnection({ connection: "open" });
    await new Promise((r) => setTimeout(r, 10));

    const receipt = await driver.send({
      lineId: line, to: parseAddress("51988777666"), clientMessageId: "mio-1",
      kind: "audio", input: { to: "51988777666", audio: { url: "https://x.test/a.ogg" }, ptt: true },
      // El motor resuelve los bytes antes de llegar al driver.
      media: { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/ogg" },
    });

    // El eco que manda WhatsApp de nuestro propio mensaje.
    fake.emitRaw("messages.upsert", {
      type: "notify",
      messages: [{
        key: { id: receipt.providerMessageId, remoteJid: "51988777666@s.whatsapp.net", fromMe: true },
        message: { audioMessage: {} }, messageTimestamp: 1_800_000_000,
      }],
    });
    await new Promise((r) => setTimeout(r, 20));

    const eco = eventos.find((e) => e.event === "message.sent");
    expect(eco).toBeDefined();
    expect((eco!.data as { clientMessageId?: string }).clientMessageId).toBe("mio-1");

    // Y el acuse, que es lo que saca el mensaje de «queued».
    fake.emitRaw("message-receipt.update", [{
      key: { id: receipt.providerMessageId, remoteJid: "51988777666@s.whatsapp.net", fromMe: true },
      receipt: { readTimestamp: 1_800_000_050 },
    }]);
    await new Promise((r) => setTimeout(r, 20));

    const acuse = eventos.find((e) => e.event === "message.receipt");
    expect((acuse!.data as { clientMessageId?: string }).clientMessageId).toBe("mio-1");
  });

  it("de un mensaje AJENO no se inventa un identificador propio", async () => {
    const fake = createFakeSocket({ id: "51999888777:1@s.whatsapp.net" });
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({
      lineId: asLineId("l-ajeno"), credentials: null, saveCredentials: async () => {},
      config: { orgId: "org1" },
    });
    fake.emitConnection({ connection: "open" });
    await new Promise((r) => setTimeout(r, 10));

    fake.emitRaw("messages.upsert", {
      type: "notify",
      messages: [{
        key: { id: "AJENO1", remoteJid: "51988777666@s.whatsapp.net", fromMe: false },
        message: { conversation: "hola" }, messageTimestamp: 1_800_000_000,
      }],
    });
    await new Promise((r) => setTimeout(r, 20));

    const recibido = eventos.find((e) => e.event === "message.received")!;
    expect((recibido.data as { clientMessageId?: string }).clientMessageId).toBeUndefined();
  });
});

describe("lo escrito desde otro dispositivo", () => {
  it("un mensaje propio con type `append` SÍ se ingiere", async () => {
    /*
     * Es lo que uno escribe desde el teléfono con el panel abierto: para el
     * servidor no es una notificación, es un mensaje que se añade a una
     * conversación que ya tienes. Descartarlo dejaba el panel sin la mitad de
     * la conversación, y se descartaba.
     */
    const fake = createFakeSocket({ id: "51999888777:1@s.whatsapp.net" });
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({
      lineId: asLineId("l-append"), credentials: null, saveCredentials: async () => {},
      config: { orgId: "org1" },
    });
    fake.emitConnection({ connection: "open" });
    await new Promise((r) => setTimeout(r, 10));

    fake.emitRaw("messages.upsert", {
      type: "append",
      messages: [{
        key: { id: "DESDE-EL-MOVIL", remoteJid: "51988777666@s.whatsapp.net", fromMe: true },
        message: { conversation: "escrito desde el teléfono" },
        messageTimestamp: 1_800_000_000,
      }],
    });
    await new Promise((r) => setTimeout(r, 20));

    const enviado = eventos.find((e) => e.event === "message.sent");
    expect(enviado).toBeDefined();
    expect((enviado!.data as { text: string }).text).toBe("escrito desde el teléfono");
  });

  it("pero un mensaje AJENO con `append` no: es relleno de historial", async () => {
    /*
     * WhatsApp usa ese tipo también para rellenar huecos. Tragarlo entero
     * reingeriría conversaciones viejas como si acabaran de llegar: subirían
     * en la lista y se marcarían sin leer.
     */
    const fake = createFakeSocket({ id: "51999888777:1@s.whatsapp.net" });
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({
      lineId: asLineId("l-append-2"), credentials: null, saveCredentials: async () => {},
      config: { orgId: "org1" },
    });
    fake.emitConnection({ connection: "open" });
    // Ya puesto al día: lo pendiente, que también es `append`, va aparte.
    fake.emitNodo("CB:ib,,offline");
    await new Promise((r) => setTimeout(r, 10));

    fake.emitRaw("messages.upsert", {
      type: "append",
      messages: [{
        key: { id: "VIEJO", remoteJid: "51988777666@s.whatsapp.net", fromMe: false },
        message: { conversation: "de hace meses" },
        messageTimestamp: 1_700_000_000,
      }],
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(eventos.some((e) => e.event === "message.received")).toBe(false);
  });
});

describe("reenviar", () => {
  it("abre el sobre guardado y reenvía el mensaje de Baileys que va dentro", async () => {
    const { driver, fake } = await conectado();
    // Así está en `message.raw`: el sobre del evento, con el mensaje dentro.
    const original = {
      key: { remoteJid: "51988777666@s.whatsapp.net", fromMe: false, id: "ORIG1" },
      message: { conversation: "el catálogo" },
    };
    await driver.forwardMessage(
      LINE,
      {
        chat: parseAddress("51988777666@s.whatsapp.net"), providerMessageId: "ORIG1",
        raw: { key: original.key, kind: "text", text: "el catálogo", raw: original },
      },
      parseAddress("51977666555@s.whatsapp.net"),
    );
    const ultimo = fake.sent.at(-1)!;
    expect(ultimo.jid).toBe("51977666555@s.whatsapp.net");
    const { forward } = ultimo.content as { forward: WAMessage };
    expect(forward.key).toEqual(original.key);
    expect(forward.message?.conversation).toBe("el catálogo");
  });

  it("sin el original lo dice, y nombra quién sí sabe reenviarlo", async () => {
    const { driver } = await conectado();
    await expect(driver.forwardMessage(
      LINE,
      { chat: parseAddress("51988777666@s.whatsapp.net"), providerMessageId: "MIO1" },
      parseAddress("51977666555@s.whatsapp.net"),
    )).rejects.toThrow(/whatsapp\.web/);
  });
});

describe("volcado del historial", () => {
  const pn = (i: number): string => `5197${String(i).padStart(7, "0")}@s.whatsapp.net`;
  const lid = (i: number): string => `${8000000 + i}@lid`;

  /** El volcado tal como lo arma Baileys: miles de chats con sus mensajes. */
  function volcado(contactos: number, mensajesPorChat = 5): Record<string, unknown> {
    const contacts = [];
    const lidPnMappings = [];
    const messages = [];
    for (let c = 0; c < contactos; c++) {
      contacts.push({ id: pn(c), name: `Contacto ${c}`, lid: lid(c), phoneNumber: pn(c) });
      // La misma pareja que ya trae el contacto, dos veces: así llega.
      lidPnMappings.push({ lid: lid(c), pn: pn(c) }, { lid: lid(c), pn: pn(c) });
      for (let m = 0; m < mensajesPorChat; m++) {
        messages.push({
          key: { remoteJid: pn(c), fromMe: m % 2 === 0, id: `V${c}-${m}` },
          messageTimestamp: 1_700_000_000 + m,
          message: { conversation: `viejo ${m}` },
        });
      }
    }
    // Y parejas que solo vienen sueltas, sin contacto que las traiga.
    for (let c = contactos; c < contactos + 500; c++) lidPnMappings.push({ lid: lid(c), pn: pn(c) });
    return { chats: [], contacts, messages, lidPnMappings, syncType: 2, progress: 100, isLatest: true };
  }

  async function hasta(cond: () => boolean, ms = 20_000): Promise<void> {
    const limite = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > limite) throw new Error("no terminó a tiempo");
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it("se ingiere por lotes, cediendo el turno, sin perder ni repetir nada", async () => {
    const { driver, fake } = await conectado();
    const CONTACTOS = 20_000;
    const payload = volcado(CONTACTOS);

    /*
     * Un suscriptor que no espera a nada es el peor caso: sin lotes, los
     * cuarenta mil eventos correrían de un tirón. Cuenta cuántos llegan entre
     * dos turnos del event loop y cuántos están en vuelo a la vez.
     */
    const porDireccion = new Map<string, number>();
    let enVuelo = 0;
    let maxEnVuelo = 0;
    let desdeElTurno = 0;
    let maxEntreTurnos = 0;
    let mensajes = 0;
    driver.subscribe(async (e) => {
      if (e.event.startsWith("message.")) mensajes++;
      if (e.event !== "contact.updated") return;
      enVuelo++;
      maxEnVuelo = Math.max(maxEnVuelo, enVuelo);
      desdeElTurno++;
      const d = e.data as { address: string; lid?: string };
      const clave = `${d.address}|${d.lid ?? ""}`;
      porDireccion.set(clave, (porDireccion.get(clave) ?? 0) + 1);
      await Promise.resolve();
      enVuelo--;
    });
    let midiendo = true;
    const turno = (): void => {
      maxEntreTurnos = Math.max(maxEntreTurnos, desdeElTurno);
      desdeElTurno = 0;
      if (midiendo) setImmediate(turno);
    };
    setImmediate(turno);

    const t0 = performance.now();
    fake.emitRaw("messaging-history.set", payload);
    const sincrono = performance.now() - t0;
    // El oyente de Baileys solo encola: nada se ingiere dentro del `emit`.
    expect(porDireccion.size).toBe(0);
    expect(sincrono).toBeLessThan(100);

    const esperados = CONTACTOS + 500;
    await hasta(() => porDireccion.size >= esperados);
    await new Promise((r) => setTimeout(r, 50));
    midiendo = false;

    // Cada contacto y cada pareja suelta, una vez; las repetidas, ninguna más.
    expect(porDireccion.size).toBe(esperados);
    expect([...porDireccion.values()].every((n) => n === 1)).toBe(true);
    expect(porDireccion.get(`${pn(CONTACTOS + 10)}|${lid(CONTACTOS + 10)}`)).toBe(1);
    // Los mensajes del volcado siguen sin ingerirse como si fueran nuevos.
    expect(mensajes).toBe(0);
    expect(maxEnVuelo).toBeLessThanOrEqual(4);
    expect(maxEntreTurnos).toBeLessThanOrEqual(100);
  });

  it("un cambio que llega durante el volcado no se adelanta a él", async () => {
    const { driver, fake } = await conectado();
    const nombres: string[] = [];
    driver.subscribe((e) => {
      const d = e.data as { address?: string; savedName?: string | null };
      if (e.event === "contact.updated" && d.address === pn(4999) && d.savedName) nombres.push(d.savedName);
    });

    fake.emitRaw("messaging-history.set", volcado(5000, 0));
    fake.emitRaw("contacts.update", [{ id: pn(4999), name: "Nombre nuevo" }]);

    await hasta(() => nombres.length >= 2);
    // El del volcado es más viejo: si llegara el último, pisaría al nuevo.
    expect(nombres).toEqual(["Contacto 4999", "Nombre nuevo"]);
  });

  it("los cambios de chat en bloque también van por lotes, uno por chat", async () => {
    const { driver, fake } = await conectado();
    const porChat = new Map<string, Record<string, unknown>[]>();
    driver.subscribe((e) => {
      if (e.event !== "chat.updated") return;
      const d = e.data as { chat: string };
      porChat.set(d.chat, [...(porChat.get(d.chat) ?? []), d]);
    });

    const cambios = Array.from({ length: 3000 }, (_, i) => ({ id: pn(i), archived: true }));
    // El mismo chat dos veces en el mismo bloque: se funde, el último gana.
    cambios.push({ id: pn(0), muteEndTime: 0 } as never);
    fake.emitRaw("chats.update", cambios);
    expect(porChat.size).toBe(0);

    await hasta(() => porChat.size >= 3000);
    await new Promise((r) => setTimeout(r, 20));
    expect(porChat.get(pn(0))).toEqual([{ chat: pn(0), archived: true, mutedUntil: null }]);
    expect([...porChat.values()].every((v) => v.length === 1)).toBe(true);
  });
});

describe("guardado de credenciales", () => {
  /**
   * Conecta con un socket falso y devuelve el almacén de claves que recibió
   * Baileys, para tocarlo como lo toca él al descifrar.
   */
  async function conAlmacen(credsDebounceMs: number) {
    const fake = createFakeSocket();
    let auth: { keys: { set(d: Record<string, Record<string, unknown>>): Promise<void> } } | null = null;
    const guardados: Uint8Array[] = [];
    let enVuelo = 0;
    let maxEnVuelo = 0;
    const driver = new BaileysDriver({
      makeSocket: (opts) => {
        auth = opts.auth as never;
        return fake.socket;
      },
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
      credsDebounceMs,
    });
    await driver.connect({
      lineId: LINE, credentials: null, config: { orgId: "org1" },
      saveCredentials: async (blob) => {
        enVuelo++;
        maxEnVuelo = Math.max(maxEnVuelo, enVuelo);
        await new Promise((r) => setTimeout(r, 5)); // la base tarda
        enVuelo--;
        guardados.push(blob);
      },
    });
    fake.emitConnection({ connection: "open" });
    const leer = (b: Uint8Array) =>
      JSON.parse(Buffer.from(b).toString("utf8")) as { keys: { session?: Record<string, unknown> } };
    return { driver, auth: auth!, guardados, leer, maxEnVuelo: () => maxEnVuelo };
  }

  it("una ráfaga de cambios de claves NO es una escritura por cambio", async () => {
    // Lo que pasa al descifrar de golpe los mensajes de un grupo grande: antes
    // eran cientos de copias del almacén en vuelo y el proceso moría (OOM).
    const { auth, guardados, leer, maxEnVuelo } = await conAlmacen(20);

    for (let i = 0; i < 300; i++) {
      await auth.keys.set({ session: { [`contacto-${i}`]: { n: i } } });
    }
    await new Promise((r) => setTimeout(r, 100));

    expect(guardados.length).toBeGreaterThan(0);
    expect(guardados.length).toBeLessThanOrEqual(2);
    expect(maxEnVuelo()).toBe(1);
    // Lo último guardado lo tiene TODO.
    expect(Object.keys(leer(guardados.at(-1)!).keys.session ?? {})).toHaveLength(300);
  });

  it("desconectar guarda lo pendiente sin esperar al plazo", async () => {
    const { driver, auth, guardados, leer } = await conAlmacen(60_000);
    await auth.keys.set({ session: { ultimo: { n: 1 } } });
    expect(guardados).toHaveLength(0);

    await driver.disconnect(LINE);

    expect(guardados).toHaveLength(1);
    expect(leer(guardados[0]!).keys.session).toEqual({ ultimo: { n: 1 } });
  });

  it("flush guarda lo pendiente de todas las líneas sin darlas por desconectadas", async () => {
    const { driver, auth, guardados } = await conAlmacen(60_000);
    await auth.keys.set({ session: { a: { n: 1 } } });

    await driver.flush();

    expect(guardados).toHaveLength(1);
    expect(driver.status(LINE).state).not.toBe("disconnected");
  });
});

describe("reconexión", () => {
  const cierre = (statusCode: number) => ({
    connection: "close",
    lastDisconnect: { error: Object.assign(new Error("Stream Errored"), { output: { statusCode } }) },
  });

  /** Un socket falso NUEVO por apertura, como hace Baileys. */
  function conSockets(opts: { maxReconnectAttempts?: number } = {}) {
    const sockets: FakeSocketControl[] = [];
    let versiones = 0;
    const driver = new BaileysDriver({
      makeSocket: () => {
        const f = createFakeSocket();
        sockets.push(f);
        return f.socket;
      },
      fetchVersion: (async () => { versiones++; return { version: [2, 3000, 1] }; }) as never,
      linkWaitMs: 0,
      reconnectBaseMs: 1,
      reconnectMaxMs: 5,
      ...opts,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    const conectar = () => driver.connect({
      lineId: LINE, credentials: null, saveCredentials: async () => {}, config: { orgId: "org1" },
    });
    return { driver, sockets, eventos, conectar, versiones: () => versiones };
  }

  const hasta = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  };

  it("no se rinde: sigue reintentando pasado el límite y avisa una sola vez", async () => {
    // Antes, tras 5 intentos la línea se quedaba caída hasta reconectarla a mano.
    const { sockets, eventos, conectar } = conSockets({ maxReconnectAttempts: 2 });
    await conectar();

    for (let i = 0; i < 6; i++) {
      const n = sockets.length;
      sockets.at(-1)!.emitConnection(cierre(503));
      await hasta(() => sockets.length > n);
    }
    expect(sockets.length).toBe(7);
    expect(eventos.filter((e) => e.event === "session.error")).toHaveLength(1);

    // Y cuando vuelve, vuelve de verdad.
    sockets.at(-1)!.emitConnection({ connection: "open" });
    await hasta(() => eventos.some((e) => e.event === "session.connected"));
    expect(eventos.some((e) => e.event === "session.connected")).toBe(true);
  });

  it("desvinculada no reintenta", async () => {
    const { sockets, conectar } = conSockets();
    await conectar();
    sockets[0]!.emitConnection(cierre(401));
    await new Promise((r) => setTimeout(r, 40));
    expect(sockets).toHaveLength(1);
  });

  it("desconectar cancela el reintento pendiente", async () => {
    const { driver, sockets, conectar } = conSockets();
    await conectar();
    sockets[0]!.emitConnection(cierre(503));
    await driver.disconnect(LINE);
    await new Promise((r) => setTimeout(r, 40));
    expect(sockets).toHaveLength(1);
  });

  it("pedir conectar una línea que ya enseña su QR no abre otra sesión", async () => {
    // Dos sockets con las mismas credenciales se pisan en WhatsApp.
    const { sockets, conectar } = conSockets();
    await conectar();
    sockets[0]!.emitConnection({ qr: "QR-1" });
    await new Promise((r) => setTimeout(r, 5));

    const r = await conectar();

    expect(sockets).toHaveLength(1);
    expect(r.status.state).toBe("awaiting-link");
  });

  it("reconectar a mano una línea caída retira la anterior: sin reintentos huérfanos", async () => {
    const { sockets, conectar } = conSockets();
    await conectar();
    sockets[0]!.emitConnection(cierre(503)); // queda un reintento programado

    await conectar(); // la persona pulsa «reconectar»
    const tras = sockets.length;
    await new Promise((r) => setTimeout(r, 40));

    // Solo la nueva: el reintento de la vieja no abrió otro socket.
    expect(tras).toBe(2);
    expect(sockets).toHaveLength(2);
  });

  it("la versión de WhatsApp Web no se pide en cada reconexión", async () => {
    const { sockets, conectar, versiones } = conSockets();
    await conectar();
    for (let i = 0; i < 3; i++) {
      const n = sockets.length;
      sockets.at(-1)!.emitConnection(cierre(503));
      await hasta(() => sockets.length > n);
    }
    expect(sockets.length).toBe(4);
    expect(versiones()).toBe(1);
  });
});

// ─────────────────────────────────────────── reacciones, votos y acuses

const YO = { id: "51999888777:4@s.whatsapp.net", lid: "300000000000009:4@lid", name: "Línea" };
const MI_PN = "51999888777@s.whatsapp.net";
const MI_LID = "300000000000009@lid";
const GRUPO = "120363405888628569@g.us";
const ANA = { lid: "200000000000001@lid", pn: "51900111222@s.whatsapp.net" };
const LUIS = { lid: "200000000000002@lid", pn: "51911222333@s.whatsapp.net" };

/**
 * Espera a que no llegue nada más. Con un plazo fijo estas pruebas fallaban en
 * cuanto la máquina iba cargada.
 */
async function reposo(llegadas: readonly unknown[] = [], paso = 10): Promise<void> {
  for (let quietas = 0, antes = llegadas.length; quietas < 3; antes = llegadas.length) {
    await new Promise((r) => setTimeout(r, paso));
    quietas = llegadas.length === antes ? quietas + 1 : 0;
  }
}
const datos = (eventos: EventEnvelope[], event: string) =>
  eventos.filter((e) => e.event === event).map((e) => e.data as Record<string, unknown>);

/** Los mensajes que «tiene la base», para que el driver los pida. */
function conGuardados(...ms: { key: Record<string, unknown>; message: object }[]): Partial<ConnectRequest> {
  return {
    loadMessage: async ({ id, chat, fromMe }) => {
      const m = ms.find((x) => x.key["id"] === id && x.key["remoteJid"] === chat
        && (fromMe === undefined || Boolean(x.key["fromMe"]) === fromMe));
      // Tal como se guarda: el sobre del evento con el nodo dentro.
      return m ? JSON.parse(JSON.stringify({ key: m.key, kind: "text", raw: m })) as unknown : null;
    },
  };
}

const secreto = Buffer.alloc(32, 7);
const OPCIONES = ["Lunes", "Martes", "Miércoles"];
/** Una encuesta de Ana en un grupo por LID. */
const encuesta = {
  key: { id: "ENC1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid, participantAlt: ANA.pn },
  message: {
    pollCreationMessageV3: {
      name: "¿Qué día?", options: OPCIONES.map((o) => ({ optionName: o })), selectableOptionsCount: 0,
    },
    messageContextInfo: { messageSecret: secreto.toString("base64") },
  },
};

/** El voto de Luis, cifrado como lo cifra su teléfono. */
function votoDeLuis(id: string, elegidas: string[], at = 1_800_000_000_000) {
  const encIv = Buffer.alloc(12, id.length);
  const plano = proto.Message.PollVoteMessage.encode({
    selectedOptions: elegidas.map((o) => Buffer.from(huellaDeOpcion(o), "hex")),
  }).finish();
  return {
    key: { id, remoteJid: GRUPO, fromMe: false, participant: LUIS.lid, participantAlt: LUIS.pn },
    messageTimestamp: Math.floor(at / 1000),
    message: { pollUpdateMessage: {
      pollCreationMessageKey: { id: "ENC1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
      vote: {
        encIv,
        encPayload: messageSecretCrypto.encryptAddon(
          plano, secreto, encIv, "ENC1", { originalSender: ANA.lid, addonSender: LUIS.lid }, "Poll Vote"),
      },
      senderTimestampMs: at,
    } },
  };
}

describe("reacciones que llegan", () => {
  const reaccion = (id: string, message: object, extra: object = {}) => ({
    key: { id, remoteJid: GRUPO, fromMe: false, participant: LUIS.lid, participantAlt: LUIS.pn, ...extra },
    messageTimestamp: 1_800_000_000, message,
  });
  const pulgar = { reactionMessage: {
    key: { id: "M1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid }, text: "👍",
    senderTimestampMs: 1_799_999_999_000,
  } };

  it("salen como reacción de quien reacciona, y NO como un mensaje más", async () => {
    const { fake, eventos } = await conectado(YO);
    fake.emitRaw("messages.upsert", { type: "notify", messages: [reaccion("R1", pulgar)] });
    await reposo(eventos);
    expect(datos(eventos, "message.reaction")).toEqual([{
      key: { id: "M1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
      emoji: "👍", reactor: LUIS.lid, reactorAlt: LUIS.pn, fromMe: false, at: 1_799_999_999_000,
    }]);
    // Un pulgar arriba no es un «mensaje recibido»: disparaba las reglas.
    expect(eventos.some((e) => e.event === "message.received")).toBe(false);
  });

  it("el evento derivado de Baileys no la cuenta otra vez", async () => {
    // Llega por los dos sitios; hacer caso a ambos la duplicaba.
    const { fake, eventos } = await conectado(YO);
    fake.emitRaw("messages.upsert", { type: "notify", messages: [reaccion("R1", pulgar)] });
    fake.emitRaw("messages.reaction", [{
      key: { id: "M1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
      reaction: { key: { id: "R1", remoteJid: GRUPO, participant: LUIS.lid }, text: "👍" },
    }]);
    await reposo(eventos);
    expect(datos(eventos, "message.reaction")).toHaveLength(1);
  });

  it("puesta desde el teléfono de la línea, es nuestra", async () => {
    const { fake, eventos } = await conectado(YO);
    fake.emitRaw("messages.upsert", { type: "append", messages: [
      reaccion("R1", pulgar, { fromMe: true, participant: MI_LID }),
    ] });
    await reposo(eventos);
    expect(datos(eventos, "message.reaction")[0]).toMatchObject({ fromMe: true, reactor: MI_PN, reactorAlt: MI_LID });
  });
});

describe("votos que llegan", () => {
  it("se abren con la encuesta guardada y salen con quién votó y qué", async () => {
    const { fake, eventos } = await conectado(YO, conGuardados(encuesta));
    fake.emitRaw("messages.upsert", { type: "notify", messages: [votoDeLuis("V1", ["Martes"])] });
    await reposo(eventos);
    expect(datos(eventos, "poll.vote")).toEqual([{
      key: { id: "ENC1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
      poll: { id: "ENC1" }, voter: LUIS.lid, voterAlt: LUIS.pn, fromMe: false,
      huellas: [huellaDeOpcion("Martes")], at: 1_800_000_000_000,
    }]);
    expect(eventos.some((e) => e.event === "message.received")).toBe(false);
  });

  it("uno que llega ANTES que su encuesta espera por ella y no se pierde", async () => {
    // Al ponerse al día, WhatsApp no garantiza el orden entre conversaciones
    // ni entre remitentes: el voto se intentaba abrir, no había secreto, y
    // desaparecía.
    const guardados: (typeof encuesta)[] = [];
    const { fake, eventos } = await conectado(YO, {
      loadMessage: async ({ id }) => guardados.find((m) => m.key.id === id) ?? null,
    });
    fake.emitRaw("messages.upsert", { type: "notify", messages: [
      votoDeLuis("V1", ["Lunes"], 1_800_000_000_000), votoDeLuis("V22", ["Martes"], 1_800_000_005_000),
    ] });
    await reposo(eventos);
    expect(datos(eventos, "poll.vote")).toEqual([]);

    guardados.push(encuesta);
    fake.emitRaw("messages.upsert", { type: "notify", messages: [{ ...encuesta, messageTimestamp: 1_799_999_990 }] });
    await reposo(eventos);
    expect(datos(eventos, "poll.vote").map((d) => d["huellas"]))
      .toEqual([[huellaDeOpcion("Lunes")], [huellaDeOpcion("Martes")]]);
    // La encuesta primero, y detrás sus votos.
    const orden = eventos.map((e) => e.event).filter((e) => e === "message.received" || e === "poll.vote");
    expect(orden).toEqual(["message.received", "poll.vote", "poll.vote"]);
  });

  it("los de una ráfaga leen la encuesta UNA vez de la base", async () => {
    let consultas = 0;
    const { fake, eventos } = await conectado(YO, {
      loadMessage: async () => { consultas++; return encuesta; },
    });
    fake.emitRaw("messages.upsert", {
      type: "notify", messages: Array.from({ length: 30 }, (_, i) => votoDeLuis(`V${"x".repeat(i)}`, ["Martes"])),
    });
    await reposo(eventos);
    expect(datos(eventos, "poll.vote")).toHaveLength(30);
    expect(consultas).toBe(1);
  });
});

describe("reaccionar, votar, leer y citar", () => {
  const grupo = parseAddress(GRUPO);

  it("reaccionar en un grupo dice de quién es el mensaje, con la dirección de ese grupo", async () => {
    const { driver, fake } = await conectado(YO);
    await driver.react(LINE, grupo, { id: "ENC1", fromMe: false, author: ANA.pn, raw: { raw: encuesta } }, "👍");
    expect(fake.sent.at(-1)).toMatchObject({
      jid: GRUPO,
      content: { react: { text: "👍", key: { id: "ENC1", fromMe: false, participant: ANA.lid } } },
    });
  });

  it("a un mensaje propio, como propio; y vacío la retira", async () => {
    const { driver, fake } = await conectado(YO);
    await driver.react(LINE, parseAddress(ANA.pn), { id: "MIO", fromMe: true }, "");
    expect(fake.sent.at(-1)!.content)
      .toEqual({ react: { text: "", key: { id: "MIO", remoteJid: ANA.pn, fromMe: true } } });
  });

  it("en el grupo de avisos de una comunidad va cifrada, y los demás la pueden abrir", async () => {
    const { driver, fake } = await conectado(YO);
    fake.grupo = { isCommunityAnnounce: true, addressingMode: "lid" } as never;
    await driver.react(LINE, grupo, { id: "ENC1", fromMe: false, raw: { raw: encuesta } }, "🙏");

    expect(fake.sent).toHaveLength(0);
    const { message } = fake.relayed[0]! as { message: proto.IMessage };
    // La abre Luis, desde su teléfono, con el mensaje original.
    const r = await abrirCifrado(
      { key: { id: "X", remoteJid: GRUPO, fromMe: false, participant: MI_LID }, message, messageTimestamp: 1_800_000_000 } as WAMessage,
      { yo: { id: LUIS.pn, lid: LUIS.lid }, original: async () => encuesta as never },
    );
    expect(r).toMatchObject({ hecho: { event: "message.reaction", data: { emoji: "🙏", reactor: MI_LID } } });
  });

  it("en un canal, sin el número de la publicación, lo dice en vez de fingir", async () => {
    const { driver, fake } = await conectado(YO);
    await expect(driver.react(LINE, parseAddress("120363000000000000@newsletter"), { id: "N1", fromMe: false }, "👍"))
      .rejects.toMatchObject({ code: "validation_failed" });
    expect(fake.sent).toHaveLength(0);
  });

  it("votar lleva la clave exacta de la encuesta y su secreto", async () => {
    const { driver, fake } = await conectado(YO);
    await driver.votePoll(LINE, grupo, { id: "ENC1", fromMe: false, raw: { raw: encuesta } }, ["Martes"]);
    const { pollVote } = fake.sent.at(-1)!.content as {
      pollVote: { key: Record<string, unknown>; selectedOptions: string[]; messageSecret: Uint8Array };
    };
    expect(pollVote.key).toMatchObject({ id: "ENC1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid });
    expect(pollVote.selectedOptions).toEqual(["Martes"]);
    expect(Buffer.from(pollVote.messageSecret).equals(secreto)).toBe(true);
  });

  it("sin el original no hay secreto, y lo dice en vez de mandar un voto ilegible", async () => {
    const { driver, fake } = await conectado(YO);
    await expect(driver.votePoll(LINE, grupo, { id: "X", fromMe: false, raw: null }, ["Lunes"]))
      .rejects.toMatchObject({ code: "validation_failed" });
    expect(fake.sent).toHaveLength(0);
  });

  it("pedir otra vez uno que está saliendo espera a ese, no lo manda dos veces", async () => {
    // Un vídeo grande que tarda, y la cola que lo da por perdido y lo reintenta.
    const { driver, fake } = await conectado(YO);
    const cmd = {
      lineId: LINE, to: parseAddress(ANA.pn), clientMessageId: "doble", kind: "text" as const,
      input: { to: ANA.pn, text: "una vez" },
    };
    const [a, b] = await Promise.all([driver.send(cmd), driver.send(cmd)]);
    expect(b).toEqual(a);
    expect(fake.sent).toHaveLength(1);
  });

  it("el «leído» de un grupo va a quien escribió cada mensaje", async () => {
    const { driver, fake } = await conectado(YO);
    await driver.markRead(LINE, grupo, [
      { id: "A", fromMe: false, author: ANA.lid }, { id: "B", fromMe: false, author: LUIS.lid },
    ]);
    expect(fake.read).toEqual([[
      { id: "A", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
      { id: "B", remoteJid: GRUPO, fromMe: false, participant: LUIS.lid },
    ]]);
  });

  it("responder lleva dentro la copia del citado y quién lo escribió", async () => {
    /*
     * WhatsApp no busca el original: enseña la copia que viaja en la respuesta.
     * Iba vacía, y las respuestas del panel llegaban con la cita en blanco.
     */
    const { driver, fake } = await conectado(YO);
    const citado = { key: { id: "Q1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid }, message: { conversation: "¿lo tienes?" } };
    await driver.send({
      lineId: LINE, to: grupo, clientMessageId: "resp-1", kind: "text",
      input: { to: GRUPO, text: "sí", replyTo: "Q1" }, quoted: { id: "Q1", fromMe: false, raw: { raw: citado } },
    });
    const { quoted } = fake.sent.at(-1)!.options as { quoted: WAMessage };
    expect(quoted.key).toMatchObject({ id: "Q1", fromMe: false, participant: ANA.lid });
    expect(quoted.message?.conversation).toBe("¿lo tienes?");
  });

  it("citar algo NUESTRO en un grupo por LID nos nombra por el LID", async () => {
    // Baileys pone el teléfono, y en ese grupo ese teléfono no es de nadie.
    const { driver, fake } = await conectado(YO);
    fake.grupo = { addressingMode: "lid" } as never;
    await driver.send({
      lineId: LINE, to: grupo, clientMessageId: "resp-2", kind: "text",
      input: { to: GRUPO, text: "eso", replyTo: "Q2" },
      quoted: { id: "Q2", fromMe: true, raw: { raw: { key: { id: "Q2" }, message: { conversation: "lo mío" } } } },
    });
    const { quoted } = fake.sent.at(-1)!.options as { quoted: WAMessage };
    expect(quoted.key).toMatchObject({ id: "Q2", participant: MI_LID });
  });

  it("los datos de un grupo no se piden en cada acción, y un cambio los olvida", async () => {
    const { driver, fake } = await conectado(YO);
    const reaccionar = () => driver.react(LINE, grupo, { id: "M", fromMe: true }, "👍");
    for (let i = 0; i < 5; i++) await reaccionar();
    expect(fake.consultasDeGrupo).toBe(1);
    fake.emitRaw("group-participants.update", { id: GRUPO, action: "add", participants: [] });
    await reaccionar();
    expect(fake.consultasDeGrupo).toBe(2);
  });
});

describe("acuses", () => {
  const mio = (id: string, remoteJid: string) => ({ id, remoteJid, fromMe: true });

  it("repetidos —uno por dispositivo y otra vez al reconectar— se cuentan una vez", async () => {
    const { fake, eventos } = await conectado(YO);
    const key = mio("M1", ANA.lid);
    for (const status of [3, 3, 4, 3, 4]) fake.emitRaw("messages.update", [{ key, update: { status } }]);
    // Y el mismo, que Baileys anuncia también por el otro evento.
    fake.emitRaw("message-receipt.update", [{ key, receipt: { userJid: ANA.lid, readTimestamp: 1_800_000_000 } }]);
    await reposo(eventos);
    // Ni retroceden ni se repiten.
    expect(datos(eventos, "message.receipt").map((d) => d["state"])).toEqual(["delivered", "read"]);
  });

  it("los de un grupo dicen de quién son, y cada persona cuenta por su lado", async () => {
    const { fake, eventos } = await conectado(YO);
    for (const quien of [ANA.lid, LUIS.lid]) {
      fake.emitRaw("message-receipt.update", [{
        key: { ...mio("M1", GRUPO), participant: quien }, receipt: { userJid: quien, receiptTimestamp: 1_800_000_000 },
      }]);
    }
    await reposo(eventos);
    expect(datos(eventos, "message.receipt")).toMatchObject([
      { state: "delivered", participant: ANA.lid, at: 1_800_000_000_000 },
      { state: "delivered", participant: LUIS.lid },
    ]);
  });

  it("leer en el teléfono es otra cosa: vacía los no leídos, no acusa nada nuestro", async () => {
    const { fake, eventos } = await conectado(YO);
    // En un chat de dos: el mensaje es del otro y quien lee somos nosotros.
    fake.emitRaw("messages.update", [
      { key: { id: "A1", remoteJid: ANA.lid, fromMe: false }, update: { status: 4 } },
      { key: { id: "A2", remoteJid: ANA.lid, fromMe: false }, update: { status: 4 } },
    ]);
    // En un grupo: el participante somos nosotros, por el LID.
    fake.emitRaw("message-receipt.update", [{
      key: { id: "G1", remoteJid: GRUPO, fromMe: true, participant: MI_LID },
      receipt: { userJid: MI_LID, readTimestamp: 1_800_000_000 },
    }]);
    await reposo(eventos);
    expect(datos(eventos, "message.receipt")).toEqual([]);
    expect(datos(eventos, "chat.read")).toEqual([
      { chat: ANA.lid, messageIds: ["A1", "A2"], desde: "telefono" },
      { chat: GRUPO, messageIds: ["G1"], desde: "telefono" },
    ]);
  });

  it("un envío rechazado dice por qué", async () => {
    const { fake, eventos } = await conectado(YO);
    fake.emitRaw("messages.update", [{
      key: mio("M1", ANA.pn), update: { status: 0, messageStubParameters: ["463", "privacy"] },
    }]);
    await reposo(eventos);
    expect(datos(eventos, "message.receipt")[0])
      .toMatchObject({ state: "failed", reason: "WhatsApp lo rechazó (463): privacy" });
  });

  it("los de un estado no se cuentan", async () => {
    const { fake, eventos } = await conectado(YO);
    fake.emitRaw("message-receipt.update", [{
      key: mio("E1", "status@broadcast"), receipt: { userJid: ANA.pn, readTimestamp: 1_800_000_000 },
    }]);
    await reposo(eventos);
    expect(datos(eventos, "message.receipt")).toEqual([]);
  });

  it("lo escrito en el teléfono y ya entregado cuando nos llega trae su estado", async () => {
    const { fake, eventos } = await conectado(YO);
    fake.emitRaw("messages.upsert", { type: "append", messages: [{
      key: mio("T1", ANA.lid), message: { conversation: "desde el móvil" }, status: 4, messageTimestamp: 1_800_000_000,
    }] });
    await reposo(eventos);
    expect(datos(eventos, "message.sent")[0]).toMatchObject({ state: "read" });
  });
});

describe("no leídos y cambios de un chat", () => {
  const cambio = async (c: object) => {
    const { fake, eventos } = await conectado(YO);
    fake.emitRaw("chats.update", [{ id: ANA.lid, ...c }]);
    await reposo(eventos);
    return datos(eventos, "chat.updated");
  };

  it("un número positivo es cuántos sumar, no cuántos hay: los suma el motor", async () => {
    // Llega uno por mensaje. Guardarlo tal cual dejaba el contador siempre en 1,
    // y anunciarlo era una escritura y un aviso de más por cada mensaje.
    expect(await cambio({ unreadCount: 1, conversationTimestamp: 1_800_000_000 })).toEqual([]);
  });

  it("cero es que se leyó, y -1 que se marcó como no leído", async () => {
    expect(await cambio({ unreadCount: 0 })).toEqual([{ chat: ANA.lid, unreadCount: 0 }]);
    expect(await cambio({ unreadCount: -1 })).toEqual([{ chat: ANA.lid, markedUnread: true }]);
  });

  it("solo se cuenta lo que cambió", async () => {
    expect(await cambio({ pinned: null })).toEqual([{ chat: ANA.lid, pinned: false }]);
    expect(await cambio({ ephemeralExpiration: 86400 })).toEqual([{ chat: ANA.lid, ephemeral: 86400 }]);
  });

  it("al enlazar, el historial trae cuántos hay en el teléfono: cada chat, la primera vez que sale", async () => {
    const { fake, eventos } = await conectado(YO);
    const trozo = (syncType: number, chats: object[]): void => {
      fake.emitRaw("messaging-history.set", { syncType, contacts: [], messages: [], chats });
    };
    const hasta = 1_800_000_000;
    trozo(0, [
      { id: ANA.lid, unreadCount: 3, conversationTimestamp: hasta },
      { id: LUIS.lid, unreadCount: 0, markedAsUnread: true },
      // Lo que no dice no es un cero.
      { id: GRUPO, unreadCount: null },
    ]);
    // Los trozos siguientes repiten chats, y mientras llegan se pueden haber leído.
    trozo(3, [{ id: ANA.lid, unreadCount: 3, conversationTimestamp: hasta }, { id: GRUPO, unreadCount: 0 }]);
    // Lo que se le pide de más atrás no habla de cómo está ahora.
    trozo(6, [{ id: LUIS.pn, unreadCount: 0 }]);
    await reposo(eventos);
    expect(datos(eventos, "chat.updated")).toEqual([
      { chat: ANA.lid, unreadCount: 3, countedAt: hasta * 1000 },
      { chat: LUIS.lid, unreadCount: 0, markedUnread: true },
      { chat: GRUPO, unreadCount: 0 },
    ]);
  });
});

describe("al apagar", () => {
  it("deja de recibir y acaba lo que tenía a medias antes de guardar", async () => {
    // Uno que llegara mientras se cierra la base consta en WhatsApp como
    // entregado, y aquí no estaría.
    const { driver, fake, eventos } = await conectado(YO);
    let ingeridos = 0;
    driver.subscribe(async (e) => {
      if (e.event !== "message.received") return;
      await new Promise((r) => setTimeout(r, 30));
      ingeridos++;
    });
    const mensaje = (id: string) => ({
      key: { id, remoteJid: ANA.lid, fromMe: false }, message: { conversation: id }, messageTimestamp: 1_800_000_000,
    });
    fake.emitRaw("messages.upsert", { type: "notify", messages: [mensaje("A"), mensaje("B")] });
    await driver.flush();
    expect(ingeridos).toBe(2);

    fake.emitRaw("messages.upsert", { type: "notify", messages: [mensaje("C")] });
    await reposo(eventos);
    expect(ingeridos).toBe(2);
    // Y no es una desconexión: no hay que avisar a nadie.
    expect(eventos.some((e) => e.event === "session.disconnected")).toBe(false);
  });
});

describe("lo que no ha cambiado no se cuenta", () => {
  it("el mismo contacto con cada mensaje suyo es un solo aviso", async () => {
    const { fake, eventos } = await conectado(YO);
    for (let i = 0; i < 5; i++) fake.emitRaw("contacts.update", [{ id: ANA.lid, notify: "Ana" }]);
    await reposo(eventos);
    expect(datos(eventos, "contact.updated")).toHaveLength(1);
    fake.emitRaw("contacts.update", [{ id: ANA.lid, notify: "Ana María" }]);
    // Una foto nueva solo dice «cambió»: esa sí se cuenta cada vez.
    fake.emitRaw("contacts.update", [{ id: ANA.lid, imgUrl: "changed" }]);
    fake.emitRaw("contacts.update", [{ id: ANA.lid, imgUrl: "changed" }]);
    await reposo(eventos);
    expect(datos(eventos, "contact.updated")).toHaveLength(4);
  });
});

describe("el historial corrige lo que se perdió", () => {
  it("los mensajes viejos se entregan aparte, con sus reacciones y sus votos como están ahora", async () => {
    const recibidas: MessageSnapshot[] = [];
    const pedidas: unknown[] = [];
    const { fake, eventos } = await conectado(YO, {
      reconcile: async (fotos, opts) => { recibidas.push(...fotos); pedidas.push(opts?.requested); },
    });
    fake.emitRaw("messaging-history.set", { chats: [], contacts: [], messages: [
      { key: { id: "V1", remoteJid: GRUPO, participant: ANA.lid }, message: { conversation: "viejo" }, messageTimestamp: 1,
        reactions: [{ key: { participant: LUIS.lid }, text: "👍", senderTimestampMs: 5 }] },
      // En el historial, quién escribió en un grupo viene fuera de la clave.
      { key: { id: "V2", remoteJid: GRUPO }, participant: ANA.lid, message: { conversation: "sin nada" }, messageTimestamp: 2 },
      // Ni estados, ni canales, ni avisos, ni sobres vacíos.
      { key: { id: "E1", remoteJid: "status@broadcast", participant: ANA.lid }, message: { conversation: "estado" }, messageTimestamp: 3 },
      { key: { id: "N1", remoteJid: "120363000000000000@newsletter" }, message: { conversation: "canal" }, messageTimestamp: 3 },
      { key: { id: "G1", remoteJid: GRUPO }, messageStubType: 27, messageTimestamp: 3 },
      { key: { id: "R1", remoteJid: GRUPO, participant: ANA.lid }, messageTimestamp: 3,
        message: { reactionMessage: { key: { id: "V1", remoteJid: GRUPO }, text: "👍" } } },
    ] });
    fake.emitRaw("messaging-history.set", { syncType: 6, messages: [
      { key: { id: "V0", remoteJid: ANA.pn }, message: { conversation: "pedido" }, messageTimestamp: 1 },
    ] });
    await reposo(eventos);
    expect(recibidas).toMatchObject([
      { id: "V1", chat: GRUPO, reactions: [{ reactor: LUIS.lid, fromMe: false, emoji: "👍", at: 5 }], message: { text: "viejo" } },
      { id: "V2", chat: GRUPO, message: { text: "sin nada", timestamp: 2000, key: { participant: ANA.lid } } },
      { id: "V0", message: { text: "pedido" } },
    ]);
    expect(pedidas).toEqual([false, true]);
    // Y los mensajes del volcado siguen sin ingerirse como si fueran nuevos.
    expect(eventos.some((e) => e.event.startsWith("message."))).toBe(false);
  });
});

describe("reintentos que pide el destinatario", () => {
  const enviado = {
    key: { id: "3EB0MIO", remoteJid: ANA.pn, fromMe: true },
    message: { conversation: "hola", messageContextInfo: { messageSecret: secreto.toString("base64") } },
  };
  const recibido = { key: { id: "SUYO", remoteJid: ANA.pn, fromMe: false }, message: { conversation: "secreto de Ana" } };
  type Pedir = (k: { id: string; remoteJid: string; fromMe: boolean }) => Promise<proto.IMessage | undefined>;

  it("se sirve de lo guardado, así que vale también lo de antes de reiniciar", async () => {
    /*
     * Cuando un dispositivo no consigue descifrar un mensaje pide un
     * REINTENTO, y Baileys nos lo reclama por `getMessage`. Solo se tenía lo
     * enviado por este proceso: a quien pedía algo anterior se le quedaba
     * «esperando el mensaje» para siempre.
     */
    const { opciones } = await conectado(YO, conGuardados(enviado, recibido));
    const pedir = opciones["getMessage"] as Pedir;
    const m = await pedir({ id: "3EB0MIO", remoteJid: "51900111222:12@s.whatsapp.net", fromMe: true });
    expect(m?.conversation).toBe("hola");
    // Como bytes otra vez: en base64 el secreto no serviría.
    expect(Buffer.from(getMessageSecret(m)!).equals(secreto)).toBe(true);
  });

  it("no se le da a nadie un mensaje de otra conversación ni uno que no es nuestro", async () => {
    // La petición la puede fabricar cualquiera: basta con saber el identificador.
    const { opciones } = await conectado(YO, conGuardados(enviado, recibido));
    const pedir = opciones["getMessage"] as Pedir;
    expect(await pedir({ id: "3EB0MIO", remoteJid: LUIS.pn, fromMe: true })).toBeUndefined();
    expect(await pedir({ id: "SUYO", remoteJid: ANA.pn, fromMe: true })).toBeUndefined();
    expect(await pedir({ id: "NO-ESTA", remoteJid: ANA.pn, fromMe: true })).toBeUndefined();
  });
});

describe("credenciales clave a clave", () => {
  async function conClaves(credsDebounceMs = 5) {
    const fake = createFakeSocket(YO);
    let auth: { keys: { set(d: Record<string, Record<string, unknown>>): Promise<void> } } | null = null;
    const guardados: { credentials: Uint8Array | null; keys: readonly { type: string; id: string }[] }[] = [];
    let fallar = 0;
    const driver = new BaileysDriver({
      makeSocket: (o) => { auth = o.auth as never; return fake.socket; },
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0, credsDebounceMs, logger: MUDO,
    });
    await driver.connect({
      lineId: LINE, credentials: null, config: {},
      saveCredentials: async () => { throw new Error("no debería guardarse entera"); },
      credentialKeys: { saved: [], save: async (c) => {
        if (fallar > 0) { fallar--; throw new Error("la base no responde"); }
        guardados.push(c);
      } },
    });
    fake.emitConnection({ connection: "open" });
    return { driver, auth: auth!, guardados, fallarVeces: (n: number) => { fallar = n; } };
  }

  it("cada guardado lleva solo las claves que cambiaron", async () => {
    const { auth, guardados } = await conClaves();
    await auth.keys.set({ session: { a: Buffer.from([1]), b: Buffer.from([2]) } });
    await reposo(guardados, 15);
    await auth.keys.set({ session: { b: Buffer.from([3]) } });
    await reposo(guardados, 15);
    expect(guardados.map((g) => g.keys.map((k) => k.id))).toEqual([["a", "b"], ["b"]]);
    expect(guardados[0]!.credentials).not.toBeNull();
    expect(guardados[1]!.credentials).toBeNull();
  });

  it("enseñar un QR que nadie escanea no guarda nada", async () => {
    const { driver, guardados } = await conClaves();
    await driver.disconnect(LINE);
    expect(guardados).toEqual([]);
  });

  it("si la base falla, lo que no se guardó se guarda después", async () => {
    const { auth, guardados, fallarVeces } = await conClaves();
    fallarVeces(2);
    await auth.keys.set({ session: { a: Buffer.from([1]) } });
    await reposo(guardados, 30);
    expect(guardados.map((g) => g.keys.map((k) => k.id))).toEqual([["a"]]);
  });
});

const MUDO = {
  level: "silent", trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {},
  child: () => MUDO,
};
