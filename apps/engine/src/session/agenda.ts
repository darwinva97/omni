import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { GroupMetadata } from "@omni/channels";
import type { Storage } from "@omni/storage";
import {
  MapaAcotado, Memoria, tokensDeMencion, tryParseAddress, type Address, type EventEnvelope,
} from "@omni/shared";
import {
  chatTable, contactosDeLinea, contactTable, direccionesDeLinea, encuestasDe, fotosDe, groupInfoTable,
  nombresDe, nombresDeMenciones, type Database,
} from "@omni/db";
import type { Identidades } from "./identidades.js";
import type { DatosDeMensaje } from "./mensajes.js";
import { conReintentos, motivoDe } from "./reintentos.js";

/** Cuánto vale una URL firmada que sale en un evento. */
const URL_VALE_S = 3600;

/** Cuánto se da por guardado un nombre sin volver a mirarlo. */
const NOMBRE_VALE_MS = 3600_000;

interface Ficha { readonly nombre: string | null; readonly foto: string | null }

const limpio = (t: string | null | undefined): string | null => t?.trim() || null;

/**
 * Cómo se llama la gente y los grupos.
 *
 * Sin esto una conversación se identifica por su dirección, y con el
 * direccionamiento por LID de WhatsApp eso es un número opaco de quince cifras:
 * la lista queda ilegible y no hay forma de saber a quién se está escribiendo.
 *
 * Cada mensaje trae el nombre de quien lo escribe, casi siempre el mismo. Se
 * recuerda el último puesto y solo se escribe si cambia: eran dos escrituras
 * por mensaje para dejarlo todo como estaba.
 */
export class Agenda {
  readonly #db: Database;
  readonly #storage: Storage;
  readonly #identidades: Identidades;
  /**
   * `línea|dirección` → el último nombre que se puso ella y ya está guardado.
   * Un rato y no para siempre: si alguien borra la ficha, vuelve sola.
   */
  readonly #puestos = new MapaAcotado<string, { nombre: string; hasta: number }>(20_000);
  /** Los grupos cuyo título ya se ha mirado, para no hacerlo en cada mensaje. */
  readonly #titulos = new Memoria<void>({ maximo: 5_000, vidaMs: 10 * 60_000 });
  readonly #fichas = new Memoria<Ficha>({ maximo: 5_000, vidaMs: 60_000 });
  readonly #propias = new Memoria<Set<string>>({ maximo: 500, vidaMs: 60_000 });

  constructor(db: Database, storage: Storage, identidades: Identidades) {
    this.#db = db;
    this.#storage = storage;
    this.#identidades = identidades;
  }

  // ──────────────────────────────────────────────────────────── lo que se aprende

