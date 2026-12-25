/**
 * The Flights layer of Your Place · Data: the planes over the square right now, live, at their
 * height, for any airport (or any place planes fly over).
 *
 * - The feed (adsb.fi, through a relay: `data/sources/flights.ts`) is asked every 10 seconds while
 *   the layer is on and the page is in view; in between, each plane flies on at the speed, heading
 *   and climb it reported, and slides to its new place when the next answer comes.
 * - Planes in the air are drawn up to half the square's width over the ground, to scale; those
 *   higher up or just outside are counted, not drawn. Tap a plane for its call sign, type and height.
 * - The airports (OurAirports, hosted: `data/sources/airports.ts`) say which airport is in the
 *   square; where none is, the panel lists the nearest, each to go to in a tap.
 * - Each plane's airline and route on record (Virtual Radar Server's standing data:
 *   `data/sources/routes.ts`) are in the card and in a list of all planes tracked, arriving and
 *   departing first; a row picks its plane. The full data stays in the panel, the model uncrowded.
 * - The takeoff queue at the square's airport, estimated from the positions (`data/match/queue.ts`,
 *   runways from OurAirports): the plane lined up and those waiting, numbered on the model, each
 *   with a rough time to takeoff from the gap between the takeoffs seen.
 */

import { locale, num, t } from '../i18n';
import type { LngLat } from '../geo/projection';
import type { CityModel } from '../scene/cityModel';
import type { Viewer } from '../scene/viewer';
import { AREA_MAX } from '../state';
import { AIRPORTS_ATTRIBUTION, airportLabel, airportsNear, loadAirports, shortName, type Airport, type AirportNear } from '../data/sources/airports';
import { fetchFlights, FLIGHTS_ATTRIBUTION, FlightsProblem } from '../data/sources/flights';
import { flightAt, overSquare, planeLength, toFlights, type Flight } from '../data/match/flights';
import { FlightsDisplay, TRAIL_POINTS, type PlaneDraw } from '../data/display/flights';
import { labelSize } from '../data/display/label';
import { airlineOf, callsignKey, legAt, loadAirlines, loadRoutes, ROUTES_ATTRIBUTION, type Airline } from '../data/sources/routes';
import { loadRunways, type Runway } from '../data/sources/runways';
import { etaS, runwayEnds, takeoffGap, takeoffQueues, type EndQueue, type QueuePlane, type RunwayEnd } from '../data/match/queue';
import type { Attribution } from '../data/types';

export interface FlightsHost {
  viewer: Viewer;
  model(): CityModel | null;
  accent: string;
  /** open a place with this layer on */
  open(center: LngLat, size: number, label: string): void;
  /** the description should follow */
  changed(): void;
}

/** How often the feed is asked (ms). */
const POLL_MS = 10_000;
/** After a failure, asked again after this long (ms). */
const RETRY_MS = 30_000;
/**
 * Planes are asked for this far around the square too (m): those approaching and leaving are listed
 * (not drawn) before they reach it, and a quiet airport still shows what's around.
 */
const MARGIN_M = 25_000;
/** In the list, besides the planes over the square and those of its airport: the low ones around (m over the ground)… */
const LIST_BELOW_M = 3000;
/** … and when there's none of those, the nearest few. */
const LIST_NEAREST = 5;
/** Other airports to offer when no plane is seen: large ones within this far (m)… */
const BUSIER_M = 400_000;
/** … this many. */
const BUSIER_COUNT = 3;
/** Planes are drawn up to this share of the square's width over the ground. */
const CEILING = 0.5;
/** A plane slides from where it was drawn to its new place over this long (ms). */
const BLEND_MS = 2000;
/** A trail keeps a point this often (ms). */
const TRAIL_MS = 1500;
/** Frames are drawn at most this often (ms): enough for planes. */
const FRAME_MS = 33;
/** A plane moving faster than this on the ground (km/h) is taxiing, and gets a label… */
const TAXI_KMH = 8;
/** … and faster than this, it's landing or taking off. */
const RUNWAY_KMH = 60;
/** The nearest airports are looked for this far (m)… */
const NEAR_M = 150_000;
/** … this many. */
const NEAR_COUNT = 5;
/** A tap this close to a plane (px) picks it. */
const TAP_PX = 24;
/** The list shows this many planes at most. */
const BOARD_ROWS = 12;
/** Until takeoffs have been seen, one takes off about this often (s). */
const TAKEOFF_GAP_S = 110;
/** A takeoff this recent (ms) still says the end is in use. */
const RECENT_TAKEOFF_MS = 5 * 60_000;

