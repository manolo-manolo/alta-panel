import "server-only";
import { query, queryOne } from "@/lib/db";
import {
  CATEGORIAS_FIJAS,
  CATEGORIAS_VARIABLES,
  CANALES,
  type Canal,
  type TipoUnidad,
} from "@/lib/config";
import {
  diffDias,
  hoyMadrid,
  mesActualMadrid,
  meses12,
  mesesYTD,
  sumarMeses,
} from "@/lib/time";
import { fechaCobertura, mesCobertura, sqlInventario } from "@/lib/inventario";
import { capexPorUnidadMes } from "@/lib/capex";
import { contratoDe } from "@/lib/unit-contracts";

const VARIABLES = CATEGORIAS_VARIABLES as unknown as string[];
const FIJAS = CATEGORIAS_FIJAS as unknown as string[];

// --- Tipos ---
export interface UnidadInfo {
  listingId: string;
  nickname: string; // nickname real de Guesty (clave de union con costes)
  displayName: string; // nombre a mostrar (editable)
  activo: boolean;
  tipo: TipoUnidad | null;
  costeAdquisicion: number | null;
  rentaMensual: number | null;
  fechaInicio: string | null; // fecha configurada: Ajustes o, si no, la hoja de costes
  primeraNoche: string | null; // primera noche vendida sincronizada
  ultimaNoche: string | null; // ultima noche vendida sincronizada
  // Ventana de operacion, la misma que usa el inventario (lib/inventario.ts):
  inicioOperacion: string | null; // fechaInicio o, si no hay, primera noche vendida
  finOperacion: string | null; // null si esta activo; ultima noche vendida si se dio de baja
  fuenteInicio: "ajustes" | "hoja" | "primera_noche" | null;
}

export interface UnidadMes {
  listingId: string;
  nickname: string;
  mes: string;
  vendidas: number;
  disponibles: number;
  bloqueadas: number;
  alojamiento: number;
  limpieza: number;
  brutos: number;
  comisiones: number;
  netos: number;
  costesVariables: number;
  costesFijos: number;
  noi: number;
  amortizacion: number; // incluida en costesFijos
  capex: number; // pagado este mes, fuera del NOI
  ocupacion: number | null;
  adr: number | null;
  revpar: number | null;
  tieneIngresos: boolean;
  tieneCostes: boolean;
  costesPendientes: boolean;
  costesEstimados: boolean;
}

interface NightAgg {
  vendidas: number;
  alojamiento: number;
  limpieza: number;
  comisiones: number;
}
interface AvailAgg {
  disponibles: number;
  bloqueadas: number;
}
interface CostAgg {
  variables: number;
  fijas: number;
  amortizacion: number; // incluida en fijas
  filas: number; // sin contar amortizacion (es un calendario, no un coste cargado)
  estimadas: number;
}

// --- Catalogo de unidades (listing + metadatos de la hoja) ---
export async function getUnidades(): Promise<UnidadInfo[]> {
  const rows = await query<{
    id: string;
    nickname: string | null;
    active: boolean;
    display_name: string | null;
    tipo: string | null;
    coste: number | null;
    renta: number | null;
    fecha_inicio: string | null;
    fecha_ajustes: string | null;
    fecha_hoja: string | null;
    primera_noche: string | null;
    ultima_noche: string | null;
  }>(
    `SELECT l.id, l.nickname, l.active,
            COALESCE(s.display_name, l.nickname)                              AS display_name,
            COALESCE(s.tipo, u.tipo)                                          AS tipo,
            COALESCE(s.coste_total_adquisicion_eur, u.coste_total_adquisicion_eur) AS coste,
            COALESCE(s.renta_mensual_eur, u.renta_mensual_eur)               AS renta,
            COALESCE(s.fecha_inicio, u.fecha_inicio)                          AS fecha_inicio,
            s.fecha_inicio                                                    AS fecha_ajustes,
            u.fecha_inicio                                                    AS fecha_hoja,
            (SELECT MIN(n.night) FROM reservation_nights n WHERE n.listing_id = l.id) AS primera_noche,
            (SELECT MAX(n.night) FROM reservation_nights n WHERE n.listing_id = l.id) AS ultima_noche
     FROM listings l
     LEFT JOIN units_meta u ON u.unidad = l.nickname
     LEFT JOIN unit_settings s ON s.listing_id = l.id
     ORDER BY display_name NULLS LAST`,
  );
  return rows.map((r) => ({
    listingId: r.id,
    nickname: r.nickname ?? "(sin nickname)",
    displayName: r.display_name ?? r.nickname ?? "(sin nombre)",
    activo: r.active,
    tipo: (r.tipo as TipoUnidad | null) ?? contratoDe(r.nickname, r.display_name)?.tipo ?? null,
    costeAdquisicion: r.coste,
    rentaMensual: r.renta,
    fechaInicio: r.fecha_inicio,
    primeraNoche: r.primera_noche,
    ultimaNoche: r.ultima_noche,
    inicioOperacion: r.fecha_inicio ?? r.primera_noche,
    finOperacion: r.active ? null : (r.ultima_noche ?? "1900-01-01"),
    fuenteInicio: r.fecha_ajustes
      ? "ajustes"
      : r.fecha_hoja
        ? "hoja"
        : r.primera_noche
          ? "primera_noche"
          : null,
  }));
}

