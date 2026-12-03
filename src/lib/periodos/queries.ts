import "server-only";

import type { Novedad } from "@/lib/prefacturas/queries";
import { createClient } from "@/lib/supabase/server";
import type { Database } from "@/types/database.types";

export type Periodo = Database["public"]["Tables"]["periodo"]["Row"];

export async function listarPeriodosAdmin(): Promise<Periodo[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("periodo")
    .select("*")
    .order("fecha_inicio", { ascending: false });
  if (error) throw error;
  return data ?? [];
}

export type OdtParaArchivo = Pick<
  Database["public"]["Tables"]["odt"]["Row"],
  "guia" | "placa_normalizada" | "centro_costo_final" | "valor" | "valor_final" | "fecha_creacion"
>;

// Tope de seguridad para el snapshot de archivado: un período de LAARCOURIER
// no debería superar este volumen de ODT; si lo hace, conviene paginar el
// export en vez de subir el límite a ciegas.
const TOPE_ODT_ARCHIVO = 20000;

export async function obtenerOdtPeriodoParaArchivo(periodoId: string): Promise<OdtParaArchivo[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("odt")
    .select("guia, placa_normalizada, centro_costo_final, valor, valor_final, fecha_creacion")
    .eq("periodo_id", periodoId)
    .limit(TOPE_ODT_ARCHIVO);
  if (error) throw error;
  return data ?? [];
}

const TAMANO_PAGINA_RESPALDO = 1000;

/**
 * Trae TODAS las filas sin tope (a diferencia de obtenerOdtPeriodoParaArchivo
 * y obtenerPrefacturasReporte, que sí tienen un límite de seguridad): este
 * helper alimenta el respaldo de "Purgar período" — el único registro que
 * queda después de borrar de verdad, así que truncarlo en silencio borraría
 * datos sin haberlos respaldado de verdad. PostgREST limita cada página a
 * ~1000 filas por defecto, por eso se pagina con `.range()` hasta que una
 * página vuelve incompleta.
 */
async function obtenerTodasLasFilas<T>(
  pagina: (
    desde: number,
    hasta: number,
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const resultado: T[] = [];
  let desde = 0;
  for (;;) {
    const hasta = desde + TAMANO_PAGINA_RESPALDO - 1;
    const { data, error } = await pagina(desde, hasta);
    if (error) throw new Error(error.message);
    const filas = data ?? [];
    resultado.push(...filas);
    if (filas.length < TAMANO_PAGINA_RESPALDO) break;
    desde += TAMANO_PAGINA_RESPALDO;
  }
  return resultado;
}

export async function obtenerOdtPeriodoCompleto(periodoId: string): Promise<OdtParaArchivo[]> {
  const supabase = await createClient();
  return obtenerTodasLasFilas<OdtParaArchivo>((desde, hasta) =>
    supabase
      .from("odt")
      .select("guia, placa_normalizada, centro_costo_final, valor, valor_final, fecha_creacion")
      .eq("periodo_id", periodoId)
      .order("fecha_creacion", { ascending: true })
      .range(desde, hasta),
  );
}

export async function obtenerNovedadesPeriodoCompleto(periodoId: string): Promise<Novedad[]> {
  const supabase = await createClient();
  return obtenerTodasLasFilas<Novedad>((desde, hasta) =>
    supabase.from("novedad").select("*").eq("periodo_id", periodoId).range(desde, hasta),
  );
}

export async function contarNovedadesErrorAbiertas(periodoId: string): Promise<number> {
  const supabase = await createClient();
  const { count, error } = await supabase
    .from("novedad")
    .select("id", { count: "exact", head: true })
    .eq("periodo_id", periodoId)
    .eq("severidad", "ERROR")
    .eq("estado", "ABIERTA");
  if (error) throw error;
  return count ?? 0;
}
