import { describe, expect, it } from 'vitest';
import { parseSensors, sensorUrl, SensorProblem } from '../src/data/sources/sensorCommunity';
import { parseStreetAir, streetAirCovers, streetAirUrl, StreetAirProblem } from '../src/data/sources/berlinAir';
import { airClass, airField, compass, distanceToLine, edgeOf, median, nearestSensor, nearestStreet, NO2_BREAKS, PM25_BREAKS, REACH, sensorsInSquare, streetsInSquare, type SensorPoint } from '../src/data/match/air';
import { CLOUD_CELLS, cloudPuffs } from '../src/data/display/airClouds';
import { labelled } from '../src/data/display/air';
import { makeProjector, squareBBox } from '../src/geo/projection';

const reading = (id: number, loc: number, lat: number, lon: number, values: Record<string, number>, extra: Record<string, unknown> = {}) => ({
  sensor: { id },
  location: { id: loc, latitude: String(lat), longitude: String(lon), indoor: 0, ...extra },
  timestamp: '2026-12-10 16:42:12',
  sensordatavalues: Object.entries(values).map(([value_type, value]) => ({ value_type, value: value.toFixed(2) })),
});

describe('fine dust sensors (Sensor.Community)', () => {
  it('asks for the box north-west corner first', () => {
    expect(sensorUrl({ south: 53.537, west: 9.97, north: 53.565, east: 10.02 })).toBe('https://data.sensor.community/airrohr/v1/filter/box=53.5650,9.9700,53.5370,10.0200');
  });

  it('averages a sensor’s readings, skips indoor ones and error codes, and adds the humidity at the same spot', () => {
    const sensors = parseSensors([
      reading(1, 10, 53.55, 9.99, { P1: 10, P2: 4 }),
      reading(1, 10, 53.55, 9.99, { P1: 14, P2: 6 }),
      reading(2, 10, 53.55, 9.99, { temperature: 3, humidity: 91 }),
      reading(3, 11, 53.56, 10.0, { P1: 20, P2: 12 }, { indoor: 1 }),
      reading(4, 12, 53.54, 9.98, { P1: 999.9, P2: 999.9 }),
      reading(5, 13, 53.545, 9.985, { P2: 18 }),
      { nonsense: true },
    ]);
    expect(sensors.map((s) => s.id).sort()).toEqual([1, 5]);
    const one = sensors.find((s) => s.id === 1)!;
    expect(one.pm25).toBe(5);
    expect(one.pm10).toBe(12);
    expect(one.humidity).toBe(91);
    expect(one.at).toBe(Date.UTC(2026, 11, 10, 16, 42, 12));
    const five = sensors.find((s) => s.id === 5)!;
    expect(five.pm10).toBeNull();
    expect(five.humidity).toBeNull();
  });

  it('refuses an answer that isn’t a list', () => {
    expect(() => parseSensors({ error: 'x' })).toThrow(SensorProblem);
  });

  it('keeps the sensors in the square, says how far the nearest outside is, and marks humid readings', () => {
    const center = { lat: 53.55, lon: 9.99 };
    const p = makeProjector(center);
    const at = (e: number, n: number) => p.toLngLat(e, n);
    const s = (id: number, e: number, n: number, pm25: number, humidity: number | null = null) => ({ id, ...at(e, n), pm25, pm10: null, at: 0, humidity });
    const { inside, nearest } = sensorsInSquare([s(1, 100, 100, 30, 90), s(2, -400, 200, 4), s(3, 1800, 0, 9), s(4, 0, -2500, 50)], center, 2000);
    expect(inside.map((x) => x.id)).toEqual([2, 1]);
    expect(inside[1].cls).toBe(3);
    expect(inside[1].humid).toBe(true);
    expect(inside[0].humid).toBe(false);
    expect(nearest?.value).toBe(9);
    expect(nearest?.distanceM).toBeCloseTo(1800, 0);
    expect(nearestSensor(inside, 90, 90, 50)).toBe(1);
    expect(nearestSensor(inside, 0, 0, 50)).toBe(-1);
  });

  it('keeps the sensors around the square too, nearest first, for its edge and the clouds', () => {
    const center = { lat: 51.5074, lon: -0.1278 };
    const p = makeProjector(center);
    const s = (id: number, e: number, n: number, pm25: number) => ({ id, ...p.toLngLat(e, n), pm25, pm10: null, at: 0, humidity: null });
    const { inside, around, nearest } = sensorsInSquare([s(1, -3000, -1500, 2), s(2, 0, 3556, 25.8), s(3, 1200, 0, 6)], center, 2000);
    expect(inside).toEqual([]);
    expect(around.map((x) => x.id)).toEqual([3, 1, 2]);
    expect(nearest?.value).toBe(6);
    expect(around[0].cls).toBe(1);
  });
});

