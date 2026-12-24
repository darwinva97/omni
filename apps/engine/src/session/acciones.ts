import { and, asc, desc, eq, gte, inArray, isNotNull, ne } from "drizzle-orm";
import type { ChannelDriver, MessageTarget } from "@omni/channels";
import { OmniError, type Address, type EventEnvelope, type LineId } from "@omni/shared";
import { chatTable, messageTable, pollTable, type Database } from "@omni/db";
import type { Identidades } from "./identidades.js";
import { sinDispositivo } from "./mensajes.js";
import { motivoDe } from "./reintentos.js";

/** Cuántos «leído» se mandan de una vez, como mucho. */
const MAX_LEIDOS = 200;

export interface AccionesDeps {
  readonly db: Database;
  readonly identidades: Identidades;
  readonly driverDe: (lineId: string) => Promise<ChannelDriver>;
  /** La dirección de la propia línea, que es quien firma lo que se hace desde aquí. */
  readonly direccionDe: (lineId: string) => Promise<string | null>;
  /** El mismo camino por el que entra lo que se hace desde el teléfono. */
  readonly aplicar: (event: EventEnvelope["event"], lineId: string, data: unknown) => Promise<void>;
  readonly now: () => number;
}

/**
 * Lo que se hace desde aquí sobre un mensaje: reaccionar, votar, editar,
 * retirar y leer.
 *
 * Siempre en dos pasos: primero la red y después la base, por el MISMO camino
 * que si se hubiera hecho desde el teléfono. Así todas las pestañas y los
 * webhooks se enteran igual, y el eco que WhatsApp devuelve no cambia nada
 * porque dice lo que ya está guardado. Cada ruta lo apuntaba por su cuenta, o
 * no lo apuntaba, y lo que se veía dependía de desde dónde se hiciera.
 */
export class Acciones {
  readonly #deps: AccionesDeps;
  constructor(deps: AccionesDeps) { this.#deps = deps; }

  /** Un emoji vacío la retira, que es como lo expresa WhatsApp. */
  async reaccionar(lineId: string, chat: Address, messageId: string, emoji: string): Promise<void> {
    const destino = await this.destino(lineId, chat, messageId);
    if (!destino && chat.kind === "group") {
      throw new OmniError("not_found",
        "ese mensaje no está aquí, y en un grupo hace falta saber quién lo escribió para señalarlo");
    }
    const target = destino ?? { id: messageId, fromMe: false };
    // La hora de ANTES de mandarla: si mientras tanto alguien la cambia en el
    // teléfono, lo suyo es más nuevo y es lo que tiene que quedar.
    const at = this.#deps.now();
    await (await this.#deps.driverDe(lineId)).react!(lineId as LineId, chat, target, emoji);
    await this.#deps.aplicar("message.reaction", lineId, {
      key: { id: messageId, remoteJid: chat.value, fromMe: target.fromMe },
      emoji, reactor: await this.#deps.direccionDe(lineId), fromMe: true, at,
    });
  }

