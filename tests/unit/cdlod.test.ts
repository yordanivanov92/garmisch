import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { tileKey, tileSize, type MapMeta, type TerrainIndex } from '../../src/data/formats';
import {
  BORN_SETTLED, FADE_SECONDS, NODE0, RENDER_LEVELS, dataLevelFor, lodRanges, nodeHeightAt, renderedHeightAt, selectNodes, vertexMorph,
  type NodeSel, type SelectInput, type Selection, type TileRef,
} from '../../src/terrain/cdlod';
import { FIXTURE, fixtureHeight } from '../fixtures/makeFixtures';
import { FIXTURE_BASE } from '../fixtures/serve';

const HALF = (FIXTURE.W * FIXTURE.mPerPx) / 2;
const read = (rel: string) => readFileSync(FIXTURE_BASE + rel);
const meta = JSON.parse(read('map.json').toString('utf8')) as MapMeta;
const index = JSON.parse(read('terrain/index.json').toString('utf8')) as TerrainIndex;

const refKey = (r: TileRef) => `${r.level}/${tileKey(r.tx, r.tz)}`;
const tiles = new Map<string, Uint16Array>();
for (const [level, tx, tz] of index.tiles) {
  const b = read(`terrain/${level}/${tileKey(tx, tz)}.bin`);
  tiles.set(`${level}/${tileKey(tx, tz)}`, new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)));
}
const tileOf = (r: TileRef) => tiles.get(refKey(r)) ?? null;
const allResident = (r: TileRef) => tiles.has(refKey(r));

/** Seeded uniform random numbers in [0, 1). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clampMap = (v: number) => Math.min(HALF, Math.max(-HALF, v));
const ground = (x: number, z: number) => fixtureHeight(clampMap(x), clampMap(z));
type Eye = { x: number; y: number; z: number };

/** 40 seeded eyes over and around the fixture map: 32 at 50 m above the ground, 8 at 20 km. */
const EYES: Eye[] = (() => {
  const r = rng(7);
  return Array.from({ length: 40 }, (_, i) => {
    const x = (r() * 2 - 1) * 3500;
    const z = (r() * 2 - 1) * 3500;
    return { x, y: i < 32 ? ground(x, z) + 50 : 20000, z };
  });
})();

function input(eye: Eye, opts: Partial<SelectInput> = {}): SelectInput {
  return { index, meta, eye, inFrustum: () => true, lodD0: 200, resident: allResident, capacity: 1000, now: 0, still: true,
    ...opts };
}

// lodD0 200: every range is 5 node sizes of its level, the least lodRanges allows.
const RANGES = lodRanges(200);
const GRID = 16;
const FINEST = NODE0 / 2 ** (RENDER_LEVELS - 1);
const COLS = index.grid[0].cols * 2 ** (RENDER_LEVELS - 1);
const ROWS = index.grid[0].rows * 2 ** (RENDER_LEVELS - 1);

/** The level drawn at each finest-grid cell; −1 where no node covers it, −2 where two do. */
function levelRaster(sel: Selection): Int8Array {
  const out = new Int8Array(COLS * ROWS).fill(-1);
  for (const node of sel.nodes) {
    const k = 2 ** (RENDER_LEVELS - 1 - node.n);
    for (let j = node.iz * k; j < (node.iz + 1) * k; j++) {
      for (let i = node.ix * k; i < (node.ix + 1) * k; i++) out[j * COLS + i] = out[j * COLS + i] === -1 ? node.n : -2;
    }
  }
  return out;
}

function expectCoverage(sel: Selection): void {
  const area = sel.nodes.reduce((s, n) => s + n.size * n.size, 0);
  expect(area).toBe(COLS * ROWS * FINEST * FINEST);
  const raster = levelRaster(sel);
  expect(raster.every((v) => v >= 0)).toBe(true);
}

