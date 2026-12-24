import type { Quien } from "./reacciones.js";

/**
 * El recuento de una encuesta, como lo enseña WhatsApp.
 *
 * Igual que con las reacciones, de cada persona cuenta UN voto: el último que
 * mandó, entero. Una lista vacía es que lo retiró.
 */

export interface VotoGuardado {
  /** La dirección de quien votó. */
  readonly voter: string;
  /** Las opciones que marcó, por su posición. */
  readonly selected: readonly number[];
}

export interface OpcionContada {
  readonly name: string;
  readonly votes: number;
  /** Si esta línea votó esa opción. */
  readonly mine: boolean;
  /** Quiénes la votaron, sin la propia línea. Es lo que WhatsApp enseña en «Ver votos». */
  readonly voters: Quien[];
}

export interface EncuestaContada {
  readonly question: string;
  readonly allowMultiple: boolean;
  /** Quien la creó pidió que no se vea quién vota qué: solo salen los números. */
  readonly anonymous: boolean;
  /** Cuándo deja de admitir votos, si tiene plazo. */
  readonly closesAt: string | null;
  /** Personas que han votado, no la suma de marcas. */
  readonly totalVotes: number;
  readonly options: OpcionContada[];
}

export function contarVotos(
  encuesta: {
    question: string; allowMultiple: boolean; options: readonly string[];
    anonymous?: boolean; closesAt?: Date | null;
  },
  votos: readonly VotoGuardado[],
  /** Las direcciones de esta línea: su teléfono y, si se sabe, su LID. */
  propias: ReadonlySet<string>,
  nombres: ReadonlyMap<string, string> = new Map(),
): EncuestaContada {
  const vivos = votos.filter((v) => v.selected.length > 0);
  const anonymous = encuesta.anonymous ?? false;
  return {
    question: encuesta.question,
    allowMultiple: encuesta.allowMultiple,
    anonymous,
    closesAt: encuesta.closesAt?.toISOString() ?? null,
    totalVotes: vivos.length,
    options: encuesta.options.map((name, i) => {
      const suyos = vivos.filter((v) => v.selected.includes(i));
      return {
        name,
        votes: suyos.length,
        mine: suyos.some((v) => propias.has(v.voter)),
        voters: anonymous ? [] : suyos.filter((v) => !propias.has(v.voter)).map((v) => ({
          address: v.voter, name: nombres.get(v.voter) ?? v.voter.split("@")[0]!,
        })),
      };
    }),
  };
}
