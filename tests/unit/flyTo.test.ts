import { expect, test } from 'vitest';
import type { App } from '../../src/app';
import { flightDuration, FLY_MS, flyTo, interpolate, isMoving, stopMotion } from '../../src/camera/flyTo';
import { cameraPosition, clampState, LIMITS, presetState, type CameraState } from '../../src/camera/mapCamera';
import { hf } from './terrain';

const rad = (d: number) => d * Math.PI / 180;
const TWO_PI = 2 * Math.PI;
const PRESET_NAMES = ['overview', 'classic', 'zugspitze', 'farchant'] as const;

const a: CameraState = presetState('classic', hf);
const b: CameraState = presetState('zugspitze', hf);

/** Signed difference b - a between two angles, in (-π, π]. */
const angleDiff = (x: number, y: number) => {
  const d = (((y - x) % TWO_PI) + TWO_PI) % TWO_PI;
  return d > Math.PI ? d - TWO_PI : d;
};

const clearance = (c: CameraState) => {
  const p = cameraPosition(c, hf);
  return p.y - hf.heightAt(p.x, p.z);
};

/** Just enough of App for flyTo: frames are stepped by hand. */
class FakeApp {
  readonly hf = hf;
  state: CameraState;
  private callbacks: ((dt: number) => void)[] = [];
  constructor(readonly still: boolean, start: CameraState) { this.state = clampState(start, hf); }
  get camera(): CameraState { return { ...this.state }; }
  setCamera(s: CameraState): void { this.state = clampState(s, hf); }
  onFrame(cb: (dt: number) => void): () => void {
    this.callbacks.push(cb);
    return () => { this.callbacks = this.callbacks.filter((c) => c !== cb); };
  }
  step(dt: number): void { for (const cb of [...this.callbacks]) cb(dt); }
  get subscribers(): number { return this.callbacks.length; }
}
const asApp = (f: FakeApp) => f as unknown as App;

// --- From the brief ---

test('ends exactly at the goal', () => {
  expect(interpolate(a, b, 1)).toEqual(b);
  expect(interpolate(a, b, 0)).toEqual(a);
});

test('azimuth takes the short way', () => {
  const from = { ...a, azimuth: rad(350) };
  const to = { ...a, azimuth: rad(10) };
  const mid = interpolate(from, to, 0.5);
  expect(Math.abs(angleDiff(0, mid.azimuth))).toBeLessThan(rad(1));
  for (let k = 0; k <= 20; k++) {
    // Every step stays within the 20° between them, never swinging round through the south.
    const az = interpolate(from, to, k / 20).azimuth;
    expect(Math.abs(angleDiff(0, az))).toBeLessThanOrEqual(rad(10) + 1e-9);
  }
});

// --- Additional behaviour ---

test('eased: slow at both ends, monotonic in between', () => {
  const at = (t: number) => interpolate(a, b, t);
  const share = (t: number) => (at(t).tx - a.tx) / (b.tx - a.tx);
  expect(share(0.1)).toBeLessThan(0.05);
  expect(share(0.9)).toBeGreaterThan(0.95);
  expect(share(0.5)).toBeCloseTo(0.5, 6);
  for (let k = 1; k <= 50; k++) expect(share(k / 50)).toBeGreaterThanOrEqual(share((k - 1) / 50));
});

test('t outside [0, 1] stays at the ends', () => {
  expect(interpolate(a, b, -1)).toEqual(a);
  expect(interpolate(a, b, 2)).toEqual(b);
});

test('a long flight rises in the middle: zoom out, travel, zoom in', () => {
  const mid = interpolate(a, b, 0.5);
  const travel = Math.hypot(b.tx - a.tx, b.tz - a.tz);
  expect(mid.distance).toBeGreaterThan(Math.max(a.distance, b.distance));
  expect(mid.distance).toBeGreaterThanOrEqual(travel * 0.99);
  // Rises, then falls: no wobble.
  let peak = 0;
  for (let k = 1; k <= 50; k++) {
    const d = interpolate(a, b, k / 50).distance;
    const prev = interpolate(a, b, (k - 1) / 50).distance;
    if (d < prev) peak = peak || k;
    if (peak) expect(d).toBeLessThanOrEqual(prev + 1e-9);
  }
});

