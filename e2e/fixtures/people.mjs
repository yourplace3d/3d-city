// A small stand-in for the JRC's world population grid (GHS-POP): a tiled BigTIFF in Mollweide,
// 100 m cells, Float64, deflated, laid out as the real file is, around any centre. The unit tests read
// it as bytes; the end-to-end test answers the real file's range requests with it.
import { deflateSync } from 'node:zlib';

const R = 6378137;
const DEG = Math.PI / 180;

/** Longitude, latitude to Mollweide metres (ESRI:54009), as the app's own `mollweideForward`. */
export function mollweide(lon, lat) {
  const phi = lat * DEG;
  let t = phi;
  if (Math.abs(Math.abs(phi) - Math.PI / 2) > 1e-12) {
    for (let i = 0; i < 30; i++) {
      const d = (2 * t + Math.sin(2 * t) - Math.PI * Math.sin(phi)) / (2 + 2 * Math.cos(2 * t));
      t -= d;
      if (Math.abs(d) < 1e-13) break;
    }
  }
  return [((R * 2 * Math.SQRT2) / Math.PI) * lon * DEG * Math.cos(t), R * Math.SQRT2 * Math.sin(t)];
}

/** People in the cell whose middle is (x, y) metres from the centre: most in the middle, fewer outwards, none far out. */
export const crowd = (x, y) => {
  const d = Math.hypot(x, y);
  return d > 3500 ? 0 : Math.round(300 * Math.exp(-d / 900) * 10) / 10;
};

/**
 * The file: `half` metres each way from the centre (rounded out to whole tiles), `tile` pixels a tile.
 * `value(x, y, col, row)` gives a cell's people; `empty` lists tiles left out (as the real file leaves
 * out the open sea), `nodata` cells get the file's no-data marker.
 */
export function ghsTiff({ center, half = 4000, tile = 32, value = crowd, empty = [], nodata = () => false } = {}) {
  const px = 100;
  const [cx, cy] = mollweide(center.lon, center.lat);
  const tiles = Math.ceil((2 * half) / (px * tile));
  const size = tiles * tile;
  // the grid lines fall on whole hundreds, as the real file's do
  const x0 = Math.floor((cx - (size * px) / 2) / px) * px;
  const y0 = Math.ceil((cy + (size * px) / 2) / px) * px;
  const data = [];
  for (let tr = 0; tr < tiles; tr++) {
    for (let tc = 0; tc < tiles; tc++) {
      const k = tr * tiles + tc;
      if (empty.includes(k)) {
        data.push(null);
        continue;
      }
      const raw = Buffer.alloc(tile * tile * 8);
      for (let r = 0; r < tile; r++) {
        for (let c = 0; c < tile; c++) {
          const col = tc * tile + c;
          const row = tr * tile + r;
          const x = x0 + (col + 0.5) * px - cx;
          const y = y0 - (row + 0.5) * px - cy;
          raw.writeDoubleLE(nodata(col, row) ? -200 : value(x, y, col, row), (r * tile + c) * 8);
        }
      }
      data.push(deflateSync(raw));
    }
  }
  const n = tiles * tiles;
  const u16 = (v) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(v);
    return b;
  };
  const u32 = (v) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v);
    return b;
  };
  const doubles = (vs) => {
    const b = Buffer.alloc(vs.length * 8);
    vs.forEach((v, i) => b.writeDoubleLE(v, i * 8));
    return b;
  };
  const offsets = Buffer.alloc(n * 8);
  const counts = Buffer.alloc(n * 4);
  // [tag, type, count, data]; data of 8 bytes or less sits in the entry itself, as TIFF has it
  const tags = [
    [256, 4, 1, u32(size)],
    [257, 4, 1, u32(size)],
    [258, 3, 1, u16(64)],
    [259, 3, 1, u16(8)],
    [262, 3, 1, u16(1)],
    [277, 3, 1, u16(1)],
    [284, 3, 1, u16(1)],
    [317, 3, 1, u16(1)],
    [322, 3, 1, u16(tile)],
    [323, 3, 1, u16(tile)],
    [324, 16, n, offsets],
    [325, 4, n, counts],
    [339, 3, 1, u16(3)],
    [33550, 12, 3, doubles([px, px, 0])],
    [33922, 12, 6, doubles([0, 0, 0, x0, y0, 0])],
    [42113, 2, 5, Buffer.from('-200\0', 'latin1')],
  ];
  // layout: header (16), the directory, the values that don't fit in it, then the tiles
  const dirAt = 16;
  const dirSize = 8 + tags.length * 20 + 8;
  let at = dirAt + dirSize;
  const outside = [];
  const where = tags.map(([, , , data]) => {
    if (data.length <= 8) return -1;
    const w = at;
    outside.push(data);
    at += data.length;
    return w;
  });
  const tileBytes = [];
  data.forEach((d, k) => {
    if (!d) return;
    offsets.writeBigUInt64LE(BigInt(at), k * 8);
    counts.writeUInt32LE(d.length, k * 4);
    tileBytes.push(d);
    at += d.length;
  });
  const head = Buffer.alloc(16);
  head.write('II', 0, 'latin1');
  head.writeUInt16LE(43, 2);
  head.writeUInt16LE(8, 4);
  head.writeBigUInt64LE(BigInt(dirAt), 8);
  const dir = Buffer.alloc(dirSize);
  dir.writeBigUInt64LE(BigInt(tags.length), 0);
  tags.forEach(([id, type, count, value], i) => {
    const e = 8 + i * 20;
    dir.writeUInt16LE(id, e);
    dir.writeUInt16LE(type, e + 2);
    dir.writeBigUInt64LE(BigInt(count), e + 4);
    if (where[i] < 0) value.copy(dir, e + 12);
    else dir.writeBigUInt64LE(BigInt(where[i]), e + 12);
  });
  return { bytes: new Uint8Array(Buffer.concat([head, dir, ...outside, ...tileBytes])), x0, y0, size, tiles, cx, cy };
}

