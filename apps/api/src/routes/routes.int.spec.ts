import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { parseAddress } from "@omni/shared";
import { apiKeyTable, createDatabase, lineTable, migrate, orgTable, type DbHandle } from "@omni/db";
import { loadConfig } from "../config.js";
import { buildContainer, type Container } from "../container.js";
import { createApp } from "../app.js";
import { mintApiKey, secretoDe } from "../keys.js";

const URL_DB = process.env["OMNI_TEST_DATABASE_URL"];
const run = URL_DB ? describe : describe.skip;

const ORG = "org-rutas";
const LINE = "line-rutas";
const CHAT = "51988777666@s.whatsapp.net";

let dbh: DbHandle;
let container: Container;
let app: ReturnType<typeof createApp>;
let adminKey: string;
let scopedKey: string;

const j = async <T>(res: Response): Promise<T> => (await res.json()) as T;

/** Ruta de ffmpeg para las pruebas. Instalado en el directorio del usuario. */
const FFMPEG = process.env["OMNI_FFMPEG"] ?? `${process.env["HOME"]}/.local/bin/ffmpeg`;

/** Fabrica un fichero de medio con ffmpeg, para no meter binarios en el repo. */
async function conFfmpeg(args: string[], nombre: string): Promise<Uint8Array> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "omni-fix-"));
  try {
    const destino = join(dir, nombre);
    await promisify(execFile)(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args, destino]);
    return new Uint8Array(await readFile(destino));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  if (!URL_DB) return;
  await migrate(URL_DB);
  dbh = createDatabase(URL_DB);
  for (const t of ["message", "chat", "auth_state", "group_participant", "group_info", "contact"]) {
    await dbh.sql.unsafe(`DELETE FROM ${t} WHERE line_id = '${LINE}'`).catch(() => {});
  }
  await dbh.sql`DELETE FROM audit_event WHERE org_id = ${ORG}`;
  await dbh.sql`DELETE FROM api_key WHERE org_id = ${ORG}`;
  await dbh.sql`DELETE FROM line WHERE org_id = ${ORG}`;
  await dbh.sql`DELETE FROM org WHERE id = ${ORG}`;
  await dbh.sql`DELETE FROM omni_kv WHERE key LIKE ${'idem:' + LINE + ':%'}`.catch(() => {});
  await dbh.db.insert(orgTable).values({ id: ORG, name: "Rutas", slug: "rutas" });
  await dbh.db.insert(lineTable).values({
    id: LINE, orgId: ORG, channelKind: "sandbox", name: "L", slug: "l",
    address: "51999888777@s.whatsapp.net", sendRatePerMinute: 6000,
  });

  const a = await mintApiKey();
  adminKey = a.plaintext;
  await dbh.db.insert(apiKeyTable).values({
    id: "k-rutas-admin", orgId: ORG, name: "admin", prefix: a.prefix, secretHash: a.secretHash, role: "admin",
  });
  const s = await mintApiKey();
  scopedKey = s.plaintext;
  await dbh.db.insert(apiKeyTable).values({
    id: "k-rutas-chat", orgId: ORG, name: "agente", prefix: s.prefix, secretHash: s.secretHash,
    role: "operator", allowedLines: [LINE], allowedChats: [CHAT],
  });

  container = await buildContainer(
    loadConfig({
      ...process.env, DATABASE_URL: URL_DB, OMNI_MASTER_KEY: "b".repeat(64),
      SANDBOX_ENABLED: "true", MEDIA_DIR: "./.data/test-media-rutas",
      // Con ffmpeg de verdad: lo que graba un navegador se convierte aquí, y
      // probarlo con un doble no diría nada.
      FFMPEG_PATH: FFMPEG,
    } as NodeJS.ProcessEnv),
    { runMigrations: false, fetchImpl: (async () => new Response("ok")) as unknown as typeof fetch },
  );
  app = createApp(container);

  await call(`/v1/lines/${LINE}/connect`, { method: "POST" });
  await call(`/v1/sandbox/lines/${LINE}/scan`, { method: "POST", body: JSON.stringify({ phone: "51999888777" }) });
});
afterAll(async () => { await container?.shutdown(); await dbh?.close(); });

async function call(path: string, init: RequestInit = {}, key = adminKey): Promise<Response> {
  return app.request(path, {
    ...init,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...init.headers },
  });
}

const enc = encodeURIComponent;

run("rutas de mensajes y chats", () => {
  let providerId: string;

  it("envía y luego edita el mensaje", async () => {
    const sent = await j<{ data: { clientMessageId: string } }>(
      await call(`/v1/lines/${LINE}/messages`, {
        method: "POST", body: JSON.stringify({ to: CHAT, text: "original", clientMessageId: "r-1" }),
      }),
    );
    expect(sent.data.clientMessageId).toBe("r-1");
    providerId = `SBX-r-1`;

    await new Promise((r) => setTimeout(r, 400));
    const res = await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/messages/${providerId}`, {
      method: "PATCH", body: JSON.stringify({ text: "corregido" }),
    });
    expect(res.status).toBe(200);

    // Lo editado vuelve editado, con su hora: es lo que pinta «Editado».
    const { data } = await j<{ data: { providerMessageId: string; body: string; editedAt: string | null }[] }>(
      await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/messages?limit=5`));
    const editado = data.find((m) => m.providerMessageId === providerId);
    expect(editado?.body).toBe("corregido");
    expect(editado?.editedAt).not.toBeNull();
  });

  it("pasados 15 minutos no se edita: se dice por qué, en vez de ignorarse", async () => {
    await call(`/v1/lines/${LINE}/messages`, {
      method: "POST", body: JSON.stringify({ to: CHAT, text: "de hace rato", clientMessageId: "r-viejo" }),
    });
    await new Promise((r) => setTimeout(r, 400));
    // WhatsApp no falla con una edición tardía: la descarta en el teléfono
    // de quien la recibe. Sin el 422, el panel diría «Editado» y nadie más
    // vería el cambio.
    await dbh.sql`
      UPDATE message SET timestamp = now() - interval '20 minutes'
      WHERE line_id = ${LINE} AND client_message_id = 'r-viejo'`;
    const res = await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/messages/SBX-r-viejo`, {
      method: "PATCH", body: JSON.stringify({ text: "tarde" }),
    });
    expect(res.status).toBe(422);
    expect((await j<{ detail: string }>(res)).detail).toMatch(/15 minutos.*hace 20 min/);
  });

  it("lo que escribió otro no se edita", async () => {
    const { data } = await j<{ data: { id: string } }>(await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51988777666", text: "suyo" }),
    }));
    await new Promise((r) => setTimeout(r, 300));
    const res = await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/messages/${data.id}`, {
      method: "PATCH", body: JSON.stringify({ text: "mío ahora" }),
    });
    expect(res.status).toBe(422);
    expect((await j<{ detail: string }>(res)).detail).toContain("propios");
  });

  it("reenvía a otro chat de la línea, y el reenviado aparece allí", async () => {
    const { data } = await j<{ data: { id: string } }>(await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51988777666", text: "pásaselo a Bruno" }),
    }));
    await new Promise((r) => setTimeout(r, 300));
    const otro = "51977666555@s.whatsapp.net";
    const res = await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/messages/${data.id}/forward`, {
      method: "POST", body: JSON.stringify({ to: otro }),
    });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 400));
    const { data: hilo } = await j<{ data: { body: string; fromMe: boolean }[] }>(
      await call(`/v1/lines/${LINE}/chats/${enc(otro)}/messages?limit=5`));
    expect(hilo.some((m) => m.fromMe && m.body === "pásaselo a Bruno")).toBe(true);
  });

  it("reacciona y marca como leído", async () => {
    expect((await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/messages/${providerId}/reaction`, {
      method: "POST", body: JSON.stringify({ emoji: "👍" }),
    })).status).toBe(200);

    expect((await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/read`, {
      method: "POST", body: JSON.stringify({ messageIds: [providerId] }),
    })).status).toBe(200);
  });

  it("anuncia que se está escribiendo", async () => {
    const res = await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/presence`, {
      method: "POST", body: JSON.stringify({ presence: "composing" }),
    });
    expect(res.status).toBe(200);
  });

  it("borra el mensaje y lo marca, sin perder la fila", async () => {
    expect((await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/messages/${providerId}`, {
      method: "DELETE",
    })).status).toBe(200);
    const rows = await dbh.sql`
      SELECT deleted_at FROM message WHERE line_id = ${LINE} AND provider_message_id = ${providerId}`;
    expect(rows[0]!["deleted_at"]).not.toBeNull();
  });

  it("una clave acotada puede actuar en su chat pero no en otro", async () => {
    const dentro = await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/presence`, {
      method: "POST", body: JSON.stringify({ presence: "paused" }),
    }, scopedKey);
    expect(dentro.status).toBe(200);

    const fuera = await call(`/v1/lines/${LINE}/chats/${enc("51900000000@s.whatsapp.net")}/presence`, {
      method: "POST", body: JSON.stringify({ presence: "paused" }),
    }, scopedKey);
    expect(fuera.status).toBe(403);
  });
});

run("contactos", () => {
  it("comprueba si un número existe", async () => {
    const res = await call(`/v1/lines/${LINE}/contacts/${enc("51999000111@s.whatsapp.net")}/exists`);
    expect(res.status).toBe(200);
    expect((await j<{ data: { exists: boolean } }>(res)).data.exists).toBe(true);
  });

  it("bloquea y aparece en la lista", async () => {
    expect((await call(`/v1/lines/${LINE}/contacts/${enc(CHAT)}/block`, {
      method: "POST", body: JSON.stringify({ blocked: true }),
    })).status).toBe(200);

    const lista = await j<{ data: { address: string; blocked: boolean }[] }>(
      await call(`/v1/lines/${LINE}/contacts`),
    );
    expect(lista.data.find((c) => c.address === CHAT)?.blocked).toBe(true);
  });
});

run("grupos", () => {
  let grupo: string;

  it("crea un grupo con sus participantes", async () => {
    const res = await call(`/v1/lines/${LINE}/groups`, {
      method: "POST", body: JSON.stringify({ subject: "Equipo", participants: ["51988777666"] }),
    });
    expect(res.status).toBe(201);
    const { data } = await j<{ data: { address: string; participants: { role: string }[] } }>(res);
    grupo = data.address;
    expect(data.participants).toHaveLength(2);
    expect(data.participants[0]!.role).toBe("superadmin");
  });

  it("lee el grupo y lo refleja en la base", async () => {
    const res = await call(`/v1/lines/${LINE}/groups/${enc(grupo)}`);
    expect(res.status).toBe(200);
    const filas = await dbh.sql`SELECT subject, size FROM group_info WHERE line_id = ${LINE}`;
    expect(filas[0]!["subject"]).toBe("Equipo");
    expect(Number(filas[0]!["size"])).toBe(2);
  });

  it("cada participante viene con su nombre, y se sabe cuál es la propia línea", async () => {
    // Es lo que lista el «@» al mencionar: nombres, no números, y sin uno mismo.
    await container.runtime.publish("contact.updated", LINE, {
      address: "51988777666@s.whatsapp.net", savedName: "Ana de Ventas",
    });
    const { data } = await j<{ data: { participants: {
      address: string; name: string; me: boolean;
    }[] } }>(await call(`/v1/lines/${LINE}/groups/${enc(grupo)}`));
    const ana = data.participants.find((p) => p.address.startsWith("51988777666"));
    expect(ana?.name).toBe("Ana de Ventas");
    expect(ana?.me).toBe(false);
    expect(data.participants.filter((p) => p.me)).toHaveLength(1);
  });

  it("informa por participante en vez de un sí o no global", async () => {
    const res = await call(`/v1/lines/${LINE}/groups/${enc(grupo)}/participants`, {
      method: "POST",
      body: JSON.stringify({ action: "add", participants: ["51988777666", "51900000000"] }),
    });
    const { data } = await j<{ data: { ok: boolean; reason?: string }[] }>(res);
    expect(data[0]).toMatchObject({ ok: false, reason: "ya es miembro" });
    expect(data[1]).toMatchObject({ ok: true });
  });

  it("una clave acotada al grupo NO puede tocar quién pertenece", async () => {
    // Puede trabajar en el grupo; decidir sus miembros es otra cosa.
    const s = await mintApiKey();
    await dbh.db.insert(apiKeyTable).values({
      id: "k-rutas-grupo", orgId: ORG, name: "agente grupo", prefix: s.prefix,
      secretHash: s.secretHash, role: "operator", allowedLines: [LINE], allowedChats: [grupo],
    });
    const res = await call(`/v1/lines/${LINE}/groups/${enc(grupo)}/participants`, {
      method: "POST", body: JSON.stringify({ action: "remove", participants: ["51900000000"] }),
    }, s.plaintext);
    expect(res.status).toBe(403);
  });

  it("cambiar el asunto llega al transporte, no solo a nuestro espejo", async () => {
    const res = await call(`/v1/lines/${LINE}/groups/${enc(grupo)}`, {
      method: "PATCH", body: JSON.stringify({ subject: "Equipo nuevo", description: "otra cosa" }),
    });
    expect(res.status).toBe(200);

    // Lo que cuenta es lo que ve el transporte: escribir solo en nuestra tabla
    // enseñaría un asunto que el grupo real no tiene.
    const meta = await container.sandbox!.groupMetadata(LINE as never, parseAddress(grupo));
    expect(meta.subject).toBe("Equipo nuevo");
    expect(meta.description).toBe("otra cosa");

    const filas = await dbh.sql`SELECT subject FROM group_info WHERE address = ${grupo}`;
    expect(filas[0]?.["subject"]).toBe("Equipo nuevo");
  });

  it("da el código de invitación y lo rota cuando se pide", async () => {
    const primero = await j<{ data: { code: string; url: string } }>(
      await call(`/v1/lines/${LINE}/groups/${enc(grupo)}/invite`));
    expect(primero.data.code).toBeTruthy();
    expect(primero.data.url).toContain(primero.data.code);

    // Leerlo dos veces da el mismo: leer no es rotar.
    const otra = await j<{ data: { code: string } }>(
      await call(`/v1/lines/${LINE}/groups/${enc(grupo)}/invite`));
    expect(otra.data.code).toBe(primero.data.code);

    const rotado = await j<{ data: { code: string } }>(
      await call(`/v1/lines/${LINE}/groups/${enc(grupo)}/invite`, { method: "POST" }));
    expect(rotado.data.code).not.toBe(primero.data.code);
  });

  it("salir del grupo lo hace en el transporte y luego lo olvida", async () => {
    const res = await call(`/v1/lines/${LINE}/groups/${enc(grupo)}/leave`, { method: "POST" });
    expect(res.status).toBe(200);

    await expect(
      container.sandbox!.groupMetadata(LINE as never, parseAddress(grupo)),
    ).rejects.toThrow();

    const filas = await dbh.sql`SELECT 1 FROM group_info WHERE address = ${grupo}`;
    expect(filas).toHaveLength(0);
  });
});

