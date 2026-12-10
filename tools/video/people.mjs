// "Who lives where, and what it costs": a short video of the Homes, Income and People layers for
// r/dataisbeautiful. One city per point, each with its own country's data: Freiburg's rents from the
// 2022 census; Amsterdam's residents counted per 100 m (CBS, one tap); Rotterdam's home values (CBS, one
// tap); Manhattan's incomes at East 96th Street (US census, a Census Reporter download); then Hamburg's
// centre, the JRC's worldwide estimate against the census's count. The app as it looks, with captions over
// it; frames are captured one by one and encoded with ffmpeg.
//
//   npm run build && node tools/video/people.mjs --zensus=<Zensus2022_Bevoelkerungszahl.zip> --acs=<zip>
//        video-out/your-place-data-people-16x9.mp4 and -4x5.mp4 (then tools/video/music.mjs for the sound)
//   node tools/video/people.mjs --format=16x9      one format
//   node tools/video/people.mjs --preview          one picture per step, to check the framing
//   node tools/video/people.mjs --only=hamburg     some scenes only (with --preview, say)
//
// Needs the map services, PDOK (CBS), the JRC's file on S3, Google Fonts, and two files loaded into the app
// as a person would: the census's population ZIP (18 MB, destatis.de) and Manhattan's median household
// incomes per tract from Census Reporter (table B19013, GeoJSON):
//   https://api.censusreporter.org/1.0/data/download/latest?table_ids=B19013&geo_ids=140|05000US36061&format=geojson The numbers in Hamburg's captions are
// the cells whose middle is inside the 2 km square, worked out from the same files (estimate 47,348,
// census 18,944; the census lists no square with fewer than three people).
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = join(import.meta.dirname, '..', '..');
const dist = join(root, 'dist');
const out = join(root, 'video-out');
mkdirSync(out, { recursive: true });
const args = process.argv.slice(2);
const PREVIEW = args.includes('--preview');
const ONLY = args.find((a) => a.startsWith('--only='))?.slice(7).split(',') ?? null;
const FORMAT_ARG = args.find((a) => a.startsWith('--format='))?.slice(9).split(',') ?? null;
const ZENSUS = args.find((a) => a.startsWith('--zensus='))?.slice(9) ?? null;
const ACS = args.find((a) => a.startsWith('--acs='))?.slice(6) ?? null;
/** files loaded into the app as a person would, and how to tell they're the source shown */
const FILES = { zensus: { path: ZENSUS, name: 'Zensus2022', arg: '--zensus=<Zensus2022_Bevoelkerungszahl.zip>' }, acs: { path: ACS, name: 'B19013', arg: '--acs=<Census Reporter B19013 GeoJSON ZIP>' } };
const SITE = process.env.SITE ?? 'yourplace3d.github.io/3dcitydata';

const FORMATS = {
  '16x9': { width: 1920, height: 1080, k: 1, zoom: 1 },
  // narrower beside the panel: the camera a little further back, so the turning square stays in view
  '4x5': { width: 1080, height: 1350, k: 0.84, zoom: 1.1 },
};
const FPS = 30;
const DIP_S = 0.3;
/** the caption fades out and in again between two steps of one place */
const SWAP_S = 0.28;
const INTRO_S = 2.4;
const END_S = 4.2;
/** the panel's right edge (it is 340 px wide at 16 px from the left, in every format) */
const PANEL_RIGHT = 356;

