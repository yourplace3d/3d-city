/**
 * Source: people per 100 m square anywhere in the world, from the European Commission's Global Human
 * Settlement Layer (GHS-POP R2023A, Joint Research Centre, CC BY 4.0). It's one world file, a 5.7 GB
 * GeoTIFF on AWS Open Data, in 512 × 512 tiles; its server lets a browser read parts of it (HTTP range
 * requests, CORS). So a square costs a few small reads: the file's header, where its tiles are, and the
 * one to four tiles under the square (a few hundred kB each), unpacked with the browser's own
 * `DecompressionStream`. Nothing else is fetched and nothing is kept.
 *
 * The numbers are an estimate, not a count: the JRC spreads each area's census count over its
 * buildings by their volume. It's good at telling dense from sparse, but it can put people where
 * buildings hold offices (a city centre). Where a census counts people per square (Germany, the
 * Netherlands), the panel offers that too.
 *
 * The grid is in Mollweide (ESRI:54009), equal-area, so each cell is a hectare everywhere; each cell
 * becomes a four-cornered area in the model's metres, slightly turned.
 */

import { makeProjector, type LngLat } from '../../geo/projection';
import { mollweideForward, mollweideInverse } from '../../geo/crs';
import type { AreaCut, AreaFeature } from './areaFile';

/** The year shown: the JRC's estimate for 2025 (from censuses around 2020, carried forward). */
export const GHS_POP_YEAR = 2025;
/** The column the values go in, so `areaProviders` knows what they are. */
export const GHS_POP_COLUMN = `GHS_POP_E${GHS_POP_YEAR}`;

export function ghsPopUrl(year = GHS_POP_YEAR): string {
  return `https://jrc-ghsl.s3.amazonaws.com/ghs-pop/r2023a/54009/100m/${year}/GHS_POP_E${year}_GLOBE_R2023A_54009_100_V1_0.tif`;
}

/** Reads `length` bytes from `from` (a range request, or a slice of a file in tests). */
export type ReadRange = (from: number, length: number, signal?: AbortSignal) => Promise<ArrayBuffer>;

export class GhsPopProblem extends Error {
  constructor(readonly kind: 'download' | 'unreadable') {
    super(kind);
    this.name = 'GhsPopProblem';
  }
}

/** What the file's header says about where its pixels are. */
export interface TiffLayout {
  little: boolean;
  width: number;
  height: number;
  tileW: number;
  tileH: number;
  tilesAcross: number;
  /** where the tile offsets and byte counts are, and how wide each entry is (bytes) */
  offsetsAt: number;
  offsetSize: number;
  countsAt: number;
  countSize: number;
  /** the grid: the top-left corner (map metres) and the pixel size */
  x0: number;
  y0: number;
  pxX: number;
  pxY: number;
  bitsPerSample: number;
  /** 1 unsigned, 2 signed, 3 float */
  sampleFormat: number;
  nodata: number;
}

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8, 17: 8, 18: 8 };

/** Reads the first image directory of a (Big)TIFF; `head` must hold it and the small values it points to. */
export function parseTiffLayout(head: ArrayBuffer): TiffLayout {
  const v = new DataView(head);
  const order = v.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) throw new GhsPopProblem('unreadable');
  const little = order === 0x4949;
  const big = v.getUint16(2, little) === 43;
  const u64 = (at: number) => Number(v.getBigUint64(at, little));
  const ifd = big ? u64(8) : v.getUint32(4, little);
  const count = big ? u64(ifd) : v.getUint16(ifd, little);
  const entry = big ? 20 : 12;
  const first = ifd + (big ? 8 : 2);
  const tags = new Map<number, { type: number; n: number; at: number }>();
  for (let i = 0; i < count; i++) {
    const e = first + i * entry;
    const tag = v.getUint16(e, little);
    const type = v.getUint16(e + 2, little);
    const n = big ? u64(e + 4) : v.getUint32(e + 4, little);
    const inline = big ? e + 12 : e + 8;
    const size = (TYPE_SIZE[type] ?? 1) * n;
    const at = size <= (big ? 8 : 4) ? inline : big ? u64(inline) : v.getUint32(inline, little);
    tags.set(tag, { type, n, at });
  }
  const read = (tag: number, k = 0): number => {
    const t = tags.get(tag);
    if (!t) return NaN;
    const at = t.at + k * (TYPE_SIZE[t.type] ?? 1);
    if (at + (TYPE_SIZE[t.type] ?? 1) > head.byteLength) return NaN;
    switch (t.type) {
      case 3:
        return v.getUint16(at, little);
      case 4:
        return v.getUint32(at, little);
      case 16:
        return u64(at);
      case 12:
        return v.getFloat64(at, little);
      case 11:
        return v.getFloat32(at, little);
      default:
        return NaN;
    }
  };
  const text = (tag: number): string => {
    const t = tags.get(tag);
    if (!t || t.at + t.n > head.byteLength) return '';
    return new TextDecoder().decode(new Uint8Array(head, t.at, t.n)).replace(/\0+$/, '');
  };
  const offsets = tags.get(324);
  const counts = tags.get(325);
  const layout: TiffLayout = {
    little,
    width: read(256),
    height: read(257),
    tileW: read(322),
    tileH: read(323),
    tilesAcross: 0,
    offsetsAt: offsets?.at ?? NaN,
    offsetSize: TYPE_SIZE[offsets?.type ?? 0] ?? 0,
    countsAt: counts?.at ?? NaN,
    countSize: TYPE_SIZE[counts?.type ?? 0] ?? 0,
    // ModelTiepoint: raster (i, j, k) → map (x, y, z); ModelPixelScale: (sx, sy, sz)
    x0: read(33922, 3) - read(33922, 0) * read(33550, 0),
    y0: read(33922, 4) + read(33922, 1) * read(33550, 1),
    pxX: read(33550, 0),
    pxY: read(33550, 1),
    bitsPerSample: read(258),
    sampleFormat: tags.has(339) ? read(339) : 1,
    nodata: Number(text(42113) || NaN),
  };
  layout.tilesAcross = Math.ceil(layout.width / layout.tileW);
  // tiled, deflated (8 or 32946), no predictor, one band of numbers: what the JRC's files are
  const compression = read(259);
  const predictor = tags.has(317) ? read(317) : 1;
  const plain = (n: number) => Number.isFinite(n) && n > 0;
  if (
    ![layout.width, layout.height, layout.tileW, layout.tileH, layout.pxX, layout.pxY, layout.offsetsAt, layout.countsAt].every(plain) ||
    !Number.isFinite(layout.x0) ||
    !Number.isFinite(layout.y0) ||
    (compression !== 8 && compression !== 32946) ||
    predictor !== 1 ||
    (tags.has(277) && read(277) !== 1) ||
    ![8, 16, 32, 64].includes(layout.bitsPerSample) ||
    ![1, 2, 3].includes(layout.sampleFormat) ||
    (layout.sampleFormat === 3 && layout.bitsPerSample < 32)
  ) {
    throw new GhsPopProblem('unreadable');
  }
  return layout;
}

