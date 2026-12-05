import { BufferGeometry, PerspectiveCamera } from 'three';
import { expect, test } from 'vitest';
import { placeCamera } from '../../src/app';
import { HARD_CAP, KEEP_IDLE_MS, MAX_IDLE_MS, RESIDENT_CAP, toRelease, type CacheEntry } from '../../src/terrain/geometryCache';
import { TerrainView } from '../../src/terrain/terrainView';
import { makeTiles } from '../../src/terrain/tiles';
import { hf } from './terrain';

// --- The policy on its own ---

const entry = (key: number, lod: number, lastUsed: number): CacheEntry => ({ key, lod, lastUsed });

test('geometries in use are never released, however many and however old', () => {
  const entries = Array.from({ length: 20 }, (_, k) => entry(k, 0, 0));
  expect(toRelease(entries, 10 * MAX_IDLE_MS, new Set(entries.map((e) => e.key)))).toEqual([]);
});

test('over the full-detail cap, the longest-idle geometries go first, down to the cap', () => {
  const now = 100_000;
  const entries = Array.from({ length: RESIDENT_CAP[0] + 3 }, (_, k) => entry(k, 0, now - KEEP_IDLE_MS - 1000 * k));
  const out = toRelease(entries, now, new Set());
  expect(out.sort((a, b) => a - b)).toEqual([RESIDENT_CAP[0], RESIDENT_CAP[0] + 1, RESIDENT_CAP[0] + 2]);
});

test('recently used geometries are kept even over the cap (no rebuild when panning back and forth)', () => {
  const now = 100_000;
  const entries = Array.from({ length: RESIDENT_CAP[0] + 5 }, (_, k) => entry(k, 0, now - KEEP_IDLE_MS + 1));
  expect(toRelease(entries, now, new Set())).toEqual([]);
});

test('detailed geometries idle for long are released even under the cap; coarse ones are kept', () => {
  const now = 1_000_000;
  const out = toRelease([entry(1, 0, now - MAX_IDLE_MS), entry(2, 1, now - MAX_IDLE_MS), entry(3, 1, now - MAX_IDLE_MS + 1),
    entry(4, 2, 0), entry(5, 4, 0)], now, new Set());
  expect(out.sort()).toEqual([1, 2]);
});

test('the cap counts geometries in use: with the cap all in use, every idle one past the hold goes', () => {
  const now = 100_000;
  const used = Array.from({ length: RESIDENT_CAP[1] }, (_, k) => entry(k, 1, now));
  const idle = [entry(100, 1, now - KEEP_IDLE_MS), entry(101, 1, now - KEEP_IDLE_MS - 5)];
  expect(toRelease([...used, ...idle], now, new Set(used.map((e) => e.key))).sort()).toEqual([100, 101]);
});

test('far over the cap, idle geometries go even before their hold is over (a fast flight), oldest first', () => {
  const now = 100_000;
  const n = HARD_CAP[0] + 4;
  const entries = Array.from({ length: n }, (_, k) => entry(k, 0, now - k)); // all used within the hold
  const out = toRelease(entries, now, new Set([n - 1])); // the oldest is in use again
  expect(out.sort((a, b) => a - b)).toEqual([n - 5, n - 4, n - 3, n - 2]);
});

test('the hard cap is above the cap: room to pan back and forth', () => {
  for (let lod = 0; lod < RESIDENT_CAP.length; lod++) expect(HARD_CAP[lod]).toBeGreaterThan(RESIDENT_CAP[lod]);
});

// --- The terrain view following it ---

const tiles = makeTiles(hf);
const DEG = Math.PI / 180;

/** A camera 800 m from a point over the centre of tile k, looking steeply down: that tile at full detail. */
function over(view: TerrainView, k: number, nowMs: number): void {
  const cam = new PerspectiveCamera(32, 412 / 915, 1, 1000);
  placeCamera(cam, { tx: tiles[k].cx, tz: tiles[k].cz, distance: 800, azimuth: 0, tilt: 70 * DEG }, hf);
  view.update(cam, null, nowMs);
}

