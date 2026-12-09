/**
 * End-to-end checks for the Public transport layer of Your Place · Data, run by smoke.mjs: the
 * demo from the start page (central Berlin's timetable, answered from a made-up one), the day, the
 * chart, a vehicle tapped, a line picked, replay and its speed, the table, the description and
 * the link, and a square beyond the area the demo covers; then a timetable of your own picked while looking at another place
 * (the app goes where it runs), a file that isn't one, and taking it away. Also checks the file
 * never goes out in a request, and that the panel fits a phone.
 */

import { readFileSync } from 'node:fs';
import { catalogCsv, gtfsZip } from './fixtures/transit.mjs';

/** Alexanderplatz, where the demo opens (src/data/sources/transitDemo.ts). */
const DEMO = { lat: 52.5219, lon: 13.4132 };
/** A 2 km square 2.7 km north-east of it: it reaches beyond the 7 × 7 km the demo covers, and the S3 still runs through. */
const DEMO_EDGE = { lat: 52.5462, lon: 13.453 };
/** A square 8.3 km east of it, where the made-up file has a bus (R9): none of the area the demo covers. */
const DEMO_PAST = { lat: 52.5219, lon: 13.5357 };
/** The Hamburg of the made-up world, and a timetable 5 km north of it. */
const HAMBURG = { lat: 53.5511, lon: 9.9937 };
const ELSEWHERE = { lat: 53.5961, lon: 9.9937 };

