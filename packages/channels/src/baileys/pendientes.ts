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
 * Además apunta QUÉ mensajes eran pendientes. Vienen marcados `offline` y
 * Baileys los entrega como `append`, no como `notify`: hay que saberlo para no
 * confundirlos con relleno de historial. Se mira la marca de cada uno y no si
 * la puesta al día sigue: `<ib><offline/>` dice que ya está todo ENTREGADO, y
 * Baileys tarda en descifrarlo. Con veinte mil cosas de catorce días sin
 * conexión tardaba más de una hora, y lo recibido que se descifraba después del
 * aviso se tiraba.
 */

import { MapaAcotado } from "@omni/shared";

/** Lo poco del socket de Baileys que hace falta. */
export interface SocketConPendientes {
  readonly ws: {
    on(evento: string, oyente: (...a: unknown[]) => void): unknown;
    off?(evento: string, oyente: (...a: unknown[]) => void): unknown;
  };
  sendNode(nodo: { tag: string; attrs: Record<string, string>; content?: unknown }): Promise<void>;
}

export interface Pendientes {
  /** Si ese mensaje lo guardó WhatsApp mientras no estábamos. */
  loEra(id: string | null | undefined): boolean;
  /** Deja de pedir. Para cuando el socket se cierra o se reemplaza. */
  parar(): void;
}

export interface OpcionesPendientes {
  /** Cada cuánto se pide otro lote mientras no llega el final. */
  readonly intervaloMs?: number;
  /** Cuánto se insiste sin que llegue nada nuevo antes de dejar de pedir. */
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
  /** De más: tras un mes sin conexión son decenas de miles. */
  const entregados = new MapaAcotado<string, true>(200_000);

  /** Lo último que llegó de lo pendiente. Mientras llegue, se sigue pidiendo. */
  let ultimo = Date.now();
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
    if (Date.now() - ultimo > maximoMs) {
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

  function alEntregar(nodo: unknown) {
    const { id, offline } = (nodo as { attrs?: { id?: string; offline?: string } } | undefined)?.attrs ?? {};
    if (!id || offline === undefined) return;
    ultimo = Date.now();
    entregados.set(id, true);
  }

  function alTerminar() {
    if (pedidos > 0) opts.avisar?.({ pedidos }, "puesta al día completa tras pedir más lotes");
    parar();
  }

  socket.ws.on("CB:ib,,offline_preview", alAvisar);
  socket.ws.on("CB:ib,,offline", alTerminar);
  // Este no se deja de oír al terminar: vive lo que el socket.
  socket.ws.on("CB:message", alEntregar);

  return { loEra: (id) => Boolean(id) && entregados.has(id!), parar };
}
