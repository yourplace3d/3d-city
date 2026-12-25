/**
 * Matching: planes on the model. Each gets its place in local metres, its height over sea level,
 * and a velocity, so it can fly on between two answers of the feed (every 10 seconds) at the speed,
 * heading and climb it reported.
 *
 * Heights: a plane reports its barometric altitude against the standard 1013.25 hPa. Near an
 * airport the crews set the local pressure (QNH), and many planes broadcast it: their median
 * corrects every barometric altitude in the answer (about 27 ft a hectopascal near sea level).
 */

import { makeProjector, type LngLat } from '../../geo/projection';
import type { Aircraft } from '../sources/flights';

export const FT = 0.3048;
export const KNOT = 1852 / 3600;
/** feet of barometric altitude per hectopascal near sea level */
const FT_PER_HPA = 27.3;
/** Only planes this low (ft) have the local pressure set; higher up they fly on the standard one. */
const QNH_BELOW_FT = 6000;
/** A plane is flown on for at most this long (s) past its last position. */
const DEAD_RECKON_S = 25;

/** The local pressure (hPa): the median the low planes report, or null. */
export function localQnh(list: Aircraft[]): number | null {
  const v = list.filter((a) => a.qnh != null && !a.onGround && a.altBaroFt != null && a.altBaroFt < QNH_BELOW_FT).map((a) => a.qnh!);
  if (!v.length) return null;
  v.sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** Height over sea level (m): barometric, corrected to the local pressure where known; else GPS; null on the ground or unknown. */
export function altitudeM(a: Aircraft, qnh: number | null): number | null {
  if (a.onGround) return null;
  if (a.altBaroFt != null) return (a.altBaroFt + (qnh != null ? (qnh - 1013.25) * FT_PER_HPA : 0)) * FT;
  if (a.altGeomFt != null) return a.altGeomFt * FT;
  return null;
}

/** A plane on the model: where it was at `at`, and how it moves (m/s; e east, n north, up). */
export interface Flight {
  hex: string;
  callsign: string;
  reg: string;
  type: string;
  desc: string;
  category: string;
  onGround: boolean;
  e: number;
  n: number;
  /** over sea level (m), or null on the ground */
  alt: number | null;
  ve: number;
  vn: number;
  vup: number;
  /** degrees from north */
  heading: number;
  speedKmh: number | null;
  /** ft a minute */
  rateFpm: number | null;
  at: number;
}

/** The planes of an answer in local metres around a place. */
export function toFlights(list: Aircraft[], center: LngLat): Flight[] {
  const p = makeProjector(center);
  const qnh = localQnh(list);
  return list.map((a) => {
    const [e, n] = p.toLocal(a.lon, a.lat);
    const speed = (a.speedKt ?? 0) * KNOT;
    const heading = a.track ?? 0;
    const rad = (heading * Math.PI) / 180;
    const moving = a.track != null && speed > 0.5;
    return {
      hex: a.hex,
      callsign: a.callsign,
      reg: a.reg,
      type: a.type,
      desc: a.desc,
      category: a.category,
      onGround: a.onGround,
      e,
      n,
      alt: altitudeM(a, qnh),
      ve: moving ? Math.sin(rad) * speed : 0,
      vn: moving ? Math.cos(rad) * speed : 0,
      vup: a.onGround || a.rateFpm == null ? 0 : (a.rateFpm * FT) / 60,
      heading,
      speedKmh: a.speedKt == null ? null : a.speedKt * 1.852,
      rateFpm: a.rateFpm,
      at: a.at,
    };
  });
}

/** Where a plane is at a moment (ms): flown on from its last position, for at most 25 s. */
export function flightAt(f: Flight, now: number): { e: number; n: number; alt: number | null } {
  const s = Math.max(0, Math.min(DEAD_RECKON_S, (now - f.at) / 1000));
  return { e: f.e + f.ve * s, n: f.n + f.vn * s, alt: f.alt == null ? null : f.alt + f.vup * s };
}

/** Over the square (|e|, |n| within half its side). */
export function overSquare(e: number, n: number, sizeM: number): boolean {
  const h = sizeM / 2;
  return Math.abs(e) <= h && Math.abs(n) <= h;
}

/** How big a plane is drawn (m nose to tail) on a square: larger than life, so it reads, and by its category. */
export function planeLength(category: string, sizeM: number): number {
  const base = Math.max(35, Math.min(110, sizeM * 0.024));
  const k: Record<string, number> = { A1: 0.45, A2: 0.65, A3: 1, A4: 1.05, A5: 1.3, A6: 0.8, A7: 0.5, B1: 0.5, B2: 0.6, B4: 0.4, B6: 0.4 };
  return base * (k[category] ?? 0.9);
}
