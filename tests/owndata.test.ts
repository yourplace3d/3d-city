import { describe, expect, it } from 'vitest';
import { zipFiles } from '../e2e/fixtures/transit.mjs';
import { at, NOISE_FIELDS, no2GeoJson, noiseShapes, noiseZip, sensorsCsv, shapefile } from '../e2e/fixtures/owndata.mjs';
import { encodingOf, readDbf, readShp } from '../src/data/sources/shapefile';
import { cutCsv, cutGeoFiles, cutGeoJson, GeoProblem, guessToLonLat, numberIn } from '../src/data/sources/geoFile';
import { noiseClass, noiseColumns, rasterizeNoise } from '../src/data/match/noiseFile';
import { airColumns, pointsFromFile, streetsFromFile } from '../src/data/match/airFile';
import { bandShares } from '../src/data/match/noise';
import { NOISE_NONE, NOISE_QUIET } from '../src/data/sources/noiseMaps';
import { utmForward } from '../src/geo/crs';
import { AreaProblem, cutAreas } from '../src/data/sources/areaFile';

const C = { lat: 53.5511, lon: 9.9937 };
const AREA = { center: C, sizeM: 2000 };
const blob = (b: Uint8Array | string) => new Blob([b as BlobPart]);
const problem = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (err) {
    return err instanceof GeoProblem ? err.kind : String(err);
  }
};

describe('Shapefile', () => {
  it('reads shapes and their table, skipping what the box test turns down', () => {
    const f = shapefile('polygon', noiseShapes(C), NOISE_FIELDS);
    const all = readShp(f.shp.buffer as ArrayBuffer);
    expect(all).toHaveLength(5);
    expect(all[2]!.parts).toHaveLength(2); // the 65 dB stripe and its hole
    expect(all[0]!.kind).toBe('polygon');
    const some = readShp(f.shp.buffer as ArrayBuffer, (box) => box[3] > C.lat);
    expect(some.map((s) => !!s)).toEqual([true, true, true, false, false]);
    const t = readDbf(f.dbf.buffer as ArrayBuffer);
    expect(t.fields.map((x) => x.name)).toEqual(['OBJECTID', 'DB_LOW', 'DB_HIGH', 'BAND']);
    expect(t.row(4)).toEqual({ OBJECTID: 5, DB_LOW: 75, DB_HIGH: 99, BAND: '>= 75' });
  });
  it('reads points and lines', () => {
    const pts = shapefile('point', [{ parts: [[1, 2]], props: { V: 3 } }], [{ name: 'V', type: 'N', length: 3 }]);
    expect(readShp(pts.shp.buffer as ArrayBuffer)[0]).toEqual({ kind: 'point', parts: [[1, 2]], box: [1, 2, 1, 2] });
    const lines = shapefile('line', [{ parts: [[0, 0, 1, 1, 2, 0]], props: { V: 3 } }], [{ name: 'V', type: 'N', length: 3 }]);
    expect(readShp(lines.shp.buffer as ArrayBuffer)[0]!.parts).toEqual([[0, 0, 1, 1, 2, 0]]);
  });
  it('knows a .cpg’s encoding', () => {
    expect(encodingOf('UTF-8')).toBe('utf-8');
    expect(encodingOf('1252')).toBe('windows-1252');
    expect(encodingOf('ANSI 1252')).toBe('windows-1252');
    expect(encodingOf('ISO-8859-1')).toBe('iso-8859-1');
    expect(encodingOf('')).toBe('');
  });
  it('reads text in Windows-1252 when it isn’t UTF-8', () => {
    const f = shapefile('point', [{ parts: [[1, 2]], props: { NAME: 'x' } }], [{ name: 'NAME', type: 'C', length: 8 }]);
    const dbf = new Uint8Array(f.dbf);
    const start = dbf.length - 1 - 8;
    dbf.set([0x53, 0x74, 0x72, 0x61, 0xdf, 0x65], start); // "Straße" in Windows-1252
    expect(readDbf(dbf.buffer as ArrayBuffer).row(0)).toEqual({ NAME: 'Straße' });
  });
});

