import { describe, expect, it } from 'vitest';
import { QUALITY } from '../../src/quality';
import {
  ATLAS_SIDE_PX, atlasBytes, atlasLayout, FRAME_PX, meshVariants, MIN_FRAME_PX, meshTextureBytes, TREE_PLANS, TREE_TEXTURE_CAP_BYTES, treeFrameTriangles,
  treeTextureBytes,
} from '../../src/forest/trees/textureMemory';
import { TREE_VARIANTS, IMPOSTOR_TRIANGLES } from '../../src/forest/trees/variants';

describe('tree texture memory', () => {
  it('counts an atlas as RGBA8 plus RG8 texels, and R8 at half size, mip levels down to a spruce\'s frames of MIN_FRAME_PX', () => {
    expect(ATLAS_SIDE_PX).toBe(8 * FRAME_PX);
    const sum = (sides: number[]) => sides.reduce((s, n) => s + n * n, 0);
    // One spruce from the full-size level: 1024², 512², 256², 128², 64² (frames of 128 down to 8 px); the depth
    // texture from 512² down to 64².
    const full = sum([1024, 512, 256, 128, 64]) * 6 + sum([512, 256, 128, 64]) * 1;
    expect(atlasBytes([0], 0)).toBe(full);
    expect(atlasBytes([0, 1, 2], 0)).toBe(3 * full);
    // The bare tree's strip: as wide, a quarter as high (16 x 4 frames of 64 px).
    const bare = [1024, 512, 256, 128, 64].reduce((s, n) => s + n * (n / 4), 0) * 6 + [512, 256, 128, 64].reduce((s, n) => s + n * (n / 4), 0);
    expect(atlasBytes([3], 0)).toBe(bare);
    expect(atlasBytes([0, 3], 0)).toBe(full + bare);
    // From the half-size level: 512² down to 64², and 256² down to 64².
    expect(atlasBytes([0], 1)).toBe(sum([512, 256, 128, 64]) * 6 + sum([256, 128, 64]));
    expect(FRAME_PX >> 4).toBe(MIN_FRAME_PX);
    expect(atlasLayout([0, 3, 1])).toEqual({
      strips: [{ y: 0, height: 1024, cols: 8, rows: 8 }, { y: 1024, height: 256, cols: 16, rows: 4 }, { y: 1280, height: 1024, cols: 8, rows: 8 }],
      height: 2304,
    });
  });

  it("keeps the bare tree's frames at FRAME_PX / 2 when the atlas comes from its half-size level: laid out 8 x 8 there", () => {
    expect(atlasLayout([0, 3], 1)).toEqual({
      strips: [{ y: 0, height: 1024, cols: 8, rows: 8 }, { y: 1024, height: 1024, cols: 8, rows: 8 }],
      height: 2048,
    });
    // As much as a spruce's strip there; at level 0 its 16 x 4 strip holds frames of the same size.
    expect(atlasBytes([3], 1)).toBe(atlasBytes([0], 1));
    expect(atlasLayout([3], 0).strips[0].cols * (FRAME_PX >> 1)).toBe(ATLAS_SIDE_PX);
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
      .toEqual([28_892_159, 20_163_583, 4_874_239]);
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

  it("the cap's cards, view and shadow, fit the 35 % terrain and trees leave after the terrain", () => {
    for (const q of ['low', 'medium', 'high'] as const) {
      const p = TREE_PLANS[q];
      const cards = QUALITY[q].treeCap * IMPOSTOR_TRIANGLES * 2;
      const middle = p.middle ? p.middle.cap * TREE_VARIANTS[p.middle.variant].triangles : 0;
      // Together (75 %) less the terrain's most (40 %). The meshes and near cards at their caps do not fit beside them
      // (low: 186k triangles of meshes): at run time the frame's room is shared, the meshes scaled to what the far cards
      // leave and the reach brought in for them (forestView.ts roomPlan, fit; tests/unit/terrainBudget.test.ts checks the
      // sum all day on real data, and forestView.test.ts against a set room).
      expect(cards).toBeLessThanOrEqual(0.35 * QUALITY[q].budget.triangles);
      expect(treeFrameTriangles(q, p.meshTriangles, p.middle)).toBe(cards + p.meshTriangles + middle);
      if (p.meshes.length > 0) {
        // Room for a sensible number of the largest mesh: at least 120 at high (the bare tree's full mesh is only
        // drawn above the swap size now; its pruned mesh below that has its own cap).
        const largest = Math.max(...p.meshes.map((v) => TREE_VARIANTS[v].triangles));
        expect(p.meshTriangles / largest).toBeGreaterThanOrEqual(q === 'high' ? 120 : 40);
      }
    }
  });

  it("gives every quality the bare tree's pruned mesh with a hard cap, and near cards only at high and medium", () => {
    for (const q of ['low', 'medium', 'high'] as const) {
      const p = TREE_PLANS[q];
      expect(p.middle).not.toBeNull();
      expect(TREE_VARIANTS[p.middle!.variant].middleOf).toBe(p.impostors.find((v) => TREE_VARIANTS[v].kind === 'bare'));
      expect(meshVariants(p)).toEqual([...p.meshes, p.middle!.variant]);
    }
    expect([TREE_PLANS.high.middle!.cap, TREE_PLANS.medium.middle!.cap, TREE_PLANS.low.middle!.cap]).toEqual([250, 200, 150]);
    expect([TREE_PLANS.high.nearCards, TREE_PLANS.medium.nearCards, TREE_PLANS.low.nearCards]).toEqual([true, true, false]);
    expect([TREE_PLANS.high.nearCap, TREE_PLANS.medium.nearCap, TREE_PLANS.low.nearCap]).toEqual([1000, 600, 0]);
  });
});
