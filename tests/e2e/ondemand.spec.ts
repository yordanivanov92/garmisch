import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { QUALITY } from '../../src/quality';
import {
  advanceClock, centre, cheapRaster, consoleErrors, countUploads, FULL, handClockBack, open, rasterOn, setHidden, takeClock, touchscreen,
  uploadsFrom, uploadsSince, virtualClock,
} from './helpers';

// The live loop draws only when something changed: an idle map on the table must not keep the
// phone's graphics chip busy. These tests run the live loop (not still mode).
//
// All but the first test open with still=open: the first complete frame in still mode, then the live loop (App.goLive).
// Their subject is what the loop does once open, not how it opens. The first test opens in the live loop from cold, so
// that path stays covered (as do labels', pick's and lifts' live-loop tests and failure's).
//
// Pixels are read only where a test compares the frame the loop rested on with a forced one: those tests draw with
// cheapRaster (helpers.ts) until rasterOn, before the step under test; the others read figures only and draw cheap
// throughout.

const TIME = '2026-12-21T12:30:00Z';

// The live loop in software rendering, with the trees, the buildings and the lifts in one frame: a frame of the whole
// map takes about a second, opening at medium (the first complete frame) about three minutes, a settle after a jump
// minutes more. The tests wait as long as that takes: up to SETTLE_MS for a settle, LIVE_TEST_MS for a test.
const SETTLE_MS = 450_000;
const LIVE_TEST_MS = 1_200_000;
// Every test here has a page of its own: they run in parallel across the workers (playwright.config.ts).
test.describe.configure({ mode: 'parallel', timeout: LIVE_TEST_MS });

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
  await expect.poll(() => rendersOver(page, 20), { timeout: SETTLE_MS, intervals: [0] }).toBe(0);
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
  // A cold start in the live loop (not still=open): this is the run that covers the live loop's own opening.
  await cheapRaster(page);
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
  // The page's clock in the test's hands (it runs on as real time does until moved on), so that the minute need not be
  // waited for.
  await page.clock.install();
  await cheapRaster(page);
  await open(page, { still: 'open', quality: 'low', view: 'classic' }); // no time: "Now"
  await settle(page);
  const before = await page.evaluate(() => window.__garmisch.stats().renders);
  // A minute and the clock's 10 s polling later on the page's clock, a new minute has arrived: it is drawn.
  await page.clock.fastForward(70_000);
  await expect.poll(() => page.evaluate(() => window.__garmisch.stats().renders), { timeout: 30_000 })
    .toBeGreaterThan(before);
});