describe('a file of the user’s own', () => {
  it('reads a Shapefile from a ZIP, the Lden map over the Lnight one', async () => {
    const cut = await cutGeoFiles([{ blob: blob(noiseZip(C)), name: 'laerm.zip' }], AREA, { prefer: /den|tag|day/i, avoid: /night|nacht/i });
    expect(cut.part).toBe('Strassenlaerm_Lden.shp');
    expect(cut.kinds.polygon).toBe(5);
    expect(cut.features.map((f) => f.props.DB_LOW)).toEqual([55, 60, 65, 70, 75]);
    expect(cut.extent!.north).toBeGreaterThan(C.lat);
  });
  it('reads a Shapefile picked as separate files, and says when the table is missing', async () => {
    const f = shapefile('polygon', noiseShapes(C), NOISE_FIELDS);
    const files = [
      { blob: blob(f.shp), name: 'map.shp' },
      { blob: blob(f.dbf), name: 'map.dbf' },
      { blob: blob(f.prj), name: 'map.prj' },
    ];
    expect((await cutGeoFiles(files, AREA)).features).toHaveLength(5);
    expect(await problem(cutGeoFiles([files[0]], AREA))).toBe('shpAlone');
  });
  it('reads a Shapefile in UTM without a .prj, by where it lands', async () => {
    const shapes = noiseShapes(C).map((s) => ({ ...s, parts: s.parts.map((r) => r.flatMap((v, i) => (i % 2 ? [] : utmForward(v, r[i + 1], 32)))) }));
    const f = shapefile('polygon', shapes, NOISE_FIELDS, '');
    const cut = await cutGeoFiles([{ blob: blob(zipFiles({ 'a.shp': f.shp, 'a.dbf': f.dbf })), name: 'a.zip' }], AREA);
    expect(cut.features).toHaveLength(5);
    const [lon, lat] = [cut.features[0].parts[0][0], cut.features[0].parts[0][1]];
    const [lon0, lat0] = at(C, -1000, 450);
    expect(Math.abs(lon - lon0)).toBeLessThan(1e-5);
    expect(Math.abs(lat - lat0)).toBeLessThan(1e-5);
  });
  it('keeps only what meets the square, and counts the rest', () => {
    const doc = no2GeoJson(C);
    doc.features.push({ type: 'Feature', properties: { no2_2023: 99 }, geometry: { type: 'LineString', coordinates: [at(C, 5000, 5000), at(C, 6000, 5000)] } });
    const cut = cutGeoJson(doc, 'no2.geojson', AREA);
    expect(cut.kinds.line).toBe(6);
    expect(cut.features).toHaveLength(5);
  });
  it('keeps an area that crosses the square with all its corners outside', () => {
    const ring = [at(C, -3000, -100), at(C, 3000, -100), at(C, 3000, 100), at(C, -3000, 100), at(C, -3000, -100)];
    const cut = cutGeoJson({ type: 'Feature', properties: { db: 60 }, geometry: { type: 'Polygon', coordinates: [ring] } }, 'x', AREA);
    expect(cut.features).toHaveLength(1);
  });
  it('reads Sensor.Community’s CSV (semicolons) as points with their columns', () => {
    const cut = cutCsv(sensorsCsv(C), 's.csv', { ...AREA, marginM: 3000 });
    expect(cut.kinds.point).toBe(16);
    expect(cut.features[0].props.P2).toBe(3);
    expect(cut.features[0].props.sensor_type).toBe('SDS011');
  });
  it('reads a CSV in the British National Grid', () => {
    const london = { lat: 51.50073, lon: -0.12463 };
    const cut = cutCsv('Site,X OS Grid Ref,Y OS Grid Ref,2023 annual mean\nBig Ben,530267.73,179644.0,41.5\n', 'tubes-no2.csv', { center: london, sizeM: 1000 });
    expect(cut.features).toHaveLength(1);
    const [lon, lat] = cut.features[0].parts[0];
    expect(Math.abs(lon - london.lon) * 69000).toBeLessThan(3);
    expect(Math.abs(lat - london.lat) * 110574).toBeLessThan(3);
  });
  it('says what’s wrong with a file it can’t use', async () => {
    expect(await problem(cutGeoFiles([{ blob: blob('a,b\n1,2\n'), name: 'x.csv' }], AREA))).toBe('noPlace');
    expect(await problem(cutGeoFiles([{ blob: blob('{"type":"FeatureCollection","features":[]}'), name: 'x.geojson' }], AREA))).toBe('noPlace');
    expect(await problem(cutGeoFiles([{ blob: blob('{nope'), name: 'x.geojson' }], AREA))).toBe('unreadable');
    expect(await problem(cutGeoFiles([{ blob: blob(new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])), name: 'x.7z' }], AREA))).toBe('sevenZip');
  });
  it('guesses degrees given latitude first', () => {
    const f = guessToLonLat([C.lat, C.lon], C)!;
    expect(f(C.lat, C.lon)).toEqual([C.lon, C.lat]);
  });
  it('finds the number in a value', () => {
    expect(numberIn(57.5)).toBe(57.5);
    expect(numberIn('55-59')).toBe(55);
    expect(numberIn('>= 75')).toBe(75);
    expect(numberIn('55 bis 60')).toBe(55);
    expect(numberIn('<55')).toBeCloseTo(54.9);
    expect(numberIn('60,5')).toBe(60.5);
    expect(numberIn('none')).toBeNaN();
    expect(numberIn(null)).toBeNaN();
  });
});

