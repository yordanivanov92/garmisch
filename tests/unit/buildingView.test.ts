import { readFileSync } from 'node:fs';
import { Box3, Frustum, Matrix4, OrthographicCamera, PerspectiveCamera, Sphere, Vector3, type BatchedMesh, type BufferAttribute } from 'three';
import { expect, test, vi } from 'vitest';
import {
  ARRIVAL_S, BuildingView, buildingCapacity, chunkLoader, DATA_CAP, EASE_S, FADE_S, MAX_LEVEL_BYTES, RAW_CACHE,
} from '../../src/buildings/buildingView';
import { decode, type DecodeRequest } from '../../src/buildings/buildingWorker';
import { HUT_MAX_M2, KIND_WOOD, packBuildingChunk, packedLodBytes, type PackWant } from '../../src/buildings/chunkGeometry';
import { BUILDING_SHARE, chunkBox } from '../../src/buildings/lod';
import { placeCamera } from '../../src/app';
import { clampState, FOV_DEG, presetState, type CameraState } from '../../src/camera/mapCamera';
import type { BuildingIndex, Lift, MapFeatures } from '../../src/data/formats';
import { parseBuildingChunk } from '../../src/data/load';
import { CABLE, cableEnds } from '../../src/lifts/liftView';
import { QUALITY, type Quality } from '../../src/quality';
import { hf, meta } from './terrain';

// The view on the real map, without a graphics chip: the meshes' CPU side does all the choosing, loading, uploading,
// releasing and fading. Chunks load from public/data at once (a resolved promise), as the worker would hand them over.

const index = JSON.parse(readFileSync(new URL('../../public/data/buildings/index.json', import.meta.url), 'utf8')) as BuildingIndex;
const loadChunk = async (key: string, place: Parameters<typeof packBuildingChunk>[1], want?: PackWant | null) => {
  const b = readFileSync(new URL(`../../public/data/buildings/${key}.bin`, import.meta.url));
  return packBuildingChunk(parseBuildingChunk(key, b.buffer.slice(b.byteOffset, b.byteOffset + b.length)), place, want);
};
const DEG = Math.PI / 180;
const DT = 1 / 30;

/**
 * The view as the app places it (placeCamera: its near and far planes move with every step of the camera, as in the
 * app), and a shadow box around the target as the sky rig fits it.
 */
function cameras(s: CameraState, aspect = 412 / 915): { view: PerspectiveCamera; shadow: OrthographicCamera } {
  const view = new PerspectiveCamera(FOV_DEG, aspect, 1, 1000);
  const { target: t } = placeCamera(view, s, hf);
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

const features = JSON.parse(readFileSync(new URL('../../public/data/features.json', import.meta.url), 'utf8')) as MapFeatures;

async function makeView(q: Quality, still = false): Promise<BuildingView> {
  const v = new BuildingView(meta, q, still, { loadIndex: async () => index, loadChunk, liftEnds: cableEnds(features) });
  await settleTicks();
  return v;
}

const garmisch = (distance: number, azimuthDeg: number, tiltDeg: number): CameraState => {
  const t = hf.proj.toWorld(47.4925, 11.0955);
  return { tx: t.x, tz: t.z, distance, azimuth: azimuthDeg * DEG, tilt: tiltDeg * DEG };
};

/** Frames of DT until nothing is on its way and nothing fades or eases (the loop's sleep rule); at most `most`. */
async function settle(view: BuildingView, cam: PerspectiveCamera, shadow: OrthographicCamera, most = 900) {
  let frames = 0;
  let f = view.update(cam, shadow, 0, DT);
  while ((f.pending || f.changing) && frames < most) {
    await settleTicks();
    frames++;
    f = view.update(cam, shadow, 0, DT);
  }
  return { f, frames };
}

test('standing still over Garmisch, the buildings load, fade in and then stay as drawn; nothing is left half-faded', async () => {
  const view = await makeView('medium');
  const { view: cam, shadow } = cameras(garmisch(1500, 200, 35));
  let frames = 0;
  let sawFade = false;
  let f = view.update(cam, shadow, 0, 0);
  // Until nothing is on its way and nothing fades (the loop's sleep rule), at most 30 s of frames.
  while ((f.pending || f.changing) && frames < 900) {
    await settleTicks();
    frames++;
    f = view.update(cam, shadow, 0, DT);
    sawFade ||= view.stats().partFaded > 0;
  }
  expect(frames).toBeLessThan(900);
  expect(sawFade, 'cells arriving in view fade in').toBe(true);
  const s = view.stats();
  expect(s.farDrawn + s.nearDrawn).toBeGreaterThan(0);
  expect(f.triangles).toBeGreaterThan(0);
  expect(f.triangles).toBeLessThanOrEqual(BUILDING_SHARE * QUALITY.medium.budget.triangles);
  // The ranges ease in over EASE_S, the arrival fades take ARRIVAL_S.
  expect(frames * DT).toBeGreaterThan(Math.max(ARRIVAL_S, EASE_S));
  // Asleep: no ease running, nothing drawn part-faded, in view or casting into it.
  expect(s.ease).toBe(1);
  expect([s.nowNear, s.nowFar]).toEqual([s.near, s.far]);
  expect(s.partFaded).toBe(0);
  expect(s.fading, 'buildings drawn part-way between levels').toBe(0);
  expect(s.castFading, 'far shadows part-way in').toBe(0);
  // The next frame, whenever it comes, draws the same and changes nothing.
  const later = view.update(cam, shadow, 0, 0);
  expect(later).toEqual(f);
  expect(view.stats().dropped).toBe(0);
});

test('the first frame after a rest steps nothing: what arrives then fades in, and the ranges ease from where they stood', async () => {
  const view = await makeView('medium');
  const a = cameras(garmisch(1500, 200, 35));
  await settle(view, a.view, a.shadow);
  // At rest (the app hands over dt = 0 for the first frame after it, however long the rest), the view moves on 200 m
  // towards Partenkirchen: decoded cells come within reach and are uploaded in that very frame.
  const before = view.stats();
  const b = cameras({ ...garmisch(1500, 200, 35), tx: garmisch(1500, 200, 35).tx + 200 });
  const f = view.update(b.view, b.shadow, 0, 0);
  const s = view.stats();
  expect(s.nearHeld + s.farHeld, 'cells uploaded in the first frame').toBeGreaterThan(before.nearHeld + before.farHeld);
  expect(s.partFaded, 'cells drawn in the first frame have not faded in yet').toBeGreaterThan(0);
  expect(f.changing).toBe(true);
  // The ranges drawn are those it stood at: an ease to the new fit starts here, at 0.
  expect(s.ease === 0 || s.ease === 1).toBe(true);
  expect([s.fromNear, s.fromFar]).toEqual([before.near, before.far]);
  // Then frames step by their time: an arrival takes ARRIVAL_S, an ease EASE_S.
  const g = view.update(b.view, b.shadow, 0, DT);
  expect(view.stats().partFaded).toBeGreaterThan(0);
  expect(view.stats().ease).toBeLessThanOrEqual(DT / EASE_S + 1e-9);
  expect(g.changing).toBe(true);
});

test('a cell level arriving out of view but in range (casting into it) fades in before the loop sleeps', async () => {
  // Over Partenkirchen from 400 m. The fit is made from the cells' sizes, which come with the chunk's first fetch, so a
  // level's data arriving late does not change it: no ease keeps the loop drawing, only the arrival's fade.
  const pt = hf.proj.toWorld(47.4975, 11.1075);
  const s: CameraState = { tx: pt.x, tz: pt.z, distance: 400, azimuth: 45 * DEG, tilt: 15 * DEG };
  const { view: cam, shadow } = cameras(s);
  // The near range there, and a near cell level drawn there whose buildings are out of the view's frustum but within
  // reach of it (CASTER_REACH_M, 300 m), inside the shadow box: the nearest such.
  const still = await makeView('medium', true);
  await settle(still, cam, shadow, 100);
  const N = still.stats().near;
  const frustum = (c: OrthographicCamera | PerspectiveCamera) => new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse));
  const fv = frustum(cam);
  const fs = frustum(shadow);
  const reaches = (sp: Sphere) => fv.planes.every((pl) => pl.distanceToPoint(sp.center) >= -(sp.radius + 300));
  let late = { key: '', cell: -1, d: Infinity };
  for (const e of index.chunks) {
    const place = { tx: e.tx, tz: e.tz, x0: -hf.proj.sizeX / 2 + e.tx * 1280, z0: -hf.proj.sizeZ / 2 + e.tz * 1280 };
    if (Math.hypot(place.x0 + 640 - cam.position.x, place.z0 + 640 - cam.position.z) > 2500) continue;
    for (const c of (await loadChunk(e.key, place, { levels: [], maxBytes: 0 })).cells) {
      const b = c.nearSize?.box;
      if (!b) continue;
      const sp = new Box3(new Vector3(b.minX, b.minY, b.minZ), new Vector3(b.maxX, b.maxY, b.maxZ)).getBoundingSphere(new Sphere());
      const d = new Box3(new Vector3(c.box.minX, c.box.minY, c.box.minZ), new Vector3(c.box.maxX, c.box.maxY, c.box.maxZ)).distanceToPoint(cam.position);
      if (d < N * 0.5 && !fv.intersectsSphere(sp) && reaches(sp) && fs.intersectsSphere(sp) && d < late.d) late = { key: e.key, cell: c.cell, d };
    }
  }
  expect(late.cell, 'a near cell level out of view, casting into it').toBeGreaterThanOrEqual(0);
  // That level's data is held back (the rest of each fetch comes) until released.
  let held = true;
  const view = new BuildingView(meta, 'medium', false, { loadIndex: async () => index, loadChunk: async (k, p, want) => {
    const hold = (l: { cell: number; level: string }) => held && k === late.key && l.cell === late.cell && l.level === 'near';
    return loadChunk(k, p, want ? { ...want, levels: want.levels.filter((l) => !hold(l)) } : want);
  } });
  await settleTicks();
  // Everything else in and settled (the held level keeps the picture pending).
  let g = view.update(cam, shadow, 0, DT);
  for (let k = 0, quiet = 0; k < 600 && quiet < 10; k++) {
    await settleTicks();
    g = view.update(cam, shadow, 0, DT);
    quiet = !g.changing ? quiet + 1 : 0;
  }
  expect(g.changing).toBe(false);
  expect(g.pending).toBe(true);
  const before = view.stats().nearHeld;
  held = false;
  let sawOutOfView = false;
  let f = view.update(cam, shadow, 0, DT);
  for (let k = 0; k < 300 && (f.pending || f.changing); k++) {
    await settleTicks();
    f = view.update(cam, shadow, 0, DT);
    sawOutOfView ||= view.stats().partFaded > 0;
  }
  expect(view.stats().nearHeld, 'the held level arrived').toBe(before + 1);
  expect(sawOutOfView, 'the late level faded in').toBe(true);
  expect(f.pending || f.changing).toBe(false);
  expect(view.stats().partFaded, 'drawn part-faded when the loop sleeps').toBe(0);
}, 60_000);

