import { and, eq, inArray, or, sql } from "drizzle-orm";
import { advanceState, deliveryStates, type DeliveryState, type EventEnvelope } from "@omni/shared";
import { groupInfoTable, messageReceiptTable, messageTable, type Database } from "@omni/db";
import type { Identidades } from "./identidades.js";
import { sinDispositivo, type Clave } from "./mensajes.js";
import { conReintentos, motivoDe } from "./reintentos.js";

interface Acuse { readonly participant: string; readonly state: DeliveryState; readonly at: number }

/** Desde qué estados se avanza a uno. Un acuse tardío no hace retroceder a un mensaje. */
const anterioresA = (state: DeliveryState): DeliveryState[] =>
  deliveryStates.filter((s) => s !== state && advanceState(s, state) === state);

const avance = (s: DeliveryState): number => deliveryStates.indexOf(s);

/**
 * Hasta dónde ha llegado cada mensaje nuestro.
 *
 * En un chat de dos, un acuse es el estado del mensaje. En un grupo cada
 * persona acusa por su lado, y WhatsApp solo enseña el doble check cuando lo
 * tienen TODOS y el azul cuando lo han leído todos. Se daba por leído con el
 * primero que lo abría.
 *
 * Los de un grupo se juntan un momento antes de guardarlos: un mensaje en uno
 * de cincuenta son cien acuses en unos segundos, y así son unas pocas
 * escrituras y unos pocos avisos en vez de cien de cada.
 */
export class Acuses {
  readonly #db: Database;
  readonly #identidades: Identidades;
  readonly #publicar: (e: EventEnvelope) => Promise<void>;
  readonly #esperaMs: number;
  /** De cada mensaje de grupo, lo último de cada persona sin guardar todavía. */
  readonly #pendientes = new Map<string, { sobre: EventEnvelope; de: Map<string, Acuse> }>();
  #reloj: NodeJS.Timeout | null = null;
  #guardando: Promise<void> = Promise.resolve();

  constructor(
    db: Database, identidades: Identidades, publicar: (e: EventEnvelope) => Promise<void>, esperaMs = 1000,
  ) {
    this.#db = db;
    this.#identidades = identidades;
    this.#publicar = publicar;
    this.#esperaMs = esperaMs;
  }

  async recibir(e: EventEnvelope): Promise<EventEnvelope | null> {
    const d = e.data as {
      key?: Clave; state?: DeliveryState; at?: number; participant?: string; clientMessageId?: string;
      reason?: string; error?: string;
    };
    if (!d.key?.id || !d.state) return null;
    if (d.participant && d.key.remoteJid?.endsWith("@g.us")) {
      await this.#anotar(e, d.key.id, { participant: d.participant, state: d.state, at: d.at ?? e.timestamp });
      return null;
    }

    const motivo = d.reason ?? d.error;
    /*
     * Por los dos identificadores: el acuse puede llegar antes de que el envío
     * apunte el que le dio la red, y entonces solo se le conoce por el nuestro.
     */
    const [fila] = await this.#db.update(messageTable)
      .set({ state: d.state, ...(d.state === "failed" && motivo ? { failureReason: motivo } : {}) })
      .where(and(
        eq(messageTable.lineId, e.lineId), eq(messageTable.fromMe, true),
        inArray(messageTable.state, anterioresA(d.state)),
        or(
          eq(messageTable.providerMessageId, d.key.id),
          d.clientMessageId ? eq(messageTable.clientMessageId, d.clientMessageId) : undefined,
        ),
      ))
      .returning({ chatId: messageTable.chatId, clientMessageId: messageTable.clientMessageId });
    if (!fila) return null;
    return {
      ...e,
      data: {
        ...d, chatId: fila.chatId,
        ...(fila.clientMessageId ? { clientMessageId: fila.clientMessageId } : {}),
        ...(motivo ? { reason: motivo } : {}),
      },
    };
  }

  async #anotar(sobre: EventEnvelope, id: string, acuse: Acuse): Promise<void> {
    const participant = await this.#identidades.persona(sobre.lineId, sinDispositivo(acuse.participant));
    const clave = `${sobre.lineId}|${id}`;
    const suyo = this.#pendientes.get(clave) ?? { sobre, de: new Map<string, Acuse>() };
    const previo = suyo.de.get(participant);
    if (!previo || avance(previo.state) < avance(acuse.state)) suyo.de.set(participant, { ...acuse, participant });
    this.#pendientes.set(clave, suyo);

