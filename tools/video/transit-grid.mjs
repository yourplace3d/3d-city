// One picture comparing six cities: every vehicle of their public transport at 8:00 on the same
// weekday, on the same 2 km square, with the same camera, time and trail. Each city's timetable is
// found and loaded the way the app does it (the Mobility Database's list, one tap); the six models are
// then laid out with one card and a line of sources in a page of their own, so the fonts match the
// other stills. Run after `npm run build`:
//
//   node tools/video/transit-grid.mjs                 video-out/grid/transit-grid.jpg (and a tile per city)
//   node tools/video/transit-grid.mjs --only=berlin   render that city's tile again, then the picture
//   node tools/video/transit-grid.mjs --layout        the picture again from the tiles already rendered
//
// Needs the map services, the Mobility Database (the list and six timetables, 7 to 100 MB each) and
// Google Fonts. The day must be inside every timetable's calendar: the feeds change with the timetable
// change in mid-December, so pick a day again then (DAY below) and check each city's line in the log.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = join(import.meta.dirname, '..', '..');
const dist = join(root, 'dist');
const out = join(root, 'video-out', 'grid');
const tiles = join(out, 'tiles');
mkdirSync(tiles, { recursive: true });
const args = process.argv.slice(2);
const LAYOUT_ONLY = args.includes('--layout');
const ONLY = args.find((a) => a.startsWith('--only='))?.slice(7).split(',') ?? null;
const SITE = process.env.SITE ?? 'yourplace3d.github.io/3dcitydata';

/** The weekday shown, the same in every city, and the moment: local time in each city. */
const DAY = '2026-12-10';
const AT_S = 8 * 3600;
/** a trail of each vehicle's last five minutes */
const TRAIL_S = 300;
/** the square: 2 km, terrain exaggerated 1.5× as in the other pictures */
const KM = 2;
/** the same camera everywhere: looking north, from the south */
const CAM = { az: 0, tilt: 48, dist: 0.78 };
/** each tile, in CSS pixels (rendered at 1×; the picture is three of them wide) */
const TILE = { width: 1200, height: 860 };
/** the empty sky above the models, cropped off in the picture */
const CROP_TOP = 150;

// The centre of each square: the old centre, with the main station inside the square where it's near.
// Feeds: the Mobility Database's id (mobilitydatabase.org/feeds/<id>). `short` names the publisher in the
// picture's sources line; licences and the attribution each publisher asks for go in the post's comment.
// `note`: what the picture would otherwise leave a reader wondering about, checked in each feed.
const CITIES = [
  {
    key: 'hamburg',
    name: 'Hamburg',
    lat: 53.5512,
    lon: 9.9985,
    feed: 'mdb-3362',
    short: 'HVV',
    note: 'Trains, S-Bahn, U-Bahn and buses',
  },
  {
    key: 'berlin',
    name: 'Berlin',
    lat: 52.5195,
    lon: 13.4005,
    feed: 'mdb-782',
    short: 'VBB',
    // the regional trains run that day, but the timetable sends none through Alexanderplatz and Friedrichstraße
    note: 'S-Bahn, U-Bahn, trams and buses; no regional trains cross the centre that day',
  },
  {
    key: 'vienna',
    name: 'Vienna',
    lat: 48.2085,
    lon: 16.3725,
    feed: 'mdb-648',
    short: 'Wiener Linien',
    // Wien Mitte, on ÖBB's S-Bahn trunk line, is in the square
    note: 'U-Bahn, trams and buses; ÖBB’s S-Bahn isn’t in this timetable',
  },
  {
    key: 'prague',
    name: 'Prague',
    lat: 50.0855,
    lon: 14.4250,
    feed: 'mdb-767',
    short: 'PID',
    note: 'Trains, metro, trams and buses',
  },
  {
    key: 'budapest',
    name: 'Budapest',
    lat: 47.4975,
    lon: 19.0510,
    feed: 'mdb-990',
    short: 'BKK',
    note: 'Metro, trams, trolleybuses and buses',
  },
  {
    key: 'freiburg',
    name: 'Freiburg',
    lat: 47.9965,
    lon: 7.8485,
    feed: 'mdb-1115',
    short: 'VAG Freiburg',
    // the main station is in the square
    note: 'Trams and buses; DB’s trains aren’t in this timetable',
  },
];

