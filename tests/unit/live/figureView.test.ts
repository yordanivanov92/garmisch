import { Matrix4, PerspectiveCamera, Quaternion, Vector3 } from 'three';
import { describe, expect, test } from 'vitest';
import type { MapFeatures, MapMeta } from '../../../src/data/formats';
import { COUNT_RAMP_S, FigureView, type FigureInput } from '../../../src/live/figureView';
import { MotionClock } from '../../../src/live/motionClock';
import type { Busyness } from '../../../src/overlays/hooks';

// A made-up map: a straight piste 1.6 km down a 20 % slope to the south, 30 m wide (its length given as ten times that,
// for ten times the figures), and a chair lift whose lower station stands at its foot, a building over the piste half
// way down.
const META = { W: 1000, H: 1000, mPerPx: 10 } as MapMeta;
const ground = (_x: number, z: number): number => 2000 - 0.2 * (z + 800);
const line: number[] = [];
for (let z = -800; z <= 800; z += 40) line.push(0, ground(0, z), z);
const FEATURES = {
  pistes: [{ id: 'piste:a', name: 'A', ref: null, difficulty: 'easy', segments: [0], lengthM: 16_000, dropM: 320, topY: 2000, bottomY: 1680,
    label: [0, 1840, 0], groomed: true, snowmaking: false }],
  segments: [{ pisteId: 'piste:a', osmId: 'w1', difficulty: 'easy', area: false, widthM: 30, line, outline: null, paintId: 1, grooming: null,
    snowmaking: false }],
  lifts: [{ id: 'lift:c', name: 'C', ref: null, type: 'chair_lift', occupancy: 4, capacityPerHour: null, durationMin: null, path: [],
    supports: [{ x: 60, z: 820, groundY: ground(60, 820), topY: ground(60, 820) + 8, kind: 'station', osmId: null },
      { x: 60, z: -800, groundY: ground(60, -800), topY: ground(60, -800) + 8, kind: 'station', osmId: null }],
    lengthM: 1640, riseM: 330, stationIds: ['s:bottom', 's:top'] },
  // a drag lift whose lower station stands on the piste, drawn as a station model (no building of its own)
  { id: 'lift:d', name: 'D', ref: null, type: 't-bar', occupancy: null, capacityPerHour: null, durationMin: null, path: [],
    supports: [{ x: 0, z: 300, groundY: ground(0, 300), topY: ground(0, 300) + 6, kind: 'station', osmId: null },
      { x: 200, z: -300, groundY: ground(200, -300), topY: ground(200, -300) + 6, kind: 'station', osmId: null }],
    lengthM: 640, riseM: 120, stationIds: ['s:d0', 's:d1'] }],
} as unknown as MapFeatures;
/** A building, x0, z0, x1, z1: across the piste at z 0 to 30 (after another, far from it). */
const HOUSE = [-20, 0, 25, 30] as const;
const boxes = async (keys: string[]) => new Map(keys.map((k, i) => [k, i === 0 ? Float32Array.of(3, 400, 400, 410, 410, 7, ...HOUSE) : new Float32Array(0)]));

/** A camera 2.5 km up, above the piste's middle, looking straight down at all of it. */
function camera(): PerspectiveCamera {
  const c = new PerspectiveCamera(60, 1, 1, 10_000);
  c.position.set(0, 4300, 0);
  c.lookAt(0, 1840, 0.01);
  c.updateMatrixWorld();
  c.updateProjectionMatrix();
  return c;
}
const input = (o: Partial<FigureInput> = {}): FigureInput => {
  const timeMs = o.timeMs ?? Date.UTC(2026, 11, 5, 10);
  return { timeMs, motionMs: timeMs, clockRuns: false, nowS: 100, pxPerRad: 1000, pixelRatio: 1, heightAt: ground, ...o };
};
const busy = (piste: number, queue = 0): Busyness => ({ at: new Date(0), estimate: true, pistes: { 'piste:a': piste }, lifts: {},
  queues: queue > 0 ? { 'lift:c': queue } : {} });

/** The drawn figures' feet and scale. */
function drawn(v: FigureView): { x: number; y: number; z: number; s: number; w: number }[] {
  const out = [];
  const m = new Matrix4();
  const p = new Vector3();
  const s = new Vector3();
  for (let i = 0; i < v.object.count; i++) {
    v.object.getMatrixAt(i, m);
    expect(m.elements.every(Number.isFinite), `figure ${i}`).toBe(true);
    m.decompose(p, new Quaternion(), s);
    out.push({ x: p.x, y: p.y, z: p.z, s: s.y, w: s.x });
  }
  return out;
}

async function ready(v: FigureView, cam: PerspectiveCamera, i: FigureInput): Promise<void> {
  v.update(cam, i);
  for (let k = 0; k < 10 && v.update(cam, i).pending; k++) await new Promise((r) => setTimeout(r, 0));
}

