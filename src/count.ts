/**
 * How much Your Place · Data is used, counted anonymously: the app opened, and which data layers are shown
 * on a place (once a page load for each layer). Each adds 1 to a number for the day in a small database
 * (`docs/supabase/counts.sql`, the same one as Your Place's).
 *
 * What is sent is the app's name, the event and, for a layer, its name (steep, traffic, transit, homes,
 * income, people, noise, air or flights). Nothing about the visitor: no ID, no cookie, nothing kept in the browser, not the place, not a
 * file they loaded, not the page's address. Like any request it reaches the server from the visitor's
 * internet address, which the count does not keep. The about page says so.
 *
 * Counted only once someone has touched, clicked, scrolled or typed on the page: link checkers and search
 * engines that run the page touch nothing. Not counted: a browser driven by a program (the tests, the
 * preview and video renderers), the dev server, a page from this computer.
 *
 * Fire and forget: nothing waits for a count and nothing depends on it. When the server is slow, down or
 * blocked, the request fails quietly and the app works exactly as before.
 */

// the counter; VITE_COUNT_URL points a local test build at a test server instead
const ENDPOINT = import.meta.env.VITE_COUNT_URL || 'https://qutcoxmxujtnicbmdqqv.supabase.co/rest/v1/rpc/count_app';
// the counts' own Supabase project (yourplace-counts, Frankfurt; not 3DA's) and its publishable key:
// meant to be public, all it allows is adding 1 to a count
const KEY = 'sb_publishable_wfwkSsXoSuKZOV6McwVxsg_2lmt67vn';
const APP = 'data';
/** The most counts one page load sends, should anything ever call this in a loop. */
const MOST = 100;

export type CountEvent = 'open' | 'layer';

/** Not counted: a program driving the browser, the dev server, a page from this computer. */
function quiet(): boolean {
  if (import.meta.env.VITE_COUNT_URL) return false;
  return import.meta.env.DEV || navigator.webdriver || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) || location.protocol === 'file:';
}

const TOUCH = ['pointerdown', 'keydown', 'touchstart', 'wheel'] as const;
let touched: Promise<void> | undefined;

/** Resolves when a person first touches, clicks, scrolls or types on the page. */
function firstTouch(): Promise<void> {
  touched ??= new Promise<void>((done) => {
    const on = (e: Event): void => {
      if (!e.isTrusted) return;
      for (const k of TOUCH) removeEventListener(k, on, true);
      done();
    };
    for (const k of TOUCH) addEventListener(k, on, { capture: true, passive: true });
  });
  return touched;
}

let sent = 0;

function send(event: CountEvent, detail: string): void {
  try {
    if (++sent > MOST) return;
    const init: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: KEY, Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ app: APP, event, detail }),
      // no cookies, and not the page's address
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      // after the map data, never before it
      priority: 'low',
    };
    // given up after 8 s; the answer (empty) is read, or the browser lists the request as cut off
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 8000);
    const done = (): void => clearTimeout(timer);
    fetch(ENDPOINT, { ...init, signal: stop.signal })
      .then((res) => res.arrayBuffer())
      .then(done, done);
  } catch {
    /* not counted */
  }
}

/** Count an event: sent once the page has been touched, without waiting and without ever failing. */
export function count(event: CountEvent, detail = ''): void {
  try {
    if (quiet()) return;
    void firstTouch().then(() => send(event, detail));
  } catch {
    /* not counted */
  }
}
