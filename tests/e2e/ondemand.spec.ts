import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { QUALITY } from '../../src/quality';
import { centre, consoleErrors, open, setHidden, touchscreen } from './helpers';

// The live loop draws only when something changed: an idle map on the table must not keep the
// phone's graphics chip busy. These tests run the live loop (not still mode).

const TIME = '2026-12-21T12:30:00Z';

/** Renders the app made while the page ran n animation frames. */
function rendersOver(page: Page, n: number): Promise<number> {
  return page.evaluate(async (frames) => {
    const before = window.__garmisch.stats().renders;
    for (let k = 0; k < frames; k++) await new Promise((r) => requestAnimationFrame(r));
    return window.__garmisch.stats().renders - before;
  }, n);
}

/** Waits until the map has stopped drawing by itself: 20 animation frames in a row without a render. */
async function settle(page: Page): Promise<void> {
  await expect.poll(() => rendersOver(page, 20), { timeout: 150_000, intervals: [0] }).toBe(0);
}

const canvasShot = async (page: Page) => PNG.sync.read(await page.locator('canvas').screenshot());

/** Share of pixels that differ at all between two screenshots of the same size. */
function changed(a: PNG, b: PNG): number {
  expect([a.width, a.height]).toEqual([b.width, b.height]);
  let n = 0;
  for (let o = 0; o < a.data.length; o += 4) {
    if (a.data[o] !== b.data[o] || a.data[o + 1] !== b.data[o + 1] || a.data[o + 2] !== b.data[o + 2]) n++;
  }
  return n / (a.width * a.height);
}

test('once settled, the map draws nothing until something changes; then it draws', async ({ page }) => {
  await open(page, { quality: 'low', view: 'classic', time: TIME });
  await settle(page);
  expect(await rendersOver(page, 60)).toBe(0);
  const s = await page.evaluate(() => window.__garmisch.stats());
  expect(s.loop).toBe('on demand');

  // Each trigger draws at least once, and the map settles again afterwards.
  const triggers: [string, (p: Page) => Promise<unknown>][] = [
    ['camera', (p) => p.evaluate(() => window.__garmisch.setCamera({ azimuth: window.__garmisch.getCamera().azimuth + 0.05 }))],
    ['time of day', (p) => p.evaluate(() => window.__garmisch.setTime('2026-12-21T14:00:00Z'))],
    ['clock ("Now")', (p) => p.evaluate(() => window.__garmisch.setTime(null))],
    ['quality', (p) => p.evaluate(() => window.__garmisch.setQuality('medium'))],
    ['canvas size', (p) => p.setViewportSize({ width: p.viewportSize()!.height, height: p.viewportSize()!.width })],
    ['back in view', async (p) => { await setHidden(p, true); await setHidden(p, false); }],
  ];
  for (const [name, fire] of triggers) {
    // Counted from before the trigger: its one render comes in the next frame, which may pass before another
    // round trip to the page could start counting.
    const before = await page.evaluate(() => window.__garmisch.stats().renders);
    await fire(page);
    await rendersOver(page, 5);
    expect(await page.evaluate(() => window.__garmisch.stats().renders), name).toBeGreaterThan(before);
    await settle(page);
  }
  expect(consoleErrors(page)).toEqual([]);
});

test('following the clock, the sun moves on by itself each minute', async ({ page }) => {
  test.setTimeout(240_000);
  await open(page, { quality: 'low', view: 'classic' }); // no time: "Now"
  await settle(page);
  const before = await page.evaluate(() => window.__garmisch.stats().renders);
  // Within a minute and the clock's 10 s polling, a new minute arrives and is drawn.
  await expect.poll(() => page.evaluate(() => window.__garmisch.stats().renders), { timeout: 80_000 })
    .toBeGreaterThan(before);
});

