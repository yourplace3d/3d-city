/**
 * The Air layer of Your Place · Data, in two views:
 *
 * - Fine dust (PM2.5) now, from Sensor.Community's low-cost sensors, anywhere they stand: a disc
 *   and the reading at each sensor in the square, the median, and the nearest one to the pin.
 * - NO₂ per street, from Berlin's model of its main streets: each section in its class colour,
 *   how many are over the EU's limit, and the street at the pin. Elsewhere the panel offers Berlin.
 */

import { locale, num, t } from '../i18n';
import { squareBBox, type LngLat } from '../geo/projection';
import type { CityModel } from '../scene/cityModel';
import type { Viewer } from '../scene/viewer';
import type { AirKind } from '../state';
import { fetchSensors, SENSOR_ATTRIBUTION, type AirSensor } from '../data/sources/sensorCommunity';
import { BERLIN_AIR_ATTRIBUTION, BERLIN_AIR_DEMO, fetchStreetAir, streetAirCovers, type StreetAir } from '../data/sources/berlinAir';
import { median, nearestSensor, nearestStreet, NO2_BREAKS, NO2_EU_LIMIT, PM25_BREAKS, sensorsInSquare, streetsInSquare, type SensorPoint, type StreetPiece } from '../data/match/air';
import { AIR_COLOURS, AirSensorsDisplay, AirStreetsDisplay } from '../data/display/air';
import type { Attribution } from '../data/types';

export interface AirHost {
  viewer: Viewer;
  model(): CityModel | null;
  accent: string;
  /** open Berlin with this layer on */
  open(center: LngLat, size: number, label: string): void;
  /** the share link and the description should follow */
  changed(): void;
  /** where the pin is (metres E, N), or null */
  pin(): [number, number] | null;
}

/** Sensors are looked for this far around the square too, to say how far the nearest is. */
const SENSOR_MARGIN_M = 3000;
/** Sensor readings are used again for this long (they're five-minute means). */
const SENSOR_CACHE_MS = 5 * 60_000;
/** The street model doesn't change. */
const STREET_CACHE_MS = 60 * 60_000;
/** The street at the pin: the closest section this near (m). */
const STREET_PIN_M = 60;

type Status = 'idle' | 'loading' | 'error' | 'outside' | 'none' | 'ready';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** "under 5", "5–15" … "50 and more" for a set of breaks. */
export function airLabels(breaks: readonly number[]): string[] {
  return [t.airBelow(num(breaks[0])), ...breaks.slice(1).map((b, i) => t.airRange(num(breaks[i]), num(b))), t.airOver(num(breaks[breaks.length - 1]))];
}

const ug = (v: number) => num(Math.round(v));
/** a sensor's reading: a decimal under 10 (clean air reads 0.6, not 1) */
const reading = (v: number) => (v < 10 ? num(Math.round(v * 10) / 10, 1) : num(Math.round(v)));
const distance = (m: number) => (m < 1000 ? `${num(Math.round(m / 10) * 10)} m` : `${num(m / 1000, 1)} km`);

