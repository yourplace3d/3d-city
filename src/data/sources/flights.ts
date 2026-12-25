/**
 * Source: the planes near a place right now, from the positions they broadcast (ADS-B), picked up
 * by volunteers' receivers and shared by adsb.fi. Each plane: its call sign, registration, type,
 * where it is, how high, how fast and which way, and whether it's on the ground.
 *
 * adsb.fi, like adsb.lol, sends no CORS header, so a page can't read it. A small relay (a Supabase
 * Edge Function, `docs/supabase/flights.ts`) asks it for the square and adds that header; it also
 * keeps an answer for 10 seconds, so many people looking at one airport make one request. The answer
 * is readsb's JSON, which adsb.fi, adsb.lol and airplanes.live share, passed on as it is.
 *
 * Fetching (`fetchFlights`) is kept apart from parsing (`parseFlights`, a pure function on the
 * JSON) so tests can run the parser in Node.
 */

import type { LngLat } from '../../geo/projection';
import type { Attribution } from '../types';

/** The relay; a build can point elsewhere with VITE_FLIGHTS_URL. */
export const FLIGHTS_URL: string = import.meta.env?.VITE_FLIGHTS_URL || 'https://qutcoxmxujtnicbmdqqv.supabase.co/functions/v1/flights';

export const FLIGHTS_ATTRIBUTION: Attribution = {
  text: 'Flights: adsb.fi, from volunteers’ ADS-B receivers',
  url: 'https://adsb.fi/',
};

export interface Aircraft {
  /** the transponder's address, the same for one plane all its life */
  hex: string;
  /** the flight's call sign ("KLM66U"), or '' */
  callsign: string;
  /** registration ("PH-AXF"), or '' */
  reg: string;
  /** ICAO type designator ("A21N"), or '' */
  type: string;
  /** the type in words ("AIRBUS A-321neo"), where the feed has it, or '' */
  desc: string;
  /** ADS-B emitter category: A1 light … A5 heavy, A7 rotorcraft, B gliders and balloons; '' unknown */
  category: string;
  lat: number;
  lon: number;
  onGround: boolean;
  /** barometric altitude (ft, against 1013.25 hPa), or null */
  altBaroFt: number | null;
  /** GPS altitude (ft, over the WGS84 ellipsoid), or null */
  altGeomFt: number | null;
  /** the altimeter setting the crew dialled in (hPa), or null */
  qnh: number | null;
  /** ground speed (knots), or null */
  speedKt: number | null;
  /** which way it moves (degrees from north), or null */
  track: number | null;
  /** climbing (+) or descending (−), ft a minute, or null */
  rateFpm: number | null;
  /** when its position was received (ms since 1970) */
  at: number;
}

export class FlightsProblem extends Error {
  constructor(readonly reason: 'network' | 'format' | 'busy') {
    super(`flights: ${reason}`);
  }
}

/** Positions older than this (s) are left out: the plane has landed, or flown out of reach. */
const MAX_AGE_S = 60;
/** More than this many in one answer is more than a square can show. */
const MAX_AIRCRAFT = 600;

/** How far around a place to ask (nautical miles, whole, 1–30). */
export function radiusNm(metres: number): number {
  return Math.max(1, Math.min(30, Math.ceil(metres / 1852)));
}

/** The relay's address for a place; the place is rounded to about a kilometre. */
export function flightsUrl(c: LngLat, metres: number): string {
  return `${FLIGHTS_URL}?lat=${c.lat.toFixed(2)}&lon=${c.lon.toFixed(2)}&dist=${radiusNm(metres)}`;
}

interface Raw {
  hex?: string;
  flight?: string;
  r?: string;
  t?: string;
  desc?: string;
  category?: string;
  lat?: number;
  lon?: number;
  alt_baro?: number | string;
  alt_geom?: number;
  nav_qnh?: number;
  gs?: number;
  track?: number;
  true_heading?: number;
  mag_heading?: number;
  baro_rate?: number;
  geom_rate?: number;
  seen_pos?: number;
  seen?: number;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
/** readsb writes characters it didn't get as @: "@@@@@@@" is no call sign */
const sign = (v: unknown): string => text(v).replace(/@/g, '').trim();

/**
 * The planes in a readsb answer (`ac` from adsb.lol and airplanes.live, `aircraft` from adsb.fi).
 * Vehicles on the apron and obstacles (category C) are left out, and so are stale positions.
 */
export function parseFlights(json: unknown): Aircraft[] {
  const j = json as { now?: number; ac?: Raw[]; aircraft?: Raw[] } | null;
  const list = j && (Array.isArray(j.ac) ? j.ac : Array.isArray(j.aircraft) ? j.aircraft : null);
  if (!list) throw new FlightsProblem('format');
  // adsb.lol says when in ms, adsb.fi in seconds
  const raw = num(j!.now) ?? Date.now();
  const now = raw < 1e11 ? raw * 1000 : raw;
  const out: Aircraft[] = [];
  for (const a of list) {
    if (out.length >= MAX_AIRCRAFT) break;
    const lat = num(a?.lat);
    const lon = num(a?.lon);
    const hex = text(a?.hex).toLowerCase();
    if (lat == null || lon == null || !hex || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const category = text(a.category).toUpperCase();
    const type = text(a.t).toUpperCase();
    if (category.startsWith('C') || type === 'GND' || type === 'TWR') continue;
    const age = num(a.seen_pos) ?? num(a.seen) ?? 0;
    if (age > MAX_AGE_S) continue;
    const ground = a.alt_baro === 'ground';
    const qnh = num(a.nav_qnh);
    out.push({
      hex,
      callsign: sign(a.flight),
      reg: text(a.r),
      type,
      desc: text(a.desc),
      category,
      lat,
      lon,
      onGround: ground,
      altBaroFt: ground ? null : num(a.alt_baro),
      altGeomFt: num(a.alt_geom),
      qnh: qnh != null && qnh > 900 && qnh < 1100 ? qnh : null,
      speedKt: num(a.gs),
      track: num(a.track) ?? num(a.true_heading) ?? num(a.mag_heading),
      rateFpm: num(a.baro_rate) ?? num(a.geom_rate),
      at: now - age * 1000,
    });
  }
  return out;
}

/** The planes within `metres` of a place. */
export async function fetchFlights(c: LngLat, metres: number, signal?: AbortSignal): Promise<Aircraft[]> {
  let res: Response;
  try {
    res = await fetch(flightsUrl(c, metres), { signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new FlightsProblem('network');
  }
  if (res.status === 429 || res.status === 503) throw new FlightsProblem('busy');
  if (!res.ok) throw new FlightsProblem('network');
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new FlightsProblem('format');
  }
  return parseFlights(json);
}