export interface UnitSettingsInput {
  displayName: string | null;
  tipo: TipoUnidad | null;
  costeAdquisicion: number | null;
  rentaMensual: number | null;
  fechaInicio: string | null;
}

/** Guarda (upsert) los ajustes editables de una unidad. */
export async function guardarUnitSettings(
  listingId: string,
  s: UnitSettingsInput,
): Promise<void> {
  await query(
    `INSERT INTO unit_settings
       (listing_id, display_name, tipo, coste_total_adquisicion_eur, renta_mensual_eur, fecha_inicio, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6, now())
     ON CONFLICT (listing_id) DO UPDATE SET
       display_name=EXCLUDED.display_name, tipo=EXCLUDED.tipo,
       coste_total_adquisicion_eur=EXCLUDED.coste_total_adquisicion_eur,
       renta_mensual_eur=EXCLUDED.renta_mensual_eur,
       fecha_inicio=EXCLUDED.fecha_inicio, updated_at=now()`,
    [
      listingId,
      s.displayName,
      s.tipo,
      s.costeAdquisicion,
      s.rentaMensual,
      s.fechaInicio,
    ],
  );
}

// --- Agregados base por unidad y mes (para un conjunto de meses) ---
async function nightsPorUnidadMes(
  meses: string[],
): Promise<Map<string, NightAgg>> {
  const rows = await query<{
    listing_id: string;
    mes: string;
    vendidas: string;
    alojamiento: number;
    limpieza: number;
    comisiones: number;
  }>(
    `SELECT listing_id, mes,
            COUNT(*) AS vendidas,
            COALESCE(SUM(accommodation_eur),0) AS alojamiento,
            COALESCE(SUM(cleaning_eur),0) AS limpieza,
            COALESCE(SUM(commission_eur),0) AS comisiones
     FROM reservation_nights
     WHERE mes = ANY($1)
     GROUP BY listing_id, mes`,
    [meses],
  );
  const m = new Map<string, NightAgg>();
  for (const r of rows) {
    m.set(`${r.listing_id}|${r.mes}`, {
      vendidas: Number(r.vendidas),
      alojamiento: r.alojamiento,
      limpieza: r.limpieza,
      comisiones: r.comisiones,
    });
  }
  return m;
}

async function availPorUnidadMes(meses: string[]): Promise<Map<string, AvailAgg>> {
  // Inventario efectivo (lib/inventario.ts): solo noches desde el inicio de
  // operacion, sin listings dados de baja y sin noches ocupadas que no son venta.
  const rows = await query<{
    listing_id: string;
    mes: string;
    disponibles: string;
    bloqueadas: string;
  }>(
    `WITH ${sqlInventario("$2")}
     SELECT listing_id, mes,
            COUNT(*) FILTER (WHERE disponible) AS disponibles,
            COUNT(*) FILTER (WHERE bloqueada) AS bloqueadas
     FROM inventario
     WHERE mes = ANY($1)
     GROUP BY listing_id, mes`,
    [meses, fechaCobertura()],
  );
  const m = new Map<string, AvailAgg>();
  for (const r of rows) {
    m.set(`${r.listing_id}|${r.mes}`, {
      disponibles: Number(r.disponibles),
      bloqueadas: Number(r.bloqueadas),
    });
  }
  return m;
}

// Costes vienen por nickname (unidad). Devolvemos map por nickname|mes.
async function costesPorUnidadMes(meses: string[]): Promise<Map<string, CostAgg>> {
  const rows = await query<{
    unidad: string;
    mes: string;
    variables: number;
    fijas: number;
    amortizacion: number;
    filas: string;
    estimadas: string;
  }>(
    `SELECT unidad, mes,
            COALESCE(SUM(importe_eur) FILTER (WHERE categoria = ANY($2)),0) AS variables,
            COALESCE(SUM(importe_eur) FILTER (WHERE categoria = ANY($3)),0) AS fijas,
            COALESCE(SUM(importe_eur) FILTER (WHERE categoria = 'amortizacion'),0) AS amortizacion,
            COUNT(*) FILTER (WHERE categoria <> 'amortizacion') AS filas,
            COUNT(*) FILTER (WHERE estimado) AS estimadas
     FROM cost_rows
     WHERE mes = ANY($1)
     GROUP BY unidad, mes`,
    [meses, VARIABLES, FIJAS],
  );
  const m = new Map<string, CostAgg>();
  for (const r of rows) {
    m.set(`${r.unidad}|${r.mes}`, {
      variables: r.variables,
      fijas: r.fijas,
      amortizacion: r.amortizacion,
      filas: Number(r.filas),
      estimadas: Number(r.estimadas),
    });
  }
  return m;
}

