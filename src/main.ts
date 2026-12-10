import './styles.css';
import { resolveToSettlement, reverse, type Place } from './geo/geocode';
import { buildingsQuery, featuresQuery, overpass, parseBuildings, parseFeatures, parseSettlements, pickSettlement, settlementsQuery, type FeatureSet, type Settlement, type SettlementKind } from './geo/osm';
import { DATA_ZOOM, fetchTiles, parseTiles, settlementsFromTiles, tilesForSquare } from './geo/tiles';
import { formatLatLon, makeProjector, round, squareBBox, type LngLat } from './geo/projection';
import { referenceHeight, SERIES_REACH, seriesCenter, squareLabel, withReference } from './geo/series';
import { loadHeightGrid } from './geo/terrain';
import { CityModel, type BuildingFix } from './scene/cityModel';
import { BUILDING_COLOURS, HEIGHT_RAMP } from './scene/buildingsMesh';
import { isWebGL2Available, Viewer } from './scene/viewer';
import { clampSize, decodeState, encodeState, samePlace, type AreaSize, type BuildingStyle, type Layers, type ViewState } from './state';
import { FIX_HEIGHT_MAX, FIX_HEIGHT_MIN, fixesForSquare, makeFix, MAX_FIXES, sameFixes, storedFixes, storeFixes, type Fix } from './fixes';
import type { RoofChoice } from './geo/roof';
import { buildPrint, groundLevels, PRINT_BASE_MAX_MM, PRINT_BASE_MIN_MM, PRINT_BASE_MM, printScale, toBinaryStl, Triangles } from './export/stl';
import { DEFAULT_FILAMENTS, MAX_LEVELS, PAINT, type Filaments } from './export/paint';
import { to3mf } from './export/threemf';
import { buildTiledPrint, MAX_TILES, tileName } from './export/tiles';
import { makeZip, type ZipEntry } from './export/zip';
import { depthInMetres, GREEN_RAISE_MM, shiftMasked, sinkWater, WATER_DEPTH_MM } from './export/water';
import { ROAD_RAISE_MM, type PrintRoad } from './export/roads';
import { ROAD_SINK_MM } from './export/sunkenRoads';
import { addFrame, addLabel, loadGlyphs } from './export/label';
import { GLB_COLOURS, toGlb } from './export/glb';
import { drawMapPoster, exportFileName, makeMapPoster, makePoster, mapPosterMeta, posterFileName, posterMeta } from './ui/poster';
import { MAP_COLOURS, MAP_PALETTES, type MapPalette } from './export/streetMap';
import { setupSearch } from './ui/search';
import { NoticeView } from './ui/notice';
import { StatusView } from './ui/status';
import { count } from './count';
import { inApp, linkAboutPage, markApp, webAddress } from './ios/app';
import { area, direction, distance, num, scale as localScale, t, translatePage } from './i18n';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const PRESETS: Array<{ name: string; detail: string; center: LngLat; size: AreaSize; ex: number }> = [
  { name: 'Stuttgart', detail: t.presets.stuttgart, center: { lat: 48.7765, lon: 9.1772 }, size: 4000, ex: 2 },
  { name: 'Heidelberg', detail: t.presets.heidelberg, center: { lat: 49.4106, lon: 8.7065 }, size: 2000, ex: 1.5 },
  { name: 'Edinburgh', detail: t.presets.edinburgh, center: { lat: 55.9496, lon: -3.1835 }, size: 4000, ex: 1.5 },
  { name: 'Lisbon', detail: t.presets.lisbon, center: { lat: 38.7139, lon: -9.1365 }, size: 2000, ex: 2 },
  { name: 'San Francisco', detail: t.presets.sanFrancisco, center: { lat: 37.7935, lon: -122.4075 }, size: 2000, ex: 1.5 },
  { name: 'Hong Kong', detail: t.presets.hongKong, center: { lat: 22.2795, lon: 114.1605 }, size: 2000, ex: 1 },
];

// ------------------------------------------------------------------ state

// the page's texts in the visitor's language, before anything reads them
translatePage();
if (inApp) {
  markApp();
  linkAboutPage();
}
const app = $('app');
/** the landing page's title; a loaded place puts its name in the tab instead */
const HOME_TITLE = document.title;
let state: ViewState = decodeState(location.hash);
/** Set once this browser has opened a place of its own; until then a shared model ends with an invitation. */
const OWN_KEY = 'yp:own';
let inviteOwn = !!state.center && !readFlag(OWN_KEY);
let model: CityModel | null = null;
let placeLabel = '';
/** set when a shared link to open country is named after the nearest village */
let placeNear = '';
let loadToken = 0;
let abort: AbortController | null = null;
const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#c8431a';

const status = new StatusView($('status'));
const notice = new NoticeView($('notice'), $('notice-text'), $('notice-actions'), $('notice-close'));
const debug = {
  state: () => state,
  stage: 'idle' as 'idle' | 'loading' | 'terrain' | 'ready' | 'error',
  timings: {} as Record<string, number>,
  stats: () => model?.stats() ?? null,
  /** used by tools/inspect to diagnose odd-looking models */
  inspect: () => model?.inspect() ?? null,
  camera: () => (model ? viewer.getCameraState() : null),
  /** whether the camera is still gliding (damping after a drag, or an animation) */
  moving: () => viewer.moving,
  notice: () => (notice.visible ? $('notice-text').textContent : null),
  source: '' as '' | 'tiles' | 'overpass',
  pin: () => model?.pinInfo() ?? null,
  /** the building under the pin, as the height and roof controls see it */
  pinned: () => model?.pinnedBuilding() ?? null,
  buildingAt: (e: number, n: number) => model?.buildingAt([e, n]) ?? null,
  pick: (x: number, y: number) => viewer.pick(x, y),
  /** used by tools/video to drive the camera frame by frame */
  setCamera: (c: Parameters<Viewer['setCameraState']>[0]) => viewer.setCameraState(c),
};
(window as unknown as { __yourPlace: typeof debug }).__yourPlace = debug;

// ------------------------------------------------------------------ boot

if (!isWebGL2Available()) {
  $('unsupported').hidden = false;
  throw new Error('WebGL 2 is not available');
}

const viewer = new Viewer($<HTMLCanvasElement>('scene'));
viewer.onCameraChange(() => {
  updateCompass();
  scheduleHashWrite();
});
viewer.onTap(movePinTo);

renderPresets();
renderLegend();
syncControls();
bindControls();
setupSearch({
  form: $<HTMLFormElement>('search-form'),
  input: $<HTMLInputElement>('search-input'),
  list: $<HTMLUListElement>('suggestions'),
  locate: $<HTMLButtonElement>('locate-btn'),
  bias: () => state.center,
  onPick: (p) => openPlace(p),
  onLocate: locate,
  onError: (m) => status.say(m),
  onNote: (m) => toast(m, 6000),
});

const wide = window.matchMedia('(min-width: 880px)');
const coarse = window.matchMedia('(pointer: coarse)');
bindDoubleClick();
bindMouseHint();
$('gesture-hint').textContent = gestureHint();
coarse.addEventListener('change', () => ($('gesture-hint').textContent = gestureHint()));
if (wide.matches) setSheetOpen(true);
const updateInsets = () => {
  const sheet = $('sheet');
  const visible = wide.matches && app.dataset.mode === 'model';
  viewer.setInsetLeft(visible ? sheet.getBoundingClientRect().right + 8 : 0);
};
new ResizeObserver(updateInsets).observe($('sheet'));
wide.addEventListener('change', updateInsets);

if (state.center) {
  void loadPlace(state.center, { camera: state.camera });
} else {
  setMode('landing');
}

window.addEventListener('hashchange', () => {
  const next = decodeState(location.hash, state);
  if (!next.center) return;
  if (!samePlace(next.center, state.center) || next.size !== state.size) {
    state = next;
    syncControls();
    void loadPlace(next.center, { camera: next.camera });
  } else if (!samePlace(next.pin, state.pin) || !sameFixes(next.fixes, state.fixes)) {
    state.pin = next.pin;
    state.fixes = fixesForSquare(next.center, state.size, next.fixes, []);
    if (model) {
      model.setFixes(localFixes(next.center, state.fixes));
      applyPin(model);
    }
    syncFix(true);
    describe();
    viewer.requestRender();
  }
});

// the iPhone app has its files on the phone already
if ('serviceWorker' in navigator && import.meta.env.PROD && !inApp) {
  navigator.serviceWorker.register('./sw.js').catch(() => undefined);
}
// anonymous usage counts (src/count.ts): the app opened, counted once someone touches the page
count('open');

// ------------------------------------------------------------------ loading pipeline

function overlayPixels(size: number): number {
  const gl = viewer.renderer.getContext();
  const max = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
  const want = viewer.small || size <= 1000 ? 2048 : 4096;
  return Math.min(want, max);
}

function gridResolution(size: number): number {
  return size > 2500 && !viewer.small ? 385 : 257;
}

/** Overpass is only the fallback; don't let a struggling mirror hold the model for minutes. */
const OVERPASS_TIMEOUT_MS = 30_000;
/** Villages within this radius are offered when a square has (almost) no buildings. */
const RESCUE_RADIUS_M = 8000;
const FEW_BUILDINGS = 10;
/** The longest a search may spend finding a postcode's village before the model loads anyway. */
const RESOLVE_BUDGET_MS = 8000;
let pickToken = 0;

