/**
 * Display: fine dust as clouds drifting over the model. The readings are spread between the
 * sensors (`airField`), and over the square stand soft puffs, in the layer's teals: the dirtier
 * the air there, the thicker and darker. Out of the sensors' reach they fade away, so a cloud is
 * only drawn where readings say something.
 *
 * The puffs drift slowly around where they stand and breathe a little, and patches of cloud pass
 * over them with the wind (`shift`, moved by the Air layer from DWD's wind): a puff thickens as a
 * patch comes and thins as it goes, never past what its reading allows. So the clouds move, but the
 * readings stay where they were measured.
 *
 * One instanced mesh of camera-facing quads; the drift runs in the vertex shader, so a frame
 * costs one uniform, also on a tablet.
 */

import {
  CanvasTexture,
  Color,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  LinearMipmapLinearFilter,
  Mesh,
  PlaneGeometry,
  ShaderMaterial,
  Vector2,
} from 'three';
import { airClass } from '../match/air';
import type { ModelSurface } from '../types';

export interface Puff {
  /** where it stands, metres E and N of the centre */
  e: number;
  n: number;
  /** how high over the ground (m) */
  lift: number;
  /** across (m) */
  size: number;
  /** the estimated reading there (µg/m³) */
  value: number;
  /** how opaque, 0–1: thicker where the air is dirtier, fading out of the sensors' reach */
  alpha: number;
  /** 0–1, so each drifts its own way */
  seed: number;
}

/** puffs per side of the square, two to a cell (one higher) */
export const CLOUD_CELLS = 13;

/**
 * Where wind from a direction (degrees, 0 north, 90 east) carries the clouds, in scene metres a
 * second (x east, z south): it blows away from where it comes from.
 */
export function windDrift(fromDeg: number, speedMs: number): [number, number] {
  const a = (fromDeg * Math.PI) / 180;
  return [-Math.sin(a) * speedMs, Math.cos(a) * speedMs];
}

/** A small, repeatable random sequence, so a place's clouds look the same each time. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The puffs over a square: a jittered grid, each puff's thickness from the reading there.
 * `top` is a reading that counts as as dirty as it gets (the thickest cloud).
 */
export function cloudPuffs(field: (e: number, n: number) => { value: number; sure: number }, sizeM: number, top: number): Puff[] {
  const rand = random(1234567);
  const cell = sizeM / CLOUD_CELLS;
  const h = sizeM / 2;
  const out: Puff[] = [];
  for (let layer = 0; layer < 2; layer++) {
    for (let i = 0; i < CLOUD_CELLS; i++) {
      for (let j = 0; j < CLOUD_CELLS; j++) {
        // drawn in any case, so the same seed gives the same clouds whatever the readings
        const [jx, jy, js, jl, seed] = [rand(), rand(), rand(), rand(), rand()];
        let size = cell * (2 + js * 0.9) * (layer ? 0.85 : 1);
        // spread over the square less a rim, so a puff hangs over the model, not the void
        const inner = h - cell * 0.9;
        const u = (i + 0.5 + (jx - 0.5) * 0.8 + layer * 0.5) / (CLOUD_CELLS + 0.5);
        const v = (j + 0.5 + (jy - 0.5) * 0.8 + layer * 0.5) / (CLOUD_CELLS + 0.5);
        const e = -inner + u * 2 * inner;
        const n = -inner + v * 2 * inner;
        const { value, sure } = field(e, n);
        if (sure < 0.02) continue;
        const k = Math.max(0, Math.min(1, Math.log1p(Math.max(0, value)) / Math.log1p(top)));
        size *= 0.85 + 0.35 * k;
        out.push({ e, n, lift: sizeM * (0.045 + 0.03 * layer + jl * 0.02), size, value, alpha: sure * (0.06 + 0.5 * k), seed });
      }
    }
  }
  return out;
}

