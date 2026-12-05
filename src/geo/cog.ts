/**
 * A small reader for cloud-optimised GeoTIFFs: big images on a plain web server, stored in tiles
 * with their index at the front, so a browser can fetch the few kilobytes that say where
 * everything is and then only the tiles under one spot (HTTP range requests).
 *
 * It reads what the open Sentinel-2 archive stores (and what GDAL writes by default for such
 * images): classic TIFF, tiles, 8 or 16 bits per sample, pixels interleaved, deflate or no
 * compression, with or without the horizontal predictor. Anything else is refused with a reason
 * rather than shown wrong.
 */

/** Bytes `from` to `to` (inclusive) of a file. */
export type RangeReader = (url: string, from: number, to: number, signal?: AbortSignal) => Promise<Uint8Array>;

export class CogProblem extends Error {
  constructor(
    readonly reason: 'not-tiff' | 'unsupported' | 'short',
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
  }
}

/** One resolution of the image: level 0 is the full one, each next one about half as fine. */
export interface CogLevel {
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
  /** where each tile's bytes start, row by row */
  offsets: number[];
  byteCounts: number[];
}

export interface Cog {
  url: string;
  /** values per pixel: 3 for a colour picture, 1 for a map of classes */
  samples: number;
  levels: CogLevel[];
  compression: 'none' | 'deflate';
  predictor: boolean;
  /**
   * Bytes per value in the file. 16-bit values are read as 0–255, anything larger as 255: enough
   * for maps of classes, which older pictures store that way.
   */
  bytesPerSample: 1 | 2;
  littleEndian: boolean;
  /** the map coordinates of the picture's top left corner, and the size of a full-resolution pixel (m) */
  origin: [number, number] | null;
  pixel: [number, number] | null;
  /** the projection's EPSG code (326xx / 327xx for UTM north / south), if the file names one */
  epsg: number | null;
}

/** Enough for the index of every Sentinel-2 file (about 4 KB) and most others. */
const HEAD_BYTES = 16384;

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 11: 4, 12: 8, 16: 8 };

const TAG = {
  subfile: 254,
  width: 256,
  height: 257,
  bits: 258,
  compression: 259,
  samples: 277,
  planar: 284,
  predictor: 317,
  tileWidth: 322,
  tileHeight: 323,
  tileOffsets: 324,
  tileByteCounts: 325,
  sampleFormat: 339,
  pixelScale: 33550,
  tiepoint: 33922,
  geoKeys: 34735,
} as const;

