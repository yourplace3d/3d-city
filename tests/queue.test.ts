import { describe, expect, it } from 'vitest';
import { makeProjector } from '../src/geo/projection';
import { etaS, runwayEnds, takeoffGap, takeoffQueues, type QueuePlane } from '../src/data/match/queue';
import type { Runway } from '../src/data/sources/runways';

const center = { lat: 33.94, lon: -118.4 };
const p = makeProjector(center);
/** a runway from (e0, n0) to (e1, n1) in local metres, named like LAX's */
const runway = (le: string, he: string, e0: number, n0: number, e1: number, n1: number): Runway => {
  const a = p.toLngLat(e0, n0);
  const b = p.toLngLat(e1, n1);
  return { icao: 'KLAX', le, he, leLat: a.lat, leLon: a.lon, heLat: b.lat, heLon: b.lon, widthM: 46 };
};
// two parallel runways 230 m apart, east–west, 3,000 m long: takeoffs to the west start at the east ends
const runways = [runway('7L', '25R', -1500, 0, 1500, 0), runway('7R', '25L', -1500, -230, 1500, -230)];
const plane = (hex: string, e: number, n: number, extra: Partial<QueuePlane> = {}): QueuePlane => ({ hex, e, n, agl: 0, onGround: true, speedKmh: 0, heading: 262, rateFpm: 0, arriving: false, ...extra });

describe('the takeoff queue', () => {
  const ends = runwayEnds(runways, center);

  it('knows both ends of each runway, where takeoffs start and which way they go', () => {
    const r25 = ends.find((e) => e.ident === '25R')!;
    expect(r25.runway).toBe('7L/25R');
    expect(r25.e).toBeCloseTo(1500, -1);
    expect(r25.heading).toBeCloseTo(270, 0);
    expect(r25.lengthM).toBeCloseTo(3000, -1);
  });

  it('puts the plane lined up first, then those waiting near the start, nearest first', () => {
    const q = takeoffQueues(ends, [
      plane('lined', 1450, 0, { heading: 270 }),
      plane('third', 1750, 160, { heading: 180 }),
      plane('second', 1560, 70, { heading: 200, speedKmh: 5 }),
      // taxiing fast past, parked far away, and a plane that just landed (its route says so)
      plane('taxiing', 1600, 90, { speedKmh: 60 }),
      plane('parked', -200, 600),
      plane('landed', 1520, 60, { arriving: true }),
    ]);
    expect(q.map((x) => x.end.ident)).toEqual(['25R']);
    expect(q[0].lined).toEqual(['lined']);
    expect(q[0].waiting).toEqual(['second', 'third']);
  });

  it('counts a plane on final for the same end as landing in between, for the one parallel runway it lines up with', () => {
    const q = takeoffQueues(ends, [
      plane('lined', 1450, 0, { heading: 270 }),
      // 4 km out on the 25R line, descending at 260 km/h
      plane('final', 5500, 20, { onGround: false, agl: 250, heading: 269, rateFpm: -700, speedKmh: 260 }),
    ]);
    const r25 = q.find((x) => x.end.ident === '25R')!;
    expect(r25.finals.map((f) => f.hex)).toEqual(['final']);
    expect(r25.finals[0].etaS).toBeCloseTo(4000 / (260 / 3.6), 0);
    expect(q.find((x) => x.end.ident === '25L')).toBeUndefined();
  });

  it('knows an end is in use from a plane climbing out along it, and else from two planes waiting at it', () => {
    const climbing = plane('climbing', -2500, -230, { onGround: false, agl: 400, heading: 268, rateFpm: 2000, speedKmh: 300 });
    const q = takeoffQueues(ends, [climbing, plane('waiting', 1600, -330)]);
    expect(q.map((x) => [x.end.ident, x.waiting])).toEqual([['25L', ['waiting']]]);
    // nothing but two waiting at the east end of 7L/25R
    const quiet = takeoffQueues(ends, [plane('a', 1550, 80), plane('b', 1650, 120)]);
    expect(quiet.map((x) => x.end.ident)).toEqual(['25R']);
    // one alone is no queue
    expect(takeoffQueues(ends, [plane('a', 1550, 80)])).toEqual([]);
    // two waiting between two starts: only the start nearest each counts them
    expect(takeoffQueues(ends, [plane('a', 1550, 80), plane('b', 1560, -330)])).toEqual([]);
  });

  it('estimates the time to takeoff from the gap between takeoffs, landings taking slots', () => {
    expect(etaS(1, 120, [])).toBe(60);
    expect(etaS(3, 120, [])).toBe(300);
    // a landing due in 100 s comes before the third plane
    expect(etaS(3, 120, [{ etaS: 100 }])).toBe(370);
    expect(takeoffGap([0, 100_000])).toBeNull();
    expect(takeoffGap([0, 100_000, 190_000, 330_000])).toBe(100);
    expect(takeoffGap([0, 10_000, 20_000])).toBeNull();
  });
});