test('a pan over every tile at full detail ends with at most the cap of full-detail geometries kept, the rest released', () => {
  const view = new TerrainView(hf, 'medium');
  const disposed = new Set<BufferGeometry>();
  let t = 0;
  for (let k = 0; k < tiles.length; k++) {
    over(view, k, t);
    for (const g of view.cachedGeometries()) {
      if (!g.hasEventListener('dispose', onDispose)) g.addEventListener('dispose', onDispose);
    }
    t += 1000; // a second per tile
    expect(view.cacheStats().resident[0]).toBeLessThanOrEqual(RESIDENT_CAP[0] + KEEP_IDLE_MS / 1000 + 4);
  }
  // Once the last tiles have been left long enough, the cap holds.
  t += KEEP_IDLE_MS;
  over(view, tiles.length - 1, t);
  const stats = view.cacheStats();
  expect(stats.resident[0]).toBeLessThanOrEqual(RESIDENT_CAP[0]);
  expect(stats.resident[1]).toBeLessThanOrEqual(RESIDENT_CAP[1]);
  expect(stats.builds[0]).toBeGreaterThanOrEqual(tiles.length); // every tile was built at full detail
  // Released geometries had their GPU buffers freed (dispose) and no mesh holds on to them.
  expect(disposed.size).toBeGreaterThan(tiles.length - RESIDENT_CAP[0] - 4);
  const held = new Set(view.object.children.map((m) => (m as unknown as { geometry: BufferGeometry }).geometry));
  for (const g of disposed) expect(held.has(g)).toBe(false);
  for (const g of view.cachedGeometries()) expect(disposed.has(g)).toBe(false);

  function onDispose(e: { target: BufferGeometry }) { disposed.add(e.target); }
});

test('panning back and forth across a tile boundary does not rebuild anything', () => {
  const view = new TerrainView(hf, 'medium');
  const a = 14, b = 15; // neighbours in the same row
  let t = 0;
  over(view, a, t); over(view, b, (t += 500));
  const built = view.cacheStats().builds.reduce((x, y) => x + y, 0);
  for (let n = 0; n < 200; n++) over(view, n % 2 ? a : b, (t += 500));
  expect(view.cacheStats().builds.reduce((x, y) => x + y, 0)).toBe(built);
});

test('a fast pan over every tile never keeps more than the hard cap; left alone, trim brings it to the cap', () => {
  const view = new TerrainView(hf, 'medium');
  let t = 0;
  for (let k = 0; k < tiles.length; k++) {
    over(view, k, (t += 50)); // twenty tiles a second: nothing has been idle for the hold
    expect(view.cacheStats().resident[0]).toBeLessThanOrEqual(HARD_CAP[0]);
    expect(view.cacheStats().resident[1]).toBeLessThanOrEqual(HARD_CAP[1]);
  }
  // The map then rests: no more frames are drawn, only the trim runs.
  view.trim(t + KEEP_IDLE_MS);
  expect(view.cacheStats().resident[0]).toBeLessThanOrEqual(RESIDENT_CAP[0]);
  expect(view.cacheStats().resident[1]).toBeLessThanOrEqual(RESIDENT_CAP[1]);
  // What is on screen stays: the last frame's geometries are kept, so the picture needs no redraw.
  // (The tile meshes come first in the terrain object; the base under the map follows them.)
  const shown = view.object.children.slice(0, tiles.length).filter((m) => m.visible)
    .map((m) => (m as unknown as { geometry: BufferGeometry }).geometry);
  expect(shown.length).toBeGreaterThan(0);
  const kept = new Set(view.cachedGeometries());
  for (const g of shown) expect(kept.has(g)).toBe(true);
  view.trim(t + MAX_IDLE_MS);
  expect(view.cacheStats().resident[0]).toBeLessThanOrEqual(RESIDENT_CAP[0]);
});
