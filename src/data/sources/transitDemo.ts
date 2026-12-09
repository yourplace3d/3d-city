/**
 * The timetable example we host (`public/timetables/`): central Berlin, cut from the timetable
 * of the Verkehrsverbund Berlin-Brandenburg by `tools/timetable/cut.mjs`. A whole city's file is
 * too big for one tap, so the example holds only what runs in a box around its centre, and the
 * panel says so where a square reaches beyond it. It holds days on which every operator and every
 * line that VBB's file has in those weeks has its trips; the U1 is not among them
 * (`public/timetables/README.txt` has the days, why, and how to remake it).
 */

import type { LngLat } from '../../geo/projection';

export const TRANSIT_DEMO = {
  /** Alexanderplatz, where S-Bahn, U-Bahn, trams, buses and regional trains meet */
  center: { lat: 52.5219, lon: 13.4132 },
  /** the square the example opens with (m) */
  size: 2000,
  /** how far the file reaches from the centre, to each side (m): the `--half` it was cut with */
  half: 3500,
  /**
   * Named after the month of its first day: a remade file gets a new name, because a browser that
   * has the old one keeps it under its name (the service worker serves what it has).
   */
  file: 'timetables/berlin-2027-01.zip',
  provider: 'VBB Verkehrsverbund Berlin-Brandenburg GmbH',
  licence: 'https://creativecommons.org/licenses/by/4.0/',
  /** what we changed, for the credit on a picture (in English like the rest of that line; the panel says it in the user's language) */
  change: 'cut down to central Berlin',
} as const;

/** How far a place is from the example's centre, to the east or west and to the north or south (m). */
function offset(center: LngLat): [number, number] {
  const e = (center.lon - TRANSIT_DEMO.center.lon) * 111_320 * Math.cos((TRANSIT_DEMO.center.lat * Math.PI) / 180);
  const n = (center.lat - TRANSIT_DEMO.center.lat) * 110_574;
  return [Math.abs(e), Math.abs(n)];
}

/** Whether a whole square (its centre, its side in m) lies in the area the example covers. */
export function inDemoArea(center: LngLat, sizeM: number): boolean {
  const [e, n] = offset(center);
  const reach = TRANSIT_DEMO.half - sizeM / 2;
  return e <= reach && n <= reach;
}

/**
 * Whether a square has any of the area the example covers. Beyond it the file still has the odd
 * train (each trip is kept to its next stop outside), which alone would give a wrong picture.
 */
export function touchesDemoArea(center: LngLat, sizeM: number): boolean {
  const [e, n] = offset(center);
  const reach = TRANSIT_DEMO.half + sizeM / 2;
  return e < reach && n < reach;
}
