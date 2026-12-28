"use server";

import { createHash } from "node:crypto";

import { revalidatePath } from "next/cache";
import * as XLSX from "xlsx";

import { defaultAppConfig } from "@/config/app.config";
import { requireRole } from "@/lib/auth/roles";
import { enLotes, obtenerTodasLasFilas } from "@/lib/consultas";
import { filasPrefacturas } from "@/lib/reportes/generar";
import { obtenerPrefacturasReporte } from "@/lib/reportes/queries";
import { createClient } from "@/lib/supabase/server";
import type { ResultadoAccion } from "@/lib/types/acciones";

import { crearPeriodoConRango } from "./crear";
import { contarNovedadesErrorAbiertas, listarPeriodosAdmin, obtenerOdtPeriodoCompleto } from "./queries";

export interface ResultadoCrearPeriodo extends ResultadoAccion {
  periodoId?: string;
}

/**
 * Crea el siguiente período de facturación a mano desde Configuración. El
 * rango lo decide el formulario — normalmente la sugerencia de
 * calcularSiguienteRango, pero editable por si el corte real no cae exacto
 * un mes después. Ver también detectarOCrearPeriodoAction (importador/), que
 * crea períodos automáticamente a partir de las fechas del archivo.
 */
export async function crearPeriodoAction(datos: {
  fechaInicio: string;
  fechaFin: string;
}): Promise<ResultadoCrearPeriodo> {
  await requireRole(["ADMIN"]);
  const supabase = await createClient();
  const resultado = await crearPeriodoConRango(supabase, datos.fechaInicio, datos.fechaFin);
  if (!resultado.ok) return resultado;

  revalidatePath("/configuracion");
  return resultado;
}

/** Cierra un período ABIERTO. Bloqueado si tiene novedades de severidad ERROR sin resolver. */
export async function cerrarPeriodoAction(periodoId: string): Promise<ResultadoAccion> {
  await requireRole(["ADMIN"]);

  const novedadesError = await contarNovedadesErrorAbiertas(periodoId);
  if (novedadesError > 0) {
    return {
      ok: false,
      error: `Hay ${novedadesError} novedad(es) de severidad error sin resolver en este período.`,
    };
  }

  const supabase = await createClient();
  const { error } = await supabase
    .from("periodo")
    .update({ estado: "CERRADO" })
    .eq("id", periodoId)
    .eq("estado", "ABIERTO");
  if (error) return { ok: false, error: "No se pudo cerrar el período." };

  revalidatePath("/configuracion");
  return { ok: true };
}

/**
 * Agrega al índice solo las guías que faltan, porque un período se puede
 * restaurar y volver a archivar. Si algo falla no se bloquea el archivado:
 * purgar_periodo completa las que falten antes de borrar.
 */
async function completarIndiceHistorico(
  supabase: Awaited<ReturnType<typeof createClient>>,
  periodoId: string,
  odt: Awaited<ReturnType<typeof obtenerOdtPeriodoCompleto>>,
): Promise<void> {
  try {
    const existentes = await obtenerTodasLasFilas((desde, hasta) =>
      supabase
        .from("odt_indice_historico")
        .select("guia")
        .eq("periodo_id", periodoId)
        .order("id")
        .range(desde, hasta),
    );
    const yaEsta = new Set(existentes.map((f) => f.guia));
    const nuevas = odt
      .filter((o) => !yaEsta.has(o.guia))
      .map((o) => ({
        guia: o.guia,
        placa: o.placa_normalizada,
        periodo_id: periodoId,
        valor: o.valor_final ?? o.valor,
      }));
    for (const grupo of enLotes(enLotes(nuevas, 1000), 5)) {
      await Promise.all(grupo.map((lote) => supabase.from("odt_indice_historico").insert(lote)));
    }
  } catch {
    // Ver comentario de la función.
  }
}

