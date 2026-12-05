/**
 * Satellite pictures from the open Sentinel-2 archive: where they are, and which exist.
 *
 * The two Sentinel-2 satellites of the EU's Copernicus programme photograph all land every few
 * days, 10 m to the pixel. Their pictures are free for any use with a credit line. A copy that a
 * browser can read directly (cloud-optimised GeoTIFFs, open to any site) is kept in a public
 * bucket on Amazon's cloud by Element 84; no account or key. So the app needs no server: it
 * lists the pictures of one place and reads the part under the model's square.
 *
 * The archive cuts the world into tiles of 110 × 110 km, named after the military grid (MGRS):
 * UTM zone, latitude band, 100 km square, e.g. 29SMC for Lisbon. Each picture of a tile is a
 * folder with the true-colour image (TCI) and the satellite's own map of what it saw in each
 * pixel (SCL: cloud, shadow, water, …), which tells whether a place was under a cloud.
 */

import { utmForward, utmInverse } from '../../geo/crs';
import { makeProjector, type LngLat } from '../../geo/projection';
import type { Attribution } from '../types';

export const SENTINEL_BUCKET = 'https://sentinel-cogs.s3.us-west-2.amazonaws.com';
const COLLECTION = 'sentinel-s2-l2a-cogs';

/** The first pictures in the archive are from 2015; whole years from 2016. */
export const SENTINEL_FIRST_YEAR = 2016;

/** The credit the Copernicus licence asks for, with the year the picture was taken. */
export function sentinelAttribution(year: number): Attribution {
  return {
    text: `Contains modified Copernicus Sentinel data ${year}`,
    licence: 'Copernicus Sentinel data terms',
    url: 'https://sentinels.copernicus.eu/documents/247904/690755/Sentinel_Data_Legal_Notice',
  };
}

// ------------------------------------------------------------------ tiles

export interface SentinelTile {
  /** UTM zone, 1–60 */
  zone: number;
  /** latitude band, C–X: N and later are north of the equator */
  band: string;
  /** the 100 km square's two letters */
  square: string;
}

export const tileName = (t: SentinelTile): string => `${String(t.zone).padStart(2, '0')}${t.band}${t.square}`;
export const tileIsSouth = (t: SentinelTile): boolean => t.band < 'N';
export const sameTile = (a: SentinelTile, b: SentinelTile): boolean => a.zone === b.zone && a.band === b.band && a.square === b.square;

const BANDS = 'CDEFGHJKLMNPQRSTUVWX';
const COLUMNS = ['ABCDEFGH', 'JKLMNPQR', 'STUVWXYZ'];
const ROWS = 'ABCDEFGHJKLMNPQRSTUV';

/** The UTM zone of a point, with the grid's two exceptions: south-west Norway and Svalbard. */
export function utmZoneOf(lon: number, lat: number): number {
  const wrapped = ((((lon + 180) % 360) + 360) % 360) - 180;
  if (lat >= 56 && lat < 64 && wrapped >= 3 && wrapped < 12) return 32;
  if (lat >= 72 && lat < 84) {
    if (wrapped >= 0 && wrapped < 9) return 31;
    if (wrapped >= 9 && wrapped < 21) return 33;
    if (wrapped >= 21 && wrapped < 33) return 35;
    if (wrapped >= 33 && wrapped < 42) return 37;
  }
  return Math.min(60, Math.floor((wrapped + 180) / 6) + 1);
}

const bandOf = (lat: number): string => BANDS[Math.max(0, Math.min(19, Math.floor((lat + 80) / 8)))];

/** The tile whose 100 km square holds a point given in a zone's UTM metres. */
function tileAt(e: number, n: number, zone: number, south: boolean): SentinelTile | null {
  const col = Math.floor(e / 100000);
  const row = Math.floor(n / 100000);
  const letter = COLUMNS[(zone - 1) % 3][col - 1];
  if (!letter) return null;
  // a square is named after the band its middle lies in, also where a band's edge runs through it
  const [, lat] = utmInverse((col + 0.5) * 100000, (row + 0.5) * 100000, zone, south);
  return { zone, band: bandOf(lat), square: letter + ROWS[(((row + (zone % 2 === 0 ? 5 : 0)) % 20) + 20) % 20] };
}

/**
 * The tile to take a square's picture from, or null near the poles, where there are none.
 *
 * Tiles reach about 10 km beyond their 100 km square to the east and south, and not at all to the
 * west and north. So the tile of the square's north-west corner (in the grid's own directions)
 * covers all of a square up to that size.
 */
