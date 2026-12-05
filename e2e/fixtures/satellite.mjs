/**
 * A stand-in for the open Sentinel-2 archive (the bucket the satellite image reads from): its
 * folder listings and its pictures, made up but in the archive's own formats. Pictures are
 * cloud-optimised GeoTIFFs as GDAL writes them (tiles, deflate, the horizontal predictor),
 * answered range by range.
 *
 * The pictures tell where they are and which they are: red grows towards the east, green towards
 * the north, and blue names the picture. Each comes with a map of clouds that is clear, cloudy,
 * or cloudy over the eastern half.
 */

import { deflateSync } from 'node:zlib';

/** The test place of the end-to-end checks (Stuttgart), in the archive's tile 32UNV. */
export const SAT_PLACE = { lat: 48.7765, lon: 9.1772 };

/**
 * The pictures of the test place, by how many days ago they were taken. The newest three are no
 * use; then come two clear ones (the second with bright roofs marked as cloud here and there), a
 * cloudy one and a clear one; then nothing for well over a year.
 */
export const SAT_SCENES = [
  { daysAgo: 1, sky: 'cloudy' },
  { daysAgo: 3, sky: 'cloudy' },
  { daysAgo: 6, sky: 'east' },
  { daysAgo: 9, sky: 'clear' },
  // a sunny day over bright roofs, in the older pictures' 16-bit form
  { daysAgo: 14, sky: 'roofs', bits: 16 },
  { daysAgo: 40, sky: 'cloudy' },
  { daysAgo: 75, sky: 'clear' },
  { daysAgo: 600, sky: 'cloudy' },
  { daysAgo: 640, sky: 'clear' },
];

/** The blue of a picture: which one it is. */
export const sceneBlue = (index) => 40 + index * 20;