export async function transitChecks({ browser, base, routeAll, expect, watchConsole, waitStage, settle, shot }) {
  const dataBase = base;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1, acceptDownloads: true });
  await routeAll(ctx);
  await ctx.route(/timetables\/berlin-[\w-]+\.zip$/, (route) => route.fulfill({ status: 200, contentType: 'application/zip', body: Buffer.from(gtfsZip(DEMO)) }));
  // the Mobility Database: its list, and two timetables for the made-up Hamburg
  const box = (c, d) => ({ south: c.lat - d, north: c.lat + d, west: c.lon - d * 1.6, east: c.lon + d * 1.6 });
  const catalog = catalogCsv([
    { id: 'test-city', provider: 'Test Transit', place: 'Hamburg', ...box(HAMBURG, 0.05), url: 'https://files.mobilitydatabase.org/test-city/latest.zip', licence: 'https://creativecommons.org/licenses/by/4.0/' },
    { id: 'test-other', provider: 'Other Lines', name: 'Buses and trains', ...box(HAMBURG, 0.3), url: 'https://files.mobilitydatabase.org/test-other/latest.zip', licence: 'https://www.govdata.de/dl-de/by-2-0' },
    { id: 'test-far', provider: 'Far Away', ...box(DEMO, 0.05), url: 'https://files.mobilitydatabase.org/test-far/latest.zip' },
  ]);
  const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': '*' };
  await ctx.route(/files\.mobilitydatabase\.org\/feeds_v2\.csv/, (route) => route.fulfill({ status: 200, contentType: 'text/csv', headers: cors, body: catalog }));
  await ctx.route(/files\.mobilitydatabase\.org\/test-(city|other)\/latest\.zip/, (route) => {
    const tag = /test-other/.test(route.request().url()) ? 'x' : '';
    route.fulfill({ status: 200, contentType: 'application/zip', headers: cors, body: Buffer.from(gtfsZip(HAMBURG, { tag })) });
  });
  // and one for the demo's own place
  await ctx.route(/files\.mobilitydatabase\.org\/test-far\/latest\.zip/, (route) => route.fulfill({ status: 200, contentType: 'application/zip', headers: cors, body: Buffer.from(gtfsZip(DEMO, { tag: 'f' })) }));
  const page = await ctx.newPage();
  watchConsole(page, 'transit');
  const requests = [];
  page.on('request', (r) => requests.push({ url: r.url(), body: r.postData() ?? '' }));
  const transit = () => page.evaluate(() => {
    const x = window.__yourPlace.transit();
    return x && { ...x, vehicleAt: undefined };
  });
  const ready = () => page.waitForFunction(() => window.__yourPlace?.stage === 'ready' && ['ready', 'outside', 'error'].includes(window.__yourPlace.transit()?.status), null, { timeout: 180000 });
  const sum = (a) => a.reduce((s, v) => s + v, 0);

  // ---- the demo: a place searched, the layer, then the panel's example
  await page.goto(dataBase);
  await page.waitForSelector('#transit-landing-btn', { state: 'visible' });
  expect(!(await page.$('#card-transit-title ~ * .chip')), 'the start page has a card for public transport, with a button to load a timetable and no example places');
  await page.fill('#search-input', 'Stuttgart');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__yourPlace?.stage === 'ready', null, { timeout: 180000 });
  expect(await page.isHidden('#quick-play'), 'Steepness doesn’t move in time: no play button in the panel’s bar');
  await page.click('#share-btn');
  expect((await page.isVisible('#poster-btn')) && (await page.isHidden('#clip-row')), 'and its share dialog offers an image, no clip');
  await page.keyboard.press('Escape');
  await page.click('#data-layer-group [data-value="transit"]');
  await page.click('#transit-demo');
  await page.waitForFunction((d) => Math.abs((window.__yourPlace.state().center?.lat ?? 0) - d.lat) < 0.001, DEMO, { timeout: 60000 }).catch(() => undefined);
  await ready();
  // a known Monday, so the lines don't depend on the day the test runs
  await page.fill('#transit-date', '2026-11-09');
  await page.dispatchEvent('#transit-date', 'change');
  await page.waitForFunction(() => window.__yourPlace.transit().day === '2026-11-09', null, { timeout: 10000 }).catch(() => undefined);
  let x = await transit();
  const center = await page.evaluate(() => window.__yourPlace.state().center);
  expect(x.status === 'ready' && x.demo && x.shown && Math.abs(center.lat - DEMO.lat) < 0.001 && /dl=transit/.test(await page.evaluate(() => location.hash)), `“Berlin” opens its centre with the timetable on (${x.dayRuns} trips through the square)`);
  expect(x.lines.join(' ') === 'suburban:S3 subway:U4 tram:T1 bus:B2', `its lines are listed by mode: S-Bahn, U-Bahn, trams, buses (${x.lines.join(' ')})`);
  expect(sum(x.perHour) === x.dayRuns && x.perHour[3] === 0 && x.perHour[8] > 0, 'the chart counts every trip into the square once, by hour');
  expect((await page.locator('#transit-bars .tbar').count()) === 24 && (await page.locator('#transit-bars .tbar.on').count()) === 1 && (await page.locator('#transit-lines .chip').count()) === 4, 'the chart has a bar per hour, the hour shown marked, and a chip per line');
  const demoCredit = await page.textContent('#transit-credit');
  expect(/VBB Verkehrsverbund Berlin-Brandenburg GmbH \(CC BY 4\.0\), cut down to central Berlin/.test(demoCredit), `Berlin’s timetable is credited with its licence, and as cut down (“${demoCredit}”)`);
  const pictureCredit = await page.evaluate(() => window.__yourPlace.transit().credit);
  expect(pictureCredit === 'Timetable: VBB Verkehrsverbund Berlin-Brandenburg GmbH (CC BY 4.0), cut down to central Berlin', `the credit handed to a downloaded picture or clip says the same (“${pictureCredit}”)`);
  expect((await page.isHidden('#transit-status')) && /Central Berlin/.test(await page.textContent('#transit-sources')), 'in the area the demo covers the panel has nothing to add, and names it “Central Berlin”');

  // 08:00 on the chart
  const bars = await page.locator('#transit-bars').boundingBox();
  await page.mouse.click(bars.x + (bars.width * 8.05) / 24, bars.y + bars.height / 2);
  await page.waitForFunction(() => window.__yourPlace.transit().vehicles > 0, null, { timeout: 5000 }).catch(() => undefined);
  x = await transit();
  expect(Math.abs(x.time - 8.05 * 3600) < 120 && x.vehicles > 0 && x.labels > 0 && /08:0\d/.test(await page.textContent('#transit-readout')), `a click on the chart picks the time: ${x.vehicles} vehicles at 08:0x, with their lines’ names`);
  await settle(page, 1200);
  await shot(page, 'p1-transit-demo');

  // keyboard on the chart
  await page.focus('#transit-chart');
  const before = x.time;
  await page.keyboard.press('ArrowRight');
  x = await transit();
  expect(x.time === before + 900 && Number(await page.getAttribute('#transit-chart', 'aria-valuenow')) === Math.floor(x.time / 60), 'the chart is a slider: arrow keys step 15 minutes');

  // tap a vehicle: its line on its own
  // one in the open, not under the panel
  const at = await page.evaluate(() => {
    const t = window.__yourPlace.transit();
    for (let i = 0; i < t.vehicles; i++) {
      const p = t.vehicleAt(i);
      if (p && p.x > 420 && p.x < innerWidth - 80 && p.y > 80 && p.y < innerHeight - 60) return p;
    }
    return null;
  });
  if (at) await page.mouse.click(at.x, at.y);
  await page.waitForFunction(() => window.__yourPlace.transit().picked != null, null, { timeout: 5000 }).catch(() => undefined);
  x = await transit();
  const all = await page.evaluate(() => window.__yourPlace.transit().dayRuns);
  expect(x.picked != null && sum(x.perHour) < all && (await page.locator('#transit-lines .chip[aria-pressed="true"]').count()) === 1 && (await page.isVisible('#transit-all')), `a tap on a vehicle shows its line on its own (${x.picked}: ${sum(x.perHour)} of ${all} trips)`);
  await settle(page, 800);
  await shot(page, 'p2-transit-line');
  await page.click('#transit-all');
  // a chip: the U-Bahn, which runs 06:00–09:00
  await page.click('#transit-lines .chip:has-text("U4")');
  x = await transit();
  expect(x.picked === 'subway|U4' && sum(x.perHour) === 18 && x.perHour.every((v, h) => (h >= 6 && h <= 8) === v > 0), 'a line’s chip shows that line: the U-Bahn run every 10 minutes from 06:00 to 09:00');
  await page.click('#transit-lines .chip:has-text("U4")');
  x = await transit();
  expect(x.picked === null && sum(x.perHour) === x.dayRuns, 'tapping it again shows all lines');

  // replay, and its speed
  await page.click('#transit-speed [role="radio"]:nth-child(2)');
  const t0 = (await transit()).time;
  await page.click('#transit-play');
  await page.waitForTimeout(1200);
  x = await transit();
  // (frames drawn in software are slow, and each moves the replay at most 100 ms on, so it runs slower here)
  expect(x.playing && x.speed === 600 && x.time > t0 + 150 && x.labels === 0, `replay runs the timetable faster at 10 minutes a second (${Math.round((x.time - t0) / 60)} min in 1.2 s), without labels`);
  expect(x.trails, 'at that speed the vehicles leave fading trails behind them');
  await settle(page, 300);
  await shot(page, 'p7-transit-trails');
  await page.click('#transit-play');
  x = await transit();
  expect(!x.playing && x.labels > 0 && !x.trails, 'pausing stops it, the trails go and the lines’ names come back');

  // the play button in the panel's bar: it plays with the panel closed
  if (await page.isVisible('#notice')) await page.click('#notice-close');
  if ((await page.getAttribute('#sheet', 'data-open')) === 'true') await page.click('#sheet-toggle');
  const quickClock = (await page.textContent('#quick-clock')).trim();
  expect((await page.isVisible('#quick-play')) && quickClock === (await page.textContent('#transit-readout')).match(/\d\d:\d\d/)?.[0], `with the panel closed, a play button stays on screen, with the time (${quickClock})`);
  await page.click('#quick-play');
  await page.waitForTimeout(800);
  x = await transit();
  expect(x.playing && (await page.getAttribute('#quick-play', 'aria-pressed')) === 'true' && (await page.getAttribute('#quick-play', 'aria-label')) === 'Pause' && (await page.textContent('#quick-clock')).trim() !== quickClock, `it plays the timetable, its time running (${(await page.textContent('#quick-clock')).trim()}), and turns into a pause button`);
  await settle(page, 300);
  await shot(page, 'p8-transit-quick-play');
  await page.click('#quick-play');
  x = await transit();
  expect(!x.playing && (await page.getAttribute('#quick-play', 'aria-pressed')) === 'false' && (await page.textContent('#transit-play')) === 'Replay', 'a second tap pauses it, the panel’s Replay button too');
  await page.click('#sheet-toggle');

  // a clip of it, from the share dialog
  const asWas = await page.evaluate(() => ({ time: window.__yourPlace.transit().time, cam: window.__yourPlace.camera() }));
  const looksAsWas = async () => {
    const now = await page.evaluate(() => ({ t: window.__yourPlace.transit(), cam: window.__yourPlace.camera(), screen: getComputedStyle(document.getElementById('scene')).visibility }));
    return now.t.time === asWas.time && !now.t.playing && !now.t.trails && now.t.labels > 0 && now.screen === 'visible' && Math.abs(now.cam.azimuth - asWas.cam.azimuth) < 0.01;
  };
  await page.click('#share-btn');
  const clipNote = (await page.textContent('#clip-note')).trim();
  expect((await page.isVisible('#clip-btn')) && /^12 seconds: \d\d:\d\d to \d\d:\d\d on Mon 9 Nov, as the timetable has it\.$/.test(clipNote), `the share dialog offers a clip of what moves: “${clipNote}”`);
  await shot(page, 'p10-share-clip');
  await page.evaluate(() => window.__yourPlace.clipSeconds(1));
  const clipDownload = page.waitForEvent('download', { timeout: 300000 });
  await page.click('#clip-btn');
  const clip = await clipDownload;
  const clipBytes = readFileSync(await clip.path());
  const clipText = clipBytes.toString('latin1');
  expect(/\.mp4$/.test(clip.suggestedFilename()) && clipText.slice(4, 8) === 'ftyp' && clipText.includes('moov') && clipText.includes('avc1') && clipBytes.length > 20000, `it downloads an MP4, in H.264 (${Math.round(clipBytes.length / 1024)} KB): ${clip.suggestedFilename()}`);
  await page.waitForFunction(() => !document.getElementById('share-dialog').open && !document.getElementById('clip-btn').disabled, null, { timeout: 10000 }).catch(() => undefined);
  expect((await looksAsWas()) && (await page.textContent('#toast')) === 'Clip saved', 'then the model is as it was: the same time and view, no trails, the lines’ names back');
  // closing the dialog stops a clip being made
  await page.evaluate(() => window.__yourPlace.clipSeconds(30));
  let clipSaved = false;
  page.once('download', () => (clipSaved = true));
  await page.click('#share-btn');
  await page.click('#clip-btn');
  await page.waitForFunction(() => /[1-9]\d*\s?%/.test(document.getElementById('share-msg').textContent), null, { timeout: 120000 }).catch(() => undefined);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('clip-btn').disabled, null, { timeout: 60000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  expect(!clipSaved && (await looksAsWas()), 'closing the dialog stops a clip: nothing is saved, and the model is as it was');
  await page.evaluate(() => window.__yourPlace.clipSeconds(null));

  // table, description, a weekend day
  await page.click('#transit-figure .ttable summary');
  expect((await page.locator('#transit-table tr').count()) === 25, 'the day is also there as a table');
  expect(/Public transport: [\d,]+ trips through the square on Mon 9 Nov/.test(await page.textContent('#describe')), 'the model’s description says how many trips run through it');
  await page.fill('#transit-date', '2026-11-14');
  await page.dispatchEvent('#transit-date', 'change');
  await page.waitForFunction(() => window.__yourPlace.transit().day === '2026-11-14', null, { timeout: 10000 }).catch(() => undefined);
  x = await transit();
  expect(x.lines.join(' ') === 'tram:T1' && x.dayRuns > 0, 'on a Saturday only the weekend lines run');
  const monday = async () => {
    await page.fill('#transit-date', '2026-11-09');
    await page.dispatchEvent('#transit-date', 'change');
    await page.waitForFunction(() => window.__yourPlace.transit().day === '2026-11-09', null, { timeout: 10000 }).catch(() => undefined);
  };
  await monday();

  // ---- the demo holds central Berlin only: a square that reaches beyond it says so
  await page.goto(`${dataBase}#lat=${DEMO_EDGE.lat}&lon=${DEMO_EDGE.lon}&km=2&ex=1.5&dl=transit`);
  await waitStage(page, ['ready', 'error']);
  await page.waitForFunction(() => ['outside', 'ready'].includes(window.__yourPlace.transit()?.status), null, { timeout: 60000 }).catch(() => undefined);
  await monday();
  x = await transit();
  const edgeNote = await page.textContent('#transit-status');
  expect(x.status === 'ready' && x.demo && x.lines.join(' ') === 'suburban:S3' && (await page.isVisible('#transit-status')) && /covers central Berlin only: 7 × 7 km around Alexanderplatz/.test(edgeNote), `a square that reaches beyond the demo’s area shows what it has and says where the demo ends (“${edgeNote}”)`);
  await page.goto(`${dataBase}#lat=${DEMO_PAST.lat}&lon=${DEMO_PAST.lon}&km=2&ex=1.5&dl=transit`);
  await waitStage(page, ['ready', 'error']);
  await page.waitForFunction((d) => Math.abs((window.__yourPlace.state().center?.lon ?? 0) - d.lon) < 0.001 && ['outside', 'ready'].includes(window.__yourPlace.transit()?.status), DEMO_PAST, { timeout: 60000 }).catch(() => undefined);
  x = await transit();
  const pastNote = await page.textContent('#transit-status');
  expect(x.status === 'outside' && x.runs > 0 && /None of this timetable’s lines.+covers central Berlin only/.test(pastNote) && (await page.isVisible('#transit-go')), `outside the demo’s area nothing is shown, though its file has a bus there: the panel says why and offers the way back (“${pastNote}”)`);
  expect((await page.locator('#transit-lines .chip').count()) === 0 && (await page.locator('#transit-modes li').count()) === 0, 'and the lines of the square before are gone from the panel');
  // (a file added here that can't be read leaves the place alone: the demo comes back, and does not take the map to Berlin)
  if (await page.isVisible('#transit-another')) {
    const [stray] = await Promise.all([page.waitForEvent('filechooser'), page.click('#transit-another')]);
    await stray.setFiles({ name: 'photos.zip', mimeType: 'application/zip', buffer: Buffer.from('not a zip at all') });
    await page.waitForFunction(() => /isn’t a ZIP file/.test(document.querySelector('#toast')?.textContent ?? '') && window.__yourPlace.transit()?.status === 'outside', null, { timeout: 30000 }).catch(() => undefined);
    await page.waitForTimeout(1500);
  }
  x = await transit();
  const stayed = await page.evaluate((d) => Math.abs((window.__yourPlace.state().center?.lon ?? 0) - d.lon) < 0.001 && Math.abs((window.__yourPlace.state().center?.lat ?? 0) - d.lat) < 0.001, DEMO_PAST);
  expect(x.status === 'outside' && x.sources.join() === 'demo' && stayed && /isn’t a ZIP file/.test((await page.textContent('#toast')) ?? ''), `a file added there that can’t be read is turned away, and the place stays where it was (${x.status}, ${x.sources.join()}, stayed ${stayed})`);
  // (the toast keeps its words when it hides: the same words are waited for again below)
  await page.evaluate(() => document.querySelector('#toast')?.replaceChildren());

  // ---- the demo makes way for a timetable of the place: with both, its trips would count twice
  await page.click('#transit-go');
  await page.waitForFunction((d) => Math.abs((window.__yourPlace.state().center?.lon ?? 0) - d.lon) < 0.01 && window.__yourPlace.stage === 'ready' && window.__yourPlace.transit()?.status === 'ready', DEMO, { timeout: 180000 }).catch(() => undefined);
  await monday();
  const demoRuns = (await transit()).dayRuns;
  // (a file added to it that can't be read doesn't take it away: the example is set aside only until the other is read)
  const [notOne] = await Promise.all([page.waitForEvent('filechooser'), page.click('#transit-another')]);
  await notOne.setFiles({ name: 'photos.zip', mimeType: 'application/zip', buffer: Buffer.from('not a zip at all') });
  await page.waitForFunction(() => /isn’t a ZIP file/.test(document.querySelector('#toast')?.textContent ?? '') && window.__yourPlace.transit()?.status === 'ready', null, { timeout: 30000 }).catch(() => undefined);
  x = await transit();
  expect(x.status === 'ready' && x.sources.join() === 'demo' && x.shown && x.day === '2026-11-09' && x.dayRuns === demoRuns && /isn’t a ZIP file/.test(await page.textContent('#toast')), `a file added to the demo that can’t be read is turned away with a word, and the demo stays as it was (${x.status}, ${x.sources.join()}, ${x.day})`);
  // (nor do two dropped one after the other, the second while the first is still being read)
  await page.evaluate(() => {
    document.querySelector('#toast')?.replaceChildren();
    for (const name of ['one.zip', 'two.zip']) {
      const dt = new DataTransfer();
      dt.items.add(new File(['not a zip at all'], name, { type: 'application/zip' }));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  });
  await page.waitForFunction(() => /isn’t a ZIP file/.test(document.querySelector('#toast')?.textContent ?? '') && ['ready', 'error'].includes(window.__yourPlace.transit()?.status), null, { timeout: 30000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  x = await transit();
  expect(x.status === 'ready' && x.sources.join() === 'demo' && x.day === '2026-11-09' && x.dayRuns === demoRuns, `nor do two dropped one after the other, the second while the first is still being read (${x.status}, ${x.sources.join()}, ${x.day}, ${x.dayRuns} trips)`);
  await page.click('#transit-find-btn');
  await page.waitForSelector('#transit-feeds li', { timeout: 20000 }).catch(() => undefined);
  const offer = await page.textContent('#transit-feeds li:nth-child(1) button');
  await page.click('#transit-feeds li:nth-child(1) button');
  await page.waitForFunction(() => window.__yourPlace.transit()?.status === 'ready' && !window.__yourPlace.transit().demo, null, { timeout: 60000 }).catch(() => undefined);
  await monday();
  x = await transit();
  const tookOver = await page.textContent('#transit-credit');
  expect(offer === 'Load' && x.sources.join() === 'test-far' && x.dayRuns === demoRuns && x.lines.join(' ') === 'suburban:S3f subway:U4f tram:T1f bus:B2f' && /Far Away/.test(tookOver) && !/VBB/.test(tookOver), `a timetable loaded from the list takes the demo’s place instead of going on top of it (${demoRuns} trips before, ${x.dayRuns} after; “${tookOver}”)`);

  // ---- timetables for this place, from the Mobility Database: load one, add another
  await page.goto('about:blank');
  await page.goto(`${dataBase}#lat=${HAMBURG.lat}&lon=${HAMBURG.lon}&km=2&ex=1.5&dl=transit`);
  await waitStage(page, ['ready', 'error']);
  expect(await page.isVisible('#transit-find-btn'), 'the panel offers to find the timetables for the place shown');
  requests.length = 0;
  await page.click('#transit-find-btn');
  await page.waitForSelector('#transit-feeds li', { timeout: 20000 }).catch(() => undefined);
  await page.waitForFunction(() => /MB/.test(document.querySelector('#transit-feeds li small')?.textContent ?? ''), null, { timeout: 10000 }).catch(() => undefined);
  x = await transit();
  const listed = await page.locator('#transit-feeds li').allTextContents();
  expect(x.found?.join(' ') === 'test-city test-other' && /Test Transit/.test(listed[0]) && /MB/.test(listed[0]), `it lists the Mobility Database’s timetables for the place, the most local first, with their size (${listed.map((l) => l.slice(0, 40)).join(' | ')})`);
  const asked = requests.filter((r) => /mobilitydatabase/.test(r.url));
  expect(asked.length > 0 && asked.every((r) => !new URL(r.url).search && !r.body), 'looking sends nothing about the place: the whole list is read and picked from on the device');
  await shot(page, 'p5-transit-find');
  await page.click('#transit-feeds li:nth-child(1) button');
  await page.waitForFunction(() => window.__yourPlace.transit()?.status === 'ready' && window.__yourPlace.transit().sources.length === 1, null, { timeout: 60000 }).catch(() => undefined);
  await monday();
  x = await transit();
  const credit = await page.textContent('#transit-credit');
  expect(x.sources.join() === 'test-city' && x.lines.join(' ') === 'suburban:S3 subway:U4 tram:T1 bus:B2' && (await page.textContent('#transit-feeds li:nth-child(1) button')) === 'Shown', `“Load” downloads it and shows it in one tap (${x.lines.length} lines)`);
  expect(/Test Transit \(CC BY 4\.0\)/.test(credit) && /Mobility Database/.test(credit), `it is credited with its licence (“${credit}”)`);
  expect((await page.textContent('#transit-feeds li:nth-child(2) button')) === 'Add', 'the others can be added to it');
  await page.click('#transit-feeds li:nth-child(2) button');
  await page.waitForFunction(() => window.__yourPlace.transit()?.status === 'ready' && window.__yourPlace.transit().sources.length === 2, null, { timeout: 60000 }).catch(() => undefined);
  await monday();
  x = await transit();
  expect(x.sources.join() === 'test-city,test-other' && x.lines.join(' ') === 'suburban:S3 suburban:S3x subway:U4 subway:U4x tram:T1 tram:T1x bus:B2 bus:B2x' && (await page.locator('#transit-sources li').count()) === 2, `two timetables show together (${x.lines.join(' ')})`);
  expect(/Test Transit \(CC BY 4\.0\); Other Lines \(dl-de\/by-2-0\)/.test(await page.textContent('#transit-credit')) && (await page.textContent('#transit-remove')) === 'Remove all timetables', 'both are credited');
  await settle(page, 1000);
  await shot(page, 'p6-transit-two');
  await page.click('#transit-sources li:nth-child(2) .feed-remove');
  await page.waitForFunction(() => window.__yourPlace.transit()?.status === 'ready' && window.__yourPlace.transit().sources.length === 1, null, { timeout: 60000 }).catch(() => undefined);
  x = await transit();
  expect(x.sources.join() === 'test-city' && x.lines.length === 4, 'one of them can be taken away, the other stays');

  // ---- a timetable of your own, picked while looking at another place: the app goes where it runs
  await page.goto('about:blank');
  await page.goto(`${dataBase}#lat=${HAMBURG.lat}&lon=${HAMBURG.lon}&km=2&ex=1.5&dl=transit`);
  await waitStage(page, ['ready', 'error']);
  expect((await page.isVisible('#transit-load-btn')) && (await page.isVisible('#transit-demo')), 'without a timetable, the panel offers to load one or try Berlin’s');
  requests.length = 0;
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('#transit-load-btn')]);
  await fc.setFiles({ name: 'my-city-gtfs.zip', mimeType: 'application/zip', buffer: Buffer.from(gtfsZip(ELSEWHERE)) });
  await page.waitForFunction(() => window.__yourPlace.transit()?.status === 'ready' && window.__yourPlace.stage === 'ready', null, { timeout: 180000 }).catch(() => undefined);
  x = await transit();
  const moved = await page.evaluate(() => window.__yourPlace.state().center);
  expect(x.status === 'ready' && !x.demo && Math.abs(moved.lat - ELSEWHERE.lat) < 0.01 && x.runs > 0, `a timetable with no lines in the square opens where it runs (${moved.lat.toFixed(3)}, ${moved.lon.toFixed(3)})`);
  expect(/Test Transit/.test(await page.textContent('#transit-credit')) && /your file/.test(await page.textContent('#transit-credit')), 'its credit names the operator in the file');
  expect(!requests.some((r) => /Test Transit|stop_times|PK\u0003\u0004/.test(r.body) || /\.zip$/i.test(new URL(r.url).pathname)), 'the timetable never leaves the device: no request carries it');
  await settle(page, 1200);
  await shot(page, 'p3-transit-own');

  // back to a square without its lines: it says so and offers the way
  await page.goto(`${dataBase}#lat=${HAMBURG.lat - 0.1}&lon=${HAMBURG.lon}&km=2&ex=1.5&dl=transit`);
  await waitStage(page, ['ready', 'error']);
  await page.waitForFunction(() => ['outside', 'ready'].includes(window.__yourPlace.transit()?.status), null, { timeout: 60000 }).catch(() => undefined);
  x = await transit();
  expect(x.status === 'outside' && (await page.isVisible('#transit-go')), 'in a square it doesn’t reach, the panel says so and offers to go where it runs');

  // take it away
  await page.click('#transit-remove');
  x = await transit();
  expect(x.status === 'empty' && !x.shown && (await page.isVisible('#transit-load-btn')), 'the timetable can be taken away');

  // a file that isn't a timetable
  const [bad] = await Promise.all([page.waitForEvent('filechooser'), page.click('#transit-load-btn')]);
  await bad.setFiles({ name: 'photos.zip', mimeType: 'application/zip', buffer: Buffer.from('not a zip at all') });
  await page.waitForFunction(() => window.__yourPlace.transit()?.status === 'error', null, { timeout: 30000 }).catch(() => undefined);
  x = await transit();
  expect(x.status === 'error' && x.problem === 'notZip' && /isn’t a ZIP file/.test(await page.textContent('#transit-status')) && (await page.isVisible('#transit-load-btn')), 'a file that isn’t a ZIP gets a plain explanation, and another can be picked');
  await ctx.close();

  // ---- a phone
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  await routeAll(phone);
  await phone.route(/timetables\/berlin-[\w-]+\.zip$/, (route) => route.fulfill({ status: 200, contentType: 'application/zip', body: Buffer.from(gtfsZip(DEMO)) }));
  const pp = await phone.newPage();
  watchConsole(pp, 'transit-phone');
  await pp.goto(`${dataBase}#lat=${HAMBURG.lat}&lon=${HAMBURG.lon}&km=2&ex=1.5&dl=transit`);
  await pp.waitForFunction(() => window.__yourPlace?.stage === 'ready', null, { timeout: 180000 }).catch(() => undefined);
  await pp.tap('#sheet-toggle');
  await pp.locator('#transit-demo').scrollIntoViewIfNeeded();
  await pp.tap('#transit-demo');
  await pp.waitForFunction(() => window.__yourPlace?.stage === 'ready' && window.__yourPlace.transit()?.status === 'ready', null, { timeout: 180000 }).catch(() => undefined);
  // the bar at the bottom, with the panel closed: the play button and the place, side by side
  if ((await pp.getAttribute('#sheet', 'data-open')) === 'true') await pp.tap('#sheet-toggle');
  await settle(pp, 400);
  const bar = await pp.evaluate(() => {
    const r = (id) => document.getElementById(id).getBoundingClientRect();
    const q = r('quick-play'), title = r('place-title');
    return { quick: q.width > 0, titleW: title.width, apart: q.right <= title.left, inside: q.left >= 0 && q.bottom <= innerHeight };
  });
  expect(bar.quick && bar.apart && bar.inside && bar.titleW > 80, `on a phone the play button sits in the bar, next to the place’s name (${Math.round(bar.titleW)} px left for it)`);
  await shot(pp, 'p9-transit-phone-bar');
  await pp.tap('#sheet-toggle');
  await pp.locator('#transit-play').scrollIntoViewIfNeeded();
  await settle(pp, 400);
  const overflow = await pp.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(overflow <= 0 && (await pp.isVisible('#transit-play')), 'the public transport panel fits a phone');
  await shot(pp, 'p4-transit-phone');
  await phone.close();
}
