import { beforeEach, describe, expect, it, vi } from "vitest";
import * as XLSX from "xlsx";

type Fila = Record<string, unknown>;

let tablas: Record<string, Fila[]>;
let fallaOdt: boolean;
let subido: Buffer | null;

// Imita el tope de 1000 filas por respuesta de PostgREST.
function consulta(tabla: string) {
  const filtros: ((f: Fila) => boolean)[] = [];
  let rango: [number, number] = [0, 999];
  let valores: Fila | null = null;
  const filas = () => tablas[tabla]!.filter((f) => filtros.every((cumple) => cumple(f)));
  const q = {
    select: () => q,
    order: () => q,
    eq: (c: string, v: unknown) => (filtros.push((f) => f[c] === v), q),
    range: (a: number, b: number) => ((rango = [a, b]), q),
    maybeSingle: async () => ({ data: filas()[0] ?? null, error: null }),
    update: (v: Fila) => ((valores = v), q),
    insert: async (v: Fila | Fila[]) => (tablas[tabla]!.push(...[v].flat()), { error: null }),
    then: (ok: (r: unknown) => unknown) => {
      if (valores) for (const f of filas()) Object.assign(f, valores);
      const falla = tabla === "odt" && fallaOdt && rango[0] > 0;
      const data = filas().slice(rango[0], Math.min(rango[1] + 1, rango[0] + 1000));
      return Promise.resolve(
        falla ? { data: null, error: { message: "falla" } } : { data, error: null },
      ).then(ok);
    },
  };
  return q;
}

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/roles", () => ({ requireRole: async () => ({ userId: "u1" }) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    from: consulta,
    storage: { from: () => ({ upload: async (_: string, b: Buffer) => ((subido = b), { error: null }) }) },
  }),
}));

import { archivarPeriodoAction } from "@/lib/periodos/actions";

const TOTAL = 2300;

beforeEach(() => {
  fallaOdt = false;
  subido = null;
  tablas = {
    periodo: [{ id: "per", numero: 4, estado: "CERRADO" }],
    odt: Array.from({ length: TOTAL }, (_, i) => ({
      id: `${i}`,
      guia: `G${i}`,
      periodo_id: "per",
      valor: 1,
    })),
    prefactura: [],
    archivo_periodo: [],
    odt_indice_historico: [{ guia: "G0", periodo_id: "per" }],
  };
});

describe("archivarPeriodoAction", () => {
  it("guarda todas las ODT en el Excel y completa el índice sin repetir guías", async () => {
    expect(await archivarPeriodoAction("per")).toEqual({ ok: true });
    const filas = XLSX.utils.sheet_to_json<Fila>(XLSX.read(subido!).Sheets["ODT"]!);
    expect(new Set(filas.map((f) => f["Guía"])).size).toBe(TOTAL);
    expect(tablas.odt_indice_historico).toHaveLength(TOTAL);
    expect(tablas.archivo_periodo![0]!.filas).toBe(TOTAL);
    expect(tablas.periodo![0]!.estado).toBe("ARCHIVADO");
  });

  it("no archiva si no pudo leer todas las ODT", async () => {
    fallaOdt = true;
    expect((await archivarPeriodoAction("per")).ok).toBe(false);
    expect(subido).toBeNull();
    expect(tablas.periodo![0]!.estado).toBe("CERRADO");
  });
});