describe('a noise map of the user’s own', () => {
  const cut = cutGeoJson(
    { type: 'FeatureCollection', features: noiseShapes(C).map((s) => ({ type: 'Feature', properties: s.props, geometry: { type: 'Polygon', coordinates: s.parts.map((r) => r.flatMap((v, i) => (i % 2 ? [] : [[v, r[i + 1]]]))) } })) },
    'x',
    AREA,
  );
  it('takes the band’s lower end, not its upper one or the id', () => {
    expect(noiseColumns(cut.features)[0]).toBe('DB_LOW');
    expect(noiseColumns(cut.features)).not.toContain('OBJECTID');
  });
  it('puts levels in the app’s bands', () => {
    expect(noiseClass(54.9)).toBe(NOISE_QUIET);
    expect(noiseClass(55)).toBe(0);
    expect(noiseClass(57.5)).toBe(0);
    expect(noiseClass(64)).toBe(1);
    expect(noiseClass(75)).toBe(4);
    expect(noiseClass(82)).toBe(4);
  });
  it('fills the areas, holes left out, as a city’s map service would draw them', () => {
    const r = rasterizeNoise(cut.features, 'DB_LOW', C, 2000, 1000);
    expect(r.painted).toBe(5);
    const { shares } = bandShares(r);
    [0.15, 0.15, 0.1475, 0.15, 0.15].forEach((want, i) => expect(Math.abs(shares[i] - want)).toBeLessThan(0.003));
    expect(shares[2]).toBeLessThan(shares[1]);
    // north of the stripes, and in the hole: nothing
    expect(r.classes[10 * 1000 + 500]).toBe(NOISE_NONE);
    expect(r.classes[500 * 1000 + 500]).toBe(NOISE_NONE);
    expect(r.classes[400 * 1000 + 500]).toBe(1); // 200 m north of the centre: the 60 dB stripe (150 to 450 m)
  });
  it('reads text bands too', () => {
    const r = rasterizeNoise(cut.features, 'BAND', C, 2000, 200);
    expect(bandShares(r).shares.every((s) => s > 0.1)).toBe(true);
  });
});

describe('air readings of the user’s own', () => {
  it('averages a sensor’s readings and finds PM2.5 in P2', () => {
    const cut = cutCsv(sensorsCsv(C), 's.csv', { ...AREA, marginM: 3000 });
    const cols = airColumns(cut.features, 'pm25');
    expect(cols[0]).toEqual({ column: 'P2' });
    const { sensors, readings } = pointsFromFile(cut.features, cols[0], 'pm25');
    expect(readings).toBe(16);
    expect(sensors.map((s) => s.pm25)).toEqual([4, 12, 30, 7]);
    expect(sensors[0].at).toBe(Date.parse('2026-12-10T03:00:00'));
  });
  it('reads OpenAQ’s rows, one pollutant per row', () => {
    const [lon, lat] = at(C, 100, 100);
    const csv = `location_id,location,datetime,lat,lon,parameter,units,value\n1,Station,2026-12-10T10:00:00Z,${lat},${lon},pm25,µg/m³,8\n1,Station,2026-12-10T10:00:00Z,${lat},${lon},no2,µg/m³,31\n`;
    const cut = cutCsv(csv, 'openaq.csv', AREA);
    const pm = airColumns(cut.features, 'pm25')[0];
    expect(pm).toEqual({ column: 'value', parameter: 'parameter' });
    expect(pointsFromFile(cut.features, pm, 'pm25').sensors.map((s) => s.pm25)).toEqual([8]);
    expect(pointsFromFile(cut.features, airColumns(cut.features, 'no2')[0], 'no2').sensors.map((s) => s.pm25)).toEqual([31]);
  });
  it('reads NO₂ per street, the latest year first, with the streets’ names', () => {
    const cut = cutGeoJson(no2GeoJson(C), 'no2.geojson', AREA);
    const cols = airColumns(cut.features, 'no2');
    expect(cols.map((c) => c.column)).toEqual(['no2_2023', 'no2_2019']);
    const streets = streetsFromFile(cut.features, cols[0]);
    expect(streets.map((s) => s.no2)).toEqual([24, 32, 38, 44, 52]);
    expect(streets[0].name).toBe('Street 1');
    expect(streets[0].lines[0]).toHaveLength(3);
  });
  it('takes the one column of values from a file named for the pollutant', () => {
    const cut = cutCsv('Site,X OS Grid Ref,Y OS Grid Ref,2023 annual mean\nBig Ben,530267.73,179644.0,41.5\n', 'tubes-no2.csv', { center: { lat: 51.50073, lon: -0.12463 }, sizeM: 1000 });
    expect(airColumns(cut.features, 'no2', 'tubes-no2.csv')).toEqual([{ column: '2023 annual mean' }]);
    expect(airColumns(cut.features, 'no2', 'tubes.csv')).toEqual([]);
  });
});