test('in still mode nothing fades: the first complete picture is the final one', async () => {
  const view = await makeView('medium', true);
  const { view: cam, shadow } = cameras(garmisch(400, 120, 30));
  let f = view.update(cam, shadow, 0, DT);
  let frames = 0;
  while (f.pending && frames < 100) {
    await settleTicks();
    frames++;
    f = view.update(cam, shadow, 0, DT);
  }
  expect(f.pending).toBe(false);
  expect(f.changing).toBe(false);
  expect(view.stats().nearDrawn).toBeGreaterThan(0);
});

test('over the whole map and turning round in the towns, the buildings stay within the budget, the meshes and the data cap, and what they leave is released', async () => {
  for (const q of ['low', 'medium', 'high'] as const) {
    const view = await makeView(q);
    const cap = buildingCapacity(q);
    const share = BUILDING_SHARE * QUALITY[q].budget.triangles;
    let most = { near: 0, far: 0, easing: 0 };
    // n frames, then on until settled: settled, the buildings are within their share; while easing, at most what the
    // old ranges and the new draw together.
    const frames = async (s: CameraState, aspect: number, n: number) => {
      const { view: cam, shadow } = cameras(s, aspect);
      for (let k = 0; k < n + 300; k++) {
        await settleTicks();
        const f = view.update(cam, shadow, 0, DT);
        const st = view.stats();
        most = { near: Math.max(most.near, st.nearVertices), far: Math.max(most.far, st.farVertices), easing: Math.max(most.easing, f.triangles / share) };
        if (!f.pending && !f.changing) {
          expect(f.triangles, `${q}: settled`).toBeLessThanOrEqual(share);
          if (k >= n) break;
        }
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
    console.log(q, 'most', most, 'dropped', view.stats().dropped, 'data', view.stats().worstDataBytes, 'fetches', view.stats().fetches);
    expect(most.near).toBeLessThanOrEqual(cap.near.vertices);
    expect(most.far).toBeLessThanOrEqual(cap.far.vertices);
    expect(view.stats().dropped, `${q}: cell levels that found their mesh full`).toBe(0);
    const st = view.stats();
    expect(st.worstDataBytes, `${q}: decoded data held`).toBeLessThanOrEqual(DATA_CAP[q] + 2 * MAX_LEVEL_BYTES);
    console.log(`${q}: most near ${most.near}, far ${most.far} vertices; data held at most ${(st.worstDataBytes / 1e6).toFixed(1)} MB; `
      + `fetches ${st.fetches}, cell levels taken ${st.levelsTaken}, again ${st.retaken}; easing frames drew up to ${most.easing.toFixed(2)} × the share`);
    // High above the map, out of every range: everything is let go.
    await frames({ tx: 0, tz: 0, distance: 30_000, azimuth: 0, tilt: 80 * DEG }, 412 / 915, 40);
    const end = view.stats();
    expect(end.nearHeld + end.farHeld, `${q}: cells held far away`).toBe(0);
    expect(end.nearVertices + end.farVertices).toBe(0);
    view.dispose();
  }
}, 900_000);

test('flying across Garmisch, a chunk is downloaded at most twice and a cell level taken at most twice (at low quality, and at medium), and the data held stays within its cap', async () => {
  for (const q of ['low', 'medium'] as const) {
    for (const distance of [900, 1500]) {
      // The default loader (decoding on the page, keeping raw bytes within RAW_CACHE), counting downloads.
      const fetched = new Map<string, number>();
      let downloaded = 0;
      const download = (key: string) => {
        fetched.set(key, (fetched.get(key) ?? 0) + 1);
        const b = readFileSync(new URL(`../../public/data/buildings/${key}.bin`, import.meta.url));
        downloaded += b.length;
        return Promise.resolve({ bytes: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer, path: `buildings/${key}.bin` });
      };
      const noWorker = () => { throw new Error('no worker here'); };

      let view: BuildingView | null = null;
      view = new BuildingView(meta, q, false, { loadIndex: async () => index,
        loadChunk: chunkLoader(noWorker, download, () => RAW_CACHE[q], (key) => view!.neededIn(key)) });
      await settleTicks();
      // From 3 km west of Garmisch to Partenkirchen, 3 km east, facing east: 50 m a frame (1.5 km/s, a fast pan), then settled.
      const g = hf.proj.toWorld(47.4925, 11.0955);
      for (let x = -3000; x <= 3000; x += 50) {
        const { view: cam, shadow } = cameras({ tx: g.x + x, tz: g.z, distance, azimuth: 90 * DEG, tilt: 25 * DEG });
        await settleTicks();
        view.update(cam, shadow, 0, DT, distance);
      }
      const end = cameras({ tx: g.x + 3000, tz: g.z, distance, azimuth: 90 * DEG, tilt: 25 * DEG });
      await settle(view, end.view, end.shadow);
      const s = view.stats();
      const most = Math.max(...fetched.values());
      const downloads = [...fetched.values()].reduce((x, y) => x + y, 0);
      console.log(`${q}, ${distance} m: ${s.fetches} asks; ${downloads} downloads of ${fetched.size} chunks (at most ${most} of one, ${(downloaded / 1e6).toFixed(0)} MB), `
        + `${s.levelsTaken} cell levels taken, ${s.retaken} of them again (at most ${s.mostTaken} times one); `
        + `data held at most ${(s.worstDataBytes / 1e6).toFixed(1)} MB`);
      // A level is taken again only where the ranges shrank and grew back on the way (its slot released between), or
      // where the mesh, full while the ranges eased, released one kept ahead of the range.
      expect(most, `${q}, ${distance} m: downloads of one chunk`).toBeLessThanOrEqual(2);
      expect(s.mostTaken, `${q}, ${distance} m: times one cell level was taken`).toBeLessThanOrEqual(2);
      expect(s.retaken, `${q}, ${distance} m: cell levels taken again`).toBeLessThanOrEqual(0.1 * s.levelsTaken);
      expect(s.worstDataBytes).toBeLessThanOrEqual(DATA_CAP[q] + 2 * MAX_LEVEL_BYTES);
      view.dispose();
    }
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
        // Along a wall, within it; a roof face raised or not.
        if (((l.info[v * 4 + 1] >> 12) & 1) === 0) expect(l.info[v * 4 + 2]).toBeLessThanOrEqual(l.info[v * 4 + 3]);
        else expect(l.info[v * 4 + 2]).toBeLessThanOrEqual(1);
        checked++;
      }
    }
  }
  expect(checked).toBeGreaterThan(200_000);
  expect(base.size).toBeGreaterThan(2500);
  // 8_8 holds bridges over the Loisach and the Partnach (flags bit 2).
  expect(bridges).toBeGreaterThan(0);
}, 60_000);