function maxNeighbourStep(sel: Selection): number {
  const raster = levelRaster(sel);
  let worst = 0;
  for (let j = 0; j < ROWS; j++) {
    for (let i = 0; i < COLS; i++) {
      for (const [di, dj] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
        const [a, b] = [i + di, j + dj];
        if (a < 0 || b < 0 || a >= COLS || b >= ROWS) continue;
        worst = Math.max(worst, Math.abs(raster[j * COLS + i] - raster[b * COLS + a]));
      }
    }
  }
  return worst;
}

/** Every pair of nodes sharing a stretch of edge, with that stretch: [a, b, x0, z0, x1, z1]. */
function sharedEdges(sel: Selection): [NodeSel, NodeSel, number, number, number, number][] {
  const out: [NodeSel, NodeSel, number, number, number, number][] = [];
  const nodes = sel.nodes;
  for (let p = 0; p < nodes.length; p++) {
    for (let q = p + 1; q < nodes.length; q++) {
      const a = nodes[p];
      const b = nodes[q];
      const [ax1, az1, bx1, bz1] = [a.x0 + a.size, a.z0 + a.size, b.x0 + b.size, b.z0 + b.size];
      const zLo = Math.max(a.z0, b.z0);
      const zHi = Math.min(az1, bz1);
      const xLo = Math.max(a.x0, b.x0);
      const xHi = Math.min(ax1, bx1);
      if ((ax1 === b.x0 || bx1 === a.x0) && zHi > zLo) {
        const x = ax1 === b.x0 ? ax1 : a.x0;
        out.push([a, b, x, zLo, x, zHi]);
      } else if ((az1 === b.z0 || bz1 === a.z0) && xHi > xLo) {
        const z = az1 === b.z0 ? az1 : a.z0;
        out.push([a, b, xLo, z, xHi, z]);
      }
    }
  }
  return out;
}

/** Largest height difference across shared edges, 33 points per edge, evaluated from either node (NaN if any is). */
function worstSeam(sel: Selection, eye: Eye, now: number, ranges = RANGES): number {
  let worst = 0;
  for (const [a, b, x0, z0, x1, z1] of sharedEdges(sel)) {
    for (let k = 0; k <= 32; k++) {
      const x = x0 + ((x1 - x0) * k) / 32;
      const z = z0 + ((z1 - z0) * k) / 32;
      const ha = nodeHeightAt(a, x, z, eye, ranges, GRID, now, tileOf, sel.eyeLift);
      const hb = nodeHeightAt(b, x, z, eye, ranges, GRID, now, tileOf, sel.eyeLift);
      worst = Math.max(worst, Math.abs(ha - hb));
    }
  }
  return worst;
}

/** A random subset of the non-level-0 tiles, the same for the same seed. */
function someResident(seed: number, share: number): (r: TileRef) => boolean {
  const r = rng(seed);
  const keep = new Set(index.tiles.filter((t) => t[0] === 0 || r() < share).map(([l, x, z]) => `${l}/${tileKey(x, z)}`));
  return (ref) => keep.has(refKey(ref));
}

/** Distance the selection ranks by: max-norm across the ground, combined with the eye's lift above the terrain. */
function rankDistance(sel: Selection, eye: Eye, x0: number, z0: number, size: number): number {
  const dx = Math.max(x0 - eye.x, 0, eye.x - (x0 + size));
  const dz = Math.max(z0 - eye.z, 0, eye.z - (z0 + size));
  return Math.hypot(Math.max(dx, dz), sel.eyeLift);
}

test('lodRanges', () => {
  expect(lodRanges(480)).toEqual(Array.from({ length: RENDER_LEVELS }, (_, n) => 480 * 2 ** (RENDER_LEVELS - 1 - n)));
  expect(() => lodRanges(5 * FINEST - 1)).toThrow(RangeError);
  expect(lodRanges(5 * FINEST)[RENDER_LEVELS - 1]).toBe(5 * FINEST);
});

