import { WAMessageStatus } from "baileys";
import type { DeliveryState } from "@omni/shared";

/**
 * Los estados de WhatsApp, traducidos a los nuestros.
 *
 * Con los NOMBRES de Baileys y no con números a mano: se leían con la escala de
 * whatsapp-web.js, que empieza uno antes, y cada estado salía un puesto por
 * delante. Un mensaje solo entregado se enseñaba como leído, y uno leído, como
 * reproducido: había más de tres mil mensajes de TEXTO «reproducidos».
 */
export function ackToState(status: number | null | undefined): DeliveryState | null {
  switch (status) {
    case WAMessageStatus.ERROR: return "failed";
    // Ha salido de aquí y WhatsApp aún no ha dicho nada: no es un avance.
    case WAMessageStatus.PENDING: return null;
    case WAMessageStatus.SERVER_ACK: return "sent";
    case WAMessageStatus.DELIVERY_ACK: return "delivered";
    case WAMessageStatus.READ: return "read";
    case WAMessageStatus.PLAYED: return "played";
    default: return null;
  }
}

/** Lo más lejos que ha llegado un mensaje para una persona, según su acuse. */
export function estadoDeRecibo(r: {
  receiptTimestamp?: unknown; readTimestamp?: unknown; playedTimestamp?: unknown;
}): DeliveryState {
  if (r.playedTimestamp) return "played";
  return r.readTimestamp ? "read" : "delivered";
}

/** Cuándo, en milisegundos. WhatsApp da segundos, y a veces como texto o `Long`. */
export function horaDeRecibo(r: {
  receiptTimestamp?: unknown; readTimestamp?: unknown; playedTimestamp?: unknown;
}): number {
  const s = Number(String(r.playedTimestamp ?? r.readTimestamp ?? r.receiptTimestamp ?? 0));
  return Number.isFinite(s) && s > 0 ? s * 1000 : Date.now();
}
