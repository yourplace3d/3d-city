/**
 * The Air layer of Your Place · Data, in two views:
 *
 * - Fine dust (PM2.5) now, from Sensor.Community's low-cost sensors, anywhere they stand: a disc
 *   and the reading at each sensor in the square, the median, and the nearest one to the pin.
 *   Clouds drift over the square, the readings spread between the sensors (those around the
 *   square too). A square with few sensors shows the nearest ones outside at its edge, and the
 *   panel can look further out (up to 30 km) and go to one.
 * - NO₂ per street, from Berlin's model of its main streets: each section in its class colour,
 *   how many are over the EU's limit, and the street at the pin.
 *
 * In either view the user can load a file of their own instead (readings from an archive, a city's
 * model per street, diffusion tubes on lamp posts): streets or points, with the same classes. Where
 * there's no data, the panel says where such files come from, and offers Berlin to try NO₂.
 */

import { locale, num, t } from '../i18n';
import { makeProjector, squareBBox, type LngLat } from '../geo/projection';
import type { CityModel } from '../scene/cityModel';
import type { Viewer } from '../scene/viewer';
import type { AirKind } from '../state';
import { fetchSensors, SENSOR_ATTRIBUTION, type AirSensor } from '../data/sources/sensorCommunity';
import { fetchWeather, WEATHER_ATTRIBUTION, type Weather } from '../data/sources/weather';
import { BERLIN_AIR_ATTRIBUTION, BERLIN_AIR_DEMO, fetchStreetAir, streetAirCovers, type StreetAir } from '../data/sources/berlinAir';
import { airField, compass, HUMID, median, nearestSensor, nearestStreet, NO2_BREAKS, NO2_EU_LIMIT, PM25_BREAKS, REACH, sensorsInSquare, streetsInSquare, type SensorPoint, type StreetPiece } from '../data/match/air';
import { airColumns, pointsFromFile, streetsFromFile, type AirColumn } from '../data/match/airFile';
import { cutGeoFiles, type GeoCut } from '../data/sources/geoFile';
import { AIR_COLOURS, AirSensorsDisplay, AirStreetsDisplay, type EdgeSensor } from '../data/display/air';
import { AirClouds, cloudPuffs, windDrift } from '../data/display/airClouds';
import type { Attribution } from '../data/types';
import { middleOf, OwnFileBlock, ownProblem } from './ownFile';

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
/** With fewer sensors than this in the square, the nearest outside are shown at its edge … */
const FEW_INSIDE = 3;
/** … this many at most. */
const EDGE_MAX = 4;
/** Looking further out: this far around the square first (m), then further if that finds few. */
const FIND_STEPS_M = [12_000, 30_000];
/** how many sensors further out the panel lists */
const FIND_COUNT = 6;
/** The clouds are drawn at most this often (ms): they drift slowly. */
const CLOUD_FRAME_MS = 33;
/** The weather is asked for again after this long (DWD measures every half hour). */
const WEATHER_CACHE_MS = 30 * 60_000;
/** The clouds drift this many times as fast as the wind, so it shows. */
const WIND_SPEEDUP = 10;
/** Under this (km/h) the air is calm, and the clouds only breathe. */
const CALM_KMH = 2;
/** DWD's words for rain, sleet, snow and the like: they wash dust out of the air. */
const WET = new Set(['rain', 'sleet', 'snow', 'hail', 'thunderstorm']);

/** A sensor further out, as the panel lists it. */
interface FoundSensor {
  id: number;
  lon: number;
  lat: number;
  pm25: number;
  distanceM: number;
  /** 0 north … 7 north-west, from the square's centre */
  dir: number;
}

type Status = 'idle' | 'loading' | 'error' | 'outside' | 'none' | 'ready' | 'reading' | 'problem' | 'elsewhere';

