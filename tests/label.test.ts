import { describe, expect, it } from 'vitest';
import fontData from '../src/export/glyphs/inter-bold.json';
import { addFrame, addLabel, FRAME_INTO_MM, FRAME_RISE_MM, frameWidth, ledgeTop, LEDGE_MM, LETTER_RAISE_MM, textPolygons, type GlyphFont } from '../src/export/label';
import { PAINT } from '../src/export/paint';
import { addSolid, buildPrint, PRINT_BASE_MAX_MM, PRINT_BASE_MIN_MM, Triangles } from '../src/export/stl';
import type { HeightGrid } from '../src/geo/terrain';

const font = fontData as unknown as GlyphFont;

/** Every directed edge used exactly once, and its reverse too: each shell is closed. */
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

function bounds(t: Triangles) {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < t.count * 9; i += 3) {
    for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], t.data[i + a]);
      hi[a] = Math.max(hi[a], t.data[i + a]);
    }
  }
  return { lo, hi };
}

const flat = (sizeM: number): HeightGrid => ({ n: 5, sizeM, elev: new Float32Array(25).fill(100), min: 100, max: 100, zoom: 15 });

describe('raised title on the 3D print', () => {
  it('builds every character as closed solids, at the smallest size we print', () => {
    const chars = Object.keys(font.glyphs).filter((c) => c.trim());
    const t = new Triangles();
    chars.forEach((ch, i) => {
      const { polys } = textPolygons(font, ch, 2.4); // the second line on a 10 cm print
      for (const p of polys) {
        const move = (r: [number, number][]) => r.map(([x, y]) => [x + (i % 40) * 5, y + Math.floor(i / 40) * 5] as [number, number]);
        addSolid(t, { outer: move(p.outer), holes: p.holes.map(move) }, 1, 0);
      }
    });
    expect(chars.length).toBeGreaterThan(300);
    expect(t.skipped).toBe(0);
    expect(closedShells(t)).toBe(true);
  });

  it('adds a ledge with one or two lines in front of the model', () => {
    const t = buildPrint(flat(2000), [], { sideMm: 150, baseMm: 3, exaggeration: 1 });
    const r = addLabel(t, font, ['Where we met', 'June 2019 · Ölfjörður'], 150, 3);
    expect(r).not.toBeNull();
    expect(r!.missing).toEqual([]);
    expect(r!.capMm[0]).toBeCloseTo(6, 6);
    expect(t.skipped).toBe(0);
    expect(closedShells(t)).toBe(true);
    const { lo, hi } = bounds(t);
    expect(lo[1]).toBeCloseTo(-75 - r!.depthMm, 3); // the ledge reaches out in front (south)
    expect(hi[1]).toBeCloseTo(75, 3); // nothing sticks out behind
    expect(lo[2]).toBeCloseTo(-3, 3); // still standing on the base
    expect(hi[2]).toBeCloseTo(-3 + LEDGE_MM + LETTER_RAISE_MM, 3);
  });

  it('shrinks a long line to the width and reports characters it cannot print', () => {
    const t = new Triangles();
    const r = addLabel(t, font, ['The street I grew up on, a long time ago, in a town far away → 1987'], 100, 3)!;
    expect(r.missing).toEqual(['→']);
    expect(r.capMm[0]).toBeLessThan(4);
    const { lo, hi } = bounds(t);
    expect(hi[0] - lo[0]).toBeLessThanOrEqual(100);
    expect(addLabel(new Triangles(), font, ['  ', ''], 100, 3)).toBeNull();
  });
});

describe('the base, as thick as chosen', () => {
  it('puts the floor that far under the lowest ground, and nothing else moves', () => {
    const usual = buildPrint(flat(2000), [], { sideMm: 100, baseMm: 3, exaggeration: 1 });
    for (const baseMm of [PRINT_BASE_MIN_MM, 5, PRINT_BASE_MAX_MM]) {
      const t = buildPrint(flat(2000), [], { sideMm: 100, baseMm, exaggeration: 1 });
      expect(closedShells(t)).toBe(true);
      const { lo, hi } = bounds(t);
      expect(lo[2]).toBeCloseTo(-baseMm, 6);
      expect(hi[2]).toBe(0);
      expect(t.count).toBe(usual.count);
    }
  });

  it('keeps the ledge at least a millimetre under the lowest ground, so on a thin base it is thinner', () => {
    expect(ledgeTop(3)).toBe(-3 + LEDGE_MM); // as it always was
    expect(ledgeTop(10)).toBe(-10 + LEDGE_MM);
    expect(ledgeTop(2)).toBe(-1);
    for (const baseMm of [2, 3, 10]) {
      const t = buildPrint(flat(2000), [], { sideMm: 100, baseMm, exaggeration: 1 });
      const r = addLabel(t, font, ['Where we met'], 100, baseMm)!;
      expect(closedShells(t)).toBe(true);
      const { lo, hi } = bounds(t);
      expect(lo[2]).toBeCloseTo(-baseMm, 6);
      // the letters end under the ground on the usual base, level with it on a thin one, never above
      expect(hi[2]).toBe(0);
      expect(ledgeTop(baseMm) + LETTER_RAISE_MM).toBeLessThanOrEqual(0);
      expect(ledgeTop(baseMm) - -baseMm).toBeGreaterThanOrEqual(1);
      expect(lo[1]).toBeCloseTo(-50 - r.depthMm, 3);
    }
  });
});

