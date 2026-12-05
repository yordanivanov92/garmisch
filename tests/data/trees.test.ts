// The baked trees and land cover (npm run bake:trees): public/data/trees/{index.json, *.bin} and public/data/landcover.zl
// (or GARMISCH_DATA_DIR's) against the contract in src/data/formats.ts, the terrain, the level-2 masks, the buildings,
// features.json, the forest answer of the extract and tools/bake/reports/trees.json. Every check here recomputes what
// it needs from those inputs; none reuses the bake's own placement code.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { expect, test } from 'vitest';
import {
  CHUNK_SIZE, MASK_SAMPLES, SDF_UNIT, SDF_ZERO, levelSpacing, maskInfraKind, maskSnowId, tileKey,
  type BuildingIndex, type MapFeatures, type TreeIndex,
} from '../../src/data/formats';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from '../../tools/bake/lib/dataDir';
import { extractChoice, readExtract, ringsOf, type XZ } from '../../tools/bake/lib/osm';
import { FinestTerrain } from '../../tools/bake/lib/sampler';
import { polygonDistance, polylineDistance } from '../../tools/bake/lib/sdf';
import { LOGIC } from '../../tools/bake/lib/world';
import { POISSON_R_M } from '../../tools/bake/trees';

/** Trees keep the Poisson radius, less the 1/50 m position quantisation (at most 0.03 m between two trees). */
const MIN_SPACING_M = POISSON_R_M - 0.1;

