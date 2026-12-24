/**
 * El canal en vivo: UN WebSocket para toda la pestaña.
 *
 * Había uno por componente —la lista, la conversación, el aviso de línea caída
 * y el de llamada— y cada uno pedía su billete y se reconectaba por su lado.
 * Aquí hay uno solo que pide la suma de lo que quiere cada uno, y reparte.
 *
 * Tiene que cumplir dos cosas que un WebSocket a secas no da:
 *
 * - **Saber que está muerto.** Al cerrar la tapa o cambiar de red, el socket
 *   sigue pareciendo abierto minutos u horas: el panel decía «en vivo» y no
 *   llegaba nada. Se comprueba con un latido, y en el acto al volver a la
 *   pestaña o a la red.
 * - **No dejar huecos.** Lo que pasa mientras no se escucha no se vuelve a
 *   mandar. Cada vez que se empieza a escuchar algo —al conectar, o al abrir
 *   otra línea con el socket ya puesto— se avisa con `AL_DIA`, y cada pantalla
 *   pide lo suyo otra vez.
 *
 * Sin React ni navegador dentro: lo de fuera entra por el constructor.
 */

/** Lo que quiere alguien: unos eventos, de unas líneas. Vacío = todas. */
export interface Filtro {
  readonly events: readonly string[];
  readonly lines: readonly string[];
}

export type Oyente = (evento: string, data: Record<string, unknown>, lineId: string) => void | Promise<void>;

/**
 * No viene del servidor: lo pone el canal cuando ya se está escuchando. Lo que
 * pasara antes no ha llegado. `primera` en `data` dice si se acaba de empezar,
 * y entonces faltan como mucho unos instantes, o si se había caído.
 */
export const AL_DIA = "canal.al-dia";

/** Lo mínimo de un `WebSocket`. */
export interface Socket {
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(texto: string): void;
  close(): void;
}

export interface CanalDeps {
  /** Pide un billete y devuelve la URL del socket con él puesto. */
  readonly pedirUrl: () => Promise<string>;
  readonly abrir: (url: string) => Socket;
  readonly ahora?: () => number;
}

/** Cada cuánto se comprueba que el servidor sigue ahí, si no ha dicho nada. */
const LATIDO_MS = 25_000;
/** Lo que se espera su respuesta antes de darlo por muerto. */
const RESPUESTA_MS = 8_000;
const ESPERA_MIN_MS = 1_000;
const ESPERA_MAX_MS = 30_000;
/** Entre pantalla y pantalla nadie escucha un instante: no se cierra por eso. */
const GRACIA_MS = 5_000;
/** Lo último que ha llegado, para quien empieza a escuchar tarde. */
const RECIENTES_MS = 15_000;
const RECIENTES_MAX = 300;

const pasa = (f: Filtro, evento: string, lineId: string): boolean =>
  (f.lines.length === 0 || f.lines.includes(lineId))
  && f.events.some((p) => p === evento || (p.endsWith(".*") && evento.startsWith(p.slice(0, -1))));

export class Canal {
  readonly #deps: CanalDeps;
  readonly #ahora: () => number;
  /** `alDia`: ya se le ha avisado de que se escucha lo suyo. */
  readonly #oyentes = new Map<symbol, { filtro: Filtro; oyente: Oyente; alDia: boolean }>();
  readonly #alCambiar = new Set<() => void>();
  readonly #recientes: { evento: string; data: Record<string, unknown>; lineId: string; en: number }[] = [];

