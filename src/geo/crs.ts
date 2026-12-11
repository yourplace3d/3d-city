/**
 * Map projections that open data comes in, back to longitude and latitude: the European grid
 * (ETRS89-LAEA, EPSG:3035) that census grids use across Europe, UTM (the national grids of
 * Germany and many other countries, EPSG:258xx / 326xx / 327xx) and Web Mercator (EPSG:3857).
 * Longitude/latitude itself (EPSG:4326, 4258, 4269, CRS84) passes through. Accurate to well
 * under a metre within each projection's area, which is far finer than the data.
 *
 * Also the national grids city files still come in: the British National Grid (EPSG:27700), the
 * Dutch RD New (28992), France's Lambert-93 (2154), Switzerland's LV95 (2056) and Germany's old
 * Gauss-Krüger zones (31466–31469). Those on another datum (OSGB36, Amersfoort, DHDN, CH1903+)
 * are shifted to WGS84 with the published parameters: a few metres off at most, still finer than
 * a noise map's 10 m squares.
 */

export type ToLonLat = (x: number, y: number) => [number, number];

const DEG = Math.PI / 180;

// GRS80 (ETRS89, NAD83); WGS84 differs by 0.1 mm, which doesn't matter here
const A = 6378137;
const F = 1 / 298.257222101;
const E2 = 2 * F - F * F;
const E = Math.sqrt(E2);

// ------------------------------------------------------------------ ETRS89-LAEA Europe (EPSG:3035)

const LAEA = (() => {
  const phi0 = 52 * DEG;
  const lam0 = 10 * DEG;
  const q = (phi: number) => {
    const s = Math.sin(phi);
    return (1 - E2) * (s / (1 - E2 * s * s) - (1 / (2 * E)) * Math.log((1 - E * s) / (1 + E * s)));
  };
  const qP = q(Math.PI / 2);
  const beta0 = Math.asin(q(phi0) / qP);
  const Rq = A * Math.sqrt(qP / 2);
  const D = (A * (Math.cos(phi0) / Math.sqrt(1 - E2 * Math.sin(phi0) ** 2))) / (Rq * Math.cos(beta0));
  return { phi0, lam0, q, qP, beta0, Rq, D, FE: 4321000, FN: 3210000 };
})();

/** Longitude, latitude (degrees) to ETRS89-LAEA metres. */
export function laeaForward(lon: number, lat: number): [number, number] {
  const { lam0, q, qP, beta0, Rq, D, FE, FN } = LAEA;
  const beta = Math.asin(Math.max(-1, Math.min(1, q(lat * DEG) / qP)));
  const dl = lon * DEG - lam0;
  const B = Rq * Math.sqrt(2 / (1 + Math.sin(beta0) * Math.sin(beta) + Math.cos(beta0) * Math.cos(beta) * Math.cos(dl)));
  return [FE + B * D * Math.cos(beta) * Math.sin(dl), FN + (B / D) * (Math.cos(beta0) * Math.sin(beta) - Math.sin(beta0) * Math.cos(beta) * Math.cos(dl))];
}

/** ETRS89-LAEA metres to longitude, latitude (degrees). */
export function laeaInverse(x: number, y: number): [number, number] {
  const { lam0, beta0, Rq, D, FE, FN } = LAEA;
  const dx = x - FE;
  const dy = y - FN;
  const rho = Math.hypot(dx / D, D * dy);
  if (rho < 1e-9) return [lam0 / DEG, LAEA.phi0 / DEG];
  const C = 2 * Math.asin(Math.min(1, rho / (2 * Rq)));
  const b = Math.asin(Math.cos(C) * Math.sin(beta0) + (D * dy * Math.sin(C) * Math.cos(beta0)) / rho);
  const lam = lam0 + Math.atan2(dx * Math.sin(C), D * rho * Math.cos(beta0) * Math.cos(C) - D * D * dy * Math.sin(beta0) * Math.sin(C));
  const e4 = E2 * E2;
  const e6 = e4 * E2;
  const phi =
    b +
    (E2 / 3 + (31 * e4) / 180 + (517 * e6) / 5040) * Math.sin(2 * b) +
    ((23 * e4) / 360 + (251 * e6) / 3780) * Math.sin(4 * b) +
    ((761 * e6) / 45360) * Math.sin(6 * b);
  return [lam / DEG, phi / DEG];
}

