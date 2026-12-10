/**
 * Source: nitrogen dioxide (NO₂) per street in Berlin, from the city's Umweltatlas. The city
 * models the yearly mean along about 12,000 street sections from their traffic and the air around
 * them, for 2020 and as a forecast for 2025. Its WFS answers a box as GeoJSON in lon/lat, open to
 * browsers (CORS), with no key; a 3 × 3 km square in the centre is about 500 sections, 300 KB.
 *
 * Fetching (`fetchStreetAir`) is kept apart from parsing (`parseStreetAir`, a pure function on the
 * GeoJSON) so tests can run the parser in Node.
 */

import type { BBox } from '../../geo/projection';
import type { Attribution } from '../types';

export const BERLIN_AIR_WFS = 'https://gdi.berlin.de/services/wfs/ua_luftbelastung_verkehr_2020_2025';
const TYPE = 'ua_luftbelastung_verkehr_2020_2025:ua_luftbelastung_verkehr_2020_2025';

export const BERLIN_AIR_ATTRIBUTION: Attribution = {
  text: 'NO₂ per street: Senatsverwaltung für Mobilität, Verkehr, Klimaschutz und Umwelt Berlin, Umweltatlas',
  licence: 'dl-de/zero-2-0',
  url: 'https://www.berlin.de/umweltatlas/',
};

/** Berlin: where the streets are modelled. */
export const BERLIN_AIR_AREA: BBox = { south: 52.33, west: 13.08, north: 52.68, east: 13.77 };

/** A place to show when the square is elsewhere: Leipziger Straße and Potsdamer Platz. */
export const BERLIN_AIR_DEMO = { lat: 52.5094, lon: 13.3876, size: 2000 };

/** The years of the model: the values, and the forecast. */
export const BERLIN_AIR_YEARS = [2020, 2025] as const;

/** At most this many sections (the whole city has about 12,400). */
const MAX_SECTIONS = 5000;

/** One street section: its name, NO₂ (µg/m³, yearly mean) and its line(s) in lon/lat. */
export interface StreetAir {
  name: string;
  no2: number;
  /** the forecast for 2025 */
  no2Later: number | null;
  lines: Array<Array<[number, number]>>;
}

export class StreetAirProblem extends Error {
  constructor(readonly reason: 'network' | 'format') {
    super(`NO₂ per street: ${reason}`);
  }
}

/** Does the square touch Berlin? */
export function streetAirCovers(b: BBox): boolean {
  const a = BERLIN_AIR_AREA;
  return b.west < a.east && b.east > a.west && b.south < a.north && b.north > a.south;
}

/** GeoJSON in lon/lat for a box (the server reads "EPSG:4326" boxes as lon, lat). */
export function streetAirUrl(b: BBox): string {
  const q = new URLSearchParams({
    SERVICE: 'WFS',
    VERSION: '2.0.0',
    REQUEST: 'GetFeature',
    TYPENAMES: TYPE,
    OUTPUTFORMAT: 'application/json',
    SRSNAME: 'EPSG:4326',
    COUNT: String(MAX_SECTIONS),
    BBOX: `${[b.west, b.south, b.east, b.north].map((v) => v.toFixed(6)).join(',')},EPSG:4326`,
  });
  return `${BERLIN_AIR_WFS}?${q}`;
}

type Coords = Array<[number, number]>;

function lineOf(raw: unknown): Coords | null {
  if (!Array.isArray(raw)) return null;
  const pts: Coords = [];
  for (const p of raw) {
    const lon = Array.isArray(p) ? Number(p[0]) : NaN;
    const lat = Array.isArray(p) ? Number(p[1]) : NaN;
    if (Number.isFinite(lon) && Number.isFinite(lat)) pts.push([lon, lat]);
  }
  return pts.length >= 2 ? pts : null;
}

/** The street sections in a GeoJSON answer; sections without a value are left out. */
export function parseStreetAir(json: unknown): StreetAir[] {
  const features = (json as { features?: unknown })?.features;
  if (!Array.isArray(features)) throw new StreetAirProblem('format');
  const out: StreetAir[] = [];
  for (const f of features as Array<{ geometry?: { type?: string; coordinates?: unknown }; properties?: Record<string, unknown> }>) {
    const props = f?.properties ?? {};
    const no2 = Number(props.no2_2020);
    if (!Number.isFinite(no2) || no2 < 0 || no2 > 500) continue;
    const later = Number(props.no2_2025);
    const g = f.geometry;
    const raw = g?.type === 'LineString' ? [g.coordinates] : g?.type === 'MultiLineString' && Array.isArray(g.coordinates) ? (g.coordinates as unknown[]) : [];
    const lines = raw.map(lineOf).filter((l): l is Coords => !!l);
    if (!lines.length) continue;
    out.push({
      name: typeof props.name === 'string' ? props.name.trim() : '',
      no2,
      no2Later: props.no2_2025 != null && Number.isFinite(later) && later >= 0 ? later : null,
      lines,
    });
    if (out.length >= MAX_SECTIONS) break;
  }
  return out;
}

/** The street sections in a box. */
export async function fetchStreetAir(b: BBox, signal?: AbortSignal): Promise<StreetAir[]> {
  let json: unknown;
  try {
    const res = await fetch(streetAirUrl(b), { signal });
    if (!res.ok) throw new StreetAirProblem('network');
    json = await res.json();
  } catch (err) {
    if (signal?.aborted || err instanceof StreetAirProblem) throw err;
    throw new StreetAirProblem(err instanceof SyntaxError ? 'format' : 'network');
  }
  return parseStreetAir(json);
}