  /** `opciones` es el voto ENTERO, por nombre. Vacío lo retira. */
  async votar(lineId: string, chat: Address, messageId: string, opciones: readonly string[]): Promise<void> {
    const [encuesta] = await this.#deps.db
      .select({ options: pollTable.options, allowMultiple: pollTable.allowMultiple, closesAt: pollTable.closesAt })
      .from(pollTable)
      .where(and(eq(pollTable.lineId, lineId), eq(pollTable.providerMessageId, messageId)))
      .limit(1);
    if (!encuesta) throw new OmniError("not_found", `no hay ninguna encuesta "${messageId}" en esta línea`);
    // Fuera de plazo el voto sale, los demás teléfonos no lo cuentan, y aquí sí.
    if (encuesta.closesAt && encuesta.closesAt.getTime() <= this.#deps.now()) {
      throw new OmniError("validation_failed", "esa encuesta ya se cerró y no admite más votos");
    }
    const elegidas = [...new Set(opciones)];
    const ajena = elegidas.find((o) => !encuesta.options.includes(o));
    if (ajena !== undefined) {
      throw new OmniError("validation_failed", `la encuesta no tiene la opción «${ajena}»`);
    }
    if (!encuesta.allowMultiple && elegidas.length > 1) {
      throw new OmniError("validation_failed", "esta encuesta admite una sola respuesta");
    }

    const target = await this.destino(lineId, chat, messageId) ?? { id: messageId, fromMe: false };
    const at = this.#deps.now();
    await (await this.#deps.driverDe(lineId)).votePoll!(lineId as LineId, chat, target, elegidas);
    const voter = await this.#deps.direccionDe(lineId);
    if (!voter) return;
    await this.#deps.aplicar("poll.vote", lineId, {
      key: { id: messageId, remoteJid: chat.value, fromMe: target.fromMe },
      poll: { id: messageId }, voter, fromMe: true, selected: elegidas, at,
    });
  }

  async editar(lineId: string, chat: Address, messageId: string, text: string): Promise<void> {
    const at = this.#deps.now();
    await (await this.#deps.driverDe(lineId)).editMessage!(lineId as LineId, chat, messageId, text);
    await this.#deps.aplicar("message.updated", lineId, {
      key: { id: messageId, remoteJid: chat.value, fromMe: true }, text, at,
    });
  }

  async retirar(lineId: string, chat: Address, messageId: string): Promise<void> {
    // La red acepta la petición y no hace nada, y aquí se daba por borrado.
    if ((await this.destino(lineId, chat, messageId))?.fromMe === false) {
      throw new OmniError("validation_failed", "solo se pueden borrar para todos los mensajes propios");
    }
    await (await this.#deps.driverDe(lineId)).deleteMessage!(lineId as LineId, chat, messageId);
    await this.#deps.aplicar("message.deleted", lineId, {
      key: { id: messageId, remoteJid: chat.value, fromMe: true }, at: this.#deps.now(),
    });
  }

  /**
   * Marca como leído. Sin lista, todo lo que haya pendiente en la conversación.
   *
   * WhatsApp marca por mensaje y no por conversación, y en un grupo el «leído»
   * le llega a quien escribió cada uno. Se mandan los que están sin leer y
   * ninguno más: se mandaban siempre los últimos veinte, cada vez que alguien
   * abría el chat, aunque los hubiera leído el día anterior.
   */
  async leer(lineId: string, chat: Address, ids?: readonly string[]): Promise<number> {
    const { db } = this.#deps;
    const enChat = await this.#deps.identidades.conversacion(lineId, chat);
    const [fila] = await db.select({ pendientes: chatTable.unreadCount }).from(chatTable)
      .where(and(eq(chatTable.lineId, lineId), eq(chatTable.address, enChat.value))).limit(1);
    const pendientes = fila?.pendientes ?? 0;
    if (!ids?.length && pendientes === 0) return 0;

    const recientes = ids?.length ? null : await db
      .select({ id: messageTable.providerMessageId, fromMe: messageTable.fromMe, author: messageTable.senderAddress })
      .from(messageTable)
      .where(and(eq(messageTable.lineId, lineId), eq(messageTable.chatId, enChat.value), eq(messageTable.fromMe, false),
        // Un aviso no cuenta como pendiente, así que aquí ocuparía el sitio de uno que sí.
        ne(messageTable.kind, "notice")))
      .orderBy(desc(messageTable.timestamp))
      .limit(Math.min(pendientes, MAX_LEIDOS));
    const targets: MessageTarget[] = recientes
      ? recientes.flatMap((m) => (m.id ? [{ id: m.id, fromMe: false, author: sinDispositivo(m.author) }] : []))
      : (await Promise.all(ids!.map((id) => this.destino(lineId, chat, id).then((t) => t ?? { id, fromMe: false }))))
          .map(({ raw: _raw, ...t }) => t);

    if (targets.length > 0) {
      // Que la red falle no puede dejar el contador puesto: lo que la persona
      // ve aquí es nuestro, y ya lo ha leído.
      await (await this.#deps.driverDe(lineId)).markRead!(lineId as LineId, chat, targets).catch((error: unknown) => {
        console.warn("no se pudo mandar el «leído»", { lineId, err: motivoDe(error) });
      });
      await this.#deps.aplicar("chat.read", lineId, { chat: enChat.value, messageIds: targets.map((t) => t.id) });
    }
    // Pendientes de los que ya no queda mensaje: el globo se apaga igual.
    if (!ids?.length && targets.length < pendientes) {
      await this.#deps.aplicar("chat.updated", lineId, { chat: enChat.value, unreadCount: 0 });
    }
    return targets.length;
  }

  /**
   * Pide al teléfono los `cuantos` mensajes anteriores a un momento. Llegan solos.
   *
   * WhatsApp los cuenta desde un mensaje concreto: el primero que haya aquí a
   * partir de entonces, o el más antiguo si no se dice cuándo.
   */
  async historial(lineId: string, chat: Address, antesDe: number | null, cuantos: number): Promise<void> {
    const chats = await this.#deps.identidades.ambas(lineId, chat.value);
    const [m] = await this.#deps.db
      .select({ id: messageTable.providerMessageId, timestamp: messageTable.timestamp })
      .from(messageTable)
      .where(and(eq(messageTable.lineId, lineId), inArray(messageTable.chatId, chats),
        isNotNull(messageTable.providerMessageId), gte(messageTable.timestamp, new Date(antesDe ?? 0))))
      .orderBy(asc(messageTable.timestamp))
      .limit(1);
    const desde = m?.id ? await this.destino(lineId, chat, m.id) : null;
    await (await this.#deps.driverDe(lineId)).fetchHistory!(
      lineId as LineId, chat, desde ? m!.timestamp.getTime() : antesDe ?? this.#deps.now(), cuantos, desde ?? undefined);
  }

  /** Cómo se le nombra un mensaje al driver: de quién es y su nodo original. */
  async destino(lineId: string, chat: Address, providerMessageId: string): Promise<MessageTarget | null> {
    const chats = await this.#deps.identidades.ambas(lineId, chat.value);
    const filas = await this.#deps.db
      .select({
        fromMe: messageTable.fromMe, author: messageTable.senderAddress,
        chatId: messageTable.chatId, raw: messageTable.raw,
      })
      .from(messageTable)
      .where(and(eq(messageTable.lineId, lineId), eq(messageTable.providerMessageId, providerMessageId)))
      .limit(5);
    const m = filas.find((f) => chats.includes(f.chatId));
    if (!m) return null;
    return {
      id: providerMessageId, fromMe: m.fromMe, raw: m.raw,
      ...(m.fromMe ? {} : { author: sinDispositivo(m.author) }),
    };
  }
}