/** UTM metres of a point (Krüger's series, good to a millimetre). */
export function utm(lat, lon, zone, south = false) {
  const a = 6378137;
  const f = 1 / 298.257223563;
  const n = f / (2 - f);
  const A = (a / (1 + n)) * (1 + (n * n) / 4 + n ** 4 / 64);
  const alpha = [n / 2 - (2 / 3) * n * n + (5 / 16) * n ** 3, (13 / 48) * n * n - (3 / 5) * n ** 3, (61 / 240) * n ** 3];
  const e = Math.sqrt(f * (2 - f));
  const phi = (lat * Math.PI) / 180;
  const lam = ((lon - (zone * 6 - 183)) * Math.PI) / 180;
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi)));
  const xi = Math.atan2(t, Math.cos(lam));
  const eta = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));
  let x = eta;
  let y = xi;
  for (let j = 1; j <= 3; j++) {
    x += alpha[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
    y += alpha[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
  }
  return [500000 + 0.9996 * A * x, (south ? 10000000 : 0) + 0.9996 * A * y];
}

/**
 * A cloud-optimised GeoTIFF. `pages`: the picture, then smaller copies of it (and, with
 * `mask: true`, a page that is neither), each `{ width, height, tile, value(x, y) }` where
 * `value` gives a pixel's samples; `skip(tx, ty)` leaves a tile out, as the archive does for
 * empty ones. `origin` is the top left corner in map metres, `pixel` the first page's pixel size.
 */
export function makeCog({ pages, samples, origin, pixel, epsg, compress = true, predictor = true, bits = 8 }) {
  const bytes = bits / 8;
  const built = pages.map((p) => {
    const across = Math.ceil(p.width / p.tile);
    const down = Math.ceil(p.height / p.tile);
    const tiles = [];
    for (let ty = 0; ty < down; ty++) {
      for (let tx = 0; tx < across; tx++) {
        if (p.skip?.(tx, ty)) {
          tiles.push(null);
          continue;
        }
        const raw = Buffer.alloc(p.tile * p.tile * samples * bytes);
        const at = (i) => (bytes === 2 ? raw.readUInt16LE(i * 2) : raw[i]);
        const put = (i, v) => (bytes === 2 ? raw.writeUInt16LE(v & 0xffff, i * 2) : (raw[i] = v & 255));
        for (let y = 0; y < p.tile; y++) {
          for (let x = 0; x < p.tile; x++) {
            const px = tx * p.tile + x;
            const py = ty * p.tile + y;
            if (px >= p.width || py >= p.height) continue;
            const v = p.value(px, py);
            for (let c = 0; c < samples; c++) put((y * p.tile + x) * samples + c, samples === 1 ? v : v[c]);
          }
        }
        if (predictor) {
          const row = p.tile * samples;
          for (let start = 0; start < p.tile * row; start += row) {
            for (let i = start + row - 1; i >= start + samples; i--) put(i, at(i) - at(i - samples));
          }
        }
        tiles.push(compress ? deflateSync(raw) : raw);
      }
    }
    return { ...p, tiles };
  });

  // each page's list of entries: [tag, type (3 short, 4 long, 12 double), values]
  const entriesOf = (p, first) => {
    const e = [
      [254, 4, [p.mask ? 4 : first ? 0 : 1]],
      [256, 3, [p.width]],
      [257, 3, [p.height]],
      [258, 3, Array(samples).fill(bits)],
      [259, 3, [compress ? 8 : 1]],
      [262, 3, [samples === 3 ? 2 : 1]],
      [277, 3, [samples]],
      [284, 3, [1]],
      [317, 3, [predictor ? 2 : 1]],
      [322, 3, [p.tile]],
      [323, 3, [p.tile]],
      [324, 4, p.tiles.map(() => 0)],
      [325, 4, p.tiles.map((t) => t?.length ?? 0)],
      [339, 3, Array(samples).fill(1)],
    ];
    if (first) {
      e.push([33550, 12, [pixel, pixel, 0]], [33922, 12, [0, 0, 0, origin[0], origin[1], 0]], [34735, 3, [1, 1, 0, 2, 1024, 0, 1, 1, 3072, 0, 1, epsg]]);
    }
    return e;
  };
  const SIZE = { 3: 2, 4: 4, 12: 8 };
  const lists = built.map((p, i) => entriesOf(p, i === 0));
  // lay the file out: header, each page's index with its long lists behind it, then the tiles
  let at = 8;
  const ifdAt = [];
  const extraAt = lists.map((list) => {
    ifdAt.push(at);
    at += 2 + list.length * 12 + 4;
    return list.map(([, type, values]) => {
      const bytes = values.length * SIZE[type];
      if (bytes <= 4) return 0;
      const here = at;
      at += bytes + (bytes % 2);
      return here;
    });
  });
  built.forEach((p, i) => {
    const offsets = lists[i].find(([tag]) => tag === 324)[2];
    p.tiles.forEach((t, k) => {
      if (!t) return;
      offsets[k] = at;
      at += t.length;
    });
  });

  const out = Buffer.alloc(at);
  out.write('II', 0, 'latin1');
  out.writeUInt16LE(42, 2);
  out.writeUInt32LE(ifdAt[0], 4);
  const put = (type, value, pos) => (type === 3 ? out.writeUInt16LE(value, pos) : type === 4 ? out.writeUInt32LE(value, pos) : out.writeDoubleLE(value, pos));
  lists.forEach((list, i) => {
    let pos = ifdAt[i];
    out.writeUInt16LE(list.length, pos);
    pos += 2;
    list.forEach(([tag, type, values], k) => {
      out.writeUInt16LE(tag, pos);
      out.writeUInt16LE(type, pos + 2);
      out.writeUInt32LE(values.length, pos + 4);
      const extra = extraAt[i][k];
      if (extra) out.writeUInt32LE(extra, pos + 8);
      values.forEach((v, j) => put(type, v, (extra || pos + 8) + j * SIZE[type]));
      pos += 12;
    });
    out.writeUInt32LE(ifdAt[i + 1] ?? 0, pos);
  });
  built.forEach((p, i) => {
    const offsets = lists[i].find(([tag]) => tag === 324)[2];
    p.tiles.forEach((t, k) => t && t.copy(out, offsets[k]));
  });
  return new Uint8Array(out.buffer, out.byteOffset, out.length);
}

const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));

/** The colour of a made-up picture at a point `de`, `dn` metres east and north of its place. */
export const sceneColour = (de, dn, blue) => [clamp(128 + de / 16), clamp(128 + dn / 16), blue];

/** A made-up picture of a place: 6.4 km wide at 10 m to the pixel, with one smaller copy. */
export function sceneTci(e0, n0, blue) {
  const origin = [Math.round(e0 / 20) * 20 - 3200, Math.round(n0 / 20) * 20 + 3200];
  const page = (size, m) => ({ width: size, height: size, tile: 256, value: (x, y) => sceneColour(origin[0] + (x + 0.5) * m - e0, origin[1] - (y + 0.5) * m - n0, blue) });
  return { origin, bytes: makeCog({ pages: [page(640, 10), page(320, 20)], samples: 3, origin, pixel: 10, epsg: 32632 }) };
}

