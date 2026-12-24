import { createHash } from "node:crypto";
import {
  areJidsSameUser, isJidBroadcast, isJidGroup, jidNormalizedUser, type WAMessage, type WAMessageKey,
} from "baileys";
import type { Address } from "@omni/shared";
import type { MessageTarget } from "../port.js";

/**
 * Identificador de mensaje derivado del `clientMessageId`.
 *
 * WhatsApp usa identificadores hexadecimales en mayúsculas; el prefijo `3EB0`
 * es el que generan los clientes oficiales y mantenerlo evita destacar.
 */
export function deterministicMessageId(clientMessageId: string): string {
  const hash = createHash("sha256").update(clientMessageId).digest("hex").toUpperCase();
  /*
   * `3EB0` + 18 hex, EXACTAMENTE como genera Baileys.
   *
   * La longitud no es un detalle estético. Con 28 hex en vez de 18 el servidor
   * de WhatsApp acepta el nodo, devuelve identificador y hasta manda acuses de
   * lectura, pero NINGÚN cliente —ni el del destinatario ni el teléfono del
   * que envía— muestra el mensaje. Es el peor fallo posible: todo parece
   * correcto por dentro y no llega nada.
   */
  return `3EB0${hash.slice(0, 18)}`;
}

/**
 * Normaliza la clave de un mensaje, CONSERVANDO la dirección alternativa.
 *
 * Baileys 7 direcciona con `@lid` de forma habitual y adjunta el teléfono en
 * `remoteJidAlt`/`participantAlt` cuando WhatsApp lo da. Tirar esos campos
 * —que es lo que se hacía— deja un chat identificado solo por un LID que ya no
 * se puede atar a ninguna persona: el mapeo no se puede reconstruir después,
 * porque esa es la única vez que el servidor lo dice.
 */
export function normalizeKey(key: {
  id?: string | null; remoteJid?: string | null; fromMe?: boolean | null;
  participant?: string | null; remoteJidAlt?: string | null; participantAlt?: string | null;
}) {
  return {
    id: key.id ?? "",
    remoteJid: key.remoteJid ?? "",
    fromMe: key.fromMe ?? false,
    ...(key.participant ? { participant: key.participant } : {}),
    ...(key.remoteJidAlt ? { remoteJidAlt: key.remoteJidAlt } : {}),
    ...(key.participantAlt ? { participantAlt: key.participantAlt } : {}),
  };
}

/** Las dos direcciones de la cuenta enlazada, como las da el socket. */
export interface Yo {
  readonly id: string;
  readonly lid?: string | null | undefined;
}

/** Quién hizo algo, con sus dos direcciones si el sobre las trae. */
export interface Autor {
  readonly address: string;
  /** La otra: su teléfono si `address` es un LID, o al revés. */
  readonly alt?: string;
  readonly fromMe: boolean;
}

/** Si una dirección es la de esta cuenta, por cualquiera de las dos. */
export const esYo = (jid: string | null | undefined, yo: Yo): boolean =>
  Boolean(jid) && (areJidsSameUser(jid!, yo.id) || (Boolean(yo.lid) && areJidsSameUser(jid!, yo.lid!)));

/**
 * Quién mandó un sobre.
 *
 * En un grupo, el participante; en un chat de dos, el otro lado; y si es
 * nuestro, nosotros. Es la pregunta que se contestaba mal con las reacciones:
 * se miraba la clave del mensaje al que se reacciona, que dice quién lo
 * ESCRIBIÓ, y no la del sobre, que dice quién reacciona.
 */
export function autorDe(key: WAMessageKey, yo: Yo): Autor | null {
  const conjunto = isJidGroup(key.remoteJid ?? undefined) || isJidBroadcast(key.remoteJid ?? undefined);
  const [una, otra] = conjunto
    ? [key.participant, key.participantAlt]
    : [key.remoteJid, key.remoteJidAlt];
  if (key.fromMe || esYo(una, yo)) {
    return {
      address: jidNormalizedUser(yo.id), fromMe: true,
      ...(yo.lid ? { alt: jidNormalizedUser(yo.lid) } : {}),
    };
  }
  if (!una) return null;
  return {
    address: jidNormalizedUser(una), fromMe: false,
    ...(otra ? { alt: jidNormalizedUser(otra) } : {}),
  };
}

/** La clave del nodo original de un mensaje guardado, si se conserva. */
export function claveGuardada(raw: unknown): WAMessageKey | null {
  const sobre = raw as { key?: WAMessageKey; raw?: { key?: WAMessageKey } } | null | undefined;
  return sobre?.raw?.key ?? sobre?.key ?? null;
}

/**
 * Cómo se nombra un mensaje ante WhatsApp.
 *
 * Hacen falta tres cosas y las tres se notan si faltan: su identificador, si
 * es nuestro, y en un grupo quién lo escribió. Con `fromMe: false` fijo y sin
 * participante —como iba—, reaccionar a un mensaje propio o a cualquiera de un
 * grupo señalaba un mensaje que no existe: aquí se veía y en los teléfonos no.
 */
export function claveDe(chat: Address, target: MessageTarget): WAMessageKey {
  const original = claveGuardada(target.raw);
  const enGrupo = chat.kind === "group";
  const participante = original?.participant ?? target.author;
  return {
    id: target.id,
    remoteJid: chat.value,
    fromMe: target.fromMe,
    ...(enGrupo && !target.fromMe && participante ? { participant: participante } : {}),
    ...(enGrupo && !target.fromMe && original?.participantAlt
      ? { participantAlt: original.participantAlt } : {}),
    // En un canal, los mensajes se nombran por el número que les pone el servidor.
    ...(original?.server_id ? { server_id: original.server_id } : {}),
    ...(original?.addressingMode ? { addressingMode: original.addressingMode } : {}),
  };
}

/**
 * El mensaje de Baileys dentro de lo que se guardó.
 *
 * Lo guardado es el sobre del evento —`{ key, kind, text, …, raw }`— y el
 * mensaje va dentro. Se acepta también suelto.
 */
export function mensajeGuardado(raw: unknown): WAMessage | null {
  const sobre = raw as { raw?: WAMessage; message?: unknown } | null | undefined;
  const m = (sobre?.raw ?? sobre) as WAMessage | null | undefined;
  return m?.message ? m : null;
}
