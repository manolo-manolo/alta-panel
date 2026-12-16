import type { TipoUnidad } from "@/lib/config";

// Condiciones de explotacion por unidad que no estan en Guesty ni en Ajustes.
// Se casan por nombre (nickname o nombre a mostrar, en forma compacta, por
// igualdad o prefijo unico). Ajustes tiene prioridad para el tipo.
//
// Revenue share: AltaHomes cobra la reserva entera y paga al propietario un
// porcentaje del alojamiento neto de la comision del canal. Ese pago se
// registra cada mes como coste de "alquiler" (lib/opex.ts).

export interface ContratoUnidad {
  claves: string[]; // forma compacta: minusculas, sin acentos ni simbolos
  tipo: TipoUnidad;
  repartoPropietario?: number; // fraccion del alojamiento neto para el propietario
  nota?: string;
}

export const CONTRATOS: ContratoUnidad[] = [
  { claves: ["ibarra2"], tipo: "master_lease", repartoPropietario: 0.75 },
  {
    claves: ["coris"],
    tipo: "master_lease",
    repartoPropietario: 0.75,
    nota: "Gestionada: AltaHomes se queda el 25% (por confirmar).",
  },
  { claves: ["colina"], tipo: "propiedad" },
];

export function compactarNombre(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

/** Contrato de una unidad por su nickname o nombre a mostrar. */
export function contratoDe(...nombres: (string | null | undefined)[]): ContratoUnidad | null {
  const ks = nombres.filter((n): n is string => !!n).map(compactarNombre);
  for (const c of CONTRATOS) {
    for (const k of ks) {
      // Igual, o la clave seguida solo de digitos ("coris" ~ "coris3").
      if (c.claves.some((cl) => k === cl || (k.startsWith(cl) && /^\d+$/.test(k.slice(cl.length))))) {
        return c;
      }
    }
  }
  return null;
}
