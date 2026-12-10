import { describe, expect, it } from 'vitest';
import { DEFAULT_FILAMENTS, levelParts, PAINT, paintCode } from '../src/export/paint';
import type { PrintRoad } from '../src/export/roads';
import { buildPrint, cutAtLevels, groundLevels, LEVEL_MIN_MM, Triangles } from '../src/export/stl';
import { modelXml } from '../src/export/threemf';
import { buildTiledPrint } from '../src/export/tiles';
import type { HeightGrid } from '../src/geo/terrain';

function grid(n: number, sizeM: number, f: (x: number, y: number) => number): HeightGrid {
  const elev = new Float32Array(n * n);
  const step = sizeM / (n - 1);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) elev[j * n + i] = f(-sizeM / 2 + i * step, -sizeM / 2 + j * step);
  let min = Infinity;
  let max = -Infinity;
  for (const v of elev) {
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return { n, sizeM, elev, min, max, zoom: 15 };
}

/** Every edge used by exactly two triangles, once each way: closed shells, and no point left on a neighbour's edge. */
function closedShells(t: Triangles): boolean {
  const seen = new Map<string, number>();
  const key = (p: number) => `${t.data[p]},${t.data[p + 1]},${t.data[p + 2]}`;
  for (let k = 0; k < t.count; k++) {
    const v = [key(k * 9), key(k * 9 + 3), key(k * 9 + 6)];
    for (let e = 0; e < 3; e++) {
      const dir = `${v[e]}>${v[(e + 1) % 3]}`;
      seen.set(dir, (seen.get(dir) ?? 0) + 1);
    }
  }
  for (const [dir, count] of seen) {
    const [a, b] = dir.split('>');
    if (count !== 1 || seen.get(`${b}>${a}`) !== 1) return false;
  }
  return true;
}

