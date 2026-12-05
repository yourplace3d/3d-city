/**
 * Placing a satellite picture on the model: which of the picture's pixels lie under the square,
 * and the picture cut and turned to fit it.
 *
 * The pictures are stored in UTM metres of their zone; the model is a square around its centre
 * with north up. Over a few kilometres the two differ by a small turn (up to 3° towards a zone's
 * edge) and a hair of scale, so a grid of points across the square, each worked out exactly, and
 * straight lines between them place every pixel to well under a metre.
 */

import { utmForward } from '../../geo/crs';
import { makeProjector, type LngLat } from '../../geo/projection';

/** A grid of points across the square in a zone's UTM metres: row 0 is the north edge, column 0 the west. */
export interface UtmGrid {
  n: number;
  e: Float64Array;
  northing: Float64Array;
}

export function squareInUtm(center: LngLat, sizeM: number, zone: number, south: boolean, n = 9): UtmGrid {
  const p = makeProjector(center);
  const h = sizeM / 2;
  const e = new Float64Array(n * n);
  const northing = new Float64Array(n * n);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const { lon, lat } = p.toLngLat(-h + (i / (n - 1)) * sizeM, h - (j / (n - 1)) * sizeM);
      [e[j * n + i], northing[j * n + i]] = utmForward(lon, lat, zone, south);
    }
  }
  return { n, e, northing };
}

/** Where a picture lies: the map coordinates of its top left corner and the size of its pixels (m). */
export interface Placement {
  origin: [number, number];
  pixel: [number, number];
}

/** A rectangle of a picture's pixels. */
export interface PixelWindow {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The pixels a square needs, with a margin for the smoothing between them. */
export function windowFor(grid: UtmGrid, place: Placement, margin = 2): PixelWindow {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let k = 0; k < grid.e.length; k++) {
    const x = (grid.e[k] - place.origin[0]) / place.pixel[0];
    const y = (place.origin[1] - grid.northing[k]) / place.pixel[1];
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  const x = Math.floor(x0) - margin;
  const y = Math.floor(y0) - margin;
  return { x, y, width: Math.ceil(x1) + margin - x, height: Math.ceil(y1) + margin - y };
}

/** Catmull-Rom weights: a smooth curve through the pixels, sharper than a straight blend. */
function cubic(t: number): [number, number, number, number] {
  const t2 = t * t;
  const t3 = t2 * t;
  return [(-t3 + 2 * t2 - t) / 2, (3 * t3 - 5 * t2 + 2) / 2, (-3 * t3 + 4 * t2 + t) / 2, (t3 - t2) / 2];
}

/**
 * The square as a picture of `px × px` pixels, north up: RGBA bytes, top row first.
 * `data` holds the window's pixels with `samples` values each (the first three are red, green, blue).
 */
export function drape(data: Uint8Array, win: PixelWindow, samples: number, grid: UtmGrid, place: Placement, px: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(px * px * 4);
  const { n } = grid;
  const at = (x: number, y: number, c: number) => data[(Math.max(0, Math.min(win.height - 1, y)) * win.width + Math.max(0, Math.min(win.width - 1, x))) * samples + c];
  for (let j = 0; j < px; j++) {
    const gv = ((j + 0.5) / px) * (n - 1);
    const j0 = Math.min(n - 2, Math.floor(gv));
    const fv = gv - j0;
    for (let i = 0; i < px; i++) {
      const gu = ((i + 0.5) / px) * (n - 1);
      const i0 = Math.min(n - 2, Math.floor(gu));
      const fu = gu - i0;
      const a = j0 * n + i0;
      const mix = (v: Float64Array) => (v[a] * (1 - fu) + v[a + 1] * fu) * (1 - fv) + (v[a + n] * (1 - fu) + v[a + n + 1] * fu) * fv;
      // in the window's pixels, with pixel centres at whole numbers
      const sx = (mix(grid.e) - place.origin[0]) / place.pixel[0] - 0.5 - win.x;
      const sy = (place.origin[1] - mix(grid.northing)) / place.pixel[1] - 0.5 - win.y;
      const x = Math.floor(sx);
      const y = Math.floor(sy);
      const wx = cubic(sx - x);
      const wy = cubic(sy - y);
      const o = (j * px + i) * 4;
      for (let c = 0; c < 3; c++) {
        let v = 0;
        for (let m = 0; m < 4; m++) {
          v += wy[m] * (wx[0] * at(x - 1, y + m - 1, c) + wx[1] * at(x, y + m - 1, c) + wx[2] * at(x + 1, y + m - 1, c) + wx[3] * at(x + 2, y + m - 1, c));
        }
        out[o + c] = v;
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

/** The side of the draped picture: four of its pixels to each of the satellite's, within sensible bounds. */
export function drapePixels(sizeM: number, pixelM: number): number {
  return Math.max(64, Math.min(1024, Math.round((sizeM / pixelM) * 4)));
}
