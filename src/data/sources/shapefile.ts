/**
 * Source: Esri Shapefiles, the format most city and state portals publish maps in (noise maps,
 * air quality, districts). A Shapefile is several files of one name: `.shp` (the shapes), `.dbf`
 * (a table of values, one row per shape), `.prj` (the projection, as well-known text) and often
 * `.cpg` (the table's text encoding). They usually come together in a ZIP.
 *
 * Written from the format's public description (Esri's 1998 technical paper, dBASE III's table
 * layout); no library. Only what the app needs: points, lines and polygons (with Z and M ignored),
 * and number and text columns.
 */

export type ShapeKind = 'point' | 'line' | 'polygon';

export interface Shape {
  kind: ShapeKind;
  /** the parts (a polygon's rings, a line's pieces, a multipoint's points), each flat x, y pairs in the file's units */
  parts: number[][];
  /** the shape's box in the file's units: x0, y0, x1, y1 */
  box: [number, number, number, number];
}

export class ShapefileProblem extends Error {
  constructor(readonly reason: 'notShp' | 'notDbf') {
    super(`shapefile: ${reason}`);
    this.name = 'ShapefileProblem';
  }
}

const KINDS: Record<number, ShapeKind> = {
  1: 'point', 11: 'point', 21: 'point',
  8: 'point', 18: 'point', 28: 'point',
  3: 'line', 13: 'line', 23: 'line',
  5: 'polygon', 15: 'polygon', 25: 'polygon',
};

/**
 * Reads the shapes of a `.shp`. `keep(box)` is asked first for each shape with a box (lines,
 * polygons, multipoints) so shapes far from the square are skipped without reading their points;
 * a point is read and its box is the point. Returns one entry per record, null where skipped or empty,
 * so the entries line up with the `.dbf`'s rows.
 */
export function readShp(buf: ArrayBuffer, keep: (box: [number, number, number, number]) => boolean = () => true): Array<Shape | null> {
  const v = new DataView(buf);
  if (buf.byteLength < 100 || v.getInt32(0, false) !== 9994) throw new ShapefileProblem('notShp');
  const end = Math.min(buf.byteLength, v.getInt32(24, false) * 2);
  const out: Array<Shape | null> = [];
  let at = 100;
  while (at + 8 <= end) {
    const len = v.getInt32(at + 4, false) * 2;
    const c = at + 8;
    at = c + len;
    if (len < 4 || at > end) {
      out.push(null);
      if (at > end) break;
      continue;
    }
    const type = v.getInt32(c, true);
    const kind = KINDS[type];
    if (!kind) {
      out.push(null);
      continue;
    }
    if (type === 1 || type === 11 || type === 21) {
      const x = v.getFloat64(c + 4, true);
      const y = v.getFloat64(c + 12, true);
      const box: [number, number, number, number] = [x, y, x, y];
      out.push(Number.isFinite(x) && Number.isFinite(y) && keep(box) ? { kind, parts: [[x, y]], box } : null);
      continue;
    }
    const box: [number, number, number, number] = [v.getFloat64(c + 4, true), v.getFloat64(c + 12, true), v.getFloat64(c + 20, true), v.getFloat64(c + 28, true)];
    if (!keep(box)) {
      out.push(null);
      continue;
    }
    if (kind === 'point') {
      // a multipoint: each point a part of its own
      const n = v.getInt32(c + 36, true);
      const parts: number[][] = [];
      for (let i = 0; i < n && c + 40 + i * 16 + 16 <= at; i++) parts.push([v.getFloat64(c + 40 + i * 16, true), v.getFloat64(c + 48 + i * 16, true)]);
      out.push(parts.length ? { kind, parts, box } : null);
      continue;
    }
    const nParts = v.getInt32(c + 36, true);
    const nPoints = v.getInt32(c + 40, true);
    const pts = c + 44 + nParts * 4;
    if (nParts < 1 || nPoints < 1 || pts + nPoints * 16 > at) {
      out.push(null);
      continue;
    }
    const parts: number[][] = [];
    for (let p = 0; p < nParts; p++) {
      const from = v.getInt32(c + 44 + p * 4, true);
      const to = p + 1 < nParts ? v.getInt32(c + 48 + p * 4, true) : nPoints;
      const part: number[] = [];
      for (let i = from; i < to; i++) part.push(v.getFloat64(pts + i * 16, true), v.getFloat64(pts + i * 16 + 8, true));
      if (part.length >= (kind === 'polygon' ? 6 : 4)) parts.push(part);
    }
    out.push(parts.length ? { kind, parts, box } : null);
  }
  return out;
}

