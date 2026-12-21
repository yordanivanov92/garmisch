import type { Page } from '@playwright/test';
import { LIMITS, pan, presetState } from '../../src/camera/mapCamera';
import { hf } from '../unit/terrain';
import { cameraAfterFrame, centre, expect, open, test, testConsoleErrors, touchscreen } from './helpers';

// Touch input through the DevTools protocol, in still mode: there is no glide after a gesture, so
// the camera state after it is exact. Small viewports keep the software-rendered frames quick.
const DEG = Math.PI / 180;
const TWO_PI = 2 * Math.PI;
const angleDiff = (x: number, y: number) => {
  const d = (((y - x) % TWO_PI) + TWO_PI) % TWO_PI;
  return d > Math.PI ? d - TWO_PI : d;
};

// The page opens at this size (rather than being resized after it opens), so the tests can share one page.
test.use({ viewport: async ({}, use, info) => { await use(info.project.name === 'landscape' ? { width: 480, height: 360 } : { width: 360, height: 480 }); } });

test.beforeEach(async ({ map: page }, info) => {
  await open(page, { still: info.title.startsWith('live mode') ? 'open' : '1', time: '2026-12-21T12:30:00Z' });
});

test.afterEach(() => { expect(testConsoleErrors()).toEqual([]); });

const camera = (page: Page) => page.evaluate(() => window.__garmisch.getCamera());

test('one-finger drag pans', async ({ map: page }) => {
  await page.evaluate(() => window.__garmisch.setCamera({ azimuth: 0 }));
  const before = await camera(page);
  const c = centre(page);
  const touch = await touchscreen(page);
  await touch.gesture([(t) => ({ x: c.x, y: c.y - 100 + 200 * t })]);
  const after = await cameraAfterFrame(page);
  expect(after.tz).toBeLessThan(before.tz - 100); // the target moves north
  expect(after.tx).toBeCloseTo(before.tx, 6);
  expect(after.distance).toBe(before.distance);
  expect(after.azimuth).toBe(before.azimuth);
  expect(after.tilt).toBe(before.tilt);
});

test('pinch out zooms in', async ({ map: page }) => {
  const before = await camera(page);
  const c = centre(page);
  const touch = await touchscreen(page);
  const half = (t: number) => 50 + 100 * t; // 100 px apart -> 300 px apart
  await touch.gesture([(t) => ({ x: c.x - half(t), y: c.y }), (t) => ({ x: c.x + half(t), y: c.y })]);
  const after = await cameraAfterFrame(page);
  expect(after.distance / (before.distance / 3)).toBeGreaterThan(0.9);
  expect(after.distance / (before.distance / 3)).toBeLessThan(1.1);
});

test('twist rotates', async ({ map: page }) => {
  const before = await camera(page);
  const c = centre(page);
  const touch = await touchscreen(page);
  const finger = (start: number) => (t: number) => ({
    x: c.x + 100 * Math.cos(start + t * Math.PI / 2), y: c.y + 100 * Math.sin(start + t * Math.PI / 2) });
  await touch.gesture([finger(0), finger(Math.PI)], 12);
  const after = await cameraAfterFrame(page);
  // The fingers turn clockwise on screen and the map turns with them: the view turns anticlockwise.
  expect(Math.abs(angleDiff(before.azimuth, after.azimuth) - -90 * DEG)).toBeLessThan(8 * DEG);
  expect(after.distance).toBeCloseTo(before.distance, 6);
});

test('two-finger vertical drag tilts', async ({ map: page }) => {
  const before = await camera(page);
  const c = centre(page);
  const touch = await touchscreen(page);
  const finger = (dx: number) => (t: number) => ({ x: c.x + dx, y: c.y + 75 - 150 * t });
  await touch.gesture([finger(-80), finger(80)]);
  const after = await cameraAfterFrame(page);
  expect(after.tilt).toBeLessThan(before.tilt - 5 * DEG); // fingers up lower the camera
  expect(Math.abs(after.tx - before.tx)).toBeLessThan(1);
  expect(Math.abs(after.tz - before.tz)).toBeLessThan(1);
  expect(after.distance).toBeCloseTo(before.distance, 6);
});

