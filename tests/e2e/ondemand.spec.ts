import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { QUALITY } from '../../src/quality';
import { advanceClock, centre, consoleErrors, handClockBack, open, setHidden, takeClock, touchscreen, virtualClock } from './helpers';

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
    await fire(page);
    expect(await rendersOver(page, 5), name).toBeGreaterThan(0);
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

test('trees streaming in and fading in keep the loop drawing until all have arrived; then it rests with none half faded', async ({ page }, info) => {
  // The app's clock in steps of 0.1 s, whatever a frame of software rendering takes, so that the arrivals and fades
  // (1 s and 0.4 s) are seen part way; the chunks load in real time between steps.
  await virtualClock(page);
  // From the overview (26 km out: no tree chunk is loaded) ...
  await open(page, { quality: 'medium', view: 'overview', time: TIME });
  await settle(page);
  expect((await page.evaluate(() => window.__garmisch.forestStats())).chunks).toBe(0);
  await takeClock(page);
  // ... down to 400 m over the Kreuzeck forest: chunks load and arrive, trees thin and fade, and change level.
  await page.evaluate(() => window.__garmisch.setCamera({ tx: -210.9, tz: 1994.4, distance: 400, azimuth: 3.4907, tilt: 0.6109 }));
  const advance = () => advanceClock(page, 100);
  let sawArriving = false;
  let sawFade = false;
  let sawLevelFade = false;
  let steps = 0;
  let idle = 0;
  for (;;) {
    await page.waitForTimeout(30);
    const before = await page.evaluate(() => window.__garmisch.forestStats());
    const asked = await advance();
    // While the trees fade, the loop asks for every frame; it may wait without drawing only for data to come in.
    if (before.arriving > 0 || before.lagging || before.partial > 0) expect(asked, 'a fade in progress asks for the next frame').toBeGreaterThan(0);
    idle = asked > 0 ? 0 : idle + 1;
    expect(idle, 'the loop sleeps for good while the forest is still changing').toBeLessThan(200);
    steps++;
    const f = await page.evaluate(() => window.__garmisch.forestStats());
    if (f.arriving > 0) sawArriving = true;
    if (f.lagging) sawFade = true;
    if (f.partial > 0) sawLevelFade = true;
    if (!f.pending && !f.changing && f.trees > 0) break;
    expect(steps).toBeLessThan(3000);
  }
  console.log(`after ${steps} frames of 0.1 s, seen part way: chunks arriving ${sawArriving}, thinning fading ${sawFade}, trees changing level ${sawLevelFade}`);
  // The case is exercised: chunks were seen part way through arriving, and (held upright, where the nearest trees are
  // planned) trees part way between two levels. (Coming down from the overview, where no tree shows, the thinning
  // starts from the reach it finds: there is nothing to fade from, so a thinning fade is not looked for.)
  expect(sawArriving).toBe(true);
  if (info.project.name === 'portrait') expect(sawLevelFade).toBe(true);
  // What it rests on has nothing part way: no chunk arriving, no thinning fade, no tree between two levels ...
  const f = await page.evaluate(() => window.__garmisch.forestStats());
  expect(f).toMatchObject({ pending: false, changing: false, arriving: 0, partial: 0, lagging: false });
  expect(f.trees).toBeGreaterThan(1000);
  // (Held upright the nearest trees are large enough to be planned; turned, 412 px tall, none is.)
  if (info.project.name === 'portrait') expect(f.planned).toBeGreaterThan(0);
  // ... and the loop sleeps: once the rest of the map is done too (the terrain's last tiles), no frame is asked for,
  // however long the clock runs, and the forest is still at rest.
  for (let k = 0; ; k++) {
    await page.waitForTimeout(30);
    if ((await advance()) === 0) break;
    expect(k).toBeLessThan(300);
  }
  const renders = await page.evaluate(() => window.__garmisch.stats().renders);
  for (let k = 0; k < 20; k++) expect(await advance()).toBe(0);
  expect(await page.evaluate(() => window.__garmisch.stats().renders)).toBe(renders);
  expect(await page.evaluate(() => window.__garmisch.forestStats())).toMatchObject({ changing: false, partial: 0, arriving: 0 });
  // Back on the real clock: a second later still nothing drawn, and the frame it rests on is the settled picture.
  await handClockBack(page);
  await page.waitForTimeout(1000);
  expect(await rendersOver(page, 20)).toBe(0);
  const shown = await canvasShot(page);
  await page.evaluate(() => window.__garmisch.frame());
  expect(changed(shown, await canvasShot(page))).toBe(0);
  expect(consoleErrors(page)).toEqual([]);
});

