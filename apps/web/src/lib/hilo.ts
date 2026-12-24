import type {
  Cita, ContactoCompartido, Encuesta, Llamada, Medio, Mensaje, Reaccion,
} from "./api";
import { conNombres, nombresDeContactos } from "./formato";

/**
 * El hilo abierto: entra un evento, sale el hilo como queda.
 *
 * La regla es una: lo que cambia de un mensaje llega ENTERO —sus reacciones, el
 * recuento de su encuesta— y sustituye a lo que hubiera. El panel no hace
 * cuentas. Antes sumaba uno por cada aviso, y con el eco de la propia reacción,
 * o con alguien que cambiaba de emoji, los contadores subían y no bajaban
 * hasta recargar.
 *
 * Sale gratis algo más: aplicar dos veces lo mismo da lo mismo, así que se puede
 * volver a recibir lo de los últimos segundos, o la página entera, sin miedo.
 *
 * Funciones puras: se prueban sin navegador. Si nada cambia devuelven el MISMO
 * hilo, y React no repinta.
 */

type Datos = Readonly<Record<string, unknown>>;
interface Clave { id?: string; remoteJid?: string; fromMe?: boolean; participant?: string }

const texto = (v: unknown): string | null => (typeof v === "string" ? v : null);
const claveDe = (d: Datos): Clave => (d["key"] ?? {}) as Clave;

/** Hasta dónde ha llegado un mensaje. Un aviso tardío no lo hace retroceder. */
const AVANCE = ["enviando", "queued", "sent", "delivered", "read", "played"];
const avanza = (de: string, a: string): boolean =>
  // Uno que falló puede volver a salir, y cualquiera puede fallar.
  de === "failed" || a === "failed" || AVANCE.indexOf(a) > AVANCE.indexOf(de);

/** Aplica un cambio a los mensajes que cumplan. El mismo hilo si nada cambió. */
function cambiar(
  hilo: Mensaje[], cual: (m: Mensaje) => boolean, cambio: (m: Mensaje) => Partial<Mensaje> | null,
): Mensaje[] {
  let tocado = false;
  const nuevo = hilo.map((m) => {
    const c = cual(m) ? cambio(m) : null;
    if (!c) return m;
    tocado = true;
    return { ...m, ...c };
  });
  return tocado ? nuevo : hilo;
}

/** Si un mensaje es el de un evento, por cualquiera de sus tres identificadores. */
function esDe(d: Datos): (m: Mensaje) => boolean {
  const { id } = claveDe(d);
  const cliente = texto(d["clientMessageId"]);
  const nuestro = texto(d["messageId"]);
  return (m) => (id !== undefined && m.providerMessageId === id)
    || (cliente !== null && m.clientMessageId === cliente)
    || (nuestro !== null && m.id === nuestro);
}

export function aplicarAlHilo(hilo: Mensaje[], evento: string, d: Datos, chat: string): Mensaje[] {
  const suyo = esDe(d);
  /*
   * Lo que cambia un mensaje se busca por su identificador y no por el chat:
   * WhatsApp nombra la misma conversación de dos formas, y filtrar por ella
   * dejaba acuses y reacciones sin aplicar.
   */
  switch (evento) {
    case "message.receipt": {
      const state = texto(d["state"]);
      return state === null ? hilo : cambiar(hilo, suyo, (m) => (avanza(m.state, state)
        ? {
            state, providerMessageId: m.providerMessageId ?? claveDe(d).id ?? null,
            failureReason: state === "failed" ? texto(d["reason"]) : null,
          } : null));
    }
    // La cola agotó sus intentos: con el motivo, que es lo que se enseña.
    case "message.failed":
      return cambiar(hilo, suyo, () => ({ state: "failed", failureReason: texto(d["reason"]) }));

    case "message.reaction": {
      const reacciones = d["reacciones"] as Reaccion[] | undefined;
      return reacciones ? cambiar(hilo, suyo, () => ({ reacciones })) : hilo;
    }
    case "poll.vote": {
      const poll = d["poll"] as Encuesta | undefined;
      return poll?.options ? cambiar(hilo, suyo, () => ({ poll })) : hilo;
    }

    // Una edición, la encuesta cambiada, o el fichero, que llega después que
    // su mensaje porque se descarga aparte.
    case "message.updated": {
      const editedAt = texto(d["editedAt"]);
      const poll = d["poll"] as Encuesta | undefined;
      const media = d["media"] as Medio | undefined;
      const mediaError = texto(d["mediaError"]);
      return cambiar(hilo, suyo, () => ({
        ...(editedAt ? { editedAt } : {}),
        ...(editedAt && texto(d["text"]) !== null ? { body: texto(d["text"]) } : {}),
        ...(poll?.options ? { poll } : {}),
        ...(media ? { media, mediaError: null } : {}),
        ...(mediaError ? { mediaError } : {}),
      }));
    }

    // Se marca donde está, no se quita: quien lee ve que ahí hubo algo.
    case "message.deleted":
      return cambiar(hilo, suyo, (m) => (m.deleted ? null : { deleted: true }));

    case "message.received":
    case "message.sent":
      return (texto(d["chatId"]) ?? claveDe(d).remoteJid) === chat ? conMensaje(hilo, d) : hilo;

    case "call.received": return d["chatId"] === chat ? conLlamada(hilo, d) : hilo;
    default: return hilo;
  }
}

