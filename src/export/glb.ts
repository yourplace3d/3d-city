/**
 * The print as a model in colour: a binary glTF (GLB), the file that 3D programs, websites, slide
 * shows and AR viewers open.
 *
 * It holds the same triangles as the print (STL, 3MF), in metres at the print's size, y up and
 * standing on y = 0, north at the back. Each part of the print (ground, buildings and title,
 * roads, water, parks and woods, the ground's higher levels) is one piece of the mesh with its own
 * plain material, so a program can recolour a part in one go.
 *
 * Viewers shade by the normals they are given, and without any some round every edge off. So each
 * corner gets one: the average over the triangles around its point that lie within CREASE_DEG of
 * its own triangle. The ground comes out smooth, as on screen; walls, roofs, kerbs and the sides of
 * the block keep their edges. Points are written once per normal, with triangles by index, which
 * keeps the file to about a third of the STL.
 */

import { PAINT } from './paint';
import type { Triangles } from './stl';

/** Colours of the parts (sRGB hex), indexed by PAINT: the app's own, as on screen. */
export const GLB_COLOURS: readonly string[] = ['#ebe6dc', '#f7f5f0', '#9e9689', '#a9c5d6', '#bccba6', '#dccaa6', '#b99c78'];

/** Names of the parts' materials, indexed by PAINT. */
const PART_NAMES = ['ground', 'buildings and title', 'roads', 'water', 'parks and woods', 'middle ground', 'high ground'];

/** Triangles around a point whose faces differ by less than this (degrees) are shaded as one surface. */
const CREASE_DEG = 30;

export const GLB_CREDIT = 'Map data © OpenStreetMap contributors (ODbL). Terrain: Mapzen, AWS Terrain Tiles.';

/** An sRGB hex colour as glTF wants it: linear red, green, blue and alpha. */
export function linearColour(hex: string): [number, number, number, number] {
  const lin = (v: number) => {
    const c = v / 255;
    return Math.round((c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4) * 1e4) / 1e4;
  };
  const n = parseInt(hex.slice(1), 16);
  return [lin((n >> 16) & 255), lin((n >> 8) & 255), lin(n & 255), 1];
}

/** One piece of the mesh: its points and normals (xyz each), and its triangles by index. */
interface Piece {
  part: number;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  min: number[];
  max: number[];
}

/**
 * The triangles as pieces by part, in glTF's space (metres, y up, the lowest point on y = 0), with
 * creased normals. Triangles of no area are left out: there is nothing of them to see.
 */
