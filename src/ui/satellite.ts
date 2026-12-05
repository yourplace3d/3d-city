/**
 * The satellite image of Your Place · Data: the last picture from space with no clouds over the
 * square, laid on the model's ground, and a way back through the years. Not one of the data
 * layers: like a route, it stays on with whichever layer is picked, underneath it.
 *
 * "Confirmed" means checked: each picture comes with the satellite's own map of where it saw
 * clouds, and only a picture with hardly any over this square is shown. The newest picture is
 * often cloudy, so the last confirmed one can be days or weeks old; its date is always shown.
 *
 * Privacy: the browser reads the pictures straight from the open archive (a public bucket on
 * Amazon's cloud), only once the user asks for an image. That server sees which tile of
 * 110 × 110 km and which part of it is read, as the map tile server does; nothing passes
 * through us.
 */

import { locale, num, t } from '../i18n';
import { CogProblem, HttpProblem, openCog, rangeReader, readCogWindow, type RangeReader } from '../geo/cog';
import type { LngLat } from '../geo/projection';
import type { CityModel } from '../scene/cityModel';
import type { Viewer } from '../scene/viewer';
import { SatelliteDisplay } from '../data/display/satellite';
import { drape, drapePixels, squareInUtm, windowFor } from '../data/match/satellite';
import {
  coverOf,
  findClear,
  isClear,
  listMonth,
  parseScene,
  sameTile,
  sceneFile,
  SENTINEL_BUCKET,
  SENTINEL_FIRST_YEAR,
  sentinelAttribution,
  tileForSquare,
  tileInBand,
  tileIsSouth,
  tileName,
  type Checked,
  type Scene,
  type SentinelTile,
} from '../data/sources/sentinel';

/** How far one search looks before it asks whether to go on (months). */
export const SEARCH_MONTHS = 12;
/** Below this the picture is too coarse to tell streets apart (m). */
const SHARP_FROM_M = 1500;

export interface SatelliteHost {
  viewer: Viewer;
  model(): CityModel | null;
  /** the share link and the description should follow */
  changed(): void;
  say(message: string, ms?: number): void;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const pad = (n: number) => String(n).padStart(2, '0');
const isoDay = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const shiftDay = (day: string, by: number) => isoDay(new Date(dayMs(day) + by * 86400000));

/** "today", "16 days ago", "3 months ago", "2 years ago" in the visitor's language. */
export function agoText(day: string, today: string, lang: string): string {
  const days = Math.max(0, Math.round((dayMs(today) - dayMs(day)) / 86400000));
  const f = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
  if (days < 60) return f.format(-days, 'day');
  if (days < 730) return f.format(-Math.round(days / 30.44), 'month');
  return f.format(-Math.round(days / 365.25), 'year');
}

type View = 'off' | 'busy' | 'shown' | 'none' | 'error';

interface Shown {
  model: CityModel;
  display: SatelliteDisplay;
  canvas: HTMLCanvasElement;
  scene: Scene;
  cloud: number;
  /** found by looking back from today: the last confirmed one */
  newest: boolean;
  /** what this picture and the search for it loaded (bytes) */
  bytes: number;
}

export class SatelliteController {
  /** what the user asked for: the picture of a day or the last one before it; null = no image */
  private want: { date: string | null; prefer?: string } | null = null;
  private shown: Shown | null = null;
  private place: { model: CityModel; center: LngLat } | null = null;
  private run: AbortController | null = null;
  private view: View = 'off';
  /** where "Look further back" goes on from */
  private further: string | null = null;
  private readonly listings = new Map<string, Promise<Scene[]>>();
  private readonly checks = new Map<string, Checked>();
  /** per tile: the name that has pictures (a band's edge can shift it) and its first year */
  private readonly tiles = new Map<string, Promise<{ tile: SentinelTile; firstYear: number } | null>>();
  private readonly dayFormat = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  private readonly longDay = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  private readonly monthFormat = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  /** for tests: another clock */
  now: () => Date = () => new Date();

  constructor(private readonly host: SatelliteHost) {
    this.bind();
    this.sync();
  }

  /** A picture is on the model, or is being looked for. */
  get on(): boolean {
    return !!this.want;
  }

  // ------------------------------------------------------------------ what the app asks

  /** A new model: the picture of the same day goes onto it (or the last one before, if that day is cloudy there). */
  attach(model: CityModel, center: LngLat): void {
    this.place = { model, center };
    // the old model took its picture with it
    this.shown = null;
    if (this.want) void this.find(-1, this.want.date ?? this.today(), this.want.prefer);
    else this.sync();
  }

  /**
   * The picture a link names (S2B_29SMC_20261119_0). `later`: the link's place is about to load,
   * and the picture comes with it.
   */
  restore(id: string, later = false): void {
    const scene = parseScene(id);
    if (!scene || this.shown?.scene.id === scene.id) return;
    this.want = { date: scene.date, prefer: scene.id };
    if (this.place && !later) void this.find(-1, scene.date, scene.id);
  }

