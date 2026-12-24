import {
  areJidsSameUser, decryptMessageAddon, getMessageAddonKind, getMessageSecret, normalizeMessageContent, proto,
  type WAMessage, type WAMessageKey,
} from "baileys";
import { createHash } from "node:crypto";
import type { MessageSnapshot } from "../port.js";
import { autorDe, normalizeKey, type Autor, type Yo } from "./claves.js";
import { contenido, encuestaDe, extractText } from "./contenido.js";

/**
 * Los mensajes que hablan de OTRO mensaje: reacciones, votos, ediciones y
 * retiradas.
 *
 * WhatsApp los manda por el mismo canal que los demás, pero no son mensajes:
 * son un cambio en uno que ya existe. Aquí se lee cada uno y se dice lo mismo
 * siempre: a qué mensaje se refiere, quién lo hizo, qué hizo y cuándo.
 *
 * Se leen del PROPIO mensaje que los trae y no de los eventos derivados de
 * Baileys (`messages.reaction`, `messages.update`). Al ponerse al día tras una
 * reconexión, Baileys junta lo que llega de golpe: si un mensaje y su reacción
 * vienen en la misma tanda, mete la reacción dentro del mensaje y no la
 * anuncia. El mensaje de la reacción, en cambio, llega siempre.
 */

type Clave = ReturnType<typeof normalizeKey>;

/** Lo que tienen en común: sobre qué mensaje, quién y cuándo. */
interface Sobre {
  /** El mensaje al que se refiere, visto desde esta cuenta. */
  readonly key: Clave;
  readonly at: number;
}

export interface HechoDeReaccion extends Sobre {
  /** Cadena vacía = la retira. */
  readonly emoji: string;
  readonly reactor: string;
  readonly reactorAlt?: string;
  /** Si quien reacciona es esta línea. Lo de `key.fromMe` es de quién es el MENSAJE. */
  readonly fromMe: boolean;
}

export interface HechoDeVoto extends Sobre {
  readonly poll: { readonly id: string };
  readonly voter: string;
  readonly voterAlt?: string;
  readonly fromMe: boolean;
  /** SHA-256 de cada opción marcada, en hexadecimal: es lo que manda WhatsApp. */
  readonly huellas: readonly string[];
}

export interface HechoDeEdicion extends Sobre {
  readonly text?: string | null;
  /** Cambios en las opciones de una encuesta. */
  readonly poll?: { readonly question?: string; readonly options?: readonly string[]; readonly add?: string };
  readonly by: Autor;
}

export interface HechoDeRetirada extends Sobre {
  readonly by: Autor;
  /** Dice ser de otro: solo vale si quien lo pide administra el grupo. */
  readonly ajeno: boolean;
}

export type Hecho =
  | { readonly event: "message.reaction"; readonly data: HechoDeReaccion }
  | { readonly event: "poll.vote"; readonly data: HechoDeVoto }
  | { readonly event: "message.updated"; readonly data: HechoDeEdicion }
  | { readonly event: "message.deleted"; readonly data: HechoDeRetirada };

const TIPO = proto.Message.ProtocolMessage.Type;

/** Un entero de 64 bits del protocolo, venga como número, texto o `Long`. */
function entero(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(String(v));
  return Number.isFinite(n) ? n : null;
}

/** Cuándo lo recibió el servidor. Da segundos: se cuenta hasta el final de ese segundo. */
const horaDelServidor = (m: WAMessage): number =>
  (entero(m.messageTimestamp) ?? Math.floor(Date.now() / 1000)) * 1000 + 999;

/**
 * Cuándo lo hizo, según quien lo hizo, sin pasarse de la hora del servidor.
 *
 * Es lo que ordena dos cambios seguidos de la misma persona. El tope hace
 * falta: un teléfono con el reloj adelantado una hora dejaría su reacción por
 * delante de cualquier otra que pusiera después de corregirlo.
 */
