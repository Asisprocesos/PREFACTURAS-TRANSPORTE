import "server-only";

import { createClient } from "@/lib/supabase/server";
import type { Database, EstadoDocumentoPdf } from "@/types/database.types";

export type DocumentoPdf = Database["public"]["Tables"]["documento_pdf"]["Row"];

export interface DocumentoConRelaciones extends DocumentoPdf {
  prefactura: {
    id: string;
    numero: string | null;
    estado: string;
    placa_normalizada: string;
    vehiculo: { placa: string } | null;
    transportista: { razon_social: string; nombre: string | null; ruc: string } | null;
    periodo: { id: string; nombre: string } | null;
  } | null;
}

export interface FiltrosRepositorio {
  anio?: string;
  mes?: string;
  periodoId?: string;
  transportistaId?: string;
  placa?: string;
  numero?: string;
  estadoDocumento?: EstadoDocumentoPdf;
  desde?: string;
  hasta?: string;
}

export interface ListarDocumentosParams extends FiltrosRepositorio {
  pagina: number;
  tamanoPagina: number;
}

/**
 * `documento_pdf` no tiene columnas directas de placa/transportista/período
 * (esos viven en `prefactura`), así que se filtra sobre la relación con
 * `!inner`. No resolver antes los ids para pasarlos en un `IN (...)`: con un
 * período de cientos de prefacturas la URL excede el límite y la pantalla
 * respondía 500.
 */
export async function listarDocumentos({
  pagina,
  tamanoPagina,
  anio,
  mes,
  periodoId,
  transportistaId,
  placa,
  numero,
  estadoDocumento,
  desde,
  hasta,
}: ListarDocumentosParams): Promise<{ filas: DocumentoConRelaciones[]; total: number }> {
  const supabase = await createClient();
  const desdeIdx = (pagina - 1) * tamanoPagina;
  const hastaIdx = desdeIdx + tamanoPagina - 1;

  let query = supabase
    .from("documento_pdf")
    .select(
      "*, prefactura:prefactura_id!inner(id, numero, estado, placa_normalizada, vehiculo:vehiculo_id(placa), transportista:transportista_id(razon_social, nombre, ruc), periodo:periodo_id(id, nombre))",
      { count: "exact" },
    )
    .order("generado_en", { ascending: false })
    .range(desdeIdx, hastaIdx);

  if (periodoId) query = query.eq("prefactura.periodo_id", periodoId);
  if (transportistaId) query = query.eq("prefactura.transportista_id", transportistaId);
  if (numero) query = query.ilike("prefactura.numero", `%${numero}%`);
  if (placa) {
    const placaNorm = placa.toUpperCase().replace(/[-\s]/g, "");
    query = query.ilike("prefactura.placa_normalizada", `%${placaNorm}%`);
  }
  if (estadoDocumento) query = query.eq("estado", estadoDocumento);
  if (anio) query = query.gte("generado_en", `${anio}-01-01`).lt("generado_en", `${Number(anio) + 1}-01-01`);
  if (mes && anio) {
    const mesStr = mes.padStart(2, "0");
    const siguienteMes =
      Number(mes) === 12
        ? `${Number(anio) + 1}-01-01`
        : `${anio}-${String(Number(mes) + 1).padStart(2, "0")}-01`;
    query = query.gte("generado_en", `${anio}-${mesStr}-01`).lt("generado_en", siguienteMes);
  }
  if (desde) query = query.gte("generado_en", desde);
  if (hasta) query = query.lte("generado_en", hasta);

  const { data, error, count } = await query;
  if (error) throw error;
  return { filas: (data ?? []) as unknown as DocumentoConRelaciones[], total: count ?? 0 };
}

export async function listarVersionesPrefactura(prefacturaId: string): Promise<DocumentoPdf[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("documento_pdf")
    .select("*")
    .eq("prefactura_id", prefacturaId)
    .order("version", { ascending: false });
  if (error) throw error;
  return data ?? [];
}
