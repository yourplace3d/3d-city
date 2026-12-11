/**
 * The "Landscape" look of the ground: the real elevations, coloured the way relief maps colour them.
 *
 * For every point of the ground:
 *  - a colour by its height above sea level (a hypsometric tint: soft green-beige in the lowlands,
 *    olive-khaki, a warm orange-tan and grey-brown higher up), so a town at 300 m and an alpine
 *    valley at 1,600 m differ;
 *  - bare rock where the ground is steep, by its real slope (never the exaggerated one);
 *  - snow above the snow line, less of it on steep faces.
 * That is the picture this module paints. Light and shade are not in it: the 3D view shades the
 * ground, and all that is drawn on it, as a relief map is shaded (shade, below; materials.ts).
 *
 * Nothing is fetched for it: the picture is computed from the height grid the model already has.
 * It is a pure function of that grid, so it can be tested without a browser; cityModel.ts puts it
 * under the map layers (overlay.ts).
 *
 * The colours are those of a printed relief map: clear, not pale, and they get darker with height
 * (see TINTS), so the heights do not rest on telling green from red. None is near the water's blue.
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
  [0, hex('#c4caa6')], // lowlands: a soft green-beige
  [250, hex('#c0c29b')],
  [600, hex('#b9ae88')], // olive-khaki
  [1200, hex('#bb9d78')], // a warm orange-tan
  [1900, hex('#ad957a')],
  [2500, hex('#998c7d')], // grey-brown
];
/** Bare rock, on steep ground. */
export const ROCK: Rgb = hex('#9a948c');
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
 * The shading: a hillshade as on a relief map, lit from the north-west at 45°. It is all the light
 * and shade the Landscape ground gets: the 3D view lights that ground evenly and applies this to
 * it (materials.ts), so nothing is shaded twice and no mountainside falls into one flat shadow.
 *  - Slopes turned from the light get darker, by SHADE_DARK (34 %) at most. Slopes that face it
 *    get lighter: SHADE_LIGHT (16 %) is where that curve levels off, and the lightest ground
 *    there is, a 45° slope that faces the light squarely, comes to 12 %.
 *  - Gentle slopes get their share fast (the two GAINs), so the hills of a town show; steep ones
 *    level off instead of going black, and keep changing a little all the way round.
 */
export const SHADE_DARK = 0.34;
export const SHADE_LIGHT = 0.16;
export const SHADE_DARK_GAIN = 1.6;
export const SHADE_LIGHT_GAIN = 2.5;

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

/** The colour of ground at `elev` metres above sea level, before rock and snow. */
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

/**
 * Snow is for mountains: it stays clear of the houses of a town or village.
 *  - VILLAGE_BUILDINGS, VILLAGE_BAND_M: this many buildings at about the same height (within this
 *    many metres) are a village, or the upper edge of a town. Fewer are huts and lift stations
 *    on a mountain, which may stand in snow.
 *  - SNOW_ABOVE_HOUSES_M: how far above the highest village the snow line stays. Snow comes in
 *    from half of SNOW_BAND_M below the line, so the white begins at least 75 m above it.
 *  - TOWN_BUILDINGS: this many buildings up where the latitude puts the snow are a town, and no
 *    town stands in lasting snow: there the line begins above the town instead (the high
 *    plateaus of Tibet and the Andes, too dry for the snow their latitude suggests). Fewer up
 *    there are a summit station and stay in the snow: they can be freed by hand, with the slider.
 */
export const VILLAGE_BUILDINGS = 20;
export const VILLAGE_BAND_M = 100;
export const SNOW_ABOVE_HOUSES_M = 150;
export const TOWN_BUILDINGS = 200;

/** The snow lines of a place, in metres above sea level: where the line begins, and the lowest it can be set to. */
export interface SnowRange {
  start: number;
  lowest: number;
}

/**
 * The highest house of the highest village: the highest of the first `count` heights (sorted,
 * lowest first) that has VILLAGE_BUILDINGS − 1 others within VILLAGE_BAND_M below it. Null where
 * no houses stand that close together in height.
 */
function villageTop(sorted: ArrayLike<number>, count: number): number | null {
  for (let i = count - 1; i >= VILLAGE_BUILDINGS - 1; i--) if (sorted[i] - sorted[i - VILLAGE_BUILDINGS + 1] <= VILLAGE_BAND_M) return sorted[i];
  return null;
}

/**
 * The snow lines of a place at this latitude whose buildings stand on ground of these heights
 * (metres above sea level; none where no buildings are mapped). The line begins where it is usual
 * at the latitude (defaultSnowline) and can be set down to SNOW_ABOVE_HOUSES_M above the highest
 * village below it: to SNOWLINE_MIN where there is none. Buildings up where the snow begins do
 * not count, unless they are a town: then the line begins above the town, and stays there.
 */
