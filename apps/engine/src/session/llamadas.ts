import { and, eq, sql } from "drizzle-orm";
import {
  llamadaTerminada, parseAddress, siguienteEstadoDeLlamada, type CallRecord, type EventEnvelope,
} from "@omni/shared";
import { chatTable, messageTable, nombresDe, type Database } from "@omni/db";
import type { Identidades } from "./identidades.js";

/**
 * Una llamada en el hilo: una fila que nace al sonar y cambia con cada paso.
 *
 * WhatsApp enseña «Llamada de voz perdida» en la conversación, y sin esto una
 * llamada que nadie vio no dejaba ningún rastro aquí. La fila no tiene
 * identificador de proveedor: una llamada no es un mensaje, no se cita ni se
 * reacciona. Su identificador es el de la llamada, que repite cada aviso.
 *
 * Devuelve el evento con `chatId` y `call` —el estado ya reducido—, que es lo
 * que necesitan el panel y quien reciba el webhook.
 */
export async function registrarLlamada(
  db: Database, identidades: Identidades, e: EventEnvelope,
): Promise<EventEnvelope> {
  const d = e.data as {
    callId?: string; from?: string; chatId?: string; status?: string;
    isVideo?: boolean; isGroup?: boolean; offline?: boolean; at?: number; timestamp?: number;
  };
  if (!d.callId || !d.from) return e;
  const chat = await identidades.conversacion(e.lineId, parseAddress(d.chatId ?? d.from));
  const id = `m-${e.lineId}-call-${d.callId}`;
  const suya = and(eq(messageTable.lineId, e.lineId), eq(messageTable.id, id));
  const [fila] = await db.select({ raw: messageTable.raw }).from(messageTable).where(suya).limit(1);
  const previa = (fila?.raw as { call?: CallRecord } | null)?.call;

  const at = d.at ?? d.timestamp ?? e.timestamp;
  const state = siguienteEstadoDeLlamada(previa?.state, d.status, d.offline);
  const call: CallRecord = {
    id: d.callId,
    from: previa?.from ?? d.from,
    isVideo: Boolean(previa?.isVideo || d.isVideo),
    isGroup: Boolean(previa?.isGroup || d.isGroup),
    state,
    startedAt: previa?.startedAt ?? at,
    answeredAt: previa?.answeredAt ?? (state === "answered" ? at : null),
    endedAt: previa?.endedAt ?? (llamadaTerminada(state) ? at : null),
  };

  if (fila) {
    await db.update(messageTable).set({ raw: { call } }).where(suya);
  } else {
    // Las dos cosas o ninguna: con la fila y sin el pendiente, no se vería.
    await db.transaction(async (tx) => {
      await tx.insert(messageTable).values({
        id, timestamp: new Date(call.startedAt),
        lineId: e.lineId, chatId: chat.value, providerMessageId: null,
        senderAddress: d.from!, fromMe: false, kind: "call", body: null,
        state: "delivered", raw: { call },
      }).onConflictDoNothing();
      // Una llamada entrante cuenta como pendiente, como en WhatsApp: si nadie la
      // atendió, es lo primero que hay que ver al abrir la conversación.
      await tx.insert(chatTable)
        .values({
          id: `c-${e.lineId}-${chat.value}`, lineId: e.lineId, address: chat.value, kind: chat.kind,
          lastMessageAt: new Date(call.startedAt), unreadCount: 1,
        })
        .onConflictDoUpdate({
          target: [chatTable.lineId, chatTable.address],
          set: {
            lastMessageAt: sql`GREATEST(${chatTable.lastMessageAt}, excluded.last_message_at)`,
            unreadCount: sql`${chatTable.unreadCount} + 1`,
          },
        });
    });
  }

  // El nombre de quien llama, para el aviso: un número no dice si contestar.
  const senderName = (await nombresDe(db, e.lineId, [call.from]).catch(() => null))?.get(call.from);
  return {
    ...e,
    data: { ...(e.data as object), chatId: chat.value, messageId: id, call, ...(senderName ? { senderName } : {}) },
  };
}
