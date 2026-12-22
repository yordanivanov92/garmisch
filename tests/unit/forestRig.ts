import { readFileSync } from 'node:fs';
import { PerspectiveCamera, Scene, type WebGLRenderer } from 'three';
import { expect } from 'vitest';
import { placeCamera } from '../../src/app';
import { clampState, FOV_DEG, type CameraState } from '../../src/camera/mapCamera';
import type { TerrainIndex, TreeIndex } from '../../src/data/formats';
import { parseTreeChunk } from '../../src/data/load';
import { ForestView, type ForestSource } from '../../src/forest/forestView';
import { ATLAS_SIDE_PX } from '../../src/forest/trees/textureMemory';
import { loadTreeAssets } from '../../src/forest/trees/treeAssets';
import { QUALITY, type Quality } from '../../src/quality';
import { SkyRig } from '../../src/sky/skyRig';
import { GARMISCH, lightingFor, sunPosition } from '../../src/sky/sun';
import type { TileRef } from '../../src/terrain/cdlod';
import { planTerrain } from '../../src/terrain/terrainRenderer';
import { hf, meta } from './terrain';

// The whole forest over the real map, CPU only, stepped frame by frame as the live loop steps it (forestSteady.test.ts).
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

/** Literal copies of the trees' own bounds: draw calls, both passes, and trees in the view. */
const TREE_CALLS = { low: 24, medium: 44, high: 64 } as const;
const TREE_CAP = { low: 36_000, medium: 90_000, high: 180_000 } as const;

const DEG = Math.PI / 180;
export const TOWN = hf.proj.toWorld(47.491, 11.096);
export const at = (tx: number, tz: number, distance: number, azimuthDeg: number, tiltDeg: number): CameraState =>
  clampState({ tx, tz, distance, azimuth: azimuthDeg * DEG, tilt: tiltDeg * DEG }, hf);

/** Triangles for the trees, or 'terrain': what the terrain drawn in each frame leaves of its and the trees' share (app.ts treeRoom). */
export type Room = number | 'terrain';

/** A forest on a phone in portrait, its shadow pass included. */
export function forestRig(q: Quality, room: Room, dt: number, treeCalls = Infinity) {
  const forest = new ForestView(meta, q, false, source, (x, z) => hf.heightAt(x, z));
  const sky = new SkyRig(new Scene(), QUALITY[q].shadowMap);
  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV_DEG, 412 / 915, 1, 1000);
  const sun = sunPosition(new Date('2026-12-21T12:00:00Z'), GARMISCH.lat, GARMISCH.lon);
  const light = lightingFor(sun.azimuthRad, sun.elevationRad);
  const budget = QUALITY[q].budget;
  const callRoom = Math.min(treeCalls, Math.floor(0.75 * budget.calls) - 12);
  let last: CameraState | null = null;
  let triangles = room as number;
  /** A frame at s, dt after the last one. The budgets are hard limits in every frame. */
  const step = async (s: CameraState, where: string) => {
    await tick();
    if (s !== last) {
      const { target, domeRadius } = placeCamera(camera, s, hf);
      sky.update(light, light.lightDir, { target, distance: s.distance, cameraPosition: camera.position, domeRadius, minY: meta.minElev, maxY: meta.maxElev });
      if (room === 'terrain') {
        const p = planTerrain({ index, meta, quality: q, camera, shadowCamera: sky.shadowCamera, resident, now: 0, still: true });
        triangles = 0.75 * budget.triangles - p.triangles - p.shadowTriangles;
      }
      last = s;
    }
    const frame = forest.update({ camera, renderer, scene, heightPx: 1830, dt, pitchDeg: s.tilt / DEG, room: triangles, callRoom,
      shadow: { camera: sky.shadowCamera, mapSize: QUALITY[q].shadowMap } });
    expect(frame.triangles, where).toBeLessThanOrEqual(triangles);
    expect(frame.trees, where).toBeLessThanOrEqual(TREE_CAP[q]);
    expect(frame.calls, where).toBeLessThanOrEqual(Math.min(TREE_CALLS[q], callRoom));
    return frame;
  };
  /** Frames at s until nothing changes any more; returns how many, or null if it still changes after `most`. */
  const settle = async (s: CameraState, where: string, most = 1500, each = () => {}) => {
    for (let k = 1; k <= most; k++) {
      const frame = await step(s, `${where}, frame ${k}`);
      each();
      if (!frame.pending && !frame.changing) return k;
    }
    return null;
  };
  return { forest, camera, step, settle };
}
