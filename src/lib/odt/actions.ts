"use server";

import { revalidatePath } from "next/cache";

import { requireRole } from "@/lib/auth/roles";
import { consultarPorLotes, enLotes, obtenerTodasLasFilas, TAMANO_LOTE_IDS } from "@/lib/consultas";
import { createClient } from "@/lib/supabase/server";
import type { ResultadoAccion } from "@/lib/types/acciones";
import type { Database } from "@/types/database.types";

type OdtUpdate = Database["public"]["Tables"]["odt"]["Update"];

const CAMPOS_CORREGIBLES = [
  "placa_normalizada",
  "fecha_creacion",
  "valor_final",
  "tipo_ruta",
  "centro_costo_final",
  "regional_origen_texto",
] as const;
type CampoCorregible = (typeof CAMPOS_CORREGIBLES)[number];

function esCampoCorregible(campo: string): campo is CampoCorregible {
  return (CAMPOS_CORREGIBLES as readonly string[]).includes(campo);
}

/** Campos que deben quedar siempre en mayúsculas para uniformidad (ver también validarFila, vehiculoFormSchema y tipoRutaCentroCostoSchema). */
const CAMPOS_MAYUSCULAS = new Set<CampoCorregible>(["placa_normalizada", "tipo_ruta", "centro_costo_final"]);

/**
 * Marca REQUIERE_REGENERAR las prefacturas con PDF vigente que incluyen esta
 * ODT, y devuelve los ids de TODAS las prefacturas afectadas (tengan o no
 * PDF vigente) para poder revalidar sus páginas de detalle.
 */
export async function marcarRequiereRegenerar(odtId: string): Promise<string[]> {
  const supabase = await createClient();
  const { data: detalle } = await supabase
    .from("prefactura_detalle")
    .select("prefactura_id")
    .eq("odt_id", odtId);
  for (const d of detalle ?? []) {
    const { data: docVigente } = await supabase
      .from("documento_pdf")
      .select("id")
      .eq("prefactura_id", d.prefactura_id)
      .eq("estado", "VIGENTE")
      .maybeSingle();
    if (docVigente) {
      await supabase.from("prefactura").update({ estado: "REQUIERE_REGENERAR" }).eq("id", d.prefactura_id);
    }
  }
  return (detalle ?? []).map((d) => d.prefactura_id);
}

/**
 * Recalcula total_odt/total_descuentos/total de cada prefactura (principal o
 * secundaria de ajuste) que incluye esta ODT, sumando sobre TODAS las ODT
 * congeladas en su propio prefactura_detalle. Necesario porque
 * generar_prefacturas_periodo solo mantiene al día la prefactura PRINCIPAL
 * de cada vehículo/período — una secundaria que comparte esta misma ODT (ver
 * generarPrefacturaSecundariaAction) no se toca ahí, así que sin este
 * recálculo explícito su total quedaría congelado con el valor viejo tras
 * corregir la ODT o aplicarle/quitarle un descuento.
 *
 * Lanza si no pudo leer TODAS las ODT o descuentos, antes de guardar nada:
 * sumar sobre una lectura fallida escribiría un total de 0.
 */
export async function recalcularTotalesPrefacturasDeOdt(odtId: string): Promise<string[]> {
  const supabase = await createClient();
  const { data: detalle, error: errorDetalle } = await supabase
    .from("prefactura_detalle")
    .select("prefactura_id")
    .eq("odt_id", odtId);
  if (errorDetalle) throw new Error(errorDetalle.message);
  const prefacturaIds = [...new Set((detalle ?? []).map((d) => d.prefactura_id))];

  for (const prefacturaId of prefacturaIds) {
    const congeladas = (await obtenerTodasLasFilas((desde, hasta) =>
      supabase
        .from("prefactura_detalle")
        .select("odt_id, odt:odt_id(valor, valor_final)")
        .eq("prefactura_id", prefacturaId)
        .order("odt_id")
        .range(desde, hasta),
    )) as unknown as { odt_id: string; odt: { valor: number; valor_final: number | null } }[];
    const totalOdt = congeladas.reduce((acc, d) => acc + (d.odt.valor_final ?? d.odt.valor), 0);

    const descuentos = await consultarPorLotes(
      congeladas.map((d) => d.odt_id),
      (lote, desde, hasta) =>
        supabase
          .from("descuento")
          .select("valor")
          .in("odt_id", lote)
          .is("deleted_at", null)
          .order("id")
          .range(desde, hasta),
    );
    const totalDescuentos = descuentos.reduce((acc, d) => acc + d.valor, 0);

    const { error } = await supabase
      .from("prefactura")
      .update({ total_odt: totalOdt, total_descuentos: totalDescuentos, total: totalOdt - totalDescuentos })
      .eq("id", prefacturaId);
    if (error) throw new Error(error.message);
  }

  return prefacturaIds;
}

