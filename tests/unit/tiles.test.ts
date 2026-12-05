import { expect, test } from 'vitest';
import { buildTileGeometry, lodFor, makeTiles, MAX_LOD, sampleX, sampleZ, surfaceAt, TILE_CELLS, type Tile } from '../../src/terrain/tiles';
// The tiles of the terrain as drawn: the half-resolution copy of the logic grid.
import { drawn as hf } from './terrain';

const meta = hf.meta;

const tiles = makeTiles(hf);
const tileAt = (ix: number, iz: number): Tile => tiles.find((t) => t.ix === ix && t.iz === iz)!;
const last = tileAt(3, 4);

/** Grid vertex (c, r) of a tile geometry at the given lod: column c runs east, row r runs south. */
const gridIndex = (n: number, c: number, r: number) => r * (n + 1) + c;

test('20 tiles cover the map exactly once', () => {
  const t = makeTiles(hf);
  expect(t.length).toBe(20);
  const hits = new Uint8Array(meta.W * meta.H);
  let outside = 0;
  for (const tile of t) {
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
    expect(t.i0).toBe(t.ix * TILE_CELLS); expect(t.j0).toBe(t.iz * TILE_CELLS);
    expect(t.cx).toBeCloseTo((t.i0 + TILE_CELLS / 2) * meta.mPerPx - hf.proj.sizeX / 2, 6);
    expect(t.cz).toBeCloseTo((t.j0 + TILE_CELLS / 2) * meta.mPerPx - hf.proj.sizeZ / 2, 6);
  }
});

test('tile bounds are real', () => {
  for (const t of tiles) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let j = t.j0; j <= t.j0 + TILE_CELLS; j++) {
      for (let i = t.i0; i <= t.i0 + TILE_CELLS; i++) {
        const h = hf.cell(i, j);
        lo = Math.min(lo, h); hi = Math.max(hi, h);
      }
    }
    expect(t.minY).toBe(lo); expect(t.maxY).toBe(hi);
  }
});

test('bounding sphere holds the geometry at every lod, skirts included', () => {
  for (const t of [tiles[0], tileAt(3, 2), last]) {
    const cy = (t.minY + t.maxY) / 2;
    for (const lod of [0, MAX_LOD]) {
      const pos = buildTileGeometry(hf, t, lod).getAttribute('position');
      for (let v = 0; v < pos.count; v++) {
        expect(Math.hypot(pos.getX(v) - t.cx, pos.getY(v) - cy, pos.getZ(v) - t.cz)).toBeLessThanOrEqual(t.radius);
      }
    }
  }
});

test('lodFor', () => {
  expect(lodFor(100, 2500)).toBe(0); expect(lodFor(2499, 2500)).toBe(0); expect(lodFor(2500, 2500)).toBe(1);
  expect(lodFor(5000, 2500)).toBe(2); expect(lodFor(1e9, 2500)).toBe(4); expect(lodFor(NaN, 2500)).toBe(4);
});

test('geometry size per lod', () => {
  for (const lod of [0, 2, 4]) {
    const n = 256 >> lod;
    const g = buildTileGeometry(hf, tiles[0], lod);
    expect(g.index!.count / 3).toBe(2 * n * n + 8 * n);
  }
});

test('attributes and index type', () => {
  const g0 = buildTileGeometry(hf, tiles[0], 0);
  expect(Object.keys(g0.attributes).sort()).toEqual(['normal', 'position']);
  expect(g0.getAttribute('position').count).toBe(257 * 257 + 4 * 257);
  expect(g0.index!.array).toBeInstanceOf(Uint32Array);
  expect(buildTileGeometry(hf, tiles[0], 1).index!.array).toBeInstanceOf(Uint16Array);
});

test('grid heights are real elevations', () => {
  const lod = 3;
  const n = TILE_CELLS >> lod;
  for (const t of tiles) {
    const pos = buildTileGeometry(hf, t, lod).getAttribute('position');
    for (let v = 0; v < (n + 1) * (n + 1); v++) {
      expect(Math.abs(pos.getY(v) - hf.heightAt(pos.getX(v), pos.getZ(v)))).toBeLessThan(0.05);
    }
  }
});

