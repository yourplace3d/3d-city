/**
 * Display: planes over the model. Each is a small airliner (a white body with nose and tail cones,
 * swept wings, two engines, the fin and engines in the layer's ink) at its
 * height over the ground, to scale, turned the way it flies and drawn larger than life so it reads.
 * Each plane has a soft, plane-shaped shadow on the ground (so a white plane reads on a light map);
 * planes in the air get a thin line down to the ground under them too, so their height reads from any angle; a fading trail shows the last minute or so of their way. Moving planes are
 * labelled with their call sign; parked ones aren't, so a full apron stays readable.
 *
 * One instanced mesh for the planes and one buffer each for the lines and trails, filled per frame
 * by the Flights layer (`update`): cheap enough for a phone.
 */

import {
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  DynamicDrawUsage,
  Group,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Quaternion,
  Vector3,
  type Sprite,
} from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { CASING, INK, makeLabel } from './label';
import type { ModelOverlay, ModelSurface } from '../types';

/** the planes' colour: a deep ink blue, no other layer's */
export const PLANE_COLOUR = '#2c3557';
export const TRAIL_COLOUR = '#6b78ad';
/** at most this many planes drawn */
export const MAX_PLANES = 400;
/** points kept per trail */
export const TRAIL_POINTS = 60;
/** at most this many labels */
const MAX_LABELS = 14;

/** One plane to draw this frame. */
export interface PlaneDraw {
  hex: string;
  e: number;
  n: number;
  /** height over the ground (m) */
  h: number;
  /** degrees from north */
  heading: number;
  /** nose up (radians) */
  pitch: number;
  /** nose to tail (m) */
  length: number;
  onGround: boolean;
  /** its call sign, for planes that get a label; '' for none */
  label: string;
  /** a trail of earlier places (e, n, height over ground), oldest first */
  trail: Array<[number, number, number]>;
}

/** the body's white and the fin's and engines' ink, as vertex colours (an instance colour tints both) */
const BODY = new Color('#f3f3f5');
const INK_PARTS = new Color(PLANE_COLOUR);

/** A part of the plane in one colour: positions and normals, no uv, so the parts merge. */
function part(g: BufferGeometry, colour: Color): BufferGeometry {
  const flat = g.index ? g.toNonIndexed() : g;
  flat.deleteAttribute('uv');
  if (!flat.getAttribute('normal')) flat.computeVertexNormals();
  const n = flat.getAttribute('position').count;
  const c = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) c.set([colour.r, colour.g, colour.b], i * 3);
  flat.setAttribute('color', new BufferAttribute(c, 3));
  return flat;
}

/** A flat shape at height y, both faces (top and bottom a hair apart, so it has some thickness). */
function slab(outline: Array<[number, number]>, y: number, t = 0.006): BufferGeometry {
  const pts: number[] = [];
  for (let k = 1; k + 1 < outline.length; k++) {
    for (const dy of [t, -t]) {
      const tri = [outline[0], outline[k], outline[k + 1]];
      // the bottom face winds the other way, so both face out
      for (const [x, z] of dy > 0 ? tri : [...tri].reverse()) pts.push(x, y + dy, z);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pts), 3));
  g.computeVertexNormals();
  return g;
}

/** An airliner, one unit long: nose along +x, wings along z, up +y. */
function planeGeometry(): BufferGeometry {
  const axisX = (g: BufferGeometry, sign: 1 | -1) => g.rotateZ((-sign * Math.PI) / 2);
  const fuselage = axisX(new CylinderGeometry(0.052, 0.052, 0.76, 12, 1, true), 1).translate(0.03, 0, 0);
  const nose = axisX(new ConeGeometry(0.052, 0.11, 12), 1).translate(0.465, 0, 0);
  const tailCone = axisX(new ConeGeometry(0.052, 0.17, 12), -1).translate(-0.435, 0.012, 0);
  const wing = (side: 1 | -1) => slab([[0.13, 0], [-0.08, 0], [-0.21, 0.5 * side], [-0.13, 0.5 * side]], -0.012);
  const engine = (side: 1 | -1) => axisX(new CylinderGeometry(0.03, 0.026, 0.15, 10), 1).translate(0.11, -0.05, 0.17 * side);
  const tailplane = (side: 1 | -1) => slab([[-0.35, 0], [-0.47, 0], [-0.52, 0.19 * side], [-0.46, 0.19 * side]], 0.02, 0.004);
  // the fin: a swept quad standing on the tail, both faces
  const finPts = [-0.3, 0.04, 0, -0.5, 0.04, 0, -0.53, 0.25, 0, -0.3, 0.04, 0, -0.53, 0.25, 0, -0.44, 0.25, 0];
  const fin = new BufferGeometry();
  fin.setAttribute('position', new BufferAttribute(new Float32Array(finPts), 3));
  fin.computeVertexNormals();
  const parts = [
    part(fuselage, BODY),
    part(nose, BODY),
    part(tailCone, BODY),
    part(wing(1), BODY),
    part(wing(-1), BODY),
    part(tailplane(1), BODY),
    part(tailplane(-1), BODY),
    part(engine(1), INK_PARTS),
    part(engine(-1), INK_PARTS),
    part(fin, INK_PARTS),
  ];
  const merged = mergeGeometries(parts)!;
  for (const g of parts) g.dispose();
  return merged;
}