/** Versión en bloque de marcarRequiereRegenerar: una por una, miles de ODT agotan el tiempo de la función. */
async function marcarRequierenRegenerarEnBloque(odtIds: string[]): Promise<string[]> {
  const supabase = await createClient();
  const detalle = await consultarPorLotes(odtIds, (lote, desde, hasta) =>
    supabase
      .from("prefactura_detalle")
      .select("prefactura_id")
      .in("odt_id", lote)
      .order("id")
      .range(desde, hasta),
  );
  const prefacturaIds = [...new Set(detalle.map((d) => d.prefactura_id))];
  const vigentes = await consultarPorLotes(prefacturaIds, (lote, desde, hasta) =>
    supabase
      .from("documento_pdf")
      .select("prefactura_id")
      .in("prefactura_id", lote)
      .eq("estado", "VIGENTE")
      .order("id")
      .range(desde, hasta),
  );
  for (const lote of enLotes([...new Set(vigentes.map((d) => d.prefactura_id))], TAMANO_LOTE_IDS)) {
    const { error } = await supabase
      .from("prefactura")
      .update({ estado: "REQUIERE_REGENERAR" })
      .in("id", lote);
    if (error) throw new Error(error.message);
  }
  return prefacturaIds;
}

export async function corregirOdtAction(
  odtId: string,
  campo: string,
  valorNuevo: string,
  motivo: string,
): Promise<ResultadoAccion> {
  const perfil = await requireRole(["ADMIN", "OPERADOR_TRANSPORTE"]);

  if (!esCampoCorregible(campo)) {
    return { ok: false, error: "Ese campo no es corregible." };
  }
  if (!motivo.trim()) {
    return { ok: false, error: "El motivo es obligatorio." };
  }

  const supabase = await createClient();
  const { data: odt, error: errorLectura } = await supabase
    .from("odt")
    .select(`id, periodo_id, ${campo}`)
    .eq("id", odtId)
    .single();
  if (errorLectura || !odt) return { ok: false, error: "ODT no encontrada." };

  const valorAnterior = String((odt as Record<string, unknown>)[campo] ?? "");
  const valorFinal = CAMPOS_MAYUSCULAS.has(campo) ? valorNuevo.trim().toUpperCase() : valorNuevo;

  const actualizacion: OdtUpdate = { [campo]: valorFinal, corregida: true };

  // Corregir la placa no solo cambia el texto: la ODT debe "moverse" al
  // vehículo que corresponde a la placa nueva (o quedar huérfana, como
  // cualquier ODT recién importada, si esa placa todavía no está
  // registrada — generar_prefacturas_periodo la vincula sola más tarde).
  // Sin esto, generar_prefacturas_periodo solo rellena vehiculo_id cuando
  // está en null, así que una ODT ya vinculada se quedaba pegada al
  // vehículo VIEJO para siempre, aunque el texto de placa ya dijera otra.
  if (campo === "placa_normalizada") {
    const { data: vehiculoNuevo } = await supabase
      .from("vehiculo")
      .select("id")
      .eq("placa", valorFinal)
      .is("deleted_at", null)
      .maybeSingle();
    actualizacion.vehiculo_id = vehiculoNuevo?.id ?? null;
  }

  const { error: errorUpdate } = await supabase.from("odt").update(actualizacion).eq("id", odtId);
  if (errorUpdate) return { ok: false, error: "No se pudo corregir la ODT." };

  await supabase.from("odt_correccion").insert({
    odt_id: odtId,
    campo,
    valor_anterior: valorAnterior,
    valor_nuevo: valorFinal,
    motivo,
    usuario: perfil.userId,
  });

  const prefacturaIdsAntes = await marcarRequiereRegenerar(odtId);

  if (campo === "placa_normalizada") {
    // Desvincula la ODT de la prefactura PRINCIPAL vieja (la secundaria/de
    // ajuste, si existe, se deja intacta a propósito: es un documento
    // curado a mano sobre un escaneo físico, no algo que una corrección de
    // placa deba tocar en silencio). generar_prefacturas_periodo, abajo,
    // la vuelve a congelar en la prefactura del vehículo nuevo.
    const { data: detallePrincipal } = await supabase
      .from("prefactura_detalle")
      .select("prefactura_id, prefactura:prefactura_id(es_principal)")
      .eq("odt_id", odtId);
    const idsPrincipales = (detallePrincipal ?? [])
      .filter((d) => (d.prefactura as unknown as { es_principal: boolean } | null)?.es_principal)
      .map((d) => d.prefactura_id);
    if (idsPrincipales.length > 0) {
      await supabase
        .from("prefactura_detalle")
        .delete()
        .eq("odt_id", odtId)
        .in("prefactura_id", idsPrincipales);
    }
  }

  if ((campo === "valor_final" || campo === "placa_normalizada") && odt.periodo_id) {
    await supabase.rpc("generar_prefacturas_periodo", { p_periodo_id: odt.periodo_id });
  }
  let errorTotales = false;
  if (campo === "valor_final") {
    try {
      await recalcularTotalesPrefacturasDeOdt(odtId);
    } catch {
      errorTotales = true;
    }
  }

  // Tras generar_prefacturas_periodo, la ODT puede haber quedado congelada
  // en una prefactura NUEVA (la del vehículo correcto) que ya tenía PDF
  // vigente — esa también debe marcarse para regenerar, y recién ahora
  // aparece en prefactura_detalle para poder encontrarla.
  const prefacturaIdsDespues = campo === "placa_normalizada" ? await marcarRequiereRegenerar(odtId) : [];

  const prefacturaIds = [...new Set([...prefacturaIdsAntes, ...prefacturaIdsDespues])];

  revalidatePath("/control-placa");
  revalidatePath("/prefacturas");
  for (const id of prefacturaIds) revalidatePath(`/prefacturas/${id}`);
  if (errorTotales) {
    return {
      ok: false,
      error:
        "La ODT se corrigió, pero no se pudo actualizar el total de su prefactura. Vuelve a guardar la corrección.",
    };
  }
  return { ok: true };
}

