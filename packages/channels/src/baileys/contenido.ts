import { getContentType, getMessageSecret, normalizeMessageContent, type WAMessage } from "baileys";
import type { MessageKind } from "@omni/shared";

/**
 * Qué dice un mensaje de WhatsApp: su tipo, su texto, su cita, su fichero.
 *
 * Funciones puras sobre el nodo que da Baileys. Sirven igual para uno recién
 * llegado y para uno releído de la base, donde los bytes ya son base64.
 */

/**
 * El contenido real, sin envoltorios.
 *
 * WhatsApp mete el mensaje dentro de otro cuando es efímero, de una sola vez,
 * editado, o un documento con pie. Sin desenvolverlo, un PDF con texto llegaba
 * como «mensaje no compatible» porque arriba solo estaba la caja.
 *
 * Lo desenvuelve Baileys y no nosotros a propósito: la lista de envoltorios
 * crece con cada versión del protocolo —en la instalada ya son once— y la
 * nuestra se quedaría atrás en silencio. El de los stickers animados es el
 * único que aún no conoce.
 */
export function contenido(m: { message?: unknown }): Record<string, unknown> | null {
  const normal = normalizeMessageContent(m.message as never) as Record<string, unknown> | undefined;
  const animado = normal?.["lottieStickerMessage"] as { message?: Record<string, unknown> } | undefined;
  return animado?.message ?? normal ?? null;
}

/** De dónde sale el texto de un mensaje, por tipo de nodo. */
const CAMPOS_CON_TEXTO = [
  "extendedTextMessage", "imageMessage", "videoMessage", "documentMessage",
  "audioMessage", "ptvMessage",
] as const;

/**
 * Extrae el texto de un nodo de mensaje.
 *
 * Un mensaje de texto es `conversation`, pero uno con formato es
 * `extendedTextMessage.text`, y uno con medio lleva el texto en su `caption`.
 * Asumir sólo la primera forma es el fallo más común al integrar con WhatsApp.
 */
export function extractText(message: object | null | undefined): string | null {
  if (!message) return null;
  const crudo = normalizeMessageContent(message as never) ?? message;
  const m = crudo as Record<string, unknown>;
  if (typeof m["conversation"] === "string") return m["conversation"];

  // Los avisos, con el texto que pone WhatsApp. Sin nombre: lo pone el panel.
  const fijado = m["pinInChatMessage"] as { type?: number | string } | undefined;
  if (fijado) {
    return fijado.type === 2 || fijado.type === "UNPIN_FOR_ALL"
      ? "dejó de fijar un mensaje" : "fijó un mensaje";
  }
  if (m["messageHistoryNotice"]) return "compartió los mensajes recientes del grupo";

  // Una invitación a un grupo y un evento llevan su título donde no se mira.
  const invitacion = dentro(m, "groupInviteMessage");
  if (invitacion) {
    const titulo = `Invitación al grupo «${String(invitacion["groupName"] ?? "")}»`;
    const pie = invitacion["caption"];
    return typeof pie === "string" && pie !== "" ? `${titulo}\n${pie}` : titulo;
  }
  const evento = dentro(m, "eventMessage");
  if (evento) return `Evento: ${String(evento["name"] ?? "")}`;
  // De una encuesta, la pregunta: es lo que WhatsApp enseña en la lista y al citarla.
  const encuesta = nodoDeEncuesta(m);
  if (encuesta) return encuesta.name || null;

  for (const campo of CAMPOS_CON_TEXTO) {
    const nodo = m[campo] as { text?: string; caption?: string } | undefined;
    const valor = nodo?.text ?? nodo?.caption;
    if (typeof valor === "string" && valor !== "") return valor;
  }

  /*
   * Plantillas y mensajes interactivos: lo que escribió el negocio está varios
   * niveles adentro y en tres sitios distintos según cómo se compuso. Se
   * buscan los tres; sin esto una plantilla —y las manda cualquier empresa—
   * se veía como un mensaje vacío.
   */
  const plantilla = dentro(m, "templateMessage");
  const deLaPlantilla = texto(dentro(plantilla, "interactiveMessageTemplate")?.["body"])
    ?? texto(dentro(plantilla, "hydratedTemplate")?.["hydratedContentText"])
    ?? texto(dentro(plantilla, "hydratedFourRowTemplate")?.["hydratedContentText"]);
  if (deLaPlantilla) return deLaPlantilla;

  for (const campo of ["interactiveMessage", "buttonsMessage", "listMessage"]) {
    const nodo = dentro(m, campo);
    const valor = texto(nodo?.["body"]) ?? texto(nodo?.["contentText"])
      ?? texto(nodo?.["description"]);
    if (valor) return valor;
  }

  // Lo que respondió quien PULSÓ un botón: para el hilo es su respuesta.
  for (const campo of [
    "templateButtonReplyMessage", "buttonsResponseMessage", "listResponseMessage",
  ]) {
    const nodo = m[campo] as Record<string, unknown> | undefined;
    const valor = nodo?.["selectedDisplayText"] ?? nodo?.["selectedButtonId"]
      ?? nodo?.["title"];
    if (typeof valor === "string" && valor !== "") return valor;
  }

  return null;
}

