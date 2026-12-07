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
    count('layer', 'transit');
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
    expect(JSON.parse(init.body as string)).toEqual({ app: 'data', event: 'open', detail: '' });
    expect(JSON.parse((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toEqual({ app: 'data', event: 'layer', detail: 'transit' });
    // no cookies, not the page's address
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
    // the listeners are gone after the first touch
    expect([...listeners.values()].every((s) => s.size === 0)).toBe(true);
    // later counts go out at once
    count('layer', 'steep');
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
    expect(() => mod.count('layer', 'steep')).not.toThrow();
    touch();
    await settle();

    vi.stubGlobal('fetch', undefined);
    mod = await load({ url: 'https://counter.test/rpc/count_app' });
    expect(() => mod.count('layer', 'homes')).not.toThrow();
    touch();
    await settle();
    await settle();
  });

  it('stops after 100 counts in one page load', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    vi.stubGlobal('fetch', fetch);
    const { count } = await load({ url: 'https://counter.test/rpc/count_app' });
    for (let i = 0; i < 150; i++) count('layer', 'steep');
    touch();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(100);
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
