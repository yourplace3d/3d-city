import { describe, expect, it } from 'vitest';
import { drawStreetMap, MAP_COLOURS, MAP_PALETTES, ROAD_ORDER, roadWeights, type MapSheet } from '../src/export/streetMap';
import type { LineFeature, LineKind } from '../src/geo/osm';
import type { Polygon } from '../src/geo/polygon';
import { mapPosterMeta, posterCaps } from '../src/ui/poster';

/** A canvas context that only writes down what was drawn, in order. */
function recorder() {
  const log: Array<{ op: 'fill' | 'stroke' | 'fillRect' | 'clip' | 'arc'; style: string; width: number; points: number }> = [];
  let points = 0;
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: '',
    lineCap: '',
    save() {},
    restore() {},
    translate() {},
    scale() {},
    beginPath() {
      points = 0;
    },
    rect() {
      points += 4;
    },
    moveTo() {
      points++;
    },
    lineTo() {
      points++;
    },
    closePath() {},
    arc() {
      log.push({ op: 'arc', style: '', width: 0, points: 0 });
    },
    clip() {
      log.push({ op: 'clip', style: '', width: 0, points });
    },
    fillRect() {
      log.push({ op: 'fillRect', style: ctx.fillStyle, width: 0, points: 4 });
    },
    fill() {
      log.push({ op: 'fill', style: ctx.fillStyle, width: 0, points });
    },
    stroke() {
      log.push({ op: 'stroke', style: ctx.strokeStyle, width: ctx.lineWidth, points });
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, log };
}

const square = (cx: number, cy: number, half: number): Polygon => ({
  outer: [
    [cx - half, cy - half],
    [cx + half, cy - half],
    [cx + half, cy + half],
    [cx - half, cy + half],
  ],
  holes: [],
});

const line = (kind: LineKind, n: number, widthM = 6): LineFeature => ({ kind, widthM, bridge: false, pts: [[-2000, n], [2000, n]] });

function sheet(sizeM: number, over: Partial<MapSheet> = {}): MapSheet {
  const kinds: LineKind[] = ['motorway', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'path', 'rail', 'river', 'stream'];
  return {
    sizeM,
    features: {
      areas: [
        { kind: 'water', polys: [square(-50, -50, 20)] },
        { kind: 'green', polys: [square(60, 60, 20)] },
        { kind: 'forest', polys: [square(60, -60, 20)] },
        { kind: 'farmland', polys: [square(0, 0, 10)] },
      ],
      lines: kinds.map((k, i) => line(k, i * 10, k === 'river' ? 40 : k === 'stream' ? 1.5 : 6)),
      coastlines: [],
    },
    sea: null,
    buildings: [square(0, 100, 6), square(20, 100, 6)],
    marked: [],
    pin: null,
    layers: { roads: true, water: true, green: true },
    ...over,
  };
}

const warm = MAP_COLOURS.warm;

