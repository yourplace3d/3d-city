/**
 * The "Landscape" look of the ground: the real elevations, coloured the way relief maps colour them.
 *
 * For every point of the ground:
 *  - a colour by its height above sea level (a hypsometric tint: light green-beige in the lowlands,
 *    a pale olive, tan and grey-brown higher up), so a town at 300 m and an alpine valley at 1,600 m differ;
 *  - bare rock where the ground is steep, by its real slope (never the exaggerated one);
 *  - snow above the snow line, less of it on steep faces;
 *  - and a little shading as if lit from the north-west, which follows the terrain exaggeration.
 *
 * Nothing is fetched for it: the picture is computed from the height grid the model already has.
 * It is a pure function of that grid, so it can be tested without a browser; cityModel.ts puts it
 * under the map layers (overlay.ts).
 *
 * The colours are muted and get darker with height (see TINTS), so the look does not rest on telling
 * green from red, and none of them is near the water's light blue. They are light on purpose: the
 * 3D view puts its own light and shadow on them, and darker ground turned heavy there. The middle
 * heights lean to yellow rather than green: parks and woods are see-through on this ground, and on
 * a greener one the parks of an alpine town could not be told from the ground around them.
 */

import type { HeightGrid } from '../geo/terrain';

export type Rgb = readonly [number, number, number];