export class AirController {
  on = false;
  kind: AirKind = 'pm25';
  private status: Status = 'idle';
  private last: { model: CityModel; center: LngLat } | null = null;
  private key = '';
  private sensors: { inside: SensorPoint[]; nearest: { distanceM: number; pm25: number } | null; at: number } | null = null;
  private streets: StreetPiece[] | null = null;
  private display: { model: CityModel; overlay: AirSensorsDisplay | AirStreetsDisplay } | null = null;
  private abort: AbortController | null = null;
  private readonly sensorCache = new Map<string, { at: number; sensors: AirSensor[] }>();
  private readonly streetCache = new Map<string, { at: number; streets: StreetAir[] }>();
  private readonly clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });

  constructor(private readonly host: AirHost) {
    $('air-retry').addEventListener('click', () => {
      this.key = '';
      this.sensorCache.clear();
      this.refresh();
    });
    $('air-berlin').addEventListener('click', () => host.open({ lat: BERLIN_AIR_DEMO.lat, lon: BERLIN_AIR_DEMO.lon }, BERLIN_AIR_DEMO.size, 'Berlin'));
    this.syncPanel();
  }

  set(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    if (!on) {
      this.abort?.abort();
      this.abort = null;
      this.detach();
      this.syncPanel();
      this.host.viewer.requestRender();
      return;
    }
    this.refresh();
  }

  /** Fine dust now, or NO₂ per street. */
  setKind(kind: AirKind): void {
    for (const b of $('air-kind-group').querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
      const on = b.dataset.value === kind;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    if (kind === this.kind) return;
    this.kind = kind;
    this.key = '';
    if (this.on) this.refresh();
    else this.syncPanel();
    this.host.changed();
  }

  /** A newly built model (a new place or size): the readings for its square. */
  attach(model: CityModel, center: LngLat): void {
    this.last = { model, center };
    if (this.on) this.refresh();
  }

  /** The pin moved: say what's there. */
  pinMoved(): void {
    if (!this.on) return;
    const d = this.shownDisplay();
    if (d?.overlay instanceof AirStreetsDisplay) {
      const picked = this.pinStreet();
      if (picked !== d.overlay.picked) {
        d.overlay.picked = picked;
        d.model.repaint();
      }
    }
    this.syncPanel();
  }

  private refresh(): void {
    const last = this.last;
    const model = this.host.model();
    if (!this.on || !last || last.model !== model) {
      this.detach();
      this.syncPanel();
      return;
    }
    const size = model.sizeM;
    const key = `${this.kind}|${last.center.lat.toFixed(5)}|${last.center.lon.toFixed(5)}|${size}`;
    if (this.key === key && (this.sensors || this.streets)) {
      if (this.display?.model !== model) this.show(model);
      return;
    }
    this.abort?.abort();
    this.abort = null;
    this.detach();
    this.sensors = null;
    this.streets = null;
    this.key = key;
    if (this.kind === 'no2') {
      const box = squareBBox(last.center, size);
      if (!streetAirCovers(box)) return this.setStatus('outside');
      const cached = this.streetCache.get(key);
      if (cached && Date.now() - cached.at < STREET_CACHE_MS) return this.applyStreets(cached.streets, last.center, model);
      this.load(key, (signal) => fetchStreetAir(box, signal), (streets) => {
        this.streetCache.set(key, { at: Date.now(), streets });
        return (m) => this.applyStreets(streets, last.center, m);
      });
    } else {
      const cached = this.sensorCache.get(key);
      if (cached && Date.now() - cached.at < SENSOR_CACHE_MS) return this.applySensors(cached.sensors, last.center, model);
      const box = squareBBox(last.center, size, SENSOR_MARGIN_M);
      this.load(key, (signal) => fetchSensors(box, signal), (sensors) => {
        this.sensorCache.set(key, { at: Date.now(), sensors });
        return (m) => this.applySensors(sensors, last.center, m);
      });
    }
  }

  private load<T>(key: string, fetcher: (signal: AbortSignal) => Promise<T>, done: (data: T) => (model: CityModel) => void): void {
    const ac = new AbortController();
    this.abort = ac;
    this.setStatus('loading');
    fetcher(ac.signal).then(
      (data) => {
        if (this.abort !== ac) return;
        this.abort = null;
        const apply = done(data);
        const m = this.host.model();
        if (this.on && this.key === key && m && this.last?.model === m) apply(m);
      },
      (err) => {
        if (ac.signal.aborted || this.abort !== ac) return;
        this.abort = null;
        console.warn('The air readings could not be loaded', err);
        this.setStatus('error');
      },
    );
  }

  private applySensors(sensors: AirSensor[], center: LngLat, model: CityModel): void {
    const { inside, nearest } = sensorsInSquare(sensors, center, model.sizeM);
    const at = Math.max(0, ...sensors.map((s) => s.at));
    this.sensors = { inside, nearest, at };
    if (!inside.length) return this.setStatus('none');
    this.status = 'ready';
    this.show(model);
  }

  private applyStreets(streets: StreetAir[], center: LngLat, model: CityModel): void {
    this.streets = streetsInSquare(streets, center, model.sizeM);
    if (!this.streets.length) return this.setStatus('none');
    this.status = 'ready';
    this.show(model);
  }

  private show(model: CityModel): void {
    this.detach();
    let overlay: AirSensorsDisplay | AirStreetsDisplay;
    if (this.kind === 'no2' && this.streets?.length) {
      overlay = new AirStreetsDisplay(this.streets, this.host.accent);
    } else if (this.kind === 'pm25' && this.sensors?.inside.length) {
      overlay = new AirSensorsDisplay(this.sensors.inside, this.sensors.inside.map((s) => reading(s.pm25)), model.sizeM);
    } else return;
    this.display = { model, overlay };
    if (overlay instanceof AirStreetsDisplay) overlay.picked = this.pinStreet();
    model.addOverlay(overlay);
    this.syncPanel();
    this.host.changed();
    this.host.viewer.requestRender();
  }

  private detach(): void {
    const d = this.display;
    if (!d) return;
    this.display = null;
    // on a model that has been replaced, it went with that model
    if (d.model === this.host.model()) d.model.removeOverlay(d.overlay);
  }

  private setStatus(s: Status): void {
    this.status = s;
    this.syncPanel();
    this.host.changed();
  }

  private shownDisplay(): { model: CityModel; overlay: AirSensorsDisplay | AirStreetsDisplay } | null {
    const d = this.display;
    return this.on && d && d.model === this.host.model() ? d : null;
  }

  /** The street section at the pin (an index into the shown streets), or -1. */
  private pinStreet(): number {
    const pin = this.host.pin();
    return pin && this.streets ? nearestStreet(this.streets, pin[0], pin[1], STREET_PIN_M) : -1;
  }

  private breaks(): readonly number[] {
    return this.kind === 'no2' ? NO2_BREAKS : PM25_BREAKS;
  }

  private summary(): string | null {
    if (!this.shownDisplay()) return null;
    if (this.kind === 'no2' && this.streets) {
      const over = this.streets.filter((s) => s.no2 >= NO2_EU_LIMIT).length;
      return t.airSummaryNo2(num(over), num(this.streets.length), ug(median(this.streets.map((s) => s.no2)) ?? 0));
    }
    if (this.kind === 'pm25' && this.sensors) {
      const when = this.sensors.at ? this.clock.format(this.sensors.at) : '';
      return t.airSummaryPm25(reading(median(this.sensors.inside.map((s) => s.pm25)) ?? 0), this.sensors.inside.length, when);
    }
    return null;
  }

  private pinLine(): string | null {
    const pin = this.host.pin();
    if (!pin || !this.shownDisplay()) return null;
    if (this.kind === 'no2' && this.streets) {
      const s = this.streets[this.pinStreet()];
      if (!s) return t.airPinNoStreet;
      const name = s.name || t.airStreetUnnamed;
      return s.no2Later != null ? t.airPinStreet(name, ug(s.no2), ug(s.no2Later)) : t.airPinStreetNow(name, ug(s.no2));
    }
    if (this.kind === 'pm25' && this.sensors) {
      const i = nearestSensor(this.sensors.inside, pin[0], pin[1], Infinity);
      const s = this.sensors.inside[i];
      if (!s) return null;
      const line = t.airPinSensor(reading(s.pm25), distance(Math.hypot(s.at[0] - pin[0], s.at[1] - pin[1])));
      return s.humid ? `${line} ${t.airHumid}` : line;
    }
    return null;
  }

  private syncPanel(): void {
    const s = this.status;
    const no2 = this.kind === 'no2';
    let text = '';
    if (this.on) {
      if (s === 'loading') text = t.airLoading;
      else if (s === 'error') text = t.airFailed;
      else if (s === 'outside') text = t.airOutside;
      else if (s === 'none' && no2) text = t.airNoStreets;
      else if (s === 'none') {
        const near = this.sensors?.nearest;
        text = near ? t.airNoSensors(distance(near.distanceM), reading(near.pm25)) : t.airNoSensorsNear;
      }
    }
    $('air-status').textContent = text;
    $('air-status').hidden = !text;
    $('air-retry').hidden = !(this.on && s === 'error');
    $('air-berlin').hidden = !(this.on && s === 'outside');
    $('air-note').textContent = no2 ? t.airNoteNo2 : t.airNotePm25;
    $('air-credit').textContent = credit(no2 ? BERLIN_AIR_ATTRIBUTION : SENSOR_ATTRIBUTION);
    const shown = !!this.shownDisplay();
    $('air-key').hidden = !shown;
    if (!shown) return;
    $('air-scale-title').textContent = no2 ? t.airScaleNo2 : t.airScalePm25;
    $('air-scale').replaceChildren(
      ...airLabels(this.breaks()).map((label, i) => {
        const li = document.createElement('li');
        const sw = document.createElement('i');
        sw.className = 'area-swatch';
        sw.style.background = AIR_COLOURS[i];
        li.append(sw, document.createTextNode(label));
        return li;
      }),
    );
    $('air-summary').textContent = this.summary() ?? '';
    const pin = this.pinLine();
    $('air-pin').hidden = !pin;
    $('air-pin').textContent = pin ?? '';
  }

  /** A sentence for the model's description, or null when the layer is off. */
  describe(): string | null {
    return this.summary();
  }

  /** The data's credit for images, or null. */
  credit(): string | null {
    if (!this.shownDisplay()) return null;
    return credit(this.kind === 'no2' ? BERLIN_AIR_ATTRIBUTION : SENSOR_ATTRIBUTION);
  }

  debugInfo(): unknown {
    const d = this.shownDisplay();
    return {
      on: this.on,
      kind: this.kind,
      status: this.status,
      shown: !!d,
      sensors: this.sensors?.inside.map((s) => ({ id: s.id, pm25: Math.round(s.pm25 * 10) / 10, cls: s.cls, humid: s.humid })) ?? null,
      nearest: this.sensors?.nearest ? Math.round(this.sensors.nearest.distanceM) : null,
      streets: this.streets?.length ?? null,
      over: this.streets?.filter((s) => s.no2 >= NO2_EU_LIMIT).length ?? null,
      picked: d?.overlay instanceof AirStreetsDisplay ? (this.streets?.[d.overlay.picked]?.name ?? null) : null,
      pin: this.pinLine(),
    };
  }
}

function credit(a: Attribution): string {
  return `${a.text} (${a.licence})`;
}