describe('values per area from a Shapefile (Homes, Income, People)', () => {
  const UTM_PRJ = 'PROJCS["ETRS_1989_UTM_Zone_32N",GEOGCS["GCS_ETRS_1989",DATUM["D_ETRS_1989",SPHEROID["GRS_1980",6378137.0,298.257222101]]],PROJECTION["Transverse_Mercator"]]';
  // four 1 km squares around the centre, in UTM, each with a rent; one 20 km away
  const square = (e: number, n: number, side = 1000) => {
    const ring = [at(C, e, n), at(C, e + side, n), at(C, e + side, n + side), at(C, e, n + side), at(C, e, n)];
    return [ring.flatMap(([lon, lat]) => utmForward(lon, lat, 32))];
  };
  const shapes = [
    { parts: square(-1000, -1000), props: { NAME: 'Süd-West', MIETE: 9.5 } },
    { parts: square(0, -1000), props: { NAME: 'Süd-Ost', MIETE: 11.25 } },
    { parts: square(-1000, 0), props: { NAME: 'Nord-West', MIETE: 12 } },
    { parts: square(0, 0), props: { NAME: 'Nord-Ost', MIETE: 14.5 } },
    { parts: square(20000, 0), props: { NAME: 'Weit weg', MIETE: 8 } },
  ];
  const fields = [
    { name: 'NAME', type: 'C', length: 20 },
    { name: 'MIETE', type: 'N', length: 8, decimals: 2 },
  ];
  const zip = (prj = UTM_PRJ) => {
    const f = shapefile('polygon', shapes, fields, prj);
    return new Blob([zipFiles({ 'mieten.shp': f.shp, 'mieten.shx': f.shx, 'mieten.dbf': f.dbf, 'mieten.prj': f.prj }) as BlobPart]);
  };

  it('reads a Shapefile ZIP in a national grid, keeps the square’s areas, and knows the whole file’s extent', async () => {
    const cut = await cutAreas(zip(), 'mieten.zip', AREA);
    expect(cut.geometry).toBe('shapes');
    expect(cut.part).toBe('mieten.shp');
    expect(cut.inFile).toBe(5);
    expect(cut.features.map((f) => f.name)).toEqual(['Süd-West', 'Süd-Ost', 'Nord-West', 'Nord-Ost']);
    expect(cut.columns).toEqual(['MIETE']);
    expect([...cut.values[0]]).toEqual([9.5, 11.25, 12, 14.5]);
    // the south-west square's corner lands 1 km south-west of the centre (the fixture's metres per degree are rough)
    const [e, n] = cut.features[0].rings[0];
    expect(Math.abs(e + 1000)).toBeLessThan(10);
    expect(Math.abs(n + 1000)).toBeLessThan(10);
    expect(cut.extent!.east).toBeGreaterThan(at(C, 20500, 0)[0]);
  });

  it('a file with nothing in the square is empty, with its extent to go to; one without a table has no values', async () => {
    const far = await cutAreas(zip(), 'mieten.zip', { center: { lat: C.lat + 1, lon: C.lon }, sizeM: 2000 });
    expect(far.features).toHaveLength(0);
    expect(far.extent).not.toBeNull();
    const f = shapefile('polygon', shapes, fields, UTM_PRJ);
    const noTable = new Blob([zipFiles({ 'mieten.shp': f.shp, 'mieten.shx': f.shx, 'mieten.prj': f.prj }) as BlobPart]);
    const kind = await cutAreas(noTable, 'mieten.zip', AREA).then(
      () => null,
      (e) => (e instanceof AreaProblem ? e.kind : String(e)),
    );
    expect(kind).toBe('noValues');
  });
});