run("enviar de todo", () => {
  const CHAT_MEDIOS = "51900888999@s.whatsapp.net";

  /** Sube un fichero como lo haría el panel y devuelve su clave. */
  async function subir(nombre: string, tipo: string, texto: string): Promise<string> {
    const cuerpo = new FormData();
    cuerpo.append("file", new File([texto], nombre, { type: tipo }));
    cuerpo.append("lineId", LINE);
    const res = await app.request("/v1/media", {
      method: "POST",
      headers: { authorization: `Bearer ${adminKey}` },
      body: cuerpo,
    });
    expect(res.status).toBe(201);
    const { data } = await j<{ data: { storageKey: string } }>(res);
    return data.storageKey;
  }

  /** Sube bytes de verdad; hace falta para lo que pasa por ffmpeg. */
  async function subirBytes(nombre: string, tipo: string, bytes: Uint8Array): Promise<string> {
    const cuerpo = new FormData();
    cuerpo.append("file", new File([new Blob([bytes as unknown as ArrayBuffer])], nombre, { type: tipo }));
    cuerpo.append("lineId", LINE);
    const res = await app.request("/v1/media", {
      method: "POST",
      headers: { authorization: `Bearer ${adminKey}` },
      body: cuerpo,
    });
    expect(res.status).toBe(201);
    const { data } = await j<{ data: { storageKey: string } }>(res);
    return data.storageKey;
  }

  /** Un PNG ancho de verdad, para comprobar el relleno a 512×512. */
  async function fabricarPng(): Promise<Uint8Array> {
    return conFfmpeg(["-f", "lavfi", "-i", "testsrc=size=800x200:rate=1:duration=1",
                      "-frames:v", "1"], "x.png");
  }

  async function fabricarAudioWebm(): Promise<Uint8Array> {
    return conFfmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=1",
                      "-c:a", "libopus", "-f", "webm"], "x.webm");
  }

  const enviarCampo = (campo: string, storageKey: string, extra: Record<string, unknown> = {}) =>
    call(`/v1/lines/${LINE}/messages`, {
      method: "POST",
      body: JSON.stringify({
        to: CHAT_MEDIOS, [campo]: { storageKey },
        clientMessageId: `medio-${campo}-${Date.now()}`,
        ...extra,
      }),
    });

  it("envía foto, vídeo, audio, documento y sticker", async () => {
    const casos: { campo: string; nombre: string; tipo: string }[] = [
      { campo: "image", nombre: "foto.jpg", tipo: "image/jpeg" },
      { campo: "video", nombre: "clip.mp4", tipo: "video/mp4" },
      { campo: "audio", nombre: "nota.ogg", tipo: "audio/ogg" },
      { campo: "document", nombre: "factura.pdf", tipo: "application/pdf" },
      { campo: "sticker", nombre: "pegatina.webp", tipo: "image/webp" },
    ];

    for (const caso of casos) {
      const clave = await subir(caso.nombre, caso.tipo, `bytes de ${caso.campo}`);
      const res = await enviarCampo(caso.campo, clave, caso.campo === "document" ? { fileName: caso.nombre } : {});
      expect(res.status, `no se pudo enviar ${caso.campo}`).toBe(202);
    }

    // Y quedan guardados con su fichero, para poder repintarlos al recargar.
    const limite = Date.now() + 8000;
    for (;;) {
      const filas = await dbh.sql`
        SELECT kind FROM message
        WHERE line_id = ${LINE} AND chat_id = ${CHAT_MEDIOS} AND from_me = true
          AND media_key IS NOT NULL`;
      if (filas.length >= casos.length) break;
      if (Date.now() > limite) throw new Error(`solo ${filas.length} de ${casos.length} con fichero`);
      await new Promise((r) => setTimeout(r, 80));
    }
  });

  it("una imagen cualquiera se CONVIERTE en sticker de 512×512", async () => {
    /*
     * Un sticker tiene que ser WebP. Antes se rechazaba, y es mejor
     * convertirlo: lo que quiere quien manda una foto como sticker es que
     * salga, no leer un requisito de formato.
     *
     * Lo que no puede pasar es enviarlo tal cual: WhatsApp acepta el envío sin
     * error y entrega un cuadrado roto, un fallo que descubre el destinatario.
     */
    const png = await fabricarPng();
    const clave = await subirBytes("foto.png", "image/png", png);
    const res = await enviarCampo("sticker", clave);
    expect(res.status).toBe(202);

    const limite = Date.now() + 15000;
    for (;;) {
      const filas = await dbh.sql`
        SELECT media_mime FROM message
        WHERE line_id = ${LINE} AND chat_id = ${CHAT_MEDIOS}
          AND kind = 'sticker' AND from_me = true AND media_mime = 'image/webp'`;
      if (filas.length > 0) break;
      if (Date.now() > limite) throw new Error("el sticker no se convirtió a WebP");
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 40_000);

  it("una nota de voz grabada en el navegador se convierte a OGG/Opus", async () => {
    // Chrome graba WebM/Opus. El flujo es el bueno, el envoltorio no: así
    // llegaría una nota de voz que no suena.
    const webm = await fabricarAudioWebm();
    const clave = await subirBytes("nota.webm", "audio/webm;codecs=opus", webm);
    const res = await call(`/v1/lines/${LINE}/messages`, {
      method: "POST",
      body: JSON.stringify({
        to: CHAT_MEDIOS, audio: { storageKey: clave }, ptt: true,
        clientMessageId: `nota-${Date.now()}`,
      }),
    });
    expect(res.status).toBe(202);

    const limite = Date.now() + 15000;
    for (;;) {
      const filas = await dbh.sql`
        SELECT media_mime FROM message
        WHERE line_id = ${LINE} AND chat_id = ${CHAT_MEDIOS}
          AND kind = 'audio' AND from_me = true AND media_mime = 'audio/ogg'`;
      if (filas.length > 0) break;
      if (Date.now() > limite) throw new Error("la nota no se convirtió a OGG");
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 40_000);

  it("un vídeo en el campo de la foto se rechaza", async () => {
    const clave = await subir("clip.mp4", "video/mp4", "vídeo");
    const res = await enviarCampo("image", clave);
    expect(res.status).toBe(422);
  });

  it("al aceptar un envío con fichero devuelve ya su URL firmada", async () => {
    /*
     * Sin esto, quien envía pinta el mensaje con un hueco de «descargando…»
     * que no se rellena nunca: el fichero ya está en el almacén, pero nadie le
     * ha dado una URL. Solo se veía tras recargar la página.
     */
    const clave = await subir("foto2.jpg", "image/jpeg", "bytes");
    const res = await enviarCampo("image", clave);
    expect(res.status).toBe(202);
    const { data } = await j<{ data: { media: { url: string; mimeType: string } | null } }>(res);
    expect(data.media).not.toBeNull();
    expect(data.media!.mimeType).toBe("image/jpeg");

    // Y la URL sirve de verdad, sin credencial.
    const ruta = data.media!.url.slice(data.media!.url.indexOf("/v1/media"));
    expect((await app.request(ruta)).status).toBe(200);
  });

  it("el medio enviado se devuelve en el listado con su URL", async () => {
    const { data } = await j<{ data: { fromMe: boolean; kind: string; media: { url: string } | null }[] }>(
      await call(`/v1/lines/${LINE}/chats/${enc(CHAT_MEDIOS)}/messages?limit=20`));
    const propios = data.filter((m) => m.fromMe && m.media);
    expect(propios.length).toBeGreaterThanOrEqual(5);
  });
});

run("nombres de conversaciones", () => {
  it("aprende el nombre con el PRIMER mensaje de una conversación nueva", async () => {
    /*
     * El título vive en la fila de la conversación, que la crea la propia
     * ingesta. Aprender el nombre antes de crearla perdía justo el mensaje que
     * lo trae, y el nombre no aparecía hasta el segundo.
     */
    const chat = "51901000003@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST",
      body: JSON.stringify({ from: "51901000003", text: "hola", pushName: "Grace Hopper" }),
    });

    const limite = Date.now() + 6000;
    for (;;) {
      const { data } = await j<{ data: { displayName: string; address: string } }>(
        await call(`/v1/lines/${LINE}/chats/${enc(chat)}`));
      if (data.displayName === "Grace Hopper") break;
      if (Date.now() > limite) throw new Error(`no aprendió el nombre: ${data.displayName}`);
      await new Promise((r) => setTimeout(r, 80));
    }
  });

  it("de un LID sin nombre enseña el TELÉFONO, no el número opaco", async () => {
    /*
     * Un LID son quince cifras que no se parecen a un teléfono. Enseñarlo solo
     * deja la conversación sin identificar; el teléfono, cuando lo sabemos,
     * sí se reconoce.
     */
    await container.runtime.publish("message.received", LINE, {
      key: {
        id: "SBX-nombre-lid", remoteJid: "555000777@lid",
        remoteJidAlt: "51900666777@s.whatsapp.net", fromMe: false,
      },
      kind: "text", text: "desde un lid", timestamp: Date.now(),
    });

    const limite = Date.now() + 6000;
    for (;;) {
      const res = await call(`/v1/lines/${LINE}/chats/${enc("555000777@lid")}`);
      if (res.status === 200) {
        const { data } = await j<{ data: { displayName: string; phone: string | null } }>(res);
        if (data.phone) {
          expect(data.displayName).toBe("+51900666777");
          break;
        }
      }
      if (Date.now() > limite) throw new Error("no resolvió el teléfono del LID");
      await new Promise((r) => setTimeout(r, 80));
    }
  });

  it("los estados se llaman Estados, no como el último que publicó", async () => {
    // En `status@broadcast` el remitente es quien publicó: usarlo como título
    // enseñaba el nombre de un contacto cualquiera donde debe decir "Estados".
    await container.runtime.publish("message.received", LINE, {
      key: { id: "SBX-estado-1", remoteJid: "status@broadcast", fromMe: false },
      pushName: "Quien Publicó",
      kind: "text", text: "un estado", timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 700));

    const res = await call(`/v1/lines/${LINE}/chats/${enc("status@broadcast")}`);
    if (res.status === 200) {
      const { data } = await j<{ data: { displayName: string } }>(res);
      expect(data.displayName).toBe("Estados");
    }
  });

  it("en un grupo, el nombre de quien habla NO se pone como título del grupo", async () => {
    // Poner el nombre del último que habló como título del grupo es el error
    // obvio y deja el grupo renombrándose solo con cada mensaje.
    const grupo = "120999@g.us";
    await container.runtime.publish("message.received", LINE, {
      key: {
        id: "SBX-grupo-1", remoteJid: grupo,
        participant: "51900555444@s.whatsapp.net", fromMe: false,
      },
      pushName: "Alan Turing",
      kind: "text", text: "hola grupo", timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 700));

    const res = await call(`/v1/lines/${LINE}/chats/${enc(grupo)}`);
    if (res.status === 200) {
      const { data } = await j<{ data: { displayName: string } }>(res);
      expect(data.displayName).not.toBe("Alan Turing");
    }

    // Pero sí se guarda como nombre del PARTICIPANTE.
    const filas = await dbh.sql`
      SELECT push_name FROM contact
      WHERE line_id = ${LINE} AND address = '51900555444@s.whatsapp.net'`;
    expect(filas[0]?.["push_name"]).toBe("Alan Turing");
  });
});

run("lo pendiente que WhatsApp entrega otra vez al reconectar", () => {
  const CHAT_REP = "51900333222@s.whatsapp.net";
  const estado = async () => (await j<{ data: { unreadCount: number; lastMessageAt: string | null } }>(
    await call(`/v1/lines/${LINE}/chats/${enc(CHAT_REP)}`))).data;

  it("un mensaje repetido no suma otro «sin leer»", async () => {
    const mensaje = {
      key: { id: "SBX-rep-1", remoteJid: CHAT_REP, fromMe: false },
      kind: "text", text: "llegó dos veces", timestamp: Date.now(),
    };
    await container.runtime.publish("message.received", LINE, mensaje);
    await new Promise((r) => setTimeout(r, 500));
    expect((await estado()).unreadCount).toBe(1);

    await container.runtime.publish("message.received", LINE, mensaje);
    await new Promise((r) => setTimeout(r, 500));
    expect((await estado()).unreadCount).toBe(1);
  });

  it("un pendiente antiguo no hace retroceder la hora de la conversación", async () => {
    const antes = (await estado()).lastMessageAt;
    await container.runtime.publish("message.received", LINE, {
      key: { id: "SBX-rep-viejo", remoteJid: CHAT_REP, fromMe: false },
      kind: "text", text: "de hace dos días", timestamp: Date.now() - 2 * 24 * 3600_000,
    });
    await new Promise((r) => setTimeout(r, 500));
    const despues = await estado();
    expect(despues.lastMessageAt).toBe(antes);
    // Pero sí se guarda y cuenta: es un mensaje que no habías visto.
    expect(despues.unreadCount).toBe(2);
  });
});