export function glbPieces(t: Triangles): Piece[] {
  const count = t.count;
  const d = t.data;
  // --- each point once, by its exact value in the file (0 and −0 are one value, as in the STL and the 3MF)
  const bits = new Uint32Array(d.buffer, d.byteOffset, count * 9);
  const bit = (i: number) => (bits[i] === 0x80000000 ? 0 : bits[i]);
  let size = 16;
  while (size < count * 6) size *= 2;
  const table = new Int32Array(size).fill(-1);
  const pointOf = new Int32Array(count * 3);
  const first: number[] = []; // per point: a corner that has it
  for (let c = 0; c < count * 3; c++) {
    const o = c * 3;
    let slot = (Math.imul(bit(o), 73856093) ^ Math.imul(bit(o + 1), 19349663) ^ Math.imul(bit(o + 2), 83492791)) & (size - 1);
    for (;;) {
      const p = table[slot];
      if (p < 0) {
        table[slot] = first.length;
        pointOf[c] = first.length;
        first.push(c);
        break;
      }
      const q = first[p] * 3;
      if (d[q] === d[o] && d[q + 1] === d[o + 1] && d[q + 2] === d[o + 2]) {
        pointOf[c] = p;
        break;
      }
      slot = (slot + 1) & (size - 1);
    }
  }
  const points = first.length;

  // --- each triangle's normal: as long as twice its area, and of length 1 (none where it has no area)
  const raw = new Float64Array(count * 3);
  const unit = new Float32Array(count * 3);
  const solid = new Uint8Array(count);
  for (let k = 0; k < count; k++) {
    const p = k * 9;
    const ux = d[p + 3] - d[p];
    const uy = d[p + 4] - d[p + 1];
    const uz = d[p + 5] - d[p + 2];
    const vx = d[p + 6] - d[p];
    const vy = d[p + 7] - d[p + 1];
    const vz = d[p + 8] - d[p + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-9 || pointOf[k * 3] === pointOf[k * 3 + 1] || pointOf[k * 3 + 1] === pointOf[k * 3 + 2] || pointOf[k * 3] === pointOf[k * 3 + 2]) continue;
    solid[k] = 1;
    raw[k * 3] = nx;
    raw[k * 3 + 1] = ny;
    raw[k * 3 + 2] = nz;
    unit[k * 3] = nx / len;
    unit[k * 3 + 1] = ny / len;
    unit[k * 3 + 2] = nz / len;
  }

  // --- the triangles around each point
  const start = new Int32Array(points + 1);
  for (let k = 0; k < count; k++) if (solid[k]) for (let c = 0; c < 3; c++) start[pointOf[k * 3 + c] + 1]++;
  for (let p = 0; p < points; p++) start[p + 1] += start[p];
  const around = new Int32Array(start[points]);
  const fill = start.slice(0, points);
  for (let k = 0; k < count; k++) if (solid[k]) for (let c = 0; c < 3; c++) around[fill[pointOf[k * 3 + c]]++] = k;

  let floor = Infinity;
  for (let i = 2; i < count * 9; i += 3) if (d[i] < floor) floor = d[i];

  // --- piece by piece: a point is written once for each normal it has there
  const cos = Math.cos((CREASE_DEG * Math.PI) / 180);
  const head = new Int32Array(points);
  const n32 = new Float32Array(3);
  const pieces: Piece[] = [];
  const parts = [...new Set(t.paint.subarray(0, count))].sort((a, b) => a - b);
  for (const part of parts) {
    let triangles = 0;
    for (let k = 0; k < count; k++) if (solid[k] && t.paint[k] === part) triangles++;
    if (!triangles) continue;
    head.fill(-1);
    const positions = new Float32Array(triangles * 9);
    const normals = new Float32Array(triangles * 9);
    const next = new Int32Array(triangles * 3);
    const indices = new Uint32Array(triangles * 3);
    let made = 0;
    let at = 0;
    for (let k = 0; k < count; k++) {
      if (!solid[k] || t.paint[k] !== part) continue;
      const fx = unit[k * 3];
      const fy = unit[k * 3 + 1];
      const fz = unit[k * 3 + 2];
      for (let c = 0; c < 3; c++) {
        const p = pointOf[k * 3 + c];
        let sx = 0;
        let sy = 0;
        let sz = 0;
        for (let q = start[p]; q < start[p + 1]; q++) {
          const g = around[q] * 3;
          if (unit[g] * fx + unit[g + 1] * fy + unit[g + 2] * fz < cos) continue;
          sx += raw[g];
          sy += raw[g + 1];
          sz += raw[g + 2];
        }
        const len = Math.hypot(sx, sy, sz) || 1;
        // z up becomes y up: (x, y, z) → (x, z, −y)
        n32[0] = sx / len;
        n32[1] = sz / len;
        n32[2] = -sy / len;
        let v = head[p];
        while (v >= 0 && (normals[v * 3] !== n32[0] || normals[v * 3 + 1] !== n32[1] || normals[v * 3 + 2] !== n32[2])) v = next[v];
        if (v < 0) {
          v = made++;
          const o = (k * 3 + c) * 3;
          positions[v * 3] = d[o] / 1000;
          positions[v * 3 + 1] = (d[o + 2] - floor) / 1000;
          positions[v * 3 + 2] = -d[o + 1] / 1000;
          normals.set(n32, v * 3);
          next[v] = head[p];
          head[p] = v;
        }
        indices[at++] = v;
      }
    }
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < made * 3; i++) {
      if (positions[i] < min[i % 3]) min[i % 3] = positions[i];
      if (positions[i] > max[i % 3]) max[i % 3] = positions[i];
    }
    // copies of the part in use: the rest of the room set aside is given back at once
    pieces.push({ part, positions: positions.slice(0, made * 3), normals: normals.slice(0, made * 3), indices, min, max });
  }
  return pieces;
}