/** Frames of DT with the camera held, until the loop sleeps; then the buildings drawn part-way, by the view's own count and by its states. */
async function settledFades(view: BuildingView, cam: PerspectiveCamera, shadow: OrthographicCamera) {
  const { f, frames } = await settle(view, cam, shadow);
  const st = view.buildingStates();
  let partway = 0;
  for (let i = 0; i < st.near.length; i++) {
    if (st.near[i] !== st.toNear[i] || st.far[i] !== st.toFar[i]) partway++;
  }
  return { f, frames, fading: view.stats().fading, partway, castFading: view.stats().castFading };
}

test('settled at Garmisch from 1500 m and at the hand-over views, no building is drawn part-way between levels, and the loop sleeps', async () => {
  const views: [string, CameraState][] = [
    ['Garmisch 1500 m', { tx: 800, tz: -2100, distance: 1500, azimuth: 200 * DEG, tilt: 35 * DEG }],
    ['hand-over a', { tx: 800, tz: -2100, distance: 1100, azimuth: 20 * DEG, tilt: 22 * DEG }],
    ['hand-over b', { tx: 800, tz: -2140, distance: 1100, azimuth: 20 * DEG, tilt: 22 * DEG }],
  ];
  const view = await makeView('medium');
  for (const [name, s] of views) {
    // Flown there in 40 frames (not a jump: the ranges move and buildings change level on the way), then held.
    const from = view.stats();
    const start = { ...s, tx: s.tx - 300, tz: s.tz + 200 };
    for (let k = 0; k <= 40; k++) {
      const t = k / 40;
      const c = cameras({ ...s, tx: start.tx + (s.tx - start.tx) * t, tz: start.tz + (s.tz - start.tz) * t });
      await settleTicks();
      view.update(c.view, c.shadow, 0, DT, s.distance);
    }
    const c = cameras(s);
    const r = await settledFades(view, c.view, c.shadow);
    console.log(`${name}: asleep after ${r.frames} frames; buildings part-way ${r.fading} (drawn) / ${r.partway} (all), far shadows part-way ${r.castFading}; ranges ${from.near.toFixed(0)} → ${view.stats().near.toFixed(0)} m`);
    expect(r.f.pending || r.f.changing, name).toBe(false);
    expect(r.fading, `${name}: drawn buildings part-way`).toBe(0);
    expect(r.partway, `${name}: buildings part-way`).toBe(0);
    expect(r.castFading, `${name}: far shadows part-way`).toBe(0);
    // Asleep, the next frame changes nothing.
    expect(view.update(c.view, c.shadow, 0, 0)).toEqual(r.f);
  }
}, 120_000);

test('a camera hovering at the hand-over does not switch buildings to and fro', async () => {
  const view = await makeView('medium');
  const s: CameraState = { tx: 800, tz: -2100, distance: 1100, azimuth: 20 * DEG, tilt: 22 * DEG };
  const c = cameras(s);
  await settle(view, c.view, c.shadow);
  const st = view.buildingStates();
  const to = Uint8Array.from(st.toNear);
  const flips = new Uint16Array(to.length);
  // Hovering: 3 m to and fro, in and out, for 6 s.
  for (let k = 1; k <= 180; k++) {
    const w = 3 * Math.sin(k * 0.7);
    const h = cameras({ ...s, tx: s.tx + w, distance: s.distance + w });
    await settleTicks();
    view.update(h.view, h.shadow, 0, DT, s.distance + w);
    for (let i = 0; i < to.length; i++) {
      if (st.toNear[i] !== to[i]) {
        flips[i]++;
        to[i] = st.toNear[i];
      }
    }
  }
  const flipped = flips.filter((n) => n > 0).length;
  const twice = flips.filter((n) => n > 1).length;
  console.log(`hovering: ${flipped} buildings changed level, ${twice} more than once`);
  expect(twice, 'buildings switched to and fro').toBe(0);
}, 60_000);