/** Unpacks a zlib stream (TIFF's Deflate) with the browser's own decompressor. */
export async function inflate(data: ArrayBuffer): Promise<ArrayBuffer> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Response(stream).arrayBuffer();
}

/** A tile's pixels as numbers, or null where the file has no tile (open sea). */
type Tile = ((k: number) => number) | null;

/** Reads the tiles a set of pixels needs: their places in the file first (one read per row of tiles), then the tiles. */
async function readTiles(layout: TiffLayout, read: ReadRange, keys: number[], signal?: AbortSignal): Promise<Map<number, Tile>> {
  const out = new Map<number, Tile>();
  const entry = async (at: number, size: number, from: number, n: number) => {
    const buf = await read(at + from * size, n * size, signal);
    const v = new DataView(buf);
    return Array.from({ length: n }, (_, i) => (size === 8 ? Number(v.getBigUint64(i * size, layout.little)) : size === 4 ? v.getUint32(i * size, layout.little) : v.getUint16(i * size, layout.little)));
  };
  // consecutive tiles in one read
  const runs: [number, number][] = [];
  for (const k of [...keys].sort((a, b) => a - b)) {
    const last = runs[runs.length - 1];
    if (last && k === last[0] + last[1]) last[1]++;
    else runs.push([k, 1]);
  }
  const where = new Map<number, [number, number]>();
  await Promise.all(
    runs.map(async ([from, n]) => {
      const [offs, counts] = await Promise.all([entry(layout.offsetsAt, layout.offsetSize, from, n), entry(layout.countsAt, layout.countSize, from, n)]);
      for (let i = 0; i < n; i++) where.set(from + i, [offs[i], counts[i]]);
    }),
  );
  const bytes = layout.bitsPerSample / 8;
  await Promise.all(
    keys.map(async (k) => {
      const [off, count] = where.get(k) ?? [0, 0];
      if (!off || !count) return void out.set(k, null);
      const raw = await inflate(await read(off, count, signal));
      if (raw.byteLength < layout.tileW * layout.tileH * bytes) throw new GhsPopProblem('unreadable');
      const v = new DataView(raw);
      const { little, sampleFormat: f } = layout;
      const get =
        f === 3
          ? bytes === 8
            ? (i: number) => v.getFloat64(i * 8, little)
            : (i: number) => v.getFloat32(i * 4, little)
          : bytes === 1
            ? (i: number) => (f === 2 ? v.getInt8(i) : v.getUint8(i))
            : bytes === 2
              ? (i: number) => (f === 2 ? v.getInt16(i * 2, little) : v.getUint16(i * 2, little))
              : bytes === 4
                ? (i: number) => (f === 2 ? v.getInt32(i * 4, little) : v.getUint32(i * 4, little))
                : (i: number) => Number(f === 2 ? v.getBigInt64(i * 8, little) : v.getBigUint64(i * 8, little));
      out.set(k, get);
    }),
  );
  return out;
}

/** How many bytes of the file's start hold its header and the small values it points to. */
const HEAD_BYTES = 16 * 1024;

