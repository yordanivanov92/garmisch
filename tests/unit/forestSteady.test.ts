import { readFileSync } from 'node:fs';
import { DataUtils, PerspectiveCamera, Scene, Vector3, type WebGLRenderer } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { placeCamera } from '../../src/app';
import { clampState, FOV_DEG, type CameraState } from '../../src/camera/mapCamera';
import { CHUNK_SIZE, type TerrainIndex, type TreeIndex } from '../../src/data/formats';
import { parseTreeChunk } from '../../src/data/load';
import { ForestView, type ForestSource } from '../../src/forest/forestView';
import { REACH_HOLD_S, ReachHold, StillClock } from '../../src/forest/steady';
import { chunkShare, FADE_S, meanOpacity } from '../../src/forest/thinning';
import { ATLAS_SIDE_PX } from '../../src/forest/trees/textureMemory';
import { loadTreeAssets } from '../../src/forest/trees/treeAssets';
import { QUALITY, type Quality } from '../../src/quality';
import { SkyRig } from '../../src/sky/skyRig';
import { GARMISCH, lightingFor, sunPosition } from '../../src/sky/sun';
import type { TileRef } from '../../src/terrain/cdlod';
import { planTerrain } from '../../src/terrain/terrainRenderer';
import { hf, meta } from './terrain';

// Real data, CPU only: the far forest while the camera moves, frame by frame, as the live loop steps it.
vi.setConfig({ testTimeout: 300_000 });