type Status = 'idle' | 'loading' | 'ready' | 'error' | 'busy';

interface Tracked {
  f: Flight;
  /** where it was drawn when the new answer came, to slide from */
  from: { e: number; n: number; alt: number | null } | null;
  since: number;
  trail: Array<[number, number, number]>;
  trailAt: number;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** "AIRBUS A-321neo" → "Airbus A-321neo": capitals as people write the maker's name. */
export function typeName(desc: string): string {
  return desc.replace(/\b([A-Z])([A-Z]{3,})\b/g, (_, a: string, b: string) => a + b.toLowerCase());
}

/** The direction of a point from the centre: 0 north, 1 north-east … 7 north-west. */
function compass(e: number, n: number): number {
  const deg = (Math.atan2(e, n) * 180) / Math.PI;
  return Math.round(((deg + 360) % 360) / 45) % 8;
}

const distance = (m: number) => (m < 1000 ? `${num(Math.round(m / 10) * 10)} m` : `${num(m / 1000, m < 10_000 ? 1 : 0)} km`);
const credit = (a: Attribution) => (a.licence ? `${a.text} (${a.licence})` : a.text);

export class FlightsController {
  on = false;
  private status: Status = 'idle';
  private last: { model: CityModel; center: LngLat } | null = null;
  private airports: Airport[] | null = null;
  private airportsFailed = false;
  /** airports by ICAO code, for routes */
  private byIcao = new Map<string, Airport>();
  private airlines: Map<string, Airline> | null = null;
  /** each airline's routes on record, once read */
  private readonly routes = new Map<string, Map<string, string[]>>();
  private readonly routesAsked = new Set<string>();
  /** the runways (all airports), once read, and the ends of those in the square */
  private runways: Runway[] | null = null;
  private ends: { key: string; ends: RunwayEnd[] } | null = null;
  /** the takeoff queues now, each plane's place in one, and when planes took off from each end */
  private queues: EndQueue[] = [];
  private readonly queueOf = new Map<string, { q: EndQueue; position: number; lined: boolean }>();
  private readonly takeoffs = new Map<string, number[]>();
  private readonly tracked = new Map<string, Tracked>();
  /** when the last answer came, and the place it was for */
  private answered: { at: number; center: LngLat } | null = null;
  private timer = 0;
  private abort: AbortController | null = null;
  private display: { model: CityModel; overlay: FlightsDisplay } | null = null;
  private picked = '';
  private wait = 0;
  /** the planes labelled in the last frame */
  private readonly labelled = new Set<string>();
  private counts = { air: 0, ground: 0, more: 0 };
  private readonly still = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  constructor(private readonly host: FlightsHost) {
    $('flights-retry').addEventListener('click', () => this.poll());
    $('flights-unpick').addEventListener('click', () => this.pick(''));
    host.viewer.onFrame((dt) => {
      if (!this.shown()) return;
      this.wait += dt;
      if (this.wait < FRAME_MS) return;
      this.wait = 0;
      // with reduced motion, planes move only when an answer comes
      if (this.still.matches) return;
      this.draw();
    });
    document.addEventListener('visibilitychange', () => {
      if (this.on && !document.hidden && this.status !== 'loading') this.poll();
    });
    this.syncPanel();
  }

  set(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    if (!on) {
      this.stop();
      this.detach();
      this.syncPanel();
      this.host.viewer.requestRender();
      return;
    }
    this.refresh();
  }

  /** A newly built model (a new place or size). */
  attach(model: CityModel, center: LngLat): void {
    const moved = !this.last || this.last.center.lat !== center.lat || this.last.center.lon !== center.lon;
    this.last = { model, center };
    if (moved) {
      this.tracked.clear();
      this.answered = null;
      this.picked = '';
    }
    if (this.on) this.refresh();
  }

  /** A tap on the model: picks the plane under it, if any (true), so the pin stays. */
  tap(clientX: number, clientY: number): boolean {
    const d = this.shown();
    if (!d) return false;
    let best = '';
    let bestD = TAP_PX;
    for (const [hex, p] of d.overlay.drawn) {
      const s = this.host.viewer.screenPoint(p.x, -p.z, p.y);
      const dist = Math.hypot(clientX - s.x, clientY - s.y);
      if (dist < bestD) {
        bestD = dist;
        best = hex;
      }
    }
    if (!best) return false;
    this.pick(best === this.picked ? '' : best);
    return true;
  }

