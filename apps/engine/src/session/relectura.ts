import { and, eq, isNotNull } from "drizzle-orm";
import {
  abrirCifrado, esCifrado, esVacio, extractText, mensajeGuardado, messageKind, type Hecho,
} from "@omni/channels";
import type { Kv } from "@omni/platform";
import { lineTable, messageTable, type Database } from "@omni/db";
import type { Identidades } from "./identidades.js";
import { sinNulos, type Mensajes } from "./mensajes.js";
import { motivoDe } from "./reintentos.js";

/**
 * Qué lector los leyó por última vez. Se sube cuando el lector de WhatsApp
 * aprende algo nuevo, y entonces se repasa lo guardado una vez más.
 */
const LECTOR = 2;

export interface RelecturaDeps {
  readonly db: Database;
  readonly kv: Kv;
  readonly identidades: Identidades;
  readonly mensajes: Mensajes;
  /** Cuenta lo que se ha descubierto, por el camino de siempre. */
  readonly aplicar: (hecho: Hecho, lineId: string) => Promise<void>;
  /** Vuelve a pedir el fichero de un mensaje que ahora se sabe que lo lleva. */
  readonly pedirFichero: (lineId: string, messageId: string) => Promise<unknown>;
}

/**
 * Vuelve a leer lo que en su día se guardó como «mensaje no compatible».
 *
 * WhatsApp estrena tipos de mensaje y la librería tarda en conocerlos. Mientras
 * tanto se guardan sin entenderlos, pero ENTEROS: cuando se aprende a leerlos
 * basta con volver a mirar el original. Así aparecieron los stickers con
 * sonido, y las reacciones cifradas de los grupos de avisos, que son casi todo
 * lo que salía como no compatible.
 *
 * Se hace una vez por versión del lector: recorre la tabla entera, y repetirlo
 * en cada arranque era leer todos los mensajes para no encontrar nada.
 */
export async function releerIncompatibles(deps: RelecturaDeps): Promise<{ leidos: number; ocultos: number }> {
  const { db, kv } = deps;
  const marca = `relectura:${LECTOR}`;
  if (await kv.get(marca)) return { leidos: 0, ocultos: 0 };

  const filas = await db
    .select({
      id: messageTable.id, lineId: messageTable.lineId,
      raw: messageTable.raw, propia: lineTable.address,
    })
    .from(messageTable)
    .innerJoin(lineTable, eq(lineTable.id, messageTable.lineId))
    .where(and(eq(messageTable.kind, "unknown"), isNotNull(messageTable.raw)));

  const cuenta = { leidos: 0, ocultos: 0 };
  for (const f of filas) {
    try {
      const { leido, oculto } = await releer(deps, f);
      if (leido) cuenta.leidos++;
      if (oculto) cuenta.ocultos++;
    } catch (error) {
      // Una que no hay manera de leer no puede dejar sin repasar a las demás.
      console.warn("no se pudo releer un mensaje", { lineId: f.lineId, id: f.id, err: motivoDe(error) });
    }
  }

  await kv.set(marca, new Date().toISOString());
  return cuenta;
}

async function releer(
  deps: RelecturaDeps, f: { id: string; lineId: string; raw: unknown; propia: string | null },
): Promise<{ leido?: boolean; oculto?: boolean }> {
  const m = mensajeGuardado(f.raw);
  // De otro transporte: este lector solo entiende los de Baileys.
  if (!m) return {};
  const guardar = (cambio: Partial<typeof messageTable.$inferInsert>) => deps.db.update(messageTable).set(cambio)
    .where(and(eq(messageTable.lineId, f.lineId), eq(messageTable.id, f.id)));

  if (esCifrado(m) || esVacio(m)) {
    const lectura = esCifrado(m) && f.propia ? await abrirCifrado(m, {
      yo: { id: f.propia, lid: await deps.identidades.gemela(f.lineId, f.propia) },
      original: async (key) => mensajeGuardado(await deps.mensajes.crudo(f.lineId, {
        id: key.id!, chat: key.remoteJid!,
      })),
    }) : null;
    const hecho = lectura && "hecho" in lectura ? lectura.hecho : null;
    if (hecho) await deps.aplicar(hecho, f.lineId);
    // No es un mensaje: hablaba de otro. Se oculta del hilo y no se borra,
    // que la fila es la única copia de lo que llegó.
    await guardar({ kind: "system" });
    return { leido: hecho !== null, oculto: true };
  }

  const kind = messageKind(m);
  if (kind === "unknown") return {};
  const texto = extractText(m.message ?? null);
  await guardar({ kind, body: texto === null ? null : sinNulos(texto), failureReason: null });
  await deps.pedirFichero(f.lineId, f.id);
  return { leido: true };
}