export function tileForSquare(center: LngLat, sizeM: number): SentinelTile | null {
  if (center.lat > 83.5 || center.lat < -79.5) return null;
  const zone = utmZoneOf(center.lon, center.lat);
  const south = center.lat < 0;
  const p = makeProjector(center);
  const h = sizeM / 2;
  let west = Infinity;
  let north = -Infinity;
  for (const [de, dn] of [[-h, -h], [h, -h], [-h, h], [h, h]]) {
    const { lon, lat } = p.toLngLat(de, dn);
    const [e, n] = utmForward(lon, lat, zone, south);
    west = Math.min(west, e);
    north = Math.max(north, n);
  }
  return tileAt(west, north, zone, south);
}

/** The same square in the latitude band next door: tried when the first name has no pictures. */
export function tileInBand(tile: SentinelTile, step: -1 | 1): SentinelTile | null {
  const band = BANDS[BANDS.indexOf(tile.band) + step];
  return band ? { ...tile, band } : null;
}

// ------------------------------------------------------------------ pictures

/** One picture of a tile, by its name in the archive: S2B_29SMC_20261119_0_L2A. */
export interface Scene {
  /** as links carry it, without the processing level: S2B_29SMC_20261119_0 */
  id: string;
  tile: SentinelTile;
  /** the day it was taken (UTC), YYYY-MM-DD */
  date: string;
}

const SCENE = /^(S2[A-D])_(\d{2})([C-X])([A-Z]{2})_(\d{4})(\d{2})(\d{2})_(\d)$/;

/** A picture from its name, with or without the "_L2A" at the end; null for anything else. */
export function parseScene(name: string): Scene | null {
  const id = name.replace(/_L2A$/, '');
  const m = SCENE.exec(id);
  if (!m) return null;
  const zone = Number(m[2]);
  const month = Number(m[6]);
  const day = Number(m[7]);
  if (zone < 1 || zone > 60 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { id, tile: { zone, band: m[3], square: m[4] }, date: `${m[5]}-${m[6]}-${m[7]}` };
}

const tileFolder = (t: SentinelTile): string => `${COLLECTION}/${t.zone}/${t.band}/${t.square}`;

/** The address of a picture's true-colour image, or of its map of clouds. */
export function sceneFile(scene: Scene, file: 'TCI' | 'SCL'): string {
  const [year, month] = scene.date.split('-');
  return `${SENTINEL_BUCKET}/${tileFolder(scene.tile)}/${year}/${Number(month)}/${scene.id}_L2A/${file}.tif`;
}

/** The address that lists a tile's pictures of one month. */
export function monthListingUrl(tile: SentinelTile, year: number, month: number): string {
  return `${SENTINEL_BUCKET}/?list-type=2&delimiter=/&prefix=${tileFolder(tile)}/${year}/${month}/`;
}

/** The pictures in a month's listing, newest first; a second picture of a day after the first. */
export function parseListing(xml: string): Scene[] {
  const out: Scene[] = [];
  for (const m of xml.matchAll(/<Prefix>[^<]*\/([^/<]+)\/<\/Prefix>/g)) {
    const scene = parseScene(m[1]);
    if (scene && /_L2A$/.test(m[1])) out.push(scene);
  }
  return out.sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : b.date.localeCompare(a.date)));
}

