/**
 * Matching: air readings on the model. Sensors become points in local metres; street sections
 * become lines. Both get a class of five, from limits people know: for PM2.5 the WHO's yearly
 * (5) and daily (15) guidelines, the EU's yearly limit (25) and twice it; for NO₂ the WHO's yearly
 * guideline (10), the EU's limit from 2030 (20), and its limit now (40).
 */

import { makeProjector, type LngLat } from '../../geo/projection';
import type { Pt } from '../types';
import type { AirSensor } from '../sources/sensorCommunity';
import type { StreetAir } from '../sources/berlinAir';

/** PM2.5 (µg/m³): under 5, 5–15, 15–25, 25–50, 50 and more */
export const PM25_BREAKS = [5, 15, 25, 50] as const;
/** NO₂ (µg/m³): under 10, 10–20, 20–30, 30–40, 40 and more */
export const NO2_BREAKS = [10, 20, 30, 40] as const;
/** the EU's yearly limit for NO₂ now (µg/m³) */
export const NO2_EU_LIMIT = 40;

/** Which of the five classes a value falls in (0 = lowest). */
export function airClass(value: number, breaks: readonly number[]): number {
  let k = 0;
  while (k < breaks.length && value >= breaks[k]) k++;
  return k;
}

export interface SensorPoint {
  id: number;
  at: Pt;
  /** the reading: PM2.5, or NO₂ at a measuring point from a file (µg/m³) */
  value: number;
  cls: number;
  /** read in fog or drizzle (humidity this high or more): likely too high */
  humid: boolean;
}

/** A dust sensor's reading is likely too high from this humidity on (%). */
export const HUMID = 85;

/**
 * The sensors inside the square, and the nearest one outside it (for "none here, the nearest is…").
 * A file's measuring points come as sensors too, their reading in `pm25` whatever it is, with its breaks.
 */
export function sensorsInSquare(
  sensors: AirSensor[],
  center: LngLat,
  sizeM: number,
  breaks: readonly number[] = PM25_BREAKS,
): { inside: SensorPoint[]; nearest: { distanceM: number; value: number } | null } {
  const p = makeProjector(center);
  const h = sizeM / 2;
  const inside: SensorPoint[] = [];
  let nearest: { distanceM: number; value: number } | null = null;
  for (const s of sensors) {
    const at = p.toLocal(s.lon, s.lat);
    if (Math.abs(at[0]) <= h && Math.abs(at[1]) <= h) {
      inside.push({ id: s.id, at, value: s.pm25, cls: airClass(s.pm25, breaks), humid: s.humidity != null && s.humidity >= HUMID });
    } else {
      const d = Math.hypot(at[0], at[1]);
      if (!nearest || d < nearest.distanceM) nearest = { distanceM: d, value: s.pm25 };
    }
  }
  // quietest first: the dirtiest are drawn last, on top
  inside.sort((a, b) => a.value - b.value);
  return { inside, nearest };
}

export interface StreetPiece {
  name: string;
  no2: number;
  no2Later: number | null;
  cls: number;
  lines: Pt[][];
}

/** The street sections that reach into the square, in local metres; the cleanest first. */
export function streetsInSquare(streets: StreetAir[], center: LngLat, sizeM: number): StreetPiece[] {
  const p = makeProjector(center);
  const h = sizeM / 2 + 50;
  const out: StreetPiece[] = [];
  for (const s of streets) {
    const lines = s.lines.map((l) => l.map(([lon, lat]) => p.toLocal(lon, lat)));
    if (!lines.some((l) => l.some(([e, n]) => Math.abs(e) <= h && Math.abs(n) <= h))) continue;
    out.push({ name: s.name, no2: s.no2, no2Later: s.no2Later, cls: airClass(s.no2, NO2_BREAKS), lines });
  }
  return out.sort((a, b) => a.no2 - b.no2);
}

/** Distance from a point to a line of points (m). */
export function distanceToLine(e: number, n: number, line: Pt[]): number {
  let best = Infinity;
  for (let k = 1; k < line.length; k++) {
    const [ax, ay] = line[k - 1];
    const [bx, by] = line[k];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const u = len2 ? Math.max(0, Math.min(1, ((e - ax) * dx + (n - ay) * dy) / len2)) : 0;
    best = Math.min(best, Math.hypot(e - (ax + u * dx), n - (ay + u * dy)));
  }
  return best;
}

/** The street section closest to a point, within `maxM`, or -1. */
export function nearestStreet(pieces: StreetPiece[], e: number, n: number, maxM: number): number {
  let best = -1;
  let bestD = maxM;
  pieces.forEach((s, i) => {
    for (const l of s.lines) {
      const d = distanceToLine(e, n, l);
      if (d <= bestD) {
        bestD = d;
        best = i;
      }
    }
  });
  return best;
}

/** The sensor closest to a point, within `maxM`, or -1. */
export function nearestSensor(points: SensorPoint[], e: number, n: number, maxM: number): number {
  let best = -1;
  let bestD = maxM;
  points.forEach((s, i) => {
    const d = Math.hypot(s.at[0] - e, s.at[1] - n);
    if (d <= bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