describe('street map: the weight of its lines', () => {
  it('makes every class of road heavier than the one below it', () => {
    for (const size of [300, 1000, 2000, 4000]) {
      const w = roadWeights(size);
      const drawn = ROAD_ORDER.filter((k) => w[k] > 0);
      for (let i = 1; i < drawn.length; i++) expect(w[drawn[i]]).toBeGreaterThan(w[drawn[i - 1]] * 1.2);
    }
  });

  it('leaves the smallest ways out of large areas', () => {
    expect(roadWeights(4000).path).toBe(0);
    expect(roadWeights(4000).service).toBe(0);
    expect(roadWeights(2000).service).toBeGreaterThan(0);
    expect(roadWeights(2000).path).toBe(0);
    expect(roadWeights(1000).path).toBeGreaterThan(0);
    expect(roadWeights(4000).minor).toBeGreaterThan(0);
  });

  it('draws bolder lines on a smaller area, but not as wide as the roads grow', () => {
    const big = roadWeights(4000);
    const small = roadWeights(500);
    for (const k of ['motorway', 'primary', 'minor'] as const) {
      // on paper: bolder
      expect(small[k]).toBeGreaterThan(big[k] * 2);
      // on the ground: 8 times the scale, well under 8 times the line
      expect(small[k]).toBeLessThan(big[k] * 3);
    }
  });

  it('has every colour a palette needs, as #rrggbb', () => {
    for (const p of MAP_PALETTES) {
      const c = MAP_COLOURS[p];
      const all = [c.paper, c.water, c.green, c.forest, c.building, c.rail, c.accent, c.title, c.text, c.faint, ...ROAD_ORDER.map((k) => c.roads[k])];
      for (const colour of all) expect(colour).toMatch(/^#[0-9a-f]{6}$/);
      // the sea mask is tinted from the water colour, and the water must not be the paper
      expect(c.water).not.toBe(c.paper);
    }
  });
});

describe('street map: what is drawn, and in which order', () => {
  it('keeps the map inside its square and paints the paper first', () => {
    const { ctx, log } = recorder();
    drawStreetMap(ctx, 100, 50, 800, sheet(1000), warm);
    expect(log[0]).toMatchObject({ op: 'clip', points: 4 });
    expect(log[1]).toMatchObject({ op: 'fillRect', style: warm.paper });
  });

  it('lays main roads over side streets, rails under both, buildings under all of them', () => {
    const { ctx, log } = recorder();
    drawStreetMap(ctx, 0, 0, 1000, sheet(1000), warm);
    const at = (style: string, op = 'stroke') => log.findIndex((l) => l.op === op && l.style === style);
    const roads = ROAD_ORDER.map((k) => at(warm.roads[k]));
    expect(roads.every((i) => i >= 0)).toBe(true);
    expect([...roads].sort((a, b) => a - b)).toEqual(roads);
    expect(at(warm.rail)).toBeLessThan(roads[0]);
    expect(at(warm.building, 'fill')).toBeLessThan(at(warm.rail));
    // parks, then water, then buildings
    expect(at(warm.green, 'fill')).toBeLessThan(at(warm.water, 'fill'));
    expect(at(warm.water, 'fill')).toBeLessThan(at(warm.building, 'fill'));
    // and the widths follow the classes
    const widths = ROAD_ORDER.map((k) => log[at(warm.roads[k])].width);
    for (let i = 1; i < widths.length; i++) expect(widths[i]).toBeGreaterThan(widths[i - 1]);
  });

  it('draws all buildings in one go, and farmland not at all', () => {
    const { ctx, log } = recorder();
    drawStreetMap(ctx, 0, 0, 1000, sheet(1000), warm);
    const buildings = log.filter((l) => l.op === 'fill' && l.style === warm.building);
    expect(buildings).toHaveLength(1);
    expect(buildings[0].points).toBe(8);
    // paper, water, two greens, buildings: nothing else is filled
    expect(new Set(log.filter((l) => l.op === 'fill').map((l) => l.style))).toEqual(new Set([warm.water, warm.green, warm.forest, warm.building]));
  });

  it('gives a river its real width, and a stream a line that can be seen', () => {
    const { ctx, log } = recorder();
    drawStreetMap(ctx, 0, 0, 1000, sheet(4000), warm);
    const water = log.filter((l) => l.op === 'stroke' && l.style === warm.water).map((l) => l.width);
    // the stream first, a ditch of 1.5 m drawn as 2.2 m (half a thousandth of 4 km); then the river, 40 m wide
    expect(water).toHaveLength(2);
    expect(water[1]).toBe(40);
    expect(water[0]).toBeCloseTo(2.2, 5);
  });

  it('leaves alleys and footpaths out of a 4 km map', () => {
    const { ctx, log } = recorder();
    drawStreetMap(ctx, 0, 0, 1000, sheet(4000), warm);
    const strokes = log.filter((l) => l.op === 'stroke').map((l) => l.style);
    expect(strokes).not.toContain(warm.roads.path);
    expect(strokes).not.toContain(warm.roads.service);
    expect(strokes).toContain(warm.roads.minor);
  });

  it('follows the map layers: no roads, no water, no green when switched off', () => {
    const { ctx, log } = recorder();
    drawStreetMap(ctx, 0, 0, 1000, sheet(1000, { layers: { roads: false, water: false, green: false } }), warm);
    const styles = new Set(log.filter((l) => l.op === 'fill' || l.op === 'stroke').map((l) => l.style));
    expect(styles).toEqual(new Set([warm.building]));
  });

  it('marks the pinned building on top of the roads; a small one gets a dot as well', () => {
    const house = square(0, 100, 6);
    // 12 m of 4 km on 1000 px: 3 px, too small to find
    const far = recorder();
    drawStreetMap(far.ctx, 0, 0, 1000, sheet(4000, { marked: [house], pin: [0, 100] }), warm);
    const mark = far.log.findIndex((l) => l.op === 'fill' && l.style === warm.accent);
    const lastRoad = far.log.map((l) => l.op === 'stroke').lastIndexOf(true);
    expect(mark).toBeGreaterThan(lastRoad);
    expect(far.log.filter((l) => l.op === 'arc')).toHaveLength(2);
    // 12 m of 300 m: 40 px, the building itself is the mark
    const near = recorder();
    drawStreetMap(near.ctx, 0, 0, 1000, sheet(300, { marked: [house], pin: [0, 100] }), warm);
    expect(near.log.some((l) => l.op === 'fill' && l.style === warm.accent && l.points === 4)).toBe(true);
    expect(near.log.filter((l) => l.op === 'arc')).toHaveLength(0);
  });

  it('shows a pin on open ground as a dot, and none without a pin', () => {
    const pinned = recorder();
    drawStreetMap(pinned.ctx, 0, 0, 1000, sheet(1000, { pin: [50, 50] }), warm);
    expect(pinned.log.filter((l) => l.op === 'arc')).toHaveLength(2);
    const plain = recorder();
    drawStreetMap(plain.ctx, 0, 0, 1000, sheet(1000), warm);
    expect(plain.log.filter((l) => l.op === 'arc')).toHaveLength(0);
    expect(plain.log.some((l) => l.style === warm.accent)).toBe(false);
  });

  it('draws a place without map data as plain paper', () => {
    const { ctx, log } = recorder();
    drawStreetMap(ctx, 0, 0, 1000, sheet(1000, { features: null, buildings: [] }), warm);
    expect(log.map((l) => l.op)).toEqual(['clip', 'fillRect']);
  });
});

describe('street map poster: its text', () => {
  it('sets the title in wide capitals', () => {
    expect(posterCaps('Mitte')).toEqual({ text: 'MITTE', spacing: 0.2 });
    expect(posterCaps('  Where we   first met ')).toEqual({ text: 'WHERE WE FIRST MET', spacing: 0.2 });
    expect(posterCaps('Königstraße').text).toBe('KÖNIGSTRASSE');
    // no capitals to switch to, but letters that stand alone
    expect(posterCaps('東京')).toEqual({ text: '東京', spacing: 0.2 });
  });

  it('leaves scripts that join their letters or run right to left as written', () => {
    for (const title of ['القاهرة', 'תל אביב', 'दिल्ली', 'กรุงเทพ']) expect(posterCaps(title)).toEqual({ text: title, spacing: 0 });
  });

  it('names the coordinates and the area in the small line, not the terrain', () => {
    const meta = mapPosterMeta({ lat: 41.8781, lon: -87.6298 }, 2000);
    expect(meta).toMatch(/41\.8781.*N/);
    expect(meta).toMatch(/87\.6298.*W/);
    expect(meta).toMatch(/2\s*×\s*2\s*km/);
    expect(meta).not.toMatch(/terrain|×1/i);
  });
});
