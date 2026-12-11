/**
 * Display: air readings on the model, in five teals from clean (lightest) to dirtiest (darkest).
 * Teal is no other layer's colour; it's darker and greener than the water's blue.
 *
 * - Street sections (NO₂) are painted along the streets with a light casing, the dirtiest on top.
 * - Sensors (PM2.5) are discs on the ground where they stand, each with its reading as a label.
 *   A reading taken in fog or drizzle gets a dashed rim: such sensors read too high then.
 */

import { Group, type Sprite } from 'three';
import { CASING, INK, makeLabel } from './label';
import type { ModelOverlay, ModelSurface, Pt } from '../types';
import type { SensorPoint, StreetPiece } from '../match/air';

/** cleanest → dirtiest */
export const AIR_COLOURS = ['#a8dcd3', '#6cc0b3', '#33998d', '#1a7068', '#0b4843'] as const;

export class AirStreetsDisplay implements ModelOverlay {
  /** under a route */
  readonly order = 0;
  /** the section the pin is at, or -1 */
  picked = -1;

  constructor(
    readonly pieces: StreetPiece[],
    private readonly accent: string,
  ) {}

  paint = (ctx: CanvasRenderingContext2D, sizeM: number): void => {
    // wider than a road, so the colour reads from afar
    const w = Math.max(8, sizeM * 0.0065);
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = CASING;
    ctx.lineWidth = w * 1.5;
    for (const p of this.pieces) for (const l of p.lines) stroke(ctx, l);
    ctx.lineWidth = w;
    // in the order given: cleanest first, so the dirtiest colour wins where sections meet
    for (const p of this.pieces) {
      ctx.strokeStyle = AIR_COLOURS[p.cls];
      for (const l of p.lines) stroke(ctx, l);
    }
    const picked = this.pieces[this.picked];
    if (picked) {
      ctx.strokeStyle = this.accent;
      ctx.lineWidth = w * 0.45;
      for (const l of picked.lines) stroke(ctx, l);
    }
    ctx.restore();
  };
}

export class AirSensorsDisplay implements ModelOverlay {
  /** under a route */
  readonly order = 0;
  readonly object = new Group();
  private readonly labels: Array<{ sprite: Sprite; at: Pt }> = [];

  constructor(
    readonly points: SensorPoint[],
    /** the reading to write on each sensor's label, in the order of `points` */
    texts: string[],
    readonly sizeM: number,
  ) {
    this.object.name = 'air-sensors';
    const kept = labelled(points, sizeM);
    points.forEach((p, i) => {
      if (!kept.has(i)) return;
      const sprite = makeLabel(texts[i], { bg: CASING, fg: INK, border: AIR_COLOURS[p.cls] });
      sprite.name = 'air-sensor';
      sprite.renderOrder = 8;
      this.labels.push({ sprite, at: p.at });
      this.object.add(sprite);
    });
  }

  paint = (ctx: CanvasRenderingContext2D, sizeM: number): void => {
    const r = Math.max(24, sizeM * 0.019);
    ctx.save();
    for (const p of this.points) {
      ctx.beginPath();
      ctx.arc(p.at[0], p.at[1], r, 0, Math.PI * 2);
      ctx.fillStyle = AIR_COLOURS[p.cls];
      ctx.fill();
      ctx.lineWidth = r * 0.28;
      ctx.strokeStyle = CASING;
      ctx.setLineDash(p.humid ? [r * 0.45, r * 0.3] : []);
      ctx.stroke();
    }
    ctx.restore();
  };

  place(surface: ModelSurface): void {
    for (const { sprite, at } of this.labels) sprite.position.set(at[0], surface.groundY(at[0], at[1]), -at[1]);
  }

  dispose(): void {
    for (const { sprite } of this.labels) {
      sprite.material.map?.dispose();
      sprite.material.dispose();
    }
  }
}

/**
 * Which sensors get a label: the highest readings first, each at least 9 % of the square from
 * those already labelled (labels keep their size on screen). The discs all show.
 */
export function labelled(points: SensorPoint[], sizeM: number): Set<number> {
  const min = sizeM * 0.09;
  const order = points.map((_, i) => i).sort((a, b) => points[b].value - points[a].value);
  const kept: number[] = [];
  for (const i of order) {
    const [e, n] = points[i].at;
    if (kept.every((k) => Math.hypot(points[k].at[0] - e, points[k].at[1] - n) >= min)) kept.push(i);
  }
  return new Set(kept);
}

function stroke(ctx: CanvasRenderingContext2D, pts: Pt[]): void {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k][0], pts[k][1]);
  ctx.stroke();
}
