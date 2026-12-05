// The tree placement rules (tools/bake/trees/placement.ts) on synthetic input: treeline and slope factors, the forest
// edge fade, value noise, the Poisson disc sampler (inside one chunk and across chunk borders) and the forest cover of
// a window (union of polygons, exact inside test, distance to the union's edge).
import { describe, expect, test } from 'vitest';
import {
  ForestCover, edgeFactor, evenOrder, poissonDisc, shuffle, slopeFactor, treelineFactor, valueNoise, type Pt,
} from '../../tools/bake/trees/placement';

const minDistance = (a: Pt[], b: Pt[] = a): number => {
  // Grid of cell 8 m: pairs closer than 8 m share a cell or are neighbours.
  const cell = 8;
  const grid = new Map<string, Pt[]>();
  for (const p of b) {
    const k = `${Math.floor(p.x / cell)},${Math.floor(p.z / cell)}`;
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(p);
  }
  let best = Infinity;
  for (const p of a) {
    const i = Math.floor(p.x / cell);
    const j = Math.floor(p.z / cell);
    for (let di = -1; di <= 1; di++) {
      for (let dj = -1; dj <= 1; dj++) {
        for (const q of grid.get(`${i + di},${j + dj}`) ?? []) {
          if (q === p) continue;
          best = Math.min(best, Math.hypot(p.x - q.x, p.z - q.z));
        }
      }
    }
  }
  return best;
};

/** The largest distance from a point of the square (on a 2.5 m lattice) to its nearest sample. */
function largestGap(points: Pt[], x0: number, z0: number, size: number): number {
  const cell = 16;
  const grid = new Map<string, Pt[]>();
  for (const p of points) {
    const k = `${Math.floor(p.x / cell)},${Math.floor(p.z / cell)}`;
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(p);
  }
  let worst = 0;
  for (let x = x0 + 1.25; x < x0 + size; x += 2.5) {
    for (let z = z0 + 1.25; z < z0 + size; z += 2.5) {
      let best = Infinity;
      const i = Math.floor(x / cell);
      const j = Math.floor(z / cell);
      for (let di = -2; di <= 2; di++) for (let dj = -2; dj <= 2; dj++) for (const q of grid.get(`${i + di},${j + dj}`) ?? []) best = Math.min(best, Math.hypot(x - q.x, z - q.z));
      worst = Math.max(worst, best);
    }
  }
  return worst;
}

test('treeline and slope factors', () => {
  expect(treelineFactor(900, 0)).toBe(1);
  expect(treelineFactor(1550, 0)).toBe(1);
  expect(treelineFactor(1675, 0)).toBeCloseTo(0.5, 12);
  expect(treelineFactor(1800, 0)).toBe(0);
  expect(treelineFactor(1830, 60)).toBeCloseTo(30 / 310, 12);
  expect(treelineFactor(1860, 60)).toBe(0);
  expect(treelineFactor(1740, -60)).toBe(0);
  expect(treelineFactor(1645, -60)).toBeCloseTo(0.5, 12);
  expect(treelineFactor(2500, 60)).toBe(0);
  expect(slopeFactor(0)).toBe(1);
  expect(slopeFactor(35)).toBe(1);
  expect(slopeFactor(38.5)).toBeCloseTo(0.5, 12);
  expect(slopeFactor(42)).toBe(0);
  expect(slopeFactor(60)).toBe(0);
});

test('value noise: in range, deterministic, smooth, seeded', () => {
  let lo = Infinity, hi = -Infinity, step = 0;
  for (let k = 0; k < 20_000; k++) {
    const x = k * 3.7 - 30_000;
    const z = (k % 97) * 41.3;
    const v = valueNoise(x, z, 400, 1);
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
    expect(valueNoise(x, z, 400, 1)).toBe(v);
    step = Math.max(step, Math.abs(valueNoise(x + 1, z, 400, 1) - v));
  }
  expect(lo).toBeGreaterThanOrEqual(-1);
  expect(hi).toBeLessThanOrEqual(1);
  expect(hi - lo).toBeGreaterThan(1);     // uses its range
  expect(step).toBeLessThan(0.02);        // 1 m moves a 400 m noise very little
  expect(valueNoise(123.4, 567.8, 400, 1)).not.toBe(valueNoise(123.4, 567.8, 400, 2));
});

test('forest edge fade: zero at the edge, full 10 m inside, the noise moves it', () => {
  expect(edgeFactor(-1, 0)).toBe(0);
  expect(edgeFactor(0, 0)).toBe(0);
  expect(edgeFactor(15, -1)).toBe(1);
  expect(edgeFactor(12, 0)).toBe(1);
  const mid = edgeFactor(5, 0);
  expect(mid).toBeGreaterThan(0.2);
  expect(mid).toBeLessThan(0.8);
  expect(edgeFactor(5, 1)).toBeGreaterThan(mid);
  expect(edgeFactor(5, -1)).toBeLessThan(mid);
  for (let d = 0; d < 15; d += 0.25) expect(edgeFactor(d + 0.25, 0)).toBeGreaterThanOrEqual(edgeFactor(d, 0));
});

