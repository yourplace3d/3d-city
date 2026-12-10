import { describe, expect, it } from 'vitest';
import { classifyNoisePixels, noiseMapUrl, noiseProviderFor, NOISE_NONE, NOISE_PROVIDERS, NOISE_QUIET, type NoiseRaster } from '../src/data/sources/noiseMaps';
import { bandShares, loudestNear, pixelAt, shareAtLeast } from '../src/data/match/noise';
import { squareBBox } from '../src/geo/projection';

const hamburg = NOISE_PROVIDERS.find((p) => p.id === 'hamburg')!;
const berlin = NOISE_PROVIDERS.find((p) => p.id === 'berlin')!;

/** RGBA pixels from [r, g, b, a] quads. */
const pixels = (...quads: number[][]) => new Uint8ClampedArray(quads.flat());

describe('noise maps: where they are', () => {
  it('picks the city whose map holds the square, and none elsewhere', () => {
    expect(noiseProviderFor(squareBBox({ lat: 53.5511, lon: 9.9937 }, 2000))?.id).toBe('hamburg');
    expect(noiseProviderFor(squareBBox({ lat: 52.5094, lon: 13.3876 }, 4000))?.id).toBe('berlin');
    expect(noiseProviderFor(squareBBox({ lat: 48.7758, lon: 9.1829 }, 2000))).toBeNull();
  });

  it('asks the city’s map server for exactly the square, in lat/lon order (WMS 1.3.0, EPSG:4326)', () => {
    const b = { south: 53.5421, west: 9.9787, north: 53.5601, east: 10.0087 };
    const url = new URL(noiseMapUrl(hamburg, b, 1000));
    expect(url.origin + url.pathname).toBe('https://geodienste.hamburg.de/wms_strategische_laermkarten');
    const q = url.searchParams;
    expect(q.get('REQUEST')).toBe('GetMap');
    expect(q.get('LAYERS')).toBe('strasse_tag');
    expect(q.get('CRS')).toBe('EPSG:4326');
    expect(q.get('BBOX')).toBe('53.542100,9.978700,53.560100,10.008700');
    expect(q.get('WIDTH')).toBe('1000');
    expect(q.get('FORMAT')).toBe('image/png');
  });
});

describe('noise maps: reading the colours back', () => {
  it('gives each pixel the class of the nearest legend colour, even with a little noise in it', () => {
    const c = classifyNoisePixels(
      pixels(
        [224, 240, 190, 178], // 55–59
        [245, 195, 128, 178], // 60–64, a little off
        [204, 68, 61, 255], // 65–69
        [116, 7, 91, 178], // 70–74
        [62, 11, 70, 178], // 75+, a little off
        [0, 0, 0, 0], // nothing
      ),
      hamburg.legend,
    );
    expect([...c]).toEqual([0, 1, 2, 3, 4, NOISE_NONE]);
  });

  it('leaves out colours that aren’t in the legend, and see-through ones', () => {
    const c = classifyNoisePixels(pixels([0, 0, 0, 255], [40, 120, 220, 255], [204, 68, 61, 10]), hamburg.legend);
    expect([...c]).toEqual([NOISE_NONE, NOISE_NONE, NOISE_NONE]);
  });

  it('knows Berlin’s white as “under 55 dB”', () => {
    const c = classifyNoisePixels(pixels([255, 255, 255, 207], [67, 10, 74, 207]), berlin.legend);
    expect([...c]).toEqual([NOISE_QUIET, 4]);
  });
});

describe('noise maps: on the model', () => {
  // a 100 m square in 10 × 10 pixels of 10 m; a loud road along the third row from the north
  const raster = (): NoiseRaster => {
    const classes = new Uint8Array(100).fill(NOISE_NONE);
    for (let i = 0; i < 10; i++) classes[2 * 10 + i] = 3;
    classes[9 * 10 + 9] = NOISE_QUIET;
    classes[5 * 10 + 5] = 0;
    return { width: 10, height: 10, classes };
  };

  it('finds the pixel under a point, north at the top', () => {
    const r = raster();
    expect(pixelAt(r, 100, -45, 45)).toBe(0);
    expect(pixelAt(r, 100, 45, -45)).toBe(99);
    expect(pixelAt(r, 100, 0, 0)).toBe(55);
    expect(pixelAt(r, 100, 60, 0)).toBe(-1);
  });

  it('says the loudest level near the pin: a house’s facade, not its inside', () => {
    const r = raster();
    // 10 m south of the loud row
    expect(loudestNear(r, 100, 0, 15, 12)).toBe(3);
    expect(loudestNear(r, 100, 0, 15, 4)).toBe(NOISE_NONE);
    expect(loudestNear(r, 100, 2, -2, 4)).toBe(0);
    expect(loudestNear(r, 100, 45, -45, 4)).toBe(NOISE_QUIET);
  });

  it('adds up the share of the square in each class', () => {
    const { shares, mapped } = bandShares(raster());
    expect(shares).toEqual([0.01, 0, 0, 0.1, 0]);
    expect(mapped).toBeCloseTo(0.11);
    expect(shareAtLeast(shares, 2)).toBeCloseTo(0.1);
  });
});