  #socket: Socket | null = null;
  /** Pidiendo el billete: aún no hay socket, y no hay que empezar otro. */
  #abriendo = false;
  #conectado = false;
  #yaConecto = false;
  /** Sube con cada intento: lo que llegue de uno anterior ya no vale. */
  #intento = 0;
  #espera = ESPERA_MIN_MS;
  #pedido = "";
  /** El servidor ya filtra por `#pedido`: desde entonces no falta nada de ello. */
  #confirmado = false;
  #ultimaSenal = 0;
  #reintento: ReturnType<typeof setTimeout> | null = null;
  #latido: ReturnType<typeof setInterval> | null = null;
  #plazo: ReturnType<typeof setTimeout> | null = null;
  #despedida: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: CanalDeps) {
    this.#deps = deps;
    this.#ahora = deps.ahora ?? Date.now;
  }

  get conectado(): boolean { return this.#conectado; }

  /** Avisa cuando `conectado` cambia. Para `useSyncExternalStore`. */
  alCambiar = (f: () => void): (() => void) => {
    this.#alCambiar.add(f);
    return () => { this.#alCambiar.delete(f); };
  };

  /**
   * Escucha unos eventos. Devuelve cómo dejar de hacerlo.
   *
   * Con `recientes`, recibe además lo de los últimos segundos. Es para una
   * conversación que se acaba de abrir: lo que llegó entre que el servidor leyó
   * sus mensajes y que la pantalla se puso a escuchar no estaba en ningún lado.
   * Solo vale si aplicar dos veces lo mismo da lo mismo.
   */
  escuchar(filtro: Filtro, oyente: Oyente, { recientes = false } = {}): () => void {
    const id = Symbol();
    const nuevo = { filtro, oyente, alDia: false };
    this.#oyentes.set(id, nuevo);
    if (this.#despedida) clearTimeout(this.#despedida);
    this.#despedida = null;

    if (recientes) {
      const desde = this.#ahora() - RECIENTES_MS;
      for (const r of [...this.#recientes]) {
        if (r.en >= desde && pasa(filtro, r.evento, r.lineId)) void oyente(r.evento, r.data, r.lineId);
      }
    }
    if (this.#socket || this.#abriendo || this.#reintento) this.#suscribir();
    else void this.#abrir();
    // Ya se estaba escuchando lo mismo para otro: no le falta nada.
    if (this.#confirmado) nuevo.alDia = true;

    return () => {
      if (!this.#oyentes.delete(id)) return;
      if (this.#oyentes.size > 0) { this.#suscribir(); return; }
      this.#despedida = setTimeout(() => { this.cerrar(); }, GRACIA_MS);
    };
  }

  /**
   * Ha vuelto la red, o la pestaña: se comprueba ya, sin esperar al latido. Un
   * portátil que despierta cree que sigue conectado.
   */
  despertar(): void {
    if (this.#oyentes.size === 0) return;
    if (this.#conectado) { this.#comprobar(); return; }
    if (!this.#reintento) return;
    this.#espera = ESPERA_MIN_MS;
    void this.#abrir();
  }

  cerrar(): void {
    this.#soltar();
    this.#poner(false);
  }

  // ─────────────────────────────────────────────────────────────── por dentro

  #poner(conectado: boolean): void {
    if (this.#conectado === conectado) return;
    this.#conectado = conectado;
    for (const f of this.#alCambiar) f();
  }

  /** Suelta el socket y todo lo programado. Lo que diga después no se oye. */
  #soltar(): void {
    this.#intento++;
    for (const t of [this.#reintento, this.#plazo, this.#despedida]) if (t) clearTimeout(t);
    if (this.#latido) clearInterval(this.#latido);
    this.#reintento = this.#plazo = this.#despedida = this.#latido = null;
    const ws = this.#socket;
    this.#socket = null;
    this.#abriendo = this.#confirmado = false;
    this.#pedido = "";
    try { ws?.close(); } catch { /* ya estaba cerrado */ }
  }

  async #abrir(): Promise<void> {
    this.#soltar();
    const intento = this.#intento;
    this.#abriendo = true;
    let url: string;
    try {
      url = await this.#deps.pedirUrl();
    } catch {
      if (intento === this.#intento) this.#caido();
      return;
    }
    if (intento !== this.#intento) return;
    this.#abriendo = false;

    const ws = this.#deps.abrir(url);
    this.#socket = ws;
    const mio = (f: () => void) => () => { if (intento === this.#intento) f(); };
    ws.onopen = mio(() => { this.#suscribir(); });
    ws.onclose = mio(() => { this.#caido(); });
    ws.onerror = mio(() => { this.#caido(); });
    ws.onmessage = (e) => { if (intento === this.#intento) this.#recibir(String(e.data)); };
  }

  #caido(): void {
    this.#soltar();
    this.#poner(false);
    if (this.#oyentes.size === 0) return;
    /*
     * Espera creciente y con algo de azar: al reiniciar el servidor, todas las
     * pestañas se caen a la vez, y sin azar volverían todas en el mismo segundo.
     */
    const espera = this.#espera * (0.8 + Math.random() * 0.4);
    this.#espera = Math.min(this.#espera * 2, ESPERA_MAX_MS);
    this.#reintento = setTimeout(() => { void this.#abrir(); }, espera);
  }

  /** Pide la suma de lo que quieren todos, si ha cambiado. */
  #suscribir(): void {
    if (!this.#socket) return;
    const filtros = [...new Set([...this.#oyentes.values()].map(({ filtro: f }) =>
      JSON.stringify({ events: [...f.events].sort(), lines: [...f.lines].sort() })))].sort();
    const pedido = `{"type":"subscribe","filters":[${filtros.join(",")}]}`;
    if (pedido === this.#pedido) return;
    try {
      this.#socket.send(pedido);
      this.#pedido = pedido;
      this.#confirmado = false;
    } catch { /* aún no ha abierto: se manda al abrir */ }
  }

  /** Avisa de que ya se escucha a quien aún no lo sepa. */
  #avisar(primera: boolean): void {
    for (const o of [...this.#oyentes.values()]) {
      if (o.alDia) continue;
      o.alDia = true;
      void o.oyente(AL_DIA, { primera }, "");
    }
  }

  #recibir(texto: string): void {
    this.#ultimaSenal = this.#ahora();
    if (this.#plazo) clearTimeout(this.#plazo);
    this.#plazo = null;

    const m = JSON.parse(texto) as {
      type: string; event?: string; lineId?: string; data?: Record<string, unknown>; filters?: unknown;
    };
    if (m.type === "ready") {
      const primera = !this.#yaConecto;
      this.#yaConecto = true;
      this.#espera = ESPERA_MIN_MS;
      this.#latido = setInterval(() => {
        if (this.#ahora() - this.#ultimaSenal >= LATIDO_MS) this.#comprobar();
      }, LATIDO_MS);
      this.#poner(true);
      for (const o of this.#oyentes.values()) o.alDia = false;
      this.#avisar(primera);
      return;
    }
    if (m.type === "subscribed") {
      // La de un pedido que ya se cambió no dice nada del último.
      if (`{"type":"subscribe","filters":${JSON.stringify(m.filters)}}` !== this.#pedido) return;
      this.#confirmado = true;
      // Antes de «ready» aún no escucha a nadie: el aviso irá con él.
      if (this.#conectado) this.#avisar(true);
      return;
    }
    if (m.type !== "event" || !m.event) return;
    const llegado = { evento: m.event, data: m.data ?? {}, lineId: m.lineId ?? "", en: this.#ahora() };
    this.#recientes.push(llegado);
    if (this.#recientes.length > RECIENTES_MAX) this.#recientes.shift();
    for (const { filtro, oyente } of [...this.#oyentes.values()]) {
      if (pasa(filtro, llegado.evento, llegado.lineId)) void oyente(llegado.evento, llegado.data, llegado.lineId);
    }
  }

  /** Pregunta si sigue ahí. Cualquier cosa que diga vale de respuesta. */
  #comprobar(): void {
    if (this.#plazo) return;
    this.#plazo = setTimeout(() => { this.#caido(); }, RESPUESTA_MS);
    try { this.#socket?.send('{"type":"ping"}'); } catch { this.#caido(); }
  }
}