/** A soft, lumpy puff: a few overlapping round blobs, white, its shape in the alpha. */
function puffTexture(): CanvasTexture {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d')!;
  const rand = random(42);
  const blob = (x: number, y: number, r: number, a: number) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(255,255,255,${a})`);
    g.addColorStop(0.55, `rgba(255,255,255,${a * 0.55})`);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, S, S);
  };
  blob(S / 2, S / 2, S * 0.48, 0.55);
  for (let k = 0; k < 7; k++) {
    const a = rand() * Math.PI * 2;
    const d = S * (0.08 + rand() * 0.14);
    blob(S / 2 + Math.cos(a) * d, S / 2 + Math.sin(a) * d * 0.8, S * (0.16 + rand() * 0.12), 0.35 + rand() * 0.25);
  }
  const tex = new CanvasTexture(c);
  tex.minFilter = LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  return tex;
}

const VERTEX = /* glsl */ `
uniform float uTime;
uniform float uDrift;
uniform float uPatch;
uniform vec2 uShift;
float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
attribute vec3 aAt;
attribute vec4 aColour;
attribute vec2 aShape;
varying vec2 vUv;
varying vec4 vColour;
varying float vShade;
void main() {
  float seed = aShape.y;
  float t = uTime;
  // each puff circles where it stands, in about a minute, its own way round
  float w = (0.07 + 0.05 * fract(seed * 7.13)) * (seed > 0.5 ? 1.0 : -1.0);
  float a0 = seed * 6.2832;
  vec3 at = aAt + vec3(cos(t * w + a0), 0.18 * sin(t * 0.17 + a0 * 3.0), sin(t * w + a0)) * uDrift;
  vec4 mv = modelViewMatrix * vec4(at, 1.0);
  float spin = t * 0.015 * (fract(seed * 3.7) - 0.5) + a0;
  vec2 p = mat2(cos(spin), sin(spin), -sin(spin), cos(spin)) * position.xy;
  float breathe = 1.0 + 0.07 * sin(t * 0.21 + seed * 11.0);
  mv.xy += p * aShape.x * breathe;
  gl_Position = projectionMatrix * mv;
  vUv = uv;
  vColour = aColour;
  // patches of cloud passing over, carried by the wind
  vec2 q = aAt.xz * uPatch - uShift;
  float cover = noise(q) * 0.65 + noise(q * 2.1 + 7.3) * 0.35;
  vColour.a *= mix(0.12, 1.0, smoothstep(0.3, 0.7, cover)) * (0.85 + 0.15 * sin(t * 0.13 + seed * 17.0));
  // lit from above: the top of a puff on screen is lighter
  vShade = clamp(p.y + 0.5, 0.0, 1.0);
}
`;

const FRAGMENT = /* glsl */ `
uniform sampler2D uMap;
varying vec2 vUv;
varying vec4 vColour;
varying float vShade;
void main() {
  float a = texture2D(uMap, vUv).a * vColour.a;
  if (a < 0.003) discard;
  gl_FragColor = vec4(vColour.rgb * (0.8 + 0.35 * vShade), a);
  #include <colorspace_fragment>
}
`;

export class AirClouds {
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  private readonly at: InstancedBufferAttribute;

  constructor(
    readonly puffs: Puff[],
    sizeM: number,
    breaks: readonly number[],
    colours: readonly string[],
  ) {
    const base = new PlaneGeometry(1, 1);
    const g = new InstancedBufferGeometry();
    g.index = base.index;
    g.setAttribute('position', base.getAttribute('position'));
    g.setAttribute('uv', base.getAttribute('uv'));
    g.instanceCount = puffs.length;
    this.at = new InstancedBufferAttribute(new Float32Array(puffs.length * 3), 3);
    const colour = new Float32Array(puffs.length * 4);
    const shape = new Float32Array(puffs.length * 2);
    const c = new Color();
    puffs.forEach((p, i) => {
      // the class colour, as in the key; the thickness tells the rest
      c.set(colours[airClass(p.value, breaks)]);
      colour.set([c.r, c.g, c.b, p.alpha], i * 4);
      shape.set([p.size, p.seed], i * 2);
    });
    g.setAttribute('aAt', this.at);
    g.setAttribute('aColour', new InstancedBufferAttribute(colour, 4));
    g.setAttribute('aShape', new InstancedBufferAttribute(shape, 2));
    const material = new ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uDrift: { value: (sizeM / CLOUD_CELLS) * 0.35 },
        // a patch is about a third of the square across
        uPatch: { value: 3 / sizeM },
        uShift: { value: new Vector2() },
        uMap: { value: puffTexture() },
      },
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    });
    this.mesh = new Mesh(g, material);
    this.mesh.name = 'air-clouds';
    // the quads are moved in the shader, so three's bounds don't hold
    this.mesh.frustumCulled = false;
    // over the model, under the labels
    this.mesh.renderOrder = 6;
  }

  /** Seconds since the clouds came: where each puff has drifted to. */
  set time(s: number) {
    this.mesh.material.uniforms.uTime.value = s;
  }

  /** How far the wind has carried the patches of cloud, in scene metres (x east, z south). */
  setShift(x: number, z: number): void {
    (this.mesh.material.uniforms.uShift.value as Vector2).set(x, z).multiplyScalar(this.mesh.material.uniforms.uPatch.value);
  }

  place(surface: ModelSurface): void {
    const a = this.at.array as Float32Array;
    this.puffs.forEach((p, i) => a.set([p.e, surface.groundY(p.e, p.n) + p.lift, -p.n], i * 3));
    this.at.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.uniforms.uMap.value.dispose();
    this.mesh.material.dispose();
  }
}
