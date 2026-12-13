import { requireSesion } from "@/lib/session";
import AppShell from "@/components/shell/AppShell";
import { Card, CardHeader } from "@/components/ui";
import OpexUpload from "@/components/OpexUpload";
import { estadoDatos, mesPorDefecto } from "@/lib/metrics";

export const dynamic = "force-dynamic";

export default async function OpexPage() {
  await requireSesion();
  const mes = mesPorDefecto();
  let estado;
  try {
    estado = await estadoDatos();
  } catch {
    estado = { ultimoExito: null, ultimoLog: null };
  }

  return (
    <AppShell
      titulo="Subir gastos"
      subtitulo="Actualiza el opex de la cartera con el Excel de gastos"
      estado={estado}
      mes={mes}
      ancho="estrecho"
    >
      <Card>
        <CardHeader
          titulo="Archivo de gastos"
          descripcion="El Excel de gastos de Holded tal cual (.xlsx), o un CSV"
        />
        <ul className="mb-5 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-muted">
          <li>
            Excel de Holded: se lee la hoja del mayor (Fecha, Importe, Tags y Concepto). Sustituye
            cualquier carga anterior de los meses que contiene.
          </li>
          <li>
            CSV: el Excel histórico por bloques o el formato mensual (Unidad, Categoría y un mes por
            columna). Cada formato reemplaza solo su propia carga anterior.
          </li>
          <li>
            Se mapean las categorías, se excluyen comisiones de canal y capex, y se regeneran las
            estimaciones de los meses sin datos. Las correcciones aplicadas se listan al cargar.
          </li>
        </ul>
        <OpexUpload />
      </Card>
    </AppShell>
  );
}
