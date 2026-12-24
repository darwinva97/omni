"use client";

import { useState } from "react";
import { Flotante, type Punto } from "./flotante";

/**
 * Menú contextual.
 *
 * Dos formas de abrirlo, y las dos hacen falta: el botón de tres puntos, que
 * se ve, y el clic derecho, que es lo que la gente hace por costumbre. Solo
 * con el clic derecho nadie lo encontraría; solo con el botón, quien viene de
 * WhatsApp probaría el derecho y no pasaría nada.
 */

export interface OpcionMenu {
  texto: string;
  onSelect: () => void | Promise<void>;
  /** Pinta la opción como destructiva y la separa del resto. */
  peligro?: boolean;
  Icono?: (p: { className?: string }) => React.ReactElement;
}

export function useMenu() {
  const [punto, setPunto] = useState<Punto | null>(null);
  return {
    punto,
    abierto: punto !== null,
    cerrar: () => setPunto(null),
    /** Para el clic derecho: abre donde está el puntero. */
    enContexto: (e: React.MouseEvent) => {
      e.preventDefault();
      setPunto({ x: e.clientX, y: e.clientY });
    },
    /** Para un botón: abre pegado a él. */
    enBoton: (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const r = e.currentTarget.getBoundingClientRect();
      setPunto({ x: r.right, y: r.bottom + 4 });
    },
  };
}

export function Menu({
  punto, opciones, onCerrar,
}: {
  punto: Punto | null;
  opciones: readonly OpcionMenu[];
  onCerrar: () => void;
}) {
  return (
    <Flotante punto={punto} onCerrar={onCerrar} role="menu" className="min-w-48 py-1">
      {opciones.map((o, i) => {
        const anterior = opciones[i - 1];
        return (
          <div key={o.texto}>
            {o.peligro && anterior && !anterior.peligro && (
              <hr className="my-1 border-(--color-borde-sutil)" />
            )}
            <button
              type="button"
              role="menuitem"
              onClick={async () => {
                onCerrar();
                await o.onSelect();
              }}
              className={`flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition-colors duration-100 ${
                o.peligro
                  ? "text-(--color-error) hover:bg-(--color-error-tenue)"
                  : "hover:bg-(--color-hundido)"
              }`}
            >
              {o.Icono && <o.Icono className="size-4 shrink-0 opacity-70" />}
              {o.texto}
            </button>
          </div>
        );
      })}
    </Flotante>
  );
}
