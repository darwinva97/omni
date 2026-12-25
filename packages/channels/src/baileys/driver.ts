import { randomBytes } from "node:crypto";
import { Boom } from "@hapi/boom";
import makeWASocket, {
  type Chat, type Contact as Contacto, type GroupMetadata as MetadatosDeGrupo,
  Browsers, DisconnectReason, downloadMediaMessage,
  fetchLatestBaileysVersion, fetchLatestWaWebVersion, generateMessageIDV2, getMessageSecret, isJidGroup,
  isJidNewsletter, isJidStatusBroadcast, jidNormalizedUser, messageSecretCrypto, normalizeMessageContent, proto,
  type WAMessage, type WAMessageKey, type WASocket,
} from "baileys";
import {
  capabilitySet, ColasPorClave, conPlazo, deliveryStates, MapaAcotado, Memoria, OmniError, parseAddress, tryParseAddress,
  type Address, type ChannelDescriptor, type DeliveryState, type LineId,
} from "@omni/shared";
import {
  EventEmitterBase, PRESENCIA_ALQUILER_MS,
  type ChannelDriver, type ConnectRequest, type ConnectResult,
  type ChatAnchorMessage, type Collection, type CommunityMetadata, type ContactProfile,
  type DownloadedMedia, type ForwardSource, type GroupMetadata, type GroupPatch,
  type LineStatus, type MessageTarget, type NewsletterMetadata, type OrderDetails, type Product, type ProductInput, type OutboundCommand, type SendReceipt,
} from "../port.js";
import { ackToState, estadoDeRecibo, horaDeRecibo } from "./acuses.js";
import { Ajustes } from "./ajustes.js";
import { abrirCifrado, esCifrado, fotoDe, leerALaVista, type Hecho, type HechoDeRetirada } from "./anexos.js";
import { BlobAuthStore } from "./auth-store.js";
import { claveDe, deterministicMessageId, esYo, mensajeGuardado, normalizeKey, type Yo } from "./claves.js";
import { GuardadoAgrupado } from "./guardado.js";
import { silenciarSecretosDeLibsignal } from "./silenciar-libsignal.js";
import { toBaileysContent } from "./content.js";
import {
  esVacio, extractMentions, extractReply, extractText, HOST_DE_MEDIOS, hostDeMedio, messageKind, nodoDeMedio,
} from "./contenido.js";
import { anclaBaileys, toCommunityMetadata, toGroupMetadata, toNewsletterMetadata, toProduct } from "./formas.js";
import { ColaEnSerie, fundirPorClave, procesarPorLotes } from "./por-lotes.js";
import { seguirPidiendoPendientes, type Pendientes } from "./pendientes.js";

/**
 * Driver de WhatsApp sobre Baileys.
 *
 * Conduce un cliente NO OFICIAL: habla el protocolo multidispositivo
 * directamente. Es el más ligero —decenas de megas por línea frente a los
 * cientos de un navegador headless— y el más fácil de identificar para
 * WhatsApp. Quien lo use debe asumir que la cuenta puede ser restringida.
 */

export const BAILEYS_DESCRIPTOR: ChannelDescriptor = {
  kind: "whatsapp.baileys",
  network: "whatsapp",
  linkMethod: "qr",
  risk: "unofficial",
  approxMemoryMbPerLine: 60,
  capabilities: capabilitySet(
    "send.text", "send.image", "send.video", "send.audio", "send.document",
    "send.sticker", "send.location", "send.contact", "send.poll", "send.reaction",
    "send.reply", "send.mentions", "send.viewOnce", "send.forward",
    "message.edit", "message.delete", "message.receipts", "poll.vote",
    "chat.read", "chat.presence", "chat.typing", "presence.watch", "chat.archive", "chat.mute", "chat.ephemeral",
    "group.read", "group.create", "group.manage", "group.invite", "group.participants",
    "chat.clear", "chat.delete",
    "contact.check", "contact.block", "contact.profile", "identity.lid",
    "call.receive", "call.reject",
    "community.read", "community.manage",
    "catalog.read", "catalog.manage",
    "newsletter.read", "newsletter.send", "history.sync", "media.decrypt",
    // Deliberadamente AUSENTES: `send.buttons` y `send.list` necesitan un fork,
    // y `label.manage` no lo expone el protocolo de forma estable. Declararlas
    // haría que la API aceptara peticiones que luego no llegan a ninguna parte.
  ),
};

interface LineRuntime {
  socket: WASocket | null;
  status: LineStatus;
  readonly orgId: string;
  /** Con qué se conectó: de ahí salen los mensajes guardados y a dónde van las credenciales. */
  readonly req: ConnectRequest;
  readonly store: BlobAuthStore;
  /** Por donde pasa TODO guardado de credenciales. Ver `guardado.ts`. */
  readonly guardado: GuardadoAgrupado;
  /** Reintentos de reconexión consumidos, para el retardo creciente. */
  attempts: number;
  /** El reintento programado, para poder cancelarlo al cerrar o reemplazar la línea. */
  reintento: ReturnType<typeof setTimeout> | null;
  /** Cuándo se abrió el socket actual: un «conectando» eterno no puede bloquear un `connect`. */
  abiertoEn: number;
  closing: boolean;
  /**
   * Del identificador del proveedor al que puso el cliente.
   *
   * WhatsApp devuelve el suyo y lo que vuelve por los eventos lleva solo ese,
   * así que sin este puente quien envió un mensaje no puede reconocerlo cuando
   * le vuelve: el panel se quedaba con el mensaje en «queued» para siempre
   * porque los acuses hablaban de un identificador que él no conocía.
   */
  readonly porProveedor: MapaAcotado<string, string>;
  /**
   * El alquiler de «en línea»: cuándo vence, y el temporizador que vuelve a
   * poner la cuenta fuera de línea. Ver `watchPresence`.
   */
  enLinea: { hasta: number; temporizador: ReturnType<typeof setTimeout> } | null;
  /** A quién ya se pidió seguir, y cuándo: no hace falta repetirlo cada vez. */
  readonly seguidas: Map<string, number>;
  /**
   * Envíos recientes por `clientMessageId`, también los que aún están saliendo.
   *
   * La cola ya evita encolar dos veces, pero un trabajo SÍ se reintenta: si el
   * primer intento llegó a WhatsApp y falló al anotarse, el reintento mandaría
   * el mensaje otra vez. Esto lo corta dentro del proceso. Caducan para que uno
   * que se quede colgado no impida volver a intentarlo.
   */
  readonly envios: Memoria<SendReceipt>;
  /**
   * Lo que llega en bloque, en serie y por lotes: la agenda —contactos y
   * parejas LID ↔ teléfono, con el volcado del historial— y los cambios de
   * chat. Ver `por-lotes.ts`. Viven con la línea y no con el socket: un trozo
   * a medias sigue valiendo aunque el socket se reconecte.
   */
  readonly agenda: ColaEnSerie;
  readonly chats: ColaEnSerie;
  /**
   * Lo que pasa en cada conversación, en orden: mensajes, reacciones, votos y
   * acuses. Un voto adelantado a su encuesta no se podía abrir y se perdía.
   */
  readonly hilos: ColasPorClave;
  /**
   * Hasta dónde se ha contado ya cada acuse. WhatsApp los repite —uno por
   * dispositivo, y otra vez al reconectar—, y cada uno costaba una consulta.
   */
  readonly acuses: MapaAcotado<string, number>;
  /** Lo último que se anunció de cada contacto: llega con cada mensaje suyo, sin cambios. */
  readonly fichas: MapaAcotado<string, string>;
  /** Los grupos, para no preguntar por sus miembros en cada envío. */
  readonly grupos: MapaAcotado<string, { meta: MetadatosDeGrupo; hasta: number }>;
  /** Mensajes guardados que se han consultado hace nada: una encuesta recibe los votos en ráfaga. */
  readonly originales: MapaAcotado<string, { m: WAMessage; hasta: number }>;
  /** Votos, reacciones y ediciones cifrados que llegaron antes que su mensaje. */
  readonly huerfanos: MapaAcotado<string, WAMessage[]>;
  /** De los que no se pudieron descifrar, su hora. La copia que se pide viene con la de ahora. */
  readonly sinAbrir: MapaAcotado<string, WAMessage["messageTimestamp"]>;
  /** Los chats de los que el teléfono ya ha dicho, en este enlace, cuántos hay sin leer. */
  readonly contados: Set<string>;
  /** La puesta al día del socket actual. Ver `pendientes.ts`. */
  pendientes: Pendientes | null;
  /** Archivado, silenciado y fijado, al día con el teléfono. Ver `ajustes.ts`. */
  readonly ajustes: Ajustes;
}

export type SocketFactory = (opts: Parameters<typeof makeWASocket>[0]) => WASocket;

/** Lo mínimo del registro que espera Baileys. */
export interface RegistroBaileys {
  level: string;
  trace(...a: unknown[]): void;
  debug(...a: unknown[]): void;
  info(...a: unknown[]): void;
  warn(...a: unknown[]): void;
  error(...a: unknown[]): void;
  fatal?(...a: unknown[]): void;
  child(ligaduras?: unknown): RegistroBaileys;
}

export interface BaileysOptions {
  /**
   * Registro que se le pasa a Baileys.
   *
   * Sin poder subirlo a `debug` no hay forma de ver el diálogo con el servidor
   * de WhatsApp, y hay fallos —un mensaje que el servidor acepta y ningún
   * cliente muestra— que solo se ven ahí.
   */
  readonly logger?: RegistroBaileys;
  /** Permite inyectar un socket falso en las pruebas. */
  readonly makeSocket?: SocketFactory;
  readonly fetchVersion?: typeof fetchLatestBaileysVersion;
  /** Retardo base entre reintentos de reconexión, en ms. */
  readonly reconnectBaseMs?: number;
  /** Tope del retardo entre reintentos, en ms. Se reintenta SIEMPRE; esto solo acota la espera. */
  readonly reconnectMaxMs?: number;
  /**
   * A partir de cuántos reintentos seguidos se avisa con `session.error`.
   * Ya no es un límite: la línea sigue reintentando. Ver `#programarReconexion`.
   */
  readonly maxReconnectAttempts?: number;
  /**
   * Cuánto se agrupan los cambios de credenciales antes de guardarlos, en ms.
   * Ver `guardado.ts`: guardar en cada cambio tumbaba el proceso por memoria.
   */
  readonly credsDebounceMs?: number;
  /**
   * Cuánto espera `connect` a que llegue el QR antes de devolver.
   * Bajarlo a 0 hace que vuelva enseguida y haya que sondear el estado.
   */
  readonly linkWaitMs?: number;
  /** Cuánto se espera antes de poner al día los ajustes y pedir las claves que falten. Ver `ajustes.ts`. */
  readonly ajustesMs?: number;
  /** Cuánto se espera a que el teléfono vuelva a subir un fichero que WhatsApp ya no tiene. */
  readonly reenvioMs?: number;
}

