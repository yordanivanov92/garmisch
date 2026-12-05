import { describe, expect, it } from 'vitest';
import {
  drawn, planTreeLevels, TREE_MIDDLE_BAND, TREE_MIDDLE_PX, TREE_NEAR_BAND, TREE_NEAR_SHARE, TREE_PLAN_HOLD, TREE_SWAP_BAND,
  TREE_MIDDLE_STEEP_PITCH, TREE_MIDDLE_STEEP_PX, TREE_SWAP_MIN_PX, treeLevels, treeMiddleMinPx, type TreeCandidate, type TreeLevelPlan, type TreeLevels, type TreeLevelSizes, type TreeLevelState,
} from '../../src/forest/trees/levels';
import { TREE_PLANS, type TreePlan } from '../../src/forest/trees/textureMemory';
import { TREE_VARIANTS } from '../../src/forest/trees/variants';

const KEYS = ['mesh', 'middle', 'near', 'far'] as const;
const spruce: TreeLevelSizes = { swapPx: 300, middlePx: null, nearPx: TREE_NEAR_SHARE * 300 };
const bare: TreeLevelSizes = { swapPx: 300, middlePx: TREE_MIDDLE_PX, nearPx: TREE_NEAR_SHARE * TREE_MIDDLE_PX };
const lowSpruce: TreeLevelSizes = { swapPx: 400, middlePx: null, nearPx: null };
const lowBare: TreeLevelSizes = { swapPx: Infinity, middlePx: 140, nearPx: null };
const noMesh: TreeLevelSizes = { swapPx: Infinity, middlePx: null, nearPx: TREE_NEAR_SHARE * 300 };
const PRUNED_TRIANGLES = TREE_VARIANTS[4].triangles;

/** The windows split [0, 1) exactly: in order far, near, middle, mesh, each starting where the last ends. */
function expectPartition(l: TreeLevels): void {
  expect(l.far[0]).toBe(0);
  expect(l.far[1]).toBe(l.near[0]);
  expect(l.near[1]).toBe(l.middle[0]);
  expect(l.middle[1]).toBe(l.mesh[0]);
  expect(l.mesh[1]).toBe(1);
  for (const k of KEYS) expect(l[k][1]).toBeGreaterThanOrEqual(l[k][0]);
}

/** A deterministic stand: `n` trees, sizes uniform in [lo, hi] px, a share `bareShare` of them bare, the rest these spruces. */
function stand(n: number, lo: number, hi: number, bareShare: number, spruces: readonly number[], seed = 7): TreeCandidate[] {
  let s = seed;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: n }, () => {
    const px = lo + (hi - lo) * rnd();
    const u = rnd();
    return { px, variant: u < bareShare ? 3 : spruces[Math.floor(((u - bareShare) / (1 - bareShare)) * spruces.length) % spruces.length] };
  });
}
const sprucesOf = (plan: TreePlan) => plan.meshes.filter((v) => TREE_VARIANTS[v].kind === 'spruce');

interface Counts { near: number; far: number; mesh: number; middle: number; meshTriangles: number; levels: TreeLevels[] }
function count(trees: readonly TreeCandidate[], p: TreeLevelPlan): Counts {
  const levels = trees.map((t) => treeLevels(t.px, p.sizes[t.variant]));
  const c: Counts = { near: 0, far: 0, mesh: 0, middle: 0, meshTriangles: 0, levels };
  levels.forEach((l, i) => {
    if (drawn(l.near)) c.near++;
    if (drawn(l.far)) c.far++;
    if (drawn(l.middle)) c.middle++;
    if (drawn(l.mesh)) { c.mesh++; c.meshTriangles += TREE_VARIANTS[trees[i].variant].triangles; }
  });
  return c;
}

/** Every cap of the plan holds, and the frame stays within its triangle bound. */
function expectCaps(plan: TreePlan, c: Counts, p: TreeLevelPlan): void {
  expect(c.near).toBeLessThanOrEqual(plan.nearCap);
  expect(c.middle).toBeLessThanOrEqual(plan.middle!.cap);
  expect(c.meshTriangles).toBeLessThanOrEqual(p.meshBudget);
  expect(c.meshTriangles + c.middle * PRUNED_TRIANGLES).toBeLessThanOrEqual(plan.meshTriangles + plan.middle!.cap * PRUNED_TRIANGLES);
}

