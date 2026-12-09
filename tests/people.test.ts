import { afterEach, describe, expect, it, vi } from 'vitest';
import { CBS_CENTRE, cbsSquares, crowd, ghsTiff, mollweide } from '../e2e/fixtures/people.mjs';
import { mollweideForward, mollweideInverse } from '../src/geo/crs';
import { GHS_POP_COLUMN, GhsPopProblem, parseTiffLayout, readGhsPop, type ReadRange } from '../src/data/sources/ghsPop';
import { AreaIndex, areasFor } from '../src/data/match/areas';
import { CBS_SQUARES_PEOPLE, cbsPieces, cbsSquaresUrl, loadCbsPeople, mergePieces } from '../src/data/sources/cbsSquares';
import { makeProjector } from '../src/geo/projection';

const CENTRE = { lat: 50.0855, lon: 14.425 };

/** Reads from the file's bytes, counting the reads. */
function reader(bytes: Uint8Array) {
  const reads: [number, number][] = [];
  const read: ReadRange = async (from, length) => {
    reads.push([from, length]);
    return bytes.slice(from, Math.min(bytes.length, from + length)).buffer;
  };
  return { read, reads };
}

describe('Mollweide (the JRC grid)', () => {
  it('matches the sphere it is drawn on: the equator, the poles, the edge', () => {
    const R = 6378137;
    expect(mollweideForward(0, 0)).toEqual([0, 0]);
    expect(mollweideForward(180, 0)[0]).toBeCloseTo(2 * Math.SQRT2 * R, 3);
    expect(mollweideForward(0, 90)[1]).toBeCloseTo(Math.SQRT2 * R, 3);
    // the JRC's grid starts at x = −18,041,000 m and y = 9,000,000 m: just outside the world's edge
    expect(-18041000).toBeLessThan(mollweideForward(-180, 0)[0]);
  });

  it('goes there and back, north and south, east and west', () => {
    for (const [lon, lat] of [
      [14.425, 50.0855],
      [-73.98, 40.75],
      [151.2, -33.87],
      [-70.6, -33.45],
      [0.001, 0.001],
      [179.9, 70],
    ]) {
      const [x, y] = mollweideForward(lon, lat);
      const [lon2, lat2] = mollweideInverse(x, y);
      expect(lon2).toBeCloseTo(lon, 8);
      expect(lat2).toBeCloseTo(lat, 8);
    }
  });

  it('keeps areas: a 0.01° box is as big as on the sphere', () => {
    const R = 6378137;
    const box = (lon: number, lat: number, d: number) => {
      const p = [mollweideForward(lon, lat), mollweideForward(lon + d, lat), mollweideForward(lon + d, lat + d), mollweideForward(lon, lat + d)];
      let a = 0;
      for (let i = 0; i < 4; i++) a += p[i][0] * p[(i + 1) % 4][1] - p[(i + 1) % 4][0] * p[i][1];
      return Math.abs(a / 2);
    };
    const sphere = (lat: number, d: number) => R * R * ((d * Math.PI) / 180) * (Math.sin(((lat + d) * Math.PI) / 180) - Math.sin((lat * Math.PI) / 180));
    for (const lat of [0, 35, 50, 65]) expect(box(10, lat, 0.01) / sphere(lat, 0.01)).toBeCloseTo(1, 3);
  });

  it('the test fixture projects the same way', () => {
    const [x, y] = mollweideForward(CENTRE.lon, CENTRE.lat);
    const [fx, fy] = mollweide(CENTRE.lon, CENTRE.lat);
    expect(fx).toBeCloseTo(x, 6);
    expect(fy).toBeCloseTo(y, 6);
  });
});

