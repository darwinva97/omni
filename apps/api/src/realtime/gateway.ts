import { matchesAny, type EventEnvelope } from "@omni/shared";
import type { Bus } from "@omni/platform";
import type { TicketPayload } from "./tickets.js";

/**
 * Filtro de lo que una conexión puede ver.
 *
 * El WebSocket autentica FUERA del guard REST, así que aplica sus propias
 * reglas: heredarlas "por estar dentro" dejaría a una credencial acotada
 * viendo por aquí lo que no ve por HTTP. Es el mismo principio que en el
 * montaje MCP.
 */
export function visibleFor(t: TicketPayload, e: EventEnvelope): boolean {
  if (e.orgId !== t.orgId) return false;
  const limitada = t.lineScoped ?? t.allowedLines.length > 0;
  if (limitada && !t.allowedLines.includes(e.lineId)) return false;
  // En una línea suya, ni el QR ni el límite por chats cuentan: es entera.
  const entera = t.fullLines?.includes(e.lineId) ?? false;
  // El QR de enlace no sale hacia quien no puede enlazar: quien lo escanea se queda la línea.
  if (t.sinEnlace && !entera && e.event === "session.qr") return false;

  if (t.allowedChats.length > 0 && !entera) {
    // Las notas internas son lo que el equipo dice DEL cliente: una clave
    // acotada a chats no las lee por HTTP, y por aquí tampoco.
    if (e.event.startsWith("note.")) return false;
    const chats = chatsDe(e);
    // Un evento sin chat identificable —el estado de la sesión, por ejemplo— NO
    // se entrega a una credencial acotada a chats: en la duda, no se enseña.
    if (chats.length === 0) return false;
    if (!chats.some((c) => t.allowedChats.includes(c))) return false;
  }
  return true;
}

/**
 * Las direcciones que nombran el chat de un evento.
 *
 * Puede haber dos de la MISMA persona: `remoteJid`, por donde escribió, y
 * `chatId`, la conversación donde el motor lo guardó —su teléfono o su LID—.
 * El evento de una conversación de atención solo trae `chatId`. Basta con que
 * una esté al alcance de la credencial: las dos son la misma conversación.
 */
function chatsDe(e: EventEnvelope): string[] {
  const d = (e.data ?? {}) as Record<string, unknown>;
  const key = (d["key"] ?? {}) as Record<string, unknown>;
  const principal = key["remoteJid"] ?? d["chat"] ?? d["group"] ?? d["address"];
  return [d["chatId"], principal]
    .filter((c): c is string => typeof c === "string" && c.length > 0);
}

export interface Filtro {
  /** Patrones de evento. Vacío = todos, igual que en los webhooks. */
  readonly events: readonly string[];
  /** Líneas concretas. Vacío = todas las que la credencial alcance. */
  readonly lines: readonly string[];
}

/**
 * Lo que quiere una conexión: basta con que pase UNO de sus filtros.
 *
 * Son varios porque una pantalla quiere cosas distintas de sitios distintos: los
 * mensajes de la línea que mira y las caídas de todas. Con un filtro solo hacía
 * falta un socket por cada cosa, o recibirlo todo.
 */
export type Suscripcion = readonly Filtro[];

export const SUSCRIPCION_TODO: Suscripcion = [{ events: [], lines: [] }];

/**
 * Tema del bus por el que se avisa de que el acceso de una persona cambió: se
 * le acotó, cambió de rol o se la quitó del equipo.
 *
 * El billete fija el alcance al ABRIR el socket, así que sin este aviso una
 * persona a la que acabas de quitarle un chat seguiría recibiendo sus mensajes
 * por el socket que ya tenía abierto. Va por el bus y no por memoria porque la
 * API puede correr en varias réplicas y el socket puede estar en otra.
 */
export const temaDeAcceso = (orgId: string): string => `acceso:${orgId}`;

export interface CambioDeAcceso {
  readonly userId: string;
}

