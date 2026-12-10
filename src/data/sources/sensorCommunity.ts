/**
 * Source: fine dust (PM2.5) measured by Sensor.Community, a worldwide network of low-cost sensors
 * that people put up on balconies and in gardens and share as open data. The API answers the
 * last five minutes of every outdoor sensor in a box, open to browsers (CORS) and with no key.
 *
 * Fetching (`fetchSensors`) is kept apart from parsing (`parseSensors`, a pure function on the
 * JSON) so tests can run the parser in Node.
 */

import type { BBox } from '../../geo/projection';
import type { Attribution } from '../types';

export const SENSOR_API = 'https://data.sensor.community/airrohr/v1/filter/';

export const SENSOR_ATTRIBUTION: Attribution = {
  text: 'Fine dust: Sensor.Community',
  licence: 'ODbL 1.0',
  url: 'https://sensor.community/',
};

/** One sensor's reading: PM2.5 and PM10 in µg/m³, averaged over the last five minutes. */
export interface AirSensor {
  id: number;
  lon: number;
  lat: number;
  pm25: number;
  pm10: number | null;
  /** when it was measured (ms since 1970) */
  at: number;
  /** a humidity sensor at the same spot reads this much (%), if there is one */
  humidity: number | null;
}

/** Readings past this are a sensor's error codes (999.9) or a fault. */
const MAX_UG = 900;
/** More than this many sensors in one box is more than a square can show. */
const MAX_SENSORS = 2000;

export class SensorProblem extends Error {
  constructor(readonly reason: 'network' | 'format') {
    super(`air sensors: ${reason}`);
  }
}

/** The box's corners as the API wants them: north-west, then south-east (lat, lon). */
export function sensorUrl(b: BBox): string {
  const f = (v: number) => v.toFixed(4);
  return `${SENSOR_API}box=${f(b.north)},${f(b.west)},${f(b.south)},${f(b.east)}`;
}

interface Reading {
  sensordatavalues?: Array<{ value_type?: string; value?: string | number }>;
  location?: { id?: number; latitude?: string | number; longitude?: string | number; indoor?: number | string };
  sensor?: { id?: number };
  timestamp?: string;
}

/** The API's times are UTC, written "2026-12-10 16:42:12". */
function parseTime(s: unknown): number {
  if (typeof s !== 'string') return NaN;
  return Date.parse(`${s.replace(' ', 'T')}Z`);
}

/**
 * Outdoor PM2.5 sensors with their readings averaged (the last five minutes can hold two), and
 * the humidity at the same spot where a weather sensor stands next to one: low-cost dust sensors
 * read high in fog and drizzle.
 */
export function parseSensors(json: unknown): AirSensor[] {
  if (!Array.isArray(json)) throw new SensorProblem('format');
  const dust = new Map<number, { lon: number; lat: number; loc: number; pm25: number[]; pm10: number[]; at: number }>();
  const humidity = new Map<number, number[]>();
  for (const r of json as Reading[]) {
    const loc = r?.location;
    if (!loc || Number(loc.indoor) === 1) continue;
    const lat = Number(loc.latitude);
    const lon = Number(loc.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const values = Array.isArray(r.sensordatavalues) ? r.sensordatavalues : [];
    const read = (type: string) => {
      const v = values.find((x) => x?.value_type === type);
      const n = v ? Number(v.value) : NaN;
      return Number.isFinite(n) ? n : NaN;
    };
    const h = read('humidity');
    if (Number.isFinite(h) && h >= 0 && h <= 100 && loc.id != null) {
      const list = humidity.get(Number(loc.id)) ?? [];
      list.push(h);
      humidity.set(Number(loc.id), list);
    }
    const p2 = read('P2');
    const id = Number(r.sensor?.id);
    if (!Number.isFinite(p2) || p2 < 0 || p2 > MAX_UG || !Number.isFinite(id)) continue;
    let s = dust.get(id);
    if (!s) {
      if (dust.size >= MAX_SENSORS) continue;
      s = { lon, lat, loc: Number(loc.id), pm25: [], pm10: [], at: 0 };
      dust.set(id, s);
    }
    s.pm25.push(p2);
    const p1 = read('P1');
    if (Number.isFinite(p1) && p1 >= 0 && p1 <= MAX_UG) s.pm10.push(p1);
    const at = parseTime(r.timestamp);
    if (Number.isFinite(at)) s.at = Math.max(s.at, at);
  }
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  return [...dust].map(([id, s]) => {
    const h = humidity.get(s.loc);
    return {
      id,
      lon: s.lon,
      lat: s.lat,
      pm25: mean(s.pm25),
      pm10: s.pm10.length ? mean(s.pm10) : null,
      at: s.at,
      humidity: h?.length ? mean(h) : null,
    };
  });
}

/** The sensors in a box. */
export async function fetchSensors(b: BBox, signal?: AbortSignal): Promise<AirSensor[]> {
  let json: unknown;
  try {
    const res = await fetch(sensorUrl(b), { signal });
    if (!res.ok) throw new SensorProblem('network');
    json = await res.json();
  } catch (err) {
    if (signal?.aborted || err instanceof SensorProblem) throw err;
    throw new SensorProblem('network');
  }
  return parseSensors(json);
}
