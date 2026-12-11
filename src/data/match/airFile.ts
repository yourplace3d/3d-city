/**
 * Matching: air readings from the user's own file, as the Air layer's sensors and streets.
 *
 * - PM2.5: points with a PM2.5 column (Sensor.Community's archive calls it P2, OpenAQ puts the
 *   pollutant in a `parameter` column next to `value`). Several readings at one place (a day's
 *   worth from one sensor) become one, their mean.
 * - NO₂: lines with a value (a city's model per street) or points (diffusion tubes, stations).
 */

import type { AirSensor } from '../sources/sensorCommunity';
import type { StreetAir } from '../sources/berlinAir';
import { numberColumns, numberIn, plainName, type GeoFeature } from '../sources/geoFile';
import type { AirKind } from '../../state';

/** Readings past this are errors (Sensor.Community's 999.9) or a fault. */
const MAX_UG = 900;

/** How each kind's column is named in the files we know. */
const NAMED_AS: Record<AirKind, (plain: string) => boolean> = {
  pm25: (s) => s.startsWith('pm25') || s === 'p2' || /^(mean|avg|average)pm25/.test(s) || s.endsWith('pm25'),
  no2: (s) => s.startsWith('no2') || s.endsWith('no2') || /^(jm|jmw|annualmean|mean)no2/.test(s) || s.includes('stickstoffdioxid') || s.includes('nitrogendioxide'),
};
/** Columns about a pollutant that aren't its concentration: an index, a share, people affected, a count. */
const NOT_VALUE = /^(index|idx|anteil|share|ratio|rank|rang|betrof|nbetrof|affected|count|anzahl|dur|exceed|ueberschr)/;
const NAMED: Record<AirKind, (plain: string) => boolean> = {
  pm25: (s) => NAMED_AS.pm25(s) && !NOT_VALUE.test(s),
  no2: (s) => NAMED_AS.no2(s) && !NOT_VALUE.test(s),
};

const PARAMETER = /^(parameter|pollutant|schadstoff|komponente|component|parametername)$/;
const VALUE = /^(value|wert|concentration|konzentration|measurement|messwert|average|avg|mean)$/;
const HUMIDITY = /^(humidity|hum|rh|relativehumidity|luftfeuchte|feuchte)$/;
const TIME = /^(timestamp|datetime|datetimeutc|datetimelocal|date|time|zeit|datum|lastupdated)$/;
const NAME = /^(name|strasse|strassenname|street|streetname|road|roadname|str|strname|bezeichnung|location|site|sitename|standort|ort)$/;
const YEAR = /(?:19|20)(\d{2})/;

/** Where the value of a kind is: a column of its own, or `value` on rows whose `parameter` says the kind. */
export interface AirColumn {
  column: string;
  /** set when rows say their pollutant in a column of their own */
  parameter?: string;
}

/** The columns that may hold this kind, the likeliest first (the latest year first, where names have one). */
export function airColumns(features: GeoFeature[], kind: AirKind, fileName = ''): AirColumn[] {
  const numbers = numberColumns(features);
  const keys = features.length ? Object.keys(features[0].props) : [];
  const out: AirColumn[] = [];
  const named = numbers.filter((c) => NAMED[kind](plainName(c)));
  const year = (c: string) => Number(YEAR.exec(c)?.[1] ?? -1);
  named.sort((a, b) => year(b) - year(a));
  // a forecast's year comes after this one: the latest year that's over goes first
  const now = new Date().getFullYear() % 100;
  named.sort((a, b) => Number(year(a) > now) - Number(year(b) > now));
  out.push(...named.map((column) => ({ column })));
  const parameter = keys.find((k) => PARAMETER.test(plainName(k)));
  const value = numbers.find((k) => VALUE.test(plainName(k)));
  if (parameter && value && features.some((f) => NAMED[kind](plainName(String(f.props[parameter] ?? ''))))) out.unshift({ column: value, parameter });
  // a file named for the pollutant, with one plausible column of values
  if (!out.length && plainName(fileName).includes(kind)) {
    const plausible = numbers.filter((c) => !/^(fid|id|objectid|x|y|lat|lon|year|jahr|easting|northing)$/.test(plainName(c)) && !/(^|_)id$/i.test(c));
    if (plausible.length === 1) out.push({ column: plausible[0] });
  }
  return out;
}

function valueOf(f: GeoFeature, col: AirColumn, kind: AirKind): number {
  if (col.parameter && !NAMED[kind](plainName(String(f.props[col.parameter] ?? '')))) return NaN;
  const v = numberIn(f.props[col.column]);
  return Number.isFinite(v) && v >= 0 && v < MAX_UG ? v : NaN;
}

/** The points of a file as sensors: readings at one place averaged; humidity and time where the file has them. */
export function pointsFromFile(features: GeoFeature[], col: AirColumn, kind: AirKind): { sensors: AirSensor[]; readings: number } {
  const keys = features.length ? Object.keys(features[0].props) : [];
  const hum = keys.find((k) => HUMIDITY.test(plainName(k)));
  const time = keys.find((k) => TIME.test(plainName(k)));
  const byPlace = new Map<string, { lon: number; lat: number; sum: number; n: number; hum: number; nh: number; at: number }>();
  let readings = 0;
  for (const f of features) {
    if (f.kind !== 'point') continue;
    const v = valueOf(f, col, kind);
    if (!Number.isFinite(v)) continue;
    const [lon, lat] = f.parts[0];
    const key = `${lon.toFixed(5)}|${lat.toFixed(5)}`;
    let s = byPlace.get(key);
    if (!s) byPlace.set(key, (s = { lon, lat, sum: 0, n: 0, hum: 0, nh: 0, at: 0 }));
    s.sum += v;
    s.n++;
    readings++;
    const h = hum ? numberIn(f.props[hum]) : NaN;
    if (Number.isFinite(h) && h >= 0 && h <= 100) {
      s.hum += h;
      s.nh++;
    }
    const t = time ? Date.parse(String(f.props[time] ?? '')) : NaN;
    if (Number.isFinite(t) && t > s.at) s.at = t;
  }
  const sensors: AirSensor[] = [...byPlace.values()].map((s, i) => ({
    id: i + 1,
    lon: s.lon,
    lat: s.lat,
    pm25: s.sum / s.n,
    pm10: null,
    at: s.at,
    humidity: s.nh ? s.hum / s.nh : null,
  }));
  return { sensors, readings };
}

/** The lines of a file as street sections, named where the file has a name column. */
export function streetsFromFile(features: GeoFeature[], col: AirColumn): StreetAir[] {
  const keys = features.length ? Object.keys(features[0].props) : [];
  const name = keys.find((k) => NAME.test(plainName(k)));
  const out: StreetAir[] = [];
  for (const f of features) {
    if (f.kind !== 'line') continue;
    const v = valueOf(f, col, 'no2');
    if (!Number.isFinite(v)) continue;
    const lines = f.parts.map((part) => {
      const pts: Array<[number, number]> = [];
      for (let i = 0; i + 1 < part.length; i += 2) pts.push([part[i], part[i + 1]]);
      return pts;
    });
    out.push({ name: name ? String(f.props[name] ?? '') : '', no2: v, no2Later: null, lines });
  }
  return out;
}
