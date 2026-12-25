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
 * The sensors inside the square, those around it (in the box asked for, nearest first) and the
 * nearest of those (for "none here, the nearest is…"). Around ones keep their place outside the
 * square: they are drawn at its edge, and the clouds between the sensors reach in from them.
 * A file's measuring points come as sensors too, their reading in `pm25` whatever it is, with its breaks.
 */
export function sensorsInSquare(
  sensors: AirSensor[],
  center: LngLat,
  sizeM: number,
  breaks: readonly number[] = PM25_BREAKS,
): { inside: SensorPoint[]; around: SensorPoint[]; nearest: { distanceM: number; value: number } | null } {
  const p = makeProjector(center);
  const h = sizeM / 2;
  const inside: SensorPoint[] = [];
  const around: SensorPoint[] = [];
  for (const s of sensors) {
    const at = p.toLocal(s.lon, s.lat);
    const point = { id: s.id, at, value: s.pm25, cls: airClass(s.pm25, breaks), humid: s.humidity != null && s.humidity >= HUMID };
    if (Math.abs(at[0]) <= h && Math.abs(at[1]) <= h) inside.push(point);
    else around.push(point);
  }
  // quietest first: the dirtiest are drawn last, on top
  inside.sort((a, b) => a.value - b.value);
  const far = (s: SensorPoint) => Math.hypot(s.at[0], s.at[1]);
  around.sort((a, b) => far(a) - far(b));
  const nearest = around.length ? { distanceM: far(around[0]), value: around[0].value } : null;
  return { inside, around, nearest };
}

/** Where a point outside the square meets its edge: the nearest point of the square to it. */
export function edgeOf(at: Pt, sizeM: number): Pt {
  const h = sizeM / 2;
  return [Math.max(-h, Math.min(h, at[0])), Math.max(-h, Math.min(h, at[1]))];
}

/** Of eight directions from the centre, which one a point lies in: 0 north, 1 north-east … 7 north-west. */
export function compass(e: number, n: number): number {
  const deg = (Math.atan2(e, n) * 180) / Math.PI;
  return Math.round(((deg + 360) % 360) / 45) % 8;
}

/**
 * How far an estimate between sensors reaches (m): fully up to `near` from the closest one, fading
 * out by `far`. Fine dust is much the same across a town (most of it comes from far away), so its
 * readings reach a few kilometres; NO₂ changes from one street to the next, so a tube's reach is short.
 */
export const REACH: Record<'pm25' | 'no2', { near: number; far: number }> = {
  pm25: { near: 2000, far: 4500 },
  no2: { near: 300, far: 900 },
};
/** Below this distance (m) a sensor's weight stops growing, so one sensor isn't a spike. */
const SMOOTH_M = 150;

/**
 * The readings spread between the sensors: at a point, the mean of all of them weighted by
 * 1 / distance² (inverse distance weighting), and how sure that is (1 near a sensor, 0 out of reach).
 */
export function airField(points: SensorPoint[], reach: { near: number; far: number }): (e: number, n: number) => { value: number; sure: number } {
  return (e, n) => {
    let sum = 0;
    let weights = 0;
    let closest = Infinity;
    for (const s of points) {
      const d2 = (s.at[0] - e) ** 2 + (s.at[1] - n) ** 2;
      closest = Math.min(closest, d2);
      const w = 1 / (d2 + SMOOTH_M * SMOOTH_M);
      sum += w * s.value;
      weights += w;
    }
    if (!weights) return { value: 0, sure: 0 };
    const d = Math.sqrt(closest);
    const k = Math.max(0, Math.min(1, (d - reach.near) / (reach.far - reach.near)));
    // smooth at both ends
    return { value: sum / weights, sure: 1 - k * k * (3 - 2 * k) };
  };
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