const DATA = new URL('../../public/data/', import.meta.url);
const index: TerrainIndex = JSON.parse(readFileSync(new URL('terrain/index.json', DATA), 'utf8'));
const exists = new Set(index.tiles.map(([l, x, z]) => `${l}/${x}/${z}`));
const resident = (r: TileRef) => exists.has(`${r.level}/${r.tx}/${r.tz}`);
const treeIndex = JSON.parse(readFileSync(new URL('trees/index.json', DATA), 'utf8')) as TreeIndex;
const meshBytes = readFileSync(new URL('../../src/forest/trees/assets/treeMeshes.zl', import.meta.url));
const source: ForestSource = {
  index: async () => treeIndex,
  chunk: async (key) => {
    const b = readFileSync(new URL(`trees/${key}.bin`, DATA));
    return parseTreeChunk(key, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
  },
  assets: (plan, hook) => loadTreeAssets(plan, { hook, worker: false,
    fetchBytes: async () => meshBytes.buffer.slice(meshBytes.byteOffset, meshBytes.byteOffset + meshBytes.byteLength) as ArrayBuffer,
    decodeImage: async (url: string) => {
      const side = url.endsWith('-d.png') ? ATLAS_SIDE_PX / 2 : ATLAS_SIDE_PX;
      return { width: side, height: side, data: new Uint8Array(side * side * 4) };
    } }),
};
const renderer = {
  initTexture() {}, getContext: () => ({ texSubImage2D() {} }), state: { bindTexture() {}, pixelStorei() {} },
  properties: { get: () => ({ __webglTexture: {} }) }, compileAsync: () => Promise.resolve(),
  compile() {}, getRenderTarget: () => null, setRenderTarget() {}, extensions: { has: () => false }, shadowMap: { enabled: false },
  info: { programs: [] },
} as unknown as WebGLRenderer;
const tick = () => new Promise((r) => setTimeout(r, 0));

const DEG = Math.PI / 180;
/** Literal copies of the trees' own bounds: draw calls, both passes, and trees in the view. */
const TREE_CALLS = { low: 24, medium: 44, high: 64 } as const;
const TREE_CAP = { low: 36_000, medium: 90_000, high: 180_000 } as const;
/** A change of the forest's opacity at a place worth the name: less is the thinning following the eye and the reach. */
const OPACITY_STEP = 0.1;
const COLS = Math.ceil((meta.W * meta.mPerPx) / CHUNK_SIZE);
const ROWS = Math.ceil((meta.H * meta.mPerPx) / CHUNK_SIZE);

const TOWN = hf.proj.toWorld(47.491, 11.096);
const at = (tx: number, tz: number, distance: number, azimuthDeg: number, tiltDeg: number): CameraState =>
  clampState({ tx, tz, distance, azimuth: azimuthDeg * DEG, tilt: tiltDeg * DEG }, hf);
/** Steady movements over Garmisch and up the valley's sides: the camera at u in [0, 1], and seconds. */
const PATHS = {
  // 1.2 km east over the town, seen from 1.5 km.
  pan: { seconds: 3, at: (u: number) => at(TOWN.x - 600 + 1200 * u, TOWN.z, 1500, 200, 40) },
  'low pan': { seconds: 3, at: (u: number) => at(TOWN.x - 600 + 1200 * u, TOWN.z, 1500, 200, 25) },
  orbit: { seconds: 4, at: (u: number) => at(TOWN.x, TOWN.z, 2000, 150 + 90 * u, 25) },
  'tilt up': { seconds: 3, at: (u: number) => at(TOWN.x, TOWN.z, 2000, 200, 14 + 50 * u) },
  'zoom out': { seconds: 4, at: (u: number) => at(TOWN.x, TOWN.z, 600 * (4000 / 600) ** u, 200, 25) },
  'pan before the Alpspitze': { seconds: 3, at: (u: number) => at(-900 + 1200 * u, 1500, 3000, 194.5, 14) },
};

/** A value over time, counting how often it turns down and how often, after that, up again, by more than `least`. */
class Turns {
  downs = 0;
  ups = 0;
  private way = 0;
  private low = NaN;
  private high = NaN;
  constructor(private readonly least: number) {}

  note(x: number): void {
    if (Number.isNaN(this.low)) this.low = this.high = x;
    if (this.way >= 0 && x < this.high - this.least) { this.downs++; this.way = -1; this.low = x; }
    if (this.way <= 0 && x > this.low + this.least) { if (this.downs > 0) this.ups++; this.way = 1; this.high = x; }
    this.low = this.way > 0 ? x : Math.min(this.low, x);
    this.high = this.way < 0 ? x : Math.max(this.high, x);
  }
}

/**
 * Flies a path in the live loop, dt a frame, after resting at its start, and rests at its end. room: triangles for the
 * trees, or 'terrain': what the terrain drawn in each frame leaves of its and the trees' share (app.ts treeRoom).
 */
async function fly(name: keyof typeof PATHS, q: Quality, room: number | 'terrain', dt: number, treeCalls = Infinity) {
  const path = PATHS[name];
  const sky = new SkyRig(new Scene(), QUALITY[q].shadowMap);
  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV_DEG, 412 / 915, 1, 1000);
  const sun = sunPosition(new Date('2026-12-21T12:00:00Z'), GARMISCH.lat, GARMISCH.lon);
  const light = lightingFor(sun.azimuthRad, sun.elevationRad);
  const budget = QUALITY[q].budget;
  const callRoom = Math.min(treeCalls, Math.floor(0.75 * budget.calls) - 12);
  const step = (f: ForestView, s: CameraState, where: string) => {
    const { target, domeRadius } = placeCamera(camera, s, hf);
    sky.update(light, light.lightDir, { target, distance: s.distance, cameraPosition: camera.position, domeRadius, minY: meta.minElev, maxY: meta.maxElev });
    let triangles = room as number;
    if (room === 'terrain') {
      const p = planTerrain({ index, meta, quality: q, camera, shadowCamera: sky.shadowCamera, resident, now: 0, still: true });
      triangles = 0.75 * budget.triangles - p.triangles - p.shadowTriangles;
    }
    const frame = f.update({ camera, renderer, scene, heightPx: 1830, dt, pitchDeg: s.tilt / DEG, room: triangles, callRoom,
      shadow: { camera: sky.shadowCamera, mapSize: QUALITY[q].shadowMap } });
    // The budgets are hard limits in every frame, and nothing is cut without a fade to keep them.
    expect(frame.triangles, where).toBeLessThanOrEqual(triangles);
    expect(frame.trees, where).toBeLessThanOrEqual(TREE_CAP[q]);
    expect(frame.calls, where).toBeLessThanOrEqual(Math.min(TREE_CALLS[q], callRoom));
    expect(f.stats().cut, where).toBe(0);
    return frame;
  };
  const rest = async (f: ForestView, s: CameraState, where: string) => {
    for (let k = 0; k < 1500; k++) {
      await tick();
      const frame = step(f, s, `${where}, frame ${k}`);
      if (!frame.pending && !frame.changing) return k;
    }
    throw new Error(`${where}: the forest never settled`);
  };
  /** The trees the chunks' cards draw, both passes' chunks counted once; every chunk drawn has arrived. */
  const drawnTrees = (f: ForestView) => {
    expect(f.stats().arriving).toBe(0);
    return f.drawSets!.far.reduce((n, m) => n + m.count, 0);
  };

  const label = `${name}, ${q}, room ${room}`;
  const forest = new ForestView(meta, q, false, source, (x, z) => hf.heightAt(x, z));
  await rest(forest, path.at(0), `${label}, before`);
  // Per chunk, its trees' arrival (how far they are faded in); and at nine places in it while they are on screen, the share
  // of the forest shown as trees there (the rest is the tint), which the viewer sees.
  const arrivals = Array.from({ length: COLS * ROWS }, () => new Turns(0));
  const shares = Array.from({ length: COLS * ROWS * 9 }, () => new Turns(OPACITY_STEP));
  const point = new Vector3();
  const note = () => {
    const data = forest.tint.arrival.value.image.data as Uint16Array;
    const { eye, eyeThen, fade } = forest.tint;
    for (let id = 0; id < arrivals.length; id++) {
      const [arrived, now, then] = [0, 1, 2].map((k) => DataUtils.fromHalfFloat(data[id * 4 + k]));
      arrivals[id].note(arrived);
      for (let k = 0; k < 9; k++) {
        const x = (id % COLS + (0.5 + (k % 3)) / 3) * CHUNK_SIZE - (meta.W * meta.mPerPx) / 2;
        const z = (Math.floor(id / COLS) + (0.5 + Math.floor(k / 3)) / 3) * CHUNK_SIZE - (meta.H * meta.mPerPx) / 2;
        point.set(x, hf.heightAt(x, z), z);
        const share = arrived * meanOpacity(Math.min(now, chunkShare(point.distanceTo(eye.value), fade.value.y)),
          Math.min(then, chunkShare(point.distanceTo(eyeThen.value), fade.value.w)));
        point.project(camera);
        if (Math.abs(point.x) > 1 || Math.abs(point.y) > 1 || Math.abs(point.z) > 1) shares[id * 9 + k] = new Turns(OPACITY_STEP);
        else shares[id * 9 + k].note(share);
        worst.downs = Math.max(worst.downs, shares[id * 9 + k].downs);
        worst.ups = Math.max(worst.ups, shares[id * 9 + k].ups);
      }
    }
  };
  const worst = { downs: 0, ups: 0 };
  const frames = Math.round(path.seconds / dt);
  note();
  for (let k = 1; k <= frames; k++) {
    await tick();
    step(forest, path.at(k / frames), `${label}, frame ${k}`);
    note();
  }
  // Then it rests: the trees come to a stop, and are those a forest that was never anywhere else draws.
  for (let k = 0; k < 1500; k++) {
    await tick();
    const frame = step(forest, path.at(1), `${label}, resting, frame ${k}`);
    note();
    if (!frame.pending && !frame.changing) break;
    expect(k, `${label}: still changing at rest`).toBeLessThan(1499);
  }
  const after = { trees: drawnTrees(forest), reach: forest.stats().reach };
  forest.dispose();
  const fresh = new ForestView(meta, q, false, source, (x, z) => hf.heightAt(x, z));
  await rest(fresh, path.at(1), `${label}, fresh`);
  const expected = { trees: drawnTrees(fresh), reach: fresh.stats().reach };
  fresh.dispose();
  const restless = arrivals.flatMap((t, id) => (t.downs > 1 || t.ups > 1
    ? [`${id % COLS}_${Math.floor(id / COLS)}: let go ${t.downs} times, taken back ${t.ups}`] : []));
  return { label, restless, worst, after, expected };
}