  private pick(hex: string): void {
    this.picked = hex;
    const d = this.shown();
    if (d) d.overlay.picked = hex;
    this.draw();
    this.syncPanel();
  }

  private refresh(): void {
    const model = this.host.model();
    if (!this.on || !this.last || this.last.model !== model) {
      this.syncPanel();
      return;
    }
    if (this.display?.model !== model) {
      this.detach();
      const overlay = new FlightsDisplay(this.host.accent);
      overlay.picked = this.picked;
      this.display = { model, overlay };
      model.addOverlay(overlay);
    }
    if (!this.airports && !this.airportsFailed) {
      loadAirports().then(
        (list) => {
          this.airports = list;
          this.byIcao = new Map(list.map((a) => [a.icao, a]));
          if (!this.runways) {
            loadRunways().then(
              (r) => {
                this.runways = r;
                this.queue();
                this.syncPanel();
              },
              (err) => console.warn('The runways could not be loaded', err),
            );
          }
          this.syncPanel();
          this.host.changed();
        },
        (err) => {
          console.warn('The airports could not be loaded', err);
          this.airportsFailed = true;
          this.syncPanel();
        },
      );
    }
    if (!this.airlines) {
      loadAirlines().then(
        (m) => {
          this.airlines = m;
          this.syncPanel();
        },
        (err) => console.warn('The airlines could not be loaded', err),
      );
    }
    this.poll();
  }

  private stop(): void {
    clearTimeout(this.timer);
    this.timer = 0;
    this.abort?.abort();
    this.abort = null;
    if (this.status === 'loading') this.status = 'idle';
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.poll(), ms);
  }

  /** Ask the feed for the planes around the square. */
  private poll(): void {
    clearTimeout(this.timer);
    const last = this.last;
    if (!this.on || !last || last.model !== this.host.model()) return;
    if (document.hidden) return;
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    if (!this.answered) {
      this.status = 'loading';
      this.syncPanel();
    }
    const center = last.center;
    const reach = (last.model.sizeM / 2) * Math.SQRT2 + MARGIN_M;
    fetchFlights(center, reach, ac.signal).then(
      (list) => {
        if (this.abort !== ac) return;
        this.abort = null;
        this.merge(toFlights(list, center));
        this.askRoutes();
        this.queue();
        this.answered = { at: Date.now(), center };
        this.status = 'ready';
        this.draw();
        this.syncPanel();
        this.host.changed();
        this.schedule(POLL_MS);
      },
      (err) => {
        if (ac.signal.aborted || this.abort !== ac) return;
        this.abort = null;
        console.warn('The flights could not be loaded', err);
        this.status = err instanceof FlightsProblem && err.reason === 'busy' ? 'busy' : 'error';
        this.syncPanel();
        this.schedule(RETRY_MS);
      },
    );
  }

  /** A new answer: planes slide from where they're drawn to their new place; gone ones go. */
  private merge(list: Flight[]): void {
    const now = Date.now();
    // the feed's clock may differ from this one: count from its newest position
    const newest = Math.max(0, ...list.map((f) => f.at));
    const seen = new Set<string>();
    for (const f of list) {
      const g = { ...f, at: now - (newest - f.at) };
      seen.add(f.hex);
      const old = this.tracked.get(f.hex);
      if (old) {
        old.from = this.still.matches ? null : this.where(old, now);
        old.since = now;
        old.f = g;
      } else this.tracked.set(f.hex, { f: g, from: null, since: now, trail: [], trailAt: 0 });
    }
    for (const hex of [...this.tracked.keys()]) if (!seen.has(hex)) this.tracked.delete(hex);
    if (this.picked && !seen.has(this.picked)) this.picked = '';
  }

  /** Where a plane is drawn now. */
  private where(x: Tracked, now: number): { e: number; n: number; alt: number | null } {
    const to = flightAt(x.f, this.still.matches ? x.f.at : now);
    if (!x.from) return to;
    const k = Math.min(1, (now - x.since) / BLEND_MS);
    if (k >= 1) return to;
    const s = k * k * (3 - 2 * k);
    const alt = to.alt == null || x.from.alt == null ? to.alt : x.from.alt + (to.alt - x.from.alt) * s;
    return { e: x.from.e + (to.e - x.from.e) * s, n: x.from.n + (to.n - x.from.n) * s, alt };
  }

