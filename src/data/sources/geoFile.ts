/**
 * Source: a map file of the user's own, for the layers that take one (Noise, Air; Homes and
 * Income read Shapefiles through here too). GeoJSON, an Esri Shapefile (a ZIP with its .shp, .dbf
 * and .prj, or those files picked together), or a CSV of points with latitude and longitude (or
 * eastings and northings in a national grid). Points, lines and areas keep all their columns; the
 * layer picks the one it needs.
 *
 * Read in the browser and never uploaded. Only what meets the square (and a margin) is kept, in
 * longitude and latitude; the file's extent and what it holds are counted for the panel.
 */

import { makeProjector, type LngLat } from '../../geo/projection';
import { epsgOf, epsgOfWkt, GUESSABLE, toLonLatFor, type ToLonLat } from '../../geo/crs';
import { listZip, openItem, ZipProblem, type ZipItem } from './zipFile';
import { encodingOf, readDbf, readShp, ShapefileProblem, type ShapeKind } from './shapefile';
import { parseValue, separatorOf, type Extent } from './areaFile';
import { splitCsv } from './gtfs';

export type { ShapeKind };

export interface GeoFeature {
  kind: ShapeKind;
  /** a polygon's rings, a line's pieces, or one point; each flat longitude, latitude pairs */
  parts: number[][];
  props: Record<string, string | number | null>;
}

export interface GeoCut {
  /** the features meeting the square (with the margin asked for) */
  features: GeoFeature[];
  /** how many points, lines and areas the whole file has */
  kinds: Record<ShapeKind, number>;
  /** where the whole file has data, or null */
  extent: Extent | null;
  /** the file read (inside a ZIP or a set of files: its name there) */
  part: string;
}

export type GeoProblemKind = 'unreadable' | 'noPlace' | 'projection' | 'tooBig' | 'sevenZip' | 'shpAlone';

export class GeoProblem extends Error {
  constructor(
    readonly kind: GeoProblemKind,
    readonly detail = '',
  ) {
    super(detail ? `${kind}: ${detail}` : kind);
    this.name = 'GeoProblem';
  }
}

export interface GeoArea {
  center: LngLat;
  sizeM: number;
  /** keep what is this far outside the square, too (m) */
  marginM?: number;
}

/** Read whole into memory: a city's noise map as a Shapefile is a few hundred MB at most. */
export const MAX_FILE_BYTES = 600 * 1024 * 1024;
/** More features than this in one square is more than a layer can draw. */
const MAX_FEATURES = 400_000;

// ------------------------------------------------------------------ one file or several