run("stickers con audio guardados como no compatibles", () => {
  it("se reparan: pasan a sticker y se encola su descarga", async () => {
    const raw = {
      key: { id: "SBX-sticker-audio", remoteJid: "51900222111@s.whatsapp.net", fromMe: false },
      raw: {
        key: { id: "SBX-sticker-audio", remoteJid: "51900222111@s.whatsapp.net", fromMe: false },
        message: {
          audioStickerMessage: {
            message: { stickerMessage: { mimetype: "image/webp", audioMessage: { seconds: 5 } } },
          },
        },
      },
    };
    await dbh.sql`
      INSERT INTO message (id, timestamp, line_id, chat_id, provider_message_id, sender_address,
                           from_me, kind, raw, state)
      VALUES ('m-sticker-audio', now(), ${LINE}, '51900222111@s.whatsapp.net', 'SBX-sticker-audio',
              '51900222111@s.whatsapp.net', false, 'unknown', ${JSON.stringify(raw)}::jsonb, 'delivered')`;

    expect(await container.runtime.repararStickersConAudio()).toBe(1);
    const [fila] = await dbh.sql`SELECT kind FROM message WHERE id = 'm-sticker-audio'`;
    expect(fila?.["kind"]).toBe("sticker");
    // Repetirlo no vuelve a tocar nada.
    expect(await container.runtime.repararStickersConAudio()).toBe(0);
  });
});

run("lo escrito desde el teléfono", () => {
  const CHAT_TEL = "51900777111@s.whatsapp.net";

  it("un mensaje enviado desde la app aparece en la conversación", async () => {
    /*
     * Llega como eco con `fromMe` y antes se tiraba: la conversación en el
     * panel se quedaba con la mitad, sin lo que el propio usuario había
     * contestado desde el móvil.
     */
    await container.runtime.publish("message.sent", LINE, {
      key: { id: "SBX-tel-1", remoteJid: CHAT_TEL, fromMe: true },
      kind: "text", text: "escrito desde el teléfono", timestamp: Date.now(),
    });

    const limite = Date.now() + 6000;
    for (;;) {
      const { data } = await j<{ data: { body: string | null; fromMe: boolean; state: string }[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(CHAT_TEL)}/messages?limit=10`));
      const m = data.find((x) => x.body === "escrito desde el teléfono");
      if (m) {
        expect(m.fromMe).toBe(true);
        // Ya salió: nace enviado, no en cola.
        expect(m.state).toBe("sent");
        return;
      }
      if (Date.now() > limite) throw new Error("no apareció lo escrito desde el teléfono");
      await new Promise((r) => setTimeout(r, 80));
    }
  });

  it("no suma pendientes y además los pone a cero", async () => {
    // Escribir desde el teléfono significa que ya has leído esa conversación.
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51900777111", text: "te escribo" }),
    });
    const limite = Date.now() + 6000;
    for (;;) {
      const { data } = await j<{ data: { unreadCount: number } }>(
        await call(`/v1/lines/${LINE}/chats/${enc(CHAT_TEL)}`));
      if (data.unreadCount > 0) break;
      if (Date.now() > limite) throw new Error("no llegó a tener pendientes");
      await new Promise((r) => setTimeout(r, 80));
    }

    await container.runtime.publish("message.sent", LINE, {
      key: { id: "SBX-tel-2", remoteJid: CHAT_TEL, fromMe: true },
      kind: "text", text: "contesto desde el móvil", timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 700));

    const { data } = await j<{ data: { unreadCount: number } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(CHAT_TEL)}`));
    expect(data.unreadCount).toBe(0);
  });

  it("el eco de lo que enviamos NOSOTROS no se duplica", async () => {
    /*
     * Nuestro envío ya tiene fila desde que se encola. Sin reconocer el eco,
     * cada mensaje del panel aparecería dos veces.
     */
    await call(`/v1/lines/${LINE}/messages`, {
      method: "POST",
      body: JSON.stringify({ to: CHAT_TEL, text: "desde el panel", clientMessageId: "eco-1" }),
    });
    await new Promise((r) => setTimeout(r, 800));

    await container.runtime.publish("message.sent", LINE, {
      key: { id: "SBX-eco-1", remoteJid: CHAT_TEL, fromMe: true },
      clientMessageId: "eco-1",
      kind: "text", text: "desde el panel", timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 700));

    const filas = await dbh.sql`
      SELECT count(*)::int AS n FROM message
      WHERE line_id = ${LINE} AND chat_id = ${CHAT_TEL} AND body = 'desde el panel'`;
    expect(filas[0]?.["n"]).toBe(1);

    // El eco deja el original guardado: es lo que Baileys necesita para
    // reenviar un mensaje propio.
    const [conRaw] = await dbh.sql`
      SELECT raw FROM message WHERE line_id = ${LINE} AND client_message_id = 'eco-1'`;
    expect(conRaw?.["raw"]).toMatchObject({ key: { id: "SBX-eco-1" } });
  });
});

run("borrar una línea", () => {
  it("deja de aparecer en el listado", async () => {
    /*
     * El borrado es blando —la bitácora necesita saber qué línea mandó qué—
     * pero eso es cosa de la base. Una línea borrada que sigue en la lista es
     * un borrado que no funciona.
     */
    const creada = await j<{ data: { id: string } }>(
      await call("/v1/lines", {
        method: "POST",
        body: JSON.stringify({ name: "Para borrar", slug: `borrar-${Date.now()}`, channelKind: "sandbox" }),
      }));

    const antes = await j<{ data: { id: string }[] }>(await call("/v1/lines"));
    expect(antes.data.map((l) => l.id)).toContain(creada.data.id);

    expect((await call(`/v1/lines/${creada.data.id}`, { method: "DELETE" })).status).toBe(200);

    const despues = await j<{ data: { id: string }[] }>(await call("/v1/lines"));
    expect(despues.data.map((l) => l.id)).not.toContain(creada.data.id);
  });
});

run("reacciones y stickers", () => {
  const CHAT_R = "51900888111@s.whatsapp.net";

  it("una reacción recibida se guarda y vuelve con el mensaje", async () => {
    /*
     * La tabla existía desde el principio y no la escribía nadie: las
     * reacciones llegaban, se publicaban por el socket y se perdían al
     * recargar la página.
     */
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51900888111", text: "reacciona a esto" }),
    });
    const limite = Date.now() + 6000;
    let id = "";
    for (;;) {
      const filas = await dbh.sql`
        SELECT provider_message_id FROM message
        WHERE line_id = ${LINE} AND chat_id = ${CHAT_R} ORDER BY timestamp DESC LIMIT 1`;
      if (filas[0]?.["provider_message_id"]) { id = String(filas[0]["provider_message_id"]); break; }
      if (Date.now() > limite) throw new Error("el mensaje no llegó");
      await new Promise((r) => setTimeout(r, 80));
    }

    await container.runtime.publish("message.reaction", LINE, {
      key: { id, remoteJid: CHAT_R, fromMe: false, participant: CHAT_R },
      emoji: "👍",
    });
    await new Promise((r) => setTimeout(r, 600));

    const { data } = await j<{ data: { providerMessageId: string | null; reacciones: { emoji: string; cuantas: number }[] }[] }>(
      await call(`/v1/lines/${LINE}/chats/${enc(CHAT_R)}/messages?limit=10`));
    const m = data.find((x) => x.providerMessageId === id)!;
    expect(m.reacciones).toEqual([{ emoji: "👍", cuantas: 1, mia: false }]);
  });

  it("un emoji vacío RETIRA la reacción en vez de guardar una vacía", async () => {
    // Es como lo expresa WhatsApp. Guardar la cadena vacía obligaría a
    // filtrarla en cada consulta y a pintar un globo sin emoji.
    const filas = await dbh.sql`
      SELECT provider_message_id FROM message
      WHERE line_id = ${LINE} AND chat_id = ${CHAT_R} ORDER BY timestamp DESC LIMIT 1`;
    const id = String(filas[0]!["provider_message_id"]);

    await container.runtime.publish("message.reaction", LINE, {
      key: { id, remoteJid: CHAT_R, fromMe: false, participant: CHAT_R },
      emoji: "",
    });
    await new Promise((r) => setTimeout(r, 600));

    const quedan = await dbh.sql`
      SELECT 1 FROM reaction WHERE line_id = ${LINE} AND provider_message_id = ${id}`;
    expect(quedan).toHaveLength(0);
  });

  it("los stickers vistos se ofrecen agrupados, no repetidos", async () => {
    const { data } = await j<{ data: { storageKey: string; url: string }[] }>(
      await call(`/v1/lines/${LINE}/stickers`));
    const claves = data.map((s) => s.storageKey);
    expect(new Set(claves).size).toBe(claves.length);
  });
});

run("estados y no leídos", () => {
  it("los estados NO salen entre las conversaciones", async () => {
    /*
     * Llegan todos a la misma dirección, así que como conversación no
     * significan nada: colados en la lista ponían «Estados» con el nombre del
     * último que publicó, que no es de nadie.
     */
    await container.runtime.publish("message.received", LINE, {
      key: { id: "SBX-est-1", remoteJid: "status@broadcast", fromMe: false },
      pushName: "Quien publica", kind: "text", text: "un estado", timestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 700));

    const { data } = await j<{ data: { address: string }[] }>(
      await call(`/v1/lines/${LINE}/chats?limit=200`));
    expect(data.map((c) => c.address)).not.toContain("status@broadcast");
  });

  it("pero sí en su propia vista, agrupados por quién publicó", async () => {
    const { data } = await j<{ data: { address: string; items: unknown[] }[] }>(
      await call(`/v1/lines/${LINE}/statuses`));
    expect(data.length).toBeGreaterThan(0);
    expect(data[0]!.items.length).toBeGreaterThan(0);
  });

  it("abrir una conversación pone su contador a cero", async () => {
    // Sin esto, el globo de no leídos se quedaba puesto mientras uno está
    // leyendo justo esa conversación.
    const chat = "51900111999@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51900111999", text: "uno" }),
    });
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51900111999", text: "dos" }),
    });

    const limite = Date.now() + 6000;
    for (;;) {
      const { data } = await j<{ data: { unreadCount: number } }>(
        await call(`/v1/lines/${LINE}/chats/${enc(chat)}`));
      if (data.unreadCount > 0) break;
      if (Date.now() > limite) throw new Error("no llegó a tener pendientes");
      await new Promise((r) => setTimeout(r, 80));
    }

    const res = await call(`/v1/lines/${LINE}/chats/${enc(chat)}/read`, {
      method: "POST", body: "{}",
    });
    expect(res.status).toBe(200);

    const { data } = await j<{ data: { unreadCount: number } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(chat)}`));
    expect(data.unreadCount).toBe(0);
  });
});

run("eliminar una conversación", () => {
  const CHAT_BORRAR = "51901000002@s.whatsapp.net";

  it("por defecto se quita solo de aquí, y en la red sigue", async () => {
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51901000002", text: "hola" }),
    });
    await esperarChat(CHAT_BORRAR, true);

    const res = await call(`/v1/lines/${LINE}/chats/${enc(CHAT_BORRAR)}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    await esperarChat(CHAT_BORRAR, false);

    // En el transporte la conversación sigue: «quitar de aquí» no la toca.
    expect(container.sandbox!.thread(LINE as never, CHAT_BORRAR).length).toBeGreaterThan(0);
  });

  it("con scope=network desaparece TAMBIÉN del transporte", async () => {
    /*
     * Es la diferencia que la gente quiere cuando dice «eliminar»: que no
     * aparezca. Vaciar deja el chat en la lista sin mensajes; esto lo quita.
     */
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51901000002", text: "otra vez" }),
    });
    await esperarChat(CHAT_BORRAR, true);

    const res = await call(
      `/v1/lines/${LINE}/chats/${enc(CHAT_BORRAR)}?scope=network`, { method: "DELETE" });
    expect(res.status).toBe(200);
    await esperarChat(CHAT_BORRAR, false);
    expect(container.sandbox!.thread(LINE as never, CHAT_BORRAR)).toHaveLength(0);
  });

  async function esperarChat(chat: string, debeExistir: boolean): Promise<void> {
    const limite = Date.now() + 6000;
    for (;;) {
      const res = await call(`/v1/lines/${LINE}/chats/${enc(chat)}`);
      if ((res.status === 200) === debeExistir) return;
      if (Date.now() > limite) {
        throw new Error(`la conversación ${debeExistir ? "no apareció" : "no se fue"}`);
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  }
});