test('with diagnostics shown the loop runs continuously, and says so; hidden again, it stops', async ({ page }) => {
  await open(page, { quality: 'low', view: 'overview', time: TIME, diag: '1' });
  expect(await rendersOver(page, 10)).toBeGreaterThanOrEqual(5);
  expect((await page.evaluate(() => window.__garmisch.stats())).loop).toBe('continuous');
  await expect(page.locator('#diag [data-k="loop"]')).toHaveText('every frame while shown');
  await page.locator('#open-settings').click();
  await expect(page.locator('#settings')).toBeVisible();
  await page.locator('#diag-toggle').uncheck();
  await page.locator('#close-settings').click();
  await expect(page.locator('#settings')).toBeHidden();
  await settle(page);
  expect((await page.evaluate(() => window.__garmisch.stats())).loop).toBe('on demand');
});

test('the last frame drawn after a flight and the forest fading in is the settled picture', async ({ page }) => {
  await open(page, { quality: 'medium', view: 'overview', time: TIME });
  await settle(page);
  await page.evaluate(() => window.__garmisch.flyTo('classic'));
  await expect.poll(() => page.evaluate(() => window.__garmisch.moving()), { timeout: 60_000 }).toBe(false);
  await settle(page);
  const shown = await canvasShot(page);
  // A forced render of the same state.
  await page.evaluate(() => window.__garmisch.frame());
  expect(changed(shown, await canvasShot(page))).toBe(0);
  expect((await page.evaluate(() => window.__garmisch.stats())).trees).toBeGreaterThan(0);
});

test('the last frame drawn after the trees fade back in is the settled picture', async ({ page }) => {
  // Three settles of the whole Classic view, two of them after a 6 km jump: slow in software rendering.
  test.setTimeout(300_000);
  await open(page, { quality: 'medium', view: 'classic', time: TIME });
  await settle(page);
  const home = await page.evaluate(() => window.__garmisch.getCamera());
  // Away, out of reach of the trees, and straight back: the trees fade in again over a few frames
  // with no tile work left to keep the loop going.
  await page.evaluate((c) => window.__garmisch.setCamera({ tx: c.tx + 6000 }), home);
  await settle(page);
  await page.evaluate((c) => window.__garmisch.setCamera(c), home);
  await settle(page);
  const shown = await canvasShot(page);
  await page.evaluate(() => window.__garmisch.frame());
  expect(changed(shown, await canvasShot(page))).toBe(0);
  expect((await page.evaluate(() => window.__garmisch.stats())).trees).toBeGreaterThan(0);
});

test('the last frame drawn after a flick and its glide is the settled picture', async ({ page }) => {
  await open(page, { quality: 'low', view: 'classic', time: TIME });
  await settle(page);
  const before = await page.evaluate(() => window.__garmisch.getCamera());
  const c = centre(page);
  const touch = await touchscreen(page);
  // A quick flick: the map glides on after the finger lifts.
  await touch.gesture([(t) => ({ x: c.x, y: c.y + 150 * t })], 6, 16);
  await expect.poll(() => page.evaluate(() => window.__garmisch.moving()), { timeout: 60_000 }).toBe(false);
  await settle(page);
  const after = await page.evaluate(() => window.__garmisch.getCamera());
  expect(after).not.toEqual(before);
  const shown = await canvasShot(page);
  await page.evaluate(() => window.__garmisch.frame());
  expect(changed(shown, await canvasShot(page))).toBe(0);
});