  /** What a link carries: the picture shown, or the one a link asked for while it loads. */
  sceneId(): string | null {
    return this.shown?.scene.id ?? this.want?.prefer ?? null;
  }

  /** A sentence for the model's description, or null without a picture. */
  describe(): string | null {
    const s = this.current();
    return s ? t.satDescribe(this.longDay.format(dayMs(s.scene.date))) : null;
  }

  /** Who to credit on an image of the model, or undefined without a picture. */
  credit(): string | undefined {
    const s = this.current();
    return s ? sentinelAttribution(Number(s.scene.date.slice(0, 4))).text : undefined;
  }

  debugInfo(): unknown {
    const s = this.current();
    const pixel = (u: number, v: number) => {
      if (!s) return null;
      const d = s.canvas.getContext('2d')!.getImageData(Math.floor(u * (s.canvas.width - 1)), Math.floor(v * (s.canvas.height - 1)), 1, 1).data;
      return [d[0], d[1], d[2]];
    };
    return {
      view: this.view,
      on: this.on,
      scene: s?.scene.id ?? null,
      date: s?.scene.date ?? null,
      cloud: s ? Math.round(s.cloud * 1000) / 1000 : null,
      newest: s?.newest ?? null,
      bytes: s?.bytes ?? 0,
      px: s?.canvas.width ?? 0,
      checked: this.checks.size,
      // the picture's colours near its corners, clockwise from the north-west
      corners: s ? [pixel(0.1, 0.1), pixel(0.9, 0.1), pixel(0.9, 0.9), pixel(0.1, 0.9)] : null,
    };
  }

  // ------------------------------------------------------------------ what the user asks

  /** The last confirmed image. */
  show(): void {
    this.want = { date: null };
    void this.find(-1, this.today());
  }

  /** The confirmed image before (-1) or after (1) the one shown. */
  step(direction: -1 | 1): void {
    const s = this.current();
    if (!s) return;
    void this.find(direction, shiftDay(s.scene.date, direction));
  }

  /** The last confirmed image of a month, or the last one before it. */
  jump(year: number, month: number): void {
    const last = new Date(Date.UTC(year, month, 0));
    const day = isoDay(last) > this.today() ? this.today() : isoDay(last);
    void this.find(-1, day, undefined, `${year}-${pad(month)}`);
  }

  remove(): void {
    this.run?.abort();
    this.run = null;
    this.want = null;
    this.takeOff();
    this.view = 'off';
    this.sync();
    this.host.changed();
    this.host.viewer.requestRender();
  }

  // ------------------------------------------------------------------ finding and loading

  private today(): string {
    return isoDay(this.now());
  }

  private current(): Shown | null {
    return this.shown && this.shown.model === this.host.model() ? this.shown : null;
  }

  private takeOff(): void {
    const s = this.shown;
    this.shown = null;
    if (s && s.model === this.host.model()) s.model.removeOverlay(s.display);
  }

  /**
   * The name under which a tile has pictures, and since when; null where the archive has none.
   * Shared between searches, so it isn't stopped with the one that asked first (nor is `list`).
   */
  private tileInfo(tile: SentinelTile): Promise<{ tile: SentinelTile; firstYear: number } | null> {
    const key = tileName(tile);
    let p = this.tiles.get(key);
    if (!p) {
      p = (async () => {
        // a square at a band's edge can go by the neighbouring band's letter
        for (const candidate of [tile, tileInBand(tile, 1), tileInBand(tile, -1)]) {
          if (!candidate) continue;
          const res = await fetch(`${SENTINEL_BUCKET}/?list-type=2&delimiter=/&prefix=sentinel-s2-l2a-cogs/${candidate.zone}/${candidate.band}/${candidate.square}/`);
          if (!res.ok) throw new HttpProblem(res.status);
          const years = [...(await res.text()).matchAll(/<Prefix>[^<]*\/(\d{4})\/<\/Prefix>/g)].map((m) => Number(m[1]));
          if (years.length) return { tile: candidate, firstYear: Math.max(SENTINEL_FIRST_YEAR - 1, Math.min(...years)) };
        }
        return null;
      })();
      this.tiles.set(key, p);
      // a failed look-up is tried again next time
      p.catch(() => this.tiles.delete(key));
    }
    return p;
  }

  private list(tile: SentinelTile, year: number, month: number): Promise<Scene[]> {
    const key = `${tileName(tile)}/${year}/${month}`;
    let p = this.listings.get(key);
    if (!p) {
      p = listMonth(tile, year, month, fetch);
      this.listings.set(key, p);
      p.catch(() => this.listings.delete(key));
    }
    return p;
  }

