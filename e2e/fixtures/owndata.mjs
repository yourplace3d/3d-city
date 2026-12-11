// Made-up files of the user's own for the Noise and Air layers, shared by the unit tests and the
// end-to-end test: a noise map as a Shapefile (in a ZIP), fine-dust readings as Sensor.Community's
// archive writes them, and NO₂ per street as GeoJSON lines. All around any centre.
import { zipFiles } from './transit.mjs';

const enc = new TextEncoder();

/** Longitude, latitude of a point `e`, `n` metres east and north of a centre. */
export function at(c, e, n) {
  return [c.lon + e / (111320 * Math.cos((c.lat * Math.PI) / 180)), c.lat + n / 110574];
}

const WGS84_PRJ =
  'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

/**
 * A Shapefile's parts (.shp, .shx, .dbf, .prj) for `shapes` of one kind: 'point', 'line' or
 * 'polygon', each { parts: [[x, y, x, y …]], props }. `fields`: [{ name, type: 'N' | 'C', length, decimals }].
 */
export function shapefile(kind, shapes, fields, prj = WGS84_PRJ) {
  const type = { point: 1, line: 3, polygon: 5 }[kind];
  const records = shapes.map((s) => {
    if (kind === 'point') {
      const b = new DataView(new ArrayBuffer(20));
      b.setInt32(0, 1, true);
      b.setFloat64(4, s.parts[0][0], true);
      b.setFloat64(12, s.parts[0][1], true);
      return new Uint8Array(b.buffer);
    }
    const pts = s.parts.flatMap((p) => {
      const out = [];
      for (let i = 0; i < p.length; i += 2) out.push([p[i], p[i + 1]]);
      return [out];
    });
    const n = pts.reduce((k, p) => k + p.length, 0);
    const b = new DataView(new ArrayBuffer(44 + 4 * pts.length + 16 * n));
    const all = pts.flat();
    b.setInt32(0, type, true);
    b.setFloat64(4, Math.min(...all.map((p) => p[0])), true);
    b.setFloat64(12, Math.min(...all.map((p) => p[1])), true);
    b.setFloat64(20, Math.max(...all.map((p) => p[0])), true);
    b.setFloat64(28, Math.max(...all.map((p) => p[1])), true);
    b.setInt32(36, pts.length, true);
    b.setInt32(40, n, true);
    let k = 0;
    pts.forEach((p, i) => {
      b.setInt32(44 + 4 * i, k, true);
      k += p.length;
    });
    all.forEach(([x, y], i) => {
      b.setFloat64(44 + 4 * pts.length + 16 * i, x, true);
      b.setFloat64(52 + 4 * pts.length + 16 * i, y, true);
    });
    return new Uint8Array(b.buffer);
  });
  const all = shapes.flatMap((s) => s.parts.flatMap((p) => p.filter((_, i) => i % 2 === 0).map((x, i) => [x, p[2 * i + 1]])));
  const header = (len) => {
    const h = new DataView(new ArrayBuffer(100));
    h.setInt32(0, 9994, false);
    h.setInt32(24, len / 2, false);
    h.setInt32(28, 1000, true);
    h.setInt32(32, type, true);
    h.setFloat64(36, Math.min(...all.map((p) => p[0])), true);
    h.setFloat64(44, Math.min(...all.map((p) => p[1])), true);
    h.setFloat64(52, Math.max(...all.map((p) => p[0])), true);
    h.setFloat64(60, Math.max(...all.map((p) => p[1])), true);
    return new Uint8Array(h.buffer);
  };
  const shpLen = 100 + records.reduce((k, r) => k + 8 + r.length, 0);
  const shp = new Uint8Array(shpLen);
  const shx = new Uint8Array(100 + 8 * records.length);
  shp.set(header(shpLen), 0);
  shx.set(header(shx.length), 0);
  let off = 100;
  records.forEach((r, i) => {
    const rh = new DataView(shp.buffer, off, 8);
    rh.setInt32(0, i + 1, false);
    rh.setInt32(4, r.length / 2, false);
    shp.set(r, off + 8);
    const xh = new DataView(shx.buffer, 100 + 8 * i, 8);
    xh.setInt32(0, off / 2, false);
    xh.setInt32(4, r.length / 2, false);
    off += 8 + r.length;
  });
  // the table
  const rowLen = 1 + fields.reduce((k, f) => k + f.length, 0);
  const headLen = 32 + 32 * fields.length + 1;
  const dbf = new Uint8Array(headLen + rowLen * shapes.length + 1);
  const d = new DataView(dbf.buffer);
  dbf[0] = 3;
  d.setUint32(4, shapes.length, true);
  d.setUint16(8, headLen, true);
  d.setUint16(10, rowLen, true);
  fields.forEach((f, i) => {
    const at = 32 + 32 * i;
    dbf.set(enc.encode(f.name.slice(0, 10)), at);
    dbf[at + 11] = f.type.charCodeAt(0);
    dbf[at + 16] = f.length;
    dbf[at + 17] = f.decimals ?? 0;
  });
  dbf[headLen - 1] = 0x0d;
  shapes.forEach((s, r) => {
    let at = headLen + r * rowLen;
    dbf[at++] = 0x20;
    for (const f of fields) {
      const v = s.props[f.name];
      let text = v == null ? '' : f.type === 'N' ? Number(v).toFixed(f.decimals ?? 0) : String(v);
      const bytes = enc.encode(text);
      const cell = new Uint8Array(f.length).fill(0x20);
      if (f.type === 'N') cell.set(bytes.slice(0, f.length), Math.max(0, f.length - bytes.length));
      else cell.set(bytes.slice(0, f.length), 0);
      dbf.set(cell, at);
      at += f.length;
    }
  });
  dbf[dbf.length - 1] = 0x1a;
  return { shp, shx, dbf, prj: enc.encode(prj) };
}

