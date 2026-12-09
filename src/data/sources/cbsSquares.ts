/**
 * Source: people per 100 m square in the Netherlands, counted (CBS, "Kaart van 100 meter bij 100
 * meter met statistieken", 2023, via PDOK, CC BY 4.0). PDOK's service lets a browser read it, but sends
 * at most about 1,000 squares an answer and pages unreliably (some squares twice, so maybe some not at
 * all). So the square is asked for in pieces of 1.5 km or less (each well under the limit), all at
 * once, and squares on the seams are kept once. Only the number of residents is asked for: the
 * squares have some 130 figures each, which would make a 2 km square 2 MB instead of 0.2 MB.
 *
 * CBS rounds counts to fives and leaves out squares with fewer than five residents; they show as
 * having no value.
 */

import { makeProjector, type LngLat } from '../../geo/projection';
import { cutAreas, type AreaCut } from './areaFile';

export const CBS_SQUARES_YEAR = 2023;
/** The column the counts come in. */
export const CBS_PEOPLE_COLUMN = 'aantalInwoners';
/** What it's called here: neighbourhoods have an `aantalInwoners` too, for the whole neighbourhood. */
export const CBS_SQUARES_PEOPLE = 'CBS_VIERKANT_INWONERS';
/** The largest piece asked for at once (m). */
const PIECE_M = 1500;

export function cbsSquaresUrl(south: number, west: number, north: number, east: number, year = CBS_SQUARES_YEAR): string {
  return (
    `https://service.pdok.nl/cbs/vierkantstatistieken100m/${year}/wfs/v1_0?service=WFS&version=2.0.0&request=GetFeature` +
    `&typeNames=vierkantstatistieken100m:vierkant_100m&outputFormat=application/json&srsName=EPSG:4326&propertyName=${CBS_PEOPLE_COLUMN}` +
    `&bbox=${south.toFixed(5)},${west.toFixed(5)},${north.toFixed(5)},${east.toFixed(5)},urn:ogc:def:crs:EPSG::4326`
  );
}

/** The pieces a square (with a 100 m margin) is asked for in, as south, west, north, east. */
export function cbsPieces(center: LngLat, sizeM: number): [number, number, number, number][] {
  const full = sizeM + 200;
  const n = Math.max(1, Math.ceil(full / PIECE_M));
  const step = full / n;
  const proj = makeProjector(center);
  const out: [number, number, number, number][] = [];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const sw = proj.toLngLat(-full / 2 + j * step, -full / 2 + i * step);
      const ne = proj.toLngLat(-full / 2 + (j + 1) * step, -full / 2 + (i + 1) * step);
      out.push([sw.lat, sw.lon, ne.lat, ne.lon]);
    }
  }
  return out;
}

interface Feature {
  geometry?: { coordinates?: unknown } | null;
}

/** The pieces' squares as one GeoJSON file, each square once. */
export function mergePieces(pieces: { features?: Feature[] }[]): string {
  const seen = new Set<string>();
  const features: Feature[] = [];
  for (const p of pieces) {
    for (const f of p.features ?? []) {
      const key = JSON.stringify(f.geometry?.coordinates ?? null);
      if (seen.has(key)) continue;
      seen.add(key);
      features.push(f);
    }
  }
  return JSON.stringify({ type: 'FeatureCollection', features });
}

/** Residents per 100 m square for the square shown. */
export async function loadCbsPeople(center: LngLat, sizeM: number, signal?: AbortSignal): Promise<AreaCut> {
  const pieces = await Promise.all(
    cbsPieces(center, sizeM).map(async ([s, w, n, e]) => {
      const res = await fetch(cbsSquaresUrl(s, w, n, e), { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as { features?: Feature[] };
    }),
  );
  const cut = await cutAreas(new Blob([mergePieces(pieces)], { type: 'application/geo+json' }), 'cbs-vierkanten.geojson', { center, sizeM });
  // shapes in the file, but a grid of 100 m squares: shown as the census's grid is, without outlines
  const columns = cut.columns.map((c) => (c === CBS_PEOPLE_COLUMN ? CBS_SQUARES_PEOPLE : c));
  return { ...cut, geometry: 'cells', cellM: 100, columns, titles: { ...cut.titles, [CBS_SQUARES_PEOPLE]: CBS_PEOPLE_COLUMN } };
}
