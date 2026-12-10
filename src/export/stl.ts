/**
 * 3D-print export: the model as a binary STL in millimetres, z up.
 *
 * The print is a set of closed shells that slicers union:
 *  - the terrain block: the height grid as the top, four side walls down to a
 *    flat base, and a bottom — one watertight shell;
 *  - one prism per building, from inside the block up to its roof (flat, or pitched: see roof.ts);
 *  - optionally raised roads: short pieces whose tops follow the terrain (roads.ts);
 *    or sunken roads, cut into the block's top instead (sunkenRoads.ts), with bridges raised.
 * A building column that starts below the terrain surface is buried in the
 * block, so the union is exactly "building above ground" — no gaps on slopes.
 * Every shell is closed with outward-facing triangles, so slicers (PrusaSlicer,
 * Bambu Studio, OrcaSlicer, Cura) need no repairs.
 */

import earcut, { deviation } from 'earcut';
import polygonClipping from 'polygon-clipping';
import { signedArea, type Polygon } from '../geo/polygon';
import { moveRoof, roofMesh, type RoofFrame } from '../geo/roof';
import type { HeightGrid } from '../geo/terrain';
import { groundPart, levelParts, PAINT } from './paint';
import { addRoads, BURY_MM, type PrintRoad } from './roads';
import { addCarvedTerrainBlock } from './sunkenRoads';

/** A building for print: footprint (m from the centre) and roof height (m above the lowest terrain point, exaggeration applied). */
export interface PrintBuilding {
  poly: Polygon;
  /** the top: the ridge, where there is a pitched roof */
  top: number;
  /** a pitched roof under `top` (m, around the same centre as the footprint); flat without */
  roof?: RoofFrame;
}

export interface PrintOptions {
  /** width of the square print (mm) */
  sideMm: number;
  /** solid base under the lowest terrain point (mm) */
  baseMm: number;
  /** vertical exaggeration of the terrain, as on screen */
  exaggeration: number;
  /**
   * Keep buildings from touching (mm). Terraced houses share walls and building parts
   * share floors; exactly coincident faces of separate shells make slicers "repair" the
   * file. A hundredth of a millimetre (varied a little per building) separates them;
   * slicers close gaps that small, so the print is unchanged.
   */
  shellGapMm?: number;
  /** Cut the roads this deep into the ground (mm) instead of raising them. */
  sinkRoadsMm?: number;
  /**
   * Leave the roads level and only paint them (for the colour file): the ground is cut along their
   * edges as for sunken roads, but not lowered. Ignored when `sinkRoadsMm` is set.
   */
  paintRoads?: boolean;
  /**
   * Water at each point of the height grid (1, or a share between 0 and 1 where it was resampled),
   * for the colour file: the ground's triangles over water get the water's filament.
   */
  water?: ArrayLike<number>;
  /** Parks and woods at each grid point (as `water`): their ground triangles get the parks' filament. */
  green?: ArrayLike<number>;
  /**
   * The ground told apart by height, for the colour file: the heights (mm above the lowest ground,
   * rising; see groundLevels) where one level ends and the next begins. The terrain block is cut
   * along them, so each level ends in a level line, and its ground gets the part of its level.
   */
  levelsMm?: readonly number[];
  /**
   * Parts that take the ground's level too (PAINT.roads, water, green): those printed in the
   * ground's own filament, which would otherwise cross the higher levels in the lowest one's.
   */
  levelLike?: readonly number[];
}


export const PRINT_SHELL_GAP_MM = 0.01;

export const PRINT_SIZES_MM = [100, 150, 200] as const;
/** The base under the lowest ground (mm): 3 unless chosen otherwise. */
export const PRINT_BASE_MM = 3;
/**
 * The thinnest base to choose: sunken water lies 1 mm under the lowest ground, and often is the
 * lowest ground, so this leaves 1 mm of floor under it.
 */
export const PRINT_BASE_MIN_MM = 2;
export const PRINT_BASE_MAX_MM = 10;

type V = [number, number, number];

