import { describe, expect, it } from 'vitest';
import { makeArchive, makeCog, SAT_PLACE, SAT_SCENES, sceneBlue, sceneColour, utm } from '../e2e/fixtures/satellite.mjs';
import { CogProblem, HttpProblem, openCog, rangeReader, readCogWindow, undoPredictor, type RangeReader } from '../src/geo/cog';
import { utmForward } from '../src/geo/crs';
import { drape, drapePixels, squareInUtm, windowFor } from '../src/data/match/satellite';
import {
  coverOf,
  findClear,
  isClear,
  listMonth,
  monthListingUrl,
  parseListing,
  parseScene,
  sceneFile,
  sentinelAttribution,
  tileForSquare,
  tileInBand,
  tileName,
  utmZoneOf,
  type Checked,
  type Scene,
} from '../src/data/sources/sentinel';
import { decodeState, DEFAULT_STATE, encodeState } from '../src/state';
import { agoText } from '../src/ui/satellite';

/** A file held in memory, read range by range. */
const fromBytes = (bytes: Uint8Array, seen?: Array<[number, number]>): RangeReader => async (_url, from, to) => {
  seen?.push([from, to]);
  return bytes.subarray(from, to + 1);
};

describe('satellite tiles', () => {
  // each checked against the archive: these tiles exist and hold pictures of these places
  const PLACES: Array<[string, number, number, string]> = [
    ['Lisbon', 38.7118, -9.1345, '29SMC'],
    ['Berlin', 52.52, 13.405, '33UUU'],
    ['Paris', 48.8566, 2.3522, '31UDQ'],
    ['London', 51.5074, -0.1278, '30UXC'],
    ['New York', 40.7128, -74.006, '18TWL'],
    ['Sydney', -33.8688, 151.2093, '56HLH'],
    ['Tokyo', 35.6762, 139.6503, '54SUE'],
    ['Rio de Janeiro', -22.9068, -43.1729, '23KPQ'],
    ['Cape Town', -33.9249, 18.4241, '34HBH'],
    ['Singapore', 1.3521, 103.8198, '48NUG'],
    ['Reykjavik', 64.1466, -21.9426, '27WVM'],
    ['Bergen', 60.3913, 5.3221, '32VKN'],
    ['Longyearbyen', 78.2232, 15.6267, '33XWG'],
    ['Madrid', 40.4168, -3.7038, '30TVK'],
    ['just south of 40°N', 39.9, -3.7, '30TVK'],
    ['Freiburg', 47.995, 7.85, '32UMU'],
    ['Stuttgart', 48.7765, 9.1772, '32UNV'],
    ['Quito', -0.1807, -78.4678, '17MQV'],
    ['Macapá', 0.0349, -51.0694, '22NDF'],
    ['Ushuaia', -54.8019, -68.303, '19FEV'],
    ['Chicago', 41.8781, -87.6298, '16TDM'],
  ];

  it('names the tile of a place as the archive does, around the world', () => {
    for (const [name, lat, lon, tile] of PLACES) expect(tileName(tileForSquare({ lat, lon }, 2000)!), name).toBe(tile);
  });

  it('knows the grid’s odd zones, and that there are no pictures at the poles', () => {
    expect(utmZoneOf(5.3, 60.4)).toBe(32);
    expect(utmZoneOf(15.6, 78.2)).toBe(33);
    expect(utmZoneOf(-179.9, 10)).toBe(1);
    expect(utmZoneOf(179.9, 10)).toBe(60);
    expect(tileForSquare({ lat: 86, lon: 10 }, 2000)).toBeNull();
    expect(tileForSquare({ lat: -82, lon: 10 }, 2000)).toBeNull();
  });

  it('takes the tile that covers the whole square, also across a tile’s edge', () => {
    // 1 km east of a 100 km line: a 4 km square reaches across it, and the western tile's overlap covers it
    const zone = 32;
    const [e, n] = [601000, 5402000];
    // the point's latitude and longitude, by stepping towards it
    let lat = 48.77;
    let lon = 10.37;
    for (let i = 0; i < 8; i++) {
      const [e1, n1] = utmForward(lon, lat, zone);
      lat += (n - n1) / 111200;
      lon += (e - e1) / (111200 * Math.cos((lat * Math.PI) / 180));
    }
    expect(tileName(tileForSquare({ lat, lon }, 1000)!)).toBe('32UPV');
    expect(tileName(tileForSquare({ lat, lon }, 4000)!)).toBe('32UNV');
  });

  it('offers the same square in the next latitude band', () => {
    const t = tileForSquare({ lat: 40.4168, lon: -3.7038 }, 2000)!;
    expect(tileName(tileInBand(t, -1)!)).toBe('30SVK');
    expect(tileName(tileInBand(t, 1)!)).toBe('30UVK');
    expect(tileInBand({ zone: 30, band: 'X', square: 'VK' }, 1)).toBeNull();
  });
});

