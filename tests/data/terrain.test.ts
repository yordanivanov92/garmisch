// The baked terrain pyramid and logic grid (npm run bake:pyramid) against the contract in src/data/formats.ts and
// published facts. Reads public/data/ and tools/bake/reports/ only (or GARMISCH_DATA_DIR and its ../reports).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { describe, expect, test } from 'vitest';
import {
  TILE_CELLS, TILE_SAMPLES, levelSpacing, tileKey, type MapMeta, type TerrainIndex,
} from '../../src/data/formats';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from '../../tools/bake/lib/dataDir';
import { FinestTerrain } from '../../tools/bake/lib/sampler';
import { readExtract } from '../../tools/bake/lib/osm';
import { DETAIL_AREAS, LOGIC, ORIGIN, latLonToWorld, utmToWorld } from '../../tools/bake/lib/world';
import { readDgm5 } from '../../tools/bake/terrain/decode';
import { distanceInside, type Grid } from '../../tools/bake/terrain/fusion';
import {
  SEAM_SCAN_M, bavarian5m, closeGaps, copernicusOn, closeSeams, kmSeamRuns, lakesFromWater, openSeams, seamSegments, type SummitReport,
} from '../../tools/bake/pyramid';

const DATA = DATA_DIR;
const REPORTS = TERRAIN_REPORTS_DIR;
const TILE_BYTES = TILE_SAMPLES * TILE_SAMPLES * 2;   // 134 162
const GRID = [{ level: 0, cols: 4, rows: 5 }, { level: 1, cols: 8, rows: 10 }, { level: 2, cols: 16, rows: 20 },
  { level: 3, cols: 32, rows: 40 }];

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

/** mulberry32: small seeded generator, uniform in [0, 1). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function need(path: string): string {
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run bake:pyramid first`);
  return path;
}

const index = (): TerrainIndex => readJson<TerrainIndex>(need(join(DATA, 'terrain/index.json')));

const tileCache = new Map<string, Uint16Array>();
/** Tile (tx, tz) of a level as u16 decimetres; null when the level has no such tile. */
function tile(level: number, tx: number, tz: number): Uint16Array | null {
  const key = `${level}/${tileKey(tx, tz)}`;
  if (!tileCache.has(key)) {
    const path = join(DATA, 'terrain', `${key}.bin`);
    if (!existsSync(path)) return null;
    const buf = readFileSync(path);
    const data = new Uint16Array(buf.length / 2);
    for (let i = 0; i < data.length; i++) data[i] = buf.readUInt16LE(2 * i);
    tileCache.set(key, data);
  }
  return tileCache.get(key)!;
}

/** Sample (c, r), c, r ∈ [−1, 257], of a tile in decimetres. */
const at = (t: Uint16Array, c: number, r: number): number => t[(r + 1) * TILE_SAMPLES + c + 1];

/** Level sample (i, j) counted from the map's north-west corner, in metres. */
function sample(level: number, i: number, j: number): number {
  const g = GRID[level];
  const tx = Math.min(Math.floor(i / TILE_CELLS), g.cols - 1);
  const tz = Math.min(Math.floor(j / TILE_CELLS), g.rows - 1);
  const t = tile(level, tx, tz);
  if (!t) throw new Error(`no level ${level} tile ${tx}_${tz} for sample (${i}, ${j})`);
  return at(t, i - tx * TILE_CELLS, j - tz * TILE_CELLS) / 10;
}

/** Tent filter (weights 1, ½ at ±1) of a finer level around its sample (ci, cj), over samples on the map. */
function tentOf(level: number, ci: number, cj: number): number {
  const g = GRID[level];
  const ni = g.cols * TILE_CELLS;
  const nj = g.rows * TILE_CELLS;
  let s = 0;
  let sw = 0;
  for (let b = -1; b <= 1; b++) {
    for (let a = -1; a <= 1; a++) {
      const i = ci + a;
      const j = cj + b;
      if (i < 0 || j < 0 || i > ni || j > nj) continue;
      const wt = (a === 0 ? 1 : 0.5) * (b === 0 ? 1 : 0.5);
      s += wt * sample(level, i, j);
      sw += wt;
    }
  }
  return s / sw;
}

