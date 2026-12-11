/**
 * Shader patches for MeshStandardMaterial:
 *  - elevation-aware materials (terrain top + plinth walls) get contour lines computed
 *    per fragment from the real elevation, so they stay crisp at any zoom and follow
 *    the vertical exaggeration without rebuilding geometry;
 *  - the ground's material can also be lit evenly and shaded like a relief map (the Landscape
 *    look): the hillshade is worked out per fragment, so it lies on everything painted on the
 *    ground and follows the exaggeration at once;
 *  - building materials get a contact-shadow darkening near the ground.
 */

import { Color, MeshStandardMaterial, type IUniform } from 'three';
import { LIGHT, SHADE_DARK, SHADE_DARK_GAIN, SHADE_LIGHT, SHADE_LIGHT_GAIN } from './landscape';

export interface ElevationUniforms {
  uEx: IUniform<number>;
  uMinElev: IUniform<number>;
  uInterval: IUniform<number>;
  uContourColor: IUniform<Color>;
}

export function makeElevationUniforms(): ElevationUniforms {
  return {
    uEx: { value: 1 },
    uMinElev: { value: 0 },
    uInterval: { value: 10 },
    uContourColor: { value: new Color('#6f6559') },
  };
}

interface ElevationOptions {
  /** strength of contour lines (0..1); the uniform lets the UI toggle them */
  contour: IUniform<number>;
  /** keep major lines only (every 5th), used for the plinth strata */
  majorOnly?: boolean;
  /**
   * For the ground: while this is 1, the surface is lit evenly and shaded like a relief map
   * (the Landscape look, see landscape.ts); while 0, the scene's sun lights it slope by slope.
   */
  relief?: IUniform<number>;
}

const glsl = (v: number): string => (Number.isInteger(v) ? `${v}.0` : String(v));

/** Toward the light, in the scene's axes (x east, y up, z south), and how high it stands. */
const SUN = `vec3(${glsl(LIGHT[0])}, ${glsl(LIGHT[2])}, ${glsl(-LIGHT[1])})`;
const SUN_UP = glsl(LIGHT[2]);

/**
 * A building's shadow on the Landscape ground is whole where the ground gets this share of the
 * sun's light or more, and gone where it gets none.
 */
const SHADOW_WHOLE_FROM = 0.3;

/**
 * The hillshade of the Landscape ground, on everything painted on it: reliefShade (landscape.ts)
 * of the light each point gets, by the way it faces as shown (so it follows the exaggeration at
 * once). The colours here are linear light, the shade is meant for colours as seen: hence the power.
 */
const RELIEF_SHADING = `
float reliefLight = 1.0;
if (uRelief > 0.5) {
  reliefLight = dot(normalize(vFacing), ${SUN}) / ${SUN_UP};
  float reliefShade = 1.0 + (reliefLight < 1.0 ? ${glsl(SHADE_DARK)} * tanh(${glsl(SHADE_DARK_GAIN)} * (reliefLight - 1.0)) : ${glsl(SHADE_LIGHT)} * tanh(${glsl(SHADE_LIGHT_GAIN)} * (reliefLight - 1.0)));
  diffuseColor.rgb *= pow(reliefShade, 2.2);
}`;

/**
 * Buildings still throw their shadows on the evenly lit ground. Where the ground turns from the
 * sun they would run on as long needles, on slopes the sun does not reach at all: there they fade
 * out, and the hillshade is the shadow. (geometryNormal, directionalLights and the rest are the
 * names three.js's own lighting code uses.)
 */
const RELIEF_SHADOWS = `
#if NUM_DIR_LIGHTS > 0
if (uRelief > 0.5) {
  vec3 unshadowed = saturate(dot(geometryNormal, directionalLights[0].direction)) * directionalLights[0].color * BRDF_Lambert(material.diffuseContribution);
  reflectedLight.directDiffuse = mix(unshadowed, reflectedLight.directDiffuse, smoothstep(0.0, ${glsl(SHADOW_WHOLE_FROM)}, reliefLight * ${SUN_UP}));
}
#endif`;

export function patchElevationMaterial(mat: MeshStandardMaterial, u: ElevationUniforms, opts: ElevationOptions): void {
  const relief = opts.relief;
  const key = `elev-${opts.majorOnly ? 'm' : ''}${relief ? 'r' : ''}`;
  mat.customProgramCacheKey = () => key;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u, { uContour: opts.contour }, relief ? { uRelief: relief } : {});
    const reliefPars = relief ? '\nuniform float uRelief;\nvarying vec3 vFacing;' : '';
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nuniform float uEx;\nuniform float uMinElev;\nvarying float vElev;${reliefPars}`)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvElev = transformed.y / uEx + uMinElev;');
    // even light: the sun and the sky meet every point as if it lay level; which way the point
    // really faces goes on to the shading
    if (relief) shader.vertexShader = shader.vertexShader.replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nvFacing = objectNormal;\nif (uRelief > 0.5) objectNormal = vec3(0.0, 1.0, 0.0);');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uInterval;
uniform float uContour;
uniform vec3 uContourColor;
varying float vElev;${reliefPars}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
if (uContour > 0.0) {
  float f = vElev / uInterval;
  float fw = max(fwidth(f), 1e-5);
  float d = abs(fract(f + 0.5) - 0.5);
  float k = floor(f + 0.5);
  float major = 1.0 - step(0.5, mod(k, 5.0));
  float halfW = mix(0.55, 1.0, major);
  float line = 1.0 - smoothstep(halfW * fw, (halfW + 1.0) * fw, d);
  ${opts.majorOnly ? 'line *= major;' : ''}
  diffuseColor.rgb = mix(diffuseColor.rgb, uContourColor, line * mix(0.42, 0.78, major) * uContour);
}${relief ? RELIEF_SHADING : ''}`,
      );
    if (relief) shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_end>', `#include <lights_fragment_end>${RELIEF_SHADOWS}`);
  };
}

/** Darken building walls close to their base: a cheap stand-in for baked ambient occlusion. */
export function patchBuildingMaterial(mat: MeshStandardMaterial): void {
  mat.customProgramCacheKey = () => 'bldg-ao';
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aHag;\nvarying float vHag;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHag = aHag;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vHag;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= mix(0.66, 1.0, smoothstep(0.0, 7.0, vHag));');
  };
}