run("los dos nombres de un contacto", () => {
  const CHAT_NOMBRES = "51900333444@s.whatsapp.net";

  it("el que TÚ guardaste gana al que esa persona se puso", async () => {
    /*
     * Los dos se guardan y los dos valen: el tuyo manda al enseñarlo porque
     * lo elegiste para reconocerla, y el suyo es el recambio cuando no la
     * tienes en la agenda. Pisar uno con el otro perdería información.
     */
    await container.runtime.publish("message.received", LINE, {
      key: { id: "SBX-nom-1", remoteJid: CHAT_NOMBRES, fromMe: false },
      pushName: "Como se llama él",
      kind: "text", text: "hola", timestamp: Date.now(),
    });
    await esperarNombre(CHAT_NOMBRES, "Como se llama él");

    await container.runtime.publish("contact.updated", LINE, {
      address: CHAT_NOMBRES,
      savedName: "Como lo guardé yo",
      pushName: "Como se llama él",
    });
    await esperarNombre(CHAT_NOMBRES, "Como lo guardé yo");

    // Y el suyo sigue ahí: la ficha los enseña por separado.
    const { data } = await j<{ data: { savedName: string; pushName: string } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(CHAT_NOMBRES)}`));
    expect(data.savedName).toBe("Como lo guardé yo");
    expect(data.pushName).toBe("Como se llama él");
  });

  it("un evento con solo el nombre propio NO borra el que guardaste", async () => {
    // Es lo que pasa cada vez que alguien se renombra: llega su nombre nuevo y
    // nada más. Si pisara, perderías tu agenda sin tocar nada.
    await container.runtime.publish("contact.updated", LINE, {
      address: CHAT_NOMBRES,
      pushName: "Nombre nuevo suyo",
    });
    await new Promise((r) => setTimeout(r, 600));

    const { data } = await j<{ data: { displayName: string; savedName: string; pushName: string } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(CHAT_NOMBRES)}`));
    expect(data.savedName).toBe("Como lo guardé yo");
    expect(data.pushName).toBe("Nombre nuevo suyo");
    expect(data.displayName).toBe("Como lo guardé yo");
  });

  async function esperarNombre(chat: string, esperado: string): Promise<void> {
    const limite = Date.now() + 6000;
    for (;;) {
      const res = await call(`/v1/lines/${LINE}/chats/${enc(chat)}`);
      if (res.status === 200) {
        const { data } = await j<{ data: { displayName: string } }>(res);
        if (data.displayName === esperado) return;
      }
      if (Date.now() > limite) throw new Error(`el nombre no llegó a ser «${esperado}»`);
      await new Promise((r) => setTimeout(r, 80));
    }
  }
});

run("reintento de envíos", () => {
  it("un mensaje entregado NO se puede reintentar", async () => {
    // Reintentar uno entregado sería mandarlo dos veces al destinatario.
    await call(`/v1/lines/${LINE}/messages`, {
      method: "POST",
      body: JSON.stringify({ to: CHAT, text: "va bien", clientMessageId: "ok-1" }),
    });
    await new Promise((r) => setTimeout(r, 500));
    const res = await call(`/v1/lines/${LINE}/messages/m-ok-1/resend`, { method: "POST" });
    expect(res.status).toBe(409);
    expect((await j<{ detail: string }>(res)).detail).toContain("failed");
  });

  it("uno que falló se reencola con el MISMO identificador de cliente", async () => {
    await call(`/v1/lines/${LINE}/messages`, {
      method: "POST",
      body: JSON.stringify({ to: CHAT, text: "falló", clientMessageId: "fallido-1" }),
    });
    /*
     * Se espera a que el mensaje llegue a leído y se marca como fallido.
     *
     * Esta prueba fallaba de vez en cuando y la primera vez se achacó a la
     * prueba. Era el motor: al terminar el envío escribía «enviado» encima de
     * lo que hubiera, y pisaba tanto el leído como el fallido. Ver «un acuse
     * que llega antes de que termine el envío no se pierde» en el motor.
     */
    const limite = Date.now() + 6000;
    for (;;) {
      const [f] = await dbh.sql<{ state: string }[]>`
        SELECT state FROM message WHERE line_id = ${LINE} AND client_message_id = 'fallido-1'`;
      if (f?.state === "read") break;
      if (Date.now() > limite) throw new Error(`el envío no terminó (${f?.state ?? "sin fila"})`);
      await new Promise((r) => setTimeout(r, 60));
    }
    await dbh.sql`
      UPDATE message SET state = 'failed', failure_reason = 'prueba'
      WHERE line_id = ${LINE} AND client_message_id = 'fallido-1'`;

    // El panel dice por qué no salió: el motivo viaja con el mensaje.
    const { data: hilo } = await j<{ data: { id: string; state: string; failureReason: string | null }[] }>(
      await call(`/v1/lines/${LINE}/chats/${enc(CHAT)}/messages?limit=10`));
    expect(hilo.find((m) => m.id === "m-fallido-1")).toMatchObject({ state: "failed", failureReason: "prueba" });

    const res = await call(`/v1/lines/${LINE}/messages/m-fallido-1/resend`, { method: "POST" });
    expect(res.status).toBe(202);
    const { data } = await j<{ data: { clientMessageId: string } }>(res);
    // El mismo: si el anterior llegó a salir, la idempotencia lo detiene.
    expect(data.clientMessageId).toBe("fallido-1");

    const filas = await dbh.sql`
      SELECT state, failure_reason FROM message
      WHERE line_id = ${LINE} AND client_message_id = 'fallido-1'`;
    expect(filas[0]?.["failure_reason"]).toBeNull();
  });

  it("un mensaje que no existe es 404", async () => {
    expect((await call(`/v1/lines/${LINE}/messages/no-existe/resend`, { method: "POST" })).status)
      .toBe(404);
  });
});