const MODE_COLOURS = { rail: '#7b3fb5', suburban: '#008300', subway: '#2a78d6', tram: '#e34948', bus: '#5f5a55', ferry: '#c98500', other: '#1aa3a3' };
const MODE_NAMES = { rail: 'Regional trains', suburban: 'S-Bahn, suburban trains', subway: 'U-Bahn, metro', tram: 'Trams', bus: 'Buses', ferry: 'Ferries', other: 'Other' };
const MODE_SWATCH = {
  subway: `repeating-linear-gradient(90deg, ${MODE_COLOURS.subway} 0 7px, transparent 7px 11px)`,
  ferry: `repeating-linear-gradient(90deg, ${MODE_COLOURS.ferry} 0 6px, transparent 6px 10px)`,
};

// ------------------------------------------------------------------ static server for dist/

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg' };
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  // the tiles, for the layout page
  let f = path.startsWith('/__grid/') ? join(out, path.slice(8)) : join(dist, path);
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
  if (!existsSync(f)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': MIME[extname(f)] ?? 'application/octet-stream' });
  res.end(readFileSync(f));
});
await new Promise((r) => server.listen(4329, '127.0.0.1', r));
const base = 'http://127.0.0.1:4329/';

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });

// ------------------------------------------------------------------ one tile per city

const HIDE = `.topbar, .fabs, .sheet, .attribution, .toast, .notice, .status, .welcome, .mouse-hint, #quick-play, .compass { display: none !important; }`;
const metaFile = join(out, 'tiles.json');
const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : {};