const cuando = (m: WAMessage, declarada: unknown): number => {
  const servidor = horaDelServidor(m);
  const suya = entero(declarada);
  return suya && suya > 0 ? Math.min(suya, servidor) : servidor;
};

/**
 * La clave del mensaje al que se apunta, vista desde aquí.
 *
 * Baileys ya la gira para lo que descifra él —dentro viene como la ve quien la
 * manda, donde «mío» es suyo—, pero no para las retiradas ni las ediciones a la
 * vista, que se rehacen con el sobre.
 */
function claveApuntada(m: WAMessage, k: WAMessageKey): Clave {
  return normalizeKey({
    ...k, remoteJid: m.key.remoteJid ?? k.remoteJid ?? null, remoteJidAlt: m.key.remoteJidAlt ?? null,
  });
}

/**
 * Lo que llega a la vista: una reacción, una edición o una retirada.
 *
 * `undefined` si el mensaje no es de estos; `null` si lo es pero no hay nada
 * que hacer con él —WhatsApp usa el mismo sobre para órdenes internas—.
 */
export function leerALaVista(m: WAMessage, yo: Yo): Hecho | null | undefined {
  const msg = contenido(m);
  const autor = autorDe(m.key, yo);

  const reaccion = msg?.["reactionMessage"] as proto.Message.IReactionMessage | undefined;
  if (reaccion) {
    if (!reaccion.key?.id || !autor) return null;
    return {
      event: "message.reaction",
      data: {
        key: claveApuntada(m, reaccion.key),
        emoji: reaccion.text ?? "",
        reactor: autor.address,
        ...(autor.alt ? { reactorAlt: autor.alt } : {}),
        fromMe: autor.fromMe,
        at: cuando(m, reaccion.senderTimestampMs),
      },
    };
  }

  const orden = msg?.["protocolMessage"] as proto.Message.IProtocolMessage | undefined;
  if (!orden) return undefined;
  // El tipo llega como número recién descifrado y como nombre releído de JSON.
  const tipo = typeof orden.type === "string" ? TIPO[orden.type as keyof typeof TIPO] : orden.type;
  if (!orden.key?.id || !autor) return null;

  if (tipo === TIPO.REVOKE) {
    // Con participante, quien retira nombra a OTRO autor: es un administrador.
    const de = orden.key.participant;
    const ajeno = Boolean(de) && ![autor.address, autor.alt]
      .some((a) => a !== undefined && areJidsSameUser(a, de!));
    return {
      event: "message.deleted",
      data: {
        key: normalizeKey({
          id: orden.key.id, remoteJid: m.key.remoteJid ?? null,
          fromMe: ajeno ? [yo.id, yo.lid].some((a) => a && areJidsSameUser(a, de!)) : autor.fromMe,
          participant: (ajeno ? de : m.key.participant) ?? null,
        }),
        by: autor, ajeno, at: horaDelServidor(m),
      },
    };
  }

  if (tipo === TIPO.MESSAGE_EDIT && orden.editedMessage) {
    return {
      event: "message.updated",
      data: {
        key: normalizeKey({ ...m.key, id: orden.key.id }),
        ...cambioDe(orden.editedMessage),
        by: autor, at: cuando(m, orden.timestampMs),
      },
    };
  }
  return null;
}

/** Qué dice ahora un mensaje editado: su texto, o sus opciones si es una encuesta. */
function cambioDe(editado: proto.IMessage): Pick<HechoDeEdicion, "text" | "poll"> {
  const encuesta = encuestaDe({ message: editado });
  return encuesta
    ? { poll: { question: encuesta.question, options: encuesta.options } }
    : { text: extractText(editado) };
}

/** Si el mensaje es uno de los que van cifrados con el secreto de otro. */
export const esCifrado = (m: WAMessage): boolean =>
  getMessageAddonKind(m.message) !== undefined;

