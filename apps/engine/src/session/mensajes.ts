import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { encuestaDe, type StoredMessageRef } from "@omni/channels";
import { parseAddress, tryParseAddress, type Address, type EventEnvelope, type MessageKind } from "@omni/shared";
import { chatTable, messageTable, pollTable, type Database } from "@omni/db";
import type { Identidades } from "./identidades.js";
import { conReintentos } from "./reintentos.js";

/** La clave de un mensaje, como la da un driver. */
export interface Clave {
  readonly id: string;
  readonly remoteJid?: string;
  readonly fromMe?: boolean;
  readonly participant?: string;
}

/** Lo que trae un `message.received` o un `message.sent`. */
export interface DatosDeMensaje {
  readonly key: Clave & { readonly remoteJid: string; readonly remoteJidAlt?: string; readonly participantAlt?: string };
  readonly kind?: MessageKind;
  readonly text?: string | null;
  readonly timestamp?: number;
  readonly pushName?: string | null;
  /** El que pusimos nosotros, si salió de aquí. */
  readonly clientMessageId?: string;
  readonly replyTo?: { readonly id: string };
  readonly mentions?: readonly string[];
  /** Hasta dónde había llegado ya, si es nuestro y lo escribimos en el teléfono. */
  readonly state?: string;
  readonly raw?: unknown;
}

export interface MensajeGuardado {
  /** El identificador de Omni. */
  readonly id: string;
  /** La conversación donde quedó, que puede no ser la dirección por la que vino. */
  readonly chat: Address;
  /** `false` si es el eco de algo que mandamos desde aquí: su fila ya estaba. */
  readonly nuevo: boolean;
  /** Cuántos quedan sin leer en esa conversación. Solo si es nuevo. */
  readonly sinLeer?: number;
}

/** Un mensaje guardado, para aplicarle un cambio. */
export interface Original {
  readonly id: string;
  readonly chatId: string;
  readonly fromMe: boolean;
  readonly senderAddress: string;
  readonly deletedAt: Date | null;
}

/** Una dirección sin el dispositivo, que es como se guardan. */
export const sinDispositivo = (a: string): string => tryParseAddress(a)?.value ?? a;

/**
 * Un JSON que Postgres acepte.
 *
 * El carácter nulo es JSON válido y `jsonb` lo rechaza. Lo puede escribir
 * cualquiera, y un mensaje que lo llevara no se guardaba.
 */
export function aJson(valor: unknown): string {
  const json = JSON.stringify(valor);
  if (!json.includes("\\u0000")) return json;
  return JSON.stringify(valor, (_clave, v: unknown) => (typeof v === "string" ? sinNulos(v) : v));
}
export const sinNulos = (t: string): string => t.replaceAll("\0", "");

/** No son mensajes, aunque algún transporte los entregue como tales. */
const NO_ES_MENSAJE: ReadonlySet<string> = new Set(["reaction", "system"]);

/** La tabla de mensajes: guardar lo que llega y encontrar lo guardado. */
export class Mensajes {
  readonly #db: Database;
  readonly #identidades: Identidades;

  constructor(db: Database, identidades: Identidades) {
    this.#db = db;
    this.#identidades = identidades;
  }