/** Triangles as a flat, growable list of xyz × 3. */
export class Triangles {
  data = new Float32Array(9 * 4096);
  count = 0;
  /** buildings left out because their outline could not be made valid */
  skipped = 0;
  /** the roads were to be sunk but couldn't be cut in, so they were raised instead */
  roadsRaisedInstead = false;
  /** each triangle's part of the print, for the colour file (PAINT: 0 the ground) */
  paint = new Uint8Array(4096);
  /** the part the next triangles belong to */
  colour = 0;

  /** Add a triangle, flipped if needed so its normal points along `out`. */
  add(a: V, b: V, c: V, out: V): void {
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    if (nx * nx + ny * ny + nz * nz < 1e-18) return; // zero area
    if (nx * out[0] + ny * out[1] + nz * out[2] < 0) [b, c] = [c, b];
    // undersides stay unpainted: buried in the block, where a colour would only cost filament changes
    this.push(a, b, c, out[2] < 0 ? 0 : this.colour);
  }

  /**
   * Add a triangle as given (anticlockwise seen from outside) unless two of its corners are one
   * point in the file: that is no surface at all, and slicers count it as an error to repair. A
   * sliver between three different points stays; its neighbours' edges need it.
   */
  pushSolid(a: V, b: V, c: V, paint = this.colour): void {
    const one = (p: V, q: V) => Math.fround(p[0]) === Math.fround(q[0]) && Math.fround(p[1]) === Math.fround(q[1]) && Math.fround(p[2]) === Math.fround(q[2]);
    if (!one(a, b) && !one(b, c) && !one(a, c)) this.push(a, b, c, paint);
  }

  /** Add a triangle exactly as given (anticlockwise seen from outside), even a sliver of no area. */
  push(a: V, b: V, c: V, paint = this.colour): void {
    if ((this.count + 1) * 9 > this.data.length) {
      const grown = new Float32Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    if (this.count + 1 > this.paint.length) {
      const grown = new Uint8Array(this.paint.length * 2);
      grown.set(this.paint);
      this.paint = grown;
    }
    this.paint[this.count] = paint;
    this.data.set(a, this.count * 9);
    this.data.set(b, this.count * 9 + 3);
    this.data.set(c, this.count * 9 + 6);
    this.count++;
  }
}

const UP: V = [0, 0, 1];
const DOWN: V = [0, 0, -1];

/** Build the print as triangles (mm), with raised (or, with `sinkRoadsMm`, sunken) roads if any are given. */
export function buildPrint(grid: HeightGrid, buildings: PrintBuilding[], opts: PrintOptions, roads: PrintRoad[] = []): Triangles {
  const t = new Triangles();
  const s = opts.sideMm / grid.sizeM; // mm per metre
  const base = -opts.baseMm;
  const sink = roads.length && opts.sinkRoadsMm ? opts.sinkRoadsMm : 0;
  // sunken roads are cut in; painted ones too, at no depth: the same edges, no walls
  let cut = roads.length > 0 && (sink > 0 || !!opts.paintRoads);
  if (cut) {
    try {
      addCarvedTerrainBlock(t, grid, roads, { s, exaggeration: opts.exaggeration, base, depthMm: sink, water: opts.water, green: opts.green });
    } catch (err) {
      // never seen, but a print with raised roads beats no print
      console.warn('cutting the roads in failed, raising them instead', err);
      t.count = 0;
      t.roadsRaisedInstead = true;
      cut = false;
    }
  }
  if (!cut) addTerrainBlock(t, grid, opts.exaggeration, s, base, opts.water, opts.green);
  const levels = opts.levelsMm?.length ? opts.levelsMm : null;
  const like = (opts.levelLike ?? []).filter((p) => p === PAINT.roads || p === PAINT.water || p === PAINT.green);
  if (levels) cutAtLevels(t, 0, levels, [PAINT.ground, ...like]);
  t.colour = PAINT.buildings;
  // building columns start halfway into the base: always inside the block
  const bottom = base / 2;
  const gap = opts.shellGapMm ?? PRINT_SHELL_GAP_MM;
  buildings.forEach((b, i) => {
    // vary inset and floor depth per building, so no two shells share a point even when
    // their outlines are identical (an outline and its building part)
    addPrism(t, b.poly, b.top * s, bottom - gap * 0.3 * (i % 97), s, gap * (1 + 0.4 * (i % 5)), b.roof && moveRoof(b.roof, 0, 0, s));
  });
  t.colour = PAINT.roads;
  const raised = t.count;
  if (cut) {
    // bridges stay raised: over water and valleys there is nothing to cut them into
    const bridges = roads.filter((r) => r.bridge);
    if (bridges.length) addRoads(t, grid, bridges, { s, exaggeration: opts.exaggeration, buryMm: sink + BURY_MM });
  } else if (roads.length) addRoads(t, grid, roads, { s, exaggeration: opts.exaggeration });
  // raised roads printed like the ground follow its levels; their buried undersides stay unpainted
  if (levels && like.includes(PAINT.roads)) cutAtLevels(t, raised, levels, [PAINT.roads]);
  t.colour = PAINT.ground;
  return t;
}

/** A level of the ground is at least this high in the print (mm): three layers at 0.2 mm. */
export const LEVEL_MIN_MM = 0.6;

/**
 * Where the ground changes level in a print `sideMm` wide: its relief in `count` equal steps of
 * height, in fewer where it is too low for that many, and in none ([]) where it is too low for two.
 * In mm above the grid's reference (its lowest point; a bigger map's base), rising.
 */
export function groundLevels(grid: HeightGrid, sideMm: number, exaggeration: number, count: number): number[] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of grid.elev) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!(hi > lo)) return [];
  const mm = (sideMm / grid.sizeM) * exaggeration;
  const from = (lo - grid.min) * mm;
  const relief = (hi - lo) * mm;
  const fit = Math.min(Math.floor(count), Math.floor(relief / LEVEL_MIN_MM + 1e-9));
  if (fit < 2) return [];
  return Array.from({ length: fit - 1 }, (_, k) => from + (relief * (k + 1)) / fit);
}

