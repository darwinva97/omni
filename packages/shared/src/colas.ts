/**
 * Muchas colas en serie, una por clave, con un tope de claves a la vez.
 *
 * Lo que pasa en UNA conversación tiene que ingerirse en orden: el voto detrás
 * de su encuesta, la edición detrás del mensaje, el «leído» detrás del
 * «entregado». Se lanzaba todo a la vez y ganaba quien antes terminara. Una sola
 * cola para la línea entera lo ordena, pero hace esperar a todos por un chat;
 * con una por conversación, cada una va a su ritmo.
 *
 * El tope protege la base: al ponerse al día llegan miles de mensajes de
 * cientos de conversaciones, y sin él serían cientos de consultas a la vez
 * sobre un pool de diez conexiones.
 */
export class ColasPorClave {
  readonly #colas = new Map<string, (() => Promise<void>)[]>();
  readonly #maximo: number;
  /** Claves con trabajo que esperan sitio, por orden de llegada. */
  readonly #enEspera: string[] = [];
  #activas = 0;
  #alVaciar: (() => void)[] = [];

  constructor(maximo = 4) {
    this.#maximo = Math.max(1, maximo);
  }

  /** Nunca rechaza: una tarea que falla no atasca a las siguientes de su clave. */
  encolar(clave: string, tarea: () => Promise<void>): void {
    const cola = this.#colas.get(clave);
    if (cola) { cola.push(tarea); return; }
    this.#colas.set(clave, [tarea]);
    this.#enEspera.push(clave);
    this.#repartir();
  }

  #repartir(): void {
    while (this.#activas < this.#maximo && this.#enEspera.length > 0) {
      this.#activas++;
      void this.#atender(this.#enEspera.shift()!);
    }
  }

  /** Una tarea de la clave, y si le quedan más, al final de la espera: así ninguna acapara. */
  async #atender(clave: string): Promise<void> {
    const cola = this.#colas.get(clave)!;
    try {
      await cola[0]!();
    } catch { /* aislada: el error lo cuenta quien la encoló */ }
    cola.shift();
    if (cola.length > 0) this.#enEspera.push(clave);
    else this.#colas.delete(clave);
    this.#activas--;
    this.#repartir();
    if (this.#colas.size === 0) for (const r of this.#alVaciar.splice(0)) r();
  }

  /** Se resuelve cuando no queda nada pendiente. */
  vacia(): Promise<void> {
    if (this.#colas.size === 0) return Promise.resolve();
    return new Promise((r) => { this.#alVaciar.push(r); });
  }
}

/** Un `Map` que olvida lo más viejo al pasar de un tamaño. */
export class MapaAcotado<K, V> extends Map<K, V> {
  readonly #maximo: number;
  constructor(maximo: number) {
    super();
    this.#maximo = maximo;
  }
  override set(clave: K, valor: V): this {
    // Volver a ponerla la rejuvenece: lo que se usa no es lo que se olvida.
    super.delete(clave);
    super.set(clave, valor);
    if (this.size > this.#maximo) super.delete(this.keys().next().value as K);
    return this;
  }
}

/**
 * Recuerda durante un rato algo que cuesta calcular.
 *
 * Guarda la PROMESA y no el resultado: si diez mensajes preguntan a la vez por
 * lo mismo, se calcula una vez y los diez esperan a esa. Un fallo no se
 * recuerda.
 */
export class Memoria<V> {
  readonly #datos: MapaAcotado<string, { valor: Promise<V>; hasta: number }>;
  readonly #vidaMs: number;
  readonly #ahora: () => number;

  constructor(opts: { maximo: number; vidaMs: number; ahora?: () => number }) {
    this.#datos = new MapaAcotado(opts.maximo);
    this.#vidaMs = opts.vidaMs;
    this.#ahora = opts.ahora ?? Date.now;
  }

  de(clave: string, calcular: () => Promise<V>): Promise<V> {
    const visto = this.#datos.get(clave);
    if (visto && visto.hasta > this.#ahora()) return visto.valor;
    const valor = calcular();
    this.#datos.set(clave, { valor, hasta: this.#ahora() + this.#vidaMs });
    valor.catch(() => { if (this.#datos.get(clave)?.valor === valor) this.#datos.delete(clave); });
    return valor;
  }

  olvidar(clave: string): void { this.#datos.delete(clave); }
  olvidarTodo(): void { this.#datos.clear(); }
}
