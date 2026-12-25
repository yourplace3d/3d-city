/**
 * Builds public/airports/airports.json, the airports the Flights layer knows: every large and
 * medium airport with scheduled flights in OurAirports (public domain), about 3,300 worldwide.
 *
 *   node tools/airports/build.mjs [airports.csv]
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
