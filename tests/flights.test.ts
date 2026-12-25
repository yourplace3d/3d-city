import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { flightsUrl, parseFlights, radiusNm, FlightsProblem } from '../src/data/sources/flights';
import { airportByCode, airportLabel, airportsNear, fold, parseAirports, searchAirports, shortName, AirportsProblem } from '../src/data/sources/airports';
import { airportPlace, withAirports } from '../src/ui/search';
import { placeKind } from '../src/geo/geocode';
import { airlineOf, callsignKey, legAt, parseAirlines, parseRoutes, routeUrl } from '../src/data/sources/routes';
import { altitudeM, flightAt, localQnh, overSquare, planeLength, toFlights } from '../src/data/match/flights';
import { typeName } from '../src/ui/flights';

/** adsb.fi's answer near Schiphol on 25 Dec 2026, cut to what's read. */
const fi = {
  now: 1798199802.0,
  aircraft: [
    { hex: '4867c1', flight: 'KLM66U  ', r: 'PH-AXF', t: 'A21N', desc: 'AIRBUS A-321neo', alt_baro: 4350, alt_geom: 4825, gs: 225.5, track: 3.81, baro_rate: -1280, nav_qnh: 1024.8, category: 'A3', lat: 52.4111, lon: 4.6202, seen_pos: 0.4 },
    { hex: '39bda1', flight: 'AFR38XG ', r: 'F-HPNB', t: 'BCS3', alt_baro: 'ground', alt_geom: 175, gs: 27.5, track: 182.81, category: 'A3', lat: 52.3339, lon: 4.7098, seen_pos: 0.42 },
    { hex: '4869bd', flight: 'TRA20P  ', r: 'PH-YHF', t: 'A21N', alt_baro: 1025, alt_geom: 1500, gs: 167.2, track: 183.08, baro_rate: -960, nav_qnh: 1024.8, category: 'A3', lat: 52.4268, lon: 4.7178, seen_pos: 0.437 },
    // a car on the apron, and a position two minutes old
    { hex: '4841f4', flight: 'KV5', r: 'GND', t: 'GND', alt_baro: 'ground', gs: 0, category: 'C2', lat: 52.3286, lon: 4.7074, seen_pos: 0.28 },
    { hex: '485000', flight: 'OLD1', alt_baro: 3000, category: 'A3', lat: 52.3, lon: 4.7, seen_pos: 120 },
    { hex: '', lat: 52, lon: 4 },
  ],
};

describe('planes from the feed (readsb JSON)', () => {
  it('asks the relay for the square, its place rounded to about a kilometre', () => {
    expect(radiusNm(500)).toBe(1);
    expect(radiusNm(5829)).toBe(4);
    expect(radiusNm(200_000)).toBe(30);
    expect(flightsUrl({ lat: 52.30861, lon: 4.76389 }, 5829)).toBe('https://qutcoxmxujtnicbmdqqv.supabase.co/functions/v1/flights?lat=52.31&lon=4.76&dist=4');
  });

  it('reads planes, leaves out vehicles and stale positions, and knows who is on the ground', () => {
    const list = parseFlights(fi);
    expect(list.map((a) => a.hex)).toEqual(['4867c1', '39bda1', '4869bd']);
    const klm = list[0];
    expect(klm).toMatchObject({ callsign: 'KLM66U', reg: 'PH-AXF', type: 'A21N', desc: 'AIRBUS A-321neo', onGround: false, altBaroFt: 4350, qnh: 1024.8, speedKt: 225.5, rateFpm: -1280 });
    // adsb.fi says when in seconds
    expect(klm.at).toBeCloseTo(1798199802000 - 400, -1);
    expect(list[1].onGround).toBe(true);
    expect(list[1].altBaroFt).toBeNull();
  });

  it('reads adsb.lol’s `ac` and its time in ms too, and refuses what isn’t an answer', () => {
    const list = parseFlights({ now: 1798199733500, ac: [{ hex: 'ABC123', lat: 52.3, lon: 4.7, alt_baro: 2000, seen_pos: 1 }] });
    expect(list[0].hex).toBe('abc123');
    expect(list[0].at).toBe(1798199732500);
    expect(() => parseFlights({ msg: 'no' })).toThrow(FlightsProblem);
  });
});

