import { readFileSync } from 'node:fs';
import { BatchedMesh, Matrix4, Mesh, PerspectiveCamera, Vector3, Vector4, type BufferAttribute } from 'three';
import { describe, expect, test } from 'vitest';
import { placeCamera } from '../../src/app';
import { BuildingView, FADE_S } from '../../src/buildings/buildingView';
import { packBuildingChunk, type PackWant } from '../../src/buildings/chunkGeometry';
import { clampState, FOV_DEG } from '../../src/camera/mapCamera';
import type { BuildingIndex, Lift, MapFeatures } from '../../src/data/formats';
import { parseBuildingChunk } from '../../src/data/load';
import { CABLE_SHOWN_GLSL } from '../../src/lifts/liftMaterial';
import { cableEnds, LiftView, type LiftInput } from '../../src/lifts/liftView';
import { glslFunctions } from './glsl';
import { lift } from './lifts';
import { hf, meta } from './terrain';

// A lift's cables held back while a station's building is not in (LiftViewOptions.endReady): fading in once released,
// its carriers held and faded with them, and the lift not pickable while its cables are not drawn.

/** A gondola up a slope of 0.2 along +z, its middle seen across the line from 300 m. */
const GONDOLA = lift('gondola', [[0, 0, 1000, 8], [0, 250, 1050, 18], [0, 500, 1100, 18], [0, 750, 1150, 8]], 'lift:held');
const ground = (_x: number, z: number) => 1000 + 0.2 * z;
const INDEX: BuildingIndex = { format: 'garmisch-buildings-1', count: 0, chunks: [], matches: {} };
const W = 412;
const H = 915;
const FOV = 32;

function camera(): PerspectiveCamera {
  const c = new PerspectiveCamera(FOV, W / H, 1, 20_000);
  c.position.set(300, 1100, 375);
  c.lookAt(0, 1085, 375);
  c.updateMatrixWorld();
  return c;
}

function input(dt: number, jumped = false, height = H): LiftInput {
  return { timeMs: Date.parse('2026-12-21T09:00:00Z'), clockRuns: false, pxPerRad: height / (2 * Math.tan((FOV * Math.PI) / 360)),
    width: W, height, windows: 0, heightAt: () => NaN, dt, jumped };
}

/** A view of the gondola whose top station's building is in only while `end.ready`; resolved once the lift is placed. */
async function heldView(l = GONDOLA): Promise<{ view: LiftView; end: { ready: boolean } }> {
  const end = { ready: false };
  const features = { lifts: [l], pois: [] } as unknown as MapFeatures;
  const view = new LiftView(features, 'medium', { groundAt: ground, loadIndex: async () => INDEX,
    endReady: (station) => station !== l.stationIds[1] || end.ready });
  for (let k = 0; k < 500 && !view.liftsKnown; k++) await new Promise((r) => setTimeout(r, 5));
  expect(view.liftsKnown).toBe(true);
  expect(view.liftDrawn(l.id)).toBe(true);
  return { view, end };
}

/** The share of its cables drawn, per vertex of the strip mesh in use (aCable.w): the fewest and the most. */
function cableShown(view: LiftView): { min: number; max: number } {
  const mesh = view.object.getObjectByName('lift-cables') as Mesh;
  const cable = mesh.geometry.getAttribute('aCable') as BufferAttribute;
  const index = mesh.geometry.getIndex()!;
  let min = Infinity;
  let max = -Infinity;
  for (let k = 0; k < mesh.geometry.drawRange.count; k++) {
    const w = cable.getW(index.getX(k));
    min = Math.min(min, w);
    max = Math.max(max, w);
  }
  return { min, max };
}

/** The opacities of the lift's static models (pylons, stations) drawn, and how many are drawn. */
function modelAlphas(view: LiftView): number[] {
  const mesh = view.object.getObjectByName('lift-models') as BatchedMesh;
  const out: number[] = [];
  const c = new Vector4();
  for (let i = 0; i < view.stats().models; i++) {
    if (!mesh.getVisibleAt(i)) continue;
    mesh.getColorAt(i, c);
    out.push(c.x);
  }
  return out;
}