/**
 * Archiva un período CERRADO: exporta ODT + prefacturas a un snapshot .xlsx
 * en el bucket `archivo`, registra `archivo_periodo` y construye el índice
 * liviano `odt_indice_historico`. No borra `odt`/`prefactura`: el snapshot
 * es un respaldo adicional, no un reemplazo, para que archivar siga siendo
 * una operación reversible con `restaurarPeriodoAction`.
 */
export async function archivarPeriodoAction(periodoId: string): Promise<ResultadoAccion> {
  const perfil = await requireRole(["ADMIN"]);
  const supabase = await createClient();

  const { data: periodo } = await supabase.from("periodo").select("*").eq("id", periodoId).maybeSingle();
  if (!periodo) return { ok: false, error: "Período no encontrado." };
  if (periodo.estado !== "CERRADO") return { ok: false, error: "Solo se pueden archivar períodos cerrados." };

  let odt: Awaited<ReturnType<typeof obtenerOdtPeriodoCompleto>>;
  let prefacturas: Awaited<ReturnType<typeof obtenerPrefacturasReporte>>;
  try {
    [odt, prefacturas] = await Promise.all([
      obtenerOdtPeriodoCompleto(periodoId),
      obtenerPrefacturasReporte(periodoId),
    ]);
  } catch {
    return {
      ok: false,
      error: "No se pudieron leer todas las ODT y prefacturas del período. No se archivó.",
    };
  }

  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, XLSX.utils.json_to_sheet(filasPrefacturas(prefacturas)), "Prefacturas");
  XLSX.utils.book_append_sheet(
    libro,
    XLSX.utils.json_to_sheet(
      odt.map((o) => ({
        Guía: o.guia,
        Placa: o.placa_normalizada ?? "",
        "Centro de costo": o.centro_costo_final ?? "",
        Valor: o.valor_final ?? o.valor,
        Fecha: o.fecha_creacion,
      })),
    ),
    "ODT",
  );
  const buffer = XLSX.write(libro, { type: "buffer", bookType: "xlsx" }) as Buffer;
  const checksum = createHash("sha256").update(buffer).digest("hex");
  const storageKey = `periodos/${periodo.numero}-${periodoId}.xlsx`;

  const { error: errorSubida } = await supabase.storage.from("archivo").upload(storageKey, buffer, {
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    upsert: true,
  });
  if (errorSubida) return { ok: false, error: `No se pudo guardar el respaldo: ${errorSubida.message}` };

  const { error: errorArchivo } = await supabase.from("archivo_periodo").insert({
    periodo_id: periodoId,
    storage_key: storageKey,
    filas: odt.length,
    checksum,
    archivado_por: perfil.userId,
  });
  if (errorArchivo) return { ok: false, error: "No se pudo registrar el respaldo del período." };

  await completarIndiceHistorico(supabase, periodoId, odt);

  const { error: errorEstado } = await supabase
    .from("periodo")
    .update({ estado: "ARCHIVADO" })
    .eq("id", periodoId);
  if (errorEstado)
    return { ok: false, error: "Se guardó el Excel, pero no se pudo marcar el período como archivado." };

  revalidatePath("/configuracion");
  return { ok: true };
}

/** Vuelve un período ARCHIVADO a CERRADO (modo consulta: los datos nunca se borraron). */
export async function restaurarPeriodoAction(periodoId: string): Promise<ResultadoAccion> {
  await requireRole(["ADMIN"]);
  const supabase = await createClient();
  const { error } = await supabase
    .from("periodo")
    .update({ estado: "CERRADO" })
    .eq("id", periodoId)
    .eq("estado", "ARCHIVADO");
  if (error) return { ok: false, error: "No se pudo restaurar el período." };

  revalidatePath("/configuracion");
  return { ok: true };
}

export interface ResultadoArchivadoMasivo extends ResultadoAccion {
  archivados?: number;
}

/**
 * Archiva todos los períodos CERRADOS más allá de los `periodosCalientes`
 * más recientes. Disparo manual desde Configuración a propósito: no hay
 * pg_cron programado para esto porque archivar sube un snapshot y toca
 * varias tablas, y conviene que quede a criterio de un ADMIN en vez de un
 * job silencioso a medianoche.
 */
