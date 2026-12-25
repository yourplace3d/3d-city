/**
 * Matching: the takeoff queue, worked out from where the planes are. Nothing official: the tower's
 * sequence isn't open data, but its shape shows in the positions.
 *
 * - Each runway has two ends; a takeoff from "25R" starts at the 25R threshold and runs along its
 *   heading, and landings on 25R touch down there too.
 * - An end is in use for takeoffs when a plane is lined up at it, a plane is climbing out along it,
 *   or one took off from it lately; failing those, when planes wait at it and nothing lands on that
 *   runway. It's in use for landings when planes descend towards it on its line (on "final").
 * - The queue of an end in use for takeoffs: the planes lined up on it, then those on the ground,
 *   slow, off the runways and near its start, nearest first. Planes on final for the same end land
 *   in between (a runway used both ways).
 */

import { makeProjector, type LngLat } from '../../geo/projection';
import type { Runway } from '../sources/runways';

export interface RunwayEnd {
  /** the end's name ("25R") and its runway's ("7L/25R") */
  ident: string;
  runway: string;
  /** the threshold, metres E and N of the centre */
  e: number;
  n: number;
  /** unit vector of the takeoff direction */
  ue: number;
  un: number;
  /** degrees from north */
  heading: number;
  lengthM: number;
  widthM: number;
}

/** Both ends of each runway, in local metres. */
export function runwayEnds(runways: Runway[], center: LngLat): RunwayEnd[] {
  const p = makeProjector(center);
  const out: RunwayEnd[] = [];
  for (const r of runways) {
    const [le, ln] = p.toLocal(r.leLon, r.leLat);
    const [he, hn] = p.toLocal(r.heLon, r.heLat);
    const len = Math.hypot(he - le, hn - ln);
    if (len < 300) continue;
    const ue = (he - le) / len;
    const un = (hn - ln) / len;
    const name = `${r.le}/${r.he}`;
    const deg = (x: number, y: number) => ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
    out.push({ ident: r.le, runway: name, e: le, n: ln, ue, un, heading: deg(ue, un), lengthM: len, widthM: r.widthM });
    out.push({ ident: r.he, runway: name, e: he, n: hn, ue: -ue, un: -un, heading: deg(-ue, -un), lengthM: len, widthM: r.widthM });
  }
  return out;
}

export interface QueuePlane {
  hex: string;
  e: number;
  n: number;
  /** height over the ground (m); 0 on the ground */
  agl: number;
  onGround: boolean;
  speedKmh: number;
  /** degrees from north */
  heading: number;
  /** ft a minute, or 0 */
  rateFpm: number;
  /** its route on record says it lands here */
  arriving: boolean;
}

export interface EndQueue {
  end: RunwayEnd;
  /** planes lined up at its start (hex), then those waiting, nearest first */
  lined: string[];
  waiting: string[];
  /** planes on final for this end, soonest first, with seconds to the threshold */
  finals: Array<{ hex: string; etaS: number }>;
}

/** How far from a plane's heading to a runway's still counts as along it (degrees). */
const ALIGNED_DEG = 25;
/** Waiting planes are this close to the start (m)… */
const WAIT_M = 1200;
/** … and slower than this (km/h). */
const WAIT_KMH = 50;
/** A lined-up plane is this near the start (m), and slower than this (km/h). */
const LINED_M = 700;
const LINED_KMH = 90;
/** Planes on final are looked for this far out (m), and below this (m over the ground). */
const FINAL_M = 16_000;
const LOW_M = 1500;

const turn = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

/** Where a point is from an end: metres along the takeoff direction (negative: before the start) and across. */
function frame(end: RunwayEnd, e: number, n: number): { along: number; across: number } {
  const de = e - end.e;
  const dn = n - end.n;
  return { along: de * end.ue + dn * end.un, across: Math.abs(de * end.un - dn * end.ue) };
}

function onRunway(end: RunwayEnd, e: number, n: number): boolean {
  const { along, across } = frame(end, e, n);
  return across <= end.widthM / 2 + 15 && along >= -60 && along <= end.lengthM + 60;
}

/**
 * The queues of the ends in use for takeoffs. `recentTakeoffs` names the ends planes took off from
 * in the last minutes (they count as in use).
 */
