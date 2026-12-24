/**
 * Cada cuánto se reintenta si la base no contesta. Un minuto largo en total: es
 * lo que puede tardar un reinicio de Postgres, y lo que no se guarde entonces
 * no va a volver a llegar.
 */
const REINTENTOS_MS = [250, 1_000, 4_000, 10_000, 20_000, 30_000] as const;

export const motivoDe = (error: unknown): string => {
  const causa = (error as { cause?: unknown } | null)?.cause;
  const texto = error instanceof Error ? error.message : String(error);
  // El error de la base va dentro del de la consulta, que solo trae el SQL.
  return causa instanceof Error ? causa.message : texto;
};

/** Lo que falla porque la base no está, y no porque el dato esté mal. */
function esPasajero(error: unknown): boolean {
  const e = ((error as { cause?: unknown } | null)?.cause ?? error) as { code?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  // Clases de SQLSTATE: conexión, conflicto entre transacciones, sin recursos y apagándose.
  return /^(08|40|53|57)[0-9A-Z]{3}$/.test(code)
    || /^(ECONN|EPIPE|ETIMEDOUT|EHOSTUNREACH|CONNECT_TIMEOUT|CONNECTION_)/.test(code);
}

/**
 * Lo intenta otra vez si la base no contesta.
 *
 * Un mensaje que no se guarda se ha perdido: WhatsApp ya lo da por entregado y
 * no lo repite. Lo que falla por otra cosa —un dato que no cabe— no se reintenta:
 * fallaría igual, y detrás hay más mensajes de esa conversación esperando.
 *
 * Lo que va DETRÁS de haber escrito se envuelve aparte. Repetir la tarea entera
 * encontraría lo suyo ya hecho, lo tomaría por una repetición de WhatsApp y no
 * se lo contaría a nadie.
 */
export async function conReintentos<T>(tarea: () => Promise<T>): Promise<T> {
  for (const espera of REINTENTOS_MS) {
    try {
      return await tarea();
    } catch (error) {
      if (!esPasajero(error)) throw error;
      await new Promise((r) => setTimeout(r, espera));
    }
  }
  try {
    return await tarea();
  } catch (error) {
    // Ya sin su código: quien nos envuelva no tiene que volver a empezar.
    throw new Error(motivoDe(error));
  }
}