/** Un hijo de un nodo, cuando es un objeto; `undefined` en cualquier otro caso. */
function dentro(
  nodo: Record<string, unknown> | undefined, campo: string,
): Record<string, unknown> | undefined {
  const hijo = nodo?.[campo];
  return hijo && typeof hijo === "object" ? hijo as Record<string, unknown> : undefined;
}

/** Un nodo de texto de WhatsApp: a veces `{text}`, a veces la cadena pelada. */
function texto(nodo: unknown): string | null {
  if (typeof nodo === "string") return nodo === "" ? null : nodo;
  const valor = (nodo as { text?: unknown } | undefined)?.text;
  return typeof valor === "string" && valor !== "" ? valor : null;
}

/**
 * Nodos que acompañan a un mensaje sin ser el mensaje.
 *
 * Si un sobre no trae NADA más que estos, no ha pasado nada que contar: son
 * datos de cifrado y de contexto. Llegaban al hilo como «mensaje no
 * compatible», y eran la mitad de los que aparecían así.
 */
const SIN_CONTENIDO = new Set([
  "messageContextInfo", "senderKeyDistributionMessage", "deviceSentMessage",
  /*
   * La cabecera de un álbum y el registro de una llamada no llevan contenido
   * propio: las fotos del álbum llegan después una a una, y la llamada ya va
   * por su propio evento (`call.received`). Enseñarlos en el hilo era pintar
   * dos veces lo mismo, y encima como ilegible.
   */
  "albumMessage", "call",
  /*
   * El paquete con el historial que se comparte al entrar en un grupo. Es un
   * fichero de mensajes, no algo que leer; el aviso que lo acompaña
   * (`messageHistoryNotice`) es el que se enseña.
   */
  "messageHistoryBundle",
]);

/** `true` si el sobre no lleva nada que una persona pueda leer. */
export function esVacio(m: WAMessage): boolean {
  const msg = contenido(m);
  if (!msg) return true;
  return Object.keys(msg).every((k) => SIN_CONTENIDO.has(k));
}

/**
 * Unos bytes del protocolo, en base64, vengan como vengan.
 *
 * WhatsApp los entrega como `Uint8Array`, pero el nodo original se guarda tal
 * cual en la base y al releerlo de JSON ya son una cadena en base64. Tratar la
 * cadena como bytes la codifica otra vez: la clave sale distinta, el voto no
 * abre, y no hay ningún error que lo diga. Pasó, y por eso esto existe.
 */
export function enBase64(v: Uint8Array | string | null | undefined): string | null {
  if (!v) return null;
  return typeof v === "string" ? v : Buffer.from(v).toString("base64");
}

/** Los nodos en que llega una encuesta. Son la misma con distinto número de versión. */
const NODOS_DE_ENCUESTA = [
  "pollCreationMessage", "pollCreationMessageV2", "pollCreationMessageV3",
  "pollCreationMessageV5", "pollCreationMessageV6",
] as const;

interface NodoDeEncuesta {
  name?: string;
  options?: { optionName?: string; optionHash?: string }[];
  selectableOptionsCount?: number;
  hideParticipantName?: boolean | null;
  endTime?: unknown;
}

function nodoDeEncuesta(msg: Record<string, unknown> | null): NodoDeEncuesta | null {
  if (!msg) return null;
  // La V4 es la única que viene envuelta en otra.
  const v4 = (msg["pollCreationMessageV4"] as { message?: Record<string, unknown> } | undefined)?.message;
  if (v4) return nodoDeEncuesta(v4);
  const campo = NODOS_DE_ENCUESTA.find((n) => msg[n]);
  return campo ? msg[campo] as NodoDeEncuesta : null;
}

