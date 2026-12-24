import { and, eq, inArray, sql } from "drizzle-orm";
import { opcionesDeHuellas, type MessageSnapshot } from "@omni/channels";
import { REACTOR_PROPIO, type EventEnvelope } from "@omni/shared";
import {
  encuestasDe, messageTable, nombresDe, pollTable, pollVoteTable, reaccionesDe, reactionTable, type Database,
} from "@omni/db";
import type { Identidades } from "./identidades.js";
import { sinDispositivo, sinNulos, type Clave, type Mensajes, type Original } from "./mensajes.js";
import { conReintentos } from "./reintentos.js";

/** Quién hizo un cambio, si el transporte lo dice. */
interface Autor { readonly address: string; readonly alt?: string; readonly fromMe: boolean }

interface FilaDeReaccion { readonly id: string; readonly reactor: string; readonly emoji: string; readonly at: number }
interface FilaDeVoto { readonly poll: string; readonly voter: string; readonly selected: readonly number[]; readonly at: number }

const iso = (ms: number): string => new Date(ms).toISOString();

/** Lo último de cada clave. En una sentencia no se puede tocar dos veces la misma fila. */
function ultimas<T extends { readonly at: number }>(filas: readonly T[], clave: (f: T) => string): T[] {
  const m = new Map<string, T>();
  for (const f of filas) if ((m.get(clave(f))?.at ?? -Infinity) <= f.at) m.set(clave(f), f);
  return [...m.values()];
}

/**
 * Los cambios sobre un mensaje que ya existe: reacciones, votos, ediciones y
 * retiradas.
 *
 * Los cuatro siguen la misma regla. Se guarda el ESTADO —qué tiene puesto cada
 * persona, qué dice ahora el mensaje— y no la suma de los avisos, y manda la
 * hora de quien lo hizo y no la de llegada. Así da igual que un aviso llegue
 * dos veces, tarde o desordenado, que es como llegan.
 *
 * Cada uno devuelve el evento a publicar con el estado COMPLETO en que queda, o
 * `null` si no ha cambiado nada. Quien lo recibe sustituye lo que tenía y no
 * hace cuentas: es lo que impide que un contador suba y no baje nunca.
 */
export class CambiosDeMensajes {
  readonly #db: Database;
  readonly #identidades: Identidades;
  readonly #mensajes: Mensajes;

  constructor(db: Database, identidades: Identidades, mensajes: Mensajes) {
    this.#db = db;
    this.#identidades = identidades;
    this.#mensajes = mensajes;
  }

  // ────────────────────────────────────────────────────────────── reacciones

