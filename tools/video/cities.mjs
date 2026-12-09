// The six-city comparison as a video: a title card, then each city's square for a few seconds around
// 8:00 on the same weekday (fewest vehicles first), with the clock running and the same camera move in
// every city, then the comparison picture. The cities, day and timetables are those of
// tools/video/transit-grid.mjs (./six-cities.mjs); run that first, for the picture at the end and the
// order. Frames are captured one by one and encoded with ffmpeg, like tools/video/data.mjs.
//
//   npm run build && node tools/video/transit-grid.mjs && node tools/video/cities.mjs
//        video-out/your-place-data-six-cities-16x9.mp4 and -4x5.mp4
//   node tools/video/cities.mjs --format=4x5        one format
//   node tools/video/cities.mjs --preview           a few pictures per format, to check the framing
//
// Needs the map services, the Mobility Database and Google Fonts, as the picture does.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { AT_S, CITIES, cityHash, DAY, loadTimetable, MODE_COLOURS, MODE_NAMES, MODE_SWATCH } from './six-cities.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = join(import.meta.dirname, '..', '..');
const dist = join(root, 'dist');
const out = join(root, 'video-out');
const grid = join(out, 'grid');
const args = process.argv.slice(2);
const PREVIEW = args.includes('--preview');
const FORMAT_ARG = args.find((a) => a.startsWith('--format='))?.slice(9).split(',') ?? null;
const SITE = process.env.SITE ?? 'yourplace3d.github.io/3dcitydata';

const FORMATS = {
  // the legend in the city's card beside a wide model; below a tall frame's model
  '16x9': { width: 1920, height: 1080, picture: 'transit-grid.jpg', scale: 1, dist: [1.0, 0.88], shift: 0.09, card: 520, legendInCard: true },
  '4x5': { width: 1080, height: 1350, picture: 'transit-grid-4x5.jpg', scale: 0.86, dist: [0.72, 0.65], shift: 0, card: 760, legendInCard: false },
};
const FPS = 30;
const INTRO_S = 2.6;
const CITY_S = 3.6;
const DIP_S = 0.3;
const OUTRO_FADE_S = 0.5;
const OUTRO_HOLD_S = 5;
/** each city from three minutes before 8:00 to three after, with trails of four minutes */
const FROM_S = AT_S - 180;
const TO_S = AT_S + 180;
const TRAIL_S = 240;
/** the same camera move in every city (the distance is the format's) */
const CAM = { az: [-16, 12], tilt: [42, 50] };

const metaFile = join(grid, 'tiles.json');
if (!existsSync(metaFile) || !existsSync(join(grid, 'transit-grid.jpg'))) throw new Error('run tools/video/transit-grid.mjs first');
const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
// fewest vehicles first, so it builds up
const ORDER = [...CITIES].sort((a, b) => (meta[a.key]?.vehicles ?? 0) - (meta[b.key]?.vehicles ?? 0));

// ------------------------------------------------------------------ static server for dist/ (and the picture)

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg' };
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let f = path.startsWith('/__grid/') ? join(grid, path.slice(8)) : join(dist, path);
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
  if (!existsSync(f)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': MIME[extname(f)] ?? 'application/octet-stream' });
  res.end(readFileSync(f));
});
await new Promise((r) => server.listen(4330, '127.0.0.1', r));
const base = 'http://127.0.0.1:4330/';

// ------------------------------------------------------------------ what's drawn over the app

