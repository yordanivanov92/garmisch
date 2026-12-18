import { BatchedMesh, Mesh, PerspectiveCamera, Vector4, type BufferAttribute } from 'three';
import { describe, expect, test } from 'vitest';
import { FADE_S } from '../../src/buildings/buildingView';
import type { BuildingIndex, MapFeatures } from '../../src/data/formats';
import { CABLE_SHOWN_GLSL } from '../../src/lifts/liftMaterial';
import { LiftView, type LiftInput } from '../../src/lifts/liftView';
import { glslFunctions } from './glsl';
import { lift } from './lifts';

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

function input(dt: number): LiftInput {
  return { timeMs: Date.parse('2026-12-21T09:00:00Z'), clockRuns: false, pxPerRad: H / (2 * Math.tan((FOV * Math.PI) / 360)),
    width: W, height: H, windows: 0, heightAt: () => NaN, dt };
}

/** A view of the gondola whose top station's building is in only while `end.ready`; resolved once the lift is placed. */
async function heldView(): Promise<{ view: LiftView; end: { ready: boolean } }> {
  const end = { ready: false };
  const features = { lifts: [GONDOLA], pois: [] } as unknown as MapFeatures;
  const view = new LiftView(features, 'medium', { groundAt: ground, loadIndex: async () => INDEX,
    endReady: (station) => station !== GONDOLA.stationIds[1] || end.ready });
  for (let k = 0; k < 500 && !view.liftsKnown; k++) await new Promise((r) => setTimeout(r, 5));
  expect(view.liftsKnown).toBe(true);
  expect(view.liftDrawn(GONDOLA.id)).toBe(true);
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

  test('held again once drawn (a station\'s building to load again), it is hidden from that frame: no fade out ahead of the building', async () => {
    const { view, end } = await heldView();
    const cam = camera();
    end.ready = true;
    view.update(cam, null, input(Infinity));
    expect(cableShown(view).max).toBe(1);
    expect(view.stats().carriersInView).toBeGreaterThan(0);
    end.ready = false;
    const frame = view.update(cam, null, input(0.1));
    expect(view.stats().held).toEqual([GONDOLA.id]);
    expect(view.stats().fading).toEqual([]);
    expect(cableShown(view)).toEqual({ min: 0, max: 0 });
    expect(view.stats().carriers).toBe(0);
    expect(frame.changing).toBe(false);
    expect(view.pickLines().has(GONDOLA.id)).toBe(false);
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
