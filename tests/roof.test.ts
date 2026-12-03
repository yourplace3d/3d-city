import earcut from 'earcut';
import { describe, expect, it } from 'vitest';
import { buildPrint, Triangles, type PrintBuilding } from '../src/export/stl';
import { buildTiledPrint } from '../src/export/tiles';
import { signedArea, type Polygon, type Pt } from '../src/geo/polygon';
import { boundingRectangle, moveRoof, roofFrame, roofMesh, roofRise, ROOF_PITCH, type RoofChoice } from '../src/geo/roof';
import type { HeightGrid } from '../src/geo/terrain';
import { buildBuildings, type BuildingSpec } from '../src/scene/buildingsMesh';

const flatGrid = (sizeM: number, n = 5): HeightGrid => ({ n, sizeM, elev: new Float32Array(n * n), min: 0, max: 0 }) as HeightGrid;

/** A rectangle w × d around (cx, cy), turned by `deg`, anticlockwise. */
function rect(cx: number, cy: number, w: number, d: number, deg = 0): Pt[] {
  const c = Math.cos((deg * Math.PI) / 180);
  const s = Math.sin((deg * Math.PI) / 180);
  return ([[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]] as Pt[]).map(([x, y]) => [cx + x * c - y * s, cy + x * s + y * c]);
}

const turn = (ring: Pt[], deg: number): Pt[] => {
  const c = Math.cos((deg * Math.PI) / 180);
  const s = Math.sin((deg * Math.PI) / 180);
  return ring.map(([x, y]) => [x * c - y * s, x * s + y * c]);
};

const L_SHAPE: Pt[] = [[0, 0], [14, 0], [14, 6], [6, 6], [6, 12], [0, 12]];
const COURTYARD: Polygon = { outer: rect(0, 0, 30, 20), holes: [rect(1, -1, 12, 8).reverse()] };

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

/** Every edge used by exactly two triangles, once in each direction: closed and consistently wound. */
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

/** The roof of the outline's rectangle, also where a courtyard would keep the building flat. */
const frameOf = (poly: Polygon, choice: RoofChoice, room: number) => roofFrame({ outer: poly.outer, holes: [] }, choice, room);

function meshOf(poly: Polygon, choice: RoofChoice, room = 9) {
  const frame = frameOf(poly, choice, room)!;
  const rings = [poly.outer, ...poly.holes];
  const tris = earcut(rings.flat().flat(), poly.holes.length ? [poly.outer.length] : undefined, 2);
  return { frame, mesh: roofMesh(rings, tris, frame) };
}

const area = (p: Polygon) => Math.abs(signedArea(p.outer)) - p.holes.reduce((a, h) => a + Math.abs(signedArea(h)), 0);

