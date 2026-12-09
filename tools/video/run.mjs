// A made-up run for the videos, laid along the model's own streets in San Francisco and loaded as a GPX
// file the way a person would load theirs (tools/video/data.mjs and tools/video/changes.mjs).

/** The run: from the bay up Hyde Street, down Lombard's bends, and up Telegraph Hill (lat, lon). */
export const RUN_WAYPOINTS = [
  [37.80645, -122.42075],
  [37.8044, -122.4202],
  [37.80205, -122.4187],
  [37.80125, -122.4105],
  [37.80237, -122.40583],
];
export const RUN_PACE_S_PER_KM = 315;

/** The shortest way along the streets through the waypoints (metres E, N), as points. */
function along(streets, waypoints) {
  const index = new Map();
  const xy = [];
  const adj = [];
  const node = ([e, n]) => {
    const k = `${Math.round(e * 2)},${Math.round(n * 2)}`;
    let i = index.get(k);
    if (i == null) {
      i = xy.length;
      index.set(k, i);
      xy.push([e, n]);
      adj.push([]);
    }
    return i;
  };
  const link = (a, b) => {
    if (a === b) return;
    const d = Math.hypot(xy[a][0] - xy[b][0], xy[a][1] - xy[b][1]);
    adj[a].push([b, d]);
    adj[b].push([a, d]);
  };
  // the tiles' streets don't share points where they cross: cut every piece where another crosses it
  // or ends within a few metres of it
  const segs = [];
  for (const s of streets) {
    if (s.kind === 'motorway') continue;
    for (let k = 1; k < s.pts.length; k++) segs.push({ a: s.pts[k - 1], b: s.pts[k], cuts: [] });
  }
  const CELL = 25;
  const cells = new Map();
  segs.forEach((g, i) => {
    const [e0, e1] = [Math.min(g.a[0], g.b[0]) - 3, Math.max(g.a[0], g.b[0]) + 3];
    const [n0, n1] = [Math.min(g.a[1], g.b[1]) - 3, Math.max(g.a[1], g.b[1]) + 3];
    for (let x = Math.floor(e0 / CELL); x <= Math.floor(e1 / CELL); x++)
      for (let y = Math.floor(n0 / CELL); y <= Math.floor(n1 / CELL); y++) {
        const k = `${x},${y}`;
        if (!cells.has(k)) cells.set(k, []);
        cells.get(k).push(i);
      }
  });
  const project = (p, g) => {
    const dx = g.b[0] - g.a[0];
    const dy = g.b[1] - g.a[1];
    const l2 = dx * dx + dy * dy || 1;
    const t = ((p[0] - g.a[0]) * dx + (p[1] - g.a[1]) * dy) / l2;
    const q = [g.a[0] + t * dx, g.a[1] + t * dy];
    return { t, q, d: Math.hypot(p[0] - q[0], p[1] - q[1]) };
  };
  const seen = new Set();
  for (const list of cells.values()) {
    for (let x = 0; x < list.length; x++)
      for (let y = x + 1; y < list.length; y++) {
        const i = list[x];
        const j = list[y];
        const key = i < j ? i * 1e6 + j : j * 1e6 + i;
        if (seen.has(key)) continue;
        seen.add(key);
        const g = segs[i];
        const h = segs[j];
        // crossing
        const rx = g.b[0] - g.a[0];
        const ry = g.b[1] - g.a[1];
        const sx = h.b[0] - h.a[0];
        const sy = h.b[1] - h.a[1];
        const den = rx * sy - ry * sx;
        if (Math.abs(den) > 1e-9) {
          const qx = h.a[0] - g.a[0];
          const qy = h.a[1] - g.a[1];
          const t = (qx * sy - qy * sx) / den;
          const u = (qx * ry - qy * rx) / den;
          if (t > 0 && t < 1 && u > 0 && u < 1) {
            const p = [g.a[0] + t * rx, g.a[1] + t * ry];
            g.cuts.push([t, p]);
            h.cuts.push([u, p]);
          }
        }
        // an end close to the other piece
        for (const [from, to] of [[g, h], [h, g]])
          for (const p of [from.a, from.b]) {
            const m = project(p, to);
            if (m.d < 3 && m.t > 0 && m.t < 1) {
              to.cuts.push([m.t, m.q]);
              link(node(p), node(m.q));
            }
          }
      }
  }
  for (const g of segs) {
    const pts = [[0, g.a], ...g.cuts.sort((p, q) => p[0] - q[0]), [1, g.b]];
    for (let k = 1; k < pts.length; k++) link(node(pts[k - 1][1]), node(pts[k][1]));
  }
  // and ends that nearly meet (streets cut at tile edges)
  const near = new Map();
  xy.forEach(([e, n], i) => {
    const k = `${Math.floor(e / 3)},${Math.floor(n / 3)}`;
    if (!near.has(k)) near.set(k, []);
    near.get(k).push(i);
  });
  const count = xy.length;
  for (let i = 0; i < count; i++) {
    const [e, n] = xy[i];
    const ce = Math.floor(e / 3);
    const cn = Math.floor(n / 3);
    for (let de = -1; de <= 1; de++)
      for (let dn = -1; dn <= 1; dn++)
        for (const j of near.get(`${ce + de},${cn + dn}`) ?? []) {
          if (j > i && Math.hypot(xy[j][0] - e, xy[j][1] - n) < 2.5 && !adj[i].some(([b]) => b === j)) link(i, j);
        }
  }
  const nearest = ([e, n]) => {
    let best = -1;
    let bd = Infinity;
    xy.forEach(([x, y], i) => {
      const d = Math.hypot(x - e, y - n);
      if (d < bd && adj[i].length) {
        bd = d;
        best = i;
      }
    });
    return best;
  };
  const shortest = (from, to) => {
    const dist = new Float64Array(xy.length).fill(Infinity);
    const prev = new Int32Array(xy.length).fill(-1);
    const heap = [[0, from]];
    dist[from] = 0;
    while (heap.length) {
      // a small binary heap
      const [d, i] = heap[0];
      const last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        for (let k = 0; ; ) {
          const l = 2 * k + 1;
          const r = l + 1;
          let m = k;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === k) break;
          [heap[k], heap[m]] = [heap[m], heap[k]];
          k = m;
        }
      }
      if (d > dist[i]) continue;
      if (i === to) break;
      for (const [j, w] of adj[i]) {
        if (d + w < dist[j]) {
          dist[j] = d + w;
          prev[j] = i;
          heap.push([d + w, j]);
          for (let k = heap.length - 1; k > 0; ) {
            const p = (k - 1) >> 1;
            if (heap[p][0] <= heap[k][0]) break;
            [heap[p], heap[k]] = [heap[k], heap[p]];
            k = p;
          }
        }
      }
    }
    if (!Number.isFinite(dist[to])) throw new Error('no way along the streets between two waypoints');
    const path = [];
    for (let i = to; i !== -1; i = prev[i]) path.push(xy[i]);
    return path.reverse();
  };
  const ids = waypoints.map(nearest);
  const path = [];
  for (let k = 1; k < ids.length; k++) path.push(...shortest(ids[k - 1], ids[k]).slice(k > 1 ? 1 : 0));
  return path;
}