export function snowRange(latDeg: number, houses: ArrayLike<number>): SnowRange {
  const usual = defaultSnowline(latDeg);
  const sorted = Float64Array.from(houses).sort();
  /** the lowest line, on the slider's steps, that stays clear of houses up to `top` */
  const clearOf = (top: number) => Math.min(SNOWLINE_MAX, Math.max(SNOWLINE_MIN, Math.ceil((top + SNOW_ABOVE_HOUSES_M) / SNOWLINE_STEP) * SNOWLINE_STEP));
  // the first `below` houses are the ones the usual line stays clear of; the others stand up where the snow begins
  let below = sorted.length;
  while (below > 0 && sorted[below - 1] + SNOW_ABOVE_HOUSES_M > usual) below--;
  if (sorted.length - below >= TOWN_BUILDINGS) {
    const top = villageTop(sorted, sorted.length);
    if (top != null) {
      const clear = Math.max(usual, clearOf(top));
      return { start: clear, lowest: clear };
    }
  }
  const top = villageTop(sorted, below);
  return { start: usual, lowest: top == null ? SNOWLINE_MIN : clearOf(top) };
}

/**
 * Whether a place has ground for snow: its highest ground reaches the lowest snow line that can
 * be set there. Where it does not (a town in the lowlands), there is no snow and no snow line.
 */
export function hasSnowGround(maxElev: number, lowest: number): boolean {
  return maxElev >= lowest;
}

/** Toward the light: from the north-west, 45° above the horizon (east, north, up), as the scene's sun. */
export const LIGHT: Rgb = [-0.5, 0.5, Math.SQRT1_2];

/**
 * The shading of ground that gets `light` times the light level ground gets: 1 for level ground,
 * up to √2 for a slope that faces the light squarely, below 0 for one turned right away from it.
 * The 3D view works it out for every point it draws (materials.ts), with these same numbers.
 */
export function reliefShade(light: number): number {
  const x = light - 1;
  return 1 + (x < 0 ? SHADE_DARK * Math.tanh(SHADE_DARK_GAIN * x) : SHADE_LIGHT * Math.tanh(SHADE_LIGHT_GAIN * x));
}

/**
 * How much lighter or darker ground is for facing the light or turning from it: 1 on level ground,
 * less on slopes turned away, more on slopes that face it (see SHADE_DARK). The slope counts as
 * steep as it is shown, with the terrain exaggeration. `gx`, `gy`: metres of rise per metre
 * eastward and northward.
 */
export function shade(gx: number, gy: number, exaggeration: number): number {
  const nx = -gx * exaggeration;
  const ny = -gy * exaggeration;
  return reliefShade((nx * LIGHT[0] + ny * LIGHT[1] + LIGHT[2]) / Math.sqrt(nx * nx + ny * ny + 1) / LIGHT[2]);
}

export interface LandscapeOptions {
  /** metres above sea level where the snow begins; null for no snow */
  snowline: number | null;
}

/**
 * The colour of ground at `elev` metres that rises `gx` m per metre eastward and `gy` northward
 * (both at true scale): height tint, then rock, then snow. Red, green, blue, 0–255. Light and
 * shade are not in it: the 3D view adds them (shade).
 */
export function groundColour(elev: number, gx: number, gy: number, opts: LandscapeOptions): [number, number, number] {
  const slope = slopeDegrees(gx, gy);
  const c = tint(elev);
  const rock = rockShare(slope);
  const snow = snowShare(elev, slope, opts.snowline);
  for (let k = 0; k < 3; k++) {
    const v = c[k] + (ROCK[k] - c[k]) * rock;
    c[k] = v + (SNOW[k] - v) * snow;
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
const TINT_TOP = TINTS[TINTS.length - 1][0];

/**
 * What paintLandscape looks up for each pixel instead of working it out, so a whole square takes
 * a few hundredths of a second: the height colour for every whole metre, and rock and the snow a
 * slope keeps for every slope (by the square of its rise).
 */
interface Lookups {
  tint: Float32Array;
  rock: Float32Array;
  snow: Float32Array;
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
  return (tables = { tint: tints, rock, snow });
}

/**
 * The ground of the whole square as a picture: `px` × `px` pixels of red, green, blue, alpha, the
 * first row at the north edge (as a canvas wants it). Each pixel has the colour groundColour gives
 * for the grid's height and rise at its middle (both taken between the grid points), to within one
 * step of a colour: the height counts to the metre and the slope in fine steps (see lookups).
 */
export function paintLandscape(grid: HeightGrid, px: number, opts: LandscapeOptions): Uint8ClampedArray<ArrayBuffer> {
  const { n, elev } = grid;
  const { gx, gy } = gradients(grid);
  const { tint: tints, rock: rocks, snow: snows } = lookups();
  const out = new Uint8ClampedArray(px * px * 4);
  const snowFrom = opts.snowline == null ? Infinity : opts.snowline - SNOW_BAND_M / 2;
  const slopeScale = SLOPE_STEPS / RISE2_MAX;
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
      // the array rounds, and keeps each value within 0–255
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = 255;
      o += 4;
    }
  }
  return out;
}