describe('GHS-POP: people per 100 m cell from a tiled GeoTIFF', () => {
  it('reads the file layout from its header', () => {
    const f = ghsTiff({ center: CENTRE });
    const l = parseTiffLayout(f.bytes.slice(0, 16384).buffer);
    expect(l).toMatchObject({ little: true, width: f.size, height: f.size, tileW: 32, tileH: 32, tilesAcross: f.tiles, offsetSize: 8, countSize: 4, x0: f.x0, y0: f.y0, pxX: 100, pxY: 100, bitsPerSample: 64, sampleFormat: 3, nodata: -200 });
  });

  it('refuses what it can’t read', () => {
    expect(() => parseTiffLayout(new TextEncoder().encode('not a tiff at all, just text').buffer)).toThrow(GhsPopProblem);
  });

  it('gives each cell of the square its people, in the model’s metres', async () => {
    const f = ghsTiff({ center: CENTRE });
    const { read, reads } = reader(f.bytes);
    const cut = await readGhsPop(read, CENTRE, 2000);
    expect(cut.geometry).toBe('cells');
    expect(cut.cellM).toBe(100);
    expect(cut.columns).toEqual([GHS_POP_COLUMN]);
    // about 20 × 20 cells reach into a 2 km square (a cell is a hectare, a little skewed this far north)
    expect(cut.features.length).toBeGreaterThan(380);
    expect(cut.features.length).toBeLessThan(520);
    // each cell is a hectare, give or take the rounding of the corners into local metres
    const area = (r: number[]) => {
      let a = 0;
      for (let k = 0, j = r.length - 2; k < r.length; j = k, k += 2) a += (r[j] + r[k]) * (r[k + 1] - r[j + 1]);
      return Math.abs(a / 2);
    };
    for (const feat of cut.features.slice(0, 20)) expect(area(feat.rings[0]) / 10000).toBeCloseTo(1, 1);
    // the value at a point is the fixture's for that cell: most in the middle
    const areas = areasFor(cut, 0);
    const index = new AreaIndex(areas.shapes, 2000);
    const mid = areas.shapes[index.at(0, 0)].value;
    const edge = areas.shapes[index.at(900, 900)].value;
    expect(mid).toBeGreaterThan(200);
    expect(edge).toBeLessThan(mid);
    expect(mid).toBeLessThanOrEqual(crowd(0, 0));
    // the header, one read for where the tiles are (and one for their sizes) per row of tiles, then the tiles
    expect(reads[0]).toEqual([0, 16384]);
    expect(reads.length).toBeLessThan(12);
  });

  it('leaves no-data cells and missing tiles without a value', async () => {
    const f = ghsTiff({ center: CENTRE, tile: 16, empty: [0, 1, 2], nodata: (col: number, row: number) => col === 40 && row === 40 });
    const { read } = reader(f.bytes);
    const cut = await readGhsPop(read, CENTRE, 4000);
    const values = [...cut.values[0]];
    expect(values.some((v) => Number.isNaN(v))).toBe(true);
    expect(values.filter(Number.isFinite).every((v) => v >= 0)).toBe(true);
  });

  it('gives no values out at sea, where the file has no tiles', async () => {
    const f = ghsTiff({ center: CENTRE, tile: 64, half: 3000, empty: [0] });
    const { read, reads } = reader(f.bytes);
    const cut = await readGhsPop(read, CENTRE, 1000);
    expect(cut.features.length).toBeGreaterThan(90);
    expect([...cut.values[0]].every((v) => Number.isNaN(v))).toBe(true);
    // no tile to read: just the header and where the tiles are
    expect(reads.length).toBe(3);
  });
});

describe('CBS: residents per 100 m square in the Netherlands', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks for the square in pieces small enough for one answer each', () => {
    const pieces = cbsPieces(CBS_CENTRE, 2000);
    expect(pieces).toHaveLength(4);
    const proj = makeProjector(CBS_CENTRE);
    for (const [s, w, n, e] of pieces) {
      const [w0, s0] = proj.toLocal(w, s);
      const [e0, n0] = proj.toLocal(e, n);
      expect(e0 - w0).toBeLessThanOrEqual(1500);
      expect(n0 - s0).toBeLessThanOrEqual(1500);
    }
    // together they cover the square and 100 m more on each side
    const [w, s] = proj.toLocal(Math.min(...pieces.map((p) => p[1])), Math.min(...pieces.map((p) => p[0])));
    const [e, n] = proj.toLocal(Math.max(...pieces.map((p) => p[3])), Math.max(...pieces.map((p) => p[2])));
    for (const v of [-w, -s, e, n]) expect(v).toBeCloseTo(1100, 0);
    expect(cbsPieces(CBS_CENTRE, 4000)).toHaveLength(9);
    // only the residents are asked for
    expect(new URL(cbsSquaresUrl(...pieces[0])).searchParams.get('propertyName')).toBe('aantalInwoners');
  });

  it('keeps a square on the seam between two pieces once', () => {
    const a = cbsSquares('52.369,4.893,52.3712,4.8962');
    const b = cbsSquares('52.3712,4.893,52.373,4.8962');
    const merged = JSON.parse(mergePieces([a, b])) as { features: unknown[] };
    expect(a.features.length + b.features.length).toBeGreaterThan(merged.features.length);
    const all = cbsSquares('52.369,4.893,52.373,4.8962');
    expect(merged.features).toHaveLength(all.features.length);
  });

  it('gives each square its residents, those CBS leaves out without a value', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(cbsSquares(new URL(url).searchParams.get('bbox')!)), { status: 200 });
    });
    const cut = await loadCbsPeople(CBS_CENTRE, 2000);
    expect(asked).toHaveLength(4);
    expect(cut.geometry).toBe('cells');
    expect(cut.cellM).toBe(100);
    expect(cut.columns).toEqual([CBS_SQUARES_PEOPLE]);
    expect(cut.titles[CBS_SQUARES_PEOPLE]).toBe('aantalInwoners');
    // 2.2 km each way of 100 m squares, a few cut at the edge
    expect(cut.features.length).toBeGreaterThan(400);
    expect(cut.features.length).toBeLessThan(600);
    const areas = areasFor(cut, 0);
    const index = new AreaIndex(areas.shapes, 2000);
    const at = (e: number, n: number) => {
      const k = index.at(e, n);
      return k < 0 ? null : areas.shapes[k].value;
    };
    expect(at(50, 50)).toBe(Math.round(crowd(50, 50) / 5) * 5);
    expect(at(950, -950)).toBeLessThan(at(150, 150)!);
    // all counts are whole fives; CBS's placeholder is no value
    const v = Array.from(cut.values[0]);
    expect(v.filter(Number.isFinite).every((x) => x % 5 === 0 && x >= 5)).toBe(true);
  });

  it('says so when PDOK can’t be reached', async () => {
    vi.stubGlobal('fetch', async () => new Response('busy', { status: 503 }));
    await expect(loadCbsPeople(CBS_CENTRE, 2000)).rejects.toThrow(/503/);
  });
});
