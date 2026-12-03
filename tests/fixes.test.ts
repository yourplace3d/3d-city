import { describe, expect, it } from 'vitest';
import { decodeFixes, encodeFixes, fixesForSquare, fixInSquare, makeFix, MAX_FIXES, sameFixes, type Fix } from '../src/fixes';
import { decodeState, DEFAULT_STATE, encodeState } from '../src/state';

const HOME = { lat: 48.7765, lon: 9.1772 };

describe('corrected buildings', () => {
  it('keeps a spot, a height and a roof, at the precision the link has', () => {
    const f = makeFix({ lat: 48.77651234567, lon: 9.17724999 }, { height: 12.34, roof: 'gabled' });
    expect(f).toEqual({ lat: 48.776512, lon: 9.17725, height: 12.3, roof: 'gabled' });
    expect(makeFix(HOME, { height: 0.2 }).height).toBe(2);
    expect(makeFix(HOME, { height: 5000 }).height).toBe(1000);
    expect(makeFix(HOME, {})).toEqual(HOME);
  });

  it('writes them into a link and reads them back', () => {
    const fixes: Fix[] = [makeFix(HOME, { height: 12.5, roof: 'gabled' }), makeFix({ lat: -33.85, lon: 151.21 }, { roof: 'hipped' }), makeFix({ lat: 48.777, lon: 9.178 }, { height: 30 })];
    const text = encodeFixes(fixes);
    expect(text).toBe('48.776500,9.177200,12.5,g_-33.850000,151.210000,,h_48.777000,9.178000,30,');
    expect(decodeFixes(text)).toEqual(fixes);
    // every roof has its letter
    for (const roof of ['flat', 'gabled', 'gabled-across', 'hipped', 'pyramidal'] as const) expect(decodeFixes(encodeFixes([makeFix(HOME, { roof })]))[0].roof).toBe(roof);
    expect(sameFixes(fixes, decodeFixes(text))).toBe(true);
    expect(sameFixes(fixes, fixes.slice(1))).toBe(false);
  });

  it('ignores what it cannot read, and anything that changes nothing', () => {
    expect(decodeFixes(null)).toEqual([]);
    expect(decodeFixes('')).toEqual([]);
    expect(decodeFixes('abc_48.7765,9.1772,,_91,9,12,g_48.7765,9.1772,-3,q_48.7765,999,12,g')).toEqual([]);
    expect(decodeFixes('48.7765,9.1772,12,zz')).toEqual([{ ...HOME, height: 12 }]);
    const many = Array.from({ length: MAX_FIXES + 5 }, (_, k) => makeFix({ lat: 48 + k / 1000, lon: 9 }, { height: 10 }));
    expect(decodeFixes(encodeFixes(many))).toHaveLength(MAX_FIXES);
    // the newest are the ones kept
    expect(decodeFixes(encodeFixes(many))[MAX_FIXES - 1]).toEqual(many[many.length - 1]);
  });

  it('travels in the share link with the rest of the view', () => {
    const fixes = [makeFix(HOME, { height: 12.5, roof: 'gabled-across' })];
    const hash = encodeState({ ...DEFAULT_STATE, center: HOME, fixes });
    expect(hash).toContain('fx=48.776500,9.177200,12.5,x');
    expect(decodeState(hash).fixes).toEqual(fixes);
    expect(encodeState({ ...DEFAULT_STATE, center: HOME })).not.toContain('fx=');
    expect(decodeState(encodeState({ ...DEFAULT_STATE, center: HOME })).fixes).toEqual([]);
  });

  it('gathers a square’s fixes: this device’s first, the link’s last, none from outside', () => {
    const inside = makeFix({ lat: 48.777, lon: 9.178 }, { height: 20 });
    const outside = makeFix({ lat: 48.9, lon: 9.178 }, { height: 20 });
    expect(fixInSquare(inside, HOME, 2000)).toBe(true);
    expect(fixInSquare(outside, HOME, 2000)).toBe(false);
    // 80 m north-east: outside a 100 m square
    expect(fixInSquare(inside, HOME, 100)).toBe(false);
    const mine = makeFix(HOME, { roof: 'hipped' });
    const sameSpot = makeFix(HOME, { height: 9 });
    expect(fixesForSquare(HOME, 2000, [inside, outside], [mine, outside])).toEqual([mine, inside]);
    // the link's word on a spot replaces this device's
    expect(fixesForSquare(HOME, 2000, [sameSpot], [mine])).toEqual([sameSpot]);
  });
});