export interface DbfField {
  name: string;
  /** dBASE's type letter: C text, N/F number, D date, L yes/no */
  type: string;
  offset: number;
  length: number;
}

export interface DbfTable {
  fields: DbfField[];
  rows: number;
  /** one row's values (numbers for number columns, text otherwise); null for a deleted row */
  row(i: number): Record<string, string | number | null> | null;
}

/** The text encoding a `.cpg` names, for TextDecoder; '' when it names none we know. */
export function encodingOf(cpg: string): string {
  const s = cpg.trim().toLowerCase().replace(/[\s_]/g, '');
  if (!s) return '';
  if (s.includes('utf8') || s.includes('utf-8')) return 'utf-8';
  if (/^(ansi)?1252$|^cp1252$|^windows-?1252$/.test(s)) return 'windows-1252';
  if (/^(iso-?)?8859-?1$|^latin-?1$/.test(s)) return 'iso-8859-1';
  if (/^(iso-?)?8859-?15$/.test(s)) return 'iso-8859-15';
  if (/^(cp)?1250$|^windows-?1250$/.test(s)) return 'windows-1250';
  return '';
}

/** Reads a `.dbf` (dBASE III, as Shapefiles use it). Text is UTF-8 when it reads as such, else Windows-1252, unless `encoding` says. */
export function readDbf(buf: ArrayBuffer, encoding = ''): DbfTable {
  const v = new DataView(buf);
  if (buf.byteLength < 32) throw new ShapefileProblem('notDbf');
  const rows = v.getUint32(4, true);
  const headerLen = v.getUint16(8, true);
  const rowLen = v.getUint16(10, true);
  if (headerLen < 33 || rowLen < 1 || headerLen > buf.byteLength) throw new ShapefileProblem('notDbf');
  const bytes = new Uint8Array(buf);
  const ascii = new TextDecoder('iso-8859-1');
  const fields: DbfField[] = [];
  let offset = 1;
  for (let at = 32; at + 32 <= headerLen && bytes[at] !== 0x0d; at += 32) {
    const raw = ascii.decode(bytes.subarray(at, at + 11));
    const name = raw.replace(/\0.*$/s, '').trim();
    const type = String.fromCharCode(bytes[at + 11]).toUpperCase();
    const length = bytes[at + 16];
    fields.push({ name, type, offset, length });
    offset += length;
  }
  let decoder: TextDecoder;
  if (encoding) decoder = new TextDecoder(encoding);
  else {
    // UTF-8 if the text columns read as UTF-8, else the usual Windows codepage
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(headerLen, Math.min(bytes.length, headerLen + rowLen * Math.min(rows, 2000))));
      decoder = new TextDecoder('utf-8');
    } catch {
      decoder = new TextDecoder('windows-1252');
    }
  }
  const n = Math.min(rows, Math.floor((buf.byteLength - headerLen) / rowLen));
  return {
    fields,
    rows: n,
    row(i: number) {
      if (i < 0 || i >= n) return null;
      const at = headerLen + i * rowLen;
      if (bytes[at] === 0x2a) return null; // '*': deleted
      const out: Record<string, string | number | null> = {};
      for (const f of fields) {
        const cell = bytes.subarray(at + f.offset, at + f.offset + f.length);
        if (f.type === 'N' || f.type === 'F') {
          const s = ascii.decode(cell).trim();
          const x = s && !/^\*+$/.test(s) ? Number(s.replace(',', '.')) : NaN;
          out[f.name] = Number.isFinite(x) ? x : null;
        } else if (f.type === 'L') {
          const c = String.fromCharCode(cell[0] ?? 0x3f).toUpperCase();
          out[f.name] = 'YT'.includes(c) ? 'yes' : 'NF'.includes(c) ? 'no' : null;
        } else {
          const s = decoder.decode(cell).replace(/\0+$/, '').trim();
          out[f.name] = s || null;
        }
      }
      return out;
    },
  };
}