/**
 * Cut the triangles from `from` on along the level planes z = each of `heights` (mm, any order),
 * and give those of `parts` the part of the level they lie in (levelParts: as many levels as
 * heights, and one).
 *
 * Every triangle from `from` on is cut, whatever its part, so shells stay closed: a point where an
 * edge crosses a plane is computed from that edge's two ends alone, lower end first, so the
 * triangles on both sides of the edge get the very same point. Triangles the planes miss stay
 * exactly as they are.
 */
export function cutAtLevels(t: Triangles, from: number, heights: readonly number[], parts: readonly number[]): void {
  // as the file stores them: a plane then never falls between two heights that are one in the file
  const hs = [...new Set(heights.map(Math.fround))].sort((a, b) => a - b);
  if (!hs.length || from >= t.count) return;
  const level = levelParts(hs.length + 1);
  const data = t.data.slice(from * 9, t.count * 9);
  const paint = t.paint.slice(from, t.count);
  const end = t.count - from;
  t.count = from;
  /** The part of a piece whose corners' heights add up to `sum`: its own, or its level's. */
  const part = (own: number, sum: number, corners: number): number => {
    if (!parts.includes(own)) return own;
    const z = sum / corners;
    let k = 0;
    while (k < hs.length && hs[k] <= z) k++;
    return level[Math.min(k, level.length - 1)];
  };
  const crossing = (p: V, q: V, h: number): V => {
    const f = (h - p[2]) / (q[2] - p[2]);
    return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f, h];
  };
  for (let k = 0; k < end; k++) {
    const o = k * 9;
    const a: V = [data[o], data[o + 1], data[o + 2]];
    const b: V = [data[o + 3], data[o + 4], data[o + 5]];
    const c: V = [data[o + 6], data[o + 7], data[o + 8]];
    const low = Math.min(a[2], b[2], c[2]);
    const high = Math.max(a[2], b[2], c[2]);
    const inside = hs.filter((h) => h > low && h < high);
    if (!inside.length) {
      t.push(a, b, c, part(paint[k], a[2] + b[2] + c[2], 3));
      continue;
    }
    // the outline, with a point wherever an edge crosses a plane
    let loop: V[] = [];
    for (const [p, q] of [[a, b], [b, c], [c, a]] as Array<[V, V]>) {
      loop.push(p);
      if (p[2] < q[2]) for (const h of inside) if (h > p[2] && h < q[2]) loop.push(crossing(p, q, h));
      if (p[2] > q[2]) for (let i = inside.length - 1; i >= 0; i--) if (inside[i] > q[2] && inside[i] < p[2]) loop.push(crossing(q, p, inside[i]));
    }
    const emit = (piece: V[]) => {
      let sum = 0;
      for (const v of piece) sum += v[2];
      const colour = part(paint[k], sum, piece.length);
      // a fan: the piece is convex. A corner cut off a sliver can come out as one point twice: no surface
      for (let i = 1; i < piece.length - 1; i++) t.pushSolid(piece[0], piece[i], piece[i + 1], colour);
    };
    // each plane meets the outline in exactly two of its points: split there, lowest plane first
    for (const h of inside) {
      const i = loop.findIndex((v) => v[2] === h);
      const j = loop.findIndex((v, m) => m > i && v[2] === h);
      const one = loop.slice(i, j + 1);
      const other = [...loop.slice(j), ...loop.slice(0, i + 1)];
      const below = one.some((v) => v[2] < h) ? one : other;
      emit(below);
      loop = below === one ? other : one;
    }
    emit(loop);
  }
}

