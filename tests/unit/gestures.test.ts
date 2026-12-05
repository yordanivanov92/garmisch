import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { App } from '../../src/app';
import { flyTo, isMoving } from '../../src/camera/flyTo';
import { attachGestures } from '../../src/camera/gestures';
import { clampState, pan, presetState, type CameraState } from '../../src/camera/mapCamera';
import { hf } from './terrain';

// Gestures driven by hand: a stand-in element receives pointer events, and frames are stepped one
// at a time. As in the browser, the gesture's own animation-frame callback runs after the app's
// frame callbacks of the same frame.

const W = 400;
const H = 800;

class FakeElement extends EventTarget {
  readonly clientWidth = W;
  readonly clientHeight = H;
  getBoundingClientRect() { return { left: 0, top: 0, width: W, height: H }; }
  setPointerCapture() {}
}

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
  step(dt = 0.016): void {
    for (const cb of [...this.callbacks]) cb(dt);
    for (const cb of rafQueue.splice(0)) cb(0);
  }
  get subscribers(): number { return this.callbacks.length; }
}

const asApp = (f: FakeApp) => f as unknown as App;

/** A touch pointer event at (x, y) at time t (ms). */
function touch(type: string, id: number, x: number, y: number, t: number): Event {
  const e = new Event(type, { cancelable: true });
  Object.assign(e, { pointerId: id, clientX: x, clientY: y, pointerType: 'touch', button: 0 });
  Object.defineProperty(e, 'timeStamp', { value: t });
  return e;
}

let rafQueue: FrameRequestCallback[] = [];
beforeEach(() => {
  rafQueue = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => rafQueue.push(cb));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { rafQueue[id - 1] = () => {}; });
});
afterEach(() => { vi.unstubAllGlobals(); });

const start = clampState({ ...presetState('overview', hf), azimuth: 0 }, hf);
const goal = presetState('farchant', hf);

/** Runs frames until nothing moves the camera any more (at most 200). */
function settle(app: FakeApp): void {
  for (let k = 0; k < 200 && isMoving(asApp(app)); k++) app.step(0.05);
}

test('a quick flick glides on after the finger lifts (live mode)', () => {
  const app = new FakeApp(false, start);
  const el = new FakeElement();
  attachGestures(el as unknown as HTMLElement, asApp(app));
  el.dispatchEvent(touch('pointerdown', 1, 200, 300, 0));
  for (let k = 1; k <= 4; k++) el.dispatchEvent(touch('pointermove', 1, 200, 300 + 30 * k, 16 * k));
  el.dispatchEvent(touch('pointerup', 1, 200, 420, 80));
  const dragOnly = pan(start, 0, 120, H, hf);
  expect(app.state).toEqual(dragOnly);
  expect(isMoving(asApp(app))).toBe(true);
  settle(app);
  expect(app.state.tz).toBeLessThan(dragOnly.tz - 10);
});

test('a flight started while a finger is on the map wins; that gesture moves nothing until every finger lifts', async () => {
  const app = new FakeApp(false, start);
  const el = new FakeElement();
  attachGestures(el as unknown as HTMLElement, asApp(app));
  el.dispatchEvent(touch('pointerdown', 1, 200, 300, 0));
  el.dispatchEvent(touch('pointermove', 1, 200, 320, 16));
  app.step();
  const flight = flyTo(asApp(app), goal); // a preset button tapped with another finger
  for (let k = 1; k <= 5; k++) {
    el.dispatchEvent(touch('pointermove', 1, 200, 320 + 20 * k, 16 + 16 * k)); // the map finger keeps moving
    app.step(0.05);
  }
  settle(app);
  await flight;
  expect(app.state).toEqual(clampState(goal, hf)); // nothing fought the flight
  // The finger, still down, keeps moving after the landing: still ignored.
  el.dispatchEvent(touch('pointermove', 1, 200, 430, 2000));
  app.step();
  expect(app.state).toEqual(clampState(goal, hf));
  el.dispatchEvent(touch('pointerup', 1, 200, 430, 3000));
  expect(isMoving(asApp(app))).toBe(false);
  expect(app.state).toEqual(clampState(goal, hf));
  // The next gesture pans as usual.
  el.dispatchEvent(touch('pointerdown', 1, 200, 300, 4000));
  el.dispatchEvent(touch('pointermove', 1, 200, 310, 4016));
  app.step();
  expect(app.state).toEqual(pan(clampState(goal, hf), 0, 10, H, hf));
});