/** Answers a `Range: bytes=a-b` request from the file's bytes, as S3 does (206). */
export function rangeReply(bytes, rangeHeader) {
  const m = /bytes=(\d+)-(\d+)/.exec(rangeHeader ?? '');
  if (!m) return { status: 200, body: Buffer.from(bytes) };
  const from = Number(m[1]);
  const to = Math.min(bytes.length - 1, Number(m[2]));
  return { status: 206, body: Buffer.from(bytes.subarray(from, to + 1)), headers: { 'Content-Range': `bytes ${from}-${to}/${bytes.length}` } };
}

/**
 * CBS's 100 m squares as PDOK answers a box (`bbox=south,west,north,east,urn…`): every square of a
 * made-up grid around Amsterdam that touches the box, so squares on a seam between two pieces come
 * in both answers, as they do from PDOK. Residents fall off from the centre; squares with fewer than
 * five get CBS's placeholder, −99997.
 */
export const CBS_CENTRE = { lat: 52.3702, lon: 4.8952 };
export function cbsSquares(bboxParam) {
  const [s, w, n, e] = String(bboxParam).split(',').slice(0, 4).map(Number);
  const dLat = 100 / 111320;
  const dLon = 100 / (111320 * Math.cos(CBS_CENTRE.lat * DEG));
  const features = [];
  for (let i = Math.floor((s - CBS_CENTRE.lat) / dLat); CBS_CENTRE.lat + i * dLat < n; i++) {
    for (let j = Math.floor((w - CBS_CENTRE.lon) / dLon); CBS_CENTRE.lon + j * dLon < e; j++) {
      const lat0 = CBS_CENTRE.lat + i * dLat;
      const lon0 = CBS_CENTRE.lon + j * dLon;
      const people = Math.round(crowd((j + 0.5) * 100, (i + 0.5) * 100) / 5) * 5;
      const ring = [
        [lon0, lat0 + dLat],
        [lon0 + dLon, lat0 + dLat],
        [lon0 + dLon, lat0],
        [lon0, lat0],
        [lon0, lat0 + dLat],
      ];
      features.push({ type: 'Feature', properties: { aantalInwoners: people < 5 ? -99997 : people }, geometry: { type: 'MultiPolygon', coordinates: [[ring]] } });
    }
  }
  return { type: 'FeatureCollection', numberMatched: features.length, features };
}
