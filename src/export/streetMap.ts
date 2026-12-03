/**
 * A flat street map of the square, for the map poster: the model's roads, water, parks and
 * buildings seen from straight above, in a handful of colours.
 *
 * What makes such a map readable at poster size is the hierarchy of its lines: main roads are
 * heavy and dark, side streets thin and pale, and the smallest ways are left out of large areas
 * altogether. Widths are a share of the map's side, so the poster looks the same at any
 * resolution, and they grow slower than the scale: a 300 m map has bolder lines than a 4 km one,
 * but stays a drawing of lines, not of road surfaces.
 */

import type { AreaFeature, FeatureSet, LineFeature, LineKind } from '../geo/osm';
import type { Polygon, Pt } from '../geo/polygon';
import type { SeaMask } from '../geo/sea';
import type { Layers } from '../state';

export const MAP_PALETTES = ['warm', 'ink', 'night'] as const;
export type MapPalette = (typeof MAP_PALETTES)[number];

export type RoadKind = 'motorway' | 'primary' | 'secondary' | 'tertiary' | 'minor' | 'service' | 'path';
/** from the lightest to the heaviest: drawn in this order, so main roads lie on top */
export const ROAD_ORDER: RoadKind[] = ['path', 'service', 'minor', 'tertiary', 'secondary', 'primary', 'motorway'];

export interface MapColours {
  paper: string;
  water: string;
  green: string;
  forest: string;
  building: string;
  roads: Record<RoadKind, string>;
  rail: string;
  /** the pinned building, the pin and the rule over the title */
  accent: string;
  title: string;
  text: string;
  faint: string;
}

export const MAP_COLOURS: Record<MapPalette, MapColours> = {
  // cream paper, rust roads; water is the one cool colour, so a lakefront or a river reads at once
  warm: {
    paper: '#f4ebdc',
    water: '#b3c8c8',
    green: '#e0e1c1',
    forest: '#d3d8b0',
    building: '#e8d9c2',
    roads: { motorway: '#6f2915', primary: '#83341b', secondary: '#994526', tertiary: '#ab5c3a', minor: '#c08262', service: '#d3a78c', path: '#dcb8a1' },
    rail: '#a8937f',
    accent: '#d9481a',
    title: '#3d2318',
    text: '#7b6252',
    faint: '#a3907f',
  },
  ink: {
    paper: '#fbfaf6',
    water: '#d9dee0',
    green: '#eceee4',
    forest: '#e2e6d8',
    building: '#ecebe6',
    roads: { motorway: '#111111', primary: '#1c1c1c', secondary: '#2e2e2e', tertiary: '#454545', minor: '#666666', service: '#999999', path: '#b3b3b3' },
    rail: '#8f8f8f',
    accent: '#c8431a',
    title: '#151515',
    text: '#5a5a5a',
    faint: '#8c8c8c',
  },
  night: {
    paper: '#0f1a2a',
    water: '#1f3654',
    green: '#14262c',
    forest: '#16302f',
    building: '#192840',
    roads: { motorway: '#f6dfa6', primary: '#ecd39b', secondary: '#d0b987', tertiary: '#ad9b76', minor: '#857c68', service: '#5d5c58', path: '#4a4d52' },
    rail: '#55627a',
    accent: '#ff7a3d',
    title: '#f3e8cf',
    text: '#a9a18d',
    faint: '#6c7484',
  },
};

/** Line widths on a 4 km map, in thousandths of its side. */
const ROAD_WEIGHT: Record<RoadKind, number> = { motorway: 3.6, primary: 2.9, secondary: 2.3, tertiary: 1.8, minor: 1.15, service: 0.65, path: 0.42 };
/** Larger areas than this (m) leave the class out, so the grid of streets stays readable. */
const ROAD_MAX_AREA: Partial<Record<RoadKind, number>> = { service: 2000, path: 1000 };
const WATER_WEIGHT: Partial<Record<LineKind, number>> = { river: 1.8, canal: 1.3, stream: 0.55 };
const RAIL_WEIGHT = 0.55;
/** How fast lines grow as the area shrinks: 0 = never, 1 = like the roads themselves. */
const ZOOM_POWER = 0.45;
const REFERENCE_AREA = 4000;

const lineZoom = (sizeM: number) => Math.pow(REFERENCE_AREA / sizeM, ZOOM_POWER);

/** Road widths for a map of `sizeM` metres, in thousandths of its side; 0 = not drawn. */
export function roadWeights(sizeM: number): Record<RoadKind, number> {
  const zoom = lineZoom(sizeM);
  const out = {} as Record<RoadKind, number>;
  for (const kind of ROAD_ORDER) out[kind] = sizeM > (ROAD_MAX_AREA[kind] ?? Infinity) ? 0 : ROAD_WEIGHT[kind] * zoom;
  return out;
}

/** What the map is drawn from: the model's own data, as it stands. */
export interface MapSheet {
  sizeM: number;
  features: FeatureSet | null;
  /** the sea the model accepted (coastline data is checked against the terrain); null = none */
  sea: SeaMask | null;
  buildings: Polygon[];
  /** the building the user pinned */
  marked: Polygon[];
  /** a pin the user placed, metres from the centre (E, N) */
  pin: Pt | null;
  layers: Layers;
}

type Ctx = CanvasRenderingContext2D;

