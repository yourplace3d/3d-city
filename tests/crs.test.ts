import { describe, expect, it } from 'vitest';
import { epsgOfWkt, toLonLatFor, tmInverse } from '../src/geo/crs';

/** metres between two lon/lat points (small distances) */
const off = (a: [number, number], b: [number, number]) =>
  Math.hypot((a[0] - b[0]) * 111320 * Math.cos((b[1] * Math.PI) / 180), (a[1] - b[1]) * 110574);

// longitude/latitude → grid, worked out with PROJ (pyproj 3) for these places
const REFERENCE: Array<[number, number, number, number, number]> = [
  [27700, 51.50073, -0.12463, 530267.73, 179644.0],
  [27700, 53.4808, -2.2426, 383997.43, 398258.32],
  [27700, 55.9533, -3.1883, 325897.22, 674001.2],
  [28992, 52.3731, 4.8922, 121290.51, 487362.28],
  [28992, 51.9225, 4.4792, 92539.0, 437503.36],
  [2154, 48.8566, 2.3522, 652469.02, 6862035.26],
  [2154, 43.2965, 5.3698, 892390.22, 6247035.26],
  [31467, 53.5511, 9.9937, 3565931.09, 5935973.68],
  [31467, 48.7758, 9.1829, 3513518.77, 5404271.04],
  [31468, 48.137, 11.575, 4468476.03, 5333306.0],
  [31469, 52.52, 13.405, 5391870.95, 5821955.4],
  [2056, 46.948, 7.4474, 2600667.48, 1199657.32],
  [2056, 47.3769, 8.5417, 2683303.89, 1247925.63],
];

describe('national grids', () => {
  it.each(REFERENCE)('EPSG:%i lands within 3 m of PROJ (%f, %f)', (code, lat, lon, x, y) => {
    const f = toLonLatFor(code)!;
    expect(f).toBeTruthy();
    expect(off(f(x, y), [lon, lat])).toBeLessThan(3);
  });

  it('transverse Mercator matches the Ordnance Survey worked example (Airy, no datum shift)', () => {
    // OS "A guide to coordinate systems in Great Britain": E 651409.903, N 313177.270
    const [lon, lat] = tmInverse(651409.903, 313177.27, {
      ell: { a: 6377563.396, f: 1 - 6356256.909 / 6377563.396 },
      k0: 0.9996012717,
      lon0: -2,
      lat0: 49,
      x0: 400000,
      y0: -100000,
    });
    expect(lat).toBeCloseTo(52 + 39 / 60 + 27.2531 / 3600, 6);
    expect(lon).toBeCloseTo(1 + 43 / 60 + 4.5177 / 3600, 6);
  });
});

describe('a Shapefile’s .prj', () => {
  it('reads the code a .prj names', () => {
    expect(epsgOfWkt('PROJCS["ETRS89 / UTM zone 32N",GEOGCS["ETRS89",DATUM["European_Terrestrial_Reference_System_1989",SPHEROID["GRS 1980",6378137,298.257222101,AUTHORITY["EPSG","7019"]],AUTHORITY["EPSG","6258"]],AUTHORITY["EPSG","4258"]],PROJECTION["Transverse_Mercator"],UNIT["metre",1,AUTHORITY["EPSG","9001"]],AUTHORITY["EPSG","25832"]]')).toBe(25832);
  });
  it('knows the names Esri writes', () => {
    expect(epsgOfWkt('PROJCS["ETRS_1989_UTM_Zone_33N",GEOGCS["GCS_ETRS_1989",DATUM["D_ETRS_1989",SPHEROID["GRS_1980",6378137.0,298.257222101]]],PROJECTION["Transverse_Mercator"]]')).toBe(25833);
    expect(epsgOfWkt('PROJCS["British_National_Grid",GEOGCS["GCS_OSGB_1936",DATUM["D_OSGB_1936",SPHEROID["Airy_1830",6377563.396,299.3249646]]],PROJECTION["Transverse_Mercator"]]')).toBe(27700);
    expect(epsgOfWkt('PROJCS["RD_New",GEOGCS["GCS_Amersfoort",DATUM["D_Amersfoort"]],PROJECTION["Double_Stereographic"]]')).toBe(28992);
    expect(epsgOfWkt('PROJCS["RGF_1993_Lambert_93",GEOGCS["GCS_RGF_1993"]]')).toBe(2154);
    expect(epsgOfWkt('PROJCS["DHDN_3_Degree_Gauss_Kruger_Zone_3",GEOGCS["GCS_Deutsches_Hauptdreiecksnetz"]]')).toBe(31467);
    expect(epsgOfWkt('PROJCS["WGS_1984_Web_Mercator_Auxiliary_Sphere",GEOGCS["GCS_WGS_1984"]]')).toBe(3857);
    expect(epsgOfWkt('PROJCS["WGS_1984_UTM_Zone_18N",GEOGCS["GCS_WGS_1984"]]')).toBe(32618);
    expect(epsgOfWkt('GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]]]')).toBe(4326);
  });
  it('says null for one it doesn’t know', () => {
    expect(epsgOfWkt('PROJCS["NAD_1983_StatePlane_California_III_FIPS_0403_Feet",GEOGCS["GCS_North_American_1983"]]')).toBeNull();
    expect(epsgOfWkt('')).toBeNull();
  });
});