  async reaccion(e: EventEnvelope): Promise<EventEnvelope | null> {
    const d = e.data as {
      key?: Clave; emoji?: string; reactor?: string; reactorAlt?: string; fromMe?: boolean; at?: number;
    };
    // Un transporte que no dice quién: en un grupo no hay forma de saberlo, y
    // en un chat de dos es el otro.
    const quien = d.reactor ?? d.key?.participant ?? d.key?.remoteJid;
    if (!d.key?.id || (!d.fromMe && !quien)) return null;

    const reactor = d.fromMe
      ? REACTOR_PROPIO : await this.#identidades.persona(e.lineId, sinDispositivo(quien!), d.reactorAlt);
    const emoji = (d.emoji ?? "").trim();
    const at = d.at ?? e.timestamp;
    const { key } = d;
    const cambiadas = await this.#anotarReacciones(e.lineId, [{ id: key.id, reactor, emoji, at }]);
    if (cambiadas.size === 0) return null;

    return conReintentos(async () => ({
      ...e,
      data: {
        key, chatId: await this.#chatDe(e.lineId, key), emoji,
        reactor: d.fromMe ? d.reactor ?? null : reactor,
        reactorName: d.fromMe ? null : (await nombresDe(this.#db, e.lineId, [reactor])).get(reactor) ?? null,
        fromMe: d.fromMe ?? false, at,
        reacciones: (await reaccionesDe(this.#db, e.lineId, [key.id])).get(key.id) ?? [],
      },
    }));
  }

  /** Guarda unas reacciones y dice de qué mensajes cambió lo que se ve. */
  async #anotarReacciones(lineId: string, filas: readonly FilaDeReaccion[]): Promise<Set<string>> {
    const unicas = ultimas(filas, (f) => `${f.id}|${f.reactor}`);
    if (unicas.length === 0) return new Set();
    const columna = (f: (x: FilaDeReaccion) => string) => sql.param(unicas.map(f));
    /*
     * Gana la más reciente, y una igual a la que hay no se toca. La subconsulta
     * del final lee la fila como estaba ANTES: es lo que distingue el eco de
     * nuestra propia reacción de una reacción nueva.
     */
    const cambios = await this.#db.execute<{ id: string; emoji: string; antes: string | null }>(sql`
      INSERT INTO ${reactionTable} (line_id, provider_message_id, reactor, emoji, at)
      SELECT ${lineId}, v.id, v.reactor, v.emoji, v.at::timestamptz
      FROM unnest(${columna((f) => f.id)}::text[], ${columna((f) => f.reactor)}::text[],
                  ${columna((f) => f.emoji)}::text[], ${columna((f) => iso(f.at))}::text[])
        AS v(id, reactor, emoji, at)
      ON CONFLICT (line_id, provider_message_id, reactor) DO UPDATE
        SET emoji = excluded.emoji, at = excluded.at
        WHERE reaction.at < excluded.at OR (reaction.at = excluded.at AND reaction.emoji <> excluded.emoji)
      RETURNING provider_message_id AS id, emoji, (
        SELECT v.emoji FROM ${reactionTable} v
        WHERE v.line_id = reaction.line_id AND v.provider_message_id = reaction.provider_message_id
          AND v.reactor = reaction.reactor) AS antes`);
    return new Set([...cambios].filter((c) => (c.antes ?? "") !== c.emoji).map((c) => c.id));
  }

  // ─────────────────────────────────────────────────────────────────── votos

  async voto(e: EventEnvelope): Promise<EventEnvelope | null> {
    const d = e.data as {
      key?: Clave; poll?: { id?: string }; voter?: string; voterAlt?: string; fromMe?: boolean;
      /** La huella de cada opción marcada, que es lo que manda WhatsApp... */
      huellas?: readonly string[];
      /** ...o su nombre, en los transportes que ya lo dan resuelto. */
      selected?: readonly string[];
      at?: number;
    };
    const id = d.poll?.id ?? d.key?.id;
    if (!id || !d.voter) return null;
    const encuesta = await this.#encuesta(e.lineId, id);
    if (!encuesta) return null;

    const marcadas = d.huellas
      ? opcionesDeHuellas(d.huellas, encuesta.options, encuesta.optionHashes)
      : [...new Set((d.selected ?? []).map((o) => encuesta.options.indexOf(o)).filter((i) => i >= 0))].sort((a, b) => a - b);
    if (marcadas === null) {
      // Votó una opción que no tenemos. Guardarlo como vacío sería decir que
      // retiró su voto, y no lo ha hecho.
      console.warn("un voto marca una opción que no está en la encuesta", { lineId: e.lineId, poll: id });
      return null;
    }

    const voter = await this.#identidades.persona(e.lineId, sinDispositivo(d.voter), d.voterAlt);
    const at = d.at ?? e.timestamp;
    const cambiadas = await this.#anotarVotos([{ poll: encuesta.id, voter, selected: marcadas, at }]);
    if (cambiadas.size === 0) return null;

    const key: Clave = { ...d.key, id };
    return conReintentos(async () => ({
      ...e,
      data: {
        key, chatId: encuesta.chatId, voter,
        voterName: d.fromMe ? null : (await nombresDe(this.#db, e.lineId, [voter])).get(voter) ?? null,
        fromMe: d.fromMe ?? false, at,
        selected: marcadas.map((i) => encuesta.options[i]!),
        poll: { id, ...(await encuestasDe(this.#db, e.lineId, [id])).get(id)! },
      },
    }));
  }

  /**
   * Guarda unos votos y dice de qué encuestas cambió el recuento.
   *
   * Un voto SUSTITUYE al anterior de esa persona: WhatsApp manda el voto entero
   * cada vez que lo cambia, y una lista vacía es que lo ha retirado. Se guardan
   * posiciones y no nombres, porque dos opciones pueden llamarse igual.
   */
  async #anotarVotos(filas: readonly FilaDeVoto[]): Promise<Set<string>> {
    const unicos = ultimas(filas, (f) => `${f.poll}|${f.voter}`);
    if (unicos.length === 0) return new Set();
    const columna = (f: (x: FilaDeVoto) => string) => sql.param(unicos.map(f));
    const cambios = await this.#db.execute<{ id: string; distinto: boolean }>(sql`
      INSERT INTO ${pollVoteTable} (poll_id, voter, selected, at)
      SELECT v.poll, v.voter, v.selected::jsonb, v.at::timestamptz
      FROM unnest(${columna((f) => f.poll)}::text[], ${columna((f) => f.voter)}::text[],
                  ${columna((f) => JSON.stringify(f.selected))}::text[], ${columna((f) => iso(f.at))}::text[])
        AS v(poll, voter, selected, at)
      ON CONFLICT (poll_id, voter) DO UPDATE SET selected = excluded.selected, at = excluded.at
        WHERE poll_vote.at < excluded.at OR (poll_vote.at = excluded.at AND poll_vote.selected <> excluded.selected)
      RETURNING poll_id AS id, selected <> COALESCE((
        SELECT v.selected FROM ${pollVoteTable} v
        WHERE v.poll_id = poll_vote.poll_id AND v.voter = poll_vote.voter), '[]'::jsonb) AS distinto`);
    return new Set([...cambios].filter((c) => c.distinto).map((c) => c.id));
  }

  /** La encuesta, y si solo está su mensaje, se registra de él. */
  async #encuesta(lineId: string, id: string): Promise<typeof pollTable.$inferSelect | null> {
    const buscar = async () => (await this.#db.select().from(pollTable)
      .where(and(eq(pollTable.lineId, lineId), eq(pollTable.providerMessageId, id))).limit(1))[0];
    const una = await buscar();
    if (una) return una;
    await this.#mensajes.registrarEncuesta(lineId, id);
    return await buscar() ?? null;
  }

  // ─────────────────────────────────────────────────── ediciones y retiradas

  /**
   * Un `message.updated`. Si trae texto o encuesta es una edición; lo demás —un
   * fichero que ya se descargó— lo publica el propio motor y pasa tal cual.
   */
  async edicion(e: EventEnvelope): Promise<EventEnvelope | null> {
    const d = e.data as {
      key?: Clave; text?: string | null; by?: Autor; at?: number;
      poll?: { question?: string; options?: readonly string[]; add?: string };
    };
    if (!d.key?.id || (d.text === undefined && !d.poll)) return e;
    const original = await this.#mensajes.original(e.lineId, d.key);
    if (!original) return null;
    // Una opción la puede añadir cualquiera a quien la encuesta se lo permita.
    if (!d.poll?.add && !(await this.#esSuyo(e.lineId, original, d.by))) {
      this.#ajeno(e, "editar");
      return null;
    }

    const cuando = iso(d.at ?? e.timestamp);
    const base = { key: d.key, chatId: original.chatId, editedAt: cuando };
    if (d.poll) {
      const { id } = d.key;
      if (!(await this.#editarEncuesta(e.lineId, id, d.poll))) return null;
      const poll = (await conReintentos(() => encuestasDe(this.#db, e.lineId, [id]))).get(id)!;
      return { ...e, data: { ...base, poll: { id, ...poll } } };
    }
    if (d.text == null) return null;

    const text = sinNulos(d.text);
    const [hecha] = await this.#db.update(messageTable)
      .set({ body: text, editedAt: new Date(cuando) })
      .where(and(
        eq(messageTable.lineId, e.lineId), eq(messageTable.id, original.id),
        sql`(${messageTable.editedAt} IS NULL OR ${messageTable.editedAt} < ${cuando}::timestamptz)`,
        sql`${messageTable.body} IS DISTINCT FROM ${text}`,
      ))
      .returning({ id: messageTable.id });
    return hecha ? { ...e, data: { ...base, text } } : null;
  }

  /** Cambia la pregunta o las opciones. Cada voto sigue en la opción que marcó. */
  async #editarEncuesta(
    lineId: string, id: string, cambio: { question?: string; options?: readonly string[]; add?: string },
  ): Promise<boolean> {
    const encuesta = await this.#encuesta(lineId, id);
    if (!encuesta) return false;
    const antes = encuesta.options;
    const options = cambio.add
      ? antes.includes(cambio.add) ? antes : [...antes, cambio.add]
      : [...cambio.options ?? antes];
    const question = cambio.question ?? encuesta.question;
    const mismas = options.length === antes.length && options.every((o, i) => o === antes[i]);
    if (mismas && question === encuesta.question) return false;

    await this.#db.transaction(async (tx) => {
      await tx.update(pollTable).set({
        question, options,
        optionHashes: encuesta.optionHashes
          ? options.map((o) => encuesta.optionHashes![antes.indexOf(o)] ?? null) : null,
      }).where(eq(pollTable.id, encuesta.id));

      // Añadir al final no mueve a nadie de sitio.
      if (antes.every((o, i) => options[i] === o)) return;
      const votos = await tx.select().from(pollVoteTable).where(eq(pollVoteTable.pollId, encuesta.id));
      for (const v of votos) {
        const selected = v.selected.map((i) => options.indexOf(antes[i]!)).filter((i) => i >= 0);
        await tx.update(pollVoteTable).set({ selected })
          .where(and(eq(pollVoteTable.pollId, v.pollId), eq(pollVoteTable.voter, v.voter)));
      }
    });
    return true;
  }

  /**
   * Un mensaje retirado se MARCA, no se borra: quien audita una conversación
   * necesita saber que ahí hubo algo y qué decía. El panel enseña el aviso.
   */
  async retirada(e: EventEnvelope): Promise<EventEnvelope | null> {
    const d = e.data as { key?: Clave; by?: Autor; porAdmin?: boolean; at?: number };
    if (!d.key?.id) return null;
    const original = await this.#mensajes.original(e.lineId, d.key);
    if (!original || original.deletedAt) return null;
    // Lo de otro solo lo quita quien administra el grupo. De quién es lo dice lo
    // guardado, no quien pide retirarlo.
    if (!d.porAdmin && !(await this.#esSuyo(e.lineId, original, d.by))) {
      this.#ajeno(e, "retirar");
      return null;
    }
    const cuando = new Date(d.at ?? e.timestamp);
    await this.#db.update(messageTable).set({ deletedAt: cuando })
      .where(and(eq(messageTable.lineId, e.lineId), eq(messageTable.id, original.id)));
    return { ...e, data: { key: d.key, chatId: original.chatId, deletedAt: cuando.toISOString() } };
  }

  /**
   * Si quien pide el cambio es quien escribió el mensaje.
   *
   * WhatsApp no lo garantiza: el sobre dice «edita el mensaje X» y cada cliente
   * comprueba de quién es X. Sin mirarlo, cualquiera de un grupo podía cambiar
   * lo que otro había dicho. Sin `by` el transporte ya lo ha comprobado, o es
   * algo que hicimos nosotros.
   */
  async #esSuyo(lineId: string, original: Original, by: Autor | undefined): Promise<boolean> {
    if (!by) return true;
    if (by.fromMe || original.fromMe) return by.fromMe === original.fromMe;
    const autor = sinDispositivo(original.senderAddress);
    return by.alt === autor || this.#identidades.misma(lineId, autor, by.address);
  }

  #ajeno(e: EventEnvelope, que: string): void {
    console.warn(`alguien pidió ${que} un mensaje que no es suyo; se ignora`,
      { lineId: e.lineId, id: (e.data as { key?: Clave }).key?.id });
  }

  async #chatDe(lineId: string, key: Clave): Promise<string | null> {
    const original = await this.#mensajes.original(lineId, key);
    return original?.chatId ?? (key.remoteJid ? sinDispositivo(key.remoteJid) : null);
  }

  // ───────────────────────────────────────────────────────────── el historial

  /**
   * Corrige las reacciones y los votos con cómo están en el teléfono.
   *
   * Llega al sincronizar, con miles de mensajes de golpe: solo se miran los que
   * están aquí. Lo que no venga se deja como estaba, porque que no venga no
   * asegura que no lo haya. Devuelve un evento por mensaje corregido, para
   * quien lo tenga abierto.
   */
  async reconciliar(
    lineId: string, fotos: readonly MessageSnapshot[],
  ): Promise<{ event: "message.reaction" | "poll.vote"; data: unknown }[]> {
    const guardados = new Map<string, string>();
    for (let i = 0; i < fotos.length; i += 500) {
      const filas = await this.#db
        .select({ id: messageTable.providerMessageId, chatId: messageTable.chatId })
        .from(messageTable)
        .where(and(eq(messageTable.lineId, lineId),
          inArray(messageTable.providerMessageId, fotos.slice(i, i + 500).map((f) => f.id))));
      for (const f of filas) guardados.set(f.id!, f.chatId);
    }
    const conocidas = fotos.filter((f) => guardados.has(f.id));
    if (conocidas.length === 0) return [];

    const reacciones: FilaDeReaccion[] = [];
    const votos: FilaDeVoto[] = [];
    for (const f of conocidas) {
      for (const r of f.reactions ?? []) {
        reacciones.push({
          id: f.id, emoji: r.emoji, at: r.at,
          reactor: r.fromMe ? REACTOR_PROPIO : await this.#identidades.persona(lineId, r.reactor, r.reactorAlt),
        });
      }
      const encuesta = f.votes ? await this.#encuesta(lineId, f.id) : null;
      for (const v of encuesta ? f.votes! : []) {
        const selected = opcionesDeHuellas(v.huellas, encuesta!.options, encuesta!.optionHashes);
        if (!selected) continue;
        votos.push({
          poll: encuesta!.id, selected, at: v.at,
          voter: await this.#identidades.persona(lineId, v.voter, v.voterAlt),
        });
      }
    }

    const conReaccion = [...await this.#anotarReacciones(lineId, reacciones)];
    const conVoto = await this.#anotarVotos(votos);
    const deEncuesta = conocidas.filter((f) => conVoto.has(`p-${lineId}-${f.id}`)).map((f) => f.id);
    const [estados, recuentos] = await Promise.all([
      reaccionesDe(this.#db, lineId, conReaccion), encuestasDe(this.#db, lineId, deEncuesta),
    ]);
    const key = (id: string) => ({ id, remoteJid: guardados.get(id)! });
    return [
      ...conReaccion.map((id) => ({
        event: "message.reaction" as const,
        data: { key: key(id), chatId: guardados.get(id)!, reacciones: estados.get(id) ?? [] },
      })),
      ...deEncuesta.map((id) => ({
        event: "poll.vote" as const,
        data: { key: key(id), chatId: guardados.get(id)!, poll: { id, ...recuentos.get(id)! } },
      })),
    ];
  }
}
