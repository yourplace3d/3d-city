// "What your comments changed": a short video of what's new in Your Place · Data since the first posts,
// each change with what people asked for. Timetables found in one tap outside Hamburg (Prague, then
// the six-city picture), regional trains apart from the S-Bahn (Hamburg Hauptbahnhof), the play button
// with the panel closed (Vienna), a clip downloaded from the share dialog (Budapest: the clip shown is
// the one the app makes), and the run on San Francisco's hills; then what's next, on the end card.
// The app as it looks, with captions over it; frames are captured one by one and encoded with ffmpeg.
//
//   npm run build && node tools/video/transit-grid.mjs && node tools/video/changes.mjs
//        video-out/your-place-data-changes-16x9.mp4 and -4x5.mp4
//   node tools/video/changes.mjs --format=16x9      one format
//   node tools/video/changes.mjs --preview          one picture per scene, to check the framing
//   node tools/video/changes.mjs --only=play,clip   some scenes only (with --preview, say)
//
// Needs the map services, the Mobility Database (four timetables), Google Fonts and the six-city
// picture (tools/video/transit-grid.mjs). The run in San Francisco is made up (./run.mjs).
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { CITIES, cityHash, loadTimetable } from './six-cities.mjs';
import { loadRun } from './run.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = join(import.meta.dirname, '..', '..');
const dist = join(root, 'dist');
const out = join(root, 'video-out');
const grid = join(out, 'grid');
const clipDir = join(out, 'clip-frames');
const args = process.argv.slice(2);
const PREVIEW = args.includes('--preview');
const ONLY = args.find((a) => a.startsWith('--only='))?.slice(7).split(',') ?? null;
const FORMAT_ARG = args.find((a) => a.startsWith('--format='))?.slice(9).split(',') ?? null;
const SITE = process.env.SITE ?? 'yourplace3d.github.io/3dcitydata';

const FORMATS = {
  '16x9': { width: 1920, height: 1080, picture: 'transit-grid.jpg', k: 1 },
  '4x5': { width: 1080, height: 1350, picture: 'transit-grid-4x5.jpg', k: 0.84 },
};
const FPS = 30;
const DIP_S = 0.3;
const INTRO_S = 2.4;
const END_S = 4.2;
/** the panel's right edge (it is 340 px wide at 16 px from the left, in every format) */
const PANEL_RIGHT = 356;
const H = 3600;