function construirUnidadMes(
  u: UnidadInfo,
  mes: string,
  night: NightAgg | undefined,
  avail: AvailAgg | undefined,
  cost: CostAgg | undefined,
  capex: number,
): UnidadMes {
  const alojamiento = night?.alojamiento ?? 0;
  const limpieza = night?.limpieza ?? 0;
  const comisiones = night?.comisiones ?? 0;
  const vendidas = night?.vendidas ?? 0;
  const disponibles = avail?.disponibles ?? 0;
  const bloqueadas = avail?.bloqueadas ?? 0;
  const brutos = alojamiento + limpieza;
  const netos = brutos - comisiones;
  const costesVariables = cost?.variables ?? 0;
  const costesFijos = cost?.fijas ?? 0;
  const noi = netos - costesVariables - costesFijos;
  const tieneIngresos = brutos > 0 || vendidas > 0;
  const tieneCostes = (cost?.filas ?? 0) > 0;
  return {
    listingId: u.listingId,
    nickname: u.nickname,
    mes,
    vendidas,
    disponibles,
    bloqueadas,
    alojamiento,
    limpieza,
    brutos,
    comisiones,
    netos,
    costesVariables,
    costesFijos,
    noi,
    amortizacion: cost?.amortizacion ?? 0,
    capex,
    ocupacion: disponibles > 0 ? vendidas / disponibles : null,
    adr: vendidas > 0 ? alojamiento / vendidas : null,
    revpar: disponibles > 0 ? alojamiento / disponibles : null,
    tieneIngresos,
    tieneCostes,
    costesPendientes: tieneIngresos && !tieneCostes,
    costesEstimados: (cost?.estimadas ?? 0) > 0,
  };
}

/** Metricas por unidad para un conjunto de meses. Devuelve map listingId|mes. */
export async function unidadMesMap(
  unidades: UnidadInfo[],
  meses: string[],
): Promise<Map<string, UnidadMes>> {
  const [nights, avail, costes, capex] = await Promise.all([
    nightsPorUnidadMes(meses),
    availPorUnidadMes(meses),
    costesPorUnidadMes(meses),
    capexPorUnidadMes(meses),
  ]);
  const out = new Map<string, UnidadMes>();
  for (const u of unidades) {
    for (const mes of meses) {
      const key = `${u.listingId}|${mes}`;
      out.set(
        key,
        construirUnidadMes(
          u,
          mes,
          nights.get(key),
          avail.get(key),
          costes.get(`${u.nickname}|${mes}`),
          capex.get(`${u.nickname}|${mes}`) ?? 0,
        ),
      );
    }
  }
  return out;
}

// --- Rollups ---
export interface Rollup {
  alojamiento: number;
  limpieza: number;
  brutos: number;
  comisiones: number;
  netos: number;
  costesVariables: number;
  costesFijos: number;
  noi: number;
  amortizacion: number; // parte de los costes fijos que es amortizacion (no sale caja)
  capex: number; // inversion pagada (no entra en el NOI)
  vendidas: number;
  disponibles: number;
  bloqueadas: number;
}

export function sumar(items: UnidadMes[]): Rollup {
  const r: Rollup = {
    alojamiento: 0, limpieza: 0, brutos: 0, comisiones: 0, netos: 0,
    costesVariables: 0, costesFijos: 0, noi: 0, amortizacion: 0, capex: 0,
    vendidas: 0, disponibles: 0, bloqueadas: 0,
  };
  for (const it of items) {
    r.alojamiento += it.alojamiento;
    r.limpieza += it.limpieza;
    r.brutos += it.brutos;
    r.comisiones += it.comisiones;
    r.netos += it.netos;
    r.costesVariables += it.costesVariables;
    r.costesFijos += it.costesFijos;
    r.noi += it.noi;
    r.amortizacion += it.amortizacion;
    r.capex += it.capex;
    r.vendidas += it.vendidas;
    r.disponibles += it.disponibles;
    r.bloqueadas += it.bloqueadas;
  }
  return r;
}

export function ocupacionDe(r: Rollup): number | null {
  return r.disponibles > 0 ? r.vendidas / r.disponibles : null;
}
export function adrDe(r: Rollup): number | null {
  return r.vendidas > 0 ? r.alojamiento / r.vendidas : null;
}
export function revparDe(r: Rollup): number | null {
  return r.disponibles > 0 ? r.alojamiento / r.disponibles : null;
}

// --- Serie mensual (para graficos TTM) ---
export interface PuntoMes {
  mes: string;
  noi: number;
  alojamiento: number;
  limpieza: number;
  netos: number;
  ingresos: number; // brutos
}

export function serieMensual(
  map: Map<string, UnidadMes>,
  unidades: UnidadInfo[],
  meses: string[],
): PuntoMes[] {
  return meses.map((mes) => {
    const items = unidades
      .map((u) => map.get(`${u.listingId}|${mes}`))
      .filter((x): x is UnidadMes => !!x);
    const r = sumar(items);
    return {
      mes,
      noi: r.noi,
      alojamiento: r.alojamiento,
      limpieza: r.limpieza,
      netos: r.netos,
      ingresos: r.brutos,
    };
  });
}