// The terrain keeps its tiles in a fixed number of texture layers per quality (TileCache): what a
// pan leaves behind is evicted as new tiles need the room, so its memory is fixed by the preset and
// there is nothing to release at rest. Checked here: the layers are the preset's, the pan fills
// them (so eviction runs), the graphics chip holds no more textures after the pan nor after a
// quality round trip (no arrays left behind), and nothing is drawn at rest.
test('after a pan over the whole map, the terrain holds the preset\'s layers and no more textures, and nothing is drawn at rest', async ({ page }) => {
  // The look at a chairlift first adds a settle or two.
  test.setTimeout(420_000);
  await open(page, { quality: 'medium', view: 'classic', time: TIME });
  // The lifts' carriers hold their few textures on the graphics chip once they draw one (the pan below passes some):
  // a look at a chairlift first, so that they are counted from the start.
  await page.evaluate(() => window.__garmisch.setCamera({ tx: 246, tz: 1455, distance: 400, azimuth: 1.27, tilt: 0.35 }));
  await settle(page);
  expect((await page.evaluate(() => window.__garmisch.liftStats())).carriersInView).toBeGreaterThan(0);
  await page.evaluate(() => window.__garmisch.flyTo('classic', false));
  await settle(page);
  const start = await page.evaluate(() => ({ s: window.__garmisch.stats(), t: window.__garmisch.terrainStats() }));
  expect(start.t.layersCap).toBe(QUALITY.medium.terrainLayers);
  // The map's half extent: setCamera clamps the target into it.
  const edge = await page.evaluate(() => {
    window.__garmisch.setCamera({ tx: 1e7, tz: 1e7 });
    return window.__garmisch.getCamera();
  });
  // Low over a grid across the whole map, a frame or two at each point: the finest tiles everywhere.
  let most = 0;
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) {
      const tx = -edge.tx + (2 * edge.tx * (i + 0.5)) / 8;
      const tz = -edge.tz + (2 * edge.tz * (j + 0.5)) / 8;
      await page.evaluate((s) => window.__garmisch.setCamera(s), { tx, tz, distance: 800, tilt: 1.2 });
      await rendersOver(page, 2);
      most = Math.max(most, await page.evaluate(() => window.__garmisch.terrainStats().layersUsed));
    }
  }
  expect(most, 'the pan filled every layer').toBe(QUALITY.medium.terrainLayers);
  await settle(page);
  const before = await page.evaluate(() => window.__garmisch.stats().renders);
  await page.waitForTimeout(6_500);
  const rest = await page.evaluate(() => ({ s: window.__garmisch.stats(), t: window.__garmisch.terrainStats() }));
  expect(rest.s.renders, 'drawn while at rest').toBe(before);
  expect(rest.t.layersUsed).toBeLessThanOrEqual(rest.t.layersCap);
  expect(rest.t.pending).toBe(0);
  expect(rest.s.textures, 'textures after the pan').toBe(start.s.textures);
  // A quality round trip replaces the layer arrays: the old ones must be gone from the graphics chip.
  for (const q of ['low', 'high', 'medium'] as const) {
    await page.evaluate((quality) => window.__garmisch.setQuality(quality), q);
    await settle(page);
  }
  // Back where it started: the building meshes, rebuilt with each quality, hold their textures on the graphics chip
  // once they draw something (out here, by a corner of the map, they draw nothing).
  await page.evaluate(() => window.__garmisch.flyTo('classic', false));
  await settle(page);
  expect((await page.evaluate(() => window.__garmisch.stats())).textures, 'textures after low, high and back to medium')
    .toBe(start.s.textures);
  expect(consoleErrors(page)).toEqual([]);
});

test('tile loads and level fades keep the loop drawing until they are done; the last frame is the settled picture', async ({ page }) => {
  test.setTimeout(240_000);
  await open(page, { quality: 'medium', view: 'classic', time: TIME });
  await settle(page);
  const home = await page.evaluate(() => window.__garmisch.getCamera());
  // A jump far across the map, low: new tiles must load and the levels they bring fade in.
  type Sample = { renders: number; pending: number; fading: number };
  const samples: Sample[] = await page.evaluate(async (c) => {
    const g = window.__garmisch;
    g.setCamera({ ...c, tx: c.tx - 9000, tz: c.tz + 4000, distance: 1200 });
    const out: { renders: number; pending: number; fading: number }[] = [];
    let quiet = 0;
    // Until 20 animation frames in a row draw nothing (at most 3000 frames).
    for (let k = 0; k < 3000 && quiet < 20; k++) {
      await new Promise((r) => requestAnimationFrame(r));
      const t = g.terrainStats();
      const renders = g.stats().renders;
      quiet = out.length > 0 && renders === out[out.length - 1].renders ? quiet + 1 : 0;
      out.push({ renders, pending: t.pending, fading: t.fading });
    }
    return out;
  }, home);
  const busy = samples.filter((s) => s.pending > 0 || s.fading > 0).length;
  // The case is exercised: the jump brought loads and fades.
  expect(busy, 'frames with loads or fades').toBeGreaterThan(0);
  // While loads or fades were under way, no two animation frames in a row went undrawn.
  const gaps: number[] = [];
  for (let k = 1; k + 2 < samples.length; k++) {
    const s = samples[k];
    if ((s.pending > 0 || s.fading > 0) && samples[k + 2].renders === s.renders) gaps.push(k);
  }
  expect(gaps, 'busy frames followed by two undrawn ones').toEqual([]);
  // The loop came to rest only once nothing was on its way, and stays there.
  const last = samples[samples.length - 1];
  expect(last.pending).toBe(0);
  expect(last.fading).toBe(0);
  expect(await rendersOver(page, 60)).toBe(0);
  // The picture on screen is the finished one: a forced frame changes nothing.
  const shown = await canvasShot(page);
  await page.evaluate(() => window.__garmisch.frame());
  expect(changed(shown, await canvasShot(page))).toBe(0);
  expect(consoleErrors(page)).toEqual([]);
});