const HALF_W = (LOGIC.W * LOGIC.mPerPx) / 2;
const HALF_H = (LOGIC.H * LOGIC.mPerPx) / 2;
const TREES = join(DATA_DIR, 'trees');
const need = (path: string, bake = 'bake:trees'): string => {
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run ${bake} first`);
  return path;
};
const readJson = <T>(path: string, bake?: string): T => JSON.parse(readFileSync(need(path, bake), 'utf8')) as T;

/** mulberry32: small seeded generator, uniform in [0, 1). */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------------------------------------ reading trees

interface Tree { x: number; z: number; y: number; height: number; yaw: number }
interface Chunk { tx: number; tz: number; magic: string; version: number; reserved: number; count: number; x0: number; z0: number; y0: number;
  bytes: number; trees: Tree[] }

function decodeChunk(tx: number, tz: number, buf: Buffer): Chunk {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint32(8, true);
  const [x0, z0, y0] = [dv.getFloat32(12, true), dv.getFloat32(16, true), dv.getFloat32(20, true)];
  const trees: Tree[] = [];
  for (let i = 0, o = 24; i < count && o + 8 <= buf.length; i++, o += 8) {
    trees.push({ x: x0 + dv.getUint16(o, true) / 50, z: z0 + dv.getUint16(o + 2, true) / 50, y: y0 + dv.getUint16(o + 4, true) / 20,
      height: 10 + dv.getUint8(o + 6) / 10, yaw: dv.getUint8(o + 7) / 256 });
  }
  return { tx, tz, magic: buf.toString('latin1', 0, 4), version: dv.getUint16(4, true), reserved: dv.getUint16(6, true), count, x0, z0, y0,
    bytes: buf.length, trees };
}

let treesCache: { index: TreeIndex; chunks: Chunk[] } | null = null;
function baked(): { index: TreeIndex; chunks: Chunk[] } {
  if (!treesCache) {
    const index = readJson<TreeIndex>(join(TREES, 'index.json'));
    const chunks = index.chunks.map(([tx, tz]) => decodeChunk(tx, tz, readFileSync(need(join(TREES, `${tileKey(tx, tz)}.bin`)))));
    treesCache = { index, chunks };
  }
  return treesCache;
}
const allTrees = (): Tree[] => baked().chunks.flatMap((c) => c.trees);

// ------------------------------------------------------------------------------------------------ the inputs

let terrainCache: FinestTerrain | null = null;
const terrain = (): FinestTerrain => (terrainCache ??= FinestTerrain.load(DATA_DIR));

const maskCache = new Map<string, Uint8Array | null>();
function mask2(tx: number, tz: number): Uint8Array | null {
  const key = tileKey(tx, tz);
  if (!maskCache.has(key)) {
    const path = join(DATA_DIR, 'terrain/2', `${key}.mask.zl`);
    maskCache.set(key, existsSync(path) ? new Uint8Array(inflateSync(readFileSync(path))) : null);
  }
  return maskCache.get(key)!;
}
/** Level 2 at (x, z): the snow id and infrastructure kind of the pixel containing it, the bilinear distances in metres. */
function maskAt(x: number, z: number): { snowId: number; infraKind: number; snowM: number; infraM: number } {
  const s = levelSpacing(2);
  const tx = Math.min(15, Math.floor((x + HALF_W) / CHUNK_SIZE));
  const tz = Math.min(19, Math.floor((z + HALF_H) / CHUNK_SIZE));
  const m = mask2(tx, tz);
  if (!m) return { snowId: 0, infraKind: 0, snowM: -Infinity, infraM: -Infinity };
  const lx = (x + HALF_W - tx * CHUNK_SIZE) / s;
  const lz = (z + HALF_H - tz * CHUNK_SIZE) / s;
  const at = (c: number, r: number) => 4 * ((r + 1) * MASK_SAMPLES + c + 1);
  const k = at(Math.min(255, Math.floor(lx)), Math.min(255, Math.floor(lz)));
  const i = Math.floor(lx - 0.5);
  const j = Math.floor(lz - 0.5);
  const fu = lx - 0.5 - i;
  const fv = lz - 0.5 - j;
  const bil = (ch: number) => ((m[at(i, j) + ch] * (1 - fu) + m[at(i + 1, j) + ch] * fu) * (1 - fv)
    + (m[at(i, j + 1) + ch] * (1 - fu) + m[at(i + 1, j + 1) + ch] * fu) * fv - SDF_ZERO) * SDF_UNIT;
  return { snowId: maskSnowId(m[k], m[k + 1]), infraKind: maskInfraKind(m[k + 1]), snowM: bil(2), infraM: bil(3) };
}

/** Far-LOD footprints of every building: the top (part 1) vertices of its far LOD in ring order. */
let footprintCache: { ring: XZ[]; x0: number; z0: number; x1: number; z1: number }[] | null = null;
function footprints(): { ring: XZ[]; x0: number; z0: number; x1: number; z1: number }[] {
  if (footprintCache) return footprintCache;
  const index = readJson<BuildingIndex>(join(DATA_DIR, 'buildings/index.json'), 'bake:buildings');
  footprintCache = [];
  for (const c of index.chunks) {
    const buf = readFileSync(join(DATA_DIR, 'buildings', `${c.key}.bin`));
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const count = dv.getUint16(6, true);
    const [x0, z0] = [dv.getFloat32(8, true), dv.getFloat32(12, true)];
    const [nv, ni, fv] = [20, 24, 28].map((o) => dv.getUint32(o, true));
    const rings: XZ[][] = Array.from({ length: count }, () => []);
    for (let v = 0, o = 36 + 12 * nv + 4 * ni; v < fv; v++, o += 12) {
      if (dv.getUint8(o + 9) !== 1) continue;
      rings[dv.getUint16(o + 10, true)].push({ x: x0 - 384 + dv.getUint16(o, true) / 32, z: z0 - 384 + dv.getUint16(o + 4, true) / 32 });
    }
    for (const ring of rings) {
      if (ring.length < 3) continue;
      const xs = ring.map((p) => p.x);
      const zs = ring.map((p) => p.z);
      footprintCache.push({ ring, x0: Math.min(...xs), z0: Math.min(...zs), x1: Math.max(...xs), z1: Math.max(...zs) });
    }
  }
  return footprintCache;
}

/** A uniform grid of items by their bounding boxes grown by `grow`, for point queries. */
function gridOf<T extends { x0: number; z0: number; x1: number; z1: number }>(items: T[], cell: number, grow: number): (x: number, z: number) => T[] {
  const grid = new Map<number, T[]>();
  const key = (i: number, j: number) => i * 100_000 + j;
  for (const it of items) {
    for (let i = Math.floor((it.x0 - grow) / cell); i <= Math.floor((it.x1 + grow) / cell); i++) {
      for (let j = Math.floor((it.z0 - grow) / cell); j <= Math.floor((it.z1 + grow) / cell); j++) {
        const k = key(i, j);
        (grid.get(k) ?? grid.set(k, []).get(k)!).push(it);
      }
    }
  }
  return (x, z) => grid.get(key(Math.floor(x / cell), Math.floor(z / cell))) ?? [];
}

/** The forest answer of the extract as polygons (outer and inner rings of each element, even-odd per element). */
function forestPolygons(): { rings: XZ[][]; x0: number; z0: number; x1: number; z1: number }[] {
  const choice = extractChoice();
  return readExtract('forest', choice.dir).elements.map((e) => {
    const { outer, inner } = ringsOf(e);
    const rings = [...outer, ...inner];
    const pts = rings.flat();
    return { rings, x0: Math.min(...pts.map((p) => p.x)), z0: Math.min(...pts.map((p) => p.z)), x1: Math.max(...pts.map((p) => p.x)),
      z1: Math.max(...pts.map((p) => p.z)) };
  }).filter((p) => p.rings.length > 0);
}
const insideRings = (x: number, z: number, rings: XZ[][]): boolean => {
  let inside = false;
  for (const r of rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const a = r[j];
      const b = r[i];
      if ((a.z > z) !== (b.z > z) && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
    }
  }
  return inside;
};

const slopeDeg = (x: number, z: number): number => {
  const t = terrain();
  const s = levelSpacing(t.levelAt(x, z));
  const dx = (t.heightAt(x + s, z) - t.heightAt(x - s, z)) / (2 * s);
  const dz = (t.heightAt(x, z + s) - t.heightAt(x, z - s)) / (2 * s);
  return (Math.atan(Math.hypot(dx, dz)) * 180) / Math.PI;
};

function landcover(): Uint8Array {
  return new Uint8Array(inflateSync(readFileSync(need(join(DATA_DIR, 'landcover.zl')))));
}

// ------------------------------------------------------------------------------------------------ tests

test('files match the index', () => {
  const { index, chunks } = baked();
  expect(index.format).toBe('garmisch-trees-1');
  const files = readdirSync(TREES).filter((f) => f.endsWith('.bin')).sort();
  expect(files).toEqual(index.chunks.map(([tx, tz]) => `${tileKey(tx, tz)}.bin`).sort());
  let total = 0;
  for (const c of chunks) {
    const entry = index.chunks.find(([tx, tz]) => tx === c.tx && tz === c.tz)!;
    expect(c.magic).toBe('GTRE');
    expect(c.version).toBe(1);
    expect(c.reserved).toBe(0);
    expect(c.count).toBe(entry[2]);
    expect(c.count).toBeGreaterThan(0);
    expect(c.bytes).toBe(24 + 8 * c.count);
    expect(c.x0).toBe(-HALF_W + c.tx * CHUNK_SIZE);
    expect(c.z0).toBe(-HALF_H + c.tz * CHUNK_SIZE);
    for (const t of c.trees) {
      expect(t.x >= c.x0 && t.x < c.x0 + CHUNK_SIZE && t.z >= c.z0 && t.z < c.z0 + CHUNK_SIZE).toBe(true);
    }
    total += c.count;
  }
  expect(index.total).toBe(total);
  // Sorted by tz, then tx.
  const keys = index.chunks.map(([tx, tz]) => tz * 1000 + tx);
  expect(keys).toEqual([...keys].sort((a, b) => a - b));
});

test('trees stand on the ground', () => {
  const t = terrain();
  let worst = 0;
  let checked = 0;
  allTrees().forEach((tree, i) => {
    if (i % 50 !== 0) return;
    worst = Math.max(worst, Math.abs(tree.y - (t.heightAt(tree.x, tree.z) - 0.5)));
    checked++;
  });
  expect(checked).toBeGreaterThan(10_000);
  expect(worst).toBeLessThanOrEqual(0.08);
});

test('no tree where it must not be', () => {
  const features = readJson<MapFeatures>(join(DATA_DIR, 'features.json'), 'bake:features');
  const nearFootprints = gridOf(footprints(), 32, 3);
  const lifts = features.lifts.map((l) => {
    const line = l.supports.map((s) => ({ x: s.x, z: s.z }));
    const xs = line.map((p) => p.x);
    const zs = line.map((p) => p.z);
    return { line, x0: Math.min(...xs), z0: Math.min(...zs), x1: Math.max(...xs), z1: Math.max(...zs) };
  });
  const nearLifts = gridOf(lifts, 64, 12);
  const t = terrain();
  const bad = { maskCode: 0, snowMargin: 0, infraMargin: 0, footprint: 0, lift: 0, station: 0, above1860: 0, slope42: 0 };
  const examples: string[] = [];
  const note = (k: keyof typeof bad, tree: Tree) => {
    bad[k]++;
    if (examples.length < 10) examples.push(`${k} at ${tree.x.toFixed(2)}, ${tree.z.toFixed(2)}`);
  };
  for (const tree of allTrees()) {
    const p = { x: tree.x, z: tree.z };
    const m = maskAt(tree.x, tree.z);
    if (m.snowId !== 0 || m.infraKind !== 0) note('maskCode', tree);
    if (m.snowM > -2) note('snowMargin', tree);
    if (m.infraM > -2) note('infraMargin', tree);
    if (nearFootprints(tree.x, tree.z).some((f) => polygonDistance(p, f.ring, []) > -3)) note('footprint', tree);
    if (nearLifts(tree.x, tree.z).some((l) => polylineDistance(p, l.line) < 12)) note('lift', tree);
    if (features.stations.some((s) => Math.hypot(s.x - tree.x, s.z - tree.z) < 6)) note('station', tree);
    if (t.heightAt(tree.x, tree.z) > 1860) note('above1860', tree);
    if (slopeDeg(tree.x, tree.z) > 42) note('slope42', tree);
  }
  expect({ bad, examples }).toEqual({ bad: { maskCode: 0, snowMargin: 0, infraMargin: 0, footprint: 0, lift: 0, station: 0, above1860: 0,
    slope42: 0 }, examples: [] });
});

test('no crown over painted snow: trunks keep the snow margin the report states', () => {
  const report = readJson<{ parameters: { snowMarginM: number; crownRadiusM: number } }>(join(TERRAIN_REPORTS_DIR, 'trees.json'));
  // Level-2 snow is drawn where the bilinear distance exceeds paintThresholdM (−0.5 m for pistes, −1 m for loipen at 5 m
  // pixels); a crown must stay outside that.
  expect(report.parameters.snowMarginM).toBeGreaterThanOrEqual(report.parameters.crownRadiusM + 1);
  let worst = -Infinity;
  for (const tree of allTrees()) worst = Math.max(worst, maskAt(tree.x, tree.z).snowM);
  // 1e-6 m of rounding: the bake keeps a trunk whose bilinear distance is exactly −snowMarginM (it clears above it), and
  // this test computes the same bilinear weights in another order of operations (from the tile corner, not the chunk's).
  expect(worst).toBeLessThanOrEqual(-report.parameters.snowMarginM + 1e-6);
});

test('trees only in forest', () => {
  const polygons = forestPolygons();
  const near = gridOf(polygons, 256, 0);
  const trees = allTrees();
  const rnd = seeded(909);
  const outside: string[] = [];
  for (let k = 0; k < 10_000; k++) {
    const t = trees[Math.floor(rnd() * trees.length)];
    if (!near(t.x, t.z).some((p) => insideRings(t.x, t.z, p.rings))) outside.push(`${t.x.toFixed(2)}, ${t.z.toFixed(2)}`);
  }
  expect(outside.slice(0, 10)).toEqual([]);
});

/** Smallest distance between a tree of `a` and a different tree of `b`. */
function minDistance(a: Tree[], b: Tree[]): number {
  const cell = 8;
  const grid = new Map<number, Tree[]>();
  const key = (i: number, j: number) => i * 100_000 + j;
  for (const t of b) {
    const k = key(Math.floor(t.x / cell), Math.floor(t.z / cell));
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(t);
  }
  let best = Infinity;
  for (const t of a) {
    const i = Math.floor(t.x / cell);
    const j = Math.floor(t.z / cell);
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      for (const q of grid.get(key(i + di, j + dj)) ?? []) if (q !== t) best = Math.min(best, Math.hypot(t.x - q.x, t.z - q.z));
    }
  }
  return best;
}

test('spacing', () => {
  const chunks = baked().chunks.filter((c) => c.count >= 100);
  const rnd = seeded(2020);
  const picked = new Set<Chunk>();
  while (picked.size < Math.min(20, chunks.length)) picked.add(chunks[Math.floor(rnd() * chunks.length)]);
  for (const c of picked) expect(minDistance(c.trees, c.trees)).toBeGreaterThanOrEqual(MIN_SPACING_M);
});

test('spacing holds across chunk borders', () => {
  const byKey = new Map(baked().chunks.map((c) => [tileKey(c.tx, c.tz), c]));
  let pairs = 0;
  let worst = Infinity;
  for (const c of baked().chunks) {
    // East and south neighbours (and the two diagonals below): every pair of touching chunks once.
    for (const [dx, dz] of [[1, 0], [0, 1], [1, 1], [-1, 1]]) {
      const n = byKey.get(tileKey(c.tx + dx, c.tz + dz));
      if (!n) continue;
      const m = POISSON_R_M + 2;
      const edge = (t: Tree, o: Chunk) => t.x > o.x0 - m && t.x < o.x0 + CHUNK_SIZE + m && t.z > o.z0 - m && t.z < o.z0 + CHUNK_SIZE + m;
      const a = c.trees.filter((t) => edge(t, n));
      const b = n.trees.filter((t) => edge(t, c));
      if (a.length === 0 || b.length === 0) continue;
      pairs++;
      worst = Math.min(worst, minDistance(a, b));
    }
  }
  expect(pairs).toBeGreaterThan(100);
  expect(worst).toBeGreaterThanOrEqual(MIN_SPACING_M);
});

test('land cover agrees with the trees', () => {
  const lc = landcover();
  expect(lc.length).toBe(10_485_760);
  const W = LOGIC.W;
  const cellOf = (t: Tree) => Math.min(LOGIC.H - 1, Math.floor((t.z + HALF_H) / 10)) * W + Math.min(W - 1, Math.floor((t.x + HALF_W) / 10));
  // 100 m blocks: tree count against mean forest value.
  const BW = Math.ceil(W / 10);   // 205: the last column of blocks is 8 cells wide
  const BH = LOGIC.H / 10;
  const count = new Float64Array(BW * BH);
  const forest = new Float64Array(BW * BH);
  let inZero = 0;
  for (const t of allTrees()) {
    const c = cellOf(t);
    if (lc[2 * c] === 0) inZero++;
    count[Math.floor(c / W / 10) * BW + Math.floor((c % W) / 10)]++;
  }
  for (let j = 0; j < LOGIC.H; j++) for (let i = 0; i < W; i++) forest[Math.floor(j / 10) * BW + Math.floor(i / 10)] += lc[2 * (j * W + i)] / 100;
  expect(inZero).toBe(0);
  const n = BW * BH;
  const mean = (a: Float64Array) => a.reduce((s, v) => s + v, 0) / n;
  const mc = mean(count);
  const mf = mean(forest);
  let sxy = 0, sxx = 0, syy = 0;
  for (let k = 0; k < n; k++) {
    sxy += (count[k] - mc) * (forest[k] - mf);
    sxx += (count[k] - mc) ** 2;
    syy += (forest[k] - mf) ** 2;
  }
  expect(sxy / Math.sqrt(sxx * syy)).toBeGreaterThan(0.8);
  // Built-up: some cells are built up, and towns are not forest.
  let built = 0;
  for (let k = 0; k < W * LOGIC.H; k++) if (lc[2 * k + 1] > 0) built++;
  expect(built).toBeGreaterThan(10_000);
});

test('a prefix keeps the same share of closed forest in every chunk and across chunk borders', () => {
  // Closed forest: trees in land cover cells whose forest value is at least 230 (mean suitability ≥ 0.9). The app draws
  // the first N trees of a chunk at lower quality; that prefix must thin closed forest alike in every chunk, or a
  // density step shows along the straight chunk border.
  const lc = landcover();
  const closed = (t: Tree) => lc[2 * (Math.min(LOGIC.H - 1, Math.floor((t.z + HALF_H) / 10)) * LOGIC.W
    + Math.min(LOGIC.W - 1, Math.floor((t.x + HALF_W) / 10)))] >= 230;
  const share = new Map<string, number>();
  const off: string[] = [];
  for (const c of baked().chunks) {
    const n = c.trees.filter(closed).length;
    if (n < 400) continue;
    const s = c.trees.slice(0, Math.ceil(c.count / 10)).filter(closed).length / n;
    share.set(tileKey(c.tx, c.tz), s);
    if (s < 0.075 || s > 0.125) off.push(`${tileKey(c.tx, c.tz)}: ${(100 * s).toFixed(1)} % of ${n}`);
  }
  expect(share.size).toBeGreaterThan(100);
  expect(off).toEqual([]);
  const steps: string[] = [];
  for (const c of baked().chunks) {
    const a = share.get(tileKey(c.tx, c.tz));
    if (a === undefined) continue;
    for (const [dx, dz] of [[1, 0], [0, 1], [1, 1], [-1, 1]]) {
      const b = share.get(tileKey(c.tx + dx, c.tz + dz));
      if (b !== undefined && Math.max(a, b) / Math.min(a, b) > 1.25) steps.push(`${tileKey(c.tx, c.tz)} | ${tileKey(c.tx + dx, c.tz + dz)}`);
    }
  }
  expect(steps).toEqual([]);
});

test('no row and no density step along the chunk borders, at full density and in the 5 % and 10 % prefixes', () => {
  // Tree density in 4 m bands by signed distance to an interior chunk border (negative: in the chunk west or north of
  // it), within 12 m of it, relative to the bands 20–40 m from it on both sides (the same forest, away from the
  // border). Trees within 40 m of a border of the other direction are left out (corners); the map's outer edges are
  // no chunk border (a Poisson set packs a little against its own boundary there). Measured on this bake, bands from
  // −12 to +12 m: full 1.003 0.997 1.001 0.997 1.006 0.995; 10 % 1.016 0.988 0.985 1.002 1.011 0.969; 5 % 1.015 0.984
  // 1.001 1.000 1.001 0.971 (about 22,000, 2,200 and 1,100 trees per band). The bake before it, candidates drawn chunk
  // by chunk, had 1.66 and 0.50 in the 2 m bands either side of the border at full density.
  const COLS = (2 * HALF_W) / CHUNK_SIZE;
  const ROWS = (2 * HALF_H) / CHUNK_SIZE;
  const W = 4, REACH = 12;
  const lines: string[] = [];
  const all: number[] = [];
  for (const f of [1, 0.1, 0.05]) {
    const bands = new Array(2 * (REACH / W)).fill(0);
    let ref = 0;
    for (const c of baked().chunks) {
      for (const t of c.trees.slice(0, Math.ceil(f * c.count))) {
        const lx = t.x - (c.tx * CHUNK_SIZE - HALF_W), lz = t.z - (c.tz * CHUNK_SIZE - HALF_H);
        // [distance along the normal, signed; distance to the borders of the other direction], for each direction.
        for (const [a, b, first, last] of [[lx, lz, c.tx === 0, c.tx === COLS - 1], [lz, lx, c.tz === 0, c.tz === ROWS - 1]] as const) {
          if (Math.min(b, CHUNK_SIZE - b) < 40) continue;
          const s = a < CHUNK_SIZE / 2 ? (first ? Infinity : a) : (last ? Infinity : a - CHUNK_SIZE);
          if (Math.abs(s) < REACH) bands[Math.floor((s + REACH) / W)]++;
          else if (Math.abs(s) >= 20 && Math.abs(s) < 40) ref++;
        }
      }
    }
    const rel = bands.map((n) => n / (ref / ((2 * 20) / W)));
    lines.push(`${f}: ${rel.map((v) => v.toFixed(3)).join(' ')} (${Math.round(ref / 10)} per band)`);
    all.push(...rel.map((v) => (f === 1 ? (v - 1) / 0.05 : (v - 1) / 0.1)));
  }
  // Full density within ±5 %; the prefixes (fewer trees per band) within ±10 %.
  expect(Math.max(...all.map(Math.abs)), lines.join('\n')).toBeLessThanOrEqual(1);
});

test('prefixes are even thinnings', () => {
  const big = baked().chunks.filter((c) => c.count >= 2000);
  expect(big.length).toBeGreaterThan(10);
  for (const c of big) {
    const span = (trees: Tree[]) => {
      const xs = trees.map((t) => t.x);
      const zs = trees.map((t) => t.z);
      return [Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs)];
    };
    const [ax, az] = span(c.trees);
    const [px, pz] = span(c.trees.slice(0, Math.ceil(c.count / 10)));
    expect(px).toBeGreaterThanOrEqual(0.8 * ax);
    expect(pz).toBeGreaterThanOrEqual(0.8 * az);
  }
});

test('count and size', () => {
  const { index } = baked();
  expect(index.total).toBeGreaterThanOrEqual(1_000_000);
  expect(index.total).toBeLessThanOrEqual(4_500_000);
  const bytes = readdirSync(TREES).filter((f) => f.endsWith('.bin')).reduce((s, f) => s + statSync(join(TREES, f)).size, 0);
  expect(bytes).toBeLessThanOrEqual(40_000_000);
  expect(statSync(join(DATA_DIR, 'landcover.zl')).size).toBeLessThanOrEqual(4_000_000);
});

test('the report names the extract and the outputs', () => {
  const report = readJson<{ extract: { kind: string; dir: string; forestTimestamp: string }; total: number; sha256: Record<string, string> }>(
    join(TERRAIN_REPORTS_DIR, 'trees.json'));
  const choice = extractChoice();
  expect(report.extract.kind).toBe(choice.kind);
  expect(report.extract.forestTimestamp).toBe(readExtract('forest', choice.dir).timestamp);
  expect(report.total).toBe(baked().index.total);
  const sha = (rel: string) => createHash('sha256').update(readFileSync(join(DATA_DIR, rel))).digest('hex');
  expect(report.sha256['landcover.zl']).toBe(sha('landcover.zl'));
  expect(report.sha256['trees/index.json']).toBe(sha('trees/index.json'));
  for (const [tx, tz] of baked().index.chunks) expect(report.sha256[`trees/${tileKey(tx, tz)}.bin`]).toBe(sha(`trees/${tileKey(tx, tz)}.bin`));
});