/** A qué mensaje apunta uno cifrado. Es el propio objeto de dentro, no una copia. */
function claveDentro(message: proto.IMessage): proto.IMessageKey | null {
  const c = normalizeMessageContent(message);
  return c?.pollUpdateMessage?.pollCreationMessageKey ?? c?.encReactionMessage?.targetMessageKey
    ?? c?.secretEncryptedMessage?.targetMessageKey ?? c?.encCommentMessage?.targetMessageKey
    ?? c?.encEventResponseMessage?.eventCreationMessageKey ?? null;
}

export type Lectura =
  | { readonly hecho: Hecho }
  /** No está el mensaje al que apunta, y sin él no se abre. Puede llegar después. */
  | { readonly falta: string }
  /** No hay nada que contar: el motivo, para el registro. */
  | { readonly nada: string };

export interface ParaAbrir {
  readonly yo: Yo;
  /** El mensaje original, tal como se guardó. `null` si no está. */
  readonly original: (key: WAMessageKey) => Promise<WAMessage | null>;
  /** El mapa LID ↔ teléfono de la sesión: WhatsApp no dice con cuál cifró. */
  readonly lidMapping?: Parameters<typeof decryptMessageAddon>[1]["lidMapping"];
}

/**
 * Lo que llega cifrado con el secreto del mensaje al que apunta: los votos,
 * las reacciones en los grupos de avisos y las ediciones por LID.
 *
 * Lo abre Baileys, que prueba las direcciones en el mismo orden que WhatsApp
 * Web. Aquí se hacía a mano, con una receta por cada caso y menos direcciones,
 * y lo que no estaba en la lista —las reacciones cifradas— salía en el hilo
 * como «mensaje no compatible».
 */
export async function abrirCifrado(m: WAMessage, deps: ParaAbrir): Promise<Lectura> {
  const autor = autorDe(m.key, deps.yo);
  if (!autor) return { nada: "el sobre no dice de quién es" };

  // Releído de la base trae los bytes en base64: así vuelven a ser bytes.
  const message = proto.Message.fromObject(m.message ?? {});
  const apuntada = claveDentro(message);
  if (!apuntada?.id) return { nada: "no dice a qué mensaje se refiere" };

  const original = await deps.original({ ...apuntada, remoteJid: m.key.remoteJid ?? apuntada.remoteJid ?? null });
  const secreto = getMessageSecret(original?.message);
  if (!original || !secreto) return { falta: apuntada.id };
  /*
   * De quién es el original lo dice el ORIGINAL. La clave que viene dentro está
   * escrita desde el punto de vista de quien la manda, y según la versión de
   * Baileys con que se recibió está girada o no.
   */
  Object.assign(apuntada, {
    remoteJid: m.key.remoteJid, fromMe: Boolean(original.key?.fromMe),
    participant: original.key?.participant ?? apuntada.participant,
  });

  const r = await decryptMessageAddon(
    { key: m.key, message, messageTimestamp: entero(m.messageTimestamp) },
    {
      me: { id: deps.yo.id, lid: deps.yo.lid ?? null },
      ...(deps.lidMapping ? { lidMapping: deps.lidMapping } : {}),
      // Con la hora del original se descarta una edición fuera de plazo, que es
      // lo que hace WhatsApp con ella.
      getParent: async () => ({ messageSecret: secreto, timestampS: entero(original.messageTimestamp) ?? 0 }),
    },
  );
  if (!r.ok) return { nada: r.reason };

  const key = claveApuntada(m, r.targetKey);
  switch (r.kind) {
    case "encReaction":
      return { hecho: { event: "message.reaction", data: {
        key, emoji: r.message.text ?? "",
        reactor: autor.address, ...(autor.alt ? { reactorAlt: autor.alt } : {}),
        fromMe: autor.fromMe, at: cuando(m, r.message.senderTimestampMs),
      } } };

    case "pollVote":
      return { hecho: { event: "poll.vote", data: {
        key, poll: { id: key.id },
        voter: autor.address, ...(autor.alt ? { voterAlt: autor.alt } : {}),
        fromMe: autor.fromMe,
        huellas: (r.message.selectedOptions ?? []).map((h) => Buffer.from(h).toString("hex")),
        at: cuando(m, (contenido(m)?.["pollUpdateMessage"] as { senderTimestampMs?: unknown } | undefined)
          ?.senderTimestampMs),
      } } };

    case "messageEdit":
    case "pollEdit": {
      const orden = r.message.protocolMessage;
      if (!orden?.editedMessage) return { nada: "la edición no trae contenido" };
      return { hecho: { event: "message.updated", data: {
        key, ...cambioDe(orden.editedMessage), by: autor, at: cuando(m, orden.timestampMs),
      } } };
    }

    case "pollAddOption": {
      const nueva = r.message.pollAddOptionMessage?.addOption?.optionName;
      if (!nueva) return { nada: "la opción añadida no trae nombre" };
      return { hecho: { event: "message.updated", data: {
        key, poll: { add: nueva }, by: autor, at: horaDelServidor(m),
      } } };
    }

    // Comentarios y respuestas a eventos: Baileys entrega el comentario ya
    // abierto como un mensaje más, y lo demás no se enseña en ningún sitio.
    default:
      return { nada: `no se muestra: ${r.kind}` };
  }
}

