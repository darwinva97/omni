import { and, eq, isNull, ne, sql } from "drizzle-orm";
import {
  ColasPorClave, OmniError, parseAddress, resolveContent, tryParseAddress,
  type Address, type ChannelKind, type EventEnvelope, type LineId, type MessageKind, type SendMessageInput,
} from "@omni/shared";
import { assertCapability, type ChannelDriver, type LineStatus, type OutboundCommand } from "@omni/channels";
import type { Bus, JobQueue, Kv, Subscription } from "@omni/platform";
import { authStateTable, chatTable, lineTable, messageTable, type Database } from "@omni/db";
import type { WebhookDispatcher } from "@omni/core";
import { mediaKey, resolveMedia, type Storage } from "@omni/storage";
import { necesitaConversion, type Conversor } from "@omni/media";
import type { SecretBox } from "../crypto/secret-box.js";
import { SendPacer } from "../outbound/pacer.js";
import { Acciones } from "./acciones.js";
import { Acuses } from "./acuses.js";
import { Agenda } from "./agenda.js";
import { CambiosDeMensajes } from "./cambios.js";
import { Chats } from "./chats.js";
import { Credenciales } from "./credenciales.js";
import { Identidades, parejaDe } from "./identidades.js";
import { registrarLlamada } from "./llamadas.js";
import { Medios } from "./medios.js";
import { Mensajes, sinNulos, type DatosDeMensaje } from "./mensajes.js";
import { conReintentos, motivoDe } from "./reintentos.js";
import { releerIncompatibles } from "./relectura.js";

export const OUTBOUND_QUEUE = "outbound";

/**
 * Cuántos mensajes de una PERSONA pueden salir seguidos antes de volver al
 * ritmo de la línea. Ver `SendPacer`.
 */
const MARGEN_DE_PERSONA = 4;

/** Cuántas conversaciones a la vez se reparten a los oyentes. */
const OYENTES_A_LA_VEZ = 16;

/** Al apagar, cuánto se espera a que los oyentes acaben lo que tienen. */
const ESPERA_OYENTES_MS = 5_000;

/**
 * Formatos que WhatsApp exige de verdad, comprobados ANTES de aceptar.
 *
 * Un sticker tiene que ser WebP: mandar un JPEG en ese campo no da error, se
 * entrega y al destinatario le llega un cuadrado roto. Es el tipo de fallo que
 * hay que convertir en un 422 inmediato, porque el silencio lo descubre el
 * cliente final y no quien envía.
 */
export function exigirFormatoDelMedio(campo: string, mimeType: string): void {
  const tipo = mimeType.split(";")[0]!.trim().toLowerCase();

  if (campo === "sticker" && tipo !== "image/webp") {
    throw new OmniError(
      "validation_failed",
      `un sticker tiene que ser WebP y este es "${tipo}"; WhatsApp acepta el envío y entrega algo que no se ve`,
      { campo: "sticker", esperado: "image/webp", recibido: tipo },
    );
  }
  if (campo === "image" && !tipo.startsWith("image/")) {
    throw new OmniError("validation_failed", `"${tipo}" no es una imagen`, { campo: "image" });
  }
  // Un GIF es legítimo en el campo del vídeo: se convierte a MP4 antes de
  // enviarlo, que es lo que WhatsApp llama «GIF».
  if (campo === "video" && tipo === "image/gif") return;
  if (campo === "video" && !tipo.startsWith("video/")) {
    throw new OmniError("validation_failed", `"${tipo}" no es un vídeo`, { campo: "video" });
  }
  if (campo === "audio" && !tipo.startsWith("audio/")) {
    throw new OmniError("validation_failed", `"${tipo}" no es un audio`, { campo: "audio" });
  }
}

export interface OutboundJob {
  readonly lineId: string;
  readonly orgId: string;
  readonly clientMessageId: string;
  readonly input: SendMessageInput;
  readonly kind: MessageKind;
  readonly sentByUserId: string | null;
  readonly sentByConnectorId: string | null;
  /**
   * Clave del medio ya guardado. Va la CLAVE y no los bytes: meter un vídeo de
   * cuarenta megas en la carga de un trabajo hincha la cola, se copia en cada
   * reintento y acaba en los registros.
   */
  readonly mediaKey: string | null;
}

export interface RuntimeDeps {
  readonly db: Database;
  readonly queue: JobQueue;
  readonly kv: Kv;
  readonly bus: Bus;
  readonly box: SecretBox;
  readonly dispatcher: WebhookDispatcher;
  /** Convierte lo que graba un navegador a lo que WhatsApp reproduce. */
  readonly conversor?: Conversor;
  /** Para bajar las fotos de perfil. Inyectable para poder probarlo sin red. */
  readonly fetchImpl?: typeof fetch;
  readonly storage: Storage;
  readonly now?: () => number;
  readonly newId?: () => string;
  /** Cuánto se juntan los acuses de un grupo antes de guardarlos, en ms. */
  readonly esperaAcusesMs?: number;
}

export interface SendAccepted {
  readonly clientMessageId: string;
  readonly messageId: string;
  readonly state: "queued";
  /**
   * El fichero que se va a enviar, ya convertido si hizo falta.
   *
   * Se devuelve para que quien envía pueda pintarlo al instante. Sin esto, el
   * panel enseñaba el mensaje con un hueco de «descargando…» que nunca se
   * rellenaba: el fichero ya estaba en el almacén, pero nadie le había dado
   * una URL. Solo se veía tras recargar.
   */
  readonly media?: {
    readonly storageKey: string;
    readonly mimeType: string;
    readonly size: number;
    readonly fileName?: string;
  };
}

type Linea = typeof lineTable.$inferSelect;

/**
 * Runtime del motor.
 *
 * Mantiene las conexiones vivas, ingiere lo que llega y saca lo que se envía.
 * Es el único plano con ESTADO: por eso no puede ser serverless —dormir una
 * conexión equivale a un dispositivo nuevo ante WhatsApp— y por eso escala
 * repartiendo líneas entre nodos, nunca replicando la misma línea.
 *
 * Aquí está el recorrido: qué se hace con cada evento y en qué orden. El cómo
 * está en su módulo: `mensajes`, `cambios` (reacciones, votos, ediciones),
 * `acuses`, `chats`, `agenda`, `medios`, `credenciales` e `identidades`.
 */