/** The opacities of the carriers drawn in the last frame. */
function carrierAlphas(view: LiftView): number[] {
  const pool = view.object.getObjectByName('lift-carriers') as BatchedMesh;
  const out: number[] = [];
  const c = new Vector4();
  for (let i = 0; i < view.stats().carriers; i++) {
    pool.getColorAt(i, c);
    out.push(c.x);
  }
  return out;
}

describe('a lift held back for its station\'s building', () => {
  test('nothing of its cables or carriers is drawn, and it cannot be picked, while held', async () => {
    const { view } = await heldView();
    const frame = view.update(camera(), null, input(1 / 30));
    const st = view.stats();
    expect(st.held).toEqual([GONDOLA.id]);
    expect(cableShown(view)).toEqual({ min: 0, max: 0 });
    // Its carriers in the view are held with it: none drawn.
    expect(st.carriers).toBe(0);
    expect(st.heldCarriers).toBeGreaterThan(0);
    // Its pylons and station models with it.
    expect(st.models).toBeGreaterThan(2);
    expect(st.modelsDrawn).toBe(0);
    expect(view.pickLines().has(GONDOLA.id)).toBe(false);
    // A lift held from the start has nothing to fade: the loop may rest.
    expect(frame.changing).toBe(false);
  });

  test('released, its cables and carriers fade in over FADE_S, as the buildings do; picked from half way', async () => {
    const { view, end } = await heldView();
    const cam = camera();
    view.update(cam, null, input(1 / 30));
    const carriersThere = view.stats().heldCarriers;
    expect(carriersThere).toBeGreaterThan(0);
    end.ready = true;
    const dt = 0.1;
    const seen: number[] = [];
    for (let k = 1; k * dt < FADE_S - 1e-9; k++) {
      const frame = view.update(cam, null, input(dt));
      const share = (k * dt) / FADE_S;
      const st = view.stats();
      expect(st.held).toEqual([]);
      expect(st.fading).toEqual([GONDOLA.id]);
      expect(frame.changing, 'the loop keeps drawing while it fades').toBe(true);
      const shown = cableShown(view);
      expect(shown.min).toBeCloseTo(share, 6);
      expect(shown.max).toBeCloseTo(share, 6);
      seen.push(shown.max);
      // Every carrier in the view drawn, at no more than the cable's share.
      expect(st.carriersInView).toBe(carriersThere);
      expect(st.heldCarriers).toBe(0);
      for (const a of carrierAlphas(view)) expect(a).toBeLessThanOrEqual(share + 1e-6);
      const models = modelAlphas(view);
      expect(models.length).toBeGreaterThan(2);
      for (const a of models) expect(a).toBeLessThanOrEqual(share + 1e-6);
      expect(view.pickLines().has(GONDOLA.id), `picked at ${share}`).toBe(share >= 0.5);
    }
    expect(seen.length).toBeGreaterThanOrEqual(3);
    const frame = view.update(cam, null, input(dt));
    expect(cableShown(view)).toEqual({ min: 1, max: 1 });
    expect(view.stats().fading).toEqual([]);
    expect(frame.changing).toBe(false);
    expect(Math.max(...carrierAlphas(view))).toBeGreaterThan(0.99);
    expect(view.pickLines().has(GONDOLA.id)).toBe(true);
  });

  test('a frame steps the fade at most as far as the buildings\' longest step; in still mode (dt Infinity) at once', async () => {
    const { view, end } = await heldView();
    const cam = camera();
    view.update(cam, null, input(1 / 30));
    end.ready = true;
    // A long frame (a slow device) is no jump: the fade still shows.
    view.update(cam, null, input(2));
    const shown = cableShown(view).max;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(1);
    const still = await heldView();
    still.view.update(cam, null, input(Infinity));
    still.end.ready = true;
    const frame = still.view.update(cam, null, input(Infinity));
    expect(cableShown(still.view)).toEqual({ min: 1, max: 1 });
    expect(frame.changing).toBe(false);
  });

  test('a lift on screen is not held when a station\'s building is to load again: it stays drawn; on a jump it is hidden from that frame', async () => {
    const { view, end } = await heldView();
    const cam = camera();
    end.ready = true;
    view.update(cam, null, input(Infinity));
    expect(cableShown(view).max).toBe(1);
    expect(view.stats().carriersInView).toBeGreaterThan(0);
    // The camera moves on (no jump): the top station's building is on its way again. The lift stays as it is.
    end.ready = false;
    for (let k = 0; k < 5; k++) {
      const frame = view.update(cam, null, input(0.1));
      expect(view.stats().held).toEqual([]);
      expect(cableShown(view)).toEqual({ min: 1, max: 1 });
      expect(view.stats().carriersInView).toBeGreaterThan(0);
      expect(frame.changing).toBe(false);
      expect(view.pickLines().has(GONDOLA.id)).toBe(true);
    }
    // A jump: the whole picture changes, the lift is held from that frame (no fade out ahead of the building).
    const frame = view.update(cam, null, input(0.1, true));
    expect(view.stats().held).toEqual([GONDOLA.id]);
    expect(view.stats().fading).toEqual([]);
    expect(cableShown(view)).toEqual({ min: 0, max: 0 });
    expect(view.stats().carriers).toBe(0);
    expect(view.stats().modelsDrawn).toBe(0);
    expect(frame.changing).toBe(false);
    expect(view.pickLines().has(GONDOLA.id)).toBe(false);
  });

  test('a lift off screen is held while a station\'s building is not in, and stays held when it comes on screen until it is', async () => {
    const { view, end } = await heldView();
    end.ready = true;
    view.update(camera(), null, input(Infinity));
    end.ready = false;
    // Turned away from the lift (no jump): off screen, it is held.
    const away = camera();
    away.lookAt(600, 1100, 375);
    away.updateMatrixWorld();
    view.update(away, null, input(0.1));
    expect(view.stats().held).toEqual([GONDOLA.id]);
    // Turned back while the building is still on its way: still held, not drawn.
    view.update(camera(), null, input(0.1));
    expect(view.stats().held).toEqual([GONDOLA.id]);
    expect(cableShown(view).max).toBe(0);
    end.ready = true;
    view.update(camera(), null, input(0.1));
    expect(view.stats().fading).toEqual([GONDOLA.id]);
  });

  test('a lift not held is drawn at once when placed, and picked', async () => {
    const { view, end } = await heldView();
    end.ready = true;
    expect(view.pickLines().has(GONDOLA.id), 'not before its first frame').toBe(false);
    const frame = view.update(camera(), null, input(1 / 30));
    expect(cableShown(view)).toEqual({ min: 1, max: 1 });
    expect(view.stats().fading).toEqual([]);
    expect(frame.changing).toBe(false);
    expect(view.pickLines().has(GONDOLA.id)).toBe(true);
  });
});

