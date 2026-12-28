import "server-only";

import { consultarPorLotes, obtenerTodasLasFilas } from "@/lib/consultas";
import { createClient } from "@/lib/supabase/server";
import { nombreTransportista } from "@/lib/transportistas/display";
import type { Database } from "@/types/database.types";

export type PrefacturaReporte = Database["public"]["Tables"]["prefactura"]["Row"] & {
  vehiculo: { placa: string } | null;
  transportista: { razon_social: string; nombre: string | null; ruc: string } | null;
  periodo: { nombre: string } | null;
};

// Tope de seguridad: una prefactura PRINCIPAL es única por (vehículo,
// período) — puede haber además 0..N secundarias/ajuste por placa (ver
// Validación ODT / Escaneo) — así que el máximo real por período está
// acotado con margen por la flota activa; 5000 cubre cualquier volumen
// realista de LAARCOURIER incluso contando ajustes.
const TOPE_FILAS_REPORTE = 5000;

export async function obtenerPrefacturasReporte(
  periodoId: string,
  transportistaId?: string,
): Promise<PrefacturaReporte[]> {
  const supabase = await createClient();
  let query = supabase
    .from("prefactura")
    .select(
      "*, vehiculo:vehiculo_id(placa), transportista:transportista_id(razon_social, nombre, ruc), periodo:periodo_id(nombre)",
    )
    .eq("periodo_id", periodoId)
    .order("created_at", { ascending: true })
    .limit(TOPE_FILAS_REPORTE);
  if (transportistaId) query = query.eq("transportista_id", transportistaId);
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []) as unknown as PrefacturaReporte[];
}

export async function obtenerUltimosErroresEnvio(prefacturaIds: string[]): Promise<Map<string, string>> {
  if (prefacturaIds.length === 0) return new Map();
  const supabase = await createClient();
  const envios = await consultarPorLotes(prefacturaIds, (lote, desde, hasta) =>
    supabase
      .from("envio_correo")
      .select("prefactura_id, error, created_at")
      .in("prefactura_id", lote)
      .eq("estado", "ERROR")
      .order("created_at", { ascending: false })
      .order("id")
      .range(desde, hasta),
  );
  const mapa = new Map<string, string>();
  for (const fila of envios) {
    // prefactura_id es null en los envíos consolidados (ZIP a prefacturas
    // sin correo registrado, ver encolarEnviosAction); esos no aplican acá,
    // que busca el último error por prefactura individual.
    if (fila.prefactura_id && !mapa.has(fila.prefactura_id) && fila.error) {
      mapa.set(fila.prefactura_id, fila.error);
    }
  }
  return mapa;
}

export interface NovedadFueraDePeriodo {
  id: string;
  placa: string | null;
  transportista: string | null;
  periodo: string | null;
  /** Nombre del período (real, existente en la tabla `periodo`) al que corresponde la Fecha Creación de la ODT — null si ningún período registrado cubre esa fecha. */
  periodoReal: string | null;
  valor: number | null;
  facturado: boolean;
  resolucion: string | null;
  estado: string;
}

/**
 * Réplica de la hoja REZAGOS del Excel original: ODT cuya fecha de creación
 * cayó fuera del rango del período (novedad tipo "fecha fuera de corte").
 * `resolucion` guarda en texto libre la alternativa elegida (mover, rezago,
 * excluir, corregir) porque el modelo no tiene un enum dedicado para eso.
 */