// ------------------------------------------------------------------ UTM

const K0 = 0.9996;
const EP2 = E2 / (1 - E2);

/** Longitude, latitude (degrees) to UTM metres in `zone` (Snyder's series). */
export function utmForward(lon: number, lat: number, zone: number, south = false): [number, number] {
  const phi = lat * DEG;
  const lam0 = ((zone - 1) * 6 - 180 + 3) * DEG;
  const s = Math.sin(phi);
  const c = Math.cos(phi);
  const N = A / Math.sqrt(1 - E2 * s * s);
  const T = Math.tan(phi) ** 2;
  const C = EP2 * c * c;
  const Aa = (lon * DEG - lam0) * c;
  const e4 = E2 * E2;
  const e6 = e4 * E2;
  const M =
    A *
    ((1 - E2 / 4 - (3 * e4) / 64 - (5 * e6) / 256) * phi -
      ((3 * E2) / 8 + (3 * e4) / 32 + (45 * e6) / 1024) * Math.sin(2 * phi) +
      ((15 * e4) / 256 + (45 * e6) / 1024) * Math.sin(4 * phi) -
      ((35 * e6) / 3072) * Math.sin(6 * phi));
  const x = K0 * N * (Aa + ((1 - T + C) * Aa ** 3) / 6 + ((5 - 18 * T + T * T + 72 * C - 58 * EP2) * Aa ** 5) / 120) + 500000;
  const y =
    K0 * (M + N * Math.tan(phi) * ((Aa * Aa) / 2 + ((5 - T + 9 * C + 4 * C * C) * Aa ** 4) / 24 + ((61 - 58 * T + T * T + 600 * C - 330 * EP2) * Aa ** 6) / 720)) +
    (south ? 10000000 : 0);
  return [x, y];
}

/** UTM metres in `zone` to longitude, latitude (degrees). */
export function utmInverse(x: number, y: number, zone: number, south = false): [number, number] {
  const lam0 = ((zone - 1) * 6 - 180 + 3) * DEG;
  const e4 = E2 * E2;
  const e6 = e4 * E2;
  const M = (y - (south ? 10000000 : 0)) / K0;
  const mu = M / (A * (1 - E2 / 4 - (3 * e4) / 64 - (5 * e6) / 256));
  const r = Math.sqrt(1 - E2);
  const e1 = (1 - r) / (1 + r);
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
    ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) +
    ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
  const s = Math.sin(phi1);
  const c = Math.cos(phi1);
  const C1 = EP2 * c * c;
  const T1 = Math.tan(phi1) ** 2;
  const N1 = A / Math.sqrt(1 - E2 * s * s);
  const R1 = (A * (1 - E2)) / (1 - E2 * s * s) ** 1.5;
  const D = (x - 500000) / (N1 * K0);
  const phi =
    phi1 -
    ((N1 * Math.tan(phi1)) / R1) *
      ((D * D) / 2 - ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * EP2) * D ** 4) / 24 + ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * EP2 - 3 * C1 * C1) * D ** 6) / 720);
  const lam = lam0 + (D - ((1 + 2 * T1 + C1) * D ** 3) / 6 + ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * EP2 + 24 * T1 * T1) * D ** 5) / 120) / c;
  return [lam / DEG, phi / DEG];
}

// ------------------------------------------------------------------ Mollweide (ESRI:54009)

/** The sphere ESRI:54009 uses: WGS84's semi-major axis, as PROJ's +proj=moll with +datum=WGS84 does. */
const R_MOLL = 6378137;

/** θ for a latitude: 2θ + sin 2θ = π sin φ (Newton's method; a few steps reach a micrometre). */
function mollTheta(phi: number): number {
  if (Math.abs(Math.abs(phi) - Math.PI / 2) < 1e-12) return phi;
  const target = Math.PI * Math.sin(phi);
  let t = phi;
  for (let i = 0; i < 30; i++) {
    const d = (2 * t + Math.sin(2 * t) - target) / (2 + 2 * Math.cos(2 * t));
    t -= d;
    if (Math.abs(d) < 1e-13) break;
  }
  return t;
}

