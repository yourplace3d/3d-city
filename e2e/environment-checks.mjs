/**
 * End-to-end checks for the Noise and Air layers of Your Place · Data, run by smoke.mjs. Noise:
 * outside the cities with a map (Stuttgart) the panel says so and offers them; Hamburg's map
 * (answered from a made-up image) painted in classes, with the share of each and the level at the
 * pin, wherever the pin goes. Air: fine dust from made-up sensors (one indoors, one with an error
 * code, one in fog), a square with none but one nearby, NO₂ per street outside Berlin and then in
 * Berlin from "Show Berlin", with the street at the pin. Files of the user's own: a noise map (a
 * Shapefile ZIP with Lden and Lnight), NO₂ per street (GeoJSON) and an archive's fine dust (CSV),
 * where nothing is known; a file whose data is elsewhere, and going there. Also checks nothing is
 * asked for while a layer is off, and that the panel fits a phone.
 */

import { noiseMapPng, sensorAnswer, streetAirAnswer, weatherAnswer } from './fixtures/environment.mjs';
import { no2GeoJson, noiseZip, sensorsCsv } from './fixtures/owndata.mjs';

/** the made-up world's cities */
const STUTTGART = { lat: 48.7765, lon: 9.1772 };
const HAMBURG = { lat: 53.5511, lon: 9.9937 };

