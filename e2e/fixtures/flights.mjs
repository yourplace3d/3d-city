/**
 * The flight relay's answer (readsb JSON, as adsb.fi gives it) around any place: two planes on the
 * ground (one taxiing, one parked), two landing low over the square (one with no call sign, as
 * readsb writes it), one cruising far above, one outside the square, and a car on the apron.
 * Around Hannover Airport the feed sees nothing (a quiet afternoon).
 */
export function flightsAnswer(url) {
  const lat = Number(/lat=([-\d.]+)/.exec(url)?.[1]);
  const lon = Number(/lon=([-\d.]+)/.exec(url)?.[1]);
  if (Math.abs(lat - 52.46) < 0.02 && Math.abs(lon - 9.69) < 0.02) return { now: Date.now() / 1000, aircraft: [] };
  const dLat = 1 / 111_200;
  const dLon = 1 / (111_320 * Math.cos((lat * Math.PI) / 180));
  const at = (e, n) => ({ lat: +(lat + n * dLat).toFixed(6), lon: +(lon + e * dLon).toFixed(6) });
  const plane = (hex, e, n, extra) => ({ hex, type: 'adsb_icao', category: 'A3', seen_pos: 0.5, seen: 0.5, ...at(e, n), ...extra });
  return {
    now: Date.now() / 1000,
    aircraft: [
      plane('aa0001', -300, 200, { flight: 'KLM1234 ', r: 'PH-BXA', t: 'B738', desc: 'BOEING 737-800', alt_baro: 'ground', gs: 15, track: 90 }),
      plane('aa0002', 400, -300, { flight: 'EZY88  ', r: 'G-EZAA', t: 'A319', alt_baro: 'ground', gs: 0, track: 10 }),
      plane('aa0003', -1200, 600, { flight: 'TRA5    ', r: 'PH-TRA', t: 'B738', desc: 'BOEING 737-800', alt_baro: 900, alt_geom: 1300, nav_qnh: 1023, gs: 140, track: 180, baro_rate: -700 }),
      plane('aa0007', 500, 700, { flight: '@@@@@@@', r: 'D-AINA', t: 'A20N', alt_baro: 1500, nav_qnh: 1023, gs: 150, track: 270, baro_rate: -600 }),
      plane('aa0004', 0, 0, { flight: 'UAE1   ', r: 'A6-EEA', t: 'A388', category: 'A5', alt_baro: 35000, gs: 480, track: 120 }),
      plane('aa0005', 6000, 0, { flight: 'DLH9   ', r: 'D-AIBA', t: 'A319', alt_baro: 3000, gs: 200, track: 260 }),
      { hex: 'aa0006', type: 'adsb_icao_nt', flight: 'KV5', r: 'GND', t: 'GND', category: 'C2', alt_baro: 'ground', gs: 3, seen_pos: 0.3, ...at(100, 100) },
    ],
  };
}