const dayText = new Date(`${DAY}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const shortDay = new Date(`${DAY}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

const css = (k, card) => `
  .topbar, .fabs, .sheet, .attribution, .toast, .notice, .status, .welcome, .mouse-hint, #quick-play, .compass { display: none !important; }
  #promo { position: fixed; inset: 0; z-index: 100; pointer-events: none; color: #1e1c19; font-family: Inter, system-ui, sans-serif; }
  #promo .top { position: absolute; top: ${44 * k}px; left: ${52 * k}px; right: ${52 * k}px; display: flex; align-items: flex-start; justify-content: space-between; gap: ${24 * k}px; }
  #promo .card, #promo .clock, #promo .legend { background: rgba(251, 250, 247, 0.95); border-radius: ${18 * k}px;
    box-shadow: 0 10px 34px rgba(60, 50, 35, 0.16), 0 1px 3px rgba(60, 50, 35, 0.12); }
  #promo .card { padding: ${22 * k}px ${30 * k}px ${22 * k}px; max-width: ${card * k}px; }
  #promo .kicker { font: 650 ${17 * k}px/1 Inter, system-ui, sans-serif; letter-spacing: 0.16em; text-transform: uppercase; color: #b13a15; }
  #promo .title { margin-top: ${12 * k}px; font: 500 ${72 * k}px/1 Fraunces, Georgia, serif; letter-spacing: -0.015em; }
  #promo .count { margin-top: ${14 * k}px; font: 650 ${30 * k}px/1.2 Inter, system-ui, sans-serif; }
  #promo .count span { font-weight: 400; color: #5c564d; }
  #promo .note { margin-top: ${8 * k}px; font: 400 ${20 * k}px/1.35 Inter, system-ui, sans-serif; color: #6b645a; }
  #promo .clock { padding: ${18 * k}px ${26 * k}px; text-align: right; }
  #promo .clock .hm { font: 600 ${60 * k}px/1 Inter, system-ui, sans-serif; font-variant-numeric: tabular-nums; letter-spacing: -0.01em; }
  #promo .clock .day { margin-top: ${8 * k}px; font: 400 ${19 * k}px/1 Inter, system-ui, sans-serif; color: #6b645a; }
  #promo .card .legend { position: static; transform: none; display: grid; gap: ${10 * k}px; margin-top: ${18 * k}px; padding: ${16 * k}px 0 0;
    border-top: 1px solid rgba(60, 50, 35, 0.14); border-radius: 0; box-shadow: none; background: none; max-width: none; font-size: ${20 * k}px; }
  #promo > .legend { position: absolute; bottom: ${40 * k}px; left: 50%; transform: translateX(-50%); display: flex; gap: ${10 * k}px ${30 * k}px; flex-wrap: wrap;
    justify-content: center; margin: 0; padding: ${16 * k}px ${26 * k}px; list-style: none; font: 400 ${21 * k}px/1.2 Inter, system-ui, sans-serif; white-space: nowrap;
    max-width: calc(100% - ${80 * k}px); }
  #promo .legend li { display: flex; align-items: center; gap: ${10 * k}px; }
  #promo .legend i { display: inline-block; width: ${36 * k}px; height: ${10 * k}px; border-radius: ${5 * k}px; }
  #promo .dip, #promo .intro, #promo .outro { position: absolute; inset: 0; background: radial-gradient(120% 90% at 50% 30%, #f4f1ec 0%, #d9d3c8 100%); }
  #promo .dip { opacity: var(--dip, 0); }
  #promo .intro { opacity: var(--intro, 0); display: flex; flex-direction: column; justify-content: center; padding: 0 ${120 * k}px; gap: ${26 * k}px; }
  #promo .intro .kicker { font-size: ${22 * k}px; }
  #promo .intro h1 { margin: 0; font: 500 ${104 * k}px/1.02 Fraunces, Georgia, serif; letter-spacing: -0.02em; }
  #promo .intro p { margin: 0; max-width: ${1300 * k}px; font: 400 ${34 * k}px/1.4 Inter, system-ui, sans-serif; color: #3d3832; }
  #promo .intro .site { font: 600 ${26 * k}px/1 Inter, system-ui, sans-serif; color: #b13a15; }
  #promo .outro { opacity: var(--outro, 0); background: #f4f1ec; display: flex; align-items: center; justify-content: center; }
  #promo .outro img { max-width: 100%; max-height: 100%; object-fit: contain; }
`;

const overlay = ({ city, i, count, note, modes, format }) => {
  const legend = `<ul class="legend">${modes.map((m) => `<li><i style="background:${MODE_SWATCH[m] ?? MODE_COLOURS[m]}"></i>${esc(MODE_NAMES[m])}</li>`).join('')}</ul>`;
  const inCard = FORMATS[format].legendInCard;
  return `
  <div id="promo">
    <div class="top">
      <div class="card">
        <div class="kicker">${i + 1} of ${ORDER.length} · the same 2 km square</div>
        <div class="title">${esc(city.name)}</div>
        <div class="count">${count} vehicles <span>at 8:00</span></div>
        <div class="note">${esc(note)}</div>
        ${inCard ? legend : ''}
      </div>
      <div class="clock"><div class="hm">07:57</div><div class="day">${esc(shortDay)}</div></div>
    </div>
    ${inCard ? '' : legend}
    <div class="dip"></div>
    <div class="intro">
      <div class="kicker">${esc(dayText)} · from the public timetables</div>
      <h1>Six city centres at 8 in the morning</h1>
      <p>Every vehicle on the same 2 km square in each city, where its timetable puts it. Same scale, same view, same moment.</p>
      <div class="site">Your Place · Data · ${esc(SITE)}</div>
    </div>
    <div class="outro"><img src="/__grid/${FORMATS[format].picture}" alt=""></div>
  </div>`;
};

// ------------------------------------------------------------------ rendering

const ease = (t) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, t)));
const lerp = ([a, b], t) => a + (b - a) * t;
const clamp = (v) => Math.max(0, Math.min(1, v));
const hm = (s) => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });

for (const format of Object.keys(FORMATS).filter((f) => !FORMAT_ARG || FORMAT_ARG.includes(f))) {
  const F = FORMATS[format];
  const ctx = await browser.newContext({ viewport: { width: F.width, height: F.height }, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: 'light', locale: 'en-US' });
  await ctx.addInitScript(() => {
    try {
      for (const k of ['yp:tip-pin', 'yp:hint-mouse', 'yp:own']) localStorage.setItem(k, '1');
    } catch {}
  });
  const frames = join(out, `frames-cities-${format}`);
  rmSync(frames, { recursive: true, force: true });
  mkdirSync(frames, { recursive: true });
  let n = 0;
  const framePath = (i) => join(frames, `${String(i).padStart(5, '0')}.jpg`);
  const shot = (page, path) => page.screenshot({ path, type: 'jpeg', quality: 92, timeout: 120000 });
  const hold = (seconds) => {
    const last = framePath(n - 1);
    for (let i = 0; i < Math.round(seconds * FPS); i++) copyFileSync(last, framePath(n++));
  };

  for (const [i, city] of ORDER.entries()) {
    const first = i === 0;
    const last = i === ORDER.length - 1;
    const t0 = Date.now();
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log(`  [${city.key}] page error: ${e.message}`));
    await page.goto(`${base}#${cityHash(city)}`);
    await page.waitForFunction(() => ['ready', 'error'].includes(window.__yourPlace?.stage), null, { timeout: 240000 }).catch(() => {});
    await loadTimetable(page, city);
    const info = await page.evaluate(
      ({ at, trail }) => {
        const yp = window.__yourPlace;
        yp.showPin(false);
        yp.transitAt(at, trail);
        const t = yp.transit();
        return { vehicles: t.vehicles, modes: [...new Set(t.lines.map((l) => l.split(':')[0]))], d0: yp.camera().distance };
      },
      { at: AT_S, trail: TRAIL_S },
    );
    const modes = Object.keys(MODE_COLOURS).filter((m) => info.modes.includes(m));
    await page.addStyleTag({ url: 'https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500&family=Inter:wght@400;500;600;650&display=block' }).catch(() => console.log('  fonts unavailable, using fallbacks'));
    await page.addStyleTag({ content: css(F.scale, F.card) });
    await page.evaluate((html) => document.body.insertAdjacentHTML('beforeend', html), overlay({ city, i, count: info.vehicles, note: city.note, modes, format }));
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => [...document.images].every((im) => im.complete && im.naturalWidth > 0), null, { timeout: 60000 });
    await page.waitForTimeout(1500);
    console.log(`${format} ${city.key}: ${info.vehicles} vehicles at 8:00 (${modes.join(', ')}), ${((Date.now() - t0) / 1000).toFixed(0)} s to load`);

    // the model a little right of the card in a wide frame: the camera's target moved to the screen's left
    const camAt = (tc) => {
      const az = lerp(CAM.az, tc);
      const distance = info.d0 * lerp(F.dist, tc);
      const r = (az * Math.PI) / 180;
      const shift = distance * F.shift;
      return { azimuth: az, tilt: lerp(CAM.tilt, tc), distance, targetE: -shift * Math.cos(r), targetN: -shift * Math.sin(r) };
    };
    const frame = async ({ u, dip = 0, intro = 0, outro = 0 }) => {
      const tc = ease(u);
      const time = FROM_S + u * (TO_S - FROM_S);
      await page.evaluate(
        ({ cam, time, trail, clock, dip, intro, outro }) => {
          const yp = window.__yourPlace;
          yp.setCamera(cam);
          yp.transitAt(time, trail);
          const p = document.getElementById('promo');
          p.querySelector('.clock .hm').textContent = clock;
          p.style.setProperty('--dip', dip);
          p.style.setProperty('--intro', intro);
          p.style.setProperty('--outro', outro);
          return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        },
        { cam: camAt(tc), time, trail: TRAIL_S, clock: hm(time), dip, intro, outro },
      );
    };

    if (PREVIEW) {
      if (first) {
        await frame({ u: 0, intro: 1 });
        await shot(page, join(out, `preview-cities-${format}-intro.jpg`));
      }
      await frame({ u: 0.5 });
      await shot(page, join(out, `preview-cities-${format}-${i + 1}-${city.key}.jpg`));
      if (last) {
        await frame({ u: 1, outro: 1 });
        await shot(page, join(out, `preview-cities-${format}-outro.jpg`));
      }
      await page.close();
      continue;
    }

    // the title card over the first city, held, then fading into it
    if (first) {
      await frame({ u: 0, intro: 1 });
      await shot(page, framePath(n++));
      hold(INTRO_S);
    }
    const total = Math.round(CITY_S * FPS);
    for (let k = 0; k < total; k++) {
      const s = k / FPS;
      const u = k / (total - 1);
      const intro = first ? clamp(1 - s / 0.45) : 0;
      const dipIn = first ? 0 : clamp(1 - s / DIP_S);
      const dipOut = last ? 0 : clamp((s - (CITY_S - DIP_S)) / DIP_S);
      await frame({ u, dip: Math.max(dipIn, dipOut), intro });
      await shot(page, framePath(n++));
    }
    // the picture of all six, fading in over the last city, then held
    if (last) {
      const fade = Math.round(OUTRO_FADE_S * FPS);
      for (let k = 1; k <= fade; k++) {
        await frame({ u: 1, outro: ease(k / fade) });
        await shot(page, framePath(n++));
      }
      hold(OUTRO_HOLD_S);
    }
    await page.close();
  }
  await ctx.close();
  if (PREVIEW) continue;

  const name = `your-place-data-six-cities-${format}`;
  const video = join(out, `${name}.mp4`);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', join(frames, '%05d.jpg'), '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', video]);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-vf', `fps=1,scale=${format === '4x5' ? 320 : 480}:-1,tile=6x5`, '-frames:v', '1', '-q:v', '3', join(out, `${name}-sheet.jpg`)]);
  console.log(`${name}.mp4: ${n} frames, ${(n / FPS).toFixed(1)} s, ${(statSync(video).size / 1048576).toFixed(1)} MB`);
  rmSync(frames, { recursive: true, force: true });
}
await browser.close();
server.close();