export class BaileysDriver extends EventEmitterBase implements ChannelDriver {
  readonly descriptor = BAILEYS_DESCRIPTOR;
  readonly #lines = new Map<string, LineRuntime>();
  readonly #make: SocketFactory;
  readonly #fetchVersion: typeof fetchLatestBaileysVersion;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  readonly #maxAttempts: number;
  /** La versión de WhatsApp Web, para no pedirla por la red en cada reconexión. */
  #version: { valor: [number, number, number]; hasta: number } | null = null;
  readonly #credsDebounceMs: number;
  readonly #linkWaitMs: number;
  readonly #ajustesMs: number | undefined;
  readonly #reenvioMs: number;
  readonly #logger: RegistroBaileys | null;

  constructor(opts: BaileysOptions = {}) {
    super();
    // Antes de que Baileys abra nada: ver `silenciar-libsignal.ts`.
    silenciarSecretosDeLibsignal();
    this.#make = opts.makeSocket ?? ((o) => makeWASocket(o));
    this.#fetchVersion = opts.fetchVersion ?? versionDeWhatsAppWeb;
    this.#reconnectBaseMs = opts.reconnectBaseMs ?? 2000;
    this.#reconnectMaxMs = opts.reconnectMaxMs ?? 5 * 60_000;
    this.#maxAttempts = opts.maxReconnectAttempts ?? 5;
    this.#credsDebounceMs = opts.credsDebounceMs ?? 1000;
    this.#linkWaitMs = opts.linkWaitMs ?? 8000;
    this.#ajustesMs = opts.ajustesMs;
    this.#reenvioMs = opts.reenvioMs ?? 60_000;
    this.#logger = opts.logger ?? null;
  }

  // ---------------------------------------------------------------- conexión

