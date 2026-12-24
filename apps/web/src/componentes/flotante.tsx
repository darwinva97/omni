"use client";

import { useEffect, useRef, useState } from "react";

/** Dónde se abre: en píxeles de la ventana. */
export interface Punto { x: number; y: number }

/**
 * Una caja que se abre en un punto y se cierra al pulsar fuera, con Esc o al
 * desplazar.
 *
 * Va en `fixed` y en el nivel más alto a propósito: dentro del hilo o de la
 * lista, que tienen `overflow-y-auto`, algo posicionado dentro se recorta justo
 * cuando se abre en la última fila.
 */
export function Flotante({ punto, ...resto }: Propiedades & { punto: Punto | null }) {
  // Abrirla en otro sitio es otra caja: vuelve a medirse desde cero.
  return punto && <Caja key={`${punto.x},${punto.y}`} punto={punto} {...resto} />;
}

interface Propiedades {
  onCerrar: () => void;
  role?: "menu" | "dialog";
  etiqueta?: string;
  className?: string;
  children: React.ReactNode;
}

function Caja({
  punto, onCerrar, role = "dialog", etiqueta, className = "", children,
}: Propiedades & { punto: Punto }) {
  const caja = useRef<HTMLDivElement>(null);
  const [ajuste, setAjuste] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    const el = caja.current;
    if (!el) return;
    // Se mide DESPUÉS de pintar y se corrige: abierta cerca del borde derecho o
    // del pie, una caja de ancho fijo se sale de la pantalla.
    const r = el.getBoundingClientRect();
    setAjuste({
      left: Math.max(8, Math.min(punto.x, window.innerWidth - r.width - 8)),
      top: Math.max(8, Math.min(punto.y, window.innerHeight - r.height - 8)),
    });
  }, [punto]);

  useEffect(() => {
    const fuera = (e: MouseEvent): void => {
      if (!caja.current?.contains(e.target as Node)) onCerrar();
    };
    const tecla = (e: KeyboardEvent): void => { if (e.key === "Escape") onCerrar(); };
    // Al desplazar lo de debajo dejaría de apuntar a lo que se eligió. Lo que se
    // desplaza dentro de la propia caja, no.
    const rueda = (e: Event): void => {
      if (!caja.current?.contains(e.target as Node)) onCerrar();
    };
    // `capture` para enterarse antes de que el clic llegue a la fila de debajo
    // y la abra, que es lo que pasaría al elegir «cerrar» pulsando fuera.
    document.addEventListener("mousedown", fuera, true);
    document.addEventListener("keydown", tecla);
    window.addEventListener("scroll", rueda, true);
    return () => {
      document.removeEventListener("mousedown", fuera, true);
      document.removeEventListener("keydown", tecla);
      window.removeEventListener("scroll", rueda, true);
    };
  }, [onCerrar]);

  return (
    <div
      ref={caja}
      role={role}
      aria-label={etiqueta}
      className={`fixed z-50 overflow-hidden rounded-xl border border-(--color-borde) bg-(--color-panel) shadow-[0_8px_28px_rgba(0,0,0,0.18)] ${className}`}
      style={{
        left: ajuste?.left ?? punto.x,
        top: ajuste?.top ?? punto.y,
        // Invisible hasta medir: así no se ve saltar de sitio.
        visibility: ajuste ? "visible" : "hidden",
      }}
    >
      {children}
    </div>
  );
}