test('turning towards the town, each building changes level over FADE_S, and the ranges follow the fit, a new fit retargeting the move', async () => {
  const view = await makeView('medium');
  // Over Partenkirchen from 400 m, facing north-east (the fit allows the quality's full ranges, 2000 / 6000 m), turned
  // towards the town (north: 444 / 3394 m) at 45° a second, and back.
  const p = hf.proj.toWorld(47.4975, 11.1075);
  const start: CameraState = { tx: p.x, tz: p.z, distance: 400, azimuth: 45 * DEG, tilt: 15 * DEG };
  const a = cameras(start);
  await settle(view, a.view, a.shadow);
  const st = view.buildingStates();
  const prevNear = Float32Array.from(st.near);
  const prevFar = Float32Array.from(st.far);
  let worstStep = 0;
  let changed = 0;
  let moving = 0;
  let retargets = 0;
  let worstMove = 0;
  let lastRetarget = -1;
  let restedAt = -1;
  let prev = view.stats();
  const turnFrames = Math.round(1 / DT);
  const heading = (k: number) => (k <= turnFrames ? 45 - 45 * (k / turnFrames) : k <= 2 * turnFrames + 60 && k > turnFrames + 60
    ? 45 * ((k - turnFrames - 60) / turnFrames) : k <= turnFrames + 60 ? 0 : 45);
  for (let k = 1; k <= 2 * turnFrames + 240; k++) {
    const c = cameras({ ...start, azimuth: heading(k) * DEG });
    await settleTicks();
    const f = view.update(c.view, c.shadow, 0, DT, start.distance);
    const s = view.stats();
    // A building's fades step by the frame's time: nothing switches in one frame.
    for (let i = 0; i < st.near.length; i++) {
      const step = Math.max(Math.abs(st.near[i] - prevNear[i]), Math.abs(st.far[i] - prevFar[i]));
      if (step > 0) changed++;
      worstStep = Math.max(worstStep, step);
      prevNear[i] = st.near[i];
      prevFar[i] = st.far[i];
    }
    // The ranges drawn move linearly, at most what the move under way allows per frame; a new fit starts a new move from
    // where they stand.
    worstMove = Math.max(worstMove, Math.abs(s.nowNear - prev.nowNear) - Math.abs(prev.near - prev.fromNear) * DT / EASE_S);
    if (s.near !== prev.near || s.far !== prev.far) {
      retargets++;
      lastRetarget = k;
      expect(s.fromNear).toBe(s.nowNear);
      expect(s.ease).toBe(0);
    }
    if (s.ease < 1) moving++;
    if (restedAt < 0 && k > lastRetarget && s.ease === 1 && lastRetarget > 0 && k > 2 * turnFrames + 60) restedAt = k;
    prev = s;
    if (k > 2 * turnFrames + 60 && !f.pending && !f.changing) break;
  }
  console.log(`turning: ${changed} building-frames changed, the largest step ${worstStep.toFixed(4)} (DT / FADE_S = ${(DT / FADE_S).toFixed(4)}); `
    + `${retargets} retargets, ${moving} frames moving; the last move ended ${restedAt - lastRetarget} frames after the last retarget`);
  expect(changed, 'buildings changed level').toBeGreaterThan(0);
  expect(worstStep, 'a building\'s largest change in one frame').toBeLessThanOrEqual(DT / FADE_S + 1e-6);
  expect(worstMove, 'the ranges moved faster than their move').toBeLessThanOrEqual(1e-6);
  expect(retargets, 'the ranges moved').toBeGreaterThan(0);
  // Once the fit stops changing, the ranges reach it within EASE_S.
  expect(restedAt - lastRetarget).toBeLessThanOrEqual(Math.ceil(EASE_S / DT) + 1);
  // Settled, the ranges are the fit: those a still view settles at, there; no building part-way.
  const end = cameras(start);
  const { f } = await settle(view, end.view, end.shadow);
  expect(f.pending || f.changing).toBe(false);
  const still = await makeView('medium', true);
  await settle(still, end.view, end.shadow, 100);
  const s = view.stats();
  const t = still.stats();
  expect(s.near).toBeCloseTo(t.near, 3);
  expect(s.far).toBeCloseTo(t.far, 3);
  expect(s.ease).toBe(1);
  expect(s.fading).toBe(0);
  expect(f.triangles).toBeLessThanOrEqual(BUILDING_SHARE * QUALITY.medium.budget.triangles);
  expect(s.dropped, 'cell levels that found their mesh full').toBe(0);
}, 300_000);

test('a building worker that fails: its chunks fail once and are decoded on the page from then on', async () => {
  class FailingWorker {
    onmessage: unknown = null;
    onmessageerror: unknown = null;
    onerror: ((e: { message: string; preventDefault(): void }) => void) | null = null;
    terminate = vi.fn();
    postMessage(): void {
      setTimeout(() => this.onerror?.({ message: 'module script failed', preventDefault: () => {} }), 0);
    }
  }
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const w = new FailingWorker();
  const bytes = (key: string) => {
    const b = readFileSync(new URL(`../../public/data/buildings/${key}.bin`, import.meta.url));
    return Promise.resolve({ bytes: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer, path: `buildings/${key}.bin` });
  };
  const load = chunkLoader(() => w as unknown as Worker, bytes);
  const c = index.chunks.find((e) => e.key === '8_8')!;
  const place = { tx: c.tx, tz: c.tz, x0: -hf.proj.sizeX / 2 + c.tx * 1280, z0: -hf.proj.sizeZ / 2 + c.tz * 1280 };
  await expect(load(c.key, place)).rejects.toThrow(/building worker failed/);
  expect(w.terminate).toHaveBeenCalled();
  const packed = await load(c.key, place);
  expect(packed.cells.length).toBeGreaterThan(0);
  expect(warn).toHaveBeenCalledTimes(1);
  // In the view: the failed chunk is fetched again and drawn; the view settles (the loop sleeps, still mode draws).
  const w2 = new FailingWorker();
  const view = new BuildingView(meta, 'medium', true, { loadIndex: async () => index, loadChunk: chunkLoader(() => w2 as unknown as Worker, bytes) });
  await settleTicks();
  const { view: cam, shadow } = cameras(garmisch(1500, 200, 35));
  const { f } = await settle(view, cam, shadow, 200);
  expect(f.pending).toBe(false);
  expect(view.stats().failed).toBe(0);
  expect(view.stats().nearDrawn + view.stats().farDrawn).toBeGreaterThan(0);
  warn.mockRestore();
});

