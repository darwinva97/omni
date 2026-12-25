import { and, eq, sql, type SQL } from "drizzle-orm";
import { tryParseAddress, type EventEnvelope } from "@omni/shared";
import { chatTable, messageTable, type Database } from "@omni/db";
import type { Identidades } from "./identidades.js";

/**
 * Lo que se hace con una conversación en el teléfono, reflejado aquí: leerla,
 * silenciarla, archivarla, fijarla.
 *
 * Cada función devuelve el evento a publicar, o `null` si todo estaba ya así.
 * WhatsApp repite estos avisos al reconectar, y volver a escribir y anunciar lo
 * mismo era trabajo para toda la cadena sin que cambiara nada.
 */
export class Chats {
  readonly #db: Database;
  readonly #identidades: Identidades;

  constructor(db: Database, identidades: Identidades) {
    this.#db = db;
    this.#identidades = identidades;
  }

  async #direccion(lineId: string, chat: string | undefined): Promise<string | null> {
    const direccion = chat ? tryParseAddress(chat) : null;
    return direccion ? (await this.#identidades.conversacion(lineId, direccion)).value : null;
  }

  /**
   * Unos mensajes leídos en otro dispositivo de esta cuenta.
   *
   * Leer uno es haber leído los anteriores, así que quedan los que llegaron
   * después del más nuevo. Los nuestros no cuentan: en un grupo, WhatsApp manda
   * el mismo aviso cuando el teléfono recibe algo que mandamos desde aquí, y
   * eso no es haber leído la conversación.
   */
  async leido(e: EventEnvelope): Promise<EventEnvelope | null> {
    const d = e.data as { chat?: string; messageIds?: readonly string[] };
    const chat = await this.#direccion(e.lineId, d.chat);
    if (!chat || !d.messageIds?.length) return null;
    const [fila] = await this.#db.execute<{ quedan: number }>(sql`
      WITH corte AS (
        SELECT max("timestamp") AS hasta FROM ${messageTable}
        WHERE line_id = ${e.lineId} AND chat_id = ${chat} AND NOT from_me
          AND provider_message_id = ANY(${sql.param([...d.messageIds])}::text[])
      ), quedan AS (
        SELECT count(*)::int AS n FROM ${messageTable} m, corte
        WHERE m.line_id = ${e.lineId} AND m.chat_id = ${chat} AND NOT m.from_me
          AND m.kind <> 'notice' AND m."timestamp" > corte.hasta
      )
      UPDATE ${chatTable} SET unread_count = quedan.n
      FROM corte, quedan
      WHERE chat.line_id = ${e.lineId} AND chat.address = ${chat}
        AND corte.hasta IS NOT NULL AND chat.unread_count > quedan.n
      RETURNING chat.unread_count AS quedan`);
    return fila ? { ...e, data: { ...d, chatId: chat, unreadCount: fila.quedan } } : null;
  }

  /**
   * Un cambio en la conversación. Solo lo que VIENE en el evento: trae los
   * campos tocados, y escribir los ausentes como nulos borraría lo que hay.
   */
  async cambio(e: EventEnvelope): Promise<EventEnvelope | null> {
    const { countedAt, ...d } = e.data as {
      chat?: string; archived?: boolean; pinned?: boolean; mutedUntil?: number | null;
      unreadCount?: number; countedAt?: number; markedUnread?: boolean; ephemeral?: number | null;
    };
    const chat = await this.#direccion(e.lineId, d.chat);
    if (!chat) return null;

    const cambios: Partial<typeof chatTable.$inferInsert> = {
      ...(d.archived !== undefined ? { archived: d.archived } : {}),
      ...(d.pinned !== undefined ? { pinned: d.pinned } : {}),
      ...(d.mutedUntil !== undefined ? { muteUntil: d.mutedUntil ? new Date(d.mutedUntil) : null } : {}),
      ...(d.ephemeral !== undefined ? { ephemeralSeconds: Number(d.ephemeral ?? 0) } : {}),
    };
    const distinto: SQL[] = Object.entries(cambios).map(([campo, valor]) => {
      const columna = chatTable[campo as keyof typeof cambios];
      return sql`${columna} IS DISTINCT FROM ${valor === null ? null : sql.param(valor, columna)}`;
    });
    /*
     * Al enlazar, el teléfono dice cuántos hay sin leer hasta el último mensaje
     * que conocía (`countedAt`). Lo recibido después no lo contó, y se suma.
     */
    const contados = d.unreadCount === undefined ? null : sql`${Math.max(0, d.unreadCount)}::integer`;
    const total = contados && countedAt !== undefined
      ? sql`${contados} + (
          SELECT count(*)::integer FROM ${messageTable} m
          WHERE m.line_id = ${e.lineId} AND m.chat_id = ${chat} AND NOT m.from_me AND m.kind <> 'notice'
            AND m."timestamp" > ${new Date(countedAt).toISOString()}::timestamptz)`
      : contados;
    // «Marcar como no leído» no dice cuántos: enciende el globo si está apagado.
    const sinLeer = d.markedUnread ? sql`GREATEST(${total ?? chatTable.unreadCount}, 1)` : total;
    if (sinLeer) distinto.push(sql`${chatTable.unreadCount} IS DISTINCT FROM (${sinLeer})`);
    if (distinto.length === 0) return null;

    const [fila] = await this.#db.update(chatTable)
      .set({ ...cambios, ...(sinLeer ? { unreadCount: sql`(${sinLeer})` } : {}) })
      .where(and(eq(chatTable.lineId, e.lineId), eq(chatTable.address, chat), sql`(${sql.join(distinto, sql` OR `)})`))
      .returning({ unreadCount: chatTable.unreadCount });
    if (!fila) return null;
    return {
      ...e,
      data: {
        ...d, chatId: chat,
        ...(sinLeer ? { unreadCount: fila.unreadCount } : {}),
      },
    };
  }
}