describe('the cables\' shader', () => {
  test('a picked lift is drawn unfaded by distance, but never more than its cables are shown: held, not at all', () => {
    const glsl = glslFunctions(CABLE_SHOWN_GLSL, ['liftCableFade']);
    // dist, fade from, fade to, picked, shown
    expect(glsl.liftCableFade(100, 3500, 7000, 0, 1)).toBe(1);
    expect(glsl.liftCableFade(9000, 3500, 7000, 0, 1)).toBe(0);
    expect(glsl.liftCableFade(9000, 3500, 7000, 1, 1)).toBe(1);
    expect(glsl.liftCableFade(100, 3500, 7000, 1, 0)).toBe(0);
    expect(glsl.liftCableFade(100, 3500, 7000, 0, 0)).toBe(0);
    expect(glsl.liftCableFade(9000, 3500, 7000, 1, 0.25)).toBeCloseTo(0.25, 9);
    expect(glsl.liftCableFade(5250, 3500, 7000, 0, 0.5)).toBeCloseTo(0.25, 9);
  });
});

describe('on the real map, panning along a lift', () => {
  // The real buildings (BuildingView, chunks from public/data at once, as in buildingView.test.ts) say when a station's
  // building is in; the lift (fitted without its stations' buildings) asks them. Panning slowly along the lift from
  // 2,500 m, each station's building cell arrives at the view's edge and fades in while the lift is on screen.
  test.each([['Hausbergbahn', 'gondola'], ['Alpspitzbahn', 'cable_car']] as const)('%s is never held: a building arriving at the edge does not take the lift away', async (name, type) => {
    const real = JSON.parse(readFileSync(new URL('../../public/data/features.json', import.meta.url), 'utf8')) as MapFeatures;
    const index = JSON.parse(readFileSync(new URL('../../public/data/buildings/index.json', import.meta.url), 'utf8')) as BuildingIndex;
    const loadChunk = async (key: string, place: Parameters<typeof packBuildingChunk>[1], want?: PackWant | null) => {
      const b = readFileSync(new URL(`../../public/data/buildings/${key}.bin`, import.meta.url));
      return packBuildingChunk(parseBuildingChunk(key, b.buffer.slice(b.byteOffset, b.byteOffset + b.length)), place, want);
    };
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const subject = real.lifts.find((l) => l.name === name && l.type === type)!;
    const buildings = new BuildingView(meta, 'medium', false, { loadIndex: async () => index, loadChunk, liftEnds: cableEnds(real) });
    await tick();
    const view = new LiftView({ lifts: [subject], pois: [] } as unknown as MapFeatures, 'medium', {
      groundAt: (x, z) => hf.heightAt(x, z), loadIndex: async () => INDEX, endReady: (s) => buildings.liftEndReady(s) });
    for (let k = 0; k < 500 && !view.liftsKnown; k++) await new Promise((r) => setTimeout(r, 5));
    expect(view.liftDrawn(subject.id)).toBe(true);
    const a = subject.supports[0];
    const b = subject.supports[subject.supports.length - 1];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const azimuth = Math.atan2(b.x - a.x, -(b.z - a.z)) + Math.PI / 2;
    const at = (t: number) => clampState({ tx: a.x + t * (b.x - a.x), tz: a.z + t * (b.z - a.z), distance: 2500, azimuth,
      tilt: 30 * (Math.PI / 180) }, hf);
    const frame = (t: number) => {
      const cam = new PerspectiveCamera(FOV_DEG, W / H, 1, 1000);
      placeCamera(cam, at(t), hf);
      const f = buildings.update(cam, null, 0, 1 / 30);
      view.update(cam, null, input(1 / 30, buildings.jumped));
      return f;
    };
    // Settled at the middle: both ends' buildings in, the lift drawn whole.
    let f = frame(0.5);
    for (let k = 0; k < 600 && (f.pending || f.changing || view.stats().fading.length > 0 || k < 40); k++) {
      await tick();
      f = frame(0.5);
    }
    expect(view.stats().held).toEqual([]);
    expect(cableShown(view)).toEqual({ min: 1, max: 1 });
    // Then 25 m a frame (about a quarter of the screen's width a second at 30 frames a second): to the bottom station,
    // back to the middle, and on to the top station.
    const step = 25 / len;
    const path: number[] = [];
    for (let t = 0.5; t > 0; t -= step) path.push(Math.max(0, t - step));
    for (let k = 0; k < 30; k++) path.push(0);
    for (let t = 0; t < 1; t += step) path.push(Math.min(1, t + step));
    for (let k = 0; k < 30; k++) path.push(1);
    let arriving = 0;
    const held: number[] = [];
    for (const [k, t] of path.entries()) {
      await tick();
      frame(t);
      if (!buildings.liftEndReady(subject.stationIds[0]) || !buildings.liftEndReady(subject.stationIds[1])) arriving++;
      if (view.stats().held.length > 0 || cableShown(view).min < 1) held.push(k);
    }
    console.log(`${name}: ${path.length} frames, a station's building arriving in ${arriving}, the lift held in ${held.length}`);
    // The case is there: a station's building arrives while the lift is on screen.
    expect(arriving).toBeGreaterThan(0);
    expect(held, 'frames the lift was held or not wholly drawn').toEqual([]);
    buildings.dispose();
  }, 180_000);
});