test('selection covers the map exactly once', () => {
  for (const eye of EYES) expectCoverage(selectNodes(input(eye)));
  for (const [i, eye] of EYES.entries()) expectCoverage(selectNodes(input(eye, { resident: someResident(i, 0.5) })));
});

test('neighbours differ by at most one level', () => {
  for (const [i, eye] of EYES.entries()) {
    expect(maxNeighbourStep(selectNodes(input(eye)))).toBeLessThanOrEqual(1);
    expect(maxNeighbourStep(selectNodes(input(eye, { resident: someResident(i, 0.5) })))).toBeLessThanOrEqual(1);
    expect(maxNeighbourStep(selectNodes(input(eye, { capacity: 12 })))).toBeLessThanOrEqual(1);
  }
});

test('shared edges match', () => {
  let pairs = 0;
  let levelSteps = 0;
  let cornerOnly = 0;
  for (const [i, eye] of EYES.entries()) {
    for (const opts of [{}, { resident: someResident(i, 0.5) }, { capacity: 12 }, { lodD0: 330 }]) {
      const sel = selectNodes(input(eye, opts));
      for (const [a, b] of sharedEdges(sel)) { pairs++; if (a.n !== b.n) levelSteps++; }
      cornerOnly += sel.nodes.filter((n) => n.cornerMorph.some((c) => c > 0) && n.edgeMorph.every((e) => e === 0)).length;
      expect(worstSeam(sel, eye, 0, lodRanges(opts.lodD0 ?? 200))).toBeLessThanOrEqual(0.001);
    }
  }
  expect(pairs).toBeGreaterThan(1000);
  expect(levelSteps).toBeGreaterThan(200);
  expect(cornerOnly).toBeGreaterThan(0);   // a coarser diagonal neighbour only: the inner-corner case
}, 60_000);

test('the frustum limits refinement, not coverage', () => {
  // Looking east: nothing west of x = 300 is in view.
  const P = 300;
  const inFrustum = (_min: [number, number, number], max: [number, number, number]) => max[0] > P;
  const key = (n: NodeSel) => `${n.n}/${n.ix}/${n.iz}`;
  for (const eye of [{ x: 0, y: ground(0, 0) + 50, z: 0 }, { x: 300, y: ground(300, -500) + 50, z: -500 }]) {
    const all = selectNodes(input(eye));
    const sel = selectNodes(input(eye, { inFrustum }));
    expectCoverage(sel);
    expect(maxNeighbourStep(sel)).toBeLessThanOrEqual(1);
    expect(worstSeam(sel, eye, 0)).toBeLessThanOrEqual(0.001);
    expect(sel.nodes.length).toBeLessThan(all.nodes.length);
    // Nodes reaching into the view are refined exactly as without the frustum.
    const visible = (n: NodeSel) => n.x0 + n.size > P;
    expect(new Set(sel.nodes.filter(visible).map(key))).toEqual(new Set(all.nodes.filter(visible).map(key)));
  }
});

const LAST = RENDER_LEVELS - 1;

test('no finest level without level-3 data', () => {
  const level3 = new Set(index.tiles.filter((t) => t[0] === 3).map(([, x, z]) => tileKey(x, z)));
  for (const eye of EYES) {
    for (const node of selectNodes(input(eye)).nodes) {
      if (dataLevelFor(node.n) === 3) expect(level3.has(tileKey(node.data.tx, node.data.tz))).toBe(true);
    }
  }
  // Outside the detail area (x, z ∈ [−1280, 1280]) by more than a level-5 range: no level-3 data drawn.
  const outside = { x: -2300, y: ground(-2300, -2300) + 50, z: -2300 };
  expect(selectNodes(input(outside)).nodes.some((n) => dataLevelFor(n.n) === 3)).toBe(false);
  const inside = { x: 200, y: ground(200, 100) + 300, z: 100 };
  expect(selectNodes(input(inside)).nodes.some((n) => n.n === LAST)).toBe(true);
});

/** Flies the eye from 6 km to 300 m towards a point in steps of `step` of the distance; the largest height change
 * per step at 200 points around the target, all tiles resident. */