/**
 * People per 100 m cell for a square: the cells that reach into it (a cell's middle within half a
 * cell of its edge), as areas in the model's metres, with the number of people in each.
 */
export async function readGhsPop(read: ReadRange, center: LngLat, sizeM: number, signal?: AbortSignal): Promise<AreaCut> {
  const layout = parseTiffLayout(await read(0, HEAD_BYTES, signal));
  const proj = makeProjector(center);
  const h = sizeM / 2;
  // the square's corners in the grid's metres, with a cell to spare: the pixels to look at
  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;
  const pad = h + 2 * Math.max(layout.pxX, layout.pxY);
  for (const [e, n] of [
    [-pad, -pad],
    [pad, -pad],
    [pad, pad],
    [-pad, pad],
  ]) {
    const p = proj.toLngLat(e, n);
    const [x, y] = mollweideForward(p.lon, p.lat);
    xMin = Math.min(xMin, x);
    xMax = Math.max(xMax, x);
    yMin = Math.min(yMin, y);
    yMax = Math.max(yMax, y);
  }
  const col0 = Math.max(0, Math.floor((xMin - layout.x0) / layout.pxX));
  const col1 = Math.min(layout.width - 1, Math.floor((xMax - layout.x0) / layout.pxX));
  const row0 = Math.max(0, Math.floor((layout.y0 - yMax) / layout.pxY));
  const row1 = Math.min(layout.height - 1, Math.floor((layout.y0 - yMin) / layout.pxY));
  if (col1 < col0 || row1 < row0) throw new GhsPopProblem('unreadable');
  const cols = col1 - col0 + 1;
  const rows = row1 - row0 + 1;
  // the grid's corners in the model's metres, shared by neighbouring cells
  const corner = new Float64Array((rows + 1) * (cols + 1) * 2);
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const [lon, lat] = mollweideInverse(layout.x0 + (col0 + c) * layout.pxX, layout.y0 - (row0 + r) * layout.pxY);
      const [e, n] = proj.toLocal(lon, lat);
      const k = (r * (cols + 1) + c) * 2;
      corner[k] = e;
      corner[k + 1] = n;
    }
  }
  // every tile the pixels touch
  const keys = new Set<number>();
  for (let tr = Math.floor(row0 / layout.tileH); tr <= Math.floor(row1 / layout.tileH); tr++) {
    for (let tc = Math.floor(col0 / layout.tileW); tc <= Math.floor(col1 / layout.tileW); tc++) keys.add(tr * layout.tilesAcross + tc);
  }
  const tiles = await readTiles(layout, read, [...keys], signal);

  const reach = h + Math.max(layout.pxX, layout.pxY) / 2;
  const features: AreaFeature[] = [];
  const values: number[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = (r * (cols + 1) + c) * 2;
      const b = a + 2;
      const d = ((r + 1) * (cols + 1) + c) * 2;
      const e2 = d + 2;
      const midE = (corner[a] + corner[b] + corner[d] + corner[e2]) / 4;
      const midN = (corner[a + 1] + corner[b + 1] + corner[d + 1] + corner[e2 + 1]) / 4;
      if (Math.abs(midE) > reach || Math.abs(midN) > reach) continue;
      const row = row0 + r;
      const col = col0 + c;
      const tile = tiles.get(Math.floor(row / layout.tileH) * layout.tilesAcross + Math.floor(col / layout.tileW));
      let v = tile ? tile((row % layout.tileH) * layout.tileW + (col % layout.tileW)) : NaN;
      // no data (the sea, or outside the grid), or a marker for it
      if (!Number.isFinite(v) || v < 0 || v === layout.nodata) v = NaN;
      // the cell, counter-clockwise from its south-west corner
      features.push({ rings: [[corner[d], corner[d + 1], corner[e2], corner[e2 + 1], corner[b], corner[b + 1], corner[a], corner[a + 1]]], name: '', uncertain: false });
      values.push(v);
    }
  }
  // (all without a value, out at sea: the panel says there's nothing in this square)
  if (!features.length) throw new GhsPopProblem('unreadable');
  return {
    geometry: 'cells',
    cellM: Math.round(layout.pxX),
    features,
    columns: [GHS_POP_COLUMN],
    titles: {},
    values: [Float64Array.from(values)],
    inFile: features.length,
    part: `GHS_POP_E${GHS_POP_YEAR}`,
    extent: null,
  };
}

/** The range reader for the JRC's file on AWS. */
export function rangeOverHttp(url: string): ReadRange {
  return async (from, length, signal) => {
    const res = await fetch(url, { headers: { Range: `bytes=${from}-${from + length - 1}` }, signal });
    // 206 for a part; a server that ignores ranges would send the whole 5.7 GB: don't read that
    if (res.status !== 206) {
      void res.body?.cancel();
      throw new GhsPopProblem('download');
    }
    return res.arrayBuffer();
  };
}

/** People per 100 m cell for the square shown, from the JRC's world file. */
export function loadGhsPop(center: LngLat, sizeM: number, signal?: AbortSignal): Promise<AreaCut> {
  return readGhsPop(rangeOverHttp(ghsPopUrl()), center, sizeM, signal);
}
