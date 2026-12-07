"use client";

import { useEffect, useRef, useState } from "react";
import { IconoSonido } from "./iconos";

/**
 * Un sticker que suena.
 *
 * WhatsApp los añadió en diciembre de 2026: la imagen de siempre y, dentro del
 * mismo mensaje, un audio corto. Como en el teléfono, suena al tocarlo, no
 * solo: abrir una conversación con varios no puede ponerlos a sonar todos.
 * Una marca en la esquina dice que tiene sonido.
 */
export function StickerConSonido({ src, audio }: {
  src: string;
  audio: { url: string; mimeType: string; seconds: number | null };
}) {
  const ref = useRef<HTMLAudioElement>(null);
  const [sonando, setSonando] = useState(false);

  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    const parar = () => setSonando(false);
    a.addEventListener("ended", parar);
    a.addEventListener("pause", parar);
    return () => {
      a.removeEventListener("ended", parar);
      a.removeEventListener("pause", parar);
    };
  }, []);

  const alternar = () => {
    const a = ref.current;
    if (!a) return;
    if (sonando) {
      a.pause();
      a.currentTime = 0;
      return;
    }
    a.currentTime = 0;
    void a.play().then(() => setSonando(true)).catch(() => setSonando(false));
  };

  return (
    <button
      type="button"
      onClick={alternar}
      aria-pressed={sonando}
      aria-label={sonando ? "Parar el sonido del sticker" : "Reproducir el sonido del sticker"}
      title={audio.seconds ? `Sticker con sonido · ${audio.seconds} s` : "Sticker con sonido"}
      className="relative block rounded-lg focus-visible:outline-2 focus-visible:outline-(--color-acento)"
    >
      <img
        src={src}
        alt="sticker con sonido"
        className={`h-36 w-36 object-contain transition-transform ${sonando ? "scale-105" : ""}`}
        loading="lazy"
      />
      <span
        aria-hidden
        className={`absolute right-1 bottom-1 flex size-7 items-center justify-center rounded-full shadow ${
          sonando
            ? "bg-(--color-acento) text-(--color-sobre-acento)"
            : "bg-(--color-elevado) text-(--color-tenue)"
        }`}
      >
        <IconoSonido className={`size-4 ${sonando ? "animate-pulse" : ""}`} />
      </span>
      {/* `preload="none"`: el sonido solo se baja si alguien lo pide. */}
      <audio ref={ref} preload="none">
        <source src={audio.url} type={audio.mimeType.split(";")[0]} />
        <source src={audio.url} />
      </audio>
    </button>
  );
}
