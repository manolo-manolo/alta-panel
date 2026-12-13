import "server-only";
import { inflateRawSync } from "node:zlib";

// Lector minimo de .xlsx sin dependencias: un .xlsx es un zip de XML. Lee el
// directorio central del zip, descomprime con zlib y devuelve las celdas de
// cada hoja como texto o numero. Suficiente para los exports de Holded/Excel
// (valores, cadenas compartidas, fechas como numero de serie).

export type Celda = string | number | null;
export interface Hoja {
  nombre: string;
  filas: Celda[][];
}

function leerZip(buf: Buffer): Map<string, Buffer> {
  // Fin del directorio central: firma 0x06054b50, en los ultimos 64 KB.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("El archivo no es un .xlsx válido");
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let n = 0; n < total; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Zip dañado");
    const metodo = buf.readUInt16LE(p + 10);
    const comprimido = buf.readUInt32LE(p + 20);
    const lNombre = buf.readUInt16LE(p + 28);
    const lExtra = buf.readUInt16LE(p + 30);
    const lComent = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const nombre = buf.toString("utf8", p + 46, p + 46 + lNombre);
    // Cabecera local: sus longitudes de nombre/extra pueden diferir.
    const ini = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const datos = buf.subarray(ini, ini + comprimido);
    if (metodo === 0) out.set(nombre, Buffer.from(datos));
    else if (metodo === 8) out.set(nombre, inflateRawSync(datos));
    p += 46 + lNombre + lExtra + lComent;
  }
  return out;
}

function decodificar(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

/** Textos de los <t> de un fragmento (texto enriquecido incluido). */
function textos(xml: string): string {
  let s = "";
  for (const m of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) s += decodificar(m[1]);
  return s;
}

function columna(ref: string): number {
  const letras = ref.match(/^[A-Z]+/)?.[0] ?? "A";
  let n = 0;
  for (const c of letras) n = n * 26 + (c.charCodeAt(0) - 64);
  return n - 1;
}

/** Hojas del libro con sus celdas (indice 0 = columna A). */
export function leerXlsx(buf: Buffer): Hoja[] {
  const zip = leerZip(buf);
  const txt = (n: string) => zip.get(n)?.toString("utf8") ?? "";
  const compartidas = [...txt("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textos(m[1]));

  const rels = new Map<string, string>();
  for (const m of txt("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = m[0].match(/\bId="([^"]+)"/)?.[1];
    const target = m[0].match(/\bTarget="([^"]+)"/)?.[1];
    if (id && target) rels.set(id, target.replace(/^\/?xl\//, "").replace(/^\//, ""));
  }

  const hojas: Hoja[] = [];
  for (const m of txt("xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)) {
    const nombre = decodificar(m[0].match(/\bname="([^"]*)"/)?.[1] ?? "");
    const rid = m[0].match(/\br:id="([^"]+)"/)?.[1] ?? "";
    const ruta = rels.get(rid);
    if (!ruta) continue;
    const xml = txt(`xl/${ruta}`);
    const filas: Celda[][] = [];
    for (const f of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
      const r = Number(f[1].match(/\br="(\d+)"/)?.[1] ?? filas.length + 1) - 1;
      const fila: Celda[] = [];
      for (const c of f[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1];
        const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1] ?? "";
        const tipo = attrs.match(/\bt="([^"]+)"/)?.[1] ?? "n";
        const cuerpo = c[2] ?? "";
        const v = cuerpo.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let val: Celda = null;
        if (tipo === "s" && v !== undefined) val = compartidas[Number(v)] ?? null;
        else if (tipo === "inlineStr") val = textos(cuerpo);
        else if (tipo === "str" || tipo === "e") val = v !== undefined ? decodificar(v) : null;
        else if (tipo === "b") val = v === "1" ? 1 : 0;
        else if (v !== undefined && v !== "") val = Number(v);
        fila[ref ? columna(ref) : fila.length] = val;
      }
      filas[r] = Array.from(fila, (x) => x ?? null);
    }
    hojas.push({ nombre, filas: Array.from(filas, (x) => x ?? []) });
  }
  return hojas;
}

/** Numero de serie de Excel (sistema 1900) a 'YYYY-MM-DD'. */
export function fechaExcel(serie: number): string {
  const ms = Math.round((serie - 25569) * 86_400_000);
  return new Date(ms).toISOString().slice(0, 10);
}