function addTerrainBlock(t: Triangles, grid: HeightGrid, ex: number, s: number, base: number, water?: ArrayLike<number>, green?: ArrayLike<number>): void {
  const { n, sizeM, elev, min } = grid;
  const h = sizeM / 2;
  const step = sizeM / (n - 1);
  // one formula per grid point, so shared edges get bit-identical vertices
  const top = (i: number, j: number): V => [(-h + i * step) * s, (-h + j * step) * s, (elev[j * n + i] - min) * ex * s];
  const foot = (i: number, j: number): V => [(-h + i * step) * s, (-h + j * step) * s, base];

  for (let j = 0; j < n - 1; j++) {
    for (let i = 0; i < n - 1; i++) {
      const a = top(i, j);
      const b = top(i + 1, j);
      const c = top(i, j + 1);
      const d = top(i + 1, j + 1);
      const [ka, kb, kc, kd] = [j * n + i, j * n + i + 1, (j + 1) * n + i, (j + 1) * n + i + 1];
      t.colour = groundPart(water, green, ka, kb, kd);
      t.add(a, b, d, UP);
      t.colour = groundPart(water, green, ka, kd, kc);
      t.add(a, d, c, UP);
    }
  }
  t.colour = PAINT.ground;

  // the perimeter, anticlockwise from the south-west corner (j = 0 is the south edge)
  const ring: Array<[number, number]> = [];
  for (let i = 0; i < n - 1; i++) ring.push([i, 0]);
  for (let j = 0; j < n - 1; j++) ring.push([n - 1, j]);
  for (let i = n - 1; i > 0; i--) ring.push([i, n - 1]);
  for (let j = n - 1; j > 0; j--) ring.push([0, j]);
  const centre: V = [0, 0, base];
  for (let k = 0; k < ring.length; k++) {
    const [i0, j0] = ring[k];
    const [i1, j1] = ring[(k + 1) % ring.length];
    // outward: the side this edge is on
    const out: V = j0 === 0 && j1 === 0 ? [0, -1, 0] : i0 === n - 1 && i1 === n - 1 ? [1, 0, 0] : j0 === n - 1 && j1 === n - 1 ? [0, 1, 0] : [-1, 0, 0];
    const a0 = foot(i0, j0);
    const b0 = foot(i1, j1);
    const a1 = top(i0, j0);
    const b1 = top(i1, j1);
    t.add(a0, b0, b1, out);
    t.add(a0, b1, a1, out);
    // the bottom: a fan to the centre, through every perimeter point (no T-junctions)
    t.add(centre, a0, b0, DOWN);
  }
}

/**
 * Drop repeated points and points on a straight wall (common where a neighbour's
 * corner attaches). The roof triangulation skips such points, so walls keeping
 * them would leave hairline gaps along the roof edge. Same exact test as earcut's.
 * Also drops hairline spikes (an edge that folds back on itself within ~1°), which
 * would become back-to-back slivers of wall.
 */