/** Zoom of the tiles used to look up villages and towns: one ~12 km tile carries all of them. */
const SETTLEMENT_ZOOM = 11;

/** Villages and towns around a point: from map tiles, else (quick) Overpass. */
async function settlementsNear(center: LngLat, radiusM: number): Promise<Settlement[]> {
  try {
    return await settlementsFromTiles(center, radiusM, SETTLEMENT_ZOOM);
  } catch (err) {
    console.warn('Place lookup from map tiles failed, trying Overpass', err);
    return parseSettlements(await overpass(settlementsQuery(center, radiusM), undefined, 10_000), center);
  }
}

const SIZE_ORDER: SettlementKind[] = ['city', 'town', 'village', 'suburb', 'hamlet'];

/** Resolve with `fallback` if `p` fails or takes longer than `ms`. */
function withinBudget<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), new Promise<T>((resolve) => window.setTimeout(() => resolve(fallback), ms))]);
}

/**
 * Postcode and area results point at the middle of their area — for rural
 * postcodes that is fields between villages. Build the model around the
 * settlement instead: the one the geocoder names, else the nearest one.
 */
async function resolvePick(p: Place): Promise<Place> {
  if (p.kind !== 'postcode' && p.kind !== 'area') return p;
  const list = await settlementsNear(p.center, 15000).catch(() => null);
  if (!list) return (await resolveToSettlement(p).catch(() => null)) ?? p;
  const wanted = p.settlement?.toLowerCase();
  let chosen = wanted ? list.filter((s) => s.name.toLowerCase() === wanted).sort((a, b) => a.distanceM - b.distanceM)[0] : undefined;
  if (!chosen && p.kind === 'postcode') chosen = pickSettlement(list.filter((s) => s.distanceM < 6000)) ?? undefined;
  if (!chosen && p.kind === 'area') {
    // a county or region: its biggest place nearby
    const biggest = SIZE_ORDER.find((k) => list.some((s) => s.kind === k));
    chosen = list.filter((s) => s.kind === biggest).sort((a, b) => a.distanceM - b.distanceM)[0];
  }
  if (!chosen) return p;
  const context = p.kind === 'postcode' ? t.postcodeOf(p.label) : p.label;
  return { label: chosen.name, detail: `${context} · ${t.kind[chosen.kind]}`, center: chosen.center, kind: chosen.kind };
}

async function openPlace(p: Place, opts: { size?: AreaSize; ex?: number } = {}): Promise<void> {
  markOwnPlace();
  state.series = null;
  if (opts.size) state.size = opts.size;
  if (opts.ex) state.exaggeration = opts.ex;
  state.pin = null;
  state.fixes = [];
  syncControls();
  notice.hide();
  const token = ++pickToken;
  // Never leave the user waiting silently: a visible spinner, and a hard time limit after
  // which the model loads at the original point (the empty-square offer still helps there).
  if (p.kind === 'postcode' || p.kind === 'area') status.busy(t.findingVillage(p.label));
  const target = await withinBudget(resolvePick(p), RESOLVE_BUDGET_MS, p);
  if (token !== pickToken) return;
  await loadPlace(target.center, { label: target.label, detail: target.detail });
}

/** When a square comes back (nearly) empty, offer the nearest village or town instead of a bare plain. */
async function offerNearby(center: LngLat, size: AreaSize, count: number, stale: () => boolean): Promise<void> {
  let list: Settlement[];
  try {
    list = await settlementsNear(center, RESCUE_RADIUS_M);
  } catch {
    return;
  }
  if (stale()) return;
  const here = count === 0 ? t.noBuildingsHere : t.fewBuildingsHere(num(count), count);
  // places inside the square are what is empty: suggest the best one outside it
  const best = pickSettlement(list, size * 0.6);
  if (!best) {
    const inside = pickSettlement(list);
    notice.show(
      inside ? t.fewAround(here, inside.name) : t.noVillageWithin(here, num(RESCUE_RADIUS_M / 1000)),
      size < 4000 ? [{ label: t.show4km, onClick: () => setSize(4000) }] : [],
    );
    return;
  }
  notice.show(t.nearest(here, best.name, t.kindInSentence[best.kind], distance(best.distanceM), direction(best.bearingDeg)), [
    { label: t.goTo(best.name), primary: true, onClick: () => void openPlace({ label: best.name, detail: t.kind[best.kind], center: best.center, kind: best.kind }) },
  ]);
}

function setSize(want: AreaSize): void {
  const size = clampSize(want);
  if (size === state.size) return;
  state.size = size;
  if (state.series) {
    // neighbours of another size wouldn't fit
    state.series = null;
    toast(t.seriesEnded, 5000);
  }
  syncControls();
  if (state.center) void loadPlace(state.center, { label: placeLabel || undefined, detail: placeMetaDetail });
}

async function loadPlace(center: LngLat, opts: { label?: string; detail?: string; camera?: ViewState['camera'] } = {}): Promise<void> {
  const token = ++loadToken;
  abort?.abort();
  abort = new AbortController();
  const signal = abort.signal;
  const stale = () => token !== loadToken;
  const size = state.size;

  state.center = center;
  state.camera = opts.camera ?? null;
  // the buildings corrected here before: from the link, and from this device
  state.fixes = fixesForSquare(center, size, state.fixes, storedFixes());
  closeFix();
  setMode('model');
  placeLabel = opts.label ?? '';
  placeNear = '';
  setPlaceTitle(opts.label || formatLatLon(center), opts.detail ?? '');
  if (!opts.label) {
    reverse(center, signal).then((p) => {
      if (!stale() && p) {
        placeLabel = p.label;
        setPlaceTitle(p.label, p.detail);
        describe();
      }
    });
  }
  notice.hide();
  status.reset();
  debug.stage = 'loading';
  const t0 = performance.now();
  debug.timings = {};

  const bbox = squareBBox(center, size);
  // the squares of a bigger map share their terrain grid, so their edges are sampled alike
  const terrainP = loadHeightGrid(center, size, state.series?.n ?? gridResolution(size), signal, state.series?.z);
  // Map data: vector tiles from a CDN (fast, cached). Overpass only if the tiles fail.
  const tilesP = fetchTiles(tilesForSquare(center, size, DATA_ZOOM), signal).then((t) => parseTiles(t, center, size));
  const fallback = (err: unknown) => {
    if (signal.aborted) throw err;
    if (debug.source !== 'overpass') console.warn('Map tiles failed, falling back to Overpass', err);
    debug.source = 'overpass';
  };
  const buildingsP: Promise<(m: CityModel) => void> = tilesP.then(
    (d) => {
      debug.source = 'tiles';
      return (m: CityModel) => m.setBuildingSpecs(d.buildings.map((b) => ({ ...b, estimated: false })));
    },
    (err) => {
      fallback(err);
      return overpass(buildingsQuery(bbox), signal, OVERPASS_TIMEOUT_MS).then((res) => (m: CityModel) => m.setBuildings(parseBuildings(res, center, size)));
    },
  );
  const featuresP: Promise<FeatureSet> = tilesP.then(
    (d) => d.features,
    (err) => {
      fallback(err);
      return overpass(featuresQuery(bbox), signal, OVERPASS_TIMEOUT_MS).then((res) => parseFeatures(res, center));
    },
  );
  const nearbyP: Promise<Settlement[]> = tilesP.then((d) => d.settlements, () => []);
  // avoid unhandled-rejection noise; errors are handled below
  buildingsP.catch(() => undefined);
  featuresP.catch(() => undefined);

  let grid;
  try {
    grid = await terrainP;
  } catch (err) {
    if (stale()) return;
    console.error(err);
    status.set('terrain', 'error', () => loadPlace(center, opts));
    debug.stage = 'error';
    return;
  }
  if (stale()) return;

  const next = new CityModel(grid, overlayPixels(size), accent);
  next.setExaggeration(state.exaggeration);
  next.setContours(state.contours);
  next.setStyle(state.style);
  next.setLayers(state.layers);
  next.setFixes(localFixes(center, state.fixes));
  applyPin(next);
  const old = model;
  model = next;
  viewer.setModel(next);
  old?.dispose();
  viewer.setCameraState(state.camera ?? viewer.defaultCamera());
  updateContourNote();
  status.set('terrain', 'done');
  debug.stage = 'terrain';
  debug.timings.terrain = performance.now() - t0;
  describe();
  writeHash();

  const buildingsTask = buildingsP.then(
    (apply) => {
      if (stale()) return;
      apply(next);
      refreshMapPreview();
      viewer.requestRender();
      status.set('buildings', 'done');
      debug.timings.buildings = performance.now() - t0;
      describe();
      const count = next.stats().buildings;
      if (count < FEW_BUILDINGS) void offerNearby(center, size, count, stale);
    },
    (err) => {
      if (stale()) return;
      console.error(err);
      status.set('buildings', 'error', () => loadPlace(center, { ...opts, label: placeLabel || opts.label, camera: viewer.getCameraState() }));
    },
  );
  void nearbyP.then((list) => {
    // a shared link to open country: name it after the nearest village rather than the county
    if (stale() || placeLabel) return;
    const near = pickSettlement(list.filter((s) => s.distanceM < 4000));
    if (!near) return;
    placeLabel = t.near(near.name);
    placeNear = near.name;
    setPlaceTitle(placeLabel, placeMetaDetail);
    describe();
  });
  const featuresTask = featuresP.then(
    (features) => {
      if (stale()) return;
      next.setFeatures(features);
      refreshMapPreview();
      updateContourNote();
      describe();
      viewer.retarget();
      status.set('layers', 'done');
      debug.timings.layers = performance.now() - t0;
    },
    (err) => {
      if (stale()) return;
      console.error(err);
      status.set('layers', 'error', () => loadPlace(center, { ...opts, label: placeLabel || opts.label, camera: viewer.getCameraState() }));
    },
  );
  await Promise.all([buildingsTask, featuresTask]);
  if (stale()) return;
  debug.timings.total = performance.now() - t0;
  debug.stage = status.get('buildings') === 'error' || status.get('layers') === 'error' ? 'error' : 'ready';
  // in the iPhone app the console goes to Xcode's log: how long the place took on the phone
  if (inApp) console.info(`Your Place: ${debug.stage} in ${Math.round(debug.timings.total)} ms`, JSON.stringify(debug.timings));
  if (debug.stage === 'ready') {
    showGestureTip();
    offerOwnPlace();
    count('model');
  }
}