describe('satellite pictures in the archive', () => {
  it('reads a picture’s name, and says where its files are', () => {
    const s = parseScene('S2B_29SMC_20261119_0_L2A')!;
    expect(s).toEqual({ id: 'S2B_29SMC_20261119_0', tile: { zone: 29, band: 'S', square: 'MC' }, date: '2026-11-19' });
    expect(parseScene('S2B_29SMC_20261119_0')).toEqual(s);
    expect(sceneFile(s, 'TCI')).toBe('https://sentinel-cogs.s3.us-west-2.amazonaws.com/sentinel-s2-l2a-cogs/29/S/MC/2026/11/S2B_29SMC_20261119_0_L2A/TCI.tif');
    // months are not padded in the archive
    expect(sceneFile(parseScene('S2A_29SMC_20260703_1')!, 'SCL')).toMatch(/\/2026\/7\/S2A_29SMC_20260703_1_L2A\/SCL\.tif$/);
    expect(monthListingUrl(s.tile, 2026, 7)).toMatch(/prefix=sentinel-s2-l2a-cogs\/29\/S\/MC\/2026\/7\/$/);
    for (const bad of ['', 'S2B_29SMC_20261319_0', 'S2B_61SMC_20261119_0', 'S2B_29SMC_2026111_0', 'LC08_29SMC_20261119_0', '<script>', 'S2B_29SMC_20261119_0_L2A/../x']) expect(parseScene(bad), bad).toBeNull();
  });

  it('lists a month’s pictures, newest first', () => {
    const xml = ['S2A_29SMC_20261102_0_L2A', 'S2B_29SMC_20261119_0_L2A', 'S2B_29SMC_20261119_1_L2A', 'S2A_29SMC_20261107_0_L2A', 'tileinfo_metadata', 'S2A_29SMC_20261107_0_L1C']
      .map((f) => `<CommonPrefixes><Prefix>sentinel-s2-l2a-cogs/29/S/MC/2026/11/${f}/</Prefix></CommonPrefixes>`)
      .join('');
    expect(parseListing(`<ListBucketResult><Prefix>sentinel-s2-l2a-cogs/29/S/MC/2026/11/</Prefix>${xml}</ListBucketResult>`).map((s) => s.id)).toEqual([
      'S2B_29SMC_20261119_0',
      'S2B_29SMC_20261119_1',
      'S2A_29SMC_20261107_0',
      'S2A_29SMC_20261102_0',
    ]);
    expect(parseListing('<ListBucketResult></ListBucketResult>')).toEqual([]);
  });

  it('credits the pictures as their licence asks', () => {
    expect(sentinelAttribution(2026).text).toBe('Contains modified Copernicus Sentinel data 2026');
  });

  it('says how much of a place was hidden, and what counts as clear', () => {
    // 40 × 40 pixels of land
    const W = 40;
    const land = () => new Uint8Array(W * W).fill(4);
    const set = (c: Uint8Array, x0: number, y0: number, w: number, h: number, v: number) => {
      for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) c[y * W + x] = v;
    };
    expect(coverOf(land(), W)).toEqual({ cloud: 0, solid: 0, missing: 0 });

    // bright roofs marked as cloud here and there: 6 % of the place, none of it solid
    const roofs = land();
    for (let y = 0; y < W; y += 4) for (let x = y % 8 ? 2 : 0; x < W; x += 4) roofs[y * W + x] = x % 3 ? 8 : 9;
    const r = coverOf(roofs, W);
    expect(r.cloud).toBeCloseTo(0.0625, 4);
    expect(r.solid).toBe(0);
    expect(isClear(r)).toBe(true);

    // one cloud of the same size: its inside is solid
    const cloud = land();
    set(cloud, 10, 10, 10, 10, 9);
    const c = coverOf(cloud, W);
    expect(c.cloud).toBeCloseTo(0.0625, 4);
    expect(c.solid).toBeCloseTo(64 / 1600, 4);
    expect(isClear(c)).toBe(false);

    // a small one is let through; its shadow and thin high cloud count as cloud too
    const small = land();
    set(small, 5, 5, 4, 4, 9);
    set(small, 20, 5, 3, 3, 3);
    set(small, 30, 30, 3, 3, 10);
    expect(coverOf(small, W)).toMatchObject({ cloud: 34 / 1600, solid: 6 / 1600 });
    expect(isClear(coverOf(small, W))).toBe(true);

    // a cloud coming in over the edge isn't worn away there
    const edge = land();
    set(edge, 0, 0, 3, 20, 9);
    expect(coverOf(edge, W).solid).toBeCloseTo(38 / 1600, 4);
    expect(isClear(coverOf(edge, W))).toBe(false);

    // too many scattered marks are no longer just roofs
    const haze = land();
    for (let y = 0; y < W; y += 2) for (let x = 0; x < W; x += 3) haze[y * W + x] = 8;
    expect(coverOf(haze, W).solid).toBe(0);
    expect(isClear(coverOf(haze, W))).toBe(false);

    // what the satellite didn't record
    const gap = land();
    set(gap, 0, 0, 40, 1, 0);
    expect(coverOf(gap, W).missing).toBeCloseTo(0.025, 4);
    expect(isClear(coverOf(gap, W))).toBe(false);
    // a picture that doesn't reach the place shows nothing of it
    expect(isClear(coverOf(new Uint8Array(100), 10))).toBe(false);
    expect(isClear(coverOf(new Uint8Array(0), 10))).toBe(false);
  });
});