export function cleanRing(ring: Array<[number, number]>, minEdge = 0.005): Array<[number, number]> {
  const r = ring.slice();
  let changed = true;
  while (changed && r.length >= 3) {
    changed = false;
    for (let k = 0; k < r.length && r.length >= 3; k++) {
      const p = r[(k - 1 + r.length) % r.length];
      const q = r[k];
      const n = r[(k + 1) % r.length];
      // repeated, or closer than `minEdge` (mm) — such points also make spike angles noisy
      const same = (q[0] === n[0] && q[1] === n[1]) || Math.hypot(n[0] - q[0], n[1] - q[1]) < minEdge;
      const cross = (q[1] - p[1]) * (n[0] - q[0]) - (q[0] - p[0]) * (n[1] - q[1]);
      const straight = cross === 0;
      const dot = (q[0] - p[0]) * (n[0] - q[0]) + (q[1] - p[1]) * (n[1] - q[1]);
      const spike = dot < 0 && Math.abs(cross) < 0.017 * Math.hypot(q[0] - p[0], q[1] - p[1]) * Math.hypot(n[0] - q[0], n[1] - q[1]);
      if (same || straight || spike) {
        r.splice(k, 1);
        changed = true;
        k--;
      }
    }
  }
  return r;
}

type P2 = [number, number];

/**
 * Move a ring's points by d (mm) into the solid, which lies left of each edge
 * (mitred corners, capped at sharp spikes).
 */
export function insetRing(r: P2[], d: number): P2[] {
  if (d === 0) return r;
  const m = r.length;
  return r.map((q, k) => {
    const p = r[(k - 1 + m) % m];
    const n = r[(k + 1) % m];
    const la = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
    const lb = Math.hypot(n[0] - q[0], n[1] - q[1]) || 1;
    // left normals of the two edges meeting at q
    const n1x = -(q[1] - p[1]) / la;
    const n1y = (q[0] - p[0]) / la;
    const n2x = -(n[1] - q[1]) / lb;
    const n2y = (n[0] - q[0]) / lb;
    const mx = n1x + n2x;
    const my = n1y + n2y;
    const m2 = mx * mx + my * my;
    if (m2 < 1e-12) return q; // the outline doubles back on itself here
    const f = Math.min((2 * d) / m2, 4 * d); // miter length d / cos(angle / 2), capped
    return [q[0] + mx * f, q[1] + my * f] as P2;
  });
}

/** A footprint in mm with the solid left of every edge: outer anticlockwise, holes clockwise. */
interface Footprint {
  outer: P2[];
  holes: P2[][];
}

/**
 * A building outline as valid footprints in mm: scaled and cleaned; repaired if it
 * crosses itself; oriented (checked, not trusted); then moved slightly into the solid.
 */
function footprints(poly: Polygon, s: number, inset: number): Footprint[] {
  const scale = (ring: Polygon['outer']) => cleanRing(ring.map(([e, nn]) => [e * s, nn * s] as P2));
  const outer = scale(poly.outer);
  if (outer.length < 3) return [];
  const holes = poly.holes.map(scale).filter((h) => h.length >= 3);
  const raw = { outer, holes };
  const valid = validFootprint(raw) ? [orient(raw)] : repair(raw);
  return valid.map((fp) => insetFootprint(fp, inset)).filter((fp): fp is Footprint => !!fp);
}

function orient(fp: Footprint): Footprint {
  const outer = signedArea(fp.outer) > 0 ? fp.outer : fp.outer.slice().reverse();
  return { outer, holes: fp.holes.map((h) => (signedArea(h) < 0 ? h : h.slice().reverse())) };
}

function insetFootprint(fp: Footprint, d: number): Footprint | null {
  const shrink = (r: P2[], sign: number): P2[] | null => {
    const out = cleanRing(insetRing(r, d));
    // too small to survive the inset (it turned inside out): drop it
    return out.length >= 3 && Math.sign(signedArea(out)) === sign ? out : null;
  };
  const outer = shrink(fp.outer, 1);
  if (!outer) return null;
  return { outer, holes: fp.holes.map((h) => shrink(h, -1)).filter((h): h is P2[] => !!h) };
}

