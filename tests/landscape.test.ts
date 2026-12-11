import { describe, expect, it } from 'vitest';
import type { HeightGrid } from '../src/geo/terrain';
import {
  defaultSnowline,
  gradients,
  groundColour,
  hasSnowGround,
  landscapePixels,
  LIGHT,
  paintLandscape,
  reliefShade,
  ROCK,
  rockShare,
  shade,
  SHADE_DARK,
  SHADE_DARK_GAIN,
  SHADE_LIGHT,
  SHADE_LIGHT_GAIN,
  slopeDegrees,
  SNOW,
  SNOW_ABOVE_HOUSES_M,
  SNOW_BAND_M,
  SNOWLINE_MAX,
  SNOWLINE_MIN,
  SNOWLINE_STEP,
  snowRange,
  snowShare,
  TOWN_BUILDINGS,
  VILLAGE_BAND_M,
  VILLAGE_BUILDINGS,
  tint,
  TINTS,
} from '../src/scene/landscape';
import { LAND_COVER_ON_LANDSCAPE, LANDSCAPE_PALETTE, PALETTE } from '../src/scene/overlay';
import { decodeState, DEFAULT_STATE, encodeState, type ViewState } from '../src/state';

/** A grid whose height is f(metres east, metres north) from the south-west corner. */
function grid(n: number, sizeM: number, f: (e: number, nm: number) => number): HeightGrid {
  const elev = new Float32Array(n * n);
  const step = sizeM / (n - 1);
  let min = Infinity;
  let max = -Infinity;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const v = f(i * step, j * step);
      elev[j * n + i] = v;
      min = Math.min(min, v);
      max = Math.max(max, v);
    }
  }
  return { n, sizeM, elev, min, max, zoom: 14 };
}