// --- Serie de P&L mensual (lineas completas) ---
export interface PnLMes extends Rollup {
  mes: string;
  costesPendientes: boolean;
  costesEstimados: boolean;
}

export function seriePnL(
  map: Map<string, UnidadMes>,
  unidades: UnidadInfo[],
  meses: string[],
): PnLMes[] {
  return meses.map((mes) => {
    const items = unidades
      .map((u) => map.get(`${u.listingId}|${mes}`))
      .filter((x): x is UnidadMes => !!x);
    const r = sumar(items);
    const costesPendientes = items.some((it) => it.costesPendientes);
    const costesEstimados = items.some((it) => it.costesEstimados);
    return { mes, ...r, costesPendientes, costesEstimados };
  });
}

// --- Mix de canales ---
export interface MixCanal {
  canal: Canal;
  revenue: number;
  noches: number;
}
export async function mixCanales(
  meses: string[],
  listingId?: string,
): Promise<MixCanal[]> {
  const rows = await query<{ channel: string; revenue: number; noches: string }>(
    `SELECT channel,
            COALESCE(SUM(accommodation_eur),0) AS revenue,
            COUNT(*) AS noches
     FROM reservation_nights
     WHERE mes = ANY($1) ${listingId ? "AND listing_id = $2" : ""}
     GROUP BY channel`,
    listingId ? [meses, listingId] : [meses],
  );
  const base = new Map<Canal, MixCanal>();
  for (const c of CANALES) base.set(c, { canal: c, revenue: 0, noches: 0 });
  for (const r of rows) {
    const canal = (CANALES as readonly string[]).includes(r.channel)
      ? (r.channel as Canal)
      : "otros";
    const cur = base.get(canal)!;
    cur.revenue += r.revenue;
    cur.noches += Number(r.noches);
  }
  return [...base.values()];
}

// --- Lead time y estancia media (reservas con check-in en el mes) ---
export interface ReservaStats {
  estanciaMedia: number | null;
  leadTimeMedio: number | null;
}
export async function statsReservas(
  meses: string[],
  listingId?: string,
): Promise<ReservaStats> {
  const row = await queryOne<{ estancia: number | null; lead: number | null }>(
    `SELECT AVG(nights) AS estancia,
            AVG(EXTRACT(EPOCH FROM (check_in::timestamptz - reservation_created_at)) / 86400)
              FILTER (WHERE reservation_created_at IS NOT NULL) AS lead
     FROM reservations
     WHERE to_char(check_in, 'YYYY-MM') = ANY($1)
       ${listingId ? "AND listing_id = $2" : ""}`,
    listingId ? [meses, listingId] : [meses],
  );
  return {
    estanciaMedia: row?.estancia ?? null,
    leadTimeMedio: row?.lead ?? null,
  };
}

// --- Reservas de un mes para una unidad (drill-down) ---
export interface ReservaLista {
  id: string;
  confirmationCode: string | null;
  guest: string | null;
  source: string | null;
  checkIn: string;
  checkOut: string;
  nights: number;
  alojamiento: number;
  limpieza: number;
  comision: number;
  payout: number;
}
export async function reservasDelMes(
  listingId: string,
  mes: string,
): Promise<ReservaLista[]> {
  // Reservas cuya estancia toca el mes (alguna noche en el mes).
  const rows = await query<{
    id: string;
    confirmation_code: string | null;
    guest_name: string | null;
    source: string | null;
    check_in: string;
    check_out: string;
    nights: number;
    accommodation_eur: number;
    cleaning_eur: number;
    commission_eur: number;
    total_payout_eur: number;
  }>(
    `SELECT DISTINCT r.id, r.confirmation_code, r.guest_name, r.source,
            r.check_in, r.check_out, r.nights,
            r.accommodation_eur, r.cleaning_eur, r.commission_eur, r.total_payout_eur
     FROM reservations r
     JOIN reservation_nights n ON n.reservation_id = r.id
     WHERE r.listing_id = $1 AND n.mes = $2
     ORDER BY r.check_in`,
    [listingId, mes],
  );
  return rows.map((r) => ({
    id: r.id,
    confirmationCode: r.confirmation_code,
    guest: r.guest_name,
    source: r.source,
    checkIn: r.check_in,
    checkOut: r.check_out,
    nights: r.nights,
    alojamiento: r.accommodation_eur,
    limpieza: r.cleaning_eur,
    comision: r.commission_eur,
    payout: r.total_payout_eur,
  }));
}

// --- Desglose de costes de una unidad y mes ---
export interface CosteDetalle {
  categoria: string;
  concepto: string | null;
  importe: number;
  estimado: boolean;
}
export async function costesDetalle(
  nickname: string,
  mes: string,
): Promise<CosteDetalle[]> {
  return query<CosteDetalle>(
    `SELECT categoria, concepto, importe_eur AS importe, estimado
     FROM cost_rows
     WHERE unidad = $1 AND mes = $2
     ORDER BY categoria, concepto`,
    [nickname, mes],
  );
}