/** Cómo nombra WhatsApp una opción dentro de un voto: por la huella de su texto. */
export const huellaDeOpcion = (opcion: string): string =>
  createHash("sha256").update(opcion).digest("hex");

/**
 * Qué opciones son unas huellas.
 *
 * `null` si vota algo que no está en la lista. No es lo mismo que no votar
 * nada: darlo por voto retirado borraría un voto que sí existe.
 */
export function opcionesDeHuellas(
  huellas: readonly string[], opciones: readonly string[],
  propias: readonly (string | null)[] | null = null,
): number[] | null {
  const indices = new Set<number>();
  for (const h of huellas) {
    const i = opciones.findIndex((o, n) => huellaDeOpcion(o) === h || propias?.[n] === h);
    if (i >= 0) indices.add(i);
  }
  if (huellas.length > 0 && indices.size === 0) return null;
  return [...indices].sort((a, b) => a - b);
}

/**
 * Las reacciones y los votos de un mensaje del historial, como están ahora.
 *
 * Al sincronizar, el teléfono manda cada mensaje con lo que tiene colgado, ya
 * abierto. `null` si no tiene nada: que no venga no asegura que no lo haya.
 */
export function fotoDe(m: WAMessage, yo: Yo): MessageSnapshot | null {
  const { id, remoteJid: chat } = m.key;
  if (!id || !chat || (!m.reactions?.length && !m.pollUpdates?.length)) return null;

  // La clave de cada una puede venir sin el chat: es el del mensaje.
  const quien = (k: WAMessageKey | null | undefined): Autor | null =>
    k ? autorDe({ ...k, remoteJid: k.remoteJid || chat }, yo) : null;

  const reactions = (m.reactions ?? []).flatMap((r) => {
    const a = quien(r.key);
    return a ? [{
      reactor: a.address, ...(a.alt ? { reactorAlt: a.alt } : {}), fromMe: a.fromMe,
      emoji: r.text ?? "", at: entero(r.senderTimestampMs) ?? horaDelServidor(m),
    }] : [];
  });
  const votes = (m.pollUpdates ?? []).flatMap((v) => {
    const a = quien(v.pollUpdateMessageKey);
    return a && v.vote ? [{
      voter: a.address, ...(a.alt ? { voterAlt: a.alt } : {}), fromMe: a.fromMe,
      huellas: (v.vote.selectedOptions ?? []).map((h) => Buffer.from(h).toString("hex")),
      at: entero(v.senderTimestampMs) ?? horaDelServidor(m),
    }] : [];
  });
  return {
    id, chat,
    ...(reactions.length > 0 ? { reactions } : {}),
    ...(votes.length > 0 ? { votes } : {}),
  };
}