/**
 * A square of the bigger map, loaded without showing it: terrain, buildings and map layers, ready to
 * print (for "Download the whole map"). Dispose it when done.
 */
async function loadSquareOffscreen(center: LngLat, signal: AbortSignal): Promise<CityModel> {
  const s = state.series!;
  const size = state.size;
  const grid = await loadHeightGrid(center, size, s.n, signal, s.z);
  const m = new CityModel(grid, overlayPixels(size), accent);
  m.setExaggeration(s.ex);
  m.setFixes(localFixes(center, fixesForSquare(center, size, state.fixes, storedFixes())));
  try {
    const d = await fetchTiles(tilesForSquare(center, size, DATA_ZOOM), signal).then((tiles) => parseTiles(tiles, center, size));
    m.setBuildingSpecs(d.buildings.map((b) => ({ ...b, estimated: false })));
    m.setFeatures(d.features);
  } catch (err) {
    if (signal.aborted) {
      m.dispose();
      throw err;
    }
    const bbox = squareBBox(center, size);
    try {
      const [b, f] = await Promise.all([overpass(buildingsQuery(bbox), signal, OVERPASS_TIMEOUT_MS), overpass(featuresQuery(bbox), signal, OVERPASS_TIMEOUT_MS)]);
      m.setBuildings(parseBuildings(b, center, size));
      m.setFeatures(parseFeatures(f, center));
    } catch (err2) {
      m.dispose();
      throw err2;
    }
  }
  return m;
}

// ------------------------------------------------------------------ shared links: "make one of your own"

function readFlag(key: string): boolean {
  try {
    return !!localStorage.getItem(key);
  } catch {
    return false;
  }
}

function markOwnPlace(): void {
  inviteOwn = false;
  try {
    localStorage.setItem(OWN_KEY, '1');
  } catch {
    /* private browsing: the invitation may show again next time */
  }
}

/** Someone who opened a shared model sees it first, then an invitation to make one of their own place. */
function offerOwnPlace(): void {
  if (!inviteOwn) return;
  inviteOwn = false;
  const token = loadToken;
  window.setTimeout(() => {
    if (token !== loadToken || notice.visible || fixOpen()) return;
    notice.show(t.sharedInvite, [
      {
        label: t.makeMyPlace,
        primary: true,
        onClick: () => {
          notice.hide();
          markOwnPlace();
          const input = $<HTMLInputElement>('search-input');
          input.value = '';
          input.focus();
        },
      },
    ]);
  }, 2500);
}

// ------------------------------------------------------------------ the pin: "this one is ours"

/** Put the pin where the state says (e.g. from a shared link), or back on the searched point. */
function applyPin(m: CityModel): void {
  if (state.pin && state.center) {
    const [e, n] = makeProjector(state.center).toLocal(state.pin.lon, state.pin.lat);
    const h = state.size / 2;
    if (Math.abs(e) <= h && Math.abs(n) <= h) return m.setPin(e, n, true);
    state.pin = null; // outside a smaller square
  }
  m.setPin(0, 0, false);
}

/** A click or tap on the model moves the pin there; share links carry it. */
function movePinTo(x: number, y: number): void {
  if (!model || !state.center) return;
  const hit = viewer.pick(x, y);
  if (!hit) return;
  model.setPin(hit.e, hit.n, true);
  state.pin = makeProjector(state.center).toLngLat(hit.e, hit.n);
  viewer.requestRender();
  writeHash();
  const editable = hit.building && !!model.pinnedBuilding();
  // with the height and roof controls open, they follow the pin from building to building
  if (editable && fixOpen()) return syncFix(true);
  closeFix();
  notice.show(hit.building ? t.pinOnBuilding : t.pinOnSpot, [
    { label: t.centreHere, primary: true, onClick: centreOnPin },
    ...(editable ? [{ label: t.fixBuilding, onClick: openFix }] : []),
    { label: t.resetPin, onClick: resetPin },
  ]);
}

/** Build a new square around the pin, e.g. when the house is near the edge. */
function centreOnPin(): void {
  if (!state.pin) return;
  // a square around the pin is off the bigger map's grid
  state.series = null;
  const cam = viewer.getCameraState();
  void loadPlace(state.pin, { camera: { ...cam, targetE: 0, targetN: 0 } });
}

function resetPin(): void {
  state.pin = null;
  model?.setPin(0, 0, false);
  closeFix();
  viewer.requestRender();
  writeHash();
}

// ------------------------------------------------------------------ the pinned building's height and roof

/** Fixes as the model wants them: metres from the square's centre. */
function localFixes(center: LngLat, fixes: Fix[]): BuildingFix[] {
  const proj = makeProjector(center);
  return fixes.map((f) => {
    const [e, n] = proj.toLocal(f.lon, f.lat);
    return { e, n, height: f.height, roof: f.roof };
  });
}

const fixOpen = () => !$('fix').hidden;
/** a height from the slider, waiting for the next frame */
let fixFrame = 0;

function openFix(): void {
  if (!model?.pinnedBuilding()) return;
  notice.hide();
  $('fix').hidden = false;
  syncFix(true);
}

function closeFix(): void {
  cancelAnimationFrame(fixFrame);
  $('fix').hidden = true;
}

/**
 * Show the pinned building in the controls. `whole` also sets the slider and its range: for
 * another building, not while the slider is being dragged.
 */
function syncFix(whole = false): void {
  if (!fixOpen()) return;
  const b = model?.pinnedBuilding();
  if (!b || !state.pin) return closeFix();
  const range = $<HTMLInputElement>('fix-height');
  if (whole) {
    // a height still on its way belonged to the building shown before
    cancelAnimationFrame(fixFrame);
    // room to double a house; a tower's slider reaches further
    range.min = String(Math.max(FIX_HEIGHT_MIN, Math.ceil(b.minHeight * 2) / 2));
    range.max = String(Math.min(FIX_HEIGHT_MAX, Math.max(30, Math.ceil((Math.max(b.height, b.mapHeight) * 2) / 10) * 10)));
    range.value = String(b.height);
  }
  showFixHeight(b.height);
  const fix = b.fixes.length ? state.fixes[b.fixes[b.fixes.length - 1]] : null;
  const roof = b.canRoof ? (fix?.roof ?? 'flat') : 'flat';
  const shown = roof === 'gabled-across' ? 'gabled' : roof;
  for (const r of $('fix-roof').querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
    const on = r.dataset.value === shown;
    r.setAttribute('aria-checked', String(on));
    r.tabIndex = on ? 0 : -1;
    r.disabled = !b.canRoof && !on;
  }
  $('fix-no-roof').hidden = b.canRoof;
  $('fix-turn').hidden = shown !== 'gabled';
  $<HTMLButtonElement>('fix-reset').disabled = !b.fixes.length;
  // the same spot in the 3D editor for OpenStreetMap, for those who want to correct the map itself
  $<HTMLAnchorElement>('fix-osm').href = `https://felispimeja.github.io/osm-simple3d-editor/#19/${state.pin.lat.toFixed(6)}/${state.pin.lon.toFixed(6)}`;
}

function showFixHeight(h: number): void {
  const floors = Math.max(1, Math.round(h / 3));
  $('fix-height-out').textContent = t.fixHeightOut(num(h, Number.isInteger(h) ? 0 : 1), num(floors), floors);
}

/** Change the pinned building; a change back to what the map has drops the fix. */
function changeFix(change: { height?: number; roof?: RoofChoice } | null): void {
  const b = model?.pinnedBuilding();
  if (!model || !b || !state.center || !state.pin) return;
  const old = b.fixes.length ? state.fixes[b.fixes[b.fixes.length - 1]] : null;
  const rest = state.fixes.filter((_, i) => !b.fixes.includes(i));
  const next = change ? makeFix(old ?? state.pin, { height: change.height ?? old?.height, roof: change.roof ?? old?.roof }) : null;
  if (next) {
    if (next.height != null && Math.abs(next.height - b.mapHeight) < 0.05) delete next.height;
    if (next.roof === 'flat') delete next.roof;
  }
  const keep = !!next && (next.height != null || !!next.roof);
  if (keep && rest.length >= MAX_FIXES) toast(t.fixLimit(num(MAX_FIXES)), 6000);
  state.fixes = keep ? [...rest, next].slice(-MAX_FIXES) : rest;
  model.setFixes(localFixes(state.center, state.fixes));
  storeFixes(state.center, state.size, state.fixes);
  syncFix(!change);
  describe();
  viewer.requestRender();
  scheduleHashWrite();
}

