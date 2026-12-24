"use client";

import { useState } from "react";
import type { Reaccion } from "@/lib/api";
import { quienes } from "@/lib/hilo";
import { Flotante, type Punto } from "./flotante";
import { Avatar } from "./piezas";

/**
 * Las reacciones de un mensaje, pegadas a su burbuja.
 *
 * Al pulsarlas se ve de quién es cada una, y la propia se quita desde ahí: es lo
 * que hace WhatsApp. Un clic ponía o quitaba la tuya sin más, y en un grupo no
 * había forma de saber quién había puesto qué.
 */
export function ReaccionesDeMensaje({ reacciones, propio, onQuitar }: {
  reacciones: readonly Reaccion[];
  /** Si el mensaje es nuestro: van al lado contrario. */
  propio: boolean;
  onQuitar: () => void;
}) {
  const [punto, setPunto] = useState<Punto | null>(null);
  if (reacciones.length === 0) return null;
  const total = reacciones.reduce((n, r) => n + r.cuantas, 0);
  const mia = reacciones.find((r) => r.mia);

  return (
    <div className={`absolute -bottom-4 flex gap-0.5 ${propio ? "right-2" : "left-2"}`}>
      {reacciones.map((r) => (
        <button
          key={r.emoji}
          type="button"
          aria-haspopup="dialog"
          aria-label={`${r.emoji}: ${quienes(r.mia, r.de, r.cuantas)}`}
          title={quienes(r.mia, r.de, r.cuantas)}
          onClick={(e) => {
            const c = e.currentTarget.getBoundingClientRect();
            setPunto({ x: c.left, y: c.bottom + 4 });
          }}
          className={`flex items-center gap-0.5 rounded-full border px-1.5 py-px text-[11px] ${
            r.mia
              ? "border-(--color-acento) bg-(--color-acento-tenue)"
              : "border-(--color-borde) bg-(--color-panel)"
          }`}
        >
          <span>{r.emoji}</span>
          {r.cuantas > 1 && <span className="tabular-nums">{r.cuantas}</span>}
        </button>
      ))}

      <Flotante punto={punto} onCerrar={() => setPunto(null)} etiqueta="Quién ha reaccionado" className="w-64">
        <p className="border-b border-(--color-borde-sutil) px-3 py-2 text-xs font-medium text-(--color-tenue)">
          {total === 1 ? "1 reacción" : `${total} reacciones`}
        </p>
        <ul className="scroll-discreto max-h-64 overflow-y-auto py-1">
          {mia && (
            <li>
              <button
                type="button"
                onClick={() => { setPunto(null); onQuitar(); }}
                className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left transition-colors hover:bg-(--color-hundido)"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-sm">Tú</span>
                  <span className="block text-[11px] text-(--color-tenue)">Pulsa para quitarla</span>
                </span>
                <span className="text-lg">{mia.emoji}</span>
              </button>
            </li>
          )}
          {reacciones.flatMap((r) => r.de.map((q) => (
            <li key={`${r.emoji}-${q.address}`} className="flex items-center gap-2.5 px-3 py-1.5">
              <Avatar nombre={q.name} direccion={q.address} kind="pn" tamano="sm" />
              <span className="min-w-0 flex-1 truncate text-sm">{q.name}</span>
              <span className="text-lg">{r.emoji}</span>
            </li>
          )))}
          {/* De las guardadas antes de saber de quién eran queda el emoji. */}
          {reacciones.map((r) => {
            const sinNombre = r.cuantas - r.de.length - (r.mia ? 1 : 0);
            return sinNombre > 0 && (
              <li key={`${r.emoji}-?`} className="flex items-center gap-2.5 px-3 py-1.5 text-sm text-(--color-tenue)">
                <span className="min-w-0 flex-1">{sinNombre === 1 ? "Alguien" : `${sinNombre} personas`}</span>
                <span className="text-lg">{r.emoji}</span>
              </li>
            );
          })}
        </ul>
      </Flotante>
    </div>
  );
}