describe('roofs', () => {
  it('finds a house’s rectangle whichever way it is turned, long side first', () => {
    for (const deg of [0, 17, 45, 90, 133]) {
      const r = boundingRectangle(rect(30, -12, 12, 8, deg))!;
      expect(r.halfL).toBeCloseTo(6, 6);
      expect(r.halfW).toBeCloseTo(4, 6);
      expect(r.cx).toBeCloseTo(30, 6);
      expect(r.cy).toBeCloseTo(-12, 6);
      // the ridge runs along the long walls
      const along = Math.abs(r.ux * Math.cos((deg * Math.PI) / 180) + r.uy * Math.sin((deg * Math.PI) / 180));
      expect(along).toBeCloseTo(1, 6);
    }
    expect(boundingRectangle([[0, 0], [1, 1]])).toBeNull();
  });

  it('gives a roof about 31° steep, and never more than half the building', () => {
    const house: Polygon = { outer: rect(0, 0, 12, 8), holes: [] };
    expect(roofFrame(house, 'gabled', 9)!.rise).toBeCloseTo(4 * ROOF_PITCH, 6);
    expect(roofFrame(house, 'gabled', 3)!.rise).toBeCloseTo(1.5, 6);
    // across, the ridge spans the short side and the slopes run the long way
    const across = roofFrame(house, 'gabled-across', 30)!;
    expect(across.halfW).toBeCloseTo(6, 6);
    expect(across.rise).toBeCloseTo(6 * ROOF_PITCH, 6);
    expect(roofFrame(house, 'flat', 9)).toBeNull();
    // a wall 1 m thick, or a hut 0.4 m high: no roof worth having
    expect(roofFrame({ outer: rect(0, 0, 20, 1), holes: [] }, 'gabled', 9)).toBeNull();
    expect(roofFrame(house, 'hipped', 0.4)).toBeNull();
  });

  it('keeps one roof for outlines it suits: a wing is fine, a courtyard or a U stays flat', () => {
    expect(roofFrame({ outer: turn(L_SHAPE, 31), holes: [] }, 'gabled', 9)).not.toBeNull();
    expect(roofFrame(COURTYARD, 'gabled', 9)).toBeNull();
    const u: Pt[] = [[0, 0], [30, 0], [30, 30], [24, 30], [24, 6], [6, 6], [6, 30], [0, 30]];
    expect(roofFrame({ outer: u, holes: [] }, 'hipped', 9)).toBeNull();
  });

  it('is highest at the ridge and level with the walls at the eaves', () => {
    const house: Polygon = { outer: rect(0, 0, 12, 8), holes: [] };
    const g = roofFrame(house, 'gabled', 9)!;
    expect(roofRise(g, 0, 0)).toBeCloseTo(g.rise, 6);
    expect(roofRise(g, 6, 0)).toBeCloseTo(g.rise, 6); // a gable: the ridge reaches the end wall
    expect(roofRise(g, 3, 4)).toBeCloseTo(0, 6);
    expect(roofRise(g, 3, 2)).toBeCloseTo(g.rise / 2, 6);
    const h = roofFrame(house, 'hipped', 9)!;
    expect(roofRise(h, 0, 0)).toBeCloseTo(h.rise, 6);
    expect(roofRise(h, 2, 0)).toBeCloseTo(h.rise, 6); // the ridge is 4 m long
    expect(roofRise(h, 6, 0)).toBeCloseTo(0, 6); // and slopes down to the end wall
    expect(roofRise(h, 4, 0)).toBeCloseTo(h.rise / 2, 6);
    const p = roofFrame(house, 'pyramidal', 9)!;
    expect(roofRise(p, 0, 0)).toBeCloseTo(p.rise, 6);
    expect(roofRise(p, 3, 0)).toBeCloseTo(p.rise / 2, 6);
    expect(roofRise(p, 0, 2)).toBeCloseTo(p.rise / 2, 6);
    for (const f of [g, h, p]) for (const [x, y] of house.outer) expect(roofRise(f, x, y)).toBeCloseTo(0, 6);
  });

  it('cuts the footprint along ridge and hips, so every triangle lies under one slope', () => {
    const shapes: Polygon[] = [
      { outer: rect(0, 0, 12, 8, 20), holes: [] },
      { outer: turn(L_SHAPE, 31), holes: [] },
      COURTYARD,
      { outer: rect(5, 5, 9, 9, 45), holes: [] },
    ];
    for (const poly of shapes) {
      for (const choice of ['gabled', 'gabled-across', 'hipped', 'pyramidal'] as const) {
        const { frame, mesh } = meshOf(poly, choice);
        let total = 0;
        for (let k = 0; k < mesh.tris.length; k += 3) {
          const [a, b, c] = [mesh.tris[k], mesh.tris[k + 1], mesh.tris[k + 2]].map((i) => [mesh.xy[i * 2], mesh.xy[i * 2 + 1], mesh.rise[i]]);
          const twice = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
          expect(twice).toBeGreaterThan(-1e-9); // anticlockwise from above
          total += twice / 2;
          // flat: the middle of the triangle is as high as its corners say
          const mid = roofRise(frame, (a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3);
          expect(mid).toBeCloseTo((a[2] + b[2] + c[2]) / 3, 6);
        }
        expect(total).toBeCloseTo(area(poly), 6);
        // each wall's top starts and ends at the wall's own corners
        let k0 = 0;
        [poly.outer, ...poly.holes].forEach((ring, r) => {
          ring.forEach((_, k) => {
            const along = mesh.tops[r][k];
            expect(along[0]).toBe(k0 + k);
            expect(along[along.length - 1]).toBe(k0 + ((k + 1) % ring.length));
          });
          k0 += ring.length;
        });
      }
    }
  });

  it('adds the ridge to a gable wall and nothing to a side wall', () => {
    const { mesh } = meshOf({ outer: rect(0, 0, 12, 8), holes: [] }, 'gabled');
    // edges: south (side), east (gable), north (side), west (gable)
    expect(mesh.tops[0].map((e) => e.length)).toEqual([2, 3, 2, 3]);
    const peak = mesh.tops[0][1][1];
    expect(mesh.xy[peak * 2]).toBeCloseTo(6, 6);
    expect(mesh.xy[peak * 2 + 1]).toBeCloseTo(0, 6);
    expect(mesh.rise[peak]).toBeCloseTo(4 * ROOF_PITCH, 6);
  });

  it('prints a gabled house as one closed shell of the right volume', () => {
    const poly: Polygon = { outer: rect(0, 0, 12, 8), holes: [] };
    const roof = roofFrame(poly, 'gabled', 9)!;
    const opts = { sideMm: 100, baseMm: 3, exaggeration: 1, shellGapMm: 0 };
    const block = volume(buildPrint(flatGrid(100), [], opts));
    const t = buildPrint(flatGrid(100), [{ poly, top: 9, roof }], opts);
    expect(closedShells(t)).toBe(true);
    expect(t.skipped).toBe(0);
    // walls to the eaves plus half a box for the roof, and the column down into the base (1.5 mm)
    const eaves = 9 - roof.rise;
    expect(volume(t) - block).toBeCloseTo(12 * 8 * (eaves + roof.rise / 2 + 1.5), 1);
    // without the roof it is a plain box
    const box = buildPrint(flatGrid(100), [{ poly, top: 9 }], opts);
    expect(volume(box) - block).toBeCloseTo(12 * 8 * (9 + 1.5), 1);
  });

  it('keeps every roof closed on its walls: odd outlines, courtyards, any angle', () => {
    const outlines: Polygon[] = [COURTYARD, { outer: L_SHAPE, holes: [] }];
    // houses with a bay, a notch and a slanted wall, turned every which way
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let k = 0; k < 40; k++) {
      const w = 6 + rnd() * 20;
      const d = 5 + rnd() * 12;
      const ring: Pt[] = [[0, 0], [w * 0.4, 0], [w * 0.4, -1 - rnd() * 2], [w * 0.7, -1 - rnd() * 2], [w * 0.7, 0], [w, 0], [w + rnd() * 3, d], [w * 0.5, d], [w * 0.5, d * 0.6], [w * 0.2, d * 0.6], [w * 0.2, d], [0, d]];
      outlines.push({ outer: turn(ring, rnd() * 360), holes: [] });
    }
    const opts = { sideMm: 150, baseMm: 3, exaggeration: 1 };
    for (const choice of ['gabled', 'gabled-across', 'hipped', 'pyramidal'] as const) {
      const buildings: PrintBuilding[] = outlines.map((poly, i) => {
        const moved: Polygon = { outer: poly.outer.map(([x, y]) => [x + ((i % 7) - 3) * 45, y + (Math.floor(i / 7) - 3) * 45]), holes: poly.holes.map((h) => h.map(([x, y]) => [x + ((i % 7) - 3) * 45, y + (Math.floor(i / 7) - 3) * 45])) };
        return { poly: moved, top: 8 + (i % 5) * 3, roof: frameOf(moved, choice, 8 + (i % 5) * 3) ?? undefined };
      });
      expect(buildings.every((b) => b.roof)).toBe(true);
      const t = buildPrint(flatGrid(400), buildings, opts);
      expect(t.skipped).toBe(0);
      expect(closedShells(t)).toBe(true);
      expect(volume(t)).toBeGreaterThan(0);
    }
  });

  it('cuts a roofed building at a tile edge so both halves still fit and stay closed', () => {
    const poly: Polygon = { outer: rect(3, -2, 40, 16, 12), holes: [] };
    const roof = roofFrame(poly, 'hipped', 12)!;
    const opts = { sideMm: 100, baseMm: 3, exaggeration: 1, shellGapMm: 0 };
    // one print 200 mm wide, and four tiles of 100 mm: the same scale
    const big = { ...opts, sideMm: 200 };
    const whole = volume(buildPrint(flatGrid(200), [{ poly, top: 12, roof }], big)) - volume(buildPrint(flatGrid(200), [], big));
    const tiles = buildTiledPrint(flatGrid(200), [{ poly, top: 12, roof }], { ...opts, tiles: 2 });
    const empty = buildTiledPrint(flatGrid(200), [], { ...opts, tiles: 2 });
    let pieces = 0;
    tiles.forEach((tile, i) => {
      expect(closedShells(tile.tris)).toBe(true);
      pieces += volume(tile.tris) - volume(empty[i].tris);
    });
    expect(pieces).toBeCloseTo(whole, 1);
  });

  it('moves and scales a roof with its footprint', () => {
    const f = roofFrame({ outer: rect(10, 20, 12, 8, 30), holes: [] }, 'hipped', 9)!;
    const m = moveRoof(f, 4, -6, 0.5);
    for (const [x, y] of [[10, 20], [12, 21], [7, 18.5]] as Pt[]) expect(roofRise(m, (x - 4) * 0.5, (y + 6) * 0.5)).toBeCloseTo(roofRise(f, x, y) * 0.5, 9);
  });

  it('shows the roof on screen: walls up to the eaves, the ridge at the building’s height', () => {
    const poly: Polygon = { outer: rect(0, 0, 12, 8), holes: [] };
    const roof = roofFrame(poly, 'gabled', 9)!;
    const spec = (r?: typeof roof): BuildingSpec => ({ poly, height: 9, minHeight: 0, estimated: false, roof: r });
    const flat = buildBuildings([spec()], () => 100, 100, 1);
    const pitched = buildBuildings([spec(roof), spec()], () => 100, 100, 1);
    const ys = (b: typeof flat, from: number, to: number) => Array.from(b.hag.subarray(from, to));
    expect(Math.max(...ys(pitched, 0, pitched.starts[1]))).toBeCloseTo(9, 5);
    // eaves, ridge and the sunk foot, nothing else
    const levels = [...new Set(ys(pitched, 0, pitched.starts[1]).map((h) => Math.round(h * 100) / 100))].sort((a, b) => a - b);
    expect(levels).toEqual([-1.5, Math.round((9 - roof.rise) * 100) / 100, 9]);
    // every index points into its own building, and the flat neighbour is built as before
    const index = pitched.geometry.getIndex()!;
    expect(index.count % 3).toBe(0);
    expect(Math.max(...(index.array as Uint32Array))).toBe(pitched.starts[2] - 1);
    expect(pitched.starts[2] - pitched.starts[1]).toBe(flat.starts[1]);
    // roof faces look up and out, never down
    const n = pitched.geometry.getAttribute('normal');
    for (let v = 0; v < pitched.starts[1]; v++) expect(n.getY(v)).toBeGreaterThanOrEqual(0);
  });
});
