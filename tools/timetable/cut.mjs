#!/usr/bin/env node
// Cuts a city's GTFS timetable down to one area, for the example the app hosts in
// public/timetables/ (a whole city's file is too big for one tap on a phone).
//
//   node tools/timetable/cut.mjs <feed.zip> <out.zip> --lat 52.5219 --lon 13.4132 --half 3500
//                                [--from 2026-12-14] [--until 2027-03-24]
//
// What stays:
//   - only the files and columns the app reads (src/data/sources/gtfs.ts);
//   - only the trips the app would show somewhere in the area (a box, `--half` metres from the
//     centre to each side): those whose line runs through it, that stop in it, or that run
//     straight through it between two stops;
//   - of each trip, the part from the stop before the area to the stop after it, so vehicles
//     come in and go out at the edge as the timetable has them;
//   - of each line's shape, the stretch those stops lie on, rounded to 6 decimals;
//   - every day the timetable covers, or those from `--from` to `--until`;
//   - with `--from`: the trips of the evening before that run on past midnight, as trips of the
//     first day from their first stop after midnight (a timetable counts 1:10 at night as 25:10
//     of the day before, so without them the first day would have an empty night). Don't start
//     on the day a timetable year begins: files have that morning's trips twice (the tool says so).
//     Trips run by headway (frequencies.txt) are not carried over; the tool says how many that are.
// A feed of many operators seldom has all of them for all of its days: one operator's trips may
// start later or stop months before the others', and so may one line's (a line that is being
// rebuilt can have no trips at all for some weeks: lost in its operator's total, so each line is
// looked at too). The tool prints the trips of each operator week by week, the lines with days on
// which they have few or no trips, and the days for which every operator's and line's are whole;
// run it once without the two dates, then again with the days it names, so the example never
// shows a city with a network or a line missing. The first and the last week count most: the app
// shows them for every day before and after the days kept (the tool says when one of their days
// is a thin one, a public holiday for one).
// Ids are numbered afresh (they are long in operators' files and make up much of the size).
// The aim: for any square inside the area, the app shows from the result what it shows from the
// whole file. The rules here are the app's own (cutGtfs in src/data/sources/gtfs.ts, makePattern
// and projectStops in src/data/match/transit.ts); if those change, change them here too.
// It prints what it kept and the days the result covers: put those in public/timetables/README.txt.
//
// Plain Node, no packages: the feed is read as a stream, one file at a time.

import { closeSync, createReadStream, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { crc32, createInflateRaw, deflateRawSync } from 'node:zlib';

// ------------------------------------------------------------------ arguments

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = Number(args[i + 1]);
  args.splice(i, 2);
  return v;
};
/** A day given as 2027-03-24 or 20270324, as days since 1970 (NaN when not given or not a day). */
const dayFlag = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return NaN;
  const [v] = args.splice(i, 2).slice(1);
  const d = dayNo(String(v ?? '').replaceAll('-', ''));
  if (!Number.isFinite(d)) {
    console.error(`--${name} needs a day, like 2027-03-24.`);
    process.exit(1);
  }
  return d;
};
/** "YYYYMMDD" as days since 1970, and back; and the weekday (0 Monday) of such a day. */
function dayNo(s) {
  return /^\d{8}$/.test(s) ? Date.UTC(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8))) / 86_400_000 : NaN;
}
const dayText = (n) => new Date(n * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
const weekdayOf = (n) => (new Date(n * 86_400_000).getUTCDay() + 6) % 7;
/** The app's kinds of line (modeOf in src/data/sources/gtfs.ts): there a line is its kind and its name, whatever its route type. */
function modeOf(type, name = '') {
  if (type === 0 || type === 5 || (type >= 900 && type < 1000)) return 'tram';
  if (type === 1 || (type >= 400 && type <= 404)) return 'subway';
  if (type === 109) return 'suburban';
  if (type === 2 || (type >= 100 && type < 200) || type === 12 || type === 405) return /^S ?\d/.test(name.trim()) ? 'suburban' : 'rail';
  if (type === 3 || type === 11 || (type >= 200 && type < 300) || (type >= 700 && type < 900)) return 'bus';
  if (type === 4 || (type >= 1000 && type < 1100) || (type >= 1200 && type < 1300)) return 'ferry';
  return 'other';
}

const LAT = flag('lat', NaN);
const LON = flag('lon', NaN);
const HALF = flag('half', 3500);
const FROM = dayFlag('from');
const UNTIL = dayFlag('until');
const [IN, OUT] = args;
if (!IN || !OUT || !Number.isFinite(LAT) || !Number.isFinite(LON) || !(HALF > 0)) {
  console.error('Usage: node tools/timetable/cut.mjs <feed.zip> <out.zip> --lat <centre> --lon <centre> [--half <metres, 3500>] [--from <day>] [--until <day>]');
  process.exit(1);
}

/** The app reads a square with this much around it (CUT_MARGIN_M in src/data/sources/gtfs.ts): so does the area kept. */
const MARGIN_M = 100;
const DAY_S = 86_400;
const KEEP = HALF + MARGIN_M;
/** An operator's trips are whole on a day that has this share of its busiest day of that weekday. */
const WHOLE_SHARE = 0.85;
/** A line's trips are thin on a day that has under this share of what it usually has on that day of the week ... */
const LINE_THIN_SHARE = 0.5;
/** ... on the days of the week on which it usually has at least this many (the odd trip of a school bus or a night line comes and goes). */
const LINE_MIN_TRIPS = 20;
/**
 * A line thin on a week's worth of its days in a row is in a gap: seven for one that runs every day, five for one of
 * Monday to Friday, and never fewer than this many (a bus that stands in for a train every other weekend is not gone
 * in between, and one Saturday without a Saturday line is a public holiday). So is one thin on its first days, or on
 * its last, however few.
 */
const LINE_GAP_MIN = 5;
/** The shape kept reaches this far (m) before the first stop kept and past the last; the others are tried where the first moves a stop. */
const SHAPE_PADS_M = [30, 0, 100, 300];
/** As in src/data/match/transit.ts: how stops are matched to a line. */
const ON_LINE_M = 60;
const LOOK_AHEAD_M = 300;

// ------------------------------------------------------------------ reading the ZIP

const fd = openSync(IN, 'r');
const fileSize = statSync(IN).size;

function readAt(pos, length) {
  const b = Buffer.alloc(length);
  readSync(fd, b, 0, length, pos);
  return b;
}

/** The files in the ZIP by name (lower case, without folder). */
function listZip() {
  const tailLen = Math.min(fileSize, 65557);
  const tail = readAt(fileSize - tailLen, tailLen);
  const p = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (p < 0) throw new Error('Not a ZIP file.');
  const count = tail.readUInt16LE(p + 10);
  const dirSize = tail.readUInt32LE(p + 12);
  const dirAt = tail.readUInt32LE(p + 16);
  if (count === 0xffff || dirAt === 0xffffffff) throw new Error('This ZIP is in the ZIP64 format, which this tool does not read.');
  const dir = readAt(dirAt, dirSize);
  const items = new Map();
  let q = 0;
  for (let i = 0; i < count; i++) {
    if (dir.readUInt32LE(q) !== 0x02014b50) throw new Error('The ZIP file’s list of contents is damaged.');
    const nameLen = dir.readUInt16LE(q + 28);
    const name = dir.toString('utf8', q + 46, q + 46 + nameLen);
    items.set(name.split('/').pop().toLowerCase(), {
      method: dir.readUInt16LE(q + 10),
      packed: dir.readUInt32LE(q + 20),
      size: dir.readUInt32LE(q + 24),
      local: dir.readUInt32LE(q + 42),
    });
    q += 46 + nameLen + dir.readUInt16LE(q + 30) + dir.readUInt16LE(q + 32);
  }
  return items;
}

const items = listZip();

/** A file's lines, unpacked as they are read. */
async function* linesOf(item) {
  if (!item.packed) return;
  if (item.packed === 0xffffffff) throw new Error('This ZIP is in the ZIP64 format, which this tool does not read.');
  const head = readAt(item.local, 30);
  const start = item.local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  let stream = createReadStream(IN, { start, end: start + item.packed - 1 });
  if (item.method === 8) stream = stream.pipe(createInflateRaw());
  else if (item.method !== 0) throw new Error('A file in the ZIP is packed in a way this tool does not read.');
  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) yield line;
}