/** A GPX of the run: a point every ~10 m at an even pace. */
function gpx(path, center) {
  const phi = (center.lat * Math.PI) / 180;
  const mLat = 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi);
  const mLon = 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi);
  const pts = [];
  let t = Date.UTC(2026, 9, 4, 14, 0, 0);
  for (let k = 0; k < path.length; k++) {
    const [e0, n0] = path[k];
    const next = path[k + 1];
    const len = next ? Math.hypot(next[0] - e0, next[1] - n0) : 0;
    const steps = Math.max(1, Math.round(len / 10));
    for (let s = 0; s < (next ? steps : 1); s++) {
      const e = next ? e0 + ((next[0] - e0) * s) / steps : e0;
      const n = next ? n0 + ((next[1] - n0) * s) / steps : n0;
      pts.push(`<trkpt lat="${(center.lat + n / mLat).toFixed(7)}" lon="${(center.lon + e / mLon).toFixed(7)}"><time>${new Date(t).toISOString()}</time></trkpt>`);
      t += (((next ? len / steps : 0) / 1000) * RUN_PACE_S_PER_KM) * 1000;
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Your Place video" xmlns="http://www.topografix.com/GPX/1/1">
<trk><name>Two hills</name><trkseg>
${pts.join('\n')}
</trkseg></trk></gpx>
`;
}

export async function loadRun(page) {
  const { streets, center } = await page.evaluate(() => ({ streets: window.__yourPlace.streets(), center: window.__yourPlace.state().center }));
  const phi = (center.lat * Math.PI) / 180;
  const mLat = 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi);
  const mLon = 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi);
  const waypoints = RUN_WAYPOINTS.map(([lat, lon]) => [(lon - center.lon) * mLon, (lat - center.lat) * mLat]);
  const path = along(streets, waypoints);
  let km = 0;
  for (let k = 1; k < path.length; k++) km += Math.hypot(path[k][0] - path[k - 1][0], path[k][1] - path[k - 1][1]) / 1000;
  console.log(`  the run: ${path.length} points, ${km.toFixed(2)} km along ${streets.length} streets`);
  await page.setInputFiles('#route-file', { name: 'two-hills.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from(gpx(path, center)) });
}
