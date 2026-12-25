// Renders a short Flights clip for Reddit: an airport's live traffic in the app, the camera turning
// slowly, a caption on top and an end card. The traffic is recorded first (the feed every 5 seconds
// for a few minutes), then replayed in the app several times as fast, frame by frame with a fake
// clock, so landings and taxiing fit in a few seconds and every frame is exact.
//
//   node tools/video/flights.mjs --record --airport=LHR            video-out/flights-LHR.json (4 minutes)
//   npm run build && node tools/video/flights.mjs --airport=LHR    video-out/your-place-flights-LHR-16x9.mp4
//   … --format=4x5                                                  1080 × 1350, for phones
//   … --preview                                                     a few pictures, to check the framing
//
// Recording asks adsb.fi directly (behind a proxy, run Node with NODE_USE_ENV_PROXY=1); the replay
// answers the app's relay from the recording. Routes come live from Virtual Radar Server's files.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = join(import.meta.dirname, '..', '..');
const dist = join(root, 'dist');
const out = join(root, 'video-out');
mkdirSync(out, { recursive: true });

const args = process.argv.slice(2);
const arg = (name, fallback) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const PREVIEW = args.includes('--preview');
const RECORD = args.includes('--record');
const CODE = arg('airport', 'LHR').toUpperCase();
const FORMAT = arg('format', '16x9');
const RECORD_S = Number(arg('seconds', '240'));
const SPEED = Number(arg('speed', '12'));
const SECONDS = Number(arg('length', '19'));
const SITE = process.env.SITE ?? 'yourplace3d.github.io/3dcitydata';
const FPS = 30;
const [WIDTH, HEIGHT] = FORMAT === '4x5' ? [1080, 1350] : [1920, 1080];
const DIP_S = 0.35;
const END_S = 3.4;
const RECORD_EVERY_MS = 5000;

// ------------------------------------------------------------------ the airport, from the app's own list

const list = JSON.parse(readFileSync(join(root, 'public', 'airports', 'airports.json'), 'utf8'));
const col = (n) => list.columns.indexOf(n);
const row = list.rows.find((r) => r[col('iata')] === CODE || r[col('icao')] === CODE);
if (!row) throw new Error(`No airport ${CODE} in public/airports/airports.json`);
const AIRPORT = { icao: row[col('icao')], iata: row[col('iata')], name: row[col('name')], city: row[col('city')], lat: row[col('lat')], lon: row[col('lon')] };
const recording = join(out, `flights-${AIRPORT.iata || AIRPORT.icao}.json`);

// ------------------------------------------------------------------ recording

