import { readFileSync } from 'node:fs';
import { PerspectiveCamera, Scene, type WebGLRenderer } from 'three';
import { expect, test, vi } from 'vitest';
import { placeCamera } from '../../src/app';
import { clampState, FOV_DEG, PRESETS, presetState, type CameraState, type PresetName } from '../../src/camera/mapCamera';
import type { TerrainIndex, TreeIndex } from '../../src/data/formats';
import { parseTreeChunk } from '../../src/data/load';
import { ForestView, type ForestSource } from '../../src/forest/forestView';
import { ATLAS_SIDE_PX } from '../../src/forest/trees/textureMemory';
import { loadTreeAssets } from '../../src/forest/trees/treeAssets';
import { QUALITY, type Quality } from '../../src/quality';
import { SkyRig } from '../../src/sky/skyRig';
import { GARMISCH, lightingFor, sunPosition } from '../../src/sky/sun';
import { dataLevelFor, type TileRef } from '../../src/terrain/cdlod';
import { planTerrain, type TerrainPlan } from '../../src/terrain/terrainRenderer';
import { hf, meta } from './terrain';

// Real data, CPU only: the plan the renderer draws, for every view the app starts from, all day.
vi.setConfig({ testTimeout: 300_000 });

const index: TerrainIndex = JSON.parse(readFileSync(new URL('../../public/data/terrain/index.json', import.meta.url), 'utf8'));
const exists = new Set(index.tiles.map(([l, x, z]) => `${l}/${x}/${z}`));
/** Every tile resident: the most the selection can draw. */
const resident = (r: TileRef) => exists.has(`${r.level}/${r.tx}/${r.tz}`);

const ASPECTS = { portrait: 412 / 915, landscape: 915 / 412 };
const HEIGHT_PX = new Map([[ASPECTS.portrait, 915 * 2], [ASPECTS.landscape, 412 * 2]]);
/** The sun at every hour of both solstices, day and night. */
const TIMES: Date[] = [];
for (const day of ['2026-12-21', '2026-06-21']) {
  for (let h = 0; h < 24; h++) TIMES.push(new Date(`${day}T${String(h).padStart(2, '0')}:20:00Z`));
}
const QUALITIES: Quality[] = ['low', 'medium', 'high'];
const presets = (Object.keys(PRESETS) as PresetName[]).map((name) => ({ name }));
/** A preset as framed for a view of this aspect (upright, or on its side), clamped. */
const framed = (name: PresetName, aspect: number) => clampState(presetState(name, hf, aspect), hf);

function plan(q: Quality, sky: SkyRig, s: CameraState, aspect: number, date: Date): TerrainPlan & { target: { x: number; z: number } } {
  const camera = new PerspectiveCamera(FOV_DEG, aspect, 1, 1000);
  const { target, domeRadius } = placeCamera(camera, s, hf);
  const sun = sunPosition(date, GARMISCH.lat, GARMISCH.lon);
  const l = lightingFor(sun.azimuthRad, sun.elevationRad);
  sky.update(l, l.lightDir, { target, distance: s.distance, cameraPosition: camera.position, domeRadius, minY: meta.minElev, maxY: meta.maxElev });
  const p = planTerrain({ index, meta, quality: q, camera, shadowCamera: sky.shadowCamera, resident, now: 0, still: true });
  return Object.assign(p, { target });
}

test('terrain within 40% of the triangle budget: every preset, quality and orientation, the sun at every hour of the solstices', () => {
  for (const q of QUALITIES) {
    const sky = new SkyRig(new Scene(), QUALITY[q].shadowMap);
    for (const { name } of presets) {
      for (const aspect of Object.values(ASPECTS)) {
        const state = framed(name, aspect);
        for (const date of TIMES) {
          const p = plan(q, sky, state, aspect, date);
          const label = `${q} ${name} ${aspect < 1 ? 'portrait' : 'landscape'} ${date.toISOString()}`;
          expect(p.drawn.length, label).toBeGreaterThan(0);
          expect(p.triangles + p.shadowTriangles, label).toBeLessThanOrEqual(0.4 * QUALITY[q].budget.triangles);
          expect(p.main.layersNeeded, label).toBeLessThanOrEqual(QUALITY[q].terrainLayers);
        }
      }
    }
  }
});