run("medios entrantes e identidad", () => {
  async function esperarFila<T>(dame: () => Promise<T | null>): Promise<T> {
    const limite = Date.now() + 8000;
    for (;;) {
      const v = await dame();
      if (v !== null) return v;
      if (Date.now() > limite) throw new Error("no llegó a tiempo");
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  it("un fichero que no se pudo bajar se puede reintentar, y llega", async () => {
    /*
     * Antes un fallo era para siempre: el trabajo se agotaba y no había forma
     * de pedirlo otra vez, ni después de arreglar la causa. Se simula el
     * fallo borrando el fichero y dejando el motivo, como queda en la base.
     */
    const chat = "51900222444@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51900222444", text: "foto", kind: "image" }),
    });
    const id = await esperarFila(async () => {
      const [f] = await dbh.sql`SELECT id FROM message
        WHERE line_id = ${LINE} AND chat_id = ${chat} AND media_key IS NOT NULL`;
      return (f?.["id"] as string | undefined) ?? null;
    });
    await dbh.sql`UPDATE message SET media_key = NULL,
      failure_reason = 'no se pudo traer el medio: fetch failed' WHERE id = ${id}`;

    const res = await call(
      `/v1/lines/${LINE}/chats/${enc(chat)}/messages/${enc(id)}/media/retry`, { method: "POST" });
    expect(res.status).toBe(202);
    expect((await j<{ data: { queued: boolean } }>(res)).data.queued).toBe(true);

    const fila = await esperarFila(async () => {
      const [f] = await dbh.sql`SELECT media_key, failure_reason FROM message WHERE id = ${id}`;
      return f?.["media_key"] ? f : null;
    });
    expect(fila["failure_reason"]).toBeNull();

    // Con el fichero ya puesto no hay nada que reintentar.
    const otra = await call(
      `/v1/lines/${LINE}/chats/${enc(chat)}/messages/${enc(id)}/media/retry`, { method: "POST" });
    expect((await j<{ data: { queued: boolean } }>(otra)).data.queued).toBe(false);
    // Y por otra conversación no se llega a él.
    expect((await call(
      `/v1/lines/${LINE}/chats/${enc("51900000001@s.whatsapp.net")}/messages/${enc(id)}/media/retry`,
      { method: "POST" })).status).toBe(404);
  });

  it("una foto que llega se descarga, se guarda y se puede descargar", async () => {
    /*
     * WhatsApp no manda el fichero: manda una referencia cifrada. Sin
     * descargarla, una foto que llega es una fila en la base y ninguna forma
     * de ver la foto, que es lo que pasaba antes.
     */
    const chat = "51900222333@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST",
      body: JSON.stringify({ from: "51900222333", text: "mira esto", kind: "image" }),
    });

    const limite = Date.now() + 8000;
    let fila: Record<string, unknown> | undefined;
    for (;;) {
      const filas = await dbh.sql`
        SELECT media_key, media_mime, media_size, failure_reason
        FROM message WHERE line_id = ${LINE} AND chat_id = ${chat}`;
      fila = filas[0];
      if (fila?.["media_key"]) break;
      if (Date.now() > limite) {
        throw new Error(`el medio no se guardó: ${JSON.stringify(fila ?? null)}`);
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(fila["media_mime"]).toBe("image/jpeg");
    expect(Number(fila["media_size"])).toBeGreaterThan(0);
    expect(fila["failure_reason"]).toBeNull();
  });

  it("el listado devuelve el medio con una URL firmada que sirve de verdad", async () => {
    /*
     * El fichero estaba en disco y la API no lo exponía: el panel pintaba la
     * palabra "image" en cursiva. Sin la URL aquí no hay nada que enseñar.
     */
    const chat = "51900222333@s.whatsapp.net";
    const limite = Date.now() + 8000;
    let medio: { url: string; mimeType: string } | null = null;
    for (;;) {
      const { data } = await j<{ data: { kind: string; media: { url: string; mimeType: string } | null }[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(chat)}/messages?limit=20`));
      medio = data.find((m) => m.kind === "image")?.media ?? null;
      if (medio) break;
      if (Date.now() > limite) throw new Error("el listado no trae el medio");
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(medio.mimeType).toBe("image/jpeg");

    // La URL lleva su propia credencial: la firma y la caducidad. Tiene que
    // servir el fichero SIN cabecera de autorización, que es lo que permite
    // pegarla en un `<img>`.
    const ruta = medio.url.slice(medio.url.indexOf("/v1/media"));
    const res = await app.request(ruta);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");

    /*
     * Y con la firma tocada, no.
     *
     * Se sustituye la firma ENTERA, no su primer carácter: cambiarlo por un
     * «0» dejaba la firma intacta una de cada dieciséis veces, y la prueba
     * fallaba sola sin que nada estuviera roto.
     */
    const falsa = await app.request(ruta.replace(/signature=[^&]*/, "signature=invalida"));
    expect(falsa.status).toBe(403);
  });

  it("un mensaje de texto no encola ninguna descarga", async () => {
    // Encolar un trabajo por cada mensaje de texto llenaría la cola de nada.
    const antes = await dbh.sql`SELECT count(*)::int AS n FROM omni_job WHERE queue = 'inbound-media'`;
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51900222333", text: "solo texto" }),
    });
    await new Promise((r) => setTimeout(r, 500));
    const despues = await dbh.sql`SELECT count(*)::int AS n FROM omni_job WHERE queue = 'inbound-media'`;
    expect(despues[0]?.["n"]).toBe(antes[0]?.["n"]);
  });

  it("de un LID sin mapear decimos que NO lo sabemos, no lo adivinamos", async () => {
    /*
     * Adivinar el teléfono por los dígitos del LID confundiría a dos personas
     * distintas. `null` significa "no lo sabemos", que es la verdad.
     */
    const { data } = await j<{ data: { phone: string | null; kind: string } }>(
      await call(`/v1/lines/${LINE}/identity/${enc("555000111@lid")}`));
    expect(data.kind).toBe("lid");
    expect(data.phone).toBeNull();
  });

  it("aprende el mapeo LID↔teléfono de lo que trae el mensaje", async () => {
    // Es la ÚNICA vez que WhatsApp lo dice; si no se guarda aquí, ese LID no
    // se puede atar a nadie nunca más.
    await container.runtime.publish("message.received", LINE, {
      key: {
        id: "SBX-lid-1",
        remoteJid: "555000999@lid",
        remoteJidAlt: "51900444555@s.whatsapp.net",
        fromMe: false,
      },
      kind: "text", text: "hola desde un lid", timestamp: Date.now(),
    });

    const limite = Date.now() + 5000;
    for (;;) {
      const res = await j<{ data: { phone: string | null } }>(
        await call(`/v1/lines/${LINE}/identity/${enc("555000999@lid")}`));
      if (res.data.phone === "51900444555@s.whatsapp.net") break;
      if (Date.now() > limite) throw new Error("no aprendió el mapeo");
      await new Promise((r) => setTimeout(r, 80));
    }

    // Y al revés: del teléfono al LID.
    const inverso = await j<{ data: { lid: string | null } }>(
      await call(`/v1/lines/${LINE}/identity/${enc("51900444555@s.whatsapp.net")}`));
    expect(inverso.data.lid).toBe("555000999@lid");
  });
});

run("organización y limpieza", () => {
  it("dice de qué organización es la credencial, con sus líneas por canal", async () => {
    const { data } = await j<{ data: { slug: string; lines: number; linesByChannel: Record<string, number> } }>(
      await call("/v1/org"));
    expect(data.slug).toBe("rutas");
    expect(data.lines).toBeGreaterThan(0);
    expect(data.linesByChannel["sandbox"]).toBeGreaterThan(0);
  });

  /** Espera a que la ingesta —que es asíncrona— haya creado la conversación. */
  async function esperarChat(chat: string): Promise<void> {
    await esperar(
      async () => (await call(`/v1/lines/${LINE}/chats/${enc(chat)}`)).status === 200,
      `la conversación ${chat} apareció`,
    );
  }

  async function esperarValor<T>(dame: () => Promise<T | null>, que: string): Promise<T> {
    const limite = Date.now() + 6000;
    for (;;) {
      const v = await dame();
      if (v !== null) return v;
      if (Date.now() > limite) throw new Error(`no se cumplió: ${que}`);
      await new Promise((r) => setTimeout(r, 70));
    }
  }

  async function esperar(cumple: () => Promise<boolean>, que: string): Promise<void> {
    const limite = Date.now() + 6000;
    for (;;) {
      if (await cumple()) return;
      if (Date.now() > limite) throw new Error(`no se cumplió: ${que}`);
      await new Promise((r) => setTimeout(r, 70));
    }
  }

  it("una mención en un grupo sale con el nombre, en el hilo, en el adelanto y en vivo", async () => {
    /*
     * WhatsApp manda `@120238196658384` en el texto y la dirección aparte. El
     * caso difícil, y el real: la persona mencionada por su LID está en la
     * agenda bajo su TELÉFONO, y solo el mapa de identidad las une.
     */
    const grupo = "120363000000000777@g.us";
    const quienEscribe = "220000000000001@lid";
    const mencionada = "220000000000002@lid";
    const suTelefono = "51911222333@s.whatsapp.net";
    const desconocida = "220000000000003@lid";

    await dbh.sql`
      INSERT INTO identity_map (line_id, lid, phone)
      VALUES (${LINE}, ${mencionada}, ${suTelefono})
      ON CONFLICT DO NOTHING`;
    // En la agenda, bajo el teléfono: «Raquel». Y el suyo propio, «Nadkym».
    await container.runtime.publish("contact.updated", LINE, {
      address: suTelefono, savedName: "Raquel", pushName: null,
    });
    await container.runtime.publish("contact.updated", LINE, {
      address: mencionada, savedName: null, pushName: "Nadkym",
    });
    // Quien escribe solo tiene @usuario.
    await container.runtime.publish("contact.updated", LINE, {
      address: quienEscribe, savedName: null, pushName: null, username: "andre.v",
    });

    const vivos: Record<string, unknown>[] = [];
    container.runtime.onEvent((e) => {
      if (e.event === "message.received") vivos.push(e.data as Record<string, unknown>);
    });

    await container.runtime.publish("message.received", LINE, {
      key: { id: "MENCION-1", remoteJid: grupo, participant: quienEscribe },
      kind: "text", timestamp: Date.now(),
      text: "@220000000000002 me yapeas? y @220000000000003 también, y en @2024 no",
      mentions: [mencionada, desconocida],
    });

    type M = {
      providerMessageId: string | null; senderName: string | null;
      mentions: { token: string; name: string }[];
    };
    const m = await esperarValor(async () => {
      const { data } = await j<{ data: M[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(grupo)}/messages?limit=5`));
      return data.find((x) => x.providerMessageId === "MENCION-1") ?? null;
    }, "el mensaje con mención se guardó");

    // El de tu agenda gana al suyo, aunque esté guardado bajo la otra dirección.
    expect(m.mentions.find((x) => x.token === "220000000000002")?.name).toBe("Raquel");
    // Mencionada por WhatsApp pero sin nombre ni número: el id, SIN `+`.
    expect(m.mentions.find((x) => x.token === "220000000000003")?.name)
      .toBe("220000000000003");
    // `@2024` no estaba entre las mencionadas y no es nadie: se queda como está.
    expect(m.mentions.find((x) => x.token === "2024")).toBeUndefined();
    // Quien escribe: sin agenda ni nombre propio, su @usuario.
    expect(m.senderName).toBe("@andre.v");

    // El adelanto de la lista, en texto plano, con los nombres puestos.
    const { data: chat } = await j<{ data: { ultimo: string } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(grupo)}`));
    expect(chat.ultimo).toContain("@Raquel me yapeas?");
    expect(chat.ultimo).not.toContain("@220000000000002");

    // Y en vivo: el evento sale con los nombres, el texto intacto.
    const vivo = vivos.find((d) => (d["key"] as { id?: string })?.id === "MENCION-1");
    expect(vivo?.["text"]).toContain("@220000000000002");
    expect((vivo?.["mentionNames"] as Record<string, string>)["220000000000002"]).toBe("Raquel");
    expect(vivo?.["senderName"]).toBe("@andre.v");
  });

  it("la cita de un mensaje con mención la enseña con el nombre, aunque el citado no esté en la página", async () => {
    /*
     * El caso real: «Me confirmas @120413787029685», y horas después alguien
     * le responde. Al cargar el hilo, la respuesta está en la página y el
     * citado ya no; su lista de mencionadas tampoco, y su cita salía con el
     * número en vez de «@Luisin».
     */
    const grupo = "120363000000000888@g.us";
    const quienPregunta = "230000000000001@lid";
    const mencionado = "230000000000002@lid";
    await container.runtime.publish("contact.updated", LINE, {
      address: mencionado, savedName: null, pushName: "Luisin",
    });
    await container.runtime.publish("message.received", LINE, {
      key: { id: "CITA-MENCION-1", remoteJid: grupo, participant: quienPregunta },
      kind: "text", timestamp: Date.now() - 60_000,
      text: "Me confirmas @230000000000002", mentions: [mencionado],
    });
    await container.runtime.publish("message.received", LINE, {
      key: { id: "CITA-MENCION-2", remoteJid: grupo, participant: mencionado },
      kind: "text", timestamp: Date.now(), text: "4 soles por el B3",
      replyTo: { id: "CITA-MENCION-1", author: quienPregunta, kind: "text", text: "Me confirmas @230000000000002" },
    });

    type M = { providerMessageId: string | null; replyTo: { body: string | null } | null };
    // `limit=1`: solo la respuesta. El citado se queda fuera de la página.
    const respuesta = await esperarValor(async () => {
      const { data } = await j<{ data: M[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(grupo)}/messages?limit=1`));
      return data.find((x) => x.providerMessageId === "CITA-MENCION-2") ?? null;
    }, "la respuesta se guardó");
    expect(respuesta.replyTo?.body).toBe("Me confirmas @Luisin");
  });

  it("un contacto compartido se lee entero y cada número dice si ya hay chat con él", async () => {
    /*
     * El caso real: en un grupo comparten a «Takagi», y la burbuja decía
     * «Contacto» y nada más. La tarjeta trae el número, y ese número ya tenía
     * chat en la línea: «Enviar mensaje» tiene que llevar a ESE chat.
     */
    const grupo = "120363000000000999@g.us";
    const takagi = "51956745800@s.whatsapp.net";
    await container.runtime.publish("contact.updated", LINE, {
      address: takagi, savedName: "Takagi (Coliseo)", pushName: "Taka",
    });
    await container.runtime.publish("message.received", LINE, {
      key: { id: "CONTACTO-0", remoteJid: takagi }, kind: "text", text: "hola",
      timestamp: Date.now() - 120_000,
    });
    const tarjeta = (nombre: string, tel: string) => [
      "BEGIN:VCARD", "VERSION:3.0", `N:;${nombre};;;`, `FN:${nombre}`, tel, "END:VCARD",
    ].join("\n");
    await container.runtime.publish("message.received", LINE, {
      key: { id: "CONTACTO-1", remoteJid: grupo, participant: "230000000000009@lid" },
      kind: "contact", text: null, timestamp: Date.now() - 60_000,
      raw: { message: { contactsArrayMessage: { displayName: "2 contactos", contacts: [
        { displayName: "Takagi", vcard: tarjeta("Takagi", "TEL;type=CELL;type=VOICE;waid=51956745800:+51 956 745 800") },
        { displayName: "Recepción", vcard: tarjeta("Recepción", "TEL;type=WORK:+51 1 234 5678") },
      ] } } },
    });
    // Y alguien responde al contacto: la cita lo nombra.
    await container.runtime.publish("message.received", LINE, {
      key: { id: "CONTACTO-2", remoteJid: grupo, participant: "230000000000010@lid" },
      kind: "text", timestamp: Date.now(), text: "¿este es su número?",
      replyTo: { id: "CONTACTO-1", author: "230000000000009@lid", kind: "contact", text: null },
    });

    type M = {
      providerMessageId: string | null; body: string | null;
      replyTo: { body: string | null } | null;
      contacts: { name: string; phones: { number: string; waId: string | null; label: string | null;
        chat: string | null; knownAs: string | null }[]; vcard: string | null }[];
    };
    const mensajes = await esperarValor(async () => {
      const { data } = await j<{ data: M[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(grupo)}/messages`));
      return data.length === 2 ? data : null;
    }, "los dos mensajes se guardaron");
    const contacto = mensajes.find((m) => m.providerMessageId === "CONTACTO-1")!;
    expect(contacto.contacts.map((c) => c.name)).toEqual(["Takagi", "Recepción"]);
    expect(contacto.contacts[0]!.phones).toEqual([{
      number: "+51 956 745 800", waId: "51956745800", label: "Móvil",
      chat: takagi, knownAs: "Takagi (Coliseo)",
    }]);
    // Un fijo sin WhatsApp: ni chat ni nombre que inventar.
    expect(contacto.contacts[1]!.phones).toEqual([{
      number: "+51 1 234 5678", waId: null, label: "Trabajo", chat: null, knownAs: null,
    }]);
    expect(contacto.contacts[0]!.vcard).toContain("FN:Takagi");

    const respuesta = mensajes.find((m) => m.providerMessageId === "CONTACTO-2")!;
    expect(respuesta.replyTo?.body).toBe("Takagi y 1 contacto más");
    // Lo que responde no comparte nada.
    expect(respuesta.contacts).toEqual([]);

    // whatsapp-web.js deja la tarjeta en el cuerpo: se lee, no se enseña en crudo.
    const solo = "51901000099@s.whatsapp.net";
    const enCrudo = tarjeta("Ana", "TEL;waid=51999000111:+51 999 000 111");
    await container.runtime.publish("message.received", LINE, {
      key: { id: "CONTACTO-3", remoteJid: solo }, kind: "contact", text: enCrudo,
      timestamp: Date.now(), raw: { type: "vcard", body: enCrudo },
    });
    const [deWeb] = await esperarValor(async () => {
      const { data } = await j<{ data: M[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(solo)}/messages`));
      return data.length === 1 ? data : null;
    }, "el contacto de whatsapp-web.js se guardó");
    expect(deWeb!.body).toBeNull();
    expect(deWeb!.contacts.map((c) => c.name)).toEqual(["Ana"]);

    // El adelanto de la lista dice a quién.
    const { data: chats } = await j<{ data: { address: string; ultimo: string | null }[] }>(
      await call(`/v1/lines/${LINE}/chats?limit=200`));
    expect(chats.find((c) => c.address === solo)?.ultimo).toBe("Contacto: Ana");
  });

  it("buscar en un chat no distingue tildes ni mayúsculas, y no encuentra lo retirado", async () => {
    const chat = "51901000030@s.whatsapp.net";
    let n = 0;
    const llega = async (text: string, extra: Record<string, unknown> = {}) => {
      await container.runtime.publish("message.received", LINE, {
        key: { id: `BUSCA-${++n}`, remoteJid: chat }, kind: "text", text,
        timestamp: Date.UTC(2026, 9, 1, 10, n), ...extra,
      });
    };
    await llega("Mañana te paso la CANCIÓN");
    await llega("la cancion nueva ya salió");
    await llega("nada que ver");
    await llega("esta canción la retiraron");
    await llega("rebaja del 50% hoy");
    await llega("rebaja del 50 por ciento");
    await esperarValor(async () => {
      const f = await dbh.sql`SELECT 1 FROM message WHERE line_id = ${LINE} AND chat_id = ${chat}`;
      return f.length === 6 ? true : null;
    }, "los seis mensajes se guardaron");
    await container.runtime.publish("message.deleted", LINE, { key: { id: "BUSCA-4" } });
    await new Promise((r) => setTimeout(r, 200));

    type R = { providerMessageId: string; texto: string; timestamp: string };
    const buscar = async (q: string) => (await j<{ data: R[] }>(await call(
      `/v1/lines/${LINE}/chats/${enc(chat)}/messages/search?q=${enc(q)}`))).data;

    // Sin tilde encuentra con tilde, y al revés; lo más reciente primero.
    expect((await buscar("cancion")).map((r) => r.providerMessageId)).toEqual(["BUSCA-2", "BUSCA-1"]);
    expect((await buscar("CANCIÓN")).map((r) => r.providerMessageId)).toEqual(["BUSCA-2", "BUSCA-1"]);
    // El «%» escrito se busca tal cual, no como comodín.
    expect((await buscar("50%")).map((r) => r.providerMessageId)).toEqual(["BUSCA-5"]);
    expect(await buscar("zzz")).toEqual([]);

    // Y la ventana alrededor de un resultado: lo de antes y lo de después.
    const [primero] = await buscar("mañana");
    const { data: ventana } = await j<{ data: { providerMessageId: string }[] }>(await call(
      `/v1/lines/${LINE}/chats/${enc(chat)}/messages?around=${enc(primero!.timestamp)}&limit=4`));
    // De más nuevo a más viejo, como el resto del historial: 2 de después y él.
    expect(ventana.map((m) => m.providerMessageId)).toEqual(["BUSCA-3", "BUSCA-2", "BUSCA-1"]);
  });

  it("buscar en TODOS los chats encuentra en cada uno, dice de cuál es y se pagina", async () => {
    const otro = "51901000031@s.whatsapp.net";
    await container.runtime.publish("contact.updated", LINE, {
      address: otro, savedName: "Cliente de Búsqueda",
    });
    await container.runtime.publish("message.received", LINE, {
      key: { id: "BUSCA-OTRO", remoteJid: otro }, kind: "text",
      text: "¿me pasas esa CANCIÓN también?", timestamp: Date.UTC(2026, 9, 2, 9, 0),
    });
    await esperarValor(async () => {
      const f = await dbh.sql`SELECT 1 FROM message WHERE line_id = ${LINE} AND chat_id = ${otro}`;
      return f.length === 1 ? true : null;
    }, "se guardó el del otro chat");

    type R = {
      providerMessageId: string; timestamp: string;
      chat: { address: string; displayName: string };
    };
    const buscar = async (q: string, extra = "", clave?: string) => j<{ data: R[]; meta: { nextBefore: string | null } }>(
      await call(`/v1/lines/${LINE}/messages/search?q=${enc(q)}${extra}`, {}, clave));

    // Los de los dos chats, lo más reciente primero, y nada de lo retirado.
    const { data } = await buscar("cancion");
    expect(data.map((r) => r.providerMessageId)).toEqual(["BUSCA-OTRO", "BUSCA-2", "BUSCA-1"]);
    // Cada uno con su chat ya con nombre, para enseñarlo sin otra petición.
    expect(data[0]!.chat).toMatchObject({ address: otro, displayName: "Cliente de Búsqueda" });

    // De uno en uno, siguiendo `nextBefore`.
    const p1 = await buscar("cancion", "&limit=1");
    expect(p1.data.map((r) => r.providerMessageId)).toEqual(["BUSCA-OTRO"]);
    const p2 = await buscar("cancion", `&limit=1&before=${enc(p1.meta.nextBefore!)}`);
    expect(p2.data.map((r) => r.providerMessageId)).toEqual(["BUSCA-2"]);

    // Una clave acotada a un chat solo encuentra en el suyo.
    const acotada = await buscar("cancion", "", scopedKey);
    expect(acotada.data.every((r) => r.chat.address === CHAT)).toBe(true);
  });

  it("el «escribiendo» llega con el nombre de quien escribe, y nunca el propio", async () => {
    const grupo = "120363000000000555@g.us";
    await container.runtime.publish("contact.updated", LINE, {
      address: "51901000040@s.whatsapp.net", savedName: "Rodrigo Chumpitaz",
    });
    const vivos: { estados?: { address: string; name: string; state: string }[] }[] = [];
    container.runtime.onEvent((e) => {
      if (e.event === "presence.updated") vivos.push(e.data as never);
    });

    // Seguir la presencia pone la línea en línea y anota la conversación.
    const res = await call(`/v1/lines/${LINE}/presence/watch`, {
      method: "POST", body: JSON.stringify({ chat: grupo }),
    });
    expect(res.status).toBe(200);
    const estado = container.sandbox!.presenceOf(LINE as never, grupo);
    expect(estado.enLinea).toBe(true);
    expect(estado.seguida).toBe(true);

    await container.sandbox!.typing(LINE as never, grupo, "51901000040@s.whatsapp.net", "composing");
    // La propia línea escribiendo desde el teléfono no es «alguien escribe».
    await container.sandbox!.typing(LINE as never, grupo, "51999888777@s.whatsapp.net", "composing");

    const conNombre = await esperarValor(async () =>
      vivos.find((v) => v.estados?.length) ?? null, "llegó la presencia");
    expect(conNombre.estados).toEqual([{
      address: "51901000040@s.whatsapp.net", name: "Rodrigo Chumpitaz", state: "composing",
    }]);
    await new Promise((r) => setTimeout(r, 200));
    expect(vivos.filter((v) => v.estados?.some((e) => e.address.startsWith("51999888777"))))
      .toHaveLength(0);

    // Anunciar lo propio no se cuela como presencia del otro.
    const antes = vivos.length;
    await call(`/v1/lines/${LINE}/chats/${enc(grupo)}/presence`, {
      method: "POST", body: JSON.stringify({ presence: "composing" }),
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(vivos.length).toBe(antes);
    expect(container.sandbox!.presenceOf(LINE as never, grupo).propia).toBe("composing");
  });

  it("la agenda sale una vez por persona, con tu nombre y su chat si lo hay", async () => {
    /*
     * La misma persona tiene una fila por su teléfono —con tu nombre— y otra
     * por su LID —con el suyo—. Antes salía dos veces. Y si su chat está
     * abierto por el LID, abrirla por el teléfono duplicaría la conversación:
     * `chat` dice cuál usar.
     */
    const lid = "330000000000777@lid";
    const tel = "51955444333@s.whatsapp.net";
    await dbh.sql`
      INSERT INTO identity_map (line_id, lid, phone) VALUES (${LINE}, ${lid}, ${tel})
      ON CONFLICT DO NOTHING`;
    await dbh.sql`
      INSERT INTO contact (id, line_id, address, saved_name, push_name) VALUES
        ('ct-ag-tel', ${LINE}, ${tel}, 'Mamita Lindaaa', null),
        ('ct-ag-lid', ${LINE}, ${lid}, null, 'Lorenza')
      ON CONFLICT DO NOTHING`;
    await dbh.sql`
      INSERT INTO chat (id, line_id, address, kind, last_message_at)
      VALUES ('c-ag', ${LINE}, ${lid}, 'lid', now()) ON CONFLICT DO NOTHING`;
    // Alguien sin nombre guardado: no es de la agenda.
    await dbh.sql`
      INSERT INTO contact (id, line_id, address, push_name)
      VALUES ('ct-ag-otro', ${LINE}, '51955000999@s.whatsapp.net', 'Lorena Desconocida')
      ON CONFLICT DO NOTHING`;

    type P = { address: string; name: string; pushName: string | null;
      lid: string | null; phone: string | null; chat: string | null };
    const buscar = async (consulta: string) => (await j<{ data: P[] }>(
      await call(`/v1/lines/${LINE}/contacts?limit=2000&${consulta}`))).data;

    const todas = await buscar("q=lore");
    const ella = todas.filter((p) => p.phone === tel || p.lid === lid);
    expect(ella).toHaveLength(1);
    expect(ella[0]).toMatchObject({
      address: tel, name: "Mamita Lindaaa", pushName: "Lorenza", lid, phone: tel, chat: lid,
    });
    // Sin `agenda`, también la que no tiene nombre guardado.
    expect(todas.some((p) => p.name === "Lorena Desconocida")).toBe(true);
    expect((await buscar("q=lore&agenda=true")).map((p) => p.name)).toEqual(["Mamita Lindaaa"]);

    // Por número, y sin tildes.
    expect((await buscar("q=955444")).map((p) => p.name)).toEqual(["Mamita Lindaaa"]);
    expect((await buscar("q=mamita linda")).map((p) => p.name)).toEqual(["Mamita Lindaaa"]);

    // Uno mismo nunca sale.
    expect((await buscar("q=51999888777")).length).toBe(0);
  });

  it("escribir a alguien nuevo crea la conversación sin esperar a que conteste", async () => {
    const nuevo = "51955000123@s.whatsapp.net";
    expect((await call(`/v1/lines/${LINE}/chats/${enc(nuevo)}`)).status).toBe(404);
    const res = await call(`/v1/lines/${LINE}/messages`, {
      method: "POST", body: JSON.stringify({ to: nuevo, text: "hola, soy nuevo" }),
    });
    expect(res.status).toBe(202);
    const { data } = await j<{ data: { address: string; ultimo: string; unreadCount: number } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(nuevo)}`));
    expect(data.address).toBe(nuevo);
    expect(data.unreadCount).toBe(0);
    const { data: lista } = await j<{ data: { address: string }[] }>(
      await call(`/v1/lines/${LINE}/chats?limit=200`));
    expect(lista.some((c) => c.address === nuevo)).toBe(true);
  });

  it("escribir al teléfono de alguien con chat por LID NO abre un segundo chat", async () => {
    /*
     * El caso de Victor: su chat de siempre estaba por el LID, una integración
     * le escribió por la API a su teléfono, y aparecieron dos «Victor
     * Sanchez». Se envía a la dirección pedida; se guarda en SU chat.
     */
    const lid = "172000000000099@lid";
    const tel = "51916000099@s.whatsapp.net";
    await dbh.sql`
      INSERT INTO identity_map (line_id, lid, phone) VALUES (${LINE}, ${lid}, ${tel})
      ON CONFLICT DO NOTHING`;
    await dbh.sql`
      INSERT INTO chat (id, line_id, address, kind, last_message_at)
      VALUES ('c-victor-api', ${LINE}, ${lid}, 'lid', now() - interval '1 hour')
      ON CONFLICT DO NOTHING`;

    const vivos: Record<string, unknown>[] = [];
    container.runtime.onEvent((e) => {
      if (e.event.startsWith("message.")) vivos.push(e.data as Record<string, unknown>);
    });

    const res = await call(`/v1/lines/${LINE}/messages`, {
      method: "POST",
      body: JSON.stringify({ to: tel, text: "Listo el cambio del logo", clientMessageId: "victor-api-1" }),
    });
    expect(res.status).toBe(202);

    expect((await call(`/v1/lines/${LINE}/chats/${enc(tel)}`)).status).toBe(404);
    const msgs = await esperarValor(async () => {
      const { data } = await j<{ data: { clientMessageId: string | null }[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(lid)}/messages?limit=10`));
      return data.some((m) => m.clientMessageId === "victor-api-1") ? data : null;
    }, "el mensaje quedó en el chat por LID");
    expect(msgs.length).toBeGreaterThan(0);

    // Y lo que CONTESTA por su teléfono también cae en ese chat, no en otro.
    await container.runtime.publish("message.received", LINE, {
      key: { id: "VICTOR-RESP", remoteJid: tel }, kind: "text",
      text: "Gracias sr. Darwin", timestamp: Date.now(),
    });
    await esperarValor(async () => {
      const { data } = await j<{ data: { providerMessageId: string | null }[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(lid)}/messages?limit=10`));
      return data.some((m) => m.providerMessageId === "VICTOR-RESP") ? true : null;
    }, "la respuesta quedó en el chat por LID");
    expect((await call(`/v1/lines/${LINE}/chats/${enc(tel)}`)).status).toBe(404);

    // El evento en vivo dice en qué chat pintarlo.
    const vivo = vivos.find((d) => (d["key"] as { id?: string })?.id === "VICTOR-RESP");
    expect(vivo?.["chatId"]).toBe(lid);
  });

  it("un chat por LID se llama como lo guardaste por su TELÉFONO", async () => {
    /*
     * El caso real: el chat estaba abierto con el LID, la ficha del LID solo
     * tenía «Grecia» —el nombre que ella se puso— y tu agenda la guarda por
     * su teléfono como «Amorcitoooo Bella 💞». La lista enseñaba «Grecia», y
     * lo mismo pasaba en otras 25 conversaciones.
     */
    const lid = "156100000000001@lid";
    const telefono = "51900999888@s.whatsapp.net";
    await dbh.sql`
      INSERT INTO chat (id, line_id, address, kind, last_message_at)
      VALUES ('c-amor', ${LINE}, ${lid}, 'lid', now()) ON CONFLICT DO NOTHING`;
    await dbh.sql`
      INSERT INTO contact (id, line_id, address, push_name)
      VALUES ('ct-amor-lid', ${LINE}, ${lid}, 'Grecia') ON CONFLICT DO NOTHING`;
    await dbh.sql`
      INSERT INTO contact (id, line_id, address, saved_name)
      VALUES ('ct-amor-tel', ${LINE}, ${telefono}, 'Amorcitoooo Bella 💞')
      ON CONFLICT DO NOTHING`;

    // Hasta que se sepa que son la misma persona, no hay forma de unirlas:
    // adivinarlo por los dígitos sería confundir a dos personas.
    const antes = await j<{ data: { displayName: string } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(lid)}`));
    expect(antes.data.displayName).toBe("Grecia");

    // WhatsApp manda las dos direcciones al sincronizar la agenda.
    await container.runtime.publish("contact.updated", LINE, {
      address: telefono, lid, phone: telefono, savedName: "Amorcitoooo Bella 💞",
    });

    type C = { address: string; displayName: string; savedName: string | null;
      pushName: string | null; phone: string | null };
    const uno = await esperarValor(async () => {
      const { data } = await j<{ data: C }>(await call(`/v1/lines/${LINE}/chats/${enc(lid)}`));
      return data.displayName === "Grecia" ? null : data;
    }, "el chat aprendió el nombre de agenda");
    expect(uno.displayName).toBe("Amorcitoooo Bella 💞");
    // Los dos nombres siguen disponibles para la ficha, y el teléfono también.
    expect(uno.pushName).toBe("Grecia");
    expect(uno.savedName).toBe("Amorcitoooo Bella 💞");
    expect(uno.phone).toBe(telefono);

    // Y en la LISTA, que es donde se vio.
    const { data: lista } = await j<{ data: C[] }>(await call(`/v1/lines/${LINE}/chats`));
    expect(lista.find((c) => c.address === lid)?.displayName).toBe("Amorcitoooo Bella 💞");
  });

  it("si los dos lados tienen nombre «de agenda», gana el del teléfono", async () => {
    /*
     * El caso de Victor. El LID traía «Victor Manuelle» como nombre de agenda
     * —idéntico al que él se puso: Baileys mete ahí el título de la
     * conversación— y el teléfono «Victor Sanchez», que es el tuyo. Ganaba el
     * del LID porque era la dirección del chat.
     */
    const lid = "172000000000001@lid";
    const telefono = "51900777666@s.whatsapp.net";
    await dbh.sql`
      INSERT INTO chat (id, line_id, address, kind, last_message_at)
      VALUES ('c-victor', ${LINE}, ${lid}, 'lid', now()) ON CONFLICT DO NOTHING`;
    await dbh.sql`
      INSERT INTO identity_map (line_id, lid, phone)
      VALUES (${LINE}, ${lid}, ${telefono}) ON CONFLICT DO NOTHING`;
    await dbh.sql`
      INSERT INTO contact (id, line_id, address, saved_name, push_name) VALUES
        ('ct-victor-lid', ${LINE}, ${lid}, 'Victor Manuelle', 'Victor Manuelle'),
        ('ct-victor-tel', ${LINE}, ${telefono}, 'Victor Sanchez', null)
      ON CONFLICT DO NOTHING`;

    const { data } = await j<{ data: { displayName: string; pushName: string | null } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(lid)}`));
    expect(data.displayName).toBe("Victor Sanchez");
    expect(data.pushName).toBe("Victor Manuelle");

    // Y por el otro lado: un chat por TELÉFONO también se llama así.
    await dbh.sql`
      INSERT INTO chat (id, line_id, address, kind, last_message_at)
      VALUES ('c-victor-tel', ${LINE}, ${telefono}, 'pn', now()) ON CONFLICT DO NOTHING`;
    const { data: porTel } = await j<{ data: { displayName: string } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(telefono)}`));
    expect(porTel.displayName).toBe("Victor Sanchez");
  });

  it("en un grupo cada mensaje trae la foto de quien lo escribió", async () => {
    /*
     * La que va junto a la primera burbuja de cada tanda. Tres casos: la foto
     * en su contacto, la foto en el chat de su OTRA dirección —la misma
     * persona con teléfono y con LID—, y sin foto, que debe ser `null` para
     * que el panel pinte la inicial.
     */
    const grupo = "120363000000000888@g.us";
    const conFoto = "330000000000011@lid";
    const conFotoEnGemela = "330000000000012@lid";
    const suTelefono = "51944555666@s.whatsapp.net";
    const sinFoto = "330000000000013@lid";

    await dbh.sql`
      INSERT INTO contact (id, line_id, address, push_name, avatar_key)
      VALUES ('ct-foto-1', ${LINE}, ${conFoto}, 'Esteban', 'avatars/esteban.jpg')
      ON CONFLICT DO NOTHING`;
    await dbh.sql`
      INSERT INTO identity_map (line_id, lid, phone)
      VALUES (${LINE}, ${conFotoEnGemela}, ${suTelefono}) ON CONFLICT DO NOTHING`;
    await dbh.sql`
      INSERT INTO chat (id, line_id, address, kind, avatar_key)
      VALUES ('c-foto-2', ${LINE}, ${suTelefono}, 'pn', 'avatars/aimet.jpg')
      ON CONFLICT DO NOTHING`;

    let n = 0;
    for (const quien of [conFoto, conFotoEnGemela, sinFoto]) {
      await container.runtime.publish("message.received", LINE, {
        key: { id: `FOTO-${++n}`, remoteJid: grupo, participant: quien },
        kind: "text", text: `hola ${n}`, timestamp: Date.now() + n,
      });
    }

    type M = { providerMessageId: string | null; senderAvatarUrl: string | null };
    const mensajes = await esperarValor(async () => {
      const { data } = await j<{ data: M[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(grupo)}/messages?limit=10`));
      return data.filter((m) => m.providerMessageId?.startsWith("FOTO-")).length === 3
        ? data : null;
    }, "los tres mensajes se guardaron");
    const de = (id: string) => mensajes.find((m) => m.providerMessageId === id);

    expect(de("FOTO-1")?.senderAvatarUrl).toContain("esteban.jpg");
    expect(de("FOTO-2")?.senderAvatarUrl).toContain("aimet.jpg");
    expect(de("FOTO-3")?.senderAvatarUrl).toBeNull();
  });

  it("una edición cifrada cambia el texto del original y no sale como mensaje", async () => {
    /*
     * Brenda editó un mensaje en un grupo y salía «Mensaje no compatible»
     * debajo del original, que seguía con el texto viejo. Se cifra aquí con la
     * misma receta que usa WhatsApp —comprobada contra 50 ediciones reales—,
     * con el protobuf escrito a mano: Message{12: ProtocolMessage{2: 14,
     * 14: Message{1: texto}}}.
     */
    const { createCipheriv, hkdfSync } = await import("node:crypto");
    const grupo = "120363000000000444@g.us";
    const autora = "172877433311483@lid";
    const id = "EDIT-ORIG-1";
    const secreto = Buffer.alloc(32, 7);

    await container.runtime.publish("message.received", LINE, {
      key: { id, remoteJid: grupo, participant: autora }, kind: "text",
      text: "Buen día equipo", timestamp: Date.now(),
      raw: { message: {
        conversation: "Buen día equipo",
        messageContextInfo: { messageSecret: secreto.toString("base64") },
      } },
    });

    const campo = (n: number, b: Buffer) => Buffer.concat([Buffer.from([(n << 3) | 2, b.length]), b]);
    const nuevo = "Buen día equipo, estoy en el piso 15";
    const editado = campo(1, Buffer.from(nuevo));
    const pm = Buffer.concat([Buffer.from([(2 << 3) | 0, 14]), campo(14, editado)]);
    const plano = campo(12, pm);
    const info = Buffer.concat([Buffer.from(id), Buffer.from(autora), Buffer.from(autora),
      Buffer.from("Message Edit")]);
    const clave = Buffer.from(hkdfSync("sha256", secreto, Buffer.alloc(0), info, 32));
    const iv = Buffer.alloc(12, 3);
    const c = createCipheriv("aes-256-gcm", clave, iv);
    const cuerpo = Buffer.concat([c.update(plano), c.final(), c.getAuthTag()]);

    const vivos: Record<string, unknown>[] = [];
    container.runtime.onEvent((e) => {
      if (e.event === "message.updated") vivos.push(e.data as Record<string, unknown>);
    });
    await container.runtime.publish("message.updated", LINE, {
      key: { id, remoteJid: grupo, participant: autora, fromMe: false },
      author: autora, timestamp: Date.now(),
      cifrado: { encPayload: cuerpo.toString("base64"), encIv: iv.toString("base64"), tipo: "MESSAGE_EDIT" },
    });

    const m = await esperarValor(async () => {
      const { data } = await j<{ data: { providerMessageId: string | null; body: string | null;
        editedAt: string | null; kind: string }[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(grupo)}/messages?limit=10`));
      const o = data.find((x) => x.providerMessageId === id);
      return o?.editedAt ? { o, data } : null;
    }, "la edición se aplicó");
    expect(m.o.body).toBe(nuevo);
    expect(m.data.filter((x) => x.kind === "unknown")).toHaveLength(0);
    expect(m.data).toHaveLength(1);
    // Lo que sale en vivo ya trae el texto, y nada cifrado.
    const vivo = vivos.find((v) => (v["key"] as { id?: string })?.id === id);
    expect(vivo?.["text"]).toBe(nuevo);
    expect(vivo?.["cifrado"]).toBeUndefined();
  });

  it("los votos de una encuesta se cuentan, y no aparecen como mensajes", async () => {
    /*
     * El camino completo y con cifrado REAL, que es la única forma de probar
     * esto: la clave se deriva de la encuesta, de quién la creó y de quién
     * vota, y equivocarse en cualquiera de los tres no da un error —da un voto
     * que no abre—. Un doble no habría detectado nada.
     *
     * El motor lee el secreto de la base, donde los bytes ya son una cadena en
     * base64. Esa relectura es donde estaba el fallo que costó 143 votos
     * reales, y por eso la prueba pasa por ahí y no por memoria.
     */
    const { createHash, createCipheriv, createHmac } = await import("node:crypto");

    const chat = "51901000020@s.whatsapp.net";
    const pollId = "ENCUESTA-INT";
    const autor = chat;
    const votante = "51901000021@s.whatsapp.net";
    const secreto = Buffer.alloc(32, 11);
    const opciones = ["Martes 20", "Martes 27"];

    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51901000020", text: "va encuesta" }),
    });
    await esperarChat(chat);

    await container.runtime.publish("message.received", LINE, {
      key: { id: pollId, remoteJid: chat, participant: autor },
      kind: "poll", text: null, timestamp: Date.now(),
      raw: {
        message: {
          pollCreationMessageV3: {
            name: "¿Qué día?",
            options: opciones.map((o) => ({ optionName: o })),
            selectableOptionsCount: 1,
          },
          // Como queda en la base al releerlo: una cadena, no bytes.
          messageContextInfo: { messageSecret: secreto.toString("base64") },
        },
      },
    });
    await esperar(async () => {
      const { data } = await j<{ data: { providerMessageId: string | null }[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(chat)}/messages?limit=20`));
      return data.some((m) => m.providerMessageId === pollId);
    }, "la encuesta se guardó");

    const cifrar = (opcion: string, quien: string): { encPayload: string; encIv: string } => {
      const firma = Buffer.concat([
        Buffer.from(pollId), Buffer.from(autor), Buffer.from(quien),
        Buffer.from("Poll Vote"), Buffer.from([1]),
      ]);
      const key0 = createHmac("sha256", Buffer.alloc(32)).update(secreto).digest();
      const clave = createHmac("sha256", key0).update(firma).digest();
      /*
       * `PollVoteMessage` a mano: campo 1, `repeated bytes selectedOptions`.
       * Escrito aquí y no con el codificador de Baileys para que la prueba no
       * dependa del transporte —esta app no lo conoce— y para que compruebe el
       * formato de verdad en vez de comprobar que una librería se entiende
       * consigo misma.
       */
      const hash = createHash("sha256").update(opcion).digest();
      const payload = Buffer.concat([Buffer.from([0x0a, hash.length]), hash]);
      const iv = Buffer.alloc(12, 5);
      const c = createCipheriv("aes-256-gcm", clave, iv);
      c.setAAD(Buffer.from(`${pollId}\u0000${quien}`));
      const cuerpo = Buffer.concat([c.update(payload), c.final(), c.getAuthTag()]);
      return { encPayload: cuerpo.toString("base64"), encIv: iv.toString("base64") };
    };

    await container.runtime.publish("poll.vote", LINE, {
      poll: { id: pollId, author: autor }, voter: votante,
      vote: cifrar("Martes 27", votante), at: Date.now(),
    });

    const encuesta = await esperarValor(async () => {
      const { data } = await j<{
        data: {
          providerMessageId: string | null;
          poll: {
            question: string; totalVotes: number;
            options: { name: string; votes: number }[];
          } | null;
        }[];
      }>(await call(`/v1/lines/${LINE}/chats/${enc(chat)}/messages?limit=20`));
      const m = data.find((x) => x.providerMessageId === pollId);
      return m?.poll && m.poll.totalVotes > 0 ? m.poll : null;
    }, "el voto se contó");

    expect(encuesta.question).toBe("¿Qué día?");
    expect(encuesta.totalVotes).toBe(1);
    expect(encuesta.options.find((o) => o.name === "Martes 27")?.votes).toBe(1);
    expect(encuesta.options.find((o) => o.name === "Martes 20")?.votes).toBe(0);

    // Y el voto NO está en el hilo: es lo que llenaba la conversación.
    const { data: hilo } = await j<{ data: { kind: string }[] }>(
      await call(`/v1/lines/${LINE}/chats/${enc(chat)}/messages?limit=20`));
    expect(hilo.filter((m) => m.kind === "unknown")).toHaveLength(0);
  });

  it("una respuesta llega con su cita RESUELTA: quién y qué decía", async () => {
    /*
     * La cita viene resuelta desde la API y no como un identificador suelto a
     * propósito: pintarla obliga a saber quién escribió el original y qué
     * decía, y dejar eso al cliente es una petición por burbuja citada.
     */
    const chat = "51901000010@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51901000010", text: "¿lo tienes?" }),
    });
    await esperarChat(chat);

    const [fila] = await dbh.sql<{ provider_message_id: string }[]>`
      SELECT provider_message_id FROM message
      WHERE line_id = ${LINE} AND chat_id = ${chat} AND from_me = false
      ORDER BY timestamp DESC LIMIT 1`;
    const original = fila!.provider_message_id;

    await container.runtime.publish("message.received", LINE, {
      key: { id: "RESP-1", remoteJid: chat },
      kind: "text", text: "sí, aquí está", timestamp: Date.now(),
      replyTo: { id: original, author: chat, kind: "text", text: "¿lo tienes?" },
    });

    await esperar(async () => {
      const { data } = await j<{ data: { providerMessageId: string | null }[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(chat)}/messages?limit=10`));
      return data.some((m) => m.providerMessageId === "RESP-1");
    }, "la respuesta se guardó");

    const { data } = await j<{
      data: {
        providerMessageId: string | null;
        replyTo: { id: string; body: string | null; disponible: boolean } | null;
      }[];
    }>(await call(`/v1/lines/${LINE}/chats/${enc(chat)}/messages?limit=10`));

    const respuesta = data.find((m) => m.providerMessageId === "RESP-1");
    expect(respuesta?.replyTo).not.toBeNull();
    expect(respuesta!.replyTo!.id).toBe(original);
    expect(respuesta!.replyTo!.body).toBe("¿lo tienes?");
    // Está en nuestra base, así que el panel puede saltar a ella.
    expect(respuesta!.replyTo!.disponible).toBe(true);

    // Y lo que no responde a nada no se inventa una cita.
    const suelto = data.find((m) => m.providerMessageId === original);
    expect(suelto?.replyTo).toBeNull();
  });

  it("citar un audio no pone su fichero como imagen; citar una foto sí trae miniatura", async () => {
    /*
     * Rodrigo respondió a una nota de Joseph y la cita salía con «Mensaje» y
     * una imagen rota: la URL del .ogg iba en una <img>.
     */
    const chat = "51901000050@s.whatsapp.net";
    const llega = async (id: string, kind: string, message: object, extra: object = {}) =>
      container.runtime.publish("message.received", LINE, {
        key: { id, remoteJid: chat }, kind, text: null, timestamp: Date.now(),
        raw: { message }, ...extra,
      });
    await llega("AUDIO-1", "audio", { audioMessage: { seconds: 15, ptt: false } });
    await llega("FOTO-Q", "image", { imageMessage: { jpegThumbnail: "AQID" } });
    await esperarChat(chat);
    // El fichero del audio, como si ya se hubiera descargado.
    await dbh.sql`UPDATE message SET media_key = 'media/x/audio.ogg'
      WHERE line_id = ${LINE} AND provider_message_id = 'AUDIO-1'`;

    await container.runtime.publish("message.received", LINE, {
      key: { id: "RESP-AUDIO", remoteJid: chat }, kind: "text", text: "XDDDD",
      timestamp: Date.now() + 1, replyTo: { id: "AUDIO-1", author: chat, kind: "audio", text: null },
    });
    await container.runtime.publish("message.received", LINE, {
      key: { id: "RESP-FOTO", remoteJid: chat }, kind: "text", text: "qué lindo",
      timestamp: Date.now() + 2, replyTo: { id: "FOTO-Q", author: chat, kind: "image", text: null },
    });

    type Q = { kind: string; thumbUrl: string | null; seconds: number | null; ptt: boolean };
    const citas = await esperarValor(async () => {
      const { data } = await j<{ data: { providerMessageId: string | null; replyTo: Q | null }[] }>(
        await call(`/v1/lines/${LINE}/chats/${enc(chat)}/messages?limit=10`));
      const a = data.find((m) => m.providerMessageId === "RESP-AUDIO")?.replyTo;
      const f = data.find((m) => m.providerMessageId === "RESP-FOTO")?.replyTo;
      return a && f ? { a, f } : null;
    }, "las dos respuestas llegaron");

    expect(citas.a).toMatchObject({ kind: "audio", thumbUrl: null, seconds: 15, ptt: false });
    expect(citas.f.kind).toBe("image");
    expect(citas.f.thumbUrl).toBe("data:image/jpeg;base64,AQID");
  });

  it("la cita de un mensaje que no tenemos se enseña igual, pero sin salto", async () => {
    /*
     * Pasa con todo lo anterior al enlace de la línea. WhatsApp mete una copia
     * del citado dentro del mensaje que responde, y es la única forma de
     * enseñar esa cita. Lo que no se puede es saltar al original, y eso se
     * dice con `disponible: false` en vez de ofrecer un salto a ninguna parte.
     */
    const chat = "51901000011@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51901000011", text: "hola" }),
    });
    await esperarChat(chat);

    await container.runtime.publish("message.received", LINE, {
      key: { id: "RESP-2", remoteJid: chat },
      kind: "text", text: "sobre lo de ayer", timestamp: Date.now(),
      replyTo: {
        id: "NUNCA-ESTUVO-AQUI", author: chat, kind: "image", text: "el plano",
      },
    });

    const cita = await esperarValor(async () => {
      const { data } = await j<{
        data: {
          providerMessageId: string | null;
          replyTo: { kind: string; body: string | null; disponible: boolean } | null;
        }[];
      }>(await call(`/v1/lines/${LINE}/chats/${enc(chat)}/messages?limit=10`));
      return data.find((m) => m.providerMessageId === "RESP-2")?.replyTo ?? null;
    }, "la cita de copia llegó");

    expect(cita.body).toBe("el plano");
    expect(cita.kind).toBe("image");
    expect(cita.disponible).toBe(false);
  });

  it("los mensajes temporales no se saben hasta que se ponen, y entonces se apuntan", async () => {
    /*
     * WhatsApp no deja preguntar si un chat tiene los mensajes temporales: se
     * sabe cuando alguien los cambia. Hasta entonces es `null`, no «0»: decir
     * «desactivados» sin saberlo sería afirmar algo que puede ser falso.
     */
    const chat = "51901000009@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51901000009", text: "hola" }),
    });
    await esperarChat(chat);
    const leer = async () => (await j<{ data: { ephemeralSeconds: number | null } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(chat)}`))).data.ephemeralSeconds;
    expect(await leer()).toBeNull();

    const poner = (seconds: number) => call(`/v1/lines/${LINE}/chats/${enc(chat)}/ephemeral`, {
      method: "POST", body: JSON.stringify({ seconds }),
    });
    expect((await poner(604800)).status).toBe(200);
    expect(await leer()).toBe(604800);
    // Un valor que WhatsApp ignoraría en silencio se rechaza antes.
    expect((await poner(3600)).status).toBe(422);
    expect(await leer()).toBe(604800);
    expect((await poner(0)).status).toBe(200);
    expect(await leer()).toBe(0);
  });

  it("silenciar una conversación se guarda AQUÍ, no solo en el transporte", async () => {
    /*
     * Antes solo se le decía a WhatsApp. El panel no sabía que estaba
     * silenciada hasta que volviera el evento de chat, y mientras tanto seguía
     * sonando por ella: justo en el momento en que alguien acaba de pedir que
     * se calle.
     */
    const chat = "51901000001@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51901000001", text: "ruidoso" }),
    });
    await esperarChat(chat);

    const hasta = new Date(Date.now() + 8 * 3600 * 1000).toISOString();
    const res = await call(`/v1/lines/${LINE}/chats/${enc(chat)}/mute`, {
      method: "POST", body: JSON.stringify({ until: hasta }),
    });
    expect(res.status).toBe(200);

    const { data } = await j<{ data: { mutedUntil: string | null } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(chat)}`));
    expect(data.mutedUntil).not.toBeNull();
    expect(new Date(data.mutedUntil!).getTime()).toBe(new Date(hasta).getTime());

    // Y reactivar la devuelve a sonar.
    await call(`/v1/lines/${LINE}/chats/${enc(chat)}/mute`, {
      method: "POST", body: JSON.stringify({ until: null }),
    });
    const { data: tras } = await j<{ data: { mutedUntil: string | null } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(chat)}`));
    expect(tras.mutedUntil).toBeNull();
  });

  it("lo que se silencia desde el teléfono también calla aquí", async () => {
    const chat = "51901000002@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51901000002", text: "hola" }),
    });
    await esperarChat(chat);

    const hasta = Date.now() + 7 * 24 * 3600 * 1000;
    await container.runtime.publish("chat.updated", LINE, {
      chat, mutedUntil: hasta, archived: true,
    });

    const limite = Date.now() + 6000;
    for (;;) {
      const { data } = await j<{ data: { mutedUntil: string | null; archived: boolean } }>(
        await call(`/v1/lines/${LINE}/chats/${enc(chat)}`));
      if (data.mutedUntil !== null) {
        expect(new Date(data.mutedUntil).getTime()).toBe(hasta);
        expect(data.archived).toBe(true);
        break;
      }
      if (Date.now() > limite) throw new Error("el silencio del teléfono no llegó a la base");
      await new Promise((r) => setTimeout(r, 60));
    }
  });

  it("una actualización de chat NO borra lo que no menciona", async () => {
    /*
     * WhatsApp manda solo los campos que cambiaron. Tomar los ausentes por
     * nulos hacía que archivar desde el teléfono desilenciara la conversación
     * de paso, sin que nadie lo hubiera pedido.
     */
    const chat = "51901000003@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51901000003", text: "hola" }),
    });
    await esperarChat(chat);

    const hasta = Date.now() + 8 * 3600 * 1000;
    await container.runtime.publish("chat.updated", LINE, { chat, mutedUntil: hasta });
    await esperar(async () => {
      const { data } = await j<{ data: { mutedUntil: string | null } }>(
        await call(`/v1/lines/${LINE}/chats/${enc(chat)}`));
      return data.mutedUntil !== null;
    }, "el silencio se guardó");

    // Un cambio que solo habla de archivado no puede tocar el silencio.
    await container.runtime.publish("chat.updated", LINE, { chat, archived: true });
    await esperar(async () => {
      const { data } = await j<{ data: { archived: boolean } }>(
        await call(`/v1/lines/${LINE}/chats/${enc(chat)}`));
      return data.archived;
    }, "el archivado se guardó");

    const { data } = await j<{ data: { mutedUntil: string | null } }>(
      await call(`/v1/lines/${LINE}/chats/${enc(chat)}`));
    expect(data.mutedUntil).not.toBeNull();
  });

  it("vaciar una conversación la vacía en el transporte y borra nuestra copia", async () => {
    const chat = "51900111222@s.whatsapp.net";
    await call(`/v1/sandbox/lines/${LINE}/inbound`, {
      method: "POST", body: JSON.stringify({ from: "51900111222", text: "uno" }),
    });
    // La ingesta es asíncrona; se espera a que la fila exista antes de borrarla.
    const limite = Date.now() + 6000;
    for (;;) {
      const filas = await dbh.sql`
        SELECT 1 FROM message WHERE line_id = ${LINE} AND chat_id = ${chat}`;
      if (filas.length > 0) break;
      if (Date.now() > limite) throw new Error("el mensaje no llegó a la base");
      await new Promise((r) => setTimeout(r, 60));
    }

    const res = await call(`/v1/lines/${LINE}/chats/${enc(chat)}/messages`, { method: "DELETE" });
    expect(res.status).toBe(200);
    const { data } = await j<{ data: { deleted: number } }>(res);
    expect(data.deleted).toBeGreaterThan(0);

    const quedan = await dbh.sql`
      SELECT 1 FROM message WHERE line_id = ${LINE} AND chat_id = ${chat}`;
    expect(quedan).toHaveLength(0);
    expect(container.sandbox!.thread(LINE as never, chat)).toHaveLength(0);
  });
});

run("canales", () => {
  let canal: string;
  let codigo: string;

  it("crea un canal y lo devuelve con su enlace", async () => {
    const res = await call(`/v1/lines/${LINE}/newsletters`, {
      method: "POST", body: JSON.stringify({ name: "Avisos", description: "solo lo importante" }),
    });
    expect(res.status).toBe(201);
    const { data } = await j<{ data: { address: string; inviteCode: string; inviteUrl: string; role: string } }>(res);
    expect(data.address).toContain("@newsletter");
    expect(data.role).toBe("owner");
    expect(data.inviteUrl).toContain(data.inviteCode);
    canal = data.address;
    codigo = data.inviteCode;
  });

  it("se puede leer por dirección o por el código del enlace", async () => {
    // Los canales circulan como enlaces, no como direcciones: aceptar solo la
    // dirección obligaría a todo el mundo a traducir a mano.
    const porDireccion = await j<{ data: { name: string } }>(
      await call(`/v1/lines/${LINE}/newsletters/${enc(canal)}`));
    expect(porDireccion.data.name).toBe("Avisos");

    const porCodigo = await j<{ data: { address: string } }>(
      await call(`/v1/lines/${LINE}/newsletters/${enc(codigo)}`));
    expect(porCodigo.data.address).toBe(canal);
  });

  it("un canal que no existe es 404, no un 500", async () => {
    const res = await call(`/v1/lines/${LINE}/newsletters/${enc("999999@newsletter")}`);
    expect(res.status).toBe(404);
  });

  it("seguir y dejar de seguir cambia el papel y la cuenta", async () => {
    // Uno AJENO: del propio se es dueño, no seguidor.
    const otro = await j<{ data: { address: string } }>(
      await call(`/v1/sandbox/lines/${LINE}/newsletters`, {
        method: "POST", body: JSON.stringify({ name: "Ajeno" }),
      }));

    await call(`/v1/lines/${LINE}/newsletters/${enc(otro.data.address)}/follow`, {
      method: "POST", body: JSON.stringify({ follow: true }),
    });
    const seguido = await j<{ data: { role: string; subscribers: number } }>(
      await call(`/v1/lines/${LINE}/newsletters/${enc(otro.data.address)}`));
    expect(seguido.data.role).toBe("subscriber");

    await call(`/v1/lines/${LINE}/newsletters/${enc(otro.data.address)}/follow`, {
      method: "POST", body: JSON.stringify({ follow: false }),
    });
    const dejado = await j<{ data: { role: string; subscribers: number } }>(
      await call(`/v1/lines/${LINE}/newsletters/${enc(otro.data.address)}`));
    expect(dejado.data.role).toBe("guest");
    expect(dejado.data.subscribers).toBe(seguido.data.subscribers - 1);
  });
});

run("administración de líneas y credenciales", () => {
  it("crea una línea y rechaza el identificador repetido", async () => {
    const res = await call("/v1/lines", {
      method: "POST",
      body: JSON.stringify({ name: "Otra", slug: "otra", channelKind: "sandbox", sendRatePerMinute: 30 }),
    });
    expect(res.status).toBe(201);
    const repetida = await call("/v1/lines", {
      method: "POST", body: JSON.stringify({ name: "Otra", slug: "otra", channelKind: "sandbox" }),
    });
    expect(repetida.status).toBe(409);
  });

  it("cambia el ritmo de envío de una línea", async () => {
    const res = await call(`/v1/lines/${LINE}`, {
      method: "PATCH", body: JSON.stringify({ sendRatePerMinute: 20 }),
    });
    expect((await j<{ data: { sendRatePerMinute: number } }>(res)).data.sendRatePerMinute).toBe(20);
    await call(`/v1/lines/${LINE}`, { method: "PATCH", body: JSON.stringify({ sendRatePerMinute: 6000 }) });
  });

  it("acuña una clave, la enseña una vez y luego solo su prefijo", async () => {
    const res = await call("/v1/api-keys", {
      method: "POST",
      body: JSON.stringify({ name: "integración", role: "operator", allowedChats: [CHAT] }),
    });
    expect(res.status).toBe(201);
    const { data } = await j<{ data: { apiKey: string; id: string; prefix: string } }>(res);
    expect(data.apiKey).toMatch(/^omni_[0-9a-f]+_/);

    const lista = await j<{ data: { id: string; prefix: string }[] }>(await call("/v1/api-keys"));
    const guardada = lista.data.find((k) => k.id === data.id)!;
    expect(guardada.prefix).toBe(data.prefix);
    // El secreto se saca con el analizador: es base64url, lleva guiones bajos,
    // y partir por el separador devuelve un fragmento que sí aparece en
    // cualquier JSON. Esta prueba fallaba sola por eso.
    expect(JSON.stringify(guardada)).not.toContain(secretoDe(data.apiKey)!);
  });

  it("no deja revocar la última clave de administración viva", async () => {
    const res = await call("/v1/api-keys/k-rutas-admin", { method: "DELETE" });
    expect(res.status).toBe(409);
    expect((await j<{ detail: string }>(res)).detail).toMatch(/última clave de administración/);
  });

  it("la bitácora registra lo que se ha hecho", async () => {
    const res = await call("/v1/audit");
    const { data } = await j<{ data: { action: string }[] }>(res);
    expect(data.map((e) => e.action)).toContain("line.create");
    expect(data.map((e) => e.action)).toContain("apikey.create");
  });

  it("una clave acotada a chats no llega a la administración", async () => {
    expect((await call("/v1/api-keys", {}, scopedKey)).status).toBe(403);
    expect((await call("/v1/audit", {}, scopedKey)).status).toBe(403);
  });
});
