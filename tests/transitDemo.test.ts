import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dayRuns, makeRuns, runsPerHour } from '../src/data/match/transit';
import { cutGtfs, weekday } from '../src/data/sources/gtfs';
import { inDemoArea, touchesDemoArea, TRANSIT_DEMO } from '../src/data/sources/transitDemo';

const { center, size, half } = TRANSIT_DEMO;
/** `e`, `n` metres east and north of the example's centre */
const at = (e: number, n: number) => ({ lat: center.lat + n / 110_574, lon: center.lon + e / (111_320 * Math.cos((center.lat * Math.PI) / 180)) });

describe('the timetable example we host', () => {
  it('knows which squares its file covers whole', () => {
    expect(inDemoArea(center, size)).toBe(true);
    expect(inDemoArea(center, 4000)).toBe(true);
    expect(inDemoArea(center, half * 2 - 10)).toBe(true);
    expect(inDemoArea(center, half * 2 + 10)).toBe(false);
    // a 2 km square reaches 1 km from its centre: it fits up to 2.5 km out, on each side
    expect(inDemoArea(at(2490, 0), 2000)).toBe(true);
    expect(inDemoArea(at(2510, 0), 2000)).toBe(false);
    expect(inDemoArea(at(-2490, -2490), 2000)).toBe(true);
    expect(inDemoArea(at(0, -2510), 2000)).toBe(false);
    expect(inDemoArea(at(0, 2510), 2000)).toBe(false);
    // somewhere else altogether
    expect(inDemoArea({ lat: 53.5511, lon: 9.9937 }, 2000)).toBe(false);
  });

  it('knows which squares have none of its area', () => {
    expect(touchesDemoArea(center, size)).toBe(true);
    // a 2 km square reaches 1 km from its centre: it has some of the area up to 4.5 km out
    expect(touchesDemoArea(at(2700, 2700), 2000)).toBe(true);
    expect(touchesDemoArea(at(4490, 0), 2000)).toBe(true);
    expect(touchesDemoArea(at(4510, 0), 2000)).toBe(false);
    expect(touchesDemoArea(at(0, -4510), 2000)).toBe(false);
    expect(touchesDemoArea(at(-4490, 4490), 2000)).toBe(true);
    // Spandau, where a few regional trains of the file make their last stop before the area
    expect(touchesDemoArea({ lat: 52.5361, lon: 13.2003 }, 4000)).toBe(false);
  });

  it('is a timetable the app reads, with every kind of line a big city has on all of its days', async () => {
    const file = new Blob([readFileSync(`public/${TRANSIT_DEMO.file}`) as Uint8Array<ArrayBuffer>]);
    // small enough for one tap on a phone
    expect(file.size).toBeLessThan(6_000_000);
    const cut = await cutGtfs(file, { center, sizeM: size });
    const runs = makeRuns(cut, size);
    expect(cut.timeZone).toBe('Europe/Berlin');
    expect(cut.hasShapes).toBe(true);
    // some weeks of days (it is cut to those for which the operators' and the lines' trips are all there)
    expect(cut.lastDay - cut.firstDay).toBeGreaterThan(40);
    // named after the month of its first day, so a remade file cannot keep the name browsers hold the old one under
    expect(TRANSIT_DEMO.file).toContain(`-${new Date(cut.firstDay * 86_400_000).toISOString().slice(0, 7)}.zip`);
    // the first Tuesday, one in the middle and the last: none of them a city with a network missing
    const tuesday = (from: number, step: 1 | -1) => {
      let d = from;
      while (weekday(d) !== 1) d += step;
      return d;
    };
    const tuesdays = [tuesday(cut.firstDay, 1), tuesday(Math.round((cut.firstDay + cut.lastDay) / 2), 1), tuesday(cut.lastDay, -1)];
    const byMode = tuesdays.map((d) => {
      const day = dayRuns(runs, d);
      const n: Record<string, number> = {};
      for (const l of day.lines) n[l.mode] = (n[l.mode] ?? 0) + l.runs;
      return n;
    });
    for (const mode of ['rail', 'suburban', 'subway', 'tram', 'bus']) {
      const counts = byMode.map((n) => n[mode] ?? 0);
      expect(Math.min(...counts), `${mode}: ${counts.join(', ')} trips on the three Tuesdays`).toBeGreaterThan(0.8 * Math.max(...counts));
    }
    // the first day has its night: the trips of the evening before that run on past midnight (a timetable counts
    // 1:10 at night as 25:10 of the day before, and the file starts with this day)
    const night = (d: number) => runsPerHour(dayRuns(runs, d)).slice(1, 4).reduce((a, b) => a + b, 0);
    expect(night(cut.firstDay), 'trips from 1 to 4 at night on the first day').toBeGreaterThan(0.8 * night(cut.firstDay + 7));
    const middle = dayRuns(runs, tuesdays[1]);
    expect(middle.run.length).toBeGreaterThan(4000);
    const lines = new Set(middle.lines.map((l) => `${l.mode}:${l.name}`));
    for (const line of ['rail:RE1', 'suburban:S5', 'subway:U2', 'subway:U8', 'tram:M4', 'bus:100']) expect(lines.has(line), line).toBe(true);
    // and no line gone on a day of the first week or the last, anywhere in the area: the app shows those two
    // weeks for every day before and after the file's. (An operator's total hides a line: the U3 had no trips
    // in the first four weeks of VBB's file, and a file cut from those days passed every check above.)
    const all = makeRuns(await cutGtfs(file, { center, sizeM: half * 2 }), half * 2);
    const perLine = (d: number) => new Map(dayRuns(all, d).lines.map((l) => [`${l.mode}:${l.name}`, l.runs]));
    const mid = Math.round((cut.firstDay + cut.lastDay) / 2);
    for (let i = 0; i < 7; i++) {
      for (const d of [cut.firstDay + i, cut.lastDay - i]) {
        // against the same weekday in the middle of the file
        const usual = perLine(d + Math.round((mid - d) / 7) * 7);
        const day = perLine(d);
        const thin = [...usual].filter(([line, n]) => n >= 40 && (day.get(line) ?? 0) < n / 2).map(([line]) => line);
        expect(thin, `lines with under half of their trips on ${new Date(d * 86_400_000).toISOString().slice(0, 10)}`).toEqual([]);
      }
    }
  }, 120_000);
});
