import { describe, expect, it } from 'vitest';
import { Mesh, type MeshStandardMaterial } from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLB_COLOURS, GLB_CREDIT, glbPieces, linearColour, toGlb } from '../src/export/glb';
import { PAINT } from '../src/export/paint';
import type { PrintRoad } from '../src/export/roads';
import { buildPrint, groundLevels, Triangles } from '../src/export/stl';
import type { HeightGrid } from '../src/geo/terrain';

function grid(n: number, sizeM: number, f: (x: number, y: number) => number): HeightGrid {
  const elev = new Float32Array(n * n);
  const step = sizeM / (n - 1);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) elev[j * n + i] = f(-sizeM / 2 + i * step, -sizeM / 2 + j * step);
  let min = Infinity;
  let max = -Infinity;
  for (const v of elev) {
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return { n, sizeM, elev, min, max, zoom: 15 };
}

interface Gltf {
  asset: { version: string; generator: string; copyright: string };
  scene: number;
  scenes: Array<{ name: string; nodes?: number[]; extras: { description: string } }>;
  nodes?: Array<{ name: string; mesh: number }>;
  meshes?: Array<{ primitives: Array<{ attributes: { POSITION: number; NORMAL: number }; indices: number; material: number; mode: number }> }>;
  materials?: Array<{ name: string; pbrMetallicRoughness: { baseColorFactor: number[]; metallicFactor: number; roughnessFactor: number } }>;
  accessors?: Array<{ bufferView: number; componentType: number; count: number; type: string; min?: number[]; max?: number[] }>;
  bufferViews?: Array<{ buffer: number; byteOffset: number; byteLength: number; target: number }>;
  buffers?: Array<{ byteLength: number }>;
}

/** The file taken apart as its format says: header, JSON chunk, binary chunk. */
function parse(file: Uint8Array): { gltf: Gltf; bin: Uint8Array } {
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  expect(dv.getUint32(0, true)).toBe(0x46546c67); // "glTF"
  expect(dv.getUint32(4, true)).toBe(2);
  expect(dv.getUint32(8, true)).toBe(file.byteLength);
  const jsonLength = dv.getUint32(12, true);
  expect(dv.getUint32(16, true)).toBe(0x4e4f534a); // "JSON"
  expect(jsonLength % 4).toBe(0);
  const gltf = JSON.parse(new TextDecoder().decode(file.subarray(20, 20 + jsonLength))) as Gltf;
  if (20 + jsonLength === file.byteLength) return { gltf, bin: new Uint8Array(0) };
  const binLength = dv.getUint32(20 + jsonLength, true);
  expect(dv.getUint32(24 + jsonLength, true)).toBe(0x004e4942); // "BIN"
  expect(binLength % 4).toBe(0);
  expect(28 + jsonLength + binLength).toBe(file.byteLength);
  return { gltf, bin: file.slice(28 + jsonLength) };
}

const floats = (gltf: Gltf, bin: Uint8Array, accessor: number): Float32Array => {
  const a = gltf.accessors![accessor];
  const v = gltf.bufferViews![a.bufferView];
  expect(a.componentType).toBe(5126);
  expect(a.type).toBe('VEC3');
  expect(v.byteOffset % 4).toBe(0);
  expect(v.byteLength).toBe(a.count * 12);
  return new Float32Array(bin.buffer, v.byteOffset, a.count * 3);
};
const indices = (gltf: Gltf, bin: Uint8Array, accessor: number): Uint32Array => {
  const a = gltf.accessors![accessor];
  const v = gltf.bufferViews![a.bufferView];
  expect(a.componentType).toBe(5125);
  expect(a.type).toBe('SCALAR');
  expect(v.byteLength).toBe(a.count * 4);
  return new Uint32Array(bin.buffer, v.byteOffset, a.count);
};

// 400 m at 100 mm: a hill 30 m high on a slope, a lake, a park, two roads and three houses
const hill = grid(33, 400, (x, y) => 100 + 0.02 * x + 30 * Math.exp(-(x * x + y * y) / (2 * 90 * 90)));
const opts = { sideMm: 100, baseMm: 3, exaggeration: 1 };
const square = (cx: number, cy: number, r: number) => ({
  outer: [[cx - r, cy - r], [cx + r, cy - r], [cx + r, cy + r], [cx - r, cy + r]] as Array<[number, number]>,
  holes: [],
});
const buildings = [square(60, 60, 10), square(-60, 80, 12), square(10, 5, 8)].map((poly) => ({ poly, top: 60 }));
const roads: PrintRoad[] = [{ pts: [[-250, -10], [250, -10]], widthM: 12, bridge: false }];
const mask = (inside: (x: number, y: number) => boolean) => {
  const m = new Uint8Array(hill.n * hill.n);
  const step = hill.sizeM / (hill.n - 1);
  for (let j = 0; j < hill.n; j++) for (let i = 0; i < hill.n; i++) m[j * hill.n + i] = inside(-200 + i * step, -200 + j * step) ? 1 : 0;
  return m;
};
const water = mask((x, y) => x < -100 && y < -100);
const green = mask((x, y) => x > 60 && y > 100);
const full = () => buildPrint(hill, buildings, { ...opts, water, green, paintRoads: true, levelsMm: groundLevels(hill, 100, 1, 3) }, roads);