/** A file to read, wherever it is: picked on its own, or inside a ZIP. */
interface Piece {
  name: string;
  size: number;
  bytes(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

function pieceOfBlob(blob: Blob, name: string): Piece {
  return { name, size: blob.size, bytes: () => blob.arrayBuffer(), text: () => blob.text() };
}

function pieceOfZip(zip: Blob, item: ZipItem): Piece {
  return {
    name: item.name,
    size: item.size,
    bytes: async () => new Response(await openItem(zip, item)).arrayBuffer(),
    text: async () => new Response(await openItem(zip, item)).text(),
  };
}

const isZip = async (blob: Blob) => {
  const h = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  return h[0] === 0x50 && h[1] === 0x4b && h[2] === 3 && h[3] === 4;
};
const is7z = async (blob: Blob) => {
  const h = new Uint8Array(await blob.slice(0, 6).arrayBuffer());
  return h[0] === 0x37 && h[1] === 0x7a && h[2] === 0xbc && h[3] === 0xaf;
};

const base = (name: string) => name.replace(/^.*\//, '').replace(/\.[^.]+$/, '').toLowerCase();
const ext = (name: string) => (/\.([^./]+)$/.exec(name)?.[1] ?? '').toLowerCase();
const hidden = (name: string) => /(^|\/)(__MACOSX|\.)/.test(name);

/**
 * The pieces of what the user picked: the files themselves, or a ZIP's contents (one level of
 * ZIP inside a ZIP too, as some portals pack them).
 */
async function piecesOf(files: Array<{ blob: Blob; name: string }>): Promise<Piece[]> {
  const out: Piece[] = [];
  for (const f of files) {
    if (await is7z(f.blob)) throw new GeoProblem('sevenZip');
    if (await isZip(f.blob)) {
      let items: ZipItem[];
      try {
        items = await listZip(f.blob);
      } catch (err) {
        if (err instanceof ZipProblem) throw new GeoProblem('unreadable');
        throw err;
      }
      for (const item of items) {
        if (hidden(item.name) || item.size <= 0 || item.name.endsWith('/')) continue;
        if (ext(item.name) === 'zip' && item.size <= MAX_FILE_BYTES) {
          const inner = new Blob([await pieceOfZip(f.blob, item).bytes()]);
          out.push(...(await piecesOf([{ blob: inner, name: item.name }])));
        } else out.push(pieceOfZip(f.blob, item));
      }
      if (!out.length && items.some((i) => ext(i.name) === '7z')) throw new GeoProblem('sevenZip');
    } else out.push(pieceOfBlob(f.blob, f.name));
  }
  return out;
}

/**
 * Which piece to read: a Shapefile (with its table), GeoJSON, else CSV. Of several, the one whose
 * name `prefer` matches (a noise map's Lden over its Lnight), else the biggest.
 */
function pickPiece(pieces: Piece[], prefer?: RegExp, avoid?: RegExp): Piece | null {
  const score = (p: Piece) => (prefer?.test(p.name) ? 2 : 0) - (avoid?.test(p.name) ? 1 : 0);
  const best = (list: Piece[]) => [...list].sort((a, b) => score(b) - score(a) || b.size - a.size)[0] ?? null;
  const shp = pieces.filter((p) => ext(p.name) === 'shp');
  if (shp.length) return best(shp);
  const json = pieces.filter((p) => ['geojson', 'json'].includes(ext(p.name)) && !/metadata\.json$/i.test(p.name));
  if (json.length) return best(json);
  const csv = pieces.filter((p) => ['csv', 'txt', 'tsv'].includes(ext(p.name)));
  if (csv.length) return best(csv);
  return pieces.length === 1 ? pieces[0] : null;
}

// ------------------------------------------------------------------ projections

/** Of the projections a file's numbers could be in, the one that puts this position nearest the square (within `maxM`). */
export function guessToLonLat(sample: [number, number], center: LngLat, maxM = 150_000): ToLonLat | null {
  const [x, y] = sample;
  if (Math.abs(x) <= 180 && Math.abs(y) <= 90) {
    // degrees: longitude first, as GeoJSON wants; latitude first if that's nearer
    const p = makeProjector(center);
    const d = (lon: number, lat: number) => Math.hypot(...p.toLocal(lon, lat));
    return d(x, y) <= d(y, x) ? (a, b) => [a, b] : (a, b) => [b, a];
  }
  const p = makeProjector(center);
  const zone = Math.floor((center.lon + 180) / 6) + 1;
  const codes = [...GUESSABLE, (center.lat >= 0 ? 32600 : 32700) + zone];
  let best: ToLonLat | null = null;
  let bestD = maxM;
  for (const code of codes) {
    const f = toLonLatFor(code);
    if (!f) continue;
    const [lon, lat] = f(x, y);
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90) continue;
    const dist = Math.hypot(...p.toLocal(lon, lat));
    if (dist < bestD) {
      bestD = dist;
      best = f;
    }
  }
  return best;
}

// ------------------------------------------------------------------ cutting to the square

class Bounds {
  s = Infinity;
  w = Infinity;
  n = -Infinity;
  e = -Infinity;
  add(lon: number, lat: number): void {
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    if (lat < this.s) this.s = lat;
    if (lat > this.n) this.n = lat;
    if (lon < this.w) this.w = lon;
    if (lon > this.e) this.e = lon;
  }
  get extent(): Extent | null {
    return Number.isFinite(this.s) ? { south: this.s, west: this.w, north: this.n, east: this.e } : null;
  }
}

/** Turns positions of a file into kept features: projects, counts, and keeps those meeting the square. */
class Cutter {
  readonly features: GeoFeature[] = [];
  readonly kinds: Record<ShapeKind, number> = { point: 0, line: 0, polygon: 0 };
  readonly bounds = new Bounds();
  private readonly p;
  private readonly reach: number;
  constructor(
    area: GeoArea,
    readonly toLonLat: ToLonLat,
  ) {
    this.p = makeProjector(area.center);
    this.reach = area.sizeM / 2 + (area.marginM ?? 0);
  }

  /** Does a box in the file's units (x0, y0, x1, y1) come near the square? (Its corners, projected.) */
  boxNear(box: [number, number, number, number]): boolean {
    let e0 = Infinity;
    let e1 = -Infinity;
    let n0 = Infinity;
    let n1 = -Infinity;
    for (const [x, y] of [[box[0], box[1]], [box[2], box[3]], [box[0], box[3]], [box[2], box[1]]]) {
      const [lon, lat] = this.toLonLat(x, y);
      this.bounds.add(lon, lat);
      const [e, n] = this.p.toLocal(lon, lat);
      e0 = Math.min(e0, e);
      e1 = Math.max(e1, e);
      n0 = Math.min(n0, n);
      n1 = Math.max(n1, n);
    }
    const r = this.reach;
    return e1 >= -r && e0 <= r && n1 >= -r && n0 <= r;
  }

  /** Adds a feature whose parts are in the file's units; keeps it if it meets the square. */
  add(kind: ShapeKind, parts: number[][], props: Record<string, string | number | null>): void {
    this.kinds[kind]++;
    if (this.features.length >= MAX_FEATURES) return;
    const r = this.reach;
    let near = false;
    const out: number[][] = [];
    for (const part of parts) {
      const q: number[] = [];
      for (let i = 0; i + 1 < part.length; i += 2) {
        const [lon, lat] = this.toLonLat(part[i], part[i + 1]);
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
        this.bounds.add(lon, lat);
        q.push(lon, lat);
        if (!near) {
          const [e, n] = this.p.toLocal(lon, lat);
          if (Math.abs(e) <= r && Math.abs(n) <= r) near = true;
        }
      }
      if (q.length) out.push(q);
    }
    // an area or line can cross the square with all its corners outside
    if (!near && kind !== 'point' && out.length) {
      let e0 = Infinity;
      let e1 = -Infinity;
      let n0 = Infinity;
      let n1 = -Infinity;
      for (const q of out) {
        for (let i = 0; i < q.length; i += 2) {
          const [e, n] = this.p.toLocal(q[i], q[i + 1]);
          e0 = Math.min(e0, e);
          e1 = Math.max(e1, e);
          n0 = Math.min(n0, n);
          n1 = Math.max(n1, n);
        }
      }
      near = e1 >= -r && e0 <= r && n1 >= -r && n0 <= r;
    }
    if (near) this.features.push({ kind, parts: out, props });
  }
}

// ------------------------------------------------------------------ Shapefile

async function readShapefile(pieces: Piece[], shp: Piece, area: GeoArea): Promise<GeoCut> {
  const stem = base(shp.name);
  const sibling = (e: string) => pieces.find((p) => base(p.name) === stem && ext(p.name) === e) ?? null;
  const dbf = sibling('dbf');
  if (!dbf) throw new GeoProblem('shpAlone');
  if (shp.size + dbf.size > MAX_FILE_BYTES) throw new GeoProblem('tooBig');
  const prj = sibling('prj');
  const cpg = sibling('cpg');
  const wkt = prj ? await prj.text() : '';
  let toLonLat: ToLonLat | null = null;
  if (wkt.trim()) {
    const code = epsgOfWkt(wkt);
    toLonLat = code ? toLonLatFor(code) : null;
  }
  let shapesBuf: ArrayBuffer;
  let tableBuf: ArrayBuffer;
  try {
    [shapesBuf, tableBuf] = await Promise.all([shp.bytes(), dbf.bytes()]);
  } catch {
    throw new GeoProblem('unreadable');
  }
  try {
    if (!toLonLat) {
      // no .prj, or one we don't know: the projection that puts the file's middle near the square
      if (shapesBuf.byteLength < 100) throw new GeoProblem('unreadable');
      const h = new DataView(shapesBuf);
      const mid: [number, number] = [(h.getFloat64(36, true) + h.getFloat64(52, true)) / 2, (h.getFloat64(44, true) + h.getFloat64(60, true)) / 2];
      toLonLat = Number.isFinite(mid[0]) && Number.isFinite(mid[1]) ? guessToLonLat(mid, area.center, 1_000_000) : null;
      if (!toLonLat) throw new GeoProblem('projection', wkt.slice(0, 80));
    }
    const cutter = new Cutter(area, toLonLat);
    const kindsAll: Record<ShapeKind, number> = { point: 0, line: 0, polygon: 0 };
    const shapes = readShp(shapesBuf, (box) => cutter.boxNear(box));
    const table = readDbf(tableBuf, cpg ? encodingOf(await cpg.text()) : '');
    shapes.forEach((s, i) => {
      if (!s) return;
      const props = table.row(i);
      if (!props) return;
      cutter.add(s.kind, s.parts, props);
    });
    // shapes far away were skipped unread: count them by the file's own type
    const v = new DataView(shapesBuf);
    const type = v.getInt32(32, true);
    const fileKind: ShapeKind | null = [1, 11, 21, 8, 18, 28].includes(type) ? 'point' : [3, 13, 23].includes(type) ? 'line' : [5, 15, 25].includes(type) ? 'polygon' : null;
    if (fileKind) kindsAll[fileKind] = shapes.length;
    if (!shapes.length) throw new GeoProblem('noPlace');
    return { features: cutter.features, kinds: fileKind ? kindsAll : cutter.kinds, extent: cutter.bounds.extent, part: shp.name };
  } catch (err) {
    if (err instanceof ShapefileProblem) throw new GeoProblem('unreadable');
    throw err;
  }
}

// ------------------------------------------------------------------ GeoJSON

interface JsonGeometry {
  type?: string;
  coordinates?: unknown;
  geometries?: JsonGeometry[];
}

function firstPosition(c: unknown): [number, number] | null {
  let v = c;
  while (Array.isArray(v) && Array.isArray(v[0])) v = v[0];
  return Array.isArray(v) && typeof v[0] === 'number' && typeof v[1] === 'number' ? [v[0], v[1]] : null;
}

const flat = (positions: unknown): number[] => {
  const out: number[] = [];
  if (!Array.isArray(positions)) return out;
  for (const p of positions) if (Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number') out.push(p[0], p[1]);
  return out;
};

/** Reads a parsed GeoJSON document (a FeatureCollection or one Feature): points, lines and areas. */
export function cutGeoJson(doc: unknown, part: string, area: GeoArea): GeoCut {
  const d = doc as { type?: string; features?: unknown[]; crs?: { properties?: { name?: string } }; geometry?: unknown; properties?: unknown };
  const list = (d?.type === 'FeatureCollection' && Array.isArray(d.features) ? d.features : d?.type === 'Feature' ? [d] : []) as Array<{ geometry?: JsonGeometry | null; properties?: Record<string, unknown> | null }>;
  if (!list.length) throw new GeoProblem(d?.type === 'FeatureCollection' ? 'noPlace' : 'unreadable');
  let toLonLat: ToLonLat | null = null;
  const named = d.crs?.properties?.name;
  if (named) {
    const code = epsgOf(named);
    toLonLat = code ? toLonLatFor(code) : null;
  }
  if (!toLonLat) {
    const sample = list.map((f) => firstPosition(f.geometry?.coordinates ?? f.geometry?.geometries?.[0]?.coordinates)).find(Boolean) ?? null;
    if (!sample) throw new GeoProblem('noPlace');
    toLonLat = guessToLonLat(sample, area.center);
    if (!toLonLat) throw new GeoProblem('projection', named ?? '');
  }
  const cutter = new Cutter(area, toLonLat);
  const props = (p: Record<string, unknown> | null | undefined) => {
    const out: Record<string, string | number | null> = {};
    for (const [k, v] of Object.entries(p ?? {})) out[k] = typeof v === 'number' || typeof v === 'string' ? v : v == null ? null : String(v);
    return out;
  };
  const addGeometry = (g: JsonGeometry | null | undefined, pr: Record<string, string | number | null>) => {
    if (!g) return;
    const c = g.coordinates as unknown[];
    switch (g.type) {
      case 'Point':
        if (Array.isArray(c) && typeof c[0] === 'number') cutter.add('point', [[c[0] as number, c[1] as number]], pr);
        break;
      case 'MultiPoint':
        if (Array.isArray(c)) for (const q of c) if (Array.isArray(q)) cutter.add('point', [flat([q])], pr);
        break;
      case 'LineString':
        cutter.add('line', [flat(c)], pr);
        break;
      case 'MultiLineString':
        if (Array.isArray(c)) cutter.add('line', c.map(flat), pr);
        break;
      case 'Polygon':
        if (Array.isArray(c)) cutter.add('polygon', c.map(flat).filter((r) => r.length >= 6), pr);
        break;
      case 'MultiPolygon':
        if (Array.isArray(c)) cutter.add('polygon', (c as unknown[][]).flatMap((poly) => (Array.isArray(poly) ? poly.map(flat) : [])).filter((r) => r.length >= 6), pr);
        break;
      case 'GeometryCollection':
        for (const sub of g.geometries ?? []) addGeometry(sub, pr);
        break;
    }
  };
  for (const f of list) addGeometry(f.geometry, props(f.properties));
  if (!cutter.kinds.point && !cutter.kinds.line && !cutter.kinds.polygon) throw new GeoProblem('noPlace');
  return { features: cutter.features, kinds: cutter.kinds, extent: cutter.bounds.extent, part };
}

// ------------------------------------------------------------------ CSV of points

const LAT = /^(lat|latitude|breite|breitengrad|y_?wgs84|lat_?wgs84|wgs84_?lat|latitud|decimallatitude)$/i;
const LON = /^(lon|lng|long|longitude|laenge|länge|laengengrad|x_?wgs84|lon_?wgs84|wgs84_?lon|longitud|decimallongitude)$/i;
const EAST = /^(x|easting|east|rechtswert|x_?coord(inate)?|xcoord|os_?grid_?x|x_?os.*|e)$/i;
const NORTH = /^(y|northing|north|hochwert|y_?coord(inate)?|ycoord|os_?grid_?y|y_?os.*|n)$/i;

/** Reads a CSV of points: latitude and longitude columns, or eastings and northings in a grid the app knows. */
export function cutCsv(text: string, part: string, area: GeoArea): GeoCut {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const header = lines[0] ?? '';
  const sep = separatorOf(header);
  const cells: string[] = [];
  const n0 = splitCsv(header, cells, sep);
  const names = cells.slice(0, n0).map((c) => c.trim().replace(/^"|"$/g, ''));
  const find = (re: RegExp) => names.findIndex((n) => re.test(n.replace(/[\s.]+/g, '_')));
  let ix = find(LON);
  let iy = find(LAT);
  let projected = false;
  if (ix < 0 || iy < 0) {
    ix = find(EAST);
    iy = find(NORTH);
    projected = true;
  }
  if (ix < 0 || iy < 0) throw new GeoProblem('noPlace');
  // decimal commas when the separator isn't a comma and the numbers have them
  const comma = sep !== ',' && /\d,\d/.test(lines.slice(1, 50).join('\n'));
  let toLonLat: ToLonLat | null = null;
  let cutter: Cutter | null = null;
  let rows = 0;
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    if (!line.trim()) continue;
    const n = splitCsv(line, cells, sep);
    const x = parseValue(cells[ix], comma);
    const y = parseValue(cells[iy], comma);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (!toLonLat) {
      toLonLat = projected ? guessToLonLat([x, y], area.center) : (a, b) => [a, b];
      if (!toLonLat) throw new GeoProblem('projection');
      cutter = new Cutter(area, toLonLat);
    }
    const props: Record<string, string | number | null> = {};
    for (let c = 0; c < Math.min(n, names.length); c++) {
      if (c === ix || c === iy) continue;
      const raw = cells[c].trim();
      const v = parseValue(raw, comma);
      props[names[c]] = Number.isFinite(v) ? v : raw || null;
    }
    cutter!.add('point', [[x, y]], props);
    rows++;
  }
  if (!rows || !cutter) throw new GeoProblem('noPlace');
  return { features: cutter.features, kinds: cutter.kinds, extent: cutter.bounds.extent, part };
}

// ------------------------------------------------------------------ the whole

export interface GeoReadOptions {
  /** of several maps in a file, the one whose name matches (a noise map's Lden over Lnight) */
  prefer?: RegExp;
  avoid?: RegExp;
}

/** Reads what the user picked (one file, a ZIP, or a Shapefile's parts together) for the square. */
export async function cutGeoFiles(files: Array<{ blob: Blob; name: string }>, area: GeoArea, opts: GeoReadOptions = {}): Promise<GeoCut> {
  const pieces = await piecesOf(files);
  const piece = pickPiece(pieces, opts.prefer, opts.avoid);
  if (!piece) throw new GeoProblem(pieces.some((p) => ext(p.name) === 'dbf') ? 'shpAlone' : 'unreadable');
  if (ext(piece.name) === 'shp') return readShapefile(pieces, piece, area);
  if (piece.size > MAX_FILE_BYTES) throw new GeoProblem('tooBig');
  const head = new Uint8Array((await piece.bytes()).slice(0, 4));
  if (head[0] === 0x00 && head[1] === 0x00 && head[2] === 0x27 && head[3] === 0x0a) throw new GeoProblem('shpAlone');
  const text = await piece.text();
  const start = text.replace(/^﻿/, '').trimStart();
  if (start.startsWith('{') || start.startsWith('[')) {
    let doc: unknown;
    try {
      doc = JSON.parse(start);
    } catch {
      throw new GeoProblem('unreadable');
    }
    return cutGeoJson(doc, piece.name, area);
  }
  return cutCsv(text, piece.name, area);
}

// ------------------------------------------------------------------ columns

/** The first number in a value: 57.5, "55-59", "≥ 75 dB", "55 bis 60"; a value under a bound ("<55") is just under it. */
export function numberIn(v: string | number | null | undefined): number {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return NaN;
  const m = /-?\d+(?:[.,]\d+)?/.exec(v);
  if (!m) return NaN;
  const x = Number(m[0].replace(',', '.'));
  return /^\s*(<|&lt;|unter|below|under|kleiner|less)/i.test(v) ? x - 0.1 : x;
}

/** A column's name boiled down for matching: "PM2.5 (µg/m³)" → "pm25gm3". */
export const plainName = (s: string) => s.toLowerCase().replace(/µ/g, '').replace(/[^a-z0-9]/g, '');

/** The columns of the kept features with numbers in them (as numbers, or in text), in the file's order. */
export function numberColumns(features: GeoFeature[]): string[] {
  const seen = new Map<string, number>();
  for (const f of features.slice(0, 5000)) {
    for (const [k, v] of Object.entries(f.props)) {
      if (!seen.has(k)) seen.set(k, 0);
      if (Number.isFinite(numberIn(v))) seen.set(k, seen.get(k)! + 1);
    }
  }
  return [...seen].filter(([, n]) => n > 0).map(([k]) => k);
}