test('an eye 2 km above the valley still gets full detail under it, within the budget', () => {
  // Top down over the Garmisch valley floor (about 700 m) in the classic detail area: the eye is below the highest
  // summits, so its lift is 0 and the ground under it is as near as the eye's height.
  const valley = hf.proj.toWorld(47.4925, 11.0955);
  for (const q of QUALITIES) {
    const sky = new SkyRig(new Scene(), QUALITY[q].shadowMap);
    for (const tilt of [88, 60]) {
      const s = clampState({ tx: valley.x, tz: valley.z, distance: 2000, azimuth: 0, tilt: (tilt * Math.PI) / 180 }, hf);
      for (const aspect of Object.values(ASPECTS)) {
        for (const date of [TIMES[12], TIMES[36]]) {
          const p = plan(q, sky, s, aspect, date);
          expect(p.main.eyeLift).toBe(0);
          const under = p.drawn.filter((n) => valley.x >= n.x0 && valley.x <= n.x0 + n.size && valley.z >= n.z0 && valley.z <= n.z0 + n.size);
          expect(under.some((n) => dataLevelFor(n.n) === 3), `${q} ${tilt}`).toBe(true);
          expect(p.triangles + p.shadowTriangles, `${q} ${tilt}`).toBeLessThanOrEqual(0.4 * QUALITY[q].budget.triangles);
        }
      }
    }
  }
});

test('close up, the finest data is drawn where the camera looks', () => {
  // 600 m from the Alpspitze summit: the node under the summit draws level-3 (2.5 m) data.
  const alpspitze = hf.proj.toWorld(47.42934, 11.04764);
  const s = clampState({ tx: alpspitze.x, tz: alpspitze.z, distance: 600, azimuth: 0, tilt: (40 * Math.PI) / 180 }, hf);
  for (const q of QUALITIES) {
    const sky = new SkyRig(new Scene(), QUALITY[q].shadowMap);
    const p = plan(q, sky, s, ASPECTS.portrait, TIMES[12]);
    const under = p.drawn.find((n) => alpspitze.x >= n.x0 && alpspitze.x <= n.x0 + n.size && alpspitze.z >= n.z0 && alpspitze.z <= n.z0 + n.size);
    expect(under && dataLevelFor(under.n), q).toBe(3);
    expect(p.triangles + p.shadowTriangles).toBeLessThanOrEqual(0.4 * QUALITY[q].budget.triangles);
  }
});