describe('the model as a GLB file', () => {
  it('is a valid binary glTF: header, JSON and data that add up', () => {
    const t = full();
    const { gltf, bin } = parse(toGlb(t, 'Hill · 400 m', 'a test'));
    expect(gltf.asset).toEqual({ version: '2.0', generator: 'Your Place', copyright: GLB_CREDIT });
    expect(GLB_CREDIT).toContain('OpenStreetMap');
    expect(gltf.scenes[0]).toEqual({ name: 'Hill · 400 m', nodes: [0], extras: { description: 'a test' } });
    expect(gltf.buffers).toEqual([{ byteLength: bin.byteLength }]);
    // the views fill the data from end to end, in order
    let at = 0;
    for (const v of gltf.bufferViews!) {
      expect(v.byteOffset).toBe(at);
      at += v.byteLength;
    }
    expect(at).toBe(bin.byteLength);
    const prims = gltf.meshes![0].primitives;
    expect(prims).toHaveLength(gltf.materials!.length);
    expect(gltf.accessors).toHaveLength(prims.length * 3);
    for (const prim of prims) {
      expect(prim.mode).toBe(4);
      const pos = floats(gltf, bin, prim.attributes.POSITION);
      const nor = floats(gltf, bin, prim.attributes.NORMAL);
      const idx = indices(gltf, bin, prim.indices);
      expect(nor.length).toBe(pos.length);
      expect(idx.length % 3).toBe(0);
      expect(Math.max(...idx)).toBe(pos.length / 3 - 1); // every point is used, none is beyond the end
      // min and max are the points' own, exactly
      const a = gltf.accessors![prim.attributes.POSITION];
      for (let c = 0; c < 3; c++) {
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = c; i < pos.length; i += 3) {
          lo = Math.min(lo, pos[i]);
          hi = Math.max(hi, pos[i]);
        }
        expect(a.min![c]).toBe(lo);
        expect(a.max![c]).toBe(hi);
      }
      // normals have length 1 and point the way their triangles face
      for (let i = 0; i < nor.length; i += 3) expect(Math.hypot(nor[i], nor[i + 1], nor[i + 2])).toBeCloseTo(1, 4);
      for (let k = 0; k < idx.length; k += 3) {
        const [p, q, r] = [idx[k] * 3, idx[k + 1] * 3, idx[k + 2] * 3];
        const u = [pos[q] - pos[p], pos[q + 1] - pos[p + 1], pos[q + 2] - pos[p + 2]];
        const v = [pos[r] - pos[p], pos[r + 1] - pos[p + 1], pos[r + 2] - pos[p + 2]];
        const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const len = Math.hypot(n[0], n[1], n[2]);
        expect(len).toBeGreaterThan(0);
        for (const c of [p, q, r]) expect((n[0] * nor[c] + n[1] * nor[c + 1] + n[2] * nor[c + 2]) / len).toBeGreaterThan(0.85);
      }
    }
  });

  it('holds the print itself: every triangle, in metres, y up, standing on the ground plane', () => {
    const t = full();
    const pieces = glbPieces(t);
    const total = pieces.reduce((a, p) => a + p.indices.length / 3, 0);
    expect(total).toBe(t.count); // this print has no triangle without area
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const p of pieces) {
      for (let c = 0; c < 3; c++) {
        lo[c] = Math.min(lo[c], p.min[c]);
        hi[c] = Math.max(hi[c], p.max[c]);
      }
    }
    // 100 mm wide and deep around the middle; from the floor (y = 0) up to the roofs
    expect(lo[0]).toBeCloseTo(-0.05, 6);
    expect(hi[0]).toBeCloseTo(0.05, 6);
    expect(lo[2]).toBeCloseTo(-0.05, 6);
    expect(hi[2]).toBeCloseTo(0.05, 6);
    expect(lo[1]).toBe(0);
    let top = -Infinity;
    for (let i = 2; i < t.count * 9; i += 3) top = Math.max(top, t.data[i]);
    expect(hi[1]).toBeCloseTo((top + 3) / 1000, 6);
    // north is at the back (−z): the park in the north-east is at +x, −z
    const park = pieces.find((p) => p.part === PAINT.green)!;
    expect(park.min[0]).toBeGreaterThan(0);
    expect(park.max[2]).toBeLessThan(0);
    // the same volume as the print, in m³
    const volume = (data: ArrayLike<number>, tri: (k: number) => [number, number, number], count: number) => {
      let v = 0;
      for (let k = 0; k < count; k++) {
        const [a, b, c] = tri(k).map((i) => [data[i], data[i + 1], data[i + 2]]);
        v += a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
      }
      return v / 6;
    };
    const print = volume(t.data, (k) => [k * 9, k * 9 + 3, k * 9 + 6], t.count);
    const model = pieces.reduce((a, p) => a + volume(p.positions, (k) => [p.indices[k * 3] * 3, p.indices[k * 3 + 1] * 3, p.indices[k * 3 + 2] * 3], p.indices.length / 3), 0);
    expect(model * 1e9).toBeCloseTo(print, 0);
  });

  it('has one piece per part, each in its colour', () => {
    const { gltf } = parse(toGlb(full(), 'Hill', ''));
    expect(gltf.materials!.map((m) => m.name)).toEqual(['ground', 'buildings and title', 'roads', 'water', 'parks and woods', 'middle ground', 'high ground']);
    gltf.materials!.forEach((m, part) => {
      expect(m.pbrMetallicRoughness.baseColorFactor).toEqual(linearColour(GLB_COLOURS[part]));
      expect(m.pbrMetallicRoughness.metallicFactor).toBe(0);
    });
    // white is 1, black 0, and a mid grey is darker in linear light than its number says
    expect(linearColour('#ffffff')).toEqual([1, 1, 1, 1]);
    expect(linearColour('#000000')).toEqual([0, 0, 0, 1]);
    expect(linearColour('#808080')[0]).toBeCloseTo(0.2159, 3);
    // other colours for the buildings, as chosen on screen; a part that is not there has no piece
    const plain = buildPrint(hill, buildings, opts);
    const custom = parse(toGlb(plain, 'Hill', '', ['#ebe6dc', '#a7a39b'])).gltf;
    expect(custom.materials!.map((m) => m.name)).toEqual(['ground', 'buildings and title']);
    expect(custom.materials![1].pbrMetallicRoughness.baseColorFactor).toEqual(linearColour('#a7a39b'));
    expect(custom.materials![0].pbrMetallicRoughness.baseColorFactor).toEqual(linearColour('#ebe6dc'));
  });

  it('shades the ground as one surface and keeps the edges of walls and roofs', () => {
    // one house on level ground: four walls of four points each, and its roof
    const level = grid(5, 400, () => 100);
    const pieces = glbPieces(buildPrint(level, [{ poly: square(0, 0, 20), top: 30 }], opts));
    const house = pieces.find((p) => p.part === PAINT.buildings)!;
    expect(house.indices.length / 3).toBe(10);
    expect(house.positions.length / 3).toBe(20);
    // the block: its top is flat here, so 25 points with one normal; the sides and the floor keep theirs
    const ground = pieces.find((p) => p.part === PAINT.ground)!;
    let up = 0;
    for (let i = 0; i < ground.normals.length; i += 3) if (ground.normals[i + 1] === 1) up++;
    expect(up).toBe(25);
    // on the hill the top is smooth: far fewer points than three per triangle
    const smooth = glbPieces(buildPrint(hill, [], opts)).find((p) => p.part === PAINT.ground)!;
    expect(smooth.positions.length / 3).toBeLessThan((smooth.indices.length / 3) * 0.8);
  });

  it('leaves out triangles without area, and writes a file even for nothing', () => {
    const t = new Triangles();
    t.push([0, 0, 0], [10, 0, 0], [0, 10, 0]);
    t.push([0, 0, 0], [5, 0, 0], [10, 0, 0]); // three points on one line
    t.push([0, 0, 0], [0, 0, 0], [0, 10, 0]); // two corners in one point
    const pieces = glbPieces(t);
    expect(pieces).toHaveLength(1);
    expect(pieces[0].indices.length).toBe(3);
    const empty = parse(toGlb(new Triangles(), 'Nothing', ''));
    expect(empty.gltf.meshes).toBeUndefined();
    expect(empty.gltf.scenes[0].nodes).toBeUndefined();
    expect(empty.bin.byteLength).toBe(0);
  });

  it('opens in a glTF loader as coloured meshes', async () => {
    const t = full();
    const file = toGlb(t, 'Hill · 400 m', 'a test');
    const loaded = await new Promise<GLTF>((resolve, reject) => new GLTFLoader().parse(file.buffer, '', resolve, reject));
    const meshes: Mesh[] = [];
    loaded.scene.traverse((o) => {
      if ((o as Mesh).isMesh) meshes.push(o as Mesh);
    });
    expect(meshes).toHaveLength(7);
    let triangles = 0;
    for (const m of meshes) {
      triangles += m.geometry.index!.count / 3;
      expect(m.geometry.getAttribute('normal').count).toBe(m.geometry.getAttribute('position').count);
    }
    expect(triangles).toBe(t.count);
    const water = meshes.find((m) => (m.material as MeshStandardMaterial).name === 'water')!;
    expect(`#${(water.material as MeshStandardMaterial).color.getHexString()}`).toBe(GLB_COLOURS[PAINT.water]);
    expect(loaded.asset.copyright).toBe(GLB_CREDIT);
  });
});
