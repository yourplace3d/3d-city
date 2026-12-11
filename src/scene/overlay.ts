/**
 * Roads, water and green areas are painted into one canvas texture draped over
 * the terrain. Rasterising keeps them perfectly glued to the ground at any
 * exaggeration, costs no extra triangles, and makes toggling a layer a redraw.
 *
 * Under them lies the ground: one plain colour, or the Landscape picture (landscape.ts). On that
 * picture the water and the greens take deeper colours (LANDSCAPE_PALETTE). Light and shade are
 * not painted here: the 3D view adds them to the whole picture (materials.ts).
 */

import { CanvasTexture, LinearMipmapLinearFilter, SRGBColorSpace } from 'three';
import type { AreaFeature, AreaKind, FeatureSet, LineFeature, LineKind } from '../geo/osm';
import type { SeaMask } from '../geo/sea';
import type { Layers } from '../state';

export const PALETTE = {
  ground: '#ebe6dc',
  farmland: '#e5e0cd',
  green: '#cbd7b6',
  forest: '#b4c69c',
  sand: '#ede0c0',
  plaza: '#f5f2eb',
  water: '#a9c5d6',
  roadFill: '#fbfaf6',
  // a clear edge: white roads on the beige ground were hard to see from a distance
  roadCasing: '#998c76',
  path: '#f6f2ea',
  rail: '#8e877b',
};

/**
 * On the Landscape ground these layers take deeper colours, as on a printed relief map: a clear
 * blue for water, and greens that are darker than the ground under them. The rest stays as it is.
 */
export const LANDSCAPE_PALETTE: Partial<typeof PALETTE> = {
  farmland: '#d9d3a6',
  green: '#80ac66',
  forest: '#618f58',
  water: '#6c9bcb',
};

const AREA_ORDER: AreaKind[] = ['farmland', 'green', 'forest', 'sand', 'plaza', 'water'];
const AREA_LAYER: Record<AreaKind, keyof Layers> = {
  farmland: 'green',
  green: 'green',
  forest: 'green',
  sand: 'green',
  plaza: 'roads',
  water: 'water',
};

/**
 * How much of the ground's Landscape colours parks, woods, fields and sand cover: 70 %, so the
 * colours of the heights, the rock and the snow show through them. Water and paved squares cover
 * the ground fully.
 */
export const LAND_COVER_ON_LANDSCAPE = 0.7;
const SEE_THROUGH: ReadonlySet<AreaKind> = new Set<AreaKind>(['farmland', 'green', 'forest', 'sand']);

const ROAD_RANK: Record<LineKind, number> = {
  path: 0,
  service: 1,
  minor: 2,
  tertiary: 3,
  secondary: 4,
  primary: 5,
  motorway: 6,
  rail: 7,
  stream: -1,
  canal: -1,
  river: -1,
};

export class Overlay {
  readonly canvas: HTMLCanvasElement;
  readonly texture: CanvasTexture;
  private seaLayer: HTMLCanvasElement | null = null;
  private seaMask: SeaMask | null = null;
  /** the Landscape ground, ready to be drawn; null for the plain colour */
  private groundLayer: HTMLCanvasElement | null = null;
  /** one pixel to read colours from (colourAt) */
  private probe: CanvasRenderingContext2D | null = null;