const provider = (layer, id) => ({ layer, provider: id });
const SCENES = [
  {
    key: 'freiburg',
    hash: 'lat=47.99555&lon=7.85065&km=2&ex=1.5&dl=homes',
    cam: { az: [-16, 10], tilt: [30, 44], dist: [1.0, 0.88] },
    steps: [
      {
        seconds: 5,
        layer: 'homes',
        demo: true,
        kicker: 'Germany’s 2022 census',
        title: 'What rent costs, square by square',
        sub: 'Average rent per m² without heating, per 100 m square · Freiburg',
      },
    ],
  },
  {
    key: 'amsterdam',
    hash: 'lat=52.3702&lon=4.8952&km=2&ex=1.5&dl=people',
    cam: { az: [10, -34], tilt: [34, 46], dist: [1.02, 0.86] },
    steps: [
      {
        seconds: 5,
        ...provider('people', 'nl-cbs-people'),
        kicker: 'Statistics Netherlands (CBS)',
        title: 'How many people live here',
        sub: 'Residents per 100 m square, counted · Amsterdam, 2023',
      },
    ],
  },
  {
    key: 'rotterdam',
    // the south bank: Kop van Zuid's towers, Katendrecht, Afrikaanderwijk
    hash: 'lat=51.9020&lon=4.4950&km=2&ex=1.5&dl=homes',
    cam: { az: [-20, 8], tilt: [32, 45], dist: [1.0, 0.86] },
    steps: [
      {
        seconds: 5,
        ...provider('homes', 'nl-cbs-homes'),
        kicker: 'Statistics Netherlands (CBS)',
        title: 'What a home is worth',
        sub: 'Average home value (WOZ) per neighbourhood · Rotterdam’s south bank',
      },
    ],
  },
  {
    key: 'manhattan',
    // East 96th Street and Park Avenue: the Upper East Side, and East Harlem north of it; the pin in East Harlem
    hash: 'lat=40.7851&lon=-73.9510&km=2&ex=1.5&dl=income&pin=40.78830,-73.94600',
    cam: { az: [-10, 14], tilt: [34, 46], dist: [1.0, 0.86] },
    steps: [
      {
        seconds: 6,
        layer: 'income',
        file: 'acs',
        kicker: 'The US census',
        title: 'What people earn, a few streets apart',
        sub: 'Median household income per tract, 2020–24 · Upper East Side and East Harlem',
      },
    ],
  },
  {
    key: 'hamburg',
    hash: 'lat=53.5503&lon=9.9925&km=2&ex=1.5&dl=people',
    cam: { az: [6, 30], tilt: [36, 46], dist: [1.0, 0.86] },
    steps: [
      {
        seconds: 4.8,
        ...provider('people', 'world-ghs-pop'),
        kicker: 'Hamburg’s centre · 2 × 2 km',
        title: 'The estimate: 47,000 people',
        sub: 'A worldwide estimate (GHS-POP): census counts spread over the buildings by their size',
      },
      {
        seconds: 5.4,
        layer: 'people',
        file: 'zensus',
        kicker: 'Hamburg’s centre · 2 × 2 km',
        title: 'The census counted 19,000',
        sub: 'Offices and shops look like homes from space · grey: fewer than 3 counted',
      },
    ],
  },
].filter((s) => !ONLY || ONLY.includes(s.key));

for (const [key, f] of Object.entries(FILES)) {
  if (SCENES.some((s) => s.steps.some((p) => p.file === key)) && !(f.path && existsSync(f.path))) throw new Error(`${f.arg} is needed`);
}

// ------------------------------------------------------------------ static server for dist/

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.geojson': 'application/geo+json', '.csv': 'text/csv', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg' };
const server = createServer((req, res) => {
  let f = join(dist, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
  if (!existsSync(f)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': MIME[extname(f)] ?? 'application/octet-stream' });
  res.end(readFileSync(f));
});
await new Promise((r) => server.listen(4333, '127.0.0.1', r));
const base = 'http://127.0.0.1:4333/';

// ------------------------------------------------------------------ what's drawn over the app

const icon = readFileSync(join(root, 'public', 'icon.svg'), 'utf8');
const FONTS = 'https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500&family=Inter:wght@400;500;600;650&display=block';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

const css = (k, left, right) => `
  .topbar, .toast, .notice, .status, .welcome, .mouse-hint { display: none !important; }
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
  #promo .intro { opacity: var(--intro, 0); display: flex; flex-direction: column; justify-content: center; padding: 0 ${120 * k}px; gap: ${26 * k}px; }
  #promo .intro .kicker { font-size: ${22 * k}px; }
  #promo .intro h1 { margin: 0; font: 500 ${104 * k}px/1.02 Fraunces, Georgia, serif; letter-spacing: -0.02em; }
  #promo .intro p { margin: 0; max-width: ${1300 * k}px; font: 400 ${34 * k}px/1.4 Inter, system-ui, sans-serif; color: #3d3832; }
  #promo .end { opacity: var(--end, 0); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: ${20 * k}px; text-align: center; padding: 0 ${60 * k}px; }
  #promo .end svg { width: ${128 * k}px; height: ${128 * k}px; }
  #promo .end h1 { margin: 0; font: 500 ${112 * k}px/1 Fraunces, Georgia, serif; letter-spacing: -0.02em; }
  #promo .end .what { font: 400 ${42 * k}px/1.2 Fraunces, Georgia, serif; color: #3a352f; }
  #promo .end .free { font: 500 ${28 * k}px/1.4 Inter, system-ui, sans-serif; color: #5c564d; }
  #promo .end .url { margin-top: ${14 * k}px; font: 600 ${34 * k}px/1 Inter, system-ui, sans-serif; color: #b13a15; }
  #promo .end .credits { position: absolute; bottom: ${48 * k}px; left: ${100 * k}px; right: ${100 * k}px; font: 400 ${18 * k}px/1.5 Inter, system-ui, sans-serif; color: #7a7368; }
`;

const overlay = `
  <div id="promo">
    <div class="caption"><div class="card"><div class="kicker"></div><div class="title"></div><div class="sub"></div></div></div>
    <div class="bg dip"></div>
    <div class="bg intro">
      <div class="kicker">Your Place · Data</div>
      <h1>Who lives where, and what it costs</h1>
      <p>Rents, home values, incomes and people, from census and statistics offices, on 3D models of real cities.</p>
    </div>
    <div class="bg end">
      ${icon}
      <h1>Your Place · Data</h1>
      <div class="what">Open data about your city, in 3D</div>
      <div class="free">Free · No sign-up · Your files never leave your browser</div>
      <div class="url">${esc(SITE)}</div>
      <div class="credits">Map data © OpenStreetMap contributors, OpenMapTiles, OpenFreeMap · Terrain: Mapzen, AWS Terrain Tiles<br>
        Zensus 2022, Statistische Ämter des Bundes und der Länder (dl-de/by-2-0) · CBS, via PDOK (CC BY 4.0) · US Census Bureau, ACS 2020–2024, via Census Reporter · GHS-POP R2023A, European Commission, JRC (CC BY 4.0)</div>
    </div>
  </div>`;

// ------------------------------------------------------------------ rendering

const ease = (t) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, t)));
const lerp = ([a, b], t) => a + (b - a) * t;
const clamp = (v) => Math.max(0, Math.min(1, v));
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });

