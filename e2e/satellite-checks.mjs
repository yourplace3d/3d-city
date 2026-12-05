/**
 * End-to-end checks for the satellite image of Your Place · Data, run by smoke.mjs: nothing is
 * fetched until it is asked for; one button shows the last confirmed image (the newest pictures
 * are cloudy and are passed over); the panel says its date, that it can be blurry and what was
 * loaded; earlier and later, the end of the newer ones, a gap of over a year ("look further
 * back"), the start of the archive, a jump to a month; the picture lies north up and stays with
 * the place in a link, on another size of square, and over the data layers; removing it; an
 * archive that doesn't answer; and a phone. The archive is a made-up one (fixtures/satellite.mjs).
 */

import { makeArchive, SAT_PLACE, SAT_SCENES, sceneBlue } from './fixtures/satellite.mjs';

export async function satelliteChecks({ browser, base, routeAll, expect, watchConsole, waitStage, settle, shot }) {
  const archive = makeArchive();
  const blueOf = (daysAgo) => sceneBlue(SAT_SCENES.findIndex((s) => s.daysAgo === daysAgo));
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  await routeAll(ctx);
  const page = await ctx.newPage();
  watchConsole(page, 'satellite');
  const requests = [];
  page.on('request', (r) => requests.push(r.url()));
  const bucket = () => requests.filter((u) => /sentinel-cogs/.test(u));
  const sat = (p = page) => p.evaluate(() => window.__yourPlace.satellite());
  /** Wait for the search to end, in any of the ways it can. */
  const done = async (p = page) => {
    await p.waitForFunction(() => window.__yourPlace.satellite().view !== 'busy', null, { timeout: 30000 }).catch(() => undefined);
    return sat(p);
  };
  const click = async (id, p = page) => {
    await p.click(id);
    return done(p);
  };
  const link = `${base}#lat=${SAT_PLACE.lat}&lon=${SAT_PLACE.lon}&km=2&ex=1.5`;

  // ---- nothing until it's asked for
  await page.goto(link);
  await waitStage(page, ['ready', 'error']);
  let s = await sat();
  expect(s.view === 'off' && !s.on && bucket().length === 0, 'no satellite image, and no request to the archive, until one is asked for');
  expect(
    (await page.isVisible('#sat-show')) && (await page.isHidden('#sat-loaded')) && (await page.isHidden('#sat-remove')) && /blurry/.test(await page.textContent('#sat-empty')) && /MB to this device/.test(await page.textContent('#sat-empty')),
    'it starts as one button, with a note that the image can be blurry and what it loads to the device',
  );
  expect(!/satellite/.test(await page.textContent('#describe')) && !/im=/.test(await page.evaluate(() => location.hash)), 'the description and the link say nothing of an image yet');

  // ---- the last confirmed image: the three newest pictures are cloudy and are passed over
  s = await click('#sat-show');
  expect(s.view === 'shown' && s.date === archive.dayOf(9) && s.newest && /^S2[AB]_32UNV_\d{8}_0$/.test(s.scene), `one tap shows the last confirmed image, 9 days old, past three cloudy ones (${s.scene}, ${s.checked} checked)`);
  expect(s.cloud === 0 && s.checked >= 4 && bucket().some((u) => /SCL\.tif$/.test(u)) && bucket().filter((u) => /TCI\.tif$/.test(u)).length >= 1, 'each picture’s own map of clouds is checked first; only the clear one’s image is loaded');
  const [nw, ne, se, sw] = s.corners;
  expect(
    s.px === 800 && nw[0] < 100 && ne[0] > 156 && se[0] > 156 && sw[0] < 100 && nw[1] > 156 && ne[1] > 156 && se[1] < 100 && sw[1] < 100 && nw[2] === blueOf(9),
    `the picture lies north up on the square: east is east and north is north (corners ${JSON.stringify(s.corners)})`,
  );
  expect(
    (await page.textContent('#sat-kind')) === 'Last confirmed image' && /9 days ago/.test(await page.textContent('#sat-date')) && (await page.textContent('#sat-summary')).length > 6 && (await page.isHidden('#sat-latest')) && (await page.isHidden('#sat-empty')),
    `the panel unfolds: “Last confirmed image”, its date and age (${await page.textContent('#sat-date')})`,
  );
  const note = await page.textContent('#sat-note');
  expect(/checked for clouds/.test(note) && /blurry/.test(note) && /[\d.]+ MB loaded to this device/.test(note) && s.bytes > 20000, `it says what “confirmed” means, that it is blurry up close, and what was loaded (${note.match(/[\d.]+ MB/)?.[0]})`);
  expect(/Contains modified Copernicus Sentinel data \d{4}/.test(await page.textContent('#sat-credit')), 'the pictures are credited as their licence asks');
  expect(new RegExp(`im=${s.scene}`).test(await page.evaluate(() => location.hash)) && /The ground shows a satellite image taken on/.test(await page.textContent('#describe')), 'the link carries the picture, and the description tells its day');
  await settle(page, 1200);
  await shot(page, 's1-satellite');

  // ---- over the data layers: the steepness colours stay on top
  const steep = await page.evaluate(() => window.__yourPlace.steep());
  expect(steep.on && steep.shown, 'the data layer stays on over the image');

  // ---- back and forward in time
  s = await click('#sat-earlier');
  expect(s.date === archive.dayOf(14) && !s.newest && s.corners[0][2] === blueOf(14) && (await page.textContent('#sat-kind')) === 'Confirmed image' && (await page.isVisible('#sat-latest')), 'Earlier: the confirmed image before it, 14 days old');
  s = await click('#sat-later');
  expect(s.date === archive.dayOf(9), 'Later: forward again');
  s = await click('#sat-later');
  expect(s.date === archive.dayOf(9) && s.view === 'shown' && /newest confirmed image/.test(await page.textContent('#toast')), 'Later on the newest: it stays, and says so');
  await click('#sat-earlier');
  s = await click('#sat-earlier');
  expect(s.date === archive.dayOf(75) && s.corners[0][2] === blueOf(75), 'Earlier again: past a cloudy one, to 75 days ago');

  // ---- a gap of over a year, then the start of the archive
  s = await click('#sat-earlier');
  expect(s.view === 'none' && s.date === archive.dayOf(75) && /12 months/.test(await page.textContent('#sat-status')) && (await page.isVisible('#sat-more')), `nothing clear in the next 12 months: it says so, keeps the image and offers to look further (“${await page.textContent('#sat-status')}”)`);
  s = await click('#sat-more');
  expect(s.view === 'shown' && s.date === archive.dayOf(640) && (await page.isHidden('#sat-status')) && (await page.isHidden('#sat-more')), 'Look further back: the image of 640 days ago');
  s = await click('#sat-earlier');
  expect(s.view === 'none' && s.date === archive.dayOf(640) && /archive starts/.test(await page.textContent('#sat-status')) && (await page.isHidden('#sat-more')), 'before the first picture: this is where the archive starts');

  // ---- a jump to a month, and to the newest
  const day75 = archive.dayOf(75);
  await page.selectOption('#sat-year', day75.slice(0, 4));
  await page.selectOption('#sat-month', String(Number(day75.slice(5, 7))));
  expect((await sat()).date === archive.dayOf(640) && (await sat()).view !== 'busy', 'picking a month and a year loads nothing by itself');
  s = await click('#sat-go');
  expect(s.view === 'shown' && s.date === day75 && (await page.inputValue('#sat-year')) === day75.slice(0, 4), `Go to a month: its last confirmed image (${day75})`);
  s = await click('#sat-latest');
  expect(s.date === archive.dayOf(9) && s.newest && (await page.textContent('#sat-kind')) === 'Last confirmed image', 'Newest: back to the last confirmed image');

  // ---- it stays with the place: a link, another size of square
  await click('#sat-earlier');
  const shared = await page.evaluate(() => location.href);
  const p2 = await ctx.newPage();
  watchConsole(p2, 'satellite link');
  await p2.goto(shared);
  await waitStage(p2, ['ready', 'error']);
  await p2.waitForFunction(() => window.__yourPlace.satellite().view === 'shown', null, { timeout: 30000 }).catch(() => undefined);
  s = await sat(p2);
  expect(s.view === 'shown' && s.date === archive.dayOf(14) && !s.newest && (await p2.isVisible('#sat-loaded')) && /im=S2/.test(await p2.evaluate(() => location.hash)), 'a shared link opens with the same image');
  const before = s.px;
  await p2.evaluate(() => (location.hash = location.hash.replace('km=2', 'km=1')));
  await p2.waitForFunction(() => window.__yourPlace.state().size === 1000, null, { timeout: 10000 }).catch(() => undefined);
  await waitStage(p2, ['ready', 'error']);
  await p2.waitForFunction(() => window.__yourPlace.satellite().view === 'shown' && window.__yourPlace.satellite().px === 400, null, { timeout: 30000 }).catch(() => undefined);
  s = await sat(p2);
  expect(s.view === 'shown' && s.date === archive.dayOf(14) && before === 800 && s.px === 400 && /this small/.test(await p2.textContent('#sat-note')), 'on a smaller square the same day’s image comes back, with a note that it is blurry at this size');
  await p2.close();

  // ---- taking it away
  s = await click('#sat-remove');
  expect(s.view === 'off' && !s.on && s.scene === null && (await page.isVisible('#sat-show')) && (await page.isHidden('#sat-loaded')), 'Remove image: back to the one button');
  expect(!/im=/.test(await page.evaluate(() => location.hash)) && !/satellite/.test(await page.textContent('#describe')), 'the link and the description drop it');

  // ---- an archive that doesn't answer
  const p3 = await ctx.newPage();
  p3.on('pageerror', (e) => expect(false, `[satellite down] page error: ${e.message}`));
  await p3.route(/sentinel-cogs/, (route) => route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' }, body: 'down' }));
  await p3.goto(link);
  await waitStage(p3, ['ready', 'error']);
  s = await click('#sat-show', p3);
  expect(s.view === 'error' && s.scene === null && /Couldn’t load the satellite image/.test(await p3.textContent('#sat-status')) && (await p3.isVisible('#sat-retry')) && (await p3.isVisible('#sat-remove')), 'when the archive doesn’t answer it says so, and offers to try again');
  await p3.unroute(/sentinel-cogs/);
  s = await click('#sat-retry', p3);
  expect(s.view === 'shown' && s.date === archive.dayOf(9), 'Try again works once it is back');
  await p3.close();
  await ctx.close();

  // ---- a phone
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await routeAll(phone);
  const pp = await phone.newPage();
  watchConsole(pp, 'satellite phone');
  // straight from a link that names the picture
  await pp.goto(`${link}&im=S2A_32UNV_${archive.dayOf(9).replace(/-/g, '')}_0`);
  await waitStage(pp, ['ready', 'error']);
  await pp.waitForFunction(() => window.__yourPlace.satellite().view === 'shown', null, { timeout: 30000 }).catch(() => undefined);
  s = await sat(pp);
  await pp.evaluate(() => {
    const sheet = document.getElementById('sheet');
    if (sheet.dataset.open !== 'true') document.getElementById('sheet-toggle')?.click();
  });
  await settle(pp, 500);
  await pp.evaluate(() => document.getElementById('sat-control').scrollIntoView({ block: 'center' }));
  await settle(pp, 300);
  const fit = await pp.evaluate(() => {
    const c = document.getElementById('sat-control').getBoundingClientRect();
    const inside = [...document.querySelectorAll('#sat-control .btn:not([hidden]), #sat-control select')].filter((el) => el.offsetParent).map((el) => el.getBoundingClientRect());
    return { n: inside.length, ok: inside.every((r) => r.left >= c.left - 1 && r.right <= c.right + 1 && r.width > 40), wide: document.documentElement.scrollWidth <= innerWidth };
  });
  expect(s.view === 'shown' && s.date === archive.dayOf(9) && fit.n >= 5 && fit.ok && fit.wide, `on a phone the panel’s buttons fit (${fit.n} controls)`);
  await shot(pp, 's2-satellite-phone');
  await phone.close();
}
