import { describe, expect, it } from "vitest";

import { consultarPorLotes, enLotes, obtenerTodasLasFilas, TAMANO_LOTE_IDS } from "@/lib/consultas";

const ids = (n: number) => Array.from({ length: n }, (_, i) => `id-${i}`);

describe("enLotes", () => {
  it("reparte sin perder elementos", () => {
    expect(enLotes([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(enLotes([], 2)).toEqual([]);
  });
});

describe("obtenerTodasLasFilas", () => {
  it("pide más páginas hasta que una vuelve incompleta", async () => {
    const todas = ids(2300);
    const filas = await obtenerTodasLasFilas(async (desde, hasta) => ({
      data: todas.slice(desde, hasta + 1),
      error: null,
    }));
    expect(filas).toEqual(todas);
  });
});

describe("consultarPorLotes", () => {
  it("consulta todos los ids sin superar el tamaño de lote", async () => {
    const tamanos: number[] = [];
    const filas = await consultarPorLotes(ids(4501), async (lote, desde, hasta) => {
      tamanos.push(lote.length);
      return { data: lote.slice(desde, hasta + 1), error: null };
    });
    expect(filas).toEqual(ids(4501));
    expect(Math.max(...tamanos)).toBeLessThanOrEqual(TAMANO_LOTE_IDS);
  });

  it("lanza si un lote falla, en vez de devolver datos incompletos", async () => {
    await expect(
      consultarPorLotes(ids(500), async (lote) =>
        lote.includes("id-300")
          ? { data: null, error: { message: "URI too long" } }
          : { data: lote, error: null },
      ),
    ).rejects.toThrow("URI too long");
  });
});
