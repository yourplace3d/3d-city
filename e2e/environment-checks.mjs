/**
 * End-to-end checks for the Noise and Air layers of Your Place · Data, run by smoke.mjs. Noise:
 * outside the cities with a map (Stuttgart) the panel says so and offers them; Hamburg's map
 * (answered from a made-up image) painted in classes, with the share of each and the level at the
 * pin, wherever the pin goes. Air: fine dust from made-up sensors (one indoors, one with an error
 * code, one in fog), a square with none but one nearby, NO₂ per street outside Berlin and then in
 * Berlin from "Show Berlin", with the street at the pin. Also checks nothing is asked for while a
 * layer is off, and that the panel fits a phone.
 */

import { noiseMapPng, sensorAnswer, streetAirAnswer } from './fixtures/environment.mjs';

/** the made-up world's cities */
const STUTTGART = { lat: 48.7765, lon: 9.1772 };
const HAMBURG = { lat: 53.5511, lon: 9.9937 };

export async function environmentChecks({ browser, base, routeAll, expect, watchConsole, waitStage, settle, shot }) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  await routeAll(ctx);
  const cors = { 'access-control-allow-origin': '*' };
  const asked = { noise: [], sensors: [], streets: [] };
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
  expect(n.status === 'outside' && !asked.noise.length && /only available for Hamburg and Berlin/.test(await text('#noise-status')), 'outside Hamburg and Berlin, the noise panel says there’s no map, and asks for none');
  expect((await page.isVisible('#noise-places [data-place="hamburg"]')) && (await page.isVisible('#noise-places [data-place="berlin"]')) && (await page.isHidden('#noise-key')), 'it offers Hamburg and Berlin');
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
  await settle(page, 1200);
  await shot(page, 'e2-air-hamburg');

  // ---- no sensor in the square: the nearest one outside
  await page.evaluate((c) => (location.hash = `lat=${c.lat}&lon=${c.lon}&km=2&ex=1.5&dl=air`), STUTTGART);
  await moved(STUTTGART);
  await settled('air');
  a = await air();
  expect(a.status === 'none' && /No outdoor sensors in this square\. The nearest, 2\.6 km away, reads 7\.5 µg\/m³\./.test(await text('#air-status')), `a square with no sensor says how far the nearest is (${await text('#air-status')})`);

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