// A busy browser can hand the page the two pointer moves of one touch event with an animation frame between them (seen
// in Chrome under load: the same event time, a frame apart; the test above then moved 3 m in 2 of 6 gate runs). The same
// drag, its two fingers' moves sent so, a frame apart at every step: it tilts, and moves nothing else.
test('two-finger vertical drag tilts, its two fingers\' moves handed over a frame apart', async ({ map: page }) => {
  const before = await camera(page);
  const c = centre(page);
  await page.evaluate(async ({ x, y }) => {
    const el = document.querySelector('canvas')!;
    const send = (type: string, id: number, cx: number, cy: number, t: number) => {
      const e = new PointerEvent(type, { pointerId: id, clientX: cx, clientY: cy, pointerType: 'touch', isPrimary: id === 1, bubbles: true, cancelable: true });
      Object.defineProperty(e, 'timeStamp', { value: t }); // the moves of one touch event carry its time
      el.dispatchEvent(e);
    };
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    const at = (k: number) => y + 75 - 15 * k;
    const t0 = performance.now();
    send('pointerdown', 1, x - 80, at(0), t0);
    send('pointerdown', 2, x + 80, at(0), t0);
    for (let k = 1; k <= 10; k++) {
      send('pointermove', 1, x - 80, at(k), t0 + 16 * k);
      await frame(); // the page's frame (the gesture's own, asked for by the move) comes between them
      send('pointermove', 2, x + 80, at(k), t0 + 16 * k);
      await frame();
    }
    send('pointerup', 1, x - 80, at(10), t0 + 200);
    send('pointerup', 2, x + 80, at(10), t0 + 200);
  }, c);
  const after = await cameraAfterFrame(page);
  expect(after.tilt).toBeLessThan(before.tilt - 5 * DEG);
  expect(Math.abs(after.tx - before.tx)).toBeLessThan(1);
  expect(Math.abs(after.tz - before.tz)).toBeLessThan(1);
  expect(after.distance).toBeCloseTo(before.distance, 6);
});

test('pinching to nothing is safe', async ({ map: page }) => {
  const c = centre(page);
  const touch = await touchscreen(page);
  const half = (t: number) => 120 * (1 - t);
  await touch.gesture([(t) => ({ x: c.x - half(t), y: c.y - half(t) }), (t) => ({ x: c.x + half(t), y: c.y + half(t) })]);
  const after = await cameraAfterFrame(page);
  for (const v of Object.values(after)) expect(Number.isFinite(v)).toBe(true);
  expect(after.distance).toBeGreaterThanOrEqual(LIMITS.minDistance);
  expect(after.distance).toBeLessThanOrEqual(LIMITS.maxDistance);
  expect(after.tilt).toBeGreaterThanOrEqual(LIMITS.minTilt);
  expect(after.tilt).toBeLessThanOrEqual(LIMITS.maxTilt);
  expect(hf.contains(after.tx, after.tz)).toBe(true);
  await page.evaluate(() => window.__garmisch.frame());
});

test('a finger landing or lifting mid-gesture does not make the map jump', async ({ map: page }) => {
  const c = centre(page);
  const touch = await touchscreen(page);
  const a = (dy: number) => ({ x: c.x - 60, y: c.y - 100 + dy });
  for (let dy = 0; dy <= 100; dy += 20) await touch.send({ 0: a(dy) });
  const panned = await cameraAfterFrame(page);
  await touch.send({ 0: a(100), 1: { x: c.x + 60, y: c.y } }); // second finger lands
  expect(await cameraAfterFrame(page)).toEqual(panned);
  for (let k = 1; k <= 3; k++) await touch.send({ 0: a(100 - 20 * k), 1: { x: c.x + 60, y: c.y - 20 * k } });
  const tilted = await cameraAfterFrame(page);
  expect(tilted.tilt).toBeLessThan(panned.tilt);
  await touch.send({ 0: a(40) }); // second finger lifts
  expect(await cameraAfterFrame(page)).toEqual(tilted);
  for (let dy = 60; dy <= 140; dy += 20) await touch.send({ 0: a(dy) }); // and the first pans on
  const after = await cameraAfterFrame(page);
  expect(after.tilt).toBe(tilted.tilt);
  expect(after.tz).not.toBe(tilted.tz);
  await touch.send({});
});