function flight(lodD0: number, target: { x: number; z: number }, step: number): { worst: number; levels: Set<number> } {
  const ranges = lodRanges(lodD0);
  const dir = { x: 0.6 * Math.cos(0.45), y: Math.sin(0.45), z: -0.8 * Math.cos(0.45) };
  const r = rng(11);
  const points = Array.from({ length: 200 }, () => [target.x + (r() * 2 - 1) * 500, target.z + (r() * 2 - 1) * 500]);
  const ty = ground(target.x, target.z);
  let previous: Selection | undefined;
  let last: number[] | null = null;
  let worst = 0;
  const levels = new Set<number>();
  for (let d = 6000; d >= 300; d *= 1 - step) {
    const eye = { x: target.x + dir.x * d, y: ty + dir.y * d, z: target.z + dir.z * d };
    const sel = selectNodes(input(eye, { lodD0 }), previous);
    for (const node of sel.nodes) levels.add(node.n);
    const heights = points.map(([x, z]) => renderedHeightAt(sel, x, z, eye, ranges, GRID, 0, tileOf));
    if (last) for (let k = 0; k < heights.length; k++) worst = Math.max(worst, Math.abs(heights[k] - last[k]));
    last = heights;
    previous = sel;
  }
  return { worst, levels };
}

// The first target lies 500 m from the fixture's sharp ridge, where the 20 m and 40 m grids differ by up to 19 m.
const TARGETS = [{ x: -600, z: 400 }, { x: 600, z: -400 }, { x: 1500, z: 1500 }];

test('rendered height is continuous', () => {
  // lodD0 200 (5 node sizes per range): the morph runs over the outer 30% of every range, as specified. A vertex moves
  // a share of its cell per step, so the change per step scales with the cell: 16-cell nodes have cells 4 times those
  // of the 64-cell nodes this bound was set for, and keep it at a quarter of the step.
  for (const target of TARGETS) {
    const { worst, levels } = flight(200, target, 0.00125);
    expect([...levels].some((n) => dataLevelFor(n) === 3) && Math.min(...levels) <= 2).toBe(true);
    expect(worst).toBeLessThanOrEqual(0.25);
  }
  // The changes shrink with the step: no jumps. (Narrower ranges, which force a narrower morph band, are refused by
  // lodRanges: their sliver triangles change height too fast near the morph's end.)
  const coarse = flight(200, TARGETS[0], 0.005).worst;
  const fine = flight(200, TARGETS[0], 0.0025).worst;
  expect(fine).toBeLessThanOrEqual(0.6 * coarse);
}, 60_000);

