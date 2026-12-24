import type { Chat } from "./api";
import { conNombres, nombresDeContactos, resumen } from "./formato";

/**
 * La lista de conversaciones: entra un evento, sale la lista como queda.
 *
 * Como `hilo.ts`: funciones puras, y la misma lista si nada cambia. Los
 * pendientes los cuenta el servidor y vienen en el evento; el panel los sumaba
 * por su lado y no coincidían con los que salían al recargar.
 */

type Datos = Readonly<Record<string, unknown>>;

/** De qué conversación habla un evento: donde el motor lo guardó, si lo dice. */
export function chatDelEvento(d: Datos): string | null {
  const key = (d["key"] ?? {}) as { remoteJid?: string };
  const chat = d["chatId"] ?? key.remoteJid ?? d["chat"];
  return typeof chat === "string" ? chat : null;
}

/** Si un evento es un mensaje de verdad, de los que mueven la lista. */
export function esMensaje(evento: string, d: Datos): boolean {
  return (evento === "message.received" || evento === "message.sent")
    && d["kind"] !== "reaction" && d["kind"] !== "system";
}

/** Lo que se lee de un mensaje sin abrirlo: en la lista y en el aviso. */
export function adelanto(d: Datos): string {
  const kind = String(d["kind"] ?? "text");
  if (kind === "contact") {
    // whatsapp-web.js manda la tarjeta entera como texto: se nombra por quién es.
    const contactos = d["contacts"] as { name: string }[] | undefined;
    return resumen(kind, contactos?.length ? `Contacto: ${nombresDeContactos(contactos)}` : null);
  }
  const texto = typeof d["text"] === "string" ? d["text"] : null;
  return resumen(kind, texto && conNombres(texto, d["mentionNames"] as Record<string, string> | undefined));
}

const porReciente = (a: Chat, b: Chat): number => (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? "");

/**
 * La lista con las conversaciones recién pedidas, que son las `limite` últimas.
 *
 * Lo pedido manda. Si no llega al límite es que son todas, y las que no vengan
 * ya no existen; si lo llena, las demás siguen como estaban.
 */
export function ponerListaAlDia(chats: Chat[], pedidos: Chat[], limite: number): Chat[] {
  if (pedidos.length < limite) return pedidos;
  const vienen = new Set(pedidos.map((c) => c.address));
  return [...pedidos, ...chats.filter((c) => !vienen.has(c.address))].sort(porReciente);
}

/**
 * `mirando` es la conversación que se tiene delante: no acumula pendientes,
 * porque el contador avisaría de algo que ya se está leyendo.
 */
export function aplicarALista(chats: Chat[], evento: string, d: Datos, mirando: string | null): Chat[] {
  const direccion = chatDelEvento(d);
  const i = chats.findIndex((c) => c.address === direccion);
  if (i < 0) return chats;
  const chat = chats[i]!;
  const poner = (cambio: Partial<Chat>): Chat[] => {
    const cambia = Object.entries(cambio).some(([k, v]) => chat[k as keyof Chat] !== v);
    return cambia ? chats.map((c, n) => (n === i ? { ...c, ...cambio } : c)) : chats;
  };
  const pendientes = typeof d["unreadCount"] === "number" ? d["unreadCount"] : null;

  // Lo que se hace en el teléfono tiene que verse aquí al instante: silenciar
  // allí y que esto siga sonando es que el silencio no vale.
  if (evento === "chat.updated" || evento === "chat.archived") {
    const mudo = d["mutedUntil"];
    return poner({
      ...(mudo !== undefined ? { mutedUntil: mudo ? new Date(Number(mudo)).toISOString() : null } : {}),
      ...(typeof d["archived"] === "boolean" ? { archived: d["archived"] } : {}),
      ...(typeof d["pinned"] === "boolean" ? { pinned: d["pinned"] } : {}),
      ...(pendientes !== null ? { unreadCount: pendientes } : {}),
    });
  }
  if (evento === "chat.read") return poner({ unreadCount: pendientes ?? 0 });

  /*
   * Solo un mensaje DE VERDAD mueve la lista. Antes bastaba con cualquier
   * evento con dirección: un acuse o una reacción subían la conversación con
   * «Mensaje» de adelanto, el resumen de uno que no existe.
   */
  if (!esMensaje(evento, d)) return chats;
  const cuando = new Date(Number(d["timestamp"] ?? Date.now())).toISOString();
  const recibido = evento === "message.received";
  const sinLeer = chat.address === mirando ? 0
    : pendientes ?? (recibido ? chat.unreadCount + 1 : chat.unreadCount);
  // Lo pendiente de una reconexión llega tarde: cuenta, pero no es lo último.
  if (chat.lastMessageAt !== null && cuando < chat.lastMessageAt) return poner({ unreadCount: sinLeer });
  const lista = poner({ lastMessageAt: cuando, ultimo: adelanto(d), ultimoPropio: !recibido, unreadCount: sinLeer });
  return lista === chats ? chats : [...lista].sort(porReciente);
}