/** The step's layer on, with its values: the example, a source in one tap, or a file. */
async function enter(page, step) {
  const layer = step.layer;
  const ready = () =>
    page.waitForFunction(
      ({ layer, provider, file }) => {
        const a = window.__yourPlace.areas(layer);
        if (!a || a.status !== 'ready' || !a.tinted) return false;
        if (provider) return a.source?.provider === provider;
        if (file) return (a.source?.name ?? '').includes(file);
        return true;
      },
      { layer, provider: step.provider ?? null, file: step.file ? FILES[step.file].name : null },
      { timeout: 240000 },
    );
  await page.evaluate((layer) => {
    const radio = document.querySelector(`#data-layer-group [data-value="${layer}"]`);
    if (radio.getAttribute('aria-checked') !== 'true') radio.click();
  }, layer);
  const info = await page.evaluate((layer) => window.__yourPlace.areas(layer), layer);
  if (step.provider && info.source?.provider !== step.provider) {
    await page.waitForSelector(`#${layer}-control [data-act="provider"][data-id="${step.provider}"]`, { state: 'attached', timeout: 60000 });
    await page.evaluate(({ layer, id }) => document.querySelector(`#${layer}-control [data-act="provider"][data-id="${id}"]`).click(), { layer, id: step.provider });
  } else if (step.demo && !info.source?.demo) {
    await page.evaluate((layer) => document.querySelector(`#${layer}-control [data-act="demo"]`).click(), layer);
  } else if (step.file) {
    await page.setInputFiles(`#${layer}-control input[type="file"]`, FILES[step.file].path);
  }
  await ready();
  // the panel from its top: the layers, what the colours mean
  await page.evaluate(() => {
    const body = document.getElementById('sheet-body');
    if (body) body.scrollTop = 0;
  });
  await page.waitForTimeout(400);
  const a = await page.evaluate((layer) => window.__yourPlace.areas(layer), layer);
  console.log(`  ${layer}: ${a.source?.provider ?? a.source?.name}, ${a.areas} areas, breaks ${a.breaks.join(' / ')}`);
}

