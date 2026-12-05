import { readFileSync } from 'node:fs';
import { OrthographicCamera, PerspectiveCamera } from 'three';
import { expect, test } from 'vitest';
import { ARRIVAL_S, BuildingView, buildingCapacity } from '../../src/buildings/buildingView';
import { packBuildingChunk } from '../../src/buildings/chunkGeometry';
import { BUILDING_SHARE } from '../../src/buildings/lod';
import { cameraPosition, FOV_DEG, targetPosition, type CameraState } from '../../src/camera/mapCamera';
import type { BuildingIndex } from '../../src/data/formats';
import { parseBuildingChunk } from '../../src/data/load';
import { QUALITY, type Quality } from '../../src/quality';
import { hf, meta } from './terrain';

// The view on the real map, without a graphics chip: the meshes' CPU side does all the choosing, loading, uploading,
// releasing and fading. Chunks load from public/data at once (a resolved promise), as the worker would hand them over.

const index = JSON.parse(readFileSync(new URL('../../public/data/buildings/index.json', import.meta.url), 'utf8')) as BuildingIndex;
const loadChunk = async (key: string, place: Parameters<typeof packBuildingChunk>[1]) => {
  const b = readFileSync(new URL(`../../public/data/buildings/${key}.bin`, import.meta.url));
  return packBuildingChunk(parseBuildingChunk(key, b.buffer.slice(b.byteOffset, b.byteOffset + b.length)), place);
};
const DEG = Math.PI / 180;
const DT = 1 / 30;

function cameras(s: CameraState, aspect = 412 / 915): { view: PerspectiveCamera; shadow: OrthographicCamera } {
  const view = new PerspectiveCamera(FOV_DEG, aspect, Math.max(1, s.distance * 0.04), 60_000);
  const e = cameraPosition(s, hf);
  const t = targetPosition(s, hf);
  view.position.set(e.x, e.y, e.z);
  view.lookAt(t.x, t.y, t.z);
  view.updateProjectionMatrix();
  view.updateMatrixWorld();
  // A shadow box around the target, light from the south-south-east, as the sky rig fits it.
  const half = Math.max(800, 1.25 * s.distance);
  const shadow = new OrthographicCamera(-half, half, half, -half, 0, 20_000);
  shadow.position.set(t.x + 3000, t.y + 4000, t.z + 8000);
  shadow.lookAt(t.x, t.y, t.z);
  shadow.updateProjectionMatrix();
  shadow.updateMatrixWorld();
  return { view, shadow };
}

const settleTicks = () => new Promise((r) => setTimeout(r, 0));

async function makeView(q: Quality, still = false): Promise<BuildingView> {
  const v = new BuildingView(meta, q, still, { loadIndex: async () => index, loadChunk });
  await settleTicks();
  return v;
}

const garmisch = (distance: number, azimuthDeg: number, tiltDeg: number): CameraState => {
  const t = hf.proj.toWorld(47.4925, 11.0955);
  return { tx: t.x, tz: t.z, distance, azimuth: azimuthDeg * DEG, tilt: tiltDeg * DEG };
};

test('standing still over Garmisch, the buildings load, fade in and then stay as drawn', async () => {
  const view = await makeView('medium');
  const { view: cam, shadow } = cameras(garmisch(1500, 200, 35));
  let now = 10;
  let frames = 0;
  let sawFade = false;
  let f = view.update(cam, shadow, 0, now);
  // Until nothing is on its way and nothing fades (the loop's sleep rule), at most 30 s of frames.
  while ((f.pending || f.changing) && frames < 900) {
    await settleTicks();
    now += DT;
    frames++;
    f = view.update(cam, shadow, 0, now);
    sawFade ||= f.changing;
    expect(f.triangles).toBeLessThanOrEqual(BUILDING_SHARE * QUALITY.medium.budget.triangles);
  }
  expect(frames).toBeLessThan(900);
  expect(sawFade, 'cells arriving in view fade in').toBe(true);
  const s = view.stats();
  expect(s.farDrawn + s.nearDrawn).toBeGreaterThan(0);
  expect(f.triangles).toBeGreaterThan(0);
  // The arrival fades take ARRIVAL_S; the last cells were uploaded a frame or a few before.
  expect(frames * DT).toBeGreaterThan(ARRIVAL_S);
  // Asleep: the next frame, whenever it comes, draws the same and changes nothing.
  const later = view.update(cam, shadow, 0, now + 5);
  expect(later).toEqual(f);
  expect(view.stats().dropped).toBe(0);
});

