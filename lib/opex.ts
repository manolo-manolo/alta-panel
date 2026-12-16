import "server-only";
import type { PoolClient } from "pg";
import { query, withTransaction } from "@/lib/db";
import { parseCsv } from "@/lib/sheets";
import { mapCategoria, normalizarNombre } from "@/lib/expense-map";
import { fechaExcel, leerXlsx, type Hoja } from "@/lib/xlsx";
import { contratoDe } from "@/lib/unit-contracts";
import { CATEGORIAS_FIJAS, CATEGORIAS_VARIABLES } from "@/lib/config";
import { asegurarTablaCapex } from "@/lib/capex";

// Origenes que contienen costes REALES (no estimados).
const REAL_ORIGENES = ["opex-excel", "opex-v2", "holded"];

/** Forma compacta para casar nombres de unidad: minusculas, sin acentos ni simbolos. */
function compactar(s: string): string {
  return normalizarNombre(s).replace(/[^a-z0-9]/g, "");
}

/**
 * Importacion del Opex desde el CSV pivot que mantiene el equipo.
 * Detecta anos y meses dinamicamente (fila de anos + fila de meses), mapea las
 * categorias, excluye comisiones de canal y capex, reparte "General" por coste,
 * carga los costes reales y regenera estimaciones e Ibarra 2.
 */

// Nombre de unidad en el Excel -> nickname de Guesty (o marcador especial).
const UNIT_MAP: Record<string, string> = {
  "benalmadena": "MMenaPalma1B1234",
  "general": "__GENERAL__",
  "heroe de sostoa": "HeroedeSostoa311306",
  "igueldo": "PIgueldo1090A",
  "mendiru": "PintorCRoldán1C1017",
  "ibarra": "Ibarra",
  "moreno masson": "MorenoMasson6",
  "capuchinos": "__EXCLUDE__",
  "alferez beltran": "Alférez Beltrán",
};

const MES_ACTUAL_FALLBACK = "2026-07";

interface Fila { unidad: string; mes: string; categoria: string; concepto: string; importe: number; }

export interface MargenUnidad {
  unidad: string;
  brutos: number; // ingresos brutos de los meses cargados
  noiAntes: number;
  noiDespues: number;
}

export interface ResumenOpex {
  ok: boolean;
  formato: "pivot" | "mensual" | "holded";
  correcciones?: string[];
  capex?: number; // reclasificado como inversion y amortizado
  margenes?: MargenUnidad[]; // por unidad, meses del archivo, antes y despues de cargar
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
  error?: string;
}