describe('tree levels', () => {
  it('splits [0, 1) exactly between the representations at every size, for every kind of tree', () => {
    for (const s of [spruce, bare, lowSpruce, lowBare, noMesh, { swapPx: 110, middlePx: 100, nearPx: 60 }, { swapPx: 300, middlePx: 320, nearPx: 250 }]) {
      for (let px = 1; px < 2000; px *= 1.01) expectPartition(treeLevels(px, s));
    }
  });

  it('changes smoothly with size: no window moves by more than a few per cent per 1 % of size', () => {
    for (const s of [spruce, bare, lowSpruce, lowBare]) {
      let prev = treeLevels(1, s);
      for (let px = 1.01; px < 2000; px *= 1.01) {
        const l = treeLevels(px, s);
        for (const k of KEYS) for (const e of [0, 1] as const) expect(Math.abs(l[k][e] - prev[k][e])).toBeLessThan(0.2);
        prev = l;
      }
    }
  });

  it('draws a spruce as its mesh above the swap band, a near card below it, a far card below the near band', () => {
    const near = spruce.nearPx!;
    const only = (px: number) => KEYS.filter((k) => drawn(treeLevels(px, spruce)[k]));
    expect(only(300 * (1 + TREE_SWAP_BAND) + 1)).toEqual(['mesh']);
    expect(only(300)).toEqual(['mesh', 'near']);
    expect(only(300 * (1 - TREE_SWAP_BAND) - 1)).toEqual(['near']);
    expect(only(near)).toEqual(['near', 'far']);
    expect(only(near * (1 - TREE_NEAR_BAND) - 1)).toEqual(['far']);
  });

  it('draws the bare tree as its full mesh, then its pruned mesh down to the middle size, then a card over a wider band', () => {
    const near = bare.nearPx!;
    const only = (px: number) => KEYS.filter((k) => drawn(treeLevels(px, bare)[k]));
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
    for (let px = 1; px < 2000; px *= 1.1) expect(drawn(treeLevels(px, lowSpruce).near)).toBe(false);
    for (let px = 1; px < 5000; px *= 1.1) expect(drawn(treeLevels(px, noMesh).mesh)).toBe(false);
    expect(drawn(treeLevels(1000, noMesh).near)).toBe(true);
    // The bare tree at low (no full mesh): its pruned mesh at any size above its middle size.
    expect(KEYS.filter((k) => drawn(treeLevels(5000, lowBare)[k]))).toEqual(['middle']);
  });
});

