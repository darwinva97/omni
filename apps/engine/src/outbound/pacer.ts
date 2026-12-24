/**
 * Marcapasos de envío por línea.
 *
 * Es la defensa concreta contra el baneo. WhatsApp no castiga tanto el volumen
 * total como la RÁFAGA: mil mensajes repartidos en un día son normales, los
 * mismos mil en un minuto son una señal inequívoca de automatización.
 *
 * Pero una PERSONA escribe a ráfagas: manda tres frases seguidas y luego
 * espera. Con el mismo hueco fijo para todos, a quien contestaba desde el panel
 * le salía el segundo mensaje cinco segundos después de darle a enviar. Por eso
 * se admite un margen: unos pocos salen al momento y, gastado, se vuelve al
 * ritmo de siempre. A la larga el ritmo de la línea es el mismo. Lo que manda
 * un programa no tiene margen.
 *
 * Funciona porque la cola ya garantiza que los envíos de una línea van en serie
 * por partición. Y vive en memoria porque una línea la lleva un solo proceso:
 * apuntarlo en la base era una escritura más por mensaje.
 */
export class SendPacer {
  /** De cada línea, cuándo le tocaría salir al siguiente si no hubiera margen. */
  readonly #siguiente = new Map<string, number>();
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(opts: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
    this.#now = opts.now ?? (() => Date.now());
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * Espera lo necesario para no superar `ratePerMinute` en esta línea.
   * `margen` es cuántos pueden salir seguidos; uno, si no se dice.
   */
  async pace(lineId: string, ratePerMinute: number, margen = 1): Promise<number> {
    if (ratePerMinute <= 0) return 0;
    const intervalo = Math.ceil(60_000 / ratePerMinute);
    const ahora = this.#now();
    const toca = Math.max(ahora, this.#siguiente.get(lineId) ?? 0);
    const espera = Math.max(0, toca - (margen - 1) * intervalo - ahora);
    this.#siguiente.set(lineId, toca + intervalo);
    if (espera > 0) await this.#sleep(espera);
    return espera;
  }
}