// A two-finger gesture over a map at rest (a fixed time: no carrier, figure or sky moves; the lifts hidden besides) is
// drawn every frame: one touch event before each frame, both fingers moved in it, as a phone sends them. The page's own
// frames are counted (animation frames) against the frames the map drew while the fingers moved. (A move held back for
// a frame, gestures.ts, must ask the map for the frame that applies it: a map at rest draws only when asked.)
test('a two-finger gesture over a map at rest is drawn every frame', async ({ page }) => {
  await cheapRaster(page);
  await open(page, { still: 'open', quality: 'low', view: 'overview', time: TIME });
  await page.evaluate(() => window.__garmisch.showLifts(false));
  await settle(page);
  const { frames, renders } = await page.evaluate(async () => {
    const el = document.querySelector('canvas')!;
    const r = el.getBoundingClientRect();
    const [cx, cy] = [r.left + r.width / 2, r.top + r.height / 2];
    const send = (type: string, id: number, x: number, y: number, t: number) => {
      const e = new PointerEvent(type, { pointerId: id, clientX: x, clientY: y, pointerType: 'touch', isPrimary: id === 1, bubbles: true, cancelable: true });
      Object.defineProperty(e, 'timeStamp', { value: t }); // the moves of one touch event carry its time
      el.dispatchEvent(e);
    };
    // Between two frames (after one is drawn, before the next one's callbacks), as input comes.
    const betweenFrames = () => new Promise<void>((res) => requestAnimationFrame(() => setTimeout(res, 0)));
    const t0 = performance.now();
    send('pointerdown', 1, cx - 50, cy, t0);
    send('pointerdown', 2, cx + 50, cy, t0);
    await betweenFrames();
    // a slow twist about the middle (a degree a frame): no new tile is wanted, so nothing else keeps the loop going
    const at = (k: number) => {
      const a = (k * Math.PI) / 180;
      return [cx - 50 * Math.cos(a), cy - 50 * Math.sin(a), cx + 50 * Math.cos(a), cy + 50 * Math.sin(a)];
    };
    // one touch event, then its frame (its moves are held there: not counted)
    send('pointermove', 1, at(1)[0], at(1)[1], t0 + 16);
    send('pointermove', 2, at(1)[2], at(1)[3], t0 + 16);
    await betweenFrames();
    const g = window.__garmisch;
    const before = g.stats().renders;
    let frames = 0;
    for (let k = 2; k <= 21; k++) {
      send('pointermove', 1, at(k)[0], at(k)[1], t0 + 16 * k);
      send('pointermove', 2, at(k)[2], at(k)[3], t0 + 16 * k);
      await betweenFrames();
      frames++;
    }
    const renders = g.stats().renders - before;
    send('pointerup', 1, at(21)[0], at(21)[1], t0 + 400);
    send('pointerup', 2, at(21)[2], at(21)[3], t0 + 400);
    return { frames, renders };
  });
  console.log(`two-finger gesture at rest: ${renders} frames drawn in ${frames} frames`);
  expect(renders).toBe(frames);
  expect(consoleErrors(page)).toEqual([]);
});

test('with diagnostics shown the loop runs continuously, and says so; hidden again, it stops', async ({ page }) => {
  await cheapRaster(page);
  await open(page, { still: 'open', quality: 'low', view: 'overview', time: TIME, diag: '1' });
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
  await cheapRaster(page);
  await open(page, { still: 'open', quality: 'medium', view: 'overview', time: TIME });
  await settle(page);
  await rasterOn(page);
  await page.evaluate(() => window.__garmisch.flyTo('classic'));
  await expect.poll(() => page.evaluate(() => window.__garmisch.moving()), { timeout: 60_000 }).toBe(false);
  await settle(page);
  const shown = await canvasShot(page);
  // A forced render of the same state.
  await page.evaluate(() => window.__garmisch.frame());
  expect(changed(shown, await canvasShot(page))).toBe(0);
  expect((await page.evaluate(() => window.__garmisch.stats())).trees).toBeGreaterThan(0);
});

test('the last frame drawn after the trees fade back in is the settled picture', { tag: FULL }, async ({ page }) => {
  // Three settles of the whole Classic view, two of them after a 6 km jump: slow in software rendering.
  await cheapRaster(page);
  await open(page, { still: 'open', quality: 'medium', view: 'classic', time: TIME });
  await settle(page);
  const home = await page.evaluate(() => window.__garmisch.getCamera());
  // Away, out of reach of the trees, and straight back: the trees fade in again over a few frames
  // with no tile work left to keep the loop going.
  await page.evaluate((c) => window.__garmisch.setCamera({ tx: c.tx + 6000 }), home);
  await settle(page);
  await rasterOn(page);
  await page.evaluate((c) => window.__garmisch.setCamera(c), home);
  await settle(page);
  const shown = await canvasShot(page);
  await page.evaluate(() => window.__garmisch.frame());
  expect(changed(shown, await canvasShot(page))).toBe(0);
  expect((await page.evaluate(() => window.__garmisch.stats())).trees).toBeGreaterThan(0);
});