/** One line of CSV as its fields (quotes and doubled quotes understood; no line breaks inside a field). */
function splitCsv(line) {
  if (!line.includes('"')) return line.split(',');
  const out = [];
  const n = line.length;
  let i = 0;
  while (i <= n) {
    if (line[i] === '"') {
      let s = '';
      i++;
      while (i < n) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            s += '"';
            i += 2;
          } else {
            i++;
            break;
          }
        } else s += line[i++];
      }
      out.push(s);
      while (i < n && line[i] !== ',') i++;
      i++;
    } else {
      const j = line.indexOf(',', i);
      if (j < 0) {
        out.push(line.slice(i));
        break;
      }
      out.push(line.slice(i, j));
      i = j + 1;
    }
  }
  return out;
}

/** Reads a table: `onRow` gets the named columns ('' where the file has none). False when the file is missing. */
async function table(name, cols, onRow) {
  const item = items.get(name);
  if (!item) return false;
  let idx = null;
  const row = new Array(cols.length);
  for await (const raw of linesOf(item)) {
    if (!idx) {
      const head = splitCsv(raw.replace(/^﻿/, '')).map((s) => s.trim());
      idx = cols.map((c) => head.indexOf(c));
      continue;
    }
    if (!raw) continue;
    const f = splitCsv(raw);
    for (let k = 0; k < idx.length; k++) row[k] = idx[k] < 0 ? '' : (f[idx[k]] ?? '');
    onRow(row);
  }
  return true;
}

// ------------------------------------------------------------------ small helpers

const M_LAT = 110_574;
const M_LON = 111_320 * Math.cos((LAT * Math.PI) / 180);
const east = (lon) => (lon - LON) * M_LON;
const north = (lat) => (lat - LAT) * M_LAT;
const inBox = (e, n) => Math.abs(e) <= KEEP && Math.abs(n) <= KEEP;

/** Does the straight line from a to b cross the box? (Neither end is in it.) */
function crossesBox(ax, ay, bx, by) {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  for (const [p, q] of [
    [-dx, ax + KEEP],
    [dx, KEEP - ax],
    [-dy, ay + KEEP],
    [dy, KEEP - ay],
  ]) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return true;
}

/** "HH:MM:SS" → seconds, -1 when empty or bad. */
function seconds(s) {
  const m = /^\s*(\d+):(\d\d)(?::(\d\d))?\s*$/.exec(s);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0) : -1;
}
const two = (v) => String(v).padStart(2, '0');
const clock = (s) => (s < 0 ? '' : `${two(Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`);

const csvField = (v) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
const csvLine = (fields) => fields.map((v) => csvField(String(v))).join(',');

/** Short ids, numbered as they are first asked for. */
function numbering() {
  const ids = new Map();
  return {
    of(key) {
      let v = ids.get(key);
      if (v == null) ids.set(key, (v = (ids.size + 1).toString(36)));
      return v;
    },
    get size() {
      return ids.size;
    },
  };
}

/** The closest point on a line to each stop, in order along it (m from its start): as the app does it. */
function projectStops(pts, cum, stops) {
  const nSeg = pts.length / 2 - 1;
  const nStop = stops.length / 2;
  const out = new Float64Array(nStop);
  let seg = 0;
  let floor = 0;
  for (let s = 0; s < nStop; s++) {
    const px = stops[s * 2];
    const py = stops[s * 2 + 1];
    let best = Infinity;
    let bestD = floor;
    let bestSeg = seg;
    let inRun = false;
    let limit = Infinity;
    for (let i = seg; i < nSeg; i++) {
      if (cum[i] > limit) break;
      const ax = pts[i * 2];
      const ay = pts[i * 2 + 1];
      const dx = pts[i * 2 + 2] - ax;
      const dy = pts[i * 2 + 3] - ay;
      const len2 = dx * dx + dy * dy;
      let u = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
      u = Math.max(0, Math.min(1, u));
      const d = Math.hypot(ax + u * dx - px, ay + u * dy - py);
      const along = cum[i] + u * (cum[i + 1] - cum[i]);
      if (along < floor) continue;
      const better = limit === Infinity ? d < best : d < best * 0.5;
      if (better) {
        best = d;
        bestD = along;
        bestSeg = i;
      }
      if (d <= ON_LINE_M) inRun = true;
      else if (inRun && limit === Infinity) limit = bestD + LOOK_AHEAD_M;
    }
    out[s] = bestD;
    floor = bestD;
    seg = bestSeg;
  }
  return out;
}

