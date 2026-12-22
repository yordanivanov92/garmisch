import { DataUtils, PerspectiveCamera, Vector3 } from 'three';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { CHUNK_SIZE } from '../../src/data/formats';
import type { ForestView } from '../../src/forest/forestView';
import { ReachHold, REACH_HOLD_S, REACH_TURN, StillClock } from '../../src/forest/steady';
import { chunkShare, FADE_S, meanOpacity } from '../../src/forest/thinning';
import type { Quality } from '../../src/quality';
import { at, forestRig, TOWN, type Room } from './forestRig';
import { hf, meta } from './terrain';

// Real data, CPU only: the far forest while the camera moves, frame by frame, as the live loop steps it.
vi.setConfig({ testTimeout: 300_000 });

/** A change of the forest's opacity at a place worth the name: less is the thinning following the eye and the reach. */
const OPACITY_STEP = 0.1;
/**
 * Bare: fewer trees in view than this share of what a still camera there would show, and has for a second. That may last
 * for BARE_S: what gave way waits before it comes back (REACH_HOLD_S, RETURN_S), then the reach goes out to it and it fades in.
 */
const BARE_SHARE = 0.5;
const BARE_S = 1.25;
const COLS = Math.ceil((meta.W * meta.mPerPx) / CHUNK_SIZE);
const ROWS = Math.ceil((meta.H * meta.mPerPx) / CHUNK_SIZE);