/** The level-2 blend weight ×255 per logic cell, from terrain-source.png. */
function sourceWeights(): Uint8Array {
  const png = PNG.sync.read(readFileSync(need(join(REPORTS, 'terrain-source.png'))));
  expect([png.width, png.height]).toEqual([LOGIC.W, LOGIC.H]);
  const out = new Uint8Array(LOGIC.W * LOGIC.H);
  for (let i = 0; i < out.length; i++) out[i] = png.data[4 * i];
  return out;
}

describe('terrain files', () => {
  test('files match the index', () => {
    const idx = index();
    expect(idx.format).toBe('garmisch-terrain-1');
    expect(idx.grid).toEqual(GRID.slice());
    expect(idx.detailAreas).toEqual(DETAIL_AREAS);
    const counts = [0, 0, 0, 0];
    const listed = new Set<string>();
    let last = -1;
    for (const [level, tx, tz, , , hasMask] of idx.tiles) {
      counts[level]++;
      const order = (level * 1000 + tz) * 1000 + tx;
      expect(order).toBeGreaterThan(last);
      last = order;
      if (level === 3) expect(hasMask).toBe(0);   // levels 0–2: npm run bake:masks sets it (masks.test.ts)
      const name = `${level}/${tileKey(tx, tz)}.bin`;
      listed.add(name);
      expect(statSync(join(DATA, 'terrain', name)).size).toBe(TILE_BYTES);
    }
    expect(counts).toEqual([20, 80, 320, 276]);
    for (let level = 0; level < 4; level++) {
      for (const f of readdirSync(join(DATA, 'terrain', String(level)))) {
        if (f.endsWith('.bin')) expect(listed.has(`${level}/${f}`), `${level}/${f} is not in the index`).toBe(true);
      }
    }
  });

  test('level 3 exists exactly in the detail areas', () => {
    const want = new Set<string>();
    for (const { l2: [tx0, tz0, tx1, tz1] } of DETAIL_AREAS) {
      for (let tz = 2 * tz0; tz <= 2 * tz1 + 1; tz++) for (let tx = 2 * tx0; tx <= 2 * tx1 + 1; tx++) want.add(tileKey(tx, tz));
    }
    const got = new Set(index().tiles.filter((t) => t[0] === 3).map((t) => tileKey(t[1], t[2])));
    expect([...got].sort()).toEqual([...want].sort());
  });

  test('aprons equal neighbours', () => {
    let pairs = 0;
    for (const [level, tx, tz] of index().tiles) {
      const g = GRID[level];
      const t = tile(level, tx, tz)!;
      const east = tile(level, tx + 1, tz);
      const south = tile(level, tx, tz + 1);
      for (let k = -1; k <= 257; k++) {
        if (east) {
          expect(at(t, 256, k)).toBe(at(east, 0, k));
          expect(at(t, 257, k)).toBe(at(east, 1, k));
          expect(at(east, -1, k)).toBe(at(t, 255, k));
        }
        if (south) {
          expect(at(t, k, 256)).toBe(at(south, k, 0));
          expect(at(t, k, 257)).toBe(at(south, k, 1));
          expect(at(south, k, -1)).toBe(at(t, k, 255));
        }
        if (tx === 0) expect(at(t, -1, k)).toBe(at(t, 0, k));
        if (tx === g.cols - 1) expect(at(t, 257, k)).toBe(at(t, 256, k));
        if (tz === 0) expect(at(t, k, -1)).toBe(at(t, k, 0));
        if (tz === g.rows - 1) expect(at(t, k, 257)).toBe(at(t, k, 256));
      }
      pairs += (east ? 1 : 0) + (south ? 1 : 0);
    }
    // Levels 0–2 are complete grids; level 3 has the pairs inside each area plus the classic / farchant contact.
    expect(pairs).toBeGreaterThan(31 + 142 + 600);
  });

  test('index min and max are true', () => {
    for (const [level, tx, tz, minDm, maxDm] of index().tiles) {
      const t = tile(level, tx, tz)!;
      let lo = Infinity;
      let hi = -Infinity;
      for (let r = 0; r <= 256; r++) {
        for (let c = 0; c <= 256; c++) {
          const v = at(t, c, r);
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      expect([level, tx, tz, minDm, maxDm]).toEqual([level, tx, tz, lo, hi]);
    }
  });

  test('levels 0 and 1 are filtered level 2', () => {
    const rnd = seeded(5);
    for (let n = 0; n < 5000; n++) {
      const i1 = Math.floor(rnd() * (GRID[1].cols * TILE_CELLS + 1));
      const j1 = Math.floor(rnd() * (GRID[1].rows * TILE_CELLS + 1));
      expect(Math.abs(sample(1, i1, j1) - tentOf(2, 2 * i1, 2 * j1))).toBeLessThanOrEqual(0.1);
      const i0 = Math.floor(rnd() * (GRID[0].cols * TILE_CELLS + 1));
      const j0 = Math.floor(rnd() * (GRID[0].rows * TILE_CELLS + 1));
      expect(Math.abs(sample(0, i0, j0) - tentOf(1, 2 * i0, 2 * j0))).toBeLessThanOrEqual(0.1);
    }
  });

  test('logic grid and map.json', () => {
    const buf = readFileSync(need(join(DATA, 'terrain/logic.bin')));
    expect(buf.length).toBe(10_485_760);
    const rnd = seeded(55);
    for (let n = 0; n < 10_000; n++) {
      const i = Math.floor(rnd() * LOGIC.W);
      const j = Math.floor(rnd() * LOGIC.H);
      const v = buf.readUInt16LE(2 * (j * LOGIC.W + i)) / 10;
      expect(Math.abs(v - tentOf(2, 2 * i + 1, 2 * j + 1))).toBeLessThanOrEqual(0.1);
    }
    const meta = readJson<MapMeta>(need(join(DATA, 'map.json')));
    const tiles = index().tiles.filter((t) => t[0] >= 2);
    expect(meta).toEqual({
      format: 'garmisch-map-2', W: 2048, H: 2560, mPerPx: 10, originE: 656240, originN: 5259800, utmZone: 32,
      minElev: Math.min(...tiles.map((t) => t[3])) / 10,
      maxElev: Math.max(...tiles.map((t) => t[4])) / 10,
      source: 'DGM1/DGM5 Bayern (Bayerische Vermessungsverwaltung); Copernicus GLO-30 outside Bavaria',
    });
  });

  test('plausible everywhere', () => {
    for (const [level, tx, tz] of index().tiles) {
      const t = tile(level, tx, tz)!;
      let lo = Infinity;
      let hi = -Infinity;
      for (const v of t) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      expect(lo, `level ${level} tile ${tx}_${tz} min`).toBeGreaterThanOrEqual(6000);
      expect(hi, `level ${level} tile ${tx}_${tz} max`).toBeLessThanOrEqual(29700);
    }
  });

  test('outputs are what the bake wrote', () => {
    const report = readJson<{ sha256: Record<string, string> }>(need(join(REPORTS, 'terrain.json')));
    const files = Object.keys(report.sha256);
    const tiles = index().tiles.map(([level, tx, tz]) => `terrain/${level}/${tileKey(tx, tz)}.bin`);
    expect(files.sort()).toEqual([...tiles, 'terrain/index.json', 'terrain/logic.bin', 'map.json'].sort());
    for (const f of files) {
      if (f === 'terrain/index.json') continue;   // Task 7 sets hasMask in it
      expect(createHash('sha256').update(readFileSync(join(DATA, f))).digest('hex'), f).toBe(report.sha256[f]);
    }
  });
});

describe('terrain heights', () => {
  const finest = (): FinestTerrain => FinestTerrain.load();
  /** Highest FinestTerrain height on a 1 m grid within r of p. */
  const top = (t: FinestTerrain, p: { x: number; z: number }, r: number): number => {
    let best = -Infinity;
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dz * dz <= r * r) best = Math.max(best, t.heightAt(p.x + dx, p.z + dz));
      }
    }
    return best;
  };

  test('known summits on 1 m data', () => {
    // Soft: every summit is measured and reported even when one misses.
    const t = finest();
    expect(t.levelAt(utmToWorld(654418.5, 5254909.5).x, utmToWorld(654418.5, 5254909.5).z)).toBe(3);
    expect.soft(Math.abs(top(t, utmToWorld(654418.5, 5254909.5), 20) - 2628)).toBeLessThan(3);    // Alpspitze
    expect.soft(Math.abs(top(t, utmToWorld(654109.5, 5254155.5), 20) - 2703.97)).toBeLessThan(3); // DGM1 tile maximum (Hochblassen)
    // Zugspitze. The published position (47.42112 N, 10.98526 E) lies on the western summit block, 80 m west of the
    // summit: the 1 m model's highest point within 150 m of it is a rock ridge of 2960–2962 m (19 cells within 1 m of
    // the top, 60 within 2 m, inside 10 m) at E 649817.5 N 5253887.5 (47.421224 N, 10.986317 E). The bake must hold
    // the published height there within 3 m, and terrain.json must name that summit, for the peak labels.
    const summit = utmToWorld(649817.5, 5253887.5);
    const baked = top(t, summit, 40);
    expect.soft(Math.abs(baked - 2962)).toBeLessThan(3);
    const report = readJson<{ summits: SummitReport[] }>(need(join(REPORTS, 'terrain.json')));
    const zug = report.summits.find((s) => s.name === 'Zugspitze')!;
    expect.soft([zug.summit.E, zug.summit.N]).toEqual([649817.5, 5253887.5]);
    expect.soft(Math.abs(zug.summit.lat - 47.421224)).toBeLessThan(2e-6);
    expect.soft(Math.abs(zug.summit.lon - 10.986317)).toBeLessThan(2e-6);
    expect.soft(zug.publishedM).toBe(2962);
    expect.soft(Math.abs(zug.sourceMaxM - 2961.93)).toBeLessThan(0.005);
    expect.soft(zug.cellsWithin1M).toBeGreaterThan(5);   // a ridge, not a single-pixel spike
    expect.soft(Math.abs(baked - zug.bakedMaxM)).toBeLessThanOrEqual(0.005);
    expect.soft(zug.shortfallM).toBeCloseTo(2962 - zug.bakedMaxM, 2);
  });

  test('valley floor', () => {
    const p = latLonToWorld(47.5297, 11.1117);   // Farchant
    expect(Math.abs(finest().heightAt(p.x, p.z) - 671)).toBeLessThanOrEqual(8);
  });

  test('Eibsee is flat', (ctx) => {
    const report = readJson<{ lakes: 'pending' | { id: string; name: string | null; level: number }[] }>(
      need(join(REPORTS, 'terrain.json')));
    // The lakes come from the frozen OpenStreetMap water extract. Until it exists the bake leaves the lakes unflattened
    // and records "lakes": "pending"; once it is frozen, `npm run bake:pyramid` flattens them and this test runs.
    if (report.lakes === 'pending') {
      ctx.skip('lakes pending: no frozen OpenStreetMap water extract yet (re-run npm run bake:pyramid after the freeze)');
      return;
    }
    const entries = report.lakes.filter((l) => l.name === 'Eibsee');
    expect(entries.length).toBe(1);
    const level = entries[0].level;
    expect(Math.abs(level - 973)).toBeLessThanOrEqual(1.5);
    const lake = lakesFromWater(readExtract('water').elements).find((l) => l.id === entries[0].id)!;
    const rings = [lake.outer, ...lake.holes];
    const xs = lake.outer.map((p) => p.x);
    const zs = lake.outer.map((p) => p.z);
    const t = finest();
    const s = levelSpacing(3);
    let checked = 0;
    for (let z = Math.ceil(Math.min(...zs) / s) * s; z <= Math.max(...zs); z += s) {
      for (let x = Math.ceil(Math.min(...xs) / s) * s; x <= Math.max(...xs); x += s) {
        let inside = false;
        let shore = Infinity;
        for (const ring of rings) {
          for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const a = ring[j];
            const b = ring[i];
            if ((a.z > z) !== (b.z > z) && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
            const ex = b.x - a.x;
            const ez = b.z - a.z;
            const len2 = ex * ex + ez * ez;
            const u = len2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * ex + (z - a.z) * ez) / len2)) : 0;
            shore = Math.min(shore, Math.hypot(x - a.x - u * ex, z - a.z - u * ez));
          }
        }
        if (!inside || shore < 10) continue;
        expect(t.levelAt(x, z)).toBe(3);
        expect(Math.abs(t.heightAt(x, z) - level)).toBeLessThanOrEqual(0.05);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100_000);
  });

  test('level 3 and level 2 are registered', () => {
    const weights = sourceWeights();
    const pairs: [number, number][] = [];   // level-2 sample (i, j) at a weight-255 cell centre in a detail area
    for (const { l2: [tx0, tz0, tx1, tz1] } of DETAIL_AREAS) {
      for (let cj = tz0 * 128; cj < (tz1 + 1) * 128; cj++) {
        for (let ci = tx0 * 128; ci < (tx1 + 1) * 128; ci++) {
          if (weights[cj * LOGIC.W + ci] === 255) pairs.push([2 * ci + 1, 2 * cj + 1]);
        }
      }
    }
    expect(pairs.length).toBeGreaterThan(1_000_000);
    const meanFor = (si: number, sj: number): number => {
      let s = 0;
      for (const [i, j] of pairs) s += Math.abs(sample(3, 2 * i + si, 2 * j + sj) - sample(2, i, j));
      return s / pairs.length;
    };
    const d = Float64Array.from(pairs, ([i, j]) => Math.abs(sample(3, 2 * i, 2 * j) - sample(2, i, j))).sort();
    expect(d[Math.floor(d.length / 2)]).toBeLessThanOrEqual(0.3);
    expect(d[Math.floor(0.95 * d.length)]).toBeLessThanOrEqual(1.5);
    const centre = meanFor(0, 0);
    for (const si of [-1, 0, 1]) {
      for (const sj of [-1, 0, 1]) if (si !== 0 || sj !== 0) expect(meanFor(si, sj)).toBeGreaterThan(centre);
    }
  });

  test('join has no step', () => {
    const weights = sourceWeights();
    const n2 = { w: GRID[2].cols * TILE_CELLS + 1, h: GRID[2].rows * TILE_CELLS + 1 };
    // Level-2 samples within 100 m of a band cell centre: distance to the band cells' samples (NaN marks a band cell).
    const marks: Grid = { x0: 0, z0: 0, step: levelSpacing(2), w: n2.w, h: n2.h, data: new Float32Array(n2.w * n2.h) };
    let band = 0;
    for (let j = 0; j < LOGIC.H; j++) {
      for (let i = 0; i < LOGIC.W; i++) {
        const v = weights[j * LOGIC.W + i];
        if (v > 0 && v < 255) {
          marks.data[(2 * j + 1) * n2.w + 2 * i + 1] = NaN;
          band++;
        }
      }
    }
    expect(band).toBeGreaterThan(10_000);
    const near = distanceInside(marks);
    const h = new Float64Array(n2.w * n2.h);
    for (let j = 0; j < n2.h; j++) for (let i = 0; i < n2.w; i++) if (near[j * n2.w + i] <= 100) h[j * n2.w + i] = sample(2, i, j);
    let examined = 0;
    let flagged = 0;
    let maxJump = 0;
    const scan = (idx: (k: number) => number, n: number): void => {
      for (let k = 1; k + 2 < n; k++) {
        if (!(near[idx(k)] <= 100 && near[idx(k + 1)] <= 100 && near[idx(k - 1)] <= 100 && near[idx(k + 2)] <= 100)) continue;
        examined++;
        const step = Math.abs(h[idx(k + 1)] - h[idx(k)]);
        const before = Math.abs(h[idx(k)] - h[idx(k - 1)]);
        const after = Math.abs(h[idx(k + 2)] - h[idx(k + 1)]);
        if (step > Math.max(3 * Math.max(before, after), 2)) {
          flagged++;
          maxJump = Math.max(maxJump, step);
        }
      }
    };
    for (let j = 0; j < n2.h; j++) scan((k) => j * n2.w + k, n2.w);
    for (let i = 0; i < n2.w; i++) scan((k) => k * n2.w + i, n2.h);
    expect(examined).toBeGreaterThan(100_000);
    expect(flagged / examined).toBeLessThanOrEqual(0.0005);
    expect(maxJump).toBeLessThanOrEqual(15);
  });

  test('band is wide', () => {
    const weights = sourceWeights();
    const zero: Grid = { x0: 0, z0: 0, step: LOGIC.mPerPx, w: LOGIC.W, h: LOGIC.H, data: new Float32Array(LOGIC.W * LOGIC.H) };
    for (let i = 0; i < weights.length; i++) if (weights[i] === 0) zero.data[i] = NaN;
    const d = distanceInside(zero);
    let full = 0;
    let nearest = Infinity;
    for (let i = 0; i < weights.length; i++) {
      if (weights[i] !== 255) continue;
      full++;
      nearest = Math.min(nearest, d[i]);
    }
    expect(full).toBeGreaterThan(0);
    expect(nearest).toBeGreaterThanOrEqual(280);
  });
});