export async function obtenerNovedadesFueraDePeriodo(periodoId: string): Promise<NovedadFueraDePeriodo[]> {
  const supabase = await createClient();
  const data = await obtenerTodasLasFilas((desde, hasta) =>
    supabase
      .from("novedad")
      .select("id, placa, mensaje, resolucion, estado, periodo:periodo_id(nombre), entidad, entidad_id")
      .eq("periodo_id", periodoId)
      .ilike("mensaje", "%fuera del rango del período%")
      .order("created_at", { ascending: true })
      .order("id")
      .range(desde, hasta),
  );

  const filas = data as unknown as {
    id: string;
    placa: string | null;
    resolucion: string | null;
    estado: string;
    periodo: { nombre: string } | null;
    entidad: string;
    entidad_id: string | null;
  }[];

  const odtIds = filas.filter((f) => f.entidad === "odt" && f.entidad_id).map((f) => f.entidad_id!);
  const [odts, detalles, { data: periodos, error: errorPeriodos }] = await Promise.all([
    consultarPorLotes(odtIds, (lote, desde, hasta) =>
      supabase
        .from("odt")
        .select(
          "id, valor_final, valor, fecha_creacion, vehiculo:vehiculo_id(transportista:transportista_id(razon_social, nombre))",
        )
        .in("id", lote)
        .order("id")
        .range(desde, hasta),
    ),
    consultarPorLotes(odtIds, (lote, desde, hasta) =>
      supabase
        .from("prefactura_detalle")
        .select("odt_id")
        .in("odt_id", lote)
        .order("odt_id")
        .order("prefactura_id")
        .range(desde, hasta),
    ),
    supabase.from("periodo").select("nombre, fecha_inicio, fecha_fin"),
  ]);
  if (errorPeriodos) throw errorPeriodos;

  const odtPorId = new Map(
    (
      odts as unknown as {
        id: string;
        valor_final: number | null;
        valor: number;
        fecha_creacion: string;
        vehiculo: { transportista: { razon_social: string; nombre: string | null } | null } | null;
      }[]
    ).map((o) => [o.id, o]),
  );
  const prefacturadas = new Set(detalles.map((d) => d.odt_id));

  function periodoRealParaFecha(fechaCreacion: string | undefined): string | null {
    if (!fechaCreacion) return null;
    const periodo = (periodos ?? []).find(
      (p) => fechaCreacion >= p.fecha_inicio && fechaCreacion <= p.fecha_fin,
    );
    return periodo?.nombre ?? null;
  }

  return filas.map((f) => {
    const odt = f.entidad_id ? odtPorId.get(f.entidad_id) : undefined;
    return {
      id: f.id,
      placa: f.placa,
      transportista: nombreTransportista(odt?.vehiculo?.transportista),
      periodo: f.periodo?.nombre ?? null,
      periodoReal: periodoRealParaFecha(odt?.fecha_creacion),
      valor: odt ? (odt.valor_final ?? odt.valor) : null,
      facturado: f.entidad_id ? prefacturadas.has(f.entidad_id) : false,
      resolucion: f.resolucion,
      estado: f.estado,
    };
  });
}

export interface PlacaSinVehiculo {
  placa: string;
  cantidadOdt: number;
  ultimaFecha: string;
  valorTotal: number;
}

// Mismo tope de seguridad que obtenerPrefacturasReporte: acota el peor caso
// sin depender de una función agregada en la base de datos para un reporte
// que en la práctica solo se usa para armar una carga masiva puntual.
const TOPE_FILAS_PLACAS_SIN_VEHICULO = 5000;

/**
 * ODT del período cuya placa no coincidió con ningún vehículo registrado
 * (vehiculo_id null) — la lista que el operador usa para armar la plantilla
 * de carga masiva de Vehículos con las placas que faltan.
 */
export async function obtenerPlacasSinVehiculo(periodoId: string): Promise<PlacaSinVehiculo[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("odt")
    .select("placa_normalizada, fecha_creacion, valor_final, valor")
    .eq("periodo_id", periodoId)
    .is("vehiculo_id", null)
    .not("placa_normalizada", "is", null)
    .limit(TOPE_FILAS_PLACAS_SIN_VEHICULO);
  if (error) throw error;

  const porPlaca = new Map<string, PlacaSinVehiculo>();
  for (const fila of data ?? []) {
    const placa = fila.placa_normalizada!;
    const valor = fila.valor_final ?? fila.valor ?? 0;
    const existente = porPlaca.get(placa);
    if (!existente) {
      porPlaca.set(placa, { placa, cantidadOdt: 1, ultimaFecha: fila.fecha_creacion, valorTotal: valor });
    } else {
      existente.cantidadOdt += 1;
      existente.valorTotal += valor;
      if (fila.fecha_creacion > existente.ultimaFecha) existente.ultimaFecha = fila.fecha_creacion;
    }
  }

  return [...porPlaca.values()].sort((a, b) => b.cantidadOdt - a.cantidadOdt);
}

export interface PuntoMonto {
  nombre: string;
  monto: number;
  cantidad: number;
}

export async function obtenerResumenCentroCostoCompleto(periodoId: string): Promise<PuntoMonto[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("dashboard_monto_por_centro_costo", {
    p_periodo_id: periodoId,
    p_limite: 500,
  });
  if (error) throw error;
  return (data ?? []).map((f) => ({ nombre: f.centro_costo, monto: f.monto, cantidad: f.cantidad }));
}