test('the worker keeps the raw bytes the page says to keep: a chunk asked for again is not downloaded again', async () => {
  // A worker that runs the worker's own decode() on its own cache, answering after a tick.
  class KeepingWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onmessageerror: unknown = null;
    onerror: unknown = null;
    cache = new Map<string, ArrayBuffer>();
    terminate(): void {}
    postMessage(req: DecodeRequest): void {
      setTimeout(() => {
        try {
          this.onmessage?.({ data: { id: req.id, packed: decode(this.cache, req) } });
        } catch (e) {
          this.onmessage?.({ data: { id: req.id, error: (e as Error).message } });
        }
      }, 0);
    }
  }
  const w = new KeepingWorker();
  const downloads: string[] = [];
  const bytes = (key: string) => {
    downloads.push(key);
    const b = readFileSync(new URL(`../../public/data/buildings/${key}.bin`, import.meta.url));
    return Promise.resolve({ bytes: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer, path: `buildings/${key}.bin` });
  };
  // Room for 8_8 (4.5 MB) and 9_8 (2.8 MB), not for 10_8 (3.3 MB) on top; 10_8 is needed last.
  const load = chunkLoader(() => w as unknown as Worker, bytes, () => 8_000_000, (key) => (key === '9_8' ? 1 : 0));
  const placeOf = (key: string) => {
    const c = index.chunks.find((e) => e.key === key)!;
    return { tx: c.tx, tz: c.tz, x0: -hf.proj.sizeX / 2 + c.tx * 1280, z0: -hf.proj.sizeZ / 2 + c.tz * 1280 };
  };
  const first = await load('8_8', placeOf('8_8'), { levels: [{ cell: 5, level: 'near' }], maxBytes: 0 });
  expect(first.cells.filter((c) => c.near || c.far).map((c) => c.cell), 'only the level asked for is packed').toEqual([5]);
  expect(first.cells.length, 'every cell is listed with its sizes').toBeGreaterThan(1);
  const again = await load('8_8', placeOf('8_8'), { levels: [{ cell: 6, level: 'near' }], maxBytes: 0 });
  expect(again.cells.find((c) => c.cell === 6)?.near).toBeTruthy();
  await load('9_8', placeOf('9_8'), { levels: [], maxBytes: 0 });
  expect(downloads).toEqual(['8_8', '9_8']);
  expect([...w.cache.keys()].sort()).toEqual(['8_8', '9_8']);
  // 10_8 does not fit with both: 9_8, needed last, goes (8_8, asked for less recently, stays).
  await load('10_8', placeOf('10_8'), { levels: [], maxBytes: 0 });
  expect([...w.cache.keys()].sort()).toEqual(['10_8', '8_8']);
  await load('8_8', placeOf('8_8'), null);
  await load('9_8', placeOf('9_8'), null);
  expect(downloads).toEqual(['8_8', '9_8', '10_8', '9_8']);
});

test('every cell level packs within MAX_LEVEL_BYTES, as its size says; huts are timber, stations and flat-roofed buildings plaster; raised roof faces and eaves are marked', async () => {
  const placeOf = (c: BuildingIndex['chunks'][number]) => ({ tx: c.tx, tz: c.tz, x0: -hf.proj.sizeX / 2 + c.tx * 1280, z0: -hf.proj.sizeZ / 2 + c.tz * 1280 });
  let largest = 0;
  for (const c of index.chunks) {
    const p = await loadChunk(c.key, placeOf(c));
    for (const cell of p.cells) {
      for (const [l, size] of [[cell.near, cell.nearSize], [cell.far, cell.farSize]] as const) {
        expect(!l, 'a level is packed where it has a size').toBe(!size);
        if (!l || !size) continue;
        const bytes = l.position.byteLength + l.normal.byteLength + l.info.byteLength + l.ref.byteLength + l.eave.byteLength + l.index.byteLength;
        expect(bytes).toBe(packedLodBytes(size.vertices, size.triangles));
        largest = Math.max(largest, bytes);
      }
    }
  }
  console.log(`largest cell level: ${(largest / 1e6).toFixed(2)} MB`);
  expect(largest).toBeLessThanOrEqual(MAX_LEVEL_BYTES);
  // Kinds by building, at the reference point: [chunk, x, z, kind is timber].
  const kindAt = async (key: string, x: number, z: number) => {
    const c = index.chunks.find((e) => e.key === key)!;
    const p = await loadChunk(key, placeOf(c));
    let best = { d: Infinity, kind: -1 };
    for (const cell of p.cells) {
      const l = cell.near!;
      if (!l) continue;
      for (let v = 0; v < l.position.length / 3; v++) {
        const d = Math.hypot(l.position[v * 3] + l.ref[v * 2] / 32 - x, l.position[v * 3 + 2] + l.ref[v * 2 + 1] / 32 - z);
        if (d < best.d) best = { d, kind: l.info[v * 4 + 1] >> 13 };
      }
    }
    expect(best.d).toBeLessThan(1);
    return best.kind;
  };
  // The Zugspitze summit station (highlighted, 58 × 62 m), the Hausberg valley station (27 × 35 m) and two of its
  // flat-roofed annexes, the Schneefernerhaus top station: plaster. The hut by the Hausberg station (11 × 14 m): timber.
  // One plaster colour (the first) for the whole of each complex.
  expect(await kindAt('2_14', -6477, 5915)).toBe(0);
  expect(await kindAt('9_9', 1566, -1032)).toBe(0);
  expect(await kindAt('9_9', 1557, -1030)).toBe(0);
  expect(await kindAt('9_9', 1571, -1047)).toBe(0);
  expect(await kindAt('2_15', -6936, 6440)).toBe(0);
  expect(await kindAt('9_9', 1587, -1053)).toBe(KIND_WOOD);
  expect(11 * 14).toBeLessThanOrEqual(HUT_MAX_M2);
  // The Partenkirchen church (chunk 10_8): its tower's roof faces are raised, its nave's are not; every wall's top
  // vertices lie on the roof line (eave 0) and its lowest below it.
  const c = index.chunks.find((e) => e.key === '10_8')!;
  const p = await loadChunk(c.key, placeOf(c));
  let raisedSteep = 0;
  let raisedSnowy = 0;
  let lowSteep = 0;
  for (const cell of p.cells) {
    const l = cell.near;
    if (!l) continue;
    for (let v = 0; v < l.position.length / 3; v++) {
      const x = l.position[v * 3] + l.ref[v * 2] / 32;
      const z = l.position[v * 3 + 2] + l.ref[v * 2 + 1] / 32;
      if (Math.hypot(x - 2812, z + 2403) > 1) continue;
      const roof = ((l.info[v * 4 + 1] >> 12) & 1) === 1;
      const ny = l.normal[v * 4 + 1] / 127;
      if (roof && l.info[v * 4 + 2] === 1 && ny < 0.6) raisedSteep++;
      if (roof && l.info[v * 4 + 2] === 1 && ny >= 0.6) raisedSnowy++;
      // Steep faces not raised: only on the nave, none on the tower (its crown of gables starts 26 m above the eaves).
      if (roof && l.info[v * 4 + 2] === 0 && ny < 0.6 && l.position[v * 3 + 1] > 745) lowSteep++;
    }
  }
  console.log(`Partenkirchen church: raised roof vertices steep ${raisedSteep}, shallow ${raisedSnowy}; steep on the tower, not raised ${lowSteep}`);
  expect(raisedSteep).toBeGreaterThan(0);
  expect(lowSteep).toBe(0);
});

