import "server-only";
import { query } from "@/lib/db";

// Inversiones en mobiliario y puesta a punto (capex) por unidad y mes de pago.
// No entran en el NOI: su coste entra repartido como "amortizacion" en
// cost_rows (lib/opex.ts). Aqui queda el pago real, para el P&L hasta caja.

let lista: Promise<void> | null = null;

export function asegurarTablaCapex(): Promise<void> {
  if (!lista) {
    lista = query(
      `CREATE TABLE IF NOT EXISTS capex_rows (
         id            BIGSERIAL PRIMARY KEY,
         unidad        TEXT NOT NULL,          -- nickname de Guesty
         mes           TEXT NOT NULL,          -- YYYY-MM del pago
         concepto      TEXT,
         importe_eur   NUMERIC(14,2) NOT NULL,
         meses_amortizacion INTEGER NOT NULL,
         motivo        TEXT,                   -- por que es capex
         origen        TEXT NOT NULL,
         created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    )
      .then(() => undefined)
      .catch((e) => {
        lista = null;
        throw e;
      });
  }
  return lista;
}

/** Capex pagado por unidad y mes (clave nickname|mes). Vacio si la tabla no esta. */
export async function capexPorUnidadMes(meses: string[]): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  try {
    await asegurarTablaCapex();
    const rows = await query<{ unidad: string; mes: string; importe: number }>(
      `SELECT unidad, mes, SUM(importe_eur)::float AS importe
       FROM capex_rows WHERE mes = ANY($1) GROUP BY unidad, mes`,
      [meses],
    );
    for (const r of rows) m.set(`${r.unidad}|${r.mes}`, r.importe);
  } catch {
    // Sin tabla (o sin permisos para crearla): sin capex, no rompe el P&L.
  }
  return m;
}