  /** Draw the planes as they are now. */
  private draw(): void {
    const d = this.shown();
    const model = this.host.model();
    if (!d || !model) return;
    const now = Date.now();
    const size = model.sizeM;
    const ceiling = size * CEILING;
    const list: PlaneDraw[] = [];
    let air = 0;
    let ground = 0;
    let more = 0;
    for (const [hex, x] of this.tracked) {
      const p = this.where(x, now);
      const over = overSquare(p.e, p.n, size);
      const h = p.alt == null ? 0 : Math.max(0, p.alt - model.elevationAt(Math.max(-size / 2, Math.min(size / 2, p.e)), Math.max(-size / 2, Math.min(size / 2, p.n))));
      if (!over || h > ceiling) {
        more++;
        x.trail.length = 0;
        continue;
      }
      if (x.f.onGround) ground++;
      else air++;
      if (now - x.trailAt >= TRAIL_MS) {
        x.trail.push([p.e, p.n, h]);
        if (x.trail.length > TRAIL_POINTS) x.trail.shift();
        x.trailAt = now;
      }
      const speed = Math.hypot(x.f.ve, x.f.vn);
      const moving = !x.f.onGround || (x.f.speedKmh ?? 0) > TAXI_KMH;
      list.push({
        hex,
        e: p.e,
        n: p.n,
        h,
        heading: x.f.heading,
        pitch: speed > 1 ? Math.max(-0.2, Math.min(0.25, Math.atan2(x.f.vup, speed))) : 0,
        length: planeLength(x.f.category, size),
        onGround: x.f.onGround,
        // parked planes too, where there's room: the declutter keeps moving ones first
        label: `${this.badge(hex)}${x.f.callsign || x.f.reg}`,
        trail: moving ? [...x.trail, [p.e, p.n, h]] : [],
      });
    }
    this.declutter(list, model);
    this.counts = { air, ground, more };
    d.overlay.update(list);
    this.host.viewer.requestRender();
  }

  /**
   * Labels apart from each other on screen: the picked plane first, then those in the air, then
   * the ones labelled last frame (so labels don't flicker), then the fastest on the ground. A label
   * whose box would overlap one kept is left out.
   */
  private declutter(list: PlaneDraw[], model: CityModel): void {
    const speed = (hex: string) => this.tracked.get(hex)?.f.speedKmh ?? 0;
    const rank = (p: PlaneDraw) => (p.hex === this.picked ? 4e6 : 0) + (p.onGround ? 0 : 2e6) + (this.labelled.has(p.hex) ? 1e6 : 0) + speed(p.hex);
    list.sort((a, b) => rank(b) - rank(a));
    const view = this.host.viewer.canvas.clientHeight;
    const kept: Array<[number, number, number, number]> = [];
    this.labelled.clear();
    for (const p of list) {
      if (!p.label) continue;
      const y = model.groundY(p.e, p.n) + p.h + p.length * 0.31;
      const s = this.host.viewer.screenPoint(p.e, p.n, y);
      // the label's real size on screen (display/label.ts), anchored at its tail's tip
      const { width: w, height: h } = labelSize(p.label, this.host.viewer.camera, view);
      const box: [number, number, number, number] = [s.x - w / 2 - 3, s.y - h - 3, s.x + w / 2 + 3, s.y + 3];
      if (kept.some((k) => box[0] < k[2] && box[2] > k[0] && box[1] < k[3] && box[3] > k[1])) {
        p.label = '';
        continue;
      }
      kept.push(box);
      this.labelled.add(p.hex);
    }
  }

  private shown(): { model: CityModel; overlay: FlightsDisplay } | null {
    const d = this.display;
    return this.on && d && d.model === this.host.model() ? d : null;
  }

  private detach(): void {
    const d = this.display;
    if (!d) return;
    this.display = null;
    if (d.model === this.host.model()) d.model.removeOverlay(d.overlay);
  }

  /** The airports in the square, and the nearest ones when none is. */
  private airportsHere(): { inside: AirportNear[]; near: AirportNear[] } | null {
    const model = this.host.model();
    const center = this.last?.center;
    if (!this.airports || !model || !center) return null;
    const near = airportsNear(this.airports, center, NEAR_M, NEAR_COUNT + 3);
    const inside = near.filter((a) => overSquare(a.e, a.n, model.sizeM));
    return { inside, near: inside.length ? [] : near.slice(0, NEAR_COUNT) };
  }