// --- Reviews ---
export interface ResumenReviews {
  total: number;
  conRating: number;
  cinco: number; // numero de reviews de 5 estrellas
  ratingMedio: number | null; // escala 0-5
  estancias: number; // estancias completadas en el alcance
  pctConReview: number | null; // reviews / estancias
}

export async function resumenReviews(
  listingId?: string,
  desde?: string,
  hastaExcl?: string,
): Promise<ResumenReviews> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (listingId) { params.push(listingId); conds.push(`listing_id = $${params.length}`); }
  if (desde) { params.push(desde); conds.push(`review_date >= $${params.length}`); }
  if (hastaExcl) { params.push(hastaExcl); conds.push(`review_date < $${params.length}`); }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const r = await queryOne<{
    total: string;
    con_rating: string;
    cinco: string;
    medio: number | null;
  }>(
    `SELECT count(*) AS total,
            count(*) FILTER (WHERE rating IS NOT NULL) AS con_rating,
            count(*) FILTER (WHERE rating >= 4.995) AS cinco,
            avg(rating) FILTER (WHERE rating IS NOT NULL) AS medio
     FROM reviews ${where}`,
    params,
  );

  // Estancias completadas en el mismo alcance (para el % con review).
  const sConds: string[] = [];
  const sParams: unknown[] = [];
  if (listingId) { sParams.push(listingId); sConds.push(`listing_id = $${sParams.length}`); }
  if (desde) { sParams.push(desde); sConds.push(`check_out >= $${sParams.length}`); }
  if (hastaExcl) {
    sParams.push(hastaExcl); sConds.push(`check_out < $${sParams.length}`);
  } else {
    sParams.push(hoyMadrid()); sConds.push(`check_out <= $${sParams.length}`);
  }
  const est = await queryOne<{ n: string }>(
    `SELECT count(*) AS n FROM reservations WHERE ${sConds.join(" AND ")}`,
    sParams,
  );

  const total = Number(r?.total ?? 0);
  const estancias = Number(est?.n ?? 0);
  return {
    total,
    conRating: Number(r?.con_rating ?? 0),
    cinco: Number(r?.cinco ?? 0),
    ratingMedio: r?.medio ?? null,
    estancias,
    pctConReview: estancias > 0 ? Math.min(1, total / estancias) : null,
  };
}

/** Rating medio y numero de reviews por unidad desde una fecha. */
export interface RatingUnidad {
  media: number;
  n: number;
}
export async function ratingsPorUnidad(desde: string): Promise<Map<string, RatingUnidad>> {
  const rows = await query<{ listing_id: string; media: number; n: string }>(
    `SELECT listing_id, AVG(rating) AS media, COUNT(*) AS n
     FROM reviews
     WHERE rating IS NOT NULL AND listing_id IS NOT NULL AND review_date >= $1
     GROUP BY listing_id`,
    [desde],
  );
  const m = new Map<string, RatingUnidad>();
  for (const r of rows) m.set(r.listing_id, { media: r.media, n: Number(r.n) });
  return m;
}

export interface ReviewNo5 {
  id: string;
  channel: string;
  rating: number | null;
  ratingRaw: number | null;
  ratingScale: number;
  content: string | null;
  fecha: string | null;
  guest: string | null;
  listingId: string | null;
  unidad: string | null;
}

/** Todas las reviews que no son de 5 estrellas (rating normalizado < 5). */
export async function reviewsNo5(
  listingId?: string,
  desde?: string,
  hastaExcl?: string,
): Promise<ReviewNo5[]> {
  const conds = ["rv.rating IS NOT NULL", "rv.rating < 4.995"];
  const params: unknown[] = [];
  if (listingId) { params.push(listingId); conds.push(`rv.listing_id = $${params.length}`); }
  if (desde) { params.push(desde); conds.push(`rv.review_date >= $${params.length}`); }
  if (hastaExcl) { params.push(hastaExcl); conds.push(`rv.review_date < $${params.length}`); }
  const rows = await query<{
    id: string;
    channel: string;
    rating: number | null;
    rating_raw: number | null;
    rating_scale: number;
    content: string | null;
    review_date: string | null;
    guest: string | null;
    listing_id: string | null;
    unidad: string | null;
  }>(
    `SELECT rv.id, rv.channel, rv.rating, rv.rating_raw, rv.rating_scale,
            rv.content, rv.review_date,
            COALESCE(rv.guest_name, r.guest_name) AS guest,
            rv.listing_id,
            COALESCE(s.display_name, l.nickname) AS unidad
     FROM reviews rv
     LEFT JOIN reservations r ON r.confirmation_code = rv.reservation_id
     LEFT JOIN listings l ON l.id = rv.listing_id
     LEFT JOIN unit_settings s ON s.listing_id = rv.listing_id
     WHERE ${conds.join(" AND ")}
     ORDER BY rv.review_date DESC NULLS LAST`,
    params,
  );
  return rows.map((r) => ({
    id: r.id,
    channel: r.channel,
    rating: r.rating,
    ratingRaw: r.rating_raw,
    ratingScale: r.rating_scale,
    content: r.content,
    fecha: r.review_date,
    guest: r.guest,
    listingId: r.listing_id,
    unidad: r.unidad,
  }));
}

