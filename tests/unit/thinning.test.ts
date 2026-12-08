import { expect, test } from 'vitest';
import type { TreeIndex } from '../../src/data/formats';
import { CHUNK_SIZE } from '../../src/data/formats';
import { chooseChunks, chunkShare, FADE_S, FadeLag, meanOpacity, shadowSweep, takeOf, treeOpacity } from '../../src/forest/thinning';

test('chunkShare is continuous and monotone', () => {
  const td = 2000;
  expect(chunkShare(0, td)).toBe(1);
  expect(chunkShare(0.6 * td, td)).toBe(1);
  expect(chunkShare(td, td)).toBe(0);
  expect(chunkShare(5 * td, td)).toBe(0);
  let prev = 1;
  for (let d = 0; d <= 1.2 * td; d += 1) {
    const s = chunkShare(d, td);
    expect(s).toBeLessThanOrEqual(prev);
    // Smoothstep over 0.4 td: its steepest slope is 1.5 / (0.4 td) per metre.
    expect(prev - s).toBeLessThanOrEqual(1.5 / (0.4 * td) + 1e-9);
    prev = s;
  }
});

test('treeOpacity at rest: every tree wholly in or out, by its rank, lower ranks first', () => {
  for (const share of [0, 0.1, 0.37, 0.5, 0.99, 1]) {
    for (let rank = 0; rank < 1; rank += 0.001) {
      const o = treeOpacity(rank, share);
      expect(o === 0 || o === 1).toBe(true);
      expect(o).toBe(rank < share ? 1 : 0);
    }
  }
});

test('treeOpacity between then and now: the share of the way over which the tree is in, continuous', () => {
  // A tree whose threshold lies a quarter of the way from then (0.2) to now (0.6) is in over three quarters of it.
  expect(treeOpacity(0.3, 0.6, 0.2)).toBeCloseTo(0.75, 12);
  expect(treeOpacity(0.3, 0.2, 0.6)).toBeCloseTo(0.75, 12);
  expect(treeOpacity(0.5, 0.6, 0.2)).toBeCloseTo(0.25, 12);
  // In by both, out by both.
  expect(treeOpacity(0.1, 0.6, 0.2)).toBe(1);
  expect(treeOpacity(0.7, 0.6, 0.2)).toBe(0);
  // Continuous in either share: its slope in one is at most 1 / |the other − rank| (here at least 0.05 away).
  for (let rank = 0.05; rank < 1; rank += 0.1) {
    for (let s = 0; s < 1; s += 0.001) {
      expect(Math.abs(treeOpacity(rank, s + 0.001, 0.5) - treeOpacity(rank, s, 0.5))).toBeLessThanOrEqual(0.001 / Math.abs(0.5 - rank) + 1e-9);
    }
  }
});

test('meanOpacity is the mean of treeOpacity over a chunk, now and then', () => {
  const count = 20_000;
  for (const [now, then] of [[0, 0], [0.5, 0.5], [1, 1], [0.6, 0.2], [0.2, 0.6], [1, 0], [0.33, 0.9]]) {
    let sum = 0;
    for (let i = 0; i < count; i++) sum += treeOpacity(i / count, now, then);
    expect(meanOpacity(now, then)).toBeCloseTo(sum / count, 3);
  }
});

test('takeOf: the prefix that can show at a share, never more than the chunk', () => {
  expect(takeOf(1000, 0)).toBe(0);
  expect(takeOf(1000, 1)).toBe(1000);
  expect(takeOf(1000, 2)).toBe(1000);
  expect(takeOf(1000, -1)).toBe(0);
  expect(takeOf(1000, 0.2501)).toBe(251);
  // Every tree that treeOpacity can draw at that share lies in the prefix.
  for (const share of [0.001, 0.25, 0.5, 0.75, 0.999]) {
    const take = takeOf(1000, share);
    for (let i = 0; i < 1000; i++) if (treeOpacity(i / 1000, share) > 0) expect(i).toBeLessThan(take);
  }
});

test('FadeLag: then follows now linearly and reaches it FADE_S after now last changed', () => {
  const lag = new FadeLag();
  expect(lag.step(1 / 60, [0, 0, 0, 1000])).toBe(false);
  expect(lag.then).toEqual([0, 0, 0, 1000]);
  // A jump: then moves evenly over FADE_S and arrives exactly.
  let differs = lag.step(0, [100, 0, 0, 1000]);
  expect(differs).toBe(true);
  expect(lag.then[0]).toBe(0);
  const dt = FADE_S / 8;
  const seen: number[] = [];
  for (let k = 0; k < 8; k++) { differs = lag.step(dt, [100, 0, 0, 1000]); seen.push(lag.then[0]); }
  for (let k = 0; k < 7; k++) expect(seen[k]).toBeCloseTo(100 * (k + 1) / 8, 9);
  expect(seen[7]).toBe(100);
  expect(differs).toBe(false);
  // Resting: still equal, and reports no change.
  expect(lag.step(dt, [100, 0, 0, 1000])).toBe(false);
  // Still mode (dt Infinity): no past.
  expect(lag.step(Infinity, [5, 6, 7, 8])).toBe(false);
  expect(lag.then).toEqual([5, 6, 7, 8]);
});

