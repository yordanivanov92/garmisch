import { readFileSync } from 'node:fs';
import { Box3, Frustum, Matrix4, OrthographicCamera, PerspectiveCamera, Sphere, Vector3 } from 'three';
import { expect, test, vi } from 'vitest';
import { buildingAmounts } from '../../src/buildings/buildingMaterial';
import {
  ARRIVAL_S, BuildingView, buildingCapacity, chunkLoader, DATA_CAP, EASE_S, MAX_LEVEL_BYTES, RAW_CACHE,
} from '../../src/buildings/buildingView';
import { decode, type DecodeRequest } from '../../src/buildings/buildingWorker';
import { HUT_MAX_M2, KIND_WOOD, packBuildingChunk, packedLodBytes, type PackedChunk, type PackWant } from '../../src/buildings/chunkGeometry';
import { BUILDING_SHARE } from '../../src/buildings/lod';
import { placeCamera } from '../../src/app';
import { FOV_DEG, type CameraState } from '../../src/camera/mapCamera';
import type { BuildingIndex } from '../../src/data/formats';
import { parseBuildingChunk } from '../../src/data/load';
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

async function makeView(q: Quality, still = false): Promise<BuildingView> {
  const v = new BuildingView(meta, q, still, { loadIndex: async () => index, loadChunk });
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
  expect([s.fromNear, s.fromFar]).toEqual([s.near, s.far]);
  expect(s.partFaded).toBe(0);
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

/** Every building of the chunks loaded so far: its reference point (at its lowest vertex) and its seed. */
function buildingsOf(chunks: PackedChunk[]): { ref: Vector3; seed: number }[] {
  const seen = new Map<string, { ref: Vector3; seed: number }>();
  for (const c of chunks) {
    for (const cell of c.cells) {
      const l = cell.near ?? cell.far!;
      for (let v = 0; v < l.position.length / 3; v++) {
        const x = l.position[v * 3] + l.ref[v * 2] / 32;
        const z = l.position[v * 3 + 2] + l.ref[v * 2 + 1] / 32;
        const key = `${x.toFixed(1)} ${z.toFixed(1)}`;
        if (!seen.has(key)) seen.set(key, { ref: new Vector3(x, l.position[v * 3 + 1] - l.info[v * 4] / 32, z), seed: l.info[v * 4 + 1] & 0xfff });
      }
    }
  }
  return [...seen.values()];
}

test('turning towards the town, the ranges ease: no frame switches more than a few of the buildings in view, and the settled state is the fit', async () => {
  const loaded: PackedChunk[] = [];
  const view = new BuildingView(meta, 'medium', false, { loadIndex: async () => index, loadChunk: async (k, p, want) => {
    loaded.push(await loadChunk(k, p));   // every building, to look at
    return loadChunk(k, p, want);
  } });
  await settleTicks();
  // Over Partenkirchen from 400 m, facing north-east (the fit allows the quality's full ranges, 2000 / 6000 m), turned
  // towards the town (north: 444 / 3394 m) at 45° a second, and back.
  const p = hf.proj.toWorld(47.4975, 11.1075);
  const start: CameraState = { tx: p.x, tz: p.z, distance: 400, azimuth: 45 * DEG, tilt: 15 * DEG };
  const a = cameras(start);
  await settle(view, a.view, a.shadow);
  const buildings = buildingsOf(loaded);
  const frustum = new Frustum();
  const amounts = (cam: PerspectiveCamera) => {
    const s = view.stats();
    const ranges = { x: s.fromNear, y: s.near, z: s.fromFar, w: s.far };
    frustum.setFromProjectionMatrix(new Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    return buildings.map((b) => (frustum.containsPoint(b.ref) ? buildingAmounts(b.ref.distanceTo(cam.position), b.seed, ranges, s.ease) : null));
  };
  let prev = amounts(a.view);
  let worst = 0;
  let worstEase = 0;
  let easing = 0;
  const turnFrames = Math.round(1 / DT);
  const heading = (k: number) => (k <= turnFrames ? 45 - 45 * (k / turnFrames) : k <= 2 * turnFrames + 60 && k > turnFrames + 60
    ? 45 * ((k - turnFrames - 60) / turnFrames) : k <= turnFrames + 60 ? 0 : 45);
  for (let k = 1; k <= 2 * turnFrames + 180; k++) {
    const az = heading(k);
    const c = cameras({ ...start, azimuth: az * DEG });
    await settleTicks();
    const f = view.update(c.view, c.shadow, 0, DT, start.distance);
    if (view.stats().ease < 1) easing++;
    const now = amounts(c.view);
    let seen = 0;
    let switched = 0;
    for (let i = 0; i < buildings.length; i++) {
      const p = prev[i];
      const n = now[i];
      if (!p || !n || (p.near === 0 && p.far === 0 && n.near === 0 && n.far === 0)) continue;
      seen++;
      if (Math.abs(n.near - p.near) > 0.5 || Math.abs(n.far - p.far) > 0.5) switched++;
    }
    if (seen > 30) {
      worst = Math.max(worst, switched / seen);
      if (view.stats().ease < 1) worstEase = Math.max(worstEase, switched / seen);
    }
    prev = now;
    if (k > 2 * turnFrames + 60 && !f.pending && !f.changing) break;
  }
  console.log(`turning: at most ${(100 * worst).toFixed(2)} % of the buildings in view switched in one frame (${(100 * worstEase).toFixed(2)} % while easing)`);
  expect(worst, 'share of the buildings in view switching level in one frame').toBeLessThan(0.02);
  // The ranges did ease, over EASE_S at a time (with the app's near and far planes, which move every frame).
  expect(easing * DT, 'seconds of easing').toBeGreaterThanOrEqual(EASE_S - DT);
  // Settled, the ranges are the fit: those a still view settles at, there.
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
