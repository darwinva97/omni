import { and, eq } from "drizzle-orm";
import type { ChannelDriver } from "@omni/channels";
import type { JobQueue, Subscription } from "@omni/platform";
import { mediaKey, type Storage } from "@omni/storage";
import { MapaAcotado, OmniError, parseAddress, type EventEnvelope, type LineId } from "@omni/shared";
import { chatTable, contactTable, messageTable, type Database } from "@omni/db";
import type { DatosDeMensaje, MensajeGuardado } from "./mensajes.js";

/**
 * Los medios entrantes se descargan en su propia cola.
 *
 * WhatsApp no manda el fichero: manda una referencia cifrada que solo el
 * cliente enlazado resuelve y que CADUCA. Hacerlo dentro de la ingesta ataría
 * la llegada del mensaje a la descarga de un adjunto de veinte megas; hacerlo
 * en una cola deja el mensaje disponible al instante, reintenta si falla y
 * manda a la cola muerta lo que no se pueda, donde se ve.
 */
export const INBOUND_MEDIA_QUEUE = "inbound-media";

/**
 * Los del historial, aparte.
 *
 * Al volver a enlazar una línea llegan por miles, y muchos WhatsApp ya no los
 * tiene: el teléfono los tiene que subir otra vez, si está encendido. En la
 * misma cola, la foto que alguien acaba de mandar esperaba detrás de todos.
 */
export const HISTORY_MEDIA_QUEUE = "history-media";

/**
 * Las fotos de perfil se traen en su propia cola.
 *
 * La URL que da WhatsApp caduca en horas, así que hay que DESCARGARLA, y eso
 * es una petición de red por conversación. Aparte, además, porque fallar al
 * traer una foto no debe reintentarse con la misma insistencia que un fichero.
 */
export const AVATAR_QUEUE = "avatars";

export interface AvatarJob {
  readonly lineId: string;
  readonly orgId: string;
  readonly address: string;
}

export interface InboundMediaJob {
  readonly lineId: string;
  readonly orgId: string;
  /** El identificador de Omni. El nodo original se lee de su fila. */
  readonly messageId: string;
  readonly providerMessageId: string;
  /** Las veces que se ha dejado para luego porque la línea no estaba conectada. */
  readonly esperas?: number;
}

/** Los tipos de mensaje que llevan fichero detrás. */
const CON_FICHERO: ReadonlySet<string> = new Set(["image", "video", "audio", "document", "sticker"]);

/** Una foto de perfil cambia cada mucho: no se vuelve a mirar hasta pasada una semana. */
const FOTO_VALE_MS = 7 * 24 * 3600 * 1000;

/** Lo del historial no corre prisa, y su teléfono puede estar apagado un rato. */
const REINTENTOS = {
  [INBOUND_MEDIA_QUEUE]: { maxAttempts: 4, backoffMs: 5000 },
  [HISTORY_MEDIA_QUEUE]: { maxAttempts: 8, backoffMs: 60_000 },
} as const;
type ColaDeFicheros = keyof typeof REINTENTOS;

/** Cuántas veces se espera a que la línea vuelva antes de contarlo como fallo: unos cuatro días. */
const ESPERAS_MAX = 100;

/** Cuánto vale una URL firmada que sale en un evento. */
const URL_VALE_S = 3600;

export interface MediosDeps {
  readonly db: Database;
  readonly queue: JobQueue;
  readonly storage: Storage;
  readonly fetchImpl?: typeof fetch;
  readonly driverDe: (lineId: string) => Promise<ChannelDriver>;
  readonly publicar: (event: EventEnvelope["event"], lineId: string, data: unknown) => Promise<void>;
  /** Cambió la foto de alguien: lo que se recuerde de ella ya no vale. */
  readonly alCambiarFoto: (lineId: string, address: string) => Promise<void>;
}

