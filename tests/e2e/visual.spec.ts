import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { ROOT } from '../fixtures/makeFixtures';
import { consoleErrors, distinctCanvasColours, expect, FULL, open, test } from './helpers';
import { openView } from './views';

// Visual baselines: a fixed winter noon, medium quality, still mode, the projects' fixed viewports.
// Regenerate with: npx playwright test tests/e2e/visual.spec.ts --update-snapshots --trace off
// VISUAL_POST=target runs the looks through the post chain's fallback path instead of the copy.

/**
 * How close a look must stay to its baseline. The software renderer draws the same picture on
 * every run, so this only absorbs noise: a pixel counts as changed when its colour moves by about
 * 5% (YIQ distance), and at most 0.3% of the pixels may change. Turning post off, dropping the
 * trees or moving the camera fails it.
 */
const LOOK = { threshold: 0.05, maxDiffPixelRatio: 0.003, stylePath: resolve(ROOT, 'tests/e2e/looks.css') };
/** At night every colour is dark, so the same visible change moves it less: a tighter threshold. */
const NIGHT_LOOK = { ...LOOK, threshold: 0.02 };
const forced: Record<string, string> = process.env.VISUAL_POST ? { post: process.env.VISUAL_POST } : {};

/** Collects the graphics driver's complaints (GL_INVALID_...), which the browser logs as warnings, not errors. */
function watchGl(page: Page): string[] {
  const complaints: string[] = [];
  page.on('console', (m) => { if (m.text().includes('GL_INVALID')) complaints.push(m.text()); });
  return complaints;
}

/** Pixels of a screenshot as brightness (mean of red, green and blue), row by row. */
function brightness(png: PNG): Float64Array {
  const out = new Float64Array(png.width * png.height);
  for (let i = 0; i < out.length; i++) out[i] = (png.data[i * 4] + png.data[i * 4 + 1] + png.data[i * 4 + 2]) / 3;
  return out;
}

// --- From the brief ---

for (const v of ['overview', 'classic', 'zugspitze', 'farchant'])
  test(`look ${v}`, async ({ map: page }) => { await open(page, { still: '1', quality: 'medium', view: v, time: '2026-12-21T12:30:00Z', ...forced });
    await page.evaluate(() => window.__garmisch.frame()); await expect(page).toHaveScreenshot(`${v}.png`, LOOK); });

// The review views of the real map (views.ts) at medium, noon: the Kandahar close up, the town, the Eibsee and the tracks
// at Farchant (the classic preset at night is below); and the overview at low quality, without post.
for (const v of ['classic-close', 'town', 'eibsee', 'farchant-tracks'])
  test(`look ${v}`, async ({ map: page }) => { await openView(page, open, v, { quality: 'medium', time: '2026-12-21T12:30:00Z', ...forced });
    await page.evaluate(() => window.__garmisch.frame()); await expect(page).toHaveScreenshot(`${v}.png`, LOOK); });

test.describe('at a phone\'s pixel density', () => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test.use({ deviceScaleFactor: 2.625 });
  test('the overview at device scale 2.625 looks as at scale 1: no trees, only the tint', async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'the phone held upright');
    await open(page, { still: '1', quality: 'medium', view: 'overview', time: '2026-12-21T12:30:00Z' });
    await page.evaluate(() => window.__garmisch.frame());
    const s = await page.evaluate(() => window.__garmisch.stats());
    expect(s.trees).toBe(0);
    expect(s.pixels).toBeGreaterThan(412 * 915 * 2); // really drawn at the phone's density
    // Compared at CSS size, so the baseline stays small.
    await expect(page).toHaveScreenshot('overview-dsf2.625.png', { ...LOOK, scale: 'css' });
  });
});

test('night is readable', async ({ map: page }) => {
  await open(page, { still: '1', quality: 'medium', view: 'classic', time: '2026-12-21T22:00:00Z', ...forced });
  const png = PNG.sync.read(await page.locator('canvas').screenshot());
  const b = brightness(png);
  // The lower two thirds of the screen: the terrain, not the sky.
  const values = b.subarray(Math.floor(png.height / 3) * png.width);
  const mean = values.reduce((a, v) => a + v, 0) / values.length;
  const sd = Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length);
  expect(mean).toBeGreaterThan(40);
  expect(mean).toBeLessThan(150);
  expect(sd).toBeGreaterThan(12); // terrain shapes visible
  await expect(page).toHaveScreenshot('classic-night.png', NIGHT_LOOK);
});

