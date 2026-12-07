/**
 * La puesta al día de lo pendiente al conectar.
 *
 * Al abrir el socket, WhatsApp avisa de cuánto tiene guardado para este
 * dispositivo (`<ib><offline_preview/>`) y lo entrega por lotes, a petición:
 * `<ib><offline_batch count="100"/>`. Cuando ya no queda nada, manda
 * `<ib><offline/>`, y SOLO ENTONCES vuelve a entregar en vivo.
 *
 * Baileys pide UN lote y no vuelve a pedir
 * (https://github.com/WhiskeySockets/Baileys/issues/2954). Con más de cien
 * cosas pendientes —mensajes, acuses, avisos, estados—, el servidor manda el
 * primer lote y se guarda el resto, INCLUIDO lo que llega en vivo: la línea
 * sale «conectada», puede enviar y no recibe nada. Cada reconexión traía un
 * lote más. Es lo que pasó desde el 1 de diciembre de 2026, cuando WhatsApp
 * empezó a mandar los estados de los contactos como `<status>`: en pocas horas
 * había cientos pendientes y la línea dejó de recibir durante días.
 *
 * Aquí se sigue pidiendo lote tras lote hasta que llega `<ib><offline/>`.
 *
 * Además dice si el socket está todavía poniéndose al día. Lo que llega en
 * esa fase viene marcado `offline` y Baileys lo entrega como `append`, no
 * como `notify`: hay que saberlo para no confundirlo con relleno de historial.
 */

/** Lo poco del socket de Baileys que hace falta. */
export interface SocketConPendientes {
  readonly ws: {
    on(evento: string, oyente: (...a: unknown[]) => void): unknown;
    off?(evento: string, oyente: (...a: unknown[]) => void): unknown;
  };
  sendNode(nodo: { tag: string; attrs: Record<string, string>; content?: unknown }): Promise<void>;
}

export interface Pendientes {
  /** Si el socket sigue recibiendo lo que se guardó mientras no estaba. */
  recuperando(): boolean;
  /** Deja de pedir. Para cuando el socket se cierra o se reemplaza. */
  parar(): void;
}

export interface OpcionesPendientes {
  /** Cada cuánto se pide otro lote mientras no llega el final. */
  readonly intervaloMs?: number;
  /**
   * Hasta cuándo se insiste. Pasado esto se da la puesta al día por
   * terminada: lo que llegue después no se trata como pendiente.
   */
  readonly maximoMs?: number;
  readonly tamanoLote?: number;
  readonly avisar?: (detalle: Record<string, unknown>, msg: string) => void;
}

export function seguirPidiendoPendientes(
  socket: SocketConPendientes,
  opts: OpcionesPendientes = {},
): Pendientes {
  const intervaloMs = opts.intervaloMs ?? 5_000;
  const maximoMs = opts.maximoMs ?? 15 * 60_000;
  const lote = String(opts.tamanoLote ?? 100);
  const inicio = Date.now();

  let terminado = false;
  let temporizador: ReturnType<typeof setInterval> | null = null;
  let pedidos = 0;

  const parar = () => {
    terminado = true;
    if (temporizador) clearInterval(temporizador);
    temporizador = null;
    socket.ws.off?.("CB:ib,,offline_preview", alAvisar);
    socket.ws.off?.("CB:ib,,offline", alTerminar);
  };

  const pedir = () => {
    if (terminado) return;
    if (Date.now() - inicio > maximoMs) {
      opts.avisar?.({ pedidos }, "la puesta al día no terminó a tiempo; se deja de pedir");
      parar();
      return;
    }
    pedidos++;
    socket.sendNode({ tag: "ib", attrs: {}, content: [{ tag: "offline_batch", attrs: { count: lote } }] })
      // Un socket que ya se cerró no puede pedir nada más.
      .catch(() => parar());
  };

  // Baileys pide el primer lote al recibir el aviso; desde ahí se sigue.
  function alAvisar() {
    if (terminado || temporizador) return;
    temporizador = setInterval(pedir, intervaloMs);
    temporizador.unref?.();
  }

  function alTerminar() {
    if (pedidos > 0) opts.avisar?.({ pedidos }, "puesta al día completa tras pedir más lotes");
    parar();
  }

  socket.ws.on("CB:ib,,offline_preview", alAvisar);
  socket.ws.on("CB:ib,,offline", alTerminar);

  return {
    recuperando: () => !terminado && Date.now() - inicio <= maximoMs,
    parar,
  };
}