/** Coste de limpieza (limpieza_extra) en un periodo, opcionalmente por unidad. */
export async function costesLimpieza(
  meses: string[],
  nickname?: string,
): Promise<number> {
  const row = await queryOne<{ t: number }>(
    `SELECT COALESCE(SUM(importe_eur),0) AS t FROM cost_rows
     WHERE categoria = 'limpieza_extra' AND mes = ANY($1)
       ${nickname ? "AND unidad = $2" : ""}`,
    nickname ? [meses, nickname] : [meses],
  );
  return row?.t ?? 0;
}

/** Costes agrupados por categoria y concepto en un periodo (para desplegable). */
export interface CategoriaCoste {
  categoria: string;
  total: number;
  estimado: boolean;
  conceptos: { concepto: string; importe: number; estimado: boolean }[];
}
export async function costesPorCategoria(
  meses: string[],
  nickname?: string,
): Promise<CategoriaCoste[]> {
  const rows = await query<{
    categoria: string;
    concepto: string | null;
    importe: number;
    estimado: boolean;
  }>(
    `SELECT categoria, concepto, SUM(importe_eur)::float AS importe,
            bool_or(estimado) AS estimado
     FROM cost_rows
     WHERE mes = ANY($1) ${nickname ? "AND unidad = $2" : ""}
     GROUP BY categoria, concepto
     ORDER BY categoria, importe DESC`,
    nickname ? [meses, nickname] : [meses],
  );
  const map = new Map<string, CategoriaCoste>();
  for (const r of rows) {
    let c = map.get(r.categoria);
    if (!c) {
      c = { categoria: r.categoria, total: 0, estimado: false, conceptos: [] };
      map.set(r.categoria, c);
    }
    c.total += r.importe;
    c.estimado = c.estimado || r.estimado;
    c.conceptos.push({ concepto: r.concepto ?? "-", importe: r.importe, estimado: r.estimado });
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}

// --- Estado de datos (para el banner) ---
export interface EstadoDatos {
  ultimoExito: string | null;
  ultimoLog: {
    kind: string;
    mode: string | null;
    status: string;
    finished_at: string | null;
    message: string | null;
    row_errors: unknown;
  } | null;
}
export async function estadoDatos(): Promise<EstadoDatos> {
  const exito = await queryOne<{ value: string | null }>(
    "SELECT value FROM sync_state WHERE key = 'last_success_at'",
  );
  const log = await queryOne<EstadoDatos["ultimoLog"]>(
    `SELECT kind, mode, status, finished_at, message, row_errors
     FROM sync_log ORDER BY started_at DESC LIMIT 1`,
  );
  return { ultimoExito: exito?.value ?? null, ultimoLog: log };
}

// --- Utilidades de fechas para las vistas ---
/**
 * Mes por defecto de las vistas: el ultimo mes CERRADO. El mes en curso solo
 * tiene unos dias vividos y el resto son reservas futuras, asi que como vista
 * por defecto (y dentro de un TTM) hundiria ocupacion, ingresos y caja.
 */
export function mesPorDefecto(): string {
  return sumarMeses(mesActualMadrid(), -1);
}
/** True si el mes aun no ha terminado (mes en curso o futuro). */
export function mesAbierto(mes: string): boolean {
  return mes >= mesActualMadrid();
}
/**
 * TTM: los 12 meses CERRADOS que terminan en `mes`. Si `mes` es el mes en
 * curso o uno futuro, termina en el ultimo mes cerrado.
 */
export function ttm(mes: string): string[] {
  const cerrado = mesPorDefecto();
  return meses12(mes > cerrado ? cerrado : mes);
}
export function ytd(mes: string): string[] {
  return mesesYTD(mes);
}
export function mesPrevio(mes: string): string {
  return sumarMeses(mes, -1);
}
export function mesAnoAnterior(mes: string): string {
  return sumarMeses(mes, -12);
}

// --- Periodos ---
export type Periodo = "mes" | "ytd" | "ttm" | "ano";

export function mesesDePeriodo(mes: string, p: Periodo): string[] {
  if (p === "ytd") return mesesYTD(mes);
  if (p === "ttm") return meses12(mes);
  if (p === "ano") {
    const y = mes.slice(0, 4);
    const meses: string[] = [];
    for (let m = 1; m <= 12; m++) meses.push(`${y}-${String(m).padStart(2, "0")}`);
    return meses;
  }
  return [mes];
}

const MESES_NOMBRE = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
];

