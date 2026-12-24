import type { OmniClient } from "./client.js";

/**
 * Catálogo de comandos.
 *
 * Cada comando declara a qué operación de la API corresponde. Una prueba
 * comprueba que NO queda ninguna operación sin comando: es la idea de crafter,
 * y es buena porque el hueco se detecta en CI y no cuando alguien lo necesita.
 */
export interface Command {
  readonly name: string;
  readonly summary: string;
  /** `MÉTODO /ruta` de la API que cubre. Sirve para el guard de cobertura. */
  readonly operation: string;
  readonly args: readonly { name: string; required: boolean; description: string }[];
  readonly flags?: readonly { name: string; description: string }[];
  /** Destructivo: exige `--yes` en vez de adivinar la intención. */
  readonly destructive?: boolean;
  run(client: OmniClient, argv: Args): Promise<unknown>;
}

export interface Args {
  readonly positional: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean>>;
}

const req = (a: Args, i: number, nombre: string): string => {
  const v = a.positional[i];
  if (v === undefined) throw new Error(`falta el argumento <${nombre}>`);
  return v;
};

/** Tipo MIME por extensión, para los pocos que de verdad importan. */
const TIPOS: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
  webp: "image/webp", mp4: "video/mp4", mov: "video/quicktime",
  ogg: "audio/ogg", opus: "audio/ogg", mp3: "audio/mpeg", m4a: "audio/mp4",
  pdf: "application/pdf", zip: "application/zip",
};

function tipoPorExtension(nombre: string): string {
  const ext = nombre.includes(".") ? nombre.split(".").pop()!.toLowerCase() : "";
  return TIPOS[ext] ?? "application/octet-stream";
}

/** Las direcciones llevan `@`: sin escapar, la ruta se parte donde no debe. */
const enc = encodeURIComponent;

const flag = (a: Args, n: string): string | undefined => {
  const v = a.flags[n];
  return typeof v === "string" ? v : undefined;
};

/** Una bandera de sí o no: `--x` a secas o `--x=true` es sí; ausente, `fallback`. */
const siNo = (a: Args, n: string, fallback?: boolean): boolean | undefined => {
  const v = a.flags[n];
  if (v === undefined) return fallback;
  return v === true || v === "true" || v === "si" || v === "sí";
};

/** El alcance de una persona, a partir de las banderas comunes a invitar y a `miembro:acceso`. */
const alcanceDe = (a: Args) => ({
  allowedLines: flag(a, "lineas")?.split(",").map((s) => s.trim()).filter(Boolean) ?? [],
  allowedChats: flag(a, "chats")?.split(",").map((s) => s.trim()).filter(Boolean) ?? [],
  ...(siNo(a, "limitada") !== undefined ? { restricted: siNo(a, "limitada") } : {}),
  canCreateLines: siNo(a, "crea-lineas", false),
});

const FLAGS_ALCANCE = [
  { name: "lineas", description: "Lista separada por comas de líneas que ve" },
  { name: "chats", description: "Lista separada por comas, dentro de esas líneas; vacío = todos" },
  { name: "limitada", description: "Limitada aunque no haya listas: no ve ninguna línea ajena" },
  { name: "crea-lineas", description: "Puede dar de alta líneas, que serán suyas y enteras" },
] as const;