/** A tile's pictures of one month, newest first. An empty month is an empty list, not an error. */
export async function listMonth(tile: SentinelTile, year: number, month: number, fetchFn: typeof fetch, signal?: AbortSignal): Promise<Scene[]> {
  const res = await fetchFn(monthListingUrl(tile, year, month), { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseListing(await res.text());
}

// ------------------------------------------------------------------ what the satellite saw

export interface Cover {
  /** the share of the place marked as cloud or a cloud's shadow */
  cloud: number;
  /** the share of it in solid patches of cloud: marked pixels with marked pixels all around */
  solid: number;
  /** the share the satellite didn't record */
  missing: number;
}

/**
 * How much of a place was hidden, from the picture's map of classes (one byte per pixel, `width`
 * to a row): 0 nothing recorded, 1 faulty, 3 cloud shadow, 8 and 9 cloud, 10 thin high cloud.
 *
 * The map errs in one known way: bright roofs, squares and sand are marked as cloud, pixel by
 * pixel, so a sunny city can be "5 % cloudy". Real clouds and their shadows come in patches. So
 * the solid share counts only marked pixels whose neighbours are all marked too (the edge of the
 * place counts as marked, so a cloud coming in from the side isn't worn away).
 */
export function coverOf(classes: Uint8Array, width: number): Cover {
  const n = classes.length;
  if (!n || width < 1) return { cloud: 0, solid: 0, missing: 1 };
  const height = Math.ceil(n / width);
  const marked = (c: number) => c === 3 || c === 8 || c === 9 || c === 10;
  let cloud = 0;
  let solid = 0;
  let missing = 0;
  for (let i = 0; i < n; i++) {
    const c = classes[i];
    if (c === 0 || c === 1) missing++;
    if (!marked(c)) continue;
    cloud++;
    const x = i % width;
    const y = (i - x) / width;
    let all = true;
    for (let dy = -1; dy <= 1 && all; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        const yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue;
        if (!marked(classes[yy * width + xx])) {
          all = false;
          break;
        }
      }
    }
    if (all) solid++;
  }
  return { cloud: cloud / n, solid: solid / n, missing: missing / n };
}

/**
 * A picture counts as clear over a place below these shares: hardly any solid cloud, and not so
 * many scattered marks that they could be more than bright roofs.
 */
export const CLEAR_MAX_SOLID = 0.01;
export const CLEAR_MAX_CLOUD = 0.08;
export const CLEAR_MAX_MISSING = 0.01;

export const isClear = (cover: Cover): boolean => cover.solid <= CLEAR_MAX_SOLID && cover.cloud <= CLEAR_MAX_CLOUD && cover.missing <= CLEAR_MAX_MISSING;

// ------------------------------------------------------------------ looking through time

export interface Checked extends Cover {
  scene: Scene;
  clear: boolean;
}

export interface SearchOptions {
  tile: SentinelTile;
  /** the day to start from (YYYY-MM-DD), itself included */
  from: string;
  /** -1: this day and earlier, newest first; 1: this day and later, oldest first */
  direction: -1 | 1;
  /** never look past this day (the archive's first year going back, today going forward) */
  until: string;
  /** how many months to look through before giving up */
  months: number;
  /** a picture to try before any other on its day (the one a link names) */
  prefer?: string;
  list(year: number, month: number): Promise<Scene[]>;
  check(scene: Scene): Promise<Checked>;
  onChecked?(c: Checked): void;
  signal?: AbortSignal;
}

export interface SearchResult {
  found: Checked | null;
  /** pictures looked at */
  looked: number;
  /** the first day not looked at yet in this direction; null when `until` was reached */
  next: string | null;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** How many pictures are checked at once: enough to be quick, few enough to waste little. */
const AT_ONCE = 3;

/** The first clear picture from a day on, going back or forward in time. */
export async function findClear(o: SearchOptions): Promise<SearchResult> {
  let [year, month] = o.from.split('-').map(Number);
  const [untilYear, untilMonth] = o.until.split('-').map(Number);
  let looked = 0;
  for (let k = 0; k < o.months; k++) {
    if (o.direction < 0 ? year < untilYear || (year === untilYear && month < untilMonth) : year > untilYear || (year === untilYear && month > untilMonth)) {
      return { found: null, looked, next: null };
    }
    o.signal?.throwIfAborted();
    const inRange = (s: Scene) => (o.direction < 0 ? s.date <= o.from && s.date >= o.until : s.date >= o.from && s.date <= o.until);
    const scenes = (await o.list(year, month)).filter(inRange);
    // newest first going back, oldest first going forward; the preferred one leads its day
    scenes.sort((a, b) => (a.date === b.date ? Number(b.id === o.prefer) - Number(a.id === o.prefer) || a.id.localeCompare(b.id) : o.direction * a.date.localeCompare(b.date)));
    for (let i = 0; i < scenes.length; i += AT_ONCE) {
      o.signal?.throwIfAborted();
      const batch = await Promise.all(scenes.slice(i, i + AT_ONCE).map((s) => o.check(s)));
      for (const c of batch) {
        looked++;
        o.onChecked?.(c);
        if (c.clear) return { found: c, looked, next: null };
      }
    }
    month += o.direction;
    if (month < 1) {
      month = 12;
      year--;
    } else if (month > 12) {
      month = 1;
      year++;
    }
  }
  const next = o.direction < 0 ? `${year}-${pad(month)}-31` : `${year}-${pad(month)}-01`;
  const past = o.direction < 0 ? next < o.until : next > o.until;
  return { found: null, looked, next: past ? null : next };
}