const KINDS: readonly AirKind[] = ['pm25', 'no2'];
/** how each pollutant is written, in every language */
const WHAT: Record<AirKind, string> = { pm25: 'PM2.5', no2: 'NO₂' };
/** a column of a file, as the panel names it */
const label = (c: AirColumn) => c.column;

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
  private sensors: { inside: SensorPoint[]; around: SensorPoint[]; nearest: { distanceM: number; value: number } | null; at: number } | null = null;
  private streets: StreetPiece[] | null = null;
  private display: { model: CityModel; overlay: AirSensorsDisplay | AirStreetsDisplay } | null = null;
  private abort: AbortController | null = null;
  private readonly sensorCache = new Map<string, { at: number; sensors: AirSensor[] }>();
  private readonly streetCache = new Map<string, { at: number; streets: StreetAir[] }>();
  private readonly clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
  /** a file of the user's own for each view: shown instead of the live sensors or Berlin's model */
  private readonly own: Record<AirKind, OwnFileBlock>;
  /** the file cut to a square, kept so another column needs no new read */
  private readonly ownCut: Record<AirKind, { square: string; cut: GeoCut } | null> = { pm25: null, no2: null };
  private readonly ownColumns: Record<AirKind, AirColumn[]> = { pm25: [], no2: [] };
  private readonly ownColumn: Record<AirKind, string> = { pm25: '', no2: '' };
  private ownProblem = '';
  /** a read of a file that's still current */
  private reading = 0;
  /** clouds drifting over the sensors (the user can turn them off) */
  private clouds = true;
  /** seconds the clouds have drifted, and the time since they were last drawn (ms) */
  private cloudTime = 0;
  private cloudWait = 0;
  private readonly still = matchMedia('(prefers-reduced-motion: reduce)');
  /** sensors further out, for the square they were looked for around */
  private found: { center: LngLat; sizeM: number; sensors: FoundSensor[]; reachKm: number } | null = null;
  private finding: 'idle' | 'busy' | 'failed' = 'idle';
  private findAbort: AbortController | null = null;
  /** how far the wind has carried the clouds (scene metres, x east, z south) */
  private cloudShift: [number, number] = [0, 0];
  /** the weather at the square (DWD via Bright Sky), for the place it was asked for; null while unknown */
  private weather: { key: string; at: number; w: Weather | null } | null = null;
  private weatherAbort: AbortController | null = null;
  private weatherKey = '';

  constructor(private readonly host: AirHost) {
    $('air-retry').addEventListener('click', () => {
      this.key = '';
      this.sensorCache.clear();
      this.refresh();
    });
    $('air-berlin').addEventListener('click', () => host.open({ lat: BERLIN_AIR_DEMO.lat, lon: BERLIN_AIR_DEMO.lon }, BERLIN_AIR_DEMO.size, t.cities.berlin));
    const block = (kind: AirKind) => {
      const b = new OwnFileBlock(`air-own-${kind}`, {
        picked: () => {
          this.ownCut[kind] = null;
          this.ownColumn[kind] = '';
          this.key = '';
          this.refresh();
        },
        removed: () => {
          this.reading++;
          this.ownCut[kind] = null;
          this.ownColumns[kind] = [];
          this.ownColumn[kind] = '';
          this.key = '';
          this.refresh();
        },
        column: (c) => {
          this.ownColumn[kind] = c;
          this.key = '';
          this.refresh();
        },
        go: () => {
          const x = this.ownCut[kind]?.cut.extent;
          if (x) host.open(middleOf(x), this.host.model()?.sizeM ?? 2000, b.files?.name ?? t.dataLayers.air);
        },
      });
      b.setTexts(kind === 'no2' ? t.airOwnIntroNo2 : t.airOwnIntroPm25, t.airOwnLoad);
      return b;
    };
    this.own = { pm25: block('pm25'), no2: block('no2') };
    $('air-own-slot').replaceWith(this.own.pm25.root, this.own.no2.root);
    const clouds = $<HTMLInputElement>('air-clouds');
    clouds.addEventListener('change', () => {
      this.clouds = clouds.checked;
      const d = this.shownDisplay();
      if (d?.overlay instanceof AirSensorsDisplay) d.overlay.cloudsShown = this.clouds;
      host.viewer.requestRender();
    });
    $('air-find-btn').addEventListener('click', () => void this.find());
    // the clouds drift: a few dozen frames a second while they're shown, none if motion is turned down
    host.viewer.onFrame((dt) => {
      const c = this.shownClouds();
      if (!c || this.still.matches) return;
      this.cloudWait += Math.min(dt, 100);
      if (this.cloudWait < CLOUD_FRAME_MS) return;
      const s = this.cloudWait / 1000;
      this.cloudTime += s;
      this.cloudWait = 0;
      const [fx, fz] = this.flow();
      this.cloudShift = [this.cloudShift[0] + fx * s, this.cloudShift[1] + fz * s];
      c.time = this.cloudTime;
      c.setShift(...this.cloudShift);
      host.viewer.requestRender();
    });
    this.syncPanel();
  }

  set(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    if (!on) {
      this.abort?.abort();
      this.abort = null;
      this.findAbort?.abort();
      this.findAbort = null;
      this.finding = 'idle';
      this.weatherAbort?.abort();
      this.weatherAbort = null;
      this.weatherKey = '';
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
    const mine = !!this.own[this.kind].files;
    const key = `${this.kind}|${mine ? 'own|' : ''}${last.center.lat.toFixed(5)}|${last.center.lon.toFixed(5)}|${size}`;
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
    if (mine) return this.refreshOwn(model, last.center);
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

  /** The user's file for this view and square: read once per square, then shown with the column picked. */
  private refreshOwn(model: CityModel, center: LngLat): void {
    const kind = this.kind;
    const files = this.own[kind].files!;
    const square = `${center.lat.toFixed(5)}|${center.lon.toFixed(5)}|${model.sizeM}`;
    const use = (cut: GeoCut) => {
      if (!cut.features.length) return this.setStatus(cut.extent ? 'elsewhere' : 'problem', cut.extent ? '' : t.ownProblems.noPlace);
      const columns = airColumns(cut.features, kind, cut.part);
      this.ownColumns[kind] = columns;
      const none = kind === 'no2' ? t.ownProblems.noNo2 : t.ownProblems.noPm25;
      if (!columns.length) return this.setStatus('problem', none);
      const col = columns.find((c) => label(c) === this.ownColumn[kind]) ?? columns[0];
      this.ownColumn[kind] = label(col);
      // NO₂ per street where the file has streets; points (tubes, stations, sensors) otherwise
      const streets = kind === 'no2' ? streetsFromFile(cut.features, col) : [];
      if (streets.length) return this.applyStreets(streets, center, model);
      const { sensors } = pointsFromFile(cut.features, col, kind);
      if (!sensors.length) return this.setStatus('problem', none);
      this.applySensors(sensors, center, model);
    };
    const cached = this.ownCut[kind];
    if (cached?.square === square) return use(cached.cut);
    const token = ++this.reading;
    const key = this.key;
    this.setStatus('reading');
    cutGeoFiles(files.files, { center, sizeM: model.sizeM }).then(
      (cut) => {
        if (token !== this.reading || this.own[kind].files !== files) return;
        this.ownCut[kind] = { square, cut };
        if (this.on && this.kind === kind && this.key === key && this.host.model() === model) use(cut);
      },
      (err) => {
        if (token !== this.reading || this.own[kind].files !== files || this.key !== key) return;
        console.warn('The file of readings could not be read', err);
        this.setStatus('problem', ownProblem(err));
      },
    );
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
    const mine = this.mine();
    const { inside, around, nearest } = sensorsInSquare(sensors, center, model.sizeM, this.breaks());
    const at = Math.max(0, ...sensors.map((s) => s.at));
    // a file is cut to the square: what lies around it isn't the file's whole story
    this.sensors = { inside, around: mine ? [] : around, nearest, at };
    if (!inside.length && (mine || !around.length)) return this.setStatus(mine ? 'elsewhere' : 'none');
    this.status = 'ready';
    this.show(model);
  }

  private applyStreets(streets: StreetAir[], center: LngLat, model: CityModel): void {
    this.streets = streetsInSquare(streets, center, model.sizeM);
    if (!this.streets.length) return this.setStatus(this.mine() ? 'elsewhere' : 'none');
    this.status = 'ready';
    this.show(model);
  }

  /** The view shows a file of the user's own. */
  private mine(): boolean {
    return !!this.own[this.kind].files;
  }

  private show(model: CityModel): void {
    this.detach();
    let overlay: AirSensorsDisplay | AirStreetsDisplay;
    if (this.streets?.length) {
      overlay = new AirStreetsDisplay(this.streets, this.host.accent);
    } else if (this.sensors && (this.sensors.inside.length || this.sensors.around.length)) {
      const { inside, around } = this.sensors;
      // few sensors in the square: the nearest outside, at its edge, with how far out they are
      const edge: EdgeSensor[] =
        inside.length < FEW_INSIDE ? around.slice(0, EDGE_MAX).map((p) => ({ point: p, text: `${reading(p.value)} · ${distance(Math.hypot(p.at[0], p.at[1]))}` })) : [];
      const all = [...inside, ...around];
      const puffs = cloudPuffs(airField(all, REACH[this.kind]), model.sizeM, this.breaks()[this.breaks().length - 1] * 1.2);
      const clouds = puffs.length ? new AirClouds(puffs, model.sizeM, this.breaks(), AIR_COLOURS) : null;
      if (clouds) {
        clouds.time = this.cloudTime;
        clouds.setShift(...this.cloudShift);
      }
      const sensors = new AirSensorsDisplay(inside, inside.map((s) => reading(s.value)), model.sizeM, edge, clouds);
      sensors.cloudsShown = this.clouds;
      overlay = sensors;
      this.loadWeather();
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

  private setStatus(s: Status, problem = ''): void {
    this.status = s;
    this.ownProblem = problem;
    this.syncPanel();
    this.host.changed();
  }

  private shownDisplay(): { model: CityModel; overlay: AirSensorsDisplay | AirStreetsDisplay } | null {
    const d = this.display;
    return this.on && d && d.model === this.host.model() ? d : null;
  }

  /** The place the weather is asked for: the square's centre, to about a kilometre. */
  private weatherPlace(): string {
    const c = this.last?.center;
    return c ? `${c.lat.toFixed(2)}|${c.lon.toFixed(2)}` : '';
  }

  /** Ask for the wind and humidity at the square, unless known (or asked) already. */
  private loadWeather(): void {
    const center = this.last?.center;
    const key = this.weatherPlace();
    if (!center || !key) return;
    if (this.weather?.key === key && Date.now() - this.weather.at < WEATHER_CACHE_MS) return;
    if (this.weatherKey === key) return;
    this.weatherAbort?.abort();
    const ac = new AbortController();
    this.weatherAbort = ac;
    this.weatherKey = key;
    const done = (w: Weather | null) => {
      if (this.weatherAbort !== ac) return;
      this.weatherAbort = null;
      this.weatherKey = '';
      this.weather = { key, at: Date.now(), w };
      this.syncPanel();
    };
    fetchWeather(center, ac.signal).then(done, (err) => {
      if (ac.signal.aborted) return;
      console.warn('The weather could not be loaded', err);
      done(null);
    });
  }

  /** The weather at the square shown, once known; undefined while it's being asked for. */
  private weatherHere(): Weather | null | undefined {
    const w = this.weather;
    return w && w.key === this.weatherPlace() ? w.w : undefined;
  }

  /** Where the clouds drift (scene metres a second, x east, z south): with the wind, sped up; slowly east where it isn't known. */
  private flow(): [number, number] {
    const w = this.weatherHere();
    if (w?.windKmh == null || w.windFrom == null) {
      const size = this.host.model()?.sizeM ?? 2000;
      return [size / 60, size / 160];
    }
    if (w.windKmh < CALM_KMH) return [0, 0];
    return windDrift(w.windFrom, (w.windKmh / 3.6) * WIND_SPEEDUP);
  }

  /** The panel's line about the weather, or '' while it's being asked for. */
  private weatherLine(): string {
    const w = this.weatherHere();
    if (w === undefined) return '';
    if (!w || w.windKmh == null) return t.airWeatherNone;
    const wind = w.windKmh < CALM_KMH || w.windFrom == null ? t.airCalm : t.airWind(t.airWindFrom[Math.round(w.windFrom / 45) % 8], num(Math.round(w.windKmh)));
    const humidity = w.humidity != null ? num(Math.round(w.humidity)) : '';
    const parts = [(w.measured ? t.airWeather : t.airWeatherForecast)(wind, humidity, w.place, w.at ? this.clock.format(w.at) : '')];
    if (w.humidity != null && w.humidity >= HUMID) parts.push(t.airWeatherHumid);
    if (w.condition && WET.has(w.condition)) parts.push(t.airWeatherWet);
    return parts.join(' ');
  }

  /** The clouds on the model, while they're shown. */
  private shownClouds(): AirClouds | null {
    const o = this.shownDisplay()?.overlay;
    return this.clouds && o instanceof AirSensorsDisplay ? o.clouds : null;
  }

  /** Look for Sensor.Community's sensors further out than the square and its surroundings. */
  async find(): Promise<void> {
    const model = this.host.model();
    const center = this.last?.center;
    if (!model || !center || this.finding === 'busy') return;
    this.findAbort?.abort();
    const ac = new AbortController();
    this.findAbort = ac;
    this.finding = 'busy';
    this.syncPanel();
    const sizeM = model.sizeM;
    const p = makeProjector(center);
    const h = sizeM / 2;
    let list: FoundSensor[] = [];
    let reachKm = 0;
    try {
      for (const step of FIND_STEPS_M) {
        const sensors = await fetchSensors(squareBBox(center, sizeM, step), ac.signal);
        reachKm = Math.round(step / 1000);
        list = [];
        for (const s of sensors) {
          const [e, n] = p.toLocal(s.lon, s.lat);
          if (Math.abs(e) > h || Math.abs(n) > h) list.push({ id: s.id, lon: s.lon, lat: s.lat, pm25: s.pm25, distanceM: Math.hypot(e, n), dir: compass(e, n) });
        }
        list = list.sort((a, b) => a.distanceM - b.distanceM).slice(0, FIND_COUNT);
        if (list.length >= FIND_COUNT) break;
      }
    } catch (err) {
      if (ac.signal.aborted || this.findAbort !== ac) return;
      this.findAbort = null;
      console.warn('The sensors further out could not be loaded', err);
      this.finding = 'failed';
      this.syncPanel();
      return;
    }
    if (this.findAbort !== ac) return;
    this.findAbort = null;
    this.finding = 'idle';
    this.found = { center, sizeM, sensors: list, reachKm };
    this.syncPanel();
  }

  /** The sensors found further out, for the square shown now, or null. */
  private foundHere(): NonNullable<AirController['found']> | null {
    const f = this.found;
    const model = this.host.model();
    return f && model && this.last?.center === f.center && model.sizeM === f.sizeM ? f : null;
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
    const mine = this.mine();
    if (this.streets) {
      const over = this.streets.filter((s) => s.no2 >= NO2_EU_LIMIT).length;
      const mid = ug(median(this.streets.map((s) => s.no2)) ?? 0);
      return (mine ? t.airSummaryFileStreets : t.airSummaryNo2)(num(over), num(this.streets.length), mid);
    }
    if (this.sensors) {
      const near = this.sensors.nearest;
      if (!this.sensors.inside.length && near) return t.airNoSensors(distance(near.distanceM), reading(near.value));
      const mid = reading(median(this.sensors.inside.map((s) => s.value)) ?? 0);
      if (mine) return t.airSummaryFilePoints(WHAT[this.kind], mid, this.sensors.inside.length);
      return t.airSummaryPm25(mid, this.sensors.inside.length, this.sensors.at ? this.clock.format(this.sensors.at) : '');
    }
    return null;
  }

  private pinLine(): string | null {
    const pin = this.host.pin();
    if (!pin || !this.shownDisplay()) return null;
    const mine = this.mine();
    if (this.streets) {
      const s = this.streets[this.pinStreet()];
      if (!s) return mine ? t.airPinNoFileStreet : t.airPinNoStreet;
      const name = s.name || t.airStreetUnnamed;
      if (mine) return t.airPinFileStreet(name, ug(s.no2));
      return s.no2Later != null ? t.airPinStreet(name, ug(s.no2), ug(s.no2Later)) : t.airPinStreetNow(name, ug(s.no2));
    }
    if (this.sensors) {
      const all = [...this.sensors.inside, ...this.sensors.around];
      const s = all[nearestSensor(all, pin[0], pin[1], Infinity)];
      if (!s) return null;
      const away = distance(Math.hypot(s.at[0] - pin[0], s.at[1] - pin[1]));
      const line = (mine ? t.airPinFilePoint : t.airPinSensor)(reading(s.value), away);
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
      else if (s === 'reading') text = t.ownReading;
      else if (s === 'none' && no2) text = t.airNoStreets;
      else if (s === 'none') {
        const near = this.sensors?.nearest;
        text = near ? t.airNoSensors(distance(near.distanceM), reading(near.value)) : t.airNoSensorsNear;
      }
    }
    $('air-status').textContent = text;
    $('air-status').hidden = !text;
    $('air-retry').hidden = !(this.on && s === 'error');
    const mine = this.mine();
    // no data known here: say where a file comes from (and, for NO₂, where to see some)
    for (const k of KINDS) {
      const b = this.own[k];
      b.root.hidden = !this.on || k !== this.kind;
      if (k !== this.kind) continue;
      const view = b.files ? { columns: this.ownColumns[k].map(label), column: this.ownColumn[k], problem: s === 'problem' ? this.ownProblem : '', elsewhere: s === 'elsewhere' } : null;
      b.render(this.on && (s === 'outside' || s === 'none' || (s === 'ready' && !!this.sensors && !this.sensors.inside.length)), view);
    }
    $('air-elsewhere').hidden = !(this.on && s === 'outside');
    this.renderFind(s);
    // a file of the user's own, or no model here: Berlin's isn't shown, so neither explained nor credited
    const others = !mine && !(this.on && s === 'outside');
    $('air-note').hidden = !others;
    $('air-note').textContent = no2 ? t.airNoteNo2 : t.airNotePm25;
    const weather = this.on && !no2 && !!this.weatherHere();
    $('air-credit').textContent = [others ? credit(no2 ? BERLIN_AIR_ATTRIBUTION : SENSOR_ATTRIBUTION) : '', weather ? credit(WEATHER_ATTRIBUTION) : ''].filter(Boolean).join(' · ');
    const shown = !!this.shownDisplay();
    $('air-key').hidden = !shown;
    if (!shown) return;
    $('air-scale-title').textContent = mine ? t.airScaleFile(WHAT[this.kind], this.ownColumn[this.kind]) : no2 ? t.airScaleNo2 : t.airScalePm25;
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
    const sensors = this.shownDisplay()?.overlay instanceof AirSensorsDisplay;
    $('air-clouds-row').hidden = !sensors;
    const line = sensors ? this.weatherLine() : '';
    $('air-weather').hidden = !line;
    $('air-weather').textContent = line;
    $<HTMLInputElement>('air-clouds').checked = this.clouds;
    const pin = this.pinLine();
    $('air-pin').hidden = !pin;
    $('air-pin').textContent = pin ?? '';
  }

  /** The finder: a button, then the nearest sensors further out, each to go to. Live fine dust only. */
  private renderFind(s: Status): void {
    const live = this.on && this.kind === 'pm25' && !this.mine() && (s === 'ready' || s === 'none') && !!this.host.model() && this.last?.model === this.host.model();
    $('air-find').hidden = !live;
    if (!live) return;
    const found = this.foundHere();
    const btn = $<HTMLButtonElement>('air-find-btn');
    btn.hidden = !!found;
    btn.disabled = this.finding === 'busy';
    // none in the square: looking further is the way on
    btn.classList.toggle('btn-primary', !this.sensors?.inside.length);
    const status = this.finding === 'busy' ? t.airFinding : this.finding === 'failed' ? t.airFindFailed : found && !found.sensors.length ? t.airFindNone(num(found.reachKm)) : '';
    $('air-find-status').textContent = status;
    $('air-find-status').hidden = !status;
    const list = $('air-found');
    list.hidden = !found?.sensors.length;
    if (!found) {
      list.replaceChildren();
      return;
    }
    list.replaceChildren(
      ...found.sensors.map((f) => {
        const li = document.createElement('li');
        const text = document.createElement('span');
        text.className = 'feed-text';
        const strong = document.createElement('strong');
        strong.textContent = `${reading(f.pm25)} µg/m³`;
        const small = document.createElement('small');
        small.textContent = t.airFoundWhere(distance(f.distanceM), t.airCompass[f.dir]);
        text.append(strong, small);
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-small';
        b.textContent = t.airFoundGo;
        b.dataset.sensor = String(f.id);
        b.addEventListener('click', () => this.host.open({ lat: f.lat, lon: f.lon }, this.host.model()?.sizeM ?? found.sizeM, t.airSensorPlace));
        li.append(text, b);
        return li;
      }),
    );
  }

  /** A sentence for the model's description, or null when the layer is off. */
  describe(): string | null {
    return this.summary();
  }

  /** The data's credit for images, or null (the user's own file has none). */
  credit(): string | null {
    const d = this.shownDisplay();
    if (!d) return null;
    const weather = d.overlay instanceof AirSensorsDisplay && !!this.weatherHere() ? credit(WEATHER_ATTRIBUTION) : '';
    if (this.mine()) return weather || null;
    return [credit(this.kind === 'no2' ? BERLIN_AIR_ATTRIBUTION : SENSOR_ATTRIBUTION), weather].filter(Boolean).join(' · ');
  }

  debugInfo(): unknown {
    const d = this.shownDisplay();
    return {
      on: this.on,
      kind: this.kind,
      status: this.status,
      shown: !!d,
      own: this.mine() ? { name: this.own[this.kind].files!.name, columns: this.ownColumns[this.kind].map(label), column: this.ownColumn[this.kind], problem: this.ownProblem } : null,
      sensors: this.sensors?.inside.map((s) => ({ id: s.id, pm25: Math.round(s.value * 10) / 10, cls: s.cls, humid: s.humid })) ?? null,
      nearest: this.sensors?.nearest ? Math.round(this.sensors.nearest.distanceM) : null,
      around: this.sensors?.around.length ?? null,
      edge: d?.overlay instanceof AirSensorsDisplay ? d.overlay.edgeCount : null,
      clouds: d?.overlay instanceof AirSensorsDisplay && d.overlay.clouds ? { puffs: d.overlay.clouds.puffs.length, shown: d.overlay.clouds.mesh.visible, time: Math.round(this.cloudTime * 10) / 10 } : null,
      found: this.foundHere()?.sensors.map((f) => ({ id: f.id, km: Math.round(f.distanceM / 100) / 10, dir: f.dir })) ?? null,
      finding: this.finding,
      weather: this.weatherHere() ?? null,
      flow: this.flow().map((v) => Math.round(v)),
      streets: this.streets?.length ?? null,
      over: this.streets?.filter((s) => s.no2 >= NO2_EU_LIMIT).length ?? null,
      picked: d?.overlay instanceof AirStreetsDisplay ? (this.streets?.[d.overlay.picked]?.name ?? null) : null,
      pin: this.pinLine(),
    };
  }
}

function credit(a: Attribution): string {
  return a.licence ? `${a.text} (${a.licence})` : a.text;
}
