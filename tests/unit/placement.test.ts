import { expect, test } from 'vitest';
import { buildDensityMap, placeTrees, TREELINE_M, type TreeInstance } from '../../src/forest/placement';
import { makeTiles, sampleX, sampleZ, TILE_CELLS, type Tile } from '../../src/terrain/tiles';
import { drawn, hf } from './terrain';

// As the app does it: the density map from the logic grid, trees placed on the tiles of the terrain as drawn.
const d = buildDensityMap(hf);
const tiles = makeTiles(drawn);

/** The tile whose footprint holds the point at lat, lon. */
function tileAt(lat: number, lon: number): Tile {
  const p = drawn.proj.toWorld(lat, lon);
  return tiles.find((t) => p.x >= sampleX(drawn, t.i0) && p.x < sampleX(drawn, t.i0 + TILE_CELLS)
    && p.z >= sampleZ(drawn, t.j0) && p.z < sampleZ(drawn, t.j0 + TILE_CELLS))!;
}

test('density map shape', () => {
  // ceil(size / 52) cells along each axis.
  expect([d.width, d.height]).toEqual([394, 493]);
  expect(d.data).toHaveLength(394 * 493);
  let zeros = 0;
  let dense = 0;
  for (const v of d.data) { if (v === 0) zeros++; if (v > 128) dense++; }
  expect(zeros).toBeGreaterThan(1000);
  expect(dense).toBeGreaterThan(1000);
});

test('density follows the rules: bare above the tree line and on cliffs, sparse on the valley floor', () => {
  const cellX = hf.proj.sizeX / d.width;
  const cellZ = hf.proj.sizeZ / d.height;
  for (let cj = 0; cj < d.height; cj++) {
    for (let ci = 0; ci < d.width; ci++) {
      const x = (ci + 0.5) * cellX - hf.proj.sizeX / 2;
      const z = (cj + 0.5) * cellZ - hf.proj.sizeZ / 2;
      const h = hf.heightAt(x, z);
      const slope = hf.slopeDegAt(x, z);
      const v = d.data[cj * d.width + ci];
      if (h > TREELINE_M + 130 || slope > 38) expect(v).toBe(0);
      if (h < 900 && slope < 5) expect(v).toBeLessThanOrEqual(Math.ceil(0.06 * 255));
    }
  }
});

test('deterministic', () => {
  expect(placeTrees(drawn, d, tiles[10], 5000)).toEqual(placeTrees(drawn, d, tiles[10], 5000));
});

test('respects the cap, and a lower cap thins the same trees evenly', () => {
  const all = placeTrees(drawn, d, tiles[10], 1_000_000);
  const few = placeTrees(drawn, d, tiles[10], 100);
  expect(few.length).toBeLessThanOrEqual(100);
  expect(few).toEqual(all.slice(0, 100));
  // The first trees are spread over the whole tile, not bunched in one corner.
  const t = tiles[10];
  const x0 = sampleX(drawn, t.i0);
  const z0 = sampleZ(drawn, t.j0);
  const w = sampleX(drawn, t.i0 + TILE_CELLS) - x0;
  const quarters = [0, 0, 0, 0];
  const share = all.slice(0, Math.floor(all.length / 4));
  for (const tr of share) quarters[(tr.x - x0 < w / 2 ? 0 : 1) + (tr.z - z0 < w / 2 ? 0 : 2)]++;
  const full = [0, 0, 0, 0];
  for (const tr of all) full[(tr.x - x0 < w / 2 ? 0 : 1) + (tr.z - z0 < w / 2 ? 0 : 2)]++;
  for (let q = 0; q < 4; q++) expect(quarters[q]).toBeCloseTo(full[q] / 4, -2);
});

test('no trees high up, on cliffs, or outside the tile', () => {
  let count = 0;
  const bad: string[] = [];
  for (const t of tiles) {
    const x0 = sampleX(drawn, t.i0);
    const x1 = sampleX(drawn, t.i0 + TILE_CELLS);
    const z0 = sampleZ(drawn, t.j0);
    const z1 = sampleZ(drawn, t.j0 + TILE_CELLS);
    const trees: TreeInstance[] = placeTrees(drawn, d, t, 5000);
    count += trees.length;
    // Checked in plain code and reported together: there are tens of thousands of trees.
    for (const tr of trees) {
      const faults = [
        tr.y >= TREELINE_M + 131 && 'above the tree line',
        drawn.slopeDegAt(tr.x, tr.z) > 38.5 && 'on a cliff',
        (tr.x < x0 || tr.x >= x1 || tr.z < z0 || tr.z >= z1) && 'outside its tile',
        Math.abs(tr.y - drawn.heightAt(tr.x, tr.z)) > 1.5 && 'off the ground',
        (tr.height < 14 || tr.height > 26) && 'wrong height',
        (tr.yaw < 0 || tr.yaw >= 2 * Math.PI) && 'yaw out of range',
      ].filter(Boolean);
      if (faults.length > 0) bad.push(`tile ${t.ix},${t.iz} tree at ${tr.x.toFixed(1)},${tr.z.toFixed(1)}: ${faults.join(', ')}`);
    }
  }
  expect(bad.slice(0, 10)).toEqual([]);
  expect(count).toBeGreaterThan(20_000);
});

test('summit tile is bare, valley-side tile is wooded', () => {
  // The tile holding the Zugspitze reaches far down from the summit, to forest at the foot of its
  // north face, about 1600 m high and 1.1 to 1.5 km away; so bareness is checked within 1 km of the summit.
  const summit = drawn.proj.toWorld(47.42122, 10.98632);
  const nearSummit = placeTrees(drawn, d, tileAt(47.42122, 10.98632), 5000)
    .filter((t) => Math.hypot(t.x - summit.x, t.z - summit.z) < 1000);
  expect(nearSummit.length).toBeLessThan(10);
  expect(placeTrees(drawn, d, tileAt(47.47, 11.08), 5000).length).toBeGreaterThan(1000);
});