test('a short pan over the forest at rest: its thinning fades keep the loop drawing until they are done; then it rests with none part way', async ({ page }) => {
  test.setTimeout(600_000);
  // The app's clock in steps of 0.1 s, so the thinning's fade (0.4 s) is seen part way.
  await virtualClock(page);
  await open(page, { quality: 'medium', view: 'classic', time: TIME });
  await settle(page);
  await takeClock(page);
  const advance = () => advanceClock(page, 100);
  // To 400 m over the Kreuzeck forest, and on until the forest there rests.
  const home = { tx: -210.9, tz: 1994.4, distance: 400, azimuth: 3.4907, tilt: 0.6109 };
  await page.evaluate((c) => window.__garmisch.setCamera(c), home);
  for (let k = 0; ; k++) {
    await page.waitForTimeout(30);
    await advance();
    const f = await page.evaluate(() => window.__garmisch.forestStats());
    if (!f.pending && !f.changing) break;
    expect(k).toBeLessThan(3000);
  }
  expect((await page.evaluate(() => window.__garmisch.forestStats())).trees).toBeGreaterThan(1000);
  // A short pan, 150 m in three frames: the eye of FADE_S ago lags the eye, and the trees about the reach fade.
  let sawFade = false;
  for (let k = 1; k <= 3; k++) {
    await page.evaluate((c) => window.__garmisch.setCamera(c), { ...home, tx: home.tx + 50 * k });
    await page.waitForTimeout(30);
    expect(await advance(), 'a frame of the pan is drawn').toBeGreaterThan(0);
    if ((await page.evaluate(() => window.__garmisch.forestStats())).lagging) sawFade = true;
  }
  expect(sawFade, 'the thinning fades after the pan').toBe(true);
  // While it fades the loop asks for every frame; then it rests with no tree part way.
  for (let k = 0; ; k++) {
    await page.waitForTimeout(30);
    const before = await page.evaluate(() => window.__garmisch.forestStats());
    const asked = await advance();
    if (before.lagging) expect(asked, 'a thinning fade in progress asks for the next frame').toBeGreaterThan(0);
    const f = await page.evaluate(() => window.__garmisch.forestStats());
    if (!f.pending && !f.changing) break;
    expect(k).toBeLessThan(3000);
  }
  expect(await page.evaluate(() => window.__garmisch.forestStats())).toMatchObject({ changing: false, lagging: false, partial: 0, arriving: 0 });
  for (let k = 0; ; k++) {
    await page.waitForTimeout(30);
    if ((await advance()) === 0) break;
    expect(k).toBeLessThan(300);
  }
  const renders = await page.evaluate(() => window.__garmisch.stats().renders);
  for (let k = 0; k < 10; k++) expect(await advance()).toBe(0);
  expect(await page.evaluate(() => window.__garmisch.stats().renders)).toBe(renders);
  await handClockBack(page);
  const shown = await canvasShot(page);
  await page.evaluate(() => window.__garmisch.frame());
  expect(changed(shown, await canvasShot(page))).toBe(0);
  expect(consoleErrors(page)).toEqual([]);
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
  // (The forest reaches 8 km: at each of the 64 points its chunks stream in and fade in, and software rendering draws
  // the trees slowly, seconds a frame on a busy machine. A frame writes at most CARDS_MOST cards, however long it took:
  // the pan itself takes a minute or two.)
  test.setTimeout(600_000);
  await open(page, { quality: 'medium', view: 'classic', time: TIME });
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
  // A quality round trip replaces the layer arrays: the old ones must be gone from the graphics chip. (Back at the view
  // it started from, with its forest: over the last point's forest, of 90,000 trees, each quality writes its cards
  // afresh at most CARDS_MOST a frame, and a frame there takes 7 to 20 s in software at high, minutes in all.)
  await page.evaluate(() => window.__garmisch.flyTo('classic', false));
  await settle(page);
  for (const q of ['low', 'high', 'medium'] as const) {
    await page.evaluate((quality) => window.__garmisch.setQuality(quality), q);
    await settle(page);
  }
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