/** La pregunta y las opciones de una encuesta, de su nodo original. */
export function encuestaDe(m: { message?: unknown }): {
  question: string; options: string[]; secret: string | null; multiple: boolean;
  /** La huella de cada opción cuando WhatsApp la manda: en una con fotos no es la del nombre. */
  huellas: (string | null)[] | null;
  /** Si pide que no se vea quién vota qué. */
  anonima: boolean;
  /** Cuándo deja de admitir votos. */
  cierra: Date | null;
} | null {
  const nodo = nodoDeEncuesta(contenido(m));
  if (!nodo) return null;
  const opciones = (nodo.options ?? []).filter((o) => o.optionName);
  const huellas = opciones.map((o) => o.optionHash || null);
  const fin = Number(String(nodo.endTime ?? 0));
  return {
    question: nodo.name ?? "",
    options: opciones.map((o) => o.optionName!),
    /*
     * El secreto puede ir fuera o dentro del envoltorio. En un chat con
     * mensajes temporales la encuesta va dentro de otro y el secreto se queda
     * fuera: mirando solo dentro, sus votos no se abrían nunca.
     */
    secret: enBase64(getMessageSecret(m.message as never)),
    /*
     * `0` significa «tantas como quieras», no «ninguna». Es lo que WhatsApp
     * pone en una encuesta de opción múltiple, y leerlo al revés enseñaría
     * «elige una» en una donde se pueden elegir varias.
     */
    multiple: (nodo.selectableOptionsCount ?? 0) !== 1,
    huellas: huellas.some((h) => h !== null) ? huellas : null,
    anonima: nodo.hideParticipantName === true,
    // Sin plazo es cero o nada. WhatsApp mezcla segundos y milisegundos según el campo.
    cierra: fin > 0 ? new Date(fin < 1e12 ? fin * 1000 : fin) : null,
  };
}

/**
 * A quién menciona un mensaje.
 *
 * Como la cita, vive en el `contextInfo` del nodo del contenido y no arriba.
 * Se devuelven las direcciones tal cual: el número que aparece en el texto es
 * la parte de usuario de cada una, y emparejarlos es cosa de quien pinte.
 */
export function extractMentions(m: WAMessage): string[] {
  const msg = contenido(m);
  if (!msg) return [];
  const tipo = getContentType(msg as never);
  if (!tipo) return [];
  const ctx = (msg[tipo] as { contextInfo?: { mentionedJid?: unknown } } | undefined)
    ?.contextInfo;
  const lista = ctx?.mentionedJid;
  return Array.isArray(lista)
    ? [...new Set(lista.filter((x): x is string => typeof x === "string" && x.includes("@")))]
    : [];
}

/** El servidor de medios de WhatsApp, el mismo que usa Baileys por defecto. */
export const HOST_DE_MEDIOS = "mmg.whatsapp.net";

/**
 * De qué servidor bajar un fichero, a partir de su campo `url`.
 *
 * Solo se fía de una URL COMPLETA —servidor y ruta— de WhatsApp. Un servidor
 * sin ruta («https://a.whatsapp.net») es un relleno que no sirve ficheros: se
 * vio en 106 stickers, todos sin descargar. Ante la duda, el de siempre.
 */
export function hostDeMedio(url: string | null | undefined): string {
  if (!url) return HOST_DE_MEDIOS;
  try {
    const u = new URL(url);
    const completa = u.pathname.length > 1;
    const deWhatsApp = u.hostname === "whatsapp.net" || u.hostname.endsWith(".whatsapp.net");
    return completa && deWhatsApp && u.protocol === "https:" ? u.host : HOST_DE_MEDIOS;
  } catch {
    return HOST_DE_MEDIOS;
  }
}

/** El nodo del fichero de un mensaje: imagen, vídeo, audio, documento o sticker. */
export function nodoDeMedio(m: WAMessage): {
  url?: string | null; directPath?: string | null; mediaKey?: unknown;
} | null {
  const c = normalizeMessageContent(m.message ?? undefined) as Record<string, unknown> | undefined;
  if (!c) return null;
  for (const campo of ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage", "ptvMessage"]) {
    const n = c[campo];
    if (n && typeof n === "object") return n as { url?: string; directPath?: string; mediaKey?: unknown };
  }
  return null;
}

/**
 * Lo que hace falta para CITAR un fichero como lo cita WhatsApp.
 *
 * Una foto o un vídeo de WhatsApp lleva dentro una miniatura JPEG diminuta
 * (`jpegThumbnail`): es lo que el teléfono enseña en la cita, sin descargar
 * nada. Un audio no tiene imagen, tiene duración; un documento, nombre. Sirve
 * igual para el mensaje original guardado y para la copia que viaja dentro de
 * la respuesta. Lo que no reconoce lo devuelve vacío.
 */
