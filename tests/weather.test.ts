import { describe, expect, it } from 'vitest';
import { currentUrl, fetchWeather, forecastUrl, humidityOf, parseCurrent, parseForecast, placeName, WeatherProblem } from '../src/data/sources/weather';
import { windDrift } from '../src/data/display/airClouds';

const NOW = Date.UTC(2026, 11, 11, 13, 20);

/** Bright Sky's answers, cut to what's read (as on 11 Dec 2026). */
const current = {
  weather: { source_id: 11762, timestamp: '2026-12-11T13:00:00+00:00', condition: 'dry', dew_point: -1.21, relative_humidity: 64, wind_direction_10: 290, wind_speed_10: 24.5, temperature: 5.1 },
  sources: [{ id: 11762, observation_type: 'synop', station_name: 'Stuttgart (Schnarren', distance: 5724 }],
};
const forecast = {
  weather: [
    { source_id: 7, timestamp: '2026-12-11T13:00:00+00:00', condition: 'dry', dew_point: 4, relative_humidity: null, wind_direction: 334, wind_speed: 9.3, temperature: 6 },
    { source_id: 7, timestamp: '2026-12-11T14:00:00+00:00', condition: 'rain', dew_point: 5, relative_humidity: null, wind_direction: 300, wind_speed: 12, temperature: 6 },
  ],
  sources: [{ id: 7, observation_type: 'forecast', station_name: 'LONDON WEATHER CENT.', distance: 2400 }],
};

describe('the weather (DWD via Bright Sky)', () => {
  it('sends only the square’s centre, rounded to about a kilometre', () => {
    expect(currentUrl({ lat: 48.778412, lon: 9.180044 })).toBe('https://api.brightsky.dev/current_weather?lat=48.78&lon=9.18');
    expect(forecastUrl({ lat: 51.5074, lon: -0.1278 }, NOW)).toBe(
      'https://api.brightsky.dev/weather?lat=51.51&lon=-0.13&date=2026-12-11T13%3A00%3A00%2B00%3A00&last_date=2026-12-11T14%3A00%3A00%2B00%3A00',
    );
  });

  it('reads what a station measured, and tidies its name', () => {
    const w = parseCurrent(current)!;
    expect(w).toMatchObject({ place: 'Stuttgart', distanceM: 5724, measured: true, windFrom: 290, windKmh: 24.5, humidity: 64, condition: 'dry' });
    expect(w.at).toBe(Date.UTC(2026, 11, 11, 13));
    expect(parseCurrent({ weather: { wind_speed_10: null }, sources: [] })).toBeNull();
    expect(() => parseCurrent({ detail: 'No sources match your criteria' })).toThrow(WeatherProblem);
  });

  it('takes the forecast hour closest to now, with the humidity from the dew point', () => {
    const w = parseForecast(forecast, NOW)!;
    expect(w).toMatchObject({ place: 'London Weather Cent.', measured: false, windFrom: 334, windKmh: 9.3, condition: 'dry' });
    expect(w.humidity).toBeCloseTo(87, 0);
    expect(parseForecast(forecast, Date.UTC(2026, 11, 11, 13, 50))?.condition).toBe('rain');
    expect(parseForecast({ weather: [], sources: [] }, NOW)).toBeNull();
  });

  it('works out the humidity and names places as people write them', () => {
    expect(humidityOf(10, 10)).toBeCloseTo(100, 5);
    expect(humidityOf(20, 10)).toBeCloseTo(52.5, 0);
    expect(placeName('MAILAND')).toBe('Mailand');
    expect(placeName('Hamburg-Fuhlsbuettel')).toBe('Hamburg-Fuhlsbuettel');
    expect(placeName('NEW YORK/LA GUARDIA')).toBe('New York/La Guardia');
    expect(placeName(undefined)).toBe('');
  });

  it('measured in Germany; elsewhere, where Bright Sky knows no station, the forecast', async () => {
    const calls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      if (url.includes('current_weather')) return new Response(JSON.stringify({ detail: 'No sources match your criteria' }), { status: 404 });
      return new Response(JSON.stringify(forecast), { status: 200 });
    }) as typeof fetch;
    try {
      const w = await fetchWeather({ lat: 51.5074, lon: -0.1278 }, undefined, NOW);
      expect(w?.measured).toBe(false);
      // London: no station of DWD's measures there, so only the forecast is asked for
      expect(calls.length).toBe(1);
      calls.length = 0;
      expect((await fetchWeather({ lat: 48.78, lon: 9.18 }, undefined, NOW))?.measured).toBe(false);
      expect(calls.length).toBe(2);
      globalThis.fetch = (async () => new Response(JSON.stringify(current), { status: 200 })) as typeof fetch;
      expect((await fetchWeather({ lat: 48.78, lon: 9.18 }, undefined, NOW))?.measured).toBe(true);
      globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
      await expect(fetchWeather({ lat: 48.78, lon: 9.18 }, undefined, NOW)).rejects.toThrow(WeatherProblem);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('lets the wind carry the clouds away from where it comes from', () => {
    const [x, z] = windDrift(270, 10);
    // from the west: towards the east (x), no north–south
    expect(x).toBeCloseTo(10, 6);
    expect(z).toBeCloseTo(0, 6);
    const [x2, z2] = windDrift(0, 5);
    // from the north: towards the south (z runs south)
    expect(x2).toBeCloseTo(0, 6);
    expect(z2).toBeCloseTo(5, 6);
  });
});