test.describe(() => {
  // Pages of their own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  // "look overview at low quality" opens the same page but for the view (low, still, 12:30): its look first, from the page
  // as it opened at the overview; then the jump to the classic preset (as the shared map page's looks do) and this test.
  test('look overview at low quality; low quality renders without post', async ({ page }) => {
    const gl = watchGl(page);
    await open(page, { still: '1', quality: 'low', view: 'overview', time: '2026-12-21T12:30:00Z' });
    await test.step('look overview at low quality', async () => {
      await page.evaluate(() => window.__garmisch.frame());
      await expect(page).toHaveScreenshot('overview-low.png', LOOK);
    });
    await page.evaluate(() => window.__garmisch.flyTo('classic', false));
    await page.evaluate(() => window.__garmisch.settle());
    const s = await page.evaluate(() => window.__garmisch.stats());
    expect(s.post).toBe(null);
    expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(8);
    expect(consoleErrors(page)).toEqual([]);
    expect(gl).toEqual([]);
  });

  // --- The post chain follows the canvas ---

  /** Switches the quality and settles; asserts that no frame linked a program on the way. */
  async function switchQuality(page: Page, q: 'low' | 'medium' | 'high') {
    const before = (await page.evaluate(() => window.__garmisch.stats())).frameLinks;
    await page.evaluate((quality) => { window.__garmisch.setQuality(quality); return window.__garmisch.frame(); }, q);
    await page.evaluate(() => window.__garmisch.settle());
    const after = await page.evaluate(() => window.__garmisch.stats());
    expect(after.frameLinks - before, `programs linked in frames by the switch to ${q}`).toBe(0);
    return after;
  }

  test('medium quality renders through post; switching to low turns it off, and back on through high; no switch links a program in a frame', async ({ page }) => {
    const gl = watchGl(page);
    await open(page, { still: '1', quality: 'medium', view: 'classic', time: '2026-12-21T12:30:00Z' });
    const on = await page.evaluate(() => window.__garmisch.stats());
    expect(on.post).toBe('copy'); // the test browser's canvas is antialiased, so the copy path
    expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(8);
    // A quality change makes what the new quality draws (the post chain coming back on, the new trees' programs) ready
    // before any frame draws with it: no frame links a program, through medium -> low -> high -> medium.
    const switchTo = (q: 'low' | 'medium' | 'high') => switchQuality(page, q);
    // Quality low turns it off: the same scene without the three post passes.
    expect((await switchTo('low')).post).toBe(null);
    expect((await switchTo('high')).post).toBe('copy');
    await switchTo('medium');
    await page.evaluate(() => window.__garmisch.frame());
    const again = await page.evaluate(() => window.__garmisch.stats());
    expect(again.post).toBe('copy');
    expect(again).toMatchObject({ triangles: on.triangles, calls: on.calls });
    expect(consoleErrors(page)).toEqual([]);
    expect(gl).toEqual([]);
  });

  test('the fallback path draws the same picture as the copy path', async ({ page }) => {
    const gl = watchGl(page);
    await open(page, { still: '1', quality: 'medium', view: 'classic', time: '2026-12-21T12:30:00Z', post: 'target' });
    await page.evaluate(() => window.__garmisch.frame());
    const s = await page.evaluate(() => window.__garmisch.stats());
    expect(s.post).toBe('target');
    // The scene goes into the pipeline's own multisampled target instead of the screen; the
    // picture must match the copy path's baseline as closely as the baseline matches itself.
    await expect(page).toHaveScreenshot('classic.png', LOOK);
    // Low and back: no frame links a program. The scene's target is drawn into as the screen is (an output surface,
    // pipeline.ts makeSceneTarget), so its programs are the screen's: post going off makes none for the scene, and post
    // coming back on makes the chain's own again, not a dozen more for the scene that no frame would draw with.
    expect((await switchQuality(page, 'low')).post).toBe(null);
    const back = await switchQuality(page, 'medium');
    expect(back.post).toBe('target');
    expect(back.programs - s.programs, 'programs added by the way to low and back').toBeLessThan(5);
    expect(consoleErrors(page)).toEqual([]);
    expect(gl).toEqual([]);
  });

  /** Share of pixels whose brightness differs by more than 24 of 255 between two same-sized screenshots. */
  function differing(a: PNG, b: PNG): number {
    expect([a.width, a.height]).toEqual([b.width, b.height]);
    const x = brightness(a);
    const y = brightness(b);
    let n = 0;
    for (let i = 0; i < x.length; i++) if (Math.abs(x[i] - y[i]) > 24) n++;
    return n / x.length;
  }

  test('turning the phone: the post chain follows the canvas, sharp and filling it, never black in between', { tag: FULL }, async ({ page, browser }, info) => {
    // Three cold pages and a turn there and back: about 1.5 min alone, 2.0 to 2.5 with four workers running, and once over
    // the 3 min limit under more load than that.
    test.slow();
    const gl = watchGl(page);
    const params = { still: '1', quality: 'medium', view: 'classic', time: '2026-12-21T12:30:00Z' };
    await open(page, params);
    const start = page.viewportSize()!;
    const turned = { width: start.height, height: start.width };
    const shot = async (p: Page) => PNG.sync.read(await p.locator('canvas').screenshot());

    // The same view opened fresh at each size, for reference.
    const fresh: Record<string, PNG> = {};
    for (const size of [turned, start]) {
      const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: 1 });
      const p = await ctx.newPage();
      await open(p, params);
      fresh[`${size.width}x${size.height}`] = await shot(p);
      await ctx.close();
    }

    for (const size of [turned, start]) {
      // What the canvas holds when the browser is about to show it after the turn: read in the
      // layout step that reports the new size. By then the window's resize event has fired and the
      // frame it asked for has been drawn at the new size; resizing clears a canvas, so if nothing
      // had drawn the map at the new size before the browser shows it, this would be black.
      await page.evaluate(() => new Promise<void>((ready) => {
        const host = document.getElementById('map')!;
        const canvas = document.querySelector('canvas')!;
        let initial = true;
        (window as unknown as { afterTurn: Promise<{ mean: number; width: number; height: number }> }).afterTurn = new Promise((done) => {
          const ro = new ResizeObserver(() => {
            if (initial) { initial = false; ready(); return; }
            ro.disconnect();
            const copy = document.createElement('canvas');
            copy.width = canvas.width;
            copy.height = canvas.height;
            const ctx = copy.getContext('2d')!;
            ctx.drawImage(canvas, 0, 0);
            const px = ctx.getImageData(0, 0, copy.width, copy.height).data;
            let sum = 0;
            for (let i = 0; i < px.length; i += 4) sum += (px[i] + px[i + 1] + px[i + 2]) / 3;
            done({ mean: sum / (px.length / 4), width: canvas.width, height: canvas.height });
          });
          ro.observe(host);
        });
      }));
      await page.setViewportSize(size);
      const first = await page.evaluate(() => (window as unknown as { afterTurn: Promise<{ mean: number; width: number; height: number }> }).afterTurn);
      expect([first.width, first.height]).toEqual([size.width, size.height]);
      expect(first.mean).toBeGreaterThan(60);
      // Once the frame is complete it matches the view opened at that size: nothing stretched or
      // soft from textures of the old size, and the picture reaches every edge.
      await page.evaluate(() => window.__garmisch.frame());
      const done = await shot(page);
      expect(differing(done, fresh[`${size.width}x${size.height}`]), `${info.project.name} turned to ${size.width}x${size.height}`)
        .toBeLessThan(0.02);
      const d = brightness(done);
      const rowMean = (y: number) => d.subarray(y * size.width, (y + 1) * size.width).reduce((a, v) => a + v, 0) / size.width;
      const colMean = (x: number) => { let s = 0; for (let y = 0; y < size.height; y++) s += d[y * size.width + x]; return s / size.height; };
      for (const edge of [rowMean(0), rowMean(size.height - 1), colMean(0), colMean(size.width - 1)]) expect(edge).toBeGreaterThan(30);
    }
    expect(consoleErrors(page)).toEqual([]);
    expect(gl).toEqual([]);
  });
});