if (RECORD) {
  // the app asks 25 km around a 4 km square: 16 nautical miles, its place rounded to 0.01°
  const url = `https://opendata.adsb.fi/api/v2/lat/${AIRPORT.lat.toFixed(2)}/lon/${AIRPORT.lon.toFixed(2)}/dist/16`;
  const answers = [];
  const t0 = Date.now();
  console.log(`Recording ${AIRPORT.name} for ${RECORD_S} s …`);
  while (Date.now() - t0 < RECORD_S * 1000) {
    const at = Date.now();
    try {
      const res = await fetch(url);
      if (res.ok) {
        const body = await res.text();
        answers.push({ t: at - t0, body });
        const n = JSON.parse(body).aircraft?.length ?? 0;
        process.stdout.write(`  ${Math.round((at - t0) / 1000)} s: ${n} planes\n`);
      } else console.log(`  ${res.status}`);
    } catch (err) {
      console.log(`  ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, Math.max(0, at + RECORD_EVERY_MS - Date.now())));
  }
  writeFileSync(recording, JSON.stringify({ airport: AIRPORT, recorded: new Date(t0).toISOString(), answers }));
  console.log(`${answers.length} answers → ${recording}`);
  process.exit(0);
}

if (!existsSync(recording)) throw new Error(`Record first: node tools/video/flights.mjs --record --airport=${CODE}`);
const { answers, recorded } = JSON.parse(readFileSync(recording, 'utf8'));
console.log(`${AIRPORT.name}: ${answers.length} answers recorded ${recorded}`);

// ------------------------------------------------------------------ static server for dist/

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg' };
const server = createServer((req, res) => {
  let f = join(dist, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
  if (!existsSync(f)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': MIME[extname(f)] ?? 'application/octet-stream' });
  res.end(readFileSync(f));
});
await new Promise((r) => server.listen(4324, '127.0.0.1', r));
const base = 'http://127.0.0.1:4324/';

// ------------------------------------------------------------------ the captions drawn over the app

const wide = FORMAT !== '4x5';
const icon = readFileSync(join(root, 'public', 'icon.svg'), 'utf8');
const OVERLAY_CSS = `
  .toast, .notice, .status, .welcome, .mouse-hint { display: none !important; }
  #promo { position: fixed; inset: 0; z-index: 100; pointer-events: none; color: #1e1c19; }
  #promo .caption { position: absolute; top: ${wide ? 34 : 28}px; left: ${wide ? 400 : 28}px; right: ${wide ? 110 : 28}px; display: flex; justify-content: center;
    opacity: var(--cap, 0); transform: translateY(calc((1 - var(--cap, 0)) * -14px)); }
  #promo .card { max-width: 1180px; padding: 18px 34px 20px; border-radius: 18px; text-align: center;
    background: rgba(251, 250, 247, 0.94); box-shadow: 0 10px 34px rgba(60, 50, 35, 0.16), 0 1px 3px rgba(60, 50, 35, 0.12); }
  #promo .kicker { font: 650 ${wide ? 17 : 19}px/1 Inter, system-ui, sans-serif; letter-spacing: 0.18em; text-transform: uppercase; color: #b13a15; }
  #promo .title { margin-top: 12px; font: 500 ${wide ? 52 : 50}px/1.05 Fraunces, Georgia, serif; letter-spacing: -0.015em; }
  #promo .sub { margin-top: 10px; font: 400 ${wide ? 23 : 25}px/1.3 Inter, system-ui, sans-serif; color: #4a453e; }
  #promo .clock { position: absolute; ${wide ? 'right: 36px; bottom: 40px' : 'right: 28px; top: 236px'}; padding: 8px 14px; border-radius: 10px;
    font: 600 22px/1 Inter, system-ui, sans-serif; font-variant-numeric: tabular-nums; color: #1e1c19; background: rgba(251, 250, 247, 0.9);
    opacity: var(--cap, 0); }
  #promo .picked { position: absolute; left: 28px; right: 28px; bottom: 34px; padding: 14px 20px; border-radius: 14px; display: ${wide ? 'none' : 'block'};
    background: rgba(251, 250, 247, 0.94); box-shadow: 0 6px 22px rgba(60, 50, 35, 0.14); opacity: var(--pk, 0);
    font: 400 24px/1.35 Inter, system-ui, sans-serif; color: #3a352f; }
  #promo .picked b { display: block; font: 650 27px/1.3 Inter, system-ui, sans-serif; color: #1e1c19; }
  #promo .dip { position: absolute; inset: 0; opacity: var(--dip, 1); background: radial-gradient(120% 90% at 50% 30%, #f4f1ec 0%, #d9d3c8 100%); }
  #promo .end { position: absolute; inset: 0; opacity: var(--end, 0); display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 20px; text-align: center; background: radial-gradient(120% 90% at 50% 30%, #f4f1ec 0%, #d9d3c8 100%); }
  #promo .end svg { width: 120px; height: 120px; }
  #promo .end h1 { margin: 0; font: 500 ${wide ? 104 : 88}px/1 Fraunces, Georgia, serif; letter-spacing: -0.02em; }
  #promo .end .what { font: 400 ${wide ? 40 : 38}px/1.2 Fraunces, Georgia, serif; color: #3a352f; padding: 0 40px; }
  #promo .end .free { font: 500 26px/1.4 Inter, system-ui, sans-serif; color: #5c564d; }
  #promo .end .url { margin-top: 14px; font: 600 ${wide ? 34 : 30}px/1 Inter, system-ui, sans-serif; color: #b13a15; }
  #promo .end .credits { position: absolute; bottom: 44px; left: 90px; right: 90px; font: 400 18px/1.5 Inter, system-ui, sans-serif; color: #7a7368; }
  ${wide ? '' : '.sheet, #search-form { display: none !important; }'}
`;
const OVERLAY_HTML = `
  <div id="promo">
    <div class="caption"><div class="card"><div class="kicker">Your Place · Data</div><div class="title"></div><div class="sub"></div></div></div>
    <div class="clock"></div>
    <div class="picked"><b></b><span></span></div>
    <div class="dip"></div>
    <div class="end">
      ${icon}
      <h1>Your Place · Data</h1>
      <div class="what">Every plane at any airport, live, at its real height</div>
      <div class="free">Free · No sign-up · Type an airport code like ${AIRPORT.iata || AIRPORT.icao}</div>
      <div class="url">${SITE}</div>
      <div class="credits">Flights: adsb.fi, from volunteers’ ADS-B receivers · Routes and airlines: Virtual Radar Server (CC0) · Airports: OurAirports ·
        Map data © OpenStreetMap contributors, OpenMapTiles, OpenFreeMap · Terrain: Mapzen, AWS Terrain Tiles</div>
    </div>
  </div>`;

// ------------------------------------------------------------------ rendering

const { chromium } = createRequire(import.meta.url)('playwright');
const ease = (t) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, t)));
const lerp = ([a, b], t) => a + (b - a) * t;
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  ...(process.env.HTTPS_PROXY ? { proxy: { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1,localhost' } } : {}),
});
const ctx = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1, colorScheme: 'light', locale: 'en-US', timezoneId: 'UTC' });
await ctx.addInitScript(() => {
  try {
    for (const k of ['yp:tip-pin', 'yp:hint-mouse', 'yp:own']) localStorage.setItem(k, '1');
  } catch {}
});

// the relay, answered from the recording: the answer for the moment the replay has reached
let replayStart = null;
let fakeNow = () => 0;
await ctx.route(/\/functions\/v1\/flights\?/, async (route) => {
  const t = replayStart == null ? 0 : (await fakeNow()) - replayStart;
  const i = Math.max(0, Math.min(answers.length - 1, answers.findLastIndex((a) => a.t <= t)));
  route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: answers[i].body });
});

const page = await ctx.newPage();
page.on('pageerror', (e) => console.log(`  page error: ${e.message}`));
// the page's clock starts when the recording did and runs on its own while the app loads; the
// replay pauses it and moves it on frame by frame, so the panel's times are the recording's
const recordedAt = Date.parse(recorded);
await page.clock.install({ time: new Date(recordedAt) });
const t0 = Date.now();
// opened as a person would: the airport's code in the search box (Flights comes on by itself)
await page.goto(base);
await page.waitForSelector('#search-input');
await page.fill('#search-input', AIRPORT.iata || AIRPORT.icao);
await page.press('#search-input', 'Enter');
await page.waitForFunction(() => window.__yourPlace?.stage === 'ready' && window.__yourPlace.flights()?.status === 'ready' && window.__yourPlace.flights()?.airportsLoaded, null, { timeout: 240000 }).catch(() => {});
console.log(`ready in ${((Date.now() - t0) / 1000).toFixed(0)} s: ${JSON.stringify((await page.evaluate(() => window.__yourPlace.flights())).counts)}`);
await page.addStyleTag({ url: 'https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500&family=Inter:wght@400;500;600;650&display=block' }).catch(() => console.log('  fonts unavailable, using fallbacks'));
await page.addStyleTag({ content: OVERLAY_CSS });
// the airport's short name, as the app writes it in routes ("London Heathrow")
const short = AIRPORT.name.replace(/\b(international|intercontinental|regional|municipal|airport|airfield|aerodrome|air base|intl\.?)\b/gi, '').replace(/\s+/g, ' ').replace(/\s+,/g, ',').replace(/^[\s\-–,]+|[\s\-–,]+$/g, '').trim();
const title = `${short || AIRPORT.city}, live`;
const sub = `Every plane at its real height, from the positions they broadcast · ${SPEED}× speed`;
await page.evaluate(({ html, title, sub }) => {
  document.body.insertAdjacentHTML('beforeend', html);
  const p = document.getElementById('promo');
  p.querySelector('.title').textContent = title;
  p.querySelector('.sub').textContent = sub;
  document.querySelector('#flights-control')?.scrollIntoView({ block: 'start' });
}, { html: OVERLAY_HTML, title, sub });
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(2000);

// from here on the clock is moved on frame by frame
fakeNow = () => page.evaluate(() => Date.now());
await page.clock.pauseAt(new Date((await fakeNow()) + 50));
replayStart = await fakeNow();
const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });

const frames = join(out, `frames-flights-${FORMAT}`);
rmSync(frames, { recursive: true, force: true });
mkdirSync(frames, { recursive: true });
let n = 0;
const framePath = (i) => join(frames, `${String(i).padStart(5, '0')}.jpg`);
const shot = (path) => page.screenshot({ path, type: 'jpeg', quality: 93, timeout: 120000 });
const cam0 = await page.evaluate(() => window.__yourPlace.camera());
const total = Math.round(SECONDS * FPS);
const frameMs = (SPEED * 1000) / FPS;
const picks = PREVIEW ? [10, Math.round(total * 0.45), Math.round(total * 0.8)] : null;
let picked = false;
for (let i = 0; i < total; i++) {
  const s = i / FPS;
  const u = i / (total - 1);
  const t = ease(u);
  const cam = { azimuth: cam0.azimuth + lerp([-14, 24], t), tilt: lerp([34, 50], t), distance: cam0.distance * lerp(wide ? [0.96, 0.62] : [0.84, 0.56], t), targetE: 0, targetN: 0 };
  const dip = PREVIEW ? 0 : Math.max(0, Math.min(1, Math.max(1 - s / (DIP_S * 1.6), (s - (SECONDS - DIP_S)) / DIP_S)));
  const cap = PREVIEW ? 1 : Math.max(0, Math.min(1, Math.min((s - 0.3) / 0.4, (SECONDS - 0.25 - s) / 0.35)));
  const when = clock.format(replayStart + i * frameMs);
  // from a fifth of the way in, a plane over the airport that is landing, taking off or on the runway
  // is picked (or, by 60 %, any plane drawn): its card shows its route, and it moves in the accent colour
  const pick = !picked && u >= 0.2 ? (u >= 0.6 ? 'any' : 'moving') : '';
  const did = await page.evaluate(({ cam, dip, cap, when, pick }) => {
    const yp = window.__yourPlace;
    yp.setCamera(cam);
    let did = false;
    if (pick) {
      const f = yp.flights();
      const drawn = new Set(f.planes.map((p) => p.hex));
      const rows = f.board.filter((r) => drawn.has(r.hex));
      const row = rows.find((r) => /descending|climbing|On the runway/.test(r.detail)) ?? (pick === 'any' ? rows[0] : null);
      if (row) {
        document.querySelector(`#flights-board-list .flight-row[data-hex="${row.hex}"]`)?.click();
        did = true;
      }
    }
    const p = document.getElementById('promo');
    p.style.setProperty('--dip', dip);
    p.style.setProperty('--cap', cap);
    p.querySelector('.clock').textContent = when;
    const pt = yp.flights().pickedText;
    p.style.setProperty('--pk', pt ? Math.min(1, cap) : 0);
    if (pt) {
      p.querySelector('.picked b').textContent = pt.title;
      p.querySelector('.picked span').textContent = pt.lines.join(' · ');
    }
    p.querySelector('.clock').hidden = !when;
    return did;
  }, { cam, dip, cap, when: AIRPORT.icao.startsWith('EG') ? `${when} London time` : '', pick });
  if (did) {
    picked = true;
    console.log(`  picked at ${Math.round(u * 100)} %: ${(await page.evaluate(() => window.__yourPlace.flights().pickedText?.title)) ?? '?'}`);
  }
  await page.clock.fastForward(frameMs);
  if (picks && !picks.includes(i)) continue;
  await shot(PREVIEW ? join(out, `preview-flights-${FORMAT}-${i}.jpg`) : framePath(n++));
  if (i % 60 === 0) console.log(`  frame ${i}/${total}: ${JSON.stringify((await page.evaluate(() => window.__yourPlace.flights())).counts)}`);
}

// end card: fade it in, then hold
const fade = Math.round(0.4 * FPS);
for (let i = 1; i <= fade; i++) {
  if (PREVIEW && i < fade) continue;
  await page.evaluate((v) => document.getElementById('promo').style.setProperty('--end', v), i / fade);
  await page.clock.fastForward(frameMs);
  await shot(PREVIEW ? join(out, `preview-flights-${FORMAT}-end.jpg`) : framePath(n++));
}
if (!PREVIEW) {
  const hold = framePath(n - 1);
  for (let i = 0; i < Math.round(END_S * FPS); i++) copyFileSync(hold, framePath(n++));
}
await ctx.close();
await browser.close();
server.close();

if (!PREVIEW) {
  const video = join(out, `your-place-flights-${AIRPORT.iata || AIRPORT.icao}-${FORMAT}.mp4`);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', join(frames, '%05d.jpg'), '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', video]);
  console.log(`${video}: ${n} frames, ${(n / FPS).toFixed(1)} s, ${(statSync(video).size / 1048576).toFixed(1)} MB`);
  rmSync(frames, { recursive: true, force: true });
}