  async connect(req: ConnectRequest): Promise<ConnectResult> {
    const orgId = String(req.config["orgId"] ?? "");
    const existente = this.#lines.get(req.lineId);
    if (existente?.status.state === "connected") return { status: existente.status };

    /*
     * Una línea a medio conectar —o enseñando su QR— ya tiene su socket: abrir
     * otro dejaba DOS sesiones de WhatsApp con las mismas credenciales,
     * pisándose, y el primer socket huérfano reconectándose por su cuenta. Se
     * devuelve la que hay. Solo si lleva demasiado «conectando» se da por
     * colgada y se sustituye.
     */
    if (
      existente && !existente.closing && existente.socket &&
      (existente.status.state === "awaiting-link" ||
        (existente.status.state === "connecting" && Date.now() - existente.abiertoEn < 60_000))
    ) {
      await this.#awaitLinkable(existente, this.#linkWaitMs);
      return { status: existente.status };
    }

    /*
     * Cualquier otra que quede —caída esperando su reintento, con error— se
     * retira del todo antes de abrir la nueva. Su sesión en memoria es más
     * reciente que la de la base (puede tener un guardado pendiente), así que
     * la nueva la hereda. Salvo que la desvincularan, o que la base diga que
     * no hay credenciales: cerrar sesión las borra, y heredarlas volvía a
     * entrar sin pedir el QR.
     */
    const heredada = existente && existente.status.state !== "logged-out"
      && (req.credentials !== null || existente.guardado.pendiente)
      ? existente.store : null;
    if (existente) await this.#retirar(existente);

    /*
     * Lo que cambió se recoge AL GUARDAR, no al avisar: así un guardado
     * pendiente siempre lleva lo último y cien avisos son una sola escritura.
     */
    const guardado = new GuardadoAgrupado(
      () => guardarCredenciales(req, store),
      this.#credsDebounceMs,
      (error) => {
        const detalle = { lineId: req.lineId, err: (error as Error)?.message ?? String(error) };
        if (this.#logger) this.#logger.error(detalle, "no se pudieron guardar las credenciales; se reintenta");
        else console.error("no se pudieron guardar las credenciales; se reintenta", detalle);
      },
    );
    const store = heredada
      ?? BlobAuthStore.from(req.credentials, () => {}, req.credentialKeys?.saved);
    store.avisarA(() => guardado.marcar());
    // Un blob de antes se pasa a claves sueltas en cuanto se abre, sin esperar.
    if (store.pendiente) guardado.marcar();

    const line: LineRuntime = {
      socket: null,
      status: { state: "connecting" },
      orgId,
      req,
      store,
      guardado,
      attempts: 0,
      reintento: null,
      abiertoEn: Date.now(),
      closing: false,
      // Acotados todos: una línea muy activa no puede crecer sin límite.
      envios: existente?.envios ?? new Memoria({ maximo: 2000, vidaMs: 10 * 60_000 }),
      porProveedor: existente?.porProveedor ?? new MapaAcotado(2000),
      enLinea: null,
      seguidas: new Map(),
      agenda: existente?.agenda ?? new ColaEnSerie(),
      chats: existente?.chats ?? new ColaEnSerie(),
      hilos: existente?.hilos ?? new ColasPorClave(),
      acuses: new MapaAcotado(5000),
      fichas: existente?.fichas ?? new MapaAcotado(5000),
      grupos: new MapaAcotado(500),
      originales: new MapaAcotado(64),
      huerfanos: existente?.huerfanos ?? new MapaAcotado(500),
      sinAbrir: existente?.sinAbrir ?? new MapaAcotado(50_000),
      contados: new Set(),
      pendientes: null,
      ajustes: new Ajustes({
        tengo: (id) => store.tieneClaveDeAjustes(id),
        ...(this.#ajustesMs !== undefined ? { esperaMs: this.#ajustesMs } : {}),
        avisar: (detalle, msg) => this.#logger?.info({ lineId: req.lineId, ...detalle }, msg),
      }),
    };
    store.siFaltaClave((id) => { line.ajustes.falta(id); });
    this.#lines.set(req.lineId, line);

    await this.#open(req.lineId, line, req.config);

    /*
     * Se espera un momento a que llegue el QR (o a que abra con credenciales
     * guardadas). El QR tarda un instante en llegar desde WhatsApp, y devolver
     * "connecting" obliga a quien llama a hacer sondeo para algo que casi
     * siempre está listo en menos de un segundo.
     */
    await this.#awaitLinkable(line, this.#linkWaitMs);
    return { status: line.status };
  }

  async #awaitLinkable(line: LineRuntime, timeoutMs: number): Promise<void> {
    const limite = Date.now() + timeoutMs;
    while (Date.now() < limite) {
      if (line.status.state !== "connecting") return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /**
   * La versión de WhatsApp Web que se anuncia al conectar.
   *
   * Se pedía a la red en CADA apertura, y WhatsApp cierra la conexión más o
   * menos cada hora: una petición de más por reconexión, y una espera más si
   * la red va lenta justo entonces. Vale unas horas; si falla la consulta,
   * sirve la última conocida.
   */
  async #versionActual(): Promise<[number, number, number] | undefined> {
    if (this.#version && Date.now() < this.#version.hasta) return this.#version.valor;
    const r = await this.#fetchVersion().catch(() => null);
    if (r?.version) {
      this.#version = { valor: r.version as [number, number, number], hasta: Date.now() + 6 * 3600_000 };
      return this.#version.valor;
    }
    return this.#version?.valor;
  }

  async #open(lineId: string, line: LineRuntime, config: Readonly<Record<string, unknown>>): Promise<void> {
    const version = await this.#versionActual();
    line.abiertoEn = Date.now();

    const socket = this.#make({
      ...(version ? { version } : {}),
      auth: line.store.state(),
      // Se desactiva el QR en el terminal: aquí el QR viaja por evento hacia el
      // panel, y escribirlo en los registros lo dejaría en texto plano.
      printQRInTerminal: false,
      browser: Browsers.appropriate("Chrome"),
      syncFullHistory: config["syncFullHistory"] === true,
      markOnlineOnConnect: false,
      ...(this.#logger ? { logger: this.#logger } : {}),
      ...(config["proxyUrl"] ? { agent: undefined } : {}),
      /*
       * Baileys pide un mensaje para dos cosas: volver a mandar uno nuestro a
       * un dispositivo que no pudo descifrarlo, y sacar el secreto de uno al
       * que apunta un voto. Sale de la base, así que funciona también con lo
       * de antes de reiniciar: antes solo estaba lo enviado por este proceso,
       * y a quien pedía algo más viejo se le quedaba en «esperando el mensaje».
       *
       * SOLO se devuelve si es de quien dice la clave y del chat que dice. Una
       * petición de reenvío la puede fabricar cualquiera, y darle por su id un
       * mensaje de otra conversación sería regalárselo.
       */
      getMessage: async (key: WAMessageKey) => {
        const m = await this.#original(line, key, true);
        return m ? proto.Message.fromObject(m.message!) : undefined;
      },
      // Sin esto, cada envío a un grupo pregunta antes por todos sus miembros.
      cachedGroupMetadata: (jid: string) => this.#grupo(line, jid),
    } as Parameters<typeof makeWASocket>[0]);

    line.socket = socket;
    // La puesta al día es de cada socket: la del anterior ya no pide nada.
    line.pendientes?.parar();
    line.pendientes = seguirPidiendoPendientes(socket as never, {
      avisar: (detalle, msg) => this.#logger?.info({ lineId, ...detalle }, msg),
    });
    // Un socket nuevo nace fuera de línea y sin seguir a nadie: lo anterior
    // era del socket viejo, y darlo por vigente dejaría de pedirlo.
    if (line.enLinea) clearTimeout(line.enLinea.temporizador);
    line.enLinea = null;
    line.seguidas.clear();
    this.#wire(lineId, line, socket, config);
  }

  #wire(
    lineId: string,
    line: LineRuntime,
    socket: WASocket,
    config: Readonly<Record<string, unknown>>,
  ): void {
    const ev = socket.ev;

    ev.on("creds.update", () => {
      line.store.markCredsUpdated(socket.authState.creds);
      line.ajustes.revisar();
    });

    ev.on("connection.update", (update) => {
      void this.#onConnectionUpdate(lineId, line, socket, config, update);
    });

    ev.on("messages.upsert", ({ messages, type }) => {
      /*
       * Dos tipos, y hacen falta los dos.
       *
       * `notify` son los mensajes nuevos que llegan de fuera. Lo que uno
       * escribe desde OTRO dispositivo de la misma cuenta —el teléfono, con el
       * panel abierto— llega como `append`, porque para el servidor no es una
       * notificación: es un mensaje que se añade a una conversación que ya
       * tienes. Descartarlo dejaba el panel sin la mitad de la conversación.
       *
       * De `append` solo se acepta lo PROPIO. Ese tipo también lo usa WhatsApp
       * para rellenar huecos de historial, y tragarlo entero reingeriría
       * conversaciones viejas como si acabaran de llegar, subiéndolas en la
       * lista y marcándolas sin leer.
       */
      for (const m of messages) {
        if (type !== "notify" && !m.key.fromMe && !esPendienteRecibido(m, line)) continue;
        this.#enHilo(lineId, line, m.key.remoteJid, () => this.#onMessage(lineId, line, m));
      }
    });

    /*
     * De los cambios de un mensaje solo se mira su ESTADO. Las ediciones, los
     * votos y las retiradas que Baileys también anuncia por aquí ya se han
     * leído del mensaje que los trajo: ver `anexos.ts`.
     */
    ev.on("messages.update", (updates) => {
      this.#acusar(lineId, line, updates.flatMap((u) => {
        const estado = ackToState(u.update.status);
        const motivo = estado === "failed" ? motivoDeRechazo(u.update.messageStubParameters) : undefined;
        return estado ? [{ key: u.key, estado, at: Date.now(), ...(motivo ? { motivo } : {}) }] : [];
      }));
    });

    ev.on("message-receipt.update", (updates) => {
      this.#acusar(lineId, line, updates.map((u) => ({
        key: u.key, estado: estadoDeRecibo(u.receipt), at: horaDeRecibo(u.receipt),
        de: u.receipt.userJid ?? undefined,
      })));
    });

    ev.on("messages.delete", (item) => {
      // «Eliminar para mí» desde el teléfono. Lo retirado para todos llega como
      // un mensaje más y se lee en `anexos.ts`.
      for (const k of "keys" in item ? item.keys : []) {
        this.#enHilo(lineId, line, k.remoteJid, () =>
          this.emit("message.deleted", line.orgId, lineId, { key: normalizeKey(k) }));
      }
    });

    ev.on("groups.update", (updates) => {
      for (const g of updates) {
        if (g.id) line.grupos.delete(g.id);
        void this.emit("group.updated", line.orgId, lineId, { group: g.id, subject: g.subject });
      }
    });

    ev.on("group-participants.update", (update) => {
      line.grupos.delete(update.id);
      void this.emit("group.participants", line.orgId, lineId, {
        group: update.id, action: update.action, participants: update.participants,
      });
    });

    /*
     * Los contactos llegan por DOS eventos y hacen falta los dos.
     *
     * `contacts.upsert` es el volcado inicial de la agenda al enlazar —de ahí
     * salen casi todos los nombres guardados— y `contacts.update` son los
     * cambios posteriores. Escuchando solo el segundo, una cuenta recién
     * enlazada se queda sin un solo nombre de agenda hasta que alguien se
     * renombre.
     */
    const fichaDe = (c: Partial<Contacto> & { id: string }): {
      address: string; savedName: string | null; pushName: string | null;
      username?: string; lid?: string; phone?: string; imgUrl?: string | null;
    } => ({
      address: c.id,
      // `name` es el que TÚ le pusiste en tu agenda; `notify` el que esa
      // persona se puso a sí misma. Son dos datos distintos y los dos
      // valen: el tuyo manda al enseñarlo, el suyo es el recambio.
      savedName: c.name ?? null,
      /*
       * El nombre verificado de una empresa va con el que la persona se
       * puso, no con el de agenda: lo eligió ella, no tú. Mezclado con
       * el de agenda ganaba a todo, y una empresa que tienes guardada
       * como «Banco» salía con su nombre comercial.
       */
      pushName: c.notify ?? c.verifiedName ?? null,
      // El @usuario de WhatsApp, cuando lo tiene: tercero en el orden.
      ...(c.username ? { username: c.username } : {}),
      /*
       * Sus DOS direcciones, cuando vienen.
       *
       * La agenda guarda a la gente por su teléfono y los chats se abren
       * con su LID: sin saber que son la misma persona, el nombre que le
       * pusiste no llega a la conversación. Esto se tiraba.
       */
      ...(c.lid ? { lid: c.lid } : {}),
      ...(c.phoneNumber ? { phone: c.phoneNumber } : {}),
      ...(c.imgUrl !== undefined ? { imgUrl: c.imgUrl } : {}),
    });

    /*
     * Las parejas LID ↔ teléfono que WhatsApp va revelando.
     *
     * Es lo que une un chat abierto por LID con el nombre que le pusiste por
     * su número. Baileys las anuncia en dos sitios y no las escuchaba nadie.
     * Salen como `contact.updated` sin nombres: el motor aprende la pareja y
     * no toca ninguna ficha.
     */
    type Pareja = { lid?: string; pn?: string };

    /*
     * Todo lo de la agenda pasa por UNA cola por línea, en serie y por lotes.
     *
     * Al enlazar, el volcado trae miles de contactos y de parejas de golpe, y
     * cada uno acaba en consultas a la base. Lanzarlos todos a la vez dejaba
     * el pool de Postgres con miles de consultas en cola delante de `/health`
     * y del panel: la sonda caducaba durante minutos aunque el proceso
     * estuviera vivo. Ver `por-lotes.ts`.
     *
     * En serie también por el orden: un cambio suelto que llega mientras se
     * ingiere el volcado no puede adelantarse a él y quedar pisado por un
     * dato más viejo.
     */
    const anotarAgenda = (
      contactos: readonly Partial<Contacto>[] = [], parejas: readonly Pareja[] = [],
    ): void => {
      if (contactos.length === 0 && parejas.length === 0) return;
      void line.agenda.encolar(async () => {
        // Lo repetido se funde: el mismo contacto llega por varios caminos
        // dentro del mismo volcado, y cada repetición eran consultas de más.
        const fichas = fundirPorClave(
          contactos.filter((c): c is Partial<Contacto> & { id: string } => Boolean(c.id)),
          (c) => c.id,
        );
        /*
         * Una pareja que ya trae el propio contacto no se anuncia otra vez:
         * el motor la aprende de la ficha (dirección y LID o teléfono).
         */
        const dichas = new Set(fichas.map((c) => `${c.lid ?? c.id}|${c.phoneNumber ?? c.id}`));
        const nuevas = fundirPorClave(
          parejas.filter((p): p is Required<Pareja> => Boolean(p.lid && p.pn)),
          (p) => p.lid,
        ).filter((p) => !dichas.has(`${p.lid}|${p.pn}`));

        /*
         * Y lo que no ha cambiado no se cuenta: Baileys anuncia el contacto con
         * CADA mensaje suyo, y eran dos escrituras por mensaje para dejarlo
         * todo como estaba. Una foto nueva sí: solo dice «cambió», no a cuál.
         */
        const cambiadas = fichas.map(fichaDe).filter((f) => {
          const firma = JSON.stringify(f);
          if (f.imgUrl === undefined && line.fichas.get(f.address) === firma) return false;
          line.fichas.set(f.address, firma);
          return true;
        });

        await procesarPorLotes(cambiadas, (f) => this.emit("contact.updated", line.orgId, lineId, f));
        await procesarPorLotes(nuevas, (p) => this.emit("contact.updated", line.orgId, lineId, {
          address: p.pn, lid: p.lid, phone: p.pn,
        }));
      });
    };

    ev.on("contacts.upsert", (contactos) => anotarAgenda(contactos));
    ev.on("contacts.update", (contactos) => anotarAgenda(contactos));
    ev.on("lid-mapping.update", (pareja) => anotarAgenda([], [pareja]));
    /*
     * Y el volcado del historial, que es de donde sale la AGENDA.
     *
     * Los nombres que uno guarda no viajan en los mensajes ni en la
     * sincronización de estado: llegan aquí, con el volcado inicial. Sin
     * escuchar esto, una cuenta puede tener ciento sesenta contactos conocidos
     * y ni un solo nombre de los que su dueño les puso.
     *
     * Los MENSAJES del volcado no pasan por la ingesta, y así se queda: los
     * marcaría sin leer y dispararía automatizaciones y webhooks como si
     * acabaran de llegar. Se le dan al motor aparte: los que falten —lo que
     * pasó mientras la línea no estaba— entran callados, y de los que ya están
     * se corrigen sus reacciones y sus votos, que vienen COMO ESTÁN en el
     * teléfono. Va detrás de la agenda, que es la que dice qué LID es de quién.
     */
    ev.on("messaging-history.set", ({ chats, contacts, lidPnMappings, messages, syncType }) => {
      anotarAgenda(contacts ?? [], lidPnMappings ?? []);
      const { reconcile } = line.req;
      const requested = syncType === proto.HistorySync.HistorySyncType.ON_DEMAND;
      const yo = this.#yo(line);
      const fotos = !reconcile ? [] : (messages ?? []).flatMap((m) => {
        // En el historial, quién escribió en un grupo va fuera de la clave.
        if (m.participant && !m.key.participant) m.key.participant = m.participant;
        const foto = fotoDe(m, yo);
        const message = esDelHistorial(m, yo) ? this.#sobre(line, m) : undefined;
        return foto || message
          ? [{ id: m.key.id!, chat: m.key.remoteJid!, ...foto, ...(message ? { message } : {}) }] : [];
      });
      if (fotos.length > 0) void line.agenda.encolar(() => reconcile!(fotos, { requested }));

      /*
       * Y cuántos hay sin leer, que el teléfono lo trae contado. Sin eso, lo
       * leído allí mientras la línea no estaba seguía aquí pendiente, y lo que
       * llegó y nadie ha abierto salía como leído. Detrás de los mensajes, para
       * que su chat ya exista. De cada chat vale la primera vez: los trozos
       * siguientes lo repiten, y entretanto se puede haber leído.
       */
      if (requested) return;
      const cuentas = (chats ?? []).flatMap((c) => {
        const cuenta = c.id && !line.contados.has(c.id) ? sinLeerDelHistorial(c) : null;
        if (!cuenta) return [];
        line.contados.add(c.id!);
        return [{ chat: c.id!, ...cuenta }];
      });
      if (cuentas.length > 0) {
        void line.agenda.encolar(() => procesarPorLotes(
          cuentas, (c) => this.emit("chat.updated", line.orgId, lineId, c)));
      }
    });

    /*
     * Los cambios de chat también llegan en bloque —la sincronización de
     * estado al enlazar trae los de cada chat archivado, fijado o silenciado—
     * y van por su propia cola, por lotes. Propia para que un volcado de
     * agenda no retrase un «archivado» que acaba de hacerse en el teléfono.
     */
    ev.on("chats.update", (chats) => {
      /*
       * Se emite lo que CAMBIÓ, no lo que falta.
       *
       * WhatsApp manda una actualización con solo los campos tocados, así que
       * un `?? null` convertía «esto no cambió» en «esto se puso a nada»:
       * silenciar desde el teléfono llegaba aquí como un chat archivado y sin
       * pendientes. `undefined` se omite, y quien lo reciba sabe distinguir
       * ambas cosas.
       */
      const cambios = fundirPorClave(
        chats.filter((c): c is typeof c & { id: string } => Boolean(c.id)), (c) => c.id,
      ).map((c) => ({
        chat: c.id,
        ...(sinLeer(c.unreadCount)),
        ...(c.archived !== undefined ? { archived: c.archived } : {}),
        ...(c.pinned !== undefined ? { pinned: Boolean(c.pinned) } : {}),
        /*
         * El silencio se guarda como INSTANTE, que es como lo entiende
         * WhatsApp: «hasta las seis», no «ocho horas». Una duración
         * guardada caduca mal en cuanto el proceso se reinicia.
         */
        ...(c.muteEndTime !== undefined
          ? { mutedUntil: c.muteEndTime ? Number(c.muteEndTime) : null }
          : {}),
        // Los mensajes temporales, cuando WhatsApp los dice: 0 = desactivados.
        ...(c.ephemeralExpiration !== undefined
          ? { ephemeral: Number(c.ephemeralExpiration ?? 0) }
          : {}),
        // Con cada mensaje llega uno que solo dice «hay un mensaje»: eso ya se
        // sabe, y anunciarlo era una escritura y un aviso de más por mensaje.
      })).filter((c) => Object.keys(c).length > 1);
      if (cambios.length === 0) return;
      void line.chats.encolar(() => procesarPorLotes(
        cambios, (c) => this.emit("chat.updated", line.orgId, lineId, c)));
    });

    ev.on("presence.update", ({ id, presences }) => {
      void this.emit("presence.updated", line.orgId, lineId, { chat: id, presences });
    });

    /*
     * Cada cambio de estado de una llamada, no solo la oferta: el motor arma
     * con ellos su entrada en el hilo —perdida, rechazada, atendida— y para
     * eso necesita saber cómo acabó. `offline` es una llamada que sonó con la
     * línea caída y llega al reconectar: ya no se puede contestar ni colgar.
     */
    ev.on("call", (calls) => {
      for (const c of calls) {
        void this.emit("call.received", line.orgId, lineId, {
          callId: c.id, from: c.from, isVideo: c.isVideo ?? false, status: c.status,
          chatId: c.isGroup && c.groupJid ? c.groupJid : c.chatId || c.from,
          isGroup: c.isGroup ?? false, offline: c.offline ?? false,
          ...(c.callerPn ? { callerPn: c.callerPn } : {}),
          at: c.date instanceof Date ? c.date.getTime() : Date.now(),
        });
      }
    });
  }

  async #onConnectionUpdate(
    lineId: string,
    line: LineRuntime,
    socket: WASocket,
    config: Readonly<Record<string, unknown>>,
    update: { connection?: string; lastDisconnect?: { error?: Error }; qr?: string },
  ): Promise<void> {
    if (update.qr) {
      line.status = { state: "awaiting-link", qr: update.qr };
      await this.emit("session.qr", line.orgId, lineId, { qr: update.qr });
      await this.emit("session.status", line.orgId, lineId, { state: "awaiting-link" });
    }

    if (update.connection === "open") {
      line.attempts = 0;
      line.ajustes.abierta(socket);
      const yo = tryParseAddress(socket.user?.id ?? "");
      line.status = {
        state: "connected", self: yo ?? parseAddress("0@s.whatsapp.net"),
        ...(socket.user?.name ? { pushName: socket.user.name } : {}),
      };
      // Sin saber cuál es no se dice ninguna: se guardaría como el número de la línea.
      await this.emit("session.connected", line.orgId, lineId, yo ? { self: yo.value } : {});
      await this.emit("session.status", line.orgId, lineId, { state: "connected" });
    }

    if (update.connection === "close") {
      line.pendientes?.parar();
      line.ajustes.cerrada();
      const code = (update.lastDisconnect?.error as Boom | undefined)?.output?.statusCode;

      /*
       * Distinguir "se cayó" de "nos han desvinculado" es lo más importante
       * de este bloque. Ante `loggedOut`, reconectar es inútil y además
       * insistente: las credenciales ya no valen y hay que volver a escanear.
       */
      if (code === DisconnectReason.loggedOut) {
        line.status = { state: "logged-out", reason: "el dispositivo fue desvinculado" };
        // Un guardado pendiente devolvería a la base las credenciales muertas
        // justo después de que el motor las borre.
        line.guardado.descartar();
        await this.emit("session.logged_out", line.orgId, lineId, { code });
        await this.emit("session.status", line.orgId, lineId, { state: "logged-out" });
        return;
      }

      if (line.closing) {
        line.status = { state: "disconnected" };
        return;
      }

      /*
       * Otro proceso ha abierto esta misma sesión. Volver enseguida es echarlo,
       * que él nos eche, y así sin fin: se le da tiempo a que termine.
       */
      if (code === DisconnectReason.connectionReplaced) line.attempts = Math.max(line.attempts, 5);

      line.status = { state: "disconnected" };
      await this.emit("session.disconnected", line.orgId, lineId, {
        code: code ?? null, reason: update.lastDisconnect?.error?.message ?? "desconocido",
      });

      this.#programarReconexion(lineId, line, config);
    }
  }

  /**
   * El siguiente intento de reconexión, con retardo creciente y SIN rendirse.
   *
   * Antes, tras cinco intentos —unos sesenta segundos— la línea se daba por
   * perdida y se quedaba desconectada hasta que alguien la reconectara a mano:
   * bastaba un corte de red de un minuto a las tres de la mañana para estar
   * sin WhatsApp hasta el día siguiente. Ahora se sigue intentando, con la
   * espera acotada (`reconnectMaxMs`) y algo de azar para no reconectar en
   * fila con otras líneas. Al llegar a `maxReconnectAttempts` se avisa una
   * vez con `session.error`, para que alguien se entere.
   *
   * Reconectar en bucle cerrado es una señal clarísima de automatización y
   * acelera la restricción de la cuenta: por eso la espera crece.
   */
  #programarReconexion(lineId: string, line: LineRuntime, config: Readonly<Record<string, unknown>>): void {
    if (line.closing) return;
    if (line.attempts === this.#maxAttempts) {
      void this.emit("session.error", line.orgId, lineId, {
        reason: `no se pudo reconectar tras ${line.attempts} intentos; se sigue reintentando`,
      });
    }
    const base = Math.min(this.#reconnectBaseMs * 2 ** Math.min(line.attempts, 20), this.#reconnectMaxMs);
    const espera = Math.round(base * (0.8 + Math.random() * 0.4));
    line.attempts++;
    if (line.reintento) clearTimeout(line.reintento);
    line.reintento = setTimeout(() => {
      line.reintento = null;
      if (line.closing) return;
      // Si ni siquiera se puede abrir —sin red, DNS—, también se reintenta.
      void this.#open(lineId, line, config).catch((error: unknown) => {
        const detalle = { lineId, err: (error as Error)?.message ?? String(error) };
        if (this.#logger) this.#logger.warn(detalle, "no se pudo abrir el socket; se reintenta");
        else console.warn("no se pudo abrir el socket; se reintenta", detalle);
        this.#programarReconexion(lineId, line, config);
      });
    }, espera);
  }

  /** Cierra una línea del todo: sin reintentos pendientes y con todo guardado. */
  async #retirar(line: LineRuntime): Promise<void> {
    this.#soltar(line);
    await line.guardado.vaciar();
  }

  /** Cierra el socket y cancela lo programado. Desde aquí no llega nada más. */
  #soltar(line: LineRuntime): void {
    line.closing = true;
    if (line.reintento) clearTimeout(line.reintento);
    line.reintento = null;
    if (line.enLinea) clearTimeout(line.enLinea.temporizador);
    line.enLinea = null;
    line.pendientes?.parar();
    line.ajustes.cerrada();
    try {
      line.socket?.end(undefined);
    } catch { /* ya estaba cerrado */ }
  }

  /** Las direcciones de esta cuenta, para saber qué es nuestro. */
  #yo(line: LineRuntime): Yo {
    const user = line.socket?.user;
    return { id: user?.id ?? "", lid: user?.lid ?? null };
  }

  /** Encola algo de una conversación, detrás de lo que ya tenga pendiente. */
  #enHilo(lineId: string, line: LineRuntime, chat: string | null | undefined, tarea: () => Promise<void>): void {
    line.hilos.encolar(chat ?? "", async () => {
      try {
        await tarea();
      } catch (error) {
        const detalle = { lineId, chat, err: (error as Error)?.message ?? String(error) };
        if (this.#logger) this.#logger.error(detalle, "no se pudo procesar algo de una conversación");
        else console.error("no se pudo procesar algo de una conversación", detalle);
      }
    });
  }

  /**
   * Cuenta unos acuses.
   *
   * Hay dos clases y se confundían. Uno sobre un mensaje NUESTRO dice hasta
   * dónde ha llegado. Uno NUESTRO sobre un mensaje de otro dice que lo hemos
   * leído en el teléfono, y lo que cambia es el contador de no leídos.
   */
  #acusar(lineId: string, line: LineRuntime, acuses: readonly {
    key: WAMessageKey; estado: DeliveryState; at: number; de?: string | undefined; motivo?: string;
  }[]): void {
    const yo = this.#yo(line);
    const leidos = new Map<string, string[]>();

    for (const { key, estado, at, de, motivo } of acuses) {
      const { id } = key;
      // Lo manda un dispositivo concreto; la conversación es la persona.
      const chat = key.remoteJid ? jidNormalizedUser(key.remoteJid) : "";
      // Los de un estado son cientos y no se enseñan en ningún sitio.
      if (!id || !chat || isJidStatusBroadcast(chat)) continue;
      const enGrupo = isJidGroup(chat) ?? false;

      /*
       * En un grupo no se distingue «hemos leído esto» de «nuestro teléfono ha
       * recibido lo que mandamos»: los dos dicen lo mismo. Lo separa el motor,
       * que sabe de quién es cada mensaje.
       */
      if (!key.fromMe || (enGrupo && esYo(de, yo))) {
        if (estado === "read" || estado === "played") leidos.set(chat, [...(leidos.get(chat) ?? []), id]);
        continue;
      }

      const persona = enGrupo ? de : undefined;
      const clave = `${id}|${persona ?? ""}`;
      const avance = deliveryStates.indexOf(estado);
      if ((line.acuses.get(clave) ?? -1) >= avance) continue;
      line.acuses.set(clave, avance);

      const propio = line.porProveedor.get(id);
      this.#enHilo(lineId, line, chat, () => this.emit("message.receipt", line.orgId, lineId, {
        key: normalizeKey({ ...key, remoteJid: chat }), state: estado, at,
        ...(persona ? { participant: persona } : {}),
        // Sin él, un acuse que llega antes de que el envío apunte su
        // identificador no encuentra a quién acusar, y se perdía.
        ...(propio ? { clientMessageId: propio } : {}),
        ...(motivo ? { reason: motivo } : {}),
      }));
    }

    for (const [chat, messageIds] of leidos) {
      this.#enHilo(lineId, line, chat, () =>
        this.emit("chat.read", line.orgId, lineId, { chat, messageIds, desde: "telefono" }));
    }
  }

  async #onMessage(lineId: string, line: LineRuntime, m: WAMessage): Promise<void> {
    if (!m.key.remoteJid) return;

    /*
     * Uno que no se pudo descifrar. Baileys ya ha pedido que lo repitan, y la
     * copia llega con la hora de AHORA: sin recordar la suya, lo que se escribió
     * hace diez días salía como recién escrito.
     */
    const id = m.key.id ?? "";
    if (m.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT) {
      if (!line.sinAbrir.has(id)) line.sinAbrir.set(id, m.messageTimestamp);
      return;
    }
    const suHora = line.sinAbrir.get(id);
    if (suHora) {
      m.messageTimestamp = suHora;
      line.sinAbrir.delete(id);
    }

    /*
     * Una reacción, un voto, una edición o una retirada NO es un mensaje: es un
     * cambio en otro. Se entrega como lo que es y no sigue. Guardarlos como
     * filas propias llenaba el hilo —una encuesta en un grupo de cincuenta
     * eran cincuenta burbujas vacías— y disparaba las reglas de «mensaje
     * recibido» por un pulgar arriba.
     */
    const hecho = leerALaVista(m, this.#yo(line));
    if (hecho !== undefined) {
      if (hecho) await this.#contar(lineId, line, hecho);
      return;
    }
    if (esCifrado(m)) {
      await this.#abrir(lineId, line, m);
      return;
    }

    /*
     * Un sobre sin contenido no es un mensaje.
     *
     * WhatsApp manda nodos que solo llevan datos de cifrado o de contexto. No
     * ha pasado nada que contar, y publicarlos llenaba el hilo de avisos de
     * «mensaje no compatible»: eran la mitad de los que salían así.
     */
    if (esVacio(m)) return;
    const payload = this.#sobre(line, m);
    if (!m.key.fromMe) {
      await this.emit("message.received", line.orgId, lineId, payload);
    } else {
      await this.emit("message.sent", line.orgId, lineId, payload);
    }

    if (m.key.fromMe && m.userReceipt?.length) {
      this.#acusar(lineId, line, m.userReceipt.map((r) => ({
        key: m.key, estado: estadoDeRecibo(r), at: horaDeRecibo(r), de: r.userJid ?? undefined,
      })));
    }

    // Lo que lo estaba esperando para poder abrirse.
    const esperaban = m.key.id ? line.huerfanos.get(m.key.id) : undefined;
    if (esperaban) {
      line.huerfanos.delete(m.key.id!);
      for (const h of esperaban) await this.#abrir(lineId, line, h);
    }
  }

  /** Lo que se cuenta de un mensaje: su clave, qué dice y el nodo original. */
  #sobre(line: LineRuntime, m: WAMessage) {
    const clientMessageId = m.key.id ? line.porProveedor.get(m.key.id) : undefined;
    return {
      key: normalizeKey(m.key),
      pushName: m.pushName ?? null,
      kind: messageKind(m),
      text: extractText(m.message ?? null),
      timestamp: Number(m.messageTimestamp ?? 0) * 1000,
      // La cita va con el mensaje, no se busca después: solo viene aquí.
      ...(() => {
        const cita = extractReply(m);
        return cita ? { replyTo: cita } : {};
      })(),
      // A quién menciona. El texto solo trae `@número`; quién es cada número
      // viene aquí, y sin guardarlo el nombre no se puede poner luego.
      ...(() => {
        const menciones = extractMentions(m);
        return menciones.length > 0 ? { mentions: menciones } : {};
      })(),
      // Solo cuando el envío salió de aquí; de lo ajeno no hay ninguno.
      ...(clientMessageId ? { clientMessageId } : {}),
      // Escrito en el teléfono y ya entregado cuando nos llega: al ponerse al
      // día, Baileys junta el mensaje con sus acuses y no los anuncia aparte.
      ...(m.key.fromMe && ackToState(m.status) ? { state: ackToState(m.status) } : {}),
      raw: m,
    };
  }

  async #contar(lineId: string, line: LineRuntime, hecho: Hecho): Promise<void> {
    const { event, data } = hecho;
    if (event === "message.deleted" && data.ajeno) {
      // Retirar lo de otro solo puede hacerlo quien administra el grupo, y el
      // sobre no lo dice: lo comprueba cada cliente.
      const porAdmin = await this.#administra(line, data);
      await this.emit(event, line.orgId, lineId, { ...data, porAdmin });
      return;
    }
    await this.emit(event, line.orgId, lineId, data);
  }

  async #administra(line: LineRuntime, { key, by }: HechoDeRetirada): Promise<boolean> {
    const grupo = await this.#grupo(line, key.remoteJid);
    const suyas = new Set([by.address, by.alt]);
    return grupo?.participants.some((p) => Boolean(p.admin)
      && [p.id, p.lid, p.phoneNumber].some((d) => d && suyas.has(jidNormalizedUser(d)))) ?? false;
  }

  /** Abre algo cifrado con el secreto de otro mensaje, o lo guarda hasta que ese llegue. */
  async #abrir(lineId: string, line: LineRuntime, m: WAMessage): Promise<void> {
    const lectura = await abrirCifrado(m, {
      yo: this.#yo(line),
      original: (key) => this.#original(line, key, false),
      ...(line.socket?.signalRepository?.lidMapping
        ? { lidMapping: line.socket.signalRepository.lidMapping } : {}),
    });
    if ("hecho" in lectura) {
      await this.#contar(lineId, line, lectura.hecho);
      return;
    }
    if ("falta" in lectura) {
      const esperan = line.huerfanos.get(lectura.falta) ?? [];
      if (esperan.length < 200) line.huerfanos.set(lectura.falta, [...esperan, m]);
      this.#logger?.debug({ lineId, key: m.key, falta: lectura.falta }, "cifrado con un mensaje que no está; se espera");
      return;
    }
    this.#logger?.warn({ lineId, key: m.key, motivo: lectura.nada }, "no se pudo abrir algo cifrado de un mensaje");
  }

  /**
   * El mensaje guardado al que apunta una clave.
   *
   * Con `exigirAutor`, solo si además es de quien dice la clave. Uno que se
   * encuentra se recuerda un minuto: una encuesta recibe los votos en ráfaga.
   */
  async #original(line: LineRuntime, key: WAMessageKey, exigirAutor: boolean): Promise<WAMessage | null> {
    const { loadMessage } = line.req;
    if (!key.id || !key.remoteJid || !loadMessage) return null;
    // Una petición de reenvío trae el DISPOSITIVO que la pide, no la conversación.
    const chat = jidNormalizedUser(key.remoteJid);
    const clave = `${chat}|${key.id}|${exigirAutor ? String(Boolean(key.fromMe)) : ""}`;
    const visto = line.originales.get(clave);
    if (visto && visto.hasta > Date.now()) return visto.m;

    const m = mensajeGuardado(await loadMessage({
      id: key.id, chat,
      ...(exigirAutor ? { fromMe: Boolean(key.fromMe) } : {}),
    }).catch(() => null));
    if (m) line.originales.set(clave, { m, hasta: Date.now() + 60_000 });
    return m;
  }

  /** Los datos de un grupo, recordados unos minutos. Los cambios los olvidan. */
  async #grupo(line: LineRuntime, jid: string): Promise<MetadatosDeGrupo | undefined> {
    const visto = line.grupos.get(jid);
    if (visto && visto.hasta > Date.now()) return visto.meta;
    const meta = await line.socket?.groupMetadata(jid).catch(() => undefined);
    if (meta) line.grupos.set(jid, { meta, hasta: Date.now() + GRUPO_VALE_MS });
    return meta;
  }

  // ---------------------------------------------------------------- estado

  status(lineId: LineId): LineStatus {
    return this.#lines.get(lineId)?.status ?? { state: "disconnected" };
  }

  /**
   * Al apagar: deja de recibir, acaba lo que tenga a medias y lo guarda.
   *
   * En ese orden. Baileys le dice a WhatsApp que ha recibido un mensaje en
   * cuanto lo descifra, así que uno que llegara mientras se cierra la base se
   * perdía: allí consta como entregado y aquí no está. Con el socket cerrado,
   * WhatsApp lo guarda para la próxima conexión.
   */
  async flush(): Promise<void> {
    await Promise.all([...this.#lines.values()].map(async (line) => {
      this.#soltar(line);
      await this.#sinPendientes(line);
      await line.guardado.vaciar();
    }));
  }

  /** Se resuelve cuando no queda nada recibido a medio ingerir. */
  async enReposo(): Promise<void> {
    await Promise.all([...this.#lines.values()].map((line) => this.#sinPendientes(line)));
  }

  async #sinPendientes(line: LineRuntime): Promise<void> {
    await Promise.all([line.agenda.vacia(), line.chats.vacia(), line.hilos.vacia()]);
  }

  async disconnect(lineId: LineId): Promise<void> {
    const line = this.#lines.get(lineId);
    if (!line) return;
    // Lo último que cambió no puede quedarse en memoria: al reconectar se lee
    // de la base, y una sesión de Signal vieja obliga a renegociarla.
    await this.#retirar(line);
    line.status = { state: "disconnected" };
    await this.emit("session.disconnected", line.orgId, lineId, { reason: "requested" });
  }

  #require(lineId: string): { line: LineRuntime; socket: WASocket } {
    const line = this.#lines.get(lineId);
    if (!line) throw new OmniError("not_found", `la línea "${lineId}" no está registrada`);
    if (line.status.state !== "connected" || !line.socket) {
      throw new OmniError("line_not_connected", `la línea "${lineId}" no está conectada (${line.status.state})`);
    }
    return { line, socket: line.socket };
  }

  // ---------------------------------------------------------------- envío

  async send(cmd: OutboundCommand): Promise<SendReceipt> {
    const { line, socket } = this.#require(cmd.lineId);
    return line.envios.de(cmd.clientMessageId, () => this.#enviar(line, socket, cmd));
  }

  async #enviar(line: LineRuntime, socket: WASocket, cmd: OutboundCommand): Promise<SendReceipt> {
    const content = toBaileysContent(cmd);

    if (cmd.input.typingMs && cmd.input.typingMs > 0) {
      await socket.sendPresenceUpdate("composing", cmd.to.value).catch(() => {});
      await new Promise((r) => setTimeout(r, Math.min(cmd.input.typingMs!, 30000)));
      await socket.sendPresenceUpdate("paused", cmd.to.value).catch(() => {});
    }

    const quoted = cmd.quoted
      ? { quoted: await this.#cita(line, socket, cmd.to, cmd.quoted) }
      // No tenemos el original: se cita por su id, que es lo que hay.
      : cmd.input.replyTo
        ? { quoted: { key: { id: cmd.input.replyTo, remoteJid: cmd.to.value, fromMe: false }, message: {} } }
        : {};

    /*
     * El identificador del mensaje se DERIVA del `clientMessageId`.
     *
     * Así dos envíos de la misma orden llevan el mismo identificador, y el
     * cliente de WhatsApp del destinatario —que deduplica por identificador—
     * enseña un solo mensaje aunque nosotros lo mandáramos dos veces. Es la
     * segunda red de seguridad, por debajo del mapa de arriba.
     */
    const messageId = deterministicMessageId(cmd.clientMessageId);
    // Antes de mandarlo: el acuse puede volver antes que el propio envío.
    line.porProveedor.set(messageId, cmd.clientMessageId);

    const sent = await socket.sendMessage(cmd.to.value, content, {
      ...quoted, messageId,
    } as never);
    if (!sent?.key.id) {
      throw new OmniError("upstream_failed", "WhatsApp no devolvió identificador para el mensaje");
    }
    return {
      providerMessageId: sent.key.id,
      state: "sent",
      timestamp: Number(sent.messageTimestamp ?? 0) * 1000 || Date.now(),
    };
  }

  /**
   * El mensaje citado, como lo necesita quien va a recibir la respuesta.
   *
   * WhatsApp no busca el original: enseña la COPIA que viaja dentro de la
   * respuesta y el autor que esa copia dice. Se mandaba vacía y siempre a
   * nombre del otro, así que las respuestas del panel llegaban con la cita en
   * blanco, y citar algo propio lo atribuía a quien lo recibía.
   */
  async #cita(line: LineRuntime, socket: WASocket, chat: Address, target: MessageTarget): Promise<WAMessage> {
    const key = claveDe(chat, target);
    const original = mensajeGuardado(target.raw);
    const message = original?.message ? proto.Message.fromObject(original.message) : {};
    /*
     * Lo propio, por la dirección con la que nos ven ahí. Baileys pone siempre
     * nuestro teléfono, y en un grupo por LID ese teléfono no es de nadie.
     */
    const lid = socket.user?.lid;
    if (target.fromMe && lid && await this.#porLid(line, chat)) {
      return { key: { ...key, fromMe: false, participant: jidNormalizedUser(lid) }, message };
    }
    return { key, message };
  }

  /** Si en esa conversación la gente se nombra por su LID y no por su teléfono. */
  async #porLid(line: LineRuntime, chat: Address): Promise<boolean> {
    if (chat.kind !== "group") return chat.kind === "lid";
    return (await this.#grupo(line, chat.value))?.addressingMode === "lid";
  }

  // ---------------------------------------------------------------- opcionales

  async editMessage(lineId: LineId, chat: Address, providerMessageId: string, text: string): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.sendMessage(chat.value, {
      text,
      edit: { id: providerMessageId, remoteJid: chat.value, fromMe: true },
    } as never);
  }

  async deleteMessage(lineId: LineId, chat: Address, providerMessageId: string): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.sendMessage(chat.value, {
      delete: { id: providerMessageId, remoteJid: chat.value, fromMe: true },
    });
  }

  async react(lineId: LineId, chat: Address, target: MessageTarget, emoji: string): Promise<void> {
    const { line, socket } = this.#require(lineId);
    const key = claveDe(chat, target);
    if (chat.kind === "newsletter" && !key.server_id) {
      throw new OmniError(
        "validation_failed",
        "no tenemos el número que el canal le da a esa publicación, y sin él no se puede reaccionar",
      );
    }
    if (chat.kind === "group" && (await this.#grupo(line, chat.value))?.isCommunityAnnounce) {
      await this.#reaccionCifrada(socket, chat, key, target, emoji);
      return;
    }
    // Cadena vacía = retirar la reacción. Es como lo expresa el protocolo.
    await socket.sendMessage(chat.value, { react: { text: emoji, key } });
  }

  /**
   * Una reacción en el grupo de avisos de una comunidad.
   *
   * Ahí van cifradas con el secreto del mensaje, para que el resto no vea quién
   * reacciona. Una a la vista se manda sin error y nadie la ve.
   */
  async #reaccionCifrada(
    socket: WASocket, chat: Address, key: WAMessageKey, target: MessageTarget, emoji: string,
  ): Promise<void> {
    const secreto = getMessageSecret(mensajeGuardado(target.raw)?.message);
    const yo = jidNormalizedUser(socket.user?.lid ?? socket.user?.id ?? "");
    const autor = target.fromMe ? yo : key.participant;
    if (!secreto || !autor || !yo) {
      throw new OmniError(
        "validation_failed",
        "en un grupo de avisos la reacción va cifrada con el mensaje original, y no lo tenemos",
      );
    }
    const encIv = randomBytes(12);
    const plano = proto.Message.ReactionMessage.encode({ text: emoji, senderTimestampMs: Date.now() }).finish();
    const encPayload = messageSecretCrypto.encryptAddon(
      plano, secreto, encIv, target.id,
      { originalSender: jidNormalizedUser(autor), addonSender: yo }, "Enc Reaction",
    );
    await socket.relayMessage(
      chat.value, { encReactionMessage: { targetMessageKey: key, encPayload, encIv } },
      { messageId: generateMessageIDV2(socket.user?.id) },
    );
  }

  /**
   * Vota en una encuesta.
   *
   * El voto va cifrado con el secreto de la encuesta y con las direcciones de
   * quien la creó y de quien vota; con una de cada clase sale, llega y nadie
   * puede abrirlo. De eso se encarga Baileys, que sigue el orden de WhatsApp
   * Web. Lo que hay que darle es la clave exacta del mensaje y su secreto.
   */
  async votePoll(
    lineId: LineId, chat: Address, poll: MessageTarget, selected: readonly string[],
  ): Promise<void> {
    const { socket } = this.#require(lineId);
    if (chat.kind === "newsletter") {
      throw new OmniError("validation_failed", "en la encuesta de un canal solo se puede votar desde el teléfono");
    }
    const secreto = getMessageSecret(mensajeGuardado(poll.raw)?.message);
    if (!secreto) {
      throw new OmniError(
        "validation_failed",
        "no tenemos el original de esa encuesta, y sin él no se puede votar: llegó antes de enlazar la línea",
      );
    }
    await socket.sendMessage(chat.value, {
      pollVote: { key: claveDe(chat, poll), selectedOptions: [...selected], messageSecret: secreto },
    });
  }

  async markRead(lineId: LineId, chat: Address, targets: readonly MessageTarget[]): Promise<void> {
    const { socket } = this.#require(lineId);
    // Con quién escribió cada uno: en un grupo el «leído» va a esa persona, y
    // sin participante no le llegaba a nadie.
    await socket.readMessages(targets.map((t) => claveDe(chat, { ...t, fromMe: false })));
  }

  async setPresence(
    lineId: LineId, chat: Address, presence: "composing" | "recording" | "paused",
  ): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.sendPresenceUpdate(presence, chat.value);
  }

  /**
   * En línea un rato, y siguiendo la presencia de una conversación.
   *
   * WhatsApp solo entrega el «escribiendo…» de los demás a una cuenta que está
   * en línea, y esta conecta FUERA de línea a propósito (`markOnlineOnConnect:
   * false`): mientras haya un cliente en línea, el teléfono deja de recibir
   * avisos. Así que se hace como WhatsApp Web: en línea mientras alguien mira
   * el panel, y fuera en cuanto deja de renovarlo.
   *
   * `presenceSubscribe` es lo que trae el «en línea» y la última conexión de
   * esa persona. Se pide una vez cada diez minutos por conversación, no en
   * cada renovación.
   */
  async watchPresence(lineId: LineId, chat: Address | null): Promise<void> {
    const { line, socket } = this.#require(lineId);

    if (!line.enLinea) await socket.sendPresenceUpdate("available");
    else clearTimeout(line.enLinea.temporizador);
    const temporizador = setTimeout(() => {
      line.enLinea = null;
      // Si la conexión ya cayó, no hay nada que apagar.
      void line.socket?.sendPresenceUpdate("unavailable").catch(() => {});
    }, PRESENCIA_ALQUILER_MS);
    // Un temporizador pendiente no debe impedir que el proceso termine.
    temporizador.unref?.();
    line.enLinea = { hasta: Date.now() + PRESENCIA_ALQUILER_MS, temporizador };

    if (chat) {
      const antes = line.seguidas.get(chat.value) ?? 0;
      if (Date.now() - antes > 10 * 60_000) {
        line.seguidas.set(chat.value, Date.now());
        await socket.presenceSubscribe(chat.value).catch(() => {
          // Sin suscripción se pierde el «en línea», no el «escribiendo».
          line.seguidas.delete(chat.value);
        });
      }
    }
  }

  async checkContact(lineId: LineId, address: Address): Promise<{ exists: boolean; address: Address | null }> {
    const { socket } = this.#require(lineId);
    const res = await socket.onWhatsApp(address.local);
    const hit = res?.[0];
    return hit?.exists
      ? { exists: true, address: tryParseAddress(String(hit.jid)) }
      : { exists: false, address: null };
  }

  async groupMetadata(lineId: LineId, group: Address): Promise<GroupMetadata> {
    const { socket } = this.#require(lineId);
    const meta = await socket.groupMetadata(group.value);
    return toGroupMetadata(meta);
  }

  async listGroups(lineId: LineId): Promise<readonly GroupMetadata[]> {
    const { line, socket } = this.#require(lineId);
    const all = await socket.groupFetchAllParticipating();
    for (const g of Object.values(all)) line.grupos.set(g.id, { meta: g, hasta: Date.now() + GRUPO_VALE_MS });
    return Object.values(all).map(toGroupMetadata);
  }

  async createGroup(
    lineId: LineId, subject: string, participants: readonly Address[],
  ): Promise<GroupMetadata> {
    const { socket } = this.#require(lineId);
    const meta = await socket.groupCreate(subject, participants.map((p) => p.value));
    return toGroupMetadata(meta);
  }

  async updateGroup(lineId: LineId, group: Address, patch: GroupPatch): Promise<void> {
    const { socket } = this.#require(lineId);
    if (patch.subject !== undefined) await socket.groupUpdateSubject(group.value, patch.subject);
    if (patch.description !== undefined) {
      await socket.groupUpdateDescription(group.value, patch.description);
    }
  }

  async leaveGroup(lineId: LineId, group: Address): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.groupLeave(group.value);
  }

  async groupInviteCode(lineId: LineId, group: Address): Promise<string> {
    const { socket } = this.#require(lineId);
    const code = await socket.groupInviteCode(group.value);
    if (!code) throw new OmniError("upstream_failed", "WhatsApp no devolvió código de invitación");
    return code;
  }

  async revokeGroupInvite(lineId: LineId, group: Address): Promise<string> {
    const { socket } = this.#require(lineId);
    const code = await socket.groupRevokeInvite(group.value);
    if (!code) throw new OmniError("upstream_failed", "WhatsApp no devolvió el código nuevo");
    return code;
  }

  async joinGroupWithCode(lineId: LineId, code: string): Promise<Address> {
    const { socket } = this.#require(lineId);
    const jid = await socket.groupAcceptInvite(code);
    const address = jid ? tryParseAddress(String(jid)) : null;
    if (!address) throw new OmniError("upstream_failed", "el código de invitación no sirvió");
    return address;
  }

  async updateParticipants(
    lineId: LineId, group: Address, participants: readonly Address[],
    action: "add" | "remove" | "promote" | "demote",
  ): Promise<readonly { address: Address; ok: boolean; reason?: string }[]> {
    const { socket } = this.#require(lineId);
    const res = await socket.groupParticipantsUpdate(
      group.value, participants.map((p) => p.value), action,
    );
    return res.map((r) => {
      const address = tryParseAddress(String(r.jid)) ?? participants[0]!;
      // WhatsApp responde POR PARTICIPANTE: unos entran y otros no, en la misma
      // petición. Colapsarlo a un sí o no escondería la mitad del resultado.
      return r.status === "200"
        ? { address, ok: true }
        : { address, ok: false, reason: `WhatsApp respondió ${r.status}` };
    });
  }

  async clearChat(
    lineId: LineId, chat: Address, anchor: readonly ChatAnchorMessage[],
  ): Promise<void> {
    const { socket } = this.#require(lineId);
    if (anchor.length === 0) {
      throw new OmniError(
        "validation_failed",
        "no hay ningún mensaje conocido en esa conversación desde el que vaciar",
      );
    }
    await socket.chatModify(
      { clear: true, lastMessages: anclaBaileys(chat, anchor) },
      chat.value,
    );
  }

  async archiveChat(
    lineId: LineId, chat: Address, archivar: boolean, anchor: readonly ChatAnchorMessage[],
  ): Promise<void> {
    const { socket } = this.#require(lineId);
    // Archivar pide el mismo ancla que vaciar: WhatsApp necesita saber hasta
    // qué punto del historial se está actuando.
    await socket.chatModify({ archive: archivar, lastMessages: anclaBaileys(chat, anchor) }, chat.value);
  }

  async muteChat(lineId: LineId, chat: Address, hasta: number | null): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.chatModify({ mute: hasta }, chat.value);
  }

  async setEphemeral(lineId: LineId, chat: Address, segundos: number): Promise<void> {
    const { socket } = this.#require(lineId);
    /*
     * WhatsApp solo admite estos valores. Mandar otro NO falla: se ignora en
     * silencio y el usuario cree que ha puesto sus mensajes a caducar en una
     * hora cuando siguen ahí para siempre.
     */
    const PERMITIDOS = [0, 86400, 604800, 7776000];
    if (!PERMITIDOS.includes(segundos)) {
      throw new OmniError(
        "validation_failed",
        `WhatsApp solo admite ${PERMITIDOS.join(", ")} segundos; "${segundos}" se ignoraría en silencio`,
      );
    }
    if (chat.kind === "group") {
      await socket.groupToggleEphemeral(chat.value, segundos);
      return;
    }
    await socket.sendMessage(chat.value, { disappearingMessagesInChat: segundos });
  }

  async blockContact(lineId: LineId, address: Address, bloquear: boolean): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.updateBlockStatus(address.value, bloquear ? "block" : "unblock");
  }

  async resyncContacts(lineId: LineId): Promise<void> {
    const { socket } = this.#require(lineId);
    /*
     * `critical_unblock_low` es la colección donde WhatsApp guarda la agenda.
     * El `false` dice que NO es la sincronización inicial: pedirla como
     * inicial haría bajar el historial entero otra vez.
     */
    await socket.resyncAppState(["critical_unblock_low"], false);
  }

  async profilePictureUrl(lineId: LineId, address: Address): Promise<string | null> {
    const { socket } = this.#require(lineId);
    // Quien tiene la foto oculta devuelve un error, no un hueco: eso no es un
    // fallo del sistema, es una respuesta.
    return (await socket.profilePictureUrl(address.value, "image").catch(() => undefined)) ?? null;
  }

  async contactProfile(lineId: LineId, address: Address): Promise<ContactProfile> {
    const { socket } = this.#require(lineId);
    /*
     * Cada dato viene de una llamada distinta y cualquiera puede fallar sola:
     * quien tiene la foto oculta devuelve un error, no un hueco. Un fallo en
     * una parte no puede dejar sin las otras.
     */
    const [foto, estado, negocio] = await Promise.all([
      socket.profilePictureUrl(address.value, "image").catch(() => undefined),
      socket.fetchStatus(address.value).catch(() => undefined),
      socket.getBusinessProfile(address.value).catch(() => undefined),
    ]);
    const about = Array.isArray(estado)
      ? (estado[0] as { status?: { status?: string } } | undefined)?.status?.status
      : undefined;
    return {
      address,
      ...(foto ? { pictureUrl: foto } : {}),
      ...(about ? { about } : {}),
      isBusiness: Boolean(negocio),
    };
  }

  async forwardMessage(
    lineId: LineId, origen: ForwardSource, hacia: Address,
  ): Promise<SendReceipt> {
    const { socket } = this.#require(lineId);
    /*
     * Baileys reenvía el MENSAJE entero, no su identificador: necesita el
     * objeto original tal cual llegó. Lo guardamos en `message.raw` de los
     * entrantes, y quien llama nos lo pasa. De los que enviamos nosotros no
     * guardamos ese objeto, así que ahí se dice que no en vez de reenviar algo
     * distinto de lo que se pidió.
     */
    /*
     * Lo guardado es el SOBRE del evento —`{ key, kind, text, …, raw }`— y el
     * mensaje de Baileys va dentro, como en `downloadMedia`. Pasarle el sobre
     * tal cual hacía que Baileys no encontrara contenido («no content in
     * message») y ningún reenvío salía.
     */
    const original = mensajeGuardado(origen.raw);
    if (!original?.message) {
      throw new OmniError(
        "validation_failed",
        `no conservamos el mensaje original de "${origen.providerMessageId}", y este transporte ` +
          "(whatsapp.baileys) lo necesita entero para reenviarlo; whatsapp.web lo reenvía por su identificador",
      );
    }
    const enviado = await socket.sendMessage(hacia.value, {
      forward: { ...original, message: proto.Message.fromObject(original.message) },
    });
    return {
      providerMessageId: String(enviado?.key?.id ?? origen.providerMessageId),
      state: "sent",
      timestamp: Date.now(),
    };
  }

  /**
   * Le pide al teléfono que vuelva a subir un fichero que WhatsApp ya no tiene.
   *
   * Con plazo. Baileys espera la respuesta sin límite, y un teléfono apagado, o
   * que tampoco lo tiene, no contesta nunca: el 25 de diciembre de 2026 cuatro
   * esperas así pararon todas las descargas, también las de lo recién llegado.
   */
  #resubir(socket: WASocket): WASocket["updateMediaMessage"] {
    return (m) => conPlazo(socket.updateMediaMessage(m), this.#reenvioMs, "el teléfono no ha vuelto a subir el fichero");
  }

  async downloadMedia(lineId: LineId, raw: unknown): Promise<DownloadedMedia | null> {
    const { socket } = this.#require(lineId);
    const m = mensajeGuardado(raw);
    if (!m?.message) return null;

    const tipo = messageKind(m);
    if (!["image", "video", "audio", "document", "sticker"].includes(tipo)) return null;

    const nodo = nodoDeMedio(m);

    /*
     * Un canal no cifra sus ficheros: no hay `mediaKey`, y Baileys se niega a
     * descargar sin ella («Cannot derive from empty media key»). Se piden tal
     * cual al servidor de medios. Eran las 35 fotos del canal que salían como
     * «No se pudo descargar».
     */
    let bytes: Uint8Array;
    if (nodo && !nodo.mediaKey && nodo.directPath) {
      const res = await fetch(`https://${HOST_DE_MEDIOS}${nodo.directPath}`);
      if (!res.ok) throw new Error(`el servidor de medios respondió ${res.status}`);
      bytes = new Uint8Array(await res.arrayBuffer());
    } else {
      /*
       * El servidor de donde bajar el fichero.
       *
       * Baileys lo saca del campo `url`, y WhatsApp a veces manda ahí un
       * servidor de relleno sin ruta —«https://a.whatsapp.net», que ni
       * siquiera existe— en vez de la URL de verdad. Todos los stickers que
       * llegaban así fallaban con «fetch failed», los cuatro reintentos
       * contra el mismo sitio. Solo se usa el servidor de `url` cuando es una
       * URL completa; si no, el de siempre, con la ruta de `directPath`.
       */
      const host = hostDeMedio(nodo?.url);
      // Sin `url`, Baileys dice que no es un fichero, aunque con la ruta le baste. Así
      // viene la segunda versión de un vídeo que se manda en dos formatos.
      if (nodo?.directPath && !nodo.url) nodo.url = `https://${HOST_DE_MEDIOS}${nodo.directPath}`;
      const bajar = (h: string) => downloadMediaMessage(m, "buffer", { host: h }, {
        // Baileys escribe por aquí; sin un registro mudo saca ruido por consola
        // en cada medio que llega.
        logger: REGISTRO_MUDO,
        /*
         * `reuploadRequest` es lo que salva los medios viejos: si el servidor
         * ya no tiene el fichero, Baileys pide al teléfono que lo vuelva a
         * subir. Sin eso, cualquier medio de hace unos días da 404.
         */
        reuploadRequest: this.#resubir(socket),
      });
      try {
        bytes = new Uint8Array(await bajar(host));
      } catch (e) {
        /*
         * Y si falla la RED —no una respuesta del servidor— con un servidor
         * que no es el de siempre, se intenta una vez con el de siempre. Es
         * la red de seguridad para el próximo servidor raro que mande
         * WhatsApp: un 404 sí es una respuesta y no se repite.
         */
        const respondio = typeof (e as { status?: unknown })?.status === "number"
          || typeof (e as { output?: { statusCode?: unknown } })?.output?.statusCode === "number";
        if (respondio || host === HOST_DE_MEDIOS) throw e;
        bytes = new Uint8Array(await bajar(HOST_DE_MEDIOS));
      }
    }

    const contenido = normalizeMessageContent(m.message) ?? m.message;
    const info =
      contenido.imageMessage ?? contenido.videoMessage ?? contenido.audioMessage ??
      contenido.documentMessage ?? contenido.stickerMessage;
    const audio = await this.#audioDeSticker(m, contenido.stickerMessage, socket);
    return {
      bytes,
      mimeType: info?.mimetype ?? "application/octet-stream",
      ...(contenido.documentMessage?.fileName
        ? { fileName: contenido.documentMessage.fileName }
        : {}),
      ...(audio ? { audio } : {}),
    };
  }

  /**
   * El sonido de un sticker con audio.
   *
   * WhatsApp añadió en diciembre de 2026 stickers que suenan: la imagen va en
   * el sticker de siempre y el sonido en un `audioMessage` DENTRO de él, con
   * su propia clave y su propio fichero. Se baja como cualquier audio. Si
   * falla, el sticker se queda igual, sin sonido: no se pierde la imagen por
   * culpa del audio.
   */
  async #audioDeSticker(
    m: WAMessage, sticker: proto.Message.IStickerMessage | null | undefined, socket: WASocket,
  ): Promise<DownloadedMedia["audio"] | null> {
    const nodo = sticker?.audioMessage;
    if (!nodo?.directPath && !nodo?.url) return null;
    try {
      const comoAudio = { key: m.key, message: { audioMessage: nodo } } as WAMessage;
      const host = hostDeMedio(nodo.url);
      const bytes = await downloadMediaMessage(comoAudio, "buffer", { host }, {
        logger: REGISTRO_MUDO,
        reuploadRequest: this.#resubir(socket),
      });
      return {
        bytes: new Uint8Array(bytes),
        mimeType: nodo.mimetype ?? "audio/ogg; codecs=opus",
        ...(nodo.seconds ? { seconds: nodo.seconds } : {}),
      };
    } catch (e) {
      this.#logger?.warn({ err: (e as Error)?.message }, "no se pudo bajar el audio del sticker");
      return null;
    }
  }

  // ---------------------------------------------------------------- comunidades

  async communityMetadata(lineId: LineId, community: Address): Promise<CommunityMetadata> {
    const { socket } = this.#require(lineId);
    const [meta, enlazados] = await Promise.all([
      socket.communityMetadata(community.value),
      socket.communityFetchLinkedGroups(community.value).catch(() => null),
    ]);
    return toCommunityMetadata(meta, enlazados?.linkedGroups ?? []);
  }

  async listCommunities(lineId: LineId): Promise<readonly CommunityMetadata[]> {
    const { socket } = this.#require(lineId);
    const todas = await socket.communityFetchAllParticipating();
    /*
     * Los grupos enlazados se piden por comunidad, no vienen en el listado.
     * Se traen en paralelo y un fallo en una no deja sin el resto: en una
     * cuenta con veinte comunidades, una sola con problemas se llevaría por
     * delante la lista entera.
     */
    return Promise.all(
      Object.values(todas).map(async (meta) => {
        const enlazados = await socket
          .communityFetchLinkedGroups(String(meta.id))
          .catch(() => null);
        return toCommunityMetadata(meta, enlazados?.linkedGroups ?? []);
      }),
    );
  }

  async createCommunity(
    lineId: LineId, subject: string, description: string,
  ): Promise<CommunityMetadata> {
    const { socket } = this.#require(lineId);
    const meta = await socket.communityCreate(subject, description);
    if (!meta) throw new OmniError("upstream_failed", "WhatsApp no devolvió la comunidad creada");
    return toCommunityMetadata(meta, []);
  }

  async linkGroupToCommunity(lineId: LineId, group: Address, community: Address): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.communityLinkGroup(group.value, community.value);
  }

  async unlinkGroupFromCommunity(lineId: LineId, group: Address, community: Address): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.communityUnlinkGroup(group.value, community.value);
  }

  async leaveCommunity(lineId: LineId, community: Address): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.communityLeave(community.value);
  }

  // ---------------------------------------------------------------- catálogo

  async listProducts(lineId: LineId, de: Address | null, limite: number): Promise<readonly Product[]> {
    const { socket, line } = this.#requireConSelf(lineId);
    const jid = de?.value ?? line;
    const res = await socket.getCatalog({ jid, limit: limite });
    return (res.products ?? []).map(toProduct);
  }

  async listCollections(lineId: LineId, de: Address | null, limite: number): Promise<readonly Collection[]> {
    const { socket, line } = this.#requireConSelf(lineId);
    const res = await socket.getCollections(de?.value ?? line, limite);
    return (res.collections ?? []).map((c) => ({
      id: String(c.id), name: c.name,
      products: (c.products ?? []).map(toProduct),
      ...(c.status?.status ? { status: c.status.status } : {}),
    }));
  }

  async createProduct(lineId: LineId, input: ProductInput): Promise<Product> {
    const { socket } = this.#require(lineId);
    const creado = await socket.productCreate({
      name: input.name, description: input.description,
      price: input.price, currency: input.currency,
      ...(input.retailerId ? { retailerId: input.retailerId } : {}),
      ...(input.url ? { url: input.url } : {}),
      ...(input.hidden !== undefined ? { isHidden: input.hidden } : {}),
      originCountryCode: input.originCountryCode,
      images: input.imageUrls.map((url) => ({ url: new URL(url) })),
    });
    return toProduct(creado);
  }

  async updateProduct(lineId: LineId, productId: string, input: ProductInput): Promise<Product> {
    const { socket } = this.#require(lineId);
    const actualizado = await socket.productUpdate(productId, {
      name: input.name, description: input.description,
      price: input.price, currency: input.currency,
      ...(input.retailerId ? { retailerId: input.retailerId } : {}),
      ...(input.url ? { url: input.url } : {}),
      ...(input.hidden !== undefined ? { isHidden: input.hidden } : {}),
      images: input.imageUrls.map((url) => ({ url: new URL(url) })),
    });
    return toProduct(actualizado);
  }

  async deleteProducts(lineId: LineId, productIds: readonly string[]): Promise<number> {
    const { socket } = this.#require(lineId);
    const res = await socket.productDelete([...productIds]);
    return res.deleted ?? 0;
  }

  async orderDetails(lineId: LineId, orderId: string, token: string): Promise<OrderDetails> {
    const { socket } = this.#require(lineId);
    /*
     * El testigo viene DENTRO del mensaje del pedido y es de un solo uso: sin
     * él no hay forma de leer un pedido, ni siquiera siendo su destinatario.
     */
    const pedido = await socket.getOrderDetails(orderId, token);
    return {
      currency: pedido.price?.currency ?? "",
      total: pedido.price?.total ?? 0,
      products: (pedido.products ?? []).map((p) => ({
        id: String(p.id), name: p.name, quantity: p.quantity,
        price: p.price, currency: p.currency,
        ...(p.imageUrl ? { imageUrl: p.imageUrl } : {}),
      })),
    };
  }

  /** Como `#require`, y además la dirección propia: el catálogo por defecto es el nuestro. */
  #requireConSelf(lineId: string): { socket: WASocket; line: string } {
    const runtime = this.#require(lineId);
    const estado = this.status(lineId as LineId);
    if (estado.state !== "connected") {
      throw new OmniError("line_not_connected", `la línea "${lineId}" no está conectada`);
    }
    return { socket: runtime.socket, line: estado.self.value };
  }

  async createNewsletter(
    lineId: LineId, name: string, description?: string,
  ): Promise<NewsletterMetadata> {
    const { socket } = this.#require(lineId);
    const meta = await socket.newsletterCreate(name, description);
    return toNewsletterMetadata(meta);
  }

  async deleteChat(
    lineId: LineId, chat: Address, anchor: readonly ChatAnchorMessage[],
  ): Promise<void> {
    const { socket } = this.#require(lineId);
    if (anchor.length === 0) {
      throw new OmniError(
        "validation_failed",
        "no hay ningún mensaje conocido en esa conversación desde el que borrarla",
      );
    }
    await socket.chatModify({ delete: true, lastMessages: anclaBaileys(chat, anchor) }, chat.value);
  }

  async newsletterMetadata(lineId: LineId, newsletter: Address): Promise<NewsletterMetadata> {
    const { socket } = this.#require(lineId);
    const meta = await socket.newsletterMetadata("jid", newsletter.value);
    if (!meta) throw new OmniError("not_found", `el canal "${newsletter.value}" no existe`);
    return toNewsletterMetadata(meta);
  }

  async newsletterByInvite(lineId: LineId, code: string): Promise<NewsletterMetadata> {
    const { socket } = this.#require(lineId);
    const meta = await socket.newsletterMetadata("invite", code);
    if (!meta) throw new OmniError("not_found", "ese enlace de canal no lleva a ninguna parte");
    return toNewsletterMetadata(meta);
  }

  async followNewsletter(lineId: LineId, newsletter: Address): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.newsletterFollow(newsletter.value);
  }

  async unfollowNewsletter(lineId: LineId, newsletter: Address): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.newsletterUnfollow(newsletter.value);
  }

  async rejectCall(lineId: LineId, callId: string, from: Address): Promise<void> {
    const { socket } = this.#require(lineId);
    await socket.rejectCall(callId, from.value);
  }

  /**
   * El teléfono contesta con los `count` anteriores a un mensaje CONCRETO, y
   * llegan como el resto del historial. Sin decirle cuál no contesta nada.
   */
  async fetchHistory(
    lineId: LineId, chat: Address, before: number, count: number, from?: MessageTarget,
  ): Promise<void> {
    const { socket } = this.#require(lineId);
    const key = from ? claveDe(chat, from) : { id: "", remoteJid: chat.value, fromMe: false };
    await socket.fetchMessageHistory(count, key, before as never);
  }
}