describe('poisson disc', () => {
  test('poisson spacing and determinism', () => {
    const a = poissonDisc(0, 0, 1280, 7.5, 6008);
    expect(a.length).toBeGreaterThan(15_000);
    expect(minDistance(a)).toBeGreaterThanOrEqual(7.5);
    for (const p of a) {
      expect(p.x >= 0 && p.x < 1280 && p.z >= 0 && p.z < 1280).toBe(true);
    }
    expect(poissonDisc(0, 0, 1280, 7.5, 6008)).toEqual(a);
    const b = poissonDisc(0, 0, 1280, 7.5, 6009);
    expect(b).not.toEqual(a);
    // Maximal: no gap wider than the 2r annulus Bridson draws from.
    expect(largestGap(a, 0, 0, 1280)).toBeLessThanOrEqual(15);
  });

  test('spacing holds across chunk borders when the neighbours are given', () => {
    const size = 320;
    const r = 7.5;
    // Four chunks in row-major order, each given the points its earlier neighbours placed.
    const chunks = new Map<string, Pt[]>();
    for (let tz = 0; tz < 2; tz++) {
      for (let tx = 0; tx < 2; tx++) {
        const fixed = [[-1, 0], [-1, -1], [0, -1], [1, -1]].flatMap(([dx, dz]) => chunks.get(`${tx + dx},${tz + dz}`) ?? []);
        chunks.set(`${tx},${tz}`, poissonDisc(tx * size, tz * size, size, r, tx * 1000 + tz, fixed));
      }
    }
    const all = [...chunks.values()].flat();
    expect(minDistance(all)).toBeGreaterThanOrEqual(r);
    // No seam: the union is maximal everywhere, including along the borders.
    expect(largestGap(all, 0, 0, 2 * size)).toBeLessThanOrEqual(2 * r);
    // Without the neighbours, the borders break the spacing (what the fixed points prevent).
    const blind = [0, 1].flatMap((tx) => poissonDisc(tx * size, 0, size, r, tx * 1000));
    expect(minDistance(blind)).toBeLessThan(r);
  });
});

test('shuffle is Fisher-Yates with a seed', () => {
  const items = Array.from({ length: 100 }, (_, i) => i);
  const a = shuffle([...items], 42);
  expect(shuffle([...items], 42)).toEqual(a);
  expect(a).not.toEqual(items);
  expect([...a].sort((p, q) => p - q)).toEqual(items);
});

test('even order: every prefix is an even thinning, isolated trees come early', () => {
  // A dense block of forest and, 300 m away, a sliver of 6 trees.
  const dense = poissonDisc(0, 0, 640, 7.5, 1);
  const sliver = Array.from({ length: 6 }, (_, i) => ({ x: 1000 + 8 * i, z: 600 }));
  const all = [...dense, ...sliver];
  const a = evenOrder(all, 7.5, 77);
  expect(evenOrder(all, 7.5, 77)).toEqual(a);
  expect([...a].sort((p, q) => p.x - q.x || p.z - q.z)).toEqual([...all].sort((p, q) => p.x - q.x || p.z - q.z));
  const tenth = a.slice(0, Math.ceil(a.length / 10));
  // The sliver is represented in the first 10 %, and the prefix spans the whole block.
  expect(tenth.filter((p) => p.x >= 1000).length).toBeGreaterThan(0);
  expect(Math.min(...tenth.map((p) => p.x))).toBeLessThan(40);
  expect(Math.max(...tenth.filter((p) => p.x < 1000).map((p) => p.x))).toBeGreaterThan(600);
  // No clumps: the first 5 % keep r / √0.05 from each other.
  expect(minDistance(a.slice(0, Math.floor(0.05 * a.length)))).toBeGreaterThanOrEqual(7.5 / Math.sqrt(0.05));
  // Even density: each 160 m block of the dense part holds 10 % ± 4 % of its trees in the first 10 %.
  for (let bx = 0; bx < 640; bx += 160) {
    for (let bz = 0; bz < 640; bz += 160) {
      const inBlock = (p: Pt) => p.x >= bx && p.x < bx + 160 && p.z >= bz && p.z < bz + 160;
      const share = tenth.filter(inBlock).length / dense.filter(inBlock).length;
      expect(share).toBeGreaterThan(0.06);
      expect(share).toBeLessThan(0.14);
    }
  }
});

describe('forest cover', () => {
  // Two squares sharing an edge (one forest split into two polygons), the first with a square hole.
  const sq = (x0: number, z0: number, s: number): Pt[] => [{ x: x0, z: z0 }, { x: x0 + s, z: z0 }, { x: x0 + s, z: z0 + s }, { x: x0, z: z0 + s }, { x: x0, z: z0 }];
  const polygons = [
    { outer: [sq(0, 0, 100)], inner: [sq(40, 40, 20)] },
    { outer: [sq(100, 0, 100)], inner: [] },
  ];
  const cover = new ForestCover(polygons, -20, -20, 240);

  test('inside is exact, holes are out, the union has no seam', () => {
    expect(cover.inside(0.01, 50)).toBe(true);
    expect(cover.inside(-0.01, 50)).toBe(false);
    expect(cover.inside(50, 50)).toBe(false);   // in the hole
    expect(cover.inside(39.99, 50)).toBe(true);
    expect(cover.inside(100, 50)).toBe(true);   // on the shared edge
    expect(cover.inside(199.99, 99.99)).toBe(true);
    expect(cover.inside(200.01, 50)).toBe(false);
  });

  test('edge distance: to the union edge, not to shared edges', () => {
    expect(cover.edgeDistance(5, 70)).toBeCloseTo(5, 0);
    expect(cover.edgeDistance(30, 50)).toBeCloseTo(10, 0);   // to the hole
    expect(cover.edgeDistance(100, 80)).toBeCloseTo(20, 0);  // the shared edge x = 100 is no edge
    expect(cover.edgeDistance(-5, 50)).toBeLessThanOrEqual(0);
  });
});
