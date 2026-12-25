/**
 * Source: the world's airports with scheduled flights, from OurAirports (public domain), built into
 * `public/airports/airports.json` by `tools/airports/build.mjs`: about 3,300 large and medium
 * airports with their ICAO and IATA codes, name, town, country and reference point. The same file
 * for everyone, read once the Flights layer is on, so it says nothing about the place looked at.
 */

import { makeProjector, type LngLat } from '../../geo/projection';

export const AIRPORTS_URL = './airports/airports.json';

export const AIRPORTS_ATTRIBUTION = { text: 'Airports: OurAirports', licence: 'public domain', url: 'https://ourairports.com/' };

export interface Airport {
  icao: string;
  iata: string;
  name: string;
  city: string;
  /** ISO 3166 code */
  country: string;
  lat: number;
  lon: number;
  /** a large airport (OurAirports' "large_airport") */
  large: boolean;
}

export class AirportsProblem extends Error {
  constructor(readonly reason: 'network' | 'format') {
    super(`airports: ${reason}`);
  }
}

export function parseAirports(json: unknown): Airport[] {
  const j = json as { columns?: string[]; rows?: unknown[][] } | null;
  if (!j || !Array.isArray(j.columns) || !Array.isArray(j.rows)) throw new AirportsProblem('format');
  const at = (name: string) => j.columns!.indexOf(name);
  const c = { icao: at('icao'), iata: at('iata'), name: at('name'), city: at('city'), country: at('country'), lat: at('lat'), lon: at('lon'), large: at('large') };
  if (c.lat < 0 || c.lon < 0 || c.name < 0) throw new AirportsProblem('format');
  const str = (r: unknown[], k: number) => (k >= 0 && typeof r[k] === 'string' ? (r[k] as string) : '');
  const out: Airport[] = [];
  for (const r of j.rows) {
    if (!Array.isArray(r)) continue;
    const lat = Number(r[c.lat]);
    const lon = Number(r[c.lon]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    out.push({ icao: str(r, c.icao), iata: str(r, c.iata), name: str(r, c.name), city: str(r, c.city), country: str(r, c.country), lat, lon, large: Number(r[c.large]) === 1 });
  }
  return out;
}

let loading: Promise<Airport[]> | null = null;

/** The list, read once (and again after a failure). */
export function loadAirports(): Promise<Airport[]> {
  loading ??= fetch(AIRPORTS_URL)
    .then((res) => {
      if (!res.ok) throw new AirportsProblem('network');
      return res.json();
    })
    .then(parseAirports)
    .catch((err) => {
      loading = null;
      throw err instanceof AirportsProblem ? err : new AirportsProblem('network');
    });
  return loading;
}

/** An airport with how far its reference point is from a place (m) and which way (0 north … 7 north-west). */
export interface AirportNear {
  airport: Airport;
  distanceM: number;
  e: number;
  n: number;
}

/** The airports nearest a place, within `maxM`, nearest first. */
export function airportsNear(list: Airport[], center: LngLat, maxM: number, count: number): AirportNear[] {
  const p = makeProjector(center);
  // a quick cut first: a degree of latitude is about 111 km
  const dLat = maxM / 111_000 + 0.01;
  const dLon = dLat / Math.max(0.05, Math.cos((center.lat * Math.PI) / 180));
  const out: AirportNear[] = [];
  for (const a of list) {
    if (Math.abs(a.lat - center.lat) > dLat) continue;
    let dl = Math.abs(a.lon - center.lon);
    if (dl > 180) dl = 360 - dl;
    if (dl > dLon) continue;
    const [e, n] = p.toLocal(a.lon, a.lat);
    const d = Math.hypot(e, n);
    if (d <= maxM) out.push({ airport: a, distanceM: d, e, n });
  }
  return out.sort((a, b) => a.distanceM - b.distanceM).slice(0, count);
}

/** An airport by its code (IATA "AMS" or ICAO "EHAM"), or null. */
export function airportByCode(list: Airport[], code: string): Airport | null {
  const c = code.trim().toUpperCase();
  if (!/^[A-Z0-9]{3,4}$/.test(c)) return null;
  return list.find((a) => a.iata === c) ?? list.find((a) => a.icao === c) ?? null;
}

/** Words that mean "airport" in the languages people search in; with one, a search is for an airport. */
const AIRPORT_WORDS = new Set([
  'airport', 'airports', 'international', 'intl', 'aeroport', 'aeropuerto', 'aeroporto', 'aeroportos', 'aerodromo', 'flughafen',
  'flugplatz', 'flughafens', 'luchthaven', 'lufthavn', 'flygplats', 'lentoasema', 'lotnisko', 'letiste', 'repuloter', 'havalimani',
  'havaalani', 'aerodrom', 'aeropuertos', 'aeroportul', 'zracna', 'luka',
]);

/** Lower case, without accents: "Zürich" → "zurich". */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/**
 * Airports a search means. A code ("ZRH", "zrh", "LSZH") is that airport. Otherwise only a search
 * with a word for airport in it ("Zurich Airport", "Flughafen Zürich", "aeropuerto de Madrid")
 * looks at names and towns: every other word must begin a word of either. Large airports first.
 */
export function searchAirports(list: Airport[], q: string, max = 3): Airport[] {
  const code = q.trim();
  if (/^[A-Za-z0-9]{3,4}$/.test(code)) {
    const a = airportByCode(list, code);
    if (a) return [a];
  }
  const words = fold(q).split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.some((w) => AIRPORT_WORDS.has(w))) return [];
  const rest = words.filter((w) => !AIRPORT_WORDS.has(w) && w.length >= 2 && !['de', 'di', 'da', 'do', 'del', 'of', 'the', 'la', 'le', 'el', 'am'].includes(w));
  if (!rest.length) return [];
  const out: Airport[] = [];
  for (const a of list) {
    const hay = fold(`${a.name} ${a.city}`).split(/[^a-z0-9]+/);
    if (rest.every((w) => hay.some((h) => h.startsWith(w)))) out.push(a);
  }
  return out.sort((a, b) => Number(b.large) - Number(a.large)).slice(0, max);
}

/**
 * An airport's short name, as people say it in a route: its name without the generic words
 * ("Milano Linate Airport" → "Milano Linate", "Zürich Airport" → "Zürich"), else its town.
 */
export function shortName(a: Airport): string {
  const s = a.name
    .replace(/\b(international|intercontinental|regional|municipal|airport|airfield|aerodrome|air base|intl\.?)\b/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+,/g, ',')
    .replace(/^[\s\-–,]+|[\s\-–,]+$/g, '')
    .trim();
  return s || a.city || a.icao;
}

/** How an airport is named in the panel: "Amsterdam Airport Schiphol (AMS)". */
export function airportLabel(a: Airport): string {
  return a.iata ? `${a.name} (${a.iata})` : a.name;
}