// ---------------------------------------------------------------- utilidades

/** Cuánto se recuerdan los datos de un grupo. Un cambio que llegue los olvida antes. */
const GRUPO_VALE_MS = 10 * 60_000;

/** Guarda lo que cambió. Si no se puede, vuelve a estar pendiente. */
async function guardarCredenciales(req: ConnectRequest, store: BlobAuthStore): Promise<void> {
  if (!req.credentialKeys) {
    await req.saveCredentials(store.serialize());
    return;
  }
  const cambios = store.tomarCambios();
  if (!cambios.creds && cambios.keys.length === 0) return;
  try {
    await req.credentialKeys.save({ credentials: cambios.creds, keys: cambios.keys });
  } catch (error) {
    store.reponer(cambios);
    throw error;
  }
}

/**
 * Qué dice WhatsApp de los no leídos de un chat.
 *
 * NO es un contador: `0` es «se ha leído», `-1` «marcado como no leído», y un
 * número positivo es cuántos SUMAR por los mensajes que acaban de llegar. Se
 * guardaba tal cual, así que cada mensaje nuevo dejaba el contador en uno. Los
 * nuevos ya los cuenta el motor al guardarlos.
 */
function sinLeer(n: number | null | undefined): { unreadCount?: number; markedUnread?: boolean } {
  if (n === 0) return { unreadCount: 0 };
  return n === -1 ? { markedUnread: true } : {};
}

