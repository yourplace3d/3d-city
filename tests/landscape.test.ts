import { describe, expect, it } from 'vitest';
import type { HeightGrid } from '../src/geo/terrain';
import {
  defaultSnowline,
  gradients,
  groundColour,
  landscapePixels,
  paintLandscape,
  ROCK,
  rockShare,
  shade,
  SHADE_GAIN,
  SHADE_STRENGTH,
  slopeDegrees,
  SNOW,
  SNOWLINE_MAX,
  SNOWLINE_MIN,
  SNOWLINE_STEP,
  snowShare,
  tint,
  TINTS,
} from '../src/scene/landscape';
import { PALETTE } from '../src/scene/overlay';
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
const NO_SNOW = { exaggeration: 1.5, snowline: null };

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
    for (let h = 0; h <= 2600; h += 10) {
      const c = tint(h);
      // 10 m of height never moves a colour by more than a shade
      for (let k = 0; k < 3; k++) expect(Math.abs(c[k] - last[k])).toBeLessThan(1.5);
      if (h > 0 && h <= 2400) {
        const key = c.map((v) => v.toFixed(2)).join();
        expect(seen.has(key), `${h} m`).toBe(false);
        seen.add(key);
      }
      last = c;
    }
  });

  it('get darker with every step up, so the heights read without telling hues apart', () => {
    let last = luminance(tint(0));
    for (let h = 50; h <= 2400; h += 50) {
      const l = luminance(tint(h));
      expect(l, `${h} m`).toBeLessThan(last);
      last = l;
    }
    // and each named stop is clearly darker than the one below, the lowland pair aside
    const stops = TINTS.map(([, c]) => luminance(c));
    for (let k = 2; k < stops.length; k++) expect(stops[k - 1] - stops[k]).toBeGreaterThan(0.04);
  });

  it('are in metres above sea level, not stretched over the square', () => {
    expect(tint(0)).toEqual([...TINTS[0][1]]);
    expect(tint(800)).toEqual([...TINTS[2][1]]);
    expect(tint(1200)).toEqual(TINTS[2][1].map((v, k) => (v + TINTS[3][1][k]) / 2));
    // below the sea and above the last stop the colour stays
    expect(tint(-400)).toEqual(tint(0));
    expect(tint(8000)).toEqual(tint(2400));
    expect(tint(Number.NaN)).toEqual(tint(0));
  });

  it('are muted and keep clear of the water’s blue', () => {
    const water = Number.parseInt(PALETTE.water.slice(1), 16);
    const [wr, , wb] = [(water >> 16) & 255, (water >> 8) & 255, water & 255];
    expect(wb).toBeGreaterThan(wr); // the water is blue: more blue than red
    for (const c of [...TINTS.map(([, x]) => x), ROCK, SNOW]) {
      const [r, g, b] = c;
      // never bluish: blue is the weakest of the three, or the colour is a near-neutral grey or white
      expect(b <= r && b <= g).toBe(true);
      // muted: the strongest and the weakest channel stay close
      expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(70);
    }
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
    const face = groundColour(900, tan(50), 0, { exaggeration: 1, snowline: null });
    const s = shade(tan(50), 0, 1);
    for (let k = 0; k < 3; k++) expect(face[k]).toBeCloseTo(ROCK[k] * s, 6);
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
    const c = groundColour(3600, 0, 0, { exaggeration: 1.5, snowline: 3000 });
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

describe('shading', () => {
  it('leaves level ground as it is, at any exaggeration', () => {
    for (const ex of [1, 1.5, 3, 5]) expect(shade(0, 0, ex)).toBe(1);
  });

  it('is the same everywhere on a flat grid', () => {
    const px = 32;
    const rgba = paintLandscape(grid(17, 2000, () => 320), px, { exaggeration: 2, snowline: 3000 });
    const first = pixel(rgba, px, 0, 0);
    expect(first).toEqual([...tint(320).map(Math.round), 255]);
    for (let y = 0; y < px; y++) for (let x = 0; x < px; x++) expect(pixel(rgba, px, x, y)).toEqual(first);
  });

  it('comes from the north-west: slopes facing it are lighter, slopes turned away darker', () => {
    // ground rising toward the south-east faces north-west
    const facing = shade(0.3, -0.3, 1);
    const away = shade(-0.3, 0.3, 1);
    expect(facing).toBeGreaterThan(1);
    expect(away).toBeLessThan(1);
    // across the light, a slope is only a little darker
    expect(shade(0.3, 0.3, 1)).toBeLessThan(1);
    expect(shade(0.3, 0.3, 1)).toBeGreaterThan(away);
  });

  it('shades gentle ground like a hillshade of 30 %, and no ground by more than 15 %', () => {
    // a slope of 5 % toward the light and away from it: the difference a 30 % hillshade makes
    const d = 0.05 * Math.SQRT1_2;
    const light = (gx: number, gy: number) => (-gx * -0.5 - gy * 0.5 + Math.SQRT1_2) / Math.hypot(gx, gy, 1) / Math.SQRT1_2;
    expect(shade(d, -d, 1) - shade(-d, d, 1)).toBeCloseTo(0.3 * (light(d, -d) - light(-d, d)), 3);
    expect(SHADE_STRENGTH * SHADE_GAIN).toBeCloseTo(0.3, 9);
    for (const ex of [1, 2, 5]) {
      for (let a = 0; a < 360; a += 15) {
        for (const rise of [0.05, 0.4, 1, 4]) {
          const s = shade(rise * Math.cos((a * Math.PI) / 180), rise * Math.sin((a * Math.PI) / 180), ex);
          expect(s).toBeGreaterThan(1 - SHADE_STRENGTH);
          expect(s).toBeLessThan(1 + SHADE_STRENGTH);
        }
      }
    }
  });

  it('leaves slopes the light does not reach to the 3D view’s own shadow', () => {
    // a cliff turned away from the light gets none: no shading on top of the view's
    expect(shade(-3, 3, 1)).toBe(1);
    expect(shade(-1, 1, 1.5)).toBe(1);
    // with the view's light (a sun of 2.4 at 45° and 1.35 from the sky, viewer.ts), a slope that
    // turns further from the sun still comes out darker, never lighter: the two fit together
    let last = Infinity;
    for (let rise = 0; rise <= 1.6; rise += 0.02) {
      const g = rise * Math.SQRT1_2;
      const lit = Math.max(0, (g * -0.5 - g * 0.5 + Math.SQRT1_2) / Math.hypot(g, g, 1));
      const shown = shade(-g, g, 1) * (1.35 + 2.4 * lit);
      expect(shown, `rise ${rise.toFixed(2)}`).toBeLessThanOrEqual(last);
      last = shown;
    }
  });

  it('follows the terrain exaggeration', () => {
    expect(shade(-0.05, 0.05, 3)).toBeLessThan(shade(-0.05, 0.05, 1));
    expect(shade(0.05, -0.05, 3)).toBeGreaterThan(shade(0.05, -0.05, 1));
  });

  it('uses the slope as shown, but rock and snow by the real slope', () => {
    // 20° of real slope is no rock, however much the terrain is exaggerated
    const flatLook = groundColour(500, tan(20), 0, { exaggeration: 1, snowline: null });
    const steepLook = groundColour(500, tan(20), 0, { exaggeration: 5, snowline: null });
    const base = tint(500);
    for (let k = 0; k < 3; k++) {
      expect(flatLook[k] / base[k]).toBeCloseTo(shade(tan(20), 0, 1), 6);
      expect(steepLook[k] / base[k]).toBeCloseTo(shade(tan(20), 0, 5), 6);
    }
  });
});

describe('the ground picture', () => {
  it('has a pixel for every spot, opaque, with north at the top and east on the right', () => {
    const px = 16;
    // gentle ground (no rock), as good as unshaded: 100 m in the south, 2,300 m in the north
    const north = paintLandscape(grid(9, 100000, (_e, nm) => 100 + nm * 0.022), px, { exaggeration: 0.0001, snowline: null });
    expect(north.length).toBe(px * px * 4);
    for (let k = 3; k < north.length; k += 4) expect(north[k]).toBe(255);
    // higher is darker: the top row is the north
    expect(luminance(pixel(north, px, 8, 0))).toBeLessThan(luminance(pixel(north, px, 8, px - 1)));
    expect(pixel(north, px, 0, 5)).toEqual(pixel(north, px, px - 1, 5));
    // and the same toward the east: the last column
    const east = paintLandscape(grid(9, 100000, (e) => 100 + e * 0.022), px, { exaggeration: 0.0001, snowline: null });
    expect(luminance(pixel(east, px, px - 1, 8))).toBeLessThan(luminance(pixel(east, px, 0, 8)));
    expect(pixel(east, px, 5, 0)).toEqual(pixel(east, px, 5, px - 1));
  });

  it('takes each pixel’s height from the grid between its points', () => {
    const px = 8;
    // a gentle ramp from 0 m in the west to 1,600 m in the east
    const rgba = paintLandscape(grid(5, 16000, (e) => e / 10), px, { exaggeration: 0.0001, snowline: null });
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
    for (const opts of [{ exaggeration: 1.5, snowline: 1300 }, { exaggeration: 4, snowline: null }]) {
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
    const rgba = paintLandscape(g, px, { exaggeration: 1, snowline: 3000 });
    const top = pixel(rgba, px, 32, 32);
    const low = pixel(rgba, px, 2, 32);
    // the foot of the ridge is below the snow line and steep: rock, shaded, no snow
    const s = shade(1.6, 0, 1);
    expect(low.slice(0, 3)).toEqual(ROCK.map((v) => Math.round(v * s)));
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
