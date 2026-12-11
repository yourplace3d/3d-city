/**
 * End-to-end smoke test: builds nothing itself — run `npm run e2e` (build + this).
 *
 * Serves dist/, drives the app in headless Chromium, and saves screenshots to e2e/out/.
 * Overpass and the geocoders are answered from a deterministic synthetic fixture;
 * terrain tiles are real (downloaded once with curl into e2e/out/tiles/).
 * Fails on any console error, page error, or unmet expectation.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { inflateRawSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorld, VILLAGE, RURAL, synthesize } from './fixtures/synthetic-city.mjs';

const require = createRequire(import.meta.url);
let chromium;
let devices;
try {
  ({ chromium, devices } = require('playwright'));
} catch {
  console.error('Playwright is not installed. Install it with `npm i -D playwright && npx playwright install chromium`.');
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, '..', 'dist');
const out = join(here, 'out');
const tiles = join(out, 'tiles');
mkdirSync(tiles, { recursive: true });
if (!existsSync(join(dist, 'index.html'))) {
  console.error('dist/ is missing — run `npm run build` first (or `npm run e2e`).');
  process.exit(2);
}

// ------------------------------------------------------------------ static server

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.xml': 'application/xml', '.txt': 'text/plain' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(dist, path);
  if (!file.startsWith(dist)) return res.writeHead(403).end();
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) return res.writeHead(404).end('not found');
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

// ------------------------------------------------------------------ network fixtures

const PLACE = { lat: 48.7765, lon: 9.1772, name: 'Stuttgart', city: 'Stuttgart', state: 'Baden-Württemberg', country: 'Germany' };
const photon = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', geometry: { type: 'Point', coordinates: [PLACE.lon, PLACE.lat] }, properties: { name: PLACE.name, state: PLACE.state, country: PLACE.country, osm_value: 'city' } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [9.18, 48.78] }, properties: { name: 'Stuttgart Hauptbahnhof', city: 'Stuttgart', country: 'Germany' } },
  ],
};
const reverseFixture = { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [PLACE.lon, PLACE.lat] }, properties: { district: 'Mitte', city: 'Stuttgart', country: 'Germany' } }] };

// a rural postcode: Photon returns the postcode area (its middle is open country) naming Kleinfelde
const postcodeFixture = { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [RURAL.lon, RURAL.lat] }, properties: { name: '84999', city: 'Kleinfelde', country: 'Germany', osm_key: 'boundary', osm_value: 'postal_code' } }] };
const villageFixture = { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [VILLAGE.lon, VILLAGE.lat] }, properties: { name: 'Kleinfelde', osm_key: 'place', osm_value: 'village', state: 'Bavaria', country: 'Germany' } }] };

let overpassMode = 'ok';
let tilesMode = 'ok';

// ---- fake OpenFreeMap: real vector tiles cut from the synthetic world
const geojsonvt = require('geojson-vt');
const vtpbf = require('vt-pbf');
const t0World = Date.now();
const world = Object.fromEntries(
  Object.entries(buildWorld()).map(([k, v]) => [k, (geojsonvt.default ?? geojsonvt)(v, { maxZoom: 14, indexMaxZoom: 4, extent: 4096, buffer: 64, tolerance: 1 })]),
);
console.log(`synthetic tile world indexed in ${Date.now() - t0World} ms`);
const TILE_TEMPLATE = 'https://tiles.openfreemap.org/planet/e2e/{z}/{x}/{y}.pbf';
function tileBytes(z, x, y) {
  const layers = {};
  for (const [name, idx] of Object.entries(world)) {
    const t = idx.getTile(z, x, y);
    if (t) layers[name] = t;
  }
  return Buffer.from(vtpbf.fromGeojsonVt(layers, { version: 2, extent: 4096 }));
}
const counters = { overpass: 0, tiles: 0 };

async function routeAll(context) {
  await context.route(/tiles\.openfreemap\.org\/planet(\?.*)?$/, (route) => {
    if (tilesMode === 'fail') return route.fulfill({ status: 503, body: 'down' });
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ tiles: [TILE_TEMPLATE], minzoom: 0, maxzoom: 14 }) });
  });
  await context.route(/tiles\.openfreemap\.org\/planet\/.+\.pbf/, (route) => {
    counters.tiles2d = (counters.tiles2d ?? 0) + 1;
    if (tilesMode === 'fail') return route.fulfill({ status: 503, body: 'down' });
    const m = /\/(\d+)\/(\d+)\/(\d+)\.pbf/.exec(route.request().url());
    route.fulfill({ status: 200, contentType: 'application/x-protobuf', headers: { 'access-control-allow-origin': '*' }, body: tileBytes(+m[1], +m[2], +m[3]) });
  });
  await context.route(/overpass|maps\.mail\.ru/, async (route) => {
    counters.overpass++;
    if (overpassMode === 'fail') return route.fulfill({ status: 504, body: 'Gateway Timeout' });
    const body = new URLSearchParams(route.request().postData() ?? '').get('data') ?? '';
    await new Promise((r) => setTimeout(r, 300)); // a little latency, like the real thing
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(synthesize(body)) });
  });
  await context.route(/photon\.komoot\.io\/reverse/, (route) => {
    const lat = Number(new URL(route.request().url()).searchParams.get('lat'));
    const body = lat > 48.4 && lat < 48.6 ? { type: 'FeatureCollection', features: [] } : reverseFixture;
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
  });
  await context.route(/photon\.komoot\.io\/api/, (route) => {
    counters.photon = (counters.photon ?? 0) + 1;
    const url = new URL(route.request().url());
    const q = url.searchParams.get('q') ?? '';
    let body = photon;
    if (url.searchParams.get('osm_tag') === 'place') body = villageFixture;
    else if (/84999/.test(q)) body = postcodeFixture;
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });
  });
  await context.route(/nominatim\.openstreetmap\.org/, (route) =>
    (counters.nominatim = (counters.nominatim ?? 0) + 1) &&
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify([{ lat: String(PLACE.lat), lon: String(PLACE.lon), name: 'Stuttgart', display_name: 'Stuttgart, Baden-Württemberg, Germany' }]) }),
  );
  await context.route(/elevation-tiles-prod\/terrarium\/(\d+)\/(\d+)\/(\d+)\.png/, async (route) => {
    counters.tiles++;
    const m = /terrarium\/(\d+)\/(\d+)\/(\d+)\.png/.exec(route.request().url());
    const file = join(tiles, `${m[1]}-${m[2]}-${m[3]}.png`);
    if (!existsSync(file)) {
      try {
        execFileSync('curl', ['-sS', '-f', '-m', '30', '-o', file, route.request().url()]);
      } catch {
        return route.fulfill({ status: 502, body: 'tile download failed' });
      }
    }
    route.fulfill({ status: 200, contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: readFileSync(file) });
  });
}

// ------------------------------------------------------------------ helpers

const failures = [];
const expect = (cond, msg) => {
  if (!cond) failures.push(msg);
  console.log(`${cond ? '✓' : '✗'} ${msg}`);
};

function watchConsole(page, label) {
  page.on('console', (m) => {
    if (m.type() === 'error') failures.push(`[${label}] console error: ${m.text()}`);
    if (m.type() === 'warning' && !/GPU stall|ReadPixels|swiftshader/i.test(m.text())) console.log(`[${label}] warning: ${m.text()}`);
  });
  page.on('pageerror', (e) => failures.push(`[${label}] page error: ${e.message}`));
}

function watchConsoleLenient(page, label) {
  page.on('pageerror', (e) => failures.push(`[${label}] page error: ${e.message}`));
}

async function waitStage(page, stages, timeout = 180000) {
  await page.waitForFunction((s) => s.includes(window.__yourPlace?.stage), stages, { timeout, polling: 250 });
  return page.evaluate(() => ({ stage: window.__yourPlace.stage, timings: window.__yourPlace.timings, stats: window.__yourPlace.stats() }));
}

const shot = (page, name) => page.screenshot({ path: join(out, `${name}.png`) });

/**
 * Screen point over a building, away from the centre (searching outwards from the middle of the view).
 * `pitched`: only one whose outline takes a pitched roof (true), or only one that doesn't (false).
 */
async function findBuilding(page, pitched) {
  await still(page);
  return page.evaluate((pitched) => {
    const yp = window.__yourPlace;
    for (let d = 0; d <= 320; d += 16)
      for (const [sx, sy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
        const x = innerWidth * 0.6 + sx * d;
        const y = innerHeight * 0.5 + sy * d;
        // only where the 3D view itself is on top (not under the tip, a card or the sheet)
        if (document.elementFromPoint(x, y)?.id !== 'scene') continue;
        const h = yp.pick(x, y);
        if (!h?.building || Math.hypot(h.e, h.n) <= 60) continue;
        if (pitched != null && yp.buildingAt(h.e, h.n)?.canRoof !== pitched) continue;
        // the building covers the pixels around too, so rounding of touch coordinates still hits it
        if ([[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dy]) => yp.pick(x + dx, y + dy)?.building)) return { x, y, e: h.e, n: h.n };
      }
    return null;
  }, pitched);
}
const settle = (page, ms = 600) => page.waitForTimeout(ms);
/** Wait until the camera stops gliding: damping decays per frame, and software rendering draws few frames. */
async function still(page, ms = 20000) {
  await page.waitForFunction(() => !window.__yourPlace.moving(), null, { timeout: ms, polling: 100 }).catch(() => undefined);
  await page.waitForTimeout(200);
}

// ------------------------------------------------------------------ run

