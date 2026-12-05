import { DataTexture, DoubleSide, FrontSide, ShaderLib, type Material } from 'three';
import { describe, expect, it } from 'vitest';
import {
  createTreeImpostorDepthMaterial, createTreeImpostorMaterial, createTreeMeshMaterial, createTreeUniforms, SURFACE_GLSL,
  TREE_SNOW_DEFAULT, TREE_SNOW_SPREAD,
} from '../../src/forest/trees/treeMaterials';

const tex = () => new DataTexture(new Uint8Array(4), 1, 1);
const atlas = { a: tex(), b: tex(), spheres: [{ centreY: 0.5, radius: 0.5 }, { centreY: 0.45, radius: 0.55 }] };

describe('tree materials', () => {
  it('starts the snow at 0.5 with a ±0.2 spread per tree, shared by every material', () => {
    const u = createTreeUniforms();
    expect(TREE_SNOW_DEFAULT).toBe(0.5);
    expect(TREE_SNOW_SPREAD).toBe(0.2);
    expect(u.uTreeSnow.value).toBe(0.5);
    // Snow whitens albedo only (no emissive term), so it takes shade and dusk like the ground.
    expect(SURFACE_GLSL).not.toMatch(/emissive/i);
  });

  it('keeps the impostor card in the shadow pass: three culls by the view material\'s shadowSide there', () => {
    const m = createTreeImpostorMaterial(createTreeUniforms(), atlas);
    expect(m.side).toBe(FrontSide);
    expect(m.shadowSide).toBe(DoubleSide);
    expect(m.alphaToCoverage).toBe(true);
    expect(createTreeImpostorDepthMaterial(atlas).side).toBe(DoubleSide);
  });

  it('draws needle cards from both sides, alpha to coverage, and keys each program apart', () => {
    const u = createTreeUniforms();
    const mesh = createTreeMeshMaterial(u, { needleMask: tex(), bark: tex() }, { centreY: 0.5, radius: 0.5 });
    expect(mesh.side).toBe(DoubleSide);
    expect(mesh.alphaToCoverage).toBe(true);
    const keys = [mesh.customProgramCacheKey(), createTreeImpostorMaterial(u, atlas).customProgramCacheKey(),
      createTreeImpostorDepthMaterial(atlas).customProgramCacheKey()];
    expect(new Set(keys).size).toBe(3);
  });

  /** Runs a material's onBeforeCompile on three's own shader source, as the renderer would. */
  function compiled(m: Material, lib: 'standard' | 'depth'): { vertexShader: string; fragmentShader: string } {
    const shader = { vertexShader: ShaderLib[lib].vertexShader, fragmentShader: ShaderLib[lib].fragmentShader, uniforms: {} };
    m.onBeforeCompile(shader as never, null as never);
    return shader;
  }

  it('hooks every chunk it means to, and reads the forest\'s instanceColor as shade only, not as a colour', () => {
    const u = createTreeUniforms();
    const hook = { pars: 'uniform float uHookPars;', vertex: 'transformed *= uHookScale;', uniforms: {}, key: '-h' };
    const mesh = compiled(createTreeMeshMaterial(u, { needleMask: tex(), bark: tex() }, { centreY: 0.5, radius: 0.5 }, hook), 'standard');
    const card = compiled(createTreeImpostorMaterial(u, atlas, hook), 'standard');
    const depth = compiled(createTreeImpostorDepthMaterial(atlas, hook), 'depth');
    for (const s of [mesh, card, depth]) {
      expect(s.vertexShader).toContain('uHookPars');
      expect(s.vertexShader).toContain('transformed *= uHookScale');
      // The shrink hook comes after the tree's own position is set.
      const own = s.vertexShader.includes('vec3 transformed = treeCardPos') ? 'vec3 transformed = treeCardPos' : '#include <begin_vertex>';
      expect(s.vertexShader.indexOf(own)).toBeGreaterThanOrEqual(0);
      expect(s.vertexShader.indexOf('transformed *= uHookScale')).toBeGreaterThan(s.vertexShader.indexOf(own));
    }
    for (const s of [mesh, card]) {
      expect(s.vertexShader).not.toContain('#include <color_vertex>');
      expect(s.vertexShader).toContain('vTreeShade = instanceColor.g');
      expect(s.fragmentShader).not.toContain('#include <color_fragment>');
      expect(s.fragmentShader).not.toContain('#include <map_fragment>');
      expect(s.fragmentShader).toContain('treeSnowy(');
    }
    expect(depth.fragmentShader).not.toContain('#include <alphatest_fragment>');
  });
});