/** Longitude, latitude (degrees) to Mollweide metres (ESRI:54009, the JRC's world population grid). */
export function mollweideForward(lon: number, lat: number): [number, number] {
  const t = mollTheta(lat * DEG);
  return [((R_MOLL * 2 * Math.SQRT2) / Math.PI) * lon * DEG * Math.cos(t), R_MOLL * Math.SQRT2 * Math.sin(t)];
}

/** Mollweide metres (ESRI:54009) to longitude, latitude (degrees). */
export function mollweideInverse(x: number, y: number): [number, number] {
  const t = Math.asin(Math.max(-1, Math.min(1, y / (R_MOLL * Math.SQRT2))));
  const phi = Math.asin(Math.max(-1, Math.min(1, (2 * t + Math.sin(2 * t)) / Math.PI)));
  const c = Math.cos(t);
  const lam = c < 1e-12 ? 0 : (Math.PI * x) / (2 * R_MOLL * Math.SQRT2 * c);
  return [lam / DEG, phi / DEG];
}

// ------------------------------------------------------------------ by name

const R_MERC = 6378137;

/** The EPSG code in a CRS name: "EPSG:25832", "urn:ogc:def:crs:EPSG::3035", "…/EPSG/0/4326"; CRS84 is 4326. */
export function epsgOf(name: string): number | null {
  const s = name.trim();
  if (/CRS:?84$/i.test(s)) return 4326;
  const m = /EPSG(?::+|\/\d+\/)(\d+)$/i.exec(s) ?? /^(\d{4,5})$/.exec(s);
  return m ? Number(m[1]) : null;
}

/** How to turn coordinates of an EPSG code into longitude and latitude; null for one we don't know. */
export function toLonLatFor(epsg: number): ToLonLat | null {
  // longitude, latitude already (ETRS89, NAD83, WGS84)
  if (epsg === 4326 || epsg === 4258 || epsg === 4269 || epsg === 4979) return (x, y) => [x, y];
  if (epsg === 3035) return laeaInverse;
  if (epsg === 3857 || epsg === 900913 || epsg === 102100) {
    return (x, y) => [(x / R_MERC) / DEG, (2 * Math.atan(Math.exp(y / R_MERC)) - Math.PI / 2) / DEG];
  }
  // ETRS89 / UTM zones 28–38
  if (epsg >= 25828 && epsg <= 25838) return (x, y) => utmInverse(x, y, epsg - 25800);
  // ETRS89 / UTM with the zone in front of the easting (Germany: 32xxxxxx, 33xxxxxx)
  if (epsg === 4647) return (x, y) => utmInverse(x - 32000000, y, 32);
  if (epsg === 5650) return (x, y) => utmInverse(x - 33000000, y, 33);
  // WGS84 / UTM north and south
  if (epsg >= 32601 && epsg <= 32660) return (x, y) => utmInverse(x, y, epsg - 32600);
  if (epsg >= 32701 && epsg <= 32760) return (x, y) => utmInverse(x, y, epsg - 32700, true);
  if (epsg === 27700) return bngInverse;
  if (epsg === 28992) return rdInverse;
  if (epsg === 2154) return lambert93Inverse;
  if (epsg === 2056 || epsg === 21781) return (x, y) => lv95Inverse(epsg === 21781 ? x + 2000000 : x, epsg === 21781 ? y + 1000000 : y);
  // DHDN / Gauss-Krüger zones 2–5
  if (epsg >= 31466 && epsg <= 31469) return (x, y) => gkInverse(x, y, epsg - 31464);
  return null;
}

/** The projections a file's numbers may be in, to try when it doesn't say (by how near they put it). */
export const GUESSABLE = [3035, 25832, 25833, 25831, 4647, 5650, 3857, 27700, 28992, 2154, 2056, 31467, 31468, 31469, 31466] as const;

// ------------------------------------------------------------------ transverse Mercator on any ellipsoid

