/**
 * Matching: a noise map's pixels on the model. The image covers the square exactly (its box is the
 * square's), north at the top, so a pixel's place in local metres is a matter of scale.
 */

import { NOISE_BANDS, NOISE_NONE, NOISE_QUIET, type NoiseRaster } from '../sources/noiseMaps';

/** The pixel under a point (metres E, N of the centre), or -1 outside the square. */
export function pixelAt(r: NoiseRaster, sizeM: number, e: number, n: number): number {
  const h = sizeM / 2;
  const i = Math.floor(((e + h) / sizeM) * r.width);
  const j = Math.floor(((h - n) / sizeM) * r.height);
  if (i < 0 || j < 0 || i >= r.width || j >= r.height) return -1;
  return j * r.width + i;
}

/**
 * The loudest class within `radiusM` of a point: a pin on a building stands where the map has
 * no value (noise is mapped outdoors), so its facade is the level to tell. A band (index into
 * NOISE_BANDS), NOISE_QUIET, or NOISE_NONE when nothing is mapped around it.
 */
export function loudestNear(r: NoiseRaster, sizeM: number, e: number, n: number, radiusM: number): number {
  const mPerPx = sizeM / r.width;
  const steps = Math.max(0, Math.ceil(radiusM / mPerPx));
  let best = -1;
  let quiet = false;
  for (let dj = -steps; dj <= steps; dj++) {
    for (let di = -steps; di <= steps; di++) {
      if ((di * di + dj * dj) * mPerPx * mPerPx > radiusM * radiusM) continue;
      const p = pixelAt(r, sizeM, e + di * mPerPx, n - dj * mPerPx);
      if (p < 0) continue;
      const c = r.classes[p];
      if (c === NOISE_QUIET) quiet = true;
      else if (c !== NOISE_NONE && c > best) best = c;
    }
  }
  return best >= 0 ? best : quiet ? NOISE_QUIET : NOISE_NONE;
}

/** The share of the square in each band (quietest first), and the share mapped at 55 dB(A) or more. */
export function bandShares(r: NoiseRaster): { shares: number[]; mapped: number } {
  const counts = new Array<number>(NOISE_BANDS.length).fill(0);
  for (const c of r.classes) if (c < NOISE_BANDS.length) counts[c]++;
  const total = r.classes.length || 1;
  const shares = counts.map((k) => k / total);
  return { shares, mapped: shares.reduce((a, b) => a + b, 0) };
}

/** The share of the square at `band` or louder. */
export function shareAtLeast(shares: readonly number[], band: number): number {
  return shares.slice(band).reduce((a, b) => a + b, 0);
}