describe('planTreeLevels', () => {
  const high = TREE_PLANS.high;
  const medium = TREE_PLANS.medium;
  const low = TREE_PLANS.low;

  it('a dense stand of 5,000 candidates: exactly the near cap, the largest cards on screen', () => {
    for (const plan of [high, medium]) {
      const trees = stand(5000, 50, 400, 0.15, sprucesOf(plan));
      const p = planTreeLevels(trees, plan, null);
      const c = count(trees, p);
      expect(c.near).toBe(plan.nearCap);
      expectCaps(plan, c, p);
      // The largest first: no tree drawn only as a far card is larger than one drawn only as cards with a near one.
      const card = (l: TreeLevels) => !drawn(l.mesh) && !drawn(l.middle);
      const nearPx = trees.filter((_, i) => card(c.levels[i]) && drawn(c.levels[i].near)).map((t) => t.px);
      const farOnly = trees.filter((_, i) => card(c.levels[i]) && !drawn(c.levels[i].near)).map((t) => t.px);
      expect(Math.max(...farOnly)).toBeLessThan(Math.min(...nearPx));
      // Every tree is drawn by something.
      for (const l of c.levels) expect(KEYS.some((k) => drawn(l[k]))).toBe(true);
    }
  });

  it('near cards only above TREE_NEAR_SHARE of the swap size, even where the cap does not bind', () => {
    const trees = stand(300, 50, 400, 0, sprucesOf(high));
    const p = planTreeLevels(trees, high, null);
    expect(p.state.nearCapPx).toBe(0);
    expect(p.sizes[0].nearPx).toBeCloseTo(TREE_NEAR_SHARE * p.state.swapPx);
    const c = count(trees, p);
    trees.forEach((t, i) => { if (t.px < TREE_NEAR_SHARE * p.state.swapPx * (1 - TREE_NEAR_BAND)) expect(drawn(c.levels[i].near)).toBe(false); });
  });

  it('gives the pruned slots to the largest bare trees, at most the cap; the rest go to their cards', () => {
    for (const plan of [high, medium, low]) {
      const trees = stand(5000, 30, 400, 0.3, sprucesOf(plan));
      const p = planTreeLevels(trees, plan, null);
      const c = count(trees, p);
      expectCaps(plan, c, p);
      expect(p.state.middlePx).toBeGreaterThan(TREE_MIDDLE_PX);
      const bareTrees = trees.map((t, i) => ({ t, l: c.levels[i] })).filter(({ t }) => t.variant === 3);
      const pruned = bareTrees.filter(({ l }) => drawn(l.middle)).map(({ t }) => t.px);
      const cardOnly = bareTrees.filter(({ l }) => !drawn(l.middle) && !drawn(l.mesh)).map(({ t }) => t.px);
      expect(pruned.length).toBeGreaterThan(plan.middle!.cap * 0.8);
      expect(Math.max(...cardOnly)).toBeLessThan(Math.min(...pruned));
    }
  });

  it('pools the pruned allowance: with no bare tree in view the full meshes get every pruned slot', () => {
    for (const plan of [high, medium, low]) {
      const spruces = stand(3000, 40, 900, 0, sprucesOf(plan));
      const withBare = stand(3000, 40, 900, 0.15, sprucesOf(plan));
      const a = planTreeLevels(spruces, plan, null);
      const b = planTreeLevels(withBare, plan, null);
      const ca = count(spruces, a);
      const cb = count(withBare, b);
      expect(a.meshBudget).toBe(plan.meshTriangles + plan.middle!.cap * PRUNED_TRIANGLES);
      // With 450 bare trees, mostly large, every slot is held.
      expect(b.meshBudget).toBe(plan.meshTriangles);
      expectCaps(plan, ca, a);
      expectCaps(plan, cb, b);
      // The pooled triangles are spent, and the spruces' swap is lower without the bare trees.
      expect(ca.meshTriangles).toBeGreaterThan(a.meshBudget - 2 * TREE_VARIANTS[2].triangles);
      expect(a.state.swapPx).toBeLessThan(b.state.swapPx);
    }
  });

  it('never swaps below TREE_SWAP_MIN_PX, nor puts the middle size below TREE_MIDDLE_PX (or the floor asked for)', () => {
    const few = [{ px: 150, variant: 0 }, { px: 90, variant: 3 }];
    const p = planTreeLevels(few, high, null);
    expect(p.state.swapPx).toBe(TREE_SWAP_MIN_PX);
    expect(p.state.middlePx).toBe(TREE_MIDDLE_PX);
    expect(planTreeLevels(few, high, null, { middleMinPx: 60 }).state.middlePx).toBe(60);
  });

  it('keeps the pruned mesh down to TREE_MIDDLE_STEEP_PX in a steep view, eased in with the pitch', () => {
    expect(treeMiddleMinPx(20)).toBe(TREE_MIDDLE_PX);
    expect(treeMiddleMinPx(TREE_MIDDLE_STEEP_PITCH[0])).toBe(TREE_MIDDLE_PX);
    expect(treeMiddleMinPx(TREE_MIDDLE_STEEP_PITCH[1])).toBe(TREE_MIDDLE_STEEP_PX);
    expect(treeMiddleMinPx(90)).toBe(TREE_MIDDLE_STEEP_PX);
    let prev = treeMiddleMinPx(0);
    for (let p = 0.5; p <= 90; p += 0.5) {
      const m = treeMiddleMinPx(p);
      expect(m).toBeLessThanOrEqual(prev);
      expect(prev - m).toBeLessThan(2);
      prev = m;
    }
  });

  it('holds its boundaries while a count hovers: a bare tree in and out of view moves the swap once, up, then not at all', () => {
    const base = stand(3000, 40, 900, 0, sprucesOf(high));
    // Bare trees that hold pruned slots, the last at the edge of the view: in and out every frame.
    const bareIn = [...base, ...Array.from({ length: 40 }, (_, i) => ({ px: 150 + i, variant: 3 }))];
    const bareOut = bareIn.slice(0, -1);
    let state: TreeLevelState | null = null;
    const swaps: number[] = [];
    const shares: number[][] = [];
    for (let f = 0; f < 120; f++) {
      const trees = f % 2 ? bareIn : bareOut;
      const p = planTreeLevels(trees, high, state, { dt: 1 / 60 });
      expectCaps(high, count(trees, p), p);
      state = p.state;
      swaps.push(p.state.swapPx);
      shares.push(base.map((t) => { const l = treeLevels(t.px, p.sizes[t.variant]); return l.mesh[1] - l.mesh[0]; }));
    }
    expect(swaps[1]).toBeGreaterThan(swaps[0]);
    // After that one rise, no change: no spruce's mesh share moves.
    expect(new Set(swaps.slice(1)).size).toBe(1);
    for (let f = 2; f < shares.length; f++) expect(shares[f]).toEqual(shares[1]);
  });

  it('eases a boundary down when room comes free, and keeps it within TREE_PLAN_HOLD of the need', () => {
    const close = stand(3000, 40, 900, 0, sprucesOf(high));
    const away = close.map((t) => ({ ...t, px: t.px * 0.5 }));
    let state = planTreeLevels(close, high, null).state;
    const need = planTreeLevels(away, high, null).state.swapPx;
    const first = planTreeLevels(away, high, state, { dt: 1 / 60 });
    // One frame after the trees halve, the swap has hardly moved (it eases), and the caps hold.
    expect(first.state.swapPx).toBeGreaterThan(state.swapPx * 0.98);
    expectCaps(high, count(away, first), first);
    for (let f = 0; f < 600; f++) state = planTreeLevels(away, high, state, { dt: 1 / 60 }).state;
    expect(state.swapPx).toBeGreaterThanOrEqual(need);
    expect(state.swapPx).toBeLessThanOrEqual(need * (1 + TREE_PLAN_HOLD) + 1e-9);
  });

  it('a card just past the near cap does not pop: as it grows past its neighbours its share moves a little a step', () => {
    let farLeft = 1;
    const trees = stand(5000, 50, 400, 0, sprucesOf(high));
    const first = planTreeLevels(trees, high, null);
    let state = first.state;
    const nearOf = (l: TreeLevels) => l.near[1] - l.near[0];
    // The largest card left far, grown 1 % a step until it is well inside the near set.
    const c0 = count(trees, first);
    const k = trees.map((t, i) => ({ t, i })).filter(({ i }) => !drawn(c0.levels[i].near) && drawn(c0.levels[i].far))
      .sort((a, b) => b.t.px - a.t.px)[0].i;
    const moving = trees.map((t) => ({ ...t }));
    let prevAll = c0.levels.map(nearOf);
    expect(prevAll[k]).toBe(0);
    for (let step = 0; step < 40; step++) {
      moving[k].px *= 1.01;
      const p = planTreeLevels(moving, high, state, { dt: 1 / 60 });
      state = p.state;
      const c = count(moving, p);
      expectCaps(high, c, p);
      farLeft = Math.min(farLeft, c.levels[k].far[1]);
      // It, and every other tree, moves a little (the boundary moves by the gap between neighbours).
      const all = c.levels.map(nearOf);
      for (let i = 0; i < all.length; i++) expect(Math.abs(all[i] - prevAll[i])).toBeLessThan(0.15);
      prevAll = all;
    }
    // It went all the way into the near set (and then on to its mesh).
    expect(farLeft).toBe(0);
  });

  it('low: no near cards, the bare tree pruned without a full mesh, 150 slots', () => {
    expect(low.middle!.cap).toBe(150);
    const trees = stand(2000, 30, 500, 0.2, sprucesOf(low));
    const p = planTreeLevels(trees, low, null);
    const c = count(trees, p);
    expect(c.near).toBe(0);
    expectCaps(low, c, p);
    expect(p.sizes[3].swapPx).toBe(Infinity);
  });
});