const city = (key) => CITIES.find((c) => c.key === key);
const SCENES = [
  {
    key: 'outside',
    city: city('prague'),
    hash: cityHash(city('prague')),
    panel: { '16x9': true, '4x5': true },
    scroll: '#transit-feeds',
    seconds: 5.5,
    cam: { az: [-20, 4], tilt: [38, 48], dist: [0.98, 0.84] },
    transit: [7.85 * H, 8.15 * H, 300],
    kicker: '“Does it work outside Hamburg?”',
    title: 'Yes: your city’s timetable in one tap',
    sub: 'Found in the Mobility Database’s open list · Prague, from PID’s timetable',
  },
  { key: 'six', picture: true, seconds: 3.4 },
  {
    key: 'trains',
    city: { key: 'hamburg-hbf', feed: 'mdb-3362' },
    hash: 'lat=53.5528&lon=10.0066&km=1&ex=1.5&dl=transit',
    panel: { '16x9': true, '4x5': false },
    scroll: '#transit-modes',
    seconds: 6,
    cam: { az: [14, -10], tilt: [40, 50], dist: [0.9, 0.74] },
    transit: [7.88 * H, 8.12 * H, 240],
    kicker: 'Asked for on r/bahn',
    title: 'Regional trains apart from the S-Bahn',
    sub: 'Trains in purple, S-Bahn in green, U-Bahn in blue · Hamburg Hauptbahnhof',
  },
  {
    key: 'play',
    city: city('vienna'),
    hash: cityHash(city('vienna')),
    panel: { '16x9': false, '4x5': false },
    seconds: 5.5,
    cam: { az: [-8, 16], tilt: [42, 50], dist: [0.92, 0.8] },
    transit: [7.5 * H, 8.5 * H, 300],
    playing: true,
    ring: true,
    kicker: 'Just watch it move',
    title: 'A play button, with the panel closed',
    sub: 'Trams, buses, traffic or your route play from the bar at the bottom · Vienna',
  },
  {
    key: 'clip',
    city: city('budapest'),
    hash: cityHash(city('budapest')),
    panel: { '16x9': false, '4x5': false },
    seconds: 2.4,
    clipSeconds: 4.4,
    cam: { az: [0, 0], tilt: [46, 46], dist: [0.86, 0.86] },
    transit: [8 * H, 8 * H, 300],
    ring: true,
    clipTitle: 'Budapest',
    clipSub: 'Trams, metro and buses · BKK’s timetable',
    kicker: 'Asked for: a video to keep',
    title: 'Download a 12-second clip',
    sub: 'Share → Download clip: what moves, made on your device · Budapest',
    clipCaption: 'The clip, as the app makes it',
  },
  {
    key: 'route',
    hash: 'lat=37.8030&lon=-122.4140&km=2&ex=1.5&dl=steep',
    setup: loadRun,
    ready: () => window.__yourPlace.route()?.shown === true,
    panel: { '16x9': true, '4x5': false },
    scroll: '#route-control',
    seconds: 6.5,
    cam: { az: [12, -14], tilt: [32, 42], dist: [1.02, 0.92] },
    route: true,
    kicker: 'Still your favourite',
    title: 'Your run, on the real hills',
    sub: 'Your GPX from Strava or Garmin: climbs and height profile, never uploaded · San Francisco',
  },
].filter((s) => !ONLY || ONLY.includes(s.key));

if (SCENES.some((s) => s.picture) && !existsSync(join(grid, 'transit-grid-4x5.jpg'))) throw new Error('run tools/video/transit-grid.mjs first');

// ------------------------------------------------------------------ static server for dist/ (and the picture, and the clip's frames)

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg', '.gpx': 'application/gpx+xml' };
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.startsWith('/__grid/') ? join(grid, path.slice(8)) : path.startsWith('/__clip/') ? join(clipDir, path.slice(8)) : join(dist, path);
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
  if (!existsSync(f)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': MIME[extname(f)] ?? 'application/octet-stream' });
  res.end(readFileSync(f));
});
await new Promise((r) => server.listen(4331, '127.0.0.1', r));
const base = 'http://127.0.0.1:4331/';

// ------------------------------------------------------------------ what's drawn over the app

const icon = readFileSync(join(root, 'public', 'icon.svg'), 'utf8');
const FONTS = 'https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500&family=Inter:wght@400;500;600;650&display=block';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