  /** Whether a picture is clear over the square: from its map of clouds, a few kilobytes. */
  private async check(scene: Scene, center: LngLat, sizeM: number, read: RangeReader, signal: AbortSignal): Promise<Checked> {
    const key = `${scene.id}|${center.lat},${center.lon},${sizeM}`;
    const known = this.checks.get(key);
    if (known) return known;
    let cover = { cloud: 1, solid: 1, missing: 1 };
    try {
      const scl = await openCog(sceneFile(scene, 'SCL'), read, signal);
      if (scl.origin && scl.pixel) {
        const place = { origin: scl.origin, pixel: scl.pixel };
        const win = windowFor(squareInUtm(center, sizeM, scene.tile.zone, tileIsSouth(scene.tile)), place, 0);
        cover = coverOf(await readCogWindow(scl, 0, win.x, win.y, win.width, win.height, read, signal), win.width);
      }
    } catch (err) {
      // a picture without a readable map of clouds can't be confirmed; anything else is a real failure
      if (!(err instanceof CogProblem) && !(err instanceof HttpProblem && (err.status === 403 || err.status === 404))) throw err;
    }
    const checked = { scene, ...cover, clear: isClear(cover) };
    this.checks.set(key, checked);
    return checked;
  }

  /** `asked`: the month (YYYY-MM) the user picked, to say so when the picture is from before it. */
  private async find(direction: -1 | 1, from: string, prefer?: string, asked?: string): Promise<void> {
    const place = this.place;
    if (!place) return;
    this.run?.abort();
    const run = (this.run = new AbortController());
    const { signal } = run;
    const stale = () => run !== this.run || place !== this.place;
    const { model, center } = place;
    const sizeM = model.sizeM;
    const today = this.today();
    let bytes = 0;
    const read = rangeReader(fetch, (n) => (bytes += n));
    this.further = null;
    this.setView('busy', t.satListing);
    try {
      const first = tileForSquare(center, sizeM);
      const info = first ? await this.tileInfo(first) : null;
      if (stale()) return;
      if (!info) {
        this.setView('error', t.satNoCoverage, false);
        return;
      }
      // a link's picture from another place: the last confirmed one here on that day instead
      const preferred = prefer ? parseScene(prefer) : null;
      let looked = 0;
      const result = await findClear({
        tile: info.tile,
        from: from > today ? today : from,
        direction,
        until: direction < 0 ? `${info.firstYear}-01-01` : today,
        months: SEARCH_MONTHS,
        prefer: preferred && sameTile(preferred.tile, info.tile) ? preferred.id : undefined,
        list: (y, m) => this.list(info.tile, y, m),
        check: (s) => this.check(s, center, sizeM, read, signal),
        onChecked: (c) => {
          looked++;
          if (!stale()) this.setView('busy', t.satChecking(this.dayFormat.format(dayMs(c.scene.date)), looked));
        },
        signal,
      });
      if (stale()) return;
      if (!result.found) {
        if (direction > 0) {
          // nothing newer: the one shown stays
          this.host.say(t.satNoNewer, 3200);
          this.setView(this.current() ? 'shown' : 'off');
        } else if (result.next) {
          this.further = result.next;
          this.setView('none', t.satNone(this.dayFormat.format(dayMs(from > today ? today : from)), SEARCH_MONTHS));
        } else {
          this.setView('none', t.satArchiveEnd);
        }
        return;
      }

      const { scene, cloud } = result.found;
      this.setView('busy', t.satLoading(this.dayFormat.format(dayMs(scene.date))));
      const tci = await openCog(sceneFile(scene, 'TCI'), read, signal);
      if (!tci.origin || !tci.pixel || tci.samples < 3) throw new Error('not a placed colour picture');
      const where = { origin: tci.origin, pixel: tci.pixel };
      const grid = squareInUtm(center, sizeM, scene.tile.zone, tileIsSouth(scene.tile));
      const win = windowFor(grid, where);
      const data = await readCogWindow(tci, 0, win.x, win.y, win.width, win.height, read, signal);
      if (stale()) return;
      const px = drapePixels(sizeM, tci.pixel[0]);
      const canvas = document.createElement('canvas');
      canvas.width = px;
      canvas.height = px;
      const image = new ImageData(px, px);
      image.data.set(drape(data, win, tci.samples, grid, where, px));
      // kept in memory rather than on the graphics card: it is painted into the ground, and read by tests
      canvas.getContext('2d', { willReadFrequently: true })!.putImageData(image, 0, 0);

      const old = this.current();
      this.shown = null;
      if (old) model.removeOverlay(old.display, false);
      const display = new SatelliteDisplay(canvas);
      model.addOverlay(display);
      this.shown = { model, display, canvas, scene, cloud, newest: direction < 0 && from >= today, bytes };
      // the day stays the one to show on the next place too; "the last one" stays the last one
      this.want = this.want?.date === null && direction < 0 && from >= today ? { date: null } : { date: scene.date, prefer: scene.id };
      this.setView('shown');
      if (asked && scene.date.slice(0, 7) !== asked) this.host.say(t.satBefore(this.monthFormat.format(dayMs(`${asked}-15`))), 4200);
      this.host.changed();
      this.host.viewer.requestRender();
    } catch (err) {
      if (stale() || signal.aborted) return;
      console.warn('Satellite image failed', err);
      this.setView('error', t.satFailed);
    }
  }

