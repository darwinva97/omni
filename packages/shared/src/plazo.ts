/**
 * Espera algo, pero no para siempre.
 *
 * Hay esperas que dependen de que conteste alguien —el teléfono, otro
 * servidor— y que nadie más corta. Lo que quede colgado sigue su vida; aquí se
 * deja de esperarlo y se dice por qué.
 */
export async function conPlazo<T>(tarea: Promise<T>, ms: number, motivo: string): Promise<T> {
  let reloj: ReturnType<typeof setTimeout> | undefined;
  const vencido = new Promise<never>((_, rechazar) => {
    reloj = setTimeout(() => { rechazar(new Error(motivo)); }, ms);
  });
  try {
    return await Promise.race([tarea, vencido]);
  } finally {
    clearTimeout(reloj);
  }
}