test('map edges are Bavaria wherever Bavaria runs off the map', () => {
  // The 5 m model was downloaded 1 km beyond the map box, so an edge sample has its full kernel: the edge itself must
  // never read as a border. An edge cell more than 320 m from every weight-0 cell is pure Bavaria (no grey strip).
  const weights = sourceWeights();
  const zero: Grid = { x0: 0, z0: 0, step: LOGIC.mPerPx, w: LOGIC.W, h: LOGIC.H, data: new Float32Array(LOGIC.W * LOGIC.H) };
  for (let i = 0; i < weights.length; i++) if (weights[i] === 0) zero.data[i] = NaN;
  const d = distanceInside(zero);
  const edge: number[] = [];
  for (let i = 0; i < LOGIC.W; i++) edge.push(i, (LOGIC.H - 1) * LOGIC.W + i);
  for (let j = 0; j < LOGIC.H; j++) edge.push(j * LOGIC.W, j * LOGIC.W + LOGIC.W - 1);
  let inland = 0;
  for (const k of edge) {
    if (!(d[k] > 320)) continue;
    inland++;
    expect(weights[k], `edge cell (${k % LOGIC.W}, ${Math.floor(k / LOGIC.W)})`).toBe(255);
  }
  expect(inland).toBeGreaterThan(5000);
});

