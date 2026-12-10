// "Getting around": a short video of the layers about moving through a place. San Francisco's streets
// coloured by their slope, anywhere in the world; a run up its hills from a GPX file, with its climbs and
// height profile; then a day of Hamburg's traffic, hour by hour, from the city's counting points. The app
// as it looks, with captions over it; frames are captured one by one and encoded with ffmpeg.
//
//   npm run build && node tools/video/moving.mjs
//        video-out/your-place-data-moving-16x9.mp4 and -4x5.mp4 (then tools/video/music.mjs for the sound)
//   node tools/video/moving.mjs --format=16x9      one format
//   node tools/video/moving.mjs --preview          one picture per scene, to check the framing
//   node tools/video/moving.mjs --only=traffic     some scenes only (with --preview, say)
//
// Needs the map services, Hamburg's traffic service and Google Fonts. The run is made up: laid along the
// model's own streets at 5:15 a km, and loaded as a GPX file the way a person would load theirs.
// Hamburg's counting points have sent nothing since 5 Dec 2026, 18:00 UTC, and the app shows the last 24
// hours, so the browser's clock is set to the night after Tuesday 1 December, and the app's request for
// counts ends there too, as it would have that night (it asks for everything since its start, and the newest
// day would win). The counts are that day's, real, and the caption names the day (TRAFFIC_DAY).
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
/** the day of traffic shown, and the clock that makes the app show it: half past midnight after it, in Hamburg */
const TRAFFIC_DAY = 'Tuesday 1 December';
const TRAFFIC_CLOCK = '2026-12-01T23:30:00Z';
/** the counts asked for end at midnight in Hamburg: what the service had that night */
const TRAFFIC_UNTIL = '2026-12-01T23:00:00Z';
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

/** The run: from the bay up Hyde Street, down Lombard's bends, and up Telegraph Hill (lat, lon). */
const RUN_WAYPOINTS = [
  [37.80645, -122.42075],
  [37.8044, -122.4202],
  [37.80205, -122.4187],
  [37.80125, -122.4105],
  [37.80237, -122.40583],
];
const RUN_PACE_S_PER_KM = 315;

const SCENES = [
  {
    key: 'steep',
    hash: 'lat=37.7990&lon=-122.4140&km=2&ex=1.5&dl=steep',
    cam: { az: [-24, 6], tilt: [26, 40], dist: [1.02, 0.9] },
    steps: [
      {
        seconds: 5.6,
        layer: 'steep',
        ready: () => (window.__yourPlace.steep()?.pieces ?? 0) > 0,
        kicker: 'Anywhere in the world',
        title: 'Where it gets steep',
        sub: 'Every road and path coloured by its slope · San Francisco',
      },
    ],
  },
  {
    key: 'run',
    hash: 'lat=37.8030&lon=-122.4140&km=2&ex=1.5&dl=steep',
    cam: { az: [12, -14], tilt: [32, 42], dist: [1.02, 0.92] },
    steps: [
      {
        seconds: 8,
        layer: 'steep',
        setup: loadRun,
        ready: () => window.__yourPlace.route()?.shown === true,
        drive: (u) => ['routeAt', [Math.min(1, Math.max(0, (u - 0.06) / 0.9))]],
        scroll: '#route-control',
        kicker: 'Your GPX, never uploaded',
        title: 'Your run, on the real hills',
        sub: 'Up Hyde Street, down Lombard’s bends, up Telegraph Hill · climbs and height profile',
      },
    ],
  },
  {
    key: 'traffic',
    hash: 'lat=53.5511&lon=9.9937&km=2&ex=1.5&dl=traffic',
    clock: TRAFFIC_CLOCK,
    cam: { az: [-10, 18], tilt: [40, 50], dist: [0.95, 0.82] },
    steps: [
      {
        seconds: 8.4,
        layer: 'traffic',
        ready: () => window.__yourPlace.traffic()?.status === 'ready' && window.__yourPlace.traffic()?.shown,
        drive: (u) => ['trafficAt', [Math.min(23, u * 24)]],
        scroll: '#traffic-control',
        kicker: 'Hamburg’s open data',
        title: 'A day of traffic, hour by hour',
        sub: `Cars counted by the city on ${TRAFFIC_DAY} · the streets rise with the traffic`,
      },
    ],
  },
].filter((s) => !ONLY || ONLY.includes(s.key));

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

// ------------------------------------------------------------------ the run, along the model's streets