/** Los ficheros que llegan y las fotos de perfil. */
export class Medios {
  readonly #deps: MediosDeps;
  readonly #trabajadores: Subscription[] = [];
  /** `línea|dirección` → hasta cuándo no hace falta mirar si le falta la foto. */
  readonly #fotosVistas = new MapaAcotado<string, number>(20_000);

  constructor(deps: MediosDeps) { this.#deps = deps; }

  arrancar(concurrency: number): void {
    const { queue, db } = this.#deps;
    const ficheros = (cola: ColaDeFicheros, simultaneos: number): Subscription =>
      queue.process<InboundMediaJob>(cola, (job) => this.#descargarFichero(job, cola), {
        concurrency: simultaneos,
        onDead: async (payload, _ctx, error) => {
          const { lineId, messageId } = payload as InboundMediaJob;
          // El mensaje se queda sin fichero, pero con el motivo escrito: un
          // adjunto que no llega y no deja rastro es imposible de diagnosticar.
          const mediaError = `no se pudo traer el medio: ${error.message}`;
          const [m] = await db.update(messageTable).set({ failureReason: mediaError })
            .where(and(eq(messageTable.lineId, lineId), eq(messageTable.id, messageId)))
            .returning({ id: messageTable.providerMessageId, chatId: messageTable.chatId, fromMe: messageTable.fromMe });
          if (!m) return;
          await this.#deps.publicar("message.updated", lineId, {
            key: { id: m.id, remoteJid: m.chatId, fromMe: m.fromMe }, chatId: m.chatId, messageId, mediaError,
          });
        },
      });
    this.#trabajadores.push(
      // Poca concurrencia: son fotos, y traerlas no debe competir con enviar.
      queue.process<AvatarJob>(AVATAR_QUEUE, (job) => this.#descargarFoto(job), { concurrency: 2 }),
      // Menos que el envío: son ficheros, y saturar la red de la línea
      // perjudica a los mensajes.
      ficheros(INBOUND_MEDIA_QUEUE, Math.max(1, Math.floor(concurrency / 2))),
      ficheros(HISTORY_MEDIA_QUEUE, 2),
    );
  }

  async parar(): Promise<void> {
    await Promise.all(this.#trabajadores.splice(0).map((t) => t.stop()));
  }

  // ───────────────────────────────────────────────────────────────── ficheros

  /**
   * Encola la descarga del fichero de un mensaje, si lo lleva.
   *
   * Después de guardar la fila: al revés, el trabajador podría llegar a un
   * mensaje que aún no existe y la descarga se perdería sin dejar rastro. En la
   * cola va su identificador y no el nodo entero, que ya está en la fila.
   */
  async pedirFichero(e: EventEnvelope, m: MensajeGuardado, delHistorial = false): Promise<void> {
    const d = e.data as DatosDeMensaje;
    if (!m.nuevo || !CON_FICHERO.has(d.kind ?? "text")) return;
    await this.#encolarFichero({
      lineId: e.lineId, orgId: e.orgId, messageId: m.id, providerMessageId: d.key.id,
    }, "", delHistorial ? HISTORY_MEDIA_QUEUE : INBOUND_MEDIA_QUEUE);
  }

  async #encolarFichero(
    job: InboundMediaJob, intento: string, cola: ColaDeFicheros = INBOUND_MEDIA_QUEUE, enMs = 0,
  ): Promise<void> {
    await this.#deps.queue.enqueue<InboundMediaJob>(cola, job, {
      idempotencyKey: `media:${job.lineId}:${job.providerMessageId}${intento}`,
      ...REINTENTOS[cola], ...(enMs > 0 ? { runAt: Date.now() + enMs } : {}),
    });
  }

  /**
   * Vuelve a intentar bajar el fichero de un mensaje que se quedó sin él.
   *
   * El nodo original está guardado, así que basta con volver a encolarlo. Con
   * otra clave de idempotencia que el intento original: con la misma, la cola
   * lo daría por hecho. Devuelve `false` si no hay nada que reintentar.
   */
  async reintentar(lineId: string, orgId: string, messageId: string): Promise<boolean> {
    const suyo = and(eq(messageTable.lineId, lineId), eq(messageTable.id, messageId));
    const [fila] = await this.#deps.db
      .select({
        providerMessageId: messageTable.providerMessageId, kind: messageTable.kind,
        mediaKey: messageTable.mediaKey, raw: messageTable.raw,
      })
      .from(messageTable).where(suyo).limit(1);
    if (!fila) throw new OmniError("not_found", `el mensaje "${messageId}" no existe en esta línea`);
    if (fila.mediaKey || !CON_FICHERO.has(fila.kind) || !fila.providerMessageId || !fila.raw) return false;

    await this.#deps.db.update(messageTable).set({ failureReason: null }).where(suyo);
    await this.#encolarFichero(
      { lineId, orgId, messageId, providerMessageId: fila.providerMessageId }, `:reintento:${Date.now()}`);
    return true;
  }

  async #descargarFichero(job: InboundMediaJob, cola: ColaDeFicheros): Promise<void> {
    const driver = await this.#deps.driverDe(job.lineId);
    // El transporte no sabe traer medios. No es un fallo del trabajo: no tiene
    // sentido reintentarlo cuatro veces ni mandarlo a la cola muerta.
    if (!driver.downloadMedia) return;

    /*
     * Sin conexión no es que falle: es pronto. Al reiniciar, la cola arranca
     * antes que las líneas, y cada reinicio gastaba un intento de todos los
     * pendientes; con la línea caída un minuto, se agotaban.
     */
    const esperas = job.esperas ?? 0;
    if (esperas < ESPERAS_MAX && driver.status(job.lineId as LineId).state !== "connected") {
      await this.#encolarFichero({ ...job, esperas: esperas + 1 }, `:espera:${esperas + 1}`, cola,
        Math.min(15_000 * 2 ** Math.min(esperas, 10), 3600_000));
      return;
    }

    const suyo = and(eq(messageTable.lineId, job.lineId), eq(messageTable.id, job.messageId));
    const [m] = await this.#deps.db
      .select({ raw: messageTable.raw, chatId: messageTable.chatId, fromMe: messageTable.fromMe })
      .from(messageTable).where(suyo).limit(1);
    // Vaciaron la conversación mientras esperaba su turno.
    if (!m) return;
    const medio = await driver.downloadMedia(job.lineId as LineId, m.raw);
    if (!medio) return;

    const { storage } = this.#deps;
    const dueno = { orgId: job.orgId, lineId: job.lineId };
    const nombre = medio.fileName ? { fileName: medio.fileName } : {};
    const guardado = await storage.put(
      mediaKey({ ...dueno, messageId: job.providerMessageId, ...nombre }), medio.bytes,
      { mimeType: medio.mimeType, ...nombre });

    /*
     * El sonido de un sticker con audio es un segundo fichero. Se guarda al
     * lado del sticker y se apunta en `media_meta`, que es justo para lo que
     * acompaña al fichero principal.
     */
    const audio = medio.audio && {
      key: (await storage.put(
        mediaKey({ ...dueno, messageId: `${job.providerMessageId}-audio` }), medio.audio.bytes,
        { mimeType: medio.audio.mimeType })).key,
      mimeType: medio.audio.mimeType, size: medio.audio.bytes.byteLength,
      ...(medio.audio.seconds ? { seconds: medio.audio.seconds } : {}),
    };

    await this.#deps.db.update(messageTable).set({
      mediaKey: guardado.key, mediaMime: medio.mimeType, mediaSize: guardado.size,
      mediaFileName: medio.fileName ?? null, failureReason: null,
      ...(audio ? { mediaMeta: { audio } } : {}),
    }).where(suyo);

    /*
     * Se avisa de que el fichero ya está: el mensaje llegó antes que su imagen,
     * y quien esté mirando la conversación pintó un hueco que si no se quedaría
     * hasta recargar.
     */
    await this.#deps.publicar("message.updated", job.lineId, {
      key: { id: job.providerMessageId, remoteJid: m.chatId, fromMe: m.fromMe },
      chatId: m.chatId, messageId: job.messageId,
      media: {
        url: await storage.signedUrl(guardado.key, URL_VALE_S),
        mimeType: medio.mimeType, fileName: medio.fileName ?? null, size: guardado.size,
        ...(audio ? { audio: {
          url: await storage.signedUrl(audio.key, URL_VALE_S),
          mimeType: audio.mimeType, seconds: audio.seconds ?? null,
        } } : {}),
      },
    });
  }

  // ───────────────────────────────────────────────────────────────── las fotos

  /**
   * Pide traer la foto de alguien, si toca.
   *
   * Sin `forzar`, solo si no la tiene o es de hace más de una semana. Eso se
   * mira en la base una vez por persona y no en cada mensaje suyo.
   */
  async pedirFoto(lineId: string, orgId: string, address: string, forzar: boolean): Promise<void> {
    const clave = `${lineId}|${address}`;
    if (!forzar) {
      if ((this.#fotosVistas.get(clave) ?? 0) > Date.now()) return;
      const { db } = this.#deps;
      /*
       * Sin conversación propia, la foto va al contacto: es el caso de casi
       * todos los que escriben en un grupo. Sin fila de contacto tampoco se
       * pide: alguien de quien no sabemos nada no merece una consulta.
       */
      const fila = (await db.select({ syncedAt: chatTable.avatarSyncedAt }).from(chatTable)
        .where(and(eq(chatTable.lineId, lineId), eq(chatTable.address, address))).limit(1))[0]
        ?? (await db.select({ syncedAt: contactTable.avatarSyncedAt }).from(contactTable)
          .where(and(eq(contactTable.lineId, lineId), eq(contactTable.address, address))).limit(1))[0];
      if (!fila) return;
      const vale = (fila.syncedAt?.getTime() ?? 0) + FOTO_VALE_MS;
      this.#fotosVistas.set(clave, Math.max(vale, Date.now() + 60_000));
      if (vale > Date.now()) return;
    }
    await this.#deps.queue.enqueue<AvatarJob>(AVATAR_QUEUE, { lineId, orgId, address }, {
      partitionKey: `line:${lineId}`,
      // Una sola petición viva por conversación: sin esto, una ráfaga de diez
      // mensajes encolaría diez descargas de la misma foto.
      idempotencyKey: `avatar:${lineId}:${address}`,
      maxAttempts: 2, backoffMs: 30_000,
    });
  }

  async #descargarFoto({ lineId, orgId, address }: AvatarJob): Promise<void> {
    const driver = await this.#deps.driverDe(lineId);
    const url = await driver.profilePictureUrl?.(lineId as LineId, parseAddress(address));
    const res = url ? await (this.#deps.fetchImpl ?? fetch)(url) : null;
    const bytes = res?.ok ? new Uint8Array(await res.arrayBuffer()) : null;
    const guardada = bytes?.byteLength
      ? await this.#deps.storage.put(
        mediaKey({ orgId, lineId, messageId: `avatar-${address}`, fileName: "avatar.jpg" }), bytes,
        { mimeType: res!.headers.get("content-type")?.split(";")[0] ?? "image/jpeg" })
      : null;

    /*
     * El intento se apunta aunque no haya foto: así una cuenta sin ella no se
     * vuelve a pedir en una semana. Y en los dos sitios, la conversación y el
     * contacto: quien tiene chat propio y además escribe en un grupo tiene que
     * salir con la misma en los dos.
     */
    const cambio = { avatarSyncedAt: new Date(), ...(guardada ? { avatarKey: guardada.key } : {}) };
    await this.#deps.db.update(chatTable).set(cambio)
      .where(and(eq(chatTable.lineId, lineId), eq(chatTable.address, address)));
    await this.#deps.db.update(contactTable).set(cambio)
      .where(and(eq(contactTable.lineId, lineId), eq(contactTable.address, address)));
    if (guardada) await this.#deps.alCambiarFoto(lineId, address);
  }
}
