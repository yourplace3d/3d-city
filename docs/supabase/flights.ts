/**
 * Supabase Edge Function "flights": the relay the Flights layer asks for the planes near a place.
 *
 * adsb.fi shares the positions planes broadcast (ADS-B), picked up by volunteers' receivers, but
 * sends no CORS header, so a web page can't read it. This function asks it for one point and
 * passes the answer on as it is, with that header. Each answer is kept for 10 seconds, per place
 * rounded to about a kilometre, so many people looking at one airport make one request; adsb.fi
 * asks for at most one request a second, so requests wait their turn.
 *
 * Nothing about the visitor is kept: no IP address, no log of places beyond the 10-second cache.
 *
 * Deploy (public, no key needed, as the page has none):
 *   supabase functions deploy flights --no-verify-jwt
 * Then GET https://<project>.supabase.co/functions/v1/flights?lat=52.31&lon=4.76&dist=5
 */

const UPSTREAM = (lat: string, lon: string, dist: number) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${dist}`;
const KEEP_MS = 10_000;
/** adsb.fi's limit: one request a second */
const GAP_MS = 1100;
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS' };

const cache = new Map<string, { at: number; body: string }>();
let lastAsk = 0;
let queue: Promise<unknown> = Promise.resolve();

function answer(status: number, body: string, extra: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...CORS, 'content-type': 'application/json', ...extra } });
}

/** One request to adsb.fi at a time, at least a second apart. */
function ask(url: string): Promise<Response> {
  const turn = queue.then(async () => {
    const wait = lastAsk + GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAsk = Date.now();
    return fetch(url, { signal: AbortSignal.timeout(8000) });
  });
  queue = turn.catch(() => undefined);
  return turn;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'GET') return answer(405, '{"error":"GET only"}');
  const q = new URL(req.url).searchParams;
  const lat = Number(q.get('lat'));
  const lon = Number(q.get('lon'));
  const dist = Math.round(Number(q.get('dist') ?? 5));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || !(dist >= 1 && dist <= 30)) {
    return answer(400, '{"error":"lat, lon and dist (1-30 nautical miles) please"}');
  }
  const la = lat.toFixed(2);
  const lo = lon.toFixed(2);
  const key = `${la}|${lo}|${dist}`;
  const now = Date.now();
  const kept = cache.get(key);
  if (kept && now - kept.at < KEEP_MS) return answer(200, kept.body, { 'cache-control': 'public, max-age=5' });
  let res: Response;
  try {
    res = await ask(UPSTREAM(la, lo, dist));
  } catch {
    return answer(502, '{"error":"the feed did not answer"}');
  }
  if (res.status === 429) return answer(503, '{"error":"the feed is busy"}', { 'retry-after': '30' });
  if (!res.ok) return answer(502, `{"error":"the feed answered ${res.status}"}`);
  const body = await res.text();
  cache.set(key, { at: now, body });
  // forget old places
  for (const [k, v] of cache) if (now - v.at > 60_000) cache.delete(k);
  return answer(200, body, { 'cache-control': 'public, max-age=5' });
});
