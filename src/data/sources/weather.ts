/**
 * Source: the weather at a place, from the German weather service (Deutscher Wetterdienst, DWD),
 * through Bright Sky, a free, open-source service that reads DWD's open data server and answers
 * per place in JSON, open to browsers (CORS) and with no key. DWD's own server can't be read from
 * a web page (it sends no CORS header), so Bright Sky is the way in.
 *
 * - In Germany: what DWD's weather stations measured, every half hour (`/current_weather`).
 * - Elsewhere: DWD's forecast for the hour (MOSMIX, about 5,400 places worldwide), as no
 *   measurement is near (`/weather`).
 *
 * The Air layer uses it for the wind (its clouds drift with it) and the humidity (dust sensors read
 * too high in fog and drizzle). Only the square's centre, rounded to about a kilometre, is sent.
 *
 * Fetching (`fetchWeather`) is kept apart from parsing (`parseCurrent`, `parseForecast`, pure
 * functions on the JSON) so tests can run the parsers in Node.
 */

import type { LngLat } from '../../geo/projection';
import type { Attribution } from '../types';

export const WEATHER_API = 'https://api.brightsky.dev/';

export const WEATHER_ATTRIBUTION: Attribution = {
  text: 'Weather: Deutscher Wetterdienst, via Bright Sky',
  url: 'https://brightsky.dev/',
};

export interface Weather {
  /** the weather station (measured) or forecast place, as DWD names it */
  place: string;
  /** how far it is from the square's centre (m) */
  distanceM: number;
  /** measured (true) or forecast (false) */
  measured: boolean;
  /** when (ms since 1970) */
  at: number;
  /** where the wind comes from (degrees, 0 north, 90 east), or null */
  windFrom: number | null;
  /** km/h, or null */
  windKmh: number | null;
  /** relative humidity (%), or null */
  humidity: number | null;
  /** DWD's word for it: dry, fog, rain, sleet, snow, hail, thunderstorm; or null */
  condition: string | null;
}

export class WeatherProblem extends Error {
  constructor(readonly reason: 'network' | 'format') {
    super(`weather: ${reason}`);
  }
}

/** Where DWD's stations measure (Germany, roughly): elsewhere only its forecast is asked for. */
export const MEASURED_BOX = { south: 47.2, west: 5.8, north: 55.1, east: 15.1 };

export function measuredAt(c: LngLat): boolean {
  const b = MEASURED_BOX;
  return c.lat >= b.south && c.lat <= b.north && c.lon >= b.west && c.lon <= b.east;
}

/** About a kilometre: the weather is the same, and the place looked at stays vague. */
const round = (v: number) => v.toFixed(2);

export function currentUrl(c: LngLat): string {
  return `${WEATHER_API}current_weather?lat=${round(c.lat)}&lon=${round(c.lon)}`;
}

/** The forecast for the hour that `now` is in. */
export function forecastUrl(c: LngLat, now: number): string {
  const hour = Math.floor(now / 3_600_000) * 3_600_000;
  const iso = (ms: number) => encodeURIComponent(new Date(ms).toISOString().replace('.000Z', '+00:00'));
  return `${WEATHER_API}weather?lat=${round(c.lat)}&lon=${round(c.lon)}&date=${iso(hour)}&last_date=${iso(hour + 3_600_000)}`;
}

/** Relative humidity (%) from the temperature and the dew point (°C), by the Magnus formula. */
export function humidityOf(temperature: number, dewPoint: number): number {
  const e = (t: number) => Math.exp((17.625 * t) / (243.04 + t));
  return Math.max(0, Math.min(100, (100 * e(dewPoint)) / e(temperature)));
}

/** DWD's station names come cut at 20 letters and forecast places in capitals: "Stuttgart (Schnarren", "LONDON WEATHER CENT.". */
export function placeName(raw: unknown): string {
  let s = typeof raw === 'string' ? raw.trim() : '';
  const open = s.lastIndexOf('(');
  if (open > 0 && s.indexOf(')', open) < 0) s = s.slice(0, open).trim();
  if (s && s === s.toUpperCase()) s = s.toLowerCase().replace(/(^|[\s\-/(])(\p{L})/gu, (_, a: string, b: string) => a + b.toUpperCase());
  return s.replace(/\s+/g, ' ');
}

interface Source {
  id?: number;
  station_name?: string;
  distance?: number;
}
interface Record_ {
  source_id?: number;
  timestamp?: string;
  wind_direction?: number | null;
  wind_direction_10?: number | null;
  wind_speed?: number | null;
  wind_speed_10?: number | null;
  relative_humidity?: number | null;
  temperature?: number | null;
  dew_point?: number | null;
  condition?: string | null;
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function toWeather(w: Record_, src: Source | undefined, measured: boolean): Weather {
  const t = finite(w.temperature);
  const d = finite(w.dew_point);
  const from = finite(w.wind_direction_10 ?? w.wind_direction);
  return {
    place: placeName(src?.station_name),
    distanceM: finite(src?.distance) ?? 0,
    measured,
    at: Date.parse(w.timestamp ?? '') || 0,
    windFrom: from == null ? null : ((from % 360) + 360) % 360,
    windKmh: finite(w.wind_speed_10 ?? w.wind_speed),
    humidity: finite(w.relative_humidity) ?? (t != null && d != null ? humidityOf(t, d) : null),
    condition: typeof w.condition === 'string' ? w.condition : null,
  };
}

/** `/current_weather`: what was measured, or null if it has no wind. */
export function parseCurrent(json: unknown): Weather | null {
  const j = json as { weather?: Record_; sources?: Source[] } | null;
  if (!j || typeof j !== 'object' || !j.weather) throw new WeatherProblem('format');
  const src = j.sources?.find((s) => s.id === j.weather!.source_id) ?? j.sources?.[0];
  const w = toWeather(j.weather, src, true);
  return w.windKmh == null ? null : w;
}

/** `/weather`: the forecast record closest to `now`, or null. */
export function parseForecast(json: unknown, now: number): Weather | null {
  const j = json as { weather?: Record_[]; sources?: Source[] } | null;
  if (!j || typeof j !== 'object' || !Array.isArray(j.weather)) throw new WeatherProblem('format');
  let best: Record_ | null = null;
  let gap = Infinity;
  for (const w of j.weather) {
    const g = Math.abs((Date.parse(w.timestamp ?? '') || 0) - now);
    if (g < gap && finite(w.wind_speed) != null) {
      gap = g;
      best = w;
    }
  }
  if (!best) return null;
  const src = j.sources?.find((s) => s.id === best!.source_id);
  return toWeather(best, src, false);
}

async function get(url: string, signal?: AbortSignal): Promise<unknown | null> {
  let res: Response;
  try {
    res = await fetch(url, { signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new WeatherProblem('network');
  }
  // Bright Sky says 404 where no station or forecast place is near
  if (res.status === 404) return null;
  if (!res.ok) throw new WeatherProblem('network');
  try {
    return await res.json();
  } catch {
    throw new WeatherProblem('format');
  }
}

/** The weather now at a place: measured if a station is near (Germany), else DWD's forecast for the hour; null if neither. */
export async function fetchWeather(c: LngLat, signal?: AbortSignal, now = Date.now()): Promise<Weather | null> {
  const current = measuredAt(c) ? await get(currentUrl(c), signal) : null;
  const measured = current ? parseCurrent(current) : null;
  // a measurement more than two hours old is no longer "now"
  if (measured && now - measured.at < 2 * 3_600_000) return measured;
  const forecast = await get(forecastUrl(c, now), signal);
  return forecast ? parseForecast(forecast, now) : null;
}