export class FlightsDisplay implements ModelOverlay {
  readonly object = new Group();
  /** where each plane was drawn (scene x, y, z), for taps */
  readonly drawn = new Map<string, Vector3>();
  /** the plane picked in the panel, drawn in the accent colour */
  picked = '';
  private readonly planes: InstancedMesh;
  /** each plane's shadow on the ground: the same shape, flat, dark and see-through */
  private readonly shadows: InstancedMesh;
  private readonly drops: LineSegments;
  private readonly trails: LineSegments;
  private readonly labels = new Map<string, { sprite: Sprite; text: string }>();
  private surface: ModelSurface | null = null;
  private readonly white = new Color('#ffffff');
  private readonly accent: Color;
  private readonly trailInk = new Color(TRAIL_COLOUR);

  constructor(accent: string) {
    this.accent = new Color(accent);
    this.object.name = 'flights';
    const mat = new MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.05, side: DoubleSide });
    this.planes = new InstancedMesh(planeGeometry(), mat, MAX_PLANES);
    this.planes.name = 'planes';
    this.planes.count = 0;
    this.planes.castShadow = true;
    this.planes.frustumCulled = false;
    this.planes.instanceMatrix.setUsage(DynamicDrawUsage);
    this.planes.setColorAt(0, this.white);
    this.shadows = new InstancedMesh(this.planes.geometry, new MeshBasicMaterial({ color: '#1d2133', transparent: true, opacity: 0.26, depthWrite: false, side: DoubleSide }), MAX_PLANES);
    this.shadows.name = 'plane-shadows';
    this.shadows.count = 0;
    this.shadows.frustumCulled = false;
    this.shadows.instanceMatrix.setUsage(DynamicDrawUsage);
    const drops = new BufferGeometry();
    drops.setAttribute('position', new BufferAttribute(new Float32Array(MAX_PLANES * 6), 3).setUsage(DynamicDrawUsage));
    this.drops = new LineSegments(drops, new LineBasicMaterial({ color: PLANE_COLOUR, transparent: true, opacity: 0.35, depthWrite: false }));
    this.drops.frustumCulled = false;
    const trails = new BufferGeometry();
    trails.setAttribute('position', new BufferAttribute(new Float32Array(MAX_PLANES * TRAIL_POINTS * 6), 3).setUsage(DynamicDrawUsage));
    trails.setAttribute('color', new BufferAttribute(new Float32Array(MAX_PLANES * TRAIL_POINTS * 8), 4).setUsage(DynamicDrawUsage));
    this.trails = new LineSegments(trails, new LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
    this.trails.frustumCulled = false;
    this.object.add(this.shadows, this.trails, this.drops, this.planes);
  }

  place(surface: ModelSurface): void {
    this.surface = surface;
  }

  /** How many planes are drawn now. */
  get count(): number {
    return this.planes.count;
  }

  /** Draw these planes now. */
  update(list: PlaneDraw[]): void {
    const s = this.surface;
    if (!s) return;
    const m = new Matrix4();
    const q = new Quaternion();
    const turn = new Quaternion();
    const tilt = new Quaternion();
    const up = new Vector3(0, 1, 0);
    const side = new Vector3(0, 0, 1);
    const pos = new Vector3();
    const scale = new Vector3();
    const flat = new Vector3();
    const at = new Vector3();
    const drops = this.drops.geometry.getAttribute('position') as BufferAttribute;
    const trailPos = this.trails.geometry.getAttribute('position') as BufferAttribute;
    const trailCol = this.trails.geometry.getAttribute('color') as BufferAttribute;
    let d = 0;
    let t = 0;
    const n = Math.min(list.length, MAX_PLANES);
    this.drawn.clear();
    const labelled = new Set<string>();
    for (let i = 0; i < n; i++) {
      const p = list[i];
      const ground = s.groundY(p.e, p.n);
      const y = ground + p.h + p.length * 0.06;
      pos.set(p.e, y, -p.n);
      this.drawn.set(p.hex, pos.clone());
      // nose along +x turned to the heading: east is +x, north is −z
      turn.setFromAxisAngle(up, Math.PI / 2 - (p.heading * Math.PI) / 180);
      tilt.setFromAxisAngle(side, p.pitch);
      q.copy(turn).multiply(tilt);
      scale.setScalar(p.length);
      m.compose(pos, q, scale);
      this.planes.setMatrixAt(i, m);
      // the shadow: flat on the ground, a little to the south-east as if the sun stood south-west
      const off = p.length * (0.12 + Math.min(0.25, p.h / 2000));
      at.set(p.e + off, s.groundY(p.e + off, p.n - off) + 0.4, -(p.n - off));
      flat.set(p.length, p.length * 0.02, p.length);
      m.compose(at, turn, flat);
      this.shadows.setMatrixAt(i, m);
      this.planes.setColorAt(i, p.hex === this.picked ? this.accent : this.white);
      if (!p.onGround && p.h > 2) {
        drops.setXYZ(d++, p.e, y, -p.n);
        drops.setXYZ(d++, p.e, ground, -p.n);
      }
      // the trail: older is fainter
      const tr = p.trail;
      for (let k = 1; k < tr.length && t + 2 <= MAX_PLANES * TRAIL_POINTS * 2; k++) {
        const [e0, n0, h0] = tr[k - 1];
        const [e1, n1, h1] = tr[k];
        trailPos.setXYZ(t, e0, s.groundY(e0, n0) + h0, -n0);
        trailCol.setXYZW(t++, this.trailInk.r, this.trailInk.g, this.trailInk.b, (0.55 * (k - 1)) / tr.length);
        trailPos.setXYZ(t, e1, s.groundY(e1, n1) + h1, -n1);
        trailCol.setXYZW(t++, this.trailInk.r, this.trailInk.g, this.trailInk.b, (0.55 * k) / tr.length);
      }
      if (p.label && labelled.size < MAX_LABELS) {
        labelled.add(p.hex);
        let l = this.labels.get(p.hex);
        if (!l || l.text !== p.label) {
          if (l) this.dropLabel(p.hex);
          const sprite = makeLabel(p.label, { bg: CASING, fg: INK, border: PLANE_COLOUR });
          sprite.name = 'plane-label';
          sprite.renderOrder = 8;
          l = { sprite, text: p.label };
          this.labels.set(p.hex, l);
          this.object.add(sprite);
        }
        l.sprite.position.set(p.e, y + p.length * 0.25, -p.n);
      }
    }
    for (const hex of [...this.labels.keys()]) if (!labelled.has(hex)) this.dropLabel(hex);
    this.planes.count = n;
    this.planes.instanceMatrix.needsUpdate = true;
    this.shadows.count = n;
    this.shadows.instanceMatrix.needsUpdate = true;
    if (this.planes.instanceColor) this.planes.instanceColor.needsUpdate = true;
    this.drops.geometry.setDrawRange(0, d);
    drops.needsUpdate = true;
    this.trails.geometry.setDrawRange(0, t);
    trailPos.needsUpdate = true;
    trailCol.needsUpdate = true;
  }

  private dropLabel(hex: string): void {
    const l = this.labels.get(hex);
    if (!l) return;
    this.object.remove(l.sprite);
    l.sprite.material.map?.dispose();
    l.sprite.material.dispose();
    this.labels.delete(hex);
  }

  dispose(): void {
    for (const hex of [...this.labels.keys()]) this.dropLabel(hex);
    this.planes.geometry.dispose();
    (this.planes.material as MeshStandardMaterial).dispose();
    (this.shadows.material as MeshBasicMaterial).dispose();
    this.planes.dispose();
    this.shadows.dispose();
    for (const l of [this.drops, this.trails]) {
      l.geometry.dispose();
      (l.material as LineBasicMaterial).dispose();
    }
  }
}
