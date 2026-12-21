import { readFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { OrthographicCamera, PerspectiveCamera } from 'three';
import { expect, test } from 'vitest';
import { placeCamera } from '../../src/app';
import { BuildingView } from '../../src/buildings/buildingView';
import { packBuildingChunk, type PackWant } from '../../src/buildings/chunkGeometry';
import { clampState, FOV_DEG, type CameraState } from '../../src/camera/mapCamera';
import type { BuildingIndex, MapFeatures, TerrainIndex } from '../../src/data/formats';
import { parseBuildingChunk } from '../../src/data/load';
import { cableEnds } from '../../src/lifts/liftView';
import { FigureView } from '../../src/live/figureView';
import { QUALITY } from '../../src/quality';
import { lodRanges, renderedHeightAt, type TileRef } from '../../src/terrain/cdlod';
import { planTerrain } from '../../src/terrain/terrainRenderer';
import { hf, meta } from './terrain';

// Garbage per frame (phase 1: 6 MB a frame over the towns, a scavenge every few frames and major pauses of 20–25 ms):
// the parts that run every frame over the towns, stepped as the app steps them with the camera panning slowly at medium
// quality over Garmisch, allocate little. Allocation is counted by V8's sampling heap profiler (every object allocated,
// whether collected or not), over the steps only, after the scene has settled.

const DATA = new URL('../../public/data/', import.meta.url);
const index = JSON.parse(readFileSync(new URL('buildings/index.json', DATA), 'utf8')) as BuildingIndex;
const features = JSON.parse(readFileSync(new URL('features.json', DATA), 'utf8')) as MapFeatures;
const terrainIndex = JSON.parse(readFileSync(new URL('terrain/index.json', DATA), 'utf8')) as TerrainIndex;
// (In a task of its own, as the worker's reply comes: not inside the frame that asked.)
const loadChunk = async (key: string, place: Parameters<typeof packBuildingChunk>[1], want?: PackWant | null) => {
  await new Promise((r) => setTimeout(r, 0));
  const b = readFileSync(new URL(`buildings/${key}.bin`, DATA));
  return packBuildingChunk(parseBuildingChunk(key, b.buffer.slice(b.byteOffset, b.byteOffset + b.length)), place, want);
};
// The tiles by a numeric key, as the app's tile cache keeps them.
const tiles = new Map<number, Uint16Array | null>();
const tile = (r: TileRef): Uint16Array | null => {
  const key = (r.level * 1024 + r.tz) * 1024 + r.tx;
  let t = tiles.get(key);
  if (t === undefined) {
    try {
      const b = readFileSync(new URL(`terrain/${r.level}/${r.tx}_${r.tz}.bin`, DATA));
      t = new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
    } catch {
      t = null;
    }
    tiles.set(key, t);
  }
  return t;
};

const DEG = Math.PI / 180;
const DT = 1 / 60;
const STEPS = 120;
const garmisch = hf.proj.toWorld(47.4925, 11.0955);
const start: CameraState = { tx: garmisch.x, tz: garmisch.z, distance: 1500, azimuth: 200 * DEG, tilt: 30 * DEG };
/** The camera at step k of a slow pan (2 m a frame across Garmisch). */
const at = (k: number): CameraState => clampState({ ...start, tx: start.tx + 2 * k, tz: start.tz - k }, hf);

function cameras(s: CameraState): { view: PerspectiveCamera; shadow: OrthographicCamera } {
  const view = new PerspectiveCamera(FOV_DEG, 412 / 915, 1, 1000);
  const { target: t } = placeCamera(view, s, hf);
  const shadow = new OrthographicCamera(-1875, 1875, 1875, -1875, 0, 20_000);
  shadow.position.set(t.x + 3000, t.y + 4000, t.z + 8000);
  shadow.lookAt(t.x, t.y, t.z);
  shadow.updateProjectionMatrix();
  shadow.updateMatrixWorld();
  return { view, shadow };
}

/** Bytes allocated while `run` runs (sampled, every object counted, collected or not). */
async function allocated(run: () => void): Promise<number> {
  const session = new Session();
  session.connect();
  await session.post('HeapProfiler.enable');
  await session.post('HeapProfiler.startSampling', { samplingInterval: 256, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  run();
  const { profile } = await session.post('HeapProfiler.stopSampling');
  session.disconnect();
  let bytes = 0;
  const by = new Map<string, number>();
  const walk = (n: typeof profile.head) => {
    bytes += n.selfSize;
    const k = `${n.callFrame.functionName} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber + 1}`;
    by.set(k, (by.get(k) ?? 0) + n.selfSize);
    for (const c of n.children) walk(c);
  };
  walk(profile.head);
  if (process.env.GARBAGE_TOP) console.log([...by].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${Math.round(v / 1024)} KB ${k}`).join('\n'));
  return bytes;
}

test('panning over Garmisch, the buildings\' step, the drawn ground\'s heights and the figures without busyness allocate little a frame', async () => {
  // The cameras of every step, made beforehand (the app moves one camera; these are not the parts' garbage).
  const cams = Array.from({ length: STEPS + 1 }, (_, k) => cameras(at(k)));
  // Buildings: settled at the start of the pan, then stepped along it.
  const buildings = new BuildingView(meta, 'medium', false, { loadIndex: async () => index, loadChunk, liftEnds: cableEnds(features) });
  await new Promise((r) => setTimeout(r, 0));
  for (let k = 0; k < 900; k++) {
    const f = buildings.update(cams[0].view, cams[0].shadow, 0, DT, start.distance);
    if (!f.pending && !f.changing && k > 60) break;
    await new Promise((r) => setTimeout(r, 0));
  }
  expect(buildings.stats().nearDrawn + buildings.stats().farDrawn, 'buildings drawn').toBeGreaterThan(20);
  // Out along the pan (what comes within reach loads: in the app the worker packs it), settled at its end; then counted
  // on the way back, over the cells loaded on the way out. (The way out also warms the code, as the app's frames do.)
  for (let k = 1; k <= STEPS; k++) {
    buildings.update(cams[k].view, cams[k].shadow, 0, DT, start.distance);
    await new Promise((r) => setTimeout(r, 0));
  }
  for (let k = 0; k < 900; k++) {
    const f = buildings.update(cams[STEPS].view, cams[STEPS].shadow, 0, DT, start.distance);
    if (!f.pending && !f.changing) break;
    await new Promise((r) => setTimeout(r, 0));
  }
  const buildingBytes = await allocated(() => {
    for (let k = STEPS - 1; k >= 0; k--) buildings.update(cams[k].view, cams[k].shadow, 0, DT, start.distance);
  });

  // The drawn ground's heights (TerrainRenderer.heightAt), read as the lifts' models and the figures read them: 400
  // points round the target, every step.
  const quality = QUALITY.medium;
  const ranges = lodRanges(quality.lodD0);
  const plans = cams.map((c) => planTerrain({ index: terrainIndex, meta, quality: 'medium', camera: c.view, shadowCamera: null,
    resident: (r) => tile(r) !== null, now: 100, still: true }));
  const points: [number, number][] = [];
  for (let i = 0; i < 20; i++) for (let j = 0; j < 20; j++) points.push([garmisch.x + (i - 10) * 50, garmisch.z + (j - 10) * 50]);
  let sum = 0;
  const read = (k: number) => {
    const eye = cams[k].view.position;
    for (const [x, z] of points) sum += renderedHeightAt(plans[k].main, x, z, eye, ranges, quality.terrainGrid, 100, tile);
  };
  for (let k = 0; k <= STEPS; k++) read(k);
  const heightBytes = await allocated(() => {
    for (let k = 1; k <= STEPS; k++) read(k);
  });
  expect(Number.isFinite(sum)).toBe(true);

  // The figures with no busyness (live data off): nothing is planned, nothing drawn.
  const figures = new FigureView(features, 'medium', false, { meta, groundAt: (x, z) => hf.heightAt(x, z) });
  const input = { timeMs: 0, motionMs: 0, clockRuns: false, paused: false, nowS: 0, pxPerRad: 1600, pixelRatio: 2.625,
    heightAt: (x: number, z: number) => hf.heightAt(x, z) };
  const inputs = Array.from({ length: 2 * STEPS + 2 }, (_, k) => ({ ...input, nowS: k * DT }));
  for (let k = 0; k <= STEPS; k++) figures.update(cams[k].view, inputs[k]);
  const figureBytes = await allocated(() => {
    for (let k = STEPS - 1; k >= 0; k--) figures.update(cams[k].view, inputs[2 * STEPS - k]);
  });

  const perFrame = { buildings: buildingBytes / STEPS, heights: heightBytes / STEPS, figures: figureBytes / STEPS };
  if (process.env.GARBAGE_TOP) console.log(`bytes allocated a frame: ${JSON.stringify(Object.fromEntries(Object.entries(perFrame).map(([k, v]) => [k, Math.round(v)])))}`);
  // Budgets, bytes a frame (the whole app's target over the towns is under 1 MB a frame).
  expect(perFrame.buildings, 'the buildings\' step').toBeLessThan(BUDGET.buildings);
  expect(perFrame.heights, '400 reads of the drawn ground').toBeLessThan(BUDGET.heights);
  expect(perFrame.figures, 'the figures without busyness').toBeLessThan(BUDGET.figures);
}, 300_000);

/**
 * Bytes a frame, measured in this test: before the garbage was cut (07d3970) the buildings' step allocated 3.0 MB a
 * frame, the figures without busyness 1.65 MB and the 400 reads of the drawn ground 0.15 MB; after, 0.23 MB, 4 KB and
 * 0.15 MB. (The reads' garbage in the app is cut by reading less: the lifts' models read the ground only where it changed,
 * liftView.ts; this keeps a single read from allocating more.)
 */
const BUDGET = { buildings: 600_000, heights: 400_000, figures: 50_000 };
