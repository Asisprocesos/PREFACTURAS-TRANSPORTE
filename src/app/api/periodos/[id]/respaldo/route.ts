import * as XLSX from "xlsx";

import { requireRole } from "@/lib/auth/roles";
import { consultarPorLotes, enLotes } from "@/lib/consultas";
import { crearZipPrefacturas } from "@/lib/correo/zip";
import { obtenerNovedadesPeriodoCompleto, obtenerOdtPeriodoCompleto } from "@/lib/periodos/queries";
import { filasPrefacturas } from "@/lib/reportes/generar";
import { obtenerPrefacturasReporte } from "@/lib/reportes/queries";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
// Igual que /api/repositorio/zip: cientos de PDF a descargar y comprimir
// puede tardar bastante más que una respuesta normal.
export const maxDuration = 300;

const CONCURRENCIA_DESCARGA = 20;

/**
 * Respaldo completo de un período, para descargar ANTES de "Purgar período"
 * (ver purgarPeriodoAction en lib/periodos/actions.ts) — a diferencia de
 * "Archivar", que solo exporta un resumen y nunca borra nada, esto es el
 * único registro que va a quedar después de borrar de verdad, así que usa
 * consultas sin tope (obtenerOdtPeriodoCompleto/obtenerNovedadesPeriodoCompleto,
 * paginadas) en vez de los helpers con límite de seguridad que usa Archivar.
 * Incluye Excel (Prefacturas + ODT + Novedades) y el PDF VIGENTE de cada
 * prefactura, todo en un solo ZIP. Si algún PDF no se pudo descargar, el ZIP
 * lo dice en su nombre y adentro lista cuáles faltan.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  await requireRole(["ADMIN"]);
  const { id: periodoId } = await params;

  const supabase = await createClient();

  const { data: periodo } = await supabase
    .from("periodo")
    .select("nombre, estado")
    .eq("id", periodoId)
    .maybeSingle();
  if (!periodo) return Response.json({ error: "Período no encontrado." }, { status: 404 });
  if (periodo.estado !== "CERRADO" && periodo.estado !== "ARCHIVADO") {
    return Response.json(
      { error: "Solo se puede generar el respaldo de un período CERRADO o ARCHIVADO." },
      { status: 400 },
    );
  }

  const [prefacturas, odt, novedades] = await Promise.all([
    obtenerPrefacturasReporte(periodoId),
    obtenerOdtPeriodoCompleto(periodoId),
    obtenerNovedadesPeriodoCompleto(periodoId),
  ]);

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
  XLSX.utils.book_append_sheet(
    libro,
    XLSX.utils.json_to_sheet(
      novedades.map((n) => ({
        Placa: n.placa ?? "",
        Guía: n.guia ?? "",
        Severidad: n.severidad,
        Estado: n.estado,
        Mensaje: n.mensaje,
        "Acción sugerida": n.accion_sugerida ?? "",
        Resolución: n.resolucion ?? "",
      })),
    ),
    "Novedades",
  );
  const excelBuffer = XLSX.write(libro, { type: "buffer", bookType: "xlsx" }) as Buffer;

  const documentos = await consultarPorLotes(
    prefacturas.map((p) => p.id),
    (lote, desde, hasta) =>
      supabase
        .from("documento_pdf")
        .select("storage_key, nombre_archivo")
        .in("prefactura_id", lote)
        .eq("estado", "VIGENTE")
        .order("id")
        .range(desde, hasta),
  );

  const archivos: { nombreArchivo: string; contenido: Buffer }[] = [
    { nombreArchivo: "resumen.xlsx", contenido: excelBuffer },
  ];
  const faltantes: string[] = [];
  for (const lote of enLotes(documentos, CONCURRENCIA_DESCARGA)) {
    const descargados = await Promise.all(
      lote.map(async (doc) => {
        const bucket = supabase.storage.from("prefacturas");
        const blob =
          (await bucket.download(doc.storage_key)).data ?? (await bucket.download(doc.storage_key)).data;
        if (!blob) {
          faltantes.push(doc.nombre_archivo);
          return null;
        }
        return {
          nombreArchivo: `pdfs/${doc.nombre_archivo}`,
          contenido: Buffer.from(await blob.arrayBuffer()),
        };
      }),
    );
    for (const d of descargados) if (d) archivos.push(d);
  }

  if (faltantes.length > 0) {
    archivos.push({
      nombreArchivo: "ATENCION-PDF-FALTANTES.txt",
      contenido: Buffer.from(
        `Este respaldo está INCOMPLETO. No se pudieron descargar estos PDF:\r\n\r\n${faltantes.join("\r\n")}\r\n\r\nNo purgues el período: vuelve a descargar el respaldo.\r\n`,
      ),
    });
  }

  const zipBuffer = await crearZipPrefacturas(archivos);
  const nombreZip = `respaldo-${faltantes.length > 0 ? "INCOMPLETO-" : ""}${(periodo.nombre ?? periodoId).replace(/[^\w.-]+/g, "_")}.zip`;

  return new Response(new Blob([new Uint8Array(zipBuffer)]), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${nombreZip}"`,
    },
  });
}