const tan = (deg: number) => Math.tan((deg * Math.PI) / 180);
/** How light a colour looks, 0–1 (relative luminance, as WCAG defines it). */
const luminance = ([r, g, b]: readonly number[]) => {
  const lin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const pixel = (rgba: Uint8ClampedArray, px: number, x: number, y: number) => [...rgba.subarray((y * px + x) * 4, (y * px + x) * 4 + 4)];
const NO_SNOW = { snowline: null };
const rgb = (hex: string) => {
  const v = Number.parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
};
/** The height of the last colour stop: from there up the colour stays. */
const TOP = TINTS[TINTS.length - 1][0];

describe('slope', () => {
  it('measures a plane tilted by 30° as 30°, whichever way it faces', () => {
    const rise = tan(30);
    expect(slopeDegrees(rise, 0)).toBeCloseTo(30, 6);
    expect(slopeDegrees(0, -rise)).toBeCloseTo(30, 6);
    expect(slopeDegrees(rise * Math.SQRT1_2, rise * Math.SQRT1_2)).toBeCloseTo(30, 6);
    expect(slopeDegrees(0, 0)).toBe(0);
  });

  it('finds the rise of a tilted grid at every point, the edges included', () => {
    // 30° up toward the east, and falling 1 m in 10 toward the north
    const g = grid(9, 800, (e, nm) => 500 + e * tan(30) - nm * 0.1);
    const { gx, gy } = gradients(g);
    for (let k = 0; k < g.n * g.n; k++) {
      expect(gx[k]).toBeCloseTo(tan(30), 4);
      expect(gy[k]).toBeCloseTo(-0.1, 4);
    }
    expect(slopeDegrees(gx[40], 0)).toBeCloseTo(30, 3);
  });

  it('takes the slope at true scale: the same hill on a larger square is gentler', () => {
    const steep = gradients(grid(5, 400, (e) => e));
    const gentle = gradients(grid(5, 4000, (e) => e / 10));
    expect(slopeDegrees(steep.gx[12], steep.gy[12])).toBeCloseTo(45, 4);
    expect(slopeDegrees(gentle.gx[12], gentle.gy[12])).toBeCloseTo(5.71, 2);
  });
});

describe('height colours', () => {
  it('change steadily with height: no jumps, and the same colour never comes twice', () => {
    let last = tint(-50);
    const seen = new Set<string>();
    for (let h = 0; h <= TOP + 200; h += 10) {
      const c = tint(h);
      // 10 m of height never moves a colour by more than a shade
      for (let k = 0; k < 3; k++) expect(Math.abs(c[k] - last[k])).toBeLessThan(1.5);
      if (h > 0 && h <= TOP) {
        const key = c.map((v) => v.toFixed(2)).join();
        expect(seen.has(key), `${h} m`).toBe(false);
        seen.add(key);
      }
      last = c;
    }
  });

  it('get darker with every step up, so the heights read without telling hues apart', () => {
    let last = luminance(tint(0));
    for (let h = 50; h <= TOP; h += 50) {
      const l = luminance(tint(h));
      expect(l, `${h} m`).toBeLessThan(last);
      last = l;
    }
    // and each named stop is clearly darker than the one below
    const stops = TINTS.map(([, c]) => luminance(c));
    for (let k = 1; k < stops.length; k++) expect(stops[k - 1] - stops[k], `stop ${k}`).toBeGreaterThan(0.04);
  });

  it('are in metres above sea level, not stretched over the square', () => {
    for (const [h, c] of TINTS) expect(tint(h)).toEqual([...c]);
    const [[h0, c0], [h1, c1]] = [TINTS[2], TINTS[3]];
    expect(tint((h0 + h1) / 2)).toEqual(c0.map((v, k) => (v + c1[k]) / 2));
    // below the sea and above the last stop the colour stays
    expect(tint(-400)).toEqual(tint(0));
    expect(tint(8000)).toEqual(tint(TOP));
    expect(tint(Number.NaN)).toEqual(tint(0));
  });

  it('are the clear colours of a relief map, none of them pale or loud', () => {
    for (const [h, c] of TINTS) {
      const [r, g, b] = c;
      // not pale: well below white; not dark either
      expect(luminance(c), `${h} m`).toBeLessThan(0.62);
      expect(luminance(c), `${h} m`).toBeGreaterThan(0.2);
      // a colour, not a grey; but a muted one
      expect(Math.max(r, g, b) - Math.min(r, g, b), `${h} m`).toBeGreaterThan(25);
      expect(Math.max(r, g, b) - Math.min(r, g, b), `${h} m`).toBeLessThan(70);
    }
  });

  it('keep clear of the water’s blue, in both looks', () => {
    for (const water of [PALETTE.water, LANDSCAPE_PALETTE.water!]) {
      const [wr, , wb] = rgb(water);
      expect(wb).toBeGreaterThan(wr + 40); // the water is blue: much more blue than red
    }
    // never bluish: blue is the weakest of the three, in ground, rock and snow alike
    for (const [r, g, b] of [...TINTS.map(([, x]) => x), ROCK, SNOW]) expect(b <= r && b <= g).toBe(true);
  });
});

describe('the map layers on the Landscape ground', () => {
  const over = (top: string, under: readonly number[]) => rgb(top).map((v, k) => LAND_COVER_ON_LANDSCAPE * v + (1 - LAND_COVER_ON_LANDSCAPE) * under[k]);

  it('have a water that stands out from every height colour, and from snow', () => {
    const water = rgb(LANDSCAPE_PALETTE.water!);
    for (const c of [...TINTS.map(([, x]) => x), ROCK, SNOW]) {
      // told apart by blue against yellow, which red-green colour blindness leaves alone
      expect(water[2] - water[0] - (c[2] - c[0])).toBeGreaterThan(80);
    }
    // deeper than the water of the plain look
    expect(luminance(water)).toBeLessThan(luminance(rgb(PALETTE.water)) - 0.15);
  });

  it('show woods darker than parks, and both darker than the ground they lie on', () => {
    for (const [h, ground] of TINTS) {
      const park = over(LANDSCAPE_PALETTE.green!, ground);
      const wood = over(LANDSCAPE_PALETTE.forest!, ground);
      expect(luminance(wood), `woods at ${h} m`).toBeLessThan(luminance(park));
      // up to the tree line: darker than the ground, so they show without their green
      if (h <= 1900) expect(luminance(wood), `woods at ${h} m`).toBeLessThan(luminance(ground) - 0.02);
      if (h <= 600) expect(luminance(park), `parks at ${h} m`).toBeLessThan(luminance(ground));
    }
  });

  it('leave roads, squares, sand and paths as in the plain look', () => {
    expect(Object.keys(LANDSCAPE_PALETTE).sort()).toEqual(['farmland', 'forest', 'green', 'water']);
  });
});

describe('rock', () => {
  it('shows from 30° and covers the ground from 45°', () => {
    expect(rockShare(0)).toBe(0);
    expect(rockShare(30)).toBe(0);
    expect(rockShare(37.5)).toBeCloseTo(0.5, 6);
    expect(rockShare(45)).toBe(1);
    expect(rockShare(80)).toBe(1);
    for (let d = 30; d < 45; d++) expect(rockShare(d + 1)).toBeGreaterThan(rockShare(d));
  });

  it('replaces the height colour on a steep face', () => {
    const face = groundColour(900, tan(50), 0, NO_SNOW);
    for (let k = 0; k < 3; k++) expect(face[k]).toBeCloseTo(ROCK[k], 6);
  });
});

describe('snow', () => {
  it('lies above the snow line only', () => {
    expect(snowShare(2000, 0, 3000)).toBe(0);
    expect(snowShare(2900, 0, 3000)).toBe(0);
    expect(snowShare(3000, 0, 3000)).toBeCloseTo(0.5, 6);
    expect(snowShare(3100, 0, 3000)).toBe(1);
    expect(snowShare(4500, 0, 3000)).toBe(1);
    // the line is a band about 150 m high, and the snow grows through it
    for (let h = 2930; h < 3070; h += 10) expect(snowShare(h + 10, 0, 3000)).toBeGreaterThan(snowShare(h, 0, 3000));
  });

  it('covers level ground well above the line, and less of a steep face', () => {
    expect(snowShare(3800, 0, 3000)).toBe(1);
    expect(snowShare(3800, 60, 3000)).toBeLessThan(snowShare(3800, 0, 3000));
    expect(snowShare(3800, 60, 3000)).toBeCloseTo(0.3, 6);
    expect(snowShare(3800, 45, 3000)).toBeLessThan(1);
    expect(snowShare(3800, 45, 3000)).toBeGreaterThan(snowShare(3800, 60, 3000));
    expect(snowShare(3800, 30, 3000)).toBe(1);
  });

  it('can be turned off', () => {
    expect(snowShare(8000, 0, null)).toBe(0);
    expect(groundColour(5000, 0, 0, NO_SNOW)).toEqual(tint(5000));
  });

  it('turns level high ground white', () => {
    const c = groundColour(3600, 0, 0, { snowline: 3000 });
    expect(c).toEqual([...SNOW]);
    expect(luminance(c)).toBeGreaterThan(luminance(tint(0)));
  });

  it('begins near 3,000 m at 45°, lower toward the poles and higher toward the equator', () => {
    expect(defaultSnowline(45)).toBe(3000);
    expect(defaultSnowline(46)).toBe(2900); // the Alps
    expect(defaultSnowline(62)).toBe(1300); // southern Norway
    expect(defaultSnowline(36)).toBe(3900);
    expect(defaultSnowline(-45)).toBe(defaultSnowline(45));
    for (let lat = 0; lat < 85; lat++) {
      const here = defaultSnowline(lat);
      expect(here).toBeGreaterThanOrEqual(defaultSnowline(lat + 1));
      // always a line the slider can show
      expect(here).toBeGreaterThanOrEqual(SNOWLINE_MIN);
      expect(here).toBeLessThanOrEqual(SNOWLINE_MAX);
      expect(here % SNOWLINE_STEP).toBe(0);
    }
    // it stops rising in the tropics, and never drops below the lowest line that can be chosen
    expect(defaultSnowline(0)).toBe(5000);
    expect(defaultSnowline(20)).toBe(5000);
    expect(defaultSnowline(78)).toBe(SNOWLINE_MIN);
  });
});

describe('snow and houses', () => {
  /** n houses on ground spread evenly from `low` to `high` */
  const houses = (n: number, low: number, high: number): number[] => Array.from({ length: n }, (_, k) => low + ((high - low) * k) / Math.max(1, n - 1));
  const ZERMATT = 46.02;
  const STUTTGART = 48.78;
  const FREE = SNOWLINE_MIN;

  it('begins where the latitude puts it and can be set down to 1,000 m where there are no houses', () => {
    expect(snowRange(ZERMATT, [])).toEqual({ start: 2900, lowest: FREE });
    expect(snowRange(STUTTGART, [])).toEqual({ start: 2600, lowest: FREE });
  });

  it('lets huts and a summit station stand in snow: they are not a village', () => {
    // a hut at 3,260 m and a bivouac at 4,003 m on a mountain whose snow begins at 2,900 m
    expect(snowRange(ZERMATT, [3260, 4003])).toEqual({ start: 2900, lowest: FREE });
    // fewer than a village's worth of buildings, below the snow and close together
    expect(snowRange(ZERMATT, houses(VILLAGE_BUILDINGS - 1, 2000, 2050))).toEqual({ start: 2900, lowest: FREE });
    // more of them, but strung out over a mountainside: never twenty within 100 m of height
    expect(snowRange(ZERMATT, houses(60, 1900, 2800))).toEqual({ start: 2900, lowest: FREE });
    // a summit station of thirty buildings at 2,950 m, where the snow begins at 2,800 m
    expect(snowRange(47.42, houses(30, 2940, 2962))).toEqual({ start: 2800, lowest: FREE });
    // and with a village far below it, only the village counts
    expect(snowRange(47.42, [...houses(400, 960, 1050), ...houses(30, 2940, 2962)])).toEqual({ start: 2800, lowest: 1200 });
  });

  it('cannot be set down among the houses of a village', () => {
    // a village from 1,600 to 1,750 m: the line stops 150 m above its highest house, on the slider's next step
    const village = houses(1000, 1600, 1750);
    const r = snowRange(ZERMATT, village);
    expect(r).toEqual({ start: 2900, lowest: 1900 });
    // at that line the white begins at least 75 m above every house
    expect(r.lowest - SNOW_BAND_M / 2).toBeGreaterThanOrEqual(1750 + SNOW_ABOVE_HOUSES_M - SNOW_BAND_M / 2);
    for (const h of village) expect(snowShare(h, 0, r.lowest)).toBe(0);
    // a village is twenty houses at about the same height: this one counts, one house fewer does not
    expect(snowRange(ZERMATT, houses(VILLAGE_BUILDINGS, 2050, 2050 + VILLAGE_BAND_M)).lowest).toBe(2300);
    expect(snowRange(ZERMATT, houses(VILLAGE_BUILDINGS, 2050, 2050 + VILLAGE_BAND_M + 6)).lowest).toBe(FREE);
  });

  it('does not count a few huts above the village, and does count a hamlet', () => {
    const village = houses(500, 1600, 1750);
    const huts = [2300, 2580, 3100, 3260];
    expect(snowRange(ZERMATT, [...village, ...huts])).toEqual(snowRange(ZERMATT, village));
    // a hamlet of 25 houses from 2,050 to 2,150 m above it: the line stays clear of the hamlet too
    const hamlet = houses(25, 2050, 2150);
    const r = snowRange(ZERMATT, [...village, ...hamlet, ...huts]);
    expect(r).toEqual({ start: 2900, lowest: 2300 });
    for (const h of [...village, ...hamlet]) expect(snowShare(h, 0, r.lowest)).toBe(0);
    // the upper edge of a town: houses thinning out up a slope count as far up as twenty stand within 100 m of height
    const slope = [...houses(2000, 940, 1100), ...houses(60, 1100, 1400), ...houses(12, 1400, 1700)];
    // sixty houses over 300 m are twenty in every 100 m: the edge is at 1,400 m; the twelve above are farms on their own
    expect(snowRange(46.62, slope)).toEqual({ start: 2800, lowest: 1600 });
  });

  it('is on the slider’s steps, between the lowest and the highest line there is', () => {
    for (const [lat, low, high, n] of [[46, 0, 30, 4000], [46, 1600, 1750, 800], [30, 4480, 4530, 3000], [-16.5, 3600, 4100, 9000], [69.6, 0, 120, 600], [46, 1845, 1850, 25], [80, 0, 900, 4000], [0, 5200, 5990, 4000]] as const) {
      const r = snowRange(lat, houses(n, low, high));
      for (const v of [r.start, r.lowest]) {
        expect(v % SNOWLINE_STEP).toBe(0);
        expect(v).toBeGreaterThanOrEqual(SNOWLINE_MIN);
        expect(v).toBeLessThanOrEqual(SNOWLINE_MAX);
      }
      expect(r.lowest).toBeLessThanOrEqual(r.start);
    }
    // 150 m above 1,850 m is a step itself: 2,000 m; a metre higher takes the next one
    expect(snowRange(46, houses(25, 1850, 1850)).lowest).toBe(2000);
    expect(snowRange(46, houses(25, 1851, 1851)).lowest).toBe(2100);
    // a village just under the line the snow begins at: that line is the lowest there is
    expect(snowRange(46, houses(25, 2700, 2750))).toEqual({ start: 2900, lowest: 2900 });
  });

  it('does not begin among the houses of a town on a high plateau', () => {
    // a town at 4,500 m at 31.5° N: the latitude alone would put the snow at 4,400 m, below it
    const town = houses(TOWN_BUILDINGS * 5, 4480, 4530);
    expect(defaultSnowline(31.5)).toBe(4400);
    const r = snowRange(31.5, town);
    expect(r).toEqual({ start: 4700, lowest: 4700 });
    for (const h of town) expect(snowShare(h, 0, r.start)).toBe(0);
    // as few as a town's worth of houses up there lift the line; one fewer is a station in the snow
    expect(snowRange(31.5, houses(TOWN_BUILDINGS, 4480, 4530))).toEqual({ start: 4700, lowest: 4700 });
    expect(snowRange(31.5, houses(TOWN_BUILDINGS - 1, 4480, 4530))).toEqual({ start: 4400, lowest: FREE });
    // a town that reaches up to the line from below is kept clear to its highest houses
    const climbing = houses(3000, 3900, 4380);
    expect(snowRange(31.5, climbing)).toEqual({ start: 4600, lowest: 4600 });
  });

  it('leaves a town in the lowlands without ground for snow, and a mountain with it', () => {
    // Stuttgart: houses up to 361 m, ground up to 362 m; the lowest line there is lies at 1,000 m
    const stuttgart = snowRange(STUTTGART, houses(5588, 240, 361));
    expect(stuttgart).toEqual({ start: 2600, lowest: SNOWLINE_MIN });
    expect(hasSnowGround(362, stuttgart.lowest)).toBe(false);
    // Innsbruck, 4 km: houses up to 928 m on the slope, ground up to 971 m
    const innsbruck = snowRange(47.27, [...houses(9000, 565, 700), ...houses(400, 700, 928)]);
    expect(innsbruck).toEqual({ start: 2800, lowest: 1100 });
    expect(hasSnowGround(971, innsbruck.lowest)).toBe(false);
    // a village under a mountain: ground up to 2,461 m, the line can be set down to 1,900 m
    expect(hasSnowGround(2461, snowRange(ZERMATT, houses(1000, 1600, 1750)).lowest)).toBe(true);
    // the Matterhorn: no village, ground up to 4,354 m
    expect(hasSnowGround(4354, snowRange(45.98, [2784, 3225, 3260, 3887]).lowest)).toBe(true);
    // a city high in the tropics that fills its valley to the rim: no ground above its houses
    const laPaz = snowRange(-16.5, houses(2800, 3450, 3975));
    expect(laPaz).toEqual({ start: 5000, lowest: 4200 });
    expect(hasSnowGround(4091, laPaz.lowest)).toBe(false);
  });
});

describe('shading', () => {
  /** A slope of `deg` degrees as shown, facing `turn` degrees away from the light (0: toward it). */
  const slope = (deg: number, turn: number) => {
    // the light comes from the north-west: 135° from east, counter-clockwise
    const facing = ((135 + turn) * Math.PI) / 180;
    // ground that faces a direction falls toward it: it rises the other way
    return [-tan(deg) * Math.cos(facing), -tan(deg) * Math.sin(facing)] as const;
  };

  it('leaves level ground as it is, at any exaggeration', () => {
    for (const ex of [1, 1.5, 3, 5]) expect(shade(0, 0, ex)).toBe(1);
    expect(reliefShade(1)).toBe(1);
  });

  it('comes from the north-west, 45° up: slopes facing it are lighter, slopes turned away darker', () => {
    expect(LIGHT[0]).toBeLessThan(0); // from the west
    expect(LIGHT[1]).toBeGreaterThan(0); // and the north
    expect(Math.hypot(...LIGHT)).toBeCloseTo(1, 9);
    expect(LIGHT[2]).toBeCloseTo(Math.SQRT1_2, 9);
    // ground rising toward the south-east faces north-west
    const facing = shade(0.3, -0.3, 1);
    const away = shade(-0.3, 0.3, 1);
    expect(facing).toBeGreaterThan(1);
    expect(away).toBeLessThan(1);
    // the same slopes, named by the way they face
    const deg = (Math.atan(0.3 * Math.SQRT2) * 180) / Math.PI;
    expect(slope(deg, 0)[0]).toBeCloseTo(0.3, 9);
    expect(slope(deg, 0)[1]).toBeCloseTo(-0.3, 9);
    expect(shade(...slope(deg, 0), 1)).toBeCloseTo(facing, 9);
    expect(shade(...slope(deg, 180), 1)).toBeCloseTo(away, 9);
    // across the light, a slope is only a little darker
    expect(shade(0.3, 0.3, 1)).toBeLessThan(1);
    expect(shade(0.3, 0.3, 1)).toBeGreaterThan(away);
  });

  it('darkens by 34 % at most and lightens by 12 % at most', () => {
    expect(SHADE_DARK).toBeCloseTo(0.34, 9);
    expect(SHADE_LIGHT).toBeCloseTo(0.16, 9);
    // the lightest ground there is faces the light squarely, 45° steep: it gets √2 times the light
    // of level ground. The curve levels off at SHADE_LIGHT, and this slope is as far as ground gets
    const lightest = shade(...slope(45, 0), 1);
    expect(lightest).toBeCloseTo(reliefShade(Math.SQRT2), 9);
    expect(lightest).toBeCloseTo(1.124, 3);
    for (const ex of [1, 2, 5]) {
      for (let a = 0; a < 360; a += 15) {
        for (const rise of [0.05, 0.4, 1, 4]) {
          const s = shade(rise * Math.cos((a * Math.PI) / 180), rise * Math.sin((a * Math.PI) / 180), ex);
          expect(s).toBeGreaterThan(1 - SHADE_DARK);
          expect(s).toBeLessThanOrEqual(lightest + 1e-9);
        }
      }
    }
    // steeper than 45°, a slope that faces the light gets less of it again
    expect(shade(...slope(60, 0), 1)).toBeLessThan(lightest);
    expect(shade(...slope(30, 0), 1)).toBeLessThan(lightest);
    // a cliff turned right away comes close to the most
    expect(shade(...slope(80, 180), 1)).toBeLessThan(1 - SHADE_DARK * 0.97);
  });

  it('shows gentle ground clearly: a street that climbs 5 % is about 3 % darker or 2 % lighter', () => {
    const away = shade(...slope(Math.atan(0.05) * (180 / Math.PI), 180), 1);
    const toward = shade(...slope(Math.atan(0.05) * (180 / Math.PI), 0), 1);
    expect(1 - away).toBeGreaterThan(0.02);
    expect(1 - away).toBeLessThan(0.04);
    expect(toward - 1).toBeGreaterThan(0.012);
    expect(toward - 1).toBeLessThan(0.03);
    // near level ground the shading grows with the light, as fast as the two gains say
    const d = 1e-4;
    expect((1 - reliefShade(1 - d)) / d).toBeCloseTo(SHADE_DARK * SHADE_DARK_GAIN, 3);
    expect((reliefShade(1 + d) - 1) / d).toBeCloseTo(SHADE_LIGHT * SHADE_LIGHT_GAIN, 3);
  });

  it('keeps changing all the way round, so a mountainside turned from the light is not one flat shadow', () => {
    // the more light, the lighter: over the whole range, slopes the light cannot reach included
    let last = -Infinity;
    for (let light = -Math.SQRT2; light <= Math.SQRT2; light += 0.01) {
      const s = reliefShade(light);
      expect(s, `light ${light.toFixed(2)}`).toBeGreaterThan(last);
      last = s;
    }
    // a 50° face turned right away, half away and across the light: three different tones
    const [right, half, across] = [180, 135, 90].map((turn) => shade(...slope(50, turn), 1));
    expect(half - right).toBeGreaterThan(0.004);
    expect(across - half).toBeGreaterThan(0.05);
  });

  it('follows the terrain exaggeration', () => {
    expect(shade(-0.05, 0.05, 3)).toBeLessThan(shade(-0.05, 0.05, 1));
    expect(shade(0.05, -0.05, 3)).toBeGreaterThan(shade(0.05, -0.05, 1));
  });

  it('is not in the ground picture: that has the colours only, whatever the slope faces', () => {
    // 20° of real slope is no rock; turned to the light or away, the picture's colour is the height's
    const base = tint(500);
    for (const turn of [0, 90, 180]) expect(groundColour(500, ...slope(20, turn), NO_SNOW)).toEqual(base);
  });
});

describe('the ground picture', () => {
  it('is the same everywhere on a flat grid', () => {
    const px = 32;
    const rgba = paintLandscape(grid(17, 2000, () => 320), px, { snowline: 3000 });
    const first = pixel(rgba, px, 0, 0);
    expect(first).toEqual([...tint(320).map(Math.round), 255]);
    for (let y = 0; y < px; y++) for (let x = 0; x < px; x++) expect(pixel(rgba, px, x, y)).toEqual(first);
  });

  it('has a pixel for every spot, opaque, with north at the top and east on the right', () => {
    const px = 16;
    // gentle ground (no rock): 100 m in the south, 2,300 m in the north
    const north = paintLandscape(grid(9, 100000, (_e, nm) => 100 + nm * 0.022), px, NO_SNOW);
    expect(north.length).toBe(px * px * 4);
    for (let k = 3; k < north.length; k += 4) expect(north[k]).toBe(255);
    // higher is darker: the top row is the north
    expect(luminance(pixel(north, px, 8, 0))).toBeLessThan(luminance(pixel(north, px, 8, px - 1)));
    expect(pixel(north, px, 0, 5)).toEqual(pixel(north, px, px - 1, 5));
    // and the same toward the east: the last column
    const east = paintLandscape(grid(9, 100000, (e) => 100 + e * 0.022), px, NO_SNOW);
    expect(luminance(pixel(east, px, px - 1, 8))).toBeLessThan(luminance(pixel(east, px, 0, 8)));
    expect(pixel(east, px, 5, 0)).toEqual(pixel(east, px, 5, px - 1));
  });

  it('takes each pixel’s height from the grid between its points', () => {
    const px = 8;
    // a gentle ramp from 0 m in the west to 1,600 m in the east
    const rgba = paintLandscape(grid(5, 16000, (e) => e / 10), px, NO_SNOW);
    for (let x = 0; x < px; x++) {
      const want = tint(((x + 0.5) / px) * 1600);
      const got = pixel(rgba, px, x, 3);
      for (let k = 0; k < 3; k++) expect(Math.abs(got[k] - want[k])).toBeLessThanOrEqual(1);
    }
  });

  it('gives every pixel the colour of its spot, to within a shade', () => {
    // mountains with every slope and height in them, snow line in the middle
    const n = 33;
    const g = grid(n, 3000, (e, nm) => 1500 + 1100 * Math.sin(e / 310) * Math.cos(nm / 270) + 300 * Math.sin((e + nm) / 90));
    const { gx, gy } = gradients(g);
    const px = 96;
    for (const opts of [{ snowline: 1300 }, { snowline: null }]) {
      const rgba = paintLandscape(g, px, opts);
      let rocky = 0;
      let snowy = 0;
      for (let y = 0; y < px; y += 2) {
        for (let x = 0; x < px; x += 2) {
          // the spot between the grid points, as sampleGrid finds it
          const fx = ((x + 0.5) / px) * (n - 1);
          const fy = (1 - (y + 0.5) / px) * (n - 1);
          const [i, j] = [Math.floor(fx), Math.floor(fy)];
          const [tx, ty] = [fx - i, fy - j];
          const at = (v: Float32Array) => (v[j * n + i] * (1 - tx) + v[j * n + i + 1] * tx) * (1 - ty) + (v[(j + 1) * n + i] * (1 - tx) + v[(j + 1) * n + i + 1] * tx) * ty;
          const [h, dx, dy] = [at(g.elev), at(gx), at(gy)];
          const want = groundColour(h, dx, dy, opts);
          const got = pixel(rgba, px, x, y);
          for (let k = 0; k < 3; k++) expect(Math.abs(got[k] - want[k]), `${x},${y}`).toBeLessThanOrEqual(1);
          if (rockShare(slopeDegrees(dx, dy)) > 0.5) rocky++;
          if (snowShare(h, slopeDegrees(dx, dy), opts.snowline) > 0.5) snowy++;
        }
      }
      // the test ground has both in it
      expect(rocky).toBeGreaterThan(20);
      if (opts.snowline != null) expect(snowy).toBeGreaterThan(20);
    }
  });

  it('shows snow on the heights and rock on the steep side of a mountain', () => {
    const px = 64;
    // a ridge along the north–south axis: 2,000 m at the west and east edges, 3,600 m on top, 58° sides
    const g = grid(65, 2000, (e) => 3600 - Math.abs(e - 1000) * 1.6);
    const rgba = paintLandscape(g, px, { snowline: 3000 });
    const top = pixel(rgba, px, 32, 32);
    const low = pixel(rgba, px, 2, 32);
    // the foot of the ridge is below the snow line and steep: rock, no snow
    expect(low.slice(0, 3)).toEqual([...ROCK]);
    // near the top there is snow, though less than on level ground: lighter than rock, darker than snow
    expect(luminance(top)).toBeGreaterThan(luminance(low));
  });

  it('is four pixels to a grid cell, up to the size the map picture has', () => {
    const cells = (n: number) => grid(n, 1000, () => 0);
    expect(landscapePixels(cells(257), 4096)).toBe(1024);
    expect(landscapePixels(cells(385), 4096)).toBe(1536);
    expect(landscapePixels(cells(385), 1024)).toBe(1024);
  });
});

describe('the ground in a link', () => {
  const base: ViewState = { ...DEFAULT_STATE, center: { lat: 46.02, lon: 7.75 } };

  it('keeps the Landscape look and a chosen snow line', () => {
    const s: ViewState = { ...base, ground: 'landscape', snowline: 2400 };
    const hash = encodeState(s);
    expect(hash).toContain('gr=landscape');
    expect(hash).toContain('sn=2400');
    expect(decodeState(`#${hash}`)).toEqual(s);
    // no snow is a choice too
    const off: ViewState = { ...base, ground: 'landscape', snowline: 'off' };
    expect(encodeState(off)).toContain('sn=off');
    expect(decodeState(`#${encodeState(off)}`)).toEqual(off);
  });

  it('leaves the snow line to the latitude until one is chosen', () => {
    const s: ViewState = { ...base, ground: 'landscape' };
    expect(encodeState(s)).toContain('gr=landscape');
    expect(encodeState(s)).not.toContain('sn=');
    expect(decodeState(`#${encodeState(s)}`).snowline).toBeNull();
  });

  it('opens an older link, and any link without the key, as Plain', () => {
    const old = decodeState('#lat=48.77650&lon=9.17720&km=2&ex=1.5&st=sand');
    expect(old.ground).toBe('plain');
    expect(old.snowline).toBeNull();
    expect(decodeState('#lat=1&lon=2&gr=moon').ground).toBe('plain');
    // Plain is not written, and neither is a snow line nobody sees
    expect(encodeState(base)).toBe('lat=46.02000&lon=7.75000&km=2&ex=1.5');
    expect(encodeState({ ...base, snowline: 2000 })).not.toContain('sn=');
    // a link without the key turns Landscape off again on a page that had it
    expect(decodeState('#lat=1&lon=2', { ...base, ground: 'landscape', snowline: 1800 }).ground).toBe('plain');
  });

  it('drops a snow line that makes no sense, and puts one on the slider’s steps', () => {
    const snow = (v: string) => decodeState(`#lat=1&lon=2&gr=landscape&sn=${v}`).snowline;
    expect(snow('abc')).toBeNull();
    expect(snow('')).toBeNull();
    expect(snow('2449')).toBe(2400);
    expect(snow('50')).toBe(SNOWLINE_MIN);
    expect(snow('99999')).toBe(SNOWLINE_MAX);
    expect(snow('off')).toBe('off');
  });
});