describe('lakes from the water extract', () => {
  const ll = (pts: [number, number][]) => pts.map(([lat, lon]) => ({ lat, lon }));
  const square = (lat: number, lon: number, d: number) =>
    ll([[lat, lon], [lat, lon + d], [lat + d, lon + d], [lat + d, lon], [lat, lon]]);

  test('takes natural=water lakes, reservoirs and ponds, with islands in their own lake', () => {
    const lakes = lakesFromWater([
      { type: 'way', id: 1, tags: { natural: 'water' }, geometry: square(47.45, 10.97, 0.002) },
      { type: 'way', id: 2, tags: { natural: 'water', water: 'river' }, geometry: square(47.46, 10.97, 0.002) },
      { type: 'way', id: 3, tags: { natural: 'water', water: 'pond' }, geometry: square(47.47, 10.97, 0.002) },
      { type: 'way', id: 4, tags: { waterway: 'riverbank' }, geometry: square(47.48, 10.97, 0.002) },
      { type: 'way', id: 5, tags: { natural: 'water', water: 'reservoir' }, geometry: square(47.49, 10.97, 0.002).slice(0, 4) },
      {
        type: 'relation', id: 6, tags: { type: 'multipolygon', natural: 'water', water: 'lake', name: 'Zwei' },
        members: [
          { type: 'way', ref: 61, role: 'outer', geometry: square(47.50, 10.97, 0.002) },
          { type: 'way', ref: 62, role: 'outer', geometry: square(47.50, 10.98, 0.004) },
          { type: 'way', ref: 63, role: 'inner', geometry: square(47.501, 10.981, 0.001) },
        ],
      },
    ]);
    expect(lakes.map((l) => [l.id, l.name, l.holes.length])).toEqual([
      ['w1', null, 0], ['w3', null, 0], ['r6.0', 'Zwei', 0], ['r6.1', 'Zwei', 1],
    ]);
    expect(lakes[0].outer.length).toBe(5);
  });
});