test('turning on the spot does not rise: distance moves straight between the ends', () => {
  const to = { ...a, azimuth: 0, distance: a.distance * 2 };
  for (let k = 0; k <= 20; k++) {
    const d = interpolate(a, to, k / 20).distance;
    expect(d).toBeGreaterThanOrEqual(a.distance - 1e-9);
    expect(d).toBeLessThanOrEqual(to.distance + 1e-9);
  }
});

test('flights between presets stay clear of the mountains without help from clamping', () => {
  for (const p of PRESET_NAMES) for (const q of PRESET_NAMES) {
    if (p === q) continue;
    const from = presetState(p, hf);
    const to = presetState(q, hf);
    for (let k = 0; k <= 100; k++) {
      const s = interpolate(from, to, k / 100);
      expect(clearance(s), `${p} -> ${q} at ${k}%`).toBeGreaterThanOrEqual(LIMITS.minClearance);
    }
  }
});

test('flight duration: 1200 ms for big moves, shorter for small ones', () => {
  expect(FLY_MS).toBe(1200);
  expect(flightDuration(a, b)).toBe(FLY_MS);
  const turn = flightDuration(a, { ...a, azimuth: a.azimuth + rad(20) });
  expect(turn).toBeLessThan(FLY_MS);
  expect(turn).toBeGreaterThanOrEqual(FLY_MS * 0.4);
  expect(flightDuration(a, a)).toBe(FLY_MS * 0.4);
});

test('flyTo steps over frames and lands exactly on the clamped goal', async () => {
  const app = new FakeApp(false, a);
  let done = false;
  const flight = flyTo(asApp(app), b).then(() => { done = true; });
  expect(isMoving(asApp(app))).toBe(true);
  app.step(0.016); // the first frame starts the clock
  expect(app.state).toEqual(a);
  const seen: CameraState[] = [];
  for (let k = 0; k < 100 && isMoving(asApp(app)); k++) { app.step(0.05); seen.push(app.camera); }
  await flight;
  expect(done).toBe(true);
  expect(app.state).toEqual(clampState(b, hf));
  expect(seen.length).toBe(Math.ceil(FLY_MS / 50));
  // In between, it really was in between, and above the ground at every step.
  const mid = seen[Math.floor(seen.length / 2)];
  expect(mid.distance).toBeGreaterThan(Math.max(a.distance, b.distance));
  for (const s of seen) expect(clearance(s)).toBeGreaterThanOrEqual(LIMITS.minClearance - 0.1);
  expect(app.subscribers).toBe(0);
});

test('flyTo honours a given duration', async () => {
  const app = new FakeApp(false, a);
  const flight = flyTo(asApp(app), b, 300);
  app.step(0);
  app.step(0.2);
  expect(isMoving(asApp(app))).toBe(true);
  app.step(0.2);
  await flight;
  expect(isMoving(asApp(app))).toBe(false);
  expect(app.state).toEqual(clampState(b, hf));
});

test('stopMotion stops a flight where it is and resolves it', async () => {
  const app = new FakeApp(false, a);
  const flight = flyTo(asApp(app), b);
  app.step(0);
  app.step(0.4);
  const here = app.camera;
  stopMotion(asApp(app));
  await flight;
  expect(isMoving(asApp(app))).toBe(false);
  app.step(0.4);
  expect(app.state).toEqual(here);
  expect(app.subscribers).toBe(0);
});

test('a new flight replaces the one in progress', async () => {
  const app = new FakeApp(false, a);
  const first = flyTo(asApp(app), b);
  app.step(0);
  app.step(0.3);
  const c = presetState('farchant', hf);
  const second = flyTo(asApp(app), c);
  await first; // resolved when replaced
  for (let k = 0; k < 100 && isMoving(asApp(app)); k++) app.step(0.05);
  await second;
  expect(app.state).toEqual(clampState(c, hf));
  expect(app.subscribers).toBe(0);
});

test('in still mode flyTo jumps', async () => {
  const app = new FakeApp(true, a);
  await flyTo(asApp(app), b);
  expect(app.state).toEqual(clampState(b, hf));
  expect(isMoving(asApp(app))).toBe(false);
  expect(app.subscribers).toBe(0);
});

test('a goal outside the limits is clamped', async () => {
  const app = new FakeApp(true, a);
  await flyTo(asApp(app), { ...b, distance: 1e9, tilt: -1 });
  expect(app.state).toEqual(clampState({ ...b, distance: 1e9, tilt: -1 }, hf));
});
