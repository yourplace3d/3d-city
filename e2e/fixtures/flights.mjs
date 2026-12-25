/**
 * The flight relay's answer (readsb JSON, as adsb.fi gives it) around any place: two planes on the
 * ground (one taxiing, one parked), two landing low over the square (one with no call sign, as
 * readsb writes it), one cruising far above, one outside the square, and a car on the apron.
 * Around Hannover Airport the feed sees nothing (a quiet afternoon); at Zürich a takeoff queue waits
 * at the 28 end of runway 10/28.
 */
import { readFileSync } from 'node:fs';

/** Zürich's runway 10/28, from the hosted list: a takeoff queue is made up at its 28 end. */
const RWY = JSON.parse(readFileSync(new URL('../../public/airports/runways.json', import.meta.url), 'utf8')).rows.find((r) => r[0] === 'LSZH' && r[2] === '28');

/**
 * At Zürich: a plane lined up at the 28 end, two waiting beside it, one on final 4 km out (all
 * SWR or EDW, the only planes near that end). Positions in metres from the 28 threshold, along the
 * takeoff (west) and across it (north).
 */
function zurichQueue() {
  const [lat0, lon0, lat1, lon1] = [RWY[5], RWY[6], RWY[3], RWY[4]];
  const kLon = 111_320 * Math.cos((lat0 * Math.PI) / 180);
  const de = (lon1 - lon0) * kLon;
  const dn = (lat1 - lat0) * 111_200;
  const len = Math.hypot(de, dn);
  const [ue, un] = [de / len, dn / len];
  const at = (along, across) => ({ lat: +(lat0 + (along * un + across * ue) / 111_200).toFixed(6), lon: +(lon0 + (along * ue - across * un) / kLon).toFixed(6) });
  const track = ((Math.atan2(ue, un) * 180) / Math.PI + 360) % 360;
  const plane = (hex, flight, along, across, extra) => ({ hex, type: 'adsb_icao', category: 'A3', seen_pos: 0.5, flight, t: 'A320', ...at(along, across), alt_baro: 'ground', gs: 0, track, ...extra });
  return [
    plane('bb0001', 'SWR10   ', 150, 0, {}),
    plane('bb0002', 'SWR20   ', 20, -110, { track: (track + 90) % 360 }),
    plane('bb0003', 'EDW30   ', -120, -200, { track: (track + 60) % 360, gs: 2 }),
    plane('bb0004', 'SWR40   ', -4000, 0, { alt_baro: 2400, baro_rate: -700, gs: 140 }),
  ];
}

export function flightsAnswer(url) {
  const lat = Number(/lat=([-\d.]+)/.exec(url)?.[1]);
  const lon = Number(/lon=([-\d.]+)/.exec(url)?.[1]);
  if (Math.abs(lat - 52.46) < 0.02 && Math.abs(lon - 9.69) < 0.02) return { now: Date.now() / 1000, aircraft: [] };
  const zurich = Math.abs(lat - 47.46) < 0.02 && Math.abs(lon - 8.55) < 0.02 ? zurichQueue() : [];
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
      ...zurich,
    ],
  };
}