test('in still mode nothing fades: the first complete picture is the final one', async () => {
  const view = await makeView('medium', true);
  const { view: cam, shadow } = cameras(garmisch(400, 120, 30));
  let f = view.update(cam, shadow, 0, 1);
  let frames = 0;
  while (f.pending && frames < 100) {
    await settleTicks();
    frames++;
    f = view.update(cam, shadow, 0, 1 + frames * DT);
  }
  expect(f.pending).toBe(false);
  expect(f.changing).toBe(false);
  expect(view.stats().nearDrawn).toBeGreaterThan(0);
});

test('over the whole map and turning round in the towns, the buildings stay within the budget and the meshes, and what they leave is released', async () => {
  for (const q of ['low', 'medium', 'high'] as const) {
    const view = await makeView(q);
    const cap = buildingCapacity(q);
    let now = 0;
    let most = { near: 0, far: 0 };
    const frames = async (s: CameraState, aspect: number, n: number) => {
      const { view: cam, shadow } = cameras(s, aspect);
      for (let k = 0; k < n; k++) {
        await settleTicks();
        now += DT;
        const f = view.update(cam, shadow, 0, now);
        expect(f.triangles).toBeLessThanOrEqual(BUILDING_SHARE * QUALITY[q].budget.triangles);
        const st = view.stats();
        most = { near: Math.max(most.near, st.nearVertices), far: Math.max(most.far, st.farVertices) };
      }
    };
    // Low over a grid across the map, a few frames at each point.
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 6; j++) {
        await frames({ tx: hf.proj.sizeX * ((i + 0.5) / 6 - 0.5), tz: hf.proj.sizeZ * ((j + 0.5) / 6 - 0.5), distance: 900,
          azimuth: (i * 60 + j * 37) * DEG, tilt: 25 * DEG }, 412 / 915, 4);
      }
    }
    // Over Garmisch, Partenkirchen and Farchant, near and far, turning round in portrait and landscape.
    for (const [lat, lon] of [[47.4925, 11.0955], [47.4975, 11.1075], [47.529, 11.111]]) {
      const t = hf.proj.toWorld(lat, lon);
      for (const distance of [300, 1500, 3000]) {
        for (let az = 0; az < 360; az += 45) {
          for (const aspect of [412 / 915, 915 / 412]) {
            await frames({ tx: t.x, tz: t.z, distance, azimuth: az * DEG, tilt: 25 * DEG }, aspect, 4);
          }
        }
      }
    }
    expect(most.near).toBeLessThanOrEqual(cap.near.vertices);
    expect(most.far).toBeLessThanOrEqual(cap.far.vertices);
    expect(view.stats().dropped, `${q}: cell levels that found their mesh full`).toBe(0);
    // High above the map, out of every range: everything is let go.
    await frames({ tx: 0, tz: 0, distance: 30_000, azimuth: 0, tilt: 80 * DEG }, 412 / 915, 4);
    const end = view.stats();
    expect(end.nearHeld + end.farHeld, `${q}: cells held far away`).toBe(0);
    expect(end.nearVertices + end.farVertices).toBe(0);
    view.dispose();
  }
}, 300_000);

test('both levels of a building name the same reference point and lowest vertex; bridges are bridges', async () => {
  const { KIND_BRIDGE } = await import('../../src/buildings/chunkGeometry');
  const c = index.chunks.find((e) => e.key === '8_8')!;
  const packed = await loadChunk(c.key, { tx: c.tx, tz: c.tz, x0: -hf.proj.sizeX / 2 + c.tx * 1280, z0: -hf.proj.sizeZ / 2 + c.tz * 1280 });
  // Reference point (to 0.1 m) -> the lowest vertex's height under it, from every vertex of both levels.
  const base = new Map<string, number>();
  let bridges = 0;
  let checked = 0;
  for (const cell of packed.cells) {
    for (const l of [cell.near, cell.far]) {
      if (!l) continue;
      for (let v = 0; v < l.position.length / 3; v++) {
        const rx = l.position[v * 3] + l.ref[v * 2] / 32;
        const rz = l.position[v * 3 + 2] + l.ref[v * 2 + 1] / 32;
        const y = l.position[v * 3 + 1] - l.info[v * 4] / 32;
        const key = `${rx.toFixed(1)} ${rz.toFixed(1)}`;
        const seen = base.get(key);
        if (seen === undefined) base.set(key, y);
        else expect(Math.abs(seen - y)).toBeLessThan(1 / 16);
        if (l.info[v * 4 + 1] >> 13 === KIND_BRIDGE) bridges++;
        // Along a wall, within it.
        expect(l.info[v * 4 + 2]).toBeLessThanOrEqual(l.info[v * 4 + 3]);
        checked++;
      }
    }
  }
  expect(checked).toBeGreaterThan(200_000);
  expect(base.size).toBeGreaterThan(2500);
  // 8_8 holds bridges over the Loisach and the Partnach (flags bit 2).
  expect(bridges).toBeGreaterThan(0);
});