describe('FigureView', () => {
  test('figures stand on the drawn ground, never in a building, and wait for the buildings in still mode', async () => {
    const v = new FigureView(FEATURES, 'high', true, { meta: META, groundAt: ground, loadBoxes: boxes });
    const cam = camera();
    v.setBusyness(busy(1, 400));
    expect(v.update(cam, input()).pending).toBe(true);
    expect(v.object.count).toBe(0);
    await ready(v, cam, input());
    const st = v.stats();
    expect(st.drawn.skiers).toBeGreaterThan(20);
    expect(st.drawn.queuers).toBeGreaterThan(5);
    for (const f of drawn(v)) {
      // on the ground, sunk by a little of its size
      expect(f.y).toBeLessThanOrEqual(ground(f.x, f.z) + 1e-6);
      expect(f.y).toBeGreaterThan(ground(f.x, f.z) - 0.2 * f.s);
      // out of the building's box, by at least a metre
      const dx = Math.max(HOUSE[0] - f.x, 0, f.x - HOUSE[2]);
      const dz = Math.max(HOUSE[1] - f.z, 0, f.z - HOUSE[3]);
      expect(Math.hypot(dx, dz)).toBeGreaterThan(1);
    }
    // and none through the drag lift's station model on the piste
    for (const f of drawn(v)) expect(Math.max(Math.abs(f.x) - 6, 0, Math.abs(f.z - 300) - 6)).toBeGreaterThan(0);
    // and right by it, below and above
    const all = drawn(v);
    expect(all.some((f) => f.z > HOUSE[3] + 5 && f.z < HOUSE[3] + 25)).toBe(true);
    expect(all.some((f) => f.z < HOUSE[1] - 5 && f.z > HOUSE[1] - 25)).toBe(true);
    // the queue stands behind the lower station, away from the lift (south of it here)
    expect(st.queueAt['lift:c'].z).toBeGreaterThan(820);
  });

  test('a count that changes is reached over COUNT_RAMP_S, a few figures at a time', async () => {
    const v = new FigureView(FEATURES, 'high', false, { meta: META, groundAt: ground, loadBoxes: boxes });
    const cam = camera();
    v.setBusyness(busy(0.2));
    await ready(v, cam, input({ nowS: 0 }));
    const counts: number[] = [];
    for (let t = 0; t <= COUNT_RAMP_S + 2; t += 0.5) {
      v.update(cam, input({ nowS: t }));
      counts.push(v.stats().drawn.skiers);
    }
    expect(counts[0]).toBeLessThanOrEqual(1);
    expect(counts[counts.length - 1]).toBeGreaterThan(5);
    for (let i = 1; i < counts.length; i++) expect(Math.abs(counts[i] - counts[i - 1])).toBeLessThanOrEqual(Math.ceil(counts[counts.length - 1] / 10));
    // fading: the next frame differs; once there, a fixed time stands still
    v.setBusyness(busy(0.4));
    v.update(cam, input({ nowS: 30 }));
    expect(v.update(cam, input({ nowS: 31 })).animating).toBe(true);
    const mid = v.stats().drawn.skiers;
    // paused (the app idle), a fade holds where it is (no snap), and wants no next frame; it goes on afterwards
    expect(v.update(cam, input({ nowS: 40, paused: true })).animating).toBe(false);
    expect(v.stats().drawn.skiers).toBe(mid);
    expect(v.update(cam, input({ nowS: 200, paused: true })).animating).toBe(false);
    expect(v.stats().drawn.skiers).toBe(mid);
    expect(v.update(cam, input({ nowS: 201 })).animating).toBe(true);
    expect(v.update(cam, input({ nowS: 201 + COUNT_RAMP_S })).animating).toBe(false);
    expect(v.update(cam, input({ nowS: 202 + COUNT_RAMP_S, clockRuns: true })).animating).toBe(true);
    // down to none: they go, over the same time
    v.setBusyness(null);
    v.update(cam, input({ nowS: 100 }));
    expect(v.stats().drawn.skiers).toBeGreaterThan(0);
    v.update(cam, input({ nowS: 101 + COUNT_RAMP_S }));
    expect(v.stats().drawn.skiers).toBe(0);
  });

  test('none on a bare piste; paused, the figures hold still and go on from where they stood', async () => {
    const v = new FigureView(FEATURES, 'high', true, { meta: META, groundAt: ground, loadBoxes: boxes, snowAt: () => 0 });
    const cam = camera();
    v.setBusyness(busy(1));
    await ready(v, cam, input());
    expect(v.stats().drawn.skiers).toBe(0);
    v.setSnowOverride(() => 1);
    v.update(cam, input());
    expect(v.stats().drawn.skiers).toBeGreaterThan(0);

    const live = new FigureView(FEATURES, 'high', false, { meta: META, groundAt: ground, loadBoxes: boxes });
    live.setBusyness(busy(1));
    const t0 = Date.UTC(2026, 11, 5, 10);
    const clock = new MotionClock();
    const frame = (wallMs: number, running: boolean) => live.update(cam, input({ nowS: 100 + wallMs / 1000, timeMs: wallMs,
      motionMs: clock.at(wallMs, running), clockRuns: running }));
    await ready(live, cam, input({ nowS: 0, timeMs: t0, motionMs: clock.at(t0, true), clockRuns: true }));
    frame(t0 + 1000, true);
    const before = drawn(live);
    // paused for 90 s: held, and no frame wanted for them
    expect(frame(t0 + 1016, false).animating).toBe(false);
    const held = drawn(live);
    expect(frame(t0 + 91_000, false).animating).toBe(false);
    expect(drawn(live)).toEqual(held);
    // going on: from where they stood, one frame on (no skier moves more than a frame's way)
    expect(frame(t0 + 91_016, true).animating).toBe(true);
    const after = drawn(live);
    expect(after.length).toBe(before.length);
    for (let i = 0; i < after.length; i++) expect(Math.hypot(after[i].x - held[i].x, after[i].z - held[i].z)).toBeLessThan(1);
  });

  test('a change no figure in reach of the eye could show asks for no frame', async () => {
    let frames = 0;
    const v = new FigureView(FEATURES, 'high', false, { meta: META, groundAt: ground, loadBoxes: boxes, requestFrame: () => { frames++; } });
    // the eye 30 km away: neither a new plan nor the buildings coming in want a frame
    const far = camera();
    far.position.set(30_000, 4300, 0);
    far.updateMatrixWorld();
    v.update(far, input());
    expect(v.setBusyness(busy(0.5))).toBe(false);
    await ready(v, far, input());
    expect(frames).toBe(0);
    // near: they do
    const near = new FigureView(FEATURES, 'high', false, { meta: META, groundAt: ground, loadBoxes: boxes, requestFrame: () => { frames++; } });
    near.update(camera(), input());
    expect(near.setBusyness(busy(0.5))).toBe(true);
    await ready(near, camera(), input());
    expect(frames).toBe(1);
  });

  test('a queue stays whole and readable from 110 m to 2.5 km: a snake near, a single file far, never a blob', async () => {
    // a station building 20 m across round the lift's lower station
    const station = async (keys: string[]) => new Map(keys.map((k, i) => [k, i === 0 ? Float32Array.of(9, 50, 810, 70, 830) : new Float32Array(0)]));
    const v = new FigureView(FEATURES, 'high', true, { meta: META, groundAt: ground, loadBoxes: station });
    v.setBusyness(busy(0, 2000));
    for (const d of [110, 1500, 2500]) {
      const cam = new PerspectiveCamera(32, 412 / 915, 1, 20_000);
      cam.position.set(60, ground(60, 860) + d * Math.sin(0.6), 860 + d * Math.cos(0.6));
      cam.lookAt(60, ground(60, 860), 860);
      cam.updateMatrixWorld();
      cam.updateProjectionMatrix();
      const i = input({ pxPerRad: 1595 });
      await ready(v, cam, i);
      const all = drawn(v);
      expect(all.length, `${d} m`).toBeGreaterThanOrEqual(5);
      const full = Math.max(...all.map((f) => f.s));
      // none shrunk by the building (only the one going in and the one joining may be part-way)
      expect(all.filter((f) => f.s < 0.9 * full).length, `${d} m`).toBeLessThanOrEqual(2);
      // spaced at least by their drawn width
      const whole = all.filter((f) => f.s >= 0.9 * full);
      const width = 0.46 * Math.max(...all.map((f) => f.w));
      let nearest = Infinity;
      for (const a of whole) for (const b of whole) if (a !== b) nearest = Math.min(nearest, Math.hypot(a.x - b.x, a.z - b.z));
      expect(nearest, `${d} m`).toBeGreaterThanOrEqual(width - 1e-6);
      // out of the building
      for (const f of all) expect(Math.max(50 - f.x, 0, f.x - 70) + Math.max(810 - f.z, 0, f.z - 830), `${d} m`).toBeGreaterThan(0);
    }
  });

  test('the plan is made over what the eye can see: near, many; far, few; and a move fades the counts', async () => {
    const v = new FigureView(FEATURES, 'medium', false, { meta: META, groundAt: ground, loadBoxes: boxes });
    v.setBusyness(busy(0.6));
    const at = (d: number) => {
      const c = new PerspectiveCamera(32, 412 / 915, 1, 30_000);
      c.position.set(0, ground(0, 0) + d * Math.sin(0.6), d * Math.cos(0.6));
      c.lookAt(0, ground(0, 0), 0);
      c.updateMatrixWorld();
      c.updateProjectionMatrix();
      return c;
    };
    await ready(v, at(1200), input({ nowS: 0 }));
    const near = v.stats().planned.skiers;
    v.update(at(7000), input({ nowS: 1 }));
    const far = v.stats().planned.skiers;
    expect(near).toBeGreaterThan(0);
    expect(far).toBeLessThan(near);
    // the counts drawn go from the near plan to the far one over COUNT_RAMP_S, a few at a time
    let last = v.stats().drawn.skiers;
    for (let t = 1; t <= 1 + COUNT_RAMP_S + 1; t += 0.5) {
      v.update(at(7000), input({ nowS: t }));
      const n = v.stats().drawn.skiers;
      expect(Math.abs(n - last)).toBeLessThanOrEqual(Math.ceil(near / 15));
      last = n;
    }
  });
});