  private summary(): string | null {
    if (!this.shown() || this.status !== 'ready' || !this.answered) return null;
    const { air, ground, more } = this.counts;
    const what = [air ? t.flightsInAir(air) : '', ground ? t.flightsOnGround(ground) : ''].filter(Boolean);
    // nothing at all within reach: say so, and why that can be
    if (!this.tracked.size) return t.flightsNoneAround(num(Math.round(MARGIN_M / 1000)));
    const parts = [what.length === 2 ? t.flightsSummary(what[0], what[1]) : what.length ? t.flightsSummaryOne(what[0]) : t.flightsNone];
    if (more) parts.push(t.flightsMore(more));
    return parts.join(' ');
  }

  /** Read the routes of the airlines whose planes are tracked (one file each, once). */
  private askRoutes(): void {
    for (const x of this.tracked.values()) {
      const airline = airlineOf(x.f.callsign);
      if (!airline || this.routesAsked.has(airline)) continue;
      this.routesAsked.add(airline);
      loadRoutes(airline).then(
        (m) => {
          this.routes.set(airline, m);
          this.syncPanel();
        },
        (err) => {
          // asked again with the next answer
          this.routesAsked.delete(airline);
          console.warn('The routes could not be loaded', err);
        },
      );
    }
  }

  /** A plane's route on record (ICAO codes), or null. */
  private routeOf(f: Flight): string[] | null {
    const key = callsignKey(f.callsign);
    return key ? (this.routes.get(key.slice(0, 3))?.get(key) ?? null) : null;
  }

  /** An airport of a route as people say it: its short name and code ("Milano Linate (LIN)"), or the ICAO code. */
  private placeOf(icao: string): string {
    const a = this.byIcao.get(icao);
    if (!a) return icao;
    return a.iata ? `${shortName(a)} (${a.iata})` : shortName(a);
  }

  /** How a plane is moving, in a few words: "450 m up, 280 km/h, descending", "Taxiing at 25 km/h". */
  private motionOf(x: Tracked, withSpeed: boolean): string {
    const f = x.f;
    const model = this.host.model();
    if (f.onGround) {
      const v = f.speedKmh ?? 0;
      const kmh = `${num(Math.round(v))} km/h`;
      return v > RUNWAY_KMH ? t.flightsRunway(kmh) : v > TAXI_KMH ? t.flightsTaxiing(kmh) : t.flightsParked;
    }
    const p = this.where(x, Date.now());
    const h = p.alt == null || !model ? null : Math.max(0, p.alt - model.elevationAt(p.e, p.n));
    const trend = f.rateFpm == null || Math.abs(f.rateFpm) < 200 ? t.flightsLevel : f.rateFpm > 0 ? t.flightsClimbing : t.flightsDescending;
    const height = h == null ? '–' : `${num(Math.round(h / 10) * 10)} m`;
    return withSpeed ? t.flightsMotion(height, f.speedKmh == null ? '–' : `${num(Math.round(f.speedKmh))} km/h`, trend) : `${height} · ${trend}`;
  }

  /** "KLM66U · KLM": the call sign and its airline's name. */
  private nameOf(f: Flight): string {
    const airline = airlineOf(f.callsign);
    const name = airline ? this.airlines?.get(airline)?.name : undefined;
    return [f.callsign || f.reg || f.hex.toUpperCase(), name && name !== f.callsign ? name : ''].filter(Boolean).join(' · ');
  }

  /** The runway ends of the airports in the square, in local metres. */
  private endsHere(): RunwayEnd[] {
    const center = this.last?.center;
    const inside = this.airportsHere()?.inside.map((a) => a.airport.icao) ?? [];
    if (!center || !this.runways || !inside.length) return [];
    const key = `${center.lat}|${center.lon}|${inside.join(',')}`;
    if (this.ends?.key !== key) this.ends = { key, ends: runwayEnds(this.runways.filter((r) => inside.includes(r.icao)), center) };
    return this.ends.ends;
  }

