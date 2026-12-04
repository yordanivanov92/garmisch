import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { expect, test } from 'vitest';
import {
  CABLE_SAG, MASK_SAMPLES, TILE_SAMPLES, levelSpacing, tileKey, tileSize, type MapFeatures, type MapMeta, type TerrainIndex,
} from '../../src/data/formats';
import { FIXTURE, ROOT, fixtureHeight, levelNoise, makeFixtureMap } from '../fixtures/makeFixtures';
import { FIXTURE_BASE } from '../fixtures/serve';

const HALF = (FIXTURE.W * FIXTURE.mPerPx) / 2;
const read = (rel: string) => readFileSync(FIXTURE_BASE + rel);
const json = <T>(rel: string): T => JSON.parse(read(rel).toString('utf8')) as T;
const meta = json<MapMeta>('map.json');
const index = json<TerrainIndex>('terrain/index.json');
const features = json<MapFeatures>('features.json');

const tiles = new Map<string, Uint16Array>();
function tile(level: number, tx: number, tz: number): Uint16Array {
  const key = `${level}/${tileKey(tx, tz)}`;
  let t = tiles.get(key);
  if (!t) {
    const b = read(`terrain/${key}.bin`);
    t = new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
    tiles.set(key, t);
  }
  return t;
}
/** Sample (c, r), c, r ∈ [−1, 257], of a tile, in decimetres. */
const at = (t: Uint16Array, c: number, r: number) => t[(r + 1) * TILE_SAMPLES + (c + 1)];
const mask = (level: number, tx: number, tz: number) => inflateSync(read(`terrain/${level}/${tileKey(tx, tz)}.mask.zl`));

/** Bilinear height in metres from the tile files: level 3 inside the detail area, else level 2. */
function finestAt(x: number, z: number): number {
  const [tx0, tz0, tx1, tz1] = FIXTURE.detail.l2;
  const l2x = Math.floor((x + HALF) / tileSize(2));
  const l2z = Math.floor((z + HALF) / tileSize(2));
  const level = l2x >= tx0 && l2x <= tx1 && l2z >= tz0 && l2z <= tz1 ? 3 : 2;
  const s = levelSpacing(level);
  const gx = (x + HALF) / s;
  const gz = (z + HALF) / s;
  const tx = Math.min(Math.floor(gx / 256), index.grid[level].cols - 1);
  const tz = Math.min(Math.floor(gz / 256), index.grid[level].rows - 1);
  const t = tile(level, tx, tz);
  const c = Math.min(Math.floor(gx) - tx * 256, 255);
  const r = Math.min(Math.floor(gz) - tz * 256, 255);
  const fx = gx - tx * 256 - c;
  const fz = gz - tz * 256 - r;
  const top = at(t, c, r) * (1 - fx) + at(t, c + 1, r) * fx;
  const bottom = at(t, c, r + 1) * (1 - fx) + at(t, c + 1, r + 1) * fx;
  return (top * (1 - fz) + bottom * fz) / 10;
}

function hashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