describe('the models stand on the drawn ground', () => {
  // The terrain's token (TerrainRenderer.surfaceToken) says where the drawn ground may have changed since a frame: a
  // model's foot is read again only there, and the sink it gives is the one a full read gives.
  test('a foot is read on the drawn ground again only where its token changed; without tokens, every frame', async () => {
    const { view, end } = await heldView();
    end.ready = true;
    const cam = camera();
    let reads = 0;
    let lowered = { x: NaN, z: NaN, by: 0 };
    const heightAt = (x: number, z: number) => {
      reads++;
      return ground(x, z) - (Math.hypot(x - lowered.x, z - lowered.z) < 1 ? lowered.by : 0);
    };
    const tokens = new Map<string, number>();
    const groundToken = (x: number, z: number) => tokens.get(`${x} ${z}`) ?? 1;
    const at = (more: Partial<LiftInput>) => ({ ...input(1 / 30), heightAt, groundToken, ...more });
    view.update(cam, null, at({}));
    for (let k = 0; k < 60 && view.stats().fading.length > 0; k++) view.update(cam, null, at({}));
    const shown = view.stats().modelsDrawn;
    expect(shown, 'pylons and stations drawn').toBeGreaterThan(2);
    // Unchanged ground: no read at all, frame after frame.
    reads = 0;
    for (let k = 0; k < 10; k++) view.update(cam, null, at({}));
    expect(reads, 'reads of an unchanged drawn ground').toBe(0);
    // One foot point's ground goes 3 m down (a finer tile came in there): that model alone reads again, and sinks 3 m.
    const pylon = GONDOLA.supports[1];
    const mesh = view.object.getObjectByName('lift-models') as BatchedMesh;
    const c = new Vector4();
    const sinkOf = (i: number) => mesh.getColorAt(i, c).y;
    const inst = view.lifts.get(GONDOLA.id)!.pylons[0];
    const before = sinkOf(inst);
    const foot = (view as unknown as { items: { instance: number; foot: number[] }[] }).items.find((it) => it.instance === inst)!.foot;
    let nearest = 0;
    for (let k = 0; k < foot.length; k += 2) {
      if (Math.hypot(foot[k] - pylon.x, foot[k + 1] - pylon.z) < Math.hypot(foot[nearest] - pylon.x, foot[nearest + 1] - pylon.z)) nearest = k;
    }
    lowered = { x: foot[nearest], z: foot[nearest + 1], by: 3 };
    tokens.set(`${foot[nearest]} ${foot[nearest + 1]}`, 2);
    reads = 0;
    view.update(cam, null, at({}));
    expect(reads, 'the one model whose ground changed reads its foot').toBe(foot.length / 2);
    expect(sinkOf(inst) - before).toBeCloseTo(3, 5);
    reads = 0;
    view.update(cam, null, at({}));
    expect(reads).toBe(0);
    // A token new every frame (the morph moving with the eye): read every frame. No tokens at all: likewise.
    for (const k of [...tokens.keys()]) tokens.set(k, -1);
    let frame = 1;
    const moving = (x: number, z: number) => (`${x} ${z}` === `${foot[nearest]} ${foot[nearest + 1]}` ? -frame : 1);
    reads = 0;
    for (; frame <= 3; frame++) view.update(cam, null, at({ groundToken: moving }));
    expect(reads).toBe(3 * foot.length / 2);
    reads = 0;
    view.update(cam, null, at({ groundToken: undefined }));
    expect(reads, 'without tokens every shown foot is read').toBeGreaterThanOrEqual(shown);
  });
});