describe('reading a cloud-optimised GeoTIFF', () => {
  const colour = (x: number, y: number) => [(x * 3) & 255, (y * 5) & 255, (x + y) & 255];
  const picture = (o: { compress?: boolean; predictor?: boolean } = {}) =>
    makeCog({
      pages: [
        { width: 300, height: 200, tile: 128, value: colour, skip: (tx, ty) => tx === 2 && ty === 0 },
        { width: 300, height: 200, tile: 128, value: () => [1, 1, 1], mask: true },
        { width: 150, height: 100, tile: 128, value: (x, y) => colour(x * 2, y * 2) },
      ],
      samples: 3,
      origin: [399960, 4300020],
      pixel: 10,
      epsg: 32629,
      ...o,
    });

  it('reads the index: sizes, smaller copies, where the picture lies', async () => {
    const seen: Array<[number, number]> = [];
    const cog = await openCog('x', fromBytes(picture(), seen));
    expect(cog.samples).toBe(3);
    expect(cog.compression).toBe('deflate');
    expect(cog.predictor).toBe(true);
    // the page that is no copy of the picture is left out
    expect(cog.levels.map((l) => [l.width, l.height, l.tileWidth])).toEqual([[300, 200, 128], [150, 100, 128]]);
    expect(cog.origin).toEqual([399960, 4300020]);
    expect(cog.pixel).toEqual([10, 10]);
    expect(cog.epsg).toBe(32629);
    // one request for the index
    expect(seen).toEqual([[0, 16383]]);
  });

  for (const [name, o] of [['deflate with the predictor', {}], ['deflate alone', { predictor: false }], ['no compression', { compress: false, predictor: false }]] as const) {
    it(`reads a rectangle across tiles: ${name}`, async () => {
      const seen: Array<[number, number]> = [];
      const read = fromBytes(picture(o), seen);
      const cog = await openCog('x', read);
      seen.length = 0;
      const win = { x: 100, y: 90, w: 60, h: 50 };
      const data = await readCogWindow(cog, 0, win.x, win.y, win.w, win.h, read);
      expect(data.length).toBe(win.w * win.h * 3);
      for (const [x, y] of [[100, 90], [127, 127], [128, 128], [159, 139], [130, 95]]) {
        const at = ((y - win.y) * win.w + (x - win.x)) * 3;
        expect([...data.subarray(at, at + 3)], `${x},${y}`).toEqual(colour(x, y));
      }
      // only the four tiles under the rectangle were fetched
      expect(seen.length).toBe(4);
    });
  }

  it('gives zeros outside the picture and for a tile the file leaves out', async () => {
    const read = fromBytes(picture());
    const cog = await openCog('x', read);
    const data = await readCogWindow(cog, 0, -10, -10, 30, 30, read);
    expect([...data.subarray(0, 3)]).toEqual([0, 0, 0]);
    const inside = (15 * 30 + 15) * 3;
    expect([...data.subarray(inside, inside + 3)]).toEqual(colour(5, 5));
    // beyond the right and bottom edges
    const edge = await readCogWindow(cog, 0, 295, 195, 10, 10, read);
    expect([...edge.subarray(0, 3)]).toEqual(colour(295, 195));
    expect([...edge.subarray((9 * 10 + 9) * 3, (9 * 10 + 9) * 3 + 3)]).toEqual([0, 0, 0]);
    // the tile that was left out
    const empty = await readCogWindow(cog, 0, 260, 30, 8, 8, read);
    expect(empty.every((v) => v === 0)).toBe(true);
    // a smaller copy
    const small = await readCogWindow(cog, 1, 10, 10, 4, 4, read);
    expect([...small.subarray(0, 3)]).toEqual(colour(20, 20));
  });

  it('refuses what it can’t read, with a reason', async () => {
    await expect(openCog('x', fromBytes(new TextEncoder().encode('<html>Not here</html>')))).rejects.toMatchObject({ reason: 'not-tiff' });
    await expect(openCog('x', fromBytes(new Uint8Array(4)))).rejects.toBeInstanceOf(CogProblem);
    const big = picture().slice();
    big[2] = 43; // BigTIFF
    await expect(openCog('x', fromBytes(big))).rejects.toMatchObject({ reason: 'unsupported' });
  });

  it('reads 16-bit values as bytes, as older maps of classes are stored', async () => {
    const value = (x: number, y: number) => (x === 7 && y === 3 ? 4000 : (x + y * 3) % 12);
    for (const predictor of [true, false]) {
      const file = makeCog({ pages: [{ width: 40, height: 30, tile: 16, value }], samples: 1, origin: [0, 0], pixel: 20, epsg: 32629, bits: 16, predictor });
      const read = fromBytes(file);
      const cog = await openCog('x', read);
      expect(cog.bytesPerSample).toBe(2);
      const data = await readCogWindow(cog, 0, 0, 0, 40, 30, read);
      expect(data.length).toBe(1200);
      for (const [x, y] of [[0, 0], [15, 15], [16, 16], [39, 29], [20, 5]]) expect(data[y * 40 + x], `${x},${y}`).toBe(value(x, y));
      // a value too large for a byte
      expect(data[3 * 40 + 7]).toBe(255);
      expect(data[3 * 40 + 8]).toBe(value(8, 3));
    }
    // 32-bit values are refused
    const odd = makeCog({ pages: [{ width: 16, height: 16, tile: 16, value: () => 1 }], samples: 1, origin: [0, 0], pixel: 20, epsg: 32629 }).slice();
    const view = new DataView(odd.buffer);
    // the BitsPerSample entry (tag 258) holds its one value in place
    const entries = view.getUint16(8, true);
    for (let i = 0; i < entries; i++) if (view.getUint16(10 + i * 12, true) === 258) view.setUint16(10 + i * 12 + 8, 32, true);
    await expect(openCog('x', fromBytes(odd))).rejects.toMatchObject({ reason: 'unsupported' });
  });

  it('undoes the horizontal predictor row by row', () => {
    const row = new Uint8Array([10, 20, 30, 1, 1, 1, 255, 0, 2, 5, 5, 5, 1, 2, 3, 0, 0, 0]);
    undoPredictor(row, 3, 3);
    expect([...row]).toEqual([10, 20, 30, 11, 21, 31, 10, 21, 33, 5, 5, 5, 6, 7, 8, 6, 7, 8]);
  });

  it('asks for byte ranges, counts what came, and tells a missing file from a failure', async () => {
    const asked: string[] = [];
    let loaded = 0;
    const bytes = new Uint8Array(100).map((_, i) => i);
    const read = rangeReader(
      (async (_url: string, init?: RequestInit) => {
        const range = (init?.headers as Record<string, string>).Range;
        asked.push(range);
        const [from, to] = range.replace('bytes=', '').split('-').map(Number);
        return new Response(bytes.slice(from, to + 1), { status: 206 });
      }) as typeof fetch,
      (n) => (loaded += n),
    );
    expect([...(await read('x', 10, 13))]).toEqual([10, 11, 12, 13]);
    expect(asked).toEqual(['bytes=10-13']);
    expect(loaded).toBe(4);
    // a server that sends the whole file
    const whole = rangeReader((async () => new Response(bytes, { status: 200 })) as typeof fetch);
    expect([...(await whole('x', 10, 13))]).toEqual([10, 11, 12, 13]);
    const missing = rangeReader((async () => new Response('', { status: 404 })) as typeof fetch);
    await expect(missing('x', 0, 1)).rejects.toBeInstanceOf(HttpProblem);
    await expect(missing('x', 0, 1)).rejects.toMatchObject({ status: 404 });
  });
});

