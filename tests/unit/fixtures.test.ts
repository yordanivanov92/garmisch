import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { expect, test } from 'vitest';
import {
  CABLE_SAG, INFRA_KINDS, MASK_LEVELS, MASK_SAMPLES, SDF_UNIT, SDF_ZERO, TILE_CELLS, TILE_SAMPLES, levelSpacing, maskInfraKind,
  maskSnowId, paintThresholdM, paintedAt, tileKey, tileSize, type MapFeatures, type MapMeta, type PaintKind, type TerrainIndex,
} from '../../src/data/formats';
import { PAINT_ORDER, idReachM } from '../../tools/bake/lib/sdf';
import {
  FIXTURE, FIXTURE_INFRASTRUCTURE, FIXTURE_NORDIC_WIDTH_M, ROOT, fixtureHeight, levelNoise, makeFixtureMap,
} from '../fixtures/makeFixtures';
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
        const id = maskSnowId(m[p], m[p + 1]);
        expect(id).toBeLessThan(features.paint.length);
        expect(maskInfraKind(m[p + 1])).toBeLessThan(INFRA_KINDS.length);
        if (id || maskInfraKind(m[p + 1])) nonZero++;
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
}, 60_000);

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
  // Entry 0, then snow entries only: infrastructure has none (a mask stores its kind).
  expect(features.paint.length).toBe(1 + features.segments.length + features.nordic.length);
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

// ---------------------------------------------------------------------------------------------- paint masks

type P2 = [number, number];
const pairs = (flat: number[], step: number): P2[] => {
  const out: P2[] = [];
  for (let i = 0; i < flat.length; i += step) out.push([flat[i], flat[i + step - 1]]);
  return out;
};
function segDistance(px: number, pz: number, [ax, az]: P2, [bx, bz]: P2): number {
  const [dx, dz] = [bx - ax, bz - az];
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / (dx * dx + dz * dz || 1)));
  return Math.hypot(px - ax - t * dx, pz - az - t * dz);
}
const lineDistance = (px: number, pz: number, line: P2[]) =>
  line.slice(1).reduce((d, b, i) => Math.min(d, segDistance(px, pz, line[i], b)), Infinity);
function ringDistance(px: number, pz: number, ring: P2[]): number {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length - 1; j = i++) {
    const [[xi, zi], [xj, zj]] = [ring[i], ring[j]];
    if ((zi > pz) !== (zj > pz) && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside ? lineDistance(px, pz, ring) : -lineDistance(px, pz, ring);
}

/** A painted shape of the fixture: its channel's code (snow: paint id; infrastructure: INFRA_KINDS code). */
interface Painted { kind: PaintKind; snow: boolean; code: number; box: [number, number, number, number]; sd: (x: number, z: number) => number }
function lineShape(kind: PaintKind, code: number, line: P2[], width: number): Painted {
  const hw = width / 2;
  const xs = line.map((p) => p[0]);
  const zs = line.map((p) => p[1]);
  return { kind, code, snow: kind === 'piste' || kind === 'nordic', sd: (x, z) => hw - lineDistance(x, z, line),
    box: [Math.min(...xs) - hw, Math.min(...zs) - hw, Math.max(...xs) + hw, Math.max(...zs) + hw] };
}
function ringShape(kind: PaintKind, code: number, ring: P2[]): Painted {
  const xs = ring.map((p) => p[0]);
  const zs = ring.map((p) => p[1]);
  return { kind, code, snow: kind === 'piste' || kind === 'nordic', sd: (x, z) => ringDistance(x, z, ring),
    box: [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)] };
}