export class EngineRuntime {
  readonly #drivers = new Map<ChannelKind, ChannelDriver>();
  readonly #unsubscribes: (() => void)[] = [];
  readonly #deps: RuntimeDeps;
  readonly #pacer = new SendPacer();
  readonly #now: () => number;
  readonly #newId: () => string;
  #outboundWorker: Subscription | null = null;

  readonly #identidades: Identidades;
  readonly #credenciales: Credenciales;
  readonly #mensajes: Mensajes;
  readonly #cambios: CambiosDeMensajes;
  readonly #acuses: Acuses;
  readonly #chats: Chats;
  readonly #agenda: Agenda;
  readonly #medios: Medios;
  /** Reaccionar, votar, editar, retirar y leer. */
  readonly acciones: Acciones;

  readonly #oyentes: ((e: EventEnvelope) => Promise<void> | void)[] = [];
  /** En orden dentro de cada conversación, y sin que la ingesta los espere. */
  readonly #paraOyentes = new ColasPorClave(OYENTES_A_LA_VEZ);
  /** Envíos que se están aceptando ahora mismo, por si llega el mismo dos veces a la vez. */
  readonly #aceptando = new Map<string, Promise<SendAccepted>>();

  constructor(deps: RuntimeDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#newId = deps.newId ?? (() => crypto.randomUUID());
    const { db, storage, queue, box } = deps;
    const driverDe = async (lineId: string) => this.driverFor((await this.#line(lineId)).channelKind);
    const aplicar = (event: EventEnvelope["event"], lineId: string, data: unknown) =>
      this.publish(event, lineId, data);

    this.#identidades = new Identidades(db);
    this.#credenciales = new Credenciales(db, box);
    this.#mensajes = new Mensajes(db, this.#identidades);
    this.#cambios = new CambiosDeMensajes(db, this.#identidades, this.#mensajes);
    this.#acuses = new Acuses(db, this.#identidades, (e) => this.#publicar(e), deps.esperaAcusesMs);
    this.#chats = new Chats(db, this.#identidades);
    this.#agenda = new Agenda(db, storage, this.#identidades);
    this.#medios = new Medios({
      db, queue, storage, driverDe, publicar: aplicar,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      alCambiarFoto: (lineId, address) => this.#agenda.olvidar(lineId, address),
    });
    this.acciones = new Acciones({
      db, identidades: this.#identidades, driverDe, aplicar, now: this.#now,
      direccionDe: async (lineId) => (await this.#line(lineId)).address,
    });
  }

  /**
   * Se avisa a estos DESPUÉS de persistir, publicar y despachar webhooks, y sin
   * esperarlos.
   *
   * Una regla que llama a un servidor ajeno, o un plugin lento, no puede
   * retrasar el siguiente mensaje de nadie. Lo que sí se respeta es el orden de
   * cada conversación. Un fallo aquí tampoco tumba la ingesta.
   */
  onEvent(oyente: (e: EventEnvelope) => Promise<void> | void): void {
    this.#oyentes.push(oyente);
  }

  registerDriver(driver: ChannelDriver): void {
    this.#drivers.set(driver.descriptor.kind, driver);
    /*
     * Todo lo que produce un driver pasa por el mismo camino de ingesta, sea
     * WhatsApp, Telegram o el sandbox. Ahí está el valor del puerto único.
     *
     * Se DEVUELVE la promesa en vez de descartarla con `void`: el emisor la
     * espera, y así dos eventos seguidos de la misma conversación se ingieren y
     * se encolan en orden. Descartándola, un acuse de "leído" podía adelantar al
     * de "entregado" y el receptor del webhook los veía al revés.
     */
    this.#unsubscribes.push(driver.subscribe((e) => this.#ingest(e)));
  }

  driverFor(kind: ChannelKind): ChannelDriver {
    const d = this.#drivers.get(kind);
    if (!d) throw new OmniError("validation_failed", `no hay driver para el canal "${kind}"`, { kind });
    return d;
  }

  // ------------------------------------------------------------------ líneas

  async #line(lineId: string): Promise<Linea> {
    const rows = await this.#deps.db.select().from(lineTable).where(eq(lineTable.id, lineId)).limit(1);
    const line = rows[0];
    if (!line) throw new OmniError("not_found", `la línea "${lineId}" no existe`);
    if (line.deletedAt) throw new OmniError("not_found", `la línea "${lineId}" fue borrada`);
    return line;
  }