  /** Work out the takeoff queues again (each answer): takeoffs since the last, then who waits where. */
  private queue(): void {
    const model = this.host.model();
    const ends = this.endsHere();
    const now = Date.now();
    // a plane lined up last time and in the air now took off from that end
    for (const [hex, info] of this.queueOf) {
      if (!info.lined || !this.tracked.get(hex) || this.tracked.get(hex)!.f.onGround) continue;
      const list = this.takeoffs.get(info.q.end.ident) ?? [];
      list.push(now);
      this.takeoffs.set(info.q.end.ident, list.slice(-8));
    }
    this.queueOf.clear();
    if (!ends.length || !model) {
      this.queues = [];
      return;
    }
    const here = this.airportsHere()?.inside[0]?.airport.icao ?? '';
    const size = model.sizeM;
    const planes: QueuePlane[] = [...this.tracked].map(([hex, x]) => {
      const p = this.where(x, now);
      const route = this.routeOf(x.f);
      const ground = model.elevationAt(Math.max(-size / 2, Math.min(size / 2, p.e)), Math.max(-size / 2, Math.min(size / 2, p.n)));
      return { hex, e: p.e, n: p.n, agl: p.alt == null ? 0 : Math.max(0, p.alt - ground), onGround: x.f.onGround, speedKmh: x.f.speedKmh ?? 0, heading: x.f.heading, rateFpm: x.f.rateFpm ?? 0, arriving: !!route && !!here && legAt(route, here) === 'arriving' };
    });
    const recent = new Set([...this.takeoffs].filter(([, times]) => now - times[times.length - 1] < RECENT_TAKEOFF_MS).map(([ident]) => ident));
    this.queues = takeoffQueues(ends, planes, recent);
    for (const q of this.queues) {
      q.lined.forEach((hex, i) => this.queueOf.set(hex, { q, position: i + 1, lined: true }));
      q.waiting.forEach((hex, i) => this.queueOf.set(hex, { q, position: q.lined.length + i + 1, lined: false }));
    }
  }

  /** The gap between takeoffs from an end (s): measured, or typical. */
  private gapOf(ident: string): { s: number; measured: boolean } {
    const g = takeoffGap(this.takeoffs.get(ident) ?? []);
    return g == null ? { s: TAKEOFF_GAP_S, measured: false } : { s: g, measured: true };
  }

  /** A plane's place in a takeoff queue in words, or ''. */
  private queueText(hex: string, short: boolean): string {
    const info = this.queueOf.get(hex);
    if (!info) return '';
    const rwy = info.q.end.ident;
    if (info.lined && info.position === 1) return short ? t.flightsQueueShort(1, rwy) : t.flightsQueueLined(rwy);
    const min = num(Math.max(1, Math.round(etaS(info.position, this.gapOf(rwy).s, info.q.finals) / 60)));
    return short ? `${t.flightsQueueShort(info.position, rwy)} · ~${min} min` : t.flightsQueuePos(info.position, rwy, min);
  }

  /** A queued plane's number on the model: ① ② … (the first is lined up). */
  private badge(hex: string): string {
    const pos = this.queueOf.get(hex)?.position;
    if (!pos) return '';
    return pos <= 20 ? `${String.fromCodePoint(0x2460 + pos - 1)} ` : `${pos}. `;
  }

  private pickedText(): { title: string; lines: string[] } | null {
    const x = this.tracked.get(this.picked);
    if (!x || !this.shown()) return null;
    const f = x.f;
    const title = [this.nameOf(f), f.reg && f.reg !== f.callsign ? f.reg : ''].filter(Boolean).join(' · ');
    const kind = f.desc ? `${typeName(f.desc)}${f.type ? ` (${f.type})` : ''}` : f.type;
    const route = this.routeOf(f);
    return { title, lines: [kind, route ? t.flightsRoute(route.map((c) => this.placeOf(c)).join(' → ')) : '', this.motionOf(x, true), this.queueText(this.picked, false)].filter(Boolean) };
  }

  /**
   * All planes tracked, for the list: arriving at the airport in the square (lowest first), then
   * leaving it, then the others in the air, then those on the ground (fastest first).
   */
  private board(): Array<{ hex: string; name: string; detail: string; rank: number }> {
    const model = this.host.model();
    const size = model?.sizeM ?? 0;
    const here = this.airportsHere()?.inside[0]?.airport.icao ?? '';
    const now = Date.now();
    const all = [...this.tracked].map(([hex, x]) => {
      const p = this.where(x, now);
      const route = this.routeOf(x.f);
      const leg = route && here ? legAt(route, here) : null;
      const over = overSquare(p.e, p.n, size);
      const agl = p.alt == null || !model ? 0 : p.alt - model.elevationAt(Math.max(-size / 2, Math.min(size / 2, p.e)), Math.max(-size / 2, Math.min(size / 2, p.n)));
      let where = '';
      if (route && leg === 'arriving') where = t.flightsFrom(this.placeOf(route[route.indexOf(here) - 1]));
      else if (route && (leg === 'departing' || leg === 'via')) where = t.flightsTo(this.placeOf(route[route.indexOf(here) + 1]));
      else if (route) where = `${this.placeOf(route[0])} → ${this.placeOf(route[route.length - 1])}`;
      // outside the square: how far and which way
      const away = over ? '' : t.towards(distance(Math.hypot(p.e, p.n)), t.compassPoints[compass(p.e, p.n)]);
      const alt = p.alt ?? 0;
      const rank = x.f.onGround ? 3e6 - (x.f.speedKmh ?? 0) : leg === 'arriving' ? alt : leg ? 1e6 + alt : 2e6 + alt;
      const listed = over || !!leg || x.f.onGround || agl < LIST_BELOW_M;
      const queued = this.queueText(hex, true);
      return { hex, name: this.nameOf(x.f), detail: [where, away, queued || this.motionOf(x, false)].filter(Boolean).join(' · '), rank, listed, d: Math.hypot(p.e, p.n) };
    });
    let rows = all.filter((r) => r.listed);
    // a quiet place: the nearest planes, whatever they do
    if (!rows.length) rows = [...all].sort((a, b) => a.d - b.d).slice(0, LIST_NEAREST);
    return rows.sort((a, b) => a.rank - b.rank).map(({ hex, name, detail, rank }) => ({ hex, name, detail, rank }));
  }