interface Ellipsoid {
  a: number;
  f: number;
}

const AIRY: Ellipsoid = { a: 6377563.396, f: 1 - 6356256.909 / 6377563.396 };
const BESSEL: Ellipsoid = { a: 6377397.155, f: 1 / 299.1528128 };

interface TransverseMercator {
  ell: Ellipsoid;
  k0: number;
  /** central meridian and latitude of origin (degrees) */
  lon0: number;
  lat0: number;
  x0: number;
  y0: number;
}

/** Distance along the meridian from the equator to latitude phi (radians), on an ellipsoid (m). */
function meridianArc(phi: number, a: number, e2: number): number {
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  return (
    a *
    ((1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256) * phi -
      ((3 * e2) / 8 + (3 * e4) / 32 + (45 * e6) / 1024) * Math.sin(2 * phi) +
      ((15 * e4) / 256 + (45 * e6) / 1024) * Math.sin(4 * phi) -
      ((35 * e6) / 3072) * Math.sin(6 * phi))
  );
}

/** Transverse Mercator metres to longitude, latitude on its own ellipsoid (Snyder's series). */
export function tmInverse(x: number, y: number, p: TransverseMercator): [number, number] {
  const { a, f } = p.ell;
  const e2 = 2 * f - f * f;
  const ep2 = e2 / (1 - e2);
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  const M = meridianArc(p.lat0 * DEG, a, e2) + (y - p.y0) / p.k0;
  const mu = M / (a * (1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256));
  const r = Math.sqrt(1 - e2);
  const e1 = (1 - r) / (1 + r);
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
    ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) +
    ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
  const s = Math.sin(phi1);
  const c = Math.cos(phi1);
  const C1 = ep2 * c * c;
  const T1 = Math.tan(phi1) ** 2;
  const N1 = a / Math.sqrt(1 - e2 * s * s);
  const R1 = (a * (1 - e2)) / (1 - e2 * s * s) ** 1.5;
  const D = (x - p.x0) / (N1 * p.k0);
  const phi =
    phi1 -
    ((N1 * Math.tan(phi1)) / R1) *
      ((D * D) / 2 - ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D ** 4) / 24 + ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * D ** 6) / 720);
  const lam = p.lon0 * DEG + (D - ((1 + 2 * T1 + C1) * D ** 3) / 6 + ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * D ** 5) / 120) / c;
  return [lam / DEG, phi / DEG];
}

// ------------------------------------------------------------------ from another datum to WGS84

/** A seven-parameter shift (position vector, as PROJ's towgs84): metres, arc seconds, parts per million. */
interface Helmert {
  tx: number;
  ty: number;
  tz: number;
  rx: number;
  ry: number;
  rz: number;
  s: number;
}

/** Longitude, latitude on `ell` (degrees) to WGS84, through earth-centred coordinates. */
export function toWgs84(lon: number, lat: number, ell: Ellipsoid, h: Helmert): [number, number] {
  const e2 = 2 * ell.f - ell.f * ell.f;
  const phi = lat * DEG;
  const lam = lon * DEG;
  const sp = Math.sin(phi);
  const N = ell.a / Math.sqrt(1 - e2 * sp * sp);
  const X = N * Math.cos(phi) * Math.cos(lam);
  const Y = N * Math.cos(phi) * Math.sin(lam);
  const Z = N * (1 - e2) * sp;
  const sec = DEG / 3600;
  const [rx, ry, rz] = [h.rx * sec, h.ry * sec, h.rz * sec];
  const k = 1 + h.s * 1e-6;
  const X2 = h.tx + k * (X - rz * Y + ry * Z);
  const Y2 = h.ty + k * (rz * X + Y - rx * Z);
  const Z2 = h.tz + k * (-ry * X + rx * Y + Z);
  // back to latitude on WGS84 (GRS80 to 0.1 mm), a few rounds of the usual iteration
  const p = Math.hypot(X2, Y2);
  let phi2 = Math.atan2(Z2, p * (1 - E2));
  for (let i = 0; i < 5; i++) {
    const s = Math.sin(phi2);
    const N2 = A / Math.sqrt(1 - E2 * s * s);
    phi2 = Math.atan2(Z2 + E2 * N2 * s, p);
  }
  return [Math.atan2(Y2, X2) / DEG, phi2 / DEG];
}