/**
 * The cable ends in a view whose cable is drawn there (the cable's fade, liftMaterial.ts, has not reached 0 at the end's
 * distance from the eye: CABLE) and whose station has a building of the map (BuildingIndex.matches): how many, and those
 * whose building is not drawn.
 */
function cableEndsWithout(view: BuildingView, cam: PerspectiveCamera): { seen: number; bare: string[] } {
  const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
  const eye = cam.getWorldPosition(new Vector3());
  let seen = 0;
  const bare: string[] = [];
  for (const l of features.lifts) {
    if (l.type === 'magic_carpet' || l.type === 'funicular' || l.supports.length < 2) continue;
    for (const [k, s] of [[0, l.supports[0]], [1, l.supports[l.supports.length - 1]]] as const) {
      const m = index.matches[l.stationIds[k]];
      const end = new Vector3(s.x, s.topY, s.z);
      const d = end.distanceTo(eye);
      if (!m || d >= CABLE[l.type].fade[1] || !frustum.containsPoint(end)) continue;
      seen++;
      if (!view.isDrawn(m.chunk, m.index)) bare.push(`${l.name} (${l.type}) ${k === 0 ? 'bottom' : 'top'} station, ${Math.round(d)} m away`);
    }
  }
  return { seen, bare };
}

test('no cable is drawn to a station whose building is not: at every quality, the presets and each kind of lift from near to its cables\' end', async () => {
  const lift = (name: string, type: Lift['type']) => features.lifts.find((l) => l.name === name && l.type === type)!;
  // A gondola and a cable car from the town (where the buildings' ranges shrink most), a chair lift on the Zugspitzplatt.
  const lifts = [lift('Hausbergbahn', 'gondola'), lift('Alpspitzbahn', 'cable_car'), lift('Sonnenkar', 'chair_lift')];
  for (const q of ['low', 'medium', 'high'] as const) {
    const view = await makeView(q, true);
    const share = BUILDING_SHARE * QUALITY[q].budget.triangles;
    let checked = 0;
    const check = async (what: string, s: CameraState, aspect: number) => {
      const { view: cam, shadow } = cameras(clampState(s, hf), aspect);
      const { f } = await settle(view, cam, shadow, 100);
      expect(f.pending, `${q} ${what}: settled`).toBe(false);
      expect(f.triangles, `${q} ${what}: within the share`).toBeLessThanOrEqual(share);
      const { seen, bare } = cableEndsWithout(view, cam);
      expect.soft(bare, `${q} ${what}: cables drawn to stations whose building is not (${seen} ends in view and range)`).toEqual([]);
      checked += seen;
      return seen;
    };
    for (const aspect of [412 / 915, 915 / 412]) await check(`zugspitze preset ${aspect < 1 ? 'upright' : 'on its side'}`, presetState('zugspitze', hf), aspect);
    for (const l of lifts) {
      const far = CABLE[l.type].fade[1];
      const bottom = l.supports[0];
      // From close by to just short of where its cables fade out, looking at its bottom station from three sides.
      for (const part of [0.15, 0.35, 0.5, 0.6, 0.7, 0.8, 0.9, 0.97]) {
        for (const azimuth of [30, 150, 270]) {
          const seen = await check(`${l.name} from ${Math.round(part * far)} m, azimuth ${azimuth}°`,
            { tx: bottom.x, tz: bottom.z, distance: part * far, azimuth: azimuth * DEG, tilt: 30 * DEG }, 412 / 915);
          expect(seen, `${q} ${l.name} from ${Math.round(part * far)} m: its bottom station in view`).toBeGreaterThan(0);
        }
      }
    }
    console.log(`${q}: ${checked} cable ends with a building checked`);
    expect(view.stats().dropped, `${q}: cell levels that found their mesh full`).toBe(0);
    view.dispose();
  }
}, 900_000);

test('the first picture does not wait for chunks fetched only for a lift\'s end out of the view; they come after it, and a cable waits for its end\'s building', async () => {
  const corner = { x: -(meta.W * meta.mPerPx) / 2, z: -(meta.H * meta.mPerPx) / 2 };
  const boxOf = new Map(index.chunks.map((c) => [c.key, chunkBox(c, corner)]));
  for (const [name, s, aspect] of [['classic upright', presetState('classic', hf), 412 / 915], ['classic on its side', presetState('classic', hf, 915 / 412), 915 / 412],
    ['zugspitze upright', presetState('zugspitze', hf), 412 / 915]] as const) {
    // The same view with and without the lifts' ends, live (not still): the chunks fetched until the first frame that
    // holds nothing up.
    const first = async (ends: boolean) => {
      const asked: string[] = [];
      const v = new BuildingView(meta, 'medium', false, { loadIndex: async () => index, liftEnds: ends ? cableEnds(features) : [],
        loadChunk: (key, place, want) => { asked.push(key); return loadChunk(key, place, want); } });
      await settleTicks();
      const { view: cam, shadow } = cameras(clampState(s, hf), aspect);
      // What was asked for in the frames before the first that holds nothing up (that one may start further fetches).
      let before = 0;
      let f = v.update(cam, shadow, 0, DT);
      for (let k = 0; k < 300 && f.pending; k++) {
        await settleTicks();
        before = asked.length;
        f = v.update(cam, shadow, 0, DT);
      }
      expect(f.pending, `${name}: the first picture`).toBe(false);
      return { v, cam, shadow, asked: new Set(asked.slice(0, before)), all: asked };
    };
    const without = await first(false);
    const withEnds = await first(true);
    const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(withEnds.cam.projectionMatrix, withEnds.cam.matrixWorldInverse));
    // In the view as the buildings judge a chunk not yet in: its box's bounding sphere.
    const inView = (key: string) => {
      const b = boxOf.get(key)!;
      return frustum.intersectsSphere(new Box3(new Vector3(b.minX, b.minY, b.minZ), new Vector3(b.maxX, b.maxY, b.maxZ)).getBoundingSphere(new Sphere()));
    };
    // Before the first picture: only what the view without the ends fetches, and lift-end chunks in view.
    const extra = [...withEnds.asked].filter((k) => !without.asked.has(k));
    expect(extra.filter((k) => !inView(k)), `${name}: lift-end chunks out of view fetched before the first picture`).toEqual([]);
    // After it, the lift-end chunks out of view come too (the buildings' share is the same either way).
    const v = withEnds.v;
    for (let k = 0; k < 300; k++) {
      await settleTicks();
      const f = v.update(withEnds.cam, withEnds.shadow, 0, DT);
      if (!f.pending && !f.changing && k > 5) break;
    }
    for (const e of cableEnds(features)) {
      const m = index.matches[e.station];
      if (!m) continue;
      // Every end's building is in where it is due, or out of the view: no cable would wait for it now.
      expect(v.liftEndReady(e.station), `${name}: ${e.station} ready once settled`).toBe(true);
    }
    const later = new Set(withEnds.all.filter((k) => !withEnds.asked.has(k) && !without.asked.has(k)));
    expect(later.size, `${name}: lift-end chunks fetched after the first picture`).toBeGreaterThan(0);
    console.log(`${name}: ${extra.length} lift-end chunks fetched before the first picture, all in view; ${later.size} after it`);
    v.dispose();
    without.v.dispose();
  }
  // A cable waits: a lift's end in view whose chunk is not in yet is not ready, and is once it is in and faded in.
  const v = new BuildingView(meta, 'medium', false, { loadIndex: async () => index, loadChunk, liftEnds: cableEnds(features) });
  await settleTicks();
  const top = features.lifts.find((l) => l.name === 'Seilbahn Zugspitze')!.stationIds[1];
  const { view: cam, shadow } = cameras(clampState(presetState('zugspitze', hf), hf), 412 / 915);
  v.update(cam, shadow, 0, DT);
  expect(v.liftEndReady(top), 'the summit station before its chunk is in').toBe(false);
  let frames = 0;
  while (!v.liftEndReady(top) && frames < 300) {
    await settleTicks();
    v.update(cam, shadow, 0, DT);
    frames++;
  }
  const m = index.matches[top];
  expect(v.isDrawn(m.chunk, m.index), 'ready: its building is drawn').toBe(true);
  expect(v.buildingStates().far[index.chunks.slice(0, index.chunks.findIndex((c) => c.key === m.chunk)).reduce((n, c) => n + c.buildings, 0) + m.index],
    'ready: wholly faded in').toBe(1);
  v.dispose();
}, 600_000);