// Buildings (buildingView.ts): chunks arrive from the worker, cells upload a few per frame and fade in, the ranges grow
// towards the fit. Each keeps the loop drawing while it lasts, and the loop rests only on the finished picture.
test('building loads, uploads and fades keep the loop drawing until they are done; the last frame is the settled picture', async ({ page }) => {
  test.setTimeout(240_000);
  // Over Garmisch, settled facing one way, then the other, then back: the terrain and the trees hold both views. Then
  // turned round again: what the buildings do (cells arriving, fading in; the ranges growing back towards their fit
  // for the new view) is about all that keeps the loop going.
  await open(page, { quality: 'medium', view: 'overview', time: TIME });
  for (const deg of [200, 20, 200]) {
    await page.evaluate((a) => window.__garmisch.setCamera({ tx: 800, tz: -2100, distance: 700, azimuth: a * Math.PI / 180, tilt: 30 * Math.PI / 180 }), deg);
    await settle(page);
  }
  type Sample = { renders: number; busy: boolean };
  const samples: Sample[] = await page.evaluate(async () => {
    const g = window.__garmisch;
    g.setCamera({ azimuth: g.getCamera().azimuth + Math.PI });
    const out: { renders: number; busy: boolean }[] = [];
    let quiet = 0;
    for (let k = 0; k < 3000 && quiet < 20; k++) {
      await new Promise((r) => requestAnimationFrame(r));
      const b = g.buildingStats();
      const renders = g.stats().renders;
      quiet = out.length > 0 && renders === out[out.length - 1].renders ? quiet + 1 : 0;
      out.push({ renders, busy: b.pending || b.changing });
    }
    return out;
  });
  expect(samples.filter((s) => s.busy).length, 'frames with buildings on their way or fading').toBeGreaterThan(0);
  const gaps: number[] = [];
  for (let k = 1; k + 2 < samples.length; k++) {
    if (samples[k].busy && samples[k + 2].renders === samples[k].renders) gaps.push(k);
  }
  expect(gaps, 'busy frames followed by two undrawn ones').toEqual([]);
  const b = await page.evaluate(() => window.__garmisch.buildingStats());
  expect(b.pending).toBe(false);
  expect(b.changing).toBe(false);
  expect(b.nearDrawn + b.farDrawn).toBeGreaterThan(0);
  expect(await rendersOver(page, 60)).toBe(0);
  const shown = await canvasShot(page);
  await page.evaluate(() => window.__garmisch.frame());
  expect(changed(shown, await canvasShot(page))).toBe(0);
  expect(consoleErrors(page)).toEqual([]);
});

// The lifts run from 08:00 to 17:00 in Garmisch (carriers.ts OPERATING_HOURS); while the clock runs and a carrier is on
// screen they keep the loop going, at most 30 frames a second. The page's clock is set (Garmisch is an hour ahead of UTC
// in December), and the app follows it ("Now", no time given).
const DAY = '2026-12-21T10:00:00Z';         // 11:00 in Garmisch
const NIGHT = '2026-12-21T20:00:00Z';       // 21:00
const DEG = Math.PI / 180;
/** The Kandahar-Express chairlift's middle, seen across it from 400 m. */
const CHAIRLIFT = { tx: 246, tz: 1455, distance: 400, azimuth: 73 * DEG, tilt: 20 * DEG };