/** Roof triangles if the footprint is valid (simple rings, fully triangulated), else null. */
function triangulate(fp: Footprint, attempt = 0): { fp: Footprint; flat: number[]; tris: number[] } | null {
  const rings = [fp.outer, ...fp.holes];
  if (!validFootprint(fp)) return null;
  const flat: number[] = [];
  const holeIdx: number[] = [];
  for (const ring of rings) {
    if (flat.length) holeIdx.push(flat.length / 2);
    for (const [x, y] of ring) flat.push(x, y);
  }
  const holes = holeIdx.length ? holeIdx : undefined;
  const tris = earcut(flat, holes, 2);
  // earcut gives up quietly on broken input: check that the triangles cover the area
  if (!tris.length || deviation(flat, holes ?? null, 2, tris) > 1e-6) return null;
  // Joining a courtyard to the outer ring can line points up, and earcut then skips
  // them; walls keeping a skipped point would leave a hairline gap. Retry without them.
  const used = new Uint8Array(flat.length / 2);
  for (const i of tris) used[i] = 1;
  if (used.every((u) => u === 1)) return roofFitsWalls(rings, tris) ? { fp, flat, tris } : null;
  if (attempt >= 3) return null;
  let k = 0;
  const keep = (r: P2[]) => r.filter(() => used[k++] === 1);
  const outer = keep(fp.outer);
  const next = { outer, holes: fp.holes.map(keep).filter((h) => h.length >= 3) };
  return outer.length >= 3 ? triangulate(next, attempt + 1) : null;
}

const orient2 = (a: P2, b: P2, c: P2) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));

/** Segments a–b and c–d cross, touch, or overlap on one line. */
function segmentsMeet(a: P2, b: P2, c: P2, d: P2): boolean {
  if (Math.max(c[0], d[0]) < Math.min(a[0], b[0]) || Math.min(c[0], d[0]) > Math.max(a[0], b[0])) return false;
  if (Math.max(c[1], d[1]) < Math.min(a[1], b[1]) || Math.min(c[1], d[1]) > Math.max(a[1], b[1])) return false;
  const o1 = orient2(a, b, c);
  const o2 = orient2(a, b, d);
  const o3 = orient2(c, d, a);
  const o4 = orient2(c, d, b);
  if (o1 !== o2 && o3 !== o4) return true; // crossing, or touching at an end
  return o1 === 0 && o2 === 0; // on one line, with overlapping bounding boxes
}

/**
 * The roof's boundary is exactly the walls' top edges: every ring edge belongs to one
 * triangle, every other triangle edge to two. (On degenerate input earcut can return
 * overlapping triangles whose total area still looks right.)
 */
function roofFitsWalls(rings: P2[][], tris: number[]): boolean {
  const count = new Map<number, number>();
  const n = rings.reduce((a, r) => a + r.length, 0);
  const key = (a: number, b: number) => (a < b ? a * n + b : b * n + a);
  for (let k = 0; k < tris.length; k += 3) {
    for (const [a, b] of [[tris[k], tris[k + 1]], [tris[k + 1], tris[k + 2]], [tris[k + 2], tris[k]]]) {
      const e = key(a, b);
      count.set(e, (count.get(e) ?? 0) + 1);
    }
  }
  let ringEdges = 0;
  let k0 = 0;
  for (const r of rings) {
    for (let i = 0; i < r.length; i++) {
      if (count.get(key(k0 + i, k0 + ((i + 1) % r.length))) !== 1) return false;
      ringEdges++;
    }
    k0 += r.length;
  }
  let single = 0;
  for (const c of count.values()) {
    if (c === 1) single++;
    else if (c !== 2) return false;
  }
  return single === ringEdges;
}

/** No two non-neighbouring edges of the ring touch or cross. */
export function isSimple(r: P2[]): boolean {
  const m = r.length;
  for (let i = 0; i < m; i++) {
    for (let j = i + 2; j < m; j++) {
      if (i === 0 && j === m - 1) continue; // the edge closing the ring meets the first edge
      if (segmentsMeet(r[i], r[(i + 1) % m], r[j], r[(j + 1) % m])) return false;
    }
  }
  return true;
}

