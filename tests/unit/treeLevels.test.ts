import { describe, expect, it } from 'vitest';
import {
  drawn, fadeWindow, LEVEL_FAR, LEVEL_MESH, LEVEL_MIDDLE, LEVEL_NEAR, planFloorPx, planTreeLevels, stepTreeFade, TREE_LEVEL_FADE_S,
  TREE_LEVEL_HYSTERESIS, treeLevelOf, type TreeLevelFade, TREE_MIDDLE_BAND, TREE_MIDDLE_PX, TREE_NEAR_BAND, TREE_NEAR_SHARE, TREE_PLAN_HOLD, TREE_SWAP_BAND,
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
    // The cap does not bind: it sits at or below every variant's own near size (where it changes nothing).
    expect(p.state.nearCapPx).toBeLessThanOrEqual(TREE_NEAR_SHARE * TREE_MIDDLE_PX);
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

describe('planTreeLevels: easing and ties', () => {
  const high = TREE_PLANS.high;

  it('reports easing while a boundary is on its way down, and not once it holds', () => {
    const close = stand(3000, 40, 900, 0, sprucesOf(high));
    const away = close.map((t) => ({ ...t, px: t.px * 0.5 }));
    const first = planTreeLevels(close, high, null);
    // The first plan sits at the caps: nothing to ease.
    expect(first.easing).toBe(false);
    let state = first.state;
    const flags: boolean[] = [];
    for (let f = 0; f < 900; f++) {
      const p = planTreeLevels(away, high, state, { dt: 1 / 60 });
      // Easing exactly while the boundary still moves with time alone.
      const again = planTreeLevels(away, high, p.state, { dt: 1 / 60 });
      expect(p.easing).toBe(again.state.swapPx !== p.state.swapPx || again.state.nearCapPx !== p.state.nearCapPx
        || again.state.middlePx !== p.state.middlePx);
      flags.push(p.easing);
      state = p.state;
    }
    expect(flags[0]).toBe(true);
    expect(flags[flags.length - 1]).toBe(false);
    // Once it stops it stays stopped: one run of true, then false.
    const firstFalse = flags.indexOf(false);
    expect(firstFalse).toBeGreaterThan(0);
    expect(flags.slice(firstFalse).every((e) => !e)).toBe(true);
    // A plan with dt 0 (still mode's first frame, a frame after a rest) moves nothing but still says it has a way to go.
    const still = planTreeLevels(away, high, planTreeLevels(close, high, null).state);
    expect(still.state.swapPx).toBe(planTreeLevels(close, high, null).state.swapPx);
    expect(still.easing).toBe(true);
  });

  it('a near cap that stops binding eases down and stops: it does not ease towards 0 for ever', () => {
    // A dense stand (the near cap binds), then a sparse one (it does not).
    const dense = stand(5000, 50, 400, 0.15, sprucesOf(high));
    const sparse = dense.slice(0, 40);
    let state = planTreeLevels(dense, high, null).state;
    expect(state.nearCapPx).toBeGreaterThan(TREE_NEAR_SHARE * TREE_MIDDLE_PX);
    let frames = 0;
    for (;;) {
      const p = planTreeLevels(sparse, high, state, { dt: 1 / 60 });
      state = p.state;
      if (!p.easing) break;
      frames++;
      expect(frames).toBeLessThan(60 * 30);
    }
    expect(frames).toBeGreaterThan(0);
  });

  it('ties at the mesh cut: the trees given first win, within the budget, the same from an array or typed lists', () => {
    const fewest = Math.min(...high.meshes.map((v) => TREE_VARIANTS[v].triangles));
    const spruce = high.meshes.find((v) => TREE_VARIANTS[v].triangles === fewest)!;
    // Many more equal trees than the budget can hold, plus a few larger ones that must win.
    const n = Math.ceil(high.meshTriangles / fewest) * 3;
    const trees: TreeCandidate[] = Array.from({ length: n }, (_, i) => ({ px: i < 5 ? 900 : 500, variant: spruce }));
    const a = planTreeLevels(trees, high, null);
    const list = { n, px: Float64Array.from(trees, (t) => t.px), variant: Int32Array.from(trees, (t) => t.variant) };
    const b = planTreeLevels(list, high, null);
    expect(b.state).toEqual(a.state);
    expect(b.meshBudget).toBe(a.meshBudget);
    const c = count(trees, a);
    expect(c.meshTriangles).toBeLessThanOrEqual(a.meshBudget);
    // The swap sits just above the tied size: the tie is broken by the band, no tree of the tie half a mesh at random.
    expect(a.state.swapPx).toBeCloseTo(500 / (1 - TREE_SWAP_BAND), 9);
    for (let i = 0; i < 5; i++) expect(drawn(c.levels[i].mesh)).toBe(true);
    // The answer does not depend on the order of the tied trees.
    const shuffled = [...trees.slice(0, 5), ...trees.slice(5).reverse()];
    expect(planTreeLevels(shuffled, high, null).state).toEqual(a.state);
  });

  it('counts the trees still fading out of a set against its cap (held)', () => {
    const trees = stand(5000, 50, 400, 0.2, sprucesOf(high));
    const free = planTreeLevels(trees, high, null);
    const held = planTreeLevels(trees, high, null, { held: { meshTriangles: high.meshTriangles / 2, middle: high.middle!.cap / 2, near: high.nearCap / 2 } });
    const cf = count(trees, free);
    const ch = count(trees, held);
    expect(ch.near).toBeLessThanOrEqual(high.nearCap / 2);
    expect(ch.middle).toBeLessThanOrEqual(high.middle!.cap / 2);
    expect(held.meshBudget).toBeLessThan(free.meshBudget);
    expect(ch.meshTriangles).toBeLessThanOrEqual(held.meshBudget);
    expect(ch.near).toBeLessThan(cf.near);
  });
});

describe('planFloorPx: the trees that cannot change the plan', () => {
  it('planning only the trees above it (and any others) gives the plan all of them would; none under it is finer than far', () => {
    for (const q of ['low', 'medium', 'high'] as const) {
      const plan = TREE_PLANS[q];
      let trees = stand(6000, 20, 700, 0.15, sprucesOf(plan), 11);
      let prev = planTreeLevels(trees, plan, null).state;
      let cut = 0;
      // The view moves in and out, by steps large and small, at frame times from none to half a second.
      for (const [scale, dt] of [[1.02, 1 / 60], [0.97, 1 / 60], [0.6, 1 / 60], [0.6, 0.1], [1, 0.5], [1.5, 1 / 60], [0.9, 0], [0.4, 1 / 30], [1, 1 / 60]] as const) {
        trees = trees.map((t) => ({ ...t, px: t.px * scale }));
        const floors = planFloorPx(prev, plan, dt);
        for (const f of floors) expect(f).toBeGreaterThan(0);
        const all = planTreeLevels(trees, plan, prev, { dt });
        // Above the floor, plus every 7th tree under it (the trees still finer than far, or fading, are planned too).
        const some = trees.filter((t, i) => t.px >= floors[t.variant] || i % 7 === 0);
        cut += trees.length - some.length;
        const part = planTreeLevels(some, plan, prev, { dt });
        expect(part.state).toEqual(all.state);
        expect(part.sizes).toEqual(all.sizes);
        expect(part.meshBudget).toBe(all.meshBudget);
        expect(part.easing).toBe(all.easing);
        for (const t of trees) {
          if (t.px >= floors[t.variant]) continue;
          for (const u of [0, 0.5, 0.999]) expect(treeLevelOf(t.px, all.sizes[t.variant], u, LEVEL_FAR)).toBe(LEVEL_FAR);
        }
        prev = all.state;
      }
      // It does cut: most of a wide stand is under it.
      expect(cut).toBeGreaterThan(10000);
    }
    // No last plan, no floor.
    expect(planFloorPx(null, TREE_PLANS.high, 1 / 60).every((f) => f === 0)).toBe(true);
  });
});

describe('per-tree levels (treeLevelOf, stepTreeFade, fadeWindow)', () => {
  const sizes: TreeLevelSizes = { swapPx: 300, middlePx: null, nearPx: TREE_NEAR_SHARE * 300 };

  it("one level at a time, by each tree's own threshold in each band, coarser below and finer above it", () => {
    for (let u = 0; u < 1; u += 0.05) {
      let prev = LEVEL_FAR;
      for (let px = 20; px < 600; px += 0.5) {
        const l = treeLevelOf(px, sizes, u, prev);
        // Growing, a tree only ever gets finer.
        expect(l).toBeLessThanOrEqual(prev);
        prev = l;
      }
      expect(prev).toBe(LEVEL_MESH);
    }
    // Well outside the bands every seed agrees; within one, the seeds spread the change.
    expect(treeLevelOf(1000, sizes, 0.3, LEVEL_FAR)).toBe(LEVEL_MESH);
    expect(treeLevelOf(10, sizes, 0.3, LEVEL_MESH)).toBe(LEVEL_FAR);
    const inBand = new Set<number>();
    for (let u = 0; u < 1; u += 0.01) inBand.add(treeLevelOf(300, sizes, u, LEVEL_NEAR));
    expect([...inBand].sort()).toEqual([LEVEL_MESH, LEVEL_NEAR]);
  });

  it('never flickers: a tree hovering by its threshold keeps its level (hysteresis)', () => {
    for (let u = 0.05; u < 1; u += 0.1) {
      // Find where this seed turns to a mesh going up.
      let px = 200;
      while (treeLevelOf(px, sizes, u, LEVEL_NEAR) !== LEVEL_MESH) px += 0.01;
      // Back by less than twice the hysteresis: it stays a mesh; on up again it stays a mesh.
      for (const wobble of [-1, 1, -1, 1]) {
        expect(treeLevelOf(px * (1 + wobble * 1.5 * TREE_LEVEL_HYSTERESIS), sizes, u, LEVEL_MESH)).toBe(LEVEL_MESH);
      }
      // And a near card hovering just under it stays near.
      expect(treeLevelOf(px * (1 - 0.5 * TREE_LEVEL_HYSTERESIS), sizes, u, LEVEL_NEAR)).toBe(LEVEL_NEAR);
    }
  });

  it('a level fade splits [0, 1) between the two levels, the coarser at the bottom, and ends after TREE_LEVEL_FADE_S', () => {
    const f: TreeLevelFade = { level: LEVEL_FAR, from: LEVEL_FAR, t: 1 };
    expect(fadeWindow(f, LEVEL_FAR)).toEqual([0, 1]);
    stepTreeFade(f, LEVEL_NEAR, 0);
    const steps = 8;
    for (let k = 0; k <= steps; k++) {
      const near = fadeWindow(f, LEVEL_NEAR, [0, 0]);
      const far = fadeWindow(f, LEVEL_FAR, [0, 0]);
      const mesh = fadeWindow(f, LEVEL_MESH, [0, 0]);
      // Coarser (far) at the bottom, the finer from where it ends: a partition of [0, 1).
      expect(far[0]).toBe(0);
      expect(near[0]).toBe(far[1]);
      expect(near[1]).toBe(1);
      expect(mesh[1] - mesh[0]).toBe(0);
      expect(far[1]).toBeCloseTo(1 - k / steps, 9);
      stepTreeFade(f, LEVEL_NEAR, TREE_LEVEL_FADE_S / steps);
    }
    expect(f.t).toBe(1);
    expect(fadeWindow(f, LEVEL_NEAR)).toEqual([0, 1]);
    // Instantly in still mode.
    stepTreeFade(f, LEVEL_MESH, Infinity);
    expect(f.t).toBe(1);
    expect(fadeWindow(f, LEVEL_MESH)).toEqual([0, 1]);
  });

  it('turning back mid-fade turns back from where it is; sent on to a third level, it starts from the one shown more', () => {
    const f: TreeLevelFade = { level: LEVEL_FAR, from: LEVEL_FAR, t: 1 };
    stepTreeFade(f, LEVEL_NEAR, 0.3 * TREE_LEVEL_FADE_S);
    const before = fadeWindow(f, LEVEL_NEAR, [0, 0])[1] - fadeWindow(f, LEVEL_NEAR, [0, 0])[0];
    expect(before).toBeCloseTo(0.3, 9);
    stepTreeFade(f, LEVEL_FAR, 0);
    const after = fadeWindow(f, LEVEL_NEAR, [0, 0])[1] - fadeWindow(f, LEVEL_NEAR, [0, 0])[0];
    expect(after).toBeCloseTo(before, 9);
    stepTreeFade(f, LEVEL_FAR, 0.3 * TREE_LEVEL_FADE_S);
    expect(f.t).toBe(1);
    expect(f.level).toBe(LEVEL_FAR);
    // Mostly near (t 0.8), then sent to the mesh: from near.
    const g: TreeLevelFade = { level: LEVEL_FAR, from: LEVEL_FAR, t: 1 };
    stepTreeFade(g, LEVEL_NEAR, 0.8 * TREE_LEVEL_FADE_S);
    stepTreeFade(g, LEVEL_MESH, 0);
    expect(g.from).toBe(LEVEL_NEAR);
    expect(g.t).toBe(0);
    // Middle is between: unused levels get nothing.
    expect(fadeWindow(g, LEVEL_MIDDLE)).toEqual([0, 0]);
  });
});
