/**
 * Source: where a flight goes, and whose it is. Virtual Radar Server's standing data (CC0), built
 * from what its users report, keeps the route on record for each call sign ("KLM66U": Madrid to
 * Amsterdam), one file per airline on GitHub, which browsers may read. The airline's file is
 * read when one of its planes is seen (KLM's is about 90 KB), so the request names an airline,
 * not a place. Airline names are hosted (`public/airports/airlines.json`, built with the airports).
 *
 * A route on record is what the call sign usually flies; a flight can differ, so the panel says so.
 */

export const ROUTES_BASE = 'https://raw.githubusercontent.com/vradarserver/standing-data/main/routes/schema-01/';
export const AIRLINES_URL = './airports/airlines.json';

export const ROUTES_ATTRIBUTION = { text: 'Routes and airlines: Virtual Radar Server', licence: 'CC0', url: 'https://github.com/vradarserver/standing-data' };

export interface Airline {
  icao: string;
  name: string;
  iata: string;
}

/** A call sign as the files write it: the airline's three letters, then the flight without leading zeros ("KLM066U" → "KLM66U"). */
export function callsignKey(callsign: string): string | null {
  const m = /^([A-Z]{3})0*([0-9][0-9A-Z]*)$/.exec(callsign.trim().toUpperCase());
  return m ? `${m[1]}${m[2]}` : null;
}

/** The airline of a call sign ("KLM66U" → "KLM"), or null for a registration ("PHBXA") or a short one. */
export function airlineOf(callsign: string): string | null {
  return callsignKey(callsign)?.slice(0, 3) ?? null;
}

export function routeUrl(airline: string): string {
  return `${ROUTES_BASE}${airline[0]}/${airline}-all.csv`;
}

/** An airline's routes file: call sign → the airports it flies, ICAO codes in order. */
export function parseRoutes(text: string): Map<string, string[]> {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const head = lines[0].split(',').map((h) => h.trim());
  const cs = head.indexOf('Callsign');
  const codes = head.indexOf('AirportCodes');
  const out = new Map<string, string[]>();
  if (cs < 0 || codes < 0) return out;
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const f = line.split(',');
    const key = callsignKey(f[cs] ?? '');
    const route = (f[codes] ?? '').split('-').map((c) => c.trim()).filter((c) => /^[A-Z0-9]{3,4}$/.test(c));
    if (key && route.length >= 2) out.set(key, route);
  }
  return out;
}

export function parseAirlines(json: unknown): Map<string, Airline> {
  const j = json as { columns?: string[]; rows?: unknown[][] } | null;
  const out = new Map<string, Airline>();
  if (!j || !Array.isArray(j.columns) || !Array.isArray(j.rows)) return out;
  const [i, n, a] = ['icao', 'name', 'iata'].map((c) => j.columns!.indexOf(c));
  for (const r of j.rows) {
    if (!Array.isArray(r) || typeof r[i] !== 'string' || typeof r[n] !== 'string') continue;
    out.set(r[i] as string, { icao: r[i] as string, name: r[n] as string, iata: typeof r[a] === 'string' ? (r[a] as string) : '' });
  }
  return out;
}

const routeFiles = new Map<string, Promise<Map<string, string[]>>>();
let airlines: Promise<Map<string, Airline>> | null = null;

/** An airline's routes, read once; an airline with no file has none (and a failed read is tried again later). */
export function loadRoutes(airline: string): Promise<Map<string, string[]>> {
  let p = routeFiles.get(airline);
  if (!p) {
    p = fetch(routeUrl(airline))
      .then((res) => (res.ok ? res.text().then(parseRoutes) : res.status === 404 ? new Map<string, string[]>() : Promise.reject(new Error(`routes ${res.status}`))))
      .catch((err) => {
        routeFiles.delete(airline);
        throw err;
      });
    routeFiles.set(airline, p);
  }
  return p;
}

export function loadAirlines(): Promise<Map<string, Airline>> {
  airlines ??= fetch(AIRLINES_URL)
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`airlines ${res.status}`))))
    .then(parseAirlines)
    .catch((err) => {
      airlines = null;
      throw err;
    });
  return airlines;
}

/** Arriving at, leaving from, or passing an airport, by the route on record; null if the route doesn't name it. */
export function legAt(route: string[], icao: string): 'arriving' | 'departing' | 'via' | null {
  const i = route.indexOf(icao);
  if (i < 0) return null;
  if (i === 0) return 'departing';
  if (i === route.length - 1) return 'arriving';
  return 'via';
}
