/**
 * Display: a noise map painted on the ground, in five purples from 55 dB(A) (lightest) to 75 and
 * more (darkest). Purple is no other layer's colour, and it doesn't read as water, parks or the
 * steepness reds. The paint is a little see-through, so roads and paths still show under it.
 * Quieter places stay as they are. The map's 10 m squares are drawn as squares, not smoothed.
 */

import { NOISE_BANDS, type NoiseRaster } from '../sources/noiseMaps';
import type { ModelOverlay } from '../types';

/** 55–59 → 75+ */
export const NOISE_COLOURS = ['#d9c6ea', '#b998d8', '#9568c2', '#6c3f9f', '#45216f'] as const;
const ALPHA = 0.82;

function rgb(hex: string): [number, number, number] {
  const v = parseInt(hex.slice(1), 16);
  return [v >> 16, (v >> 8) & 255, v & 255];
}

export class NoiseDisplay implements ModelOverlay {
  /** under a route */
  readonly order = 0;
  private image: HTMLCanvasElement | OffscreenCanvas | null = null;

  constructor(readonly raster: NoiseRaster) {}

  /** The classes as a picture in our colours, made once. */
  private picture(): HTMLCanvasElement | OffscreenCanvas | null {
    if (this.image) return this.image;
    const { width, height, classes } = this.raster;
    const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(width, height) : Object.assign(document.createElement('canvas'), { width, height });
    const ctx = c.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) return null;
    const img = ctx.createImageData(width, height);
    const colours = NOISE_COLOURS.map(rgb);
    const a = Math.round(ALPHA * 255);
    for (let i = 0; i < classes.length; i++) {
      const k = classes[i];
      if (k >= NOISE_BANDS.length) continue;
      const [r, g, b] = colours[k];
      img.data[i * 4] = r;
      img.data[i * 4 + 1] = g;
      img.data[i * 4 + 2] = b;
      img.data[i * 4 + 3] = a;
    }
    ctx.putImageData(img, 0, 0);
    this.image = c;
    return c;
  }

  paint = (ctx: CanvasRenderingContext2D, sizeM: number): void => {
    const pic = this.picture();
    if (!pic) return;
    const h = sizeM / 2;
    ctx.save();
    // the context has north up (y grows north); the picture's first row is the north edge
    ctx.translate(-h, h);
    ctx.scale(sizeM / this.raster.width, -sizeM / this.raster.height);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(pic, 0, 0);
    ctx.restore();
  };

  dispose(): void {
    this.image = null;
  }
}