describe('planes on the model', () => {
  const center = { lat: 52.3086, lon: 4.7639 };

  it('corrects barometric heights to the local pressure the low planes report', () => {
    const list = parseFlights(fi);
    expect(localQnh(list)).toBe(1024.8);
    // TRA20P: 1,025 ft on the standard pressure is about 1,340 ft (409 m) with 1024.8 hPa
    expect(altitudeM(list[2], 1024.8)).toBeCloseTo(408.5, 0);
    expect(altitudeM(list[2], null)).toBeCloseTo(312, 0);
    expect(altitudeM(list[1], 1024.8)).toBeNull();
  });

  it('places them in metres and lets them fly on at their speed, heading and climb', () => {
    const [klm, afr] = toFlights(parseFlights(fi), center);
    // KLM66U, north-west of Schiphol, heading north at 225 kt (116 m/s), descending 1,280 ft/min
    expect(klm.e).toBeLessThan(-9000);
    expect(klm.n).toBeGreaterThan(11000);
    expect(klm.vn).toBeCloseTo(115.7, 0);
    expect(klm.ve).toBeCloseTo(7.7, 0);
    expect(klm.vup).toBeCloseTo(-6.5, 1);
    const later = flightAt(klm, klm.at + 10_000);
    expect(later.n - klm.n).toBeCloseTo(1157, -1);
    expect(later.alt! - klm.alt!).toBeCloseTo(-65, 0);
    // at most 25 s on from the last position
    expect(flightAt(klm, klm.at + 600_000).n - klm.n).toBeCloseTo(115.7 * 25, -1);
    // taxiing south on the ground: no climb
    expect(afr.onGround).toBe(true);
    expect(afr.vn).toBeLessThan(-14);
    expect(afr.vup).toBe(0);
    expect(overSquare(afr.e, afr.n, 4000)).toBe(false);
    expect(overSquare(0, 1900, 4000)).toBe(true);
  });

  it('draws planes larger than life, by their category', () => {
    expect(planeLength('A3', 4000)).toBeCloseTo(112, 0);
    expect(planeLength('A5', 4000)).toBeGreaterThan(planeLength('A3', 4000));
    expect(planeLength('A1', 1000)).toBeCloseTo(40 * 0.45, 5);
  });

  it('writes the maker’s name as people do', () => {
    expect(typeName('AIRBUS A-321neo')).toBe('Airbus A-321neo');
    expect(typeName('BOEING 737-800')).toBe('Boeing 737-800');
    expect(typeName('EMBRAER ERJ-190')).toBe('Embraer ERJ-190');
  });
});

