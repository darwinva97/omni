import { and, eq, inArray } from "drizzle-orm";
import {
  agruparReacciones, contarVotos, nombreVisible, REACTOR_DESCONOCIDO,
  type EncuestaContada, type Reaccion, type ReaccionAgrupada,
} from "@omni/shared";
import type { DbHandle } from "./client.js";
import { fichasDe } from "./nombres.js";
import {
  identityMapTable, lineTable, pollTable, pollVoteTable, reactionTable,
} from "./schema/index.js";

type Db = DbHandle["db"];

/**
 * Lo que se cuelga de los mensajes de un hilo: sus reacciones y sus votos.
 *
 * Lo usan la API, al cargar la conversación, y el motor, en el evento en vivo.
 * Es la MISMA cuenta en los dos sitios: antes la API la sacaba de la base y el
 * panel la llevaba por su lado sumando avisos, y al recargar cambiaba.
 */

/** Las direcciones de la propia línea: su teléfono y, cuando se sabe, su LID. */
export async function direccionesDeLinea(db: Db, lineId: string): Promise<Set<string>> {
  const filas = await db
    .select({ address: lineTable.address, lid: identityMapTable.lid })
    .from(lineTable)
    .leftJoin(identityMapTable, and(
      eq(identityMapTable.lineId, lineTable.id), eq(identityMapTable.phone, lineTable.address),
    ))
    .where(eq(lineTable.id, lineId));
  return new Set(filas.flatMap((f) => [f.address, f.lid]).filter((a): a is string => a !== null));
}

/** Quién es cada dirección y cómo se llama. El teléfono, si se sabe; si no, lo que haya. */
async function personasDe(
  db: Db, lineId: string, direcciones: readonly string[],
): Promise<{ persona: (direccion: string) => string; nombres: Map<string, string> }> {
  const fichas = await fichasDe(db, lineId, direcciones);
  const persona = (a: string): string => fichas.get(a)?.phone ?? a;
  return {
    persona,
    nombres: new Map([...fichas].map(([a, f]) => [persona(a), nombreVisible({ address: persona(a), ...f })])),
  };
}

/**
 * De cada persona, lo último.
 *
 * WhatsApp nombra a la misma por su teléfono o por su LID, y puede haber
 * llegado una cosa por cada uno antes de saber que eran la misma: salía dos
 * veces. Se junta al LEER y no al guardar, y así vale también para quien se
 * descubre después.
 */
function ultimaDeCada<T extends { readonly at: Date }>(filas: readonly T[], quien: (f: T) => string): T[] {
  const ultimas = new Map<string, T>();
  for (const f of filas) {
    const previa = ultimas.get(quien(f));
    if (!previa || previa.at <= f.at) ultimas.set(quien(f), f);
  }
  return [...ultimas.values()];
}

/** Las reacciones de varios mensajes, por su identificador de la red. Los que no tienen no salen. */
export async function reaccionesDe(
  db: Db, lineId: string, ids: readonly string[],
): Promise<Map<string, ReaccionAgrupada[]>> {
  if (ids.length === 0) return new Map();
  const filas = await db
    .select({
      id: reactionTable.providerMessageId, reactor: reactionTable.reactor,
      emoji: reactionTable.emoji, at: reactionTable.at,
    })
    .from(reactionTable)
    .where(and(eq(reactionTable.lineId, lineId), inArray(reactionTable.providerMessageId, [...ids])));
  if (filas.length === 0) return new Map();

  const sinAutor = (f: { reactor: string }): boolean => f.reactor.startsWith(REACTOR_DESCONOCIDO);
  const { persona, nombres } = await personasDe(db, lineId,
    [...new Set(filas.filter((f) => !sinAutor(f) && f.reactor.includes("@")).map((f) => f.reactor))]);

  const porMensaje = new Map<string, typeof filas>();
  for (const f of filas) {
    const lista = porMensaje.get(f.id);
    if (lista) lista.push(f); else porMensaje.set(f.id, [f]);
  }

  const agrupadas = new Map<string, ReaccionAgrupada[]>();
  for (const [id, suyas] of porMensaje) {
    const deAlguien = ultimaDeCada(suyas.filter((f) => !sinAutor(f)), (f) => persona(f.reactor));
    /*
     * Una sin autor es de cuando se apuntaba mal, y era la última del mensaje.
     * En cuanto hay una de verdad podría ser de la misma persona: contar las
     * dos la duplicaría.
     */
    const buenas: Reaccion[] = (deAlguien.length > 0 ? deAlguien : suyas)
      .map((f) => ({ reactor: persona(f.reactor), emoji: f.emoji, at: f.at }));
    const lista = agruparReacciones(buenas, nombres);
    if (lista.length > 0) agrupadas.set(id, lista);
  }
  return agrupadas;
}

/** Las encuestas de varios mensajes con sus votos contados, por su identificador de la red. */
export async function encuestasDe(
  db: Db, lineId: string, ids: readonly string[],
): Promise<Map<string, EncuestaContada>> {
  if (ids.length === 0) return new Map();
  const encuestas = await db.select().from(pollTable)
    .where(and(eq(pollTable.lineId, lineId), inArray(pollTable.providerMessageId, [...ids])));
  if (encuestas.length === 0) return new Map();

  const [votos, propias] = await Promise.all([
    db.select().from(pollVoteTable).where(inArray(pollVoteTable.pollId, encuestas.map((e) => e.id))),
    direccionesDeLinea(db, lineId),
  ]);
  const [yo] = propias;
  const { persona, nombres } = await personasDe(db, lineId,
    [...new Set(votos.map((v) => v.voter).filter((v) => !propias.has(v)))]);
  const quien = (v: { voter: string }): string => (propias.has(v.voter) ? yo! : persona(v.voter));

  return new Map(encuestas.map((e) => [
    e.providerMessageId,
    contarVotos(
      e,
      ultimaDeCada(votos.filter((v) => v.pollId === e.id), quien)
        .map((v) => ({ voter: quien(v), selected: v.selected })),
      propias, nombres,
    ),
  ]));
}