describe('gaps between source tiles', () => {
  test('closeGaps fills slivers narrower than twice the radius and leaves wide holes and the outside alone', () => {
    const w = 120;
    const h = 60;
    const step = 5;
    const data = new Float32Array(w * h);
    for (let z = 0; z < h; z++) for (let x = 0; x < w; x++) data[z * w + x] = 1000 + 0.2 * x * step;
    // A 15 m sliver (3 cells), a 100 m hole (20 x 20 cells), and no data east of column 100.
    for (let z = 0; z < h; z++) for (let x = 30; x < 33; x++) data[z * w + x] = NaN;
    for (let z = 20; z < 40; z++) for (let x = 60; x < 80; x++) data[z * w + x] = NaN;
    for (let z = 0; z < h; z++) for (let x = 100; x < w; x++) data[z * w + x] = NaN;
    const g: Grid = { x0: 0, z0: 0, step, w, h, data };
    const filled = closeGaps(g, 20);
    // A morphological closing with a 20 m disc also rounds each of the hole's four corners (8 cells each at 5 m).
    expect(filled).toBe(3 * h + 4 * 8);
    for (let z = 0; z < h; z++) {
      for (let x = 30; x < 33; x++) expect(Math.abs(data[z * w + x] - (1000 + 0.2 * x * step))).toBeLessThan(0.5);
    }
    expect(Number.isNaN(data[30 * w + 70])).toBe(true);
    expect(Number.isNaN(data[30 * w + 60])).toBe(true);
    expect(Number.isNaN(data[30 * w + 100])).toBe(true);
  });

  test('closeSeams fills a gap against a km line between two tiles, and leaves border notches and wide gaps', () => {
    // 5 m cells; E 655802.5 + 5c and N 5251197.5 − 5r, so the line E 656000 lies between columns 39 and 40 and the
    // line N 5251000 between rows 39 and 40.
    const w = 80;
    const h = 80;
    const g: Grid = { x0: 655802.5 - 656240, z0: 5259800 - 5251197.5, step: 5, w, h, data: new Float32Array(w * h) };
    const plane = (r: number, c: number): number => 1000 + 0.3 * 5 * c - 0.5 * 5 * r;
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) g.data[r * w + c] = plane(r, c);
    const hole = (r0: number, r1: number, c0: number, c1: number): void => {
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) g.data[r * w + c] = NaN;
    };
    hole(30, 39, 2, 30);    // seam: the north tile's last 10 rows (50 m) empty, the south tile has data at the line
    hole(50, 70, 40, 47);   // seam: the east tile's first 8 columns (40 m) empty, the west tile has data at the line
    hole(35, 44, 50, 58);   // a border notch: no data on either side of the line
    hole(5, 39, 62, 66);    // 175 m against the line: too wide to bridge
    hole(40, 49, 35, 35);   // a lone run, not a straight edge (a border corner): no finger is pushed into it
    expect(seamSegments(kmSeamRuns(g, SEAM_SCAN_M)).map((sg) => [sg.axis, sg.line, sg.side, sg.count, sg.maxLen])).toEqual([
      ['E', 656000, 1, 21, 8], ['N', 5251000, -1, 1, 10], ['N', 5251000, 1, 29, 10], ['N', 5251000, 1, 5, 35],
    ]);
    expect(closeSeams(g, 150)).toEqual({ segments: 2, runs: 21 + 29, cells: 21 * 8 + 29 * 10 });
    for (const [r0, r1, c0, c1] of [[30, 39, 2, 30], [50, 70, 40, 47]]) {
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) expect(Math.abs(g.data[r * w + c] - plane(r, c))).toBeLessThan(1e-3);
    }
    expect(Number.isNaN(g.data[40 * w + 54])).toBe(true);
    expect(Number.isNaN(g.data[20 * w + 64])).toBe(true);
    expect(Number.isNaN(g.data[45 * w + 35])).toBe(true);
    expect(openSeams(g)).toEqual([{ axis: 'N', line: 5251000, side: 1, from: 62, to: 66, count: 5, maxLenM: 175 }]);
  });

  test('no straight no-data edge on a km line inside Bavaria: every tile seam of the 5 m source is closed', async () => {
    // Every km line of the DGM5 mosaic as the bake uses it: no run of no-data cells against the line, with the
    // neighbouring tile's data across it and data again within SEAM_OPEN_M (250 m). Wider gaps are the real border
    // or isolated corner data (west of the Eibsee) and are left alone.
    const { grid, gaps } = await bavarian5m();
    expect(openSeams(grid)).toEqual([]);
    expect(gaps.openSeams).toBe(0);
    expect(gaps.seamCells).toBeGreaterThan(0);
    // The seam the review found: 657_5251's empty bottom rows over 657_5250's strip at the Wetterstein crest.
    for (const E of [657302.5, 657502.5, 657702.5, 657902.5]) {
      const c = Math.round((E - 656240 - grid.x0) / 5);
      for (const N of [5251002.5, 5251027.5, 5251057.5]) {
        const r = Math.round((5259800 - N - grid.z0) / 5);
        expect(Number.isNaN(grid.data[r * grid.w + c]), `E ${E} N ${N}`).toBe(false);
      }
    }
    // And the 1 m sources of the detail areas, as the bake recorded them.
    const report = readJson<{ sources: { dgm1Tiles: { area: string; openSeams: number }[]; dgm5Gaps: { openSeams: number } } }>(
      need(join(REPORTS, 'terrain.json')));
    expect(report.sources.dgm5Gaps.openSeams).toBe(0);
    for (const a of report.sources.dgm1Tiles) expect(a.openSeams, a.area).toBe(0);
  });
});