const css = (k, left, right) => `
  .topbar, .toast, .notice, .status, .welcome, .mouse-hint { display: none !important; }
  #share-dialog::backdrop { background: transparent; }
  #share-dialog { opacity: var(--dlg, 1); }
  #quick-play, #clip-btn { box-shadow: 0 0 0 calc(var(--ring, 0) * 8px) rgba(177, 58, 21, 0.32); }
  #promo { position: fixed; inset: 0; z-index: 100; pointer-events: none; color: #1e1c19; }
  #promo .caption { position: absolute; top: ${34 * k}px; left: ${left}px; right: ${right}px; display: flex; justify-content: center;
    opacity: var(--cap, 0); transform: translateY(calc((1 - var(--cap, 0)) * -14px)); }
  #promo .card { max-width: ${1180 * k}px; padding: ${20 * k}px ${36 * k}px ${22 * k}px; border-radius: ${18 * k}px; text-align: center;
    background: rgba(251, 250, 247, 0.95); box-shadow: 0 10px 34px rgba(60, 50, 35, 0.16), 0 1px 3px rgba(60, 50, 35, 0.12); }
  #promo .kicker { font: 650 ${18 * k}px/1.1 Inter, system-ui, sans-serif; letter-spacing: 0.12em; text-transform: uppercase; color: #b13a15; }
  #promo .title { margin-top: ${12 * k}px; font: 500 ${54 * k}px/1.05 Fraunces, Georgia, serif; letter-spacing: -0.015em; }
  #promo .sub { margin-top: ${12 * k}px; font: 400 ${24 * k}px/1.3 Inter, system-ui, sans-serif; color: #4a453e; }
  #promo .bg { position: absolute; inset: 0; background: radial-gradient(120% 90% at 50% 30%, #f4f1ec 0%, #d9d3c8 100%); }
  #promo .dip { opacity: var(--dip, 0); }
  #promo .clipview { opacity: var(--clip, 0); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: ${22 * k}px; }
  #promo .clipview img { width: min(${880 * k}px, 74vh); aspect-ratio: 1; border-radius: ${16 * k}px; box-shadow: 0 18px 50px rgba(60, 50, 35, 0.28); }
  #promo .clipview .note { font: 500 ${24 * k}px/1.2 Inter, system-ui, sans-serif; color: #5c564d; }
  #promo .intro { opacity: var(--intro, 0); display: flex; flex-direction: column; justify-content: center; padding: 0 ${120 * k}px; gap: ${26 * k}px; }
  #promo .intro .kicker { font-size: ${22 * k}px; }
  #promo .intro h1 { margin: 0; font: 500 ${104 * k}px/1.02 Fraunces, Georgia, serif; letter-spacing: -0.02em; }
  #promo .intro p { margin: 0; max-width: ${1300 * k}px; font: 400 ${34 * k}px/1.4 Inter, system-ui, sans-serif; color: #3d3832; }
  #promo .end { opacity: var(--end, 0); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: ${20 * k}px; text-align: center; padding: 0 ${60 * k}px; }
  #promo .end svg { width: ${128 * k}px; height: ${128 * k}px; }
  #promo .end h1 { margin: 0; font: 500 ${112 * k}px/1 Fraunces, Georgia, serif; letter-spacing: -0.02em; }
  #promo .end .next { font: 400 ${42 * k}px/1.2 Fraunces, Georgia, serif; color: #3a352f; }
  #promo .end .free { font: 500 ${28 * k}px/1.4 Inter, system-ui, sans-serif; color: #5c564d; }
  #promo .end .url { margin-top: ${14 * k}px; font: 600 ${34 * k}px/1 Inter, system-ui, sans-serif; color: #b13a15; }
  #promo .end .credits { position: absolute; bottom: ${48 * k}px; left: ${100 * k}px; right: ${100 * k}px; font: 400 ${18 * k}px/1.5 Inter, system-ui, sans-serif; color: #7a7368; }
`;

const overlay = (scene) => `
  <div id="promo">
    <div class="caption"><div class="card"><div class="kicker">${esc(scene.kicker ?? '')}</div><div class="title">${esc(scene.title ?? '')}</div><div class="sub">${esc(scene.sub ?? '')}</div></div></div>
    ${scene.clipCaption ? `<div class="bg clipview"><img alt=""><div class="note">${esc(scene.clipCaption)}</div></div>` : ''}
    <div class="bg dip"></div>
    <div class="bg intro">
      <div class="kicker">Your Place · Data · round two</div>
      <h1>What your comments changed</h1>
      <p>You told me what you liked, what you missed and what didn’t work. This is what’s new.</p>
    </div>
    <div class="bg end">
      ${icon}
      <h1>Your Place · Data</h1>
      <div class="next">Next: sun and shade, and longer rides</div>
      <div class="free">Free · No sign-up · Your files never leave your browser</div>
      <div class="url">${esc(SITE)}</div>
      <div class="credits">Map data © OpenStreetMap contributors, OpenMapTiles, OpenFreeMap · Terrain: Mapzen, AWS Terrain Tiles<br>
        Timetables: PID, HVV, Wiener Linien, BKK, VBB and VAG Freiburg, via the Mobility Database · The run in San Francisco is made up</div>
    </div>
  </div>`;

