import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { consoleErrors, distinctCanvasColours, open } from './helpers';

// Visual baselines: a fixed winter noon, medium quality, still mode, the projects' fixed viewports.
// Regenerate with: npx playwright test tests/e2e/visual.spec.ts --update-snapshots --trace off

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
  test(`look ${v}`, async ({ page }) => { await open(page, { still: '1', quality: 'medium', view: v, time: '2026-12-21T12:30:00Z' });
    await page.evaluate(() => window.__garmisch.frame()); await expect(page).toHaveScreenshot(`${v}.png`, { maxDiffPixelRatio: 0.02 }); });

test('night is readable', async ({ page }) => {
  await open(page, { still: '1', quality: 'medium', view: 'classic', time: '2026-12-21T22:00:00Z' });
  const png = PNG.sync.read(await page.locator('canvas').screenshot());
  const b = brightness(png);
  // The lower two thirds of the screen: the terrain, not the sky.
  const values = b.subarray(Math.floor(png.height / 3) * png.width);
  const mean = values.reduce((a, v) => a + v, 0) / values.length;
  const sd = Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length);
  expect(mean).toBeGreaterThan(40);
  expect(mean).toBeLessThan(150);
  expect(sd).toBeGreaterThan(12); // terrain shapes visible
  await expect(page).toHaveScreenshot('classic-night.png', { maxDiffPixelRatio: 0.02 });
});

test('low quality renders without post', async ({ page }) => {
  const gl = watchGl(page);
  await open(page, { still: '1', quality: 'low', view: 'classic', time: '2026-12-21T12:30:00Z' });
  const s = await page.evaluate(() => window.__garmisch.stats());
  expect(s.post).toBe(false);
  expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(8);
  expect(consoleErrors(page)).toEqual([]);
  expect(gl).toEqual([]);
});

// --- The post chain follows the canvas ---

test('medium quality renders through post; switching to low turns it off, and back on', async ({ page }) => {
  const gl = watchGl(page);
  await open(page, { still: '1', quality: 'medium', view: 'classic', time: '2026-12-21T12:30:00Z' });
  const on = await page.evaluate(() => window.__garmisch.stats());
  expect(on.post).toBe(true);
  expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(8);
  // Quality low turns it off: the same scene without the three post passes.
  await page.evaluate(() => { window.__garmisch.setQuality('low'); return window.__garmisch.frame(); });
  expect((await page.evaluate(() => window.__garmisch.stats())).post).toBe(false);
  await page.evaluate(() => { window.__garmisch.setQuality('medium'); return window.__garmisch.frame(); });
  const again = await page.evaluate(() => window.__garmisch.stats());
  expect(again.post).toBe(true);
  expect(again).toMatchObject({ triangles: on.triangles, calls: on.calls });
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

test('turning the phone: the post chain follows the canvas, sharp and filling it, never black in between', async ({ page, browser }, info) => {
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
    // layout step that reports the new size, after the app's own handler and before any
    // animation frame. Resizing clears a canvas, so unless the resize drew the map straight away
    // this would be black.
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