  /**
   * Guarda un mensaje. `null` si ya estaba: no hay nada que contar.
   *
   * WhatsApp vuelve a entregar lo pendiente al reconectar, a veces con otra
   * hora, y la clave de la tabla lleva la hora: se guardaba dos veces y
   * sumaba dos pendientes. Se busca por su identificador antes de meterlo.
   *
   * `viejo` es que viene del historial: los pendientes se quedan como están.
   */
  async guardar(e: EventEnvelope, propio: boolean, viejo = false): Promise<MensajeGuardado | null> {
    const d = e.data as DatosDeMensaje;
    const kind = d.kind ?? "text";
    if (NO_ES_MENSAJE.has(kind)) return null;

    // Quién lo escribió sigue siendo la dirección real; dónde se guarda, la
    // conversación que ya hubiera con esa persona.
    const direccion = parseAddress(d.key.remoteJid);
    const chat = await this.#identidades.conversacion(e.lineId, direccion);
    const chats = await this.#identidades.ambas(e.lineId, direccion.value);
    const raw = aJson(e.data);

    if (propio) {
      const mio = await this.#eco(e.lineId, d, chats, raw);
      if (mio) {
        if (kind === "poll") await conReintentos(() => this.registrarEncuesta(e.lineId, d.key.id));
        return { id: mio.id, chat: parseAddress(mio.chatId), nuevo: false };
      }
    }

    const id = `m-${e.lineId}-${d.key.id}`;
    const cuando = new Date(d.timestamp && d.timestamp > 0 ? d.timestamp : e.timestamp).toISOString();
    // Un aviso —«fijó un mensaje»— se enseña y no se cuenta como pendiente.
    const suma = propio || viejo || kind === "notice" ? 0 : 1;

    /*
     * El mensaje y su conversación, en una sola sentencia: o están los dos o
     * ninguno, y cuesta una escritura al disco en vez de dos.
     */
    const [fila] = await this.#db.execute<{ id: string | null; sin_leer: number | null }>(sql`
      WITH nuevo AS (
        INSERT INTO ${messageTable} (id, "timestamp", line_id, chat_id, provider_message_id,
          sender_address, from_me, kind, body, raw, state, reply_to_id, mentions)
        SELECT ${id}, ${cuando}::timestamptz, ${e.lineId}, ${chat.value}, ${d.key.id},
          ${d.key.participant ?? d.key.remoteJid}, ${propio}::boolean, ${kind},
          ${d.text == null ? null : sinNulos(d.text)}, ${raw}::jsonb,
          -- Lo escrito desde el teléfono ya salió: nace enviado, no en cola.
          ${propio ? d.state ?? "sent" : "delivered"},
          -- La copia del citado viaja en el nodo original: la cita se puede
          -- enseñar aunque ese mensaje no esté aquí.
          ${d.replyTo?.id ?? null}, ${d.mentions?.length ? JSON.stringify(d.mentions) : null}::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM ${messageTable} m
          WHERE m.line_id = ${e.lineId} AND m.provider_message_id = ${d.key.id}
            AND m.chat_id = ANY(${sql.param(chats)}::text[]))
        ON CONFLICT DO NOTHING
        RETURNING id
      ), en_chat AS (
        INSERT INTO ${chatTable} (id, line_id, address, kind, last_message_at, unread_count)
        SELECT ${`c-${e.lineId}-${chat.value}`}, ${e.lineId}, ${chat.value}, ${chat.kind},
          ${cuando}::timestamptz, ${suma}::integer
        FROM nuevo
        ON CONFLICT (line_id, address) DO UPDATE SET
          -- La más reciente, no la última en llegar: lo pendiente de una
          -- reconexión llega tarde y con su hora de verdad.
          last_message_at = GREATEST(${chatTable.lastMessageAt}, excluded.last_message_at),
          -- Escribir desde el teléfono es haber leído esa conversación.
          unread_count = CASE WHEN ${propio && !viejo}::boolean THEN 0
                              ELSE ${chatTable.unreadCount} + ${suma}::integer END
        RETURNING unread_count
      )
      SELECT (SELECT id FROM nuevo) AS id, (SELECT unread_count FROM en_chat) AS sin_leer`);
    if (!fila?.id) return null;

    if (kind === "poll") await conReintentos(() => this.registrarEncuesta(e.lineId, d.key.id));
    return { id, chat, nuevo: true, sinLeer: fila.sin_leer ?? 0 };
  }

  /**
   * El eco de lo que mandamos desde aquí: su fila existe desde que se encoló.
   *
   * Trae dos cosas que al encolar no había: el identificador de la red y el
   * mensaje tal cual salió, con su secreto y las claves del fichero. Sin él no
   * se puede reenviar, ni citar, ni abrir los votos de una encuesta nuestra.
   */
  async #eco(
    lineId: string, d: DatosDeMensaje, chats: readonly string[], raw: string,
  ): Promise<{ id: string; chatId: string } | null> {
    const [fila] = await this.#db.update(messageTable)
      .set({
        providerMessageId: sql`COALESCE(${messageTable.providerMessageId}, ${d.key.id})`,
        raw: sql`COALESCE(${messageTable.raw}, ${raw}::jsonb)`,
      })
      .where(and(
        eq(messageTable.lineId, lineId), eq(messageTable.fromMe, true),
        d.clientMessageId
          ? eq(messageTable.clientMessageId, d.clientMessageId)
          : and(eq(messageTable.providerMessageId, d.key.id), inArray(messageTable.chatId, [...chats])),
        // Ya completa: es una repetición, y no hay que reescribirla ni contarla.
        sql`(${messageTable.providerMessageId} IS NULL OR ${messageTable.raw} IS NULL)`,
      ))
      .returning({ id: messageTable.id, chatId: messageTable.chatId });
    return fila ?? null;
  }

  /**
   * Una encuesta deja además su propia fila, de donde cuelgan los votos. La
   * pregunta y las opciones están en el nodo original, no en el texto.
   */
  async registrarEncuesta(lineId: string, providerMessageId: string): Promise<void> {
    const [m] = await this.#db
      .select({
        chatId: messageTable.chatId, autor: messageTable.senderAddress,
        cuando: messageTable.timestamp, raw: messageTable.raw,
      })
      .from(messageTable)
      .where(and(eq(messageTable.lineId, lineId), eq(messageTable.providerMessageId, providerMessageId),
        eq(messageTable.kind, "poll")))
      .limit(1);
    const encuesta = encuestaDe((m?.raw as { raw?: { message?: unknown } } | null)?.raw ?? {});
    if (!m || !encuesta) return;
    await this.#db.insert(pollTable).values({
      id: `p-${lineId}-${providerMessageId}`,
      lineId, providerMessageId, chatId: m.chatId,
      question: encuesta.question, options: encuesta.options, optionHashes: encuesta.huellas,
      allowMultiple: encuesta.multiple, anonymous: encuesta.anonima, closesAt: encuesta.cierra,
      createdBy: m.autor, at: m.cuando,
    }).onConflictDoNothing();
  }

  /**
   * De unos mensajes del historial, los que no están, por orden.
   *
   * Desde que la línea está aquí, salvo que se hayan pedido: enlazar un número
   * no es traerse años de conversaciones. Se miran por su identificador en toda
   * la línea y no en su chat, que en el historial puede venir por la otra
   * dirección de esa persona.
   */
  async queFaltan(lineId: string, mensajes: readonly DatosDeMensaje[], pedidos: boolean): Promise<DatosDeMensaje[]> {
    let desde = 0;
    if (!pedidos) {
      const [primero] = await this.#db.select({ t: messageTable.timestamp }).from(messageTable)
        .where(eq(messageTable.lineId, lineId)).orderBy(messageTable.timestamp).limit(1);
      if (!primero) return [];
      desde = primero.t.getTime();
    }
    const porId = new Map(mensajes.filter((m) => (m.timestamp ?? 0) > 0 && m.timestamp! >= desde).map((m) => [m.key.id, m]));
    const ids = [...porId.keys()];
    for (let i = 0; i < ids.length; i += 500) {
      const estan = await this.#db.select({ id: messageTable.providerMessageId }).from(messageTable)
        .where(and(eq(messageTable.lineId, lineId), inArray(messageTable.providerMessageId, ids.slice(i, i + 500))));
      for (const { id } of estan) porId.delete(id!);
    }
    return [...porId.values()].sort((a, b) => a.timestamp! - b.timestamp!);
  }

  /** El mensaje al que apunta una clave, en su conversación. */
  async original(lineId: string, key: Clave): Promise<Original | null> {
    const chats = key.remoteJid
      ? await this.#identidades.ambas(lineId, sinDispositivo(key.remoteJid)) : null;
    const [fila] = await this.#db
      .select({
        id: messageTable.id, chatId: messageTable.chatId,
        fromMe: messageTable.fromMe, senderAddress: messageTable.senderAddress, deletedAt: messageTable.deletedAt,
      })
      .from(messageTable)
      .where(and(
        eq(messageTable.lineId, lineId), eq(messageTable.providerMessageId, key.id),
        ...(chats ? [inArray(messageTable.chatId, chats)] : []),
      ))
      .limit(1);
    return fila ?? null;
  }

  /**
   * El nodo original de un mensaje, para el driver que lo pide.
   *
   * Solo si está en ESA conversación y es de quien dice la clave. Quien pide
   * que se le reenvíe algo lo hace con un identificador, y lo puede inventar.
   */
  async crudo(lineId: string, ref: StoredMessageRef): Promise<unknown | null> {
    const [fila] = await this.#db.select({ raw: messageTable.raw }).from(messageTable)
      .where(and(
        eq(messageTable.lineId, lineId), eq(messageTable.providerMessageId, ref.id),
        inArray(messageTable.chatId, await this.#identidades.ambas(lineId, sinDispositivo(ref.chat))),
        isNull(messageTable.deletedAt),
        ...(ref.fromMe === undefined ? [] : [eq(messageTable.fromMe, ref.fromMe)]),
      ))
      .limit(1);
    return fila?.raw ?? null;
  }
}
