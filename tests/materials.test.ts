import { MeshStandardMaterial, ShaderChunk, ShaderLib } from 'three';
import { describe, expect, it } from 'vitest';
import { LIGHT, SHADE_DARK, SHADE_DARK_GAIN, SHADE_LIGHT, SHADE_LIGHT_GAIN } from '../src/scene/landscape';
import { makeElevationUniforms, patchElevationMaterial } from '../src/scene/materials';

/** The ground material's shaders as three.js would compile them, after our patch. */
function patched(opts: { relief: boolean; majorOnly?: boolean }) {
  const mat = new MeshStandardMaterial();
  const relief = { value: 0 };
  patchElevationMaterial(mat, makeElevationUniforms(), { contour: { value: 0 }, majorOnly: opts.majorOnly, ...(opts.relief ? { relief } : {}) });
  const shader = { uniforms: {} as Record<string, unknown>, vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader };
  mat.onBeforeCompile(shader as never, null as never);
  return { ...shader, relief, key: mat.customProgramCacheKey() };
}

describe('the ground’s material', () => {
  it('draws contour lines, with or without the relief shading', () => {
    for (const relief of [false, true]) {
      const { fragmentShader, vertexShader, uniforms } = patched({ relief });
      expect(vertexShader).toContain('vElev = transformed.y / uEx + uMinElev;');
      expect(fragmentShader).toContain('uContourColor');
      expect(Object.keys(uniforms)).toEqual(expect.arrayContaining(['uEx', 'uMinElev', 'uInterval', 'uContourColor', 'uContour']));
    }
  });

  it('leaves the walls and the plain materials without the relief code', () => {
    const { fragmentShader, vertexShader, uniforms } = patched({ relief: false, majorOnly: true });
    expect(fragmentShader).not.toContain('uRelief');
    expect(vertexShader).not.toContain('uRelief');
    expect(uniforms).not.toHaveProperty('uRelief');
  });

  it('finds its places in three.js’s shaders for the relief shading', () => {
    const { fragmentShader, vertexShader, uniforms, relief } = patched({ relief: true });
    expect(uniforms.uRelief).toBe(relief);
    // even light: the surface counts as level for the scene's lights, and hands on the way it really faces
    expect(vertexShader).toContain('vFacing = objectNormal;\nif (uRelief > 0.5) objectNormal = vec3(0.0, 1.0, 0.0);');
    expect(vertexShader.indexOf('vFacing = objectNormal;')).toBeGreaterThan(vertexShader.indexOf('#include <beginnormal_vertex>'));
    expect(vertexShader.indexOf('vFacing = objectNormal;')).toBeLessThan(vertexShader.indexOf('#include <defaultnormal_vertex>'));
    // the shading sits on the colour, before the lights; the shadows are mended after them
    const shading = fragmentShader.indexOf('diffuseColor.rgb *= pow(reliefShade, 2.2);');
    const shadows = fragmentShader.indexOf('reflectedLight.directDiffuse = mix(unshadowed, reflectedLight.directDiffuse');
    expect(shading).toBeGreaterThan(fragmentShader.indexOf('#include <color_fragment>'));
    expect(shading).toBeLessThan(fragmentShader.indexOf('#include <lights_physical_fragment>'));
    expect(shadows).toBeGreaterThan(fragmentShader.indexOf('#include <lights_fragment_end>'));
    expect(shadows).toBeLessThan(fragmentShader.indexOf('vec3 totalDiffuse = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse;'));
  });

  it('uses the names three.js’s lighting code has', () => {
    // if an update of three.js renames one of these, the shader would no longer compile
    expect(ShaderChunk.beginnormal_vertex).toContain('vec3 objectNormal = vec3( normal );');
    expect(ShaderChunk.lights_fragment_begin).toContain('vec3 geometryNormal = normal;');
    expect(ShaderChunk.lights_pars_begin).toContain('uniform DirectionalLight directionalLights[ NUM_DIR_LIGHTS ];');
    expect(ShaderChunk.lights_physical_fragment).toContain('material.diffuseContribution =');
    expect(ShaderChunk.lights_physical_pars_fragment).toContain('BRDF_Lambert( material.diffuseContribution )');
    expect(ShaderChunk.common).toContain('vec3 BRDF_Lambert(');
  });

  it('shades with the numbers of the hillshade, lit from the north-west', () => {
    const { fragmentShader } = patched({ relief: true });
    // toward the light in the scene's axes: x east, y up, z south
    expect(fragmentShader).toContain(`vec3(${LIGHT[0]}, ${LIGHT[2]}, ${-LIGHT[1]})`);
    expect(LIGHT[0]).toBe(-0.5);
    expect(-LIGHT[1]).toBe(-0.5);
    expect(fragmentShader).toContain(`${SHADE_DARK} * tanh(${SHADE_DARK_GAIN} * (reliefLight - 1.0))`);
    expect(fragmentShader).toContain(`${SHADE_LIGHT} * tanh(${SHADE_LIGHT_GAIN} * (reliefLight - 1.0))`);
  });

  it('compiles apart from the plain materials', () => {
    expect(new Set([patched({ relief: true }).key, patched({ relief: false }).key, patched({ relief: false, majorOnly: true }).key]).size).toBe(3);
  });
});
