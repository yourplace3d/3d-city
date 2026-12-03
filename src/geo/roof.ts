/**
 * Pitched roofs, as a height above the eaves at every point of a footprint.
 *
 * The roof belongs to the footprint's smallest bounding rectangle: a ridge along its long side
 * (gabled, hipped) or a point over its middle (pyramid). Whatever lies under it gets the part of
 * that roof above it, so one rule covers a house with a wing or a bay, and the piece of a building
 * that a print tile's edge cut off. No straight skeleton is needed. It suits outlines that are
 * roughly a rectangle, which most houses are; a courtyard block or a U would get one big roof
 * across its yard, so those stay flat (see `roofFrame`).
 *
 * The height is the lowest of a few sloping planes, so it only bends along straight lines (the
 * ridge, the hips). `roofMesh` cuts a footprint's triangles along those lines; after that every
 * triangle lies under one plane and can simply be lifted. Points on a cut are shared by the
 * triangles on both sides and by the wall below, so the roof closes exactly on its walls.
 */

import { signedArea, type Polygon, type Pt } from './polygon';

export type RoofShape = 'gabled' | 'hipped' | 'pyramidal';

/** What a building's roof can be set to; 'gabled-across' has its ridge along the short side. */
export const ROOF_CHOICES = ['flat', 'gabled', 'gabled-across', 'hipped', 'pyramidal'] as const;
export type RoofChoice = (typeof ROOF_CHOICES)[number];

export interface RoofFrame {
  shape: RoofShape;
  /** the middle of the bounding rectangle */
  cx: number;
  cy: number;
  /** unit vector along the ridge */
  ux: number;
  uy: number;
  /** half the rectangle's length along the ridge, and half its width across it */
  halfL: number;
  halfW: number;
  /** the ridge above the eaves */
  rise: number;
}

/** Rise over run of a roof nobody measured: about 31°, between a low hip and a steep gable. */
export const ROOF_PITCH = 0.6;
/** The walls keep at least this share of a building's height. */
const MIN_WALL_SHARE = 0.5;
/** Narrower than this (m), or lower, and a roof would only be noise. */
const MIN_HALF_WIDTH = 0.75;
const MIN_RISE = 0.3;
/** An outline has to fill this much of its rectangle: a house with a wing does, a U or a cross doesn't. */
const MIN_FILL = 0.6;

interface Rect {
  cx: number;
  cy: number;
  ux: number;
  uy: number;
  halfL: number;
  halfW: number;
}