/** Simple rings that keep apart from each other (a courtyard must not touch the outer wall). */
export function validFootprint(fp: { outer: P2[]; holes: P2[][] }): boolean {
  const rings = [fp.outer, ...fp.holes];
  if (!rings.every(isSimple)) return false;
  const box = rings.map((r) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of r) {
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
    return [x0, y0, x1, y1];
  });
  for (let a = 0; a < rings.length; a++) {
    for (let b = a + 1; b < rings.length; b++) {
      const [ax0, ay0, ax1, ay1] = box[a];
      const [bx0, by0, bx1, by1] = box[b];
      if (bx0 > ax1 || bx1 < ax0 || by0 > ay1 || by1 < ay0) continue;
      const ra = rings[a];
      const rb = rings[b];
      for (let i = 0; i < ra.length; i++)
        for (let j = 0; j < rb.length; j++)
          if (segmentsMeet(ra[i], ra[(i + 1) % ra.length], rb[j], rb[(j + 1) % rb.length])) return false;
    }
  }
  return true;
}

/** Make a self-intersecting footprint valid: its union with itself, as simple polygons. */
function repair(fp: Footprint): Footprint[] {
  try {
    const out = polygonClipping.union([[...fp.outer, fp.outer[0]], ...fp.holes.map((h) => [...h, h[0]])]);
    return out
      .map(([outer, ...holes]) => {
        const o = cleanRing(outer.slice(0, -1) as P2[]);
        if (signedArea(o) < 0) o.reverse();
        const hs = holes.map((h) => cleanRing(h.slice(0, -1) as P2[])).filter((h) => h.length >= 3);
        for (const h of hs) if (signedArea(h) > 0) h.reverse();
        return { outer: o, holes: hs };
      })
      .filter((f) => f.outer.length >= 3);
  } catch {
    return [];
  }
}

/**
 * A closed solid from an outline already in millimetres (the raised title and its ledge), built
 * like the buildings: cleaned, repaired if needed, checked, and counted in `skipped` if hopeless.
 */
export function addSolid(t: Triangles, poly: Polygon, topZ: number, bottomZ: number, inset = PRINT_SHELL_GAP_MM): void {
  addPrism(t, poly, topZ, bottomZ, 1, inset);
}

/**
 * A closed prism: walls, roof and floor. `inset` (mm) keeps it from touching its neighbours.
 * With `roof` (in mm, like the footprint) the top is that pitched roof, its ridge at `topZ`.
 */
function addPrism(t: Triangles, poly: Polygon, topZ: number, bottomZ: number, s: number, inset: number, roof?: RoofFrame): void {
  if (topZ <= bottomZ) return;
  // a roof needs walls under it: one taller than its building stays flat
  const pitched = roof && topZ - roof.rise > Math.max(bottomZ, 0) ? roof : undefined;
  const emit = (fp: Footprint, flat: number[], tris: number[]) =>
    pitched ? emitRoofedPrism(t, fp, flat, tris, topZ - pitched.rise, bottomZ, pitched) : emitPrism(t, fp, flat, tris, topZ, bottomZ);
  for (const fp of footprints(poly, s, inset)) {
    const done = triangulate(fp);
    if (done) {
      emit(done.fp, done.flat, done.tris);
      continue;
    }
    // the inset closed a narrow notch, or earcut gave up: repair once more, else leave it out
    let emitted = false;
    for (const fixed of repair(fp)) {
      const ok = triangulate(fixed);
      if (!ok) continue;
      emit(ok.fp, ok.flat, ok.tris);
      emitted = true;
    }
    if (!emitted) t.skipped++;
  }
}

function emitPrism(t: Triangles, fp: Footprint, flat: number[], tris: number[], topZ: number, bottomZ: number): void {
  const at = (k: number, z: number): V => [flat[k * 2], flat[k * 2 + 1], z];
  let k0 = 0;
  for (const ring of [fp.outer, ...fp.holes]) {
    const m = ring.length;
    for (let k = 0; k < m; k++) {
      const a = k0 + k;
      const b = k0 + ((k + 1) % m);
      const de = flat[b * 2] - flat[a * 2];
      const dn = flat[b * 2 + 1] - flat[a * 2 + 1];
      // solid on the left of the edge → outward normal on the right
      const out: V = [dn, -de, 0];
      t.add(at(a, bottomZ), at(b, bottomZ), at(b, topZ), out);
      t.add(at(a, bottomZ), at(b, topZ), at(a, topZ), out);
    }
    k0 += m;
  }
  for (let k = 0; k < tris.length; k += 3) {
    const [p, q, r] = [tris[k], tris[k + 1], tris[k + 2]];
    t.add(at(p, topZ), at(q, topZ), at(r, topZ), UP);
    t.add(at(p, bottomZ), at(q, bottomZ), at(r, bottomZ), DOWN);
  }
}

