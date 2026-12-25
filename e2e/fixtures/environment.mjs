/**
 * Fixtures for the Noise and Air layers: a city's noise map image (WMS GetMap), Sensor.Community's
 * readings in a box, and Berlin's NO₂ per street (WFS GeoJSON), all made up around the place asked
 * for, so the e2e checks run without the network.
 */

import { deflateSync } from 'node:zlib';

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** An RGBA PNG, `pixel(x, y)` giving [r, g, b, a]. */
export function pngRgba(width, height, pixel) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      raw.set([r, g, b, a], row + 1 + x * 4);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Hamburg's legend colours, quietest first (with the map's see-through alpha). */
const BANDS = [
  [224, 240, 190, 178],
  [242, 197, 130, 178],
  [204, 68, 61, 178],
  [116, 7, 91, 178],
  [65, 8, 73, 178],
];

/**
 * A noise map for any box: a loud road across the middle from west to east, 75 dB and more on it
 * and a class quieter every 1/40 of the square either side, so each class covers 5 % of the
 * square; the rest is quiet (empty).
 */
export function noiseMapPng(url) {
  const q = new URL(url).searchParams;
  const w = Math.min(2048, Number(q.get('WIDTH')) || 256);
  const h = Math.min(2048, Number(q.get('HEIGHT')) || 256);
  const mid = h / 2;
  const band = h / 40;
  return pngRgba(w, h, (_x, y) => {
    const k = Math.floor(Math.abs(y + 0.5 - mid) / band);
    return k < 5 ? BANDS[4 - k] : [0, 0, 0, 0];
  });
}

/** The box a WMS 1.3.0 GetMap in EPSG:4326 asks for (lat, lon order). */
const wmsBox = (url) => {
  const [south, west, north, east] = new URL(url).searchParams.get('BBOX').split(',').map(Number);
  return { south, west, north, east };
};
export { wmsBox };

/**
 * Sensor.Community's answer for a box ("box=north,west,south,east"): eight outdoor sensors around
 * the middle (one of them in fog: 92 % humidity next to it, one indoors, one with an error code),
 * or, with `far`, only one sensor near the box's edge (more than 2 km from the middle).
 */
export function sensorAnswer(url, { far = false } = {}) {
  const m = /box=([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)/.exec(url);
  const [north, west, south, east] = m.slice(1).map(Number);
  const lat = (north + south) / 2;
  const lon = (west + east) / 2;
  const dLat = 1 / 111_200;
  const dLon = 1 / (111_320 * Math.cos((lat * Math.PI) / 180));
  const at = (e, n) => ({ latitude: (lat + n * dLat).toFixed(6), longitude: (lon + e * dLon).toFixed(6) });
  const dust = (id, loc, e, n, p2, extra = {}) => ({
    id: 1000 + id,
    timestamp: '2026-12-10 16:42:12',
    sensor: { id, sensor_type: { name: 'SDS011' } },
    location: { id: loc, ...at(e, n), indoor: 0, country: 'DE', ...extra },
    sensordatavalues: [
      { value_type: 'P1', value: (p2 * 1.6).toFixed(2) },
      { value_type: 'P2', value: p2.toFixed(2) },
    ],
  });
  if (far) return [dust(1, 1, 2600, 0, 7.5)];
  return [
    dust(1, 1, -300, 200, 3.2),
    dust(2, 2, 250, -150, 8.4),
    dust(3, 3, 400, 380, 12.6),
    dust(4, 4, -450, -420, 18.9),
    dust(5, 5, 120, 520, 31.5),
    // in fog: a weather sensor at the same spot says 92 %
    dust(6, 6, -150, -60, 22),
    {
      id: 2000,
      timestamp: '2026-12-10 16:42:12',
      sensor: { id: 60, sensor_type: { name: 'BME280' } },
      location: { id: 6, ...at(-150, -60), indoor: 0 },
      sensordatavalues: [
        { value_type: 'temperature', value: '3.10' },
        { value_type: 'humidity', value: '92.00' },
      ],
    },
    dust(7, 7, 60, 60, 40, { indoor: 1 }),
    dust(8, 8, -60, 60, 999.9),
    // outside a 2 km square, inside the box
    dust(9, 9, 2200, 0, 6),
  ];
}

/**
 * Berlin's NO₂ per street for a box (GeoJSON, "BBOX=west,south,east,north,EPSG:4326"): a grid of
 * streets around the middle, every 250 m, with NO₂ rising towards the middle (a main road along
 * the middle line is over 40 µg/m³).
 */
export function streetAirAnswer(url) {
  const [west, south, east, north] = new URL(url).searchParams.get('BBOX').split(',').slice(0, 4).map(Number);
  const lat = (north + south) / 2;
  const lon = (west + east) / 2;
  const dLat = 1 / 111_200;
  const dLon = 1 / (111_320 * Math.cos((lat * Math.PI) / 180));
  const pt = (e, n) => [+(lon + e * dLon).toFixed(7), +(lat + n * dLat).toFixed(7)];
  const features = [];
  for (let k = -3; k <= 3; k++) {
    const no2 = 46 - Math.abs(k) * 9;
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: [pt(-900, k * 250), pt(0, k * 250), pt(900, k * 250)] },
      properties: { name: k === 0 ? 'Leipziger Str.' : `Ost-West-Str. ${k + 4}`, no2_2020: no2, no2_2025: Math.round(no2 * 0.75 * 10) / 10 },
    });
    features.push({
      type: 'Feature',
      geometry: { type: 'MultiLineString', coordinates: [[pt(k * 250, -900), pt(k * 250, 0)], [pt(k * 250, 0), pt(k * 250, 900)]] },
      properties: { name: `Nord-Süd-Str. ${k + 4}`, no2_2020: 14 + Math.abs(k) * 2 },
    });
  }
  return { type: 'FeatureCollection', features, totalFeatures: features.length };
}

/**
 * Bright Sky's weather (DWD's data) for a place: in Hamburg a station measured fog and a west
 * wind; in Stuttgart the station has no wind gauge, so the forecast for the hour (a north wind and
 * rain) stands in.
 */
export function weatherAnswer(url) {
  const lat = Number(/lat=([-\d.]+)/.exec(url)?.[1]);
  const hamburg = lat > 53;
  if (url.includes('current_weather')) {
    return {
      status: 200,
      body: {
        weather: { source_id: 1, timestamp: new Date(Math.floor(Date.now() / 1800000) * 1800000).toISOString(), condition: 'fog', relative_humidity: 92, wind_direction_10: hamburg ? 270 : null, wind_speed_10: hamburg ? 18 : null, temperature: 3, dew_point: 1.9 },
        sources: [{ id: 1, observation_type: 'synop', station_name: 'Hamburg-Fuhlsbuettel', distance: 9100 }],
      },
    };
  }
  const hour = Math.floor(Date.now() / 3600000) * 3600000;
  const at = (ms) => new Date(ms).toISOString();
  return {
    status: 200,
    body: {
      weather: [hour, hour + 3600000].map((ms) => ({ source_id: 2, timestamp: at(ms), condition: 'rain', relative_humidity: null, wind_direction: 0, wind_speed: 11, temperature: 6, dew_point: 3 })),
      sources: [{ id: 2, observation_type: 'forecast', station_name: 'STUTTGART/ECHTERDINGEN', distance: 11000 }],
    },
  };
}
