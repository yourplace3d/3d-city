// The six cities of the transit comparison (tools/video/transit-grid.mjs, tools/video/cities.mjs and
// tools/video/changes.mjs): where each square is, which timetable it shows, and how to load it in the
// app the way a person would (the Mobility Database's list, one tap), on the same day everywhere.

/** The weekday shown, the same in every city, and the moment: local time in each city. */
export const DAY = '2026-12-10';
export const AT_S = 8 * 3600;
/** a trail of each vehicle's last five minutes */
export const TRAIL_S = 300;
/** the square: 2 km, terrain exaggerated 1.5× as in the other pictures */
export const KM = 2;

// The centre of each square: the old centre, with the main station inside the square where it's near.
// Feeds: the Mobility Database's id (mobilitydatabase.org/feeds/<id>). `short` names the publisher in the
// picture's sources line; licences and the attribution each publisher asks for go in the post's comment.
// `note`: what the picture would otherwise leave a reader wondering about, checked in each feed.
export const CITIES = [
  {
    key: 'hamburg',
    name: 'Hamburg',
    lat: 53.5512,
    lon: 9.9985,
    feed: 'mdb-3362',
    short: 'HVV',
    note: 'Trains, S-Bahn, U-Bahn and buses',
  },
  {
    key: 'berlin',
    name: 'Berlin',
    lat: 52.5195,
    lon: 13.4005,
    feed: 'mdb-782',
    short: 'VBB',
    // the regional trains run that day, but the timetable sends none through Alexanderplatz and Friedrichstraße
    note: 'S-Bahn, U-Bahn, trams and buses; no regional trains cross the centre that day',
  },
  {
    key: 'vienna',
    name: 'Vienna',
    lat: 48.2085,
    lon: 16.3725,
    feed: 'mdb-648',
    short: 'Wiener Linien',
    // Wien Mitte, on ÖBB's S-Bahn trunk line, is in the square
    note: 'U-Bahn, trams and buses; ÖBB’s S-Bahn isn’t in this timetable',
  },
  {
    key: 'prague',
    name: 'Prague',
    lat: 50.0855,
    lon: 14.4250,
    feed: 'mdb-767',
    short: 'PID',
    note: 'Trains, metro, trams and buses',
  },
  {
    key: 'budapest',
    name: 'Budapest',
    lat: 47.4975,
    lon: 19.0510,
    feed: 'mdb-990',
    short: 'BKK',
    note: 'Metro, trams, trolleybuses and buses',
  },
  {
    key: 'freiburg',
    name: 'Freiburg',
    lat: 47.9965,
    lon: 7.8485,
    feed: 'mdb-1115',
    short: 'VAG Freiburg',
    // the main station is in the square
    note: 'Trams and buses; DB’s trains aren’t in this timetable',
  },
];

export const MODE_COLOURS = { rail: '#7b3fb5', suburban: '#008300', subway: '#2a78d6', tram: '#e34948', bus: '#5f5a55', ferry: '#c98500', other: '#1aa3a3' };
export const MODE_NAMES = { rail: 'Regional trains', suburban: 'S-Bahn, suburban trains', subway: 'U-Bahn, metro', tram: 'Trams', bus: 'Buses', ferry: 'Ferries', other: 'Other' };
export const MODE_SWATCH = {
  subway: `repeating-linear-gradient(90deg, ${MODE_COLOURS.subway} 0 7px, transparent 7px 11px)`,
  ferry: `repeating-linear-gradient(90deg, ${MODE_COLOURS.ferry} 0 6px, transparent 6px 10px)`,
};

/** Find the place's timetables, load the city's and show DAY, as a person would. The page shows the city's square. */
export async function loadTimetable(page, city) {
  await page.evaluate(() => document.getElementById('transit-find-btn').click());
  await page.waitForFunction(() => window.__yourPlace.transit().found, null, { timeout: 120000 });
  const found = await page.evaluate(() => window.__yourPlace.transit().found);
  const at = found.indexOf(city.feed);
  if (at < 0) throw new Error(`${city.key}: ${city.feed} isn't among the timetables found (${found.join(', ')})`);
  await page.evaluate((k) => document.querySelectorAll('#transit-feeds li button')[k].click(), at);
  const ok = await page
    .waitForFunction(() => window.__yourPlace.transit().status === 'ready' && window.__yourPlace.transit().shown, null, { timeout: 900000, polling: 1000 })
    .then(() => true, () => false);
  if (!ok) throw new Error(`${city.key}: the timetable didn't load (${JSON.stringify(await page.evaluate(() => window.__yourPlace.transit().problem))})`);
  const range = await page.evaluate(() => {
    const input = document.getElementById('transit-date');
    return { min: input.min, max: input.max };
  });
  if ((range.min && DAY < range.min) || (range.max && DAY > range.max)) throw new Error(`${city.key}: ${DAY} is outside the timetable (${range.min} to ${range.max})`);
  await page.evaluate((v) => {
    const input = document.getElementById('transit-date');
    input.value = v;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, DAY);
  await page.waitForFunction((v) => window.__yourPlace.transit().day === v && window.__yourPlace.transit().shown, DAY, { timeout: 120000 });
}

/** The app's address for a city's square with the timetable layer on. */
export const cityHash = (city) => `lat=${city.lat}&lon=${city.lon}&km=${KM}&ex=1.5&dl=transit`;