/** Steady movements over Garmisch and up the valley's sides: the camera at u in [0, 1], and seconds. */
const PATHS = {
  // 1.2 km east over the town, seen from 1.5 km.
  pan: { seconds: 3, at: (u: number) => at(TOWN.x - 600 + 1200 * u, TOWN.z, 1500, 200, 40) },
  'low pan': { seconds: 3, at: (u: number) => at(TOWN.x - 600 + 1200 * u, TOWN.z, 1500, 200, 25) },
  orbit: { seconds: 4, at: (u: number) => at(TOWN.x, TOWN.z, 2000, 150 + 90 * u, 25) },
  'full orbit': { seconds: 12, at: (u: number) => at(TOWN.x, TOWN.z + 1500, 2000, 150 + 360 * u, 25) },
  'tilt up': { seconds: 3, at: (u: number) => at(TOWN.x, TOWN.z, 2000, 200, 14 + 50 * u) },
  'zoom in': { seconds: 4, at: (u: number) => at(TOWN.x, TOWN.z, 4000 * (600 / 4000) ** u, 200, 25) },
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

/** The still cameras flights compare with: they keep nothing from frame to frame, so one serves all flights of a kind. */
const stills = new Map<string, ReturnType<typeof forestRig>>();
afterAll(() => stills.forEach((r) => r.forest.dispose()));

/** Flies a path in the live loop, after resting at its start, and rests at its end. */
async function fly(name: keyof typeof PATHS, q: Quality, room: Room, dt: number, treeCalls = Infinity) {
  const path = PATHS[name];
  const label = `${name}, ${q}, room ${room}`;
  const { forest, camera, step, settle } = forestRig(q, room, dt, treeCalls);
  const kind = `${q} ${room} ${treeCalls}`;
  const still = stills.get(kind) ?? forestRig(q, room, Infinity, treeCalls);
  stills.set(kind, still);
  await settle(path.at(0), `${label}, before`);
  await still.settle(path.at(0), `${label}, still`);
  // At nine places in each chunk, while they are on screen, the share of the forest shown as trees there (the rest is the
  // tint): what the viewer sees. And how often a chunk in the view is let go: where next to none of its trees show, that
  // still changes the pattern of its tint.
  const arrivals = Array.from({ length: COLS * ROWS }, () => new Turns(0));
  let letGo = 0;
  const shares = Array.from({ length: COLS * ROWS * 9 }, () => new Turns(OPACITY_STEP));
  const restless = new Map<string, string>();
  const point = new Vector3();
  const note = () => {
    const data = forest.tint.arrival.value.image.data as Uint16Array;
    const { eye, eyeThen, fade } = forest.tint;
    for (let id = 0; id < COLS * ROWS; id++) {
      const [arrived, now, then] = [0, 1, 2].map((k) => DataUtils.fromHalfFloat(data[id * 4 + k]));
      let onScreen = false;
      for (let k = 0; k < 9; k++) {
        const x = (id % COLS + (0.5 + (k % 3)) / 3) * CHUNK_SIZE - (meta.W * meta.mPerPx) / 2;
        const z = (Math.floor(id / COLS) + (0.5 + Math.floor(k / 3)) / 3) * CHUNK_SIZE - (meta.H * meta.mPerPx) / 2;
        point.set(x, hf.heightAt(x, z), z);
        const share = arrived * meanOpacity(Math.min(now, chunkShare(point.distanceTo(eye.value), fade.value.y)),
          Math.min(then, chunkShare(point.distanceTo(eyeThen.value), fade.value.w)));
        point.project(camera);
        const i = id * 9 + k;
        if (Math.abs(point.x) > 1 || Math.abs(point.y) > 1 || Math.abs(point.z) > 1) { shares[i] = new Turns(OPACITY_STEP); continue; }
        onScreen = true;
        shares[i].note(share);
        if (shares[i].downs > 1 || shares[i].ups > 1) restless.set(`${id % COLS}_${Math.floor(id / COLS)}/${k}`, `falls ${shares[i].downs} times, rises again ${shares[i].ups}`);
      }
      if (onScreen) arrivals[id].note(arrived);
      else arrivals[id] = new Turns(0);
      letGo = Math.max(letGo, arrivals[id].downs);
    }
  };
  const frames = Math.round(path.seconds / dt);
  /** What a still camera shows, every tenth of a second, over the last second. */
  const afforded: number[] = [];
  const every = Math.round(0.1 / dt);
  let bare = 0;
  let longestBare = 0;
  note();
  for (let k = 1; k <= frames; k++) {
    const s = path.at(k / frames);
    const frame = await step(s, `${label}, frame ${k}`);
    // Nothing is cut without a fade.
    expect(forest.stats().cut, `${label}, frame ${k}`).toBe(0);
    note();
    if (k % every === 0) afforded.push((await still.step(s, `${label}, still, frame ${k}`)).trees);
    if (afforded.length > 10) afforded.shift();
    bare = afforded.length > 0 && frame.trees < BARE_SHARE * Math.min(...afforded) ? bare + dt : 0;
    longestBare = Math.max(longestBare, bare);
  }
  // Then it rests: the trees come to a stop, and are those a forest that was never anywhere else draws.
  expect(await settle(path.at(1), `${label}, resting`, 1500, note), `${label}: still changing at rest`).not.toBeNull();
  /** The trees the chunks' cards draw, both passes' chunks counted once; every chunk drawn has arrived. */
  const drawn = (f: ForestView) => {
    expect(f.stats().arriving).toBe(0);
    return { trees: f.drawSets!.far.reduce((n, m) => n + m.count, 0), reach: f.stats().reach };
  };
  const after = drawn(forest);
  forest.dispose();
  const fresh = forestRig(q, room, dt, treeCalls);
  await fresh.settle(path.at(1), `${label}, fresh`);
  const expected = drawn(fresh.forest);
  fresh.forest.dispose();
  return { label, restless: Object.fromEntries(restless), letGo, longestBare, after, expected };
}

describe('what keeps it steady', () => {
  const dt = 1 / 60;
  const seconds = (hold: ReachHold, affordable: number, s: number) => {
    let out = 0;
    for (let t = 0; t < s - 1e-9; t += dt) out = hold.step(dt, affordable, false);
    return out;
  };

  it('the reach held: out at once until it has come in, then only once it could have for REACH_HOLD_S', () => {
    const hold = new ReachHold();
    expect(hold.step(dt, 2500, true)).toBe(2500);
    // Nothing has given way yet: out at once.
    expect(hold.step(dt, 3000, false)).toBe(3000);
    for (const near of [1700, 1600, 1500]) {
      // A chunk comes into view (in at once), and leaves: the reach stays in for a while (a slot's length more or less).
      expect(hold.step(dt, near, false)).toBe(near);
      expect(seconds(hold, near, 0.5)).toBe(near);
      expect(seconds(hold, 2600, REACH_HOLD_S - 0.05)).toBe(near);
      expect(seconds(hold, 2600, 0.2)).toBe(2600);
    }
    // Out only to the least it could have been since.
    expect(hold.step(dt, 1700, false)).toBe(1700);
    seconds(hold, 2200, 0.3);
    expect(seconds(hold, 2600, REACH_HOLD_S - 0.05)).toBe(2200);
    // At rest what is affordable now, and what came before is forgotten.
    expect(hold.step(dt, 2700, true)).toBe(2700);
    expect(hold.step(dt, 2900, false)).toBe(2900);
    // Less than REACH_TURN is not a turn.
    expect(hold.step(dt, 2900 * (1 - 0.9 * REACH_TURN), false)).toBe(2900 * (1 - 0.9 * REACH_TURN));
    expect(hold.step(dt, 2900, false)).toBe(2900);
  });

  it('the reach held: in a zoom in it goes out at once, and a frame longer than the hold forgets', () => {
    const hold = new ReachHold();
    hold.step(dt, 2500, true);
    expect(hold.step(dt, 1700, false, true)).toBe(1700);
    expect(hold.step(dt, 2600, false, true)).toBe(2600);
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
    // Along its view (a zoom in), and not: across it, away, turned on the spot, at rest.
    camera.rotation.set(0.3, 0.2, 0, 'YXZ');
    step(0.05);
    const move = (axis: 'translateX' | 'translateZ', by: number) => { camera[axis](by); step(0.05); return clock.along; };
    expect(move('translateZ', -5)).toBe(true);
    expect(move('translateX', 5)).toBe(false);
    expect(move('translateZ', 5)).toBe(false);
    camera.rotation.y = 0.4;
    expect(move('translateX', 0)).toBe(false);
    expect(move('translateX', 0)).toBe(false);
  });
});

describe('the far forest in a steady movement', () => {
  // (Not so in every flight: in a long orbit elsewhere the room may open and close every few seconds, and a place at its
  // edge follows it, each time after the wait. The constants of steady.ts were chosen on flights such as these.)
  // Rooms at whose edge the far chunks are at each quality, the room the terrain leaves, and a frame short of draw calls.
  const flights: [keyof typeof PATHS, Quality, Room, number, number?][] = [
    ['pan', 'low', 200_000, 1 / 30], ['low pan', 'low', 'terrain', 1 / 60], ['low pan', 'low', 'terrain', 1 / 30, 14],
    ['orbit', 'low', 'terrain', 1 / 30], ['tilt up', 'low', 230_000, 1 / 30], ['tilt up', 'low', 'terrain', 1 / 30],
    ['zoom in', 'low', 'terrain', 1 / 30], ['zoom out', 'low', 230_000, 1 / 30], ['full orbit', 'low', 'terrain', 1 / 20],
    ['full orbit', 'medium', 'terrain', 1 / 20],
    ['pan before the Alpspitze', 'high', 600_000, 1 / 30],
  ];
  for (const [path, q, room, dt, calls] of flights) {
    it(`${path} at ${q}, room ${room}${calls ? `, ${calls} calls` : ''}: no place on screen fades out or back more than once, none stays bare where there is room; at rest, the trees a fresh forest draws`, async () => {
      const r = await fly(path, q, room, dt, calls);
      expect.soft(r.restless, `${r.label}: places that turn more than once`).toEqual({});
      expect.soft(r.letGo, `${r.label}: times a chunk in view is let go`).toBeLessThanOrEqual(Math.ceil(PATHS[path].seconds / 2));
      expect.soft(r.longestBare, `${r.label}: seconds with fewer than half the trees there is room for`).toBeLessThanOrEqual(BARE_S);
      // (Alike but for a chunk or two at the edge of the room: one drawn is preferred to another as near, as before.)
      expect(Math.abs(r.after.reach / r.expected.reach - 1), `${r.label}: the reach at rest`).toBeLessThan(0.03);
      expect(Math.abs(r.after.trees / r.expected.trees - 1), `${r.label}: trees at rest`).toBeLessThan(0.05);
    });
  }
});