if (!LAYOUT_ONLY) {
  const ctx = await browser.newContext({ viewport: TILE, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: 'light', locale: 'en-US' });
  await ctx.addInitScript(() => {
    try {
      for (const k of ['yp:tip-pin', 'yp:hint-mouse', 'yp:own']) localStorage.setItem(k, '1');
    } catch {}
  });
  for (const city of CITIES.filter((c) => !ONLY || ONLY.includes(c.key))) {
    const t0 = Date.now();
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log(`  [${city.key}] page error: ${e.message}`));
    await page.goto(`${base}#lat=${city.lat}&lon=${city.lon}&km=${KM}&ex=1.5&dl=transit`);
    await page.waitForFunction(() => ['ready', 'error'].includes(window.__yourPlace?.stage), null, { timeout: 240000 }).catch(() => {});

    // find the place's timetables and load the city's, as a person would
    await page.evaluate(() => document.getElementById('transit-find-btn').click());
    await page.waitForFunction(() => window.__yourPlace.transit().found, null, { timeout: 120000 });
    const found = await page.evaluate(() => window.__yourPlace.transit().found);
    const at = found.indexOf(city.feed);
    if (at < 0) throw new Error(`${city.key}: ${city.feed} isn't among the timetables found (${found.join(', ')})`);
    await page.evaluate((k) => document.querySelectorAll('#transit-feeds li button')[k].click(), at);
    const ok = await page
      .waitForFunction(() => window.__yourPlace.transit().status === 'ready' && window.__yourPlace.transit().shown, null, { timeout: 900000, polling: 1000 })
      .then(() => true, () => false);
    if (!ok) throw new Error(`${city.key}: the timetable didn't load (${JSON.stringify(await page.evaluate(() => window.__yourPlace.transit().problem))})`);

    // the day
    const range = await page.evaluate(() => {
      const input = document.getElementById('transit-date');
      return { min: input.min, max: input.max };
    });
    if ((range.min && DAY < range.min) || (range.max && DAY > range.max)) throw new Error(`${city.key}: ${DAY} is outside the timetable (${range.min} to ${range.max})`);
    await page.evaluate((v) => {
      const input = document.getElementById('transit-date');
      input.value = v;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, DAY);
    await page.waitForFunction((v) => window.__yourPlace.transit().day === v && window.__yourPlace.transit().shown, DAY, { timeout: 120000 });

    // no app controls, the same camera, the moment
    await page.addStyleTag({ content: HIDE });
    await page.waitForTimeout(500);
    const d0 = (await page.evaluate(() => window.__yourPlace.camera())).distance;
    await page.evaluate(
      ({ c, d0, at, trail }) => {
        const yp = window.__yourPlace;
        yp.showPin(false);
        yp.setCamera({ azimuth: c.az, tilt: c.tilt, distance: d0 * c.dist, targetE: 0, targetN: 0 });
        yp.transitAt(at, trail);
        return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      },
      { c: CAM, d0, at: AT_S, trail: TRAIL_S },
    );
    await page.waitForTimeout(1500);
    const info = await page.evaluate(() => {
      const t = window.__yourPlace.transit();
      const modes = [...new Set(t.lines.map((l) => l.split(':')[0]))];
      return { day: t.day, vehicles: t.vehicles, dayRuns: t.dayRuns, lines: t.lines.length, modes, buildings: window.__yourPlace.stats()?.buildings ?? 0, distance: window.__yourPlace.camera().distance };
    });
    await page.screenshot({ path: join(tiles, `${city.key}.png`), timeout: 120000 });
    meta[city.key] = { ...info, d0 };
    writeFileSync(metaFile, JSON.stringify(meta, null, 2));
    console.log(`${city.key}: ${info.day}, ${info.vehicles} vehicles at 8:00, ${info.dayRuns} runs on ${info.lines} lines (${info.modes.join(', ')}), ${info.buildings} buildings, camera ${info.distance.toFixed(0)} m, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    await page.close();
  }
  await ctx.close();
}

// ------------------------------------------------------------------ the picture

const missing = CITIES.filter((c) => !meta[c.key] || !existsSync(join(tiles, `${c.key}.png`)));
if (missing.length) throw new Error(`no tile yet for ${missing.map((c) => c.key).join(', ')}`);

const dayText = new Date(`${DAY}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const modes = Object.keys(MODE_COLOURS).filter((m) => CITIES.some((c) => meta[c.key].modes.includes(m)));
const num = (n) => n.toLocaleString('en-US');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
// most vehicles first
const order = [...CITIES].sort((a, b) => meta[b.key].vehicles - meta[a.key].vehicles);
const most = meta[order[0].key].vehicles;
const listing = (names) => names.slice(0, -1).join(', ') + ' and ' + names.at(-1);
const W = TILE.width * 3 + 2 * 28 + 2 * 64;

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500&family=Inter:wght@400;500;600;650&display=block">
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #f4f1ec; color: #1e1c19; font-family: Inter, system-ui, sans-serif; }
  .page { width: ${W}px; padding: 60px 64px 44px; }
  header { display: flex; align-items: flex-end; justify-content: space-between; gap: 64px; margin-bottom: 44px; }
  .kicker { font: 650 22px/1.3 Inter, system-ui, sans-serif; letter-spacing: 0.14em; text-transform: uppercase; color: #b13a15; }
  h1 { margin: 14px 0 0; font: 500 80px/1.04 Fraunces, Georgia, serif; letter-spacing: -0.018em; }
  .text { margin: 22px 0 0; max-width: 2150px; font: 400 29px/1.45 Inter, system-ui, sans-serif; color: #3d3832; }
  ul.modes { display: grid; grid-template-columns: repeat(2, auto); gap: 16px 44px; margin: 0 0 6px; padding: 28px 34px; list-style: none; flex: none;
    border-radius: 18px; background: #fbfaf7; box-shadow: 0 6px 24px rgba(60, 50, 35, 0.10), 0 1px 3px rgba(60, 50, 35, 0.10);
    font: 400 27px/1.3 Inter, system-ui, sans-serif; white-space: nowrap; }
  ul.modes li { display: flex; align-items: center; gap: 14px; }
  ul.modes i { display: inline-block; width: 46px; height: 12px; border-radius: 6px; }
  .grid { display: grid; grid-template-columns: repeat(3, ${TILE.width}px); gap: 28px; }
  figure { margin: 0; border-radius: 18px; overflow: hidden; background: #fbfaf7;
    box-shadow: 0 6px 24px rgba(60, 50, 35, 0.12), 0 1px 3px rgba(60, 50, 35, 0.12); }
  figcaption { padding: 24px 30px 20px; }
  .row { display: flex; align-items: baseline; justify-content: space-between; gap: 24px; }
  .city { font: 500 50px/1 Fraunces, Georgia, serif; letter-spacing: -0.01em; }
  .count { font: 650 44px/1 Inter, system-ui, sans-serif; font-variant-numeric: tabular-nums; }
  .count span { font: 400 26px/1 Inter, system-ui, sans-serif; color: #5c564d; }
  .bar { margin-top: 16px; height: 10px; border-radius: 5px; background: #ebe6dc; }
  .bar i { display: block; height: 100%; border-radius: 5px; background: #b13a15; }
  .note { margin-top: 14px; font: 400 22px/1.35 Inter, system-ui, sans-serif; color: #6b645a; }
  .shot { height: ${TILE.height - CROP_TOP}px; overflow: hidden; background: #efebe5; }
  .shot img { display: block; width: ${TILE.width}px; height: ${TILE.height}px; margin-top: -${CROP_TOP}px; }
  footer { margin-top: 34px; font: 400 22px/1.5 Inter, system-ui, sans-serif; color: #6b645a; }
  footer .made { margin-top: 4px; font-weight: 500; }
</style></head><body><div class="page">
  <header>
    <div>
      <div class="kicker">${esc(dayText)} · 8:00 local time</div>
      <h1>Public transport at 8 in the morning, in six city centres</h1>
      <p class="text">Every vehicle on the same 2 km square in each city, where the public timetable puts it at 8:00, with a trail of its last five minutes. Same scale and view, from the south. The plan, not live positions.</p>
    </div>
    <ul class="modes">${modes.map((m) => `<li><i style="background:${MODE_SWATCH[m] ?? MODE_COLOURS[m]}"></i>${esc(MODE_NAMES[m])}</li>`).join('')}</ul>
  </header>
  <div class="grid">${order
    .map(
      (c) => `<figure><figcaption>
      <div class="row"><div class="city">${esc(c.name)}</div><div class="count">${num(meta[c.key].vehicles)} <span>vehicles</span></div></div>
      <div class="bar"><i style="width:${((meta[c.key].vehicles / most) * 100).toFixed(1)}%"></i></div>
      <div class="note">${esc(c.note)}</div></figcaption>
      <div class="shot"><img src="/__grid/tiles/${c.key}.png" alt=""></div></figure>`,
    )
    .join('')}</div>
  <footer>
    <div>Timetables (GTFS) from ${esc(listing(CITIES.map((c) => c.short)))}, via the Mobility Database · Map: © OpenStreetMap contributors, OpenMapTiles, OpenFreeMap · Terrain: Mapzen, AWS Terrain Tiles, exaggerated 1.5×</div>
    <div class="made">Made with Your Place · Data, free in the browser: ${esc(SITE)}</div>
  </footer>
</div></body></html>`;
writeFileSync(join(out, 'layout.html'), html);

const ctx = await browser.newContext({ viewport: { width: W, height: 1000 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.goto(`${base}__grid/layout.html`);
await page.evaluate(() => document.fonts.ready);
await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 60000 });
const file = join(out, 'transit-grid.jpg');
await page.locator('.page').screenshot({ path: file, type: 'jpeg', quality: 90 });
console.log(`→ video-out/grid/transit-grid.jpg`);
await ctx.close();
await browser.close();
server.close();
