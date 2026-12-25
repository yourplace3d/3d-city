/**
 * Display: planes over the model. Each is a small plane shape (fuselage, swept wings, tail) at its
 * height over the ground, to scale, turned the way it flies and drawn larger than life so it reads.
 * Planes in the air get a thin line down to the ground under them and cast a shadow, so their height
 * reads from any angle; a fading trail shows the last minute or so of their way. Moving planes are
 * labelled with their call sign; parked ones aren't, so a full apron stays readable.
 *
 * One instanced mesh for the planes and one buffer each for the lines and trails, filled per frame
 * by the Flights layer (`update`): cheap enough for a phone.
 */

import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  DynamicDrawUsage,
  Group,
  InstancedMesh,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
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

/** A plane, one unit long, nose along +x, wings along z, up +y. */
function planeGeometry(): BufferGeometry {
  const flat = (pts: Array<[number, number, number]>) => {
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array(pts.flat()), 3));
    g.computeVertexNormals();
    return g;
  };
  const fuselage = new BoxGeometry(1, 0.1, 0.1).toNonIndexed();
  // the parts must share their attributes: positions and normals
  fuselage.deleteAttribute('uv');
  // swept wings, flat, and a tailplane
  const wings = flat([
    [0.12, 0, 0], [-0.1, 0, 0], [-0.2, 0, 0.52],
    [0.12, 0, 0], [-0.2, 0, 0.52], [-0.12, 0, 0.52],
    [0.12, 0, 0], [-0.2, 0, -0.52], [-0.1, 0, 0],
    [0.12, 0, 0], [-0.12, 0, -0.52], [-0.2, 0, -0.52],
  ]);
  const tail = flat([
    [-0.34, 0.03, 0], [-0.46, 0.03, 0], [-0.5, 0.03, 0.19],
    [-0.34, 0.03, 0], [-0.5, 0.03, -0.19], [-0.46, 0.03, 0],
  ]);
  const fin = flat([[-0.3, 0.04, 0], [-0.5, 0.04, 0], [-0.5, 0.22, 0]]);
  const merged = mergeGeometries([fuselage, wings, tail, fin])!;
  for (const g of [fuselage, wings, tail, fin]) g.dispose();
  return merged;
}

export class FlightsDisplay implements ModelOverlay {
  readonly object = new Group();
  /** where each plane was drawn (scene x, y, z), for taps */
  readonly drawn = new Map<string, Vector3>();
  /** the plane picked in the panel, drawn in the accent colour */
  picked = '';
  private readonly planes: InstancedMesh;
  private readonly drops: LineSegments;
  private readonly trails: LineSegments;
  private readonly labels = new Map<string, { sprite: Sprite; text: string }>();
  private surface: ModelSurface | null = null;
  private readonly ink = new Color(PLANE_COLOUR);
  private readonly accent: Color;
  private readonly trailInk = new Color(TRAIL_COLOUR);

  constructor(accent: string) {
    this.accent = new Color(accent);
    this.object.name = 'flights';
    const mat = new MeshStandardMaterial({ color: '#ffffff', roughness: 0.55, metalness: 0.1, side: DoubleSide });
    this.planes = new InstancedMesh(planeGeometry(), mat, MAX_PLANES);
    this.planes.name = 'planes';
    this.planes.count = 0;
    this.planes.castShadow = true;
    this.planes.frustumCulled = false;
    this.planes.instanceMatrix.setUsage(DynamicDrawUsage);
    this.planes.setColorAt(0, this.ink);
    const drops = new BufferGeometry();
    drops.setAttribute('position', new BufferAttribute(new Float32Array(MAX_PLANES * 6), 3).setUsage(DynamicDrawUsage));
    this.drops = new LineSegments(drops, new LineBasicMaterial({ color: PLANE_COLOUR, transparent: true, opacity: 0.35, depthWrite: false }));
    this.drops.frustumCulled = false;
    const trails = new BufferGeometry();
    trails.setAttribute('position', new BufferAttribute(new Float32Array(MAX_PLANES * TRAIL_POINTS * 6), 3).setUsage(DynamicDrawUsage));
    trails.setAttribute('color', new BufferAttribute(new Float32Array(MAX_PLANES * TRAIL_POINTS * 8), 4).setUsage(DynamicDrawUsage));
    this.trails = new LineSegments(trails, new LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
    this.trails.frustumCulled = false;
    this.object.add(this.trails, this.drops, this.planes);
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
      this.planes.setColorAt(i, p.hex === this.picked ? this.accent : this.ink);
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
    this.planes.dispose();
    for (const l of [this.drops, this.trails]) {
      l.geometry.dispose();
      (l.material as LineBasicMaterial).dispose();
    }
  }
}
