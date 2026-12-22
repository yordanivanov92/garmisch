import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { MapFeatures } from '../../src/data/formats';
import { activeIntervals, ASPECT_FREE, consoleErrors, distinctCanvasColours, open, setHidden, watchTimers } from './helpers';

// Every test here has a page of its own: they run in parallel across the workers (playwright.config.ts).
test.describe.configure({ mode: 'parallel' });

const DATA_ERROR = 'Map data could not be loaded.';
const features = JSON.parse(readFileSync(new URL('../../public/data/features.json', import.meta.url), 'utf8')) as MapFeatures;

for (const file of ['map.json', 'terrain/logic.bin', 'terrain/0/*.bin']) {
  // Aspect-free: DataError is thrown in App.create while the core data or the level-0 tiles load; the message, the hidden
  // loading box (and the rejected ready) take no viewport input.
  test(`missing ${file} shows a message`, { tag: ASPECT_FREE }, async ({ page }) => {
    await page.route(`**/data/${file}`, (r) => r.abort());
    await page.goto('/?still=1');
    await expect(page.locator('#error')).toHaveText(DATA_ERROR);
    await expect(page.locator('#loading')).toBeHidden();
  });
}

// The live loop schedules no frame before the level-0 terrain tiles are in (App.create): when they cannot be loaded,
// the start fails with the data message, as in still mode.
// Aspect-free: terrain.ready() rejects on the missing level-0 tiles before any frame; no viewport input on that path.
test('missing level-0 terrain tiles in the live loop show a message', { tag: ASPECT_FREE }, async ({ page }) => {
  await page.route('**/data/terrain/0/*.bin', (r) => r.abort());
  await page.goto('/');
  await expect(page.locator('#error')).toHaveText(DATA_ERROR);
  await expect(page.locator('#loading')).toBeHidden();
  const outcome = await page.evaluate(() => window.__garmisch.ready.then(() => 'resolved', (e: Error) => e.name + ': ' + e.message));
  expect(outcome).toMatch(/could not be loaded/);
});

// Aspect-free: the logic grid's length check fails in loadCoreData, before the canvas is sized.
test('truncated logic grid shows a message', { tag: ASPECT_FREE }, async ({ page }) => {
  await page.route('**/data/terrain/logic.bin', (r) => r.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.alloc(100) }));
  await page.goto('/?still=1');
  await expect(page.locator('#error')).toHaveText(DATA_ERROR);
  await expect(page.locator('#loading')).toBeHidden();
});

// Aspect-free: map.json's format check fails in loadCoreData, before the canvas is sized.
test('a map.json of another format shows a message', { tag: ASPECT_FREE }, async ({ page }) => {
  await page.route('**/data/map.json', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ W: 1536, H: 1792 }) }));
  await page.goto('/?still=1');
  await expect(page.locator('#error')).toHaveText(DATA_ERROR);
  await expect(page.locator('#loading')).toBeHidden();
});

// Aspect-free: getContext('webgl2') returns null in App.create before anything is sized.
test('no WebGL 2 shows a message', { tag: ASPECT_FREE }, async ({ page }) => {
  await page.addInitScript(() => {
    const g = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, t: string, ...a: unknown[]) {
      return t === 'webgl2' ? null : (g as (...args: unknown[]) => unknown).call(this, t, ...a);
    } as typeof g;
  });
  await page.goto('/?still=1');
  await expect(page.locator('#error')).toHaveText('This phone cannot show the 3D map (WebGL 2 is missing).');
  await expect(page.locator('#loading')).toBeHidden();
});

// Not aspect-free: the parts it compares before and after the loss are what the view draws.
test('recovers from a lost graphics context: every part of the scene comes back', async ({ page }) => {
  // The classic preset, where terrain, trees, buildings and lifts are all drawn; and the busyness figures, with every
  // piste busy (the live client is off: the hook is set here).
  await open(page, { still: '1', view: 'classic' });
  await page.evaluate((pistes) => window.__garmisch.setBusyness({
    at: new Date(), estimate: true, pistes: Object.fromEntries(pistes.map((id) => [id, 1])), lifts: {}, queues: {},
  }), features.pistes.map((p) => p.id));
  await page.evaluate(() => window.__garmisch.frame());
  const before = await page.evaluate(() => window.__garmisch.stats());
  // The extension is fetched while the context is alive; it cannot be fetched from a lost one.
  const ext = await page.evaluateHandle(() => document.querySelector('canvas')!.getContext('webgl2')!.getExtension('WEBGL_lose_context')!);
  await ext.evaluate(async (e) => {
    const canvas = document.querySelector('canvas')!;
    const lost = new Promise((r) => canvas.addEventListener('webglcontextlost', r, { once: true }));
    e.loseContext();
    await lost;
  });
  await expect(page.locator('#loading')).toBeVisible();
  await ext.evaluate(async (e) => {
    const canvas = document.querySelector('canvas')!;
    const restored = new Promise((r) => canvas.addEventListener('webglcontextrestored', r, { once: true }));
    e.restoreContext();
    await restored;
    await window.__garmisch.settle();
    await window.__garmisch.frame();
  });
  await expect(page.locator('#loading')).toBeHidden();
  const s = await page.evaluate(() => window.__garmisch.stats());
  expect(s.triangles).toBeGreaterThan(10_000);
  // Each part draws again what it drew before the loss (within a few percent), the trees in as many calls.
  for (const [part, was] of Object.entries(before.parts)) {
    const now = s.parts[part as keyof typeof s.parts];
    expect(was, `${part} before`).toBeGreaterThan(0);
    expect(Math.abs(now - was) / was, `${part}: ${was} triangles before, ${now} after`).toBeLessThanOrEqual(0.05);
  }
  expect(before.treeCalls).toBeGreaterThan(0);
  expect(Math.abs(s.treeCalls - before.treeCalls) / before.treeCalls, `tree calls ${before.treeCalls} before, ${s.treeCalls} after`)
    .toBeLessThanOrEqual(0.05);
  expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(4);
  expect(consoleErrors(page)).toEqual([]);
});