const FLOAT = 5126;
const UNSIGNED_INT = 5125;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;

/**
 * The GLB file's bytes. `colours` are the parts' colours by PAINT (sRGB hex; GLB_COLOURS where one
 * is missing). The map data's credit goes into the file, as into the STL and the 3MF.
 */
export function toGlb(t: Triangles, title: string, description: string, colours: readonly (string | undefined)[] = GLB_COLOURS): Uint8Array<ArrayBuffer> {
  const pieces = glbPieces(t);
  const views: object[] = [];
  const accessors: object[] = [];
  const chunks: Uint8Array[] = [];
  let length = 0;
  const view = (data: Float32Array | Uint32Array, target: number): number => {
    views.push({ buffer: 0, byteOffset: length, byteLength: data.byteLength, target });
    chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    length += data.byteLength; // floats and indices are 4 bytes each: every view starts on a multiple of 4
    return views.length - 1;
  };
  const primitives = pieces.map((piece, i) => {
    const points = piece.positions.length / 3;
    accessors.push({ bufferView: view(piece.positions, ARRAY_BUFFER), componentType: FLOAT, count: points, type: 'VEC3', min: piece.min, max: piece.max });
    accessors.push({ bufferView: view(piece.normals, ARRAY_BUFFER), componentType: FLOAT, count: points, type: 'VEC3' });
    accessors.push({ bufferView: view(piece.indices, ELEMENT_ARRAY_BUFFER), componentType: UNSIGNED_INT, count: piece.indices.length, type: 'SCALAR' });
    return { attributes: { POSITION: i * 3, NORMAL: i * 3 + 1 }, indices: i * 3 + 2, material: i, mode: 4 };
  });
  const materials = pieces.map(({ part }) => ({
    name: PART_NAMES[part] ?? `part ${part}`,
    pbrMetallicRoughness: { baseColorFactor: linearColour(colours[part] ?? GLB_COLOURS[part] ?? GLB_COLOURS[PAINT.ground]), metallicFactor: 0, roughnessFactor: 0.9 },
  }));
  const asset = { version: '2.0', generator: 'Your Place', copyright: GLB_CREDIT };
  const gltf = pieces.length
    ? {
        asset,
        scene: 0,
        scenes: [{ name: title, nodes: [0], extras: { description } }],
        nodes: [{ name: title, mesh: 0 }],
        meshes: [{ name: title, primitives }],
        materials,
        accessors,
        bufferViews: views,
        buffers: [{ byteLength: length }],
      }
    : // nothing to show (never a print, which has its block): a scene without a mesh is still a valid file
      { asset, scene: 0, scenes: [{ name: title, extras: { description } }] };
  let json = new TextEncoder().encode(JSON.stringify(gltf));
  if (json.length % 4) {
    const padded = new Uint8Array(json.length + 4 - (json.length % 4)).fill(0x20);
    padded.set(json);
    json = padded;
  }
  const total = 12 + 8 + json.length + (length ? 8 + length : 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // "glTF"
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, json.length, true);
  dv.setUint32(16, 0x4e4f534a, true); // "JSON"
  out.set(json, 20);
  if (length) {
    let o = 20 + json.length;
    dv.setUint32(o, length, true);
    dv.setUint32(o + 4, 0x004e4942, true); // "BIN"
    o += 8;
    for (const chunk of chunks) {
      out.set(chunk, o);
      o += chunk.length;
    }
  }
  return out;
}