test('buildings stepped only where one could change draw as if every one were stepped every frame; most chunks are not stepped one by one', async () => {
  // Two views, the same frames: one steps every decoded chunk's buildings every frame, the other skips the chunks none of
  // whose buildings could be headed elsewhere (stepBuildings). Over a pan, a turn, a zoom in and out (the ranges
  // easing all the while) and rests, both must hold the same state for every building and draw the same.
  const all = new BuildingView(meta, 'medium', false, { loadIndex: async () => index, loadChunk, liftEnds: cableEnds(features), stepAll: true });
  const some = new BuildingView(meta, 'medium', false, { loadIndex: async () => index, loadChunk, liftEnds: cableEnds(features) });
  await settleTicks();
  let s = garmisch(1500, 200, 30);
  let frames = 0;
  let stepped = 0;
  let decoded = 0;
  const differences: string[] = [];
  const frame = async (dt: number) => {
    const { view: cam, shadow } = cameras(s);
    const fa = all.update(cam, shadow, 0, dt, s.distance);
    const fs = some.update(cam, shadow, 0, dt, s.distance);
    await settleTicks();
    frames++;
    const a = all.buildingStates();
    const b = some.buildingStates();
    for (const k of ['near', 'far', 'toNear', 'toFar'] as const) {
      for (let id = 0; id < a[k].length; id++) {
        if (a[k][id] !== b[k][id] && differences.length < 5) differences.push(`frame ${frames}: building ${id} ${k} ${a[k][id]} / ${b[k][id]}`);
      }
    }
    if (JSON.stringify(fa) !== JSON.stringify(fs) && differences.length < 5) differences.push(`frame ${frames}: ${JSON.stringify(fa)} / ${JSON.stringify(fs)}`);
    const st = some.stats();
    stepped += st.chunksStepped;
    decoded += st.chunksDecoded;
    return fa;
  };
  // Loading, until both are in (they load alike: the same fetches as they ask for the same).
  for (let k = 0; k < 600; k++) {
    const f = await frame(DT);
    if (!f.pending && !f.changing && k > 30) break;
  }
  stepped = 0;
  decoded = 0;
  const move = async (n: number, next: (c: CameraState) => CameraState) => {
    for (let k = 0; k < n; k++) {
      s = clampState(next(s), hf);
      await frame(DT);
    }
  };
  await move(120, (c) => ({ ...c, tx: c.tx + 4, tz: c.tz - 2 }));
  await move(60, (c) => c);
  await move(90, (c) => ({ ...c, azimuth: c.azimuth + 0.01 }));
  await move(60, (c) => ({ ...c, distance: c.distance * 0.985 }));
  await move(60, (c) => c);
  await move(90, (c) => ({ ...c, distance: c.distance * 1.015, tx: c.tx - 3 }));
  await move(60, (c) => c);
  expect(differences).toEqual([]);
  // What the skip saves: most chunks' buildings are not stepped one by one in most frames.
  if (process.env.STEP_REPORT) console.log(`chunks stepped one by one: ${stepped} of ${decoded}`);
  expect(stepped / decoded, `chunks stepped one by one: ${stepped} of ${decoded}`).toBeLessThan(0.5);
}, 600_000);

/**
 * The most the buildings' meshes may send to the graphics chip in one frame, bytes: the cell levels a frame uploads
 * (UPLOAD_VERTICES_PER_FRAME, 120 000 vertices of 29 bytes and 1.9 indices of 4 bytes: 4.4 MB) and the level that
 * crosses it (at most MAX_LEVEL_BYTES): 5.15 MB. A mesh's compaction moves its slots within the same budget.
 */
const TOWN_UPLOAD_BYTES = 120_000 * (29 + 1.9 * 4) + MAX_LEVEL_BYTES;

/**
 * Slots whose data is not their own (a compaction that moved them wrong): every drawn slot's vertices lie in its
 * cell level's bounds, its indices point into its own vertices, and no two slots overlap.
 */
function slotsIntact(view: BuildingView): string[] {
  type Info = { vertexStart: number; vertexCount: number; reservedVertexCount: number; indexStart: number; indexCount: number;
    reservedIndexCount: number; active: boolean };
  const out: string[] = [];
  const pools = (view as unknown as { pools: { near: { mesh: BatchedMesh }; far: { mesh: BatchedMesh } } | null }).pools;
  if (!pools) return out;
  for (const [name, pool] of Object.entries(pools)) {
    const mesh = pool.mesh;
    const infos = (mesh as unknown as { _geometryInfo: Info[] })._geometryInfo.filter((g) => g.active);
    const idx = mesh.geometry.getIndex()!.array;
    const byV = [...infos].sort((a, b) => a.vertexStart - b.vertexStart);
    for (let k = 1; k < byV.length; k++) {
      if (byV[k].vertexStart < byV[k - 1].vertexStart + byV[k - 1].reservedVertexCount) out.push(`${name}: slots overlap at ${byV[k].vertexStart}`);
    }
    for (const g of infos) {
      for (let j = g.indexStart; j < g.indexStart + g.indexCount; j++) {
        if (idx[j] < g.vertexStart || idx[j] >= g.vertexStart + g.vertexCount) { out.push(`${name}: index ${j} points at ${idx[j]}, outside its slot`); break; }
      }
    }
  }
  const chunks = (view as unknown as { chunks: { cells: { near: { slot: { geometryId: number } | null; sphere: Sphere | null }; far: { slot: { geometryId: number } | null; sphere: Sphere | null } }[] | null }[] }).chunks;
  for (const c of chunks) {
    for (const cell of c.cells ?? []) {
      for (const [name, l] of [['near', cell.near], ['far', cell.far]] as const) {
        if (!l.slot || !l.sphere) continue;
        const mesh = pools[name].mesh;
        const g = (mesh as unknown as { _geometryInfo: Info[] })._geometryInfo[l.slot.geometryId];
        const pos = mesh.geometry.getAttribute('position');
        const v = new Vector3();
        for (let j = g.vertexStart; j < g.vertexStart + g.vertexCount; j++) {
          if (l.sphere.distanceToPoint(v.fromBufferAttribute(pos, j)) > 1) { out.push(`${name}: a vertex of a slot lies outside its cell level`); break; }
        }
      }
    }
  }
  return out;
}