test('grid vertices sit on sample centres, and the map edge closes the last tiles', () => {
  const n = TILE_CELLS >> 2;
  const step = 1 << 2;
  const m = meta.mPerPx;
  const pos = buildTileGeometry(hf, tiles[0], 2).getAttribute('position');
  for (const [c, r] of [[0, 0], [1, 0], [7, 5], [n, n]]) {
    const v = gridIndex(n, c, r);
    expect(pos.getX(v)).toBeCloseTo((c * step + 0.5) * m - hf.proj.sizeX / 2, 2);
    expect(pos.getZ(v)).toBeCloseTo((r * step + 0.5) * m - hf.proj.sizeZ / 2, 2);
    expect(pos.getY(v)).toBeCloseTo(hf.cell(c * step, r * step), 3);
  }
  const edge = buildTileGeometry(hf, last, 2).getAttribute('position');
  for (let k = 0; k <= n; k++) {
    expect(edge.getX(gridIndex(n, n, k))).toBeCloseTo(hf.proj.sizeX / 2, 2);
    expect(edge.getZ(gridIndex(n, k, n))).toBeCloseTo(hf.proj.sizeZ / 2, 2);
    expect(edge.getY(gridIndex(n, n, k))).toBeCloseTo(hf.cell(meta.W - 1, last.j0 + Math.min(k * step, TILE_CELLS - 1)), 3);
  }
  // The column before the map edge is still a true sample centre.
  expect(edge.getX(gridIndex(n, n - 1, 0))).toBeCloseTo((meta.W - step + 0.5) * m - hf.proj.sizeX / 2, 2);
});

test('neighbours share edge vertices at equal lod', () => {
  const lod = 1;
  const n = TILE_CELLS >> lod;
  const a = buildTileGeometry(hf, tileAt(0, 0), lod).getAttribute('position');
  const b = buildTileGeometry(hf, tileAt(1, 0), lod).getAttribute('position');
  const c = buildTileGeometry(hf, tileAt(0, 1), lod).getAttribute('position');
  for (let k = 0; k <= n; k++) {
    const east = gridIndex(n, n, k);
    const west = gridIndex(n, 0, k);
    expect([b.getX(west), b.getY(west), b.getZ(west)]).toEqual([a.getX(east), a.getY(east), a.getZ(east)]);
    const south = gridIndex(n, k, n);
    const north = gridIndex(n, k, 0);
    expect([c.getX(north), c.getY(north), c.getZ(north)]).toEqual([a.getX(south), a.getY(south), a.getZ(south)]);
  }
});

test('normals are unit and mostly up', () => {
  for (const t of tiles) {
    const nrm = buildTileGeometry(hf, t, 2).getAttribute('normal');
    for (let v = 0; v < nrm.count; v++) {
      expect(Math.hypot(nrm.getX(v), nrm.getY(v), nrm.getZ(v))).toBeCloseTo(1, 5);
      expect(nrm.getY(v)).toBeGreaterThan(0);
    }
  }
});

test('normals come from the full-resolution heightfield, the same at every lod', () => {
  const t = tileAt(2, 3);
  const fine = buildTileGeometry(hf, t, 0).getAttribute('normal');
  const coarse = buildTileGeometry(hf, t, 3).getAttribute('normal');
  const n = TILE_CELLS >> 3;
  for (const [c, r] of [[0, 0], [5, 9], [n, n], [17, 3]]) {
    const vf = gridIndex(TILE_CELLS, c * 8, r * 8);
    const vc = gridIndex(n, c, r);
    expect([coarse.getX(vc), coarse.getY(vc), coarse.getZ(vc)]).toEqual([fine.getX(vf), fine.getY(vf), fine.getZ(vf)]);
  }
});

test('the first grid triangle faces up', () => {
  const g = buildTileGeometry(hf, tiles[0], 0);
  const pos = g.getAttribute('position');
  const [a, b, c] = [0, 1, 2].map((k) => g.index!.getX(k));
  const ux = pos.getX(b) - pos.getX(a); const uz = pos.getZ(b) - pos.getZ(a);
  const vx = pos.getX(c) - pos.getX(a); const vz = pos.getZ(c) - pos.getZ(a);
  // y component of the geometric normal (b - a) x (c - a)
  expect(uz * vx - ux * vz).toBeGreaterThan(0);
});