// ------------------------------------------------------------------ rendering

const ease = (t) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, t)));
const lerp = ([a, b], t) => a + (b - a) * t;
const clamp = (v) => Math.max(0, Math.min(1, v));
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });

/** The share dialog open, with the scene's title and second line in it (they go on the image and the clip). */
async function openShare(page, scene) {
  await page.evaluate(() => document.getElementById('share-btn').click());
  await page.waitForFunction(() => document.getElementById('share-dialog').open && !document.getElementById('clip-row').hidden, null, { timeout: 30000 });
  await page.fill('#image-title', scene.clipTitle);
  await page.fill('#image-subtitle', scene.clipSub);
  // the link field shows the local server the video is made on: show the live site's link instead
  await page.evaluate((site) => {
    const url = document.getElementById('share-url');
    url.value = `https://${site}/${new URL(url.value).hash}`;
    document.activeElement?.blur();
  }, SITE);
}

/** The app's own clip of the scene's place, made once: its frames from 3.5 s on, as JPEGs in clip-frames/. */
async function makeClip(page, scene) {
  const file = join(out, `clip-${scene.city.key}.mp4`);
  if (!existsSync(file)) {
    await openShare(page, scene);
    const t0 = Date.now();
    const download = page.waitForEvent('download', { timeout: 1800000 });
    await page.evaluate(() => document.getElementById('clip-btn').click());
    await (await download).saveAs(file);
    console.log(`  the app's clip: ${(statSync(file).size / 1048576).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(0)} s → video-out/clip-${scene.city.key}.mp4`);
    await page.waitForFunction(() => !document.getElementById('share-dialog').open, null, { timeout: 30000 }).catch(() => {});
  }
  rmSync(clipDir, { recursive: true, force: true });
  mkdirSync(clipDir, { recursive: true });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '3.5', '-i', file, '-t', String(scene.clipSeconds + 0.5), '-vf', `fps=${FPS}`, '-q:v', '3', join(clipDir, '%04d.jpg')]);
  return readdirSync(clipDir).filter((f) => f.endsWith('.jpg')).sort();
}

