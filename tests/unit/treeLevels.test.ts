import { describe, expect, it } from 'vitest';
import {
  drawn, nearPx, TREE_MIDDLE_BAND, TREE_MIDDLE_PX, TREE_NEAR_BAND, TREE_NEAR_SHARE, TREE_SWAP_BAND, treeLevels, type TreeLevels,
  type TreeLevelSizes,
} from '../../src/forest/trees/levels';

const KEYS = ['mesh', 'middle', 'near', 'far'] as const;
const spruce: TreeLevelSizes = { swapPx: 300, middle: false, nearCards: true };
const bare: TreeLevelSizes = { swapPx: 300, middle: true, nearCards: true };
const lowSpruce: TreeLevelSizes = { swapPx: 400, middle: false, nearCards: false };
const noMesh: TreeLevelSizes = { swapPx: Infinity, middle: false, nearCards: true };

/** The windows split [0, 1) exactly: in order far, near, middle, mesh, each starting where the last ends. */
function expectPartition(l: TreeLevels): void {
  expect(l.far[0]).toBe(0);
  expect(l.far[1]).toBe(l.near[0]);
  expect(l.near[1]).toBe(l.middle[0]);
  expect(l.middle[1]).toBe(l.mesh[0]);
  expect(l.mesh[1]).toBe(1);
  for (const k of KEYS) expect(l[k][1]).toBeGreaterThanOrEqual(l[k][0]);
}

describe('tree levels', () => {
  it('splits [0, 1) exactly between the representations at every size, for every kind of tree', () => {
    for (const s of [spruce, bare, lowSpruce, noMesh, { swapPx: 110, middle: true, nearCards: true }]) {
      const near = nearPx(s, 300);
      for (let px = 1; px < 2000; px *= 1.01) expectPartition(treeLevels(px, s, near));
    }
  });

  it('changes smoothly with size: no window moves by more than a few per cent per 1 % of size', () => {
    for (const s of [spruce, bare, lowSpruce]) {
      const near = nearPx(s, 300);
      let prev = treeLevels(1, s, near);
      for (let px = 1.01; px < 2000; px *= 1.01) {
        const l = treeLevels(px, s, near);
        for (const k of KEYS) for (const e of [0, 1] as const) expect(Math.abs(l[k][e] - prev[k][e])).toBeLessThan(0.2);
        prev = l;
      }
    }
  });

  it('draws a spruce as its mesh above the swap band, a near card below it, a far card below the near band', () => {
    const near = nearPx(spruce, 300);
    expect(near).toBeCloseTo(TREE_NEAR_SHARE * 300);
    const only = (px: number) => KEYS.filter((k) => drawn(treeLevels(px, spruce, near)[k]));
    expect(only(300 * (1 + TREE_SWAP_BAND) + 1)).toEqual(['mesh']);
    expect(only(300)).toEqual(['mesh', 'near']);
    expect(only(300 * (1 - TREE_SWAP_BAND) - 1)).toEqual(['near']);
    expect(only(near)).toEqual(['near', 'far']);
    expect(only(near * (1 - TREE_NEAR_BAND) - 1)).toEqual(['far']);
  });

  it('draws the bare tree as its full mesh, then its pruned mesh down to TREE_MIDDLE_PX, then a card over a wider band', () => {
    const near = nearPx(bare, 300);
    expect(near).toBeCloseTo(TREE_NEAR_SHARE * TREE_MIDDLE_PX);
    const only = (px: number) => KEYS.filter((k) => drawn(treeLevels(px, bare, near)[k]));
    expect(only(340)).toEqual(['mesh']);
    expect(only(300)).toEqual(['mesh', 'middle']);
    expect(only(200)).toEqual(['middle']);
    expect(only(TREE_MIDDLE_PX)).toEqual(['middle', 'near']);
    expect(only(TREE_MIDDLE_PX * TREE_MIDDLE_BAND[0] - 1)).toEqual(['near']);
    expect(only(near)).toEqual(['near', 'far']);
    expect(only(10)).toEqual(['far']);
    // Wider than a spruce's swap band, as a share of its size.
    expect(TREE_MIDDLE_BAND[1] / TREE_MIDDLE_BAND[0]).toBeGreaterThan((1 + TREE_SWAP_BAND) / (1 - TREE_SWAP_BAND) + 0.2);
  });

  it('has no near cards where the plan has none, and a variant without a mesh is a card at every size', () => {
    const near = nearPx(lowSpruce, 400);
    for (let px = 1; px < 2000; px *= 1.1) expect(drawn(treeLevels(px, lowSpruce, near).near)).toBe(false);
    const nm = nearPx(noMesh, 300);
    expect(nm).toBeCloseTo(TREE_NEAR_SHARE * 300);
    for (let px = 1; px < 5000; px *= 1.1) expect(drawn(treeLevels(px, noMesh, nm).mesh)).toBe(false);
    expect(drawn(treeLevels(1000, noMesh, nm).near)).toBe(true);
  });
});