export async function archivarPeriodosAntiguosAction(): Promise<ResultadoArchivadoMasivo> {
  await requireRole(["ADMIN"]);
  const periodos = await listarPeriodosAdmin();
  const cerrados = periodos
    .filter((p) => p.estado === "CERRADO")
    .sort((a, b) => b.fecha_inicio.localeCompare(a.fecha_inicio));
  const candidatos = cerrados.slice(defaultAppConfig.periodo.periodosCalientes);

  let archivados = 0;
  for (const p of candidatos) {
    const resultado = await archivarPeriodoAction(p.id);
    if (resultado.ok) archivados++;
  }
  return { ok: true, archivados };
}

const CONCURRENCIA_BORRADO_STORAGE = 20;

function enLotesStorage<T>(items: T[], tamano: number): T[][] {
  const lotes: T[][] = [];
  for (let i = 0; i < items.length; i += tamano) lotes.push(items.slice(i, i + tamano));
  return lotes;
}

/**
 * Purga POR COMPLETO un período CERRADO/ARCHIVADO: a diferencia de
 * "Archivar" (nunca borra odt/prefactura), esto sí las borra, junto con sus
 * PDF en Storage y el archivo original de cada importación — pensado para
 * liberar espacio real en el plan Free de Supabase. Irreversible: no hay
 * "restaurar" desde PURGADO. El respaldo (Excel + PDF) se descarga aparte,
 * ANTES de llamar a esto, desde /api/periodos/{id}/respaldo.
 *
 * Los storage_key se recogen ANTES de llamar a purgar_periodo (para poder
 * borrarlos) pero el borrado de Storage ocurre DESPUÉS de que la función SQL
 * confirme éxito: si purgar_periodo falla (ej. período no está CERRADO/
 * ARCHIVADO), el período no se tocó y sus archivos deben seguir existiendo.
 */
export async function purgarPeriodoAction(periodoId: string): Promise<ResultadoAccion> {
  await requireRole(["ADMIN"]);
  const supabase = await createClient();

  const { data: prefacturas } = await supabase.from("prefactura").select("id").eq("periodo_id", periodoId);
  const prefacturaIds = (prefacturas ?? []).map((p) => p.id);

  const clavesPdf: string[] = [];
  for (const lote of enLotesStorage(prefacturaIds, 500)) {
    if (lote.length === 0) continue;
    const { data } = await supabase.from("documento_pdf").select("storage_key").in("prefactura_id", lote);
    clavesPdf.push(...(data ?? []).map((d) => d.storage_key));
  }

  const { data: importaciones } = await supabase
    .from("importacion")
    .select("storage_key")
    .eq("periodo_id", periodoId);
  const clavesImportacion = (importaciones ?? []).map((i) => i.storage_key);

  const { error } = await supabase.rpc("purgar_periodo", { p_periodo_id: periodoId });
  if (error) return { ok: false, error: error.message };

  // Best-effort: la BD ya quedó limpia (que es lo que de verdad importa
  // para el espacio de Postgres); si Storage falla acá, un archivo huérfano
  // no tiene ningún efecto funcional porque ya nada lo referencia.
  await Promise.all(
    enLotesStorage(clavesPdf, CONCURRENCIA_BORRADO_STORAGE).map((lote) =>
      lote.length > 0 ? supabase.storage.from("prefacturas").remove(lote) : Promise.resolve(),
    ),
  );
  await Promise.all(
    enLotesStorage(clavesImportacion, CONCURRENCIA_BORRADO_STORAGE).map((lote) =>
      lote.length > 0 ? supabase.storage.from("imports").remove(lote) : Promise.resolve(),
    ),
  );

  revalidatePath("/configuracion");
  revalidatePath("/dashboard");
  revalidatePath("/control-placa");
  revalidatePath("/prefacturas");
  revalidatePath("/importar");
  return { ok: true };
}