/** Convex hull, anticlockwise (Andrew's monotone chain). */
function hull(points: Pt[]): Pt[] {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Pt[] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper: Pt[] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** The smallest rectangle around a ring, at any angle; its long side is the first axis. */
export function boundingRectangle(ring: Pt[]): Rect | null {
  const h = hull(ring);
  if (h.length < 3) return null;
  let best: (Rect & { area: number }) | null = null;
  for (let i = 0; i < h.length; i++) {
    const a = h[i];
    const b = h[(i + 1) % h.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-9) continue;
    const dx = (b[0] - a[0]) / len;
    const dy = (b[1] - a[1]) / len;
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    for (const [x, y] of h) {
      const u = x * dx + y * dy;
      const v = y * dx - x * dy;
      u0 = Math.min(u0, u);
      u1 = Math.max(u1, u);
      v0 = Math.min(v0, v);
      v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    // a clearly smaller one only, so a square keeps the first wall it tried
    if (best && area >= best.area * (1 - 1e-9)) continue;
    const um = (u0 + u1) / 2;
    const vm = (v0 + v1) / 2;
    const cx = um * dx - vm * dy;
    const cy = um * dy + vm * dx;
    const long = u1 - u0 >= v1 - v0;
    best = long
      ? { area, cx, cy, ux: dx, uy: dy, halfL: (u1 - u0) / 2, halfW: (v1 - v0) / 2 }
      : { area, cx, cy, ux: -dy, uy: dx, halfL: (v1 - v0) / 2, halfW: (u1 - u0) / 2 };
  }
  if (!best) return null;
  const { cx, cy, ux, uy, halfL, halfW } = best;
  return { cx, cy, ux, uy, halfL, halfW };
}

/**
 * The roof for a footprint, or null where it stays flat: a flat choice, a building too low for a
 * roof to show, or an outline one roof doesn't suit (too narrow, with a courtyard, or filling too
 * little of its rectangle). `room` is the building's height above its floor (m); the roof takes
 * at most half of it.
 */
export function roofFrame(poly: Polygon, choice: RoofChoice, room: number): RoofFrame | null {
  if (choice === 'flat' || poly.holes.length) return null;
  const r = boundingRectangle(poly.outer);
  if (!r || r.halfW < MIN_HALF_WIDTH) return null;
  if (Math.abs(signedArea(poly.outer)) < MIN_FILL * 4 * r.halfL * r.halfW) return null;
  let { ux, uy, halfL, halfW } = r;
  if (choice === 'gabled-across') {
    [ux, uy] = [-uy, ux];
    [halfL, halfW] = [halfW, halfL];
  }
  const shape: RoofShape = choice === 'gabled-across' ? 'gabled' : choice;
  const run = Math.min(halfL, halfW);
  const rise = Math.min((shape === 'gabled' ? halfW : run) * ROOF_PITCH, room * (1 - MIN_WALL_SHARE));
  if (!(rise >= MIN_RISE)) return null;
  return { shape, cx: r.cx, cy: r.cy, ux, uy, halfL, halfW, rise };
}

/** The same roof for a footprint moved by (-dx, -dy) and scaled by s (a print tile, in millimetres). */
export function moveRoof(f: RoofFrame, dx: number, dy: number, s = 1): RoofFrame {
  return { ...f, cx: (f.cx - dx) * s, cy: (f.cy - dy) * s, halfL: f.halfL * s, halfW: f.halfW * s, rise: f.rise * s };
}

/** Height of the roof above the eaves at a point: 0 at the eaves, `rise` at the ridge. */
export function roofRise(f: RoofFrame, x: number, y: number): number {
  const dx = x - f.cx;
  const dy = y - f.cy;
  const u = Math.abs(dx * f.ux + dy * f.uy);
  const v = Math.abs(dy * f.ux - dx * f.uy);
  let k: number;
  if (f.shape === 'gabled') k = 1 - v / f.halfW;
  else if (f.shape === 'hipped') k = Math.min(f.halfW - v, f.halfL - u) / Math.min(f.halfW, f.halfL);
  else k = Math.min(1 - v / f.halfW, 1 - u / f.halfL);
  return f.rise * Math.min(1, Math.max(0, k));
}

/** A line a·x + b·y + c = 0 with a² + b² = 1, so the left side is a signed distance. */
type Line = [a: number, b: number, c: number];

/** The straight lines the roof bends along (as whole lines: a cut where it doesn't bend is harmless). */
function creases(f: RoofFrame): Line[] {
  // alpha·u + beta·v + gamma = 0 in the roof's own axes, as a line in x and y
  const line = (alpha: number, beta: number, gamma: number): Line => {
    const len = Math.hypot(alpha, beta);
    const a = (alpha * f.ux - beta * f.uy) / len;
    const b = (alpha * f.uy + beta * f.ux) / len;
    return [a, b, gamma / len - a * f.cx - b * f.cy];
  };
  if (f.shape === 'gabled') return [line(0, 1, 0)];
  if (f.shape === 'pyramidal') return [line(1 / f.halfL, -1 / f.halfW, 0), line(1 / f.halfL, 1 / f.halfW, 0)];
  // hipped: the ridge along the longer axis, and a hip from each of its ends to the corners
  const alongU = f.halfL >= f.halfW;
  const u0 = Math.abs(f.halfL - f.halfW);
  const ridge = alongU ? line(0, 1, 0) : line(1, 0, 0);
  const hips = alongU
    ? [line(1, -1, -u0), line(1, 1, -u0), line(1, -1, u0), line(1, 1, u0)]
    : [line(-1, 1, -u0), line(1, 1, -u0), line(-1, 1, u0), line(1, 1, u0)];
  return u0 < 1e-9 ? [ridge, hips[0], hips[1]] : [ridge, ...hips];
}

export interface RoofMesh {
  /** x, y of every point: the outline's points first, ring by ring, then the points added on the cuts */
  xy: number[];
  /** height above the eaves at each point */
  rise: number[];
  /** the roof's triangles, anticlockwise seen from above */
  tris: number[];
  /** the footprint's own triangles, turned the same way (the floor under the roof) */
  base: number[];
  /** for each ring, for each of its edges: the points along the wall's top, from the edge's start to its end */
  tops: number[][][];
}

/** Edges are keyed by their two point numbers; meshes here stay far below this many points. */
const EDGE_BASE = 1 << 24;
const edgeKey = (i: number, j: number) => (i < j ? i * EDGE_BASE + j : j * EDGE_BASE + i);

/**
 * The roof over a triangulated footprint. `rings` are the outline's rings (the outer one, then
 * courtyards) and `tris` its triangles, numbering the rings' points in order, as earcut does.
 * Points closer than `eps` to a cut count as on it, so no hairline triangles appear.
 */
export function roofMesh(rings: Pt[][], tris: number[], frame: RoofFrame, eps = 1e-4): RoofMesh {
  const xy: number[] = [];
  for (const ring of rings) for (const [x, y] of ring) xy.push(x, y);
  const base = tris.slice();
  // Anticlockwise from above, whatever way the triangulator turns them. It turns all of them the
  // same way, so their sum decides: a sliver between three points in a row has no sign to trust.
  let sum = 0;
  for (let k = 0; k < base.length; k += 3) {
    const [a, b, c] = [base[k], base[k + 1], base[k + 2]];
    sum += (xy[b * 2] - xy[a * 2]) * (xy[c * 2 + 1] - xy[a * 2 + 1]) - (xy[b * 2 + 1] - xy[a * 2 + 1]) * (xy[c * 2] - xy[a * 2]);
  }
  if (sum < 0) for (let k = 0; k < base.length; k += 3) [base[k + 1], base[k + 2]] = [base[k + 2], base[k + 1]];
  let cur = base.slice();
  // where an edge was cut: the point between its ends (an edge is cut once, then it is two edges)
  const mid = new Map<number, number>();
  for (const [la, lb, lc] of creases(frame)) {
    const side = (i: number): number => {
      const d = la * xy[i * 2] + lb * xy[i * 2 + 1] + lc;
      return d > eps ? 1 : d < -eps ? -1 : 0;
    };
    const cut = (i: number, j: number): number => {
      const key = edgeKey(i, j);
      let m = mid.get(key);
      if (m === undefined) {
        // always from the lower-numbered end, so both triangles on the edge compute the same point
        const [p, q] = i < j ? [i, j] : [j, i];
        const dp = la * xy[p * 2] + lb * xy[p * 2 + 1] + lc;
        const dq = la * xy[q * 2] + lb * xy[q * 2 + 1] + lc;
        const t = dp / (dp - dq);
        m = xy.length / 2;
        xy.push(xy[p * 2] + (xy[q * 2] - xy[p * 2]) * t, xy[p * 2 + 1] + (xy[q * 2 + 1] - xy[p * 2 + 1]) * t);
        mid.set(key, m);
      }
      return m;
    };
    const next: number[] = [];
    for (let k = 0; k < cur.length; k += 3) {
      let [a, b, c] = [cur[k], cur[k + 1], cur[k + 2]];
      let [sa, sb, sc] = [side(a), side(b), side(c)];
      if (Math.min(sa, sb, sc) >= 0 || Math.max(sa, sb, sc) <= 0) {
        next.push(a, b, c);
        continue;
      }
      if (sa * sb * sc === 0) {
        // one corner on the cut, the other two on either side: turn it to the front, cut the far edge
        while (sa !== 0) [a, b, c, sa, sb, sc] = [b, c, a, sb, sc, sa];
        const m = cut(b, c);
        next.push(a, b, m, a, m, c);
        continue;
      }
      // one corner alone on its side: turn it to the front, cut the two edges that leave it
      while (sa === sb || sa === sc) [a, b, c, sa, sb, sc] = [b, c, a, sb, sc, sa];
      const p = cut(a, b);
      const q = cut(a, c);
      next.push(a, p, q, p, b, c, p, c, q);
    }
    cur = next;
  }
  const rise = new Array<number>(xy.length / 2);
  for (let i = 0; i < rise.length; i++) rise[i] = roofRise(frame, xy[i * 2], xy[i * 2 + 1]);
  const walk = (a: number, b: number, out: number[]): void => {
    const m = mid.get(edgeKey(a, b));
    if (m === undefined) out.push(b);
    else {
      walk(a, m, out);
      walk(m, b, out);
    }
  };
  let k0 = 0;
  const tops = rings.map((ring) => {
    const n = ring.length;
    const edges = ring.map((_, k) => {
      const out = [k0 + k];
      walk(k0 + k, k0 + ((k + 1) % n), out);
      return out;
    });
    k0 += n;
    return edges;
  });
  return { xy, rise, tris: cur, base, tops };
}