const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
try {
  // ---------------- desktop
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true });
  await routeAll(desktop);
  const page = await desktop.newPage();
  watchConsole(page, 'desktop');
  await page.goto(base);
  await page.waitForSelector('#welcome', { state: 'visible' });
  expect((await page.locator('.preset').count()) === 6, 'landing shows 6 preset places');
  await shot(page, '01-landing-desktop');
  const head = await page.evaluate(() => {
    const meta = (sel) => document.querySelector(sel)?.getAttribute('content') ?? '';
    let ld = null;
    try { ld = JSON.parse(document.querySelector('script[type="application/ld+json"]')?.textContent ?? ''); } catch {}
    return {
      title: document.title,
      description: meta('meta[name="description"]'),
      canonical: document.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? '',
      ogImage: meta('meta[property="og:image"]'),
      twitterCard: meta('meta[name="twitter:card"]'),
      ld,
    };
  });
  expect(head.title.length > 20 && head.title.length <= 60, `page title fits search results (${head.title.length} characters)`);
  expect(head.description.length >= 100 && head.description.length <= 160, `meta description fits search results (${head.description.length} characters)`);
  expect(/^https:\/\/.+\/$/.test(head.canonical) && !head.canonical.includes('%'), `canonical link is an absolute URL (${head.canonical})`);
  expect(head.ogImage === `${head.canonical}og.jpg` && head.twitterCard === 'summary_large_image', 'link previews point at the preview image');
  expect(head.ld?.['@type'] === 'WebApplication' && head.ld.url === head.canonical, 'structured data describes the app');
  for (const f of ['og.jpg', 'sitemap.xml', 'robots.txt', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'screenshot.jpg']) {
    expect(existsSync(join(dist, f)), `build includes ${f}`);
  }
  const sitemap = readFileSync(join(dist, 'sitemap.xml'), 'utf8');
  expect(sitemap.includes(`<loc>${head.canonical}</loc>`) && sitemap.includes(`<loc>${head.canonical}about/</loc>`), 'sitemap lists the app and the about page');

  await page.fill('#search-input', 'Stuttgart');
  await page.waitForSelector('#suggestions li[role="option"]', { timeout: 5000 });
  expect((await page.locator('#suggestions li[role="option"]').count()) === 2, 'type-ahead shows suggestions');
  await page.keyboard.press('ArrowDown');
  expect((await page.getAttribute('#search-input', 'aria-activedescendant')) === 'sugg-0', 'arrow keys move through suggestions');
  await page.keyboard.press('Enter');
  const t = await waitStage(page, ['ready', 'error']);
  console.log('timings (ms, SwiftShader software GL):', JSON.stringify(Object.fromEntries(Object.entries(t.timings).map(([k, v]) => [k, Math.round(v)]))));
  console.log('stats:', JSON.stringify(t.stats));
  expect(t.stage === 'ready', 'model reaches ready state');
  expect((await page.evaluate(() => window.__yourPlace.source)) === 'tiles', 'map data comes from vector tiles');
  expect(t.stats.buildings > 1000, `buildings are extruded (${t.stats.buildings})`);
  expect(t.stats.maxElev - t.stats.minElev > 20, `terrain has relief (${Math.round(t.stats.minElev)}–${Math.round(t.stats.maxElev)} m)`);
  expect(t.stats.tallest >= 100, `building heights come from the data (tallest ${Math.round(t.stats.tallest)} m)`);
  const insp = await page.evaluate(() => window.__yourPlace.inspect());
  expect(insp.count === t.stats.buildings && insp.strayBuildings === 0 && insp.tallest[0].height >= 100, `the inspection hook reports every building, none with stray geometry (${insp.count}, ${insp.strayBuildings} stray)`);
  const hash = await page.evaluate(() => location.hash);
  expect(/lat=48\.7765/.test(hash) && /cam=/.test(hash), 'URL hash holds coordinates and camera');
  expect(!/stuttgart/i.test(hash), 'URL hash holds no address text');
  expect(/Stuttgart/.test(await page.textContent('#place-title')), 'sheet shows the place name');
  expect(/^Stuttgart.* in 3D · Your Place$/.test(await page.title()), `browser tab names the place (“${await page.title()}”)`);
  expect(/buildings/.test(await page.textContent('#describe')), 'text description lists buildings');
  await settle(page, 2200);
  await shot(page, '02-model-desktop');

  // controls
  await page.click('#contour-switch');
  await page.$eval('#ex-range', (el) => {
    el.value = '3';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(page, 900);
  expect((await page.textContent('#ex-out')) === '×3.0', 'exaggeration slider updates its readout');
  await shot(page, '03-contours-exaggerated');
  // the area in 100 m steps, from the slider: 1.5 km, then back to 2 km
  const setArea = async (m) => {
    await page.$eval('#size-range', (el, v) => {
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, m);
    await page.waitForFunction(() => window.__yourPlace.stage !== 'ready', null, { timeout: 5000 }).catch(() => undefined);
    await waitStage(page, ['ready', 'error']);
    await still(page); // the camera's fly-in after a load would override keys pressed during it
  };
  await setArea(1500);
  expect(
    /km=1\.5(&|$)/.test(await page.evaluate(() => location.hash)) && (await page.textContent('#size-out')) === '1.5 × 1.5 km' && /^1\.5 × 1\.5 km around/.test(await page.textContent('#describe')),
    'the area can be any size in 100 m steps (1.5 km: share link, readout and description)',
  );
  await settle(page, 600);
  await shot(page, '03c-area-1500m');
  await setArea(2000);
  // one colour for all buildings: no legend, and the choice is kept
  for (const colour of ['grey', 'sand', 'dark']) {
    await page.click(`#style-group [data-value="${colour}"]`);
    await settle(page, 400);
    await shot(page, `04a-buildings-${colour}`);
  }
  expect((await page.evaluate(() => window.__yourPlace.state().style)) === 'dark' && !(await page.isVisible('#legend')), 'buildings can be one colour (grey, sand, dark), without the height legend');
  await page.click('#style-group [data-value="ramp"]');
  expect(await page.isVisible('#legend'), 'height legend appears with height colours');
  await page.focus('#scene');
  for (let k = 0; k < 7; k++) await page.keyboard.press('ArrowDown');
  for (let k = 0; k < 3; k++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('+');
  // headless software GL can pause drawing for a second or two here; as for the compass below,
  // wait for the movement's last frame rather than a fixed delay (moving() is still false right
  // after the key press, before the first frame)
  await page.waitForFunction(() => (window.__yourPlace.camera()?.tilt ?? 0) > 40 && !window.__yourPlace.moving(), null, { timeout: 15000 }).catch(() => undefined);
  await settle(page, 500);
  const cam = await page.evaluate(() => window.__yourPlace.camera());
  await shot(page, '04-height-colours-tilted');
  await page.click('[data-layer="roads"]');
  await settle(page, 500);
  expect((await page.getAttribute('[data-layer="roads"]', 'aria-pressed')) === 'false', 'road layer toggles off');
  await page.click('[data-layer="roads"]');

  // compass reset
  await page.click('#compass-btn');
  // software GL renders slowly; wait for the animation's last frame rather than a fixed delay
  await page.waitForFunction(() => Math.abs(window.__yourPlace.camera()?.azimuth ?? 99) < 1, null, { timeout: 15000 }).catch(() => undefined);
  const az = await page.evaluate(() => window.__yourPlace.camera()?.azimuth ?? 0);
  expect(Math.abs(az) < 1, `compass resets to north (azimuth ${az?.toFixed?.(1)})`);
  expect(cam && cam.tilt > 40, `keyboard tilts the camera (tilt ${cam?.tilt?.toFixed?.(1)}°)`);

  // the pin: click a building → the pin moves onto it, the building is marked, the link carries it
  // first a building whose outline takes no pitched roof (a block around a courtyard): its controls offer the height only
  const block = await findBuilding(page, false);
  if (block) {
    await page.mouse.click(block.x, block.y);
    await page.waitForFunction(() => /pin=/.test(location.hash), null, { timeout: 5000 }).catch(() => undefined);
    await page.click('#notice-actions .btn:nth-child(2)');
    const there = await page.evaluate(() => window.__yourPlace.pinned());
    expect(
      (await page.isVisible('#fix')) && there && !there.canRoof && (await page.isDisabled('#fix-roof [data-value="gabled"]')) && (await page.isVisible('#fix-no-roof')) && (await page.isDisabled('#fix-reset')),
      'where a pitched roof doesn’t fit the outline, the controls say so and offer the height only',
    );
    await page.click('#fix-done');
    // not a double-click with the next one
    await page.waitForTimeout(700);
  }
  const hashBefore = await page.evaluate(() => location.hash);
  const spot = await findBuilding(page, true);
  expect(!!spot, 'a building can be picked under the cursor');
  await page.mouse.click(spot.x, spot.y);
  await page.waitForFunction((before) => /pin=/.test(location.hash) && location.hash !== before, hashBefore, { timeout: 5000 }).catch(() => undefined);
  const pin = await page.evaluate(() => window.__yourPlace.pin());
  expect(pin?.marked && Math.hypot(pin.e - spot.e, pin.n - spot.n) < 1, 'clicking a building moves the pin onto it and marks it');
  expect(/^Pin moved to this building/.test((await page.evaluate(() => window.__yourPlace.notice())) ?? ''), 'a notice confirms the pin and offers “Centre here”');
  expect(/pin=48\.\d{5},9\.\d{5}/.test(await page.evaluate(() => location.hash)), 'the link carries the pin as coordinates');
  await settle(page, 1200);
  await shot(page, '04b-pinned-building');
  await page.mouse.move(spot.x, spot.y);
  await page.mouse.down();
  await page.mouse.move(spot.x + 140, spot.y + 10, { steps: 8 });
  await page.mouse.up();
  const pinAfterDrag = await page.evaluate(() => window.__yourPlace.pin());
  expect(pinAfterDrag && Math.abs(pinAfterDrag.e - pin.e) < 1e-6 && Math.abs(pinAfterDrag.n - pin.n) < 1e-6, 'dragging turns the model but leaves the pin');

  // height and roof: the notice's second button opens the controls for the pinned building
  // (once the drag has come to rest: the link is only written when the camera stands still)
  await still(page);
  const mapped = await page.evaluate(() => window.__yourPlace.pinned());
  await page.click('#notice-actions .btn:nth-child(2)');
  expect((await page.isVisible('#fix')) && !(await page.isVisible('#notice')), 'the pin’s notice offers “Height and roof” and opens its controls');
  expect(Math.abs(Number(await page.inputValue('#fix-height')) - mapped.height) < 0.26 && /\d m · about \d+ floors?/.test(await page.textContent('#fix-height-out')), `the controls start at the building’s height (${await page.textContent('#fix-height-out')})`);
  for (let k = 0; k < 4; k++) await page.click('#fix-higher');
  await page.click('#fix-roof [data-value="gabled"]');
  // the height follows the slider a frame later, and the link a moment after that
  await page.waitForFunction(() => /fx=[^&]*,\d+(\.\d)?,g(&|$)/.test(location.hash), null, { timeout: 15000 }).catch(() => undefined);
  const raised = await page.evaluate(() => window.__yourPlace.pinned());
  expect(Math.abs(raised.height - Number(await page.inputValue('#fix-height'))) < 0.06 && raised.height > mapped.height + 1 && raised.fixes.length === 1, `“Higher” raises the pinned building (${mapped.height.toFixed(1)} → ${raised.height.toFixed(1)} m)`);
  expect(/fx=48\.\d{6},9\.\d{6},\d+(\.\d)?,g(&|$)/.test(await page.evaluate(() => location.hash)), 'the link carries the building’s new height and its gabled roof');
  expect((await page.isVisible('#fix-turn')) && (await page.getAttribute('#fix-roof [data-value="gabled"]', 'aria-checked')) === 'true', 'a gabled roof can be turned');
  await page.click('#fix-turn');
  await page.waitForFunction(() => /fx=.*,x(&|$)/.test(location.hash), null, { timeout: 5000 }).catch(() => undefined);
  expect(/fx=[^&]*,x(&|$)/.test(await page.evaluate(() => location.hash)), '“Turn the roof” puts the ridge across');
  await page.click('#fix-turn');
  expect(/osm-simple3d-editor\/#19\/48\.\d+\/9\.\d+$/.test(await page.getAttribute('#fix-osm', 'href')), 'the controls link to the same spot in the 3D editor for OpenStreetMap');
  await settle(page, 1200);
  await shot(page, '04c-height-and-roof');
  await page.click('#fix-done');
  expect(!(await page.isVisible('#fix')), '“Done” closes the controls');
  const slideFrom = await page.evaluate(() => window.__yourPlace.camera());
  await page.focus('#scene');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowUp');
  await page
    .waitForFunction((b) => { const c = window.__yourPlace.camera(); return Math.hypot(c.targetE - b.targetE, c.targetN - b.targetN) > 50; }, slideFrom, { timeout: 15000 })
    .catch(() => undefined);
  const slideTo = await page.evaluate(() => window.__yourPlace.camera());
  expect(Math.hypot(slideTo.targetE - slideFrom.targetE, slideTo.targetN - slideFrom.targetN) > 50, 'Shift + arrow keys slide the model');

  // share + poster
  await page.click('#share-btn');
  await page.waitForSelector('#share-dialog[open]');
  const shareUrl = await page.inputValue('#share-url');
  expect(shareUrl.includes('#lat='), 'share dialog shows the link');
  await shot(page, '05-share-dialog');
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('#poster-btn')]);
  const posterPath = join(out, '06-poster.png');
  await download.saveAs(posterPath);
  const posterSize = statSync(posterPath).size;
  expect(posterSize > 200000, `poster PNG downloaded (${download.suggestedFilename()}, ${Math.round(posterSize / 1024)} KB)`);

  // the street map poster: the same square from straight above, in its own colours
  await page.click('#share-btn');
  await page.waitForSelector('#share-dialog[open]');
  expect(/terrain/.test(await page.inputValue('#print-meta')) && !(await page.isVisible('#map-poster')), 'the poster is the 3D view unless chosen otherwise');
  /** How many pixels of the preview have each of these colours (within a few steps), and its top left pixel. */
  const previewColours = (colours) =>
    page.evaluate(async (colours) => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const c = document.querySelector('#map-preview');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      const rgb = colours.map((hex) => [1, 3, 5].map((k) => Number.parseInt(hex.slice(k, k + 2), 16)));
      const counts = colours.map(() => 0);
      for (let i = 0; i < d.length; i += 4)
        rgb.forEach((want, k) => {
          if (Math.abs(d[i] - want[0]) + Math.abs(d[i + 1] - want[1]) + Math.abs(d[i + 2] - want[2]) < 12) counts[k]++;
        });
      return { counts, corner: `#${[d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`, size: [c.width, c.height] };
    }, colours);
  await page.click('#poster-style-group [data-value="map"]');
  // paper, main roads, water, buildings, and the dot on the pinned house
  const warmMap = await previewColours(['#f4ebdc', '#83341b', '#b3c8c8', '#e8d9c2', '#d9481a']);
  expect(
    (await page.isVisible('#map-preview')) && warmMap.corner === '#f4ebdc' && warmMap.counts[1] > 800 && warmMap.counts[2] > 3000 && warmMap.counts[3] > 3000 && warmMap.counts[4] > 20,
    `“Street map” shows a preview in warm colours: roads, water, buildings and the pinned house (${warmMap.counts.join(', ')} pixels)`,
  );
  const streetMapMeta = await page.inputValue('#print-meta');
  expect(/° N, .*° E/.test(streetMapMeta) && /2 × 2 km/.test(streetMapMeta) && !/terrain/.test(streetMapMeta), `the street map’s small line leaves the terrain out (${streetMapMeta.replace(/\s+/g, ' ')})`);
  await page.click('#map-palette-group [data-value="night"]');
  const nightMap = await previewColours(['#0f1a2a', '#ecd39b', '#1f3654']);
  expect(nightMap.corner === '#0f1a2a' && nightMap.counts[1] > 800 && nightMap.counts[2] > 3000, 'the colours can be changed: “Night” is dark paper with light roads');
  await shot(page, '06b-street-map');
  const [streetMapDownload] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('#poster-btn')]);
  const streetMapPath = join(out, '06c-street-map.png');
  await streetMapDownload.saveAs(streetMapPath);
  const streetMapPng = readFileSync(streetMapPath);
  expect(
    /-2km-map\.png$/.test(streetMapDownload.suggestedFilename()) && streetMapPng.readUInt32BE(16) === 3200 && streetMapPng.readUInt32BE(20) === 4000 && streetMapPng.length > 150000,
    `the street map poster downloads at print size (${streetMapDownload.suggestedFilename()}, ${streetMapPng.readUInt32BE(16)} × ${streetMapPng.readUInt32BE(20)} px, ${Math.round(streetMapPng.length / 1024)} KB)`,
  );
  await page.click('#share-btn');
  await page.waitForSelector('#share-dialog[open]');
  expect(
    (await page.getAttribute('#poster-style-group [data-value="map"]', 'aria-checked')) === 'true' && (await page.getAttribute('#map-palette-group [data-value="night"]', 'aria-checked')) === 'true' && /"map".*"night"/.test(await page.evaluate(() => localStorage.getItem('yp:poster'))),
    'the choice of poster and colours is remembered',
  );
  // back to the 3D view for the rest of the run
  await page.click('#map-palette-group [data-value="warm"]');
  await page.click('#poster-style-group [data-value="view"]');
  expect(/terrain/.test(await page.inputValue('#print-meta')) && !(await page.isVisible('#map-poster')), 'back on “3D view”, the small line names the terrain again');
  await page.keyboard.press('Escape');

  // the poster's small line: the coordinates by default, replaceable
  await page.click('#share-btn');
  await page.waitForSelector('#share-dialog[open]');
  expect(/° N, .*° E/.test(await page.inputValue('#print-meta')), 'the poster line shows the coordinates by default');
  await page.fill('#print-meta', 'Which city?');
  const [ownLinePoster] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('#poster-btn')]);
  expect(statSync(await ownLinePoster.path()).size > 200000, 'a poster with its own small line downloads');
  await page.click('#share-btn');
  await page.waitForSelector('#share-dialog[open]');
  expect((await page.inputValue('#print-meta')) === 'Which city?', 'the replaced poster line stays');
  await page.fill('#print-meta', '');
  await page.keyboard.press('Escape');

  // 3D print file: a binary STL of the chosen size in millimetres
  await page.click('#share-btn');
  await page.waitForSelector('#share-dialog[open]');
  await page.click('#print-size-group [data-value="100"]');
  expect(/^1:20,000 · terrain ×3\.0$/.test(await page.textContent('#print-note')), 'print size shows its scale and exaggeration');
  // a print file, and its size: x, y, z extents in mm
  const stlBounds = (data) => {
    const count = data.readUInt32LE(80);
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < count; k++)
      for (let q = 0; q < 9; q++) {
        const v = data.readFloatLE(84 + k * 50 + 12 + q * 4);
        lo[q % 3] = Math.min(lo[q % 3], v);
        hi[q % 3] = Math.max(hi[q % 3], v);
      }
    return { count, lo, hi, size: [0, 1, 2].map((a) => hi[a] - lo[a]), whole: data.length === 84 + 50 * count };
  };
  const printFile = async (name) => {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('#stl-btn')]);
    const path = join(out, name);
    await dl.saveAs(path);
    const data = readFileSync(path);
    const count = data.readUInt32LE(80);
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < count; k++)
      for (let q = 0; q < 9; q++) {
        const v = data.readFloatLE(84 + k * 50 + 12 + q * 4);
        lo[q % 3] = Math.min(lo[q % 3], v);
        hi[q % 3] = Math.max(hi[q % 3], v);
      }
    return { dl, data, count, lo, hi, size: [0, 1, 2].map((a) => hi[a] - lo[a]) };
  };
  /** Edges not used exactly once each way: 0 for a print of closed shells. */
  const openEdges = ({ data, count }) => {
    const seen = new Map();
    const at = (k, v) => [0, 1, 2].map((q) => data.readFloatLE(84 + k * 50 + 12 + v * 12 + q * 4)).join(',');
    for (let k = 0; k < count; k++) {
      const v = [at(k, 0), at(k, 1), at(k, 2)];
      for (let e = 0; e < 3; e++) {
        const d = `${v[e]}>${v[(e + 1) % 3]}`;
        seen.set(d, (seen.get(d) ?? 0) + 1);
      }
    }
    let open = 0;
    for (const [d, n] of seen) {
      const [a, b] = d.split('>');
      if (n !== 1 || seen.get(`${b}>${a}`) !== 1) open++;
    }
    return open;
  };
  expect((await page.inputValue('#print-title')).length > 0, 'the title field starts with the place name');
  const plain = await printFile('06b-model.stl');
  expect(plain.data.length === 84 + 50 * plain.count && plain.count > 50000, `STL downloaded (${plain.dl.suggestedFilename()}, ${plain.count} triangles, ${(plain.data.length / 1048576).toFixed(1)} MB)`);
  expect(
    /-10cm\.stl$/.test(plain.dl.suggestedFilename()) && Math.abs(plain.size[0] - 100) < 0.01 && plain.size[1] > 105 && plain.size[1] < 120 && Math.abs(plain.lo[2] + 3) < 1e-4 && plain.hi[2] > 5,
    `STL is 100 mm wide on a 3 mm base, with the title ledge in front (${plain.size.map((v) => v.toFixed(2)).join(' × ')} mm)`,
  );
  expect(/^Saved: 10 × 1\d(\.\d)? cm with the title strip at 1:20,000/.test(await page.textContent('#share-msg')), 'the dialog confirms the print file and its ledge');
  expect(/Water sunk 1 mm\./.test(await page.textContent('#share-msg')), 'the river in the test city is sunk 1 mm in the print');
  // your own title and a second line make the ledge deeper and name the file
  await page.fill('#print-title', 'Our first home');
  await page.fill('#print-subtitle', 'Where we met · June 2019');
  const titled = await printFile('06c-titled.stl');
  expect(/^your-place-our-first-home-2km-10cm\.stl$/.test(titled.dl.suggestedFilename()) && titled.size[1] > plain.size[1] + 3, `your own title names the file and adds a second line (${titled.dl.suggestedFilename()}, ${titled.size[1].toFixed(1)} mm deep)`);
  // without the ledge: the plain square again
  await page.uncheck('#print-ledge');
  await page.uncheck('#print-water');
  const bare = await printFile('06d-no-ledge.stl');
  expect(!/Water sunk/.test(await page.textContent('#share-msg')), 'without the tick the water stays level');
  await page.check('#print-water');
  expect(Math.abs(bare.size[0] - 100) < 0.01 && Math.abs(bare.size[1] - 100) < 0.01, `without the title the print is the plain square (${bare.size.map((v) => v.toFixed(2)).join(' × ')} mm)`);
  // raised roads and parks: their own pieces on the terrain, and the dialog says so
  await page.click('#print-roads-group [data-value="raised"]');
  await page.check('#print-green');
  const painted = await printFile('06h-roads-green.stl');
  const paintedMsg = await page.textContent('#share-msg');
  expect(
    /Roads raised 0\.4 mm\./.test(paintedMsg) && painted.count > bare.count + 1000 && Math.abs(painted.size[0] - 100) < 0.01 && Math.abs(painted.size[1] - 100) < 0.01,
    `raised roads add ${painted.count - bare.count} triangles and stay inside the square (${painted.size.map((v) => v.toFixed(2)).join(' × ')} mm)`,
  );
  expect(/Parks and woods raised 0\.6 mm\./.test(paintedMsg), 'the park and the forest in the test city are raised');
  expect(openEdges(painted) === 0, `the print with raised roads and parks is closed shells (${openEdges(painted)} open edges)`);
  // sunken roads: cut into the ground instead, still one closed print inside the square
  await page.click('#print-roads-group [data-value="sunk"]');
  const sunk = await printFile('06i-roads-sunk.stl');
  const sunkMsg = await page.textContent('#share-msg');
  expect(
    /Roads sunk 0\.6 mm\./.test(sunkMsg) && sunk.count > bare.count + 1000 && Math.abs(sunk.size[0] - 100) < 0.01 && Math.abs(sunk.size[1] - 100) < 0.01 && Math.abs(sunk.lo[2] + 3) < 1e-4,
    `sunken roads add ${sunk.count - bare.count} triangles and keep the square and its base (${sunk.size.map((v) => v.toFixed(2)).join(' × ')} mm, “${sunkMsg.trim()}”)`,
  );
  expect(openEdges(sunk) === 0, `the print with sunken roads is closed (${openEdges(sunk)} open edges)`);
  // the same in colour: a 3MF whose triangles carry the filament for buildings, roads and water
  await page.check('#print-colour');
  expect((await page.textContent('#stl-btn')).includes('3MF') && (await page.isVisible('#colour-plan')), 'the colour tick turns the button into a 3MF download and shows a filament for each part');
  await page.locator('#colour-plan').scrollIntoViewIfNeeded();
  await shot(page, '06j-colour-option');
  /** The colour file: its paint codes by count, triangles and open edges (0 when every shell is closed). */
  const colourFile = async (name) => {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('#stl-btn')]);
    const path = join(out, name);
    await dl.saveAs(path);
    const zip = readFileSync(path);
    const files = new Map();
    for (let p = 0; zip.readUInt32LE(p) === 0x04034b50; ) {
      const size = zip.readUInt32LE(p + 18);
      const nameLen = zip.readUInt16LE(p + 26);
      const body = zip.subarray(p + 30 + nameLen, p + 30 + nameLen + size);
      files.set(zip.toString('utf8', p + 30, p + 30 + nameLen), zip.readUInt16LE(p + 8) === 8 ? inflateRawSync(body) : body);
      p += 30 + nameLen + size;
    }
    const model = files.get('3D/3dmodel.model')?.toString('utf8') ?? '';
    const paints = {};
    for (const m of model.matchAll(/paint_color="([0-9A-F]+)"/g)) paints[m[1]] = (paints[m[1]] ?? 0) + 1;
    const tris = [...model.matchAll(/<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"/g)].map((m) => [m[1], m[2], m[3]]);
    const seen = new Map();
    for (const v of tris) for (let e = 0; e < 3; e++) seen.set(`${v[e]}>${v[(e + 1) % 3]}`, (seen.get(`${v[e]}>${v[(e + 1) % 3]}`) ?? 0) + 1);
    let open = 0;
    for (const [d, n] of seen) {
      const [a, b] = d.split('>');
      if (n !== 1 || seen.get(`${b}>${a}`) !== 1) open++;
    }
    return { dl, zip, files, paints, tris: tris.length, open };
  };
  {
    const c = await colourFile('06j-colour.3mf');
    expect(
      /-10cm\.3mf$/.test(c.dl.suggestedFilename()) && c.files.has('[Content_Types].xml') && c.paints['8'] > 1000 && c.paints['0C'] > 1000 && c.paints['1C'] > 100 && !c.paints['2C'] && c.open === 0,
      `colour 3MF saved (${c.dl.suggestedFilename()}, ${(c.zip.length / 1048576).toFixed(1)} MB, ${c.tris} triangles: ${c.paints['8']} buildings, ${c.paints['0C']} roads, ${c.paints['1C']} water, parks and woods like the ground, ${c.open} open edges)`,
    );
    expect(/In colour: filament 1 ground \+ parks and woods, 2 buildings and title, 3 roads, 4 water\./.test(await page.textContent('#share-msg')), 'the dialog lists the filaments');
    // parks on the water's filament: still four filaments
    await page.selectOption('#fil-green', '4');
    const four = await colourFile('06j-colour-parks-on-4.3mf');
    expect(
      !four.paints['2C'] && four.paints['1C'] > c.paints['1C'] && four.open === 0 && /filament 1 ground, 2 buildings and title, 3 roads, 4 water \+ parks and woods\./.test(await page.textContent('#share-msg')),
      `parks can share a filament with the water (${four.paints['1C']} triangles on filament 4, none on 5)`,
    );
    await page.selectOption('#fil-green', '1');
    // level roads in colour: painted flush with the ground
    await page.click('#print-roads-group [data-value="level"]');
    const level = await colourFile('06k-colour-level-roads.3mf');
    expect(
      level.paints['0C'] > 1000 && level.open === 0 && /Roads level with the ground, painted\./.test(await page.textContent('#share-msg')),
      `level roads are painted in colour (${level.paints['0C']} road triangles, ${level.open} open edges, ${(level.zip.length / 1048576).toFixed(1)} MB)`,
    );
    await page.click('#print-roads-group [data-value="sunk"]');
  }
  await page.uncheck('#print-colour');
  await page.click('#print-roads-group [data-value="level"]');
  await page.uncheck('#print-green');
  await page.check('#print-ledge');
  // tiles: 2 × 2 pieces of 10 cm in a ZIP, with the title ledge as its own piece
  const setTiles = (n) =>
    page.$eval('#tiles-range', (el, v) => {
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, n);
  await setTiles(8);
  expect((await page.textContent('#tiles-out')) === '8 × 8 tiles' && /^64 tiles, 80 × 80 cm in all · 1:2,500/.test(await page.textContent('#print-note')), `tiles go up to 8 × 8 (“${await page.textContent('#print-note')}”)`);
  await setTiles(2);
  expect(/^4 tiles, 20 × 20 cm in all · 1:10,000 · terrain ×3\.0$/.test(await page.textContent('#print-note')), `the tile choice shows the size in all and the scale (“${await page.textContent('#print-note')}”)`);
  const [zdl] = await Promise.all([page.waitForEvent('download', { timeout: 180000 }), page.click('#stl-btn')]);
  const zpath = join(out, '06f-tiles.zip');
  await zdl.saveAs(zpath);
  const zip = readFileSync(zpath);
  const files = {};
  {
    const end = zip.length - 22;
    let p = zip.readUInt32LE(end + 16);
    for (let k = 0; k < zip.readUInt16LE(end + 10); k++) {
      const nameLen = zip.readUInt16LE(p + 28);
      const size = zip.readUInt32LE(p + 24);
      const local = zip.readUInt32LE(p + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26);
      files[zip.subarray(p + 46, p + 46 + nameLen).toString()] = zip.subarray(start, start + size);
      p += 46 + nameLen;
    }
  }
  const names = Object.keys(files).sort();
  expect(
    zdl.suggestedFilename() === 'your-place-our-first-home-2km-2x2-tiles-10cm.zip' && names.join() === 'README.txt,tile-A1.stl,tile-A2.stl,tile-B1.stl,tile-B2.stl,title.stl',
    `the tiles download as a ZIP: four tiles, the title ledge and a note (${zdl.suggestedFilename()}: ${names.join(', ')})`,
  );
  const tileSizes = ['A1', 'A2', 'B1', 'B2'].map((t) => stlBounds(files[`tile-${t}.stl`]));
  expect(
    tileSizes.every((b) => b.whole && b.count > 5000 && Math.abs(b.size[0] - 100) < 0.01 && Math.abs(b.size[1] - 100) < 0.01 && Math.abs(b.lo[2] + 3) < 1e-4),
    `each tile is 100 × 100 mm on the same 3 mm base (${tileSizes.map((b) => b.size.map((v) => v.toFixed(1)).join('×')).join(', ')})`,
  );
  expect(/A1 is the north-west corner/.test(files['README.txt'].toString()) && /sits 1 mm below the land/.test(files['README.txt'].toString()), 'the note in the ZIP explains how the tiles go together and that the water is sunk');
  expect(/^Saved: 4 tiles of 10 cm, 20 × 20 cm in all, and the title strip as its own piece, at 1:10,000/.test(await page.textContent('#share-msg')), 'the dialog confirms the tiles');
  // the largest split, in the browser: 64 tiles in one ZIP
  await setTiles(8);
  const t8 = Date.now();
  const [z8] = await Promise.all([page.waitForEvent('download', { timeout: 300000 }), page.click('#stl-btn')]);
  const z8path = join(out, '06g-tiles-8x8.zip');
  await z8.saveAs(z8path);
  const zip8 = readFileSync(z8path);
  const n8 = zip8.readUInt16LE(zip8.length - 22 + 10);
  expect(n8 === 66 && /-8x8-tiles-10cm\.zip$/.test(z8.suggestedFilename()), `8 × 8 tiles download in ${((Date.now() - t8) / 1000).toFixed(0)} s: ${n8} files, ${(zip8.length / 1048576).toFixed(1)} MB`);
  await setTiles(1);
  // the poster carries the title and the second line too
  const [titledPoster] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('#poster-btn')]);
  expect(titledPoster.suggestedFilename() === 'your-place-our-first-home-2km.png', `the poster uses your own title (${titledPoster.suggestedFilename()})`);
  await titledPoster.saveAs(join(out, '06e-titled-poster.png'));
  await page.click('#share-btn');
  await page.keyboard.press('Escape');

  // reload from the link: same view
  const p2 = await desktop.newPage();
  watchConsole(p2, 'reload');
  await p2.goto(base + new URL(shareUrl).hash);
  const t2 = await waitStage(p2, ['ready', 'error']);
  const s2 = await p2.evaluate(() => window.__yourPlace.state());
  expect(t2.stage === 'ready', 'shared link rebuilds the model');
  await p2.waitForTimeout(2800);
  expect(!/shared with you/.test((await p2.evaluate(() => window.__yourPlace.notice())) ?? ''), 'your own link opens without the “make your own” invitation');
  expect(s2.contours === true && s2.style === 'ramp' && Math.abs(s2.exaggeration - 3) < 1e-6, 'shared link restores settings');
  expect(/Mitte|Stuttgart/.test(await p2.textContent('#place-title')), 'shared link resolves a neighbourhood name');
  const pin2 = await p2.evaluate(() => window.__yourPlace.pin());
  expect(pin2?.marked && Math.hypot(pin2.e - pin.e, pin2.n - pin.n) < 2, 'shared link puts the pin back on the same building');
  const fixed2 = await p2.evaluate(() => ({ b: window.__yourPlace.pinned(), fixes: window.__yourPlace.state().fixes }));
  expect(fixed2.b && Math.abs(fixed2.b.height - raised.height) < 0.06 && fixed2.b.fixes.length === 1 && fixed2.fixes[0]?.roof === 'gabled', `shared link shows the building as it was corrected (${fixed2.b?.height} m, ${fixed2.fixes[0]?.roof})`);
  // "Centre here": a new square around the pinned building
  const spot2 = await findBuilding(p2);
  await p2.mouse.click(spot2.x, spot2.y);
  await p2.waitForFunction(() => /^Pin moved/.test(window.__yourPlace.notice() ?? ''), null, { timeout: 5000 }).catch(() => undefined);
  const wanted = await p2.evaluate(() => window.__yourPlace.state().pin);
  await p2.click('#notice-actions .btn-primary');
  await p2
    .waitForFunction((w) => { const yp = window.__yourPlace; const c = yp.state().center; return c && Math.abs(c.lat - w.lat) < 1e-9 && yp.stage === 'ready'; }, wanted, { timeout: 120000 })
    .catch(() => undefined);
  const centred = await p2.evaluate(() => ({ c: window.__yourPlace.state().center, pin: window.__yourPlace.pin() }));
  expect(
    centred.c && Math.abs(centred.c.lat - wanted.lat) < 1e-9 && Math.abs(centred.c.lon - wanted.lon) < 1e-9 && centred.pin?.marked && Math.hypot(centred.pin.e, centred.pin.n) < 0.01,
    '“Centre here” builds a new square around the pinned building',
  );
  // double-click: pin a spot and load the area around it in one go
  await settle(p2, 800);
  const spot3 = await findBuilding(p2);
  const before3 = await p2.evaluate(() => window.__yourPlace.state().center);
  if (spot3) await p2.mouse.dblclick(spot3.x, spot3.y);
  await p2
    .waitForFunction((b) => { const yp = window.__yourPlace; const c = yp.state().center; const pin = yp.state().pin; return c && pin && Math.abs(c.lat - pin.lat) < 1e-9 && Math.abs(c.lat - b.lat) + Math.abs(c.lon - b.lon) > 1e-6 && yp.stage === 'ready'; }, before3, { timeout: 120000 })
    .catch(() => undefined);
  const after3 = await p2.evaluate(() => ({ c: window.__yourPlace.state().center, pin: window.__yourPlace.state().pin }));
  expect(!!spot3 && !!after3.pin && Math.abs(after3.c.lat - after3.pin.lat) < 1e-9 && Math.abs(after3.c.lat - before3.lat) + Math.abs(after3.c.lon - before3.lon) > 1e-6, 'double-clicking a spot loads the area around it');
  // the mouse hint: shown on a computer until it's closed
  expect(await p2.isVisible('#mouse-hint'), 'a computer shows how to turn, slide and move the area');
  await p2.click('#mouse-hint-close');
  expect(!(await p2.isVisible('#mouse-hint')), 'the mouse hint closes');
  await p2.close();

  // map tiles down → Overpass fallback still builds the model
  tilesMode = 'fail';
  const pf = await desktop.newPage();
  watchConsoleLenient(pf, 'tiles-down');
  await pf.goto(`${base}#lat=48.7765&lon=9.1772&km=1&ex=1.5`);
  const tf = await waitStage(pf, ['ready', 'error']);
  expect(tf.stage === 'ready' && (await pf.evaluate(() => window.__yourPlace.source)) === 'overpass' && tf.stats.buildings > 100, 'map tiles down → falls back to Overpass and still builds');
  await pf.close();

  // failure path: both sources down → terrain still shows, retry offered
  overpassMode = 'fail';
  const p3 = await desktop.newPage();
  p3.on('pageerror', (e) => failures.push(`[failure] page error: ${e.message}`));
  // a different spot than the fallback test above, whose Overpass answers are cached by now
  await p3.goto(`${base}#lat=48.7800&lon=9.1820&km=1&ex=1.5`);
  const t3 = await waitStage(p3, ['error', 'ready']);
  expect(t3.stage === 'error', 'Overpass outage is reported');
  expect(await p3.isVisible('#status .retry'), 'a Retry button is offered');
  await settle(p3, 1500);
  await shot(p3, '07-overpass-down');
  overpassMode = 'ok';
  tilesMode = 'ok';
  await p3.click('#status .retry');
  const t3b = await waitStage(p3, ['ready'], 180000);
  expect(t3b.stage === 'ready', 'Retry recovers once Overpass answers');
  await p3.close();
  // ---------------- a bigger map: neighbouring squares print as pieces that meet at the seam
  const bm = await desktop.newPage();
  watchConsole(bm, 'bigger map');
  await bm.goto(`${base}#lat=48.77650&lon=9.17720&km=1&ex=1.5`);
  await waitStage(bm, ['ready', 'error']);
  await bm.click('#share-btn');
  await bm.click('#print-size-group [data-value="100"]');
  await bm.locator('#series').scrollIntoViewIfNeeded();
  await shot(bm, '12b-bigger-map-folded');
  expect(!(await bm.isVisible('#series-start')), 'the bigger map is folded away until asked for');
  await bm.click('#series summary');
  await bm.click('#series-start');
  await bm.waitForFunction(() => /ser=/.test(location.hash) && window.__yourPlace.stage === 'ready', null, { timeout: 120000 }).catch(() => undefined);
  const ser0 = await bm.evaluate(() => ({ s: window.__yourPlace.state().series, min: window.__yourPlace.stats()?.minElev }));
  expect(
    ser0.s && ser0.s.i === 0 && ser0.s.j === 0 && ser0.s.mm === 100 && ser0.s.ref <= ser0.min - 20 && ser0.s.ref % 10 === 0,
    `starting a bigger map fixes the print size and a base below the ground around (base ${ser0.s?.ref} m, lowest here ${ser0.min?.toFixed?.(0)} m)`,
  );
  expect(await bm.isDisabled('#ex-range'), 'the terrain exaggeration is fixed for the bigger map');
  const printSquare = async (file) => {
    if (!(await bm.isVisible('#share-dialog'))) await bm.click('#share-btn');
    const [dl] = await Promise.all([bm.waitForEvent('download', { timeout: 120000 }), bm.click('#stl-btn')]);
    const path = join(out, file);
    await dl.saveAs(path);
    return { name: dl.suggestedFilename(), data: readFileSync(path) };
  };
  /** Highest point of the terrain block along one edge (x in mm), by position along it. */
  const edge = (data, x) => {
    const top = new Map();
    const count = data.readUInt32LE(80);
    for (let k = 0; k < count; k++)
      for (let q = 0; q < 3; q++) {
        const o = 84 + k * 50 + 12 + q * 12;
        if (Math.abs(data.readFloatLE(o) - x) > 0.001) continue;
        const y = data.readFloatLE(o + 4).toFixed(2);
        top.set(y, Math.max(top.get(y) ?? -Infinity, data.readFloatLE(o + 8)));
      }
    return top;
  };
  const sqA = await printSquare('12a-square-E0-N0.stl');
  expect((await bm.isDisabled('#print-ledge')) && !(await bm.isChecked('#print-ledge')), 'a square of a bigger map has no title strip');
  await bm.click('#series-e');
  await bm.waitForFunction(() => window.__yourPlace.state().series?.i === 1 && window.__yourPlace.stage === 'ready', null, { timeout: 120000 }).catch(() => undefined);
  expect(/square E1 N0/.test(await bm.textContent('#place-meta')), `the next square says where it is (“${await bm.textContent('#place-meta')}”)`);
  const sqB = await printSquare('12b-square-E1-N0.stl');
  expect(/-E0-N0-10cm\.stl$/.test(sqA.name) && /-E1-N0-10cm\.stl$/.test(sqB.name), `the files say where each square goes (${sqA.name}, ${sqB.name})`);
  const east = edge(sqA.data, 50);
  const west = edge(sqB.data, -50);
  const shared = [...east.keys()].filter((y) => west.has(y));
  const worst = Math.max(...shared.map((y) => Math.abs(east.get(y) - west.get(y))));
  expect(shared.length > 200 && worst < 0.02, `the two squares meet at the seam: ${shared.length} points along it, at most ${worst.toFixed(4)} mm apart`);
  // the link reopens the same square of the same map
  const serHash = await bm.evaluate(() => location.hash);
  const serCenter = await bm.evaluate(() => window.__yourPlace.state().center);
  const bm2 = await desktop.newPage();
  watchConsole(bm2, 'bigger map link');
  await bm2.goto(base + serHash);
  await waitStage(bm2, ['ready', 'error']);
  const back = await bm2.evaluate(() => window.__yourPlace.state());
  expect(back.series?.i === 1 && back.series?.ref === ser0.s.ref && Math.abs(back.center.lat - serCenter.lat) < 1e-9 && Math.abs(back.center.lon - serCenter.lon) < 1e-9, 'the link reopens the same square of the same bigger map');
  await bm2.close();
  // the whole map at once: 2 × 2 squares, built one after another into one ZIP
  if (!(await bm.isVisible('#share-dialog'))) await bm.click('#share-btn');
  await bm.click('#series-block [data-value="2"]');
  await bm.locator('#series-all-btn').scrollIntoViewIfNeeded();
  await shot(bm, '12c-bigger-map-panel');
  const [mapDl] = await Promise.all([bm.waitForEvent('download', { timeout: 300000 }), bm.click('#series-all-btn')]);
  const mapPath = join(out, '12c-map-2x2.zip');
  await mapDl.saveAs(mapPath);
  const mapZip = readFileSync(mapPath);
  const mapFiles = mapZip.readUInt16LE(mapZip.length - 22 + 10);
  const mapText = mapZip.toString('latin1');
  expect(
    /-map-2x2-10cm\.zip$/.test(mapDl.suggestedFilename()) && mapFiles === 5 && ['E1-N0', 'E2-N0', 'E1-N1', 'E2-N1'].every((l) => mapText.includes(`square-${l}.stl`)) && mapText.includes('E1 N1 | E2 N1'),
    `“Download the whole map” saves 2 × 2 squares and a layout note in one ZIP (${mapDl.suggestedFilename()}, ${mapFiles} files, ${(mapZip.length / 1048576).toFixed(1)} MB)`,
  );
  // the same in colour, with level roads painted: a 3MF per square
  if (!(await bm.isVisible('#share-dialog'))) await bm.click('#share-btn');
  await bm.check('#print-colour');
  await bm.click('#print-roads-group [data-value="level"]');
  const [colourMapDl] = await Promise.all([bm.waitForEvent('download', { timeout: 300000 }), bm.click('#series-all-btn')]);
  const colourMapPath = join(out, '12d-map-2x2-colour.zip');
  await colourMapDl.saveAs(colourMapPath);
  const colourMap = readFileSync(colourMapPath).toString('latin1');
  expect(
    ['E1-N0', 'E2-N0', 'E1-N1', 'E2-N1'].every((l) => colourMap.includes(`square-${l}.3mf`)) && /painted for multi-colour printing/.test(colourMap) && /level with the ground, painted/.test(colourMap),
    `the whole map in colour is a 3MF per square, with level roads painted (${(colourMap.length / 1048576).toFixed(1)} MB)`,
  );
  await bm.uncheck('#print-colour');
  if (!(await bm.isVisible('#share-dialog'))) await bm.click('#share-btn');
  await bm.click('#series-stop');
  expect(!(await bm.evaluate(() => window.__yourPlace.state().series)) && !(await bm.isDisabled('#ex-range')) && !(await bm.isDisabled('#print-ledge')), 'leaving the bigger map frees the settings again');
  await bm.close();

  await desktop.close();

  // ---------------- villages: postcode search and empty squares
  const vctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await routeAll(vctx);
  const vp = await vctx.newPage();
  watchConsole(vp, 'village');
  await vp.goto(base);
  await vp.fill('#search-input', '84999');
  await vp.waitForSelector('#suggestions li[role="option"]');
  expect(/Postcode area/.test(await vp.textContent('#suggestions')), 'suggestions say what each result is ("Postcode area")');
  await vp.keyboard.press('ArrowDown');
  await vp.keyboard.press('Enter');
  await vp.waitForFunction((d) => { const s = window.__yourPlace.state(); return s.center && Math.abs(s.center.lat - d.lat) < 1e-4; }, VILLAGE, { timeout: 30000 }).catch(() => undefined);
  await waitStage(vp, ['ready', 'error']);
  const vs = await vp.evaluate(() => window.__yourPlace.state());
  expect(Math.abs(vs.center.lat - VILLAGE.lat) < 1e-4 && Math.abs(vs.center.lon - VILLAGE.lon) < 1e-4, 'a postcode search builds the model around its village, not the postcode area’s middle');
  expect(/Kleinfelde/.test(await vp.textContent('#place-title')) && /Postcode 84999/.test(await vp.textContent('#place-meta')), 'title names the village and keeps the postcode as context');
  expect((await vp.evaluate(() => window.__yourPlace.notice())) === null, 'no empty-square notice when there are buildings');
  await vp.close();

  const rp = await vctx.newPage();
  watchConsole(rp, 'rural');
  await rp.goto(`${base}#lat=${RURAL.lat}&lon=${RURAL.lon}&km=1&ex=2`);
  await waitStage(rp, ['ready', 'error']);
  await rp.waitForFunction(() => window.__yourPlace.notice(), null, { timeout: 20000 }).catch(() => undefined);
  const offer = await rp.evaluate(() => window.__yourPlace.notice());
  expect(/^No buildings are mapped here\. Kleinfelde \(village\) is \d\.\d km north-east\.$/.test(offer ?? ''), `an empty square offers the nearest village outside it (“${offer}”)`);
  expect(/No buildings are mapped in this square/.test(await rp.textContent('#describe')), 'the description says the square has no buildings');
  expect(/^Near /.test(await rp.textContent('#place-title')), `a link to open country is titled after the nearest village (“${await rp.textContent('#place-title')}”)`);
  await settle(rp, 1500);
  await shot(rp, '12-empty-square-offer');
  await rp.click('#notice-actions .btn-primary');
  await rp.waitForFunction((d) => { const yp = window.__yourPlace; const s = yp.state(); return s.center && Math.abs(s.center.lat - d.lat) < 1e-4 && yp.stage === 'ready'; }, VILLAGE, { timeout: 60000 }).catch(() => undefined);
  const jumped = await rp.evaluate(() => ({ s: window.__yourPlace.state(), stats: window.__yourPlace.stats(), notice: window.__yourPlace.notice() }));
  expect(Math.abs(jumped.s.center.lat - VILLAGE.lat) < 1e-4 && jumped.stats.buildings > 100 && jumped.notice === null, '“Go to Kleinfelde” moves the model to the village');
  expect(/Kleinfelde/.test(await rp.textContent('#place-title')), 'title follows the jump');
  await vctx.close();

  // ---------------- phone
  // reduced motion turns off the glide after a slide: it decays per frame, and software rendering
  // draws a phone-sized frame only a few times a second, so the model would still be gliding when tapped
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  await routeAll(phone);
  const mp = await phone.newPage();
  watchConsole(mp, 'phone');
  await mp.goto(base);
  await shot(mp, '08-landing-phone');
  await mp.click('.preset >> text=Heidelberg');
  const t4 = await waitStage(mp, ['ready', 'error']);
  expect(t4.stage === 'ready', 'phone: preset builds');
  const overflow = await mp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(!overflow, 'phone: no horizontal overflow');
  await settle(mp, 2000);
  await shot(mp, '09-model-phone');
  // two fingers slide the model (no turning); one tap pins a building
  const cdp = await phone.newCDPSession(mp);
  const camA = await mp.evaluate(() => window.__yourPlace.camera());
  const fingers = (dy) => [{ x: 150, y: 400 + dy, id: 0 }, { x: 240, y: 400 + dy, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(0) });
  for (let k = 1; k <= 8; k++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(k * 12) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await settle(mp, 1500);
  const camB = await mp.evaluate(() => window.__yourPlace.camera());
  expect(
    Math.hypot(camB.targetE - camA.targetE, camB.targetN - camA.targetN) > 20 && Math.abs(camB.azimuth - camA.azimuth) < 2 && Math.abs(camB.tilt - camA.tilt) < 2,
    `phone: two fingers slide the model without turning it (moved ${Math.round(Math.hypot(camB.targetE - camA.targetE, camB.targetN - camA.targetN))} m)`,
  );
  const tapAt = await findBuilding(mp);
  if (tapAt) await mp.touchscreen.tap(tapAt.x, tapAt.y);
  await mp.waitForFunction(() => window.__yourPlace.pin()?.marked, null, { timeout: 5000 }).catch(() => undefined);
  expect(!!tapAt && (await mp.evaluate(() => window.__yourPlace.pin()?.marked)), 'phone: tapping a building pins it');
  expect(!(await mp.isVisible('#mouse-hint')), 'phone: no mouse hint');
  await settle(mp, 1000);
  await shot(mp, '09b-pinned-phone');
  await mp.click('#sheet-toggle');
  await settle(mp, 400);
  await shot(mp, '10-sheet-phone');
  // double-tap (iOS Safari sends no dblclick for it, so the app detects two taps itself)
  await mp.click('#sheet-toggle');
  await settle(mp, 800);
  const dtap = await findBuilding(mp);
  const beforeD = await mp.evaluate(() => window.__yourPlace.state().center);
  if (dtap) {
    await mp.touchscreen.tap(dtap.x, dtap.y);
    await mp.waitForTimeout(120);
    await mp.touchscreen.tap(dtap.x, dtap.y);
  }
  await mp
    .waitForFunction((b) => { const yp = window.__yourPlace; const c = yp.state().center; const pin = yp.state().pin; return c && pin && Math.abs(c.lat - pin.lat) < 1e-9 && Math.abs(c.lat - b.lat) + Math.abs(c.lon - b.lon) > 1e-6 && yp.stage === 'ready'; }, beforeD, { timeout: 120000 })
    .catch(() => undefined);
  const afterD = await mp.evaluate(() => ({ c: window.__yourPlace.state().center, pin: window.__yourPlace.state().pin }));
  expect(!!dtap && !!afterD.pin && Math.abs(afterD.c.lat - afterD.pin.lat) < 1e-9 && Math.abs(afterD.c.lat - beforeD.lat) + Math.abs(afterD.c.lon - beforeD.lon) > 1e-6, `phone: double-tapping a spot loads the area around it (${dtap ? 'tapped' : 'no building found'})`);
  await phone.close();

  // ---------------- a browser that adds noise to canvas reads (Orion, Brave: fingerprinting protection)
  const nctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await routeAll(nctx);
  await nctx.addInitScript(() => {
    for (const C of [globalThis.CanvasRenderingContext2D, globalThis.OffscreenCanvasRenderingContext2D]) {
      if (!C) continue;
      const read = C.prototype.getImageData;
      C.prototype.getImageData = function (...args) {
        const img = read.apply(this, args);
        for (let i = 0; i < img.data.length; i++) if (Math.random() < 0.03) img.data[i] ^= 1;
        return img;
      };
    }
  });
  const np = await nctx.newPage();
  watchConsole(np, 'noisy canvas');
  await np.goto(`${base}#lat=${PLACE.lat}&lon=${PLACE.lon}&km=2&ex=1.5`);
  const tn = await waitStage(np, ['ready', 'error']);
  expect(
    tn.stage === 'ready' && Math.abs(tn.stats.minElev - t.stats.minElev) < 0.01 && Math.abs(tn.stats.maxElev - t.stats.maxElev) < 0.01,
    `terrain is exact even when the browser adds noise to canvas reads (${Math.round(tn.stats.minElev)}–${Math.round(tn.stats.maxElev)} m)`,
  );
  await nctx.close();

  // ---------------- search: house numbers, map links, and the invitation on shared links
  const sctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await routeAll(sctx);
  const sp = await sctx.newPage();
  watchConsole(sp, 'search');
  await sp.goto(base);
  await sp.waitForSelector('#welcome', { state: 'visible' });
  expect(/grew up/.test(await sp.textContent('#welcome-title')), 'the start screen leads with a place that matters to you');
  const nomBefore = counters.nominatim ?? 0;
  await sp.fill('#search-input', 'Königstraße 28, Stuttgart');
  await sp.waitForSelector('#suggestions li[role="option"]', { timeout: 5000 });
  const firstRow = await sp.textContent('#suggestions li[role="option"]');
  expect(/^Königstraße 28, Stuttgart.*Exact address/.test(firstRow ?? ''), `the typed address is offered first when the suggestions lack its house number (“${firstRow}”)`);
  await shot(sp, '11b-exact-address');
  await sp.keyboard.press('Enter');
  const ts = await waitStage(sp, ['ready', 'error']);
  expect((counters.nominatim ?? 0) > nomBefore && ts.stage === 'ready', 'Enter with a house number the suggestions lack asks Nominatim for the exact address');
  const photonBefore = counters.photon ?? 0;
  await sp.fill('#search-input', 'https://www.google.com/maps/place/Somewhere/@48.7790,9.1810,17z/data=!3m1!4b1!8m2!3d48.7800!4d9.1820');
  await sp.waitForTimeout(500);
  await sp.keyboard.press('Enter');
  await sp.waitForFunction(() => { const c = window.__yourPlace.state().center; return c && Math.abs(c.lat - 48.78) < 1e-6 && window.__yourPlace.stage === 'ready'; }, null, { timeout: 60000 }).catch(() => undefined);
  const linked = await sp.evaluate(() => window.__yourPlace.state().center);
  expect(Math.abs(linked.lat - 48.78) < 1e-6 && Math.abs(linked.lon - 9.182) < 1e-6, 'a pasted Google Maps link goes to the pinned place');
  expect((counters.photon ?? 0) === photonBefore, 'map links are not sent for suggestions');
  await sctx.close();

  const ictx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await routeAll(ictx);
  const ip = await ictx.newPage();
  watchConsole(ip, 'invite');
  await ip.goto(`${base}#lat=48.77650&lon=9.17720&km=1&ex=1.5`);
  await waitStage(ip, ['ready', 'error']);
  await ip.waitForFunction(() => /shared with you/.test(window.__yourPlace.notice() ?? ''), null, { timeout: 8000 }).catch(() => undefined);
  expect(/shared with you/.test((await ip.evaluate(() => window.__yourPlace.notice())) ?? ''), 'someone opening a shared link is invited to make their own place');
  await shot(ip, '13-shared-invite');
  await ip.click('#notice-actions .btn-primary');
  expect(await ip.evaluate(() => document.activeElement?.id === 'search-input' && document.activeElement.value === ''), '“Make my place” puts the cursor in an empty search box');
  await ictx.close();

  // ---------------- the "How it works" page, on a phone
  const aboutCtx = await browser.newContext({ ...devices['iPhone 13'] });
  await routeAll(aboutCtx);
  const ap = await aboutCtx.newPage();
  watchConsole(ap, 'about');
  const broken = [];
  ap.on('response', (r) => { if (r.url().startsWith(base) && r.status() >= 400) broken.push(`${r.status()} ${r.url()}`); });
  await ap.goto(`${base}about/`);
  await ap.waitForLoadState('load');
  expect(/How Your Place works/.test(await ap.title()), 'about page has its own title');
  expect((await ap.locator('h1').count()) === 1 && (await ap.locator('h2').count()) >= 5, 'about page has one h1 and its sections');
  expect(await ap.evaluate(() => document.querySelector('.shot img')?.naturalWidth > 0), 'about page screenshot loads');
  expect(broken.length === 0, `about page loads its own files (${broken.join(', ') || 'no 404s'})`);
  expect(await ap.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'about page: no horizontal overflow on a phone');
  expect(/OpenStreetMap contributors/.test(await ap.textContent('body')), 'about page credits OpenStreetMap');
  await shot(ap, '12-about-phone');
  await ap.click('.top .btn');
  await ap.waitForSelector('#welcome', { state: 'visible' });
  expect(new URL(ap.url()).pathname === '/', '“Open the app” goes back to the app');
  await aboutCtx.close();

  // ---------------- languages: Portuguese from the browser, German from the picker
  const ptCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'pt-BR', reducedMotion: 'reduce' });
  await routeAll(ptCtx);
  const lp = await ptCtx.newPage();
  watchConsole(lp, 'pt');
  await lp.goto(`${base}#lat=48.7765&lon=9.1772&km=1.5&ex=1.5`);
  const tPt = await waitStage(lp, ['ready', 'error']);
  await settle(lp, 800);
  const ptTexts = await lp.evaluate(() => ({
    lang: document.documentElement.lang,
    placeholder: document.getElementById('search-input').getAttribute('placeholder'),
    area: document.querySelector('label[for="size-range"]').textContent,
    size: document.getElementById('size-out').textContent,
    describe: document.getElementById('describe').textContent,
  }));
  expect(
    tPt.stage === 'ready' && ptTexts.lang === 'pt-BR' && ptTexts.placeholder === 'Busque um endereço ou lugar' && ptTexts.area === 'Área' && ptTexts.size === '1,5 × 1,5 km',
    `a Portuguese browser gets the app in Portuguese (“${ptTexts.placeholder}”, “${ptTexts.size}”)`,
  );
  expect(/em volta de|perto de/.test(ptTexts.describe) && /prédios/.test(ptTexts.describe), `the description is in Portuguese too (“${ptTexts.describe.slice(0, 80)}…”)`);
  // nothing marked for translation still shows its English text
  const leftover = await lp.evaluate(async () => {
    const html = await (await fetch('./')).text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const english = new Map([...doc.querySelectorAll('[data-t]')].map((el) => [el.dataset.t, el.textContent.trim()]));
    return [...document.querySelectorAll('[data-t]')].filter((el) => el.textContent.trim() === english.get(el.dataset.t) && !/^(optional)$/.test(el.textContent.trim())).map((el) => el.dataset.t);
  });
  expect(leftover.length === 0, `no English left on the Portuguese page (${leftover.join(', ') || 'none'})`);
  await shot(lp, '12-portuguese');
  await lp.click('#share-btn');
  await settle(lp, 300);
  await shot(lp, '12a-portuguese-share');
  await lp.keyboard.press('Escape');
  // the picker switches to German and keeps the view
  await lp.selectOption('.about .lang-select', 'de');
  await lp.waitForLoadState('load');
  await waitStage(lp, ['ready', 'error']);
  const deTexts = await lp.evaluate(() => ({ lang: document.documentElement.lang, area: document.querySelector('label[for="size-range"]').textContent, hash: location.hash }));
  expect(deTexts.lang === 'de-DE' && deTexts.area === 'Gebiet' && /km=1\.5/.test(deTexts.hash), `the language picker switches to German and keeps the place (“${deTexts.area}”)`);
  await shot(lp, '12b-german');
  await lp.click('#share-btn');
  await settle(lp, 300);
  await shot(lp, '12c-german-share');
  await lp.keyboard.press('Escape');
  await lp.goto(base);
  await lp.waitForSelector('#welcome', { state: 'visible' });
  await shot(lp, '12d-german-welcome');
  await ptCtx.close();
  // and Spanish, with Mexico's numbers
  const esCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'es-MX', reducedMotion: 'reduce' });
  await routeAll(esCtx);
  const ep = await esCtx.newPage();
  watchConsole(ep, 'es');
  await ep.goto(`${base}#lat=48.7765&lon=9.1772&km=1.5&ex=1.5`);
  await waitStage(ep, ['ready', 'error']);
  const esTexts = await ep.evaluate(() => ({
    lang: document.documentElement.lang,
    placeholder: document.getElementById('search-input').getAttribute('placeholder'),
    size: document.getElementById('size-out').textContent,
    picker: document.querySelector('.about .lang-select').value,
  }));
  expect(
    esTexts.lang === 'es-MX' && esTexts.placeholder === 'Busca una dirección o un lugar' && esTexts.size === '1.5 × 1.5 km' && esTexts.picker === 'es',
    `a Spanish browser gets the app in Spanish (“${esTexts.placeholder}”, “${esTexts.size}”)`,
  );
  await shot(ep, '12e-spanish');
  await esCtx.close();

  // ---------------- the ground: Plain, or Landscape (relief colours, rock and snow)
  const gctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', acceptDownloads: true });
  await routeAll(gctx);
  const gp = await gctx.newPage();
  watchConsole(gp, 'ground');
  // a link from before the Landscape look: it has no key for the ground
  await gp.goto(`${base}#lat=48.7765&lon=9.1772&km=2&ex=1.5`);
  await waitStage(gp, ['ready', 'error']);
  // the notes at the top (“shared with you”) are not what these pictures are about
  const noNotes = (page) => page.addStyleTag({ content: '.notice { display: none !important; }' });
  await noNotes(gp);
  await still(gp);
  const groundUi = () =>
    gp.evaluate(() => {
      const yp = window.__yourPlace;
      const range = document.getElementById('snow-range');
      return {
        state: yp.state().ground,
        snow: yp.state().snowline,
        info: yp.ground(),
        hash: location.hash,
        checked: document.querySelector('#ground-group [aria-checked="true"]')?.dataset.value,
        snowShown: !document.getElementById('snow-control').hidden,
        snowValue: range.value,
        snowOut: document.getElementById('snow-out').textContent,
        snowSaid: range.getAttribute('aria-valuetext'),
      };
    });
  const g0 = await groundUi();
  expect(g0.state === 'plain' && g0.info.look === 'plain' && g0.info.paints === 0 && g0.checked === 'plain' && !g0.snowShown, 'an older link opens with the plain ground, and no snow line to set');
  /** The colours on the Water and Green chips of the panel. */
  const chipColours = () => gp.evaluate(() => ['water', 'green'].map((k) => getComputedStyle(document.querySelector(`#layers-group .swatch-${k}`)).backgroundColor).join(' and '));
  const chipsPlain = await chipColours();
  // spots on the map picture by what lies there: open ground, a road, water, a park (each well inside its area)
  const PLAIN = { ground: [235, 230, 220], road: [251, 250, 246], water: [169, 197, 214], park: [203, 215, 182] };
  // on the Landscape ground, water and parks take deeper colours
  const LANDSCAPE = { water: [108, 155, 203], park: [128, 172, 102] };
  const spots = await gp.evaluate((want) => {
    const yp = window.__yourPlace;
    const is = (e, n, rgb) => yp.groundAt(e, n).every((v, k) => v === rgb[k]);
    const found = {};
    const names = Object.keys(want);
    for (let n = -880; n <= 880 && Object.keys(found).length < names.length; n += 40)
      for (let e = -880; e <= 880; e += 40)
        for (const name of names)
          if (!found[name] && is(e, n, want[name]) && [[4, 0], [-4, 0], [0, 4], [0, -4]].every(([de, dn]) => is(e + de, n + dn, want[name]))) found[name] = { e, n };
    return found;
  }, PLAIN);
  const coloursAt = () => gp.evaluate((sp) => Object.fromEntries(Object.entries(sp).map(([k, at]) => [k, window.__yourPlace.groundAt(at.e, at.n)])), spots);
  const same = (a, b) => !!a && a.every((v, k) => v === b[k]);
  expect(Object.keys(spots).length === 4, `the map picture has open ground, a road, water and a park to compare (${Object.keys(spots).join(', ')})`);
  /** The 3D poster as saved, and its picture as a grid of 240 × 240 colours (red, green, blue, alpha in turn). */
  const posterPicture = async (name) => {
    await gp.click('#share-btn');
    await gp.waitForSelector('#share-dialog[open]');
    const [dl] = await Promise.all([gp.waitForEvent('download', { timeout: 120000 }), gp.click('#poster-btn')]);
    const file = join(out, name);
    await dl.saveAs(file);
    await gp.keyboard.press('Escape');
    return gp.evaluate(async (b64) => {
      const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = document.createElement('canvas');
      // the picture is the square on top; the title is below it
      c.width = 240;
      c.height = 240;
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0, bmp.width, bmp.width, 0, 0, 240, 240);
      return Array.from(ctx.getImageData(0, 0, 240, 240).data);
    }, readFileSync(file).toString('base64'));
  };
  await shot(gp, '14a-ground-plain');
  const plainPoster = await posterPicture('14a-poster-plain.png');

  // Landscape, from the Ground control
  await gp.click('#ground-group [data-value="landscape"]');
  await gp.waitForFunction(() => /gr=landscape/.test(location.hash), null, { timeout: 5000 }).catch(() => undefined);
  const g1 = await groundUi();
  expect(g1.state === 'landscape' && g1.info.look === 'landscape' && g1.info.paints === 1 && g1.checked === 'landscape', `the Ground control turns the Landscape look on (painted in ${Math.round(g1.info.paintMs)} ms at ${g1.info.px} px)`);
  expect(/gr=landscape/.test(g1.hash) && !/sn=/.test(g1.hash), 'the link keeps the look, and says nothing of snow');
  // snow is for mountains: a town in the lowlands has no ground for it, and no snow line to set
  const s1 = await gp.evaluate(() => {
    const s = window.__yourPlace.snow();
    return { ground: s.ground, lowest: s.lowest, line: s.line, top: Math.round(s.top), houses: s.houses.length };
  });
  expect(
    !g1.snowShown && g1.info.snowline === null && g1.snow === null && !s1.ground && s1.line === null && s1.houses > 200 && s1.top < s1.lowest,
    `a town in the lowlands has no snow and no snow line to set (${s1.houses} buildings; its highest ground lies at ${s1.top} m, the lowest snow line there is at ${s1.lowest} m)`,
  );
  const chipsLandscape = await chipColours();
  const lit = await coloursAt();
  // Stuttgart lies at 240 to 360 m: between the soft green-beige of the lowlands and olive-khaki
  const [gr, gg, gb] = lit.ground;
  expect(
    !same(lit.ground, PLAIN.ground) && gr >= 185 && gr <= 196 && gg >= 174 && gg <= 202 && gb >= 136 && gb <= 166 && gb < Math.min(gr, gg) - 25,
    `open ground takes the clear green-beige of its height, no longer pale (${PLAIN.ground} → ${lit.ground})`,
  );
  expect(same(lit.road, PLAIN.road) && same(lit.water, LANDSCAPE.water), `roads are drawn as before, and water covers the ground fully in a deeper blue (${PLAIN.water} → ${lit.water})`);
  // parks let the relief through: 70 % park, 30 % the ground under it (seen with the green layer off)
  await gp.click('[data-layer="green"]');
  const under = (await coloursAt()).park;
  await gp.click('[data-layer="green"]');
  const mixed = LANDSCAPE.park.map((v, k) => 0.7 * v + 0.3 * under[k]);
  expect(!same(under, PLAIN.park) && lit.park.every((v, k) => Math.abs(v - mixed[k]) <= 2), `parks and woods cover 70 % of the ground's colours, in a deeper green (${LANDSCAPE.park} over ${under} → ${lit.park})`);
  await settle(gp, 600);
  await shot(gp, '14b-ground-landscape');
  const landscapePoster = await posterPicture('14b-poster-landscape.png');
  // same view, same place: what differs between the two posters is the ground. Most of the picture
  // (buildings, roads, the background) keeps its colours; the ground between them changes.
  let recoloured = 0;
  for (let k = 0; k < plainPoster.length; k += 4)
    if ([0, 1, 2].some((c) => Math.abs(plainPoster[k + c] - landscapePoster[k + c]) > 3)) recoloured += 1;
  const posterShare = recoloured / (plainPoster.length / 4);
  const posterColour = (d) => [0, 1, 2].map((c) => Math.round(d.reduce((sum, v, k) => (k % 4 === c ? sum + v : sum), 0) / (d.length / 4)));
  expect(
    posterShare > 0.15 && posterShare < 0.85,
    `the 3D poster takes the look with it (${(posterShare * 100).toFixed(0)} % of its picture changes colour; on average ${posterColour(plainPoster)} plain, ${posterColour(landscapePoster)} Landscape)`,
  );

  // the green layer switched off and on, and the poster made: none of it paints the ground again
  const g2 = await groundUi();
  expect(g2.info.paints === g1.info.paints, `layers and the poster leave the ground's picture as it is (${g2.info.paints - g1.info.paints} repaints since the look was turned on)`);

  // the picture holds colours only: the exaggeration changes the shading in the 3D view, not the picture
  await gp.$eval('#ex-range', (el) => {
    for (const value of ['2', '2.5', '3']) {
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await settle(gp, 900);
  const g4 = await groundUi();
  expect(g4.info.paints === g2.info.paints, `the exaggeration slider does not repaint the ground (${g4.info.paints - g2.info.paints} repaints for three steps)`);

  // contour lines, building colours and the pin on the Landscape ground
  await gp.click('#contour-switch');
  await gp.click('#style-group [data-value="sand"]');
  const house = await findBuilding(gp);
  if (house) await gp.mouse.click(house.x, house.y);
  await gp.waitForFunction(() => window.__yourPlace.pin()?.marked, null, { timeout: 5000 }).catch(() => undefined);
  const g5 = await gp.evaluate(() => ({ contours: window.__yourPlace.state().contours, style: window.__yourPlace.state().style, pin: window.__yourPlace.pin()?.marked, look: window.__yourPlace.ground().look }));
  expect(g5.contours && g5.style === 'sand' && g5.pin && g5.look === 'landscape', 'contour lines, building colours and the pin work on the Landscape ground');
  await settle(gp, 600);
  await shot(gp, '14c-landscape-contours-pin');

  // the link brings the look reopened. A snow line written into it by hand gives no snow here,
  // where there is no ground for it, and leaves the link.
  await gp.waitForFunction(() => /ct=1/.test(location.hash) && /st=sand/.test(location.hash) && /pin=/.test(location.hash), null, { timeout: 5000 }).catch(() => undefined);
  const groundLink = await gp.evaluate(() => location.href);
  const gp2 = await gctx.newPage();
  watchConsole(gp2, 'ground link');
  await gp2.goto(`${groundLink}&sn=1500`);
  await waitStage(gp2, ['ready', 'error']);
  await gp2.waitForFunction(() => !/sn=/.test(location.hash), null, { timeout: 5000 }).catch(() => undefined);
  const reopened = await gp2.evaluate(() => ({ state: window.__yourPlace.state().ground, snow: window.__yourPlace.state().snowline, info: window.__yourPlace.ground(), checked: document.querySelector('#ground-group [aria-checked="true"]')?.dataset.value, hash: location.hash, shown: !document.getElementById('snow-control').hidden }));
  expect(reopened.state === 'landscape' && reopened.info.look === 'landscape' && reopened.checked === 'landscape' && /gr=landscape/.test(reopened.hash), 'a link with the Landscape look opens in it');
  expect(
    reopened.snow === null && reopened.info.snowline === null && !reopened.shown && !/sn=/.test(reopened.hash),
    'a snow line written into the link of a lowland town (1,500 m) gives no snow there, and leaves the link',
  );
  await gp2.close();

  // and reopened to Plain: the one colour again, and nothing of it left in the link
  await gp.click('#ground-group [data-value="plain"]');
  await gp.waitForFunction(() => !/gr=/.test(location.hash), null, { timeout: 5000 }).catch(() => undefined);
  const g6 = await groundUi();
  expect(g6.state === 'plain' && g6.info.look === 'plain' && !g6.snowShown && !/gr=|sn=/.test(g6.hash) && same((await coloursAt()).ground, PLAIN.ground), 'reopened on Plain, the ground is its one colour again and the link says nothing about it');
  expect(
    chipsPlain === 'rgb(169, 197, 214) and rgb(180, 198, 156)' && chipsLandscape === 'rgb(108, 155, 203) and rgb(97, 143, 88)' && (await chipColours()) === chipsPlain,
    `the Water and Green chips show the colours the layers are drawn in: deeper on the Landscape ground (${chipsLandscape}), as before on Plain (${chipsPlain})`,
  );
  await gp.close();

  // a mountain, 4 km: snow above the line, less when the line goes up, none when it is off; and how long painting takes
  const peak = await gctx.newPage();
  watchConsole(peak, 'mountain');
  await peak.goto(`${base}#lat=45.9766&lon=7.6585&km=4&ex=1&gr=landscape`);
  const mt = await waitStage(peak, ['ready', 'error']);
  await noNotes(peak);
  await still(peak);
  /** White on the map picture: snow (and roads, where they are drawn), neither grey rock nor the brown of high ground. */
  const isWhite = ([r, g, b]) => r - b <= 8 && g >= 205;
  /** The share of the square that is white, out to `half` metres from the centre. */
  const snowShare = async (page, half) => {
    const colours = await page.evaluate((h) => {
      const list = [];
      for (let n = -h; n <= h; n += 100) for (let e = -h; e <= h; e += 100) list.push(window.__yourPlace.groundAt(e, n));
      return list;
    }, half);
    return colours.filter(isWhite).length / colours.length;
  };
  const setSnow = (page, v) =>
    page.$eval('#snow-range', (el, value) => {
      el.value = String(value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, v);
  /** The snow line as the panel shows it, and as the place has it. */
  const snowUi = (page) =>
    page.evaluate(() => {
      const yp = window.__yourPlace;
      const range = document.getElementById('snow-range');
      const note = document.getElementById('snow-note');
      const s = yp.snow();
      return {
        state: yp.state().snowline,
        info: yp.ground(),
        hash: location.hash,
        shown: !document.getElementById('snow-control').hidden,
        min: Number(range.min),
        max: Number(range.max),
        value: range.value,
        out: document.getElementById('snow-out').textContent,
        said: range.getAttribute('aria-valuetext'),
        note: note.hidden ? '' : note.textContent,
        start: s.start,
        lowest: s.lowest,
        line: s.line,
        top: Math.round(s.top),
        houses: s.houses,
      };
    });
  const m0 = await snowUi(peak);
  const snowDefault = await snowShare(peak, 1900);
  expect(mt.stage === 'ready' && mt.stats.maxElev > 4000 && m0.info.snowline === 2900 && m0.out === '2,900 m', `in the Alps the snow line begins at 2,900 m (ground ${Math.round(mt.stats.minElev)}–${Math.round(mt.stats.maxElev)} m)`);
  expect(
    m0.shown && m0.value === '2900' && m0.said === '2,900 m' && m0.min === 1000 && m0.note === '' && m0.state === null && !/sn=/.test(m0.hash) && m0.houses.length < 20,
    `on a mountain the snow line shows with the Landscape look, to be set from 1,000 m up (${m0.houses.length} buildings there); the link says nothing of it until one is chosen`,
  );
  await settle(peak, 1500);
  await shot(peak, '14d-landscape-mountain');
  // the slider's steps are metres, the last one is "No snow"; the link carries the choice
  await setSnow(peak, 4000);
  await peak.waitForFunction(() => /sn=4000/.test(location.hash), null, { timeout: 5000 }).catch(() => undefined);
  const m1 = await snowUi(peak);
  const snowHigh = await snowShare(peak, 1900);
  expect(
    m1.state === 4000 && m1.info.snowline === 4000 && m1.out === '4,000 m' && /sn=4000/.test(m1.hash) && m1.info.paints === m0.info.paints + 1,
    `moving the snow line repaints the ground and goes into the link (4,000 m; ${m1.info.paints - m0.info.paints} repaint)`,
  );
  await setSnow(peak, m1.max);
  await peak.waitForFunction(() => /sn=off/.test(location.hash), null, { timeout: 5000 }).catch(() => undefined);
  const m2 = await snowUi(peak);
  const snowOff = await snowShare(peak, 1900);
  expect(m2.state === 'off' && m2.info.snowline === null && m2.out === 'No snow' && m2.said === 'No snow' && /sn=off/.test(m2.hash), 'the slider’s last step is “No snow”');
  expect(snowDefault > 0.2 && snowHigh > 0 && snowHigh < snowDefault * 0.5 && snowOff === 0, `snow lies above the line: ${(snowDefault * 100).toFixed(0)} % of the square from 2,900 m, ${(snowHigh * 100).toFixed(0)} % from 4,000 m, none when it is off`);
  // the largest picture there is (4 km on a computer), also on a processor four times slower
  const slowCpu = await gctx.newCDPSession(peak);
  await slowCpu.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await setSnow(peak, 2900);
  await settle(peak, 1500);
  const slow = await peak.evaluate(() => window.__yourPlace.ground());
  await slowCpu.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  expect(
    m0.info.px === 1536 && m0.info.paintMs < 1000 && slow.paintMs < 2500,
    `painting a 4 km square (${m0.info.px} px) takes ${Math.round(m0.info.paintMs)} ms, and ${Math.round(slow.paintMs)} ms on a processor four times slower`,
  );

  // the 3D view shades the Landscape ground as a relief map is shaded. Seen from straight above,
  // every spot shows the picture's colour, lighter or darker by the hillshade for the way it faces.
  const fromAbove = (page) =>
    page.evaluate(() => {
      const yp = window.__yourPlace;
      yp.setCamera({ ...yp.camera(), azimuth: 0, tilt: 0 });
    });
  const reliefSpots = (page) =>
    page.evaluate(() => {
      const yp = window.__yourPlace;
      const spots = [];
      // every 120 m, but for the middle, where the pin stands
      for (let n = -1800; n <= 1800; n += 120) for (let e = -1800; e <= 1800; e += 120) if (Math.hypot(e, n) > 250) spots.push([e, n]);
      const shown = yp.shownAt(spots);
      return spots.map(([e, n], k) => ({ e, n, picture: yp.groundAt(e, n), ...shown[k] }));
    });
  /** What the view should show for a picture colour under a shade: even light, then the view's tone curve. */
  const expectShown = (picture, shade) => {
    const lin = (v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    const srgb = (v) => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
    // the sun (2.4, warm white, 45° up) and the sky (1.35, white) on level ground, over π (viewer.ts);
    // the shade is for colours as seen
    const sun = [255, 248, 238].map((v) => (lin(v) * 2.4 * 0.78) / Math.hypot(0.55, 0.78, 0.55));
    let c = picture.map((v, k) => ((lin(v) * (sun[k] + 1.35)) / Math.PI) * shade ** 2.2);
    // three.js's neutral tone curve: a small offset, and the brightest colours pressed together
    const low = Math.min(...c);
    c = c.map((v) => v - (low < 0.08 ? low - 6.25 * low * low : 0.04));
    const peak = Math.max(...c);
    if (peak >= 0.76) {
      const d = 1 - 0.76;
      const pressed = 1 - (d * d) / (peak + d - 0.76);
      const grey = 1 - 1 / (0.15 * (peak - pressed) + 1);
      c = c.map((v) => (v * pressed) / peak).map((v) => v + (pressed - v) * grey);
    }
    return c.map((v) => srgb(Math.min(1, Math.max(0, v))));
  };
  const lum = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const mean = (list) => list.reduce((sum, v) => sum + v, 0) / Math.max(1, list.length);
  const reliefCheck = (spots) => {
    const seen = spots.filter((s) => s.shown);
    const off = seen.map((s) => Math.max(...expectShown(s.picture, s.shade).map((v, k) => Math.abs(v - s.shown[k])))).sort((a, b) => a - b);
    const ratio = (list) => mean(list.map((s) => lum(s.shown) / lum(s.picture)));
    return {
      seen: seen.length,
      median: off[Math.floor(off.length / 2)],
      most: off[Math.floor(off.length * 0.9)],
      toward: ratio(seen.filter((s) => s.shade > 1.08)),
      level: ratio(seen.filter((s) => Math.abs(s.shade - 1) < 0.03)),
      away: ratio(seen.filter((s) => s.shade < 0.75)),
      shades: [Math.min(...seen.map((s) => s.shade)), Math.max(...seen.map((s) => s.shade))],
    };
  };
  await fromAbove(peak);
  await still(peak);
  await settle(peak, 400);
  const spots1 = await reliefSpots(peak);
  const r1 = reliefCheck(spots1);
  expect(
    r1.seen > 800 && r1.median <= 5 && r1.most <= 12 && r1.toward > r1.level + 0.05 && r1.away < r1.level - 0.15 && r1.shades[0] < 0.7 && r1.shades[1] > 1.1,
    `the 3D view shades the Landscape ground like a relief map: slopes toward the light show ${r1.toward.toFixed(2)} of the picture's lightness, level ground ${r1.level.toFixed(2)}, slopes turned away ${r1.away.toFixed(2)}; at ${r1.seen} spots the view is within ${r1.median} of 255 of the hillshade's colour at the middle spot, ${r1.most} at nine in ten`,
  );
  // and the shading follows the exaggeration at once, with no repaint
  const paintsBefore = (await peak.evaluate(() => window.__yourPlace.ground())).paints;
  await peak.$eval('#ex-range', (el) => {
    el.value = '2';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(peak, 600);
  await fromAbove(peak);
  await still(peak);
  await settle(peak, 300);
  const spots2 = await reliefSpots(peak);
  const r2 = reliefCheck(spots2);
  const paintsAfter = (await peak.evaluate(() => window.__yourPlace.ground())).paints;
  // the same spots as before: those that were turned a little from the light
  const gentle = spots1.map((s, k) => (s.shown && spots2[k].shown && s.shade > 0.8 && s.shade < 0.97 ? k : -1)).filter((k) => k >= 0);
  const darker = 1 - mean(gentle.map((k) => lum(spots2[k].shown))) / mean(gentle.map((k) => lum(spots1[k].shown)));
  expect(
    paintsAfter === paintsBefore && r2.median <= 5 && r2.most <= 12 && gentle.length > 50 && darker > 0.05,
    `with the terrain twice as steep the shading is stronger at once, and nothing is repainted (${gentle.length} gentle slopes turned from the light come out ${(darker * 100).toFixed(0)} % darker; the view within ${r2.median} of 255 of the hillshade at the middle spot)`,
  );
  await shot(peak, '14f-landscape-mountain-above');
  await peak.close();

  // a village on the floor of a high valley, 2 km, the ground rising 800 m above it: snow for the
  // slopes, never for the houses
  const valley = await gctx.newPage();
  watchConsole(valley, 'mountain village');
  const VALLEY = 'lat=46.0207&lon=7.7491&km=2&ex=1&gr=landscape';
  await valley.goto(`${base}#${VALLEY}`);
  const valleyStage = await waitStage(valley, ['ready', 'error']);
  await noNotes(valley);
  await still(valley);
  // without the roads, which are near-white themselves, white on the map picture is snow
  await valley.click('[data-layer="roads"]');
  const q0 = await snowUi(valley);
  const heights = q0.houses.map((h) => h[2]).sort((a, b) => a - b);
  // the rule: twenty houses within 100 m of height are a village; the line stays 150 m above its
  // highest house, on the slider's next step
  let villageTop = null;
  for (let i = heights.length - 1; i >= 19 && villageTop == null; i--) if (heights[i] - heights[i - 19] <= 100) villageTop = heights[i];
  const floor = Math.ceil((villageTop + 150) / 100) * 100;
  const metres = (v) => `${v.toLocaleString('en-US')} m`;
  expect(
    valleyStage.stage === 'ready' && heights.length >= 20 && villageTop != null && q0.top > floor + 200 && q0.top < 2900 - 75,
    `a village in a high valley: ${heights.length} buildings on ground from ${Math.round(heights[0])} to ${Math.round(heights.at(-1))} m, under ground up to ${q0.top} m`,
  );
  expect(
    q0.shown && q0.value === '2900' && q0.out === '2,900 m' && q0.info.snowline === 2900 && q0.state === null && !/sn=/.test(q0.hash),
    'there the snow line shows, and begins where it usually lies at this latitude',
  );
  expect(
    q0.min === floor && q0.lowest === floor && floor < 2900,
    `it cannot be set lower than ${metres(floor)}: 150 m above the village's highest houses (${Math.round(villageTop)} m), on the slider's next step`,
  );
  const snowAtStart = await snowShare(valley, 900);
  expect(
    q0.note === `Nothing here is that high: the highest ground is at ${metres(q0.top)}.` && snowAtStart === 0,
    `while the line lies above all the ground nothing is white, and a note says why (“${q0.note}”)`,
  );
  // a line moved where no ground reaches it either: the link takes it, the ground is not painted again
  await setSnow(valley, 2700);
  await valley.waitForFunction(() => /sn=2700/.test(location.hash), null, { timeout: 5000 }).catch(() => undefined);
  const q1 = await snowUi(valley);
  expect(
    q1.state === 2700 && q1.out === '2,700 m' && /sn=2700/.test(q1.hash) && q1.note !== '' && q1.info.paints === q0.info.paints,
    `a line moved above all the ground goes into the link and paints nothing again (${q1.info.paints - q0.info.paints} repaints)`,
  );
  // down to the lowest step there is
  await setSnow(valley, floor);
  await valley.waitForFunction((f) => new RegExp(`sn=${f}(&|$)`).test(location.hash), floor, { timeout: 5000 }).catch(() => undefined);
  const q2 = await snowUi(valley);
  const snowAtFloor = await snowShare(valley, 900);
  const underHouses = await valley.evaluate((spots) => spots.map(([e, n]) => window.__yourPlace.groundAt(e, n)), q0.houses);
  const whiteHouses = underHouses.filter(isWhite).length;
  // only a building on its own above the village could stand where the white begins
  const mayBeWhite = heights.filter((h) => h > floor - 75).length;
  expect(
    q2.state === floor && q2.info.snowline === floor && q2.note === '' && q2.info.paints === q1.info.paints + 1 && snowAtFloor > 0.05 && whiteHouses <= mayBeWhite && mayBeWhite < 20,
    `set as low as it goes (${q2.out}), snow covers ${(snowAtFloor * 100).toFixed(0)} % of the square and stays off the village: ${whiteHouses} of its ${heights.length} buildings stand on white`,
  );
  await settle(valley, 1200);
  await shot(valley, '14g-landscape-village-snow');
  // and not past it
  await setSnow(valley, 1200);
  await settle(valley, 600);
  const q3 = await snowUi(valley);
  expect(
    q3.value === String(floor) && q3.state === floor && q3.info.snowline === floor && q3.out === metres(floor) && q3.info.paints === q2.info.paints,
    `the slider does not go below that (asked for 1,200 m, it stays at ${q3.out})`,
  );
  await valley.close();

  // a link with a snow line among the houses opens with the lowest there is, and says so
  const valley2 = await gctx.newPage();
  watchConsole(valley2, 'mountain village link');
  await valley2.goto(`${base}#${VALLEY}&sn=1200`);
  await waitStage(valley2, ['ready', 'error']);
  await valley2.waitForFunction((f) => new RegExp(`sn=${f}(&|$)`).test(location.hash), floor, { timeout: 5000 }).catch(() => undefined);
  const q4 = await snowUi(valley2);
  expect(
    q4.state === floor && q4.info.snowline === floor && q4.value === String(floor) && new RegExp(`sn=${floor}(&|$)`).test(q4.hash),
    `a link with a snow line among the houses (1,200 m) opens with the lowest there is (${q4.out}), and the link follows`,
  );
  await valley2.close();
  // and a link with "No snow" opens without snow, the slider there to bring it back
  const valley3 = await gctx.newPage();
  watchConsole(valley3, 'mountain village link, no snow');
  await valley3.goto(`${base}#${VALLEY}&sn=off`);
  await waitStage(valley3, ['ready', 'error']);
  const q5 = await snowUi(valley3);
  expect(q5.state === 'off' && q5.info.snowline === null && q5.shown && q5.out === 'No snow' && q5.min === floor && /sn=off/.test(q5.hash), 'a link with “No snow” opens without snow, and with the slider to bring it back');
  await valley3.close();

  // by the sea: the water covers the ground, and the ground is painted again once the sea is level
  const cp = await gctx.newPage();
  watchConsole(cp, 'landscape coast');
  await cp.goto(`${base}#lat=38.7139&lon=-9.1365&km=2&ex=2&gr=landscape`);
  const ct = await waitStage(cp, ['ready', 'error']);
  await noNotes(cp);
  // along a row in the sea and one in the town, both between the streets: how much is the water's own colour
  const coast = await cp.evaluate((water) => {
    const yp = window.__yourPlace;
    const share = (n) => {
      let hit = 0;
      let all = 0;
      for (let e = -900; e <= 900; e += 20, all++) if (yp.groundAt(e, n).every((v, k) => v === water[k])) hit++;
      return hit / all;
    };
    return { info: yp.ground(), sea: share(-900), land: share(450), snowShown: !document.getElementById('snow-control').hidden };
  }, LANDSCAPE.water);
  expect(
    ct.stage === 'ready' && ct.stats.seaShare > 0.03 && coast.sea > 0.7 && coast.land < 0.1 && coast.info.paints >= 2 && !coast.snowShown && coast.info.snowline === null,
    `by the sea the water covers the Landscape ground, painted again once the sea is level (${coast.info.paints} paints; water's colour on ${(coast.sea * 100).toFixed(0)} % of a row in the sea and ${(coast.land * 100).toFixed(0)} % of one on land; no snow line to set there)`,
  );
  await settle(cp, 1500);
  await shot(cp, '14e-landscape-coast');
  // back on Plain, the sea has the plain look's light blue again
  await cp.click('#ground-group [data-value="plain"]');
  await cp.waitForFunction(() => !/gr=/.test(location.hash), null, { timeout: 5000 }).catch(() => undefined);
  const seaPlain = await cp.evaluate((water) => {
    let hit = 0;
    let all = 0;
    for (let e = -900; e <= 900; e += 20, all++) if (window.__yourPlace.groundAt(e, -900).every((v, k) => v === water[k])) hit++;
    return hit / all;
  }, PLAIN.water);
  expect(seaPlain > 0.7, `back on Plain, the sea has its light blue again (${(seaPlain * 100).toFixed(0)} % of the row)`);
  await gctx.close();

  // ---------------- dark mode, reduced motion
  const dark = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark', reducedMotion: 'reduce' });
  await routeAll(dark);
  const dp = await dark.newPage();
  watchConsole(dp, 'dark');
  await dp.goto(`${base}#lat=38.7139&lon=-9.1365&km=2&ex=2`);
  const t5 = await waitStage(dp, ['ready', 'error']);
  expect(t5.stage === 'ready', 'dark mode: model builds');
  expect(t5.stats.seaShare > 0.03 && t5.stats.seaShare < 0.2, `coastline fills the sea (${(t5.stats.seaShare * 100).toFixed(1)}% of the square)`);
  expect(t5.stats.minElev > -5, `no sea-floor pits left (min ${t5.stats.minElev.toFixed(1)} m)`);
  await settle(dp, 2000);
  await shot(dp, '11-dark-lisbon');
  await dark.close();
} catch (err) {
  failures.push(`exception: ${err.stack ?? err}`);
} finally {
  await browser.close();
  server.close();
}

writeFileSync(join(out, 'counters.json'), JSON.stringify(counters));
if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`\nAll e2e checks passed. Screenshots in ${out}`);
