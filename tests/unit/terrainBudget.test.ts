import { readFileSync } from 'node:fs';
import { PerspectiveCamera, Scene } from 'three';
import { expect, test, vi } from 'vitest';
import { placeCamera } from '../../src/app';
import { clampState, FOV_DEG, PRESETS, presetState, type CameraState, type PresetName } from '../../src/camera/mapCamera';
import type { TerrainIndex } from '../../src/data/formats';
import { ForestView, treesWithin } from '../../src/forest/forestView';
import { buildDensityMap } from '../../src/forest/placement';
import { QUALITY, type Quality } from '../../src/quality';
import { SkyRig } from '../../src/sky/skyRig';
import { GARMISCH, lightingFor, sunPosition } from '../../src/sky/sun';
import { dataLevelFor, type TileRef } from '../../src/terrain/cdlod';
import { planTerrain, type TerrainPlan } from '../../src/terrain/terrainRenderer';
import { drawn, hf, meta } from './terrain';

// Real data, CPU only: the plan the renderer draws, for every view the app starts from, all day.
vi.setConfig({ testTimeout: 300_000 });

const index: TerrainIndex = JSON.parse(readFileSync(new URL('../../public/data/terrain/index.json', import.meta.url), 'utf8'));
const exists = new Set(index.tiles.map(([l, x, z]) => `${l}/${x}/${z}`));
/** Every tile resident: the most the selection can draw. */
const resident = (r: TileRef) => exists.has(`${r.level}/${r.tx}/${r.tz}`);

const ASPECTS = { portrait: 412 / 915, landscape: 915 / 412 };
const HEIGHT_PX = new Map([[ASPECTS.portrait, 915], [ASPECTS.landscape, 412]]);
/** The sun at every hour of both solstices, day and night. */
const TIMES: Date[] = [];
for (const day of ['2026-12-21', '2026-06-21']) {
  for (let h = 0; h < 24; h++) TIMES.push(new Date(`${day}T${String(h).padStart(2, '0')}:20:00Z`));
}
const QUALITIES: Quality[] = ['low', 'medium', 'high'];
const presets = (Object.keys(PRESETS) as PresetName[]).map((name) => ({ name, state: clampState(presetState(name, hf), hf) }));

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
    for (const { name, state } of presets) {
      for (const aspect of Object.values(ASPECTS)) {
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

test('terrain and forest together stay within the whole-frame budget in every preset, both orientations, all day', () => {
  const density = buildDensityMap(hf);
  const ground = { heightAt: (x: number, z: number) => hf.heightAt(x, z) };
  for (const q of QUALITIES) {
    const forest = new ForestView(drawn, density, q, ground);
    const sky = new SkyRig(new Scene(), QUALITY[q].shadowMap);
    for (const { name, state } of presets) {
      for (const aspect of Object.values(ASPECTS)) {
        for (const date of TIMES.filter((_, k) => k % 3 === 0)) {
          const p = plan(q, sky, state, aspect, date);
          const terrain = p.triangles + p.shadowTriangles;
          // As the app does it: ground metres per pixel at the target, and the room the terrain leaves.
          const mpp = (2 * Math.tan((32 * Math.PI) / 360) * state.distance) / HEIGHT_PX.get(aspect)!;
          const room = treesWithin(QUALITY[q].budget.triangles * 0.97, terrain);
          const label = `${q} ${name} ${aspect} ${date.toISOString()}`;
          for (let step = 0; step < 200; step++) {
            const trees = forest.update(p.target, mpp, () => 0, room);
            expect(terrain + trees.triangles + trees.shadowTriangles, label).toBeLessThanOrEqual(QUALITY[q].budget.triangles);
            // Terrain and floor in both passes, tree meshes in both passes, and the sky dome and table.
            expect(p.calls + p.shadowCalls + trees.meshes + trees.casters + 2, label).toBeLessThanOrEqual(QUALITY[q].budget.calls);
            if (!trees.pending) break;
          }
        }
      }
    }
    forest.dispose();
  }
});

test('the paint masks every preset view draws fit their texture layers, both orientations', () => {
  // The drawn nodes' masks and parent masks (the shadow pass draws no paint), as distinct tiles. Views of the presets
  // and of the classic area closer up and steeper.
  const views: { name: string; state: CameraState }[] = presets.map(({ name, state }) => ({ name, state }));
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
