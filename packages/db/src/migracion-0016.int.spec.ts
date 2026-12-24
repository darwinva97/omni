import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres, { type Sql } from "postgres";
import { migrate } from "./migrate.js";

/*
 * La 0016 no solo crea una tabla: corrige datos ya guardados. Eso solo se puede
 * probar sobre una base con la forma de ANTES, así que se monta una aparte, se
 * migra hasta la 0015, se le meten filas como las que dejaba el fallo y se
 * aplica la 0016 encima.
 */

const URL_DB = process.env["OMNI_TEST_DATABASE_URL"];
const run = URL_DB ? describe : describe.skip;
const NOMBRE = `omni_m16_${process.pid}`;

const YO = "51999888777@s.whatsapp.net";
const ANA = "51900000001@s.whatsapp.net";
const LUIS = "7000001@lid";
const GRUPO = "120363000000000001@g.us";

let admin: Sql;
let sql: Sql;

run("migración 0016: corrige lo que se guardó mal", () => {
  beforeAll(async () => {
    admin = postgres(URL_DB!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${NOMBRE}`);
    await admin.unsafe(`CREATE DATABASE ${NOMBRE}`);
    const url = new URL(URL_DB!);
    url.pathname = `/${NOMBRE}`;

    const origen = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
    const viejas = await mkdtemp(join(tmpdir(), "omni-m16-"));
    for (const f of (await readdir(origen)).filter((f) => f.endsWith(".sql") && f < "0016")) {
      await cp(join(origen, f), join(viejas, f));
    }
    await migrate(url.href, { dir: viejas });
    await rm(viejas, { recursive: true, force: true });

    sql = postgres(url.href, { max: 2, onnotice: () => {} });
    await sql`INSERT INTO org (id, name, slug) VALUES ('o', 'O', 'o')`;
    await sql`INSERT INTO line (id, org_id, channel_kind, name, slug, address) VALUES
      ('wa', 'o', 'whatsapp.baileys', 'WA', 'wa', ${YO}),
      ('nube', 'o', 'whatsapp.cloud', 'Nube', 'nube', ${YO})`;
    const mensaje = async (
      linea: string, id: string, chat: string, propio: boolean, state: string, kind = "text",
      extra: { cuando?: string; medio?: string } = {},
    ): Promise<void> => {
      await sql`INSERT INTO message (id, "timestamp", line_id, chat_id, provider_message_id, sender_address, from_me, kind, state, media_key)
        VALUES (${`m-${linea}-${id}`}, ${extra.cuando ?? "2026-12-05T10:00:00Z"}, ${linea}, ${chat}, ${id},
                ${propio ? YO : chat}, ${propio}, ${kind}, ${state}, ${extra.medio ?? null})`;
    };
    await mensaje("wa", "MIO", ANA, true, "played");
    await mensaje("wa", "MIO2", ANA, true, "read");
    await mensaje("wa", "MIO3", LUIS, true, "delivered");
    await mensaje("wa", "SUYO", ANA, false, "delivered");
    await mensaje("wa", "GRUPO", GRUPO, true, "read");
    await mensaje("nube", "NUBE", ANA, true, "read");
    // El mismo mensaje dos veces: la reentrega trae otra hora, y el fichero.
    await mensaje("wa", "FOTO", ANA, false, "delivered", "image");
    await mensaje("wa", "FOTO", ANA, false, "delivered", "image", { cuando: "2026-12-05T10:03:00Z", medio: "media/x" });

    const reaccion = async (linea: string, id: string, reactor: string, emoji: string): Promise<void> => {
      await sql`INSERT INTO reaction (line_id, provider_message_id, reactor, emoji) VALUES (${linea}, ${id}, ${reactor}, ${emoji})`;
    };
    // Ana reaccionó a lo mío y quedó como mía; yo a lo de Ana, y quedó como suya.
    await reaccion("wa", "MIO", "yo", "❤️");
    await reaccion("wa", "SUYO", ANA, "👍");
    // Los dos a la vez en el mismo mensaje: darles la vuelta no puede chocar.
    await reaccion("wa", "MIO2", "yo", "😂");
    await reaccion("wa", "MIO2", ANA, "🔥");
    await reaccion("wa", "GRUPO", "yo", "🎉");
    await reaccion("nube", "NUBE", ANA, "👏");

    await migrate(url.href);
  }, 60_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${NOMBRE} WITH (FORCE)`);
    await admin?.end({ timeout: 5 });
  });

  const reactorDe = async (linea: string, id: string): Promise<string[]> =>
    (await sql`SELECT reactor FROM reaction WHERE line_id = ${linea} AND provider_message_id = ${id} ORDER BY reactor`)
      .map((r) => String(r["reactor"]));
  const estadoDe = async (id: string): Promise<string> =>
    String((await sql`SELECT state FROM message WHERE provider_message_id = ${id}`)[0]!["state"]);

  it("en un chat de dos, la reacción pasa a quien de verdad la puso", async () => {
    expect(await reactorDe("wa", "MIO")).toEqual([ANA]);
    expect(await reactorDe("wa", "SUYO")).toEqual(["yo"]);
    // Las dos decían lo mismo una vez corregidas: queda una por persona.
    expect(await reactorDe("wa", "MIO2")).toEqual([ANA]);
  });

  it("en un grupo no se sabe de quién era: se conserva sin autor", async () => {
    expect(await reactorDe("wa", "GRUPO")).toEqual(["?yo"]);
  });

  it("lo de otros transportes, que se guardaba bien, no se toca", async () => {
    expect(await reactorDe("nube", "NUBE")).toEqual([ANA]);
    expect(await estadoDe("NUBE")).toBe("read");
  });

  it("los acuses de un chat de dos bajan un puesto; los de grupo se quedan", async () => {
    expect(await estadoDe("MIO")).toBe("read");
    expect(await estadoDe("MIO2")).toBe("delivered");
    expect(await estadoDe("MIO3")).toBe("sent");
    expect(await estadoDe("GRUPO")).toBe("read");
  });

  it("de un mensaje guardado dos veces queda uno, el que tiene su fichero", async () => {
    const filas = await sql`SELECT media_key FROM message WHERE provider_message_id = 'FOTO'`;
    expect(filas.map((f) => f["media_key"])).toEqual(["media/x"]);
  });
});