  /**
   * Un contacto de la agenda: hasta tres nombres, y se guardan los tres.
   *
   * `savedName` es el que tú le pusiste y `pushName` el que esa persona se puso
   * a sí misma. Al enseñarlo gana el tuyo, pero el suyo no se tira: es el
   * recambio cuando no la tienes guardada. Solo se pisa lo que viene con valor.
   */
  async contacto(lineId: string, d: {
    address: string; savedName?: string | null; pushName?: string | null; username?: string | null;
  }): Promise<void> {
    const guardado = limpio(d.savedName);
    const propio = limpio(d.pushName);
    const usuario = limpio(d.username)?.replace(/^@/, "") ?? null;
    if (!guardado && !propio && !usuario) return;
    await this.#db.execute(sql`
      INSERT INTO ${contactTable} (id, line_id, address, saved_name, push_name, username)
      SELECT ${`ct-${lineId}-${d.address}`}, ${lineId}, ${d.address}, ${guardado}::text, ${propio}::text, ${usuario}::text
      WHERE NOT EXISTS (
        SELECT 1 FROM ${contactTable} c WHERE c.line_id = ${lineId} AND c.address = ${d.address}
          AND (${guardado}::text IS NULL OR c.saved_name = ${guardado}::text)
          AND (${propio}::text IS NULL OR c.push_name = ${propio}::text)
          AND (${usuario}::text IS NULL OR c.username = ${usuario}::text))
      ON CONFLICT (line_id, address) DO UPDATE SET
        saved_name = COALESCE(excluded.saved_name, contact.saved_name),
        push_name = COALESCE(excluded.push_name, contact.push_name),
        username = COALESCE(excluded.username, contact.username), updated_at = now()`);
    if (propio) {
      this.#puestos.set(`${lineId}|${d.address}`, { nombre: propio, hasta: Date.now() + NOMBRE_VALE_MS });
    }
    await this.olvidar(lineId, d.address);
  }

  /**
   * Cómo se llama quien escribe un mensaje.
   *
   * En un grupo el nombre es del participante y no del grupo: confundirlos ponía
   * de título al último que habló. Y en un chat de dos va a la ficha y no al
   * título, que manda sobre todo y taparía el nombre que tú le pusiste.
   */
  async autor(lineId: string, d: DatosDeMensaje, chat: Address): Promise<void> {
    const quien = tryParseAddress((chat.kind === "group" ? d.key.participant : d.key.remoteJid) ?? "");
    const nombre = limpio(d.pushName);
    if (!nombre || (quien?.kind !== "pn" && quien?.kind !== "lid")) return;
    const puesto = this.#puestos.get(`${lineId}|${quien.value}`);
    if (puesto?.nombre === nombre && puesto.hasta > Date.now()) return;
    await this.contacto(lineId, { address: quien.value, pushName: nombre });
  }

  /**
   * El título de un grupo que aún no lo tiene.
   *
   * De uno que ya existía antes de enlazarnos no llega ningún anuncio, así que
   * se le pregunta al transporte. Es una petición a la red: NO se espera a que
   * conteste, que detrás vienen más mensajes de ese grupo. Y si no se puede, no
   * se repite con cada uno.
   */
  tituloSiFalta(lineId: string, chat: Address, asunto: (grupo: Address) => Promise<string | null>): void {
    if (chat.kind !== "group" && chat.kind !== "broadcast") return;
    void this.#titulos.de(`${lineId}|${chat.value}`, async () => {
      try {
        const [fila] = await this.#db.select({ title: chatTable.title }).from(chatTable)
          .where(and(eq(chatTable.lineId, lineId), eq(chatTable.address, chat.value))).limit(1);
        if (!fila || fila.title) return;
        const titulo = chat.kind === "group" ? await asunto(chat) : "Estados";
        if (titulo) await this.titulo(lineId, chat.value, titulo);
      } catch (error) {
        console.warn("no se pudo saber cómo se llama un grupo", { lineId, err: motivoDe(error) });
      }
    });
  }

  /** Pone el título de una conversación, si es otro. */
  async titulo(lineId: string, address: string, titulo: string): Promise<void> {
    await this.#db.update(chatTable).set({ title: titulo })
      .where(and(eq(chatTable.lineId, lineId), eq(chatTable.address, address),
        ne(sql`coalesce(${chatTable.title}, '')`, titulo)));
  }

  /**
   * Los datos de los grupos de la línea, todos en dos sentencias.
   *
   * Se piden en cada conexión, que con WhatsApp es más o menos cada hora, y casi
   * nunca ha cambiado nada: se escribe solo lo distinto.
   */
  async grupos(lineId: string, grupos: readonly GroupMetadata[]): Promise<number> {
    const conNombre = grupos.filter((g) => g.subject);
    if (conNombre.length === 0) return 0;
    const columna = (f: (g: GroupMetadata) => string | null) => sql.param(conNombre.map(f));
    const lista = sql`unnest(
      ${columna((g) => g.address.value)}::text[], ${columna((g) => g.subject)}::text[],
      ${columna((g) => g.description ?? null)}::text[], ${columna((g) => g.owner?.value ?? null)}::text[],
      ${columna((g) => String(g.size ?? g.participants.length))}::text[],
      ${columna((g) => (g.createdAt ? new Date(g.createdAt).toISOString() : null))}::text[]
    ) AS g(address, subject, description, owner, size, creado)`;
    await this.#db.execute(sql`
      INSERT INTO ${groupInfoTable} (line_id, address, subject, description, owner, size, created_at)
      SELECT ${lineId}, g.address, g.subject, g.description, g.owner, g.size::int, g.creado::timestamptz
      FROM ${lista}
      WHERE NOT EXISTS (
        SELECT 1 FROM ${groupInfoTable} i WHERE i.line_id = ${lineId} AND i.address = g.address
          AND i.subject = g.subject AND i.description IS NOT DISTINCT FROM g.description AND i.size = g.size::int)
      ON CONFLICT (line_id, address) DO UPDATE SET
        subject = excluded.subject, description = excluded.description, size = excluded.size, synced_at = now()`);
    await this.#db.execute(sql`
      UPDATE ${chatTable} SET title = g.subject FROM ${lista}
      WHERE chat.line_id = ${lineId} AND chat.address = g.address AND chat.title IS DISTINCT FROM g.subject`);
    return conNombre.length;
  }

  /** Alguien entró o salió de un grupo: hace falta para saber si lo han leído todos. */
  async miembros(lineId: string, grupo: string, diferencia: number): Promise<void> {
    if (diferencia === 0) return;
    await this.#db.update(groupInfoTable)
      .set({ size: sql`GREATEST(0, ${groupInfoTable.size} + ${diferencia}::int)` })
      .where(and(eq(groupInfoTable.lineId, lineId), eq(groupInfoTable.address, grupo)));
  }

  /** Los canales que aún no tienen nombre. */
  async canalesSinNombre(lineId: string): Promise<string[]> {
    const filas = await this.#db.select({ address: chatTable.address }).from(chatTable)
      .where(and(eq(chatTable.lineId, lineId), eq(chatTable.kind, "newsletter"), isNull(chatTable.title)));
    return filas.map((f) => f.address);
  }

  /** Cambió algo de esta persona: lo recordado ya no vale, por ninguna de sus direcciones. */
  async olvidar(lineId: string, address: string): Promise<void> {
    for (const a of await this.#identidades.ambas(lineId, address)) this.#fichas.olvidar(`${lineId}|${a}`);
  }

  // ───────────────────────────────────────────────────────────── lo que se enseña

  #ficha(lineId: string, address: string): Promise<Ficha> {
    return this.#fichas.de(`${lineId}|${address}`, async () => {
      const [nombres, fotos] = await Promise.all([
        nombresDe(this.#db, lineId, [address]), fotosDe(this.#db, lineId, [address]),
      ]);
      const foto = fotos.get(address);
      return {
        nombre: nombres.get(address) ?? null,
        foto: foto ? await this.#storage.signedUrl(foto, URL_VALE_S) : null,
      };
    });
  }

  /**
   * El evento de un mensaje, con los nombres ya puestos.
   *
   * Lo que sale por el socket y por los webhooks traía `@120238196658384` y la
   * dirección de quien escribe, y cada consumidor tenía que resolver nombres
   * por su cuenta. Se resuelven aquí, que es donde está la agenda, con la misma
   * regla que usa la API. Se AÑADE y no se sustituye: `text` y `key` llegan
   * intactos.
   */
  async adornar(e: EventEnvelope): Promise<EventEnvelope> {
    try {
      if (e.event === "presence.updated") return await this.#presencia(e);
      if (e.event === "message.received" || e.event === "message.sent") {
        return await conReintentos(() => this.#mensaje(e));
      }
    } catch (error) {
      // Sin nombres el evento sigue valiendo: se publica tal cual llegó.
      console.warn("no se pudieron poner los nombres de un evento",
        { lineId: e.lineId, event: e.event, err: motivoDe(error) });
    }
    return e;
  }

  async #mensaje(e: EventEnvelope): Promise<EventEnvelope> {
    const d = e.data as DatosDeMensaje;
    const autor = d.key?.fromMe ? null : d.key?.participant ?? d.key?.remoteJid ?? null;
    // La foto de quien escribe solo en un grupo: en un chat de dos ya está en
    // la cabecera.
    const enGrupo = Boolean(d.key?.remoteJid?.endsWith("@g.us"));
    const tokens = tokensDeMencion(d.text);
    const [ficha, menciones, contactos, encuesta] = await Promise.all([
      autor ? this.#ficha(e.lineId, autor) : null,
      tokens.length > 0 ? nombresDeMenciones(this.#db, e.lineId, tokens, d.mentions ?? []) : null,
      // Un contacto compartido, ya leído: si no, el panel enseñaba «Contacto»
      // hasta recargar. Y una encuesta, con sus opciones.
      d.kind === "contact"
        ? contactosDeLinea(this.#db, e.lineId, [d], (clave) => this.#storage.signedUrl(clave, URL_VALE_S))
            .then(([c]) => c ?? [])
        : [],
      d.kind === "poll" ? encuestasDe(this.#db, e.lineId, [d.key.id]).then((m) => m.get(d.key.id)) : undefined,
    ]);
    return {
      ...e,
      data: {
        ...(e.data as object),
        ...(ficha?.nombre ? { senderName: ficha.nombre } : {}),
        ...(ficha?.foto && enGrupo ? { senderAvatarUrl: ficha.foto } : {}),
        ...(menciones && menciones.size > 0
          ? { mentionNames: Object.fromEntries([...menciones].map(([t, m]) => [t, m.name])) } : {}),
        ...(contactos.length > 0 ? { contacts: contactos } : {}),
        ...(encuesta ? { poll: { id: d.key.id, ...encuesta } } : {}),
      },
    };
  }

  /**
   * La presencia, lista para enseñar: quién, qué hace y cómo se llama.
   *
   * WhatsApp manda `presences` indexado por participante. Se añade `estados`
   * —una entrada por persona, sin la propia línea— con el nombre puesto por la
   * misma regla que los mensajes: en un grupo, «Rodrigo está escribiendo…» y no
   * un número.
   */
  async #presencia(e: EventEnvelope): Promise<EventEnvelope> {
    const d = e.data as {
      chat?: string; presences?: Record<string, { lastKnownPresence?: string; lastSeen?: number }>;
    };
    if (!d.chat || !d.presences) return e;
    // Con varios dispositivos, WhatsApp a veces reporta la presencia nuestra.
    const propias = await this.#propias.de(e.lineId, () => direccionesDeLinea(this.#db, e.lineId));
    const usuario = (a: string): string => a.split("@")[0]!.split(":")[0]!;
    const nuestras = new Set([...propias].map(usuario));
    const estados = await Promise.all(Object.entries(d.presences)
      .filter(([a]) => !nuestras.has(usuario(a)))
      .map(async ([address, p]) => ({
        address,
        name: (await this.#ficha(e.lineId, address)).nombre ?? usuario(address),
        state: p.lastKnownPresence ?? "unavailable",
        ...(p.lastSeen ? { lastSeen: p.lastSeen * 1000 } : {}),
      })));
    return { ...e, data: { ...d, estados } };
  }
}
