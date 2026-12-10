/**
 * Source: road noise maps that cities publish under the EU's noise directive (the "strategic
 * noise maps", redone every five years). Each map gives the noise level over a day, evening and
 * night (Lden, in dB(A)) on a 10 m grid, in classes of 5 dB from 55 up; quieter places aren't
 * mapped. The cities serve them as map images (WMS) that browsers may read (CORS), with no key.
 *
 * The images come in the cities' own colours, which are the standard ones for noise maps. We
 * read each pixel back to its class by the nearest colour of the city's legend, so the app can
 * draw the classes in its own colours, say the level at the pin and add up how much of the square
 * is how loud. Fetching (`fetchNoiseMap`) is kept apart from reading the pixels
 * (`classifyNoisePixels`, a pure function) so tests can run it in Node.
 */

import type { BBox } from '../../geo/projection';
import type { Attribution } from '../types';

/** The classes, quietest first: 55–59, 60–64, 65–69, 70–74 and 75 dB(A) or more. */
export const NOISE_BANDS = [55, 60, 65, 70, 75] as const;
/** a pixel the map shows as under 55 dB(A) (only some maps draw these) */
export const NOISE_QUIET = 254;
/** a pixel with nothing on the map: under 55 dB(A), or not mapped */
export const NOISE_NONE = 255;

/** One colour of a city's legend and the class it stands for (an index into NOISE_BANDS, or NOISE_QUIET). */
export interface NoiseSwatch {
  rgb: readonly [number, number, number];
  cls: number;
}

export interface NoiseProvider {
  id: 'hamburg' | 'berlin';
  /** the city, as it's known in every language */
  place: string;
  /** where the map has data */
  area: BBox;
  /** a place to show when the square is elsewhere */
  demo: { lat: number; lon: number; size: number };
  url: string;
  layer: string;
  /** the year the map was made for */
  year: number;
  legend: readonly NoiseSwatch[];
  attribution: Attribution;
}

export const NOISE_PROVIDERS: readonly NoiseProvider[] = [
  {
    id: 'hamburg',
    place: 'Hamburg',
    area: { south: 53.385, west: 9.72, north: 53.751, east: 10.335 },
    demo: { lat: 53.5511, lon: 9.9937, size: 2000 },
    url: 'https://geodienste.hamburg.de/wms_strategische_laermkarten',
    layer: 'strasse_tag',
    year: 2022,
    legend: [
      { rgb: [224, 240, 190], cls: 0 },
      { rgb: [242, 197, 130], cls: 1 },
      { rgb: [204, 68, 61], cls: 2 },
      { rgb: [116, 7, 91], cls: 3 },
      { rgb: [65, 8, 73], cls: 4 },
    ],
    attribution: {
      text: 'Noise map: Freie und Hansestadt Hamburg, Behörde für Umwelt, Klima, Energie und Agrarwirtschaft',
      licence: 'dl-de/zero-2-0',
      url: 'https://www.hamburg.de/politik-und-verwaltung/behoerden/bukea/themen/luft-laerm-elektromagnetische-felder/laermkarten-163946',
    },
  },
  {
    id: 'berlin',
    place: 'Berlin',
    area: { south: 52.33, west: 13.08, north: 52.68, east: 13.77 },
    demo: { lat: 52.5094, lon: 13.3876, size: 2000 },
    url: 'https://gdi.berlin.de/services/wms/ua_stratlaerm_2022',
    layer: 'bb_strasse_gesamt_den2022',
    year: 2022,
    legend: [
      { rgb: [255, 255, 255], cls: NOISE_QUIET },
      { rgb: [226, 242, 191], cls: 0 },
      { rgb: [243, 198, 131], cls: 1 },
      { rgb: [205, 70, 62], cls: 2 },
      { rgb: [117, 8, 92], cls: 3 },
      { rgb: [67, 10, 74], cls: 4 },
    ],
    attribution: {
      text: 'Noise map: Senatsverwaltung für Mobilität, Verkehr, Klimaschutz und Umwelt Berlin, Umweltatlas',
      licence: 'dl-de/zero-2-0',
      url: 'https://www.berlin.de/umweltatlas/verkehr-laerm/laermbelastung/2022/einleitung/',
    },
  },
];