/** The shortest way along the streets through the waypoints (metres E, N), as points. */
function along(streets, waypoints) {
  const index = new Map();
  const xy = [];
  const adj = [];
  const node = ([e, n]) => {
    const k = `${Math.round(e * 2)},${Math.round(n * 2)}`;
    let i = index.get(k);
    if (i == null) {
      i = xy.length;
      index.set(k, i);
      xy.push([e, n]);
      adj.push([]);
    }
    return i;
  };
  const link = (a, b) => {
    if (a === b) return;
    const d = Math.hypot(xy[a][0] - xy[b][0], xy[a][1] - xy[b][1]);
    adj[a].push([b, d]);
    adj[b].push([a, d]);
  };
  // the tiles' streets don't share points where they cross: cut every piece where another crosses it
  // or ends within a few metres of it
  const segs = [];
  for (const s of streets) {
    if (s.kind === 'motorway') continue;
    for (let k = 1; k < s.pts.length; k++) segs.push({ a: s.pts[k - 1], b: s.pts[k], cuts: [] });
  }
  const CELL = 25;
  const cells = new Map();
  segs.forEach((g, i) => {
    const [e0, e1] = [Math.min(g.a[0], g.b[0]) - 3, Math.max(g.a[0], g.b[0]) + 3];
    const [n0, n1] = [Math.min(g.a[1], g.b[1]) - 3, Math.max(g.a[1], g.b[1]) + 3];
    for (let x = Math.floor(e0 / CELL); x <= Math.floor(e1 / CELL); x++)
      for (let y = Math.floor(n0 / CELL); y <= Math.floor(n1 / CELL); y++) {
        const k = `${x},${y}`;
        if (!cells.has(k)) cells.set(k, []);
        cells.get(k).push(i);
      }
  });
  const project = (p, g) => {
    const dx = g.b[0] - g.a[0];
    const dy = g.b[1] - g.a[1];
    const l2 = dx * dx + dy * dy || 1;
    const t = ((p[0] - g.a[0]) * dx + (p[1] - g.a[1]) * dy) / l2;
    const q = [g.a[0] + t * dx, g.a[1] + t * dy];
    return { t, q, d: Math.hypot(p[0] - q[0], p[1] - q[1]) };
  };
  const seen = new Set();
  for (const list of cells.values()) {
    for (let x = 0; x < list.length; x++)
      for (let y = x + 1; y < list.length; y++) {
        const i = list[x];
        const j = list[y];
        const key = i < j ? i * 1e6 + j : j * 1e6 + i;
        if (seen.has(key)) continue;
        seen.add(key);
        const g = segs[i];
        const h = segs[j];
        // crossing
        const rx = g.b[0] - g.a[0];
        const ry = g.b[1] - g.a[1];
        const sx = h.b[0] - h.a[0];
        const sy = h.b[1] - h.a[1];
        const den = rx * sy - ry * sx;
        if (Math.abs(den) > 1e-9) {
          const qx = h.a[0] - g.a[0];
          const qy = h.a[1] - g.a[1];
          const t = (qx * sy - qy * sx) / den;
          const u = (qx * ry - qy * rx) / den;
          if (t > 0 && t < 1 && u > 0 && u < 1) {
            const p = [g.a[0] + t * rx, g.a[1] + t * ry];
            g.cuts.push([t, p]);
            h.cuts.push([u, p]);
          }
        }
        // an end close to the other piece
        for (const [from, to] of [[g, h], [h, g]])
          for (const p of [from.a, from.b]) {
            const m = project(p, to);
            if (m.d < 3 && m.t > 0 && m.t < 1) {
              to.cuts.push([m.t, m.q]);
              link(node(p), node(m.q));
            }
          }
      }
  }
  for (const g of segs) {
    const pts = [[0, g.a], ...g.cuts.sort((p, q) => p[0] - q[0]), [1, g.b]];
    for (let k = 1; k < pts.length; k++) link(node(pts[k - 1][1]), node(pts[k][1]));
  }
  // and ends that nearly meet (streets cut at tile edges)
  const near = new Map();
  xy.forEach(([e, n], i) => {
    const k = `${Math.floor(e / 3)},${Math.floor(n / 3)}`;
    if (!near.has(k)) near.set(k, []);
    near.get(k).push(i);
  });
  const count = xy.length;
  for (let i = 0; i < count; i++) {
    const [e, n] = xy[i];
    const ce = Math.floor(e / 3);
    const cn = Math.floor(n / 3);
    for (let de = -1; de <= 1; de++)
      for (let dn = -1; dn <= 1; dn++)
        for (const j of near.get(`${ce + de},${cn + dn}`) ?? []) {
          if (j > i && Math.hypot(xy[j][0] - e, xy[j][1] - n) < 2.5 && !adj[i].some(([b]) => b === j)) link(i, j);
        }
  }
  const nearest = ([e, n]) => {
    let best = -1;
    let bd = Infinity;
    xy.forEach(([x, y], i) => {
      const d = Math.hypot(x - e, y - n);
      if (d < bd && adj[i].length) {
        bd = d;
        best = i;
      }
    });
    return best;
  };
  const shortest = (from, to) => {
    const dist = new Float64Array(xy.length).fill(Infinity);
    const prev = new Int32Array(xy.length).fill(-1);
    const heap = [[0, from]];
    dist[from] = 0;
    while (heap.length) {
      // a small binary heap
      const [d, i] = heap[0];
      const last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        for (let k = 0; ; ) {
          const l = 2 * k + 1;
          const r = l + 1;
          let m = k;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === k) break;
          [heap[k], heap[m]] = [heap[m], heap[k]];
          k = m;
        }
      }
      if (d > dist[i]) continue;
      if (i === to) break;
      for (const [j, w] of adj[i]) {
        if (d + w < dist[j]) {
          dist[j] = d + w;
          prev[j] = i;
          heap.push([d + w, j]);
          for (let k = heap.length - 1; k > 0; ) {
            const p = (k - 1) >> 1;
            if (heap[p][0] <= heap[k][0]) break;
            [heap[p], heap[k]] = [heap[k], heap[p]];
            k = p;
          }
        }
      }
    }
    if (!Number.isFinite(dist[to])) throw new Error('no way along the streets between two waypoints');
    const path = [];
    for (let i = to; i !== -1; i = prev[i]) path.push(xy[i]);
    return path.reverse();
  };
  const ids = waypoints.map(nearest);
  const path = [];
  for (let k = 1; k < ids.length; k++) path.push(...shortest(ids[k - 1], ids[k]).slice(k > 1 ? 1 : 0));
  return path;
}

