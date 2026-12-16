"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface Resumen {
  ok: boolean;
  grandParsed: number;
  operativo: number;
  excluidoComisiones: number;
  excluidoCapex: number;
  excluidoNoOperativa: number;
  unidadesNoReconocidas: string[];
  categoriasNoMapeadas: string[];
  filasCargadas: number;
  filasEstimadas: number;
  ibarra2Filas: number;
  mesesDetectados: string[];
  formato?: string;
  correcciones?: string[];
  capex?: number;
  margenes?: { unidad: string; brutos: number; noiAntes: number; noiDespues: number }[];
}

function pct(n: number, d: number): string {
  return d > 0 ? `${((n / d) * 100).toFixed(1).replace(".", ",")}%` : "-";
}

function eur(n: number): string {
  return new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(n);
}

export default function OpexUpload() {
  const router = useRouter();
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resumen, setResumen] = useState<Resumen | null>(null);
  const [nombre, setNombre] = useState<string | null>(null);

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setNombre(file.name);
    setError(null);
    setResumen(null);
    setCargando(true);
    try {
      // El .xlsx de Holded va tal cual (binario); CSV y texto, como texto.
      let res: Response;
      if (/\.xlsx$/i.test(file.name)) {
        const form = new FormData();
        form.append("file", file);
        res = await fetch("/api/opex/upload", { method: "POST", body: form });
      } else {
        res = await fetch("/api/opex/upload", {
          method: "POST",
          headers: { "content-type": "text/csv" },
          body: await file.text(),
        });
      }
      const data = await res.json();
      if (res.ok) {
        setResumen(data);
        router.refresh();
      } else {
        setError(data.error || "No se pudo procesar el archivo");
      }
    } catch {
      setError("Error al leer o enviar el archivo");
    } finally {
      setCargando(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <label className="flex w-fit cursor-pointer items-center gap-2 rounded-lg bg-brand px-4 py-2.5 font-medium text-white hover:bg-brand-ink">
        <input
          type="file"
          accept=".xlsx,.csv,.tsv,.txt,text/csv"
          className="hidden"
          onChange={onFile}
          disabled={cargando}
        />
        {cargando ? "Procesando…" : "Subir gastos (Excel de Holded o CSV)"}
      </label>
      {nombre && <p className="text-sm text-muted">Archivo: {nombre}</p>}
      {error && <p className="rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad">{error}</p>}

      {resumen && (
        <div className="rounded-lg border border-line bg-surface-2 p-4 text-sm">
          <p className="mb-2 font-semibold text-ok">Cargado correctamente</p>
          <ul className="space-y-1 text-muted">
            <li>Total en el archivo: <span className="tabular text-ink">{eur(resumen.grandParsed)}</span></li>
            <li>Coste operativo cargado: <span className="tabular text-ink">{eur(resumen.operativo)}</span> ({resumen.filasCargadas} filas)</li>
            <li>Excluido comisiones de canal: {eur(resumen.excluidoComisiones)}</li>
            {resumen.capex !== undefined && resumen.capex > 0 && (
              <li>Inversión reclasificada y amortizada: {eur(resumen.capex)}</li>
            )}
            <li>Excluido capex (adquisición): {eur(resumen.excluidoCapex)}</li>
            <li>Excluido no operativo: {eur(resumen.excluidoNoOperativa)}</li>
            <li>Estimaciones regeneradas: {resumen.filasEstimadas} filas</li>
            <li>Meses detectados: {resumen.mesesDetectados[0]} a {resumen.mesesDetectados[resumen.mesesDetectados.length - 1]}</li>
          </ul>
          {resumen.unidadesNoReconocidas.length > 0 && (
            <p className="mt-2 text-warn">Unidades sin reconocer (no cargadas): {resumen.unidadesNoReconocidas.join(", ")}</p>
          )}
          {resumen.correcciones && resumen.correcciones.length > 0 && (
            <div className="mt-3">
              <p className="font-medium text-ink">Correcciones aplicadas</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-muted">
                {resumen.correcciones.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </div>
          )}
          {resumen.margenes && resumen.margenes.length > 0 && (
            <div className="mt-3">
              <p className="font-medium text-ink">Margen NOI por unidad, meses del archivo</p>
              <div className="scroll-x mt-1">
                <table className="data-table min-w-[420px]">
                  <thead>
                    <tr>
                      <th className="px-2 py-1.5 text-left">Unidad</th>
                      <th className="px-2 py-1.5 text-right">Antes</th>
                      <th className="px-2 py-1.5 text-right">Ahora</th>
                      <th className="px-2 py-1.5 text-right">NOI ahora</th>
                    </tr>
                  </thead>
                  <tbody>
                    {resumen.margenes.map((m) => {
                      const dif = m.brutos > 0 ? ((m.noiDespues - m.noiAntes) / m.brutos) * 100 : 0;
                      return (
                        <tr key={m.unidad}>
                          <td className="px-2 py-1.5 text-left">{m.unidad}</td>
                          <td className="tabular px-2 py-1.5 text-right text-muted">{pct(m.noiAntes, m.brutos)}</td>
                          <td className="tabular px-2 py-1.5 text-right">
                            {pct(m.noiDespues, m.brutos)}
                            {Math.abs(dif) >= 0.05 && (
                              <span className={`ml-1 text-xs ${dif > 0 ? "text-ok" : "text-bad"}`}>
                                ({dif > 0 ? "+" : ""}
                                {dif.toFixed(1).replace(".", ",")} pts)
                              </span>
                            )}
                          </td>
                          <td className="tabular px-2 py-1.5 text-right">{eur(m.noiDespues)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          {resumen.categoriasNoMapeadas.length > 0 && (
            <p className="mt-1 text-warn">Categorías sin mapear: {resumen.categoriasNoMapeadas.join(", ")}</p>
          )}
        </div>
      )}
    </div>
  );
}
