/**
 * Builds public/airports/airports.json, the airports the Flights layer knows: every large and
 * medium airport with scheduled flights in OurAirports (public domain), about 3,300 worldwide; and
 * public/airports/airlines.json, airlines' names by ICAO code from Virtual Radar Server's standing data
 * (CC0), about 5,900; and public/airports/runways.json, both ends of each of those airports' runways
 * (OurAirports, public domain), for the takeoff queue.
 *
 *   node tools/airports/build.mjs [airports.csv] [airlines.csv] [runways.csv]
 *
 * Without a file it downloads OurAirports' airports.csv from GitHub (behind a proxy, run Node with
 * NODE_USE_ENV_PROXY=1). Run it now and then: airports open and close slowly.
 */

import { readFileSync, writeFileSync } from 'node:fs';

const SOURCE = 'https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/airports.csv';
const OUT = new URL('../../public/airports/airports.json', import.meta.url);

/** One line of CSV into fields (quotes, doubled quotes inside them). */
function fields(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

const text = process.argv[2] ? readFileSync(process.argv[2], 'utf8') : await (await fetch(SOURCE)).text();
const lines = text.split(/\r?\n/).filter(Boolean);
const head = fields(lines[0]);
const col = (name) => head.indexOf(name);
const c = { ident: col('ident'), type: col('type'), name: col('name'), lat: col('latitude_deg'), lon: col('longitude_deg'), country: col('iso_country'), city: col('municipality'), scheduled: col('scheduled_service'), icao: col('icao_code'), iata: col('iata_code'), gps: col('gps_code') };
const rows = [];
for (const line of lines.slice(1)) {
  const f = fields(line);
  const type = f[c.type];
  if ((type !== 'large_airport' && type !== 'medium_airport') || f[c.scheduled] !== 'yes') continue;
  const lat = Number(f[c.lat]);
  const lon = Number(f[c.lon]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
  const icao = f[c.icao] || f[c.gps] || f[c.ident];
  rows.push([icao, f[c.iata], f[c.name], f[c.city], f[c.country], Math.round(lat * 1e4) / 1e4, Math.round(lon * 1e4) / 1e4, type === 'large_airport' ? 1 : 0]);
}
rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
const out = {
  source: 'OurAirports (ourairports.com), public domain: large and medium airports with scheduled flights',
  built: new Date().toISOString().slice(0, 10),
  columns: ['icao', 'iata', 'name', 'city', 'country', 'lat', 'lon', 'large'],
  rows,
};
writeFileSync(OUT, `${JSON.stringify(out).replace(/\],\[/g, '],\n[')}\n`);
console.log(`${rows.length} airports → ${OUT.pathname}`);

// ---- airlines: their names by ICAO code, from Virtual Radar Server's standing data (CC0)
const AIRLINES = 'https://raw.githubusercontent.com/vradarserver/standing-data/main/airlines/schema-01/airlines.csv';
const AIRLINES_OUT = new URL('../../public/airports/airlines.json', import.meta.url);
const airlinesText = process.argv[3] ? readFileSync(process.argv[3], 'utf8') : await (await fetch(AIRLINES)).text();
const aLines = airlinesText.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
const aHead = fields(aLines[0]);
const ac = { name: aHead.indexOf('Name'), icao: aHead.indexOf('ICAO'), iata: aHead.indexOf('IATA') };
const airlines = [];
for (const line of aLines.slice(1)) {
  const f = fields(line);
  const icao = f[ac.icao]?.trim();
  const name = f[ac.name]?.trim();
  if (!icao || !/^[A-Z]{3}$/.test(icao) || !name) continue;
  airlines.push([icao, name, f[ac.iata]?.trim() ?? '']);
}
airlines.sort((a, b) => (a[0] < b[0] ? -1 : 1));
writeFileSync(
  AIRLINES_OUT,
  `${JSON.stringify({ source: 'Virtual Radar Server standing data (github.com/vradarserver/standing-data), CC0 1.0', built: new Date().toISOString().slice(0, 10), columns: ['icao', 'name', 'iata'], rows: airlines }).replace(/\],\[/g, '],\n[')}\n`,
);
console.log(`${airlines.length} airlines → ${AIRLINES_OUT.pathname}`);

// ---- runways: both ends of each runway of those airports, from OurAirports' runways.csv (public domain)
const RUNWAYS = 'https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/runways.csv';
const RUNWAYS_OUT = new URL('../../public/airports/runways.json', import.meta.url);
const runwaysText = process.argv[4] ? readFileSync(process.argv[4], 'utf8') : await (await fetch(RUNWAYS)).text();
// OurAirports keys runways by its own ident; ours is the ICAO code where there is one
const ourIcao = new Map();
for (const line of lines.slice(1)) {
  const f = fields(line);
  const type = f[c.type];
  if ((type === 'large_airport' || type === 'medium_airport') && f[c.scheduled] === 'yes') ourIcao.set(f[c.ident], f[c.icao] || f[c.gps] || f[c.ident]);
}
const rLines = runwaysText.split(/\r?\n/).filter(Boolean);
const rHead = fields(rLines[0]);
const rc = (n) => rHead.indexOf(n);
const r = { ident: rc('airport_ident'), width: rc('width_ft'), closed: rc('closed'), le: rc('le_ident'), leLat: rc('le_latitude_deg'), leLon: rc('le_longitude_deg'), he: rc('he_ident'), heLat: rc('he_latitude_deg'), heLon: rc('he_longitude_deg') };
const runways = [];
for (const line of rLines.slice(1)) {
  const f = fields(line);
  const icao = ourIcao.get(f[r.ident]);
  if (!icao || f[r.closed] === '1') continue;
  const ends = [Number(f[r.leLat]), Number(f[r.leLon]), Number(f[r.heLat]), Number(f[r.heLon])];
  // helipads and runways without both ends' places are of no use to a queue
  if (!f[r.le] || /^H/i.test(f[r.le]) || ends.some((v) => !Number.isFinite(v) || v === 0)) continue;
  const round = (v) => Math.round(v * 1e5) / 1e5;
  runways.push([icao, f[r.le], f[r.he], ...ends.map(round), Math.round((Number(f[r.width]) || 150) * 0.3048)]);
}
runways.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
writeFileSync(
  RUNWAYS_OUT,
  `${JSON.stringify({ source: 'OurAirports (ourairports.com), public domain: runways of the airports in airports.json', built: new Date().toISOString().slice(0, 10), columns: ['icao', 'le', 'he', 'leLat', 'leLon', 'heLat', 'heLon', 'widthM'], rows: runways }).replace(/\],\[/g, '],\n[')}\n`,
);
console.log(`${runways.length} runways → ${RUNWAYS_OUT.pathname}`);