  async connect(lineId: string): Promise<LineStatus> {
    const line = await this.#line(lineId);
    if (!line.enabled) throw new OmniError("conflict", `la línea "${lineId}" está deshabilitada`);
    const driver = this.driverFor(line.channelKind);

    /*
     * Desvinculada, las credenciales guardadas ya no valen: WhatsApp las
     * rechaza con otro 401 nada más abrir y la línea vuelve a «desvinculada»
     * sin enseñar nunca el QR. El botón de reconectar parecía no hacer nada.
     * Se tiran y se enlaza de cero. Solo si el driver no tiene ya un enlace
     * en marcha: un segundo clic no puede borrar lo que está guardando el
     * primero.
     */
    const enMarcha = driver.status(lineId as LineId).state;
    if (line.status === "logged-out" && (enMarcha === "logged-out" || enMarcha === "disconnected")) {
      await this.#credenciales.olvidar(lineId);
    }

    const { blob, claves } = await this.#credenciales.leer(lineId);
    const result = await driver.connect({
      lineId: lineId as LineId,
      credentials: blob,
      saveCredentials: (entera) => this.#credenciales.guardarEntera(lineId, entera),
      credentialKeys: { saved: claves, save: (cambios) => this.#credenciales.guardar(lineId, cambios) },
      // Con él se abre un voto: si la base falla justo entonces, el voto se pierde.
      loadMessage: (ref) => conReintentos(() => this.#mensajes.crudo(lineId, ref)),
      reconcile: async (fotos, { requested = false } = {}) => {
        await this.#rellenar(line, fotos.flatMap((f) => (f.message ? [f.message as DatosDeMensaje] : [])), requested);
        const corregidos = await conReintentos(() => this.#cambios.reconciliar(lineId, fotos));
        // Solo a quien lo tenga abierto: no ha pasado nada ahora, así que no es
        // un aviso que mandar por un webhook ni que dispare una regla.
        for (const { event, data } of corregidos) {
          await this.#alBus({ id: this.#newId(), event, orgId: line.orgId, lineId, timestamp: this.#now(), data });
        }
      },
      config: { ...(line.driverConfig ?? {}), orgId: line.orgId },
    });

    await this.#setStatus(lineId, result.status.state);
    return result.status;
  }

  async disconnect(lineId: string): Promise<void> {
    const line = await this.#line(lineId);
    await this.driverFor(line.channelKind).disconnect(lineId as LineId);
    await this.#setStatus(lineId, "disconnected");
  }

  /** Desconecta y BORRA las credenciales: el siguiente enlace pedirá QR de nuevo. */
  async logout(lineId: string): Promise<void> {
    await this.disconnect(lineId).catch(() => {});
    await this.#credenciales.olvidar(lineId);
    await this.#setStatus(lineId, "logged-out");
  }

  async status(lineId: string): Promise<LineStatus> {
    const line = await this.#line(lineId);
    return this.driverFor(line.channelKind).status(lineId as LineId);
  }

  async #setStatus(lineId: string, state: string): Promise<void> {
    await this.#deps.db
      .update(lineTable)
      .set({ status: state, statusAt: new Date(this.#now()) })
      // WhatsApp cierra y reabre la conexión cada hora: si no cambia, no se toca.
      .where(and(eq(lineTable.id, lineId), ne(lineTable.status, state)));
  }

  /**
   * Reanuda todas las líneas habilitadas que tengan credenciales guardadas.
   *
   * Sin esto, las credenciales cifradas no sirven de nada: sobreviven al
   * redespliegue pero nadie las usa, y cada arranque deja todas las líneas
   * muertas hasta que alguien las reconecta a mano. Es la otra mitad de la
   * promesa de "un redespliegue reconecta en vez de pedir otro QR".
   *
   * Los fallos se informan en vez de propagarse: una línea con credenciales
   * caducadas no puede impedir que arranquen las demás.
   */
  async resumeAll(): Promise<{ resumed: string[]; failed: { lineId: string; reason: string }[] }> {
    const rows = await this.#deps.db
      .select({ id: lineTable.id })
      .from(lineTable)
      .innerJoin(authStateTable, eq(authStateTable.lineId, lineTable.id))
      .where(and(eq(lineTable.enabled, true), isNull(lineTable.deletedAt)));

    const resumed: string[] = [];
    const failed: { lineId: string; reason: string }[] = [];
    for (const { id } of rows) {
      try {
        const status = await this.connect(id);
        if (status.state === "connected") resumed.push(id);
        else failed.push({ lineId: id, reason: `quedó en "${status.state}"` });
      } catch (err) {
        failed.push({ lineId: id, reason: motivoDe(err) });
      }
    }
    return { resumed, failed };
  }

  // ------------------------------------------------------------------ envío

  /**
   * Acepta un envío: lo valida, comprueba la capacidad del transporte, lo
   * persiste como `queued` y lo encola. Vuelve enseguida; el envío real ocurre
   * en el trabajador, con el ritmo de la línea.
   */
  async send(
    lineId: string,
    input: SendMessageInput,
    actor: { userId?: string; connectorId?: string } = {},
  ): Promise<SendAccepted> {
    /*
     * Idempotencia: el mismo `clientMessageId` dos veces es UN mensaje.
     *
     * No basta con `ON CONFLICT DO NOTHING`: la clave primaria de `message` es
     * `(id, timestamp)` porque la tabla está particionada por tiempo, así que
     * dos envíos en milisegundos distintos se insertarían los dos. Lo de antes
     * se busca en la tabla; y dos peticiones A LA VEZ, que aún no han insertado
     * nada, se juntan aquí: la segunda recibe lo que dé la primera.
     */
    if (!input.clientMessageId) return this.#aceptar(lineId, input, this.#newId(), actor);
    const clientMessageId = input.clientMessageId;
    const clave = `${lineId}|${clientMessageId}`;
    const enCurso = this.#aceptando.get(clave);
    if (enCurso) return enCurso;
    const aceptado = (async (): Promise<SendAccepted> => {
      const [previo] = await this.#deps.db.select({ id: messageTable.id }).from(messageTable)
        .where(and(eq(messageTable.lineId, lineId), eq(messageTable.clientMessageId, clientMessageId)))
        .limit(1);
      return previo
        ? { clientMessageId, messageId: previo.id, state: "queued" }
        : this.#aceptar(lineId, input, clientMessageId, actor);
    })();
    this.#aceptando.set(clave, aceptado);
    try {
      return await aceptado;
    } finally {
      this.#aceptando.delete(clave);
    }
  }

  async #aceptar(
    lineId: string, input: SendMessageInput, clientMessageId: string,
    actor: { userId?: string; connectorId?: string },
  ): Promise<SendAccepted> {
    const line = await this.#line(lineId);
    const driver = this.driverFor(line.channelKind);

    const content = resolveContent(input);
    if (!content.ok) throw new OmniError("validation_failed", content.reason);

    const kind = content.field === "text" ? "text" : (content.field as MessageKind);
    // Se comprueba ANTES de aceptar: decir 422 ahora es mucho mejor que
    // encolar algo que va a fallar en silencio dentro de un minuto.
    assertCapability(driver, `send.${content.field}` as never, this.#alternativesFor(`send.${content.field}`));
    if (input.replyTo) assertCapability(driver, "send.reply");
    if (input.mentions?.length) assertCapability(driver, "send.mentions");
    if (input.viewOnce) assertCapability(driver, "send.viewOnce");
    /*
     * `typingMs` pide simular escritura antes de enviar. Donde no hay
     * indicador de escritura no se puede: aceptarlo y no hacerlo dejaría a
     * quien lo pidió creyendo que su mensaje sale con pausa cuando sale seco.
     */
    if (input.typingMs && input.typingMs > 0) assertCapability(driver, "chat.typing");

    const to = parseAddress(input.to);
    const messageId = `m-${clientMessageId}`;

    /*
     * El medio se resuelve y se GUARDA aquí, antes de encolar.
     *
     * Así una URL rota o un base64 inválido se contestan con un 4xx inmediato,
     * en vez de encolar algo que fallará dentro de un minuto sin que nadie mire.
     * Y el envío deja de depender de que el servidor ajeno siga en pie cuando
     * al trabajo le toque el turno.
     */
    const media = await resolveMedia(input, { orgId: line.orgId, lineId, messageId }, {
      storage: this.#deps.storage,
    });
    /*
     * La conversión va ANTES de aceptar, no al enviar.
     *
     * Un navegador graba audio en WebM y vídeo en VP8; WhatsApp quiere
     * OGG/Opus y H.264. Si se convirtiera en el trabajador, el cliente
     * recibiría un 202 y el fallo aparecería un minuto después donde nadie
     * mira. Aquí se puede decir que no con el motivo.
     */
    const convertido = media && this.#deps.conversor
      && necesitaConversion(content.field, media.mimeType)
      ? await this.#convertirMedio(
          content.field, media, { orgId: line.orgId, lineId, messageId },
        )
      : media;

    if (convertido) exigirFormatoDelMedio(content.field, convertido.mimeType);

    /*
     * Se ENVÍA a la dirección que se pidió, pero se GUARDA en la conversación
     * que ya hubiera con esa persona. Una integración que escribe al teléfono
     * de alguien cuyo chat está abierto por su LID creaba un segundo chat con
     * la misma persona, con ese único mensaje dentro.
     */
    const enChat = await this.#identidades.conversacion(lineId, to);
    const ahora = new Date(this.#now());
    const body = input.text ?? input.caption ?? input.poll?.question ?? null;

    await this.#deps.db.transaction(async (tx) => {
      await tx.insert(messageTable).values({
        id: messageId, timestamp: ahora, lineId, chatId: enChat.value,
        clientMessageId, senderAddress: line.address ?? "", fromMe: true, kind,
        body: body === null ? null : sinNulos(body), state: "queued",
        replyToId: input.replyTo ?? null, mentions: input.mentions ? [...input.mentions] : null,
        mediaKey: convertido?.storageKey ?? null,
        mediaMime: convertido?.mimeType ?? null,
        mediaSize: convertido?.size ?? null,
        mediaFileName: convertido?.fileName ?? null,
        // Lo que no cabe en las columnas —que era una nota de voz, las opciones
        // de una encuesta—, para poder reintentarlo tal como se pidió.
        mediaMeta: kind === "text" ? null : { orden: ordenGuardable(input, content.field, convertido?.storageKey) },
        sentFromPlatform: true,
        sentByUserId: actor.userId ?? null,
        sentByConnectorId: actor.connectorId ?? null,
      });
      /*
       * La conversación existe desde el primer envío: antes solo se creaba al
       * RECIBIR, y escribir a alguien nuevo no aparecía en la lista hasta que
       * contestaba.
       *
       * Y quien escribe a mano ya ha leído lo que había. Una respuesta
       * automática no: apagaba el globo de un mensaje que nadie había visto.
       */
      await tx.insert(chatTable)
        .values({
          id: `c-${lineId}-${enChat.value}`, lineId, address: enChat.value, kind: enChat.kind,
          lastMessageAt: ahora, unreadCount: 0,
        })
        .onConflictDoUpdate({
          target: [chatTable.lineId, chatTable.address],
          set: { lastMessageAt: ahora, ...(actor.userId ? { unreadCount: 0 } : {}) },
        });
    });

    await this.#encolarEnvio({
      lineId, orgId: line.orgId, clientMessageId, input, kind,
      sentByUserId: actor.userId ?? null, sentByConnectorId: actor.connectorId ?? null,
      mediaKey: convertido?.storageKey ?? null,
    });

    return {
      clientMessageId, messageId, state: "queued",
      ...(convertido
        ? { media: {
            storageKey: convertido.storageKey, mimeType: convertido.mimeType, size: convertido.size,
            ...(convertido.fileName ? { fileName: convertido.fileName } : {}),
          } }
        : {}),
    };
  }

  async #encolarEnvio(job: OutboundJob): Promise<void> {
    await this.#deps.queue.enqueue<OutboundJob>(OUTBOUND_QUEUE, job, {
      // Una partición por LÍNEA: los envíos de un número salen en orden y al
      // ritmo de ese número, sin frenar a los demás.
      partitionKey: `line:${job.lineId}`,
      idempotencyKey: `send:${job.lineId}:${job.clientMessageId}`,
      maxAttempts: 3,
      backoffMs: 2000,
    });
  }

  #alternativesFor(capability: string): ChannelKind[] {
    const out: ChannelKind[] = [];
    for (const [kind, d] of this.#drivers) {
      if (d.descriptor.capabilities.has(capability as never)) out.push(kind);
    }
    return out;
  }

  /**
   * Convierte un medio y guarda el resultado, dejando el original en su sitio.
   *
   * El original NO se borra: si alguien quiere el fichero tal cual lo subió,
   * sigue ahí. Lo que se envía es el convertido.
   */
  async #convertirMedio(
    campo: string,
    medio: NonNullable<Awaited<ReturnType<typeof resolveMedia>>>,
    ctx: { orgId: string; lineId: string; messageId: string },
  ): Promise<NonNullable<Awaited<ReturnType<typeof resolveMedia>>>> {
    const r = await this.#deps.conversor!.convertir(campo, medio.bytes, medio.mimeType);
    const extension = r.mimeType === "audio/ogg" ? "ogg"
      : r.mimeType === "video/mp4" ? "mp4"
      : r.mimeType === "image/webp" ? "webp" : "bin";
    const clave = mediaKey({ ...ctx, fileName: `convertido.${extension}` });
    const guardado = await this.#deps.storage.put(clave, r.bytes, { mimeType: r.mimeType });
    return {
      bytes: r.bytes,
      mimeType: r.mimeType,
      storageKey: guardado.key,
      size: guardado.size,
      checksum: guardado.checksum,
      ...(medio.fileName ? { fileName: medio.fileName } : {}),
    };
  }

  /**
   * Reintenta un mensaje que falló, sin crear otro.
   *
   * Se reconstruye la orden desde la fila guardada y se reencola con el MISMO
   * `clientMessageId`: así, si el envío anterior llegó a salir sin que nos
   * enteráramos, la idempotencia del transporte lo detiene y el destinatario
   * no recibe dos copias. Solo vale para los que fallaron: reintentar uno
   * entregado sería mandarlo otra vez.
   */
  async resend(lineId: string, messageId: string): Promise<{ clientMessageId: string }> {
    const line = await this.#line(lineId);
    const filas = await this.#deps.db
      .select()
      .from(messageTable)
      .where(and(eq(messageTable.lineId, lineId), eq(messageTable.id, messageId)))
      .limit(1);
    const fila = filas[0];
    if (!fila) throw new OmniError("not_found", `el mensaje "${messageId}" no existe en esta línea`);
    if (!fila.fromMe) {
      throw new OmniError("validation_failed", "solo se pueden reintentar los mensajes que enviamos");
    }
    if (fila.state !== "failed") {
      throw new OmniError(
        "conflict",
        `ese mensaje está en "${fila.state}", no en "failed"; reintentarlo lo enviaría dos veces`,
      );
    }

    const orden = (fila.mediaMeta as { orden?: Partial<SendMessageInput> } | null)?.orden;
    const input: SendMessageInput = {
      ...(fila.replyToId ? { replyTo: fila.replyToId } : {}),
      ...(fila.mentions ? { mentions: fila.mentions } : {}),
      ...orden ?? (fila.mediaKey
        // Un fichero sin su orden, de antes de guardarla: el texto es su pie.
        ? { [fila.kind]: { storageKey: fila.mediaKey }, ...(fila.body ? { caption: fila.body } : {}),
            ...(fila.mediaFileName ? { fileName: fila.mediaFileName } : {}) }
        : { text: fila.body ?? "" }),
      to: fila.chatId,
      clientMessageId: fila.clientMessageId ?? messageId,
    };
    const valida = resolveContent(input);
    if (!valida.ok || (!orden && !fila.mediaKey && fila.kind !== "text")) {
      throw new OmniError("validation_failed", "de ese mensaje no se guardó lo suficiente para volver a mandarlo; escríbelo otra vez");
    }

    await this.#deps.db
      .update(messageTable)
      .set({ state: "queued", failureReason: null })
      .where(and(eq(messageTable.lineId, lineId), eq(messageTable.id, messageId)));

    await this.#encolarEnvio({
      lineId, orgId: line.orgId, clientMessageId: input.clientMessageId!,
      input, kind: fila.kind as MessageKind,
      sentByUserId: fila.sentByUserId ?? null,
      sentByConnectorId: fila.sentByConnectorId ?? null,
      mediaKey: fila.mediaKey ?? null,
    });
    return { clientMessageId: input.clientMessageId! };
  }

  // ------------------------------------------------------------------ trabajadores

  /**
   * Arranca el consumidor de la cola de salida.
   *
   * Con `concurrency` 0 NO consume: es el modo para cuando los trabajos los
   * atiende un proceso aparte y este solo mantiene las conexiones vivas.
   */
  start(concurrency = 8): void {
    if (concurrency <= 0) return;
    this.#medios.arrancar(concurrency);
    this.#outboundWorker = this.#deps.queue.process<OutboundJob>(
      OUTBOUND_QUEUE,
      async (job) => { await this.#deliver(job); },
      {
        concurrency,
        onDead: async (payload, _ctx, error) => {
          const job = payload as OutboundJob;
          await this.#markFailed(job, error.message);
        },
      },
    );
  }

  async #deliver(job: OutboundJob): Promise<void> {
    const line = await this.#line(job.lineId);
    const driver = this.driverFor(line.channelKind);

    await this.#pacer.pace(job.lineId, line.sendRatePerMinute, job.sentByUserId ? MARGEN_DE_PERSONA : 1);

    let media: OutboundCommand["media"];
    if (job.mediaKey) {
      const stored = await this.#deps.storage.get(job.mediaKey);
      if (!stored) {
        throw new OmniError("not_found", `el medio "${job.mediaKey}" ya no está en el almacén`);
      }
      media = {
        bytes: stored.bytes,
        mimeType: stored.mimeType,
        ...(job.input.fileName ? { fileName: job.input.fileName } : {}),
      };
    }

    const to = parseAddress(job.input.to);
    const quoted = job.input.replyTo
      ? await this.acciones.destino(job.lineId, to, job.input.replyTo) : null;
    const receipt = await driver.send({
      lineId: job.lineId as LineId, to,
      clientMessageId: job.clientMessageId, kind: job.kind, input: job.input,
      ...(media ? { media } : {}),
      ...(quoted ? { quoted } : {}),
    });

    /*
     * El estado solo AVANZA desde la cola; nunca pisa uno posterior.
     *
     * Los acuses de entregado y leído pueden llegar —y llegan— antes de que
     * `send` vuelva y se escriba esto. Escribir «enviado» sin mirar hacía
     * retroceder un mensaje leído a enviado: el doble check azul volvía a ser
     * un check gris, y se quedaba así.
     *
     * El identificador del proveedor se guarda siempre: sin él, los acuses
     * que lleguen después no encuentran el mensaje.
     */
    const [fila] = await this.#deps.db
      .update(messageTable)
      .set({
        providerMessageId: receipt.providerMessageId,
        state: sql`CASE WHEN ${messageTable.state} = 'queued'
                        THEN ${receipt.state} ELSE ${messageTable.state} END`,
      })
      .where(and(eq(messageTable.lineId, job.lineId), eq(messageTable.clientMessageId, job.clientMessageId)))
      .returning({ chatId: messageTable.chatId, state: messageTable.state });
    if (!fila) return;
    /*
     * Y se dice que ha salido. No todos los transportes devuelven un eco, y sin
     * esto el reloj de «en cola» se quedaba hasta el primer acuse.
     */
    await this.#publicar({
      id: this.#newId(), event: "message.receipt", orgId: job.orgId, lineId: job.lineId, timestamp: this.#now(),
      data: {
        key: { id: receipt.providerMessageId, remoteJid: fila.chatId, fromMe: true },
        chatId: fila.chatId, clientMessageId: job.clientMessageId, state: fila.state, at: receipt.timestamp,
      },
    });
  }

  async #markFailed(job: OutboundJob, reason: string): Promise<void> {
    const [fila] = await this.#deps.db
      .update(messageTable)
      .set({ state: "failed", failureReason: reason })
      .where(and(eq(messageTable.lineId, job.lineId), eq(messageTable.clientMessageId, job.clientMessageId)))
      .returning({ chatId: messageTable.chatId });
    /*
     * Al bus también, no solo a los webhooks: el panel seguía enseñando el
     * reloj de «en cola» de un mensaje que ya no iba a salir, y quien lo
     * escribió lo daba por enviado. La conversación es la de la fila, no la que
     * se pidió: «51988777666» se guardó como su chat de verdad, con su dominio.
     */
    const chat = fila?.chatId ?? job.input.to;
    await this.#publicar({
      id: this.#newId(), event: "message.failed", orgId: job.orgId, lineId: job.lineId,
      timestamp: this.#now(),
      data: {
        clientMessageId: job.clientMessageId, reason, chatId: chat,
        key: { remoteJid: chat, fromMe: true },
      },
    });
  }

  /**
   * Publica un evento originado en la API, no en un driver.
   *
   * Archivar un chat o bloquear un contacto los decide una persona desde el
   * panel, no llegan por el socket. Pasan por el mismo camino de ingesta para
   * que un webhook los reciba igual que cualquier otro: si tomaran una vía
   * distinta, suscribirse a ellos no serviría de nada.
   */
  async publish(event: EventEnvelope["event"], lineId: string, data: unknown): Promise<void> {
    const line = await this.#line(lineId);
    await this.#ingest({
      id: this.#newId(), event, orgId: line.orgId, lineId,
      timestamp: this.#now(), data,
    });
  }

  // ------------------------------------------------------------------ ingesta

  /**
   * Camino único de ingesta: guardar, publicar en el bus y despachar webhooks.
   * Nunca se hace una petición de red aquí dentro.
   *
   * Un fallo no puede tumbar la conexión de la línea, pero tampoco puede
   * callarse: durante meses un `catch` vacío se tragó la quinta parte de las
   * fotos sin que nadie supiera por qué no aparecían.
   */
  async #ingest(entrada: EventEnvelope): Promise<void> {
    // Lo pone el propio motor detrás de cada mensaje, ya completo.
    if (entrada.event === "message.upsert") return;
    try {
      const e = await conReintentos(() => this.#aplicar(entrada));
      if (e) await this.#publicar(e);
    } catch (error) {
      console.error("no se pudo ingerir un evento", {
        lineId: entrada.lineId, event: entrada.event,
        id: (entrada.data as { key?: { id?: string } } | null)?.key?.id, err: motivoDe(error),
      });
    }
  }

  /**
   * Lleva un evento a la base y devuelve lo que hay que publicar, con el estado
   * en que queda. `null` si no ha cambiado nada: WhatsApp repite mucho, y lo
   * repetido no se cuenta. Se puede llamar dos veces con lo mismo.
   */
  async #aplicar(e: EventEnvelope): Promise<EventEnvelope | null> {
    // Quién es quién se aprende ANTES que nada: es la única vez que WhatsApp lo
    // dice, y de ello depende a qué conversación y a qué persona va lo demás.
    await this.#identidades.aprender(e.lineId, parejasDe(e));

    switch (e.event) {
      case "message.received":
      case "message.sent": return this.#mensaje(e);
      case "message.reaction": return this.#cambios.reaccion(e);
      case "poll.vote": return this.#cambios.voto(e);
      case "message.updated": return this.#cambios.edicion(e);
      case "message.deleted": return this.#cambios.retirada(e);
      case "message.receipt": return this.#acuses.recibir(e);
      case "chat.read": return this.#chats.leido(e);
      case "chat.updated": return this.#chats.cambio(e);
      // Lo que se publica de una llamada ya lleva en qué quedó y en qué chat.
      case "call.received": return registrarLlamada(this.#deps.db, this.#identidades, e);

      case "contact.updated": {
        const d = e.data as { address?: string; imgUrl?: string | null };
        const quien = d.address ? tryParseAddress(d.address) : null;
        if (!quien) return null;
        await this.#agenda.contacto(e.lineId, { ...d, address: quien.value });
        // «changed» es que la foto cambió: hay que volver a traerla, no viene.
        if (d.imgUrl !== undefined) await this.#medios.pedirFoto(e.lineId, e.orgId, quien.value, true);
        return e;
      }
      case "group.updated": {
        const d = e.data as { group?: string; subject?: string };
        if (d.group && d.subject) await this.#agenda.titulo(e.lineId, d.group, d.subject);
        return e;
      }
      case "group.participants": {
        const d = e.data as { group?: string; action?: string; participants?: readonly unknown[] };
        const signo = d.action === "add" ? 1 : d.action === "remove" ? -1 : 0;
        if (d.group) await this.#agenda.miembros(e.lineId, d.group, signo * (d.participants?.length ?? 0));
        return e;
      }

      /*
       * Una caída que nadie pidió llega SOLO como evento: Baileys emite
       * `session.disconnected` sin `session.status`. Sin apuntarlo aquí, la
       * línea seguía «conectada» en la base —y en el panel— mientras no
       * recibía nada.
       */
      case "session.disconnected": await this.#setStatus(e.lineId, "disconnected"); return e;
      case "session.logged_out":
        // Las credenciales murieron con el dispositivo. Guardadas, el arranque
        // (`resumeAll`) y el siguiente enlace las volvían a probar.
        await this.#credenciales.olvidar(e.lineId);
        await this.#setStatus(e.lineId, "logged-out");
        return e;
      case "session.status":
      case "session.connected": await this.#sesion(e); return e;
      default: return e;
    }
  }

  /**
   * Guarda un mensaje, entrante o escrito en el teléfono.
   *
   * Los del teléfono también: llegan como eco, y tirarlos dejaba el panel con
   * media conversación, sin lo que la propia persona había contestado desde el
   * móvil. Los que salen de aquí ya tienen su fila, y el eco la completa.
   */
  async #mensaje(e: EventEnvelope): Promise<EventEnvelope | null> {
    const guardado = await this.#mensajes.guardar(e, e.event === "message.sent");
    if (!guardado) return null;
    const { chat } = guardado;
    if (guardado.nuevo) {
      await this.#aparte(e, "pedir su fichero", () => this.#medios.pedirFichero(e, guardado));
      if (e.event === "message.received") await this.#deQuien(e, chat);
      await this.#aparte(e, "pedir la foto del chat",
        () => this.#medios.pedirFoto(e.lineId, e.orgId, chat.value, false));
    }
    return {
      ...e,
      data: {
        ...(e.data as object), chatId: chat.value, messageId: guardado.id,
        ...(guardado.sinLeer !== undefined ? { unreadCount: guardado.sinLeer } : {}),
      },
    };
  }

  /**
   * Guarda los mensajes del historial que faltan: lo que pasó mientras la línea
   * no estaba, o se perdió por el camino.
   *
   * Callados: no acaban de pasar, así que ni cuentan como pendientes ni los ven
   * las reglas ni los webhooks de mensajes. Se avisa una vez por conversación,
   * para quien la tenga delante.
   */
  async #rellenar(line: Linea, mensajes: readonly DatosDeMensaje[], pedidos: boolean): Promise<void> {
    const lineId = line.id;
    const faltan = await conReintentos(() => this.#mensajes.queFaltan(lineId, mensajes, pedidos));
    const sobre = (event: EventEnvelope["event"], data: unknown): EventEnvelope =>
      ({ id: this.#newId(), event, orgId: line.orgId, lineId, timestamp: this.#now(), data });
    const porChat = new Map<string, number>();
    for (const m of faltan) {
      const propio = m.key.fromMe ?? false;
      const e = sobre(propio ? "message.sent" : "message.received", m);
      try {
        await conReintentos(() => this.#identidades.aprender(lineId, parejasDe(e)));
        const guardado = await conReintentos(() => this.#mensajes.guardar(e, propio, true));
        if (!guardado?.nuevo) continue;
        await this.#aparte(e, "pedir su fichero", () => this.#medios.pedirFichero(e, guardado, true));
        porChat.set(guardado.chat.value, (porChat.get(guardado.chat.value) ?? 0) + 1);
      } catch (error) {
        // Uno que no se puede guardar no puede dejar fuera a los demás.
        console.warn("no se pudo rellenar un mensaje del historial", { lineId, id: m.key.id, err: motivoDe(error) });
      }
    }
    for (const [chatId, count] of porChat) await this.#publicar(sobre("history.synced", { chat: chatId, chatId, count }));
    if (porChat.size > 0) console.log(`historial: ${faltan.length} mensajes que faltaban en ${porChat.size} conversaciones`, { lineId });
  }

  /** Lo que acompaña a un mensaje ya guardado. Que falle no puede costar que se sepa de él. */
  async #aparte(e: EventEnvelope, que: string, tarea: () => Promise<void>): Promise<void> {
    await conReintentos(tarea).catch((error: unknown) => {
      console.warn(`de un mensaje no se pudo ${que}`, { lineId: e.lineId, err: motivoDe(error) });
    });
  }

  /** El nombre y la foto de quien escribe. */
  async #deQuien(e: EventEnvelope, chat: Address): Promise<void> {
    const d = e.data as DatosDeMensaje;
    await this.#aparte(e, "saber de quién es", async () => {
      await this.#agenda.autor(e.lineId, d, chat);
      const autor = chat.kind === "group" && d.key.participant ? tryParseAddress(d.key.participant) : null;
      if (autor) await this.#medios.pedirFoto(e.lineId, e.orgId, autor.value, false);
    });
    this.#agenda.tituloSiFalta(e.lineId, chat, async (grupo) => {
      const driver = this.driverFor((await this.#line(e.lineId)).channelKind);
      return (await driver.groupMetadata?.(e.lineId as LineId, grupo))?.subject ?? null;
    });
  }

  async #sesion(e: EventEnvelope): Promise<void> {
    const d = e.data as { state?: string; self?: string };
    if (d.state) await this.#setStatus(e.lineId, d.state);
    /*
     * Sin su dirección la línea no sabe qué número es, y el panel no puede decir
     * con qué cuenta está hablando. Un teléfono se corrige si es otro: quien
     * vuelve a enlazar la línea con otro número votaba y reaccionaba con el
     * nuevo mientras aquí seguía el viejo, y lo suyo salía como de un extraño.
     */
    const propia = d.self ? tryParseAddress(d.self) : null;
    if (propia) {
      await this.#deps.db.update(lineTable).set({ address: propia.value })
        .where(and(eq(lineTable.id, e.lineId), propia.kind === "pn"
          ? sql`${lineTable.address} IS DISTINCT FROM ${propia.value}` : isNull(lineTable.address)));
    }
    if (e.event !== "session.connected") return;
    /*
     * Al conectar se traen los nombres de los grupos: los que ya existían antes
     * del enlace no generan ningún anuncio, y uno silencioso se quedaría como
     * «Grupo sin nombre» para siempre. En segundo plano a propósito: nada de lo
     * que viene detrás depende de ello.
     */
    const enSegundoPlano = (que: string, tarea: Promise<unknown>): void => {
      void tarea.catch((error: unknown) => {
        console.warn(`no se pudieron traer ${que}`, { lineId: e.lineId, err: motivoDe(error) });
      });
    };
    enSegundoPlano("los grupos", this.sincronizarGrupos(e.lineId));
    enSegundoPlano("los canales", this.sincronizarCanales(e.lineId));
  }

  // ------------------------------------------------------------------ salida de eventos

  /**
   * Reparte un evento ya aplicado: al bus, a los webhooks y a los oyentes.
   *
   * Cada uno por su lado: antes un fallo del bus dejaba sin webhook y sin
   * reglas a ese mensaje.
   */
  async #publicar(aplicado: EventEnvelope): Promise<void> {
    const e = await this.#agenda.adornar(aplicado);
    await this.#alBus(e);
    await conReintentos(() => this.#deps.dispatcher.dispatch(e)).catch((error: unknown) => {
      console.error("no se pudo encolar un webhook", { lineId: e.lineId, event: e.event, err: motivoDe(error) });
    });
    const d = e.data as { chatId?: string; key?: { remoteJid?: string } } | null;
    this.#paraOyentes.encolar(`${e.lineId}|${d?.chatId ?? d?.key?.remoteJid ?? ""}`, async () => {
      for (const oyente of this.#oyentes) {
        try {
          await oyente(e);
        } catch (error) {
          // Un oyente roto no puede impedir que lleguen los siguientes eventos.
          console.error("un oyente falló con un evento",
            { lineId: e.lineId, event: e.event, err: motivoDe(error) });
        }
      }
    });
    if (e.event === "message.received" || e.event === "message.sent") {
      await this.#publicar({ ...e, id: this.#newId(), event: "message.upsert" });
    }
  }

  /**
   * Al bus, que es de donde beben las pantallas abiertas.
   *
   * Por ORGANIZACIÓN y no por línea: con Postgres, cada tema es otro `LISTEN`.
   * Y sin el nodo original del mensaje: pesa mucho más que lo demás, no lo usa
   * nadie ahí, y lleva dentro el secreto con que se abren sus votos.
   */
  async #alBus(e: EventEnvelope): Promise<void> {
    const { raw: _raw, ...data } = (e.data ?? {}) as Record<string, unknown>;
    try {
      await this.#deps.bus.publish(`org:${e.orgId}`, { ...e, data });
    } catch (error) {
      console.error("no se pudo publicar un evento en vivo",
        { lineId: e.lineId, event: e.event, err: motivoDe(error) });
    }
  }

  // ------------------------------------------------------------------ sincronizar

  /**
   * Trae los nombres de todos los grupos de una línea y los guarda.
   *
   * Es una sola llamada al transporte, no una por grupo: pedirlos de uno en
   * uno en una cuenta con muchos grupos es lo que hace que WhatsApp empiece a
   * limitar las peticiones.
   */
  async sincronizarGrupos(lineId: string): Promise<number> {
    const driver = this.driverFor((await this.#line(lineId)).channelKind);
    if (!driver.listGroups) return 0;
    return this.#agenda.grupos(lineId, await driver.listGroups(lineId as LineId));
  }

  /**
   * Pone nombre a los canales que no lo tienen.
   *
   * Un mensaje de canal no trae el nombre del canal, solo su dirección, así
   * que sin esto aparecen como `120363…@newsletter`. Se pregunta solo por los
   * que no tienen título: el nombre de un canal casi nunca cambia, y pedirlo
   * en cada conexión para todos es tráfico que WhatsApp no necesita ver.
   */
  async sincronizarCanales(lineId: string): Promise<number> {
    const driver = this.driverFor((await this.#line(lineId)).channelKind);
    if (!driver.newsletterMetadata) return 0;

    let nombrados = 0;
    for (const address of await this.#agenda.canalesSinNombre(lineId)) {
      const direccion = tryParseAddress(address);
      if (!direccion) continue;
      try {
        const meta = await driver.newsletterMetadata(lineId as LineId, direccion);
        if (!meta.name) continue;
        await this.#agenda.titulo(lineId, address, meta.name);
        nombrados++;
      } catch (e) {
        // Un canal borrado o al que ya no se sigue no responde: se queda con
        // su dirección y se sigue con los demás. Pero se DICE: tragárselo en
        // silencio dejó un canal sin nombre sin ninguna pista de por qué.
        console.warn(`no se pudo leer el canal ${address}: ${motivoDe(e)}`);
      }
    }
    return nombrados;
  }

  /**
   * Vuelve a pedir la agenda y encola las fotos que falten.
   *
   * Es lo que pone al día una línea enlazada antes: los nombres de agenda
   * llegan por la sincronización de estado, que no se repite sola, y las fotos
   * solo se piden cuando llega un mensaje.
   */
  async sincronizarContactos(lineId: string): Promise<{ fotos: number }> {
    const line = await this.#line(lineId);
    await this.driverFor(line.channelKind).resyncContacts?.(lineId as LineId);
    const chats = await this.#deps.db
      .select({ address: chatTable.address })
      .from(chatTable)
      .where(and(eq(chatTable.lineId, lineId), isNull(chatTable.avatarKey)));
    for (const c of chats) await this.#medios.pedirFoto(lineId, line.orgId, c.address, true);
    return { fotos: chats.length };
  }

  /** Vuelve a pedir el fichero de un mensaje. `false` si no había nada que pedir. */
  async reintentarMedio(lineId: string, messageId: string): Promise<boolean> {
    return this.#medios.reintentar(lineId, (await this.#line(lineId)).orgId, messageId);
  }

  /** Lee otra vez lo que se guardó como «no compatible». Una vez por versión del lector. */
  async releerIncompatibles(): Promise<{ leidos: number; ocultos: number }> {
    return releerIncompatibles({
      db: this.#deps.db, kv: this.#deps.kv, identidades: this.#identidades, mensajes: this.#mensajes,
      aplicar: async ({ event, data }, lineId) => { await this.publish(event, lineId, data); },
      pedirFichero: (lineId, messageId) => this.reintentarMedio(lineId, messageId),
    });
  }

  /** El teléfono detrás de un LID, o `null` si no lo sabemos. `null` no es "no tiene". */
  async phoneForLid(lineId: string, lid: Address): Promise<Address | null> {
    const phone = lid.kind === "lid" ? await this.#identidades.gemela(lineId, lid.value) : null;
    return phone ? tryParseAddress(phone) : null;
  }

  /** El LID de un teléfono, si alguna vez lo hemos visto. */
  async lidForPhone(lineId: string, phone: Address): Promise<Address | null> {
    const lid = phone.kind === "pn" ? await this.#identidades.gemela(lineId, phone.value) : null;
    return lid ? tryParseAddress(lid) : null;
  }

  async stop(): Promise<void> {
    await this.#medios.parar();
    await this.#outboundWorker?.stop();
    // Antes de que se cierre la base: lo pendiente de cada driver va a ella.
    await Promise.all([...this.#drivers.values()].map((d) =>
      d.flush?.().catch((err: unknown) => {
        console.error(`no se pudo vaciar el driver "${d.descriptor.kind}" al apagar`, err);
      })));
    for (const off of this.#unsubscribes) off();
    this.#unsubscribes.length = 0;
    await this.#acuses.vaciar();
    await Promise.race([
      this.#paraOyentes.vacia(),
      new Promise<void>((r) => { setTimeout(r, ESPERA_OYENTES_MS).unref(); }),
    ]);
  }
}

// ---------------------------------------------------------------- utilidades

/** La orden de un envío sin a quién va ni los bytes, que ya están en el almacén. */
function ordenGuardable(
  { to: _to, clientMessageId: _id, ...input }: SendMessageInput, campo: string, storageKey: string | undefined,
): Partial<SendMessageInput> {
  return storageKey ? { ...input, [campo]: { storageKey } } : input;
}

/** Las parejas LID ↔ teléfono que un evento deja ver, esté donde esté. */
function parejasDe(e: EventEnvelope) {
  const d = (e.data ?? {}) as {
    key?: { remoteJid?: string; remoteJidAlt?: string; participant?: string; participantAlt?: string };
    reactor?: string; reactorAlt?: string; voter?: string; voterAlt?: string;
    by?: { address?: string; alt?: string };
    address?: string; lid?: string; phone?: string;
  };
  return [
    parejaDe(d.key?.remoteJid, d.key?.remoteJidAlt),
    parejaDe(d.key?.participant, d.key?.participantAlt),
    parejaDe(d.reactor, d.reactorAlt),
    parejaDe(d.voter, d.voterAlt),
    parejaDe(d.by?.address, d.by?.alt),
    // Y de la agenda: es la única ocasión en que se aprenden las de quien no
    // te ha escrito nunca.
    ...(e.event === "contact.updated" ? [parejaDe(d.lid ?? d.address, d.phone ?? d.address)] : []),
  ];
}