describe('looking through time for a clear picture', () => {
  const tile = { zone: 29, band: 'S', square: 'MC' };
  const scene = (date: string, n = 0): Scene => parseScene(`S2A_29SMC_${date.replace(/-/g, '')}_${n}`)!;
  /** pictures by day; those in `clear` show the place */
  const world = (days: string[], clear: string[]) => {
    const scenes = days.map((d) => (d.includes('#') ? scene(d.split('#')[0], Number(d.split('#')[1])) : scene(d)));
    const listed: string[] = [];
    const checked: string[] = [];
    return {
      listed,
      checked,
      list: async (year: number, month: number) => {
        listed.push(`${year}-${month}`);
        return scenes.filter((s) => s.date.startsWith(`${year}-${String(month).padStart(2, '0')}`)).sort((a, b) => b.date.localeCompare(a.date));
      },
      check: async (s: Scene): Promise<Checked> => {
        checked.push(s.id);
        const ok = clear.includes(s.date) || clear.includes(s.id);
        return { scene: s, cloud: ok ? 0 : 0.6, solid: ok ? 0 : 0.5, missing: 0, clear: ok };
      },
    };
  };

  it('goes back from a day to the last clear picture, a month at a time', async () => {
    const w = world(['2026-12-04', '2026-12-02', '2026-11-29', '2026-11-27', '2026-11-24', '2026-11-22', '2026-11-19', '2026-11-17'], ['2026-11-19', '2026-11-17']);
    const seen: string[] = [];
    const r = await findClear({ tile, from: '2026-12-05', direction: -1, until: '2016-01-01', months: 12, list: w.list, check: w.check, onChecked: (c) => seen.push(c.scene.date) });
    expect(r.found?.scene.date).toBe('2026-11-19');
    expect(w.listed).toEqual(['2026-12', '2026-11']);
    // in order, and no further than the batch the clear one was in
    expect(seen).toEqual(['2026-12-04', '2026-12-02', '2026-11-29', '2026-11-27', '2026-11-24', '2026-11-22', '2026-11-19']);
    expect(r.looked).toBe(7);
  });

  it('starts on the day itself and leaves later pictures alone', async () => {
    const w = world(['2026-11-24', '2026-11-19', '2026-11-17'], ['2026-11-24', '2026-11-19', '2026-11-17']);
    expect((await findClear({ tile, from: '2026-11-19', direction: -1, until: '2016-01-01', months: 12, list: w.list, check: w.check })).found?.scene.date).toBe('2026-11-19');
    expect((await findClear({ tile, from: '2026-11-18', direction: -1, until: '2016-01-01', months: 12, list: w.list, check: w.check })).found?.scene.date).toBe('2026-11-17');
  });

  it('goes forward to the next clear picture, and never past today', async () => {
    const w = world(['2026-11-17', '2026-11-19', '2026-11-22', '2026-12-02', '2026-12-04'], ['2026-11-17', '2026-12-02']);
    const r = await findClear({ tile, from: '2026-11-18', direction: 1, until: '2026-12-05', months: 12, list: w.list, check: w.check });
    expect(r.found?.scene.date).toBe('2026-12-02');
    expect(w.checked.map((id) => id.slice(10, 18))).toEqual(['20261119', '20261122', '20261202', '20261204']);
    const none = await findClear({ tile, from: '2026-12-03', direction: 1, until: '2026-12-05', months: 12, list: w.list, check: w.check });
    expect(none).toMatchObject({ found: null, next: null });
  });

  it('gives up after its months, and says where to go on', async () => {
    const w = world(['2026-12-04', '2025-06-10'], ['2025-06-10']);
    const r = await findClear({ tile, from: '2026-12-05', direction: -1, until: '2016-01-01', months: 12, list: w.list, check: w.check });
    expect(r.found).toBeNull();
    expect(w.listed.length).toBe(12);
    expect(r.next).toBe('2025-12-31');
    const more = await findClear({ tile, from: r.next!, direction: -1, until: '2016-01-01', months: 12, list: w.list, check: w.check });
    expect(more.found?.scene.date).toBe('2025-06-10');
  });

  it('stops where the archive starts', async () => {
    const w = world(['2025-03-04'], []);
    const r = await findClear({ tile, from: '2025-04-20', direction: -1, until: '2025-01-01', months: 12, list: w.list, check: w.check });
    expect(r).toMatchObject({ found: null, next: null });
    expect(w.listed).toEqual(['2025-4', '2025-3', '2025-2', '2025-1']);
  });

  it('tries the picture a link names first on its day', async () => {
    const w = world(['2026-11-19#0', '2026-11-19#1'], ['S2A_29SMC_20261119_0', 'S2A_29SMC_20261119_1']);
    const plain = await findClear({ tile, from: '2026-11-19', direction: -1, until: '2016-01-01', months: 1, list: w.list, check: w.check });
    expect(plain.found?.scene.id).toBe('S2A_29SMC_20261119_0');
    const linked = await findClear({ tile, from: '2026-11-19', direction: -1, until: '2016-01-01', months: 1, prefer: 'S2A_29SMC_20261119_1', list: w.list, check: w.check });
    expect(linked.found?.scene.id).toBe('S2A_29SMC_20261119_1');
  });

  it('stops when told to', async () => {
    const w = world(['2026-12-04'], []);
    const stop = new AbortController();
    stop.abort();
    await expect(findClear({ tile, from: '2026-12-05', direction: -1, until: '2016-01-01', months: 12, list: w.list, check: w.check, signal: stop.signal })).rejects.toThrow();
    expect(w.checked).toEqual([]);
  });
});