/** Where a line is in the box: from the first distance along it to the last, or null. As the app does it. */
function spanInside(pts, cum) {
  let lo = Infinity;
  let hi = -Infinity;
  const n = pts.length / 2;
  for (let i = 0; i + 1 < n; i++) {
    const ax = pts[i * 2];
    const ay = pts[i * 2 + 1];
    const dx = pts[i * 2 + 2] - ax;
    const dy = pts[i * 2 + 3] - ay;
    let t0 = 0;
    let t1 = 1;
    let out = false;
    const p = [-dx, dx, -dy, dy];
    const q = [ax + KEEP, KEEP - ax, ay + KEEP, KEEP - ay];
    for (let k = 0; k < 4 && !out; k++) {
      if (p[k] === 0) {
        if (q[k] < 0) out = true;
        continue;
      }
      const r = q[k] / p[k];
      if (p[k] < 0) {
        if (r > t1) out = true;
        else if (r > t0) t0 = r;
      } else if (r < t0) out = true;
      else if (r < t1) t1 = r;
    }
    if (out || t0 > t1) continue;
    const len = cum[i + 1] - cum[i];
    lo = Math.min(lo, cum[i] + t0 * len);
    hi = Math.max(hi, cum[i] + t1 * len);
  }
  return lo <= hi ? [lo, hi] : null;
}

// ------------------------------------------------------------------ the feed

const need = ['stops.txt', 'routes.txt', 'trips.txt', 'stop_times.txt'];
if (need.some((n) => !items.has(n)) || (!items.has('calendar.txt') && !items.has('calendar_dates.txt'))) {
  console.error('This is not a GTFS timetable: it needs stops, routes, trips, stop times and a calendar.');
  process.exit(1);
}
const say = (s) => process.stderr.write(`${s}\n`);

// stops
const stopIndex = new Map();
const stop = { id: [], name: [], lat: [], lon: [], e: [], n: [] };
await table('stops.txt', ['stop_id', 'stop_name', 'stop_lat', 'stop_lon'], ([id, name, lat, lon]) => {
  const la = Number(lat);
  const lo = Number(lon);
  if (!lat.trim() || !lon.trim() || !Number.isFinite(la) || !Number.isFinite(lo)) return;
  stopIndex.set(id, stop.id.length);
  stop.id.push(id);
  stop.name.push(name.trim());
  stop.lat.push(la);
  stop.lon.push(lo);
  stop.e.push(east(lo));
  stop.n.push(north(la));
});
say(`stops: ${stop.id.length}`);

// the days each service runs, from --from to --until
const WEEK = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const services = new Map();
const serviceOf = (id) => {
  let v = services.get(id);
  if (!v) services.set(id, (v = { week: null, start: 0, end: -1, add: [], remove: [], on: null, alive: false }));
  return v;
};
await table('calendar.txt', ['service_id', ...WEEK, 'start_date', 'end_date'], (r) => {
  const start = dayNo(r[8].trim());
  const end = dayNo(r[9].trim());
  if (!Number.isFinite(start) || !Number.isFinite(end)) return;
  Object.assign(serviceOf(r[0]), { week: r.slice(1, 8).map((v) => v.trim() === '1'), start, end });
});
await table('calendar_dates.txt', ['service_id', 'date', 'exception_type'], (r) => {
  const d = dayNo(r[1].trim());
  const kind = r[2].trim();
  if (!Number.isFinite(d) || (kind !== '1' && kind !== '2')) return;
  serviceOf(r[0])[kind === '1' ? 'add' : 'remove'].push(d);
});
/** The first and last day kept. */
let DAY0 = Infinity;
let DAY1 = -Infinity;
for (const v of services.values()) {
  if (v.week?.some(Boolean) && v.start <= v.end) {
    DAY0 = Math.min(DAY0, v.start);
    DAY1 = Math.max(DAY1, v.end);
  }
  for (const d of v.add) {
    DAY0 = Math.min(DAY0, d);
    DAY1 = Math.max(DAY1, d);
  }
}
if (Number.isFinite(FROM)) DAY0 = Math.max(DAY0, FROM);
if (Number.isFinite(UNTIL)) DAY1 = Math.min(DAY1, UNTIL);
if (!(DAY0 <= DAY1)) {
  console.error('The timetable has no day between --from and --until.');
  process.exit(1);
}
const N_DAYS = DAY1 - DAY0 + 1;
if (N_DAYS > 1100) {
  console.error('The timetable covers more than three years: give --from and --until.');
  process.exit(1);
}
for (const v of services.values()) {
  v.on = new Uint8Array(N_DAYS);
  if (v.week) for (let d = Math.max(v.start, DAY0); d <= Math.min(v.end, DAY1); d++) if (v.week[weekdayOf(d)]) v.on[d - DAY0] = 1;
  for (const d of v.remove) if (d >= DAY0 && d <= DAY1) v.on[d - DAY0] = 0;
  for (const d of v.add) if (d >= DAY0 && d <= DAY1) v.on[d - DAY0] = 1;
  v.alive = v.on.includes(1);
  // the evening before the first day kept: its trips that run on past midnight are that day's night
  const eve = DAY0 - 1;
  v.eve = v.add.includes(eve) || (!!v.week && eve >= v.start && eve <= v.end && v.week[weekdayOf(eve)] && !v.remove.includes(eve));
}
/**
 * Trips given by a headway (frequencies.txt), and when each starts for the last time (s, -1 when not known).
 * They are not carried over from the evening before: their times are not theirs alone. The tool says how many that leaves out.
 */
const byHeadway = new Map();
await table('frequencies.txt', ['trip_id', 'start_time', 'end_time', 'headway_secs'], (r) => {
  const start = seconds(r[1]);
  const end = seconds(r[2]);
  const every = Number(r[3]);
  const last = start >= 0 && end > start && every > 0 ? start + every * Math.floor((end - 1 - start) / every) : -1;
  byHeadway.set(r[0], Math.max(byHeadway.get(r[0]) ?? -1, last));
});

