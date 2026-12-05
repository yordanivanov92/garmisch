import { describe, expect, it } from 'vitest';
import { QUALITY } from '../../src/quality';
import {
  ATLAS_SIDE_PX, atlasBytes, FRAME_PX, MIN_FRAME_PX, meshTextureBytes, TREE_PLANS, TREE_TEXTURE_CAP_BYTES, treeFrameTriangles,
  treeTextureBytes,
} from '../../src/forest/trees/textureMemory';
import { TREE_VARIANTS, IMPOSTOR_TRIANGLES } from '../../src/forest/trees/variants';

describe('tree texture memory', () => {
  it('counts an atlas as RGBA8 plus R8 texels, and RG8 at half size, mip levels down to frames of MIN_FRAME_PX', () => {
    expect(ATLAS_SIDE_PX).toBe(8 * FRAME_PX);
    const sum = (sides: number[]) => sides.reduce((s, n) => s + n * n, 0);
    // One variant from the full-size level: 1024², 512², 256², 128², 64² (frames of 128 down to 8 px); the needle-ness
    // and depth texture from 512² down to 64².
    const full = sum([1024, 512, 256, 128, 64]) * 5 + sum([512, 256, 128, 64]) * 2;
    expect(atlasBytes(1, 0)).toBe(full);
    expect(atlasBytes(3, 0)).toBe(3 * full);
    // From the half-size level: 512² down to 64², and 256² down to 64².
    expect(atlasBytes(1, 1)).toBe(sum([512, 256, 128, 64]) * 5 + sum([256, 128, 64]) * 2);
    expect(FRAME_PX >> 4).toBe(MIN_FRAME_PX);
  });

  it('counts mesh textures with full mip chains: the needle mask and the bark brightness', () => {
    const chain = (n: number) => { let s = 0; for (let k = n; k >= 1; k >>= 1) s += k * k; return s; };
    expect(meshTextureBytes([0])).toBe(chain(512) + chain(256));
    expect(meshTextureBytes([0, 1, 2, 3])).toBe(chain(512) + 2 * chain(256));
    expect(meshTextureBytes([])).toBe(0);
  });

  it('keeps every quality within its fixed tree texture cap', () => {
    for (const q of ['low', 'medium', 'high'] as const) {
      const bytes = treeTextureBytes(TREE_PLANS[q]);
      expect(bytes).toBeLessThanOrEqual(TREE_TEXTURE_CAP_BYTES[q]);
    }
    expect([treeTextureBytes(TREE_PLANS.high), treeTextureBytes(TREE_PLANS.medium), treeTextureBytes(TREE_PLANS.low)])
      .toEqual([31_244_287, 23_564_287, 4_262_570]);
    expect(TREE_TEXTURE_CAP_BYTES).toEqual({ low: 12e6, medium: 24e6, high: 48e6 });
  });

  it('draws at least one spruce and the bare tree as impostors at every quality', () => {
    for (const q of ['low', 'medium', 'high'] as const) {
      const p = TREE_PLANS[q];
      expect(p.impostors.some((v) => TREE_VARIANTS[v].kind === 'spruce')).toBe(true);
      expect(p.impostors.some((v) => TREE_VARIANTS[v].kind === 'bare')).toBe(true);
      // Meshes are drawn only for variants that also have an impostor to swap with.
      for (const v of p.meshes) expect(p.impostors).toContain(v);
    }
  });

  it('fits the mesh allowance and every tree as a card, view and shadow, within half the triangle budget', () => {
    for (const q of ['low', 'medium', 'high'] as const) {
      const p = TREE_PLANS[q];
      const cards = QUALITY[q].treeCap * IMPOSTOR_TRIANGLES * 2;
      expect(cards + p.meshTriangles).toBeLessThanOrEqual(QUALITY[q].budget.triangles / 2);
      expect(treeFrameTriangles(q, p.meshTriangles)).toBe(cards + p.meshTriangles);
      if (p.meshes.length > 0) {
        // Room for a sensible number of the largest mesh: at least 150 at high.
        const largest = Math.max(...p.meshes.map((v) => TREE_VARIANTS[v].triangles));
        expect(p.meshTriangles / largest).toBeGreaterThanOrEqual(q === 'high' ? 150 : 40);
      }
    }
  });
});
