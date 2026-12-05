import { DataTexture, DoubleSide, FrontSide } from 'three';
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
});