function volume(t: Triangles): number {
  let v = 0;
  const d = t.data;
  for (let k = 0; k < t.count; k++) {
    const p = k * 9;
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = d.subarray(p, p + 9);
    v += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return v / 6;
}

const heightsOf = (t: Triangles, k: number) => [t.data[k * 9 + 2], t.data[k * 9 + 5], t.data[k * 9 + 8]];

/** Up-facing area (mm²) of each part. */
function topArea(t: Triangles): Record<number, number> {
  const out: Record<number, number> = {};
  const d = t.data;
  for (let k = 0; k < t.count; k++) {
    const p = k * 9;
    const nz = ((d[p + 3] - d[p]) * (d[p + 7] - d[p + 1]) - (d[p + 4] - d[p + 1]) * (d[p + 6] - d[p])) / 2;
    if (nz > 0) out[t.paint[k]] = (out[t.paint[k]] ?? 0) + nz;
  }
  return out;
}

/** Whether every triangle of the ground's parts lies wholly inside the level its part says. */
function levelsHold(t: Triangles, heights: number[], from = 0, to = t.count): boolean {
  const hs = heights.map(Math.fround);
  const parts = levelParts(hs.length + 1);
  for (let k = from; k < to; k++) {
    const level = parts.indexOf(t.paint[k]);
    if (level < 0) continue;
    const z = heightsOf(t, k);
    if (level > 0 && Math.min(...z) < hs[level - 1]) return false;
    if (level < hs.length && Math.max(...z) > hs[level]) return false;
  }
  return true;
}

// 400 m at 100 mm: 0.25 mm per metre. A hill 30 m high on a slope: about 9 mm of relief.
const hill = grid(33, 400, (x, y) => 100 + 0.02 * x + 30 * Math.exp(-(x * x + y * y) / (2 * 90 * 90)));
const opts = { sideMm: 100, baseMm: 3, exaggeration: 1 };
const square = (cx: number, cy: number, r: number) => ({
  outer: [[cx - r, cy - r], [cx + r, cy - r], [cx + r, cy + r], [cx - r, cy + r]] as Array<[number, number]>,
  holes: [],
});
const buildings = [square(60, 60, 10), square(-60, 80, 12), square(10, 5, 8)].map((poly) => ({ poly, top: 60 }));
const roads: PrintRoad[] = [
  { pts: [[-250, -10], [250, -10]], widthM: 12, bridge: false },
  { pts: [[-10, -250], [-10, 250]], widthM: 10, bridge: false },
];
/** a lake in the south-west corner, and a park in the north-east one */
const mask = (inside: (x: number, y: number) => boolean) => {
  const m = new Uint8Array(hill.n * hill.n);
  const step = hill.sizeM / (hill.n - 1);
  for (let j = 0; j < hill.n; j++) for (let i = 0; i < hill.n; i++) m[j * hill.n + i] = inside(-200 + i * step, -200 + j * step) ? 1 : 0;
  return m;
};
const water = mask((x, y) => x < -100 && y < -100);
const green = mask((x, y) => x > 60 && y > 100);

describe('the ground told apart by height', () => {
  it('splits the relief into equal steps, fewer on low ground, none on flat ground', () => {
    const relief = (hill.max - hill.min) * 0.25;
    expect(relief).toBeGreaterThan(8);
    const three = groundLevels(hill, 100, 1, 3);
    expect(three).toHaveLength(2);
    expect(three[0]).toBeCloseTo(relief / 3, 6);
    expect(three[1]).toBeCloseTo((2 * relief) / 3, 6);
    expect(groundLevels(hill, 100, 1, 2)).toEqual([expect.closeTo(relief / 2, 6)]);
    // twice the print, or twice the exaggeration: twice the height
    expect(groundLevels(hill, 200, 1, 2)[0]).toBeCloseTo(relief, 6);
    expect(groundLevels(hill, 100, 2, 2)[0]).toBeCloseTo(relief, 6);
    // 6 m of relief is 1.5 mm: room for two levels of 0.6 mm, not for three; 4 m is 1 mm: for none
    const low = grid(9, 400, (x) => 50 + (6 * (x + 200)) / 400);
    expect(groundLevels(low, 100, 1, 3)).toEqual([expect.closeTo(0.75, 6)]);
    expect(groundLevels(grid(9, 400, (x) => 50 + (4 * (x + 200)) / 400), 100, 1, 3)).toEqual([]);
    expect(groundLevels(grid(9, 400, () => 50), 100, 1, 3)).toEqual([]);
    expect(2 * LEVEL_MIN_MM).toBeLessThanOrEqual(1.5);
    // a square of a bigger map measures from the map's base, below its own lowest ground
    const onBase = { ...low, min: 30 };
    expect(groundLevels(onBase, 100, 1, 2)[0]).toBeCloseTo(20 * 0.25 + 0.75, 6);
  });

  it('cuts the block along the level lines and stays one closed shell of the same volume', () => {
    const levels = groundLevels(hill, 100, 1, 3);
    const plain = buildPrint(hill, [], opts);
    const cut = buildPrint(hill, [], { ...opts, levelsMm: levels });
    expect(closedShells(plain)).toBe(true);
    expect(closedShells(cut)).toBe(true);
    expect(cut.count).toBeGreaterThan(plain.count);
    expect(volume(cut)).toBeCloseTo(volume(plain), 2);
    expect(levelsHold(cut, levels)).toBe(true);
    // all three levels are there, and together they are the whole top
    const area = topArea(cut);
    expect(area[PAINT.ground]).toBeGreaterThan(1000);
    expect(area[PAINT.groundMid]).toBeGreaterThan(300);
    expect(area[PAINT.groundHigh]).toBeGreaterThan(100);
    expect(area[PAINT.ground] + area[PAINT.groundMid] + area[PAINT.groundHigh]).toBeCloseTo(100 * 100, 2);
    // the floor is the lowest level's: unpainted
    for (let k = 0; k < cut.count; k++) if (Math.max(...heightsOf(cut, k)) < 0) expect(cut.paint[k]).toBe(PAINT.ground);
    // cutting again where it is cut already changes nothing
    const again = new Triangles();
    for (let k = 0; k < cut.count; k++) {
      const p = k * 9;
      again.push([cut.data[p], cut.data[p + 1], cut.data[p + 2]], [cut.data[p + 3], cut.data[p + 4], cut.data[p + 5]], [cut.data[p + 6], cut.data[p + 7], cut.data[p + 8]], cut.paint[k]);
    }
    cutAtLevels(again, 0, levels, [PAINT.ground, PAINT.groundMid, PAINT.groundHigh]);
    expect(again.count).toBe(cut.count);
    expect(Array.from(again.data.subarray(0, again.count * 9))).toEqual(Array.from(cut.data.subarray(0, cut.count * 9)));
  });

  it('two levels are low and high; the sides of the block show them too', () => {
    const levels = groundLevels(hill, 100, 1, 2);
    const cut = buildPrint(hill, [], { ...opts, levelsMm: levels });
    expect(closedShells(cut)).toBe(true);
    expect(levelsHold(cut, levels)).toBe(true);
    const parts = new Set(cut.paint.subarray(0, cut.count));
    expect([...parts].sort()).toEqual([PAINT.ground, PAINT.groundHigh]);
    // the side walls are cut too: with a line at 1 mm, the east side (2 mm high) is low below it and high above
    const sides = buildPrint(hill, [], { ...opts, levelsMm: [1] });
    expect(closedShells(sides)).toBe(true);
    const wall = { low: 0, high: 0 };
    for (let k = 0; k < sides.count; k++) {
      const p = k * 9;
      const onEast = [0, 3, 6].every((q) => Math.abs(sides.data[p + q] - 50) < 1e-6);
      if (!onEast) continue;
      const z = heightsOf(sides, k);
      if (sides.paint[k] === PAINT.groundHigh) {
        wall.high++;
        expect(Math.min(...z)).toBeGreaterThanOrEqual(1);
      } else {
        wall.low++;
        expect(sides.paint[k]).toBe(PAINT.ground);
        expect(Math.max(...z)).toBeLessThanOrEqual(1);
      }
    }
    expect(wall.low).toBeGreaterThan(0);
    expect(wall.high).toBeGreaterThan(0);
  });

  it('copes with points that lie exactly on a level', () => {
    // steps of 4 m are 1 mm each: every grid point is on a level or halfway between two
    const steps = grid(9, 400, (x, y) => 100 + 4 * Math.round((x + 200) / 100) + 2 * Math.round((y + 200) / 200));
    for (const levels of [[1], [2, 4], [0.5, 3], [1, 2, 3, 4]]) {
      const t = new Triangles();
      const plain = buildPrint(steps, [], opts);
      for (let k = 0; k < plain.count; k++) {
        const p = k * 9;
        t.push([plain.data[p], plain.data[p + 1], plain.data[p + 2]], [plain.data[p + 3], plain.data[p + 4], plain.data[p + 5]], [plain.data[p + 6], plain.data[p + 7], plain.data[p + 8]], plain.paint[k]);
      }
      cutAtLevels(t, 0, levels, []);
      expect(closedShells(t), `levels ${levels}`).toBe(true);
      expect(volume(t)).toBeCloseTo(volume(plain), 2);
      // no triangle reaches across a level any more
      for (let k = 0; k < t.count; k++) {
        const z = heightsOf(t, k);
        for (const h of levels) expect(Math.min(...z) >= h || Math.max(...z) <= h).toBe(true);
      }
    }
  });

  it('leaves buildings, water and parks as they are, and takes them along when they are printed like the ground', () => {
    const levels = groundLevels(hill, 100, 1, 3);
    const plain = buildPrint(hill, buildings, { ...opts, water, green });
    const cut = buildPrint(hill, buildings, { ...opts, water, green, levelsMm: levels });
    expect(closedShells(cut)).toBe(true);
    expect(volume(cut)).toBeCloseTo(volume(plain), 2);
    expect(levelsHold(cut, levels)).toBe(true);
    const count = (t: Triangles, part: number) => Array.from(t.paint.subarray(0, t.count)).filter((p) => p === part).length;
    // the buildings are the very same triangles, after the ground's
    expect(count(cut, PAINT.buildings)).toBe(count(plain, PAINT.buildings));
    const tail = (t: Triangles) => {
      const first = Array.from(t.paint.subarray(0, t.count)).indexOf(PAINT.buildings);
      return Array.from(t.data.subarray(first * 9, t.count * 9));
    };
    expect(tail(cut)).toEqual(tail(plain));
    // water and parks keep their colour and their area
    expect(topArea(cut)[PAINT.water]).toBeCloseTo(topArea(plain)[PAINT.water], 3);
    expect(topArea(cut)[PAINT.green]).toBeCloseTo(topArea(plain)[PAINT.green], 3);
    // printed like the ground, the parks take its levels: none is left in its own part
    const like = buildPrint(hill, buildings, { ...opts, water, green, levelsMm: levels, levelLike: [PAINT.green] });
    expect(closedShells(like)).toBe(true);
    expect(count(like, PAINT.green)).toBe(0);
    expect(count(like, PAINT.water)).toBe(count(cut, PAINT.water));
    expect(levelsHold(like, levels)).toBe(true);
    // without levels, nothing changes at all
    const none = buildPrint(hill, buildings, { ...opts, water, green, levelsMm: [], levelLike: [PAINT.green] });
    expect(Array.from(none.data.subarray(0, none.count * 9))).toEqual(Array.from(plain.data.subarray(0, plain.count * 9)));
    expect(Array.from(none.paint.subarray(0, none.count))).toEqual(Array.from(plain.paint.subarray(0, plain.count)));
  });

  it('keeps roads their own colour whether painted, sunk or raised, and closed', () => {
    const levels = groundLevels(hill, 100, 1, 3);
    for (const how of [{ paintRoads: true }, { sinkRoadsMm: 0.6 }, {}]) {
      const plain = buildPrint(hill, buildings, { ...opts, water, ...how }, roads);
      const cut = buildPrint(hill, buildings, { ...opts, water, ...how, levelsMm: levels }, roads);
      expect(cut.roadsRaisedInstead).toBe(false);
      expect(closedShells(cut), JSON.stringify(how)).toBe(true);
      expect(volume(cut)).toBeCloseTo(volume(plain), 1);
      // the block's own triangles come first; a raised road's unpainted underside is at any height
      const block = (t: Triangles) => Array.from(t.paint.subarray(0, t.count)).indexOf(PAINT.buildings);
      expect(levelsHold(cut, levels, 0, block(cut))).toBe(true);
      expect(topArea(cut)[PAINT.roads]).toBeCloseTo(topArea(plain)[PAINT.roads], 2);
      // printed like the ground, roads take its levels, raised ones too; buried undersides stay unpainted
      const like = buildPrint(hill, buildings, { ...opts, water, ...how, levelsMm: levels, levelLike: [PAINT.roads] }, roads);
      expect(closedShells(like), JSON.stringify(how)).toBe(true);
      expect(Array.from(like.paint.subarray(0, like.count)).includes(PAINT.roads)).toBe(false);
      expect(topArea(like)[PAINT.groundHigh]).toBeGreaterThan(topArea(cut)[PAINT.groundHigh]);
      for (let k = 0; k < like.count; k++) {
        const p = k * 9;
        const d = like.data;
        const nz = (d[p + 3] - d[p]) * (d[p + 7] - d[p + 1]) - (d[p + 4] - d[p + 1]) * (d[p + 6] - d[p]);
        if (nz < -1e-9) expect(like.paint[k]).toBe(PAINT.ground);
      }
    }
  });

  it('gives every tile the same levels, so they meet across the seams', () => {
    const levels = groundLevels(hill, 200, 1, 3);
    const tiles = buildTiledPrint(hill, buildings, { ...opts, water, levelsMm: levels, tiles: 2 }, []);
    expect(tiles).toHaveLength(4);
    for (const tile of tiles) {
      expect(closedShells(tile.tris), tile.name).toBe(true);
      expect(levelsHold(tile.tris, levels), tile.name).toBe(true);
    }
    // along the seam between A1 and A2 (x = ±50 mm) both tiles change level at the same places
    const seam = (name: string, x: number) => {
      const t = tiles.find((tile) => tile.name === name)!.tris;
      const pts = new Set<string>();
      for (let k = 0; k < t.count; k++) {
        if (!levelParts(3).includes(t.paint[k]) || t.paint[k] === PAINT.ground) continue;
        // the top only: a side wall's diagonal runs the other way in the neighbour, and is glued shut anyway
        const q = k * 9;
        const d = t.data;
        if ((d[q + 3] - d[q]) * (d[q + 7] - d[q + 1]) - (d[q + 4] - d[q + 1]) * (d[q + 6] - d[q]) <= 1e-9) continue;
        for (let c = 0; c < 3; c++) {
          const p = k * 9 + c * 3;
          if (Math.abs(t.data[p] - x) < 1e-6 && t.data[p + 2] > 0) pts.add(`${t.data[p + 1].toFixed(4)},${t.data[p + 2].toFixed(4)},${t.paint[k]}`);
        }
      }
      return [...pts].sort();
    };
    expect(seam('A1', 50).length).toBeGreaterThan(4);
    expect(seam('A1', 50)).toEqual(seam('A2', -50));
  });

  it('prints the levels in their filaments: by default the high ground in the buildings’, a middle level in a fifth', () => {
    const levels = groundLevels(hill, 100, 1, 3);
    const t = buildPrint(hill, [], { ...opts, levelsMm: levels });
    const xml = modelXml(t, 'Test', 'a test');
    const codes = (part: number) => (xml.match(new RegExp(`paint_color="${paintCode(DEFAULT_FILAMENTS[part])}"`, 'g')) ?? []).length;
    const painted = (part: number) => Array.from(t.paint.subarray(0, t.count)).filter((p) => p === part).length;
    expect(DEFAULT_FILAMENTS[PAINT.groundHigh]).toBe(DEFAULT_FILAMENTS[PAINT.buildings]);
    expect(DEFAULT_FILAMENTS[PAINT.groundMid]).toBe(5);
    expect(codes(PAINT.groundHigh)).toBe(painted(PAINT.groundHigh));
    expect(codes(PAINT.groundMid)).toBe(painted(PAINT.groundMid));
    expect(painted(PAINT.groundMid)).toBeGreaterThan(100);
    // the lowest level is the ground's own filament: not painted at all
    expect((xml.match(/paint_color=/g) ?? []).length).toBe(painted(PAINT.groundMid) + painted(PAINT.groundHigh));
  });
});