  /** Large airports nearby to offer when no plane is seen here, nearest first (not the one in the square): the list has no traffic figures, so it says "another", not "busier". */
  private busier(): AirportNear[] {
    const center = this.last?.center;
    if (!this.airports || !center || this.counts.air + this.counts.ground > 0) return [];
    const here = new Set(this.airportsHere()?.inside.map((a) => a.airport.icao) ?? []);
    return airportsNear(this.airports.filter((a) => a.large && !here.has(a.icao)), center, BUSIER_M, BUSIER_COUNT);
  }

  private syncPanel(): void {
    const s = this.status;
    let text = '';
    if (this.on) {
      if (s === 'loading') text = t.flightsLoading;
      else if (s === 'error') text = t.flightsFailed;
      else if (s === 'busy') text = t.flightsBusy;
    }
    $('flights-status').textContent = text;
    $('flights-status').hidden = !text;
    $('flights-retry').hidden = !(this.on && s === 'error');
    const summary = this.summary();
    $('flights-key').hidden = !summary;
    $('flights-summary').textContent = summary ? `${summary} ${t.flightsUpdated(this.clock.format(this.answered!.at))}` : '';
    const picked = this.pickedText();
    $('flights-picked').hidden = !picked;
    if (picked) {
      $('flights-picked-title').textContent = picked.title;
      $('flights-picked-text').textContent = picked.lines.join(' · ');
    }
    // the airports: the one in the square, or the nearest ones to go to
    const ports = this.on ? this.airportsHere() : null;
    const here = ports?.inside.map((a) => airportLabel(a.airport)).join(', ') ?? '';
    $('flights-airport').hidden = !here;
    $('flights-airport').textContent = here ? t.flightsAirportHere(here) : '';
    // no plane here: other airports to go to
    const busier = this.on && this.status === 'ready' && this.shown() ? this.busier() : [];
    $('flights-busier').hidden = !busier.length;
    $('flights-busier-list').replaceChildren(
      ...busier.flatMap((a, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'link-btn';
        b.dataset.airport = a.airport.icao;
        b.textContent = a.airport.iata ? `${shortName(a.airport)} (${a.airport.iata})` : shortName(a.airport);
        b.addEventListener('click', () => this.host.open({ lat: a.airport.lat, lon: a.airport.lon }, AREA_MAX, a.airport.name));
        return i ? [document.createTextNode(', '), b] : [b];
      }),
    );
    const near = ports?.near ?? [];
    $('flights-near').hidden = !(this.on && (near.length || (ports && !ports.inside.length) || this.airportsFailed));
    $('flights-near-title').textContent = this.airportsFailed ? t.flightsAirportsFailed : near.length ? t.flightsNoAirport : t.flightsNoAirportNear;
    $('flights-airports').replaceChildren(
      ...near.map((a) => {
        const li = document.createElement('li');
        const span = document.createElement('span');
        span.className = 'feed-text';
        const strong = document.createElement('strong');
        strong.textContent = airportLabel(a.airport);
        const small = document.createElement('small');
        small.textContent = [t.towards(distance(a.distanceM), t.compassPoints[compass(a.e, a.n)]), a.airport.city].filter(Boolean).join(' · ');
        span.append(strong, small);
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-small';
        b.textContent = t.flightsGo;
        b.dataset.airport = a.airport.icao;
        b.addEventListener('click', () => this.host.open({ lat: a.airport.lat, lon: a.airport.lon }, AREA_MAX, a.airport.name));
        li.append(span, b);
        return li;
      }),
    );
    this.renderBoard();
    this.renderQueues();
    $('flights-credit').textContent = this.on ? [credit(FLIGHTS_ATTRIBUTION), credit(AIRPORTS_ATTRIBUTION), credit(ROUTES_ATTRIBUTION)].join(' · ') : '';
  }