describe('fine dust between the sensors', () => {
  const pt = (e: number, n: number, value: number): SensorPoint => ({ id: e * 1000 + n, at: [e, n], value, cls: airClass(value, PM25_BREAKS), humid: false });

  it('puts a sensor outside the square on the nearest point of its edge', () => {
    expect(edgeOf([3000, 200], 2000)).toEqual([1000, 200]);
    expect(edgeOf([-2500, -4000], 2000)).toEqual([-1000, -1000]);
    expect(edgeOf([100, 100], 2000)).toEqual([100, 100]);
  });

  it('names the direction from the centre in eighths, north first', () => {
    expect([compass(0, 10), compass(10, 10), compass(10, 0), compass(10, -10), compass(0, -10), compass(-10, -10), compass(-10, 0), compass(-10, 10)]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(compass(-1, 100)).toBe(0);
  });

  it('weighs the readings by closeness, is sure near a sensor and gives up out of reach', () => {
    const field = airField([pt(-500, 0, 4), pt(500, 0, 20)], REACH.pm25);
    expect(field(-500, 0).value).toBeLessThan(5);
    expect(field(500, 0).value).toBeGreaterThan(19);
    expect(field(0, 0).value).toBeCloseTo(12, 5);
    expect(field(0, 0).sure).toBe(1);
    expect(field(0, 4000).sure).toBeGreaterThan(0);
    expect(field(0, 4000).sure).toBeLessThan(1);
    expect(field(0, 6000).sure).toBe(0);
    // NO₂ changes from street to street: a tube's reach is short
    expect(airField([pt(0, 0, 30)], REACH.no2)(0, 1000).sure).toBe(0);
    expect(airField([], REACH.pm25)(0, 0)).toEqual({ value: 0, sure: 0 });
  });

  it('lays thicker clouds where the air is dirtier, over the square, none out of reach', () => {
    const sizeM = 2000;
    const clean = cloudPuffs(airField([pt(0, 0, 2)], REACH.pm25), sizeM, 60);
    const dirty = cloudPuffs(airField([pt(0, 0, 45)], REACH.pm25), sizeM, 60);
    expect(clean.length).toBe(CLOUD_CELLS * CLOUD_CELLS * 2);
    expect(dirty.length).toBe(clean.length);
    const mean = (ps: typeof clean) => ps.reduce((a, p) => a + p.alpha, 0) / ps.length;
    expect(mean(dirty)).toBeGreaterThan(mean(clean) * 2);
    for (const p of [...clean, ...dirty]) {
      expect(Math.abs(p.e)).toBeLessThanOrEqual(sizeM / 2);
      expect(Math.abs(p.n)).toBeLessThanOrEqual(sizeM / 2);
      expect(p.lift).toBeGreaterThan(0);
    }
    // the same place, the same clouds
    expect(cloudPuffs(airField([pt(0, 0, 2)], REACH.pm25), sizeM, 60)).toEqual(clean);
    // a sensor 3.5 km north (London): thicker on its side of the square, fading towards the other
    const far = cloudPuffs(airField([pt(0, 3556, 6)], REACH.pm25), sizeM, 60);
    const side = (north: boolean) => mean(far.filter((p) => (p.n > 500) === north && Math.abs(p.n) > 500));
    expect(far.length).toBeGreaterThan(0);
    expect(side(true)).toBeGreaterThan(side(false) * 1.5);
    expect(cloudPuffs(airField([pt(0, 9000, 6)], REACH.pm25), sizeM, 60)).toEqual([]);
  });

  it('labels the highest readings first, spaced out', () => {
    const pts = [
      { id: 1, at: [0, 0] as [number, number], value: 5, cls: 1, humid: false },
      { id: 2, at: [50, 0] as [number, number], value: 20, cls: 2, humid: false },
      { id: 3, at: [900, 0] as [number, number], value: 3, cls: 0, humid: false },
    ];
    expect([...labelled(pts, 2000)].sort()).toEqual([1, 2]);
  });
});

describe('NO₂ per street (Berlin)', () => {
  const geojson = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'MultiLineString', coordinates: [[[13.38, 52.51], [13.381, 52.5101]], [[13.381, 52.5101], [13.382, 52.5102]]] },
        properties: { name: 'Leipziger Str. ', no2_2020: 41.5, no2_2025: 30.2 },
      },
      { type: 'Feature', geometry: { type: 'LineString', coordinates: [[13.39, 52.5], [13.391, 52.5]] }, properties: { name: 'Kurze Str.', no2_2020: 18 } },
      { type: 'Feature', geometry: { type: 'LineString', coordinates: [[13.39, 52.5], [13.391, 52.5]] }, properties: { name: 'Ohne Wert' } },
      { type: 'Feature', geometry: { type: 'Point', coordinates: [13.39, 52.5] }, properties: { name: 'Punkt', no2_2020: 20 } },
    ],
  };

  it('reads street sections with their 2020 value and the 2025 forecast', () => {
    const streets = parseStreetAir(geojson);
    expect(streets.map((s) => s.name)).toEqual(['Leipziger Str.', 'Kurze Str.']);
    expect(streets[0].no2).toBe(41.5);
    expect(streets[0].no2Later).toBe(30.2);
    expect(streets[0].lines.length).toBe(2);
    expect(streets[1].no2Later).toBeNull();
    expect(() => parseStreetAir({ nope: 1 })).toThrow(StreetAirProblem);
  });

  it('asks the WFS for the box in lon/lat, as GeoJSON', () => {
    const q = new URL(streetAirUrl({ south: 52.505, west: 13.37, north: 52.535, east: 13.42 })).searchParams;
    expect(q.get('BBOX')).toBe('13.370000,52.505000,13.420000,52.535000,EPSG:4326');
    expect(q.get('OUTPUTFORMAT')).toBe('application/json');
    expect(q.get('SRSNAME')).toBe('EPSG:4326');
  });

  it('covers Berlin only', () => {
    expect(streetAirCovers(squareBBox({ lat: 52.5094, lon: 13.3876 }, 2000))).toBe(true);
    expect(streetAirCovers(squareBBox({ lat: 53.5511, lon: 9.9937 }, 2000))).toBe(false);
  });

  it('puts the sections on the model, cleanest first, and finds the one at the pin', () => {
    const center = { lat: 52.5101, lon: 13.381 };
    const pieces = streetsInSquare(parseStreetAir(geojson), center, 1000);
    expect(pieces.map((s) => s.name)).toEqual(['Leipziger Str.']);
    expect(pieces[0].cls).toBe(4);
    expect(nearestStreet(pieces, 0, 5, 60)).toBe(0);
    expect(nearestStreet(pieces, 0, 300, 60)).toBe(-1);
  });
});

describe('air classes', () => {
  it('splits at the WHO and EU limits', () => {
    expect([4.9, 5, 14.9, 15, 25, 49, 50, 300].map((v) => airClass(v, PM25_BREAKS))).toEqual([0, 1, 1, 2, 3, 3, 4, 4]);
    expect([9, 10, 20, 39.9, 40].map((v) => airClass(v, NO2_BREAKS))).toEqual([0, 1, 2, 3, 4]);
  });

  it('measures the distance to a line, and takes medians', () => {
    expect(distanceToLine(5, 3, [[0, 0], [10, 0]])).toBe(3);
    expect(distanceToLine(-4, 3, [[0, 0], [10, 0]])).toBe(5);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});