describe('what keeps it steady', () => {
  it('the reach held: it comes in at once, goes out to the least of the last REACH_HOLD_S, and at rest follows at once', () => {
    const hold = new ReachHold();
    const dt = 1 / 60;
    expect(hold.step(dt, 2500, true)).toBe(2500);
    // A chunk comes into view (in at once), and leaves half a second later: the reach stays in.
    expect(hold.step(dt, 1700, false)).toBe(1700);
    for (let t = dt; t < 0.5; t += dt) expect(hold.step(dt, 1700, false)).toBe(1700);
    let out = 0;
    let t = 0;
    for (; t < 3 && out !== 2600; t += dt) {
      out = hold.step(dt, t < 0.3 ? 2200 : 2600, false);
      if (t < REACH_HOLD_S - 0.01) expect(out).toBe(1700);
    }
    // Out in time, by way of what it could have been since: never past the least of the last second.
    expect(t).toBeLessThan(0.3 + 1.2 * REACH_HOLD_S);
    expect(hold.step(dt, 1800, false)).toBe(1800);
    // At rest what is affordable now, and what came before is forgotten.
    expect(hold.step(dt, 2700, true)).toBe(2700);
    expect(hold.step(dt, 2700, false)).toBe(2700);
    // A frame longer than the hold: only what is affordable now counts.
    expect(hold.step(dt, 1500, false)).toBe(1500);
    expect(hold.step(10, 2700, false)).toBe(2700);
  });

  it('the camera rests once its place, direction and focal length have not changed for FADE_S; in still mode always', () => {
    const clock = new StillClock();
    const camera = new PerspectiveCamera(32, 1, 1, 1000);
    const step = (dt: number, focal = 1000) => { camera.updateMatrixWorld(); return clock.step(dt, camera, focal); };
    const frames = () => { let n = 0; while (!step(0.05)) n++; return n; };
    expect(step(0.05)).toBe(false);
    expect(frames()).toBe(Math.round(FADE_S / 0.05) - 1);
    expect(step(0.05)).toBe(true);
    camera.position.x += 0.01;
    expect(step(0.05)).toBe(false);
    frames();
    // Turned on the spot, about each axis.
    for (const axis of ['x', 'y', 'z'] as const) {
      camera.rotation.set(0, 0, 0);
      step(0.05);
      frames();
      camera.rotation[axis] = 0.01;
      expect(step(0.05), axis).toBe(false);
      frames();
    }
    expect(step(0.05, 1100)).toBe(false);
    expect(step(Infinity, 1200)).toBe(true);
  });
});

