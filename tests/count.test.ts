import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The page's listeners, called by hand: an Event made in a test is never "trusted".
let listeners: Map<string, Set<(e: Event) => void>>;
const touch = (kind = 'pointerdown', isTrusted = true): void => {
  for (const on of [...(listeners.get(kind) ?? [])]) on({ isTrusted } as Event);
};
const settle = () => new Promise((r) => setTimeout(r, 0));

async function load(env: { url?: string; host?: string } = {}) {
  vi.resetModules();
  if (env.url !== undefined) vi.stubEnv('VITE_COUNT_URL', env.url);
  vi.stubGlobal('location', { hostname: env.host ?? 'yourplace3d.github.io', protocol: 'https:' });
  return import('../src/count');
}

beforeEach(() => {
  listeners = new Map();
  vi.stubGlobal('addEventListener', (k: string, on: (e: Event) => void) => {
    if (!listeners.has(k)) listeners.set(k, new Set());
    listeners.get(k)!.add(on);
  });
  vi.stubGlobal('removeEventListener', (k: string, on: (e: Event) => void) => listeners.get(k)?.delete(on));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('count', () => {
  it('sends nothing until the page is touched, then one small anonymous request', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    vi.stubGlobal('fetch', fetch);
    const { count } = await load({ url: 'https://counter.test/rpc/count_app' });
    count('open');
    count('poster', 'map');
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    touch('keydown', false); // made by a script, not a person
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    touch('wheel');
    await settle();
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://counter.test/rpc/count_app');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ app: 'yourplace', event: 'open', detail: '' });
    expect(JSON.parse((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toEqual({ app: 'yourplace', event: 'poster', detail: 'map' });
    // no cookies, not the page's address
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
    // the listeners are gone after the first touch
    expect([...listeners.values()].every((s) => s.size === 0)).toBe(true);
    // later counts go out at once
    count('model');
    await settle();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  // (Vitest fails the run on an unhandled rejection, so a failed request that escaped would show)
  it('never fails: a server that is down, a fetch that throws, no fetch at all', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
    let mod = await load({ url: 'https://counter.test/rpc/count_app' });
    expect(() => mod.count('open')).not.toThrow();
    touch();
    await settle();

    vi.stubGlobal('fetch', vi.fn(() => {
      throw new Error('blocked');
    }));
    mod = await load({ url: 'https://counter.test/rpc/count_app' });
    expect(() => mod.count('model')).not.toThrow();
    touch();
    await settle();

    vi.stubGlobal('fetch', undefined);
    mod = await load({ url: 'https://counter.test/rpc/count_app' });
    expect(() => mod.count('print', 'stl')).not.toThrow();
    touch();
    await settle();
    await settle();
  });

  it('stops after 100 counts in one page load', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    vi.stubGlobal('fetch', fetch);
    const { count } = await load({ url: 'https://counter.test/rpc/count_app' });
    for (let i = 0; i < 150; i++) count('model');
    touch();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(100);
  });

  it("tells a model of 4 km or more apart, and nothing else about it", async () => {
    const { modelDetail } = await load();
    expect(modelDetail(300)).toBe('');
    expect(modelDetail(3900)).toBe('');
    expect(modelDetail(4000)).toBe('4km');
    expect(modelDetail(20000)).toBe('4km');
  });

  it('counts nothing from the dev server or this computer', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    vi.stubGlobal('fetch', fetch);
    const { count } = await load({ host: 'localhost' });
    touch();
    count('open');
    await settle();
    expect(fetch).not.toHaveBeenCalled();
  });
});