// lines and trips (those that run on a day kept)
const routes = new Map();
await table('routes.txt', ['route_id', 'agency_id', 'route_short_name', 'route_long_name', 'route_type', 'route_color'], (r) => {
  routes.set(r[0], { agency: r[1], short: r[2].trim(), long: r[3].trim(), type: r[4].trim(), colour: r[5].trim() });
});
const trips = new Map();
let tripsInFeed = 0;
await table('trips.txt', ['trip_id', 'route_id', 'service_id', 'shape_id', 'trip_headsign'], ([id, route, service, shape, headsign]) => {
  tripsInFeed++;
  const v = services.get(service);
  if (routes.has(route) && (v?.alive || v?.eve)) trips.set(id, { route, service, shape, headsign: headsign.trim() });
});
/** The service of the trips carried over from the evening before: the first day only. */
let EVE = 'eve';
while (services.has(EVE)) EVE += '-';
services.set(EVE, { week: null, start: 0, end: -1, add: [DAY0], remove: [], on: Uint8Array.of(1, ...new Array(N_DAYS - 1).fill(0)), alive: true, eve: false });
say(`lines: ${routes.size}, trips: ${tripsInFeed}, on the days kept (${dayText(DAY0)} to ${dayText(DAY1)}): ${trips.size}`);

// shapes: those that run through the area, whole (each trip's stretch is cut from its shape below)
const round6 = (v) => String(Math.round(v * 1e6) / 1e6);
const usedShapes = new Set([...trips.values()].map((t) => t.shape).filter(Boolean));
/** Each shape kept, in order: lat/lon as read, local metres, the distance along it, and where it is in the area. */
const shapes = new Map();
{
  const done = new Set();
  let cur = '';
  let buf = [];
  const finishShape = () => {
    const b = buf;
    buf = [];
    if (!usedShapes.has(cur)) return;
    if (done.has(cur)) throw new Error(`The points of shape ${cur} are not kept together in this file; this tool reads them in one pass.`);
    done.add(cur);
    if (b.length < 2) return;
    b.sort((p, q) => p[0] - q[0]);
    const pts = new Float64Array(b.length * 2);
    const cum = new Float64Array(b.length);
    for (let i = 0; i < b.length; i++) {
      pts[i * 2] = east(b[i][2]);
      pts[i * 2 + 1] = north(b[i][1]);
      if (i) cum[i] = cum[i - 1] + Math.hypot(pts[i * 2] - pts[i * 2 - 2], pts[i * 2 + 1] - pts[i * 2 - 1]);
    }
    const span = spanInside(pts, cum);
    if (span) shapes.set(cur, { ll: b, pts, cum, span });
  };
  await table('shapes.txt', ['shape_id', 'shape_pt_lat', 'shape_pt_lon', 'shape_pt_sequence'], ([id, lat, lon, seq]) => {
    if (id !== cur) {
      finishShape();
      cur = id;
    }
    if (!usedShapes.has(id)) return;
    const la = Number(lat);
    const lo = Number(lon);
    if (!lat.trim() || !Number.isFinite(la) || !Number.isFinite(lo)) return;
    buf.push([Number(seq), la, lo]);
  });
  finishShape();
}
say(`shapes: ${usedShapes.size}, through the area: ${shapes.size}`);

/** A trip's stops as local metres, x, y pairs. */
function stopsXY(list) {
  const xy = new Float64Array(list.length * 2);
  list.forEach((s, i) => {
    xy[i * 2] = stop.e[s];
    xy[i * 2 + 1] = stop.n[s];
  });
  return xy;
}

/** Where a pattern's stops lie along a shape (m from its start), worked out once for each pair. */
function alongOf(pattern, shapeId, shape) {
  let d = pattern.along.get(shapeId);
  if (!d) pattern.along.set(shapeId, (d = projectStops(shape.pts, shape.cum, stopsXY(pattern.stops))));
  return d;
}

