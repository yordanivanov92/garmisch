import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type { CameraState } from '../../src/camera/mapCamera';
import { FIXTURE_VIEWS } from '../fixtures/makeFixtures';
import { open } from './helpers';

// The buildings (src/buildings): drawn, lit at night, and within their share of the frame budget.

const NOON = '2026-12-21T11:00:00Z';    // 12:00 in Garmisch
const NIGHT = '2026-12-21T21:00:00Z';   // 22:00

async function look(page: Page, view: CameraState): Promise<void> {
  await page.evaluate((v) => { window.__garmisch.setCamera(v); return window.__garmisch.settle(); }, view);
}

/** What the buildings add to the renderer's own count of the frame (shadow pass included): shown minus hidden. */
async function added(page: Page): Promise<{ triangles: number; calls: number }> {
  const shown = await page.evaluate(() => window.__garmisch.stats());
  await page.evaluate(() => window.__garmisch.showBuildings(false));
  const hidden = await page.evaluate(() => window.__garmisch.stats());
  await page.evaluate(() => window.__garmisch.showBuildings(true));
  return { triangles: shown.triangles - hidden.triangles, calls: shown.calls - hidden.calls };
}

test('village is drawn', async ({ page }) => {
  await open(page, { still: '1', quality: 'medium', time: NOON }, { fixture: true });
  await look(page, FIXTURE_VIEWS.village);
  const s = await page.evaluate(() => window.__garmisch.stats());
  expect(s.parts.buildings).toBeGreaterThan(0);
  // Four meshes, two of them in the shadow pass: at most 4 draw calls added (with WEBGL_multi_draw, one per mesh).
  const a = await added(page);
  expect(a.triangles).toBeGreaterThan(0);
  expect(a.calls).toBeGreaterThan(0);
  expect(a.calls).toBeLessThanOrEqual(4);
  // The view's own count agrees with the renderer's.
  expect(s.parts.buildings).toBe(a.triangles);
});

// The fixture village: twelve houses 10 × 12 m, centres from (−1845, −1830) to (−1755, −1770), 6 m to the eaves. Seen
// from 150 m, close enough for its windows to be drawn one by one.
const VILLAGE = { x0: -1860, x1: -1740, z0: -1845, z1: -1755 };
const VILLAGE_CLOSE: CameraState = { ...FIXTURE_VIEWS.village, tx: -1800, tz: -1800, distance: 150 };

/** Pixels of window light (R > 200, G > 150, B < 140) inside the village's box on screen. */
async function windowPixels(page: Page): Promise<number> {
  const box = await page.evaluate((v) => {
    const g = window.__garmisch;
    const pts = [];
    for (const x of [v.x0, v.x1]) {
      for (const z of [v.z0, v.z1]) {
        const y = g.heightAt(x, z);
        for (const h of [-2, 12]) pts.push(g.project(x, y + h, z));
      }
    }
    return { x0: Math.min(...pts.map((p) => p.x)), x1: Math.max(...pts.map((p) => p.x)),
      y0: Math.min(...pts.map((p) => p.y)), y1: Math.max(...pts.map((p) => p.y)) };
  }, VILLAGE);
  const png = PNG.sync.read(await page.locator('canvas').screenshot());
  const scale = png.width / page.viewportSize()!.width;
  let n = 0;
  for (let y = Math.max(0, Math.floor(box.y0 * scale)); y < Math.min(png.height, Math.ceil(box.y1 * scale)); y++) {
    for (let x = Math.max(0, Math.floor(box.x0 * scale)); x < Math.min(png.width, Math.ceil(box.x1 * scale)); x++) {
      const o = (y * png.width + x) * 4;
      if (png.data[o] > 200 && png.data[o + 1] > 150 && png.data[o + 2] < 140) n++;
    }
  }
  return n;
}

test('windows light up at night', async ({ page }) => {
  await open(page, { still: '1', quality: 'medium', time: NIGHT }, { fixture: true });
  await look(page, VILLAGE_CLOSE);
  expect(await windowPixels(page), 'at 22:00').toBeGreaterThanOrEqual(30);
  await page.evaluate((t) => { window.__garmisch.setTime(t); return window.__garmisch.settle(); }, NOON);
  expect(await windowPixels(page), 'at noon').toBe(0);
});

// Real data: each preset and two views over the towns, at each quality. Winter-solstice noon, as budgets.spec.ts.
const BUDGET_TRIANGLES = { low: 420_000, medium: 1_050_000, high: 2_100_000 } as const;
const DEG = Math.PI / 180;
const VIEWS: Record<string, Partial<CameraState> | null> = {
  overview: null, classic: null, zugspitze: null, farchant: null,
  'Garmisch 1500 m': { tx: 800, tz: -2100, distance: 1500, azimuth: 200 * DEG, tilt: 35 * DEG },
  'Partenkirchen 400 m': { tx: 2800, tz: -2350, distance: 400, azimuth: 160 * DEG, tilt: 30 * DEG },
};
for (const [name, view] of Object.entries(VIEWS)) {
  test(`buildings within 20% of the budget: ${name}`, async ({ page }) => {
    test.setTimeout(180_000);
    await open(page, { still: '1', quality: 'low', time: '2026-12-21T12:00:00Z', ...(view ? {} : { view: name }) });
    if (view) await page.evaluate((v) => window.__garmisch.setCamera(v), view);
    for (const q of ['low', 'medium', 'high'] as const) {
      await page.evaluate((quality) => { window.__garmisch.setQuality(quality); return window.__garmisch.settle(); }, q);
      const s = await page.evaluate(() => window.__garmisch.stats());
      expect(s.quality).toBe(q);
      const a = await added(page);
      expect(a.triangles, `${q}: building triangles`).toBeLessThanOrEqual(0.2 * BUDGET_TRIANGLES[q]);
      expect(a.calls, `${q}: building draw calls`).toBeLessThanOrEqual(4);
      expect(s.triangles, `${q}: whole frame`).toBeLessThanOrEqual(BUDGET_TRIANGLES[q]);
      const b = await page.evaluate(() => window.__garmisch.buildingStats());
      expect(b.dropped, `${q}: cells that found their mesh full`).toBe(0);
      console.log(`BUDGET ${name} ${q}: frame ${s.triangles} triangles ${s.calls} calls; buildings ${a.triangles} triangles `
        + `(${(100 * a.triangles / BUDGET_TRIANGLES[q]).toFixed(1)} % of the budget, ${b.shadowTriangles} in the shadow pass) ${a.calls} calls; `
        + `ranges ${b.near.toFixed(0)} / ${b.far.toFixed(0)} m`);
    }
  });
}