/** A GPX of the run: a point every ~10 m at an even pace. */
function gpx(path, center) {
  const phi = (center.lat * Math.PI) / 180;
  const mLat = 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi);
  const mLon = 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi);
  const pts = [];
  let t = Date.UTC(2026, 9, 4, 14, 0, 0);
  for (let k = 0; k < path.length; k++) {
    const [e0, n0] = path[k];
    const next = path[k + 1];
    const len = next ? Math.hypot(next[0] - e0, next[1] - n0) : 0;
    const steps = Math.max(1, Math.round(len / 10));
    for (let s = 0; s < (next ? steps : 1); s++) {
      const e = next ? e0 + ((next[0] - e0) * s) / steps : e0;
      const n = next ? n0 + ((next[1] - n0) * s) / steps : n0;
      pts.push(`<trkpt lat="${(center.lat + n / mLat).toFixed(7)}" lon="${(center.lon + e / mLon).toFixed(7)}"><time>${new Date(t).toISOString()}</time></trkpt>`);
      t += (((next ? len / steps : 0) / 1000) * RUN_PACE_S_PER_KM) * 1000;
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Your Place video" xmlns="http://www.topografix.com/GPX/1/1">
<trk><name>Two hills</name><trkseg>
${pts.join('\n')}
</trkseg></trk></gpx>
`;
}

async function loadRun(page) {
  const { streets, center } = await page.evaluate(() => ({ streets: window.__yourPlace.streets(), center: window.__yourPlace.state().center }));
  const phi = (center.lat * Math.PI) / 180;
  const mLat = 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi);
  const mLon = 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi);
  const waypoints = RUN_WAYPOINTS.map(([lat, lon]) => [(lon - center.lon) * mLon, (lat - center.lat) * mLat]);
  const path = along(streets, waypoints);
  let km = 0;
  for (let k = 1; k < path.length; k++) km += Math.hypot(path[k][0] - path[k - 1][0], path[k][1] - path[k - 1][1]) / 1000;
  console.log(`  the run: ${path.length} points, ${km.toFixed(2)} km along ${streets.length} streets`);
  await page.setInputFiles('#route-file', { name: 'two-hills.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from(gpx(path, center)) });
}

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
      <h1>Getting around</h1>
      <p>How steep the streets are, your own run on the real hills, and a city’s day of traffic, on 3D models of real places.</p>
    </div>
    <div class="bg end">
      ${icon}
      <h1>Your Place · Data</h1>
      <div class="what">Open data about your city, in 3D</div>
      <div class="free">Free · No sign-up · Your files never leave your browser</div>
      <div class="url">${esc(SITE)}</div>
      <div class="credits">Map data © OpenStreetMap contributors, OpenMapTiles, OpenFreeMap · Terrain: Mapzen, AWS Terrain Tiles<br>
        Traffic counts: Freie und Hansestadt Hamburg, Behörde für Verkehr und Mobilitätswende (dl-de/by-2-0) · The run is made up for this video</div>
    </div>
  </div>`;

// ------------------------------------------------------------------ rendering

const ease = (t) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, t)));
const lerp = ([a, b], t) => a + (b - a) * t;
const clamp = (v) => Math.max(0, Math.min(1, v));
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });

/** The step's layer on, then what it needs (a GPX loaded), until it's drawn; the panel at its part. */
async function enter(page, step) {
  await page.evaluate((layer) => {
    const radio = document.querySelector(`#data-layer-group [data-value="${layer}"]`);
    if (radio.getAttribute('aria-checked') !== 'true') radio.click();
  }, step.layer);
  if (step.setup) await step.setup(page);
  const ok = await page.waitForFunction(step.ready, null, { timeout: 240000 }).then(() => true, () => false);
  if (!ok) throw new Error(`${step.layer}: not ready`);
  await page.evaluate((scroll) => {
    const body = document.getElementById('sheet-body');
    if (body) body.scrollTop = 0;
    const el = scroll && document.querySelector(scroll);
    if (el) el.scrollIntoView({ block: 'start' });
  }, step.scroll ?? null);
  await page.waitForTimeout(400);
}

for (const format of Object.keys(FORMATS).filter((f) => !FORMAT_ARG || FORMAT_ARG.includes(f))) {
  const F = FORMATS[format];
  const ctx = await browser.newContext({ viewport: { width: F.width, height: F.height }, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: 'light', locale: 'en-US', timezoneId: 'Europe/Berlin' });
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
    /** what the scene's step moves each frame (the run, the hour of traffic) */
    let drive = null;
    page.on('pageerror', (e) => console.log(`  [${scene.key}] page error: ${e.message}`));
    if (scene.clock) {
      await page.clock.setFixedTime(new Date(scene.clock));
      await page.route('https://iot.hamburg.de/**', (route) => {
        const url = new URL(route.request().url());
        const expand = url.searchParams.get('$expand');
        if (expand) url.searchParams.set('$expand', expand.replace(/phenomenonTime ge ([^;)]+)/, `phenomenonTime ge $1 and phenomenonTime lt ${TRAFFIC_UNTIL}`));
        return route.continue({ url: url.toString() });
      });
    }
    await page.goto(`${base}#${scene.hash}`);
    await page.waitForFunction(() => ['ready', 'error'].includes(window.__yourPlace?.stage), null, { timeout: 240000 }).catch(() => {});
    // the panel open, with the layers and the colours' key
    await page.evaluate(() => {
      const toggle = document.getElementById('sheet-toggle');
      if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    });
    await enter(page, scene.steps[0]);
    drive = scene.steps[0].drive ?? null;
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
      }, { kicker: step.kicker, title: step.title, sub: step.sub });
    const frame = async (u, vars) => {
      const tc = ease(u);
      const cam = { azimuth: lerp(scene.cam.az, tc), tilt: lerp(scene.cam.tilt, tc), distance: d0 * F.zoom * lerp(scene.cam.dist, tc), targetE: 0, targetN: 0 };
      await page.evaluate(
        ({ cam, vars, drive }) => {
          window.__yourPlace.setCamera(cam);
          if (drive) window.__yourPlace[drive[0]](...drive[1]);
          const p = document.getElementById('promo');
          for (const [k, v] of Object.entries(vars)) p.style.setProperty(`--${k}`, v);
          return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        },
        { cam, vars: { dip: 0, cap: 1, intro: 0, end: 0, ...vars }, drive: drive?.(u) ?? null },
      );
    };

    const total = scene.steps.reduce((a, p) => a + p.seconds, 0);
    let at = 0;
    for (const [pi, step] of scene.steps.entries()) {
      if (pi > 0) {
        await enter(page, step);
        drive = step.drive ?? null;
      }
      await caption(step);
      const count = Math.round(step.seconds * FPS);
      if (PREVIEW) {
        if (first && pi === 0) {
          await frame(0, { intro: 1, cap: 0 });
          await shot(page, join(out, `preview-moving-${format}-intro.jpg`));
        }
        await frame((at + step.seconds * 0.6) / total, {});
        await shot(page, join(out, `preview-moving-${format}-${si + 1}${'abc'[pi]}-${scene.key}-${step.layer}.jpg`));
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
      await shot(page, join(out, `preview-moving-${format}-end.jpg`));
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

  const name = `your-place-data-moving-${format}`;
  const video = join(out, `${name}.mp4`);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', join(frames, '%05d.jpg'), '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', video]);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', video, '-vf', `fps=1,scale=${format === '4x5' ? 320 : 480}:-1,tile=6x8`, '-frames:v', '1', '-q:v', '3', join(out, `${name}-sheet.jpg`)]);
  console.log(`${name}.mp4: ${n} frames, ${(n / FPS).toFixed(1)} s, ${(statSync(video).size / 1048576).toFixed(1)} MB`);
  rmSync(frames, { recursive: true, force: true });
}
await browser.close();
server.close();