/**
 * A noise map around a centre: five bands as stripes across a 2 km square, north to south 55,
 * 60, 65, 70 and 75 dB (each 300 m tall, a fifth of the stripes' 1500 m), the 65 dB stripe with a
 * 100 m hole in the middle. The levels as Esri writes them: DB_LOW and DB_HIGH, and a text band.
 */
export function noiseShapes(c) {
  const bands = [55, 60, 65, 70, 75];
  return bands.map((db, k) => {
    const n1 = 750 - k * 300;
    const n0 = n1 - 300;
    const ring = [at(c, -1000, n0), at(c, 1000, n0), at(c, 1000, n1), at(c, -1000, n1), at(c, -1000, n0)].flat();
    const parts = [ring];
    if (db === 65) parts.push([at(c, -50, -50), at(c, -50, 50), at(c, 50, 50), at(c, 50, -50), at(c, -50, -50)].flat());
    return { parts, props: { OBJECTID: k + 1, DB_LOW: db, DB_HIGH: db === 75 ? 99 : db + 4, BAND: db === 75 ? '>= 75' : `${db}-${db + 4}` } };
  });
}

export const NOISE_FIELDS = [
  { name: 'OBJECTID', type: 'N', length: 6 },
  { name: 'DB_LOW', type: 'N', length: 4 },
  { name: 'DB_HIGH', type: 'N', length: 4 },
  { name: 'BAND', type: 'C', length: 10 },
];

/** The noise map as a city's portal ships it: a ZIP with its Lden and Lnight maps (the app picks Lden). */
export function noiseZip(c) {
  const den = shapefile('polygon', noiseShapes(c), NOISE_FIELDS);
  // a night map with all levels 10 dB lower, to tell which one is read
  const night = shapefile('polygon', noiseShapes(c).map((s) => ({ ...s, props: { ...s.props, DB_LOW: s.props.DB_LOW - 10 } })), NOISE_FIELDS);
  return zipFiles({
    'Strassenlaerm_Lden.shp': den.shp,
    'Strassenlaerm_Lden.shx': den.shx,
    'Strassenlaerm_Lden.dbf': den.dbf,
    'Strassenlaerm_Lden.prj': den.prj,
    'Strassenlaerm_Lnight.shp': night.shp,
    'Strassenlaerm_Lnight.shx': night.shx,
    'Strassenlaerm_Lnight.dbf': night.dbf,
    'Strassenlaerm_Lnight.prj': night.prj,
  });
}

/**
 * Fine dust as Sensor.Community's archive writes a day of one sensor (semicolons, P2 = PM2.5):
 * three sensors in the square with four readings each (means 4, 12 and 30) and one 2.5 km east.
 */
export function sensorsCsv(c) {
  const rows = ['sensor_id;sensor_type;location;lat;lon;timestamp;P1;durP1;ratioP1;P2;durP2;ratioP2'];
  const sensors = [
    { id: 101, e: -400, n: 300, p2: [3, 4, 4, 5] },
    { id: 102, e: 200, n: -100, p2: [10, 12, 12, 14] },
    { id: 103, e: 500, n: 450, p2: [28, 30, 30, 32] },
    { id: 104, e: 2500, n: 0, p2: [7, 7, 7, 7] },
  ];
  for (const s of sensors) {
    const [lon, lat] = at(c, s.e, s.n);
    s.p2.forEach((v, k) => rows.push(`${s.id};SDS011;${s.id + 1000};${lat.toFixed(6)};${lon.toFixed(6)};2026-12-10T0${k}:00:00;${v * 2};;;${v};;`));
  }
  return rows.join('\n') + '\n';
}

/** NO₂ per street as a city's model gives it: five east–west streets (24, 32, 38, 44 and 52 µg/m³). */
export function no2GeoJson(c) {
  const values = [24, 32, 38, 44, 52];
  return {
    type: 'FeatureCollection',
    features: values.map((v, k) => ({
      type: 'Feature',
      properties: { strassenname: `Street ${k + 1}`, no2_2019: v + 4, no2_2023: v, index_no2: v / 40, dtv: 10000 + k },
      geometry: { type: 'LineString', coordinates: [at(c, -900, 600 - k * 300), at(c, 0, 600 - k * 300), at(c, 900, 600 - k * 300)] },
    })),
  };
}