function num(cell: string): number {
  const s = (cell ?? "").replace(/["€\s]/g, "").replace(/,/g, "");
  if (s === "") return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function pad(n: number): string { return String(n).padStart(2, "0"); }

/** Detecta columnas -> mes leyendo la fila de anos y la de meses. */
function columnasMes(rows: string[][], headerIdx: number): { col: number; mes: string }[] {
  const yearRow = rows[headerIdx - 1] ?? [];
  const monthRow = rows[headerIdx] ?? [];
  const cols: { col: number; mes: string }[] = [];
  let year = "";
  const maxCol = Math.max(yearRow.length, monthRow.length);
  for (let col = 1; col < maxCol; col++) {
    const yc = (yearRow[col] ?? "").trim();
    if (/^20\d\d$/.test(yc)) year = yc;
    const mc = (monthRow[col] ?? "").trim();
    const mn = Number(mc);
    if (year && Number.isInteger(mn) && mn >= 1 && mn <= 12) {
      cols.push({ col, mes: `${year}-${pad(mn)}` });
    }
  }
  return cols;
}

interface ParseResult {
  filas: Fila[];
  general: Record<string, number>;
  excl: { comision: number; capex: number; noOperativa: number };
  unidadesNoReconocidas: Set<string>;
  categoriasNoMapeadas: Set<string>;
  grandParsed: number;
  meses: string[];
}

export function parseOpex(csvText: string): ParseResult {
  const rows = parseCsv(csvText);
  const headerIdx = rows.findIndex((r) => (r[0] ?? "").trim().toLowerCase() === "row labels");
  if (headerIdx < 0) throw new Error("No se encontro la fila de cabecera 'Row Labels'");
  const monthCols = columnasMes(rows, headerIdx);
  if (monthCols.length === 0) throw new Error("No se detectaron columnas de meses");

  const filas: Fila[] = [];
  const general: Record<string, number> = {};
  const excl = { comision: 0, capex: 0, noOperativa: 0 };
  const unidadesNoReconocidas = new Set<string>();
  const categoriasNoMapeadas = new Set<string>();
  let grandParsed = 0;

  let unit: string | null = null;
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const label = (rows[i][0] ?? "").trim();
    if (label === "") continue;
    if (label.toLowerCase() === "grand total") break;

    const m = mapCategoria(label);
    const esCategoria = m.categoria !== null || m.excluir !== null;

    if (!esCategoria) {
      // Cabecera de unidad
      const key = normalizarNombre(label);
      const nick = UNIT_MAP[key];
      if (!nick) { unit = "__UNKNOWN__"; unidadesNoReconocidas.add(label); continue; }
      unit = nick;
      if (nick === "__GENERAL__") {
        for (const { col, mes } of monthCols) {
          const v = num(rows[i][col]);
          if (v) { general[mes] = (general[mes] ?? 0) + v; grandParsed += v; }
        }
      }
      continue;
    }

    // Fila de categoria
    if (!unit || unit === "__GENERAL__") continue;
    for (const { col, mes } of monthCols) {
      const v = num(rows[i][col]);
      if (!v) continue;
      grandParsed += v;
      if (unit === "__EXCLUDE__" || unit === "__UNKNOWN__") { excl.noOperativa += v; continue; }
      if (m.excluir === "comision") { excl.comision += v; continue; }
      if (m.excluir === "capex") { excl.capex += v; continue; }
      if (!m.categoria) { categoriasNoMapeadas.add(label); continue; }
      filas.push({ unidad: unit, mes, categoria: m.categoria, concepto: label, importe: v });
    }
  }

  // Reparto de General por coste operativo de cada unidad ese mes
  const costeUnidadMes: Record<string, Record<string, number>> = {};
  for (const r of filas) {
    (costeUnidadMes[r.mes] ??= {});
    costeUnidadMes[r.mes][r.unidad] = (costeUnidadMes[r.mes][r.unidad] ?? 0) + r.importe;
  }
  for (const [mes, total] of Object.entries(general)) {
    const porUnidad = costeUnidadMes[mes] ?? {};
    const suma = Object.values(porUnidad).reduce((a, b) => a + b, 0);
    if (suma <= 0) continue;
    for (const [u, cst] of Object.entries(porUnidad)) {
      filas.push({ unidad: u, mes, categoria: "gestion", concepto: "General (prorrateado)", importe: (total * cst) / suma });
    }
  }

  return {
    filas, general, excl, unidadesNoReconocidas, categoriasNoMapeadas, grandParsed,
    meses: monthCols.map((c) => c.mes),
  };
}

// --- Formato v2 (mensual): Unidad | Categoria | Jan-26 | Feb-26 | ... ---

const MES_ABREV: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  ene: 1, abr: 4, ago: 8, dic: 12,
};

function parseMesHeader(raw: string): string | null {
  const s = raw.trim().toLowerCase();
  let m = s.match(/^([a-z]{3})[-\s]?(\d{2}|\d{4})$/);
  if (m && MES_ABREV[m[1]]) {
    const y = m[2].length === 2 ? `20${m[2]}` : m[2];
    return `${y}-${pad(MES_ABREV[m[1]])}`;
  }
  m = s.match(/^(\d{4})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}`;
  return null;
}

function numV2(cell: string): number {
  let s = (cell ?? "").replace(/["€\s]/g, "");
  if (s === "") return 0;
  if (s.includes(",") && !s.includes(".")) s = s.replace(",", ".");
  else s = s.replace(/,(?=\d{3}\b)/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

/** True si el texto parece el formato mensual v2 (cabecera Unidad/Categoria). */
export function esFormatoV2(text: string): boolean {
  const primera = (text.split(/\r?\n/, 1)[0] ?? "").toLowerCase();
  return primera.includes("unidad") && primera.includes("categoria");
}

/**
 * Parsea el formato mensual v2. `resolverCompacto` mapea la forma compacta del
 * nombre de unidad del archivo al nickname canonico de Guesty.
 */
export function parseOpexV2(
  text: string,
  resolverCompacto: Map<string, string>,
): ParseResult {
  const usaTab = (text.split(/\r?\n/, 1)[0] ?? "").includes("\t");
  const rows: string[][] = usaTab
    ? text.split(/\r?\n/).filter((l) => l.trim() !== "").map((l) => l.split("\t"))
    : parseCsv(text);
  if (rows.length < 2) throw new Error("Archivo vacío o sin filas de datos");

  const header = rows[0];
  const monthCols: { col: number; mes: string }[] = [];
  for (let c = 2; c < header.length; c++) {
    const mes = parseMesHeader(header[c] ?? "");
    if (mes) monthCols.push({ col: c, mes });
  }
  if (monthCols.length === 0) {
    throw new Error("No se detectaron columnas de meses en la cabecera");
  }

  const filas: Fila[] = [];
  const excl = { comision: 0, capex: 0, noOperativa: 0 };
  const unidadesNoReconocidas = new Set<string>();
  const categoriasNoMapeadas = new Set<string>();
  let grandParsed = 0;

  for (let i = 1; i < rows.length; i++) {
    const unidadRaw = (rows[i][0] ?? "").trim();
    const categoriaRaw = (rows[i][1] ?? "").trim();
    if (!unidadRaw || !categoriaRaw) continue;

    const nick = resolverCompacto.get(compactar(unidadRaw));
    const m = mapCategoria(categoriaRaw);

    for (const { col, mes } of monthCols) {
      const v = numV2(rows[i][col]);
      if (!v) continue;
      grandParsed += v;
      if (!nick) { unidadesNoReconocidas.add(unidadRaw); excl.noOperativa += v; continue; }
      if (m.excluir === "comision") { excl.comision += v; continue; }
      if (m.excluir === "capex") { excl.capex += v; continue; }
      if (!m.categoria) { categoriasNoMapeadas.add(categoriaRaw); continue; }
      filas.push({ unidad: nick, mes, categoria: m.categoria, concepto: categoriaRaw, importe: v });
    }
  }

  return {
    filas, general: {}, excl, unidadesNoReconocidas, categoriasNoMapeadas,
    grandParsed, meses: monthCols.map((c) => c.mes),
  };
}

// --- Formato Holded: el libro de gastos exportado de Holded (.xlsx) ---
// Una fila por apunte: Fecha | Importe | Tags (unidad) | Concepto, ademas de
// la descripcion y la cuenta, que sirven para las correcciones.

function claveCabecera(c: unknown): string {
  return normalizarNombre(String(c ?? "")).replace(/[^a-z]/g, "");
}

/** Hoja del libro con la cabecera del mayor de Holded, o null. */
export function hojaHolded(hojas: Hoja[]): { hoja: Hoja; fila: number; col: Record<string, number> } | null {
  for (const hoja of hojas) {
    for (let f = 0; f < Math.min(15, hoja.filas.length); f++) {
      const cab = (hoja.filas[f] ?? []).map(claveCabecera);
      const col = {
        fecha: cab.indexOf("fecha"),
        importe: cab.indexOf("importe"),
        tags: cab.indexOf("tags"),
        concepto: cab.indexOf("concepto"),
        descripcion: cab.indexOf("descripcion"),
        cuenta: cab.indexOf("nombredelacuenta"),
      };
      if (col.fecha >= 0 && col.importe >= 0 && col.tags >= 0 && col.concepto >= 0) {
        return { hoja, fila: f, col };
      }
    }
  }
  return null;
}

/**
 * Correcciones de datos conocidas, aplicadas y listadas en el resumen de la
 * carga (nunca en silencio):
 *  - El alquiler de "Ibarra, 5" es el contrato de Ibarra. Desde agosto de 2026
 *    aparece etiquetado como Ibarra 2, con el mismo importe, mientras Ibarra
 *    sigue operando: se devuelve a Ibarra. Ibarra 2 es un revenue share cuyo
 *    pago al propietario ya calcula la app; cargarlo ahi lo duplicaria.
 *  - Un cobro de limpieza a huespedes registrado como limpieza negativa es un
 *    ingreso que ya llega de Guesty: se excluye para no contarlo dos veces.
 */
function corregir(f: {
  unidad: string;
  concepto: string;
  descripcion: string;
  cuenta: string;
  importe: number;
}): { unidad: string; excluir?: string } {
  const cuenta = normalizarNombre(f.cuenta);
  if (compactar(f.unidad) === "ibarra2" && cuenta.includes("alquiler piso ibarra")) {
    return { unidad: "ibarra" };
  }
  if (
    f.importe < 0 &&
    normalizarNombre(f.concepto).includes("limpieza") &&
    normalizarNombre(f.descripcion).includes("cobro")
  ) {
    return { unidad: f.unidad, excluir: "ingreso de limpieza" };
  }
  return { unidad: f.unidad };
}

/** Resuelve un nombre de unidad: forma compacta exacta o, si es unica, por prefijo. */
function resolverUnidad(raw: string, resolver: Map<string, string>): string | undefined {
  const k = compactar(raw);
  if (!k) return undefined;
  const exacta = resolver.get(k);
  if (exacta) return exacta;
  const candidatos = new Set<string>();
  for (const [clave, nick] of resolver) if (clave.startsWith(k)) candidatos.add(nick);
  return candidatos.size === 1 ? [...candidatos][0] : undefined;
}

function etiquetaMes(mes: string): string {
  const n = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  return `${n[Number(mes.slice(5, 7)) - 1]} ${mes.slice(0, 4)}`;
}

export interface ItemCapex {
  unidad: string;
  mes: string;
  concepto: string;
  importe: number;
  meses: number; // meses de amortizacion
  motivo: string;
}

/** Contexto por unidad (nickname) para clasificar capex. */
export interface ContextoUnidad {
  primeraNoche: string | null; // primera noche vendida: inicio de operacion
  propia: boolean; // en propiedad: 60 meses; resto 36
}

// Conceptos de puesta a punto: capex si son del arranque de la unidad.
const SETUP = /reposicion|reparacion|amenities|otros|mobiliario|muebles/;
// Capex por concepto que se amortiza (antes se excluia sin mas).
const OBRA = /montaje|reforma|puesta a punto|retirada muebles/;
// Una factura de reposicion de este importe o mas es mobiliario, no consumible.
const UMBRAL_MOBILIARIO = 500;

export function parseHolded(
  hojas: Hoja[],
  resolver: Map<string, string>,
  contexto?: Map<string, ContextoUnidad>,
): ParseResult & { correcciones: string[]; capex: ItemCapex[] } {
  const h = hojaHolded(hojas);
  if (!h) throw new Error("No se encontró el mayor de Holded (columnas Fecha, Importe, Tags y Concepto)");
  const { hoja, fila, col } = h;

  const acc = new Map<string, Fila>();
  const capexAcc = new Map<string, ItemCapex>();
  const excl = { comision: 0, capex: 0, noOperativa: 0 };
  const unidadesNoReconocidas = new Set<string>();
  const categoriasNoMapeadas = new Set<string>();
  const meses = new Set<string>();
  const retag = new Map<string, number>(); // mes -> importe
  const ingresos: string[] = [];
  let grandParsed = 0;

  // Primer mes del archivo (para saber que unidades arrancan dentro de el).
  let primerMesArchivo = "9999-99";
  for (let i = fila + 1; i < hoja.filas.length; i++) {
    const fv = hoja.filas[i]?.[col.fecha];
    const f = typeof fv === "number" ? fechaExcel(fv) : typeof fv === "string" ? fv.slice(0, 10) : "";
    if (/^\d{4}-\d{2}/.test(f) && f.slice(0, 7) < primerMesArchivo) primerMesArchivo = f.slice(0, 7);
  }

  for (let i = fila + 1; i < hoja.filas.length; i++) {
    const r = hoja.filas[i] ?? [];
    const fv = r[col.fecha];
    const fecha =
      typeof fv === "number" ? fechaExcel(fv) : typeof fv === "string" && /^\d{4}-\d{2}/.test(fv) ? fv.slice(0, 10) : null;
    const importe = typeof r[col.importe] === "number" ? (r[col.importe] as number) : Number(r[col.importe] ?? NaN);
    const tag = String(r[col.tags] ?? "").trim();
    const concepto = String(r[col.concepto] ?? "").trim();
    if (!fecha || !Number.isFinite(importe) || importe === 0 || !concepto) continue;
    const mes = fecha.slice(0, 7);
    meses.add(mes);
    grandParsed += importe;

    const desc = col.descripcion >= 0 ? String(r[col.descripcion] ?? "") : "";
    const cuenta = col.cuenta >= 0 ? String(r[col.cuenta] ?? "") : "";
    const c = corregir({ unidad: tag, concepto, descripcion: desc, cuenta, importe });
    if (c.excluir) {
      excl.noOperativa += importe;
      ingresos.push(`${tag} ${etiquetaMes(mes)}: ${Math.round(importe)} € (${c.excluir})`);
      continue;
    }
    if (c.unidad !== tag) retag.set(mes, (retag.get(mes) ?? 0) + importe);

    const m = mapCategoria(concepto);
    if (m.excluir === "comision") { excl.comision += importe; continue; }
    const nick = resolverUnidad(c.unidad, resolver);
    const nc = normalizarNombre(concepto);
    let motivo: string | null = null;
    if (m.excluir === "capex") {
      // Obra y montaje se amortizan; el resto (notaria, registro...) es coste
      // de adquisicion y queda fuera, como hasta ahora.
      if (nick && OBRA.test(nc)) motivo = "obra o montaje";
      else { excl.capex += importe; continue; }
    }
    if (!nick) { unidadesNoReconocidas.add(tag || "(sin etiqueta)"); excl.noOperativa += importe; continue; }
    const ctx = contexto?.get(nick);
    if (!motivo && ctx && importe > 0 && SETUP.test(nc)) {
      const primerMes = ctx.primeraNoche ? ctx.primeraNoche.slice(0, 7) : null;
      // Puesta en marcha solo si la unidad arranco dentro del periodo del
      // archivo (o aun no ha vendido): hasta su primer mes de operacion.
      const arrancaEnArchivo = primerMes === null || primerMes > primerMesArchivo;
      if (arrancaEnArchivo && (primerMes === null || mes <= primerMes)) motivo = "puesta en marcha";
      else if (nc.includes("reposicion") && importe >= UMBRAL_MOBILIARIO) motivo = "mobiliario";
    }
    if (motivo) {
      const meses = ctx?.propia ? 60 : 36;
      const kc = `${nick}|${mes}|${concepto}|${motivo}`;
      const prevC = capexAcc.get(kc);
      if (prevC) prevC.importe += importe;
      else capexAcc.set(kc, { unidad: nick, mes, concepto, importe, meses, motivo });
      continue;
    }
    if (!m.categoria) { categoriasNoMapeadas.add(concepto); continue; }
    const k = `${nick}|${mes}|${m.categoria}|${concepto}`;
    const prev = acc.get(k);
    if (prev) prev.importe += importe;
    else acc.set(k, { unidad: nick, mes, categoria: m.categoria, concepto, importe });
  }

  const correcciones: string[] = [];
  if (retag.size) {
    const total = [...retag.values()].reduce((a, b) => a + b, 0);
    correcciones.push(
      `Alquiler de Ibarra, 5 etiquetado como Ibarra 2 (${[...retag.keys()].sort().map(etiquetaMes).join(", ")}; ${Math.round(total)} €) cargado en Ibarra: Ibarra sigue operando y el pago al propietario de Ibarra 2 ya lo calcula la app.`,
    );
  }
  for (const t of ingresos) correcciones.push(`Excluido, ya viene de Guesty: ${t}.`);
  const capex = [...capexAcc.values()];
  const porUnidad = new Map<string, { total: number; motivos: Set<string>; meses: number }>();
  for (const c of capex) {
    const e = porUnidad.get(c.unidad) ?? { total: 0, motivos: new Set<string>(), meses: c.meses };
    e.total += c.importe;
    e.motivos.add(c.motivo);
    porUnidad.set(c.unidad, e);
  }
  for (const [u, e] of porUnidad) {
    correcciones.push(
      `Inversión, no gasto: ${u} ${Math.round(e.total)} € (${[...e.motivos].join(", ")}), amortizada en ${e.meses} meses.`,
    );
  }

  return {
    filas: [...acc.values()].filter((f) => Math.abs(f.importe) >= 0.005),
    general: {},
    excl,
    unidadesNoReconocidas,
    categoriasNoMapeadas,
    grandParsed,
    meses: [...meses].sort(),
    correcciones,
    capex,
  };
}

/** Resolver de unidades desde la BD: forma compacta (nickname o nombre) -> nickname. */
async function resolverDesdeBD(): Promise<Map<string, string>> {
  const listings = await query<{ nickname: string | null; display_name: string | null }>(
    `SELECT l.nickname, s.display_name
     FROM listings l LEFT JOIN unit_settings s ON s.listing_id = l.id`,
  );
  const resolver = new Map<string, string>();
  for (const l of listings) {
    if (!l.nickname) continue;
    resolver.set(compactar(l.nickname), l.nickname);
    if (l.display_name) resolver.set(compactar(l.display_name), l.nickname);
  }
  return resolver;
}

/**
 * Carga el libro de gastos de Holded (.xlsx). Es la fuente mas completa: para
 * los meses que contiene sustituye cualquier carga anterior (Excel historico o
 * formato mensual), asi nada se cuenta dos veces; los demas meses se conservan.
 */
export async function importarHolded(buf: Buffer, mesActual = MES_ACTUAL_FALLBACK): Promise<ResumenOpex> {
  const info = await query<{
    nickname: string | null;
    display_name: string | null;
    tipo: string | null;
    primera: string | null;
  }>(
    `SELECT l.nickname, s.display_name, COALESCE(s.tipo, um.tipo) AS tipo,
            (SELECT MIN(night)::text FROM reservation_nights n WHERE n.listing_id = l.id) AS primera
     FROM listings l
     LEFT JOIN unit_settings s ON s.listing_id = l.id
     LEFT JOIN units_meta um ON um.unidad = l.nickname`,
  );
  const contexto = new Map<string, ContextoUnidad>();
  const nombres = new Map<string, string>();
  for (const l of info) {
    if (!l.nickname) continue;
    const tipo = l.tipo ?? contratoDe(l.nickname, l.display_name)?.tipo ?? null;
    contexto.set(l.nickname, { primeraNoche: l.primera, propia: tipo === "propiedad" });
    nombres.set(l.nickname, l.display_name ?? l.nickname);
  }

  const p = parseHolded(leerXlsx(buf), await resolverDesdeBD(), contexto);
  await asegurarTablaCapex();

  // Amortizacion lineal desde el mes de pago.
  const amort: { mes: string; unidad: string; categoria: string; concepto: string; importe: number; estimado: boolean; origen: string }[] = [];
  for (const c of p.capex) {
    for (let i = 0; i < c.meses; i++) {
      amort.push({
        mes: sumarMeses(c.mes, i),
        unidad: c.unidad,
        categoria: "amortizacion",
        concepto: `Amortización ${c.concepto.toLowerCase()} (${etiquetaMes(c.mes)}, ${c.meses} meses)`,
        importe: c.importe / c.meses,
        estimado: false,
        origen: "holded-amort",
      });
    }
  }

  // NOI por unidad en los meses del archivo, para comparar antes y despues.
  const noiPorUnidad = async (client: PoolClient) => {
    const r = await client.query<{ unidad: string; brutos: number; netos: number; costes: number }>(
      `WITH ing AS (
         SELECT l.nickname AS unidad,
                SUM(n.accommodation_eur + n.cleaning_eur)::float AS brutos,
                SUM(n.accommodation_eur + n.cleaning_eur - n.commission_eur)::float AS netos
         FROM reservation_nights n JOIN listings l ON l.id = n.listing_id
         WHERE n.mes = ANY($1) GROUP BY l.nickname
       ), cos AS (
         SELECT unidad, SUM(importe_eur)::float AS costes
         FROM cost_rows WHERE mes = ANY($1) AND categoria = ANY($2) GROUP BY unidad
       )
       SELECT COALESCE(ing.unidad, cos.unidad) AS unidad, COALESCE(brutos,0) AS brutos,
              COALESCE(netos,0) AS netos, COALESCE(costes,0) AS costes
       FROM ing FULL JOIN cos ON cos.unidad = ing.unidad`,
      [p.meses, [...CATEGORIAS_VARIABLES, ...CATEGORIAS_FIJAS]],
    );
    return new Map(r.rows.map((x) => [x.unidad, { brutos: x.brutos, noi: x.netos - x.costes }]));
  };

  let filasEstimadas = 0;
  let ibarra2Filas = 0;
  let antes = new Map<string, { brutos: number; noi: number }>();
  let despues = new Map<string, { brutos: number; noi: number }>();
  await withTransaction(async (client) => {
    antes = await noiPorUnidad(client);
    await client.query(
      `DELETE FROM cost_rows
       WHERE origen IN ('holded', 'holded-amort', 'estimado', 'ibarra2')
          OR (origen IN ('opex-excel', 'opex-v2') AND mes = ANY($1))`,
      [p.meses],
    );
    await client.query("DELETE FROM capex_rows WHERE origen = 'holded'");
    await insertar(client, p.filas.map((r) => ({ ...r, estimado: false, origen: "holded" })));
    for (const c of p.capex) {
      await client.query(
        `INSERT INTO capex_rows (unidad, mes, concepto, importe_eur, meses_amortizacion, motivo, origen)
         VALUES ($1,$2,$3,$4,$5,$6,'holded')`,
        [c.unidad, c.mes, c.concepto, Math.round(c.importe * 100) / 100, c.meses, c.motivo],
      );
    }
    await insertar(client, amort);
    filasEstimadas = await estimar(client, mesActual);
    ibarra2Filas = await ibarra2(client);
    despues = await noiPorUnidad(client);
  });

  const margenes: MargenUnidad[] = [...new Set([...antes.keys(), ...despues.keys()])]
    .filter((u) => nombres.has(u))
    .map((u) => ({
      unidad: nombres.get(u)!,
      brutos: Math.round(despues.get(u)?.brutos ?? antes.get(u)?.brutos ?? 0),
      noiAntes: Math.round(antes.get(u)?.noi ?? 0),
      noiDespues: Math.round(despues.get(u)?.noi ?? 0),
    }))
    .filter((m) => m.brutos > 0)
    .sort((a, b) => a.unidad.localeCompare(b.unidad, "es"));

  return {
    ok: true,
    formato: "holded",
    correcciones: p.correcciones,
    capex: Math.round(p.capex.reduce((a, c) => a + c.importe, 0)),
    margenes,
    grandParsed: Math.round(p.grandParsed),
    operativo: Math.round(p.filas.reduce((a, r) => a + r.importe, 0)),
    excluidoComisiones: Math.round(p.excl.comision),
    excluidoCapex: Math.round(p.excl.capex),
    excluidoNoOperativa: Math.round(p.excl.noOperativa),
    unidadesNoReconocidas: [...p.unidadesNoReconocidas],
    categoriasNoMapeadas: [...p.categoriasNoMapeadas],
    filasCargadas: p.filas.length,
    filasEstimadas,
    ibarra2Filas,
    mesesDetectados: p.meses,
  };
}

async function insertar(client: PoolClient, filas: { mes: string; unidad: string; categoria: string; concepto: string; importe: number; estimado: boolean; origen: string }[]) {
  const chunk = 500;
  for (let i = 0; i < filas.length; i += chunk) {
    const part = filas.slice(i, i + chunk);
    const params: unknown[] = [];
    const tuples: string[] = [];
    for (const r of part) {
      const b = params.length;
      params.push(r.mes, r.unidad, r.categoria, r.concepto, Math.round(r.importe * 100) / 100, r.estimado, r.origen);
      tuples.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7})`);
    }
    await client.query(
      `INSERT INTO cost_rows (mes, unidad, categoria, concepto, importe_eur, estimado, origen) VALUES ${tuples.join(",")}`,
      params,
    );
  }
}