export function pasaSuscripcion(s: Suscripcion, e: EventEnvelope): boolean {
  return s.some((f) => (f.lines.length === 0 || f.lines.includes(e.lineId)) && matchesAny(e.event, f.events));
}

/** Lo que el reparto necesita de un socket. */
export interface Canal {
  enviar(texto: string): void;
  cerrar?(codigo: number, motivo: string): void;
  /** Un latido del protocolo. Quien conteste llama a `vivo`. */
  latir?(): void;
  /** Bytes que el socket tiene en cola sin haber salido. */
  porSalir?(): number;
}

/** El acceso de esa persona cambió: que vuelva a entrar con un billete nuevo. */
export const CIERRE_ACCESO = 4001;
/** Iba tan retrasada que ya no se le puede poner al día: que vuelva a empezar. */
export const CIERRE_LENTA = 4008;

/**
 * Cuánto puede tener en cola una conexión antes de cerrarla.
 *
 * Lo que no sale se queda en la memoria de ESTE proceso. Un portátil dormido
 * con la conexión a medio morir acumulaba todo lo que pasara en la
 * organización. Al reconectar, el panel pide lo que se perdió.
 */
const MAX_POR_SALIR = 4 * 1024 * 1024;

/** Cada cuánto se comprueba que hay alguien al otro lado. */
const LATIDO_MS = 30_000;

interface Conexion {
  readonly ticket: TicketPayload;
  readonly canal: Canal;
  suscripcion: Suscripcion;
  viva: boolean;
}

/**
 * Reparte los eventos del bus a las conexiones abiertas.
 *
 * Se suscribe UNA vez al bus por organización, no una por conexión: con
 * doscientas pestañas abiertas, doscientas suscripciones a Postgres serían
 * doscientas conexiones a la base.
 */
export class RealtimeGateway {
  readonly #bus: Bus;
  readonly #conexiones = new Map<string, Conexion>();
  /** La suscripción es una promesa: dos conexiones a la vez comparten la misma. */
  readonly #porOrg = new Map<string, { n: number; off: Promise<() => Promise<void>> }>();
  readonly #latido: NodeJS.Timeout;

  constructor(bus: Bus, { latidoMs = LATIDO_MS }: { latidoMs?: number } = {}) {
    this.#bus = bus;
    this.#latido = setInterval(() => { this.#latir(); }, latidoMs);
    this.#latido.unref();
  }

  get conexionesAbiertas(): number {
    return this.#conexiones.size;
  }

  async añadir(id: string, ticket: TicketPayload, canal: Canal): Promise<void> {
    this.#conexiones.set(id, { ticket, canal, suscripcion: SUSCRIPCION_TODO, viva: true });
    const { orgId } = ticket;
    const existente = this.#porOrg.get(orgId);
    if (existente) {
      existente.n++;
      await existente.off;
      return;
    }
    const off = Promise.all([
      this.#bus.subscribe<EventEnvelope>(`org:${orgId}`, (e) => { this.#repartir(e); }),
      this.#bus.subscribe<CambioDeAcceso>(temaDeAcceso(orgId), (c) => { this.#expulsar(orgId, c.userId); }),
    ]).then((bajas) => async () => { await Promise.all(bajas.map((baja) => baja())); });
    this.#porOrg.set(orgId, { n: 1, off });
    await off;
  }