test('new tiles fade in from the parent', () => {
  const eye = { x: 300, y: ground(300, 300) + 100, z: 300 };
  const l3 = tileSize(3);
  const missing: TileRef = { level: 3, tx: Math.floor((eye.x + HALF) / l3), tz: Math.floor((eye.z + HALF) / l3) };
  const before = (r: TileRef) => allResident(r) && refKey(r) !== refKey(missing);
  const t = 10;
  const s0 = selectNodes(input(eye, { resident: before, still: false, now: 0 }));
  const settled = selectNodes(input(eye, { resident: before, still: false, now: t }), s0);
  expect(settled.wanted.map(refKey)).toEqual([refKey(missing)]);
  const arrived = selectNodes(input(eye, { still: false, now: t }), settled);
  const half = selectNodes(input(eye, { still: false, now: t + FADE_SECONDS / 2 }), arrived);
  // Each fresh level fades in before the next may split: step the clock a fade at a time until nothing new appears.
  let fadedAt = t + FADE_SECONDS;
  let faded = selectNodes(input(eye, { still: false, now: fadedAt }), half);
  while (faded.nodes.some((n) => n.bornAt > fadedAt - FADE_SECONDS)) {
    fadedAt += FADE_SECONDS;
    faded = selectNodes(input(eye, { still: false, now: fadedAt }), faded);
  }
  const still = selectNodes(input(eye));
  const fresh = arrived.nodes.filter((n) => n.bornAt === t);
  expect(fresh.length).toBeGreaterThan(0);
  expect(fresh.every((n) => dataLevelFor(n.n) === 3 && refKey(n.data) === refKey(missing))).toBe(true);

  const r = rng(5);
  const x0 = -HALF + missing.tx * tileSize(3);
  const z0 = -HALF + missing.tz * tileSize(3);
  const points = Array.from({ length: 200 }, () => [x0 - 100 + r() * 840, z0 - 100 + r() * 840]);
  const at = (sel: Selection, now: number) => points.map(([x, z]) => renderedHeightAt(sel, x, z, eye, RANGES, GRID, now, tileOf));
  const hBefore = at(settled, t);
  const hArrived = at(arrived, t);
  const hFaded = at(faded, fadedAt);
  const hStill = at(still, 0);
  for (let k = 0; k < points.length; k++) {
    expect(Math.abs(hArrived[k] - hBefore[k])).toBeLessThanOrEqual(0.001);
    expect(Math.abs(hFaded[k] - hStill[k])).toBeLessThanOrEqual(0.001);
  }
  // The fade actually changes the surface, and no seams open while it runs.
  expect(Math.max(...hStill.map((h, k) => Math.abs(h - hBefore[k])))).toBeGreaterThan(0.1);
  for (const [sel, now] of [[arrived, t], [half, t + FADE_SECONDS / 2], [faded, fadedAt]] as const) {
    expect(worstSeam(sel, eye, now)).toBeLessThanOrEqual(0.001);
  }
  // Moving the clock alone never moves the surface after the fade.
  const later = at(selectNodes(input(eye, { still: false, now: fadedAt + 5 }), faded), fadedAt + 5);
  for (let k = 0; k < points.length; k++) expect(Math.abs(later[k] - hStill[k])).toBeLessThanOrEqual(0.001);
});

test('still mode has no fades', () => {
  const far = { x: 2000, y: ground(2000, 2000) + 50, z: 2000 };
  const near = { x: 0, y: ground(0, 0) + 50, z: 0 };
  const moving = selectNodes(input(far, { still: false, now: 1 }));
  const jumped = selectNodes(input(near, { still: false, now: 2 }), moving);
  expect(jumped.nodes.some((n) => n.bornAt === 2)).toBe(true);
  // A fresh node splits no further until it has faded in, so a jump refines one level per fade.
  expect(Math.max(...jumped.nodes.map((n) => n.n))).toBeLessThan(LAST);

  const stillJump = selectNodes(input(near, { still: true, now: 2 }), moving);
  expect(stillJump.nodes.every((n) => n.bornAt === BORN_SETTLED)).toBe(true);
  expect(Math.max(...stillJump.nodes.map((n) => n.n))).toBe(LAST);
  for (const node of stillJump.nodes) {
    const c = node.x0 + node.size / 2;
    const m1 = vertexMorph(node, c, node.z0, near, RANGES, GRID, 0, stillJump.eyeLift);
    const m2 = vertexMorph(node, c, node.z0, near, RANGES, GRID, 1e6, stillJump.eyeLift);
    expect(m1).toBe(m2);
  }
});