describe('a satellite picture on the model', () => {
  const center = SAT_PLACE;
  const today = () => new Date(Date.UTC(2026, 11, 5, 9));
  const archive = makeArchive({ today });
  const fetchArchive = (async (url: string, init?: RequestInit) => {
    const a = archive.answer(url, (init?.headers as Record<string, string> | undefined)?.Range ?? null);
    return new Response(a.body as BodyInit, { status: a.status, headers: a.headers });
  }) as typeof fetch;

  it('has a test place whose UTM metres agree with the app’s', () => {
    const [e, n] = utm(center.lat, center.lon, 32);
    const [e2, n2] = utmForward(center.lon, center.lat, 32);
    expect(Math.abs(e - e2)).toBeLessThan(0.02);
    expect(Math.abs(n - n2)).toBeLessThan(0.02);
    // and in the south
    const [, s] = utm(-33.9, 18.4, 34, true);
    expect(Math.abs(s - utmForward(18.4, -33.9, 34, true)[1])).toBeLessThan(0.02);
  });

  it('finds the last clear picture of a place in the archive, reads it and lays it north up', async () => {
    let bytes = 0;
    const read = rangeReader(fetchArchive, (n) => (bytes += n));
    const sizeM = 2000;
    const tile = tileForSquare(center, sizeM)!;
    expect(tileName(tile)).toBe('32UNV');
    const grid = squareInUtm(center, sizeM, tile.zone, false);
    const check = async (scene: Scene): Promise<Checked> => {
      const scl = await openCog(sceneFile(scene, 'SCL'), read);
      const win = windowFor(grid, { origin: scl.origin!, pixel: scl.pixel! }, 0);
      const cover = coverOf(await readCogWindow(scl, 0, win.x, win.y, win.width, win.height, read), win.width);
      return { scene, ...cover, clear: isClear(cover) };
    };
    const seen: Checked[] = [];
    const r = await findClear({ tile, from: '2026-12-05', direction: -1, until: '2025-01-01', months: 12, list: (y, m) => listMonth(tile, y, m, fetchArchive), check, onChecked: (c) => seen.push(c) });
    // the three newest are cloudy, one of them over half the square
    expect(r.found?.scene.date).toBe(archive.dayOf(9));
    expect(seen.slice(0, 3).map((c) => Math.round(c.cloud * 10) / 10)).toEqual([1, 1, 0.5]);
    expect(bytes).toBeLessThan(60000);

    // the picture before it: bright roofs marked as cloud here and there, in a 16-bit map
    const before = await findClear({ tile, from: archive.dayOf(14), direction: -1, until: '2025-01-01', months: 12, list: (y, m) => listMonth(tile, y, m, fetchArchive), check });
    expect(before.found?.scene.date).toBe(archive.dayOf(14));
    expect(before.found!.cloud).toBeGreaterThan(0.04);
    expect(before.found!.solid).toBe(0);
    expect((await openCog(sceneFile(before.found!.scene, 'SCL'), read)).bytesPerSample).toBe(2);

    const tci = await openCog(sceneFile(r.found!.scene, 'TCI'), read);
    expect(tci.epsg).toBe(32632);
    const place = { origin: tci.origin!, pixel: tci.pixel! };
    const win = windowFor(grid, place);
    expect(win.width).toBeGreaterThan(200);
    expect(win.width).toBeLessThan(215);
    const data = await readCogWindow(tci, 0, win.x, win.y, win.width, win.height, read);
    const px = drapePixels(sizeM, place.pixel[0]);
    expect(px).toBe(800);
    const rgba = drape(data, win, tci.samples, grid, place, px);
    expect(rgba.length).toBe(px * px * 4);
    const blue = sceneBlue(SAT_SCENES.findIndex((s) => s.daysAgo === 9));
    // each pixel of the draped picture shows the colour of its own spot: u, v from the north-west corner
    for (const [u, v] of [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9], [0.5, 0.5], [0.02, 0.98]]) {
      const i = Math.floor(u * px);
      const j = Math.floor(v * px);
      const de = ((i + 0.5) / px - 0.5) * sizeM;
      const dn = (0.5 - (j + 0.5) / px) * sizeM;
      const want = sceneColour(de, dn, blue);
      const got = [...rgba.subarray((j * px + i) * 4, (j * px + i) * 4 + 4)];
      expect(Math.abs(got[0] - want[0]), `red at ${u}, ${v}`).toBeLessThanOrEqual(2);
      expect(Math.abs(got[1] - want[1]), `green at ${u}, ${v}`).toBeLessThanOrEqual(2);
      expect(got[2]).toBe(blue);
      expect(got[3]).toBe(255);
    }
    // east is redder, north is greener
    const at = (u: number, v: number) => rgba.subarray((Math.floor(v * px) * px + Math.floor(u * px)) * 4);
    expect(at(0.9, 0.5)[0]).toBeGreaterThan(at(0.1, 0.5)[0] + 80);
    expect(at(0.5, 0.1)[1]).toBeGreaterThan(at(0.5, 0.9)[1] + 80);
  });

  it('sizes the draped picture by the square, within bounds', () => {
    expect(drapePixels(300, 10)).toBe(120);
    expect(drapePixels(100, 10)).toBe(64);
    expect(drapePixels(4000, 10)).toBe(1024);
  });

  it('carries the picture in a link, and only a real picture name', () => {
    const state = { ...DEFAULT_STATE, center: { lat: 38.7118, lon: -9.1345 }, image: 'S2B_29SMC_20261119_0' };
    const link = encodeState(state);
    expect(link).toMatch(/&im=S2B_29SMC_20261119_0/);
    expect(decodeState(link).image).toBe('S2B_29SMC_20261119_0');
    expect(encodeState({ ...state, image: null })).not.toMatch(/im=/);
    for (const bad of ['x', 'S2B_29SMC_20261119_0/../../x', 'https://example.com/a.tif', 'S2B_29SMC_20261119']) {
      expect(decodeState(`lat=38.7&lon=-9.1&im=${encodeURIComponent(bad)}`).image, bad).toBeNull();
    }
    // without a place there is no picture either
    expect(decodeState('im=S2B_29SMC_20261119_0').image).toBeNull();
  });

  it('says how old a picture is', () => {
    expect(agoText('2026-12-05', '2026-12-05', 'en-GB')).toBe('today');
    expect(agoText('2026-12-04', '2026-12-05', 'en-GB')).toBe('yesterday');
    expect(agoText('2026-11-19', '2026-12-05', 'en-GB')).toBe('16 days ago');
    expect(agoText('2026-07-01', '2026-12-05', 'en-GB')).toBe('5 months ago');
    expect(agoText('2018-06-01', '2026-12-05', 'en-GB')).toBe('9 years ago');
    expect(agoText('2026-11-19', '2026-12-05', 'de-DE')).toBe('vor 16 Tagen');
  });
});