describe('the far forest in a steady movement', () => {
  // Rooms at whose edge the far chunks are at each quality, the room the terrain leaves, and a frame short of draw calls.
  const flights: [keyof typeof PATHS, Quality, number | 'terrain', number, number?][] = [
    ['pan', 'low', 175_000, 1 / 60], ['pan', 'low', 200_000, 1 / 60], ['pan', 'low', 240_000, 1 / 60],
    ['low pan', 'low', 'terrain', 1 / 60], ['low pan', 'low', 'terrain', 1 / 30, 14],
    ['orbit', 'low', 'terrain', 1 / 30], ['tilt up', 'low', 230_000, 1 / 30], ['zoom out', 'low', 230_000, 1 / 30],
    ['orbit', 'medium', 'terrain', 1 / 30], ['pan before the Alpspitze', 'high', 600_000, 1 / 30],
  ];
  for (const [path, q, room, dt, calls] of flights) {
    it(`${path} at ${q}, room ${room}${calls ? `, ${calls} calls` : ''}: every chunk is let go at most once and taken back at most once, within the budgets; at rest, the trees a fresh forest draws`, async () => {
      const r = await fly(path, q, room, dt, calls);
      expect(r.restless, r.label).toEqual([]);
      expect(r.worst.downs, `${r.label}: the forest's opacity at a place on screen, falls`).toBeLessThanOrEqual(1);
      // (Alike but for a chunk or two at the edge of the room: one drawn is preferred to another as near, as before.)
      expect(Math.abs(r.after.reach / r.expected.reach - 1), `${r.label}: the reach at rest`).toBeLessThan(0.03);
      expect(Math.abs(r.after.trees / r.expected.trees - 1), `${r.label}: trees at rest`).toBeLessThan(0.05);
    });
  }
});
