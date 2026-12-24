import { parseAddress, tryParseAddress, type Address } from "@omni/shared";
import type {
  ChatAnchorMessage, CommunityMetadata, GroupMetadata, NewsletterMetadata, Product,
} from "../port.js";

/** Las formas de Baileys —grupos, comunidades, productos, canales— traducidas a las del puerto. */

export function toGroupMetadata(meta: {
  id: string; subject: string; desc?: string | null | undefined;
  owner?: string | null | undefined; creation?: number | null | undefined;
  participants: { id: string; admin?: string | null | undefined }[];
}): GroupMetadata {
  return {
    address: parseAddress(meta.id),
    subject: meta.subject,
    ...(meta.desc ? { description: meta.desc } : {}),
    ...(meta.owner ? { owner: parseAddress(meta.owner) } : {}),
    participants: meta.participants.map((p) => ({
      address: parseAddress(p.id),
      role: p.admin === "superadmin" ? "superadmin" : p.admin === "admin" ? "admin" : "member",
    })),
    ...(meta.creation ? { createdAt: meta.creation * 1000 } : {}),
  };
}

/** La forma de Baileys para una comunidad, traducida a la nuestra. */
export function toCommunityMetadata(
  meta: { id: string; subject?: string; desc?: string; owner?: string; size?: number },
  enlazados: readonly { id?: string; subject?: string; size?: number }[],
): CommunityMetadata {
  const dueno = meta.owner ? tryParseAddress(meta.owner) : null;
  return {
    address: parseAddress(meta.id),
    subject: meta.subject ?? "",
    ...(meta.desc ? { description: meta.desc } : {}),
    ...(dueno ? { owner: dueno } : {}),
    linkedGroups: enlazados
      .filter((g) => g.id)
      .map((g) => ({
        address: parseAddress(String(g.id)),
        subject: g.subject ?? "",
        ...(g.size !== undefined ? { size: g.size } : {}),
      })),
    ...(meta.size !== undefined ? { size: meta.size } : {}),
  };
}

/** La forma de Baileys para un producto, traducida a la nuestra. */
export function toProduct(p: {
  id: string; name: string; description: string; price: number; currency: string;
  retailerId?: string; url?: string; isHidden?: boolean; availability?: string;
  imageUrls?: Record<string, string>; reviewStatus?: Record<string, string>;
}): Product {
  return {
    id: String(p.id), name: p.name, description: p.description,
    price: p.price, currency: p.currency,
    ...(p.retailerId ? { retailerId: p.retailerId } : {}),
    ...(p.url ? { url: p.url } : {}),
    imageUrls: Object.values(p.imageUrls ?? {}),
    ...(p.isHidden !== undefined ? { hidden: p.isHidden } : {}),
    ...(p.availability ? { availability: p.availability } : {}),
    ...(Object.values(p.reviewStatus ?? {})[0]
      ? { reviewStatus: Object.values(p.reviewStatus ?? {})[0] }
      : {}),
  };
}

/** Los últimos mensajes en la forma que pide `chatModify`. */
export function anclaBaileys(
  chat: Address, anchor: readonly ChatAnchorMessage[],
): { key: { id: string; remoteJid: string; fromMe: boolean }; messageTimestamp: number }[] {
  return anchor.map((m) => ({
    key: { id: m.providerMessageId, remoteJid: chat.value, fromMe: m.fromMe },
    messageTimestamp: Math.floor(m.timestamp / 1000),
  }));
}

/**
 * Un texto de canal tal como llega.
 *
 * Los tipos publicados de Baileys dicen cadena; lo que devuelve en ejecución es
 * `{ text }`. Se aceptan las dos en vez de fiarse de los tipos: fiarse fue lo
 * que dejó los canales sin nombre.
 */
type TextoDeCanal = string | { text?: string } | null | undefined;

function textoDeCanal(v: TextoDeCanal): string | undefined {
  if (typeof v === "string") return v || undefined;
  return v?.text || undefined;
}

/**
 * La forma de Baileys para un canal, traducida a la nuestra.
 *
 * Baileys devuelve DOS formas según la llamada. Crear un canal da la plana
 * (`name`, `subscribers`); leer uno que ya existe da la respuesta cruda del
 * servidor (`thread_metadata.name.text`, `subscribers_count` como cadena).
 * Esto solo leía la plana, así que todo canal existente salía con el nombre
 * vacío: se vio en un canal real que no había forma de que tuviera título.
 */
export function toNewsletterMetadata(m: {
  id: string; name?: string; description?: string; invite?: string;
  subscribers?: number; verification?: string; creation_time?: number;
  thread_metadata?: {
    name?: TextoDeCanal; description?: TextoDeCanal; invite?: string;
    subscribers_count?: string | number; verification?: string;
    creation_time?: string | number;
  };
  viewer_metadata?: { role?: string } | null;
}): NewsletterMetadata {
  const hilo = m.thread_metadata;
  const nombre = m.name ?? textoDeCanal(hilo?.name) ?? "";
  const descripcion = m.description ?? textoDeCanal(hilo?.description);
  const invitacion = m.invite ?? hilo?.invite;
  const seguidores = m.subscribers ?? (hilo?.subscribers_count !== undefined
    ? Number(hilo.subscribers_count) : undefined);
  const verificacion = m.verification ?? hilo?.verification;
  const creado = m.creation_time ?? (hilo?.creation_time !== undefined
    ? Number(hilo.creation_time) : undefined);
  const rol = m.viewer_metadata?.role?.toLowerCase();

  return {
    address: parseAddress(m.id),
    name: nombre,
    ...(descripcion ? { description: descripcion } : {}),
    ...(invitacion ? { inviteCode: invitacion } : {}),
    ...(typeof seguidores === "number" && Number.isFinite(seguidores)
      ? { subscribers: seguidores } : {}),
    ...(verificacion ? { verified: verificacion === "VERIFIED" } : {}),
    ...(rol === "owner" || rol === "admin" || rol === "subscriber" || rol === "guest"
      ? { role: rol }
      : {}),
    ...(creado && Number.isFinite(creado) ? { createdAt: creado * 1000 } : {}),
  };
}