export function takeoffQueues(ends: RunwayEnd[], planes: QueuePlane[], recentTakeoffs: ReadonlySet<string> = new Set()): EndQueue[] {
  const lined = new Map<string, Array<{ hex: string; along: number }>>();
  const finals = new Map<string, Array<{ hex: string; etaS: number }>>();
  const departing = new Set<string>(recentTakeoffs);
  for (const p of planes) {
    // parallel runways lie a few hundred metres apart: a plane in the air counts for the one end it
    // is best lined up with
    let climb: { end: RunwayEnd; across: number } | null = null;
    let final: { end: RunwayEnd; across: number; along: number } | null = null;
    for (const end of ends) {
      const { along, across } = frame(end, p.e, p.n);
      const aligned = turn(p.heading, end.heading) <= ALIGNED_DEG;
      if (!aligned) continue;
      if (p.onGround) {
        if (onRunway(end, p.e, p.n) && along <= LINED_M && p.speedKmh < LINED_KMH) {
          const list = lined.get(end.ident) ?? [];
          list.push({ hex: p.hex, along });
          lined.set(end.ident, list);
          departing.add(end.ident);
        }
      } else if (p.agl < LOW_M) {
        // climbing out along it, past its start
        if (p.rateFpm > 300 && along > 0 && along < end.lengthM + 10_000 && across < 600 && (!climb || across < climb.across)) climb = { end, across };
        // descending towards it on its line: on final
        if (along < 0 && -along < FINAL_M && across < 300 + 0.08 * -along && (p.rateFpm < -100 || p.agl < 400) && (!final || across < final.across)) final = { end, across, along };
      }
    }
    if (climb) departing.add(climb.end.ident);
    if (final) {
      const list = finals.get(final.end.ident) ?? [];
      list.push({ hex: p.hex, etaS: -final.along / Math.max(30, p.speedKmh / 3.6) });
      finals.set(final.end.ident, list);
    }
  }
  // planes waiting: on the ground, slow, off every runway, near a start
  const offRunway = planes.filter((p) => p.onGround && p.speedKmh < WAIT_KMH && !p.arriving && !ends.some((end) => onRunway(end, p.e, p.n)));
  const near = (end: RunwayEnd, p: QueuePlane) => {
    const { along } = frame(end, p.e, p.n);
    return Math.hypot(p.e - end.e, p.n - end.n) <= WAIT_M && along <= 400;
  };
  // no other sign of takeoffs: an end where two or more wait (that have no start nearer), on a
  // runway nothing lands on
  const nearest = (p: QueuePlane) => ends.reduce((a, b) => (Math.hypot(p.e - a.e, p.n - a.n) <= Math.hypot(p.e - b.e, p.n - b.n) ? a : b));
  for (const end of ends) {
    if (departing.has(end.ident)) continue;
    const landing = ends.some((o) => o.runway === end.runway && finals.has(o.ident));
    if (!landing && offRunway.filter((p) => near(end, p) && nearest(p) === end).length >= 2) departing.add(end.ident);
  }
  const lineUp = new Set([...lined.values()].flat().map((x) => x.hex));
  const waiting = new Map<string, Array<{ hex: string; d: number }>>();
  for (const p of offRunway) {
    if (lineUp.has(p.hex)) continue;
    let best: RunwayEnd | null = null;
    let bestD = Infinity;
    for (const end of ends) {
      if (!departing.has(end.ident) || !near(end, p)) continue;
      const d = Math.hypot(p.e - end.e, p.n - end.n);
      if (d < bestD) {
        bestD = d;
        best = end;
      }
    }
    if (!best) continue;
    const list = waiting.get(best.ident) ?? [];
    list.push({ hex: p.hex, d: bestD });
    waiting.set(best.ident, list);
  }
  return ends
    .filter((end) => departing.has(end.ident))
    .map((end) => ({
      end,
      lined: (lined.get(end.ident) ?? []).sort((a, b) => a.along - b.along).map((x) => x.hex),
      waiting: (waiting.get(end.ident) ?? []).sort((a, b) => a.d - b.d).map((x) => x.hex),
      finals: (finals.get(end.ident) ?? []).sort((a, b) => a.etaS - b.etaS),
    }))
    .filter((q) => q.lined.length || q.waiting.length);
}

/**
 * Seconds until a plane in a queue takes off: one takeoff every `gapS` (measured at that end, or a
 * typical two minutes), and each plane on final that lands before it takes a slot too.
 * `position` counts from 1: the first plane lined up.
 */
export function etaS(position: number, gapS: number, finals: Array<{ etaS: number }>, landingS = 70): number {
  let t = (position - 0.5) * gapS;
  // landings before then push it back, which can bring more landings before it
  for (let pass = 0; pass < 3; pass++) {
    const before = finals.filter((f) => f.etaS < t).length;
    t = (position - 0.5) * gapS + before * landingS;
  }
  return t;
}

/** The time between the last takeoffs from an end (s), or null with fewer than three. */
export function takeoffGap(times: number[]): number | null {
  if (times.length < 3) return null;
  const gaps = times.slice(1).map((t, i) => (t - times[i]) / 1000).filter((g) => g > 20 && g < 900).sort((a, b) => a - b);
  if (!gaps.length) return null;
  return Math.max(50, Math.min(300, gaps[gaps.length >> 1]));
}