for (const format of Object.keys(FORMATS).filter((f) => !FORMAT_ARG || FORMAT_ARG.includes(f))) {
  const F = FORMATS[format];
  const ctx = await browser.newContext({ viewport: { width: F.width, height: F.height }, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: 'light', locale: 'en-US', acceptDownloads: true });
  await ctx.addInitScript(() => {
    try {
      for (const k of ['yp:tip-pin', 'yp:hint-mouse', 'yp:own']) localStorage.setItem(k, '1');
    } catch {}
  });
  const frames = join(out, `frames-changes-${format}`);
  rmSync(frames, { recursive: true, force: true });
  mkdirSync(frames, { recursive: true });
  let n = 0;
  const framePath = (i) => join(frames, `${String(i).padStart(5, '0')}.jpg`);
  const shot = (page, path) => page.screenshot({ path, type: 'jpeg', quality: 92, timeout: 120000 });
  const hold = (seconds) => {
    const last = framePath(n - 1);
    for (let i = 0; i < Math.round(seconds * FPS); i++) copyFileSync(last, framePath(n++));
  };

  for (const [si, scene] of SCENES.entries()) {
    const first = si === 0;
    const last = si === SCENES.length - 1;
    const t0 = Date.now();
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log(`  [${scene.key}] page error: ${e.message}`));
    const open = !scene.picture && scene.panel[format];
    const left = open ? PANEL_RIGHT + 16 : Math.round(100 * F.k);
    const right = Math.round(100 * F.k);
    let d0 = 0;
    let clipFrames = [];

    if (scene.picture) {
      // the six-city picture, slowly closer
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="${FONTS}"><style>
        html, body { margin: 0; height: 100%; background: #f4f1ec; overflow: hidden; }
        .pic { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; transform: scale(var(--zoom, 1)); }
        .pic img { max-width: 100%; max-height: 100%; }
        ${css(F.k, left, right)}</style></head><body><div class="pic"><img src="${base}__grid/${F.picture}" alt=""></div>${overlay({})}</body></html>`);
      await page.waitForFunction(() => [...document.images].every((im) => im.complete && im.naturalWidth > 0), null, { timeout: 60000 });
    } else {
      await page.goto(`${base}#${scene.hash}`);
      const stage = () => page.waitForFunction(() => ['ready', 'error'].includes(window.__yourPlace?.stage), null, { timeout: 240000 }).catch(() => {});
      await stage();
      if (scene.city) await loadTimetable(page, scene.city);
      if (scene.setup) {
        await scene.setup(page);
        await page.waitForTimeout(500);
        await stage();
      }
      if (scene.ready) await page.waitForFunction(scene.ready, null, { timeout: 240000 });
      if (scene.clipCaption) clipFrames = await makeClip(page, scene);
      await page.evaluate(() => window.__yourPlace.showPin(false));
      // the panel open or closed, and the part of it that shows the change in view
      await page.evaluate(
        ({ open, scroll }) => {
          const toggle = document.getElementById('sheet-toggle');
          if ((toggle.getAttribute('aria-expanded') === 'true') !== open) toggle.click();
          const el = open && scroll && document.querySelector(scroll);
          if (el) el.scrollIntoView({ block: 'center' });
        },
        { open, scroll: scene.scroll },
      );
      await page.addStyleTag({ url: FONTS }).catch(() => console.log('  fonts unavailable, using fallbacks'));
      await page.addStyleTag({ content: css(F.k, left, right) });
      await page.evaluate((html) => document.body.insertAdjacentHTML('beforeend', html), overlay(scene));
      if (scene.clipCaption) await openShare(page, scene);
      await page.waitForTimeout(1500);
      d0 = (await page.evaluate(() => window.__yourPlace.camera())).distance;
    }
    await page.evaluate(() => document.fonts.ready);
    console.log(`${format} ${scene.key}: ready in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

    const frame = async ({ u, s, total, dip = 0, cap = 1, intro = 0, end = 0, clip = 0, clipImg = null }) => {
      const tc = ease(u);
      const cam = scene.cam ? { azimuth: lerp(scene.cam.az, tc), tilt: lerp(scene.cam.tilt, tc), distance: d0 * lerp(scene.cam.dist, tc), targetE: 0, targetN: 0 } : null;
      const transit = scene.transit ? [scene.transit[0] + u * (scene.transit[1] - scene.transit[0]), scene.transit[2]] : null;
      const route = scene.route ? Math.min(1, Math.max(0, (u - 0.06) / 0.9)) : null;
      // a slow pulse round the button the scene is about
      const ring = scene.ring ? 0.5 + 0.5 * Math.sin((s / 1.1) * 2 * Math.PI) : 0;
      await page.evaluate(
        async ({ cam, transit, route, playing, ring, vars, zoom, clipImg }) => {
          const yp = window.__yourPlace;
          if (cam) yp.setCamera(cam);
          if (transit) yp.transitAt(transit[0], transit[1]);
          if (route != null) yp.routeAt(route);
          // the replay as it looks while playing: the button shows pause and the clock runs
          if (playing) document.getElementById('transit-play').setAttribute('aria-pressed', 'true');
          document.documentElement.style.setProperty('--ring', ring);
          const p = document.getElementById('promo');
          for (const [k, v] of Object.entries(vars)) p.style.setProperty(`--${k}`, v);
          document.getElementById('share-dialog')?.style.setProperty('--dlg', 1 - vars.clip);
          const pic = document.querySelector('.pic');
          if (pic) pic.style.setProperty('--zoom', zoom);
          const img = clipImg && p.querySelector('.clipview img');
          if (img && img.getAttribute('src') !== clipImg) {
            img.src = clipImg;
            await img.decode().catch(() => {});
          }
          return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        },
        { cam, transit, route, playing: !!scene.playing, ring, vars: { dip, cap, intro, end, clip }, zoom: 1 + 0.04 * ease(u), clipImg },
      );
      if (clip >= 1) await page.evaluate(() => document.getElementById('share-dialog').open && document.getElementById('share-dialog').close());
    };

    if (PREVIEW) {
      if (first) {
        await frame({ u: 0, s: 0, intro: 1, cap: 0 });
        await shot(page, join(out, `preview-changes-${format}-intro.jpg`));
      }
      await frame({ u: 0.5, s: 0.5 });
      await shot(page, join(out, `preview-changes-${format}-${si + 1}-${scene.key}.jpg`));
      if (clipFrames.length) {
        await frame({ u: 1, s: 0, clip: 1, clipImg: `${base}__clip/${clipFrames[Math.floor(clipFrames.length / 2)]}` });
        await shot(page, join(out, `preview-changes-${format}-${si + 1}-${scene.key}-clip.jpg`));
      }
      if (last) {
        await frame({ u: 1, s: 1, end: 1, cap: 0 });
        await shot(page, join(out, `preview-changes-${format}-end.jpg`));
      }
      await page.close();
      continue;
    }

    if (first) {
      await frame({ u: 0, s: 0, intro: 1, cap: 0 });
      await shot(page, framePath(n++));
      hold(INTRO_S);
    }
    const total = Math.round(scene.seconds * FPS);
    const capOf = (s, length) => (scene.picture ? 0 : clamp(Math.min((s - 0.3) / 0.4, (length - 0.25 - s) / 0.35)));
    // the clip scene goes on with the clip after the dialog, so its caption stays up
    const sceneLength = scene.seconds + (scene.clipSeconds ?? 0);
    for (let i = 0; i < total; i++) {
      const s = i / FPS;
      const u = i / (total - 1);
      const intro = first ? clamp(1 - s / 0.45) : 0;
      const dipIn = first ? 0 : clamp(1 - s / DIP_S);
      const dipOut = last || scene.clipSeconds ? 0 : clamp((s - (scene.seconds - DIP_S)) / DIP_S);
      await frame({ u, s, total, dip: Math.max(dipIn, dipOut), cap: first ? clamp((s - 0.5) / 0.4) : capOf(s, sceneLength), intro });
      await shot(page, framePath(n++));
    }
    if (clipFrames.length) {
      const count = Math.round(scene.clipSeconds * FPS);
      for (let i = 0; i < count; i++) {
        const s = scene.seconds + i / FPS;
        const dipOut = last ? 0 : clamp((s - (sceneLength - DIP_S)) / DIP_S);
        await frame({ u: 1, s, dip: dipOut, cap: capOf(s, sceneLength), clip: clamp(i / (0.3 * FPS)), clipImg: `${base}__clip/${clipFrames[Math.min(i, clipFrames.length - 1)]}` });
        await shot(page, framePath(n++));
      }
    }
    if (last) {
      const fade = Math.round(0.4 * FPS);
      for (let i = 1; i <= fade; i++) {
        await frame({ u: 1, s: scene.seconds, cap: 0, end: i / fade });
        await shot(page, framePath(n++));
      }
      hold(END_S);
    }
    await page.close();
  }
  await ctx.close();
  if (PREVIEW) continue;

  const name = `your-place-data-changes-${format}`;
  const video = join(out, `${name}.mp4`);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', join(frames, '%05d.jpg'), '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', video]);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-vf', `fps=1,scale=${format === '4x5' ? 320 : 480}:-1,tile=6x8`, '-frames:v', '1', '-q:v', '3', join(out, `${name}-sheet.jpg`)]);
  console.log(`${name}.mp4: ${n} frames, ${(n / FPS).toFixed(1)} s, ${(statSync(video).size / 1048576).toFixed(1)} MB`);
  rmSync(frames, { recursive: true, force: true });
}
await browser.close();
server.close();