function bindFix(): void {
  const range = $<HTMLInputElement>('fix-height');
  const setHeight = (h: number) => {
    showFixHeight(h);
    // rebuilding the buildings once per frame keeps the slider smooth in a dense city
    cancelAnimationFrame(fixFrame);
    fixFrame = requestAnimationFrame(() => changeFix({ height: h }));
  };
  range.addEventListener('input', () => setHeight(Number(range.value)));
  const step = (by: number) => {
    const h = Math.min(Number(range.max), Math.max(Number(range.min), Math.round((Number(range.value) + by) * 2) / 2));
    range.value = String(h);
    setHeight(h);
  };
  $('fix-lower').addEventListener('click', () => step(-0.5));
  $('fix-higher').addEventListener('click', () => step(0.5));
  radioGroup('fix-roof', (v) => changeFix({ roof: v as RoofChoice }));
  $('fix-turn').addEventListener('click', () => {
    const b = model?.pinnedBuilding();
    const roof = b?.fixes.length ? state.fixes[b.fixes[b.fixes.length - 1]].roof : undefined;
    changeFix({ roof: roof === 'gabled' ? 'gabled-across' : 'gabled' });
  });
  $('fix-reset').addEventListener('click', () => changeFix(null));
  $('fix-done').addEventListener('click', closeFix);
  $('fix-close').addEventListener('click', closeFix);
}

/** Once per browser: say how to pin a house and slide the model. */
function showGestureTip(): void {
  // the mouse hint says the same, and stays
  if (!$('mouse-hint').hidden && wide.matches) return;
  try {
    if (localStorage.getItem('yp:tip-pin')) return;
    localStorage.setItem('yp:tip-pin', '1');
  } catch {
    return;
  }
  toast(gestureHint(), 6000);
}

function gestureHint(): string {
  return coarse.matches
    ? t.gestureTouch
    : t.gestureMouse;
}

/** Double-click (or double-tap) a spot: pin it and build a new square around it. */
function bindDoubleClick(): void {
  viewer.onDoubleTap((x, y) => {
    if (!model || !state.center || debug.stage === 'loading') return;
    if (!viewer.pick(x, y)) return;
    movePinTo(x, y);
    notice.hide();
    toast(t.loadingHere);
    centreOnPin();
  });
}

/** On computers with a mouse, a small hint until it's dismissed: the controls aren't obvious. */
function bindMouseHint(): void {
  const hint = $('mouse-hint');
  let dismissed = false;
  try {
    dismissed = !!localStorage.getItem('yp:hint-mouse');
  } catch {
    /* no storage: show it */
  }
  const update = () => (hint.hidden = dismissed || coarse.matches);
  $('mouse-hint-close').addEventListener('click', () => {
    dismissed = true;
    update();
    try {
      localStorage.setItem('yp:hint-mouse', '1');
    } catch {
      /* no storage: hidden for this visit */
    }
  });
  coarse.addEventListener('change', update);
  update();
}

function locate(): void {
  if (!('geolocation' in navigator)) return status.say(t.noGeolocation);
  status.say(t.findingLocation);
  navigator.geolocation.getCurrentPosition(
    (pos) => void openPlace({ label: t.yourLocation, detail: '', center: { lat: pos.coords.latitude, lon: pos.coords.longitude } }),
    (err) => status.say(err.code === err.PERMISSION_DENIED ? t.locationDenied : t.locationFailed),
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 },
  );
}

// ------------------------------------------------------------------ UI: controls

function setMode(mode: 'landing' | 'model'): void {
  app.dataset.mode = mode;
  if (mode === 'landing') document.title = HOME_TITLE;
  updateInsets();
}

function setPlaceTitle(title: string, detail: string): void {
  $('place-title').textContent = title;
  // tabs, history and bookmarks name the place
  document.title = t.docTitle(title);
  placeMetaDetail = detail;
  updateMeta();
}

let placeMetaDetail = '';
function updateMeta(): void {
  const square = state.series ? t.seriesMeta(squareLabel(state.series.i, state.series.j)) : '';
  const parts = [square, placeMetaDetail, area(state.size), t.terrainTimes(num(state.exaggeration, 1))].filter(Boolean);
  $('place-meta').textContent = parts.join(' · ');
}

function setSheetOpen(open: boolean): void {
  $('sheet').dataset.open = String(open);
  $('sheet-toggle').setAttribute('aria-expanded', String(open));
}

function bindControls(): void {
  $('sheet-toggle').addEventListener('click', () => setSheetOpen($('sheet').dataset.open !== 'true'));

  const ex = $<HTMLInputElement>('ex-range');
  let exFrame = 0;
  ex.addEventListener('input', () => {
    state.exaggeration = Number(ex.value);
    $('ex-out').textContent = `×${num(state.exaggeration, 1)}`;
    updateMeta();
    cancelAnimationFrame(exFrame);
    exFrame = requestAnimationFrame(() => {
      model?.setExaggeration(state.exaggeration);
      viewer.retarget();
      viewer.requestRender();
      scheduleHashWrite();
    });
  });

  const sw = $('contour-switch');
  sw.addEventListener('click', () => {
    state.contours = !state.contours;
    sw.setAttribute('aria-checked', String(state.contours));
    model?.setContours(state.contours);
    viewer.requestRender();
    scheduleHashWrite();
  });

  radioGroup('style-group', (v) => {
    state.style = v as BuildingStyle;
    $('legend').hidden = state.style !== 'ramp';
    model?.setStyle(state.style);
    viewer.requestRender();
    scheduleHashWrite();
  });

  // the area: the readout follows the slider, the model loads when it's let go (a pause for keys)
  const sizeRange = $<HTMLInputElement>('size-range');
  let sizeTimer = 0;
  sizeRange.addEventListener('input', () => ($('size-out').textContent = area(clampSize(Number(sizeRange.value)))));
  sizeRange.addEventListener('change', () => {
    window.clearTimeout(sizeTimer);
    sizeTimer = window.setTimeout(() => setSize(Number(sizeRange.value)), 350);
  });

  for (const chip of $('layers-group').querySelectorAll<HTMLButtonElement>('[data-layer]')) {
    chip.addEventListener('click', () => {
      const key = chip.dataset.layer as keyof Layers;
      state.layers = { ...state.layers, [key]: !state.layers[key] };
      chip.setAttribute('aria-pressed', String(state.layers[key]));
      model?.setLayers(state.layers);
      viewer.requestRender();
      scheduleHashWrite();
    });
  }

  $('compass-btn').addEventListener('click', () => viewer.resetNorth());
  $('reset-btn').addEventListener('click', () => viewer.resetView());
  bindFix();
  bindShare();
}

function radioGroup(id: string, onChange: (value: string) => void): void {
  const group = $(id);
  const buttons = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  const select = (b: HTMLButtonElement, focus = false) => {
    for (const x of buttons) {
      x.setAttribute('aria-checked', String(x === b));
      x.tabIndex = x === b ? 0 : -1;
    }
    if (focus) b.focus();
    onChange(b.dataset.value!);
  };
  buttons.forEach((b, i) => {
    b.addEventListener('click', () => select(b));
    b.addEventListener('keydown', (e) => {
      const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
      if (!dir) return;
      e.preventDefault();
      select(buttons[(i + dir + buttons.length) % buttons.length], true);
    });
  });
}