describe('a lift of a known status (setShown)', () => {
  const NOW = Date.parse('2026-12-21T09:00:00Z');
  /** The view drawn once with the lift in and the clock running from NOW, and a way to draw the next frames. */
  async function running(l = GONDOLA) {
    const { view, end } = await heldView(l);
    end.ready = true;
    const cam = camera();
    let t = NOW;
    const frame = (dt = 1 / 30, { gapS = 0, ...more }: Partial<LiftInput> & { gapS?: number } = {}) => { t += gapS * 1000 + (Number.isFinite(dt) ? dt * 1000 : 0); return view.update(cam, null, { ...input(dt), timeMs: t, clockRuns: true, ...more }); };
    frame();
    return { view, frame };
  }

  test('closed: its cabins fade off the line, its cables go to half strength; then nothing of it moves and the loop may rest', async () => {
    const { view, frame } = await running();
    expect(frame().animating).toBe(true);
    const there = view.stats().carriersInView;
    expect(there).toBeGreaterThan(2);
    view.setShown(GONDOLA.id, 'closed');
    let f = frame();
    expect(f.changing).toBe(true);
    const first = carrierAlphas(view);
    expect(Math.max(...first)).toBeGreaterThan(0.9);
    expect(cableShown(view).min).toBeGreaterThan(0.95);
    for (let k = 0; k < 40; k++) f = frame();
    expect(Math.max(...carrierAlphas(view))).toBeLessThan(0.6);
    for (let k = 0; k < 200; k++) f = frame();
    expect(view.stats().carriers).toBe(0);
    expect(cableShown(view)).toEqual({ min: 0.5, max: 0.5 });
    expect([f.animating, f.changing, f.changed]).toEqual([false, false, false]);
    // its pylons and stations stand as they were, and it is picked as ever, at full strength while picked
    expect(Math.min(...modelAlphas(view))).toBeGreaterThan(0.99);
    expect(view.pickLines().has(GONDOLA.id)).toBe(true);
    view.highlight(GONDOLA.id);
    frame();
    expect(cableShown(view)).toEqual({ min: 1, max: 1 });
    view.highlight(null);
    frame();
    expect(cableShown(view)).toEqual({ min: 0.5, max: 0.5 });
    // unknown again: as if there had never been a status
    view.setShown(GONDOLA.id, 'unknown');
    for (let k = 0; k < 200; k++) f = frame();
    expect(view.stats().carriersInView).toBeGreaterThanOrEqual(there - 1);
    expect(cableShown(view)).toEqual({ min: 1, max: 1 });
    expect([f.animating, f.changing]).toEqual([true, false]);
    expect(view.stats().runs).toEqual({});
  });

  test('with the motion held a change fades and then rests; out of the view it takes no frame of its own', async () => {
    const { view, frame } = await running();
    view.setShown(GONDOLA.id, 'closed');
    let n = 0;
    while (frame(1 / 30, { clockRuns: false, timeMs: NOW + 1000 }).changing) expect(++n).toBeLessThan(120);
    expect(n).toBeGreaterThan(20);
    expect(view.stats().carriers).toBe(0);
    const away = camera();
    away.lookAt(600, 1100, 375);
    away.updateMatrixWorld();
    view.update(away, null, input(1 / 30));
    view.setShown(GONDOLA.id, 'open');
    expect(view.update(away, null, input(1 / 30)).changing).toBe(false);
    expect(cableShown(view)).toEqual({ min: 1, max: 1 });
  });

  test('opened after 45 s at rest, a lift whose chairs hang still sets off from where they hang', async () => {
    const chair: Lift = { ...lift('chair_lift', [[0, 0, 1000, 8], [0, 250, 1050, 18], [0, 500, 1100, 18], [0, 750, 1150, 8]], 'lift:chair'), occupancy: 2 };
    const { view, frame } = await running(chair);
    /** Where each chair drawn is, by its number on the rope. */
    const chairs = () => {
      const pool = view.object.getObjectByName('lift-carriers') as BatchedMesh;
      const m = new Matrix4();
      const out = new Map<number, Vector3>();
      for (let i = 0; i < view.stats().carriers; i++) { pool.getMatrixAt(i, m); out.set(view.carrierOwner(i)!.index, new Vector3().setFromMatrixPosition(m)); }
      return out;
    };
    /** The farthest any chair drawn in both has moved, m. */
    const moved = (a: Map<number, Vector3>, b: Map<number, Vector3>) => Math.max(...[...a].flatMap(([k, p]) => (b.has(k) ? [p.distanceTo(b.get(k)!)] : [])));
    const start = chairs();
    expect(start.size).toBeGreaterThan(5);
    frame();
    expect(moved(start, chairs()), 'they move while it runs').toBeGreaterThan(0.05);
    view.setShown(chair.id, 'closed');
    let f = frame();
    for (let k = 0; k < 300; k++) f = frame();
    expect([f.animating, f.changing]).toEqual([false, false]);
    const hung = chairs();
    // no frame for 45 s; then the status, and the frame it asks for, with no step of its own
    view.setShown(chair.id, 'open');
    f = frame(0, { gapS: 45 });
    expect([...chairs().keys()], 'the same chairs in view').toEqual([...hung.keys()]);
    expect(moved(hung, chairs())).toBeLessThan(1e-3);
    expect(f.animating).toBe(true);
    let before = chairs();
    for (let k = 1; k <= 30; k++) {
      frame();
      const now = chairs();
      // at most its rope's speed, 4 m/s, as far as it has come up to it in 6 s
      expect(moved(before, now)).toBeLessThan((4 / 30) * (k / 180) + 1e-3);
      before = now;
    }
    expect(moved(hung, before)).toBeGreaterThan(0.2);
  });
});