// stop times: the trips the app would show in the area, each from the stop before it to the stop after it
/** A trip kept: its id in the feed, its pattern (all its stops), the stops kept (a to b) and their times. */
const kept = [];
const patterns = new Map();
const seen = new Set();
/** Trips run by headway on the evening before that are still under way after midnight: not carried over. */
let eveByHeadway = 0;
let rowsRead = 0;
let cur = '';
let rows = [];
const finishTrip = () => {
  const trip = trips.get(cur);
  const r = rows;
  rows = [];
  if (!trip || r.length < 2) return;
  if (seen.has(cur)) throw new Error(`The stop times of trip ${cur} are not kept together in this file; this tool reads them in one pass.`);
  seen.add(cur);
  r.sort((a, b) => a[0] - b[0]);
  let a = Infinity;
  let b = -1;
  const cover = (i, j) => {
    if (i < a) a = i;
    if (j > b) b = j;
  };
  // a stop in the area, or a straight run through it between two stops (how the app draws a trip whose shape is elsewhere or missing)
  for (let k = 0; k < r.length; k++) {
    const s = r[k][1];
    if (inBox(stop.e[s], stop.n[s])) cover(Math.max(0, k - 1), Math.min(r.length - 1, k + 1));
    else if (k > 0) {
      const p = r[k - 1][1];
      if (!inBox(stop.e[p], stop.n[p]) && crossesBox(stop.e[p], stop.n[p], stop.e[s], stop.n[s])) cover(k - 1, k);
    }
  }
  const shape = shapes.get(trip.shape);
  if (!shape && b <= a) return;
  const all = r.map((x) => x[1]);
  const key = all.join(',');
  let pattern = patterns.get(key);
  if (!pattern) patterns.set(key, (pattern = { stops: all, along: new Map() }));
  // its line through the area: from the last stop before to the first stop after, as the app trims a trip to a square
  if (shape) {
    const d = alongOf(pattern, trip.shape, shape);
    const [lo, hi] = shape.span;
    let k0 = 0;
    for (let i = 0; i < d.length; i++) if (d[i] <= lo) k0 = i;
    let k1 = d.length - 1;
    for (let i = d.length - 1; i >= 0; i--) if (d[i] >= hi) k1 = i;
    if (k1 <= k0) {
      // where the line only runs on before its first stop or past its last, no trip does
      if (d[d.length - 1] < lo || d[0] > hi) k1 = -1;
      else {
        if (k0 >= d.length - 1) k0 = d.length - 2;
        k1 = k0 + 1;
      }
    }
    if (k1 > k0) cover(k0, k1);
  }
  if (b <= a) return;
  // a trip run by headway counts its times from its first stop in the file: that one needs a time
  // (not every stop is a timing point), so such a trip is kept from the last stop before that has one
  if (byHeadway.has(cur)) while (a > 0 && r[a][3] < 0) a--;
  const arr = r.slice(a, b + 1).map((x) => x[2]);
  const dep = r.slice(a, b + 1).map((x) => x[3]);
  const service = services.get(trip.service);
  // (lead: how long after its first stop the trip is at the first one kept; a trip run by headway counts its times from there)
  if (service.alive) kept.push({ id: cur, trip, pattern, a, b, arr, dep, lead: r[0][3] >= 0 && r[a][3] >= 0 ? r[a][3] - r[0][3] : 0 });
  if (service.eve && byHeadway.has(cur)) {
    // (the evening before's by headway are left out; counted when the last of them is still in the area after midnight)
    const last = byHeadway.get(cur);
    if (last >= 0 && r[0][3] >= 0 && r[b][2] >= 0 && last - r[0][3] + r[b][2] > DAY_S) eveByHeadway++;
  } else if (service.eve) {
    // the evening before: what is left of the trip after midnight, as a trip of the first day, from its first
    // stop timed at midnight or later (stops without a time are passed over: not every stop is a timing point)
    let j = 0;
    while (j < arr.length && arr[j] < DAY_S) j++;
    let end = -1;
    for (let i = arr.length - 1; i >= j && end < 0; i--) end = arr[i];
    // (a trip that ends on the stroke of midnight is over: the app shows the evening before's only while they
    // are in a square after midnight)
    if (arr.length - j >= 2 && end > DAY_S) {
      const less = (t) => (t < 0 ? t : t - DAY_S);
      kept.push({ id: cur, trip: { ...trip, service: EVE }, pattern, a: a + j, b, arr: arr.slice(j).map(less), dep: dep.slice(j).map(less), eve: true });
    }
  }
};
await table('stop_times.txt', ['trip_id', 'stop_id', 'stop_sequence', 'arrival_time', 'departure_time'], ([trip, stopId, seq, arr, dep]) => {
  rowsRead++;
  if (trip !== cur) {
    finishTrip();
    cur = trip;
  }
  const s = stopIndex.get(stopId);
  if (s == null) return;
  const t0 = seconds(arr);
  const t1 = seconds(dep);
  rows.push([Number(seq), s, t0 < 0 ? t1 : t0, t1 < 0 ? t0 : t1]);
});
finishTrip();
if (!kept.length) {
  console.error('No trip of this timetable runs through that area.');
  process.exit(1);
}
say(`stop times read: ${rowsRead}; trips through the area: ${kept.length}`);

// each trip's stretch of its shape: from its first stop kept to its last, placed as the app places them on the whole shape
const shapeOut = new Map();
const stretchMemo = new Map();
/** Trips whose stops the app would place elsewhere on the stretch than on the whole shape, whatever the stretch; and their lines. */
let moved = 0;
const movedLines = new Set();
/** The shape's points i0 to i1 that hold the stretch `from` to `to` (m along it). */
function pointsFor(shape, from, to) {
  const n = shape.cum.length;
  let i0 = 0;
  while (i0 + 1 < n && shape.cum[i0 + 1] < from) i0++;
  let i1 = n - 1;
  while (i1 - 1 > i0 && shape.cum[i1 - 1] > to) i1--;
  return [i0, i1];
}
function stretchFor(k) {
  const shape = shapes.get(k.trip.shape);
  if (!shape) return '';
  // one line's alone: the app draws a path once, as the line of its first trip, and fades it when another line is picked
  const memoKey = `${k.trip.route}|${k.trip.shape}|${k.a}|${k.b}|${k.pattern.stops.join(',')}`;
  let id = stretchMemo.get(memoKey);
  if (id != null) return id;
  const along = alongOf(k.pattern, k.trip.shape, shape);
  const mine = stopsXY(k.pattern.stops.slice(k.a, k.b + 1));
  // the app will place the stops kept on the stretch alone: check that they land where they do on the whole shape
  let pick = null;
  let same = false;
  // (first for as far as the line runs in the area before the first stop or past the last, a turning loop or a
  // siding: the app looks at that too, to tell whether a line comes near a square and when a trip is in it.
  // Where that moves a stop, on a line that passes a place twice, then from the first stop to the last alone)
  for (const whole of [true, false]) {
    for (const pad of SHAPE_PADS_M) {
      const from = along[k.a] - pad;
      const to = along[k.b] + pad;
      const [i0, i1] = whole ? pointsFor(shape, Math.min(from, shape.span[0]), Math.max(to, shape.span[1])) : pointsFor(shape, from, to);
      if (i1 <= i0) continue;
      pick ??= [i0, i1];
      const pts = shape.pts.subarray(i0 * 2, i1 * 2 + 2);
      const cum = shape.cum.subarray(i0, i1 + 1).map((c) => c - shape.cum[i0]);
      const d = projectStops(pts, cum, mine);
      same = true;
      for (let i = 0; i < d.length && same; i++) same = Math.abs(d[i] + shape.cum[i0] - along[k.a + i]) < 0.5;
      if (same) {
        pick = [i0, i1];
        break;
      }
    }
    if (same) break;
  }
  if (pick && !same) {
    moved++;
    const r = routes.get(k.trip.route);
    movedLines.add(r.short || r.long || '?');
  }
  if (!pick) id = '';
  else {
    // every point as it is, doubled ones too: the app places stops by walking the line point by point
    const lines = [];
    for (let i = pick[0]; i <= pick[1]; i++) lines.push(`${round6(shape.ll[i][1])},${round6(shape.ll[i][2])}`);
    const key = `${k.trip.route}\n${lines.join('\n')}`;
    id = shapeOut.get(key)?.id;
    if (id == null) shapeOut.set(key, { id: (id = (shapeOut.size + 1).toString(36)), lines });
  }
  stretchMemo.set(memoKey, id);
  return id;
}

// ------------------------------------------------------------------ writing

