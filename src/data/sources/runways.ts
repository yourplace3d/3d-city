/**
 * Source: the runways of the airports the Flights layer knows, both ends of each with their place,
 * from OurAirports (public domain), built into `public/airports/runways.json` with the airports.
 * Read once an airport is in the square, for the takeoff queue (`match/queue.ts`).
 */

export const RUNWAYS_URL = './airports/runways.json';

export interface Runway {
  icao: string;
  /** the low end's name and place ("7L"), and the high end's ("25R") */
  le: string;
  he: string;
  leLat: number;
  leLon: number;
  heLat: number;
  heLon: number;
  widthM: number;
}

export function parseRunways(json: unknown): Runway[] {
  const j = json as { columns?: string[]; rows?: unknown[][] } | null;
  if (!j || !Array.isArray(j.columns) || !Array.isArray(j.rows)) return [];
  const at = (n: string) => j.columns!.indexOf(n);
  const k = { icao: at('icao'), le: at('le'), he: at('he'), leLat: at('leLat'), leLon: at('leLon'), heLat: at('heLat'), heLon: at('heLon'), widthM: at('widthM') };
  const out: Runway[] = [];
  for (const r of j.rows) {
    if (!Array.isArray(r)) continue;
    const nums = [r[k.leLat], r[k.leLon], r[k.heLat], r[k.heLon]].map(Number);
    if (nums.some((v) => !Number.isFinite(v))) continue;
    out.push({ icao: String(r[k.icao]), le: String(r[k.le]), he: String(r[k.he]), leLat: nums[0], leLon: nums[1], heLat: nums[2], heLon: nums[3], widthM: Number(r[k.widthM]) || 45 });
  }
  return out;
}

let loading: Promise<Runway[]> | null = null;

export function loadRunways(): Promise<Runway[]> {
  loading ??= fetch(RUNWAYS_URL)
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`runways ${res.status}`))))
    .then(parseRunways)
    .catch((err) => {
      loading = null;
      throw err;
    });
  return loading;
}