/** Etiqueta legible del periodo: "Octubre 2026", "Últimos 12 meses hasta octubre 2026"... */
export function etiquetaPeriodo(mes: string, p: Periodo): string {
  const ano = mes.slice(0, 4);
  const nombre = MESES_NOMBRE[Number(mes.slice(5, 7)) - 1] ?? "";
  // El mes en curso mezcla noches vividas y reservas futuras; un mes futuro
  // solo tiene reservas. Se marca para no leerlo como un mes cerrado.
  const estado = mes > mesActualMadrid() ? " (reservas)" : mes === mesActualMadrid() ? " (en curso)" : "";
  if (p === "ytd") return `Acumulado ${ano} hasta ${nombre}${estado}`;
  if (p === "ttm") return `Últimos 12 meses hasta ${nombre} ${ano}${estado}`;
  if (p === "ano") return `Año ${ano}`;
  return `${nombre.charAt(0).toUpperCase()}${nombre.slice(1)} ${ano}${estado}`;
}

/** Rango de fechas [desde, hastaExcl) que cubre un conjunto de meses. */
export function rangoFechas(meses: string[]): { desde: string; hastaExcl: string } {
  const ord = [...meses].sort();
  return {
    desde: `${ord[0]}-01`,
    hastaExcl: `${sumarMeses(ord[ord.length - 1], 1)}-01`,
  };
}

/** Desplaza un conjunto de meses N meses (para comparaciones YoY). */
export function desplazarMeses(meses: string[], delta: number): string[] {
  return meses.map((m) => sumarMeses(m, delta));
}

// --- Comparacion interanual homogenea ---

/** Fraccion operativa minima para que un mes cuente como "operando" en like-for-like. */
const FRACCION_LFL = 0.9;

export interface ComparacionYoY {
  /** Meses del periodo cuyo mes del ano anterior tiene historico completo. */
  meses: string[];
  /** Todas las unidades, solo meses comparables. */
  act: Rollup;
  prior: Rollup;
  /** Like-for-like: misma unidad y mismo mes, operando en los dos anos. */
  lfl: { act: Rollup; prior: Rollup; unidades: number };
  /** True si el like-for-like deja fuera algo (unidades nuevas, bajas, rampas). */
  lflDistinto: boolean;
}

/**
 * Compara un periodo con el mismo periodo del ano anterior sin trampas:
 *  - Solo meses cuyo ano anterior esta dentro del historico sincronizado (el
 *    sync guarda 18 meses: compararlo con meses vacios inflaria el crecimiento).
 *  - Ademas del total, el like-for-like: solo pares unidad-mes en los que la
 *    unidad operaba los dos anos, para separar crecimiento por compras del
 *    crecimiento por gestion.
 * `map` debe incluir los meses del periodo y los del ano anterior.
 */
export function compararInteranual(
  map: Map<string, UnidadMes>,
  unidades: UnidadInfo[],
  meses: string[],
  mesCob: string = mesCobertura(),
): ComparacionYoY {
  const mesesCmp = meses.filter((m) => sumarMeses(m, -12) >= mesCob);
  const act: UnidadMes[] = [];
  const prior: UnidadMes[] = [];
  const lflAct: UnidadMes[] = [];
  const lflPrior: UnidadMes[] = [];
  const lflUnidades = new Set<string>();
  let lflDistinto = false;
  for (const u of unidades) {
    for (const m of mesesCmp) {
      const mPrev = sumarMeses(m, -12);
      const a = map.get(`${u.listingId}|${m}`);
      const p = map.get(`${u.listingId}|${mPrev}`);
      if (a) act.push(a);
      if (p) prior.push(p);
      const fa = fraccionOperativa(u, m);
      const fp = fraccionOperativa(u, mPrev);
      if (fa >= FRACCION_LFL && fp >= FRACCION_LFL) {
        if (a) lflAct.push(a);
        if (p) lflPrior.push(p);
        lflUnidades.add(u.listingId);
      } else if (fa > 0 || fp > 0) {
        lflDistinto = true;
      }
    }
  }
  return {
    meses: mesesCmp,
    act: sumar(act),
    prior: sumar(prior),
    lfl: { act: sumar(lflAct), prior: sumar(lflPrior), unidades: lflUnidades.size },
    lflDistinto,
  };
}

// --- Operacion parcial: fraccion operativa y anualizacion ---

