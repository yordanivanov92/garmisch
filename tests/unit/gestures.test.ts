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
  requestFrame(): void { /* every step is a frame here */ }
  onFrame(cb: (dt: number) => void): () => void {
    this.callbacks.push(cb);
    return () => { this.callbacks = this.callbacks.filter((c) => c !== cb); };
  }
  step(dt = 0.016): void {
    // A new frame: as in the browser, every callback of one frame sees the same document.timeline.currentTime.
    frameTime += dt * 1000;
    for (const cb of [...this.callbacks]) cb(dt);
    for (const cb of rafQueue.splice(0)) cb(frameTime);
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
let frameTime = 0;
beforeEach(() => {
  rafQueue = [];
  frameTime = 0;
  vi.stubGlobal('document', { timeline: { get currentTime() { return frameTime; } } });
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

/**
 * Two fingers, 160 px apart about the middle, both moving up 15 px a step (tests/e2e/gestures.spec.ts's tilt), each step
 * one touch event: both moves carry its time. frames(k) are the frames stepped after step k's first finger, before its
 * second; after(k) the frames after both. Returns the camera after every frame stepped, and at the end.
 */
function twoFingerTilt(frames: (k: number) => number, after: (k: number) => number = () => 1) {
  const app = new FakeApp(true, start);
  const el = new FakeElement();
  attachGestures(el as unknown as HTMLElement, asApp(app));
  const y = (k: number) => H / 2 + 75 - 15 * k;
  el.dispatchEvent(touch('pointerdown', 1, W / 2 - 80, y(0), 0));
  el.dispatchEvent(touch('pointerdown', 2, W / 2 + 80, y(0), 0));
  const seen: CameraState[] = [];
  const step = (n: number) => { for (let i = 0; i < n; i++) { app.step(); seen.push(app.camera); } };
  for (let k = 1; k <= 10; k++) {
    el.dispatchEvent(touch('pointermove', 1, W / 2 - 80, y(k), 16 * k));
    step(frames(k));
    el.dispatchEvent(touch('pointermove', 2, W / 2 + 80, y(k), 16 * k));
    step(after(k));
  }
  step(2);
  el.dispatchEvent(touch('pointerup', 1, W / 2 - 80, y(10), 200));
  el.dispatchEvent(touch('pointerup', 2, W / 2 + 80, y(10), 200));
  return { seen, end: app.camera };
}

// A busy browser can hand the two pointer moves of one touch event to the page with a frame between them (seen in
// Chrome under load: the same event time, an animation frame apart). The pair must not be applied half-moved: a tilt
// would then pinch and turn about a moved midpoint, and the halves do not cancel (gestures.spec's tilt moved 3 m).
test('two fingers moved in one touch event are never applied half-moved, even with a frame between their moves', () => {
  const whole = twoFingerTilt(() => 0);
  expect(whole.end.tilt).toBeLessThan(start.tilt - 0.05);
  for (const k of [1, 5, 10]) {
    const split = twoFingerTilt((j) => (j === k ? 1 : 0));
    expect(split.end, `split at step ${k}`).toEqual(whole.end);
    // and no frame drew the pair half-moved: every camera seen is one the whole run saw
    for (const s of split.seen) expect(whole.seen, `split at step ${k}`).toContainEqual(s);
  }
});

// On a phone a finger held still sends no moves: a pinch or a tilt with one finger still is applied as it comes, one
// frame late at most (while a move of the other finger could still be on its way), and nothing is left behind.
test('two fingers, one held still: the other\'s moves are applied one frame late at most, and all of them', () => {
  const run = (framesPerMove: number) => {
    const app = new FakeApp(true, start);
    const el = new FakeElement();
    attachGestures(el as unknown as HTMLElement, asApp(app));
    el.dispatchEvent(touch('pointerdown', 1, 120, 400, 0));
    el.dispatchEvent(touch('pointerdown', 2, 280, 400, 0));
    const seen: CameraState[] = [];
    for (let k = 1; k <= 8; k++) {
      el.dispatchEvent(touch('pointermove', 2, 280 + 10 * k, 400 - 5 * k, 16 * k)); // spreads and rises: zoom, turn, tilt
      for (let i = 0; i < framesPerMove; i++) app.step();
      seen.push(app.camera);
    }
    app.step();
    return { seen, end: app.camera };
  };
  const settled = run(2); // two frames after each move: each one applied before the next comes
  const live = run(1);
  expect(settled.end.distance).toBeLessThan(start.distance * 0.8);
  expect(live.end).toEqual(settled.end); // nothing stalls or is lost
  // one frame after move k, the camera is where it is with move k − 1 applied, or move k
  for (let k = 1; k < 8; k++) expect([settled.seen[k - 1], settled.seen[k]]).toContainEqual(live.seen[k]);
});

/**
 * An app that draws only when asked, as App does: setCamera and requestFrame ask for a frame (an animation frame for
 * its tick, unless one is asked for already); the tick forgets its request first, calls the frame callbacks, draws, and
 * asks for the next frame only while a motion runs (App.tick's wantsNextFrame; nothing else animates here). Animation
 * frames run in the order they were asked for, the tick's among the gesture's own, as in the browser.
 */
class OnDemandApp {
  readonly hf = hf;
  readonly still = true;
  state: CameraState;
  drawn: { frame: number; camera: CameraState }[] = [];
  private callbacks: ((dt: number) => void)[] = [];
  private tickAsked = false;
  constructor(start: CameraState) { this.state = clampState(start, hf); }
  get camera(): CameraState { return { ...this.state }; }
  setCamera(s: CameraState): void { this.state = clampState(s, hf); this.requestFrame(); }
  requestFrame(): void {
    if (this.tickAsked) return;
    this.tickAsked = true;
    requestAnimationFrame(() => this.tick());
  }
  onFrame(cb: (dt: number) => void): () => void {
    this.callbacks.push(cb);
    this.requestFrame();
    return () => { this.callbacks = this.callbacks.filter((c) => c !== cb); };
  }
  private tick(): void {
    this.tickAsked = false;
    for (const cb of [...this.callbacks]) cb(0.016);
    this.drawn.push({ frame: frameTime, camera: this.camera });
    if (isMoving(asApp(this as unknown as FakeApp))) this.requestFrame();
  }
}

/** The browser's frames for OnDemandApp: the animation frames asked for before this frame, in order; cancellable. */
function onDemandFrames() {
  let queue: { id: number; cb: FrameRequestCallback }[] = [];
  let next = 1;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { queue.push({ id: next, cb }); return next++; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { queue = queue.filter((r) => r.id !== id); });
  return () => {
    frameTime += 16;
    const due = queue;
    queue = [];
    for (const r of due) r.cb(frameTime);
  };
}

// A map at rest draws only when asked. A two-finger gesture over it, a touch event every frame, must be drawn every
// frame, one frame late at most: a held move asks the app for the frame that applies it.
for (const still of [false, true] as const) {
  test(`a two-finger gesture over a map at rest is drawn every frame, one frame late at most${still ? ', one finger held still' : ''}`, () => {
    const frame = onDemandFrames();
    const app = new OnDemandApp(start);
    const el = new FakeElement();
    attachGestures(el as unknown as HTMLElement, app as unknown as App);
    frame();
    frame();
    el.dispatchEvent(touch('pointerdown', 1, 150, 400, 0));
    el.dispatchEvent(touch('pointerdown', 2, 250, 400, 0));
    app.drawn = [];
    for (let k = 1; k <= 20; k++) {
      if (!still) el.dispatchEvent(touch('pointermove', 1, 150 - 3 * k, 400 - 2 * k, 16 * k));
      el.dispatchEvent(touch('pointermove', 2, 250 + 3 * k, 400 - 2 * k, 16 * k));
      frame();
    }
    frame();
    frame();
    const during = app.drawn.slice(0, 20);
    // a frame drawn in every frame of the gesture, each a new picture
    expect(during.map((d) => d.frame)).toEqual(Array.from({ length: 20 }, (_, i) => during[0].frame + 16 * i));
    for (let i = 1; i < 20; i++) expect(during[i].camera, `frame ${i}`).not.toEqual(during[i - 1].camera);
    // and nothing left behind: the last move is drawn, the frame after the gesture's last
    expect(app.drawn.at(-1)!.camera).toEqual(app.camera);
    expect(app.camera.distance).toBeLessThan(start.distance * 0.8);
  });
}
