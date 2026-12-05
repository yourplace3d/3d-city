/**
 * A satellite picture as the model's ground: painted into the ground texture over the drawn map
 * (roads, water, green), and under every data layer and a route.
 */

import type { GroundPainter, ModelOverlay } from '../types';

export class SatelliteDisplay implements ModelOverlay {
  /** under steepness (0) and the route (10) */
  readonly order = -100;

  /** `picture` shows the model's square, north up. */
  constructor(private readonly picture: CanvasImageSource) {}

  readonly paint: GroundPainter = (ctx, sizeM) => {
    const h = sizeM / 2;
    ctx.save();
    // the canvas counts north upwards; a picture's rows run downwards
    ctx.scale(1, -1);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.picture, -h, -h, sizeM, sizeM);
    ctx.restore();
  };
}
