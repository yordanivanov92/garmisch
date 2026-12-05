// The tree placement rules (tools/bake/trees/placement.ts) on synthetic input: treeline and slope factors, the forest
// edge fade, value noise, the Poisson disc sampler (inside one chunk and across chunk borders) and the forest cover of
// a window (union of polygons, exact inside test, distance to the union's edge).
import { describe, expect, test } from 'vitest';
import {
  EARLIER_NEIGHBOURS, EVEN_ORDER_SHARES, ForestCover, LATER_NEIGHBOURS, RANK_MARGIN_PER_R, edgeFactor, hash01, near, poissonDisc, rankChunk,
  slopeFactor, treelineFactor, valueNoise, type PassPt, type Pt,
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

/** The largest distance from a point of the square (on a 2.5 m lattice) to its nearest sample, found within 2 cells. */
function largestGap(points: Pt[], x0: number, z0: number, size: number, cell = 16): number {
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
    const a = poissonDisc(0, 0, 1280, 1280, 7.5, 6008);
    expect(a.length).toBeGreaterThan(15_000);
    expect(minDistance(a)).toBeGreaterThanOrEqual(7.5);
    for (const p of a) {
      expect(p.x >= 0 && p.x < 1280 && p.z >= 0 && p.z < 1280).toBe(true);
    }
    expect(poissonDisc(0, 0, 1280, 1280, 7.5, 6008)).toEqual(a);
    const b = poissonDisc(0, 0, 1280, 1280, 7.5, 6009);
    expect(b).not.toEqual(a);
    // Maximal: no gap wider than the 2r annulus Bridson draws from.
    expect(largestGap(a, 0, 0, 1280)).toBeLessThanOrEqual(15);
  });

  test('a rectangle: points inside it, filled to its sides', () => {
    const a = poissonDisc(100, -50, 600, 200, 6, 3);
    for (const p of a) expect(p.x >= 100 && p.x < 700 && p.z >= -50 && p.z < 150).toBe(true);
    expect(minDistance(a)).toBeGreaterThanOrEqual(6);
    expect(largestGap(a, 100, -50, 200)).toBeLessThanOrEqual(12);
    expect(largestGap(a, 500, -50, 200)).toBeLessThanOrEqual(12);
  });
});

describe('prefix order: the candidates are ranked, then thinned', () => {
  // A synthetic chunk: Poisson candidates at r = 6 m; the west half is closed forest (every candidate kept), the east
  // half thin (a fifth kept, by a positional hash, as the bake thins by suitability).
  const r = 6;
  const size = 640;
  const candidates = poissonDisc(0, 0, size, size, r, 31);
  const thin = (p: Pt): boolean => p.x < size / 2 || hash01(Math.round(p.x * 50), Math.round(p.z * 50), 5) < 0.2;
  const ranked = rankChunk(candidates, [], [], r, 77);
  const trees = ranked.filter(thin);
  const dense = (p: Pt) => p.x < size / 2;

  test('deterministic; every candidate once', () => {
    expect(rankChunk(candidates, [], [], r, 77)).toEqual(ranked);
    expect(rankChunk(candidates, [], [], r, 78)).not.toEqual(ranked);
    const key = (p: Pt) => `${p.x},${p.z}`;
    expect(ranked.map(key).sort()).toEqual(candidates.map(key).sort());
    // Passes in order.
    for (let i = 1; i < ranked.length; i++) expect(ranked[i].pass).toBeGreaterThanOrEqual(ranked[i - 1].pass);
    // The thin half really is thin: about a fifth of the dense half's count.
    const ratio = trees.filter((p) => !dense(p)).length / trees.filter(dense).length;
    expect(ratio).toBeGreaterThan(0.15);
    expect(ratio).toBeLessThan(0.25);
  });

  test('every part keeps its share of every prefix (dense and thin halves within ±25 %)', () => {
    const nDense = trees.filter(dense).length;
    const nThin = trees.length - nDense;
    for (const f of [0.1, 0.25, 0.5]) {
      const prefix = trees.slice(0, Math.round(f * trees.length));
      const denseShare = prefix.filter(dense).length / nDense;
      const thinShare = (prefix.length - prefix.filter(dense).length) / nThin;
      expect(denseShare, `dense half, ${f} prefix`).toBeGreaterThanOrEqual(0.75 * f);
      expect(denseShare, `dense half, ${f} prefix`).toBeLessThanOrEqual(1.25 * f);
      expect(thinShare, `thin half, ${f} prefix`).toBeGreaterThanOrEqual(0.75 * f);
      expect(thinShare, `thin half, ${f} prefix`).toBeLessThanOrEqual(1.25 * f);
    }
  });

  test('no holes: a prefix of an even stretch leaves no empty circle wider than 1.7 r / √f', () => {
    // The ideal spacing of a share f of an r-disc set is about r / √f. Measured on two candidate sets (r = 6 m, 640 m):
    // the ranked order leaves 1.12–1.54 r / √f at f = 0.05–0.5 (widest at 0.5, which cuts through a random part of
    // the last pass); a plain random order leaves 1.97–2.19.
    expect(minDistance(ranked.filter((p) => p.pass === 0))).toBeGreaterThanOrEqual(r / Math.sqrt(EVEN_ORDER_SHARES[0]));
    for (const f of [0.05, 0.1, 0.25, 0.5]) {
      const prefix = ranked.slice(0, Math.round(f * ranked.length));
      // Inside the square only, 30 m from its sides (a prefix does not see the points beyond them).
      const gap = largestGap(prefix, 30, 30, size - 60, 30);
      expect(gap, `${f} prefix`).toBeLessThanOrEqual((1.7 * r) / Math.sqrt(f));
    }
  });
});