// The real trees, read from disk; the tree models without their pictures, and a renderer that prepares them at once.
const DATA = new URL('../../public/data/', import.meta.url);
const meshBytes = readFileSync(new URL('../../src/forest/trees/assets/treeMeshes.zl', import.meta.url));
const realTrees: ForestSource = {
  index: async () => JSON.parse(readFileSync(new URL('trees/index.json', DATA), 'utf8')) as TreeIndex,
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
const fakeRenderer = {
  initTexture() {}, getContext: () => ({ texSubImage2D() {} }), state: { bindTexture() {}, pixelStorei() {} },
  properties: { get: () => ({ __webglTexture: {} }) }, compileAsync: () => Promise.resolve(),
  compile() {}, getRenderTarget: () => null, setRenderTarget() {}, extensions: { has: () => false }, shadowMap: { enabled: false },
  info: { programs: [] },
} as unknown as WebGLRenderer;
/** As app.ts: terrain and trees take this share of the frame; the rest (sky, table, buildings, lifts) at least OTHER calls. */
const SHARE = 0.75;
/** Literal copy of the trees' draw calls at most (the module's binding), both passes. */
const TREE_CALLS = { low: 24, medium: 44, high: 64 } as const;
const OTHER_CALLS = 12;

test('terrain and trees together within 75 % of the frame budget: every preset, quality and orientation, all day', async () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  for (const q of QUALITIES) {
    const sky = new SkyRig(new Scene(), QUALITY[q].shadowMap);
    const forest = new ForestView(meta, q, true, realTrees, (x, z) => hf.heightAt(x, z));
    const treeScene = new Scene();
    const budget = QUALITY[q].budget;
    let worst = { treeCalls: 0, calls: 0, label: '' };
    for (const { name } of presets) {
      for (const aspect of Object.values(ASPECTS)) {
        const state = framed(name, aspect);
        for (const date of TIMES.filter((_, k) => k % 3 === 0)) {
          const p = plan(q, sky, state, aspect, date);
          const camera = new PerspectiveCamera(FOV_DEG, aspect, 1, 1000);
          placeCamera(camera, state, hf);
          const terrain = p.triangles + p.shadowTriangles;
          const terrainCalls = p.calls + p.shadowCalls;
          const room = budget.triangles * SHARE - terrain;
          const callRoom = Math.floor(budget.calls * SHARE) - Math.max(OTHER_CALLS, terrainCalls + 2);
          const label = `${q} ${name} ${aspect < 1 ? 'portrait' : 'landscape'} ${date.toISOString()}`;
          let trees = null;
          for (let step = 0; step < 2000; step++) {
            await tick();
            trees = forest.update({ camera, renderer: fakeRenderer, scene: treeScene, heightPx: HEIGHT_PX.get(aspect)!, dt: Infinity,
              pitchDeg: (state.tilt * 180) / Math.PI, room, callRoom, shadow: { camera: sky.shadowCamera, mapSize: QUALITY[q].shadowMap } });
            // Every frame, loading or not, within the share.
            expect(terrain + trees.triangles, label).toBeLessThanOrEqual(budget.triangles * SHARE);
            expect(trees.calls, label).toBeLessThanOrEqual(callRoom);
            // And within the trees' own draw calls, shadow pass included (the far cards' chunks and the sets).
            expect(trees.calls, label).toBeLessThanOrEqual(TREE_CALLS[q]);
            expect(terrainCalls + trees.calls, label).toBeLessThanOrEqual(budget.calls * SHARE);
            if (!trees.pending && !trees.changing) break;
          }
          expect(trees!.pending, label).toBe(false);
          if (trees!.calls > worst.treeCalls) worst = { treeCalls: trees!.calls, calls: terrainCalls + trees!.calls, label };
          // The presets close enough for trees draw them (the overview, 26 km off, is the tint's alone).
          // The presets close enough for trees draw them, out to where a tree is TREE_MIN_PX tall (the overview, 26 km
          // off, is the tint's alone; so is the Zugspitze landscape, whose nearest forest is a 20 m tree under 9 px).
          if (name !== 'overview' && !(name === 'zugspitze' && aspect > 1)) expect(trees!.trees, label).toBeGreaterThan(1000);
        }
      }
    }
    console.log(`${q}: at most ${worst.treeCalls} tree calls (terrain and trees ${worst.calls}), ${worst.label}`);
    forest.dispose();
  }
});

test('the paint masks every preset view draws fit their texture layers, both orientations', () => {
  // The drawn nodes' masks and parent masks (the shadow pass draws no paint), as distinct tiles. Views of the presets
  // and of the classic area closer up and steeper.
  const views: { name: string; state: CameraState }[] = presets.flatMap(({ name }) => [{ name, state: framed(name, ASPECTS.portrait) },
    ...(PRESETS[name].landscape ? [{ name: `${name} on its side`, state: framed(name, ASPECTS.landscape) }] : [])]);
  for (const distance of [300, 700, 1500, 3000]) {
    for (const tilt of [12, 30, 60]) {
      const state = clampState({ ...presetState('classic', hf), distance, tilt: (tilt * Math.PI) / 180 }, hf);
      views.push({ name: `classic ${distance} m ${tilt}°`, state });
    }
  }
  for (const q of QUALITIES) {
    for (const { name, state } of views) {
      for (const aspect of Object.values(ASPECTS)) {
        const camera = new PerspectiveCamera(FOV_DEG, aspect, 1, 1000);
        placeCamera(camera, state, hf);
        const p = planTerrain({ index, meta, quality: q, camera, shadowCamera: null, resident, now: 0, still: true });
        const masks = new Set<string>();
        for (const n of p.drawn) for (const r of [n.mask, n.parentMask]) if (r) masks.add(`${r.level}/${r.tx}/${r.tz}`);
        expect(masks.size, `${q} ${name} ${aspect < 1 ? 'portrait' : 'landscape'}`).toBeLessThanOrEqual(QUALITY[q].maskLayers);
      }
    }
  }
});