/** The map for a square: the one whose area holds its centre, or null. */
export function noiseProviderFor(b: BBox): NoiseProvider | null {
  const lat = (b.south + b.north) / 2;
  const lon = (b.west + b.east) / 2;
  return NOISE_PROVIDERS.find((p) => lat > p.area.south && lat < p.area.north && lon > p.area.west && lon < p.area.east) ?? null;
}

/** The image of the square's box, `px` pixels a side (WMS 1.3.0 in EPSG:4326: the box is lat, lon). */
export function noiseMapUrl(p: NoiseProvider, b: BBox, px: number): string {
  const q = new URLSearchParams({
    SERVICE: 'WMS',
    VERSION: '1.3.0',
    REQUEST: 'GetMap',
    LAYERS: p.layer,
    STYLES: '',
    CRS: 'EPSG:4326',
    BBOX: [b.south, b.west, b.north, b.east].map((v) => v.toFixed(6)).join(','),
    WIDTH: String(px),
    HEIGHT: String(px),
    FORMAT: 'image/png',
    TRANSPARENT: 'true',
  });
  return `${p.url}?${q}`;
}

/** Pixels further than this from every legend colour (RGB distance) are left out: edges, labels. */
const MATCH_DISTANCE = 48;
/** Pixels more see-through than this are empty. */
const MIN_ALPHA = 24;

/**
 * Each pixel's class: the nearest legend colour, or NOISE_NONE where the map is empty. Small
 * changes to the colours (browsers that add noise to canvas reads, a server's palette) don't move
 * a pixel to another class: the legend's colours are far apart.
 */
export function classifyNoisePixels(rgba: ArrayLike<number>, legend: readonly NoiseSwatch[]): Uint8Array {
  const n = Math.floor(rgba.length / 4);
  const out = new Uint8Array(n).fill(NOISE_NONE);
  const max = MATCH_DISTANCE * MATCH_DISTANCE;
  // one answer per colour: a map has a handful of them
  const memo = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (rgba[o + 3] < MIN_ALPHA) continue;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const key = (r << 16) | (g << 8) | b;
    let cls = memo.get(key);
    if (cls === undefined) {
      cls = NOISE_NONE;
      let best = max;
      for (const s of legend) {
        const d = (r - s.rgb[0]) ** 2 + (g - s.rgb[1]) ** 2 + (b - s.rgb[2]) ** 2;
        if (d < best) {
          best = d;
          cls = s.cls;
        }
      }
      memo.set(key, cls);
    }
    out[i] = cls;
  }
  return out;
}

/** A noise map cut to a square: one class per pixel, top row (north) first. */
export interface NoiseRaster {
  width: number;
  height: number;
  classes: Uint8Array;
}

export class NoiseProblem extends Error {
  constructor(readonly reason: 'network' | 'format') {
    super(`noise map: ${reason}`);
  }
}

/** Fetch the map image of the square and read its classes. */
export async function fetchNoiseMap(p: NoiseProvider, b: BBox, px: number, signal?: AbortSignal): Promise<NoiseRaster> {
  let blob: Blob;
  try {
    const res = await fetch(noiseMapUrl(p, b, px), { signal });
    if (!res.ok) throw new NoiseProblem('network');
    blob = await res.blob();
  } catch (err) {
    if (signal?.aborted || err instanceof NoiseProblem) throw err;
    throw new NoiseProblem('network');
  }
  // a WMS that fails answers with an XML error at status 200
  if (!/^image\//.test(blob.type)) throw new NoiseProblem('format');
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new NoiseProblem('format');
  }
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new NoiseProblem('format');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const data = ctx.getImageData(0, 0, width, height).data;
  return { width, height, classes: classifyNoisePixels(data, p.legend) };
}
