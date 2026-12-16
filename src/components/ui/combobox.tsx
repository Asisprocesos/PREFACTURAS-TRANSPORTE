"use client";

import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronsUpDown } from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { cn } from "@/lib/utils";

export interface OpcionCombobox {
  valor: string;
  etiqueta: string;
  /** Texto adicional para filtrar (ej. RUC) que no se muestra en la etiqueta pero sí cuenta al buscar. */
  textoBusqueda?: string;
}

/**
 * Select con búsqueda por tipeo, para listas largas (transportistas, etc.)
 * donde un <select> nativo obliga a desplazarse una por una. No depende de
 * ningún ancho de CSS "mágico" de Radix: mide el trigger con un ref y lo
 * aplica al contenido, para que el desplegable quede del mismo ancho.
 */
export function Combobox({
  opciones,
  valor,
  onCambiar,
  placeholder = "Buscar...",
  vacio = "Sin asignar",
  disabled,
  id,
}: {
  opciones: OpcionCombobox[];
  valor: string;
  onCambiar: (valor: string) => void;
  placeholder?: string;
  vacio?: string;
  disabled?: boolean;
  id?: string;
}) {
  const [abierto, setAbierto] = useState(false);
  const [busqueda, setBusqueda] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [anchoTrigger, setAnchoTrigger] = useState<number>();

  const opcionActual = opciones.find((o) => o.valor === valor);

  const filtradas = useMemo(() => {
    const termino = busqueda.trim().toLowerCase();
    if (!termino) return opciones;
    return opciones.filter((o) => `${o.etiqueta} ${o.textoBusqueda ?? ""}`.toLowerCase().includes(termino));
  }, [opciones, busqueda]);

  function manejarCambioAbierto(nuevoAbierto: boolean) {
    setAbierto(nuevoAbierto);
    if (nuevoAbierto) {
      setAnchoTrigger(triggerRef.current?.offsetWidth);
      setBusqueda("");
    }
  }

  function elegir(nuevoValor: string) {
    onCambiar(nuevoValor);
    setAbierto(false);
  }

  return (
    <Popover.Root open={abierto} onOpenChange={manejarCambioAbierto}>
      <Popover.Trigger asChild>
        <button
          ref={triggerRef}
          id={id}
          type="button"
          disabled={disabled}
          className="flex h-10 w-full items-center justify-between rounded-md border border-input bg-background px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span className={cn("truncate text-left", !opcionActual && "text-muted-foreground")}>
            {opcionActual?.etiqueta ?? vacio}
          </span>
          <ChevronsUpDown className="h-4 w-4 shrink-0 opacity-50" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          style={{ width: anchoTrigger }}
          className="bg-popover text-popover-foreground z-50 overflow-hidden rounded-md border shadow-md"
        >
          <div className="border-b p-2">
            <input
              autoFocus
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
              placeholder={placeholder}
              className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
            />
          </div>
          <ul className="max-h-64 overflow-y-auto p-1 text-sm">
            <li>
              <button
                type="button"
                onClick={() => elegir("")}
                className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-accent"
              >
                <Check className={cn("h-4 w-4 shrink-0", valor === "" ? "opacity-100" : "opacity-0")} />
                <span className="truncate">{vacio}</span>
              </button>
            </li>
            {filtradas.length === 0 ? (
              <li className="px-2 py-1.5 text-muted-foreground">Sin resultados.</li>
            ) : (
              filtradas.map((o) => (
                <li key={o.valor}>
                  <button
                    type="button"
                    onClick={() => elegir(o.valor)}
                    className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-accent"
                  >
                    <Check
                      className={cn("h-4 w-4 shrink-0", valor === o.valor ? "opacity-100" : "opacity-0")}
                    />
                    <span className="truncate">{o.etiqueta}</span>
                  </button>
                </li>
              ))
            )}
          </ul>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