export function detallesDeMedio(message: object | null | undefined): {
  thumb: string | null; seconds: number | null; ptt: boolean; fileName: string | null;
} {
  const vacio = { thumb: null, seconds: null, ptt: false, fileName: null };
  if (!message) return vacio;
  const m = (normalizeMessageContent(message as never) ?? message) as Record<string, unknown>;
  const tipo = getContentType(m as never);
  const nodo = tipo ? (m[tipo] as Record<string, unknown> | undefined) : undefined;
  if (!nodo || typeof nodo !== "object") return vacio;
  const seconds = Number(nodo["seconds"]);
  return {
    thumb: enBase64(nodo["jpegThumbnail"] as Uint8Array | string | undefined),
    seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
    ptt: nodo["ptt"] === true,
    fileName: typeof nodo["fileName"] === "string" ? nodo["fileName"] : null,
  };
}

/** La copia del citado que viaja dentro de una respuesta, si la trae. */
export function citadoDe(message: object | null | undefined): object | null {
  if (!message) return null;
  const m = (normalizeMessageContent(message as never) ?? message) as Record<string, unknown>;
  const tipo = getContentType(m as never);
  const ctx = tipo
    ? (m[tipo] as { contextInfo?: { quotedMessage?: object } } | undefined)?.contextInfo
    : undefined;
  return ctx?.quotedMessage ?? null;
}

/**
 * A qué mensaje responde, si responde a alguno.
 *
 * WhatsApp manda la cita COMPLETA dentro del mensaje que responde: el
 * identificador del original, quién lo escribió y una copia de su contenido.
 * Eso es lo que permite enseñar la cita de un mensaje que nunca pasó por aquí
 * —de antes de enlazar la línea, o de una conversación que no se sincronizó—,
 * y es por lo que se guarda la copia y no solo el identificador.
 *
 * El `contextInfo` no está arriba: vive dentro del nodo del contenido, y cada
 * tipo tiene el suyo. Qué nodo es lo dice Baileys con `getContentType`.
 */
export function extractReply(m: WAMessage): {
  id: string; author: string | null; kind: MessageKind; text: string | null;
} | null {
  const msg = contenido(m);
  if (!msg) return null;
  const tipo = getContentType(msg as never);
  if (!tipo) return null;
  const ctx = (msg[tipo] as { contextInfo?: Contexto } | undefined)?.contextInfo;
  if (!ctx?.stanzaId) return null;

  const citado = ctx.quotedMessage ?? null;
  return {
    id: ctx.stanzaId,
    author: ctx.participant ?? null,
    kind: citado ? messageKind({ message: citado } as WAMessage) : "unknown",
    text: extractText(citado),
  };
}

type Contexto = {
  stanzaId?: string | null;
  participant?: string | null;
  quotedMessage?: object | null;
};

export function messageKind(m: WAMessage): MessageKind {
  const msg = contenido(m);
  if (!msg) return "unknown";
  if (msg["conversation"] || msg["extendedTextMessage"]) return "text";
  if (msg["groupInviteMessage"] || msg["eventMessage"]) return "text";
  if (msg["imageMessage"]) return "image";
  if (msg["videoMessage"] || msg["ptvMessage"]) return "video";
  if (msg["audioMessage"]) return "audio";
  if (msg["documentMessage"]) return "document";
  if (msg["stickerMessage"]) return "sticker";
  if (msg["locationMessage"] || msg["liveLocationMessage"]) return "location";
  if (msg["contactMessage"] || msg["contactsArrayMessage"]) return "contact";
  if (nodoDeEncuesta(msg)) return "poll";
  if (msg["reactionMessage"]) return "reaction";
  if (msg["protocolMessage"]) return "system";
  // Fijar un mensaje y compartir el historial con quien entra: avisos.
  if (msg["pinInChatMessage"] || msg["messageHistoryNotice"]) return "notice";
  // Plantillas e interactivos: lo que manda una empresa. Son mensajes de
  // verdad, con texto y botones, y se trataban como ilegibles.
  if (msg["templateMessage"] || msg["interactiveMessage"]) return "template";
  if (msg["buttonsMessage"]) return "buttons";
  if (msg["listMessage"]) return "list";
  // Una respuesta a un botón es, para el hilo, lo que esa persona contestó.
  if (
    msg["templateButtonReplyMessage"] || msg["buttonsResponseMessage"]
    || msg["listResponseMessage"] || msg["interactiveResponseMessage"]
  ) return "text";
  return "unknown";
}