  constructor(readonly px: number) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = px;
    this.canvas.height = px;
    this.texture = new CanvasTexture(this.canvas);
    this.texture.colorSpace = SRGBColorSpace;
    this.texture.minFilter = LinearMipmapLinearFilter;
    this.texture.generateMipmaps = true;
    this.draw(null, 1000, { roads: true, water: true, green: true });
  }

  /** Pre-render the sea mask once; draw() composites it under the water layer. */
  setSea(mask: SeaMask | null): void {
    this.seaMask = mask;
    this.paintSea();
  }

  /** The sea as a picture, in the water colour of the ground's look. */
  private paintSea(): void {
    const mask = this.seaMask;
    if (!mask) {
      this.seaLayer = null;
      return;
    }
    const c = document.createElement('canvas');
    c.width = mask.px;
    c.height = mask.px;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(mask.px, mask.px);
    const [r, g, b] = hexToRgb(this.colours().water);
    for (let i = 0; i < mask.data.length; i++) {
      if (!mask.data[i]) continue;
      img.data[i * 4] = r;
      img.data[i * 4 + 1] = g;
      img.data[i * 4 + 2] = b;
      img.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    this.seaLayer = c;
  }

  /** The colours of the map layers: on the Landscape ground some are deeper (LANDSCAPE_PALETTE). */
  private colours(): typeof PALETTE {
    return this.groundLayer ? { ...PALETTE, ...LANDSCAPE_PALETTE } : PALETTE;
  }

  /**
   * The ground as a picture, in place of the plain colour: `px` × `px` pixels of red, green, blue,
   * alpha, north at the top (paintLandscape). null brings the plain colour back. draw() shows it.
   */
  setGround(rgba: Uint8ClampedArray<ArrayBuffer> | null, px = 0): void {
    const had = this.groundLayer != null;
    if (!rgba) {
      this.groundLayer = null;
    } else {
      let c = this.groundLayer;
      if (!c || c.width !== px) {
        c = document.createElement('canvas');
        c.width = px;
        c.height = px;
      }
      c.getContext('2d')!.putImageData(new ImageData(rgba, px, px), 0, 0);
      this.groundLayer = c;
    }
    // the sea is painted in the look's water colour
    if (had !== (this.groundLayer != null)) this.paintSea();
  }

  /**
   * The colour of the picture at a spot (metres from the centre), as drawn: red, green, blue. For
   * checks. The pixel is copied to a canvas of its own and read there, so that reading does not
   * change how the browser keeps the picture itself.
   */
  colourAt(e: number, n: number, sizeM: number): [number, number, number] {
    const at = (m: number) => Math.min(this.px - 1, Math.max(0, Math.floor((m / sizeM + 0.5) * this.px)));
    if (!this.probe) {
      const c = document.createElement('canvas');
      c.width = 1;
      c.height = 1;
      this.probe = c.getContext('2d', { willReadFrequently: true })!;
    }
    this.probe.drawImage(this.canvas, at(e), this.px - 1 - at(n), 1, 1, 0, 0, 1, 1);
    const d = this.probe.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2]];
  }

  draw(features: FeatureSet | null, sizeM: number, layers: Layers): void {
    const ctx = this.canvas.getContext('2d')!;
    const W = this.px;
    const s = W / sizeM;
    const h = sizeM / 2;
    const colours = this.colours();
    ctx.save();
    ctx.fillStyle = colours.ground;
    ctx.fillRect(0, 0, W, W);
    const landscape = this.groundLayer;
    if (landscape) {
      // the picture has a few pixels to each grid cell: plain smoothing brings it up to the map's
      // size (the costlier kind looks the same here, and is slow where the canvas is drawn in software)
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'low';
      ctx.drawImage(landscape, 0, 0, W, W);
    }
    if (!features) {
      ctx.restore();
      this.texture.needsUpdate = true;
      return;
    }
    if (this.seaLayer && layers.water) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.seaLayer, 0, 0, W, W);
    }
    // local (E, N) metres → canvas pixels (north up)
    ctx.setTransform(s, 0, 0, -s, h * s, h * s);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    const byKind = new Map<AreaKind, AreaFeature[]>();
    for (const a of features.areas) {
      const arr = byKind.get(a.kind);
      if (arr) arr.push(a);
      else byKind.set(a.kind, [a]);
    }
    for (const kind of AREA_ORDER) {
      if (!layers[AREA_LAYER[kind]]) continue;
      const list = byKind.get(kind);
      if (!list) continue;
      ctx.fillStyle = colours[kind];
      ctx.globalAlpha = landscape && SEE_THROUGH.has(kind) ? LAND_COVER_ON_LANDSCAPE : 1;
      ctx.beginPath();
      for (const a of list) {
        for (const p of a.polys) {
          traceRing(ctx, p.outer);
          for (const hole of p.holes) traceRing(ctx, hole);
        }
      }
      // outers are counter-clockwise and holes clockwise, so nonzero keeps holes open while
      // overlapping areas of the same kind (a park on grass) stay filled; evenodd would punch them out
      ctx.fill('nonzero');
    }
    ctx.globalAlpha = 1;

    const minW = 0.8 / s; // keep thin lines at least ~0.8 px wide
    if (layers.water) {
      ctx.strokeStyle = colours.water;
      for (const l of features.lines) {
        if (ROAD_RANK[l.kind] >= 0) continue;
        strokeLine(ctx, l, Math.max(l.widthM, minW));
      }
    }

    if (layers.roads) {
      const roads = features.lines.filter((l) => ROAD_RANK[l.kind] >= 0 && l.kind !== 'rail').sort((a, b) => ROAD_RANK[a.kind] - ROAD_RANK[b.kind]);
      // paths: no casing
      ctx.strokeStyle = colours.path;
      for (const l of roads) if (l.kind === 'path') strokeLine(ctx, l, Math.max(l.widthM, minW));
      // casings first, then fills, so junctions merge cleanly
      const vehicular = roads.filter((l) => l.kind !== 'path');
      const casing = Math.max(4, 3 / s);
      ctx.strokeStyle = colours.roadCasing;
      for (const l of vehicular) strokeLine(ctx, l, Math.max(l.widthM, minW) + casing);
      ctx.strokeStyle = colours.roadFill;
      for (const l of vehicular) strokeLine(ctx, l, Math.max(l.widthM, minW));
      ctx.strokeStyle = colours.rail;
      for (const l of features.lines) if (l.kind === 'rail') strokeLine(ctx, l, Math.max(l.widthM * 0.6, minW));
    }
    ctx.restore();
    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.texture.dispose();
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const v = Number.parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function traceRing(ctx: CanvasRenderingContext2D, ring: Array<[number, number]>): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let k = 1; k < ring.length; k++) ctx.lineTo(ring[k][0], ring[k][1]);
  ctx.closePath();
}

function strokeLine(ctx: CanvasRenderingContext2D, l: LineFeature, width: number): void {
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(l.pts[0][0], l.pts[0][1]);
  for (let k = 1; k < l.pts.length; k++) ctx.lineTo(l.pts[k][0], l.pts[k][1]);
  ctx.stroke();
}