  /**
   * Cierra los sockets de una persona. NO se le deja de mandar en silencio: se
   * cierra, para que el panel vuelva a pedir billete y reciba, con él, el
   * alcance de ahora —o un 401 si ya no está en el equipo—.
   */
  #expulsar(orgId: string, userId: string): void {
    for (const [id, { ticket }] of this.#conexiones) {
      if (ticket.orgId === orgId && ticket.userId === userId) this.#echar(id, CIERRE_ACCESO, "acceso cambiado");
    }
  }

  #echar(id: string, codigo: number, motivo: string): void {
    const canal = this.#conexiones.get(id)?.canal;
    // Primero fuera de la lista: lo que importa es que no reciba más.
    void this.quitar(id);
    try {
      canal?.cerrar?.(codigo, motivo);
    } catch { /* ya estaba cerrado */ }
  }

  async quitar(id: string): Promise<void> {
    const conexion = this.#conexiones.get(id);
    if (!conexion) return;
    this.#conexiones.delete(id);

    const { orgId } = conexion.ticket;
    const org = this.#porOrg.get(orgId);
    if (!org || --org.n > 0) return;
    this.#porOrg.delete(orgId);
    await org.off.then((off) => off()).catch(() => {});
  }

  suscribir(id: string, suscripcion: Suscripcion): void {
    const conexion = this.#conexiones.get(id);
    if (conexion) conexion.suscripcion = suscripcion;
  }

  /** Ha dado señales de vida: un latido contestado o un mensaje. */
  vivo(id: string): void {
    const conexion = this.#conexiones.get(id);
    if (conexion) conexion.viva = true;
  }

  /**
   * Un socket cuyo otro lado desapareció sin despedirse —una tapa que se
   * cierra, un cambio de red— sigue pareciendo abierto durante horas. Quien no
   * contesta a un latido antes del siguiente se da por ido.
   */
  #latir(): void {
    for (const [id, conexion] of this.#conexiones) {
      if (!conexion.canal.latir) continue;
      if (!conexion.viva) { this.#echar(id, CIERRE_LENTA, "sin respuesta"); continue; }
      conexion.viva = false;
      try { conexion.canal.latir(); } catch { this.#echar(id, CIERRE_LENTA, "sin respuesta"); }
    }
  }

  #repartir(e: EventEnvelope): void {
    // Se convierte a texto UNA vez, y solo si alguien lo quiere: casi todo lo
    // que pasa es de chats que nadie está mirando.
    let texto: string | null = null;
    for (const [id, { ticket, suscripcion, canal }] of this.#conexiones) {
      if (!pasaSuscripcion(suscripcion, e) || !visibleFor(ticket, e)) continue;
      if ((canal.porSalir?.() ?? 0) > MAX_POR_SALIR) {
        this.#echar(id, CIERRE_LENTA, "demasiado retraso");
        continue;
      }
      texto ??= JSON.stringify({ type: "event", event: e.event, lineId: e.lineId, timestamp: e.timestamp, data: e.data });
      try {
        canal.enviar(texto);
      } catch {
        // Una conexión rota no puede impedir que el resto reciba.
      }
    }
  }

  async cerrar(): Promise<void> {
    clearInterval(this.#latido);
    const orgs = [...this.#porOrg.values()];
    this.#porOrg.clear();
    this.#conexiones.clear();
    await Promise.all(orgs.map((org) => org.off.then((off) => off()).catch(() => {})));
  }
}

/**
 * Mensajes que el cliente puede mandar por el socket.
 *
 * Deliberadamente pocos: el WebSocket es para RECIBIR. Enviar mensajes va por
 * HTTP, donde hay idempotencia, reintentos y códigos de error — cosas que un
 * socket no da gratis.
 */
export type MensajeCliente =
  | { type: "subscribe"; filters: Suscripcion }
  | { type: "ping" };

const textos = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 200) : [];
const filtroDe = (v: unknown): Filtro => {
  const { events, lines } = (v ?? {}) as { events?: unknown; lines?: unknown };
  return { events: textos(events), lines: textos(lines) };
};

/**
 * Lee lo que manda el cliente, o `null` si no se entiende.
 *
 * Una suscripción va con `filters`, varios, o con `events` y `lines` sueltos,
 * que es uno.
 */
export function parseMensajeCliente(crudo: string): MensajeCliente | null {
  let m: { type?: unknown; filters?: unknown } | null;
  try {
    m = JSON.parse(crudo) as typeof m;
  } catch {
    return null;
  }
  if (m?.type === "ping") return { type: "ping" };
  if (m?.type !== "subscribe") return null;
  return {
    type: "subscribe",
    filters: Array.isArray(m.filters) ? m.filters.slice(0, 20).map(filtroDe) : [filtroDe(m)],
  };
}
