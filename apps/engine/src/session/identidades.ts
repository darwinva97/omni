import { and, eq, inArray, or, sql } from "drizzle-orm";
import { MapaAcotado, tryParseAddress, type Address } from "@omni/shared";
import { chatTable, identityMapTable, type Database } from "@omni/db";

/**
 * Cuánto se recuerda en qué conversación está alguien. Poco: desde el panel se
 * puede borrar una, y lo siguiente tiene que ir a la que quede.
 */
const CHAT_VALE_MS = 60_000;

/** Una persona vista por sus dos direcciones. */
export interface Pareja {
  readonly lid: string;
  readonly phone: string;
}

const esLid = (a: string): boolean => a.endsWith("@lid");
const esTelefono = (a: string): boolean => a.endsWith("@s.whatsapp.net");

/** La pareja que forman dos direcciones, si son un LID y un teléfono. */
export function parejaDe(a: string | null | undefined, b: string | null | undefined): Pareja | null {
  if (!a || !b) return null;
  const [una, otra] = [tryParseAddress(a), tryParseAddress(b)];
  if (una?.kind === "lid" && otra?.kind === "pn") return { lid: una.value, phone: otra.value };
  if (una?.kind === "pn" && otra?.kind === "lid") return { lid: otra.value, phone: una.value };
  // WhatsApp a veces manda los dos campos con la misma forma: eso no enseña nada.
  return null;
}

/**
 * Quién es quién: el mapa LID ↔ teléfono de cada línea.
 *
 * WhatsApp nombra a la misma persona de las dos maneras, y lo dice una sola
 * vez, dentro del mensaje. Sin apuntarlo, su chat se parte en dos y sus
 * reacciones cuentan dos veces.
 *
 * Lo aprendido se recuerda en memoria. Cada mensaje trae la pareja de quien
 * escribe y se escribía en la base cada vez para dejarla igual; ahora solo
 * cuando es nueva. Vale porque el motor es el único que ingiere una línea.
 */
export class Identidades {
  readonly #db: Database;
  /** `línea|dirección` → la otra dirección de esa persona. Solo lo que se sabe. */
  readonly #gemelas = new MapaAcotado<string, string>(20_000);
  /** `línea|dirección` → la conversación que ya existe con esa persona. */
  readonly #chats = new MapaAcotado<string, { chat: Address; hasta: number }>(20_000);

  constructor(db: Database) { this.#db = db; }

  async aprender(lineId: string, parejas: readonly (Pareja | null)[]): Promise<void> {
    const nuevas = new Map<string, Pareja>();
    for (const p of parejas) {
      if (p && this.#gemelas.get(`${lineId}|${p.lid}`) !== p.phone) nuevas.set(p.lid, p);
    }
    if (nuevas.size === 0) return;

    const lista = [...nuevas.values()];
    // La que ya está igual no se toca: reescribirla costaría lo mismo que una nueva.
    await this.#db.execute(sql`
      INSERT INTO ${identityMapTable} (line_id, lid, phone, source)
      SELECT ${lineId}, v.lid, v.phone, 'server'
      FROM unnest(${sql.param(lista.map((p) => p.lid))}::text[], ${sql.param(lista.map((p) => p.phone))}::text[])
        AS v(lid, phone)
      WHERE NOT EXISTS (
        SELECT 1 FROM ${identityMapTable} m
        WHERE m.line_id = ${lineId} AND m.lid = v.lid AND m.phone = v.phone)
      ON CONFLICT (line_id, lid) DO UPDATE SET phone = excluded.phone, updated_at = now()`);
    for (const p of lista) this.#recordar(lineId, p);
  }

  #recordar(lineId: string, p: Pareja): void {
    this.#gemelas.set(`${lineId}|${p.lid}`, p.phone);
    this.#gemelas.set(`${lineId}|${p.phone}`, p.lid);
  }

  /** La otra dirección de la misma persona, o `null` si no se sabe. */
  async gemela(lineId: string, direccion: string): Promise<string | null> {
    if (!esLid(direccion) && !esTelefono(direccion)) return null;
    const sabida = this.#gemelas.get(`${lineId}|${direccion}`);
    if (sabida) return sabida;
    const [par] = await this.#db
      .select({ lid: identityMapTable.lid, phone: identityMapTable.phone })
      .from(identityMapTable)
      .where(and(
        eq(identityMapTable.lineId, lineId),
        or(eq(identityMapTable.lid, direccion), eq(identityMapTable.phone, direccion)),
      ))
      .limit(1);
    if (!par) return null;
    this.#recordar(lineId, par);
    return par.lid === direccion ? par.phone : par.lid;
  }

  /** Una dirección y, si se sabe, la otra: por cualquiera de las dos es la misma persona. */
  async ambas(lineId: string, direccion: string): Promise<string[]> {
    const otra = await this.gemela(lineId, direccion);
    return otra ? [direccion, otra] : [direccion];
  }

  /**
   * Con qué dirección se apunta a alguien: su teléfono si se sabe, y si no su
   * LID. Siempre la misma, para que lo último sustituya a lo anterior aunque
   * llegue por la otra.
   */
  async persona(lineId: string, direccion: string, alt?: string | null): Promise<string> {
    if (!esLid(direccion)) return direccion;
    if (alt && esTelefono(alt)) return alt;
    return (await this.gemela(lineId, direccion)) ?? direccion;
  }

  /** Si dos direcciones son de la misma persona. */
  async misma(lineId: string, a: string, b: string): Promise<boolean> {
    return a === b || (await this.gemela(lineId, a)) === b;
  }

  /**
   * La conversación de una persona: UNA, aunque tenga dos direcciones.
   *
   * WhatsApp usa una u otra según quién escriba y desde dónde. Si ya hay chat
   * por cualquiera de las dos, es ese; si no hay ninguno, el de la dirección
   * dada. Los grupos y lo demás, tal cual.
   */
  async conversacion(lineId: string, direccion: Address): Promise<Address> {
    if (direccion.kind !== "pn" && direccion.kind !== "lid") return direccion;
    const clave = `${lineId}|${direccion.value}`;
    const visto = this.#chats.get(clave);
    if (visto && visto.hasta > Date.now()) return visto.chat;

    const gemela = await this.gemela(lineId, direccion.value);
    if (!gemela) return direccion;
    const existentes = await this.#db
      .select({ address: chatTable.address })
      .from(chatTable)
      .where(and(eq(chatTable.lineId, lineId), inArray(chatTable.address, [direccion.value, gemela])));
    // Sin ninguna todavía no se recuerda: la que se abra puede ser cualquiera.
    if (existentes.length === 0) return direccion;
    const chat = existentes.some((c) => c.address === direccion.value)
      ? direccion : tryParseAddress(gemela) ?? direccion;
    this.#chats.set(clave, { chat, hasta: Date.now() + CHAT_VALE_MS });
    return chat;
  }
}