describe('a frame around the 3D print', () => {
  const hillside = (): HeightGrid => {
    const n = 9;
    const elev = new Float32Array(n * n);
    // rising 40 m to the north: 4 mm on a 10 cm print of 1 km
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) elev[j * n + i] = 100 + (40 * j) / (n - 1);
    return { n, sizeM: 1000, elev, min: 100, max: 140, zoom: 15 };
  };

  it('is one closed rim around the block, a little higher than the lowest ground', () => {
    for (const side of [100, 150, 200]) {
      const t = new Triangles();
      const w = addFrame(t, side, 3);
      expect(w).toBe(frameWidth(side));
      expect(t.skipped).toBe(0);
      expect(closedShells(t)).toBe(true);
      const { lo, hi } = bounds(t);
      expect(lo[0]).toBeCloseTo(-side / 2 - w, 4);
      expect(hi[0]).toBeCloseTo(side / 2 + w, 4);
      expect(lo[1]).toBeCloseTo(-side / 2 - w, 4);
      expect(hi[1]).toBeCloseTo(side / 2 + w, 4);
      expect(hi[2]).toBeCloseTo(FRAME_RISE_MM, 6);
      expect(lo[2]).toBeCloseTo(-3, 1);
      // it is the ground's part, all of it, and has a hole where the map is
      expect(new Set(t.paint.subarray(0, t.count))).toEqual(new Set([PAINT.ground]));
      let inner = Infinity;
      for (let i = 0; i < t.count * 9; i += 3) inner = Math.min(inner, Math.max(Math.abs(t.data[i]), Math.abs(t.data[i + 1])));
      expect(inner).toBeCloseTo(side / 2 - FRAME_INTO_MM, 4);
    }
    expect([frameWidth(100), frameWidth(150), frameWidth(200)]).toEqual([3, 4.5, 6]);
  });

  it('joins the block: the two overlap by a nozzle’s width and share no face', () => {
    const t = buildPrint(hillside(), [], { sideMm: 100, baseMm: 3, exaggeration: 1 });
    const block = t.count;
    addFrame(t, 100, 3);
    expect(closedShells(t)).toBe(true);
    // no point of the frame is a point of the block
    const key = (i: number) => `${t.data[i]},${t.data[i + 1]},${t.data[i + 2]}`;
    const points = new Set<string>();
    for (let i = 0; i < block * 9; i += 3) points.add(key(i));
    for (let i = block * 9; i < t.count * 9; i += 3) expect(points.has(key(i))).toBe(false);
    // the ground is 4 mm high at the back: it stands above the frame there, and the frame above it in front
    const { hi } = bounds(t);
    expect(hi[2]).toBeCloseTo(4, 4);
    expect(FRAME_RISE_MM).toBeLessThan(4);
  });

  it('carries the title on its front side, which is as deep as the lines need', () => {
    const t = buildPrint(hillside(), [], { sideMm: 150, baseMm: 3, exaggeration: 1 });
    const r = addLabel(t, font, ['Where we met', 'June 2019'], 150, 3, true)!;
    const w = addFrame(t, 150, 3, r.depthMm);
    expect(t.skipped).toBe(0);
    expect(closedShells(t)).toBe(true);
    expect(r.depthMm).toBeGreaterThan(w);
    const { lo, hi } = bounds(t);
    expect(lo[1]).toBeCloseTo(-75 - r.depthMm, 3);
    expect(hi[1]).toBeCloseTo(75 + w, 3);
    expect(hi[0] - lo[0]).toBeCloseTo(150 + 2 * w, 3);
    // the letters stand on the frame, in the buildings' colour, and reach a little into it
    let top = -Infinity;
    let bottom = Infinity;
    for (let k = 0; k < t.count; k++) {
      if (t.paint[k] !== PAINT.buildings) continue;
      for (const q of [2, 5, 8]) {
        top = Math.max(top, t.data[k * 9 + q]);
        bottom = Math.min(bottom, t.data[k * 9 + q]);
      }
    }
    expect(top).toBeCloseTo(FRAME_RISE_MM + LETTER_RAISE_MM, 5);
    expect(bottom).toBeLessThan(FRAME_RISE_MM);
    // a short title needs less than the frame's width: the front stays as wide as the other sides
    const short = new Triangles();
    const one = addLabel(short, font, ['A'], 100, 3, true)!;
    const front = Math.max(one.depthMm, frameWidth(100));
    addFrame(short, 100, 3, one.depthMm);
    expect(bounds(short).lo[1]).toBeCloseTo(-50 - front, 3);
  });

  it('stands on any base', () => {
    for (const baseMm of [2, 10]) {
      const t = buildPrint(hillside(), [], { sideMm: 100, baseMm, exaggeration: 1 });
      addFrame(t, 100, baseMm);
      expect(closedShells(t)).toBe(true);
      expect(bounds(t).lo[2]).toBeCloseTo(-baseMm, 6);
    }
  });
});
