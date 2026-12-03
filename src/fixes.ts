/**
 * Buildings the user corrected: a point inside the building, and its new height or roof.
 *
 * The map data has no way to name a building (the tiles carry no ids), so a fix names a spot;
 * it changes the tallest building standing there. Fixes travel in the share link and are kept on
 * this device, so the same house is right again next time. They never leave the browser otherwise.
 */

import { makeProjector, type LngLat } from './geo/projection';
import { ROOF_CHOICES, type RoofChoice } from './geo/roof';

export interface Fix {
  lat: number;
  lon: number;
  /** the building's height to the top (m); unset = as on the map */
  height?: number;
  /** unset = as on the map */
  roof?: RoofChoice;
}

/** A link stays a link: no more buildings than this in one. */
export const MAX_FIXES = 30;
export const FIX_HEIGHT_MIN = 2;
export const FIX_HEIGHT_MAX = 1000;

const ROOF_CODES: Record<RoofChoice, string> = { flat: 'f', gabled: 'g', 'gabled-across': 'x', hipped: 'h', pyramidal: 'p' };

/** Six decimals: about a hand's width, so the spot stays inside even a garden shed. */
const coord = (v: number) => (Math.round(v * 1e6) / 1e6).toFixed(6);
const key = (f: Fix) => `${coord(f.lat)},${coord(f.lon)}`;

/** A fix as it is kept: its spot at the link's precision, so a reloaded link changes the same building. */
export function makeFix(at: LngLat, change: Pick<Fix, 'height' | 'roof'>): Fix {
  const f: Fix = { lat: Number(coord(at.lat)), lon: Number(coord(at.lon)) };
  if (change.height != null) f.height = Math.round(Math.min(FIX_HEIGHT_MAX, Math.max(FIX_HEIGHT_MIN, change.height)) * 10) / 10;
  if (change.roof) f.roof = change.roof;
  return f;
}

/** "48.776500,9.177200,12.5,g_48.777000,9.178000,,h": spot, height, roof; several joined by "_". */
export function encodeFixes(list: Fix[]): string {
  return list
    .slice(-MAX_FIXES)
    .map((f) => `${key(f)},${f.height ?? ''},${f.roof ? ROOF_CODES[f.roof] : ''}`)
    .join('_');
}

export function decodeFixes(raw: string | null | undefined): Fix[] {
  if (!raw) return [];
  const out: Fix[] = [];
  for (const part of raw.split('_')) {
    const [lat, lon, h, code] = part.split(',');
    const at = { lat: Number(lat), lon: Number(lon) };
    if (!lat || !lon || !Number.isFinite(at.lat) || !Number.isFinite(at.lon) || Math.abs(at.lat) > 85 || Math.abs(at.lon) > 180) continue;
    const height = h ? Number(h) : NaN;
    const roof = ROOF_CHOICES.find((c) => ROOF_CODES[c] === code);
    const fix = makeFix(at, { height: Number.isFinite(height) && height > 0 ? height : undefined, roof });
    if (fix.height != null || fix.roof) out.push(fix);
  }
  return out.slice(-MAX_FIXES);
}

export function sameFixes(a: Fix[], b: Fix[]): boolean {
  return a === b || encodeFixes(a) === encodeFixes(b);
}

/** Whether a fix lies in the square of `size` metres around `center`. */
export function fixInSquare(f: Fix, center: LngLat, size: number): boolean {
  const [e, n] = makeProjector(center).toLocal(f.lon, f.lat);
  return Math.abs(e) <= size / 2 && Math.abs(n) <= size / 2;
}

/**
 * The fixes for a square: those made on this device, then the link's. Later ones win where two
 * change the same building, so a link shows what its sender saw.
 */
export function fixesForSquare(center: LngLat, size: number, fromLink: Fix[], onDevice: Fix[]): Fix[] {
  const link = fromLink.filter((f) => fixInSquare(f, center, size));
  const taken = new Set(link.map(key));
  const mine = onDevice.filter((f) => fixInSquare(f, center, size) && !taken.has(key(f)));
  return [...mine, ...link].slice(-MAX_FIXES);
}

// ---------------------------------------------------------------- this device

const STORE_KEY = 'yp:fixes';
/** Oldest first; beyond this many the oldest are forgotten. */
const STORE_MAX = 300;

export function storedFixes(): Fix[] {
  try {
    return decodeStore(localStorage.getItem(STORE_KEY));
  } catch {
    return [];
  }
}

function decodeStore(raw: string | null): Fix[] {
  if (!raw) return [];
  const out: Fix[] = [];
  for (const part of raw.split('_')) out.push(...decodeFixes(part));
  return out;
}

/** Remember the fixes of one square: they replace whatever was kept for that square before. */
export function storeFixes(center: LngLat, size: number, fixes: Fix[]): void {
  try {
    const others = storedFixes().filter((f) => !fixInSquare(f, center, size));
    const all = [...others, ...fixes].slice(-STORE_MAX);
    if (all.length) localStorage.setItem(STORE_KEY, all.map((f) => encodeFixes([f])).join('_'));
    else localStorage.removeItem(STORE_KEY);
  } catch {
    /* private browsing: the fixes live in the link only */
  }
}