/**
 * Lo mismo, en un chat del historial: ahí SÍ es un contador, el del teléfono.
 *
 * `countedAt` es el último mensaje que conocía al contar. Lo que llega después
 * entra en vivo, y hay que sumárselo.
 */
function sinLeerDelHistorial(c: Partial<Chat>): { unreadCount: number; countedAt?: number; markedUnread?: true } | null {
  const n = c.unreadCount;
  if (typeof n !== "number" || n < 0) return null;
  const hasta = Number(c.conversationTimestamp ?? 0) * 1000;
  return {
    unreadCount: n,
    ...(hasta > 0 ? { countedAt: hasta } : {}),
    ...(n === 0 && c.markedAsUnread ? { markedUnread: true } : {}),
  };
}

/** Por qué rechazó WhatsApp un envío, si lo dice. */
function motivoDeRechazo(partes: readonly (string | null)[] | null | undefined): string | undefined {
  const [codigo, texto] = partes ?? [];
  if (!codigo) return undefined;
  return `WhatsApp lo rechazó (${codigo})${texto ? `: ${texto}` : ""}`;
}

/**
 * Si un `append` es algo que WhatsApp guardó mientras la línea no estaba.
 *
 * Fuera de los canales, que rellenan con publicaciones viejas. Ver
 * `pendientes.ts`.
 */