/** Roof points nearer than this (mm) to a ridge or hip count as on it: a tenth of a micrometre. */
const ROOF_SNAP_MM = 1e-4;

/**
 * A closed prism under a pitched roof: the floor as for a flat one, the roof's triangles lifted to
 * their heights, and each wall a fan up to the points along its top (the eaves, or a gable's
 * slopes). Roof and walls use the very same points, so the shell is closed without welding.
 */
function emitRoofedPrism(t: Triangles, fp: Footprint, flat: number[], tris: number[], eavesZ: number, bottomZ: number, roof: RoofFrame): void {
  const rings = [fp.outer, ...fp.holes];
  const mesh = roofMesh(rings, tris, roof, ROOF_SNAP_MM);
  const foot = (k: number): V => [flat[k * 2], flat[k * 2 + 1], bottomZ];
  const top = (k: number): V => [mesh.xy[k * 2], mesh.xy[k * 2 + 1], eavesZ + mesh.rise[k]];
  let k0 = 0;
  rings.forEach((ring, r) => {
    const m = ring.length;
    for (let k = 0; k < m; k++) {
      // seen from outside the wall runs left to right: floor first, then its top from right to left
      const along = mesh.tops[r][k];
      const a = foot(k0 + k);
      let prev = foot(k0 + ((k + 1) % m));
      for (let c = along.length - 1; c >= 0; c--) {
        const next = top(along[c]);
        t.pushSolid(a, prev, next);
        prev = next;
      }
    }
    k0 += m;
  });
  for (let k = 0; k < mesh.tris.length; k += 3) t.pushSolid(top(mesh.tris[k]), top(mesh.tris[k + 1]), top(mesh.tris[k + 2]));
  // the floor faces down, and stays unpainted like every underside
  for (let k = 0; k < mesh.base.length; k += 3) t.pushSolid(foot(mesh.base[k]), foot(mesh.base[k + 2]), foot(mesh.base[k + 1]), PAINT.ground);
}

export const STL_CREDIT = ' | (c) OpenStreetMap contributors';

/** Binary STL: 80-byte header, triangle count, then normal + 3 vertices + 2 spare bytes per triangle. */
export function toBinaryStl(t: Triangles, header: string): ArrayBuffer {
  const buf = new ArrayBuffer(84 + 50 * t.count);
  const dv = new DataView(buf);
  // ASCII only, and never starting with "solid" (that marks text STL to some readers).
  // The map data credit (ODbL) goes last and is never cut off.
  const text = `Your Place: ${header}`.replace(/[^\x20-\x7e]/g, '?').slice(0, 80 - STL_CREDIT.length) + STL_CREDIT;
  for (let i = 0; i < text.length; i++) dv.setUint8(i, text.charCodeAt(i));
  dv.setUint32(80, t.count, true);
  const d = t.data;
  let o = 84;
  for (let k = 0; k < t.count; k++) {
    const p = k * 9;
    const ux = d[p + 3] - d[p];
    const uy = d[p + 4] - d[p + 1];
    const uz = d[p + 5] - d[p + 2];
    const vx = d[p + 6] - d[p];
    const vy = d[p + 7] - d[p + 1];
    const vz = d[p + 8] - d[p + 2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    dv.setFloat32(o, nx, true);
    dv.setFloat32(o + 4, ny, true);
    dv.setFloat32(o + 8, nz, true);
    for (let q = 0; q < 9; q++) dv.setFloat32(o + 12 + q * 4, d[p + q], true);
    dv.setUint16(o + 48, 0, true);
    o += 50;
  }
  return buf;
}

/** "1:13,300" for a print of `sideMm` covering `sizeM`. */
export function printScale(sizeM: number, sideMm: number): string {
  const ratio = (sizeM * 1000) / sideMm;
  return `1:${new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3 }).format(ratio)}`;
}