const routeId = numbering();
const stopId = numbering();
const serviceUsed = new Set();
const agencyUsed = new Set();
const routeRows = new Map();
const stopRows = new Map();
const tripLines = ['route_id,service_id,trip_id,shape_id,trip_headsign'];
const timeLines = ['trip_id,arrival_time,departure_time,stop_id,stop_sequence'];
const tripIds = new Map();
const tripLead = new Map();
kept.forEach((k, n) => {
  const tripId = (n + 1).toString(36);
  if (!k.eve) {
    tripIds.set(k.id, tripId);
    tripLead.set(k.id, k.lead);
  }
  const r = routes.get(k.trip.route);
  const rid = routeId.of(k.trip.route);
  if (!routeRows.has(rid)) routeRows.set(rid, csvLine([rid, r.agency, r.short, r.long, r.type, r.colour]));
  agencyUsed.add(r.agency);
  serviceUsed.add(k.trip.service);
  tripLines.push(csvLine([rid, k.trip.service, tripId, stretchFor(k), k.trip.headsign]));
  for (let i = k.a; i <= k.b; i++) {
    const s = k.pattern.stops[i];
    const sid = stopId.of(s);
    if (!stopRows.has(sid)) stopRows.set(sid, csvLine([sid, stop.name[s], round6(stop.lat[s]), round6(stop.lon[s])]));
    timeLines.push(`${tripId},${clock(k.arr[i - k.a])},${clock(k.dep[i - k.a])},${sid},${i - k.a + 1}`);
  }
});

const shapeLines = ['shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence'];
let shapePoints = 0;
for (const { id, lines } of shapeOut.values()) {
  lines.forEach((p, i) => shapeLines.push(`${id},${p},${i + 1}`));
  shapePoints += lines.length;
}

const agencyLines = ['agency_id,agency_name,agency_url,agency_timezone'];
const agencyName = new Map();
await table('agency.txt', ['agency_id', 'agency_name', 'agency_url', 'agency_timezone'], (r) => {
  // (lines that name no operator, as a feed of one may: then every operator stays)
  if (!agencyUsed.has(r[0]) && r[0] && !agencyUsed.has('')) return;
  agencyLines.push(csvLine(r.map((v) => v.trim())));
  agencyName.set(r[0], r[1].trim());
});

// the calendar of the services used, cut to the days kept
const calendarLines = [`service_id,${WEEK.join(',')},start_date,end_date`];
const dateLines = ['service_id,date,exception_type'];
const inDays = (d) => d >= DAY0 && d <= DAY1;
for (const id of serviceUsed) {
  const v = services.get(id);
  const a = Math.max(v.start, DAY0);
  const b = Math.min(v.end, DAY1);
  if (v.week?.some(Boolean) && a <= b) calendarLines.push(csvLine([id, ...v.week.map((w) => (w ? 1 : 0)), dayText(a), dayText(b)]));
  for (const d of v.add.filter(inDays).sort((p, q) => p - q)) dateLines.push(csvLine([id, dayText(d), 1]));
  for (const d of v.remove.filter(inDays).sort((p, q) => p - q)) dateLines.push(csvLine([id, dayText(d), 2]));
}