/** Bytes the meshes' buffers would send at the next draw (their update ranges), cleared as three's upload clears them. */
function meshUploads(view: BuildingView): number {
  let bytes = 0;
  for (const m of view.meshesMade) {
    const g = m.geometry;
    for (const a of [...Object.values(g.attributes), ...(g.index ? [g.index] : [])] as BufferAttribute[]) {
      const per = (a.array as ArrayLike<number> & { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT;
      for (const r of a.updateRanges) bytes += r.count * per;
      a.clearUpdateRanges();
    }
  }
  return bytes;
}

/**
 * The most frames in a row a cell level within its upload reach may wait for room in its mesh: a compaction moves up to
 * half a frame's 120 000 vertices a frame, short of that by less than a slot, so the largest mesh here (520 000) is
 * closed up in 9 to 13 frames, and the level is uploaded in the next.
 */
const ROOM_WAIT_FRAMES = 15;

/**
 * Cell levels of the view, within their upload reach (150 m ahead of the near range, 300 m of the far: buildingView.ts
 * NEAR_AHEAD_M, FAR_AHEAD_M), that wait for room in their mesh: it was full (stats().dropped), or is being compacted.
 */
function waitingLevels(view: BuildingView): string[] {
  type Level = { slot: unknown; data: unknown; weight: number; waitFor: number };
  const v = view as unknown as { chunks: { entry: { key: string }; cells: { cell: number; dMin: number; keep: number; near: Level; far: Level }[] | null }[];
    lastRanges: { N: number; F: number } };
  const out: string[] = [];
  for (const c of v.chunks) {
    for (const cell of c.cells ?? []) {
      for (const [name, l, reach] of [['near', cell.near, v.lastRanges.N + 150], ['far', cell.far, Math.max(v.lastRanges.F, cell.keep) + 300]] as const) {
        if (!l.slot && l.data && l.weight > 0 && l.waitFor >= 0 && cell.dMin < reach) out.push(`${c.entry.key}/${cell.cell}/${name}`);
      }
    }
  }
  return out;
}

test('over the towns no frame sends more of the buildings than a frame\'s upload limit: a full mesh is compacted over frames, at low and medium', async () => {
  // The harness's flights over Garmisch and Farchant (.cache/perf/run.mjs): a pan at 1500 m, a zoom in to 600 m, a zoom
  // out to 3000 m turning, in live frames. The meshes fill and are compacted on the way (stats().compactions).
  const panZoom = (p0: [number, number], p1: [number, number], az: number, az2: number): CameraState[] => {
    const at = (p: [number, number], distance: number, a: number, tilt: number) => {
      const w = hf.proj.toWorld(p[0], p[1]);
      return { tx: w.x, tz: w.z, distance, azimuth: a * DEG, tilt: tilt * DEG };
    };
    const a0 = at(p0, 1500, az, 25);
    const a1 = at(p1, 1500, az, 25);
    const a2 = { ...a1, distance: 600 };
    const a3 = { ...a1, distance: 3000, azimuth: az2 * DEG, tilt: 30 * DEG };
    const out: CameraState[] = [];
    const seg = (s0: CameraState, s1: CameraState, n: number) => {
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        const e = t * t * (3 - 2 * t);
        out.push({ tx: s0.tx + (s1.tx - s0.tx) * e, tz: s0.tz + (s1.tz - s0.tz) * e, distance: s0.distance * (s1.distance / s0.distance) ** e,
          azimuth: s0.azimuth + (s1.azimuth - s0.azimuth) * e, tilt: s0.tilt + (s1.tilt - s0.tilt) * e });
      }
    };
    seg(a0, a1, 180);
    seg(a1, a2, 60);
    seg(a2, a3, 120);
    return [a0, ...out];
  };
  const flights = [panZoom([47.4890, 11.0800], [47.4960, 11.1080], 180, 120), panZoom([47.5420, 11.1190], [47.5220, 11.1060], 200, 260)];
  for (const q of ['low', 'medium'] as const) {
    const view = await makeView(q);
    let most = 0;
    const bad: string[] = [];
    // How long each level in reach has been waiting for room, in frames in a row, and the longest any did.
    let waiting = new Map<string, number>();
    let longest = { frames: 0, level: '' };
    let waited = 0;
    for (const states of flights) {
      for (let k = 0; k < states.length + 60; k++) {
        const { view: cam, shadow } = cameras(states[Math.min(k, states.length - 1)]);
        view.update(cam, shadow, 0, 1 / 60);
        most = Math.max(most, meshUploads(view));
        const now = waitingLevels(view);
        waited += now.filter((l) => !waiting.has(l)).length;
        waiting = new Map(now.map((l) => [l, (waiting.get(l) ?? 0) + 1]));
        for (const [level, frames] of waiting) if (frames > longest.frames) longest = { frames, level };
        if (k % 10 === 0) bad.push(...slotsIntact(view).slice(0, 3));
        await settleTicks();
      }
    }
    const st = view.stats();
    if (process.env.STEP_REPORT) console.log(`${q}: most sent in a frame ${(most / 1e6).toFixed(2)} MB, compactions ${st.compactions}, dropped ${st.dropped}, `
      + `${waited} levels waited for room, at most ${longest.frames} frames (${longest.level})`);
    expect(st.compactions, `${q}: the flight fills a mesh`).toBeGreaterThan(0);
    // A level that finds its mesh full or being compacted gets its slot soon after: none is dropped for good.
    expect(waited, `${q}: levels that waited for room`).toBeGreaterThan(0);
    expect(longest.frames, `${q}: frames ${longest.level} waited for room`).toBeLessThanOrEqual(ROOM_WAIT_FRAMES);
    expect(bad.slice(0, 5), `${q}: slots whose vertices or indices are not their own`).toEqual([]);
    expect(most, `${q}: bytes sent in one frame`).toBeLessThanOrEqual(TOWN_UPLOAD_BYTES);
    view.dispose();
  }
}, 900_000);