/** Read a file's index: its sizes, where its tiles are, and where it lies on the map. */
export async function openCog(url: string, read: RangeReader, signal?: AbortSignal): Promise<Cog> {
  const head = await read(url, 0, HEAD_BYTES - 1, signal);
  if (head.length < 8) throw new CogProblem('short', 'no header');
  const little = head[0] === 0x49 && head[1] === 0x49;
  if (!little && !(head[0] === 0x4d && head[1] === 0x4d)) throw new CogProblem('not-tiff', 'no byte order mark');
  const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const hv = view(head);
  const magic = hv.getUint16(2, little);
  if (magic === 43) throw new CogProblem('unsupported', 'BigTIFF');
  if (magic !== 42) throw new CogProblem('not-tiff', `magic ${magic}`);

  /** bytes of the file's index: from the part already loaded, or fetched */
  const bytes = async (offset: number, length: number): Promise<Uint8Array> => {
    if (offset + length <= head.length) return head.subarray(offset, offset + length);
    const got = await read(url, offset, offset + length - 1, signal);
    if (got.length < length) throw new CogProblem('short', `index at ${offset}`);
    return got;
  };

  type Entries = Map<number, number[]>;
  const readIfd = async (offset: number): Promise<{ tags: Entries; next: number }> => {
    const count = view(await bytes(offset, 2)).getUint16(0, little);
    const body = await bytes(offset + 2, count * 12 + 4);
    const bv = view(body);
    const tags: Entries = new Map();
    for (let i = 0; i < count; i++) {
      const p = i * 12;
      const tag = bv.getUint16(p, little);
      const type = bv.getUint16(p + 2, little);
      const n = bv.getUint32(p + 4, little);
      const size = TYPE_SIZE[type];
      // only the tags we use, and never a list long enough to be a mistake
      if (!size || !Object.values(TAG).includes(tag as never) || n > 1_000_000) continue;
      const data = n * size <= 4 ? body.subarray(p + 8, p + 12) : await bytes(bv.getUint32(p + 8, little), n * size);
      const dv = view(data);
      const values: number[] = [];
      for (let k = 0; k < n; k++) {
        const q = k * size;
        values.push(
          type === 3 ? dv.getUint16(q, little)
          : type === 4 ? dv.getUint32(q, little)
          : type === 12 ? dv.getFloat64(q, little)
          : type === 16 ? Number(dv.getBigUint64(q, little))
          : dv.getUint8(q),
        );
      }
      tags.set(tag, values);
    }
    return { tags, next: bv.getUint32(count * 12, little) };
  };

  const one = (tags: Entries, tag: number, fallback?: number): number => {
    const v = tags.get(tag)?.[0] ?? fallback;
    if (v == null) throw new CogProblem('unsupported', `tag ${tag} missing`);
    return v;
  };

  const levels: CogLevel[] = [];
  let first: Entries | null = null;
  let offset = hv.getUint32(4, little);
  // a handful of resolutions at most; the cap only guards against a file that loops
  for (let i = 0; offset && i < 16; i++) {
    const { tags, next } = await readIfd(offset);
    offset = next;
    // masks and other pages that aren't a smaller copy of the picture
    if (i > 0 && !(one(tags, TAG.subfile, 0) & 1)) continue;
    if (!tags.has(TAG.tileOffsets) || !tags.has(TAG.tileByteCounts)) throw new CogProblem('unsupported', 'not tiled');
    levels.push({
      width: one(tags, TAG.width),
      height: one(tags, TAG.height),
      tileWidth: one(tags, TAG.tileWidth),
      tileHeight: one(tags, TAG.tileHeight),
      offsets: tags.get(TAG.tileOffsets)!,
      byteCounts: tags.get(TAG.tileByteCounts)!,
    });
    first ??= tags;
  }
  if (!first || !levels.length) throw new CogProblem('not-tiff', 'no image');

  const samples = one(first, TAG.samples, 1);
  const bits = first.get(TAG.bits) ?? [1];
  if ((bits[0] !== 8 && bits[0] !== 16) || bits.some((b) => b !== bits[0])) throw new CogProblem('unsupported', 'not 8 or 16 bits per sample');
  if (one(first, TAG.sampleFormat, 1) !== 1) throw new CogProblem('unsupported', 'not unsigned');
  if (samples > 1 && one(first, TAG.planar, 1) !== 1) throw new CogProblem('unsupported', 'bands stored apart');
  const c = one(first, TAG.compression, 1);
  if (c !== 1 && c !== 8 && c !== 32946) throw new CogProblem('unsupported', `compression ${c}`);
  const predictor = one(first, TAG.predictor, 1);
  if (predictor !== 1 && predictor !== 2) throw new CogProblem('unsupported', `predictor ${predictor}`);
  for (const l of levels) {
    const tiles = Math.ceil(l.width / l.tileWidth) * Math.ceil(l.height / l.tileHeight);
    if (!(l.tileWidth > 0 && l.tileHeight > 0) || l.offsets.length < tiles || l.byteCounts.length < tiles) throw new CogProblem('unsupported', 'tile index incomplete');
  }

  // where it lies: the map coordinates of one pixel corner, and the pixel's size
  const scale = first.get(TAG.pixelScale);
  const tie = first.get(TAG.tiepoint);
  const placed = !!scale && scale.length >= 2 && !!tie && tie.length >= 6;
  // the projection among the file's geo keys: sets of (key, where, count, value); 3072 names a projected system
  const keys = first.get(TAG.geoKeys) ?? [];
  let epsg: number | null = null;
  for (let k = 4; k + 3 < keys.length; k += 4) if (keys[k] === 3072 && keys[k + 1] === 0) epsg = keys[k + 3];

  return {
    url,
    samples,
    levels,
    compression: c === 1 ? 'none' : 'deflate',
    predictor: predictor === 2,
    bytesPerSample: bits[0] === 16 ? 2 : 1,
    littleEndian: little,
    origin: placed ? [tie![3] - tie![0] * scale![0], tie![4] + tie![1] * scale![1]] : null,
    pixel: placed ? [scale![0], scale![1]] : null,
    epsg,
  };
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Undo the horizontal predictor: each value is stored as its difference from the pixel to its left. */
export function undoPredictor(data: Uint8Array, width: number, samples: number): void {
  const row = width * samples;
  for (let start = 0; start + row <= data.length; start += row) {
    for (let i = start + samples; i < start + row; i++) data[i] = (data[i] + data[i - samples]) & 255;
  }
}

/** 16-bit values as bytes (0–255, larger ones 255), with the predictor undone on the way. */
export function narrow16(data: Uint8Array, width: number, samples: number, predictor: boolean, little: boolean): Uint8Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = data.length >> 1;
  const row = width * samples;
  const values = new Uint16Array(n);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    let v = view.getUint16(i * 2, little);
    if (predictor && i % row >= samples) v = (v + values[i - samples]) & 0xffff;
    values[i] = v;
    out[i] = v > 255 ? 255 : v;
  }
  return out;
}