export const COMMANDS: readonly Command[] = [
  {
    name: "salud",
    summary: "Comprobar que el servicio y sus dependencias responden",
    operation: "GET /health",
    args: [],
    run: (c) => c.request("GET", "/health"),
  },
  {
    name: "capacidades",
    summary: "Qué sabe hacer cada transporte disponible",
    operation: "GET /v1/capabilities",
    args: [],
    run: (c) => c.request("GET", "/v1/capabilities"),
  },
  {
    name: "lineas",
    summary: "Listar las líneas al alcance de la credencial",
    operation: "GET /v1/lines",
    args: [],
    run: (c) => c.request("GET", "/v1/lines"),
  },
  {
    name: "linea:crear",
    summary: "Crear una línea",
    operation: "POST /v1/lines",
    args: [
      { name: "nombre", required: true, description: "Nombre visible" },
      { name: "slug", required: true, description: "Identificador corto" },
      { name: "canal", required: true, description: "whatsapp.baileys, sandbox…" },
    ],
    flags: [{ name: "ritmo", description: "Mensajes por minuto (por defecto 12)" }],
    run: (c, a) => c.request("POST", "/v1/lines", {
      name: req(a, 0, "nombre"), slug: req(a, 1, "slug"), channelKind: req(a, 2, "canal"),
      ...(flag(a, "ritmo") ? { sendRatePerMinute: Number(flag(a, "ritmo")) } : {}),
    }),
  },
  {
    name: "linea:conectar",
    summary: "Iniciar el enlace de una línea y obtener su QR",
    operation: "POST /v1/lines/{lineId}/connect",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    run: (c, a) => c.request("POST", `/v1/lines/${req(a, 0, "linea")}/connect`),
  },
  {
    name: "linea:estado",
    summary: "Estado de conexión de una línea",
    operation: "GET /v1/lines/{lineId}/status",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/status`),
  },
  {
    name: "linea:desconectar",
    summary: "Cerrar la conexión sin desvincular el dispositivo",
    operation: "POST /v1/lines/{lineId}/disconnect",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    run: (c, a) => c.request("POST", `/v1/lines/${req(a, 0, "linea")}/disconnect`),
  },
  {
    name: "linea:ajustar",
    summary: "Cambiar los ajustes de una línea",
    operation: "PATCH /v1/lines/{lineId}",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    flags: [
      { name: "nombre", description: "Nuevo nombre" },
      { name: "ritmo", description: "Mensajes por minuto" },
      { name: "activa", description: "true o false" },
    ],
    run: (c, a) => c.request("PATCH", `/v1/lines/${req(a, 0, "linea")}`, {
      ...(flag(a, "nombre") ? { name: flag(a, "nombre") } : {}),
      ...(flag(a, "ritmo") ? { sendRatePerMinute: Number(flag(a, "ritmo")) } : {}),
      ...(flag(a, "activa") ? { enabled: flag(a, "activa") === "true" } : {}),
    }),
  },
  {
    name: "linea:borrar",
    summary: "Borrar una línea y sus credenciales",
    operation: "DELETE /v1/lines/{lineId}",
    destructive: true,
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    run: (c, a) => c.request("DELETE", `/v1/lines/${req(a, 0, "linea")}`),
  },
  {
    name: "enviar",
    summary: "Enviar un mensaje de texto",
    operation: "POST /v1/lines/{lineId}/messages",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "destino", required: true, description: "Teléfono o dirección completa" },
      { name: "texto", required: true, description: "Contenido del mensaje" },
    ],
    flags: [
      { name: "id", description: "clientMessageId, para que un reintento no duplique" },
      { name: "responde-a", description: "Identificador del mensaje al que se responde" },
    ],
    run: (c, a) => c.request("POST", `/v1/lines/${req(a, 0, "linea")}/messages`, {
      to: req(a, 1, "destino"), text: req(a, 2, "texto"),
      ...(flag(a, "id") ? { clientMessageId: flag(a, "id") } : {}),
      ...(flag(a, "responde-a") ? { replyTo: flag(a, "responde-a") } : {}),
    }),
  },
  {
    name: "chats",
    summary: "Listar conversaciones de una línea",
    operation: "GET /v1/lines/{lineId}/chats",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    flags: [{ name: "limite", description: "Cuántas devolver" }],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/chats`, undefined, {
      limit: flag(a, "limite"),
    }),
  },
  {
    name: "buscar",
    summary: "Buscar en los mensajes de todos los chats de una línea",
    operation: "GET /v1/lines/{lineId}/messages/search",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "texto", required: true, description: "Lo que se busca; da igual tildes y mayúsculas" },
    ],
    flags: [
      { name: "limite", description: "Cuántos devolver" },
      { name: "antes-de", description: "ISO-8601: sigue desde ahí (meta.nextBefore)" },
    ],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/messages/search`, undefined, {
      q: req(a, 1, "texto"), limit: flag(a, "limite"), before: flag(a, "antes-de"),
    }),
  },
  {
    name: "mensajes",
    summary: "Historial de una conversación",
    operation: "GET /v1/lines/{lineId}/chats/{chatId}/messages",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
    ],
    flags: [
      { name: "limite", description: "Cuántos devolver" },
      { name: "antes-de", description: "ISO-8601: devuelve lo anterior a esa fecha" },
    ],
    run: (c, a) => c.request(
      "GET",
      `/v1/lines/${req(a, 0, "linea")}/chats/${encodeURIComponent(req(a, 1, "chat"))}/messages`,
      undefined,
      { limit: flag(a, "limite"), before: flag(a, "antes-de") },
    ),
  },
  {
    name: "contactos",
    summary: "Contactos conocidos por una línea",
    operation: "GET /v1/lines/{lineId}/contacts",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    flags: [
      { name: "buscar", description: "Por nombre o número, sin tildes ni mayúsculas" },
      { name: "agenda", description: "Solo los que tienen nombre guardado (sí)" },
    ],
    run: (c, a) => {
      const q = new URLSearchParams({ limit: "500" });
      if (flag(a, "buscar")) q.set("q", flag(a, "buscar")!);
      if (flag(a, "agenda")) q.set("agenda", "true");
      return c.request("GET", `/v1/lines/${req(a, 0, "linea")}/contacts?${q}`);
    },
  },
  {
    name: "grupos",
    summary: "Grupos a los que pertenece una línea",
    operation: "GET /v1/lines/{lineId}/groups",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/groups`),
  },
  {
    name: "webhook:crear",
    summary: "Registrar un receptor de eventos",
    operation: "POST /v1/webhooks",
    args: [{ name: "url", required: true, description: "URL del receptor" }],
    flags: [
      { name: "linea", description: "Limitar a una línea" },
      { name: "eventos", description: "Lista separada por comas; vacío = todos" },
    ],
    run: (c, a) => c.request("POST", "/v1/webhooks", {
      url: req(a, 0, "url"),
      lineId: flag(a, "linea") ?? null,
      events: flag(a, "eventos")?.split(",").map((e) => e.trim()).filter(Boolean) ?? [],
    }),
  },
  {
    name: "webhooks",
    summary: "Listar receptores de eventos",
    operation: "GET /v1/webhooks",
    args: [],
    run: (c) => c.request("GET", "/v1/webhooks"),
  },
  {
    name: "entregas",
    summary: "Intentos de entrega de webhooks, con su error",
    operation: "GET /v1/dispatches",
    args: [],
    flags: [{ name: "limite", description: "Cuántos devolver" }],
    run: (c, a) => c.request("GET", "/v1/dispatches", undefined, { limit: flag(a, "limite") }),
  },
  {
    name: "claves",
    summary: "Listar claves de API, sin sus secretos",
    operation: "GET /v1/api-keys",
    args: [],
    run: (c) => c.request("GET", "/v1/api-keys"),
  },
  {
    name: "clave:crear",
    summary: "Acuñar una clave de API",
    operation: "POST /v1/api-keys",
    args: [{ name: "nombre", required: true, description: "Para reconocerla luego" }],
    flags: [
      { name: "rol", description: "admin, operator o viewer" },
      { name: "lineas", description: "Lista separada por comas; vacío = todas" },
      { name: "chats", description: "Lista separada por comas; vacío = todos" },
    ],
    run: (c, a) => c.request("POST", "/v1/api-keys", {
      name: req(a, 0, "nombre"),
      role: flag(a, "rol") ?? "operator",
      allowedLines: flag(a, "lineas")?.split(",").map((s) => s.trim()).filter(Boolean) ?? [],
      allowedChats: flag(a, "chats")?.split(",").map((s) => s.trim()).filter(Boolean) ?? [],
    }),
  },
  {
    name: "clave:revocar",
    summary: "Revocar una clave de API",
    operation: "DELETE /v1/api-keys/{keyId}",
    destructive: true,
    args: [{ name: "clave", required: true, description: "Identificador de la clave" }],
    run: (c, a) => c.request("DELETE", `/v1/api-keys/${req(a, 0, "clave")}`),
  },
  {
    name: "equipo",
    summary: "Quién está en la organización y con qué rol",
    operation: "GET /v1/members",
    args: [],
    run: (c) => c.request("GET", "/v1/members"),
  },
  {
    name: "miembro:rol",
    summary: "Cambiar el rol de alguien en la organización",
    operation: "PATCH /v1/members/{userId}",
    args: [
      { name: "usuario", required: true, description: "Identificador de la persona (ver `omni equipo`)" },
      { name: "rol", required: true, description: "owner, manager, agent o viewer" },
    ],
    run: (c, a) => c.request("PATCH", `/v1/members/${req(a, 0, "usuario")}`, { role: req(a, 1, "rol") }),
  },
  {
    name: "miembro:quitar",
    summary: "Quitar a alguien de la organización (pierde el acceso al momento)",
    operation: "DELETE /v1/members/{userId}",
    destructive: true,
    args: [{ name: "usuario", required: true, description: "Identificador de la persona (ver `omni equipo`)" }],
    run: (c, a) => c.request("DELETE", `/v1/members/${req(a, 0, "usuario")}`),
  },
  {
    name: "miembro:acceso",
    summary: "Limitar a alguien a unas líneas o unos chats, y dejarle dar de alta las suyas",
    operation: "PUT /v1/members/{userId}/scope",
    args: [{ name: "usuario", required: true, description: "Identificador de la persona (ver `omni equipo`)" }],
    flags: FLAGS_ALCANCE,
    run: (c, a) => c.request("PUT", `/v1/members/${req(a, 0, "usuario")}/scope`, alcanceDe(a)),
  },
  {
    name: "invitar",
    summary: "Invitar a alguien a la organización",
    operation: "POST /v1/invitations",
    args: [{ name: "correo", required: true, description: "A quién se invita" }],
    flags: [{ name: "rol", description: "owner, manager, agent o viewer" }, ...FLAGS_ALCANCE],
    run: (c, a) => c.request("POST", "/v1/invitations", {
      email: req(a, 0, "correo"),
      role: flag(a, "rol") ?? "agent",
      ...alcanceDe(a),
    }),
  },
  {
    name: "mensaje:editar",
    summary: "Editar un mensaje ya enviado, dentro de la ventana que WhatsApp permite",
    operation: "PATCH /v1/lines/{lineId}/chats/{chatId}/messages/{messageId}",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "mensaje", required: true, description: "Identificador del proveedor" },
      { name: "texto", required: true, description: "Nuevo contenido" },
    ],
    run: (c, a) => c.request("PATCH",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/messages/${enc(req(a, 2, "mensaje"))}`,
      { text: req(a, 3, "texto") }),
  },
  {
    name: "mensaje:destacar",
    summary: "Destacar un mensaje; la estrella es de esta clave, no del chat",
    operation: "PUT /v1/lines/{lineId}/chats/{chatId}/messages/{messageId}/star",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "mensaje", required: true, description: "Identificador de Omni o del proveedor" },
    ],
    run: (c, a) => c.request("PUT",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/messages/${enc(req(a, 2, "mensaje"))}/star`),
  },
  {
    name: "mensaje:no-destacar",
    summary: "Quitar un mensaje de los destacados",
    operation: "DELETE /v1/lines/{lineId}/chats/{chatId}/messages/{messageId}/star",
    // Toda operación DELETE pide `--yes`, aunque lo que borre sea una estrella:
    // la regla es mecánica para que nadie tenga que decidir cuál «no cuenta».
    destructive: true,
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "mensaje", required: true, description: "Identificador de Omni o del proveedor" },
    ],
    run: (c, a) => c.request("DELETE",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/messages/${enc(req(a, 2, "mensaje"))}/star`),
  },
  {
    name: "destacados",
    summary: "Los mensajes destacados de una conversación",
    operation: "GET /v1/lines/{lineId}/chats/{chatId}/starred",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/starred`),
  },
  {
    name: "mensaje:borrar",
    summary: "Borrar un mensaje para todos",
    operation: "DELETE /v1/lines/{lineId}/chats/{chatId}/messages/{messageId}",
    destructive: true,
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "mensaje", required: true, description: "Identificador del proveedor" },
    ],
    run: (c, a) => c.request("DELETE",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/messages/${enc(req(a, 2, "mensaje"))}`),
  },
  {
    name: "mensaje:reaccionar",
    summary: "Reaccionar a un mensaje; un emoji vacío retira la reacción",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/messages/{messageId}/reaction",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "mensaje", required: true, description: "Identificador del proveedor" },
      { name: "emoji", required: false, description: "Vacío retira la reacción" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/messages/${enc(req(a, 2, "mensaje"))}/reaction`,
      { emoji: a.positional[3] ?? "" }),
  },
  {
    name: "encuesta:votar",
    summary: "Votar en una encuesta; sin opciones retira el voto",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/messages/{messageId}/vote",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "mensaje", required: true, description: "Identificador de la encuesta" },
      { name: "opciones", required: false, description: "Las opciones elegidas, cada una un argumento" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/messages/${enc(req(a, 2, "mensaje"))}/vote`,
      { options: a.positional.slice(3) }),
  },
  {
    name: "chat:leido",
    summary: "Marcar mensajes como leídos",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/read",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "mensajes", required: true, description: "Identificadores separados por comas" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/read`,
      { messageIds: req(a, 2, "mensajes").split(",").map((s) => s.trim()).filter(Boolean) }),
  },
  {
    name: "sandbox:caida",
    summary: "Fabricar que la línea del sandbox se cae, o que la desvinculan",
    operation: "POST /v1/sandbox/lines/{lineId}/drop",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    flags: [{ name: "desvinculada", description: "Como si la desvincularan desde el teléfono" }],
    run: (c, a) => c.request("POST", `/v1/sandbox/lines/${req(a, 0, "linea")}/drop`, {
      loggedOut: a.flags["desvinculada"] === true,
    }),
  },
  {
    name: "sandbox:escribir",
    summary: "Fabricar que un contacto del sandbox escribe, graba o para",
    operation: "POST /v1/sandbox/lines/{lineId}/typing",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "de", required: true, description: "Quién escribe" },
      { name: "estado", required: false, description: "composing, recording, paused, available o unavailable" },
    ],
    flags: [{ name: "chat", description: "Dónde, si no es su chat con la línea (un grupo)" }],
    run: (c, a) => c.request("POST", `/v1/sandbox/lines/${req(a, 0, "linea")}/typing`, {
      from: req(a, 1, "de"),
      state: a.positional[2] ?? "composing",
      ...(flag(a, "chat") ? { chat: flag(a, "chat") } : {}),
    }),
  },
  {
    name: "medio:reintentar",
    summary: "Volver a intentar bajar el fichero de un mensaje",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/messages/{messageId}/media/retry",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "mensaje", required: true, description: "Identificador del mensaje en Omni" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/messages/${enc(req(a, 2, "mensaje"))}/media/retry`),
  },
  {
    name: "presencia:seguir",
    summary: "Estar en línea 90 segundos y ver quién escribe",
    operation: "POST /v1/lines/{lineId}/presence/watch",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: false, description: "Conversación cuya presencia seguir" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/presence/watch`,
      { chat: a.positional[1] ?? null }),
  },
  {
    name: "mensajes:buscar",
    summary: "Buscar en una conversación, sin tildes ni mayúsculas",
    operation: "GET /v1/lines/{lineId}/chats/{chatId}/messages/search",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "texto", required: true, description: "Lo que se busca" },
    ],
    flags: [{ name: "limite", description: "Cuántos resultados, hasta 100" }],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/messages/search`
      + `?q=${enc(req(a, 2, "texto"))}${flag(a, "limite") ? `&limit=${enc(flag(a, "limite")!)}` : ""}`),
  },
  {
    name: "chat:escribiendo",
    summary: "Mostrar que se está escribiendo o grabando",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/presence",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "estado", required: false, description: "composing, recording o paused" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/presence`,
      { presence: a.positional[2] ?? "composing" }),
  },
  {
    name: "chat:archivar",
    summary: "Archivar o desarchivar una conversación",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/archive",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
    ],
    flags: [{ name: "desarchivar", description: "Sacarla del archivo en vez de archivarla" }],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/archive`,
      { archived: a.flags["desarchivar"] !== true }),
  },
  {
    name: "contacto:existe",
    summary: "Comprobar si un número está registrado en la red del transporte",
    operation: "GET /v1/lines/{lineId}/contacts/{address}/exists",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "direccion", required: true, description: "Teléfono o dirección completa" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/contacts/${enc(req(a, 1, "direccion"))}/exists`),
  },
  {
    name: "contacto:bloquear",
    summary: "Bloquear o desbloquear un contacto",
    operation: "POST /v1/lines/{lineId}/contacts/{address}/block",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "direccion", required: true, description: "Teléfono o dirección completa" },
    ],
    flags: [{ name: "desbloquear", description: "Quitar el bloqueo en vez de ponerlo" }],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/contacts/${enc(req(a, 1, "direccion"))}/block`,
      { blocked: a.flags["desbloquear"] !== true }),
  },
  {
    name: "grupo:ver",
    summary: "Datos y participantes de un grupo",
    operation: "GET /v1/lines/{lineId}/groups/{groupId}",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "grupo", required: true, description: "Dirección del grupo" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/groups/${enc(req(a, 1, "grupo"))}`),
  },
  {
    name: "grupo:crear",
    summary: "Crear un grupo con sus participantes",
    operation: "POST /v1/lines/{lineId}/groups",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "asunto", required: true, description: "Nombre del grupo" },
      { name: "participantes", required: true, description: "Separados por comas" },
    ],
    run: (c, a) => c.request("POST", `/v1/lines/${req(a, 0, "linea")}/groups`, {
      subject: req(a, 1, "asunto"),
      participants: req(a, 2, "participantes").split(",").map((s) => s.trim()).filter(Boolean),
    }),
  },
  {
    name: "grupo:renombrar",
    summary: "Cambiar el asunto o la descripción de un grupo",
    operation: "PATCH /v1/lines/{lineId}/groups/{groupId}",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "grupo", required: true, description: "Dirección del grupo" },
    ],
    flags: [
      { name: "asunto", description: "Nuevo nombre" },
      { name: "descripcion", description: "Nueva descripción" },
    ],
    run: (c, a) => c.request("PATCH",
      `/v1/lines/${req(a, 0, "linea")}/groups/${enc(req(a, 1, "grupo"))}`,
      {
        ...(flag(a, "asunto") ? { subject: flag(a, "asunto") } : {}),
        ...(flag(a, "descripcion") ? { description: flag(a, "descripcion") } : {}),
      }),
  },
  {
    name: "grupo:salir",
    summary: "Salir de un grupo",
    operation: "POST /v1/lines/{lineId}/groups/{groupId}/leave",
    destructive: true,
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "grupo", required: true, description: "Dirección del grupo" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/groups/${enc(req(a, 1, "grupo"))}/leave`),
  },
  {
    name: "grupo:participantes",
    summary: "Añadir, quitar, promover o degradar participantes",
    operation: "POST /v1/lines/{lineId}/groups/{groupId}/participants",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "grupo", required: true, description: "Dirección del grupo" },
      { name: "accion", required: true, description: "add, remove, promote o demote" },
      { name: "participantes", required: true, description: "Separados por comas" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/groups/${enc(req(a, 1, "grupo"))}/participants`,
      {
        action: req(a, 2, "accion"),
        participants: req(a, 3, "participantes").split(",").map((s) => s.trim()).filter(Boolean),
      }),
  },
  {
    name: "respuestas",
    summary: "Las respuestas rápidas de la organización",
    operation: "GET /v1/quick-replies",
    args: [],
    run: (c) => c.request("GET", "/v1/quick-replies"),
  },
  {
    name: "respuesta:crear",
    summary: "Crear una respuesta rápida: «/atajo» y su texto",
    operation: "POST /v1/quick-replies",
    args: [
      { name: "atajo", required: true, description: "Con o sin barra: «precios» o «/precios»" },
      { name: "texto", required: true, description: "Lo que se inserta al elegirla" },
    ],
    run: (c, a) => c.request("POST", "/v1/quick-replies", {
      shortcut: req(a, 0, "atajo"), text: req(a, 1, "texto"),
    }),
  },
  {
    name: "respuesta:editar",
    summary: "Cambiar el atajo o el texto de una respuesta rápida",
    operation: "PATCH /v1/quick-replies/{id}",
    args: [{ name: "respuesta", required: true, description: "Identificador de la respuesta" }],
    flags: [
      { name: "atajo", description: "Atajo nuevo" },
      { name: "texto", description: "Texto nuevo" },
    ],
    run: (c, a) => c.request("PATCH", `/v1/quick-replies/${enc(req(a, 0, "respuesta"))}`, {
      ...(typeof a.flags["atajo"] === "string" ? { shortcut: a.flags["atajo"] } : {}),
      ...(typeof a.flags["texto"] === "string" ? { text: a.flags["texto"] } : {}),
    }),
  },
  {
    name: "respuesta:borrar",
    summary: "Borrar una respuesta rápida",
    operation: "DELETE /v1/quick-replies/{id}",
    destructive: true,
    args: [{ name: "respuesta", required: true, description: "Identificador de la respuesta" }],
    run: (c, a) => c.request("DELETE", `/v1/quick-replies/${enc(req(a, 0, "respuesta"))}`),
  },
  {
    name: "etiquetas",
    summary: "Etiquetas de una línea, con cuántas veces se usa cada una",
    operation: "GET /v1/lines/{lineId}/labels",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/labels`),
  },
  {
    name: "etiqueta:crear",
    summary: "Crear una etiqueta",
    operation: "POST /v1/lines/{lineId}/labels",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "nombre", required: true, description: "Nombre de la etiqueta" },
    ],
    flags: [{ name: "color", description: "gris, rojo, ámbar, verde, azul o violeta" }],
    run: (c, a) => c.request("POST", `/v1/lines/${req(a, 0, "linea")}/labels`, {
      name: req(a, 1, "nombre"),
      ...(flag(a, "color") ? { color: flag(a, "color") } : {}),
    }),
  },
  {
    name: "etiqueta:editar",
    summary: "Renombrar una etiqueta o cambiar su color",
    operation: "PATCH /v1/lines/{lineId}/labels/{labelId}",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "etiqueta", required: true, description: "Identificador de la etiqueta" },
    ],
    flags: [
      { name: "nombre", description: "Nombre nuevo" },
      { name: "color", description: "gris, rojo, ámbar, verde, azul o violeta" },
    ],
    run: (c, a) => c.request("PATCH",
      `/v1/lines/${req(a, 0, "linea")}/labels/${enc(req(a, 1, "etiqueta"))}`, {
        ...(flag(a, "nombre") ? { name: flag(a, "nombre") } : {}),
        ...(flag(a, "color") ? { color: flag(a, "color") } : {}),
      }),
  },
  {
    name: "etiqueta:borrar",
    summary: "Borrar una etiqueta y quitarla de donde estuviera",
    operation: "DELETE /v1/lines/{lineId}/labels/{labelId}",
    destructive: true,
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "etiqueta", required: true, description: "Identificador de la etiqueta" },
    ],
    run: (c, a) => c.request("DELETE",
      `/v1/lines/${req(a, 0, "linea")}/labels/${enc(req(a, 1, "etiqueta"))}`),
  },
  {
    name: "etiqueta:chats",
    summary: "Conversaciones que llevan una etiqueta",
    operation: "GET /v1/lines/{lineId}/labels/{labelId}/chats",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "etiqueta", required: true, description: "Identificador de la etiqueta" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/labels/${enc(req(a, 1, "etiqueta"))}/chats`),
  },
  {
    name: "chat:etiquetar",
    summary: "Fijar las etiquetas de una conversación; reemplaza el conjunto entero",
    operation: "PUT /v1/lines/{lineId}/chats/{chatId}/labels",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "etiquetas", required: false, description: "Separadas por comas; vacío las quita todas" },
    ],
    run: (c, a) => c.request("PUT",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/labels`,
      { labelIds: (a.positional[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean) }),
  },
  {
    name: "grupo:invitacion",
    summary: "Código de invitación vigente de un grupo; lo lee, no lo rota",
    operation: "GET /v1/lines/{lineId}/groups/{groupId}/invite",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "grupo", required: true, description: "Dirección del grupo" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/groups/${enc(req(a, 1, "grupo"))}/invite`),
  },
  {
    name: "grupo:invitacion:rotar",
    summary: "Rotar el código de invitación; el anterior deja de servir",
    operation: "POST /v1/lines/{lineId}/groups/{groupId}/invite",
    destructive: true,
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "grupo", required: true, description: "Dirección del grupo" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/groups/${enc(req(a, 1, "grupo"))}/invite`),
  },
  {
    name: "mensaje:reintentar",
    summary: "Reintentar un mensaje que falló, sin crear otro",
    operation: "POST /v1/lines/{lineId}/messages/{messageId}/resend",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "mensaje", required: true, description: "Identificador interno del mensaje" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/messages/${enc(req(a, 1, "mensaje"))}/resend`),
  },
  {
    name: "grupos:sincronizar",
    summary: "Traer los nombres de todos los grupos de una línea",
    operation: "POST /v1/lines/{lineId}/groups/sync",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    run: (c, a) => c.request("POST", `/v1/lines/${req(a, 0, "linea")}/groups/sync`),
  },
  {
    name: "stickers",
    summary: "Los stickers que han pasado por la línea, listos para reenviar",
    operation: "GET /v1/lines/{lineId}/stickers",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    flags: [{ name: "limite", description: "Cuántos devolver" }],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/stickers`, undefined, {
      limit: flag(a, "limite"),
    }),
  },
  {
    name: "estados",
    summary: "Los estados de las últimas horas, agrupados por quién publicó",
    operation: "GET /v1/lines/{lineId}/statuses",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    flags: [{ name: "horas", description: "Cuántas horas atrás mirar; 24 por defecto" }],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/statuses`, undefined, {
      horas: flag(a, "horas"),
    }),
  },
  {
    name: "chat",
    summary: "Una conversación con su nombre ya resuelto",
    operation: "GET /v1/lines/{lineId}/chats/{chatId}",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}`),
  },
  {
    name: "medio:subir",
    summary: "Subir un fichero del disco y obtener su clave de almacén",
    operation: "POST /v1/media",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "fichero", required: true, description: "Ruta en el disco" },
    ],
    run: async (c, a) => {
      const { readFile } = await import("node:fs/promises");
      const { basename } = await import("node:path");
      const ruta = req(a, 1, "fichero");
      const bytes = await readFile(ruta);
      /*
       * El tipo se deduce de la extensión y NO se adivina de los bytes. Un
       * tipo equivocado en un sticker se entrega y llega roto, así que es mejor
       * que el nombre del fichero sea la fuente: quien lo nombró sabe qué es.
       */
      const nombre = basename(ruta);
      const cuerpo = new FormData();
      cuerpo.append("file", new File([bytes], nombre, { type: tipoPorExtension(nombre) }));
      cuerpo.append("lineId", req(a, 0, "linea"));
      return c.requestForm("POST", "/v1/media", cuerpo);
    },
  },
  {
    name: "chat:eliminar",
    summary: "Eliminar una conversación; con --en-whatsapp también de la red",
    operation: "DELETE /v1/lines/{lineId}/chats/{chatId}",
    destructive: true,
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
    ],
    flags: [{
      name: "en-whatsapp",
      description: "Borrarla también en WhatsApp, no solo aquí",
    }],
    run: (c, a) => c.request("DELETE",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}`,
      undefined,
      { scope: a.flags["en-whatsapp"] === true ? "network" : "local" }),
  },
  {
    name: "contactos:sincronizar",
    summary: "Volver a pedir la agenda y las fotos de perfil de una línea",
    operation: "POST /v1/lines/{lineId}/contacts/sync",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    run: (c, a) => c.request("POST", `/v1/lines/${req(a, 0, "linea")}/contacts/sync`),
  },
  {
    name: "identidad",
    summary: "El teléfono detrás de un LID, o el LID de un teléfono",
    operation: "GET /v1/lines/{lineId}/identity/{address}",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "direccion", required: true, description: "Un @lid o un teléfono" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/identity/${enc(req(a, 1, "direccion"))}`),
  },
  {
    name: "chat:historial",
    summary: "Pedir historial anterior; es asíncrono, llega por eventos",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/history",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
    ],
    flags: [
      { name: "antes", description: "Fecha ISO desde la que retroceder" },
      { name: "cuantos", description: "Cuántos mensajes pedir" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/history`,
      {
        ...(flag(a, "antes") ? { before: flag(a, "antes") } : {}),
        count: Number(flag(a, "cuantos") ?? 50),
      }),
  },
  {
    name: "comunidades",
    summary: "Comunidades de la línea, con los grupos que cuelgan de cada una",
    operation: "GET /v1/lines/{lineId}/communities",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/communities`),
  },
  {
    name: "comunidad",
    summary: "Datos de una comunidad y sus grupos",
    operation: "GET /v1/lines/{lineId}/communities/{communityId}",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "comunidad", required: true, description: "Dirección de la comunidad" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/communities/${enc(req(a, 1, "comunidad"))}`),
  },
  {
    name: "comunidad:crear",
    summary: "Crear una comunidad",
    operation: "POST /v1/lines/{lineId}/communities",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "nombre", required: true, description: "Nombre de la comunidad" },
    ],
    flags: [{ name: "descripcion", description: "Descripción de la comunidad" }],
    run: (c, a) => c.request("POST", `/v1/lines/${req(a, 0, "linea")}/communities`, {
      subject: req(a, 1, "nombre"), description: flag(a, "descripcion") ?? "",
    }),
  },
  {
    name: "comunidad:enlazar",
    summary: "Enlazar un grupo a una comunidad, o desenlazarlo con --no",
    operation: "POST /v1/lines/{lineId}/communities/{communityId}/groups",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "comunidad", required: true, description: "Dirección de la comunidad" },
      { name: "grupo", required: true, description: "Dirección del grupo" },
    ],
    flags: [{ name: "no", description: "Desenlazarlo en vez de enlazarlo" }],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/communities/${enc(req(a, 1, "comunidad"))}/groups`,
      { groupId: req(a, 2, "grupo"), linked: a.flags["no"] !== true }),
  },
  {
    name: "comunidad:salir",
    summary: "Salir de una comunidad; los grupos enlazados siguen existiendo",
    operation: "POST /v1/lines/{lineId}/communities/{communityId}/leave",
    destructive: true,
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "comunidad", required: true, description: "Dirección de la comunidad" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/communities/${enc(req(a, 1, "comunidad"))}/leave`),
  },
  {
    name: "productos",
    summary: "Catálogo de la línea, o el de otra cuenta de empresa con --de",
    operation: "GET /v1/lines/{lineId}/products",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    flags: [
      { name: "de", description: "Dirección de otra cuenta de empresa" },
      { name: "limite", description: "Cuántos devolver" },
    ],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/products`, undefined, {
      of: flag(a, "de"), limit: flag(a, "limite"),
    }),
  },
  {
    name: "colecciones",
    summary: "Colecciones del catálogo",
    operation: "GET /v1/lines/{lineId}/collections",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    flags: [
      { name: "de", description: "Dirección de otra cuenta de empresa" },
      { name: "limite", description: "Cuántas devolver" },
    ],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/collections`, undefined, {
      of: flag(a, "de"), limit: flag(a, "limite"),
    }),
  },
  {
    name: "producto:crear",
    summary: "Publicar un producto desde un JSON; nace pendiente de revisión",
    operation: "POST /v1/lines/{lineId}/products",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "json", required: true, description: "Objeto con name, description, price, currency e imageUrls" },
    ],
    run: (c, a) => {
      let producto: unknown;
      try {
        producto = JSON.parse(req(a, 1, "json"));
      } catch {
        throw new Error("el producto tiene que ser un objeto JSON válido");
      }
      return c.request("POST", `/v1/lines/${req(a, 0, "linea")}/products`,
        producto as Record<string, unknown>);
    },
  },
  {
    name: "producto:actualizar",
    summary: "Reemplazar un producto; vuelve a revisión",
    operation: "PUT /v1/lines/{lineId}/products/{productId}",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "producto", required: true, description: "Identificador del producto" },
      { name: "json", required: true, description: "El producto entero, no solo lo que cambia" },
    ],
    run: (c, a) => {
      let producto: unknown;
      try {
        producto = JSON.parse(req(a, 2, "json"));
      } catch {
        throw new Error("el producto tiene que ser un objeto JSON válido");
      }
      return c.request("PUT",
        `/v1/lines/${req(a, 0, "linea")}/products/${enc(req(a, 1, "producto"))}`,
        producto as Record<string, unknown>);
    },
  },
  {
    name: "producto:borrar",
    summary: "Retirar un producto del catálogo",
    operation: "DELETE /v1/lines/{lineId}/products/{productId}",
    destructive: true,
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "producto", required: true, description: "Identificador del producto" },
    ],
    run: (c, a) => c.request("DELETE",
      `/v1/lines/${req(a, 0, "linea")}/products/${enc(req(a, 1, "producto"))}`),
  },
  {
    name: "pedido",
    summary: "Detalle de un pedido; el testigo viene en su mensaje",
    operation: "GET /v1/lines/{lineId}/orders/{orderId}",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "pedido", required: true, description: "Identificador del pedido" },
      { name: "testigo", required: true, description: "El token que venía en el mensaje" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/orders/${enc(req(a, 1, "pedido"))}`,
      undefined, { token: req(a, 2, "testigo") }),
  },
  {
    name: "chat:silenciar",
    summary: "Silenciar una conversación en WhatsApp hasta una fecha",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/mute",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
    ],
    flags: [{ name: "hasta", description: "Fecha ISO; sin ella, la desilencia" }],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/mute`,
      { until: flag(a, "hasta") ?? null }),
  },
  {
    name: "chat:efimero",
    summary: "Poner los mensajes de una conversación a caducar",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/ephemeral",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "segundos", required: true, description: "0, 86400, 604800 o 7776000" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/ephemeral`,
      { seconds: Number(req(a, 2, "segundos")) }),
  },
  {
    name: "mensaje:reenviar",
    summary: "Reenviar un mensaje a otra conversación",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/messages/{messageId}/forward",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Chat donde está el mensaje" },
      { name: "mensaje", required: true, description: "Identificador del mensaje" },
      { name: "destino", required: true, description: "Dirección a la que reenviarlo" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/messages/${enc(req(a, 2, "mensaje"))}/forward`,
      { to: req(a, 3, "destino") }),
  },
  {
    name: "contacto:perfil",
    summary: "Perfil público de un contacto; la foto caduca",
    operation: "GET /v1/lines/{lineId}/contacts/{address}/profile",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "contacto", required: true, description: "Dirección del contacto" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/contacts/${enc(req(a, 1, "contacto"))}/profile`),
  },
  {
    name: "etiquetas:whatsapp",
    summary: "Etiquetas de WhatsApp Business, distintas de las de Omni",
    operation: "GET /v1/lines/{lineId}/network-labels",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    run: (c, a) => c.request("GET", `/v1/lines/${req(a, 0, "linea")}/network-labels`),
  },
  {
    name: "llamada:rechazar",
    summary: "Rechazar una llamada entrante mientras suena",
    operation: "POST /v1/lines/{lineId}/calls/{callId}/reject",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "llamada", required: true, description: "Identificador de la llamada" },
      { name: "de", required: true, description: "Quién llama" },
    ],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/calls/${enc(req(a, 1, "llamada"))}/reject`,
      { from: req(a, 2, "de") }),
  },
  {
    name: "conversaciones",
    summary: "La bandeja: conversaciones por estado",
    operation: "GET /v1/conversations",
    args: [],
    flags: [
      { name: "estado", description: "open, pending, snoozed o resolved" },
      { name: "linea", description: "Acotar a una línea" },
      { name: "limite", description: "Cuántas devolver" },
    ],
    run: (c, a) => c.request("GET", "/v1/conversations", undefined, {
      status: flag(a, "estado"), lineId: flag(a, "linea"), limit: flag(a, "limite"),
    }),
  },
  {
    name: "conversacion:actualizar",
    summary: "Cambiar estado, prioridad o responsable de una conversación",
    operation: "PATCH /v1/conversations/{conversationId}",
    args: [{ name: "conversacion", required: true, description: "Identificador de la conversación" }],
    flags: [
      { name: "estado", description: "open, pending, snoozed o resolved" },
      { name: "prioridad", description: "low, normal, high o urgent" },
      { name: "responsable", description: "Identificador de la persona" },
      { name: "asunto", description: "Título de la conversación" },
    ],
    run: (c, a) => c.request("PATCH", `/v1/conversations/${enc(req(a, 0, "conversacion"))}`, {
      ...(flag(a, "estado") ? { status: flag(a, "estado") } : {}),
      ...(flag(a, "prioridad") ? { priority: flag(a, "prioridad") } : {}),
      ...(flag(a, "responsable") ? { assigneeId: flag(a, "responsable") } : {}),
      ...(flag(a, "asunto") ? { subject: flag(a, "asunto") } : {}),
    }),
  },
  {
    name: "conversacion:abrir",
    summary: "Abrir la conversación de un chat, o ver la que ya está abierta",
    operation: "POST /v1/conversations",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
    ],
    flags: [
      { name: "responsable", description: "Identificador de la persona" },
      { name: "estado", description: "open, pending, snoozed o resolved" },
    ],
    run: (c, a) => c.request("POST", "/v1/conversations", {
      lineId: req(a, 0, "linea"),
      chatId: req(a, 1, "chat"),
      ...(flag(a, "responsable") ? { assigneeId: flag(a, "responsable") } : {}),
      ...(flag(a, "estado") ? { status: flag(a, "estado") } : {}),
    }),
  },
  {
    name: "notas",
    summary: "Las notas internas de un chat: las ve el equipo, nunca el cliente",
    operation: "GET /v1/lines/{lineId}/chats/{chatId}/notes",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
    ],
    flags: [
      { name: "limite", description: "Cuántas devolver" },
      { name: "antes-de", description: "ISO-8601: devuelve las anteriores a esa fecha" },
    ],
    run: (c, a) => c.request(
      "GET",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/notes`,
      undefined,
      { limit: flag(a, "limite"), before: flag(a, "antes-de") },
    ),
  },
  {
    name: "nota:crear",
    summary: "Dejar una nota interna en un chat; no se envía al cliente",
    operation: "POST /v1/lines/{lineId}/chats/{chatId}/notes",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "texto", required: true, description: "Lo que dice la nota" },
    ],
    run: (c, a) => c.request(
      "POST",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/notes`,
      { body: req(a, 2, "texto") },
    ),
  },
  {
    name: "nota:borrar",
    summary: "Borrar una nota interna escrita con esta misma clave",
    operation: "DELETE /v1/lines/{lineId}/chats/{chatId}/notes/{noteId}",
    destructive: true,
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "nota", required: true, description: "Identificador de la nota" },
    ],
    run: (c, a) => c.request(
      "DELETE",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/notes/${enc(req(a, 2, "nota"))}`,
    ),
  },
  {
    name: "automatizaciones",
    summary: "Reglas de la organización, en el orden en que se ejecutan",
    operation: "GET /v1/automations",
    args: [],
    run: (c) => c.request("GET", "/v1/automations"),
  },
  {
    name: "automatizacion:crear",
    summary: "Crear una regla desde un JSON; nace apagada",
    operation: "POST /v1/automations",
    args: [{ name: "json", required: true, description: "Objeto con name, trigger, conditions y actions" }],
    run: (c, a) => {
      let regla: unknown;
      try {
        regla = JSON.parse(req(a, 0, "json"));
      } catch {
        throw new Error("la regla tiene que ser un objeto JSON válido");
      }
      return c.request("POST", "/v1/automations", regla as Record<string, unknown>);
    },
  },
  {
    name: "automatizacion:encender",
    summary: "Encender una regla, o apagarla con --no",
    operation: "PATCH /v1/automations/{ruleId}",
    args: [{ name: "regla", required: true, description: "Identificador de la regla" }],
    flags: [{ name: "no", description: "Apagarla en vez de encenderla" }],
    run: (c, a) => c.request("PATCH", `/v1/automations/${enc(req(a, 0, "regla"))}`, {
      enabled: a.flags["no"] !== true,
    }),
  },
  {
    name: "automatizacion:borrar",
    summary: "Borrar una regla y su historial de disparos",
    operation: "DELETE /v1/automations/{ruleId}",
    destructive: true,
    args: [{ name: "regla", required: true, description: "Identificador de la regla" }],
    run: (c, a) => c.request("DELETE", `/v1/automations/${enc(req(a, 0, "regla"))}`),
  },
  {
    name: "automatizacion:disparos",
    summary: "Qué ha hecho una regla, incluido lo que falló",
    operation: "GET /v1/automations/{ruleId}/runs",
    args: [{ name: "regla", required: true, description: "Identificador de la regla" }],
    flags: [
      { name: "resultado", description: "matched, skipped o failed" },
      { name: "limite", description: "Cuántos devolver" },
    ],
    run: (c, a) => c.request("GET", `/v1/automations/${enc(req(a, 0, "regla"))}/runs`, undefined, {
      outcome: flag(a, "resultado"), limit: flag(a, "limite"),
    }),
  },
  {
    name: "organizacion",
    summary: "La organización de esta credencial y cuántas líneas tiene",
    operation: "GET /v1/org",
    args: [],
    run: (c) => c.request("GET", "/v1/org"),
  },
  {
    name: "chat:vaciar",
    summary: "Vaciar una conversación en la red y borrar nuestra copia",
    operation: "DELETE /v1/lines/{lineId}/chats/{chatId}/messages",
    destructive: true,
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "chat", required: true, description: "Dirección del chat" },
    ],
    run: (c, a) => c.request("DELETE",
      `/v1/lines/${req(a, 0, "linea")}/chats/${enc(req(a, 1, "chat"))}/messages`),
  },
  {
    name: "canal",
    summary: "Datos de un canal, por dirección o por el código de su enlace",
    operation: "GET /v1/lines/{lineId}/newsletters/{newsletterId}",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "canal", required: true, description: "Dirección @newsletter o código del enlace" },
    ],
    run: (c, a) => c.request("GET",
      `/v1/lines/${req(a, 0, "linea")}/newsletters/${enc(req(a, 1, "canal"))}`),
  },
  {
    name: "canal:seguir",
    summary: "Seguir un canal, o dejarlo con --no",
    operation: "POST /v1/lines/{lineId}/newsletters/{newsletterId}/follow",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "canal", required: true, description: "Dirección del canal" },
    ],
    flags: [{ name: "no", description: "Dejar de seguirlo" }],
    run: (c, a) => c.request("POST",
      `/v1/lines/${req(a, 0, "linea")}/newsletters/${enc(req(a, 1, "canal"))}/follow`,
      { follow: a.flags["no"] !== true }),
  },
  {
    name: "canal:crear",
    summary: "Crear un canal; solo si el transporte sabe publicar en ellos",
    operation: "POST /v1/lines/{lineId}/newsletters",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "nombre", required: true, description: "Nombre del canal" },
    ],
    flags: [{ name: "descripcion", description: "Descripción del canal" }],
    run: (c, a) => c.request("POST", `/v1/lines/${req(a, 0, "linea")}/newsletters`, {
      name: req(a, 1, "nombre"),
      ...(flag(a, "descripcion") ? { description: flag(a, "descripcion") } : {}),
    }),
  },
  {
    name: "plugins",
    summary: "Plugins instalados, con sus permisos y su estado",
    operation: "GET /v1/plugins",
    args: [],
    run: (c) => c.request("GET", "/v1/plugins"),
  },
  {
    name: "plugin:instalar",
    summary: "Instalar un plugin desde un directorio DEL SERVIDOR; nace apagado",
    operation: "POST /v1/plugins",
    args: [{
      name: "directorio", required: true,
      description: "Ruta en el servidor, no en tu máquina: no se sube nada",
    }],
    run: (c, a) => c.request("POST", "/v1/plugins", { directory: req(a, 0, "directorio") }),
  },
  {
    name: "plugin:habilitar",
    summary: "Arrancar un plugin en todos los nodos",
    operation: "POST /v1/plugins/{pluginId}/enable",
    args: [{ name: "plugin", required: true, description: "Identificador del plugin" }],
    flags: [{ name: "no", description: "Deshabilitarlo en vez de habilitarlo" }],
    run: (c, a) => c.request("POST", `/v1/plugins/${enc(req(a, 0, "plugin"))}/enable`, {
      enabled: a.flags["no"] !== true,
    }),
  },
  {
    name: "plugin:config",
    summary: "Cambiar la configuración de un plugin; entra sin reiniciarlo",
    operation: "PUT /v1/plugins/{pluginId}/config",
    args: [
      { name: "plugin", required: true, description: "Identificador del plugin" },
      { name: "json", required: true, description: "Objeto JSON con la configuración entera" },
    ],
    run: (c, a) => {
      let config: unknown;
      try {
        config = JSON.parse(req(a, 1, "json"));
      } catch {
        throw new Error("la configuración tiene que ser un objeto JSON válido");
      }
      if (config === null || typeof config !== "object" || Array.isArray(config)) {
        throw new Error("la configuración tiene que ser un objeto JSON, no otra cosa");
      }
      return c.request("PUT", `/v1/plugins/${enc(req(a, 0, "plugin"))}/config`, { config });
    },
  },
  {
    name: "plugin:salud",
    summary: "Preguntar a un plugin si está bien",
    operation: "GET /v1/plugins/{pluginId}/health",
    args: [{ name: "plugin", required: true, description: "Identificador del plugin" }],
    run: (c, a) => c.request("GET", `/v1/plugins/${enc(req(a, 0, "plugin"))}/health`),
  },
  {
    name: "plugin:desinstalar",
    summary: "Detener un plugin y olvidarlo; no borra sus ficheros",
    operation: "DELETE /v1/plugins/{pluginId}",
    destructive: true,
    args: [{ name: "plugin", required: true, description: "Identificador del plugin" }],
    run: (c, a) => c.request("DELETE", `/v1/plugins/${enc(req(a, 0, "plugin"))}`),
  },
  {
    name: "auditoria",
    summary: "Quién hizo qué, con qué credencial y desde dónde",
    operation: "GET /v1/audit",
    args: [],
    flags: [{ name: "limite", description: "Cuántos devolver" }],
    run: (c, a) => c.request("GET", "/v1/audit", undefined, { limit: flag(a, "limite") }),
  },
  {
    name: "sandbox:escanear",
    summary: "Completar el enlace de una línea de sandbox sin teléfono",
    operation: "POST /v1/sandbox/lines/{lineId}/scan",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "telefono", required: true, description: "Número que simula la línea" },
    ],
    run: (c, a) => c.request("POST", `/v1/sandbox/lines/${req(a, 0, "linea")}/scan`, {
      phone: req(a, 1, "telefono"),
    }),
  },
  {
    name: "sandbox:entrante",
    summary: "Fabricar un mensaje entrante para probar un webhook",
    operation: "POST /v1/sandbox/lines/{lineId}/inbound",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "de", required: true, description: "Quién escribe" },
      { name: "texto", required: true, description: "Qué escribe" },
    ],
    flags: [
      { name: "chat", description: "Para simular un grupo" },
      { name: "encuesta", description: "Las opciones, separadas por comas: el texto es la pregunta" },
    ],
    run: (c, a) => c.request("POST", `/v1/sandbox/lines/${req(a, 0, "linea")}/inbound`, {
      from: req(a, 1, "de"), text: req(a, 2, "texto"),
      ...(flag(a, "chat") ? { chat: flag(a, "chat") } : {}),
      ...(flag(a, "encuesta")
        ? { poll: { options: flag(a, "encuesta")!.split(",").map((o) => o.trim()).filter(Boolean) } } : {}),
    }),
  },
  {
    name: "sandbox:reaccionar",
    summary: "Fabricar la reacción de otra persona; sin emoji la retira",
    operation: "POST /v1/sandbox/lines/{lineId}/reaction",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "de", required: true, description: "Quién reacciona" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "mensaje", required: true, description: "Identificador del proveedor" },
      { name: "emoji", required: false, description: "Vacío retira la reacción" },
    ],
    run: (c, a) => c.request("POST", `/v1/sandbox/lines/${req(a, 0, "linea")}/reaction`, {
      from: req(a, 1, "de"), chat: req(a, 2, "chat"), messageId: req(a, 3, "mensaje"), emoji: a.positional[4] ?? "",
    }),
  },
  {
    name: "sandbox:votar",
    summary: "Fabricar el voto de otra persona; sin opciones lo retira",
    operation: "POST /v1/sandbox/lines/{lineId}/vote",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "de", required: true, description: "Quién vota" },
      { name: "chat", required: true, description: "Dirección del chat" },
      { name: "mensaje", required: true, description: "Identificador de la encuesta" },
      { name: "opciones", required: false, description: "Las opciones elegidas, cada una un argumento" },
    ],
    run: (c, a) => c.request("POST", `/v1/sandbox/lines/${req(a, 0, "linea")}/vote`, {
      from: req(a, 1, "de"), chat: req(a, 2, "chat"), messageId: req(a, 3, "mensaje"), options: a.positional.slice(4),
    }),
  },
  {
    name: "sandbox:canal",
    summary: "Fabricar un canal ajeno, de los que se siguen",
    operation: "POST /v1/sandbox/lines/{lineId}/newsletters",
    args: [
      { name: "linea", required: true, description: "Identificador de la línea" },
      { name: "nombre", required: true, description: "Nombre del canal" },
    ],
    flags: [{ name: "descripcion", description: "Descripción del canal" }],
    run: (c, a) => c.request("POST", `/v1/sandbox/lines/${req(a, 0, "linea")}/newsletters`, {
      name: req(a, 1, "nombre"),
      ...(flag(a, "descripcion") ? { description: flag(a, "descripcion") } : {}),
    }),
  },
  {
    name: "sandbox:hilo",
    summary: "La conversación simulada, en ambos sentidos",
    operation: "GET /v1/sandbox/lines/{lineId}/thread",
    args: [{ name: "linea", required: true, description: "Identificador de la línea" }],
    flags: [{ name: "chat", description: "Filtrar por conversación" }],
    run: (c, a) => c.request("GET", `/v1/sandbox/lines/${req(a, 0, "linea")}/thread`, undefined, {
      chat: flag(a, "chat"),
    }),
  },
];

export const findCommand = (name: string): Command | undefined =>
  COMMANDS.find((c) => c.name === name);