describe('chunk borders: no row and no density step, at full density and in prefixes', () => {
  // An 8 × 8 grid of 320 m chunks at r = 6 m, baked as the bake does: the candidates are one Poisson set, cut into
  // chunks; then the chunks are ranked one by one in row-major order, each given its earlier neighbours' ranked points
  // and its later neighbours' candidates. Two such maps (seeds), pooled, so a 4 m band of a 5 % prefix holds about 200
  // points. (Candidates drawn chunk by chunk, each continued from its earlier neighbours, measured 0.67 in the 2 m past
  // each border, averaged over six maps: the first test fails on them.)
  const r = 6;
  const size = 320;
  const n = 8;
  const keyOf = (tx: number, tz: number) => `${tx},${tz}`;
  const maps = [1, 2].map((seed) => {
    const candidates = new Map<string, Pt[]>();
    for (const p of poissonDisc(0, 0, n * size, n * size, r, seed)) {
      const k = keyOf(Math.floor(p.x / size), Math.floor(p.z / size));
      const list = candidates.get(k);
      if (list) list.push(p); else candidates.set(k, [p]);
    }
    const ranked = new Map<string, PassPt[]>();
    const m = RANK_MARGIN_PER_R * r;
    for (let tz = 0; tz < n; tz++) {
      for (let tx = 0; tx < n; tx++) {
        const [x0, z0] = [tx * size, tz * size];
        const fixed = EARLIER_NEIGHBOURS.flatMap(([dx, dz]) => near(ranked.get(keyOf(tx + dx, tz + dz)) ?? [], x0, z0, size, m));
        const later = LATER_NEIGHBOURS.flatMap(([dx, dz]) => near(candidates.get(keyOf(tx + dx, tz + dz)) ?? [], x0, z0, size, m));
        ranked.set(keyOf(tx, tz), rankChunk(candidates.get(keyOf(tx, tz))!, later, fixed, r, 9 + seed));
      }
    }
    return { candidates, ranked };
  });

  /**
   * Point density in bands of width w by signed distance to the nearest interior chunk border (negative: in the chunk
   * before it, west or north), relative to the mean of the bands 20–30 m from it on both sides. Points within 30 m of a
   * border of the other direction are left out (corners).
   */
  function profile(maps: Map<string, Pt[]>[], w: number, reach: number): number[] {
    const bands = new Array(2 * Math.round(reach / w)).fill(0);
    const ref = { count: 0, bands: 0 };
    const signed = (v: number) => {
      const k = Math.round(v / size);   // nearest grid line
      return k > 0 && k < n ? v - k * size : Infinity;
    };
    for (const pts of maps.flatMap((chunks) => [...chunks.values()])) {
      for (const p of pts) {
        for (const [a, b] of [[p.x, p.z], [p.z, p.x]]) {
          if (Math.abs(signed(b)) < 30) continue;
          const s = signed(a);
          if (Math.abs(s) < reach) bands[Math.floor((s + reach) / w)]++;
          if (Math.abs(s) >= 20 && Math.abs(s) < 30) ref.count++;
        }
      }
    }
    ref.bands = (2 * 10) / w;
    return bands.map((c) => c / (ref.count / ref.bands));
  }

  test('candidates: the density within 10 m of a border stays within ±20 % of the density beside it', () => {
    const p = profile(maps.map((m) => m.candidates), 2, 10);
    for (const v of p) {
      expect(v, p.map((x) => x.toFixed(2)).join(' ')).toBeGreaterThan(0.8);
      expect(v, p.map((x) => x.toFixed(2)).join(' ')).toBeLessThan(1.2);
    }
  });

  test('prefixes of 5 % and 10 %: the density within 16 m of a border stays within ±30 % of the density beside it', () => {
    for (const f of [0.05, 0.1]) {
      const prefixes = maps.map(({ ranked }) => new Map([...ranked].map(([k, pts]) => [k, pts.slice(0, Math.ceil(f * pts.length))])));
      const p = profile(prefixes, 4, 16);
      for (const v of p) {
        expect(v, `${f}: ${p.map((x) => x.toFixed(2)).join(' ')}`).toBeGreaterThan(0.7);
        expect(v, `${f}: ${p.map((x) => x.toFixed(2)).join(' ')}`).toBeLessThan(1.3);
      }
    }
  });

  test('spacing holds across the borders: r for all, r / √0.05 for the first pass', () => {
    for (const { ranked } of maps) {
      const all = [...ranked.values()].flat();
      expect(minDistance(all)).toBeGreaterThanOrEqual(r);
      expect(minDistance(all.filter((p) => p.pass === 0))).toBeGreaterThanOrEqual(r / Math.sqrt(EVEN_ORDER_SHARES[0]));
    }
  });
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