const CONCURRENCIA_CORRECCION = 5;

export interface ResultadoCorreccionMasiva extends ResultadoAccion {
  afectadas?: number;
}

/** Reclasifica en bloque todas las ODT de un período con un tipo_ruta dado (ej. REEMPLAZO TRANSPORTE). */
export async function corregirOdtMasivoAction(datos: {
  periodoId: string;
  tipoRutaActual: string;
  nuevoTipoRuta: string;
  nuevoCentroCosto: string;
  motivo: string;
}): Promise<ResultadoCorreccionMasiva> {
  const perfil = await requireRole(["ADMIN", "OPERADOR_TRANSPORTE"]);
  if (!datos.motivo.trim()) return { ok: false, error: "El motivo es obligatorio." };

  const nuevoTipoRuta = datos.nuevoTipoRuta.trim().toUpperCase();
  const nuevoCentroCosto = datos.nuevoCentroCosto.trim().toUpperCase();

  const supabase = await createClient();
  // Los ids se reúnen todos antes de modificar: la corrección cambia el mismo
  // campo por el que se filtra, y paginar mientras se modifica saltaría filas.
  let odts: { id: string; tipo_ruta: string | null }[];
  try {
    odts = await obtenerTodasLasFilas((desde, hasta) =>
      supabase
        .from("odt")
        .select("id, tipo_ruta")
        .eq("periodo_id", datos.periodoId)
        .eq("tipo_ruta", datos.tipoRutaActual)
        .order("id")
        .range(desde, hasta),
    );
  } catch {
    return { ok: false, error: "No se pudo buscar las ODT." };
  }
  if (odts.length === 0) return { ok: true, afectadas: 0 };

  const ids: string[] = [];
  let errorHistorial = false;
  for (const grupo of enLotes(enLotes(odts, TAMANO_LOTE_IDS), CONCURRENCIA_CORRECCION)) {
    await Promise.all(
      grupo.map(async (lote) => {
        const idsLote = lote.map((o) => o.id);
        const { error } = await supabase
          .from("odt")
          .update({ tipo_ruta: nuevoTipoRuta, centro_costo_final: nuevoCentroCosto })
          .in("id", idsLote);
        if (error) return;
        ids.push(...idsLote);
        const { error: errorInsert } = await supabase.from("odt_correccion").insert(
          lote.map((o) => ({
            odt_id: o.id,
            campo: "tipo_ruta",
            valor_anterior: o.tipo_ruta,
            valor_nuevo: nuevoTipoRuta,
            motivo: datos.motivo,
            usuario: perfil.userId,
          })),
        );
        if (errorInsert) errorHistorial = true;
      }),
    );
  }
  if (ids.length === 0) return { ok: false, error: "No se pudo aplicar la corrección masiva." };

  const { error: errorGenerar } = await supabase.rpc("generar_prefacturas_periodo", {
    p_periodo_id: datos.periodoId,
  });

  let prefacturaIdsAfectadas: string[] = [];
  let errorMarcar = false;
  try {
    prefacturaIdsAfectadas = await marcarRequierenRegenerarEnBloque(ids);
  } catch {
    errorMarcar = true;
  }

  revalidatePath("/control-placa");
  revalidatePath("/prefacturas");
  for (const id of prefacturaIdsAfectadas) revalidatePath(`/prefacturas/${id}`);

  const avisos: string[] = [];
  if (ids.length < odts.length) avisos.push("Vuelve a aplicar la corrección para completar las que faltan.");
  if (errorGenerar) avisos.push('Pulsa "Generar prefacturas del período" para actualizarlas.');
  if (errorMarcar) avisos.push("Regenera los PDF del período: no se pudo marcar cuáles cambiaron.");
  if (errorHistorial) avisos.push("No se pudo guardar el motivo de todas las correcciones.");
  if (avisos.length > 0) {
    return {
      ok: false,
      afectadas: ids.length,
      error: `Se corrigieron ${ids.length} de ${odts.length} ODT. ${avisos.join(" ")}`,
    };
  }
  return { ok: true, afectadas: ids.length };
}