test('paint masks hold two codes as formats.ts says, matching the fixture\'s own shapes', () => {
  // The shapes: pistes and the cross-country track from features.json, infrastructure from the generator.
  const shapes: Painted[] = [
    ...features.segments.map((sg) => (sg.outline ? ringShape('piste', sg.paintId, pairs(sg.outline, 2))
      : lineShape('piste', sg.paintId, pairs(sg.line, 3), sg.widthM))),
    ...features.nordic.map((n) => lineShape('nordic', n.paintId, pairs(n.line, 3), FIXTURE_NORDIC_WIDTH_M)),
    ...FIXTURE_INFRASTRUCTURE.map((f) => (f.ring ? ringShape(f.kind, INFRA_KINDS.indexOf(f.kind), f.ring)
      : lineShape(f.kind, INFRA_KINDS.indexOf(f.kind), f.line!, f.width!))),
  ];
  expect(new Set(FIXTURE_INFRASTRUCTURE.map((f) => f.kind))).toEqual(new Set(INFRA_KINDS.slice(1)));
  const TOL = 0.15;            // metres: coordinates in features.json are rounded to 0.1 m
  const drawnKinds = new Set<PaintKind>();
  let crossings = 0;           // level 2 pixels where a piste is drawn over a road
  let meetings = 0;            // level 2 pixels where pistes of two difficulties are drawn side by side
  const difficultyOf = (id: number) => features.segments[Number(features.paint[id].ref!.slice(4))].difficulty;

  for (let level = 0; level < MASK_LEVELS; level++) {
    const s = levelSpacing(level);
    for (const [l, tx, tz, , , hasMask] of index.tiles) {
      if (l !== level) continue;
      const m = hasMask ? mask(level, tx, tz) : new Uint8Array(MASK_SAMPLES ** 2 * 4);
      const [x0, z0] = [-HALF + tx * tileSize(level), -HALF + tz * tileSize(level)];
      const snowIdAt = (c: number, r: number) => maskSnowId(m[((r + 1) * MASK_SAMPLES + c + 1) * 4], m[((r + 1) * MASK_SAMPLES + c + 1) * 4 + 1]);
      for (let r = -1; r <= TILE_CELLS; r++) {
        const z = z0 + (r + 0.5) * s;
        for (let c = -1; c <= TILE_CELLS; c++) {
          const x = x0 + (c + 0.5) * s;
          const k = ((r + 1) * MASK_SAMPLES + c + 1) * 4;
          const near = shapes.filter(({ kind, box: [a, b, e, f] }) => paintedAt(kind, s) && x > a - 40 && x < e + 40 && z > b - 40 && z < f + 40)
            .map((sh) => ({ ...sh, d: sh.sd(x, z), reach: idReachM(sh.kind, s), thr: paintThresholdM(sh.kind, s), rank: PAINT_ORDER.indexOf(sh.kind) }));
          const where = `level ${level} tile ${tx}_${tz} pixel (${c}, ${r}) at (${x}, ${z})`;
          for (const snow of [true, false]) {
            const mine = near.filter((sh) => sh.snow === snow);
            const code = snow ? maskSnowId(m[k], m[k + 1]) : maskInfraKind(m[k + 1]);
            // The channel's distance field: the union of its shapes, positive inside.
            const d = Math.max(-Infinity, ...mine.map((sh) => sh.d));
            const byte = m[k + (snow ? 2 : 3)];
            const want = d === -Infinity ? 0 : Math.max(0, Math.min(255, Math.round(d / SDF_UNIT) + SDF_ZERO));
            if (Math.abs(byte - want) > 1) expect(byte, `${where}: ${snow ? 'sdfSnow' : 'sdfInfra'}`).toBe(want);
            // The code: set where a shape of the channel reaches, to one that reaches; a shape drawn at the pixel
            // centre goes first, then the kind on top (PAINT_ORDER).
            const reaches = mine.filter((sh) => sh.d > -sh.reach + TOL);
            const mayReach = mine.filter((sh) => sh.d > -sh.reach - TOL);
            if (reaches.length > 0 && code === 0) expect(code, `${where}: ${snow ? 'snow' : 'infrastructure'} code`).not.toBe(0);
            if (mayReach.length === 0 && code !== 0) expect(code, `${where}: ${snow ? 'snow' : 'infrastructure'} code`).toBe(0);
            if (code === 0) continue;
            const drawn = mayReach.filter((sh) => sh.d > sh.thr + TOL);
            const mayDraw = mayReach.filter((sh) => sh.d > sh.thr - TOL);
            const best = Math.min(...drawn.map((sh) => sh.rank));
            const allowed = drawn.length > 0 ? mayDraw.filter((sh) => sh.rank <= best) : mayReach;
            if (!allowed.some((sh) => sh.code === code)) {
              expect(code, `${where}: ${snow ? 'snow' : 'infrastructure'} code among ${allowed.map((sh) => `${sh.kind} ${sh.code}`)}`)
                .toBe(allowed[0]?.code);
            }
            if (level !== 2 || c < 0 || r < 0 || c > 255 || r > 255) continue;
            for (const sh of drawn) if (sh.code === code) drawnKinds.add(sh.kind);
            if (snow && features.paint[code].kind === 'piste' && drawn.some((sh) => sh.code === code)) {
              const infra = near.filter((sh) => !sh.snow && sh.d > sh.thr + TOL);
              if (infra.some((sh) => sh.kind === 'road_minor' || sh.kind === 'road_major') && maskInfraKind(m[k + 1]) !== 0) crossings++;
              if (c < 255) {
                const east = snowIdAt(c + 1, r);
                if (east && features.paint[east].kind === 'piste' && difficultyOf(east) !== difficultyOf(code)) meetings++;
              }
            }
          }
        }
      }
    }
  }
  expect([...drawnKinds].sort()).toEqual(['lake', 'nordic', 'parking', 'piste', 'railway', 'river', 'road_major', 'road_minor', 'road_street']);
  expect(crossings).toBeGreaterThan(0);
  expect(meetings).toBeGreaterThan(0);
}, 120_000);
