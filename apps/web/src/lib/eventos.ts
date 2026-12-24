"use client";

import { useCallback, useSyncExternalStore } from "react";
import { Canal, type Oyente, type Socket } from "./canal";

export { AL_DIA, type Oyente } from "./canal";

/**
 * Los eventos en vivo, para los componentes. Ver `canal.ts`: hay un solo
 * WebSocket por pestaña, y esto es la forma de engancharse a él.
 *
 * El billete se pide por el intermediario, con la cookie de sesión; el socket
 * se abre DIRECTAMENTE contra la API, porque un manejador de ruta HTTP no
 * puede reenviar una conexión WebSocket. La credencial que va en esa URL es el
 * billete: dura un minuto y sirve una vez.
 */

/*
 * `poll.*`: los votos. Sin él, una encuesta abierta no se movía hasta recargar.
 * `presence.*`: quién escribe o graba.
 * `conversation.*`: quién lleva cada chat y si está resuelto.
 * `note.*`: la nota interna que deja un compañero en el chat abierto.
 * `call.*`: una llamada que suena, y en qué queda, para el hilo y el aviso.
 * `history.synced`: han entrado mensajes viejos que faltaban.
 *
 * Los de mensaje van uno a uno para dejar fuera `message.upsert`, que repite lo
 * que ya dicen `received` y `sent`.
 */
const DE_UNA_LINEA = [
  "message.received", "message.sent", "message.updated", "message.deleted",
  "message.receipt", "message.reaction", "message.failed",
  "poll.*", "chat.*", "session.*", "presence.*", "conversation.*", "note.*", "call.*", "history.synced",
] as const;

let compartido: Canal | null = null;

/** El de la pestaña. Se crea al usarlo: en el servidor no hay socket que abrir. */
function canal(): Canal {
  if (compartido) return compartido;
  const nuevo = new Canal({
    pedirUrl: async () => {
      const r = await fetch("/api/omni/v1/realtime/ticket", { method: "POST" });
      if (!r.ok) throw new Error("sin billete");
      return ((await r.json()) as { data: { url: string } }).data.url;
    },
    abrir: (url) => new WebSocket(url) as Socket,
  });
  window.addEventListener("online", () => { nuevo.despertar(); });
  window.addEventListener("pageshow", () => { nuevo.despertar(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") nuevo.despertar();
  });
  compartido = nuevo;
  return nuevo;
}

const sinCanal = (): (() => void) => () => {};

/**
 * `lineId` nulo = TODAS las líneas que alcance la sesión, para lo que se
 * vigila desde cualquier pantalla (el aviso de línea caída). Con `eventos`
 * se pide solo lo que hace falta: no tiene sentido recibir cada mensaje de
 * cada línea para enterarse de que una se cayó.
 *
 * Quien escuche recibe también `AL_DIA` cada vez que se conecta: es cuándo tiene
 * que volver a pedir lo suyo.
 */
export function useEventos(lineId: string | null, eventos: readonly string[] = DE_UNA_LINEA): {
  conectado: boolean;
  suscribir: (oyente: Oyente, opts?: { recientes?: boolean }) => () => void;
} {
  const conectado = useSyncExternalStore(
    typeof window === "undefined" ? sinCanal : canal().alCambiar,
    () => canal().conectado,
    () => false,
  );
  // Por valor y no por identidad: un `[...]` escrito en la llamada es otro en
  // cada repintado, y se volvería a suscribir cada vez.
  const patrones = eventos.join(",");
  const suscribir = useCallback((oyente: Oyente, opts?: { recientes?: boolean }) =>
    canal().escuchar({ events: patrones.split(","), lines: lineId ? [lineId] : [] }, oyente, opts),
  [lineId, patrones]);
  return { conectado, suscribir };
}