function diasDelMes(mes: string): number {
  const [y, m] = mes.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * Fraccion (0-1) del mes en la que la unidad estaba operando. Usa la misma
 * ventana que el inventario (lib/inventario.ts): inicioOperacion..finOperacion.
 */
export function fraccionOperativa(u: UnidadInfo, mes: string): number {
  const ini = u.inicioOperacion;
  if (!ini) return 0;
  const dias = diasDelMes(mes);
  const primero = `${mes}-01`;
  const ultimo = `${mes}-${String(dias).padStart(2, "0")}`;
  const desde = ini > primero ? ini : primero;
  const hasta = u.finOperacion && u.finOperacion < ultimo ? u.finOperacion : ultimo;
  if (desde > hasta) return 0;
  return (diffDias(desde, hasta) + 1) / dias;
}

/** Meses (con decimales) que la unidad opero dentro de un conjunto de meses. */
export function mesesOperando(u: UnidadInfo, meses: string[]): number {
  return meses.reduce((s, m) => s + fraccionOperativa(u, m), 0);
}

/**
 * Peso estacional de cada mes del TTM: ingresos netos de las unidades que
 * operaron los 12 meses enteros. Sirve para anualizar una unidad nueva sin
 * multiplicar sin mas: tres meses de verano no valen un cuarto del ano.
 * null si ninguna unidad tiene el ano completo (se usa reparto uniforme).
 */
export function pesosEstacionales(
  map: Map<string, UnidadMes>,
  unidades: UnidadInfo[],
  mesesTTM: string[],
): Map<string, number> | null {
  const maduras = unidades.filter((u) =>
    mesesTTM.every((m) => fraccionOperativa(u, m) >= 0.999),
  );
  if (maduras.length === 0) return null;
  const pesos = new Map<string, number>();
  let total = 0;
  for (const m of mesesTTM) {
    const v = maduras.reduce(
      (s, u) => s + Math.max(0, map.get(`${u.listingId}|${m}`)?.netos ?? 0),
      0,
    );
    pesos.set(m, v);
    total += v;
  }
  return total > 0 ? pesos : null;
}

// --- NOI TTM y yield/margen por unidad ---
export interface NoiTTM {
  noiTTM: number; // real de los 12 meses
  netosTTM: number; // real de los 12 meses
  // Ritmo anual: igual al real si la unidad opero el ano entero; anualizado
  // (estacionalidad del portfolio) si opero menos; null si menos de 2 meses.
  noiAnual: number | null;
  netosAnual: number | null;
  mesesOperando: number; // dentro del TTM, con decimales
  anualizado: boolean; // true si opero menos del ano: yield sobre ritmo anual
  yieldPct: number | null; // solo propiedad, sobre NOI anual
  margenPct: number | null; // solo master lease (ratio, no necesita anualizar)
}

/** Minimo de meses operando para dar un ritmo anual (con menos es ruido). */
export const MESES_MIN_ANUALIZAR = 2;

export function noiTTM(
  u: UnidadInfo,
  map: Map<string, UnidadMes>,
  mesesTTM: string[],
  pesos: Map<string, number> | null = null,
): NoiTTM {
  const items = mesesTTM
    .map((mes) => map.get(`${u.listingId}|${mes}`))
    .filter((x): x is UnidadMes => !!x);
  const r = sumar(items);
  const fr = mesesTTM.map((m) => ({ m, f: fraccionOperativa(u, m) }));
  const nOper = fr.reduce((s, x) => s + x.f, 0);
  // Un listing dado de baja ya no tiene ritmo: no se anualiza ni suma al
  // rendimiento de la cartera actual.
  const deBaja = u.finOperacion !== null;
  const completo = !deBaja && nOper >= mesesTTM.length - 0.5;

  let noiAnual: number | null = null;
  let netosAnual: number | null = null;
  if (deBaja) {
    // sin ritmo anual
  } else if (completo) {
    noiAnual = r.noi;
    netosAnual = r.netos;
  } else if (nOper >= MESES_MIN_ANUALIZAR) {
    // Solo meses operados: los costes anteriores al arranque (puesta a punto)
    // no son ritmo recurrente.
    const op = fr.filter((x) => x.f > 0);
    let netosObs = 0;
    let varObs = 0;
    let fijosObs = 0;
    for (const { m } of op) {
      const it = map.get(`${u.listingId}|${m}`);
      netosObs += it?.netos ?? 0;
      varObs += it?.costesVariables ?? 0;
      fijosObs += it?.costesFijos ?? 0;
    }
    // Ingresos y costes variables siguen la estacionalidad; los fijos no.
    const wTot = pesos ? mesesTTM.reduce((s, m) => s + (pesos.get(m) ?? 0), 0) : mesesTTM.length;
    const wObs = pesos ? op.reduce((s, x) => s + (pesos.get(x.m) ?? 0) * x.f, 0) : nOper;
    const factor = wObs > 0 ? wTot / wObs : mesesTTM.length / nOper;
    netosAnual = netosObs * factor;
    noiAnual = (netosObs - varObs) * factor - fijosObs * (12 / op.length);
  }

  const yieldPct =
    u.tipo === "propiedad" && u.costeAdquisicion && u.costeAdquisicion > 0 && noiAnual !== null
      ? (noiAnual / u.costeAdquisicion) * 100
      : null;
  const margenPct =
    u.tipo === "master_lease" && r.netos !== 0 ? (r.noi / r.netos) * 100 : null;
  return {
    noiTTM: r.noi,
    netosTTM: r.netos,
    noiAnual,
    netosAnual,
    mesesOperando: nOper,
    anualizado: !deBaja && !completo,
    yieldPct,
    margenPct,
  };
}