const hex = (h: string): Rgb => {
  const v = Number.parseInt(h.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
};

/**
 * Height colours: metres above sea level and the colour there, with straight blends in between.
 * In absolute metres, not stretched over each square. Below the first and above the last, the colour stays.
 */
export const TINTS: ReadonlyArray<readonly [number, Rgb]> = [
  [0, hex('#e9ead9')], // lowlands: soft green-beige
  [200, hex('#e1e5cf')],
  [800, hex('#ded8bb')], // a pale olive, on the yellow side: parks and woods stay green on it
  [1600, hex('#deccb3')], // warm tan
  [2400, hex('#cfc3b7')], // grey-brown
];
/** Bare rock, on steep ground. */
export const ROCK: Rgb = hex('#b3afa8');
/** Snow: a warm white, clear of the water's blue. */
export const SNOW: Rgb = hex('#fbfbf9');

/** Rock begins to show at this slope and covers the ground at ROCK_FULL_DEG (degrees). */
export const ROCK_FROM_DEG = 30;
export const ROCK_FULL_DEG = 45;
/** The snow line is not a line: snow comes in over this many metres of height around it. */
export const SNOW_BAND_M = 150;
/** Snow slides off steep faces: from this slope on there is less, down to SNOW_STEEP_SHARE at SNOW_STEEP_FULL_DEG. */
export const SNOW_STEEP_FROM_DEG = 35;
export const SNOW_STEEP_FULL_DEG = 60;
export const SNOW_STEEP_SHARE = 0.3;
/**
 * The shading. It is made to go with the 3D view's own sun, which stands in the same place: on
 * gentle slopes that sun shows little, on steep ones it does all that is needed.
 *  - The most the shading darkens or lightens the ground is SHADE_STRENGTH (15 %).
 *  - Gentle slopes get it SHADE_GAIN times as fast, which makes it a hillshade of 30 % there, so
 *    the hills of a town show.
 *  - Slopes that get less than SHADE_UNLIT (half) of the light level ground gets are shaded less
 *    again, and not at all where the sun does not reach: the 3D view darkens those itself, and
 *    with both, shadow sides went nearly black.
 */
export const SHADE_STRENGTH = 0.15;
export const SHADE_GAIN = 2;
export const SHADE_UNLIT = 0.5;

/** The snow lines a visitor can choose: metres above sea level, in steps (or no snow at all). */
export const SNOWLINE_MIN = 1000;
export const SNOWLINE_MAX = 6000;
export const SNOWLINE_STEP = 100;
/** The snow line to begin with is never above this: about where it lies in the tropics. */
export const SNOWLINE_TROPICS = 5000;

const smooth = (from: number, to: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/** The colour of ground at `elev` metres above sea level, before rock, snow and shading. */
export function tint(elev: number): [number, number, number] {
  const last = TINTS.length - 1;
  if (!(elev > TINTS[0][0])) return [...TINTS[0][1]];
  if (elev >= TINTS[last][0]) return [...TINTS[last][1]];
  let k = 0;
  while (elev >= TINTS[k + 1][0]) k++;
  const [h0, a] = TINTS[k];
  const [h1, b] = TINTS[k + 1];
  const f = (elev - h0) / (h1 - h0);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

/** The slope (degrees) of ground that rises `gx` metres per metre eastward and `gy` northward. */
export function slopeDegrees(gx: number, gy: number): number {
  return (Math.atan(Math.hypot(gx, gy)) * 180) / Math.PI;
}

/** How much of the ground is bare rock at this slope: 0 up to 30°, all of it from 45°. */
export function rockShare(slopeDeg: number): number {
  return smooth(ROCK_FROM_DEG, ROCK_FULL_DEG, slopeDeg);
}

/** How much of the snow stays on a slope: all of it up to 35°, less from there, SNOW_STEEP_SHARE from 60°. */
function snowOnSlope(slopeDeg: number): number {
  return 1 - (1 - SNOW_STEEP_SHARE) * smooth(SNOW_STEEP_FROM_DEG, SNOW_STEEP_FULL_DEG, slopeDeg);
}

/**
 * How much of the ground is under snow: none well below the snow line, all of it well above on
 * gentle ground, less on steep faces. `snowline` null: no snow anywhere.
 */
export function snowShare(elev: number, slopeDeg: number, snowline: number | null): number {
  if (snowline == null) return 0;
  return smooth(snowline - SNOW_BAND_M / 2, snowline + SNOW_BAND_M / 2, elev) * snowOnSlope(slopeDeg);
}

/**
 * The snow line to begin with at a latitude, in metres: about 3,000 m at 45° (the Alps), 100 m
 * lower for every degree toward the poles and 100 m higher for every degree toward the equator,
 * but not above 5,000 m (SNOWLINE_TROPICS) nor below the lowest line that can be chosen.
 *
 * A straight line through the usual figures for where snow lies all year: 2,900–3,200 m in the
 * central Alps (47° N), 1,200–2,200 m in southern Scandinavia (62° N) and 300–600 m on Svalbard
 * (78° N). Toward the equator the line stops rising at about 5,000 m (5,500–5,600 m on
 * Kilimanjaro, 3° S): hence the limit. Figures: the table of snow-line levels in "Snow line",
 * Wikipedia, https://en.wikipedia.org/wiki/Snow_line. Real snow lines also depend on how dry a
 * place is and which way a slope faces (the dry subtropics have the highest of all), which is
 * why the line can be moved.
 */
export function defaultSnowline(latDeg: number): number {
  const line = 3000 + (45 - Math.abs(latDeg)) * 100;
  return Math.round(Math.min(SNOWLINE_TROPICS, Math.max(SNOWLINE_MIN, line)) / SNOWLINE_STEP) * SNOWLINE_STEP;
}

/** Toward the light: from the north-west, 45° above the horizon (east, north, up), as the scene's sun. */
const LIGHT: Rgb = [-0.5, 0.5, Math.SQRT1_2];

/** The shading of ground that gets `light` times the light level ground gets (0 to √2): see SHADE_STRENGTH. */
const shadeOf = (light: number): number => 1 + SHADE_STRENGTH * Math.tanh(SHADE_GAIN * (light - 1)) * smooth(0, SHADE_UNLIT, light);

/**
 * How much lighter or darker ground is for facing the light or turning from it: 1 on level ground,
 * less on slopes turned away, a little more on slopes that face it, and 1 again where the light
 * does not reach (see SHADE_STRENGTH). The slope counts as steep as it is shown, with the terrain
 * exaggeration.
 */
export function shade(gx: number, gy: number, exaggeration: number): number {
  const nx = -gx * exaggeration;
  const ny = -gy * exaggeration;
  const lit = Math.max(0, (nx * LIGHT[0] + ny * LIGHT[1] + LIGHT[2]) / Math.sqrt(nx * nx + ny * ny + 1));
  return shadeOf(lit / LIGHT[2]);
}

export interface LandscapeOptions {
  /** terrain exaggeration, as on screen: the shading follows it */
  exaggeration: number;
  /** metres above sea level where the snow begins; null for no snow */
  snowline: number | null;
}

/**
 * The colour of ground at `elev` metres that rises `gx` m per metre eastward and `gy` northward
 * (both at true scale): height tint, then rock, then snow, then shading. Red, green, blue, 0–255.
 */
export function groundColour(elev: number, gx: number, gy: number, opts: LandscapeOptions): [number, number, number] {
  const slope = slopeDegrees(gx, gy);
  const c = tint(elev);
  const rock = rockShare(slope);
  const snow = snowShare(elev, slope, opts.snowline);
  const s = shade(gx, gy, opts.exaggeration);
  for (let k = 0; k < 3; k++) {
    let v = c[k] + (ROCK[k] - c[k]) * rock;
    v += (SNOW[k] - v) * snow;
    c[k] = Math.min(255, Math.max(0, v * s));
  }
  return c;
}

/**
 * How the ground rises at each grid point, at true scale: metres per metre eastward (gx) and
 * northward (gy), from the two neighbours on either side (at the edges, from the one there is).
 */
export function gradients(grid: HeightGrid): { gx: Float32Array; gy: Float32Array } {
  const { n, sizeM, elev } = grid;
  const step = sizeM / (n - 1);
  const gx = new Float32Array(n * n);
  const gy = new Float32Array(n * n);
  for (let j = 0; j < n; j++) {
    const j0 = Math.max(0, j - 1);
    const j1 = Math.min(n - 1, j + 1);
    for (let i = 0; i < n; i++) {
      const i0 = Math.max(0, i - 1);
      const i1 = Math.min(n - 1, i + 1);
      gx[j * n + i] = (elev[j * n + i1] - elev[j * n + i0]) / ((i1 - i0) * step);
      gy[j * n + i] = (elev[j1 * n + i] - elev[j0 * n + i]) / ((j1 - j0) * step);
    }
  }
  return { gx, gy };
}

/** Pixels per side of the Landscape picture for a grid: four to a grid cell, which is all the grid can show. */
export function landscapePixels(grid: HeightGrid, most: number): number {
  return Math.max(1, Math.min(most, 4 * (grid.n - 1)));
}

/** The steepest slope that still changes a colour, as the square of its rise: beyond it rock and snow stay as they are. */
const RISE2_MAX = Math.tan((Math.max(ROCK_FULL_DEG, SNOW_STEEP_FULL_DEG) * Math.PI) / 180) ** 2;
const SLOPE_STEPS = 4096;
const SHADE_STEPS = 1024;
const TINT_TOP = TINTS[TINTS.length - 1][0];

/**
 * What paintLandscape looks up for each pixel instead of working it out, so a whole square takes
 * a few hundredths of a second: the height colour for every whole metre, rock and the snow a
 * slope keeps for every slope (by the square of its rise), and the shading for every level of light.
 */
interface Lookups {
  tint: Float32Array;
  rock: Float32Array;
  snow: Float32Array;
  shade: Float32Array;
}
let tables: Lookups | null = null;
function lookups(): Lookups {
  if (tables) return tables;
  const tints = new Float32Array((TINT_TOP + 1) * 3);
  for (let m = 0; m <= TINT_TOP; m++) tints.set(tint(m), m * 3);
  const rock = new Float32Array(SLOPE_STEPS + 1);
  const snow = new Float32Array(SLOPE_STEPS + 1);
  for (let k = 0; k <= SLOPE_STEPS; k++) {
    const deg = slopeDegrees(Math.sqrt((k / SLOPE_STEPS) * RISE2_MAX), 0);
    rock[k] = rockShare(deg);
    snow[k] = snowOnSlope(deg);
  }
  const shades = new Float32Array(SHADE_STEPS + 1);
  for (let k = 0; k <= SHADE_STEPS; k++) shades[k] = shadeOf((k / SHADE_STEPS) * Math.SQRT2);
  return (tables = { tint: tints, rock, snow, shade: shades });
}

/**
 * The ground of the whole square as a picture: `px` × `px` pixels of red, green, blue, alpha, the
 * first row at the north edge (as a canvas wants it). Each pixel has the colour groundColour gives
 * for the grid's height and rise at its middle (both taken between the grid points), to within a
 * shade: the height counts to the metre and the slope in fine steps (see lookups).
 */
export function paintLandscape(grid: HeightGrid, px: number, opts: LandscapeOptions): Uint8ClampedArray<ArrayBuffer> {
  const { n, elev } = grid;
  const { gx, gy } = gradients(grid);
  const { tint: tints, rock: rocks, snow: snows, shade: shades } = lookups();
  const out = new Uint8ClampedArray(px * px * 4);
  const ex = opts.exaggeration;
  const snowFrom = opts.snowline == null ? Infinity : opts.snowline - SNOW_BAND_M / 2;
  const slopeScale = SLOPE_STEPS / RISE2_MAX;
  const [lx, ly, lz] = LIGHT;
  // from the light a spot gets (0 to 1) to its place in the shading table (level ground gets lz)
  const shadeScale = SHADE_STEPS / Math.SQRT2 / lz;
  const [rockR, rockG, rockB] = ROCK;
  const [snowR, snowG, snowB] = SNOW;
  // where each column falls between the grid's columns: the same for every row
  const col = new Int32Array(px);
  const colT = new Float32Array(px);
  for (let x = 0; x < px; x++) {
    const f = Math.min(n - 1.000001, Math.max(0, ((x + 0.5) / px) * (n - 1)));
    col[x] = Math.floor(f);
    colT[x] = f - col[x];
  }
  let o = 0;
  for (let y = 0; y < px; y++) {
    // the picture's first row is the north edge, the grid's first row the south
    const f = Math.min(n - 1.000001, Math.max(0, (1 - (y + 0.5) / px) * (n - 1)));
    const j = Math.floor(f);
    const ty = f - j;
    const row = j * n;
    for (let x = 0; x < px; x++) {
      const a = row + col[x];
      const tx = colT[x];
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;
      const h = elev[a] * w00 + elev[a + 1] * w10 + elev[a + n] * w01 + elev[a + n + 1] * w11;
      const dx = gx[a] * w00 + gx[a + 1] * w10 + gx[a + n] * w01 + gx[a + n + 1] * w11;
      const dy = gy[a] * w00 + gy[a + 1] * w10 + gy[a + n] * w01 + gy[a + n + 1] * w11;

      // height colour, then rock by the real slope
      const t = h > 0 ? (h >= TINT_TOP ? TINT_TOP : (h + 0.5) | 0) * 3 : 0;
      const rise2 = dx * dx + dy * dy;
      const k = rise2 >= RISE2_MAX ? SLOPE_STEPS : (rise2 * slopeScale + 0.5) | 0;
      const rock = rocks[k];
      let r = tints[t] + (rockR - tints[t]) * rock;
      let g = tints[t + 1] + (rockG - tints[t + 1]) * rock;
      let b = tints[t + 2] + (rockB - tints[t + 2]) * rock;
      // snow above the line
      if (h > snowFrom) {
        const u = (h - snowFrom) / SNOW_BAND_M;
        const snow = (u >= 1 ? 1 : u * u * (3 - 2 * u)) * snows[k];
        r += (snowR - r) * snow;
        g += (snowG - g) * snow;
        b += (snowB - b) * snow;
      }
      // shading, by the slope as it is shown
      const nx = -dx * ex;
      const ny = -dy * ex;
      const lit = (nx * lx + ny * ly + lz) / Math.sqrt(nx * nx + ny * ny + 1);
      const s = lit > 0 ? shades[(lit * shadeScale + 0.5) | 0] : shades[0];
      // the array rounds, and keeps each value within 0–255
      out[o] = r * s;
      out[o + 1] = g * s;
      out[o + 2] = b * s;
      out[o + 3] = 255;
      o += 4;
    }
  }
  return out;
}