test('trees streaming in and fading in keep the loop drawing until all have arrived; then it rests with none half faded', { tag: FULL }, async ({ page }, info) => {
  // The app's clock in steps of 0.1 s, whatever a frame of software rendering takes, so that the arrivals and fades
  // (1 s and 0.4 s) are seen part way; the chunks load in real time between steps.
  await cheapRaster(page);
  await virtualClock(page);
  // From the overview (26 km out: no tree chunk is loaded) ...
  await open(page, { still: 'open', quality: 'medium', view: 'overview', time: TIME });
  await settle(page);
  await rasterOn(page);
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

test('a short pan over the forest at rest: its thinning fades keep the loop drawing until they are done; then it rests with none part way', { tag: FULL }, async ({ page }) => {
  // The app's clock in steps of 0.1 s, so the thinning's fade (0.4 s) is seen part way.
  await cheapRaster(page);
  await virtualClock(page);
  await open(page, { still: 'open', quality: 'medium', view: 'classic', time: TIME });
  await settle(page);
  await rasterOn(page);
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

test('the last frame drawn after a flick and its glide is the settled picture', { tag: FULL }, async ({ page }) => {
  await cheapRaster(page);
  await open(page, { still: 'open', quality: 'low', view: 'classic', time: TIME });
  await settle(page);
  await rasterOn(page);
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
/** The most the whole-map pan waits at a point for the terrain's tiles. */
const POINT_WAIT_MS = 6_000;

test('after a pan over the whole map, the terrain holds the preset\'s layers and no more textures, and nothing is drawn at rest', { tag: FULL }, async ({ page }) => {
  // (The forest reaches 8 km: at each of the 64 points its chunks stream in and fade in, and software rendering draws
  // the trees slowly, seconds a frame on a busy machine. A frame writes at most CARDS_MOST cards, however long it took:
  // the pan itself takes a minute or two. The look at a chairlift first adds a settle or two.)
  test.setTimeout(1_800_000);
  await cheapRaster(page);
  await open(page, { still: 'open', quality: 'medium', view: 'classic', time: TIME });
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
  // Low over a grid across the whole map, at each point until the terrain has no tile load pending and nothing fading in
  // (at most POINT_WAIT_MS; the tiles stream in real time, whatever a frame takes): the finest tiles everywhere.
  let most = 0;
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) {
      const tx = -edge.tx + (2 * edge.tx * (i + 0.5)) / 8;
      const tz = -edge.tz + (2 * edge.tz * (j + 0.5)) / 8;
      await page.evaluate((s) => window.__garmisch.setCamera(s), { tx, tz, distance: 800, tilt: 1.2 });
      await rendersOver(page, 1);
      // Until no tile load is pending and no level is fading in, twice in a row: a node splits only once its parent
      // has faded in, so between two rounds of loads nothing may be pending for a moment (frames of a fraction of a
      // second, as with cheapRaster, see that moment; frames of seconds did not).
      for (let quiet = 0, until = Date.now() + POINT_WAIT_MS; Date.now() < until;) {
        const t = await page.evaluate(() => window.__garmisch.terrainStats());
        quiet = t.pending === 0 && t.fading === 0 ? quiet + 1 : 0;
        if (quiet === 2) break;
        await page.waitForTimeout(100);
      }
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
  // Back where it started: the building meshes, rebuilt with each quality, hold their textures on the graphics chip
  // once they draw something (out here, by a corner of the map, they draw nothing).
  await page.evaluate(() => window.__garmisch.flyTo('classic', false));
  await settle(page);
  expect((await page.evaluate(() => window.__garmisch.stats())).textures, 'textures after low, high and back to medium')
    .toBe(start.s.textures);
  expect(consoleErrors(page)).toEqual([]);
});

test('tile loads and level fades keep the loop drawing until they are done; the last frame is the settled picture', { tag: FULL }, async ({ page }) => {
  await cheapRaster(page);
  await open(page, { still: 'open', quality: 'medium', view: 'classic', time: TIME });
  await settle(page);
  await rasterOn(page);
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
/**
 * The most a frame of the fly-in from the overview into Garmisch may send to the graphics chip, bytes, from the limits:
 * the cell levels a frame uploads into the buildings' meshes (UPLOAD_VERTICES_PER_FRAME's 120 000 vertices, 29 bytes
 * each and 1.9 indices of 4 bytes, and the level that crosses it: 4.4 + 0.75 MB), the terrain tiles that may arrive
 * between two frames (4 in flight, heights and normals: 1.1 MB; 2 mask tiles: 0.5 MB) and the trees' and the row
 * updates' (under 1 MB measured): about 7.5 MB. Measured: 3.4 to 4.2 MB, 6.9 MB in a loaded gate run (the tiles
 * bunched). Before the warm-up sent the buildings' meshes' buffers ahead, their first frame sent 20 to 35 MB.
 */
const FLY_IN_UPLOAD_BYTES = 8_000_000;

/**
 * The most texels one texSubImage2D call may send while the camera turns over a town at rest. What changes then goes up by
 * the row (rowUpdates.ts: the buildings' state and the batched meshes' matrices, colours and draw lists, rows of 23 to
 * 256 texels), but for the forest's arrival texture, 16 x 20. Whole, those textures are at least 23 x 23.
 */
const TURN_UPLOAD_TEXELS = 512;

/** Counts the page's texSubImage2D calls of raw data from now on, by size (width x height). */
async function texSubUploads(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __texSub: Record<string, number> };
    w.__texSub = {};
    const P = WebGL2RenderingContext.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    const f = P.texSubImage2D;
    P.texSubImage2D = function (this: unknown, ...a: unknown[]) {
      const k = `${String(a[4])}x${String(a[5])}`;
      if (a.length > 7) w.__texSub[k] = (w.__texSub[k] ?? 0) + 1;
      return f.apply(this, a);
    };
  });
}

test('building loads, uploads and fades keep the loop drawing until they are done; the last frame is the settled picture', async ({ page }) => {
  // Over Garmisch, settled facing one way, then the other, then back: the terrain and the trees hold both views. Then
  // turned round again: what the buildings do (cells arriving, fading in; the ranges growing back towards their fit
  // for the new view) is about all that keeps the loop going.
  // First the fly-in from the overview into Garmisch (the first approach to the town in this page's life).
  await cheapRaster(page);
  await countUploads(page);
  await open(page, { still: 'open', quality: 'medium', view: 'overview', time: TIME });
  await test.step('after the warm-up, the fly-in from the overview into Garmisch links no program in a frame, and no frame of it sends more than FLY_IN_UPLOAD_BYTES', async () => {
    // The programs and buffers drawn only near the towns are made ready off the frame loop after the first complete
    // frame (App's warm-up): the fly-in's frames wait for none of them.
    await page.evaluate(() => window.__garmisch.warmed());
    const before = await page.evaluate(() => window.__garmisch.stats());
    await uploadsFrom(page);
    await page.evaluate(() => window.__garmisch.flyToState({ tx: 800, tz: -2100, distance: 700, azimuth: 200 * Math.PI / 180, tilt: 30 * Math.PI / 180 }));
    await settle(page);
    const after = await page.evaluate(() => window.__garmisch.stats());
    const { frames, worst } = await uploadsSince(page);
    const b = await page.evaluate(() => window.__garmisch.buildingStats());
    console.log(`fly-in into Garmisch: programs ${before.programs} -> ${after.programs}, linked in frames ${after.frameLinks - before.frameLinks}; `
      + `${frames.length} frames sent data, the most ${(Math.max(...frames) / 1e6).toFixed(2)} MB (${JSON.stringify(worst.calls)}); buildings drawn ${b.nearDrawn + b.farDrawn}`);
    expect(b.nearDrawn + b.farDrawn, 'buildings drawn at the end of the fly-in').toBeGreaterThan(0);
    expect(after.frameLinks - before.frameLinks, 'programs linked in the fly-in\'s frames').toBe(0);
    expect(Math.max(...frames), 'bytes sent in one frame of the fly-in').toBeLessThanOrEqual(FLY_IN_UPLOAD_BYTES);
  });
  for (const deg of [200, 20, 200]) {
    await page.evaluate((a) => window.__garmisch.setCamera({ tx: 800, tz: -2100, distance: 700, azimuth: a * Math.PI / 180, tilt: 30 * Math.PI / 180 }), deg);
    await settle(page);
  }
  await rasterOn(page);
  await texSubUploads(page);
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
  const sent = await page.evaluate(() => (window as unknown as { __texSub: Record<string, number> }).__texSub);
  console.log(`the turn over Garmisch: texSubImage2D calls by size ${JSON.stringify(sent)}, ${samples.length} frames`);
  const large = Object.keys(sent).filter((k) => { const [w, h] = k.split('x').map(Number); return w * h > TURN_UPLOAD_TEXELS; });
  expect(Object.keys(sent).some((k) => k.endsWith('x1')), 'textures sent by the row').toBe(true);
  expect(large, 'textures sent whole, not by the rows that changed').toEqual([]);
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
  // The two tests by day in the live loop open the same page (the overview at low, still=open): one page, the overview
  // first, then the chairlift.
  test('by day the overview, with no carrier on screen, draws nothing at rest; by day, 400 m from a running chairlift, frames keep coming at up to 30 a second', async ({ page }) => {
    await page.clock.install({ time: DAY });
    await cheapRaster(page);
    await open(page, { still: 'open', quality: 'low', view: 'overview' });
    await test.step('by day the overview, with no carrier on screen, draws nothing at rest', () => overviewAtRest(page));
    await test.step('by day, 400 m from a running chairlift, frames keep coming at up to 30 a second', () => chairliftByDay(page));
  });

  /** By day the overview, with no carrier on screen, draws nothing at rest. */
  async function overviewAtRest(page: Page): Promise<void> {
    await settle(page);
    expect(await rendersOver(page, 60)).toBe(0);
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    expect(s.carriers).toBe(0);
    expect(s.animating).toBe(false);
  }

  /** By day, 400 m from a running chairlift, frames keep coming at up to 30 a second. */
  async function chairliftByDay(page: Page): Promise<void> {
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
  }

  test('at night, 400 m from the same chairlift, the lifts stand still and nothing is drawn at rest', async ({ page }) => {
    await page.clock.install({ time: NIGHT });
    await cheapRaster(page);
    await open(page, { still: 'open', quality: 'low' });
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

  // The two tests in still mode open the same page and look at the chairlift alike: one page, the final frame first,
  // then the carriers' time a minute later.
  test('in still mode, by day by the chairlift, one final frame is drawn and then nothing; in still mode the carriers keep the time they were first drawn at: a frame a minute later shows them where they were', async ({ page }) => {
    await page.clock.install({ time: DAY });
    await cheapRaster(page);
    await open(page, { quality: 'low', still: '1' });
    await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, CHAIRLIFT);
    await test.step('in still mode, by day by the chairlift, one final frame is drawn and then nothing', () => oneFinalFrame(page));
    await test.step('in still mode the carriers keep the time they were first drawn at: a frame a minute later shows them where they were', () => carriersKeepTheirTime(page));
  });

  /** In still mode, by day by the chairlift, one final frame is drawn and then nothing. */
  async function oneFinalFrame(page: Page): Promise<void> {
    const before = await page.evaluate(() => window.__garmisch.stats().renders);
    await settle(page);
    expect(await rendersOver(page, 60)).toBe(0);
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    expect(s.carriersInView).toBeGreaterThan(0);
    expect(s.animating).toBe(false);
    // settle() above resolved on the final, complete frame; nothing came after it.
    expect(await page.evaluate(() => window.__garmisch.stats().renders)).toBe(before);
  }

  /** In still mode the carriers keep the time they were first drawn at: a frame a minute later shows them where they were. */
  async function carriersKeepTheirTime(page: Page): Promise<void> {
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
  }
});