function sumarMeses(mes: string, d: number): string {
  const [y, m] = mes.split("-").map(Number);
  const t = y * 12 + (m - 1) + d;
  return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}`;
}
function rango(desde: string, hasta: string): string[] {
  const out: string[] = []; let c = desde;
  for (let i = 0; i < 60 && c <= hasta; i++) { out.push(c); c = sumarMeses(c, 1); }
  return out;
}

/**
 * Genera estimaciones a nivel de CONCEPTO conservando el nombre real.
 * - Rellena HUECOS: cualquier mes sin datos reales entre el primer mes real de
 *   la unidad y el mes actual (no solo la cola).
 * - Run-rate calculado sobre los ULTIMOS (hasta 6) meses reales, para reflejar
 *   la estructura de costes vigente y no mezclar vocabularios antiguos.
 * - La limpieza se proyecta proporcional al ingreso real de limpieza del mes.
 */
async function estimar(client: PoolClient, mesActual: string): Promise<number> {
  const { rows } = await client.query<{ unidad: string; categoria: string; concepto: string | null; mes: string; importe: number }>(
    `SELECT unidad, categoria, concepto, mes, SUM(importe_eur)::float AS importe
     FROM cost_rows WHERE origen = ANY($1) GROUP BY unidad, categoria, concepto, mes`,
    [REAL_ORIGENES],
  );
  const rev = await client.query<{ unidad: string; mes: string; rev: number }>(
    `SELECT l.nickname AS unidad, n.mes, SUM(n.cleaning_eur)::float AS rev
     FROM reservation_nights n JOIN listings l ON l.id = n.listing_id GROUP BY l.nickname, n.mes`,
  );
  const revMap: Record<string, number> = {};
  for (const r of rev.rows) revMap[`${r.unidad}|${r.mes}`] = r.rev;

  const mesesUnidad: Record<string, Set<string>> = {};
  for (const r of rows) (mesesUnidad[r.unidad] ??= new Set()).add(r.mes);

  const nuevas: { mes: string; unidad: string; categoria: string; concepto: string; importe: number; estimado: boolean; origen: string }[] = [];

  for (const [unidad, meses] of Object.entries(mesesUnidad)) {
    const orden = [...meses].sort();
    // Ventana reciente: ultimos hasta 6 meses reales.
    const recientes = new Set(orden.slice(-6));
    const nRecientes = recientes.size;
    // Meses a estimar: huecos entre el primer mes real y el mes actual.
    const estimarMeses = rango(orden[0], mesActual).filter((m) => !meses.has(m));
    if (!estimarMeses.length) continue;

    // Totales por concepto sobre la ventana reciente.
    const totalConcepto: Record<string, { categoria: string; concepto: string; total: number }> = {};
    let limpTotal = 0, limpRevTotal = 0;
    for (const r of rows) {
      if (r.unidad !== unidad || !recientes.has(r.mes)) continue;
      const concepto = r.concepto ?? r.categoria;
      const k = `${r.categoria}|${concepto}`;
      (totalConcepto[k] ??= { categoria: r.categoria, concepto, total: 0 }).total += r.importe;
      if (r.categoria === "limpieza_extra") {
        const rv = revMap[`${unidad}|${r.mes}`];
        if (rv && rv > 0) { limpTotal += r.importe; limpRevTotal += rv; }
      }
    }
    const ratio = limpRevTotal > 0 ? limpTotal / limpRevTotal : null;
    const limpConceptoTotal = Object.values(totalConcepto)
      .filter((t) => t.categoria === "limpieza_extra")
      .reduce((a, t) => a + t.total, 0);

    for (const { categoria, concepto, total } of Object.values(totalConcepto)) {
      if (categoria === "limpieza_extra" && ratio !== null && limpConceptoTotal > 0) {
        const share = total / limpConceptoTotal;
        for (const mes of estimarMeses) {
          const v = ratio * (revMap[`${unidad}|${mes}`] ?? 0) * share;
          if (Math.abs(v) >= 0.5) nuevas.push({ mes, unidad, categoria, concepto, importe: v, estimado: true, origen: "estimado" });
        }
      } else {
        const media = total / nRecientes;
        if (Math.abs(media) < 0.5) continue;
        for (const mes of estimarMeses) nuevas.push({ mes, unidad, categoria, concepto, importe: media, estimado: true, origen: "estimado" });
      }
    }
  }
  await insertar(client, nuevas);
  return nuevas.length;
}

/**
 * Unidades en revenue share (lib/unit-contracts.ts: Ibarra 2, Coris): no hay
 * renta fija, AltaHomes cobra la reserva y paga al propietario un porcentaje
 *   base = ingreso de alojamiento (sin limpieza) - comision OTA atribuible
 *   pago al propietario = reparto x base (p. ej. 75%; AltaHomes retiene 25%).
 * Ese pago se registra cada mes como coste de "alquiler", calculado sobre el
 * ingreso real de la unidad. La limpieza (ingreso y coste) y el resto de opex
 * quedan integros en nuestro P&L. Origen "ibarra2" por compatibilidad.
 * Solo Ibarra 2: para meses antiguos sin costes propios se replica el perfil
 * operativo de Ibarra (sin alquiler) como estimacion.
 */
async function ibarra2(client: PoolClient): Promise<number> {
  const lr = await client.query<{ id: string; nickname: string | null; display_name: string | null }>(
    `SELECT l.id, l.nickname, s.display_name
     FROM listings l LEFT JOIN unit_settings s ON s.listing_id = l.id`,
  );
  let filas = 0;
  const nuevas: { mes: string; unidad: string; categoria: string; concepto: string; importe: number; estimado: boolean; origen: string }[] = [];

  for (const l of lr.rows) {
    const contrato = contratoDe(l.nickname, l.display_name);
    if (!contrato?.repartoPropietario || !l.nickname) continue;
    const reparto = contrato.repartoPropietario;
    const unidad = l.nickname;
    const esIbarra2 = unidad === "Ibarra 2";

    // Ingresos reales por mes desde las noches sincronizadas de Guesty.
    const revR = await client.query<{ mes: string; alo: number; limp: number; com: number }>(
      `SELECT mes,
              COALESCE(SUM(accommodation_eur),0)::float AS alo,
              COALESCE(SUM(cleaning_eur),0)::float AS limp,
              COALESCE(SUM(commission_eur),0)::float AS com
       FROM reservation_nights WHERE listing_id = $1 GROUP BY mes`,
      [l.id],
    );
    const realesR = await client.query<{ mes: string }>(
      `SELECT DISTINCT mes FROM cost_rows WHERE unidad = $1 AND origen = ANY($2)`,
      [unidad, REAL_ORIGENES],
    );
    const mesesReales = new Set(realesR.rows.map((r) => r.mes));
    const primeraReal = [...mesesReales].sort()[0] ?? null;

    for (const { mes, alo, limp, com } of revR.rows) {
      // Comision atribuible al alojamiento (la parte de la limpieza se excluye).
      const comAlo = alo + limp > 0 ? (com * alo) / (alo + limp) : com;
      const payout = reparto * (alo - comAlo);
      if (Math.abs(payout) >= 0.5) {
        // Contractual y deterministico sobre ingresos reales: no es estimacion.
        nuevas.push({
          mes, unidad, categoria: "alquiler",
          concepto: `Pago propietario (${Math.round(reparto * 100)}% de alojamiento neto de comisión)`,
          importe: payout, estimado: false, origen: "ibarra2",
        });
        filas++;
      }
      if (!esIbarra2) continue;
      // Meses antiguos sin costes propios: replicar el opex de Ibarra (sin
      // alquiler) como aproximacion del coste operativo.
      const anteriorAlPrimerReal = primeraReal === null || mes < primeraReal;
      if (!mesesReales.has(mes) && anteriorAlPrimerReal) {
        const src = await client.query<{ categoria: string; concepto: string | null; importe_eur: number }>(
          `SELECT categoria, concepto, importe_eur FROM cost_rows
           WHERE unidad = 'Ibarra' AND mes = $1 AND categoria NOT IN ('alquiler', 'amortizacion') AND origen = ANY($2)`,
          [mes, [...REAL_ORIGENES, "estimado"]],
        );
        for (const r of src.rows) {
          nuevas.push({ mes, unidad, categoria: r.categoria, concepto: r.concepto ?? r.categoria, importe: r.importe_eur, estimado: true, origen: "ibarra2" });
          filas++;
        }
      }
    }

    // Revenue share: sin renta fija mensual. Ibarra 2 se fija siempre; el
    // resto solo si Ajustes no tiene ya un tipo.
    if (esIbarra2) {
      await client.query(
        `INSERT INTO unit_settings (listing_id, display_name, tipo, renta_mensual_eur, updated_at)
         VALUES ($1, 'Ibarra 2', 'master_lease', NULL, now())
         ON CONFLICT (listing_id) DO UPDATE SET tipo='master_lease', renta_mensual_eur=NULL, updated_at=now()`,
        [l.id],
      );
    } else {
      await client.query(
        `INSERT INTO unit_settings (listing_id, tipo, updated_at) VALUES ($1, 'master_lease', now())
         ON CONFLICT (listing_id) DO UPDATE SET tipo = COALESCE(unit_settings.tipo, 'master_lease')`,
        [l.id],
      );
    }
  }

  await insertar(client, nuevas);
  return filas;
}

/**
 * Regenera solo las estimaciones e Ibarra 2 (sin tocar los costes reales).
 * Lo llama el sync nocturno para que los meses estimados avancen con el
 * calendario y sigan la evolucion del ingreso de limpieza.
 */
export async function regenerarEstimaciones(mesActual: string): Promise<{
  filasEstimadas: number;
  ibarra2Filas: number;
}> {
  let filasEstimadas = 0;
  let ibarra2Filas = 0;
  await withTransaction(async (client) => {
    await client.query("DELETE FROM cost_rows WHERE origen IN ('estimado','ibarra2')");
    filasEstimadas = await estimar(client, mesActual);
    ibarra2Filas = await ibarra2(client);
  });
  return { filasEstimadas, ibarra2Filas };
}

/**
 * Pipeline completo de importacion. Detecta el formato automaticamente:
 * - "pivot": el Excel historico (Row Labels + bloques por unidad).
 * - "mensual": Unidad | Categoria | columnas de mes (formato de Inmaculada 2026).
 * Cada formato reemplaza solo sus propias filas; el otro se conserva.
 */
export async function importarOpex(csvText: string, mesActual = MES_ACTUAL_FALLBACK): Promise<ResumenOpex> {
  const esV2 = esFormatoV2(csvText);
  let p: ParseResult;
  let origen: string;

  if (esV2) {
    p = parseOpexV2(csvText, await resolverDesdeBD());
    origen = "opex-v2";
  } else {
    p = parseOpex(csvText);
    origen = "opex-excel";
  }

  let filasEstimadas = 0;
  let ibarra2Filas = 0;

  await withTransaction(async (client) => {
    await client.query("DELETE FROM cost_rows WHERE origen IN ($1, 'estimado', 'ibarra2')", [origen]);
    await insertar(
      client,
      p.filas.map((r) => ({ ...r, estimado: false, origen })),
    );
    filasEstimadas = await estimar(client, mesActual);
    ibarra2Filas = await ibarra2(client);
  });

  return {
    ok: true,
    formato: esV2 ? "mensual" : "pivot",
    grandParsed: Math.round(p.grandParsed),
    operativo: Math.round(p.filas.reduce((a, r) => a + r.importe, 0)),
    excluidoComisiones: Math.round(p.excl.comision),
    excluidoCapex: Math.round(p.excl.capex),
    excluidoNoOperativa: Math.round(p.excl.noOperativa),
    unidadesNoReconocidas: [...p.unidadesNoReconocidas],
    categoriasNoMapeadas: [...p.categoriasNoMapeadas],
    filasCargadas: p.filas.length,
    filasEstimadas,
    ibarra2Filas,
    mesesDetectados: p.meses,
  };
}
