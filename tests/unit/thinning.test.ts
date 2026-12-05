import { expect, test } from 'vitest';
import type { TreeIndex } from '../../src/data/formats';
import { CHUNK_SIZE } from '../../src/data/formats';
import { chooseChunks, chunkShare, meanOpacity, RANK_BAND, treeOpacity } from '../../src/forest/thinning';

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

test('treeOpacity is continuous in share', () => {
  const count = 1000;
  for (let rank = 0; rank < count; rank += 7) {
    for (let share = 0; share < 1; share += 0.001) {
      expect(Math.abs(treeOpacity(rank, count, share + 0.001) - treeOpacity(rank, count, share))).toBeLessThanOrEqual(0.011 + 1e-9);
    }
  }
});

test('treeOpacity: share 0 draws no tree, share 1 every tree whole, and the band is a tenth of the trees', () => {
  const count = 500;
  for (let rank = 0; rank < count; rank++) {
    expect(treeOpacity(rank, count, 0)).toBe(0);
    expect(treeOpacity(rank, count, 1)).toBe(1);
  }
  let partial = 0;
  for (let rank = 0; rank < count; rank++) {
    const o = treeOpacity(rank, count, 0.5);
    if (o > 0 && o < 1) partial++;
    // Lower ranks first: an even thinning keeps the prefix of a chunk.
    if (rank > 0) expect(o).toBeLessThanOrEqual(treeOpacity(rank - 1, count, 0.5));
  }
  expect(partial / count).toBeCloseTo(RANK_BAND, 2);
});

test('meanOpacity is the mean of treeOpacity over a chunk, at every share', () => {
  const count = 20_000;
  for (let share = 0; share <= 1.0001; share += 0.05) {
    let sum = 0;
    for (let rank = 0; rank < count; rank++) sum += treeOpacity(rank, count, share);
    expect(meanOpacity(share)).toBeCloseTo(sum / count, 3);
  }
});

function grid(cols: number, rows: number, count: (tx: number, tz: number) => number): TreeIndex {
  const chunks: [number, number, number][] = [];
  for (let tz = 0; tz < rows; tz++) for (let tx = 0; tx < cols; tx++) if (count(tx, tz) > 0) chunks.push([tx, tz, count(tx, tz)]);
  return { format: 'garmisch-trees-1', total: chunks.reduce((s, c) => s + c[2], 0), chunks };
}
// A map of 16 x 20 chunks, as the real one; world x = −W/2 + tx · CHUNK_SIZE.
const map = { halfX: 8 * CHUNK_SIZE, halfZ: 10 * CHUNK_SIZE };

test('Σ take ≤ cap, nearest first', () => {
  const index = grid(16, 20, (tx, tz) => 5000 + ((tx * 7 + tz * 13) % 11) * 1000);
  const eye = { x: 1234, z: -2345 };
  for (const cap of [0, 1, 4000, 25_000, 100_000, 1e9]) {
    const chosen = chooseChunks(index, eye, 3000, cap, map);
    expect(chosen.reduce((s, c) => s + c.take, 0)).toBeLessThanOrEqual(cap);
    const dist = (key: string) => {
      const [tx, tz] = key.split('_').map(Number);
      const x0 = -map.halfX + tx * CHUNK_SIZE;
      const z0 = -map.halfZ + tz * CHUNK_SIZE;
      return Math.hypot(Math.max(x0 - eye.x, 0, eye.x - x0 - CHUNK_SIZE), Math.max(z0 - eye.z, 0, eye.z - z0 - CHUNK_SIZE));
    };
    for (let k = 1; k < chosen.length; k++) expect(dist(chosen[k].key)).toBeGreaterThanOrEqual(dist(chosen[k - 1].key));
    for (const c of chosen) {
      const [, , count] = index.chunks.find(([tx, tz]) => `${tx}_${tz}` === c.key)!;
      expect(c.take).toBeGreaterThan(0);
      expect(c.take).toBeLessThanOrEqual(count);
      expect(dist(c.key)).toBeLessThan(3000);
    }
  }
  // Uncapped: every chunk within reach, its take the share at its nearest point (all of it under the eye).
  const all = chooseChunks(index, eye, 3000, Infinity, map);
  const under = all[0];
  expect(dist0(under.key)).toBe(0);
  expect(under.take).toBe(index.chunks.find(([tx, tz]) => `${tx}_${tz}` === under.key)![2]);

  function dist0(key: string) {
    const [tx, tz] = key.split('_').map(Number);
    const x0 = -map.halfX + tx * CHUNK_SIZE;
    const z0 = -map.halfZ + tz * CHUNK_SIZE;
    return Math.hypot(Math.max(x0 - eye.x, 0, eye.x - x0 - CHUNK_SIZE), Math.max(z0 - eye.z, 0, eye.z - z0 - CHUNK_SIZE));
  }
});