    this.#reloj ??= setTimeout(() => { void this.vaciar(); }, this.#esperaMs);
  }

  /** Guarda ya lo que haya juntado. */
  async vaciar(): Promise<void> {
    if (this.#reloj) clearTimeout(this.#reloj);
    this.#reloj = null;
    const lote = [...this.#pendientes.values()];
    this.#pendientes.clear();
    // Una tanda detrás de otra: las dos pueden traer acuses del mismo mensaje.
    this.#guardando = this.#guardando.then(async () => {
      for (const { sobre, de } of lote) {
        await conReintentos(() => this.#guardar(sobre, [...de.values()])).catch((error: unknown) => {
          console.error("no se pudieron guardar los acuses de un mensaje de grupo",
            { lineId: sobre.lineId, err: motivoDe(error) });
        });
      }
    });
    await this.#guardando;
  }

  async #guardar(sobre: EventEnvelope, acuses: readonly Acuse[]): Promise<void> {
    const { lineId } = sobre;
    const { key, clientMessageId } = sobre.data as { key: Clave; clientMessageId?: string };
    const [m] = await this.#db
      .select({
        id: messageTable.id, chatId: messageTable.chatId,
        state: messageTable.state, clientMessageId: messageTable.clientMessageId, miembros: groupInfoTable.size,
      })
      .from(messageTable)
      .leftJoin(groupInfoTable, and(
        eq(groupInfoTable.lineId, messageTable.lineId), eq(groupInfoTable.address, messageTable.chatId)))
      .where(and(eq(messageTable.lineId, lineId), eq(messageTable.fromMe, true), or(
        eq(messageTable.providerMessageId, key.id),
        clientMessageId ? eq(messageTable.clientMessageId, clientMessageId) : undefined,
      )))
      .limit(1);
    // Ya leído por todos no puede ir a más: lo que llegue repite lo que se sabe.
    if (!m || m.state === "read" || m.state === "played" || m.state === "failed") return;

    const columna = (f: (a: Acuse) => string) => sql.param(acuses.map(f));
    await this.#db.execute(sql`
      INSERT INTO ${messageReceiptTable} (line_id, provider_message_id, participant, state, at)
      SELECT ${lineId}, ${key.id}, v.participant, v.state, v.at::timestamptz
      FROM unnest(${columna((a) => a.participant)}::text[], ${columna((a) => a.state)}::text[],
                  ${columna((a) => new Date(a.at).toISOString())}::text[]) AS v(participant, state, at)
      ON CONFLICT (line_id, provider_message_id, participant) DO UPDATE
        SET state = excluded.state, at = excluded.at
        WHERE array_position(${sql.param([...deliveryStates])}::text[], message_receipt.state)
            < array_position(${sql.param([...deliveryStates])}::text[], excluded.state)`);

    const de = and(eq(messageReceiptTable.lineId, lineId), eq(messageReceiptTable.providerMessageId, key.id));
    const estados = await this.#db.select({ state: messageReceiptTable.state }).from(messageReceiptTable).where(de);
    const conAlMenos = (s: DeliveryState): number => estados.filter((r) => avance(r.state) >= avance(s)).length;
    // Todos menos nosotros. Sin saber cuántos son, basta con uno: es lo que hay.
    const esperados = Math.max(1, (m.miembros ?? 0) - 1);
    const state = conAlMenos("read") >= esperados ? "read" as const
      : conAlMenos("delivered") >= esperados ? "delivered" as const : m.state;

    if (state !== m.state) {
      await this.#db.update(messageTable).set({ state })
        .where(and(eq(messageTable.lineId, lineId), eq(messageTable.id, m.id),
          inArray(messageTable.state, anterioresA(state))));
    }
    await this.#publicar({
      ...sobre,
      data: {
        key, chatId: m.chatId, state, at: Math.max(...acuses.map((a) => a.at)),
        ...(m.clientMessageId ? { clientMessageId: m.clientMessageId } : {}),
        receipts: acuses,
      },
    });
    // No queda nada que esperar: el resultado ya está en el mensaje. Si no se
    // pueden tirar ahora, los tira el mantenimiento.
    if (state === "read") await this.#db.delete(messageReceiptTable).where(de).catch(() => {});
  }
}