// ------------------------------------------------------------------ British National Grid (EPSG:27700)

const BNG: TransverseMercator = { ell: AIRY, k0: 0.9996012717, lon0: -2, lat0: 49, x0: 400000, y0: -100000 };
const OSGB36_WGS84: Helmert = { tx: 446.448, ty: -125.157, tz: 542.06, rx: 0.1502, ry: 0.247, rz: 0.8421, s: -20.4894 };

/** British National Grid metres (OSGB36) to WGS84 longitude, latitude. */
export function bngInverse(x: number, y: number): [number, number] {
  const [lon, lat] = tmInverse(x, y, BNG);
  return toWgs84(lon, lat, AIRY, OSGB36_WGS84);
}

// ------------------------------------------------------------------ Gauss-Krüger (DHDN, EPSG:31466–31469)

const DHDN_WGS84: Helmert = { tx: 598.1, ty: 73.7, tz: 418.2, rx: 0.202, ry: 0.045, rz: -2.455, s: 6.7 };

/** Gauss-Krüger metres in `zone` (2–5, the zone also in front of the easting) to WGS84. */
export function gkInverse(x: number, y: number, zone: number): [number, number] {
  const [lon, lat] = tmInverse(x, y, { ell: BESSEL, k0: 1, lon0: zone * 3, lat0: 0, x0: zone * 1e6 + 500000, y0: 0 });
  return toWgs84(lon, lat, BESSEL, DHDN_WGS84);
}

// ------------------------------------------------------------------ RD New (Netherlands, EPSG:28992)

// the published polynomial from RD to WGS84 (Schreutelkamp and Strang van Hees): about a metre
const RD_K: Array<[number, number, number]> = [
  [0, 1, 3235.65389], [2, 0, -32.58297], [0, 2, -0.2475], [2, 1, -0.84978], [0, 3, -0.0655], [2, 2, -0.01709],
  [1, 0, -0.00738], [4, 0, 0.0053], [2, 3, -0.00039], [4, 1, 0.00033], [1, 1, -0.00012],
];
const RD_L: Array<[number, number, number]> = [
  [1, 0, 5260.52916], [1, 1, 105.94684], [1, 2, 2.45656], [3, 0, -0.81885], [1, 3, 0.05594], [3, 1, -0.05607],
  [0, 1, 0.01199], [3, 2, -0.00256], [1, 4, 0.00128], [0, 2, 0.00022], [2, 0, -0.00022], [5, 0, 0.00026],
];

/** RD New metres to WGS84 longitude, latitude. */
export function rdInverse(x: number, y: number): [number, number] {
  const dx = (x - 155000) * 1e-5;
  const dy = (y - 463000) * 1e-5;
  let lat = 0;
  let lon = 0;
  for (const [p, q, k] of RD_K) lat += k * dx ** p * dy ** q;
  for (const [p, q, l] of RD_L) lon += l * dx ** p * dy ** q;
  return [5.38720621 + lon / 3600, 52.1551744 + lat / 3600];
}

// ------------------------------------------------------------------ Lambert-93 (France, EPSG:2154)

const L93 = (() => {
  const e = E;
  const t = (phi: number) => Math.tan(Math.PI / 4 - phi / 2) / ((1 - e * Math.sin(phi)) / (1 + e * Math.sin(phi))) ** (e / 2);
  const m = (phi: number) => Math.cos(phi) / Math.sqrt(1 - E2 * Math.sin(phi) ** 2);
  const phi1 = 49 * DEG;
  const phi2 = 44 * DEG;
  const n = (Math.log(m(phi1)) - Math.log(m(phi2))) / (Math.log(t(phi1)) - Math.log(t(phi2)));
  const Fc = m(phi1) / (n * t(phi1) ** n);
  const rho0 = A * Fc * t(46.5 * DEG) ** n;
  return { n, Fc, rho0, lam0: 3 * DEG, x0: 700000, y0: 6600000 };
})();