test('bornAt carries over and selection is deterministic', () => {
  const eye = { x: -800, y: ground(-800, 900) + 50, z: 900 };
  const a = selectNodes(input(eye, { still: false, now: 0 }));
  expect(a.nodes.every((n) => n.bornAt === BORN_SETTLED)).toBe(true);
  const moved = { ...eye, x: -500 };
  const b1 = selectNodes(input(moved, { still: false, now: 3 }), a);
  const b2 = selectNodes(input(moved, { still: false, now: 3 }), a);
  expect(b2).toEqual(b1);
  const key = (n: NodeSel) => `${n.n}/${n.ix}/${n.iz}`;
  const old = new Map(a.nodes.map((n) => [key(n), n]));
  let carried = 0;
  for (const n of b1.nodes) {
    const prev = old.get(key(n));
    if (prev) { expect(n.bornAt).toBe(prev.bornAt); carried++; }
    else expect(n.bornAt === 3 || n.bornAt === BORN_SETTLED).toBe(true);
  }
  expect(carried).toBeGreaterThan(0);
  expect(b1.nodes.some((n) => n.bornAt === 3)).toBe(true);
  const c = selectNodes(input(moved, { still: false, now: 4 }), b1);
  for (const n of c.nodes) {
    const prev = b1.nodes.find((p) => key(p) === key(n));
    if (prev) expect(n.bornAt).toBe(prev.bornAt);
  }
});

test('cache never exceeds its cap', () => {
  for (const eye of EYES.slice(0, 16)) {
    const sel = selectNodes(input(eye, { capacity: 12 }));
    expect(sel.layersNeeded).toBeLessThanOrEqual(12);
    expectCoverage(sel);
    const inUse = new Set(sel.inUse.map(refKey));
    expect(inUse.size).toBe(sel.layersNeeded);
    for (const n of sel.nodes) expect(inUse.has(refKey(n.data)) && inUse.has(refKey(n.parentData))).toBe(true);

    const cold = selectNodes(input(eye, { capacity: 12, resident: (r) => r.level === 0 }));
    expectCoverage(cold);
    expect(cold.layersNeeded + cold.wanted.length).toBeLessThanOrEqual(12);
    expect(cold.wanted.every((r) => r.level > 0 && allResident(r))).toBe(true);
    const dist = cold.wanted.map((r) => {
      const ts = tileSize(r.level);
      return rankDistance(cold, eye, -HALF + r.tx * ts, -HALF + r.tz * ts, ts);
    });
    for (let k = 1; k < dist.length; k++) expect(dist[k]).toBeGreaterThanOrEqual(dist[k - 1]);
  }
  const overMap = selectNodes(input({ x: 0, y: ground(0, 0) + 50, z: 0 }, { resident: (r) => r.level === 0 }));
  expect(overMap.wanted.length).toBeGreaterThan(0);
  expect(new Set(overMap.wanted.map(refKey)).size).toBe(overMap.wanted.length);
});

test('far views stay coarse', () => {
  for (const eye of [{ x: 16000, y: 2000, z: 0 }, { x: 0, y: 16000, z: 0 }, { x: -11000, y: 1500, z: 11000 }]) {
    const sel = selectNodes(input(eye));
    expect(Math.max(...sel.nodes.map((n) => n.n))).toBeLessThanOrEqual(2);
    expectCoverage(sel);
  }
});

test('nodes reference the tiles of their levels', () => {
  const sel = selectNodes(input({ x: 100, y: ground(100, -200) + 50, z: -200 }));
  for (const node of sel.nodes) {
    expect(node.size).toBe(NODE0 / 2 ** node.n);
    expect(node.x0).toBe(-HALF + node.ix * node.size);
    expect(node.data.level).toBe(dataLevelFor(node.n));
    expect(node.parentData.level).toBe(dataLevelFor(Math.max(0, node.n - 1)));
    const ts = tileSize(node.data.level);
    expect(node.data.tx).toBe(Math.floor((node.x0 + HALF) / ts));
    const mask = node.mask;
    const hasMask = mask && index.tiles.some(([l, x, z, , , m]) => l === mask.level && x === mask.tx && z === mask.tz && m === 1);
    if (mask) expect(hasMask).toBe(true);
    const edge = (node.z0 === -HALF ? 1 : 0) | (node.x0 + node.size === HALF ? 2 : 0) | (node.z0 + node.size === HALF ? 4 : 0)
      | (node.x0 === -HALF ? 8 : 0);
    expect(node.mapEdge).toBe(edge);
  }
  expect(sel.nodes.some((n) => n.mask !== null)).toBe(true);
});