test('slow frames: a late move of the gesture, applied after the flight has landed, does not pan off the preset', async () => {
  const app = new FakeApp(false, start);
  const el = new FakeElement();
  attachGestures(el as unknown as HTMLElement, asApp(app));
  el.dispatchEvent(touch('pointerdown', 1, 200, 300, 0));
  for (let k = 1; k <= 3; k++) el.dispatchEvent(touch('pointermove', 1, 200, 300 + 20 * k, 16 * k));
  app.step();
  const flight = flyTo(asApp(app), goal); // another finger taps a preset
  app.step(0.05); // the flight starts; the map finger's movement so far is dropped
  // One long frame, as on a slow device: the 1.2 s flight lands within it.
  app.step(2);
  await flight;
  expect(isMoving(asApp(app))).toBe(false);
  // The flick's last move is only applied now, after the landing; the finger then lifts.
  el.dispatchEvent(touch('pointermove', 1, 200, 380, 64));
  app.step();
  el.dispatchEvent(touch('pointerup', 1, 200, 380, 80));
  settle(app);
  expect(app.state).toEqual(clampState(goal, hf));
});

test('lifting a map finger during a flight neither cancels the flight nor glides', async () => {
  const app = new FakeApp(false, start);
  const el = new FakeElement();
  attachGestures(el as unknown as HTMLElement, asApp(app));
  el.dispatchEvent(touch('pointerdown', 1, 200, 300, 0));
  for (let k = 1; k <= 3; k++) el.dispatchEvent(touch('pointermove', 1, 200, 300 + 30 * k, 16 * k));
  app.step();
  const flight = flyTo(asApp(app), goal);
  app.step(0.05);
  for (let k = 4; k <= 6; k++) el.dispatchEvent(touch('pointermove', 1, 200, 300 + 30 * k, 16 * k)); // a flick
  el.dispatchEvent(touch('pointerup', 1, 200, 480, 112));
  expect(isMoving(asApp(app))).toBe(true); // still the flight
  settle(app);
  await flight;
  expect(app.state).toEqual(clampState(goal, hf));
});

test('in still mode a jump while a finger is down also wins over the movement before it', async () => {
  const app = new FakeApp(true, start);
  const el = new FakeElement();
  attachGestures(el as unknown as HTMLElement, asApp(app));
  el.dispatchEvent(touch('pointerdown', 1, 200, 300, 0));
  el.dispatchEvent(touch('pointermove', 1, 200, 340, 16)); // not yet applied
  await flyTo(asApp(app), goal); // jumps
  app.step();
  expect(app.state).toEqual(clampState(goal, hf));
  el.dispatchEvent(touch('pointerup', 1, 200, 340, 32));
  expect(app.state).toEqual(clampState(goal, hf));
});

test('detach stops a glide in progress but not a flight', () => {
  const app = new FakeApp(false, start);
  const el = new FakeElement();
  const detach = attachGestures(el as unknown as HTMLElement, asApp(app));
  el.dispatchEvent(touch('pointerdown', 1, 200, 300, 0));
  for (let k = 1; k <= 4; k++) el.dispatchEvent(touch('pointermove', 1, 200, 300 + 30 * k, 16 * k));
  el.dispatchEvent(touch('pointerup', 1, 200, 420, 80));
  expect(isMoving(asApp(app))).toBe(true);
  detach();
  expect(isMoving(asApp(app))).toBe(false);
  expect(app.subscribers).toBe(0);
  const here = app.camera;
  app.step();
  expect(app.state).toEqual(here);

  // A flight that replaced a glide a moment ago is not stopped either.
  const app2 = new FakeApp(false, start);
  const el2 = new FakeElement();
  const detach2 = attachGestures(el2 as unknown as HTMLElement, asApp(app2));
  el2.dispatchEvent(touch('pointerdown', 1, 200, 300, 0));
  for (let k = 1; k <= 4; k++) el2.dispatchEvent(touch('pointermove', 1, 200, 300 + 30 * k, 16 * k));
  el2.dispatchEvent(touch('pointerup', 1, 200, 420, 80));
  expect(isMoving(asApp(app2))).toBe(true); // gliding
  void flyTo(asApp(app2), goal);
  detach2();
  expect(isMoving(asApp(app2))).toBe(true); // flying
});

test('after detach, pointer events do nothing', () => {
  const app = new FakeApp(false, start);
  const el = new FakeElement();
  attachGestures(el as unknown as HTMLElement, asApp(app))();
  el.dispatchEvent(touch('pointerdown', 1, 200, 300, 0));
  el.dispatchEvent(touch('pointermove', 1, 200, 400, 16));
  el.dispatchEvent(touch('pointerup', 1, 200, 400, 32));
  app.step();
  expect(app.state).toEqual(start);
});
