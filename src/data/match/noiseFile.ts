/**
 * Matching: a noise map from the user's own file, as the same raster of classes a city's map
 * service gives (`NoiseRaster`), so the layer shows and measures both alike.
 *
 * Noise maps under the EU's directive come as areas in bands of 5 dB (55–59, 60–64 … 75 and
 * more), each with its level in a column: a number (55, or 57.5 for the band's middle) or text
 * ("55-59", ">= 75"). Some cities publish points on facades instead; those are painted as small
 * squares. Lines (isophones) can't be filled and are left out.
 */

import { makeProjector, type LngLat } from '../../geo/projection';
import { NOISE_BANDS, NOISE_NONE, NOISE_QUIET, type NoiseRaster } from '../sources/noiseMaps';
import { numberColumns, numberIn, plainName, type GeoFeature } from '../sources/geoFile';

/** Column names that hold a noise level, roughly best first. */
const LEVEL_NAME = /lden|lnight|ln|db|laerm|larm|noise|pegel|level|gridcode|klasse|class|isophon|isoklasse|band|range|bereich|wert|value|min|von|low/;
/** Of a band's two ends, its lower one names the band. */
const LOW_END = /(low|von|min|lo|from|unten|lower|start)$|^(dblow|dbvon|dbmin|dblo)/;
const HIGH_END = /(high|bis|max|hi|to|oben|upper|end)$|^(dbhigh|dbbis|dbmax|dbhi)/;
const NOT_LEVEL = /^(fid|id|objectid|ogcfid|gmlid|shapearea|shapelength|shapeleng|area|flaeche|perimeter|length|laenge|year|jahr|einwohner|count)$|(^|_)id$/;

/** The share of values that look like levels in dB (35–100). */
function levelShare(features: GeoFeature[], column: string): number {
  let n = 0;
  let good = 0;
  for (const f of features.slice(0, 3000)) {
    const v = numberIn(f.props[column]);
    if (!Number.isFinite(v)) continue;
    n++;
    if (v >= 35 && v <= 100) good++;
  }
  return n ? good / n : 0;
}

/** The columns that may hold the noise level, the likeliest first; empty when none does. */
export function noiseColumns(features: GeoFeature[]): string[] {
  const scored: Array<{ name: string; score: number }> = [];
  for (const name of numberColumns(features)) {
    const plain = plainName(name);
    if (NOT_LEVEL.test(plain)) continue;
    const share = levelShare(features, name);
    if (share < 0.6) continue;
    let score = share;
    if (LEVEL_NAME.test(plain)) score += 1;
    if (/lden|den/.test(plain)) score += 0.5;
    if (/night|nacht|lnight/.test(plain)) score -= 0.4;
    if (LOW_END.test(plain)) score += 0.3;
    if (HIGH_END.test(plain)) score -= 0.3;
    scored.push({ name, score });
  }
  return scored.sort((a, b) => b.score - a.score).map((s) => s.name);
}

/** A level's class: a band (index into NOISE_BANDS), or NOISE_QUIET under the lowest. */
export function noiseClass(db: number): number {
  if (db < NOISE_BANDS[0]) return NOISE_QUIET;
  let k = 0;
  while (k + 1 < NOISE_BANDS.length && db >= NOISE_BANDS[k + 1]) k++;
  return k;
}

/** Louder wins where areas overlap; a quiet area only fills what nothing else does. */
function put(classes: Uint8Array, at: number, c: number): void {
  const old = classes[at];
  if (old === NOISE_NONE || (c !== NOISE_QUIET && (old === NOISE_QUIET || c > old))) classes[at] = c;
}

/**
 * Paints the features' levels (from `column`) into a raster of `px` × `px` over the square, north
 * at the top, as a city's map service would draw it. Areas are filled by the even-odd rule, so
 * holes stay holes.
 */
export function rasterizeNoise(features: GeoFeature[], column: string, center: LngLat, sizeM: number, px: number): NoiseRaster & { painted: number } {
  const classes = new Uint8Array(px * px).fill(NOISE_NONE);
  const p = makeProjector(center);
  const h = sizeM / 2;
  const scale = px / sizeM;
  let painted = 0;
  // in pixel units: x to the east from the west edge, y to the south from the north edge
  const toPx = (lon: number, lat: number): [number, number] => {
    const [e, n] = p.toLocal(lon, lat);
    return [(e + h) * scale, (h - n) * scale];
  };
  for (const f of features) {
    const db = numberIn(f.props[column]);
    if (!Number.isFinite(db)) continue;
    const c = noiseClass(db);
    if (f.kind === 'point') {
      // a facade point: a 6 m square around it
      const [x, y] = toPx(f.parts[0][0], f.parts[0][1]);
      const r = Math.max(1, Math.round(3 * scale));
      for (let j = Math.floor(y) - r; j <= Math.floor(y) + r; j++) {
        if (j < 0 || j >= px) continue;
        for (let i = Math.floor(x) - r; i <= Math.floor(x) + r; i++) if (i >= 0 && i < px) put(classes, j * px + i, c);
      }
      painted++;
      continue;
    }
    if (f.kind !== 'polygon') continue;
    // edges of all rings, in pixels
    const xs: number[] = [];
    const ys: number[] = [];
    const starts: number[] = [];
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const ring of f.parts) {
      starts.push(xs.length);
      for (let i = 0; i + 1 < ring.length; i += 2) {
        const [x, y] = toPx(ring[i], ring[i + 1]);
        xs.push(x);
        ys.push(y);
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    starts.push(xs.length);
    const jFrom = Math.max(0, Math.ceil(y0 - 0.5));
    const jTo = Math.min(px - 1, Math.floor(y1 - 0.5));
    if (jFrom > jTo) continue;
    const cross: number[] = [];
    for (let j = jFrom; j <= jTo; j++) {
      const yc = j + 0.5;
      cross.length = 0;
      for (let r = 0; r + 1 < starts.length; r++) {
        const a0 = starts[r];
        const a1 = starts[r + 1];
        for (let k = a0; k < a1; k++) {
          const k2 = k + 1 < a1 ? k + 1 : a0;
          const ya = ys[k];
          const yb = ys[k2];
          if ((ya <= yc && yb > yc) || (yb <= yc && ya > yc)) cross.push(xs[k] + ((yc - ya) * (xs[k2] - xs[k])) / (yb - ya));
        }
      }
      if (cross.length < 2) continue;
      cross.sort((a, b) => a - b);
      for (let k = 0; k + 1 < cross.length; k += 2) {
        const iFrom = Math.max(0, Math.ceil(cross[k] - 0.5));
        const iTo = Math.min(px - 1, Math.floor(cross[k + 1] - 0.5));
        for (let i = iFrom; i <= iTo; i++) put(classes, j * px + i, c);
      }
    }
    painted++;
  }
  return { width: px, height: px, classes, painted };
}