/** Lambert-93 metres (RGF93, the same as WGS84 here) to longitude, latitude. */
export function lambert93Inverse(x: number, y: number): [number, number] {
  const { n, Fc, rho0, lam0, x0, y0 } = L93;
  const dx = x - x0;
  const dy = rho0 - (y - y0);
  const rho = Math.sign(n) * Math.hypot(dx, dy);
  const t = (rho / (A * Fc)) ** (1 / n);
  const theta = Math.atan2(dx, dy);
  let phi = Math.PI / 2 - 2 * Math.atan(t);
  for (let i = 0; i < 6; i++) {
    const es = E * Math.sin(phi);
    phi = Math.PI / 2 - 2 * Math.atan(t * ((1 - es) / (1 + es)) ** (E / 2));
  }
  return [(theta / n + lam0) / DEG, phi / DEG];
}

// ------------------------------------------------------------------ LV95 (Switzerland, EPSG:2056)

/** LV95 metres to WGS84, with swisstopo's approximate formulas (about a metre). */
export function lv95Inverse(x: number, y: number): [number, number] {
  const yp = (x - 2600000) / 1e6;
  const xp = (y - 1200000) / 1e6;
  const lon = 2.6779094 + 4.728982 * yp + 0.791484 * yp * xp + 0.1306 * yp * xp * xp - 0.0436 * yp ** 3;
  const lat = 16.9023892 + 3.238272 * xp - 0.270978 * yp * yp - 0.002528 * xp * xp - 0.0447 * yp * yp * xp - 0.014 * xp ** 3;
  return [(lon * 100) / 36, (lat * 100) / 36];
}

// ------------------------------------------------------------------ a Shapefile's .prj

/**
 * The EPSG code a .prj (well-known text) describes, or null. Its own code when it names one;
 * otherwise the projection's name as Esri and QGIS write it.
 */
export function epsgOfWkt(wkt: string): number | null {
  const w = wkt.replace(/\s+/g, ' ');
  // the last AUTHORITY or ID is the whole system's (the others are its datum's, units' …)
  const ids = [...w.matchAll(/(?:AUTHORITY|ID)\[\s*"EPSG"\s*,\s*"?(\d+)"?\s*\]/gi)];
  const projected = /^\s*(PROJCS|PROJCRS|PROJECTEDCRS)\[/i.test(w);
  if (ids.length) {
    const code = Number(ids[ids.length - 1][1]);
    if (toLonLatFor(code)) return code;
  }
  const name = (/^\s*\w+\[\s*"([^"]+)"/.exec(w)?.[1] ?? '').replace(/[\s/-]+/g, '_');
  if (!projected) return /^\s*(GEOGCS|GEOGCRS|GEODCRS)\[/i.test(w) ? 4326 : null;
  const utm = /UTM_?zone_?(\d{1,2})_?([NS])?/i.exec(name);
  if (utm) {
    const zone = Number(utm[1]);
    const south = (utm[2] ?? 'N').toUpperCase() === 'S';
    if (/ETRS|ETRF|GRS_?1980|EUREF/i.test(name) && !south && zone >= 28 && zone <= 38) return 25800 + zone;
    return (south ? 32700 : 32600) + zone;
  }
  if (/British_National_Grid|OSGB/i.test(name)) return 27700;
  if (/Amersfoort|RD_New/i.test(name)) return 28992;
  if (/Lambert_?93|RGF_?93/i.test(name)) return 2154;
  if (/LV95|CH1903\+/i.test(name)) return 2056;
  if (/LV03|CH1903/i.test(name)) return 21781;
  const gk = /(?:Gauss_?Kruger|GK)_?Zone_?(\d)/i.exec(name);
  if (gk && /DHDN/i.test(name)) return 31464 + Number(gk[1]);
  if (/Web_?Mercator|Pseudo_?Mercator|Popular_Visuali[sz]ation/i.test(name)) return 3857;
  if (/LAEA|Lambert_Azimuthal_Equal_Area/i.test(name) && /ETRS/i.test(name)) return 3035;
  return null;
}