test.describe('lifts', () => {
  test('by day the overview, with no carrier on screen, draws nothing at rest', async ({ page }) => {
    await page.clock.install({ time: DAY });
    await open(page, { quality: 'low', view: 'overview' });
    await settle(page);
    expect(await rendersOver(page, 60)).toBe(0);
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    expect(s.carriers).toBe(0);
    expect(s.animating).toBe(false);
  });

  test('by day, 400 m from a running chairlift, frames keep coming at up to 30 a second', async ({ page }) => {
    await page.clock.install({ time: DAY });
    await open(page, { quality: 'low' });
    await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, CHAIRLIFT);
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    expect(s.carriersInView).toBeGreaterThan(0);
    expect(s.animating).toBe(true);
    // A second's worth of animation frames, timed by the page: renders keep coming, at most one per 1/30 s (and one
    // early by up to the pacing's slack).
    const { renders, ms } = await page.evaluate(async () => {
      const before = window.__garmisch.stats().renders;
      const t0 = performance.now();
      for (let k = 0; k < 60; k++) await new Promise((r) => requestAnimationFrame(r));
      return { renders: window.__garmisch.stats().renders - before, ms: performance.now() - t0 };
    });
    console.log(`chairlift by day: ${renders} renders in ${ms.toFixed(0)} ms`);
    expect(renders).toBeGreaterThanOrEqual(5);
    expect(renders).toBeLessThanOrEqual(Math.ceil((ms / 1000) * 30) + 2);
    expect(consoleErrors(page)).toEqual([]);
  });

  test('at night, 400 m from the same chairlift, the lifts stand still and nothing is drawn at rest', async ({ page }) => {
    await page.clock.install({ time: NIGHT });
    await open(page, { quality: 'low' });
    await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, CHAIRLIFT);
    await settle(page);
    // Nothing is drawn at rest, but the sun's step when the clock turns a minute (settings.ts followClock) if it does.
    const minute = () => page.evaluate(() => Math.floor(Date.now() / 60_000));
    const m0 = await minute();
    const renders = await rendersOver(page, 60);
    expect(renders).toBeLessThanOrEqual((await minute()) === m0 ? 0 : 1);
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    expect(s.carriersInView).toBeGreaterThan(0);
    expect(s.animating).toBe(false);
  });

  test('in still mode, by day by the chairlift, one final frame is drawn and then nothing', async ({ page }) => {
    await page.clock.install({ time: DAY });
    await open(page, { quality: 'low', still: '1' });
    await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, CHAIRLIFT);
    const before = await page.evaluate(() => window.__garmisch.stats().renders);
    await settle(page);
    expect(await rendersOver(page, 60)).toBe(0);
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    expect(s.carriersInView).toBeGreaterThan(0);
    expect(s.animating).toBe(false);
    // settle() above resolved on the final, complete frame; nothing came after it.
    expect(await page.evaluate(() => window.__garmisch.stats().renders)).toBe(before);
  });

  test('in still mode the carriers keep the time they were first drawn at: a frame a minute later shows them where they were', async ({ page }) => {
    await page.clock.install({ time: DAY });
    await open(page, { quality: 'low', still: '1' });
    await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, CHAIRLIFT);
    const first = await page.evaluate(() => window.__garmisch.liftStats());
    expect(first.carriersInView).toBeGreaterThan(0);
    // A minute on, the camera moves and comes back: two more frames, drawn at the page's later time.
    await page.clock.runFor(60_000);
    for (const azimuth of [CHAIRLIFT.azimuth + 2 * DEG, CHAIRLIFT.azimuth]) {
      await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, { ...CHAIRLIFT, azimuth });
    }
    const later = await page.evaluate(() => window.__garmisch.liftStats());
    expect(later.clock).toBe(first.clock);
    expect(later.carriersInView).toBe(first.carriersInView);
    expect(later.triangles).toBe(first.triangles);
  });
});