/**
 * Its map of what the satellite saw, 20 m to the pixel: 4 is vegetation, 5 bare ground, 9 cloud,
 * 8 "perhaps cloud". A clear one has marks scattered over it, as the real maps have on bright
 * roofs; `bits: 16` stores it as the archive's older pictures do.
 */
export function sceneScl(e0, n0, sky, bits = 8) {
  const origin = [Math.round(e0 / 20) * 20 - 3200, Math.round(n0 / 20) * 20 + 3200];
  const value = (x, y) => {
    if (sky === 'cloudy' || (sky === 'east' && origin[0] + (x + 0.5) * 20 > e0)) return 9;
    if (sky === 'roofs') return x % 4 === 0 && y % 5 === 0 ? 8 : 5;
    return 4;
  };
  return makeCog({ pages: [{ width: 320, height: 320, tile: 128, value }], samples: 1, origin, pixel: 20, epsg: 32632, bits });
}

const pad = (n) => String(n).padStart(2, '0');

/**
 * The archive of one place: `answer(url, range)` gives what the bucket would, as
 * `{ status, type, headers, body }`. Dates count back from `today()`.
 */
export function makeArchive({ place = SAT_PLACE, scenes = SAT_SCENES, today = () => new Date() } = {}) {
  const zone = Math.floor((place.lon + 180) / 6) + 1;
  const [e0, n0] = utm(place.lat, place.lon, zone, place.lat < 0);
  const files = new Map();
  const dated = () => {
    const now = today();
    const day0 = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    return scenes.map((s, index) => {
      const d = new Date(day0 - s.daysAgo * 86400000);
      return { ...s, index, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, stamp: `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`, sat: index % 2 ? 'S2A' : 'S2B' };
    });
  };
  const listing = (prefix, folders) =>
    `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>sentinel-cogs</Name><Prefix>${prefix}</Prefix><KeyCount>${folders.length}</KeyCount><MaxKeys>1000</MaxKeys><Delimiter>/</Delimiter><IsTruncated>false</IsTruncated>${folders.map((f) => `<CommonPrefixes><Prefix>${prefix}${f}/</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`;

  return {
    /** the day of a picture as the app's link and panel carry it: YYYY-MM-DD */
    dayOf(daysAgo) {
      const s = dated().find((x) => x.daysAgo === daysAgo);
      return `${s.stamp.slice(0, 4)}-${s.stamp.slice(4, 6)}-${s.stamp.slice(6, 8)}`;
    },
    answer(url, range) {
      const u = new URL(url);
      const all = dated();
      if (u.searchParams.get('list-type') === '2') {
        const prefix = u.searchParams.get('prefix') ?? '';
        const m = /^sentinel-s2-l2a-cogs\/(\d+)\/([A-Z])\/([A-Z]{2})\/(?:(\d{4})\/(\d{1,2})\/)?$/.exec(prefix);
        if (!m) return { status: 200, type: 'application/xml', headers: {}, body: listing(prefix, []) };
        const tile = `${pad(Number(m[1]))}${m[2]}${m[3]}`;
        const folders = m[4]
          ? all.filter((s) => s.year === Number(m[4]) && s.month === Number(m[5])).map((s) => `${s.sat}_${tile}_${s.stamp}_0_L2A`)
          : [...new Set(all.map((s) => String(s.year)))].sort();
        return { status: 200, type: 'application/xml', headers: {}, body: listing(prefix, folders) };
      }
      const m = /\/(S2[A-D])_\d{2}[A-Z]{3}_(\d{8})_0_L2A\/(TCI|SCL)\.tif$/.exec(u.pathname);
      const scene = m && all.find((s) => s.stamp === m[2] && s.sat === m[1]);
      if (!scene) return { status: 404, type: 'application/xml', headers: {}, body: '<Error><Code>NoSuchKey</Code></Error>' };
      const key = `${scene.index}/${m[3]}`;
      if (!files.has(key)) files.set(key, m[3] === 'TCI' ? sceneTci(e0, n0, sceneBlue(scene.index)).bytes : sceneScl(e0, n0, scene.sky, scene.bits));
      const bytes = files.get(key);
      const r = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
      if (!r) return { status: 200, type: 'image/tiff', headers: {}, body: Buffer.from(bytes) };
      const from = Number(r[1]);
      const to = Math.min(Number(r[2]), bytes.length - 1);
      return { status: 206, type: 'image/tiff', headers: { 'content-range': `bytes ${from}-${to}/${bytes.length}` }, body: Buffer.from(bytes.subarray(from, to + 1)) };
    },
  };
}