function syncControls(): void {
  const ex = $<HTMLInputElement>('ex-range');
  ex.value = String(state.exaggeration);
  ex.disabled = !!state.series;
  $('ex-out').textContent = `×${num(state.exaggeration, 1)}`;
  $('contour-switch').setAttribute('aria-checked', String(state.contours));
  $<HTMLInputElement>('size-range').value = String(state.size);
  $('size-out').textContent = area(state.size);
  for (const [id, value] of [['style-group', state.style]] as const) {
    for (const b of $(id).querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
      const on = b.dataset.value === value;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
  }
  $('legend').hidden = state.style !== 'ramp';
  for (const chip of $('layers-group').querySelectorAll<HTMLButtonElement>('[data-layer]')) {
    chip.setAttribute('aria-pressed', String(state.layers[chip.dataset.layer as keyof Layers]));
  }
  updateMeta();
}

function updateContourNote(): void {
  if (model) $('contour-note').textContent = t.contourEvery(num(model.stats().contourInterval));
}

function updateCompass(): void {
  const az = viewer.getCameraState().azimuth;
  $('compass-needle').style.transform = `rotate(${az}deg)`;
}

function renderPresets(): void {
  const host = $('presets');
  for (const p of PRESETS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'preset';
    const name = document.createElement('strong');
    name.textContent = p.name;
    const detail = document.createElement('span');
    detail.textContent = p.detail;
    b.append(name, detail);
    b.addEventListener('click', () => {
      $<HTMLInputElement>('search-input').value = p.name;
      openPlace({ label: p.name, detail: p.detail, center: p.center }, { size: p.size, ex: p.ex });
    });
    host.append(b);
  }
}

function renderLegend(): void {
  const max = HEIGHT_RAMP[HEIGHT_RAMP.length - 1][0];
  const pos = (h: number) => (Math.sqrt(h) / Math.sqrt(max)) * 100;
  const ramp = (dir: string) => `linear-gradient(${dir}, ${HEIGHT_RAMP.map(([h, c]) => `${c} ${pos(h).toFixed(1)}%`).join(', ')})`;
  $('legend-bar').style.background = ramp('to right');
  // the building colour swatches, from the same colours the buildings get
  for (const b of $('style-group').querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
    const v = b.dataset.value as keyof typeof BUILDING_COLOURS | 'ramp';
    b.querySelector<HTMLElement>('.style-swatch')!.style.background = v === 'ramp' ? ramp('135deg') : BUILDING_COLOURS[v];
  }
  const labels = $('legend-labels');
  for (const [h] of HEIGHT_RAMP) {
    const s = document.createElement('span');
    s.style.left = `${pos(h)}%`;
    s.textContent = h === max ? t.legendTop(num(h)) : num(h);
    labels.append(s);
  }
}

/** Plain-language summary of the area (spec: accessibility). */
function describe(): void {
  if (!model) return;
  const s = model.stats();
  const relief = Math.round(s.maxElev - s.minElev);
  const lines = [
    placeNear ? t.nearPlace(area(state.size), placeNear) : t.aroundPlace(area(state.size), placeLabel || t.thisPoint),
    t.ground(num(Math.round(s.minElev)), num(Math.round(s.maxElev)), num(relief)),
  ];
  if (model.hasBuildings) {
    lines.push(s.buildings ? t.buildingCount(num(s.buildings), num(Math.round(s.tallest))) : t.noBuildingsSquare);
  }
  $('describe').textContent = lines.join(' ');
  const note = $('estimate-note');
  if (model.hasBuildings && s.estimatedShare >= 0.05) {
    note.hidden = false;
    note.textContent = t.estimated(num(Math.round(s.estimatedShare * 100)));
  } else {
    note.hidden = true;
  }
  $<HTMLCanvasElement>('scene').setAttribute(
    'aria-label',
    t.sceneDescription(lines.join(' ')),
  );
}

// ------------------------------------------------------------------ URL + share

/** Redraws the street map poster's preview while the share menu shows it: for map data that arrives late. */
let refreshMapPreview: () => void = () => undefined;

let hashTimer = 0;
function scheduleHashWrite(): void {
  window.clearTimeout(hashTimer);
  hashTimer = window.setTimeout(writeHash, 350);
}

function writeHash(): void {
  if (!state.center || !model) return;
  state.camera = viewer.getCameraState();
  const h = encodeState(state);
  if (`#${h}` !== location.hash) history.replaceState(null, '', `#${h}`);
}

let toastTimer = 0;
function toast(message: string, ms = 2200): void {
  const t = $('toast');
  t.textContent = message;
  t.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), ms);
}

/**
 * Hand a generated file to the browser as a download. In the iPhone app a download does nothing, so the
 * file goes to the share sheet instead; false when the sheet was closed without saving.
 */
async function saveBlob(blob: Blob, name: string): Promise<boolean> {
  if (inApp) return (await import('./ios/share')).shareFile(blob, name);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return true;
}