// Aspect-free: every frame calls drawElements for the sky dome (an indexed SphereGeometry, frustumCulled false:
// skyRig.ts), at any viewport; the failure path in App.tick takes no viewport input.
test('a frame that throws shows a message instead of hanging', { tag: ASPECT_FREE }, async ({ page }) => {
  // The test handle cannot add a frame callback, so the frame is made to throw from inside the
  // render instead: every draw fails. Callbacks and render share the same guarded path in the loop.
  await page.addInitScript(() => {
    WebGL2RenderingContext.prototype.drawElements = () => { throw new Error('draw failed'); };
  });
  await page.goto('/?still=1');
  await expect(page.locator('#error')).toHaveText('The 3D map could not start.');
  await expect(page.locator('#loading')).toBeHidden();
  const outcome = await page.evaluate(() => window.__garmisch.ready.then(() => 'resolved', (e: Error) => e.message));
  expect(outcome).toBe('draw failed');
});

// Aspect-free: as above (the dome's drawElements throws on the first frame at any viewport); the loop stops in tick.
test('in the live loop, a frame that throws stops the loop: the error is reported once, not every frame', { tag: ASPECT_FREE }, async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    const w = window as unknown as { draws: number };
    w.draws = 0;
    WebGL2RenderingContext.prototype.drawElements = () => { w.draws++; throw new Error('draw failed'); };
  });
  await page.goto('/');
  await expect(page.locator('#error')).toHaveText('The 3D map could not start.');
  await expect(page.locator('#loading')).toBeHidden();
  const draws = () => page.evaluate(() => (window as unknown as { draws: number }).draws);
  const first = await draws();
  expect(first).toBeGreaterThan(0);
  await page.waitForTimeout(1000);
  expect(await draws()).toBe(first);
  expect(errors).toHaveLength(1);
});

// Aspect-free: the test sets the viewport to 360 x 480 itself before it loads: the same test in both projects.
test('a frame that throws after start-up says the map stopped, instead of freezing silently', { tag: ASPECT_FREE }, async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    const w = window as unknown as { failDraws: boolean };
    w.failDraws = false;
    const draw = WebGL2RenderingContext.prototype.drawElements;
    WebGL2RenderingContext.prototype.drawElements = function (this: WebGL2RenderingContext, ...a: Parameters<typeof draw>) {
      if (w.failDraws) throw new Error('draw failed');
      return draw.apply(this, a);
    };
  });
  // The page runs its default modes (live and snow data on), but nothing leaves the machine: every live source is
  // offline, and the test does not depend on what one answers.
  await page.route((url) => url.hostname !== 'localhost' || url.pathname.startsWith('/dwd/'), (route) => route.abort());
  await watchTimers(page);
  await page.setViewportSize({ width: 360, height: 480 });
  await page.goto('/?diag=1');
  await page.evaluate(() => window.__garmisch.ready);
  await expect(page.locator('#error')).toBeHidden();
  expect(await activeIntervals(page)).toEqual([500, 10_000]);
  await page.evaluate(() => { (window as unknown as { failDraws: boolean }).failDraws = true; });
  await expect(page.locator('#error')).toHaveText('The 3D map stopped. Close and reopen the app.');
  await expect(page.locator('#error')).toBeVisible();
  await expect(page.locator('#loading')).toBeHidden();
  // Nothing keeps ticking once the map has stopped, not even after the app is hidden and shown.
  expect(await activeIntervals(page)).toEqual([]);
  await setHidden(page, true);
  await setHidden(page, false);
  expect(await activeIntervals(page)).toEqual([]);
  await page.waitForTimeout(1000);
  expect(errors).toEqual(['draw failed']);
});
