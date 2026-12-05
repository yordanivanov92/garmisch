import { expect, test } from 'vitest';
import { halfResolution, makeTiles, sampleX, sampleZ, TILE_CELLS, type Tile } from '../../src/forest/tiles';
import { Heightfield } from '../../src/geo/heightfield';
// The forest's tiles: the half-resolution copy of the logic grid the forest is placed on.
import { drawn as hf, hf as logic } from './terrain';

const meta = hf.meta;
const tiles = makeTiles(hf);

test('20 tiles cover the map exactly once', () => {
  expect(tiles.length).toBe(20);
  const hits = new Uint8Array(meta.W * meta.H);
  let outside = 0;
  for (const tile of tiles) {
    for (let j = tile.j0; j < tile.j0 + TILE_CELLS; j++) {
      for (let i = tile.i0; i < tile.i0 + TILE_CELLS; i++) {
        if (i >= meta.W || j >= meta.H) outside++;
        else hits[j * meta.W + i]++;
      }
    }
  }
  expect(outside).toBe(0);
  expect(hits.every((h) => h === 1)).toBe(true);
});

test('tile indices and centres', () => {
  for (const t of tiles) {
    expect(t.i0).toBe(t.ix * TILE_CELLS);
    expect(t.j0).toBe(t.iz * TILE_CELLS);
    expect(t.cx).toBeCloseTo((t.i0 + TILE_CELLS / 2) * meta.mPerPx - hf.proj.sizeX / 2, 6);
    expect(t.cz).toBeCloseTo((t.j0 + TILE_CELLS / 2) * meta.mPerPx - hf.proj.sizeZ / 2, 6);
  }
});

test('tile bounds are real, the shared far edge included', () => {
  const check = (t: Tile) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (let j = t.j0; j <= t.j0 + TILE_CELLS; j++) {
      for (let i = t.i0; i <= t.i0 + TILE_CELLS; i++) {
        lo = Math.min(lo, hf.cell(i, j));
        hi = Math.max(hi, hf.cell(i, j));
      }
    }
    expect(t.minY).toBe(lo);
    expect(t.maxY).toBe(hi);
  };
  for (const t of tiles) check(t);
});

test('a heightfield that is not a whole number of tiles is refused', () => {
  const odd = new Heightfield({ ...meta, W: TILE_CELLS + 2, H: TILE_CELLS }, new Uint16Array((TILE_CELLS + 2) * TILE_CELLS));
  expect(() => makeTiles(odd)).toThrow(/not a whole number/);
});

test('sampleX and sampleZ: sample centres, and the column and row past the last on the map edge', () => {
  const m = meta.mPerPx;
  for (const i of [0, 1, 17, meta.W - 1]) expect(sampleX(hf, i)).toBeCloseTo((i + 0.5) * m - hf.proj.sizeX / 2, 6);
  for (const j of [0, 1, 17, meta.H - 1]) expect(sampleZ(hf, j)).toBeCloseTo((j + 0.5) * m - hf.proj.sizeZ / 2, 6);
  expect(sampleX(hf, meta.W)).toBe(hf.proj.sizeX / 2);
  expect(sampleZ(hf, meta.H)).toBe(hf.proj.sizeZ / 2);
});

test('halfResolution: the same map with half the samples, each the mean of a 2 x 2 block', () => {
  expect(hf.meta.W).toBe(logic.meta.W / 2);
  expect(hf.meta.H).toBe(logic.meta.H / 2);
  expect(hf.meta.mPerPx).toBe(2 * logic.meta.mPerPx);
  expect(hf.proj.sizeX).toBe(logic.proj.sizeX);
  expect(hf.proj.sizeZ).toBe(logic.proj.sizeZ);
  for (const [i, j] of [[0, 0], [100, 200], [511, 640], [hf.meta.W - 1, hf.meta.H - 1]]) {
    const mean = (logic.cell(2 * i, 2 * j) + logic.cell(2 * i + 1, 2 * j) + logic.cell(2 * i, 2 * j + 1) + logic.cell(2 * i + 1, 2 * j + 1)) / 4;
    // Stored in decimetres: rounded to within 5 cm.
    expect(Math.abs(hf.cell(i, j) - mean)).toBeLessThanOrEqual(0.05 + 1e-9);
  }
  const odd = new Heightfield({ ...meta, W: 3, H: 2 }, new Uint16Array(6));
  expect(() => halfResolution(odd)).toThrow(/cannot be halved/);
});
