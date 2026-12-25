/**
 * E2E checks for the Flights layer: the relay is answered from a fixture (e2e/fixtures/flights.mjs);
 * the airports are the real hosted list. Schiphol in its square, planes on the ground and landing,
 * those higher up or outside counted, a tap on a plane, the feed asked every 10 s and not when the
 * layer is off, a place with no airport offering the nearest to go to, and an airport's code in the
 * search box opening it with Flights.
 */

import { flightsAnswer } from './fixtures/flights.mjs';

const SCHIPHOL = { lat: 52.3086, lon: 4.7639 };
const STUTTGART = { lat: 48.7765, lon: 9.1772 };
const STUTTGART_AIRPORT = { lat: 48.6899, lon: 9.222 };
const ZURICH_AIRPORT = { lat: 47.4581, lon: 8.5481 };
const HANNOVER_AIRPORT = { lat: 52.4611, lon: 9.6851 };

export async function flightsChecks({ browser, base, routeAll, expect, watchConsole, settle, shot }) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  await routeAll(ctx);
  const asked = [];
  await ctx.route(/\/functions\/v1\/flights\?/, (route) => {
    const url = route.request().url();
    asked.push(url);
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(flightsAnswer(url)) });
  });
  // the routes on record, one file per airline: KLM's and Transavia's; the others have none on file
  const routesAsked = [];
  await ctx.route(/raw\.githubusercontent\.com\/vradarserver\/standing-data\//, (route) => {
    const url = route.request().url();
    routesAsked.push(url.split('/').pop());
    const rows = { 'KLM-all.csv': 'KLM1234,KLM,1234,KLM,EGLL-EHAM\n', 'TRA-all.csv': 'TRA5,TRA,5,TRA,LEPA-EHAM\n' }[url.split('/').pop()] ?? '';
    route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'access-control-allow-origin': '*' }, body: `Callsign,Code,Number,AirlineCode,AirportCodes\n${rows}` });
  });
  const page = await ctx.newPage();
  watchConsole(page, 'flights');
  const flights = () => page.evaluate(() => window.__yourPlace.flights());
  const text = async (sel) => ((await page.innerText(sel).catch(() => '')) ?? '').replace(/\s+/g, ' ').trim();
  const ready = () =>
    page.waitForFunction(() => window.__yourPlace?.stage === 'ready' && window.__yourPlace.flights()?.status === 'ready' && window.__yourPlace.flights()?.airportsLoaded, null, { timeout: 180000 }).catch(() => undefined);
  const moved = (p) => page.waitForFunction((t) => { const c = window.__yourPlace.state().center; return c && Math.abs(c.lat - t.lat) < 0.01 && Math.abs(c.lon - t.lon) < 0.01; }, p, { timeout: 30000 }).catch(() => undefined);

  // ---- off until picked
  await page.goto(`${base}#lat=${SCHIPHOL.lat}&lon=${SCHIPHOL.lon}&km=4&ex=1.5&dl=steep`);
  await page.waitForFunction(() => window.__yourPlace?.stage === 'ready', null, { timeout: 180000 }).catch(() => undefined);
  expect(!asked.length && (await page.isHidden('#flights-control')), 'no flight is asked for while the layer is off');

  // ---- Schiphol
  await page.click('#data-layer-group [data-value="flights"]');
  await ready();
  await settle(page, 600);
  let f = await flights();
  expect(asked.length === 1 && /flights\?lat=52\.31&lon=4\.76&dist=16$/.test(asked[0]), `the relay is asked once for the square and 25 km around, its place rounded (${asked[0]?.split('/v1/')[1]})`);
  expect(f.shown && JSON.stringify(f.inside) === '["EHAM"]' && /^In the square: Amsterdam Airport Schiphol \(AMS\)\.$/.test(await text('#flights-airport')), `the airport in the square is named (${await text('#flights-airport')})`);
  expect(f.counts.air === 2 && f.counts.ground === 2 && f.counts.more === 2 && f.tracked === 6 && f.drawn === 4, `planes on the ground and landing are drawn; the one far above and the one outside are counted; the apron car is left out (${JSON.stringify(f.counts)}, ${f.tracked} tracked)`);
  expect(
    /^Over the square right now: 2 planes in the air and 2 planes on the ground\. 2 more, higher up or nearby, aren’t drawn\. Updated at \d\d:\d\d:\d\d\.$/.test(await text('#flights-summary')),
    `the panel counts them (${await text('#flights-summary')})`,
  );
  const landing = f.planes.find((p) => p.hex === 'aa0003');
  const taxiing = f.planes.find((p) => p.hex === 'aa0001');
  expect(!!landing && !!taxiing && landing.y - taxiing.y > 250 && landing.y - taxiing.y < 450, `heights are to scale: the landing plane about 355 m over the ground (${landing && taxiing ? landing.y - taxiing.y : '–'} m)`);
  expect(/Flights: adsb\.fi, from volunteers’ ADS-B receivers · Airports: OurAirports \(public domain\)/.test(await text('#flights-credit')) && /planes? in the air/.test(await page.textContent('#describe')), 'the feed and the airports are credited, and the description counts the planes');
  await shot(page, 'f1-flights-schiphol');

  // ---- planes fly on between answers
  const z0 = landing.z;
  await page.waitForTimeout(1500);
  f = await flights();
  const later = f.planes.find((p) => p.hex === 'aa0003');
  expect(!!later && later.z > z0 + 50, `between answers the landing plane flies on south at its speed (${z0} → ${later?.z})`);

  // ---- a tap on a plane
  const pt = await page.evaluate((p) => window.__yourPlace.screenOf(p.x, p.y, p.z), later);
  await page.mouse.click(pt.x, pt.y);
  await page.waitForTimeout(400);
  f = await flights();
  expect(
    f.picked === 'aa0003' &&
      (await text('#flights-picked')).startsWith('TRA5 · Transavia · PH-TRA Boeing 737-800 (B738) · Route on record: Palma de Mallorca (PMI) → Amsterdam Schiphol (AMS) · ') &&
      /\d+ m up, 259 km\/h, descending/.test(await text('#flights-picked')),
    `a tap on a plane says what it is, whose, where it flies, how high and how fast (${await text('#flights-picked')})`,
  );
  // every plane tracked in the list: arriving first, then the others in the air, then those on the ground
  const rows = f.board.map((r) => `${r.name} | ${r.detail}`);
  expect(
    f.board.length === 6 && /^TRA5 · Transavia \| from Palma de Mallorca \(PMI\) · \d+ m · descending$/.test(rows[0]) && rows.includes('KLM1234 · KLM | from London Heathrow (LHR) · Taxiing at 28 km/h') && rows.at(-1) === 'EZY88 · easyJet | On the ground, standing' && JSON.stringify(routesAsked.sort()) === '["DLH-all.csv","EZY-all.csv","KLM-all.csv","TRA-all.csv","UAE-all.csv"]',
    `the list has every plane tracked, with its airline and route, arriving first; each airline’s routes are read once (${rows.join(' / ')}; ${routesAsked})`,
  );
  expect(/^Planes at and around Amsterdam Airport Schiphol \(AMS\)$/.test(await text('#flights-board-title')), `the list is titled for the airport (${await text('#flights-board-title')})`);
  await page.click('#flights-board-list .flight-row[data-hex="aa0001"]');
  f = await flights();
  expect(f.picked === 'aa0001' && (await text('#flights-picked')).startsWith('KLM1234 · KLM · PH-BXA'), `a row picks its plane (${await text('#flights-picked')})`);
  await page.click('#flights-board-list .flight-row[data-hex="aa0001"]');
  await page.waitForTimeout(200);
  const again = (await flights()).picked;
  expect(again === null, `tapping the row again lets go (${again})`);
  await page.click('#flights-board-list .flight-row[data-hex="aa0003"]');
  await page.click('#flights-unpick');
  expect((await flights()).picked === null && (await page.isHidden('#flights-picked')), 'and the card closes');
  expect(!f.planes.some((p) => p.hex === 'aa0006'), 'a car on the apron is no plane');

  // ---- asked again every 10 s, and not while the layer is off
  const before = asked.length;
  await page.waitForTimeout(11000);
  expect(asked.length === before + 1, `the feed is asked again after 10 seconds (${asked.length - before})`);
  await page.click('#data-layer-group [data-value="steep"]');
  const off = asked.length;
  await page.waitForTimeout(11000);
  expect(asked.length === off && (await page.isHidden('#flights-control')), 'and not while the layer is off');

  // ---- no airport here: the nearest, to go to
  await page.evaluate((c) => (location.hash = `lat=${c.lat}&lon=${c.lon}&km=2&ex=1.5&dl=flights`), STUTTGART);
  await moved(STUTTGART);
  await ready();
  f = await flights();
  expect(
    f.inside?.length === 0 && f.near?.[0]?.icao === 'EDDS' && /^No airport with scheduled flights in this square\. The nearest:/.test(await text('#flights-near')) && /Stuttgart Airport \(STR\) 10 km south · Stuttgart Go there/.test(await text('#flights-near')),
    `a square with no airport lists the nearest, with distance and direction (${await text('#flights-near')})`,
  );
  await page.click('#flights-airports button[data-airport="EDDS"]');
  await moved(STUTTGART_AIRPORT);
  await ready();
  f = await flights();
  const state = await page.evaluate(() => window.__yourPlace.state());
  expect(JSON.stringify(f.inside) === '["EDDS"]' && state.size === 4000 && (await page.inputValue('#search-input')) === 'Stuttgart Airport', `“Go there” opens the airport in a 4 km square, Flights still on (${state.size} m, ${f.inside})`);

  // ---- an airport's code in the search box: the airport first, opened whole with Flights on
  await page.click('#data-layer-group [data-value="steep"]');
  await page.fill('#search-input', 'Zrh');
  await page.waitForSelector('#suggestions li[role="option"]', { timeout: 15000 }).catch(() => undefined);
  const first = await text('#suggestions li[role="option"]');
  expect(/^Zürich Airport Airport · ZRH · Zurich$/.test(first), `typing “Zrh” suggests Zürich Airport first (${first})`);
  await page.locator('#suggestions li[role="option"]').first().dispatchEvent('pointerdown');
  await moved(ZURICH_AIRPORT);
  await ready();
  f = await flights();
  let s = await page.evaluate(() => window.__yourPlace.state());
  expect(s.data === 'flights' && s.size === 4000 && JSON.stringify(f.inside) === '["LSZH"]', `picking it opens the airport in a 4 km square with Flights on (${s.data}, ${s.size} m, ${f.inside})`);

  // ---- the takeoff queue, worked out from the positions: at Zürich's runway 28
  await page.waitForFunction(() => window.__yourPlace.flights()?.queues?.length > 0, null, { timeout: 30000 }).catch(() => undefined);
  f = await flights();
  const q28 = f.queues.find((q) => q.end === '28');
  expect(
    f.ends.includes('28') && !!q28 && JSON.stringify(q28.lined) === '["bb0001"]' && JSON.stringify(q28.waiting) === '["bb0002","bb0003"]' && JSON.stringify(q28.finals) === '["bb0004"]' && f.queues.length === 1,
    `the runway in use and its queue: lined up, then the two waiting, nearest first, and one on final (${JSON.stringify(f.queues)})`,
  );
  expect(
    /Waiting for takeoff \(an estimate\) Runway 28 ① SWR10 lined up · then ② SWR20, ③ EDW30 · 1 landing in between Worked out from where the planes are/.test(await text('#flights-queue')),
    `the panel shows the queue, numbered (${await text('#flights-queue')})`,
  );
  await page.click('#flights-board-list .flight-row[data-hex="bb0003"]');
  expect(/Number 3 for takeoff from runway 28, in about \d+ min \(an estimate\)/.test(await text('#flights-picked')), `a waiting plane’s card says its place and about when it takes off (${await text('#flights-picked')})`);
  await page.click('#flights-board-list .flight-row[data-hex="bb0003"]');
  // an ICAO code and Enter straight away, before any suggestion came
  await page.click('#data-layer-group [data-value="steep"]');
  await page.fill('#search-input', 'eham');
  await page.press('#search-input', 'Enter');
  await moved(SCHIPHOL);
  await ready();
  f = await flights();
  s = await page.evaluate(() => window.__yourPlace.state());
  expect(s.data === 'flights' && s.size === 4000 && JSON.stringify(f.inside) === '["EHAM"]', `“eham” and Enter opens Schiphol with Flights on (${s.data}, ${f.inside})`);

  // ---- a quiet airport: nothing seen, so it says why that can be, and offers other airports
  await page.evaluate((c) => (location.hash = `lat=${c.lat}&lon=${c.lon}&km=4&ex=1.5&dl=flights`), HANNOVER_AIRPORT);
  await moved(HANNOVER_AIRPORT);
  await ready();
  f = await flights();
  expect(
    f.tracked === 0 && JSON.stringify(f.inside) === '["EDDV"]' && /^The feed sees no plane in or within 25 km of the square right now\. Near the ground, planes are only seen where a volunteer’s receiver is close by\./.test(await text('#flights-summary')),
    `a quiet airport says the feed sees no plane, and why that can be (${await text('#flights-summary')})`,
  );
  expect(f.busier.length === 3 && !f.busier.includes('EDDV') && /^Try another airport: .+ \(\w{3}\), .+, .+$/.test(await text('#flights-busier')), `and offers other airports nearby (${await text('#flights-busier')})`);
  const other = f.busier[0];
  await page.click(`#flights-busier button[data-airport="${other}"]`);
  await page.waitForFunction((icao) => JSON.stringify(window.__yourPlace.flights()?.inside) === JSON.stringify([icao]), other, { timeout: 120000 }).catch(() => undefined);
  expect(JSON.stringify((await flights()).inside) === JSON.stringify([other]), `one opens with Flights on (${other})`);

  // ---- the panel on a phone
  await page.setViewportSize({ width: 390, height: 844 });
  await settle(page, 600);
  const fits = await page.evaluate(() => {
    const p = document.getElementById('flights-control');
    return p.scrollWidth <= p.clientWidth + 1 && document.documentElement.scrollWidth <= window.innerWidth + 1;
  });
  expect(fits, 'the Flights panel fits a phone’s width');
  await ctx.close();
}