  // ------------------------------------------------------------------ the panel

  private status = '';
  private retryable = true;
  private pickerFor: string | null = null;

  private setView(view: View, status = '', retryable = true): void {
    this.view = view;
    this.status = status;
    this.retryable = retryable;
    this.sync();
  }

  private bind(): void {
    $('sat-show').addEventListener('click', () => this.show());
    $('sat-latest').addEventListener('click', () => this.show());
    $('sat-earlier').addEventListener('click', () => this.step(-1));
    $('sat-later').addEventListener('click', () => this.step(1));
    $('sat-remove').addEventListener('click', () => this.remove());
    $('sat-stop').addEventListener('click', () => {
      this.run?.abort();
      this.run = null;
      // back to the picture that is on, or to none
      if (this.current()) {
        this.want = { date: this.shown!.scene.date, prefer: this.shown!.scene.id };
        this.setView('shown');
      } else {
        this.remove();
      }
    });
    $('sat-more').addEventListener('click', () => {
      if (this.further) void this.find(-1, this.further);
    });
    $('sat-retry').addEventListener('click', () => {
      if (this.want) void this.find(-1, this.want.date ?? this.today(), this.want.prefer);
      else this.show();
    });

    const month = $<HTMLSelectElement>('sat-month');
    const year = $<HTMLSelectElement>('sat-year');
    const monthName = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' });
    month.replaceChildren(
      ...Array.from({ length: 12 }, (_, i) => {
        const o = document.createElement('option');
        o.value = String(i + 1);
        o.textContent = monthName.format(Date.UTC(2020, i, 15));
        return o;
      }),
    );
    const thisYear = this.now().getUTCFullYear();
    year.replaceChildren(
      ...Array.from({ length: thisYear - SENTINEL_FIRST_YEAR + 1 }, (_, i) => {
        const o = document.createElement('option');
        o.value = o.textContent = String(thisYear - i);
        return o;
      }),
    );
    // picked in two steps, so it goes on a tap: no image is loaded for a month half chosen
    $('sat-go').addEventListener('click', () => this.jump(Number(year.value), Number(month.value)));
  }

  private sync(): void {
    const s = this.current();
    const busy = this.view === 'busy';
    $('sat-empty').hidden = this.view !== 'off';
    $('sat-loaded').hidden = !s || this.view === 'off';
    const status = $('sat-status');
    status.hidden = !this.status;
    status.textContent = this.status;
    $('sat-stop').hidden = !busy;
    $('sat-more').hidden = !(this.view === 'none' && this.further);
    $('sat-retry').hidden = !(this.view === 'error' && this.retryable);
    // with no picture on the model, a way out of a search that found none
    $('sat-remove').hidden = this.view === 'off' || busy;
    for (const id of ['sat-earlier', 'sat-later', 'sat-latest', 'sat-go']) $<HTMLButtonElement>(id).disabled = busy;
    $<HTMLSelectElement>('sat-month').disabled = $<HTMLSelectElement>('sat-year').disabled = busy;
    $('sat-summary').textContent = s && this.view !== 'off' ? this.dayFormat.format(dayMs(s.scene.date)) : '';
    if (!s) return;
    $('sat-kind').textContent = s.newest ? t.satLast : t.satConfirmed;
    $('sat-date').textContent = `${this.longDay.format(dayMs(s.scene.date))} · ${agoText(s.scene.date, this.today(), locale)}`;
    // the month picker follows the image shown, and is left alone while the user picks
    if (this.pickerFor !== s.scene.id) {
      this.pickerFor = s.scene.id;
      $<HTMLSelectElement>('sat-month').value = String(Number(s.scene.date.slice(5, 7)));
      $<HTMLSelectElement>('sat-year').value = s.scene.date.slice(0, 4);
    }
    $<HTMLButtonElement>('sat-latest').hidden = s.newest;
    const note = [t.satChecked, s.model.sizeM < SHARP_FROM_M ? t.satSmall : t.satBlurry, t.satLoaded(num(Math.max(0.1, s.bytes / 1e6), 1))];
    $('sat-note').textContent = note.join(' ');
    $('sat-credit').textContent = `${sentinelAttribution(Number(s.scene.date.slice(0, 4))).text}. ${t.satSource}`;
  }
}