describe('Copernicus registration', () => {
  test('Copernicus as sampled fits the 5 m Bavarian data best unshifted, against ±1 Copernicus pixel', async () => {
    // 2 x 2 km windows of high, bare relief inside Bavaria, where the terrain (not the canopy a DSM also carries)
    // decides the fit, away from Copernicus void fills (the Wetterstein east crest): Zugspitzplatt, Alpspitze,
    // Wetterstein north faces, Kramer. Error: the median absolute deviation of DGM5 − Copernicus from its median.
    // One Copernicus pixel here is 1" of longitude ≈ 20.9 m east and 1" of latitude ≈ 30.9 m north.
    const SOURCES = join(import.meta.dirname, '../../.cache/sources/dgm5');
    for (const [e, n] of [[650, 5252], [652, 5255], [655, 5253], [651, 5262]]) {
      const w = 400;
      const dgm = new Float32Array(w * w).fill(NaN);
      for (const de of [0, 1]) {
        for (const dn of [0, 1]) {
          const t = readDgm5(need(join(SOURCES, `${e + de}_${n + dn}.zip`)));
          for (let r = 0; r < 200; r++) for (let c = 0; c < 200; c++) dgm[((1 - dn) * 200 + r) * w + de * 200 + c] = t.data[r * 200 + c];
        }
      }
      const g = { x0: e * 1000 + 2.5 - ORIGIN.E, z0: ORIGIN.N - ((n + 2) * 1000 - 2.5), step: 5, w, h: w };
      const errors = new Map<string, number>();
      for (const dz of [-30.9, 0, 30.9]) {
        for (const dx of [-20.9, 0, 20.9]) {
          const cop = (await copernicusOn({ ...g, x0: g.x0 + dx, z0: g.z0 + dz })).grid.data;
          const d: number[] = [];
          for (let i = 0; i < dgm.length; i++) if (dgm[i] === dgm[i] && cop[i] === cop[i]) d.push(dgm[i] - cop[i]);
          expect(d.length, `${e}_${n}`).toBeGreaterThan(0.9 * dgm.length);
          d.sort((a, b) => a - b);
          const med = d[d.length >> 1];
          const dev = d.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
          errors.set(`${dx},${dz}`, dev[dev.length >> 1]);
        }
      }
      const zero = errors.get('0,0')!;
      for (const [shift, err] of errors) if (shift !== '0,0') expect(zero, `${e}_${n}: unshifted ${zero} vs ${shift} ${err}`).toBeLessThan(err);
    }
  });
});