function conMensaje(hilo: Mensaje[], d: Datos): Mensaje[] {
  const key = claveDe(d);
  const suyo = esDe(d);
  /*
   * Ya está: es el eco del que se pintó al enviarlo, o una repetición. Solo se
   * le completa lo que aún no tenía.
   */
  if (hilo.some(suyo)) {
    const poll = d["poll"] as Encuesta | undefined;
    return cambiar(hilo, suyo, (m) => {
      const c: Partial<Mensaje> = {
        ...(m.providerMessageId === null && key.id ? { providerMessageId: key.id } : {}),
        ...(key.fromMe && m.state !== "failed" && avanza(m.state, "sent") ? { state: "sent" } : {}),
        ...(!m.poll && poll ? { poll } : {}),
      };
      return Object.keys(c).length > 0 ? c : null;
    });
  }

  const kind = texto(d["kind"]) ?? "text";
  // No son mensajes: hablan de otro. El motor tampoco los guarda.
  if (kind === "reaction" || kind === "system") return hilo;
  const contacts = kind === "contact" ? d["contacts"] as ContactoCompartido[] | undefined : undefined;
  const nombres = d["mentionNames"] as Record<string, string> | undefined;
  const avatar = texto(d["senderAvatarUrl"]);
  const replyTo = citaDelEvento(hilo, d);
  return enSuSitio(hilo, {
    id: texto(d["messageId"]) ?? key.id ?? crypto.randomUUID(),
    providerMessageId: key.id ?? null,
    clientMessageId: texto(d["clientMessageId"]),
    fromMe: key.fromMe ?? false,
    kind,
    // whatsapp-web.js manda la tarjeta entera como texto: se enseña leída.
    body: contacts ? null : texto(d["text"]),
    state: key.fromMe ? texto(d["state"]) ?? "sent" : "delivered",
    timestamp: new Date(Number(d["timestamp"] ?? Date.now())).toISOString(),
    senderName: texto(d["senderName"]),
    // Quién escribe, para saber dónde empieza cada tanda en un grupo.
    senderAddress: key.fromMe ? null : key.participant ?? key.remoteJid ?? null,
    ...(avatar ? { senderAvatarUrl: avatar } : {}),
    ...(contacts ? { contacts } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(d["poll"] ? { poll: d["poll"] as Encuesta } : {}),
    ...(nombres
      ? { mentions: Object.entries(nombres).map(([token, name]) => ({ token, name })) } : {}),
  });
}

/** Una entrada por llamada: nace al sonar y cambia con cada aviso. */
function conLlamada(hilo: Mensaje[], d: Datos): Mensaje[] {
  const call = d["call"] as Llamada | undefined;
  const id = texto(d["messageId"]);
  if (!call || !id) return hilo;
  if (hilo.some((m) => m.id === id)) return cambiar(hilo, (m) => m.id === id, () => ({ call }));
  return enSuSitio(hilo, {
    id, providerMessageId: null, fromMe: false, kind: "call", body: null, state: "delivered",
    timestamp: new Date(call.startedAt).toISOString(),
    senderAddress: call.from, senderName: texto(d["senderName"]), call,
  });
}

/**
 * Cuánto tiene que ser más antiguo para colocarlo antes que otro.
 *
 * WhatsApp da la hora en segundos enteros y lo enviado desde aquí lleva la del
 * navegador. Comparando a secas, una respuesta inmediata se colaba por delante
 * de lo que respondía.
 */
const MARGEN_MS = 60_000;

/** Lo que estaba pendiente llega tarde y con su hora: va donde le toca, no al final. */
function enSuSitio(hilo: Mensaje[], m: Mensaje): Mensaje[] {
  const suya = Date.parse(m.timestamp);
  let i = hilo.length;
  while (i > 0 && Date.parse(hilo[i - 1]!.timestamp) > suya + MARGEN_MS) i--;
  return [...hilo.slice(0, i), m, ...hilo.slice(i)];
}

/**
 * La cita, con lo que ya está en pantalla: sale completa, con su miniatura. Si
 * el citado no está cargado, con la copia que trae el evento, que es lo que
 * hace WhatsApp.
 */
function citaDelEvento(hilo: Mensaje[], d: Datos): Cita | null {
  const c = d["replyTo"] as { id?: string; kind?: string; text?: string | null } | undefined;
  if (!c?.id) return null;
  const original = hilo.find((m) => m.providerMessageId === c.id);
  return original ? citaDeMensaje(original) : {
    id: c.id, fromMe: false, senderName: null, kind: c.kind ?? "unknown", body: c.text ?? null,
    thumbUrl: null, disponible: false,
  };
}

/** De un mensaje del hilo a la cita que lo representa. */
export function citaDeMensaje(m: Mensaje): Cita {
  return {
    id: m.providerMessageId ?? m.id,
    fromMe: m.fromMe,
    senderName: m.senderName ?? null,
    kind: m.kind,
    /*
     * La cita es texto plano: las menciones van ya con su nombre. El mensaje
     * del hilo trae «@120413787029685» en el texto y a quién es aparte; sin
     * esto la burbuja decía «@Luisin» y su cita, debajo, el número.
     */
    body: m.contacts?.length
      ? nombresDeContactos(m.contacts)
      : m.body && m.mentions?.length
        ? conNombres(m.body, Object.fromEntries(m.mentions.map((x) => [x.token, x.name])))
        : m.body,
    // Solo lo que es imagen se cita con imagen: la URL de un audio en una
    // `<img>` es una imagen rota.
    thumbUrl: m.kind === "image" || m.kind === "sticker" ? m.media?.url ?? null : null,
    fileName: m.media?.fileName ?? null,
    disponible: true,
  };
}

/**
 * Lo que devuelve la API al enviar, puesto en el hilo.
 *
 * El eco puede haber llegado antes que esta respuesta: entonces el mensaje ya
 * está, y de aquí solo se toma lo que el eco no trae.
 */
export function conEnviado(hilo: Mensaje[], enviado: Mensaje): Mensaje[] {
  const mismo = (m: Mensaje): boolean => m.id === enviado.id;
  if (!hilo.some(mismo)) return [...hilo, enviado];
  return cambiar(hilo, mismo, (m) => ({
    clientMessageId: m.clientMessageId ?? enviado.clientMessageId ?? null,
    media: m.media ?? enviado.media ?? null,
    ...(enviado.replyTo ? { replyTo: enviado.replyTo } : {}),
    ...(enviado.mentions ? { mentions: enviado.mentions } : {}),
  }));
}

/**
 * El hilo con los últimos mensajes recién pedidos, tras quedarse sin conexión.
 *
 * Donde los dos dicen algo manda lo pedido, que es lo que hay en la base. Se
 * conserva lo más antiguo que ya estaba cargado y lo que se está mandando y aún
 * no ha llegado allí. Si ha pasado tanto que no se tocan —la página viene llena
 * y empieza después de todo lo que había—, lo viejo se suelta: dejarlo haría
 * creer que entre medias no hubo nada.
 */
export function ponerAlDia(hilo: Mensaje[], pedidos: Mensaje[], limite: number): Mensaje[] {
  if (pedidos.length === 0) return hilo;
  const desde = Date.parse(pedidos[0]!.timestamp);
  const ids = new Set(pedidos.map((m) => m.id));
  const seTocan = pedidos.length < limite || hilo.some((m) => ids.has(m.id));
  const antiguos = seTocan
    ? hilo.filter((m) => !ids.has(m.id) && Date.parse(m.timestamp) < desde) : [];
  const saliendo = hilo.filter((m) => m.fromMe && !ids.has(m.id)
    && Date.parse(m.timestamp) >= desde && (m.state === "queued" || m.state === "enviando"));
  return [...antiguos, ...pedidos, ...saliendo];
}

// ───────────────────────────────────── lo propio, pintado antes de que conteste

/** Las reacciones con la mía cambiada. Vacía, la quita. El evento dirá lo definitivo. */
export function conMiReaccion(reacciones: readonly Reaccion[] = [], emoji: string): Reaccion[] {
  const sin = reacciones
    .map((r) => (r.mia ? { ...r, mia: false, cuantas: r.cuantas - 1 } : r))
    .filter((r) => r.cuantas > 0);
  if (!emoji) return sin;
  return sin.some((r) => r.emoji === emoji)
    ? sin.map((r) => (r.emoji === emoji ? { ...r, mia: true, cuantas: r.cuantas + 1 } : r))
    : [...sin, { emoji, cuantas: 1, mia: true, de: [] }];
}

/** La encuesta con mi voto cambiado por este, entero. Ninguna opción lo retira. */
export function conMiVoto(encuesta: Encuesta, opciones: readonly string[]): Encuesta {
  const votaba = encuesta.options.some((o) => o.mine);
  return {
    ...encuesta,
    totalVotes: encuesta.totalVotes - Number(votaba) + Number(opciones.length > 0),
    options: encuesta.options.map((o) => {
      const mine = opciones.includes(o.name);
      return { ...o, mine, votes: o.votes - Number(o.mine) + Number(mine) };
    }),
  };
}

/** «Tú, Ana y Luis»; con muchos, los primeros y cuántos más. */
export function quienes(mia: boolean, de: readonly { name: string }[], cuantas: number, maximo = 6): string {
  const nombres = [...(mia ? ["Tú"] : []), ...de.map((q) => q.name)];
  const vistos = nombres.slice(0, nombres.length > maximo ? maximo - 1 : maximo);
  // Puede haber más votos que nombres: de los antiguos no siempre se sabe quién.
  const resto = cuantas - vistos.length;
  if (vistos.length === 0) return cuantas === 1 ? "Alguien" : `${cuantas} personas`;
  const partes = resto > 0 ? [...vistos, `${resto} más`] : vistos;
  return partes.length === 1 ? partes[0]! : `${partes.slice(0, -1).join(", ")} y ${partes.at(-1)!}`;
}