test('a cancelled touch ends the gesture cleanly', async ({ map: page }) => {
  await page.evaluate(() => window.__garmisch.setCamera({ azimuth: 0 }));
  const c = centre(page);
  const touch = await touchscreen(page);
  await touch.send({ 0: { x: c.x - 60, y: c.y }, 1: { x: c.x + 60, y: c.y } });
  await touch.send({ 0: { x: c.x - 70, y: c.y }, 1: { x: c.x + 70, y: c.y } });
  await touch.cancel();
  // A new one-finger drag pans like any other: no finger is left over from the cancelled gesture.
  const before = await cameraAfterFrame(page);
  await touch.gesture([(t) => ({ x: c.x, y: c.y - 50 + 100 * t })]);
  const after = await cameraAfterFrame(page);
  expect(after.tz).toBeLessThan(before.tz);
  expect(after.distance).toBe(before.distance);
  expect(after.tilt).toBe(before.tilt);
  expect(after.azimuth).toBe(before.azimuth);
});

test('mouse: drag pans, wheel zooms, right-drag turns and tilts', async ({ map: page }) => {
  await page.evaluate(() => window.__garmisch.setCamera({ azimuth: 0 }));
  const c = centre(page);
  let before = await camera(page);
  await page.mouse.move(c.x, c.y - 60);
  await page.mouse.down();
  await page.mouse.move(c.x, c.y + 60, { steps: 5 });
  await page.mouse.up();
  let after = await cameraAfterFrame(page);
  expect(after.tz).toBeLessThan(before.tz);
  before = after;
  await page.mouse.wheel(0, -300);
  after = await cameraAfterFrame(page);
  expect(after.distance).toBeLessThan(before.distance);
  before = after;
  await page.mouse.move(c.x - 50, c.y);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(c.x + 50, c.y - 60, { steps: 5 });
  await page.mouse.up({ button: 'right' });
  after = await cameraAfterFrame(page);
  expect(after.azimuth).not.toBe(before.azimuth);
  expect(after.tilt).toBeLessThan(before.tilt);
});

test('live mode: a quick flick glides on briefly, and a new touch stops a flight at once', async ({ map: page }) => {
  await page.evaluate(() => window.__garmisch.setCamera({ azimuth: 0 }));
  const start = await camera(page);
  const c = centre(page);
  const touch = await touchscreen(page);
  await touch.gesture([(t) => ({ x: c.x, y: c.y - 60 + 120 * t })], 4, 16); // a flick: 30 px every 16 ms
  await expect.poll(() => page.evaluate(() => window.__garmisch.moving())).toBe(false);
  const settled = await camera(page);
  // Without the glide the drag would have ended here; it went on north after the finger lifted.
  const dragOnly = pan(start, 0, 120, page.viewportSize()!.height, hf);
  expect(settled.tz).toBeLessThan(dragOnly.tz - 10);
  expect(settled.distance).toBe(start.distance);

  const goal = presetState('farchant', hf);
  const flight = page.evaluate(() => window.__garmisch.flyTo('farchant'));
  expect(await page.evaluate(() => window.__garmisch.moving())).toBe(true);
  await touch.send({ 0: c });
  await expect.poll(() => page.evaluate(() => window.__garmisch.moving())).toBe(false);
  await touch.send({});
  await flight;
  const stopped = await camera(page);
  await page.evaluate(() => window.__garmisch.frame());
  expect(await camera(page)).toEqual(stopped);
  expect(Math.hypot(stopped.tx - goal.tx, stopped.tz - goal.tz)).toBeGreaterThan(100);
});

test('live mode: lifting a map finger while a preset flight is on its way does not stop it', async ({ map: page }) => {
  const c = centre(page);
  const touch = await touchscreen(page);
  const t0 = Date.now() / 1000;
  await touch.send({ 0: c }, t0);
  for (let k = 1; k <= 3; k++) await touch.send({ 0: { x: c.x, y: c.y + 20 * k } }, t0 + 0.016 * k);
  await page.locator('#go-farchant').click(); // another finger taps a preset
  expect(await page.evaluate(() => window.__garmisch.moving())).toBe(true);
  for (let k = 4; k <= 6; k++) await touch.send({ 0: { x: c.x, y: c.y + 20 * k } }, t0 + 0.016 * k); // a flick
  await touch.send({}, t0 + 0.016 * 7);
  await expect.poll(() => page.evaluate(() => window.__garmisch.moving()), { timeout: 60_000 }).toBe(false);
  const cam = await camera(page);
  const want = presetState('farchant', hf);
  for (const k of ['tx', 'tz', 'distance', 'azimuth', 'tilt'] as const) expect(Math.abs(cam[k] - want[k]), k).toBeLessThan(1e-3);
});