  /** The takeoff queues: per runway end in use, who is lined up, who waits, and landings in between. */
  private renderQueues(): void {
    const qs = this.on && this.shown() && this.status === 'ready' ? this.queues : [];
    $('flights-queue').hidden = !qs.length;
    $('flights-queue-list').replaceChildren(
      ...qs.map((q) => {
        const li = document.createElement('li');
        const strong = document.createElement('strong');
        strong.textContent = t.flightsRunwayName(q.end.ident);
        const small = document.createElement('small');
        const name = (hex: string) => {
          const x = this.tracked.get(hex);
          return `${this.badge(hex)}${x ? x.f.callsign || x.f.reg || hex.toUpperCase() : hex.toUpperCase()}`;
        };
        const gap = this.gapOf(q.end.ident);
        small.textContent = [
          q.lined.length ? t.flightsLinedUp(q.lined.map(name).join(', ')) : '',
          q.waiting.length ? t.flightsThen(q.waiting.map(name).join(', ')) : '',
          q.finals.length ? t.flightsLandingBetween(q.finals.length) : '',
          gap.measured ? t.flightsEvery(num(Math.round(gap.s / 6) / 10, 1)) : '',
        ]
          .filter(Boolean)
          .join(' · ');
        li.append(strong, small);
        return li;
      }),
    );
  }

  /** The list of planes: each row picks its plane. */
  private renderBoard(): void {
    const rows = this.on && this.shown() && this.status === 'ready' ? this.board() : [];
    $('flights-board').hidden = !rows.length;
    if (!rows.length) {
      $('flights-board-list').replaceChildren();
      return;
    }
    const here = this.airportsHere()?.inside[0]?.airport;
    $('flights-board-title').textContent = here ? t.flightsBoardAt(airportLabel(here)) : t.flightsBoard;
    const items = rows.slice(0, BOARD_ROWS).map((r) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'flight-row';
      b.dataset.hex = r.hex;
      b.setAttribute('aria-pressed', String(r.hex === this.picked));
      const strong = document.createElement('strong');
      strong.textContent = r.name;
      const small = document.createElement('small');
      small.textContent = r.detail;
      b.append(strong, small);
      b.addEventListener('click', () => this.pick(r.hex === this.picked ? '' : r.hex));
      li.append(b);
      return li;
    });
    if (rows.length > BOARD_ROWS) {
      const li = document.createElement('li');
      li.className = 'flight-more';
      li.textContent = t.flightsMoreRows(rows.length - BOARD_ROWS);
      items.push(li);
    }
    $('flights-board-list').replaceChildren(...items);
  }

  /** A sentence for the model's description, or null when the layer is off. */
  describe(): string | null {
    const s = this.summary();
    if (!s) return null;
    const here = this.airportsHere()?.inside.map((a) => airportLabel(a.airport)).join(', ');
    return here ? `${s} ${t.flightsAirportHere(here)}` : s;
  }

  /** The data's credit for images, or null. */
  credit(): string | null {
    return this.shown() ? credit(FLIGHTS_ATTRIBUTION) : null;
  }

  debugInfo(): unknown {
    const d = this.shown();
    const ports = this.airportsHere();
    return {
      on: this.on,
      status: this.status,
      shown: !!d,
      drawn: d?.overlay.count ?? 0,
      counts: this.counts,
      tracked: this.tracked.size,
      picked: this.picked || null,
      pickedText: this.pickedText(),
      board: this.on && this.status === 'ready' ? this.board().map(({ rank: _r, ...r }) => r) : [],
      ends: this.endsHere().map((e) => e.ident),
      queues: this.queues.map((q) => ({ end: q.end.ident, lined: q.lined, waiting: q.waiting, finals: q.finals.map((f) => f.hex), gap: this.gapOf(q.end.ident) })),
      busier: this.busier().map((a) => a.airport.icao),
      airportsLoaded: !!this.airports,
      inside: ports?.inside.map((a) => a.airport.icao) ?? null,
      near: ports?.near.map((a) => ({ icao: a.airport.icao, km: Math.round(a.distanceM / 100) / 10 })) ?? null,
      planes: d ? [...d.overlay.drawn].map(([hex, p]) => ({ hex, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) })) : [],
    };
  }
}