/** Draw the map into the square of `side` pixels at (x, y); north is up. */
export function drawStreetMap(ctx: Ctx, x: number, y: number, side: number, sheet: MapSheet, colours: MapColours): void {
  const { sizeM, features, layers } = sheet;
  const s = side / sizeM;
  /** thousandths of the side → metres, never thinner than about half a pixel */
  const metres = (weight: number) => Math.max(weight * (sizeM / 1000), 0.55 / s);

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, side, side);
  ctx.clip();
  ctx.fillStyle = colours.paper;
  ctx.fillRect(x, y, side, side);

  // vector tiles carry the sea among the water areas; raw OpenStreetMap only as a grid worked out from coastlines
  if (layers.water && sheet.sea && !features?.sea?.length) drawSeaMask(ctx, x, y, side, sheet.sea, colours.water);

  // local (E, N) metres → pixels
  ctx.translate(x + side / 2, y + side / 2);
  ctx.scale(s, -s);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const areas = (kind: AreaFeature['kind']) => (features?.areas ?? []).filter((a) => a.kind === kind).flatMap((a) => a.polys);
  if (layers.green) {
    fillPolygons(ctx, areas('green'), colours.green);
    fillPolygons(ctx, areas('forest'), colours.forest);
  }
  if (layers.water) {
    // one path for all of it: pieces that meet at a tile edge leave no seam
    fillPolygons(ctx, areas('water'), colours.water);
    const zoom = lineZoom(sizeM);
    for (const kind of ['stream', 'canal', 'river'] as const) {
      const floor = metres(WATER_WEIGHT[kind]! * zoom);
      // a river keeps its real width where that is more than a line
      strokeLines(ctx, (features?.lines ?? []).filter((l) => l.kind === kind), colours.water, (l) => Math.max(l.widthM, floor));
    }
  }

  fillPolygons(ctx, sheet.buildings, colours.building);

  if (layers.roads) {
    const lines = features?.lines ?? [];
    const rail = metres(RAIL_WEIGHT * lineZoom(sizeM));
    strokeLines(ctx, lines.filter((l) => l.kind === 'rail'), colours.rail, () => rail);
    const weights = roadWeights(sizeM);
    for (const kind of ROAD_ORDER) {
      if (!weights[kind]) continue;
      const w = metres(weights[kind]);
      strokeLines(ctx, lines.filter((l) => l.kind === kind), colours.roads[kind], () => w);
    }
  }

  fillPolygons(ctx, sheet.marked, colours.accent);
  ctx.restore();

  if (sheet.pin) drawPin(ctx, x, y, side, sheet, colours);
}

/** The pin as a dot with a ring of paper, where the pinned building alone would be too small to find. */
function drawPin(ctx: Ctx, x: number, y: number, side: number, sheet: MapSheet, colours: MapColours): void {
  const s = side / sheet.sizeM;
  const r = side * 0.0072;
  let span = 0;
  for (const p of sheet.marked) {
    let w = Infinity, e = -Infinity, sth = Infinity, n = -Infinity;
    for (const [pe, pn] of p.outer) {
      w = Math.min(w, pe);
      e = Math.max(e, pe);
      sth = Math.min(sth, pn);
      n = Math.max(n, pn);
    }
    span = Math.max(span, Math.min(e - w, n - sth) * s);
  }
  if (span > r * 3) return;
  const px = x + side / 2 + sheet.pin![0] * s;
  const py = y + side / 2 - sheet.pin![1] * s;
  if (px < x || py < y || px > x + side || py > y + side) return;
  ctx.save();
  ctx.beginPath();
  ctx.arc(px, py, r * 1.55, 0, Math.PI * 2);
  ctx.fillStyle = colours.paper;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(px, py, r, 0, Math.PI * 2);
  ctx.fillStyle = colours.accent;
  ctx.fill();
  ctx.restore();
}

function fillPolygons(ctx: Ctx, polys: Polygon[], colour: string): void {
  if (!polys.length) return;
  ctx.fillStyle = colour;
  ctx.beginPath();
  for (const p of polys) {
    traceRing(ctx, p.outer);
    for (const hole of p.holes) traceRing(ctx, hole);
  }
  // outers run anticlockwise and holes clockwise: nonzero keeps courtyards open and overlaps filled
  ctx.fill('nonzero');
}

function traceRing(ctx: Ctx, ring: Pt[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let k = 1; k < ring.length; k++) ctx.lineTo(ring[k][0], ring[k][1]);
  ctx.closePath();
}

/** Lines of one colour; those of one width go in one path, so crossings and tile seams merge. */
function strokeLines(ctx: Ctx, lines: LineFeature[], colour: string, width: (l: LineFeature) => number): void {
  if (!lines.length) return;
  ctx.strokeStyle = colour;
  const byWidth = new Map<number, LineFeature[]>();
  for (const l of lines) {
    const w = width(l);
    const list = byWidth.get(w);
    if (list) list.push(l);
    else byWidth.set(w, [l]);
  }
  for (const [w, list] of byWidth) {
    ctx.lineWidth = w;
    ctx.beginPath();
    for (const l of list) {
      ctx.moveTo(l.pts[0][0], l.pts[0][1]);
      for (let k = 1; k < l.pts.length; k++) ctx.lineTo(l.pts[k][0], l.pts[k][1]);
    }
    ctx.stroke();
  }
}

/** The sea where the source has it only as a grid (raw OpenStreetMap coastlines): scaled up, softly. */
function drawSeaMask(ctx: Ctx, x: number, y: number, side: number, mask: SeaMask, colour: string): void {
  const c = document.createElement('canvas');
  c.width = mask.px;
  c.height = mask.px;
  const mctx = c.getContext('2d')!;
  const img = mctx.createImageData(mask.px, mask.px);
  const v = Number.parseInt(colour.slice(1), 16);
  for (let i = 0; i < mask.data.length; i++) {
    if (!mask.data[i]) continue;
    img.data[i * 4] = (v >> 16) & 255;
    img.data[i * 4 + 1] = (v >> 8) & 255;
    img.data[i * 4 + 2] = v & 255;
    img.data[i * 4 + 3] = 255;
  }
  mctx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(c, x, y, side, side);
}