test('FadeLag: a camera moving steadily is followed about FADE_S behind, and caught up FADE_S after it stops', () => {
  const lag = new FadeLag();
  const dt = 1 / 60;
  let x = 0;
  lag.step(dt, [x, 0, 0, 1000]);
  for (let k = 0; k < 120; k++) { x += 10; lag.step(dt, [x, 0, 0, 1000]); }
  // 600 m/s: the lag is FADE_S of travel, give or take a frame.
  expect(x - lag.then[0]).toBeGreaterThan(600 * FADE_S - 20);
  expect(x - lag.then[0]).toBeLessThan(600 * FADE_S + 20);
  let frames = 0;
  while (lag.step(dt, [x, 0, 0, 1000])) frames++;
  expect(frames).toBeLessThanOrEqual(Math.ceil(FADE_S / dt));
  expect(lag.then[0]).toBe(x);
});

function grid(cols: number, rows: number, count: (tx: number, tz: number) => number): TreeIndex {
  const chunks: [number, number, number][] = [];
  for (let tz = 0; tz < rows; tz++) for (let tx = 0; tx < cols; tx++) if (count(tx, tz) > 0) chunks.push([tx, tz, count(tx, tz)]);
  return { format: 'garmisch-trees-1', total: chunks.reduce((s, c) => s + c[2], 0), chunks };
}
// A map of 16 x 20 chunks, as the real one; world x = −W/2 + tx · CHUNK_SIZE.
const map = { halfX: 8 * CHUNK_SIZE, halfZ: 10 * CHUNK_SIZE };

test('Σ count ≤ most, nearest first, whole chunks', () => {
  const index = grid(16, 20, (tx, tz) => 5000 + ((tx * 7 + tz * 13) % 11) * 1000);
  const eye = { x: 1234, z: -2345 };
  for (const cap of [0, 1, 4000, 25_000, 100_000, 1e9]) {
    const chosen = chooseChunks(index, eye, 3000, cap, map);
    expect(chosen.reduce((s, c) => s + c.count, 0)).toBeLessThanOrEqual(cap);
    const dist = (key: string) => {
      const [tx, tz] = key.split('_').map(Number);
      const x0 = -map.halfX + tx * CHUNK_SIZE;
      const z0 = -map.halfZ + tz * CHUNK_SIZE;
      return Math.hypot(Math.max(x0 - eye.x, 0, eye.x - x0 - CHUNK_SIZE), Math.max(z0 - eye.z, 0, eye.z - z0 - CHUNK_SIZE));
    };
    for (let k = 1; k < chosen.length; k++) expect(dist(chosen[k].key)).toBeGreaterThanOrEqual(dist(chosen[k - 1].key));
    for (const c of chosen) {
      const [, , count] = index.chunks.find(([tx, tz]) => `${tx}_${tz}` === c.key)!;
      expect(c.count).toBe(count);
      expect(c.d).toBeCloseTo(dist(c.key), 9);
      expect(dist(c.key)).toBeLessThan(3000);
    }
  }
  // Uncapped: every chunk within reach, the one under the eye first; `wanted` filters.
  const all = chooseChunks(index, eye, 3000, Infinity, map);
  expect(dist0(all[0].key)).toBe(0);
  expect(all.length).toBe(index.chunks.filter(([tx, tz]) => dist0(`${tx}_${tz}`) < 3000).length);
  const odd = chooseChunks(index, eye, 3000, Infinity, map, (tx) => tx % 2 === 1);
  expect(odd.length).toBeGreaterThan(0);
  for (const c of odd) expect(c.tx % 2).toBe(1);

  function dist0(key: string) {
    const [tx, tz] = key.split('_').map(Number);
    const x0 = -map.halfX + tx * CHUNK_SIZE;
    const z0 = -map.halfZ + tz * CHUNK_SIZE;
    return Math.hypot(Math.max(x0 - eye.x, 0, eye.x - x0 - CHUNK_SIZE), Math.max(z0 - eye.z, 0, eye.z - z0 - CHUNK_SIZE));
  }
});

test('shadowSweep: the box a chunk\'s shadows can fall in runs along the light down to the floor', () => {
  // Light travelling north (−z) and down at 45°: from a box 100 m over the floor, shadows reach 100 m further north.
  const s = 1 / Math.SQRT2;
  const sw = shadowSweep([0, 100, 0], [50, 200, 50], [0, -s, -s], 0);
  expect(sw.min).toEqual([0, 0, -200]);
  expect(sw.max).toEqual([50, 200, 50]);
  // Light from the north-east, low: the box grows south-west only, and never upward or towards the light.
  const l = [-0.6, -0.28, 0.75];
  const n = Math.hypot(...l);
  const d = l.map((v) => v / n) as [number, number, number];
  const b = shadowSweep([0, 1000, 0], [10, 1030, 10], d, 700);
  const t = (1030 - 700) / -d[1];
  expect(b.min[0]).toBeCloseTo(d[0] * t, 6);
  expect(b.max[0]).toBe(10);
  expect(b.min[2]).toBe(0);
  expect(b.max[2]).toBeCloseTo(10 + d[2] * t, 6);
  expect(b.min[1]).toBe(700);
  expect(b.max[1]).toBe(1030);
  // A light from below the horizon (never the sun drawn) is treated as grazing at the floor sine, not as no sweep.
  const flat = shadowSweep([0, 100, 0], [1, 101, 1], [0, 0, -1], 0, 0.05);
  expect(flat.min[2]).toBeCloseTo(-101 / 0.05, 6);
});
