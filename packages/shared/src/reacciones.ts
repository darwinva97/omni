/**
 * Las reacciones de un mensaje, como las enseña WhatsApp.
 *
 * El modelo es un ESTADO, no una suma: de cada persona hay como mucho una
 * reacción, la última que puso. Cambiar de 👍 a ❤️ sustituye, y quitarla deja a
 * esa persona sin ninguna.
 *
 * Antes se trataba como una suma: cada aviso añadía uno al emoji que trajera.
 * Con el eco de la propia reacción, o con alguien que cambiaba de emoji, los
 * contadores subían y no bajaban nunca. Sobre un estado, aplicar dos veces lo
 * mismo da lo mismo, y eso es lo que hace inofensivos los ecos y las
 * reentregas.
 */

/** Cómo se guarda quien reacciona cuando es la propia línea. */
export const REACTOR_PROPIO = "yo";

/**
 * Marca de las reacciones guardadas sin saber de quién son.
 *
 * Hasta diciembre de 2026 se apuntaban a nombre de quien ESCRIBIÓ el mensaje.
 * El emoji era de verdad y el autor no, y no hay de dónde sacarlo. Se siguen
 * contando, sin nombre, y se tiran en cuanto llega una reacción fiable de ese
 * mensaje.
 */
export const REACTOR_DESCONOCIDO = "?";

/** Una persona a la que atribuir una reacción o un voto. */
export interface Quien {
  readonly address: string;
  readonly name: string;
}

export interface Reaccion {
  /** La dirección de quien reacciona, `REACTOR_PROPIO`, o `REACTOR_DESCONOCIDO…`. */
  readonly reactor: string;
  /** Cadena vacía = la retiró. Es como lo expresa WhatsApp. */
  readonly emoji: string;
  /** Cuándo, según quien reacciona. Ordena dos avisos de la misma persona. */
  readonly at: Date | number;
}

/** Las reacciones de un mensaje con el mismo emoji. */
export interface ReaccionAgrupada {
  readonly emoji: string;
  readonly cuantas: number;
  /** Si una de ellas es de esta línea. */
  readonly mia: boolean;
  /** De quiénes son. Sin la propia, que va en `mia`, ni las de autor desconocido. */
  readonly de: Quien[];
}

const instante = (v: Date | number): number => (typeof v === "number" ? v : v.getTime());

/**
 * Agrupa las reacciones de UN mensaje por emoji, la más repetida primero.
 *
 * A igual número, la que apareció antes: así un emoji no cambia de sitio
 * mientras se está mirando solo porque otra persona puso el mismo.
 */
export function agruparReacciones(
  filas: readonly Reaccion[], nombres: ReadonlyMap<string, string> = new Map(),
): ReaccionAgrupada[] {
  const porEmoji = new Map<string, { cuantas: number; mia: boolean; de: Quien[]; desde: number }>();
  const enOrden = [...filas].sort((a, b) =>
    instante(a.at) - instante(b.at) || a.reactor.localeCompare(b.reactor));

  for (const f of enOrden) {
    // Una retirada se guarda para saber que es lo último, pero no se enseña.
    if (!f.emoji) continue;
    const grupo = porEmoji.get(f.emoji)
      ?? { cuantas: 0, mia: false, de: [], desde: instante(f.at) };
    grupo.cuantas++;
    if (f.reactor === REACTOR_PROPIO) grupo.mia = true;
    else if (!f.reactor.startsWith(REACTOR_DESCONOCIDO)) {
      grupo.de.push({
        address: f.reactor,
        name: nombres.get(f.reactor) ?? f.reactor.split("@")[0]!,
      });
    }
    porEmoji.set(f.emoji, grupo);
  }

  return [...porEmoji]
    .sort(([, a], [, b]) => b.cuantas - a.cuantas || a.desde - b.desde)
    .map(([emoji, { cuantas, mia, de }]) => ({ emoji, cuantas, mia, de }));
}

/**
 * Si un texto es UN emoji, o nada.
 *
 * El límite era de ocho unidades y dejaba fuera emojis legítimos: una familia
 * o una pareja con tono de piel son un solo emoji hecho de varios, y pasan de
 * quince. Se cuenta como lo cuenta quien lo ve: por grafemas.
 */
export function esUnEmoji(texto: string): boolean {
  if (texto === "") return true;
  const partes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(texto)];
  return partes.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u.test(texto);
}
