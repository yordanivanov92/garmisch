import { DataTexture, DoubleSide, FrontSide, ShaderLib, type Material } from 'three';
import { describe, expect, it } from 'vitest';
import {
  createTreeImpostorDepthMaterial, createTreeImpostorMaterial, createTreeMeshMaterial, createTreeUniforms, SURFACE_GLSL,
  spruceTopView, treeAlbedoOf, TREE_SNOW_DEFAULT, TREE_SNOW_SPREAD,
} from '../../src/forest/trees/treeMaterials';
import { atlasLayout } from '../../src/forest/trees/textureMemory';

const tex = () => new DataTexture(new Uint8Array(4), 1, 1);
const atlas = {
  a: tex(), b: tex(), c: tex(), spheres: [{ centreY: 0.5, radius: 0.5 }, { centreY: 0.45, radius: 0.55 }], walk: [true, false],
  layout: atlasLayout([0, 3]),
};

describe('tree materials', () => {
  it('starts the snow at 0.5 with a ±0.2 spread per tree, shared by every material', () => {
    const u = createTreeUniforms();
    expect(TREE_SNOW_DEFAULT).toBe(0.5);
    expect(TREE_SNOW_SPREAD).toBe(0.2);
    expect(u.uTreeSnow.value).toBe(0.5);
    // Snow whitens albedo only (no emissive term), so it takes shade and dusk like the ground.
    expect(SURFACE_GLSL).not.toMatch(/emissive/i);
  });

  it('decodes a filtered needle/bark mix as a mix of the two colours, never as a brighter bark', () => {
    const u = createTreeUniforms();
    // The decode the shaders use: brightness times the needle/bark mix, no threshold.
    expect(SURFACE_GLSL).toContain('return bright * mix(uTreeBark, uTreeNeedle, needle);');
    expect(SURFACE_GLSL).not.toMatch(/>= 0\.5/);
    // Any texel blend (supersampling, bilinear filtering, mip levels) of a needle texel and a bark texel mixes both
    // channels linearly. Decoded, its brightness lies between the two texels' and its hue between needle and bark:
    // never redder than bark, never a bark brighter than both. (The single code decoded a half needle, half bark blend
    // as pure bark at up to 1.5 times its brightness: the red-brown specks.)
    const redness = (c: number[]) => c[0] / (c[0] + c[1] + c[2]);
    const [rb, rn] = [redness(treeAlbedoOf(u, 1, 0)), redness(treeAlbedoOf(u, 1, 1))];
    for (let nb = 0.3; nb <= 1; nb += 0.1) {
      for (let bb = 0.2; bb < 2; bb += 0.15) {
        for (let t = 0; t <= 1; t += 0.05) {
          const bright = nb * t + bb * (1 - t);
          const mix = treeAlbedoOf(u, bright, t);
          expect(bright).toBeGreaterThanOrEqual(Math.min(nb, bb) - 1e-9);
          expect(bright).toBeLessThanOrEqual(Math.max(nb, bb) + 1e-9);
          expect(redness(mix)).toBeLessThanOrEqual(rb + 1e-9);
          expect(redness(mix)).toBeGreaterThanOrEqual(rn - 1e-9);
          // The colour is the brightness times the needle/bark mix.
          const unit = treeAlbedoOf(u, 1, t);
          for (let k = 0; k < 3; k++) expect(mix[k]).toBeCloseTo(bright * unit[k], 12);
        }
      }
    }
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
      createTreeImpostorMaterial(u, atlas, undefined, true).customProgramCacheKey(), createTreeImpostorDepthMaterial(atlas).customProgramCacheKey()];
    expect(new Set(keys).size).toBe(4);
  });

  /** Runs a material's onBeforeCompile on three's own shader source, as the renderer would. */
  function compiled(m: Material, lib: 'standard' | 'depth'): { vertexShader: string; fragmentShader: string } {
    const shader = { vertexShader: ShaderLib[lib].vertexShader, fragmentShader: ShaderLib[lib].fragmentShader, uniforms: {}, defines: m.defines };
    m.onBeforeCompile(shader as never, null as never);
    return shader;
  }

  it('hooks every chunk it means to, and reads the forest\'s instanceColor as shade only, not as a colour', () => {
    const u = createTreeUniforms();
    const hook = { pars: 'uniform float uHookPars;', vertex: 'transformed *= uHookScale;', uniforms: {}, key: '-h' };
    const mesh = compiled(createTreeMeshMaterial(u, { needleMask: tex(), bark: tex() }, { centreY: 0.5, radius: 0.5 }, hook), 'standard');
    const card = compiled(createTreeImpostorMaterial(u, atlas, hook), 'standard');
    const near = compiled(createTreeImpostorMaterial(u, atlas, hook, true), 'standard');
    const depth = compiled(createTreeImpostorDepthMaterial(atlas, hook), 'depth');
    for (const s of [mesh, card, near, depth]) {
      expect(s.vertexShader).toContain('uHookPars');
      expect(s.vertexShader).toContain('transformed *= uHookScale');
      // The shrink hook comes after the tree's own position is set.
      const own = s.vertexShader.includes('vec3 transformed = treeCardPos') ? 'vec3 transformed = treeCardPos' : '#include <begin_vertex>';
      expect(s.vertexShader.indexOf(own)).toBeGreaterThanOrEqual(0);
      expect(s.vertexShader.indexOf('transformed *= uHookScale')).toBeGreaterThan(s.vertexShader.indexOf(own));
    }
    for (const s of [mesh, card, near]) {
      expect(s.vertexShader).not.toContain('#include <color_vertex>');
      expect(s.vertexShader).toContain('vTreeShade = instanceColor.g');
      expect(s.fragmentShader).not.toContain('#include <color_fragment>');
      expect(s.fragmentShader).not.toContain('#include <map_fragment>');
      expect(s.fragmentShader).toContain('treeSnowy(');
    }
    expect(depth.fragmentShader).not.toContain('#include <alphatest_fragment>');
    // The card's normals go to view space through the tree's matrix once (it holds the model matrix already).
    expect(card.vertexShader).toContain('vTreeToView = mat3(viewMatrix) * transpose(inverse(mat3(treeW)));');
    // The near cards write the depth of the point shown, so the ground cuts the tree where it cuts the mesh.
    expect(near.fragmentShader).toContain('gl_FragDepth');
  });

  it('caps the far cards and the shadow pass: read on the plane, two textures (shadow: one) per frame, no depth written', () => {
    const u = createTreeUniforms();
    const far = compiled(createTreeImpostorMaterial(u, atlas), 'standard').fragmentShader;
    const near = compiled(createTreeImpostorMaterial(u, atlas, undefined, true), 'standard').fragmentShader;
    const shadow = compiled(createTreeImpostorDepthMaterial(atlas), 'depth').fragmentShader;
    const reads = (s: string, t: string) => s.split(`textureGrad(${t}`).length - 1;
    // In the loop over the (at most 4) frames: the far card reads A and B once each, the shadow pass A only.
    expect([reads(far, 'uTreeAtlasA'), reads(far, 'uTreeAtlasB'), reads(far, 'uTreeAtlasC')]).toEqual([1, 1, 0]);
    expect([reads(shadow, 'uTreeAtlasA'), reads(shadow, 'uTreeAtlasB'), reads(shadow, 'uTreeAtlasC')]).toEqual([1, 0, 0]);
    expect(far).toMatch(/for \(int k = 0; k < 4; k\+\+\)/);
    // Neither writes gl_FragDepth, so the early depth test keeps running; nor do they walk.
    for (const s of [far, shadow]) { expect(s).not.toContain('gl_FragDepth'); expect(s).not.toContain('uTreeAtlasC'); }
    // The near card walks (two steps), checks the hit, and for a bare tree reads the depth once more: C four times in
    // the source, at most three of them per frame (a spruce never takes the last).
    expect(reads(near, 'uTreeAtlasC')).toBe(3);
    expect([reads(near, 'uTreeAtlasA'), reads(near, 'uTreeAtlasB')]).toEqual([1, 1]);
  });

  it('draws only in its dither window, and an empty window collapses the instance in the view (the shadow keeps it)', () => {
    const u = createTreeUniforms();
    const mesh = compiled(createTreeMeshMaterial(u, { needleMask: tex(), bark: tex() }, { centreY: 0.5, radius: 0.5 }), 'standard');
    const card = compiled(createTreeImpostorMaterial(u, atlas), 'standard');
    const depth = compiled(createTreeImpostorDepthMaterial(atlas), 'depth');
    for (const s of [mesh, card]) {
      expect(s.vertexShader).toContain('attribute vec3 treeInstance;');
      expect(s.vertexShader).toContain('if (treeInstance.y >= treeInstance.z) transformed = vec3(0.0);');
      expect(s.fragmentShader).toContain('if (!treeInWindow(vTreeWindow)) discard;');
    }
    expect(depth.vertexShader).not.toContain('treeInstance.y >= treeInstance.z');
    expect(depth.fragmentShader).not.toContain('treeInWindow');
  });
});

describe('spruce snow seen from above', () => {
  it('goes by the camera\'s tilt alone, the same for every tree in a frame: none up to 60°, all of it from 85°, smooth between', () => {
    expect(spruceTopView(12)).toBe(0);
    expect(spruceTopView(60)).toBe(0);
    expect(spruceTopView(85)).toBe(1);
    expect(spruceTopView(90)).toBe(1);
    let last = 0;
    for (let t = 60; t <= 85; t += 0.5) { const v = spruceTopView(t); expect(v).toBeGreaterThanOrEqual(last); last = v; }
    // No per-pixel view direction in the needles' snow: the cards and the meshes read the uniform.
    const mesh = createTreeUniforms();
    expect(mesh.uTreeTopView.value).toBe(0);
  });
});