function esPendienteRecibido(m: WAMessage, line: LineRuntime): boolean {
  return (line.pendientes?.loEra(m.key.id) ?? false) && !isJidNewsletter(m.key.remoteJid ?? undefined);
}

/** Si algo del historial es un mensaje que enseñar: ni un estado, ni un canal, ni un cambio en otro. */
function esDelHistorial(m: WAMessage, yo: Yo): boolean {
  const chat = m.key.remoteJid ?? undefined;
  return Boolean(m.key.id && chat && m.message) && !isJidStatusBroadcast(chat!) && !isJidNewsletter(chat)
    && leerALaVista(m, yo) === undefined && !esCifrado(m) && !esVacio(m);
}

/**
 * La versión de WhatsApp Web, preguntada a WhatsApp.
 *
 * `fetchLatestBaileysVersion` la lee de un fichero del repositorio de Baileys
 * en GitHub. A primeros de diciembre de 2026 ese fichero cambió de sitio, la
 * consulta daba 404 y se conectaba con la versión que trae la librería, que
 * WhatsApp ya no aceptaba (405). Se pregunta primero a WhatsApp Web y, si no
 * contesta, a GitHub. Las dos devuelven la de la librería si fallan.
 */
async function versionDeWhatsAppWeb(): ReturnType<typeof fetchLatestBaileysVersion> {
  const deWhatsApp = await fetchLatestWaWebVersion().catch(() => null);
  if (deWhatsApp?.isLatest) return deWhatsApp as Awaited<ReturnType<typeof fetchLatestBaileysVersion>>;
  return fetchLatestBaileysVersion();
}

/** Un registro que no dice nada: el nuestro ya sale por los eventos. */
const REGISTRO_MUDO = {
  level: "silent",
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {},
  fatal: () => {},
  child: () => REGISTRO_MUDO,
} as unknown as Parameters<typeof downloadMediaMessage>[3] extends { logger: infer L } ? L : never;