for (const format of Object.keys(FORMATS).filter((f) => !FORMAT_ARG || FORMAT_ARG.includes(f))) {
  const F = FORMATS[format];
  const ctx = await browser.newContext({ viewport: { width: F.width, height: F.height }, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: 'light', locale: 'en-US' });
  await ctx.addInitScript(() => {
    try {
      for (const k of ['yp:tip-pin', 'yp:hint-mouse', 'yp:own']) localStorage.setItem(k, '1');
    } catch {}
  });
  const frames = join(out, `frames-people-${format}`);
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
    await page.goto(`${base}#${scene.hash}`);
    await page.waitForFunction(() => ['ready', 'error'].includes(window.__yourPlace?.stage), null, { timeout: 240000 }).catch(() => {});
    // the panel open, with the layers and the colours' key
    await page.evaluate(() => {
      const toggle = document.getElementById('sheet-toggle');
      if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    });
    await enter(page, scene.steps[0]);
    await page.addStyleTag({ url: FONTS }).catch(() => console.log('  fonts unavailable, using fallbacks'));
    await page.addStyleTag({ content: css(F.k, PANEL_RIGHT + 16, Math.round(100 * F.k)) });
    await page.evaluate((html) => document.body.insertAdjacentHTML('beforeend', html), overlay);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(1500);
    const d0 = (await page.evaluate(() => window.__yourPlace.camera())).distance;
    console.log(`${format} ${scene.key}: ready in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

    const caption = (step) =>
      page.evaluate(({ kicker, title, sub }) => {
        const p = document.getElementById('promo');
        p.querySelector('.kicker').textContent = kicker;
        p.querySelector('.title').textContent = title;
        p.querySelector('.sub').textContent = sub;
      }, step);
    const frame = async (u, vars) => {
      const tc = ease(u);
      const cam = { azimuth: lerp(scene.cam.az, tc), tilt: lerp(scene.cam.tilt, tc), distance: d0 * F.zoom * lerp(scene.cam.dist, tc), targetE: 0, targetN: 0 };
      await page.evaluate(
        ({ cam, vars }) => {
          window.__yourPlace.setCamera(cam);
          const p = document.getElementById('promo');
          for (const [k, v] of Object.entries(vars)) p.style.setProperty(`--${k}`, v);
          return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        },
        { cam, vars: { dip: 0, cap: 1, intro: 0, end: 0, ...vars } },
      );
    };

    const total = scene.steps.reduce((a, p) => a + p.seconds, 0);
    let at = 0;
    for (const [pi, step] of scene.steps.entries()) {
      if (pi > 0) await enter(page, step);
      await caption(step);
      const count = Math.round(step.seconds * FPS);
      if (PREVIEW) {
        if (first && pi === 0) {
          await frame(0, { intro: 1, cap: 0 });
          await shot(page, join(out, `preview-people-${format}-intro.jpg`));
        }
        await frame((at + step.seconds * 0.6) / total, {});
        await shot(page, join(out, `preview-people-${format}-${si + 1}${'abc'[pi]}-${scene.key}-${step.layer}.jpg`));
        at += step.seconds;
        continue;
      }
      if (first && pi === 0) {
        await frame(0, { intro: 1, cap: 0 });
        await shot(page, framePath(n++));
        hold(INTRO_S);
      }
      const firstStep = pi === 0;
      const lastStep = pi === scene.steps.length - 1;
      for (let i = 0; i < count; i++) {
        const s = i / FPS;
        const u = (at + s) / total;
        const intro = first && firstStep ? clamp(1 - s / 0.45) : 0;
        const dipIn = !first && firstStep ? clamp(1 - s / DIP_S) : 0;
        const dipOut = !last && lastStep ? clamp((s - (step.seconds - DIP_S)) / DIP_S) : 0;
        // the caption comes in after the dip (or the intro), and swaps between steps of one place
        const capIn = firstStep ? clamp((s - (first ? 0.5 : 0.3)) / 0.4) : clamp(s / SWAP_S);
        const capOut = lastStep ? clamp((step.seconds - 0.25 - s) / 0.35) : clamp((step.seconds - s) / SWAP_S);
        await frame(u, { intro, dip: Math.max(dipIn, dipOut), cap: Math.min(capIn, capOut) });
        await shot(page, framePath(n++));
      }
      at += step.seconds;
    }
    if (PREVIEW && last) {
      await frame(1, { end: 1, cap: 0 });
      await shot(page, join(out, `preview-people-${format}-end.jpg`));
    }
    if (!PREVIEW && last) {
      const fade = Math.round(0.4 * FPS);
      for (let i = 1; i <= fade; i++) {
        await frame(1, { cap: 0, end: i / fade });
        await shot(page, framePath(n++));
      }
      hold(END_S);
    }
    await page.close();
  }
  await ctx.close();
  if (PREVIEW) continue;

  const name = `your-place-data-people-${format}`;
  const video = join(out, `${name}.mp4`);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', join(frames, '%05d.jpg'), '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', video]);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-vf', `fps=1,scale=${format === '4x5' ? 320 : 480}:-1,tile=6x8`, '-frames:v', '1', '-q:v', '3', join(out, `${name}-sheet.jpg`)]);
  console.log(`${name}.mp4: ${n} frames, ${(n / FPS).toFixed(1)} s, ${(statSync(video).size / 1048576).toFixed(1)} MB`);
  rmSync(frames, { recursive: true, force: true });
}
await browser.close();
server.close();