describe('airports (OurAirports)', () => {
  const list = parseAirports(JSON.parse(readFileSync('public/airports/airports.json', 'utf8')));

  it('hosts the large and medium airports with scheduled flights', () => {
    expect(list.length).toBeGreaterThan(3000);
    const ams = airportByCode(list, 'AMS')!;
    expect(ams).toMatchObject({ icao: 'EHAM', name: 'Amsterdam Airport Schiphol', country: 'NL', large: true });
    expect(airportByCode(list, 'eddh')?.iata).toBe('HAM');
    expect(airportByCode(list, 'Hamburg')).toBeNull();
    expect(airportLabel(ams)).toBe('Amsterdam Airport Schiphol (AMS)');
    expect(() => parseAirports({ rows: [] })).toThrow(AirportsProblem);
  });

  it('finds the airport in a square and the nearest ones elsewhere', () => {
    const atSchiphol = airportsNear(list, { lat: 52.3086, lon: 4.7639 }, 150_000, 5);
    expect(atSchiphol[0].airport.iata).toBe('AMS');
    expect(atSchiphol[0].distanceM).toBeLessThan(50);
    // central Stuttgart: its airport is about 10 km south-south-east
    const [str] = airportsNear(list, { lat: 48.7765, lon: 9.1772 }, 150_000, 5);
    expect(str.airport.iata).toBe('STR');
    expect(str.distanceM).toBeGreaterThan(9000);
    expect(str.distanceM).toBeLessThan(11000);
    expect(str.n).toBeLessThan(0);
    expect(airportsNear(list, { lat: 0, lon: -140 }, 150_000, 5)).toEqual([]);
  });

  it('finds an airport by its code, in any case, or by a name with a word for airport in it', () => {
    const names = (q: string) => searchAirports(list, q).map((a) => a.iata);
    expect(names('ZRH')).toEqual(['ZRH']);
    expect(names('Zrh')).toEqual(['ZRH']);
    expect(names('lszh')).toEqual(['ZRH']);
    expect(names('Zurich Airport')).toEqual(['ZRH']);
    expect(names('Flughafen Zürich')).toEqual(['ZRH']);
    expect(names('aeropuerto de Madrid')[0]).toBe('MAD');
    expect(names('Frankfurt airport')[0]).toBe('FRA');
    // a town alone is the place search's: no airport pushed in front
    expect(names('Zurich')).toEqual([]);
    expect(names('airport')).toEqual([]);
    expect(fold('Zürich Flughafen')).toBe('zurich flughafen');
    // airports by their short name in routes: no generic words, no space left before a comma
    expect(shortName(airportByCode(list, 'TRD')!)).toBe('Trondheim, Værnes');
    expect(shortName(airportByCode(list, 'LIN')!)).toBe('Milano Linate');
    expect(shortName(airportByCode(list, 'AMS')!)).toBe('Amsterdam Schiphol');
  });

  it('puts the airport first in the suggestions, unless a place is called what was typed', () => {
    const zrh = airportPlace(airportByCode(list, 'ZRH')!);
    expect(zrh).toMatchObject({ label: 'Zürich Airport', detail: 'ZRH · Zurich', kind: 'airport' });
    const town = { label: 'Zrh', detail: 'Somewhere', center: { lat: 10, lon: 10 }, kind: 'village' as const };
    const photonAirport = { label: 'Flughafen Zürich', detail: 'Kloten', center: { lat: zrh.center.lat + 0.01, lon: zrh.center.lon }, kind: 'airport' as const };
    const other = { label: 'Zürichstrasse', detail: 'Bern', center: { lat: 46.9, lon: 7.4 }, kind: 'street' as const };
    // the place search's own result for the airport isn't shown twice
    expect(withAirports('ZRH', [zrh], [photonAirport, other])).toEqual([zrh, other]);
    expect(withAirports('zrh', [zrh], [town, other])).toEqual([town, zrh, other]);
    expect(placeKind({ osm_key: 'aeroway', osm_value: 'aerodrome' })).toBe('airport');
  });
});


describe('routes and airlines (Virtual Radar Server, CC0)', () => {
  const csv = '\uFEFFCallsign,Code,Number,AirlineCode,AirportCodes\nKLM0,KLM,0,KLM,OKKK-EHAM\nKLM66U,KLM,66U,KLM,LEMD-EHAM\nKLM1234,KLM,1234,KLM,ESGG-EHAM-LFPG\nKLM9,KLM,9,KLM,EHAM\n';

  it('matches call signs as the files write them, and knows their airline', () => {
    expect(callsignKey('KLM066U')).toBe('KLM66U');
    expect(callsignKey(' klm1234 ')).toBe('KLM1234');
    expect(callsignKey('PHBXA')).toBeNull();
    expect(airlineOf('SWR123')).toBe('SWR');
    expect(airlineOf('N123AB')).toBeNull();
    expect(routeUrl('KLM')).toBe('https://raw.githubusercontent.com/vradarserver/standing-data/main/routes/schema-01/K/KLM-all.csv');
  });

  it('reads an airline’s routes, and says whether a flight arrives, leaves or stops over', () => {
    const r = parseRoutes(csv);
    expect(r.get('KLM66U')).toEqual(['LEMD', 'EHAM']);
    expect(r.get('KLM0')).toEqual(['OKKK', 'EHAM']);
    expect(r.has('KLM9')).toBe(false);
    expect(legAt(r.get('KLM66U')!, 'EHAM')).toBe('arriving');
    expect(legAt(r.get('KLM66U')!, 'LEMD')).toBe('departing');
    expect(legAt(r.get('KLM1234')!, 'EHAM')).toBe('via');
    expect(legAt(r.get('KLM1234')!, 'LSZH')).toBeNull();
  });

  it('hosts the airlines’ names by their code', () => {
    const m = parseAirlines(JSON.parse(readFileSync('public/airports/airlines.json', 'utf8')));
    expect(m.size).toBeGreaterThan(5000);
    expect(m.get('SWR')?.name).toBe('Swiss');
    expect(m.get('DLH')).toMatchObject({ name: 'Lufthansa', iata: 'LH' });
  });
});