// each operator's trips on each day: where one's are missing or thin, the example would show a city without them
const perOperator = new Map();
{
  const count = new Map();
  for (const k of kept) {
    // (the trips carried over from the evening before are not counted: they would make the first day look fuller than the rest)
    if (k.eve) continue;
    const key = `${routes.get(k.trip.route).agency}\u0000${k.trip.service}`;
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  for (const [key, n] of count) {
    const [agency, service] = key.split('\u0000');
    let row = perOperator.get(agency);
    if (!row) perOperator.set(agency, (row = new Int32Array(N_DAYS)));
    const on = services.get(service).on;
    for (let i = 0; i < N_DAYS; i++) if (on[i]) row[i] += n;
  }
}
/** The first and last day with a trip, and the days for which every operator has its trips whole. */
let firstDay = N_DAYS;
let lastDay = -1;
let wholeFrom = 0;
let wholeUntil = N_DAYS - 1;
for (const row of perOperator.values()) {
  const peak = new Array(7).fill(0);
  row.forEach((n, i) => {
    const w = weekdayOf(DAY0 + i);
    if (n > peak[w]) peak[w] = n;
    if (n) {
      firstDay = Math.min(firstDay, i);
      lastDay = Math.max(lastDay, i);
    }
  });
  const whole = (i) => row[i] >= WHOLE_SHARE * peak[weekdayOf(DAY0 + i)];
  let a = 0;
  while (a < N_DAYS && !whole(a)) a++;
  let b = N_DAYS - 1;
  while (b >= 0 && !whole(b)) b--;
  wholeFrom = Math.max(wholeFrom, a);
  wholeUntil = Math.min(wholeUntil, b);
}

// each line's trips on each day, in the same way: a line without its trips is lost in its operator's total.
// A line is what the app shows as one, its kind and its name: a bus line can be two routes of two route types
/** The lines with thin days: their name, kind, what they usually have on their busiest day of the week, and those days. */
const thinLines = [];
/** Those thin on a day of the first or the last week kept, and those days. */
const thinAtEnds = [];
/** The lines with trips in fewer than half of the weeks whole for every operator, which are not looked at: name, kind, days with trips, the most on one. */
const seldom = [];
/** Of the days whole for every operator, those on which a line is in a gap. */
const gap = new Uint8Array(N_DAYS);
if (wholeFrom <= wholeUntil) {
  const count = new Map();
  for (const k of kept) {
    if (k.eve) continue;
    const r = routes.get(k.trip.route);
    const key = `${r.short || r.long || '?'}\u0000${modeOf(Number(r.type), r.short)}\u0000${k.trip.service}`;
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  const perLine = new Map();
  for (const [key, n] of count) {
    const [name, kind, service] = key.split('\u0000');
    const line = `${name}\u0000${kind}`;
    let row = perLine.get(line);
    if (!row) perLine.set(line, (row = new Int32Array(N_DAYS)));
    const on = services.get(service).on;
    for (let i = 0; i < N_DAYS; i++) if (on[i]) row[i] += n;
  }
  const W0 = wholeFrom;
  const W1 = wholeUntil;
  for (const [line, row] of perLine) {
    const [name, kind] = line.split('\u0000');
    // the weeks (seven days each, from the first day whole for every operator) in which the line has trips at all
    const weeks = Math.ceil((W1 - W0 + 1) / 7);
    const runs = new Uint8Array(weeks);
    for (let i = W0; i <= W1; i++) if (row[i]) runs[Math.floor((i - W0) / 7)] = 1;
    if (runs.reduce((p, q) => p + q, 0) * 2 < weeks) {
      // in fewer than half of them: it ended with the old timetable year, begins later, runs in summer, or stands
      // in for a train for some days. Which of its days are the odd ones can't be told: it is only named
      let days = 0;
      let most = 0;
      for (let i = firstDay; i <= lastDay; i++) {
        if (row[i]) days++;
        most = Math.max(most, row[i]);
      }
      if (most >= LINE_MIN_TRIPS) seldom.push({ name, kind, days, most });
      continue;
    }
    // what it usually has on each day of the week: the middle one of that day's in those weeks (of two in the middle
    // the higher). Not the most: one Monday with extra trips would make every other Monday thin
    const byWeekday = Array.from({ length: 7 }, () => []);
    for (let i = W0; i <= W1; i++) if (runs[Math.floor((i - W0) / 7)]) byWeekday[weekdayOf(DAY0 + i)].push(row[i]);
    const usual = byWeekday.map((v) => (v.length ? v.sort((p, q) => p - q)[v.length >> 1] : 0));
    const runsOn = usual.map((n) => n >= LINE_MIN_TRIPS);
    const weekly = runsOn.filter(Boolean).length;
    if (!weekly) continue;
    const thin = (i) => runsOn[weekdayOf(DAY0 + i)] && row[i] < LINE_THIN_SHARE * usual[weekdayOf(DAY0 + i)];
    const days = [];
    for (let i = firstDay; i <= lastDay; i++) if (thin(i)) days.push(i);
    if (!days.length) continue;
    thinLines.push({ name, kind, days, usual: Math.max(...usual) });
    const ends = days.filter((i) => i < firstDay + 7 || i > lastDay - 7);
    if (ends.length) thinAtEnds.push({ name, days: ends });
    // which of them narrow the days to keep: a week's worth of the line's days in a row (the days of the week it
    // doesn't run on are passed over, so a line of Monday to Friday is gone for a week when five of its days are),
    // and its first days or its last, however few. Not a day or two in between: a public holiday, works at a
    // weekend. Those are only named.
    let first = -1; // the run of thin days being read: its first day, its last, how many ...
    let last = -1;
    let n = 0;
    let lead = false; // ... and whether it began before any day with the line's trips
    let seen = false;
    const end = (toEnd) => {
      if (n && (n >= Math.max(weekly, LINE_GAP_MIN) || lead || toEnd)) for (let k = lead ? W0 : first; k <= (toEnd ? W1 : last); k++) gap[k] = 1;
      n = 0;
    };
    for (let i = W0; i <= W1; i++) {
      if (!runsOn[weekdayOf(DAY0 + i)]) continue;
      if (thin(i)) {
        if (!n) {
          first = i;
          lead = !seen;
        }
        last = i;
        n++;
      } else {
        end(false);
        seen = true;
      }
    }
    end(true);
  }
  thinLines.sort((p, q) => q.days.length - p.days.length || q.usual - p.usual);
  seldom.sort((p, q) => q.most - p.most);
  // the days to keep: the longest run of those whole for every operator on which no line is in a gap
  let best = [0, -1];
  for (let i = W0; i <= W1; i++) {
    if (gap[i]) continue;
    let j = i;
    while (j + 1 <= W1 && !gap[j + 1]) j++;
    if (j - i > best[1] - best[0]) best = [i, j];
    i = j;
  }
  [wholeFrom, wholeUntil] = best;
}
/** The days of the first and the last week kept that have under `WHOLE_SHARE` of that weekday's most trips (a public holiday?). */
const thinEnds = [];
if (lastDay - firstDay >= 14) {
  const total = new Int32Array(N_DAYS);
  for (const row of perOperator.values()) row.forEach((n, i) => (total[i] += n));
  const peak = new Array(7).fill(0);
  total.forEach((n, i) => (peak[weekdayOf(DAY0 + i)] = Math.max(peak[weekdayOf(DAY0 + i)], n)));
  for (let i = firstDay; i <= lastDay; i++) if ((i < firstDay + 7 || i > lastDay - 7) && total[i] < WHOLE_SHARE * peak[weekdayOf(DAY0 + i)]) thinEnds.push(i);
}

const freqLines = ['trip_id,start_time,end_time,headway_secs'];
await table('frequencies.txt', ['trip_id', 'start_time', 'end_time', 'headway_secs'], (r) => {
  const id = tripIds.get(r[0]);
  if (!id) return;
  // the app counts such a trip's times from its first stop in the file: here that is the first one kept
  const lead = tripLead.get(r[0]);
  const from = seconds(r[1]);
  const to = seconds(r[2]);
  freqLines.push(csvLine([id, from < 0 ? r[1].trim() : clock(from + lead), to < 0 ? r[2].trim() : clock(to + lead), r[3].trim()]));
});
closeSync(fd);

const files = [
  ['agency.txt', agencyLines],
  ['routes.txt', ['route_id,agency_id,route_short_name,route_long_name,route_type,route_color', ...routeRows.values()]],
  ['trips.txt', tripLines],
  ['stops.txt', ['stop_id,stop_name,stop_lat,stop_lon', ...stopRows.values()]],
  ['calendar.txt', calendarLines],
  ['calendar_dates.txt', dateLines],
  ['shapes.txt', shapeLines],
  ['stop_times.txt', timeLines],
];
if (freqLines.length > 1) files.push(['frequencies.txt', freqLines]);

/** A ZIP of the files, deflated. */
function zip(list) {
  const parts = [];
  const central = [];
  let at = 0;
  for (const [name, lines] of list) {
    const raw = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
    const data = deflateRawSync(raw, { level: 9 });
    const nameBytes = Buffer.from(name, 'utf8');
    const sum = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(0x00210000, 10); // 1 Jan 1980, so the same input gives the same file
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(0x00210000, 12);
    c.writeUInt32LE(sum, 16);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(nameBytes.length, 28);
    c.writeUInt32LE(at, 42);
    parts.push(local, nameBytes, data);
    central.push(c, nameBytes);
    at += 30 + nameBytes.length + data.length;
    say(`  ${name.padEnd(20)} ${String(lines.length - 1).padStart(8)} rows  ${(raw.length / 1e6).toFixed(1).padStart(6)} MB  packed ${(data.length / 1e6).toFixed(2)} MB`);
  }
  const dirSize = central.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(list.length, 8);
  end.writeUInt16LE(list.length, 10);
  end.writeUInt32LE(dirSize, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, ...central, end]);
}

const out = zip(files);
const carried = kept.filter((k) => k.eve).length;
// those the first day has as its own as well (the same line, stops and times): where a timetable year ends, its
// last day and the next year's first may both have the early morning's trips
let twice = 0;
{
  const key = (k) => `${routes.get(k.trip.route).short}|${k.pattern.stops.slice(k.a, k.b + 1).join(',')}|${k.arr.join(',')}`;
  const own = new Set();
  for (const k of kept) if (!k.eve && services.get(k.trip.service).on[0]) own.add(key(k));
  for (const k of kept) if (k.eve && own.has(key(k))) twice++;
}
writeFileSync(OUT, out);
const day = (i) => new Date((DAY0 + i) * 86_400_000).toISOString().slice(0, 10);
const operators = [...perOperator.keys()];
const column = (v) => String(v).slice(0, 16).padStart(17);
const table7 = [`trips a day by operator, every Tuesday:\n${'day'.padEnd(10)}${operators.map((a) => column(agencyName.get(a) || a || '?')).join('')}`];
for (let i = 0; i < N_DAYS; i++) if (weekdayOf(DAY0 + i) === 1 || N_DAYS < 15) table7.push(`${day(i)}${operators.map((a) => column(perOperator.get(a)[i])).join('')}`);
/** Days as text: runs of them as "first to last" (the first few, when there are many). */
const dayRuns = (days, most = 6) => {
  const out = [];
  for (let i = 0; i < days.length; i++) {
    let j = i;
    while (j + 1 < days.length && days[j + 1] === days[j] + 1) j++;
    out.push(j > i ? `${day(days[i])} to ${day(days[j])}` : day(days[i]));
    i = j;
  }
  return out.length > most ? `${out.slice(0, most).join(', ')} and ${out.length - most} more times` : out.join(', ');
};
const SHOWN = 40;
const thinText = thinLines.length
  ? [
      `Check: ${thinLines.length} lines have days with none or under half of the trips they usually have on that day of the week (name, kind, usual trips on their busiest day of the week, the days):`,
      ...thinLines.slice(0, SHOWN).map((l) => `  ${l.name} (${l.kind}), ${l.usual}: ${dayRuns(l.days)} (${l.days.length} days)`),
      ...(thinLines.length > SHOWN ? [`  and ${thinLines.length - SHOWN} more with fewer such days`] : []),
      'A line that is being rebuilt or not yet in the file for some weeks, a night bus that runs on weekdays only, a weekday line on a public holiday: tell them apart by the days.',
    ]
  : [];
const SELDOM = 12;
const seldomText = seldom.length
  ? [
      `Not looked at: ${seldom.length} lines with trips in fewer than half of the weeks whole for every operator (ended, not yet begun, or standing in for another; name, kind, days with trips): ${seldom
        .slice(0, SELDOM)
        .map((l) => `${l.name} (${l.kind}, ${l.days})`)
        .join(', ')}${seldom.length > SELDOM ? ` and ${seldom.length - SELDOM} more` : ''}`,
    ]
  : [];
const narrowed = wholeFrom > firstDay || wholeUntil < lastDay;
// (after a thin day the next one's night is thin too: its trips after midnight are the evening before's)
const fromText = wholeFrom > firstDay && wholeFrom < wholeUntil ? `${day(wholeFrom + 1)} (a day later than the first whole one, so that its night has a whole evening before)` : day(wholeFrom);
const whole =
  wholeFrom > wholeUntil
    ? 'Check: there is no day on which every operator and line has its trips whole (see the table and the lines).'
    : narrowed
      ? `Check: every operator's and line's trips are whole only from ${day(wholeFrom)} to ${day(wholeUntil)}; outside those days one's are missing or thin (see the table and the lines). Cut again with --from ${fromText} --until ${day(wholeUntil)}.`
      : 'Every operator has its trips on all of these days, and no line is without its own for a week on end.';
// the first and the last week stand for every day before and after those kept
const atEnds = [
  ...(thinEnds.length ? [`${dayRuns(thinEnds)} ${thinEnds.length > 1 ? 'have' : 'has'} fewer trips than that weekday has otherwise (a public holiday?)`] : []),
  ...thinAtEnds.slice(0, 12).map((l) => `${l.name} is thin on ${dayRuns(l.days, 3)}`),
];
const endsText = !narrowed && wholeFrom <= wholeUntil && atEnds.length ? [`Check: the app shows the first and the last week for every day before and after these. In them, ${atEnds.join('; ')}. Start after such a day or end before it.`] : [];
console.log(
  [
    table7.join('\n'),
    '',
    `${OUT}: ${(out.length / 1e6).toFixed(2)} MB`,
    `area: ${(HALF * 2) / 1000} × ${(HALF * 2) / 1000} km around ${LAT}, ${LON}`,
    `trips: ${kept.length - carried} of ${tripsInFeed}; lines: ${routeId.size}; stops: ${stopId.size}; shapes: ${shapeOut.size} (${shapePoints} points)`,
    `days: ${day(firstDay)} to ${day(lastDay)}`,
    ...(carried ? [`and ${carried} more trips: the evening before's that run on past midnight, kept as the first day's from their first stop after midnight`] : []),
    ...(twice ? [`Check: ${twice} of those are the first day's own trips as well (the same line, stops and times): the timetable changes that night and has them twice. Cut again from a day later.`] : []),
    ...(eveByHeadway ? [`Check: ${eveByHeadway} trips run by headway (frequencies.txt) on the evening before are still under way after midnight; those are not carried over, so the first day's night lacks them.`] : []),
    ...thinText,
    ...seldomText,
    whole,
    ...endsText,
    ...(moved ? [`Check: ${moved} stretches of line (${[...movedLines].slice(0, 12).join(', ')}) place a stop elsewhere than the whole line does; vehicles on them may be off, or leave the line's course.`] : []),
  ].join('\n'),
);