/**
 * The pixels of a rectangle at one resolution: `width × height × samples` bytes, top row first.
 * Parts outside the picture, and tiles the file leaves out, come back as zeros (no data).
 */
export async function readCogWindow(cog: Cog, level: number, x0: number, y0: number, width: number, height: number, read: RangeReader, signal?: AbortSignal): Promise<Uint8Array> {
  const l = cog.levels[level];
  if (!l) throw new CogProblem('unsupported', `no level ${level}`);
  const { samples } = cog;
  const out = new Uint8Array(width * height * samples);
  const across = Math.ceil(l.width / l.tileWidth);
  const tx0 = Math.max(0, Math.floor(x0 / l.tileWidth));
  const ty0 = Math.max(0, Math.floor(y0 / l.tileHeight));
  const tx1 = Math.min(across - 1, Math.floor((x0 + width - 1) / l.tileWidth));
  const ty1 = Math.min(Math.ceil(l.height / l.tileHeight) - 1, Math.floor((y0 + height - 1) / l.tileHeight));
  const jobs: Promise<void>[] = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      const index = ty * across + tx;
      const size = l.byteCounts[index];
      if (!size) continue;
      jobs.push(
        (async () => {
          const packed = await read(cog.url, l.offsets[index], l.offsets[index] + size - 1, signal);
          let tile = cog.compression === 'deflate' ? await inflate(packed) : packed.slice();
          // one byte per value from here on
          const rowBytes = l.tileWidth * samples;
          if (tile.length < rowBytes * l.tileHeight * cog.bytesPerSample) throw new CogProblem('short', `tile ${index}`);
          if (cog.bytesPerSample === 2) tile = narrow16(tile, l.tileWidth, samples, cog.predictor, cog.littleEndian);
          else if (cog.predictor) undoPredictor(tile, l.tileWidth, samples);
          // the part of this tile inside the rectangle and inside the picture
          const left = Math.max(x0, tx * l.tileWidth);
          const right = Math.min(x0 + width, (tx + 1) * l.tileWidth, l.width);
          const top = Math.max(y0, ty * l.tileHeight);
          const bottom = Math.min(y0 + height, (ty + 1) * l.tileHeight, l.height);
          for (let y = top; y < bottom; y++) {
            const from = (y - ty * l.tileHeight) * rowBytes + (left - tx * l.tileWidth) * samples;
            out.set(tile.subarray(from, from + (right - left) * samples), ((y - y0) * width + (left - x0)) * samples);
          }
        })(),
      );
    }
  }
  await Promise.all(jobs);
  return out;
}

/** The server answered, but not with the file: 403 and 404 mean there is none. */
export class HttpProblem extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** Reads ranges with `fetch`, and counts what came over the wire. */
export function rangeReader(fetchFn: typeof fetch, onBytes?: (n: number) => void): RangeReader {
  return async (url, from, to, signal) => {
    const res = await fetchFn(url, { headers: { Range: `bytes=${from}-${to}` }, signal });
    // 206 is the range; 200 a server that sent the whole file (small test files)
    if (res.status !== 206 && res.status !== 200) throw new HttpProblem(res.status);
    const all = new Uint8Array(await res.arrayBuffer());
    onBytes?.(all.length);
    return res.status === 206 ? all : all.subarray(from, to + 1);
  };
}
