// One picture comparing six cities: every vehicle of their public transport at 8:00 on the same
// weekday, on the same 2 km square, with the same camera, time and trail. Each city's timetable is
// found and loaded the way the app does it (the Mobility Database's list, one tap); the six models are
// then laid out with one card and a line of sources in a page of their own, so the fonts match the
// other stills. Run after `npm run build`:
//
//   node tools/video/transit-grid.mjs                 video-out/grid/transit-grid.jpg, three across, and
//                                                     transit-grid-4x5.jpg, two across (and a tile per city)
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
import { AT_S, CITIES, cityHash, DAY, loadTimetable, MODE_COLOURS, MODE_NAMES, MODE_SWATCH, TRAIL_S } from './six-cities.mjs';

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

/** the same camera everywhere: looking north, from the south */
const CAM = { az: 0, tilt: 48, dist: 0.78 };
/** each tile, in CSS pixels (rendered at 1×; the picture is three of them wide) */
const TILE = { width: 1200, height: 860 };
/** the empty sky above the models, cropped off in the picture */
const CROP_TOP = 150;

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
    await page.goto(`${base}#${cityHash(city)}`);
    await page.waitForFunction(() => ['ready', 'error'].includes(window.__yourPlace?.stage), null, { timeout: 240000 }).catch(() => {});

    await loadTimetable(page, city);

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
// two layouts from the same tiles: three across (for a desktop screen) and two across, 4:5 (for a phone)
const LAYOUTS = [
  { file: 'transit-grid.jpg', cols: 3 },
  { file: 'transit-grid-4x5.jpg', cols: 2 },
];
for (const { file, cols } of LAYOUTS) {
  const W = TILE.width * cols + (cols - 1) * 28 + 2 * 64;
  const narrow = cols < 3;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500&family=Inter:wght@400;500;600;650&display=block">
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #f4f1ec; color: #1e1c19; font-family: Inter, system-ui, sans-serif; }
  .page { width: ${W}px; padding: 60px 64px 44px; }
  header { display: flex; flex-direction: ${narrow ? 'column' : 'row'}; align-items: ${narrow ? 'flex-start' : 'flex-end'}; justify-content: space-between;
    gap: ${narrow ? 30 : 64}px; margin-bottom: 44px; }
  .kicker { font: 650 22px/1.3 Inter, system-ui, sans-serif; letter-spacing: 0.14em; text-transform: uppercase; color: #b13a15; }
  h1 { margin: 14px 0 0; font: 500 ${narrow ? 88 : 80}px/1.04 Fraunces, Georgia, serif; letter-spacing: -0.018em; }
  .text { margin: 22px 0 0; max-width: 2150px; font: 400 29px/1.45 Inter, system-ui, sans-serif; color: #3d3832; }
  ul.modes { display: ${narrow ? 'flex' : 'grid'}; flex-wrap: wrap; grid-template-columns: repeat(2, auto); gap: 16px 44px; margin: 0 0 6px; padding: 28px 34px;
    list-style: none; flex: none; border-radius: 18px; background: #fbfaf7; box-shadow: 0 6px 24px rgba(60, 50, 35, 0.10), 0 1px 3px rgba(60, 50, 35, 0.10);
    font: 400 27px/1.3 Inter, system-ui, sans-serif; white-space: nowrap; }
  ul.modes li { display: flex; align-items: center; gap: 14px; }
  ul.modes i { display: inline-block; width: 46px; height: 12px; border-radius: 6px; }
  .grid { display: grid; grid-template-columns: repeat(${cols}, ${TILE.width}px); gap: 28px; }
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
  const name = file.replace(/\.jpg$/, '.html');
  writeFileSync(join(out, name), html);
  const ctx = await browser.newContext({ viewport: { width: W, height: 1000 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await page.goto(`${base}__grid/${name}`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 60000 });
  const box = await page.locator('.page').boundingBox();
  await page.locator('.page').screenshot({ path: join(out, file), type: 'jpeg', quality: 90 });
  console.log(`→ video-out/grid/${file}, ${Math.round(box.width)} × ${Math.round(box.height)}`);
  await ctx.close();
}
await browser.close();
server.close();
