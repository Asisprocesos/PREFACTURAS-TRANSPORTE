// Funciones puras (sin "server-only") para poder probarlas con Vitest.

// PostgREST codifica `.in(...)` en la URL: con cientos de uuid excede el
// límite y la consulta falla.
export const TAMANO_LOTE_IDS = 200;
const CONCURRENCIA_LOTES = 10;

// PostgREST devuelve como máximo ~1000 filas por consulta aunque se pida un
// `.limit()` mayor.
const TAMANO_PAGINA = 1000;

type Respuesta<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

export function enLotes<T>(items: T[], tamano: number): T[][] {
  const lotes: T[][] = [];
  for (let i = 0; i < items.length; i += tamano) lotes.push(items.slice(i, i + tamano));
  return lotes;
}

/** Trae TODAS las filas paginando con `.range()`. La consulta debe llevar un orden estable. */
export async function obtenerTodasLasFilas<T>(
  pagina: (desde: number, hasta: number) => Respuesta<T>,
): Promise<T[]> {
  const resultado: T[] = [];
  for (let desde = 0; ; desde += TAMANO_PAGINA) {
    const { data, error } = await pagina(desde, desde + TAMANO_PAGINA - 1);
    if (error) throw new Error(error.message);
    const filas = data ?? [];
    resultado.push(...filas);
    if (filas.length < TAMANO_PAGINA) return resultado;
  }
}

/**
 * Reparte `ids` en lotes para `.in(...)`. Lanza si algún lote falla: un
 * resultado parcial se vería como datos faltantes, no como un error.
 */
export async function consultarPorLotes<T>(
  ids: string[],
  consultar: (lote: string[], desde: number, hasta: number) => Respuesta<T>,
): Promise<T[]> {
  const resultado: T[] = [];
  for (const grupo of enLotes(enLotes([...new Set(ids)], TAMANO_LOTE_IDS), CONCURRENCIA_LOTES)) {
    const parciales = await Promise.all(
      grupo.map((lote) => obtenerTodasLasFilas((desde, hasta) => consultar(lote, desde, hasta))),
    );
    for (const filas of parciales) resultado.push(...filas);
  }
  return resultado;
}