export async function environmentChecks({ browser, base, routeAll, expect, watchConsole, waitStage, settle, shot }) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  await routeAll(ctx);
  const cors = { 'access-control-allow-origin': '*' };
  const asked = { noise: [], sensors: [], streets: [], weather: [] };
  await ctx.route(/geodienste\.hamburg\.de\/wms_strategische_laermkarten|gdi\.berlin\.de\/services\/wms\/ua_stratlaerm_2022/, (route) => {
    asked.noise.push(route.request().url());
    route.fulfill({ status: 200, contentType: 'image/png', headers: cors, body: noiseMapPng(route.request().url()) });
  });
  await ctx.route(/data\.sensor\.community\/airrohr\/v1\/filter\//, (route) => {
    const url = route.request().url();
    asked.sensors.push(url);
    // Stuttgart has no sensor in the square, one 2.6 km away
    const lat = Number(/box=([-\d.]+)/.exec(url)?.[1]);
    route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(sensorAnswer(url, { far: lat < 50 })) });
  });
  await ctx.route(/api\.brightsky\.dev\//, (route) => {
    const url = route.request().url();
    asked.weather.push(url);
    const { status, body } = weatherAnswer(url);
    route.fulfill({ status, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
  });
  await ctx.route(/gdi\.berlin\.de\/services\/wfs\/ua_luftbelastung_verkehr_2020_2025/, (route) => {
    asked.streets.push(route.request().url());
    route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(streetAirAnswer(route.request().url())) });
  });
  const page = await ctx.newPage();
  watchConsole(page, 'environment');
  const noise = () => page.evaluate(() => window.__yourPlace.noise());
  const air = () => page.evaluate(() => window.__yourPlace.air());
  const settled = (hook) =>
    page.waitForFunction((h) => window.__yourPlace?.stage === 'ready' && ['ready', 'outside', 'error', 'none'].includes(window.__yourPlace[h]()?.status), hook, { timeout: 180000 }).catch(() => undefined);
  const near = (c, p, d = 0.02) => !!c && Math.abs(c.lat - p.lat) < d && Math.abs(c.lon - p.lon) < d;
  const center = () => page.evaluate(() => window.__yourPlace.state().center);
  const moved = (p) => page.waitForFunction((t) => { const c = window.__yourPlace.state().center; return c && Math.abs(c.lat - t.lat) < 0.02 && Math.abs(c.lon - t.lon) < 0.02; }, p, { timeout: 30000 }).catch(() => undefined);
  const text = async (sel) => ((await page.textContent(sel)) ?? '').replace(/\s+/g, ' ').trim();

  // ---- Noise outside the cities with a map
  await page.goto(`${base}#lat=${STUTTGART.lat}&lon=${STUTTGART.lon}&km=2&ex=1.5&dl=steep`);
  await waitStage(page, ['ready', 'error']);
  expect(!asked.noise.length && !asked.sensors.length && !asked.streets.length, 'no noise map or air reading is asked for while those layers are off');
  expect((await page.locator('#data-layer-group [role="radio"]').count()) === 8 && (await page.isHidden('#noise-control')) && (await page.isHidden('#air-control')), 'Noise and Air are two more layers, their panels hidden until picked');
  await page.click('#data-layer-group [data-value="noise"]');
  await settled('noise');
  let n = await noise();
  expect(n.status === 'outside' && !asked.noise.length && /No noise map known for this place yet\./.test(await text('#noise-status')), 'outside Hamburg and Berlin, the noise panel says there’s no map, and asks for none');
  expect((await page.isVisible('#noise-own-load')) && /publish a road noise map every five years/.test(await text('#noise-own-intro')), 'it says where a city’s noise map comes from, and offers to load one');
  expect(
    (await page.isVisible('#noise-places [data-place="hamburg"]')) && (await page.isVisible('#noise-places [data-place="berlin"]')) && /^Try it elsewhere: Hamburg, Berlin$/.test(await text('#noise-elsewhere')) && (await page.isHidden('#noise-key')),
    'and offers Hamburg and Berlin, as elsewhere',
  );
  expect(/dl=noise/.test(await page.evaluate(() => location.hash)), 'the link names the layer');

  // ---- Hamburg's map, from "Show Hamburg"
  await page.click('#noise-places [data-place="hamburg"]');
  await moved(HAMBURG);
  await settled('noise');
  n = await noise();
  const wms = asked.noise.length ? new URL(asked.noise.at(-1)).searchParams : null;
  expect(n.status === 'ready' && n.provider === 'hamburg' && n.shown && near(await center(), HAMBURG), `“Show Hamburg” opens Hamburg with its noise map (${n.status}, ${n.provider})`);
  expect(asked.noise.length === 1 && wms?.get('LAYERS') === 'strasse_tag' && wms?.get('WIDTH') === '1000' && wms?.get('CRS') === 'EPSG:4326', `one image of the square is asked for, 2 m a pixel (${wms?.get('WIDTH')} px)`);
  expect(n.shares.length === 5 && n.shares.every((s) => Math.abs(s - 0.05) < 0.006), `each class’s share of the square is counted (${n.shares.join(' / ')})`);
  expect((await page.locator('#noise-scale li').count()) === 5 && /75 dB and more\s*5 %/.test(await text('#noise-scale')), 'the key shows the five classes with their shares');
  expect(n.pin === 75 && /At the pin: 75 dB and more/.test(await text('#noise-pin')), `the pin on the loud road says how loud it is there (${n.pin})`);
  expect(/Noise map: Freie und Hansestadt Hamburg.*2022 \(dl-de\/zero-2-0\)/.test(await text('#noise-credit')), 'the city is credited, with the map’s year and licence');
  expect(/Noise: on Hamburg’s noise map, 15 % of the square is at 65 dB or more/.test(await text('#describe')), 'the description says how much of the square is loud');
  await settle(page, 1200);
  await shot(page, 'e1-noise-hamburg');

  // the pin 300 m north, away from the road
  const pinNorth = await page.evaluate(() => {
    const s = window.__yourPlace.state();
    return `${(s.center.lat + 300 / 111200).toFixed(5)},${s.center.lon.toFixed(5)}`;
  });
  await page.evaluate((pin) => (location.hash = location.hash.replace(/&pin=[^&]*/, '') + `&pin=${pin}`), pinNorth);
  await page.waitForFunction(() => window.__yourPlace.noise()?.pin === 'none', null, { timeout: 10000 }).catch(() => undefined);
  expect((await noise()).pin === 'none' && /under 55 dB, or not mapped/.test(await text('#noise-pin')), 'a pin away from the road says it’s under 55 dB or not mapped');

  // ---- Air: fine dust in Hamburg
  await page.click('#data-layer-group [data-value="air"]');
  await settled('air');
  let a = await air();
  const sensorUrl = asked.sensors.at(-1) ?? '';
  expect(a.kind === 'pm25' && a.status === 'ready' && a.shown && (await page.isHidden('#noise-control')) && (await page.isVisible('#air-control')), 'Air shows fine dust now by default, in its own panel');
  expect(asked.sensors.length === 1 && /box=53\.5\d+,9\.9\d+,53\.5\d+,10\.0\d+$/.test(sensorUrl), `the sensors in and around the square are asked for once, north-west corner first (${sensorUrl.split('filter/')[1]})`);
  expect(a.sensors.length === 6 && !a.sensors.some((s) => [7, 8, 9].includes(s.id)), `indoor sensors, error codes and sensors outside the square are left out (${a.sensors.map((s) => s.id).join(', ')})`);
  expect(a.sensors.find((s) => s.id === 6)?.humid === true && a.sensors.filter((s) => s.humid).length === 1, 'the reading taken in fog is marked');
  expect(JSON.stringify(a.sensors.map((s) => s.cls).sort()) === JSON.stringify([0, 1, 1, 2, 2, 3]), `each sensor gets its class (${a.sensors.map((s) => `${s.pm25}→${s.cls}`).join(', ')})`);
  expect(/PM2\.5 now: 16 µg\/m³ in the middle of 6 sensors/.test(await text('#air-summary')) && (await page.locator('#air-scale li').count()) === 5, `the panel gives the median and a key (${await text('#air-summary')})`);
  expect(/Nearest sensor to the pin: [\d.]+ µg\/m³, [\d,]+ m away\./.test(await text('#air-pin')), `and the sensor nearest the pin (${await text('#air-pin')})`);
  expect(/Fine dust: Sensor\.Community \(ODbL 1\.0\)/.test(await text('#air-credit')) && /PM2\.5 now/.test(await text('#describe')), 'Sensor.Community is credited, and the description says what the air is like');
  await page.waitForFunction(() => window.__yourPlace.air().weather !== null, null, { timeout: 10000 }).catch(() => undefined);
  a = await air();
  expect(
    asked.weather.length === 1 && /current_weather\?lat=53\.55&lon=9\.99$/.test(asked.weather[0]) && a.weather?.measured && a.flow[0] > 0 && a.flow[1] === 0,
    `the weather at the square is asked for once, its centre rounded to a kilometre, and the clouds drift east with the west wind (${asked.weather[0]?.split('dev/')[1]}, flow ${a.flow})`,
  );
  expect(
    /^Wind from the west, 18 km\/h, humidity 92 % \(DWD station Hamburg-Fuhlsbuettel, \d\d:\d\d\)\. That’s humid enough for the sensors to read too high\.$/.test(await text('#air-weather')) && /Weather: Deutscher Wetterdienst, via Bright Sky/.test(await text('#air-credit')),
    `the panel says the wind and humidity, warns of fog, and credits the DWD (${await text('#air-weather')})`,
  );
  expect(a.clouds?.puffs > 100 && a.clouds.shown && a.around === 1 && a.edge === 0 && (await page.isChecked('#air-clouds')), `clouds drift over the square, from the sensors in and around it; with six inside, none is shown at the edge (${JSON.stringify(a.clouds)}, edge ${a.edge})`);
  await page.waitForTimeout(400);
  const drifted = (await air()).clouds?.time;
  await page.uncheck('#air-clouds');
  a = await air();
  expect(drifted > 0 && a.clouds?.shown === false && a.shown, `the clouds drift on their own, and can be turned off, the sensors staying (${drifted} s)`);
  await page.check('#air-clouds');
  await settle(page, 1200);
  await shot(page, 'e2-air-hamburg');

  // ---- no sensor in the square: the nearest one outside
  await page.evaluate((c) => (location.hash = `lat=${c.lat}&lon=${c.lon}&km=2&ex=1.5&dl=air`), STUTTGART);
  await moved(STUTTGART);
  await settled('air');
  a = await air();
  expect(
    a.status === 'ready' && a.shown && !a.sensors.length && a.edge === 1 && a.clouds?.puffs > 0 && /No outdoor sensors in this square\. The nearest, 2\.6 km away, reads 7\.5 µg\/m³\./.test(await text('#air-summary')),
    `a square with no sensor shows the nearest at its edge, says how far it is, and clouds reach in from it (${await text('#air-summary')}, edge ${a.edge})`,
  );
  expect(/Nearest sensor to the pin: 7\.5 µg\/m³, 2\.6 km away\./.test(await text('#air-pin')), `the pin's nearest sensor is the one outside (${await text('#air-pin')})`);
  a = await air();
  expect(
    asked.weather.length === 3 && /weather\?lat=48\.78&lon=9\.18&date=/.test(asked.weather[2]) && a.weather?.measured === false && a.flow[0] === 0 && a.flow[1] > 0 &&
      /^Wind from the north, 11 km\/h, humidity 81 % \(DWD forecast for Stuttgart\/Echterdingen, \d\d:\d\d\)\. Rain and snow wash dust out of the air\.$/.test(await text('#air-weather')),
    `with no wind measured near, the DWD's forecast for the hour: its north wind carries the clouds south, and rain is mentioned (${await text('#air-weather')}, flow ${a.flow})`,
  );
  // ---- looking further out
  const before = asked.sensors.length;
  expect((await page.isVisible('#air-find-btn')) && (await page.getAttribute('#air-find-btn', 'class')).includes('btn-primary'), 'with no sensor in the square, looking further out is the way on');
  await page.click('#air-find-btn');
  await page.waitForFunction(() => window.__yourPlace.air().found !== null, null, { timeout: 15000 }).catch(() => undefined);
  a = await air();
  const farUrl = asked.sensors.at(-1) ?? '';
  expect(asked.sensors.length === before + 2 && /box=49\.0\d+,8\.7\d+,48\.4\d+,9\.5\d+$/.test(farUrl), `it asks 12 km around, then 30 km, as few were found (${asked.sensors.length - before}: ${farUrl.split('filter/')[1]})`);
  expect(a.found?.length === 1 && a.found[0].km === 2.6 && a.found[0].dir === 2 && /^7\.5 µg\/m³ 2\.6 km east Go there$/.test((await page.innerText('#air-found li')).replace(/\s+/g, ' ').trim()) && (await page.isHidden('#air-find-btn')), `the sensors found are listed with their reading, distance and direction (${await page.innerText('#air-found')})`);
  await page.click('#air-found button');
  await moved({ lat: STUTTGART.lat, lon: STUTTGART.lon + 0.0354 });
  await settled('air');
  a = await air();
  expect(near(await center(), { lat: STUTTGART.lat, lon: STUTTGART.lon + 0.0354 }, 0.003) && a.status === 'ready' && (await page.inputValue('#search-input')) === 'Fine dust sensor' && a.found === null, `“Go there” opens the square around the sensor, Air still on (${JSON.stringify(await center())})`);
  await page.evaluate((c) => (location.hash = `lat=${c.lat}&lon=${c.lon}&km=2&ex=1.5&dl=air`), STUTTGART);
  await moved(STUTTGART);
  await settled('air');

  // ---- NO₂ per street: outside Berlin, then Berlin
  await page.click('#air-kind-group [data-value="no2"]');
  await settled('air');
  a = await air();
  expect(a.kind === 'no2' && a.status === 'outside' && (await page.isVisible('#air-berlin')) && !asked.streets.length, 'NO₂ per street outside Berlin says so, offers Berlin and asks for nothing');
  expect(/dl=air&ak=no2/.test(await page.evaluate(() => location.hash)), 'the link says which air view');
  await page.click('#air-berlin');
  await moved({ lat: 52.5094, lon: 13.3876 });
  await settled('air');
  a = await air();
  const wfs = asked.streets.length ? new URL(asked.streets.at(-1)).searchParams : null;
  expect(a.status === 'ready' && a.kind === 'no2' && a.streets === 14 && a.over === 1, `“Show Berlin” opens Berlin with NO₂ per street (${a.streets} sections, ${a.over} over 40)`);
  expect(asked.streets.length === 1 && /^13\.3\d+,52\.5\d+,13\.4\d+,52\.5\d+,EPSG:4326$/.test(wfs?.get('BBOX') ?? ''), `the street sections of the square are asked for once, in lon/lat (${wfs?.get('BBOX')})`);
  expect(a.picked === 'Leipziger Str.' && /At the pin, Leipziger Str\.: 46 µg\/m³ in 2020, 35 forecast for 2025\./.test(await text('#air-pin')), `the street at the pin is named, with its value and forecast (${await text('#air-pin')})`);
  expect(/NO₂ in 2020: 1 of 14 street sections over the EU limit of 40 µg\/m³/.test(await text('#air-summary')) && /Umweltatlas \(dl-de\/zero-2-0\)/.test(await text('#air-credit')), 'the panel counts the sections over the EU limit, and credits Berlin');
  await settle(page, 1200);
  await shot(page, 'e3-no2-berlin');

  // ---- files of the user's own, where nothing is known (Stuttgart)
  const fileTo = async (button, file) => {
    const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click(button)]);
    await fc.setFiles(file);
  };
  const ownSettled = (hook) =>
    page.waitForFunction((h) => { const x = window.__yourPlace?.[h](); return window.__yourPlace.stage === 'ready' && x?.own && !['reading', 'loading'].includes(x.status); }, hook, { timeout: 60000 }).catch(() => undefined);
  await page.evaluate((c) => (location.hash = `lat=${c.lat}&lon=${c.lon}&km=2&ex=1.5&dl=noise`), STUTTGART);
  await moved(STUTTGART);
  await settled('noise');
  const noiseAsked = asked.noise.length;
  await fileTo('#noise-own-load', { name: 'Strassenlaerm_2022.zip', mimeType: 'application/zip', buffer: Buffer.from(noiseZip(STUTTGART)) });
  await ownSettled('noise');
  n = await noise();
  expect(n.status === 'ready' && n.shown && n.provider === null && n.own?.column === 'DB_LOW', `a noise map file is shown where no city map is known, its Lden map and decibel column picked (${n.status}, ${n.own?.column}, ${n.own?.problem})`);
  expect([0.15, 0.15, 0.148, 0.15, 0.15].every((w, i) => Math.abs((n.shares?.[i] ?? 0) - w) < 0.004), `the file’s areas are painted, holes kept (${n.shares?.join(' / ')})`);
  expect(/Your file: Strassenlaerm_2022\.zip\. It stays on this device\./.test(await text('#noise-own-name')) && (await page.locator('#noise-own-column option').count()) >= 2, 'the panel names the file, and lets the user pick its column');
  expect((await page.isHidden('#noise-elsewhere')) && (await page.isHidden('#noise-status')) && !(await text('#noise-credit')) && /Noise from your file/.test(await text('#noise-scale-title')), 'with a file, no other city is offered and no one else is credited');
  expect(/Noise: on your noise map, 45 % of the square is at 65 dB or more\./.test(await text('#describe')), 'the description says how much of the square is loud on the user’s map');
  await settle(page, 1200);
  await shot(page, 'e4-noise-own-file');
  await page.click('#noise-own-remove');
  await settled('noise');
  n = await noise();
  expect(n.status === 'outside' && !n.own && (await page.isVisible('#noise-elsewhere')) && (await page.isVisible('#noise-own-load')), 'removing the file goes back to saying no map is known here');

  // a file whose data is elsewhere: say so, and go there; there the user's map wins over the city's
  await fileTo('#noise-own-load', { name: 'hamburg-laerm.zip', mimeType: 'application/zip', buffer: Buffer.from(noiseZip(HAMBURG)) });
  await ownSettled('noise');
  n = await noise();
  expect(n.status === 'elsewhere' && /None of this file’s data is in this square\./.test(await text('#noise-own-problem')) && (await page.isVisible('#noise-own-go')), `a file with no data in the square says so, and offers to go where it has some (${n.status})`);
  await page.click('#noise-own-go');
  await moved(HAMBURG);
  await page.waitForFunction(() => window.__yourPlace.stage === 'ready' && window.__yourPlace.noise()?.status === 'ready', null, { timeout: 60000 }).catch(() => undefined);
  n = await noise();
  expect(n.status === 'ready' && n.own?.name === 'hamburg-laerm.zip' && near(await center(), HAMBURG, 0.01) && asked.noise.length === noiseAsked, `it opens Hamburg with the user’s map, and doesn’t ask for the city’s (${n.status}, ${asked.noise.length - noiseAsked} asked)`);
  await page.click('#noise-own-remove');
  await settled('noise');
  expect((await noise()).provider === 'hamburg', 'removing it there shows the city’s map again');

  // NO₂ per street from a file, then fine dust from an archive's CSV
  await page.evaluate((c) => (location.hash = `lat=${c.lat}&lon=${c.lon}&km=2&ex=1.5&dl=air&ak=no2`), STUTTGART);
  await moved(STUTTGART);
  await settled('air');
  a = await air();
  expect(
    a.status === 'outside' && /No NO₂ per street known for this place yet\./.test(await text('#air-status')) && /tubes on lamp posts/.test(await text('#air-own-no2-intro')) && /^Try it elsewhere: Berlin$/.test(await text('#air-elsewhere')),
    'NO₂ where no model is known: says where such files come from, and offers Berlin as elsewhere',
  );
  await fileTo('#air-own-no2-load', { name: 'no2-strassen.geojson', mimeType: 'application/geo+json', buffer: Buffer.from(JSON.stringify(no2GeoJson(STUTTGART))) });
  await ownSettled('air');
  a = await air();
  expect(a.status === 'ready' && a.streets === 5 && a.over === 2 && a.own?.column === 'no2_2023', `the file’s streets are shown, its latest year first (${a.status}, ${a.streets} streets, ${a.own?.column})`);
  expect(
    /NO₂ from your file: 2 of 5 street sections at the EU limit of 40 µg\/m³ or over; 38 in the middle\./.test(await text('#air-summary')) && /NO₂ in µg\/m³ from your file \(no2_2023\)/.test(await text('#air-scale-title')) && !(await text('#air-credit')) && (await page.isHidden('#air-elsewhere')),
    `the panel counts the sections at the limit, names the column, and credits no one else (${await text('#air-summary')})`,
  );
  await settle(page, 1200);
  await shot(page, 'e5-no2-own-file');
  await page.click('#air-kind-group [data-value="pm25"]');
  await settled('air');
  a = await air();
  expect(a.status === 'ready' && !a.sensors.length && (await page.isVisible('#air-own-pm25-intro')) && (await page.isHidden('#air-own-no2')), 'fine dust where no sensor is in the square: its own file, and where one comes from');
  const sensorsAsked = asked.sensors.length;
  await fileTo('#air-own-pm25-load', { name: 'sensor_sds011.csv', mimeType: 'text/csv', buffer: Buffer.from(sensorsCsv(STUTTGART)) });
  await ownSettled('air');
  a = await air();
  expect(a.status === 'ready' && JSON.stringify(a.sensors?.map((s) => s.pm25)) === '[4,12,30]' && asked.sensors.length === sensorsAsked, `an archive’s readings are averaged per sensor; the one outside the square is left out (${a.sensors?.map((s) => s.pm25)})`);
  expect(/PM2\.5 from your file: 12 µg\/m³ in the middle of 3 measuring points\./.test(await text('#air-summary')), `the panel gives the file’s median (${await text('#air-summary')})`);
  await page.click('#air-kind-group [data-value="no2"]');
  await ownSettled('air');
  a = await air();
  expect(a.kind === 'no2' && a.status === 'ready' && a.streets === 5 && a.own?.name === 'no2-strassen.geojson', 'each view keeps its own file');

  // ---- the panel on a phone
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page, 600);
  const fits = await page.evaluate(() => {
    const p = document.getElementById('air-control');
    return p.scrollWidth <= p.clientWidth + 1 && document.documentElement.scrollWidth <= window.innerWidth + 1;
  });
  expect(fits, 'the Air panel fits a phone’s width');
  await ctx.close();
}
