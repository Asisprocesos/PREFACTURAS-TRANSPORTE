import { beforeEach, describe, expect, it, vi } from "vitest";

type Fila = Record<string, unknown>;

const LIMITE_IN = 250;
let tablas: Record<string, Fila[]>;
let fallaLectura: string | null;
let actualizaciones: { tabla: string; valores: Fila; cantidad: number }[];

// Imita lo que importa de PostgREST: tope de 1000 filas por respuesta y
// error cuando el `.in()` lleva demasiados ids para caber en la URL.
function consulta(tabla: string) {
  const filtros: ((f: Fila) => boolean)[] = [];
  let rango: [number, number] = [0, 999];
  let valores: Fila | null = null;
  let error: { message: string } | null = null;
  const q = {
    select: () => q,
    order: () => q,
    eq: (c: string, v: unknown) => (filtros.push((f) => f[c] === v), q),
    is: (c: string, v: unknown) => (filtros.push((f) => (f[c] ?? null) === v), q),
    in: (c: string, v: unknown[]) => {
      if (v.length > LIMITE_IN) error = { message: "URI too long" };
      filtros.push((f) => v.includes(f[c]));
      return q;
    },
    range: (a: number, b: number) => ((rango = [a, b]), q),
    update: (v: Fila) => ((valores = v), q),
    insert: async (filas: Fila[]) => (tablas[tabla]!.push(...filas), { error: null }),
    then: (ok: (r: unknown) => unknown) => {
      if (error || (!valores && fallaLectura === tabla)) {
        return Promise.resolve({ data: null, error: error ?? { message: "falla" } }).then(ok);
      }
      const filas = tablas[tabla]!.filter((f) => filtros.every((cumple) => cumple(f)));
      if (valores) {
        for (const f of filas) Object.assign(f, valores);
        actualizaciones.push({ tabla, valores, cantidad: filas.length });
        return Promise.resolve({ data: null, error: null }).then(ok);
      }
      const data = filas.slice(rango[0], Math.min(rango[1] + 1, rango[0] + 1000)).map((f) => ({ ...f }));
      return Promise.resolve({ data, error: null }).then(ok);
    },
  };
  return q;
}

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/roles", () => ({ requireRole: async () => ({ userId: "u1" }) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ from: consulta, rpc: async () => ({ error: null }) }),
}));

import { corregirOdtMasivoAction, recalcularTotalesPrefacturasDeOdt } from "@/lib/odt/actions";

const TOTAL_ODT = 2300;

beforeEach(() => {
  fallaLectura = null;
  actualizaciones = [];
  const odt = Array.from({ length: TOTAL_ODT }, (_, i) => ({
    id: `o${i}`,
    periodo_id: "per",
    tipo_ruta: "VIEJA",
    valor: 2,
    valor_final: i === 0 ? 5 : null,
  }));
  tablas = {
    odt,
    prefactura_detalle: odt.map((o) => ({ prefactura_id: "p1", odt_id: o.id, odt: o })),
    descuento: [
      { odt_id: "o1", valor: 10, deleted_at: null },
      { odt_id: "o2299", valor: 7, deleted_at: null },
      { odt_id: "o2", valor: 99, deleted_at: "2026-12-01" },
    ],
    prefactura: [{ id: "p1", total: 123, estado: "PDF_GENERADO" }],
    documento_pdf: [{ prefactura_id: "p1", estado: "VIGENTE" }],
    odt_correccion: [],
  };
});

describe("recalcularTotalesPrefacturasDeOdt", () => {
  it("suma todas las ODT y descuentos activos de una prefactura muy grande", async () => {
    await recalcularTotalesPrefacturasDeOdt("o0");
    expect(tablas.prefactura![0]).toMatchObject({ total_odt: 4603, total_descuentos: 17, total: 4586 });
  });

  it.each(["prefactura_detalle", "descuento"])(
    "no toca el total si falla la lectura de %s",
    async (tabla) => {
      fallaLectura = tabla;
      await expect(recalcularTotalesPrefacturasDeOdt("o0")).rejects.toThrow();
      expect(tablas.prefactura![0]!.total).toBe(123);
      expect(actualizaciones).toEqual([]);
    },
  );
});

describe("corregirOdtMasivoAction", () => {
  it("corrige todas las ODT, guarda el historial y marca la prefactura", async () => {
    const resultado = await corregirOdtMasivoAction({
      periodoId: "per",
      tipoRutaActual: "VIEJA",
      nuevoTipoRuta: "nueva",
      nuevoCentroCosto: "centro",
      motivo: "prueba",
    });
    expect(resultado).toEqual({ ok: true, afectadas: TOTAL_ODT });
    expect(tablas.odt!.every((o) => o.tipo_ruta === "NUEVA" && o.centro_costo_final === "CENTRO")).toBe(true);
    expect(tablas.odt_correccion).toHaveLength(TOTAL_ODT);
    expect(tablas.prefactura![0]!.estado).toBe("REQUIERE_REGENERAR");
  });
});