test('skirts drop 60 m per lod doubling below every edge vertex', () => {
  for (const lod of [0, 3]) {
    const n = TILE_CELLS >> lod;
    const pos = buildTileGeometry(hf, tileAt(2, 2), lod).getAttribute('position');
    const tops = new Map<string, number>();
    for (let v = 0; v < (n + 1) * (n + 1); v++) tops.set(`${pos.getX(v)},${pos.getZ(v)}`, pos.getY(v));
    let skirt = 0;
    for (let v = (n + 1) * (n + 1); v < pos.count; v++, skirt++) {
      const top = tops.get(`${pos.getX(v)},${pos.getZ(v)}`);
      expect(top).toBeDefined();
      expect(top! - pos.getY(v)).toBeCloseTo(60 * 2 ** lod, 3);
    }
    expect(skirt).toBe(4 * (n + 1));
  }
});

test('skirt triangles face out of the tile', () => {
  const lod = 2;
  const n = TILE_CELLS >> lod;
  const g = buildTileGeometry(hf, tileAt(2, 2), lod);
  const pos = g.getAttribute('position');
  const outward = [[0, -1], [1, 0], [0, 1], [-1, 0]]; // north, east, south, west as (x, z)
  outward.forEach(([ox, oz], e) => {
    for (let k = 0; k < 2 * n; k++) {
      const first = 3 * (2 * n * n + e * 2 * n + k);
      const [a, b, c] = [0, 1, 2].map((q) => g.index!.getX(first + q));
      const u = [pos.getX(b) - pos.getX(a), pos.getY(b) - pos.getY(a), pos.getZ(b) - pos.getZ(a)];
      const v = [pos.getX(c) - pos.getX(a), pos.getY(c) - pos.getY(a), pos.getZ(c) - pos.getZ(a)];
      const nx = u[1] * v[2] - u[2] * v[1];
      const nz = u[0] * v[1] - u[1] * v[0];
      expect(nx * ox + nz * oz).toBeGreaterThan(0);
    }
  });
});

test('surfaceAt follows the triangles of the tile geometry at each level of detail', () => {
  for (const tile of [tiles[9], last]) {
    for (let lod = 0; lod <= MAX_LOD; lod++) {
      const g = buildTileGeometry(hf, tile, lod);
      const pos = g.getAttribute('position');
      const index = g.index!;
      const n = TILE_CELLS >> lod;
      // Every 37th surface triangle: its corners and its centroid lie on surfaceAt, and the slope matches its plane.
      for (let t = 0; t < 2 * n * n; t += 37) {
        const v = [0, 1, 2].map((k) => index.getX(3 * t + k));
        const p = v.map((i) => ({ x: pos.getX(i), y: pos.getY(i), z: pos.getZ(i) }));
        const c = { x: (p[0].x + p[1].x + p[2].x) / 3, y: (p[0].y + p[1].y + p[2].y) / 3, z: (p[0].z + p[1].z + p[2].z) / 3 };
        for (const q of [...p, c]) expect(surfaceAt(hf, tile, lod, q.x, q.z).y).toBeCloseTo(q.y, 2);
        const ux = p[1].x - p[0].x; const uy = p[1].y - p[0].y; const uz = p[1].z - p[0].z;
        const wx = p[2].x - p[0].x; const wy = p[2].y - p[0].y; const wz = p[2].z - p[0].z;
        const nx = uy * wz - uz * wy; const ny = uz * wx - ux * wz; const nz = ux * wy - uy * wx;
        expect(surfaceAt(hf, tile, lod, c.x, c.z).gradient).toBeCloseTo(Math.hypot(nx, nz) / Math.abs(ny), 3);
      }
    }
  }
});

test('surfaceAt matches the full-resolution heightfield at lod 0 sample centres', () => {
  const tile = tiles[13];
  for (const [di, dj] of [[0, 0], [17, 200], [255, 3], [128, 128]]) {
    const x = sampleX(hf, tile.i0 + di);
    const z = sampleZ(hf, tile.j0 + dj);
    expect(surfaceAt(hf, tile, 0, x, z).y).toBeCloseTo(hf.heightAt(x, z), 3);
  }
});