function bindShare(): void {
  const dialog = $<HTMLDialogElement>('share-dialog');
  const url = $<HTMLInputElement>('share-url');
  const msg = $('share-msg');
  const nativeBtn = $<HTMLButtonElement>('native-share-btn');
  nativeBtn.hidden = typeof navigator.share !== 'function';

  let printMm = 150;
  let printTiles = 1;
  // the base under the lowest ground: 3 mm unless chosen otherwise (a bigger map keeps the one it began with)
  let baseMm = PRINT_BASE_MM;
  const baseRange = $<HTMLInputElement>('print-base');
  baseRange.min = String(PRINT_BASE_MIN_MM);
  baseRange.max = String(PRINT_BASE_MAX_MM);
  const showBase = () => {
    baseRange.value = String(baseMm);
    $('base-out').textContent = `${num(baseMm)} mm`;
  };
  baseRange.addEventListener('input', () => {
    baseMm = Number(baseRange.value) || PRINT_BASE_MM;
    showBase();
  });
  // a frame goes around one piece: not around tiles, nor around a square of a bigger map
  const frame = $<HTMLInputElement>('print-frame');
  let wantFrame = false;
  frame.addEventListener('change', () => {
    wantFrame = frame.checked;
  });
  const syncFrame = () => {
    const can = printTiles === 1 && !state.series;
    frame.disabled = !can;
    frame.checked = can && wantFrame;
  };
  const updatePrintNote = () => {
    const note = `${localScale(state.size, printMm * printTiles)} · ${t.terrainTimes(num(state.exaggeration, 1))}`;
    const total = num((printMm * printTiles) / 10);
    $('print-label').textContent = printTiles > 1 ? t.tileSize : t.printSize;
    $('print-note').textContent = printTiles > 1 ? t.tilesNote(num(printTiles * printTiles), total, note) : note;
    const colour = $<HTMLInputElement>('print-colour').checked;
    $('stl-btn').textContent = printTiles > 1 ? (colour ? t.colourTilesButton : t.stlTilesButton) : colour ? t.colourButton : t.stlButton;
    $('colour-plan').hidden = !colour;
  };
  // the filament for each part of the colour file, remembered on this device
  const filamentSelects: Array<[number, HTMLSelectElement]> = [
    [PAINT.buildings, $<HTMLSelectElement>('fil-buildings')],
    [PAINT.roads, $<HTMLSelectElement>('fil-roads')],
    [PAINT.water, $<HTMLSelectElement>('fil-water')],
    [PAINT.green, $<HTMLSelectElement>('fil-green')],
    [PAINT.groundMid, $<HTMLSelectElement>('fil-mid')],
    [PAINT.groundHigh, $<HTMLSelectElement>('fil-high')],
  ];
  try {
    const saved = JSON.parse(localStorage.getItem('yp-filaments') ?? 'null');
    if (Array.isArray(saved)) for (const [part, el] of filamentSelects) if (saved[part] >= 1 && saved[part] <= 5) el.value = String(saved[part]);
  } catch {
    /* no storage: the defaults */
  }
  const filaments = (): Filaments => {
    const f = [...DEFAULT_FILAMENTS];
    for (const [part, el] of filamentSelects) f[part] = Number(el.value) || DEFAULT_FILAMENTS[part];
    return f;
  };
  for (const [, el] of filamentSelects) {
    el.addEventListener('change', () => {
      try {
        localStorage.setItem('yp-filaments', JSON.stringify(filaments()));
      } catch {
        /* not remembered, still used */
      }
    });
  }
  // the ground told apart by height, in 2 or 3 levels: remembered too
  const levelsSelect = $<HTMLSelectElement>('fil-levels');
  let wantLevels = 1;
  try {
    const saved = Number(localStorage.getItem('yp-levels'));
    if (Number.isInteger(saved) && saved >= 1 && saved <= MAX_LEVELS) wantLevels = saved;
  } catch {
    /* no storage: one colour */
  }
  /** How many levels are asked for: one in a bigger map, where each square would change level at its own heights. */
  const levelCount = () => (state.series ? 1 : wantLevels);
  const syncLevels = () => {
    const n = levelCount();
    levelsSelect.disabled = !!state.series;
    levelsSelect.value = String(n);
    $('fil-mid-row').hidden = n < 3;
    $('fil-high-row').hidden = n < 2;
  };
  levelsSelect.addEventListener('change', () => {
    wantLevels = Number(levelsSelect.value) || 1;
    try {
      localStorage.setItem('yp-levels', String(wantLevels));
    } catch {
      /* not remembered, still used */
    }
    syncLevels();
  });
  /**
   * "1 ground, 2 buildings and title, 3 roads + parks and woods, 4 water": the filaments in use, in order.
   * With `levels` of ground in the file, the ground's is the low one, and the others are named too.
   */
  const filamentPlan = (f: Filaments, levels = 1): string => {
    const p = t.colourParts;
    const names = [levels > 1 ? p.low : p.ground, p.buildings, p.roads, p.water, p.green, levels > 2 ? p.mid : '', levels > 1 ? p.high : ''];
    const used = [...new Set(f.filter((_, part) => names[part]))].sort((a, b) => a - b);
    return used.map((n) => `${n} ${names.filter((name, part) => name && f[part] === n).join(' + ')}`).join(', ');
  };
  $('print-colour').addEventListener('change', () => updatePrintNote());
  // roads in the print: level with the ground, raised, or cut into it
  let roadsMode = 'level';
  radioGroup('print-roads-group', (v) => {
    roadsMode = v;
  });
  radioGroup('print-size-group', (v) => {
    printMm = Number(v);
    updatePrintNote();
  });

  // ---- a bigger map: squares side by side whose prints fit together
  const seriesPart = () => (state.series ? `${squareLabel(state.series.i, state.series.j).replace(' ', '-')}-` : '');
  const seriesHeader = () => (state.series ? `square ${squareLabel(state.series.i, state.series.j)}, ` : '');
  const ledge = $<HTMLInputElement>('print-ledge');
  const sizeButtons = [...$('print-size-group').querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  /** Show the bigger map's panel and lock what every square must share. */
  function syncSeries(): void {
    const s = state.series;
    // the bigger map stays folded away until asked for, and open while one is on
    if (s) $<HTMLDetailsElement>('series').open = true;
    $('series-intro').hidden = !!s;
    $('series-start').hidden = !!s;
    $('series-on').hidden = !s;
    ledge.disabled = !!s;
    if (s) ledge.checked = false;
    baseRange.disabled = !!s;
    if (s) baseMm = s.base ?? PRINT_BASE_MM;
    showBase();
    syncFrame();
    syncLevels();
    for (const b of sizeButtons) {
      b.disabled = !!s && b.dataset.value !== String(s.mm);
      if (s) {
        b.setAttribute('aria-checked', String(b.dataset.value === String(s.mm)));
        b.tabIndex = b.dataset.value === String(s.mm) ? 0 : -1;
      }
    }
    if (s) {
      printMm = s.mm;
      $('series-where').textContent = t.seriesHere(squareLabel(s.i, s.j));
      $('series-fixed').textContent = t.seriesFixed(num(s.mm / 10), num(s.ex, 1), num(baseMm));
    }
    updatePrintNote();
  }
  for (const b of $('series-pad').querySelectorAll<HTMLButtonElement>('[data-di]')) {
    const label = t.seriesGoTo(t.compass[Number(b.dataset.dir)]);
    b.setAttribute('aria-label', label);
    b.title = label;
    b.addEventListener('click', () => {
      const s = state.series;
      if (!s) return;
      const i = s.i + Number(b.dataset.di);
      const j = s.j + Number(b.dataset.dj);
      if (Math.abs(i) > SERIES_REACH || Math.abs(j) > SERIES_REACH) return;
      state.series = { ...s, i, j };
      state.pin = null;
      dialog.close();
      syncControls();
      void loadPlace(seriesCenter(state.series, state.size), { camera: { ...viewer.getCameraState(), targetE: 0, targetN: 0 } });
    });
  }
  const startBtn = $<HTMLButtonElement>('series-start');
  startBtn.addEventListener('click', async () => {
    const center = state.center;
    if (!model || !center) return;
    if (debug.stage !== 'ready') {
      msg.textContent = t.stillLoading;
      return;
    }
    startBtn.disabled = true;
    msg.textContent = t.seriesStarting;
    // the base: a little below the lowest ground in a wide area around, so the neighbours fit on it too
    let lowest = model.grid.min;
    try {
      const around = await loadHeightGrid(center, Math.min(state.size * 5, 20000), 65);
      lowest = Math.min(lowest, around.min);
    } catch (err) {
      console.error(err);
      msg.textContent = t.seriesFailed;
      startBtn.disabled = false;
      return;
    }
    startBtn.disabled = false;
    const origin = { lat: round(center.lat, 5), lon: round(center.lon, 5) };
    state.series = { origin, i: 0, j: 0, ref: referenceHeight(lowest), n: model.grid.n, z: model.grid.zoom, mm: printMm, ex: state.exaggeration, ...(baseMm === PRINT_BASE_MM ? {} : { base: baseMm }) };
    state.pin = null;
    dialog.close();
    syncControls();
    toast(t.seriesStarted(squareLabel(0, 0)), 7000);
    // load the first square exactly on the map's grid
    void loadPlace(seriesCenter(state.series, state.size), {
      label: placeLabel || undefined,
      detail: placeMetaDetail,
      camera: viewer.getCameraState(),
    });
  });
  let block = 3;
  radioGroup('series-block', (v) => (block = Number(v)));
  const allBtn = $<HTMLButtonElement>('series-all-btn');
  allBtn.addEventListener('click', async () => {
    const s = state.series;
    if (!model || !s) return;
    if (debug.stage !== 'ready') {
      msg.textContent = t.stillLoading;
      return;
    }
    // 2 × 2: this square and the ones east, north and north-east; 3 × 3: the ring around it
    const from = block === 3 ? -1 : 0;
    const squares: Array<{ i: number; j: number }> = [];
    for (let dj = block - 1 + from; dj >= from; dj--) for (let di = from; di < block + from; di++) squares.push({ i: s.i + di, j: s.j + dj });
    allBtn.disabled = startBtn.disabled = true;
    const name = title();
    const scale = printScale(state.size, s.mm);
    const files: ZipEntry[] = [];
    const done = { water: false, green: false, roads: false, sunk: false, painted: false, raisedInstead: false, colour: false };
    const job = new AbortController();
    let bytes = 0;
    try {
      for (const [k, sq] of squares.entries()) {
        msg.textContent = t.seriesBuilding(num(k + 1), num(squares.length));
        await new Promise((r) => window.setTimeout(r, 30)); // let the message show
        const here = sq.i === s.i && sq.j === s.j;
        const m: CityModel = here ? model : await loadSquareOffscreen(seriesCenter({ ...s, ...sq }, state.size), job.signal);
        try {
          const terrain = printLayers(s.mm, m);
          const tris = buildPrint(
            terrain.grid,
            m.printBuildings(s.ref),
            { sideMm: s.mm, baseMm: s.base ?? PRINT_BASE_MM, exaggeration: s.ex, sinkRoadsMm: terrain.sinkRoadsMm, paintRoads: terrain.paintRoads, water: terrain.water, green: terrain.green },
            terrain.roads,
          );
          done.water ||= terrain.done.water;
          done.green ||= terrain.done.green;
          done.roads ||= terrain.done.roads;
          done.sunk ||= !!terrain.sinkRoadsMm;
          done.painted ||= terrain.paintRoads;
          done.raisedInstead ||= tris.roadsRaisedInstead;
          done.colour = terrain.colour;
          const label = squareLabel(sq.i, sq.j);
          const about = `${name}, square ${label}, ${scale}`;
          const data = terrain.colour ? await to3mf(tris, `${name} ${label}`, about, filaments()) : new Uint8Array(toBinaryStl(tris, about));
          files.push({ name: `square-${label.replace(' ', '-')}.${terrain.colour ? '3mf' : 'stl'}`, data });
          bytes += data.byteLength;
        } finally {
          if (m !== model) m.dispose();
        }
        // after the first square, stop early if the whole map wouldn't fit in memory
        const estimate = (bytes / (k + 1)) * squares.length;
        if (k === 0 && estimate > (viewer.small ? 200 : 500) * 1048576) {
          msg.textContent = t.seriesTooBig(num(estimate / 1048576));
          return;
        }
      }
      const rows: string[] = [];
      for (let r = 0; r < block; r++) rows.push(squares.slice(r * block, (r + 1) * block).map((sq) => squareLabel(sq.i, sq.j)).join(' | '));
      const totalM = state.size * block;
      const readme = [
        `Your Place: ${name}`,
        t.readmeMap(block, area(state.size), area(totalM), num(s.mm / 10), num((s.mm * block) / 10), scale, num(s.ex, 1)),
        '',
        t.readmeMapLayout,
        ...rows,
        '',
        done.water ? t.readmeWater(num(WATER_DEPTH_MM)) : '',
        done.green ? t.readmeGreen(num(GREEN_RAISE_MM, 1)) : '',
        !done.roads ? '' : done.raisedInstead || (!done.sunk && !done.painted) ? t.readmeRoads(num(ROAD_RAISE_MM, 1)) : done.sunk ? t.readmeRoadsSunk(num(ROAD_SINK_MM, 1)) : t.readmeRoadsPainted,
        done.colour ? t.readmeColour(filamentPlan(filaments())) : '',
        '',
        t.readmeCredit,
      ].filter((l, i, a) => l || a[i - 1]).join('\n');
      files.push({ name: 'README.txt', data: new TextEncoder().encode(readme) });
      const zip = makeZip(files);
      if (!(await saveBlob(new Blob([zip], { type: 'application/zip' }), exportFileName(name, state.size, `map-${block}x${block}-${s.mm / 10}cm.zip`)))) {
        msg.textContent = '';
        return;
      }
      count('print', done.colour ? '3mf' : 'stl');
      msg.textContent = t.seriesAllSaved(num(squares.length), num(zip.byteLength / 1048576, zip.byteLength < 10485760 ? 1 : 0));
    } catch (err) {
      console.error(err);
      msg.textContent = t.printFailed;
    } finally {
      allBtn.disabled = startBtn.disabled = false;
    }
  });
  $('series-stop').addEventListener('click', () => {
    state.series = null;
    syncControls();
    syncSeries();
    writeHash();
    msg.textContent = t.seriesLeft;
  });
  /**
   * The print's terrain and roads, as chosen: water sunk, parks and woods raised (where the square
   * has them), roads raised or sunk. `done` lists what was changed, for the message and the tiles' note.
   */
  const printLayers = (totalMm: number, m: CityModel = model!, forScreen = false) => {
    const metres = (mm: number) => depthInMetres(mm, totalMm, state.size, state.exaggeration);
    // a square of a bigger map measures from the map's base, so the pieces meet at the seams
    const series = state.series;
    let grid = series ? withReference(m.grid, series.ref) : m.grid;
    const done = { water: false, green: false, roads: false };
    // the colour file paints the water even where it isn't sunk; the model for the screen is always in colour
    const colourFile = $<HTMLInputElement>('print-colour').checked;
    const colour = colourFile || forScreen;
    const sink = $<HTMLInputElement>('print-water').checked;
    const water = sink || colour ? m.printWater() : null;
    if (water && sink) {
      grid = sinkWater(grid, water, metres(WATER_DEPTH_MM));
      done.water = true;
    }
    // likewise the parks and woods: painted in colour even where they aren't raised
    const raise = $<HTMLInputElement>('print-green').checked;
    const green = raise || colour ? m.printGreen() : null;
    if (green && raise) {
      grid = shiftMasked(grid, green, metres(GREEN_RAISE_MM));
      done.green = true;
    }
    // level roads are left out, except in colour: then they're painted, flush with the ground
    const roads: PrintRoad[] = roadsMode !== 'level' || colour ? m.printRoads() : [];
    done.roads = roads.length > 0;
    const sinkRoadsMm = done.roads && roadsMode === 'sunk' ? ROAD_SINK_MM : undefined;
    const paintRoads = done.roads && roadsMode === 'level';
    // the ground told apart by height, where the colour file's plan asks for it: equal steps of the
    // real relief (water not yet sunk, parks not yet raised), fewer or none where it is too flat
    const asked = colourFile ? levelCount() : 1;
    const levelsMm = asked > 1 ? groundLevels(m.grid, totalMm, state.exaggeration, asked) : [];
    const levels = levelsMm.length + 1;
    const perMetre = (totalMm / m.grid.sizeM) * state.exaggeration;
    const heights = levelsMm.map((h) => `${num(Math.round(m.grid.min + h / perMetre))} m`).join(', ');
    const f = filaments();
    // roads, water and parks printed in the ground's own filament take its levels; on screen each keeps its colour
    const levelLike = forScreen ? [] : [PAINT.roads, PAINT.water, PAINT.green].filter((part) => f[part] === 1);
    /** The note once the print is built: sunk roads that had to be raised after all say so. */
    const note = (raisedInstead: boolean) =>
      [
        done.water ? t.waterSunk(num(WATER_DEPTH_MM)) : '',
        done.green ? t.greenRaised(num(GREEN_RAISE_MM, 1)) : '',
        !done.roads ? '' : raisedInstead ? t.roadsRaisedInstead(num(ROAD_RAISE_MM, 1)) : sinkRoadsMm ? t.roadsSunk(num(ROAD_SINK_MM, 1)) : paintRoads ? t.roadsPainted : t.roadsRaised(num(ROAD_RAISE_MM, 1)),
        colour ? t.colourSaved(filamentPlan(f, levels)) : '',
        asked < 2 ? '' : levels > 1 ? t.levelsSaved(heights, levels, levels < asked) : t.levelsFlat,
        series && m.grid.min < series.ref ? t.seriesClamped : '',
      ].join('');
    return {
      grid,
      roads,
      done,
      sinkRoadsMm,
      paintRoads,
      note,
      colour,
      water: colour && water ? water : undefined,
      green: colour && green ? green : undefined,
      levelsMm: levels > 1 ? levelsMm : undefined,
      levelLike,
      /** for the notes: how many levels of ground the file has, and the heights (above sea level) where they change */
      levels,
      heights,
    };
  };
  const tilesRange = $<HTMLInputElement>('tiles-range');
  tilesRange.max = String(MAX_TILES);
  tilesRange.addEventListener('input', () => {
    printTiles = Number(tilesRange.value);
    $('tiles-out').textContent = printTiles > 1 ? t.tilesOut(printTiles) : t.onePiece;
    syncFrame();
    updatePrintNote();
  });

  // the title for poster and print: the place's name until the user writes their own
  const titleInput = $<HTMLInputElement>('print-title');
  const subtitleInput = $<HTMLInputElement>('print-subtitle');
  let autoTitle = '';
  const title = () => titleInput.value.trim() || autoTitle;
  const subtitle = () => subtitleInput.value.trim();
  // the poster's small line: coordinates, area and terrain until the user replaces or clears it
  const metaInput = $<HTMLInputElement>('print-meta');
  let autoMeta = '';
  const syncMeta = () => {
    const meta = !state.center ? '' : poster.style === 'map' ? mapPosterMeta(state.center, state.size) : posterMeta(state.center, state.size, state.exaggeration);
    if (metaInput.value === autoMeta) metaInput.value = meta;
    autoMeta = meta;
    metaInput.placeholder = meta;
  };

  // the poster itself: the 3D view as it stands, or a flat street map; the choice stays on this device
  const poster: { style: 'view' | 'map'; palette: MapPalette } = { style: 'view', palette: 'warm' };
  try {
    const saved = JSON.parse(localStorage.getItem('yp:poster') ?? 'null');
    if (saved?.style === 'map') poster.style = 'map';
    if (MAP_PALETTES.includes(saved?.palette)) poster.palette = saved.palette;
  } catch {
    /* private browsing, or not ours: the defaults */
  }
  const preview = $<HTMLCanvasElement>('map-preview');
  let previewFrame = 0;
  /** Redraw the small poster: it is the download itself, only smaller. */
  const showPreview = () => {
    cancelAnimationFrame(previewFrame);
    previewFrame = requestAnimationFrame(() => {
      if (poster.style !== 'map' || !model || !state.center || !dialog.open) return;
      drawMapPoster(preview, model.mapSheet(), { title: title(), subtitle: subtitle(), meta: metaInput.value, center: state.center, sizeM: state.size }, poster.palette);
    });
  };
  const syncPoster = () => {
    const check = (group: string, value: string) => {
      for (const b of $(group).querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
        const on = b.dataset.value === value;
        b.setAttribute('aria-checked', String(on));
        b.tabIndex = on ? 0 : -1;
      }
    };
    check('poster-style-group', poster.style);
    check('map-palette-group', poster.palette);
    $('map-poster').hidden = poster.style !== 'map';
    syncMeta();
    showPreview();
  };
  const choosePoster = (change: Partial<typeof poster>) => {
    Object.assign(poster, change);
    try {
      localStorage.setItem('yp:poster', JSON.stringify(poster));
    } catch {
      /* private browsing: for this visit only */
    }
    syncPoster();
  };
  radioGroup('poster-style-group', (v) => choosePoster({ style: v === 'map' ? 'map' : 'view' }));
  radioGroup('map-palette-group', (v) => choosePoster({ palette: v as MapPalette }));
  for (const b of $('map-palette-group').querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
    const c = MAP_COLOURS[b.dataset.value as MapPalette];
    // paper, with the colour of its main roads across the corner
    b.querySelector<HTMLElement>('.style-swatch')!.style.background = `linear-gradient(135deg, ${c.paper} 0 56%, ${c.roads.primary} 56% 100%)`;
  }
  for (const input of [titleInput, subtitleInput, metaInput]) input.addEventListener('input', showPreview);
  refreshMapPreview = showPreview;

  $('share-btn').addEventListener('click', () => {
    writeHash();
    url.value = inApp ? webAddress() : location.href;
    msg.textContent = '';
    updatePrintNote();
    const place = placeLabel || (state.center ? formatLatLon(state.center) : '');
    if (!titleInput.value.trim() || titleInput.value === autoTitle) titleInput.value = place;
    autoTitle = place;
    titleInput.placeholder = place;
    syncSeries();
    dialog.showModal();
    syncPoster();
  });

  $('copy-btn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url.value);
      msg.textContent = t.linkCopied;
    } catch {
      url.select();
      msg.textContent = t.selectLink;
    }
  });

  nativeBtn.addEventListener('click', async () => {
    try {
      await navigator.share({ title: placeLabel ? t.shareInApp(placeLabel) : 'Your Place', text: t.shareText(placeLabel || t.thisPlace), url: url.value });
    } catch {
      /* dismissed */
    }
  });

  const posterBtn = $<HTMLButtonElement>('poster-btn');
  posterBtn.addEventListener('click', async () => {
    if (!model || !state.center) return;
    posterBtn.disabled = true;
    msg.textContent = t.renderingPoster;
    try {
      const info = { title: title(), subtitle: subtitle(), meta: metaInput.value, center: state.center, sizeM: state.size, exaggeration: state.exaggeration };
      const sheet = poster.style === 'map' ? model.mapSheet() : null;
      if (sheet) await new Promise((r) => window.setTimeout(r, 30)); // let the message show
      const blob = sheet ? await makeMapPoster(sheet, info, poster.palette) : await makePoster(viewer, info);
      if (!(await saveBlob(blob, sheet ? exportFileName(info.title, info.sizeM, 'map.png') : posterFileName(info.title, info.sizeM)))) {
        msg.textContent = '';
        return;
      }
      count('poster', sheet ? 'map' : 'view');
      msg.textContent = '';
      dialog.close();
      toast(t.posterSaved);
    } catch (err) {
      console.error(err);
      msg.textContent = t.posterFailed;
    } finally {
      posterBtn.disabled = false;
    }
  });

  /**
   * The print in one piece, as chosen: the block with its buildings and roads, then the frame and
   * the title (on a strip in front, or on the frame's front side). `size` says how big it is on the bed.
   */
  const buildPiece = async (name: string, forScreen = false) => {
    const terrain = printLayers(printMm, model!, forScreen);
    const tris = buildPrint(
      terrain.grid,
      model!.printBuildings(state.series?.ref),
      { sideMm: printMm, baseMm, exaggeration: state.exaggeration, sinkRoadsMm: terrain.sinkRoadsMm, paintRoads: terrain.paintRoads, water: terrain.water, green: terrain.green, levelsMm: terrain.levelsMm, levelLike: terrain.levelLike },
      terrain.roads,
    );
    const broken = tris.skipped;
    const framed = frame.checked;
    const label = ledge.checked ? addLabel(tris, await loadGlyphs(), [name, subtitle()], printMm, baseMm, framed) : null;
    const rim = framed ? addFrame(tris, printMm, baseMm, label?.depthMm) : 0;
    const cmOf = (mm: number) => num(Math.round(mm) / 10, Number.isInteger(Math.round(mm) / 10) ? 0 : 1);
    const cm = num(printMm / 10);
    const size = rim
      ? t.printWithFrame(cm, cmOf(printMm + 2 * rim), cmOf(printMm + rim + Math.max(rim, label?.depthMm ?? 0)))
      : label
        ? t.printWithStrip(cm, cmOf(printMm + label.depthMm))
        : t.printSquare(cm);
    return { terrain, tris, broken, label, size };
  };

  // 3D print: terrain block + buildings as one watertight STL, in millimetres
  const stlBtn = $<HTMLButtonElement>('stl-btn');
  stlBtn.addEventListener('click', async () => {
    if (!model || !state.center) return;
    if (debug.stage === 'loading' || debug.stage === 'terrain') {
      msg.textContent = t.stillLoading;
      return;
    }
    stlBtn.disabled = true;
    msg.textContent = t.buildingPrint;
    await new Promise((r) => window.setTimeout(r, 30)); // let the message show
    try {
      const name = title();
      if (printTiles > 1) {
        await saveTiles(name);
        return;
      }
      const scale = printScale(state.size, printMm);
      const { terrain, tris, broken: brokenBuildings, label, size } = await buildPiece(name);
      const about = `${name}, ${seriesHeader()}${state.size / 1000} km, ${scale}, terrain x${state.exaggeration.toFixed(1)}`;
      const stl = terrain.colour ? await to3mf(tris, name, about, filaments()) : toBinaryStl(tris, about);
      const saved = terrain.colour
        ? await saveBlob(new Blob([stl], { type: 'model/3mf' }), exportFileName(name, state.size, `${seriesPart()}${printMm / 10}cm.3mf`))
        : await saveBlob(new Blob([stl], { type: 'model/stl' }), exportFileName(name, state.size, `${seriesPart()}${printMm / 10}cm.stl`));
      if (!saved) {
        msg.textContent = '';
        return;
      }
      count('print', terrain.colour ? '3mf' : 'stl');
      const mb = num(stl.byteLength / 1048576, stl.byteLength < 10485760 ? 1 : 0);
      const left = brokenBuildings ? t.brokenLeftOut(num(brokenBuildings), brokenBuildings) : '';
      const missing = label?.missing.length ? t.fontMissing(label.missing.join(' '), label.missing.length) : '';
      msg.textContent = `${t.saved(size, localScale(state.size, printMm), num(tris.count), mb)}${terrain.note(tris.roadsRaisedInstead)}${left}${missing}`;
    } catch (err) {
      console.error(err);
      msg.textContent = t.printFailed;
    } finally {
      stlBtn.disabled = false;
    }
  });

  // the same model for the screen: a GLB in colour, for 3D programs, presentations and AR viewers
  const glbBtn = $<HTMLButtonElement>('glb-btn');
  glbBtn.addEventListener('click', async () => {
    if (!model || !state.center) return;
    if (debug.stage === 'loading' || debug.stage === 'terrain') {
      msg.textContent = t.stillLoading;
      return;
    }
    glbBtn.disabled = true;
    msg.textContent = t.buildingGlb;
    await new Promise((r) => window.setTimeout(r, 30)); // let the message show
    try {
      const name = title();
      const { tris, size } = await buildPiece(name, true);
      const about = `${name}, ${seriesHeader()}${state.size / 1000} km, ${printScale(state.size, printMm)}, terrain x${state.exaggeration.toFixed(1)}`;
      // the buildings as on screen where they are one colour there (by height they are white, as in a print)
      const colours = [...GLB_COLOURS];
      if (state.style !== 'ramp') colours[PAINT.buildings] = BUILDING_COLOURS[state.style];
      const glb = toGlb(tris, name, about, colours);
      // in the iPhone app the file goes to the share sheet, which can be closed without saving
      if (!(await saveBlob(new Blob([glb], { type: 'model/gltf-binary' }), exportFileName(name, state.size, `${seriesPart()}${printMm / 10}cm.glb`)))) {
        msg.textContent = '';
        return;
      }
      msg.textContent = t.glbSaved(size, num(glb.byteLength / 1048576, glb.byteLength < 10485760 ? 1 : 0));
    } catch (err) {
      console.error(err);
      msg.textContent = t.glbFailed;
    } finally {
      glbBtn.disabled = false;
    }
  });

  /** The print as n × n tiles in a ZIP, with the title strip as its own piece and a note on the layout. */
  async function saveTiles(name: string): Promise<void> {
    if (!model) return;
    const n = printTiles;
    const totalMm = printMm * n;
    const scale = printScale(state.size, totalMm);
    const terrain = printLayers(totalMm);
    const tiles = buildTiledPrint(
      terrain.grid,
      model.printBuildings(state.series?.ref),
      { sideMm: printMm, baseMm, exaggeration: state.exaggeration, sinkRoadsMm: terrain.sinkRoadsMm, paintRoads: terrain.paintRoads, water: terrain.water, green: terrain.green, levelsMm: terrain.levelsMm, levelLike: terrain.levelLike, tiles: n },
      terrain.roads,
    );
    const raisedInstead = tiles.some((tile) => tile.tris.roadsRaisedInstead);
    const ext = terrain.colour ? '3mf' : 'stl';
    /** One piece of the ZIP: an STL, or a colour 3MF (already compressed, so stored as it is). */
    const piece = async (tris: Triangles, title: string, about: string) =>
      terrain.colour ? await to3mf(tris, title, about, filaments()) : new Uint8Array(toBinaryStl(tris, about));
    const files: ZipEntry[] = [];
    for (const tile of tiles) {
      files.push({ name: `tile-${tile.name}.${ext}`, data: await piece(tile.tris, `${name} ${tile.name}`, `${name}, ${seriesHeader()}tile ${tile.name} of ${n}x${n}, ${scale}`) });
    }
    // the most a building was left out in any one tile (one building can be cut into several)
    const broken = Math.max(0, ...tiles.map((t) => t.tris.skipped));
    let label: ReturnType<typeof addLabel> = null;
    if ($<HTMLInputElement>('print-ledge').checked) {
      const ledge = new Triangles();
      label = addLabel(ledge, await loadGlyphs(), [name, subtitle()], printMm, baseMm);
      if (label) files.push({ name: `title.${ext}`, data: await piece(ledge, name, `${name}, title strip`) });
    }
    const last = tileName(n - 1, n - 1);
    const readme = [
      `Your Place: ${name}`,
      t.readmeSize(area(state.size), num(n * n), n, num(printMm / 10), num(totalMm / 10), localScale(state.size, totalMm), num(state.exaggeration, 1)),
      '',
      t.readmeGrid,
      t.readmeCorners(last),
      state.series ? t.readmeSeries(squareLabel(state.series.i, state.series.j)) : '',
      label ? t.readmeStrip(`title.${ext}`) : '',
      terrain.done.water ? t.readmeWater(num(WATER_DEPTH_MM)) : '',
      terrain.done.green ? t.readmeGreen(num(GREEN_RAISE_MM, 1)) : '',
      !terrain.done.roads ? '' : raisedInstead ? t.readmeRoads(num(ROAD_RAISE_MM, 1)) : terrain.sinkRoadsMm ? t.readmeRoadsSunk(num(ROAD_SINK_MM, 1)) : terrain.paintRoads ? t.readmeRoadsPainted : t.readmeRoads(num(ROAD_RAISE_MM, 1)),
      terrain.colour ? t.readmeColour(filamentPlan(filaments(), terrain.levels)) : '',
      terrain.levels > 1 ? t.readmeLevels(terrain.heights, terrain.levels) : '',
      '',
      t.readmeCredit,
    ].filter((l, i, a) => l || a[i - 1]).join('\n');
    files.push({ name: 'README.txt', data: new TextEncoder().encode(readme) });
    const zip = makeZip(files);
    if (!(await saveBlob(new Blob([zip], { type: 'application/zip' }), exportFileName(name, state.size, `${seriesPart()}${n}x${n}-tiles-${printMm / 10}cm.zip`)))) {
      msg.textContent = '';
      return;
    }
    count('print', terrain.colour ? '3mf' : 'stl');
    const triangles = tiles.reduce((s, t) => s + t.tris.count, 0);
    const mb = num(zip.byteLength / 1048576, zip.byteLength < 10485760 ? 1 : 0);
    const left = broken ? t.brokenInTile : '';
    const missing = label?.missing.length ? t.fontMissing(label.missing.join(' '), label.missing.length) : '';
    msg.textContent = `${t.savedTiles(num(n * n), num(printMm / 10), num(totalMm / 10), !!label, localScale(state.size, totalMm), num(triangles), mb)}${terrain.note(raisedInstead)}${left}${missing}`;
  }
}

