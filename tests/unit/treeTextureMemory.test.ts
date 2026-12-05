import { describe, expect, it } from 'vitest';
import { QUALITY } from '../../src/quality';
import {
  ATLAS_SIDE_PX, atlasBytes, FRAME_PX, MIN_FRAME_PX, meshTextureBytes, TREE_PLANS, TREE_TEXTURE_CAP_BYTES, treeFrameTriangles,
  treeTextureBytes,
} from '../../src/forest/trees/textureMemory';
import { TREE_VARIANTS, IMPOSTOR_TRIANGLES } from '../../src/forest/trees/variants';

describe('tree texture memory', () => {
  it('counts an atlas as RGBA8 plus R8 texels, mip levels down to frames of MIN_FRAME_PX', () => {
    expect(ATLAS_SIDE_PX).toBe(8 * FRAME_PX);
    // One variant from the full-size level: 1024², 512², 256², 128², 64² (frames of 128 down to 8 px).
    const texels = [1024, 512, 256, 128, 64].reduce((s, n) => s + n * n, 0);
    expect(atlasBytes(1, 0)).toBe(texels * 5);
    expect(atlasBytes(3, 0)).toBe(3 * texels * 5);
    // From the half-size level: 512² down to 64².
    expect(atlasBytes(1, 1)).toBe([512, 256, 128, 64].reduce((s, n) => s + n * n, 0) * 5);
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