test('generator is deterministic', () => {
  const a = resolve(ROOT, '.cache/fixtures/determinism-a');
  const b = resolve(ROOT, '.cache/fixtures/determinism-b');
  try {
    makeFixtureMap(a);
    makeFixtureMap(b);
    const ha = hashes(a);
    expect(Object.keys(ha).length).toBeGreaterThan(60);
    expect(hashes(b)).toEqual(ha);
    expect(hashes(FIXTURE_BASE)).toEqual(ha);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
}, 120_000);

test('fixture obeys the contract', () => {
  expect(meta).toMatchObject({ format: 'garmisch-map-2', W: 512, H: 512, mPerPx: 10, originE: 655600, originN: 5258000, utmZone: 32 });
  expect(index.grid).toEqual([{ level: 0, cols: 1, rows: 1 }, { level: 1, cols: 2, rows: 2 }, { level: 2, cols: 4, rows: 4 },
    { level: 3, cols: 8, rows: 8 }]);
  expect(index.detailAreas).toEqual([FIXTURE.detail]);
  expect([0, 1, 2, 3].map((l) => index.tiles.filter((t) => t[0] === l).length)).toEqual(FIXTURE.tileCounts);
  const order = index.tiles.map(([l, tx, tz]) => l * 1e6 + tz * 1e3 + tx);
  expect(order).toEqual([...order].sort((p, q) => p - q));

  // 16 level-3 tiles exactly: the children of the detail area's level-2 tiles.
  const l3 = index.tiles.filter((t) => t[0] === 3).map(([, tx, tz]) => tileKey(tx, tz)).sort();
  const children: string[] = [];
  for (let tz = 2; tz <= 5; tz++) for (let tx = 2; tx <= 5; tx++) children.push(tileKey(tx, tz));
  expect(l3).toEqual(children.sort());

  let minDm = Infinity;
  let maxDm = -Infinity;
  for (const [level, tx, tz, lo, hi, hasMask] of index.tiles) {
    expect(read(`terrain/${level}/${tileKey(tx, tz)}.bin`).length).toBe(TILE_SAMPLES ** 2 * 2);
    expect(existsSync(`${FIXTURE_BASE}terrain/${level}/${tileKey(tx, tz)}.mask.zl`)).toBe(hasMask === 1);
    if (level === 3) expect(hasMask).toBe(0);
    const t = tile(level, tx, tz);
    let tlo = Infinity;
    let thi = -Infinity;
    for (let r = 0; r <= 256; r++) for (let c = 0; c <= 256; c++) { tlo = Math.min(tlo, at(t, c, r)); thi = Math.max(thi, at(t, c, r)); }
    expect([lo, hi]).toEqual([tlo, thi]);
    if (level >= 2) { minDm = Math.min(minDm, tlo); maxDm = Math.max(maxDm, thi); }
    if (hasMask) {
      const m = mask(level, tx, tz);
      expect(m.length).toBe(MASK_SAMPLES ** 2 * 4);
      let nonZero = 0;
      for (let p = 0; p < m.length; p += 4) {
        const id = m[p] | (m[p + 1] << 8);
        expect(id).toBeLessThan(features.paint.length);
        if (id) nonZero++;
      }
      expect(nonZero).toBeGreaterThan(0);
    }
  }
  expect([meta.minElev, meta.maxElev]).toEqual([minDm / 10, maxDm / 10]);
  expect(index.tiles.filter((t) => t[5] === 1).length).toBeGreaterThan(10);

  // Aprons equal neighbours: [level, tile, east or south neighbour].
  const pairs: [number, [number, number], [number, number]][] = [
    [1, [0, 0], [1, 0]], [1, [1, 0], [1, 1]], [2, [2, 1], [3, 1]], [3, [2, 2], [3, 2]], [3, [4, 3], [4, 4]]];
  for (const [level, [ax, az], [bx, bz]] of pairs) {
    const a = tile(level, ax, az);
    const b = tile(level, bx, bz);
    const east = bx === ax + 1;
    for (let k = -1; k <= 257; k++) {
      if (east) {
        expect(at(a, 256, k)).toBe(at(b, 0, k));
        expect(at(a, 257, k)).toBe(at(b, 1, k));
        expect(at(b, -1, k)).toBe(at(a, 255, k));
      } else {
        expect(at(a, k, 256)).toBe(at(b, k, 0));
        expect(at(a, k, 257)).toBe(at(b, k, 1));
        expect(at(b, k, -1)).toBe(at(a, k, 255));
      }
    }
  }
  // Outside the map an apron repeats the nearest edge sample.
  const root = tile(0, 0, 0);
  for (let k = 0; k <= 256; k++) {
    expect(at(root, -1, k)).toBe(at(root, 0, k));
    expect(at(root, 257, k)).toBe(at(root, 256, k));
    expect(at(root, k, -1)).toBe(at(root, k, 0));
    expect(at(root, k, 257)).toBe(at(root, k, 256));
  }
  expect(at(root, -1, -1)).toBe(at(root, 0, 0));

  // Mask aprons equal neighbours too.
  const m1 = mask(2, 1, 2);
  const m2 = mask(2, 2, 2);
  const px = (m: Uint8Array, c: number, r: number) => [...m.subarray(((r + 1) * MASK_SAMPLES + c + 1) * 4, ((r + 1) * MASK_SAMPLES + c + 2) * 4)];
  for (let r = -1; r <= 256; r++) {
    expect(px(m1, 256, r)).toEqual(px(m2, 0, r));
    expect(px(m2, -1, r)).toEqual(px(m1, 255, r));
  }
});

test('terrain samples are the analytic terrain plus the level noise', () => {
  let seed = 7;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
  for (let k = 0; k < 2000; k++) {
    const level = Math.floor(rand() * 4);
    const entries = index.tiles.filter((t) => t[0] === level);
    const [, tx, tz] = entries[Math.floor(rand() * entries.length)];
    const c = Math.floor(rand() * 257);
    const r = Math.floor(rand() * 257);
    const x = -HALF + tx * tileSize(level) + c * levelSpacing(level);
    const z = -HALF + tz * tileSize(level) + r * levelSpacing(level);
    const lake = Math.hypot(x + 1500, z - 1500) < 220;
    const h = lake ? 1050 : fixtureHeight(x, z) + levelNoise(level, x, z);
    expect(at(tile(level, tx, tz), c, r)).toBe(Math.floor(h * 10 + 0.5));
  }
  for (let k = 0; k < 1000; k++) {
    const level = Math.floor(rand() * 4);
    const n = levelNoise(level, rand() * 5120 - HALF, rand() * 5120 - HALF);
    expect(Math.abs(n)).toBeLessThanOrEqual(4);
  }
  expect(fixtureHeight(-1500, 1500)).toBe(1050);
});

test('features sit on the finest terrain and paint refers back', () => {
  const near = (y: number, x: number, z: number) => expect(Math.abs(y - finestAt(x, z))).toBeLessThanOrEqual(0.06);
  for (const s of features.stations) near(s.y, s.x, s.z);
  for (const p of [...features.pois, ...features.places, ...features.carParks, ...features.peaks]) near(p.y, p.x, p.z);
  for (const l of features.lifts) for (const s of l.supports) near(s.groundY, s.x, s.z);
  for (const line of [...features.segments.map((s) => s.line), ...features.nordic.map((n) => n.line), ...features.lifts.map((l) => l.path)]) {
    for (let i = 0; i < line.length; i += 3) near(line[i + 1], line[i], line[i + 2]);
  }
  expect(features.paint[0]).toEqual({ kind: 'none', ref: null });
  features.segments.forEach((s, i) => expect(features.paint[s.paintId]).toEqual({ kind: 'piste', ref: `seg:${i}` }));
  for (const n of features.nordic) expect(features.paint[n.paintId]).toEqual({ kind: 'nordic', ref: n.id });
  expect(features.paint.slice(1 + features.segments.length + features.nordic.length).map((p) => p.kind))
    .toEqual(['road_major', 'railway', 'lake', 'parking']);
  for (const p of features.pistes) for (const i of p.segments) expect(features.segments[i].pisteId).toBe(p.id);
  const [gondola, chair] = features.lifts;
  expect(gondola.supports.filter((s) => s.osmId !== null).map((s) => s.osmId)).toEqual(['n311', 'n312', 'n313']);
  expect(gondola.path.length).toBe(5 * 3);
  expect(chair.supports.filter((s) => s.kind === 'pylon' && s.osmId === null).length).toBeGreaterThanOrEqual(8);
  expect(chair.path.length).toBe(2 * 3);
});

test('lift cables clear the ground', () => {
  for (const lift of features.lifts) {
    const s = lift.supports;
    expect([s[0].kind, s[s.length - 1].kind]).toEqual(['station', 'station']);
    expect(features.stations.find((st) => st.id === lift.stationIds[0])).toMatchObject({ x: s[0].x, z: s[0].z });
    expect(features.stations.find((st) => st.id === lift.stationIds[1])).toMatchObject({ x: s[s.length - 1].x, z: s[s.length - 1].z });
    for (let i = 0; i + 1 < s.length; i++) {
      const len = Math.hypot(s[i + 1].x - s[i].x, s[i + 1].z - s[i].z);
      for (let d = 0; d <= len; d += 5) {
        if ((s[i].kind === 'station' && d < 20) || (s[i + 1].kind === 'station' && len - d < 20)) continue;
        const t = d / len;
        const cable = s[i].topY + t * (s[i + 1].topY - s[i].topY) - 4 * CABLE_SAG[lift.type] * len * t * (1 - t);
        expect(cable - finestAt(s[i].x + t * (s[i + 1].x - s[i].x), s[i].z + t * (s[i + 1].z - s[i].z))).toBeGreaterThanOrEqual(1.9);
      }
    }
  }
});
