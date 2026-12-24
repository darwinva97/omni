import { eq, sql } from "drizzle-orm";
import type { CredentialChange, CredentialKeys } from "@omni/channels";
import { authKeyTable, authStateTable, type Database } from "@omni/db";
import type { SecretBox } from "../crypto/secret-box.js";

/** De quién es una clave: cierra su caja y evita que valga en el sitio de otra. */
const contextoDe = (lineId: string, type: string, id: string): string => `${lineId}|${type}|${id}`;

/**
 * Las credenciales de las líneas, selladas en la base.
 *
 * Lo que cambia poco va entero en `auth_state`; lo que cambia con cada mensaje,
 * clave a clave en `auth_key`. Se guardan y se borran juntas: unas claves sin
 * sus credenciales, o al revés, son una sesión rota.
 */
export class Credenciales {
  readonly #db: Database;
  readonly #box: SecretBox;

  constructor(db: Database, box: SecretBox) {
    this.#db = db;
    this.#box = box;
  }

  async leer(lineId: string): Promise<{ blob: Uint8Array | null; claves: CredentialChange[] }> {
    const [[estado], claves] = await Promise.all([
      this.#db.select({ sealed: authStateTable.sealed }).from(authStateTable)
        .where(eq(authStateTable.lineId, lineId)).limit(1),
      this.#db.select({ type: authKeyTable.type, id: authKeyTable.keyId, sealed: authKeyTable.sealed })
        .from(authKeyTable).where(eq(authKeyTable.lineId, lineId)),
    ]);
    if (!estado) return { blob: null, claves: [] };
    return {
      blob: this.#box.open(estado.sealed),
      claves: claves.map(({ type, id, sealed }) =>
        ({ type, id, value: this.#box.openBytes(sealed, contextoDe(lineId, type, id)) })),
    };
  }

  /** Para el driver que solo sabe dar su credencial entera. */
  async guardarEntera(lineId: string, blob: Uint8Array): Promise<void> {
    await this.#db.execute(this.#entera(lineId, blob));
  }

  #entera(lineId: string, blob: Uint8Array) {
    return sql`
      INSERT INTO ${authStateTable} (line_id, sealed, key_version)
      VALUES (${lineId}, ${this.#box.seal(blob)}, ${this.#box.version})
      ON CONFLICT (line_id) DO UPDATE
        SET sealed = excluded.sealed, key_version = excluded.key_version, updated_at = now()`;
  }

  /** Lo que cambió, todo o nada. */
  async guardar(lineId: string, { credentials, keys }: Parameters<CredentialKeys["save"]>[0]): Promise<void> {
    const puestas = keys.filter((k): k is CredentialChange & { value: Uint8Array } => k.value !== null);
    const quitadas = keys.filter((k) => k.value === null);

    await this.#db.transaction(async (tx) => {
      /*
       * Sin esperar al disco. El driver ya agrupa un segundo de cambios en
       * memoria, así que si la base se cae se pierde lo mismo que si se cae
       * este proceso: la última pizca, que WhatsApp vuelve a negociar. A
       * cambio, cada guardado deja de ser un `fsync`.
       */
      await tx.execute(sql`SET LOCAL synchronous_commit = off`);
      if (credentials) await tx.execute(this.#entera(lineId, credentials));
      if (puestas.length > 0) {
        const cajas = puestas.map((k) =>
          Buffer.from(this.#box.sealBytes(k.value, contextoDe(lineId, k.type, k.id))).toString("hex"));
        await tx.execute(sql`
          INSERT INTO ${authKeyTable} (line_id, type, key_id, sealed)
          SELECT ${lineId}, v.type, v.id, decode(v.caja, 'hex')
          FROM unnest(${sql.param(puestas.map((k) => k.type))}::text[],
                      ${sql.param(puestas.map((k) => k.id))}::text[],
                      ${sql.param(cajas)}::text[]) AS v(type, id, caja)
          ON CONFLICT (line_id, type, key_id) DO UPDATE SET sealed = excluded.sealed`);
      }
      if (quitadas.length > 0) {
        await tx.execute(sql`
          DELETE FROM ${authKeyTable} k
          USING unnest(${sql.param(quitadas.map((k) => k.type))}::text[],
                       ${sql.param(quitadas.map((k) => k.id))}::text[]) AS v(type, id)
          WHERE k.line_id = ${lineId} AND k.type = v.type AND k.key_id = v.id`);
      }
    });
  }

  async olvidar(lineId: string): Promise<void> {
    await this.#db.transaction(async (tx) => {
      await tx.delete(authKeyTable).where(eq(authKeyTable.lineId, lineId));
      await tx.delete(authStateTable).where(eq(authStateTable.lineId, lineId));
    });
  }
}
