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
        + `(${(100 * a.triangles / BUDGET_TRIANGLES[q]).toFixed(1)} % of the budget, ${b.shadowTriangles} in the shadow pass, `
        + `${b.farShadowTriangles} of them far) ${a.calls} calls; ranges ${b.near.toFixed(0)} / ${b.far.toFixed(0)} m, `
        + `far shadows to ${b.cast.toFixed(0)} m`);
    }
  });
}

// In the running app (the live loop on the page's own clock, paused, stepped 1/30 s at a time): turning towards
// Partenkirchen, the drawn ranges ease to each new fit over about 0.75 s, frame by frame, as the app's near and far
// planes move with the camera; they do not follow the fit in one frame.
test('in the app, turning, the ranges ease over about 0.75 s', async ({ page }, info) => {
  test.skip(info.project.name === 'landscape', 'portrait');
  test.setTimeout(300_000);
  await page.clock.install();
  await open(page, { quality: 'medium', time: NOON });
  const start = { tx: 2800, tz: -2350, distance: 400, azimuth: 45 * DEG, tilt: 15 * DEG };
  await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, start);
  for (let quiet = 0, k = 0; quiet < 20 && k < 2000; k++) {
    const before = await page.evaluate(() => window.__garmisch.stats().renders);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
    quiet = (await page.evaluate(() => window.__garmisch.stats().renders)) === before ? quiet + 1 : 0;
  }
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const settled = await page.evaluate(() => window.__garmisch.buildingStats());
  // Turned north towards the town at 45° a second, then held.
  const frames: { near: number; fromNear: number; ease: number; renders: number }[] = [];
  for (let k = 1; k <= 75; k++) {
    await page.evaluate((a) => window.__garmisch.setCamera({ azimuth: a }), (45 - 45 * Math.min(1, k / 30)) * DEG);
    await page.clock.runFor(1000 / 30);
    const b = await page.evaluate(() => window.__garmisch.buildingStats());
    frames.push({ near: b.near, fromNear: b.fromNear, ease: b.ease, renders: await page.evaluate(() => window.__garmisch.stats().renders) });
  }
  const log = `settled near ${settled.near.toFixed(0)} m; then per 1/30 s (from → to, ease, renders): `
    + frames.map((f, k) => `${k + 1}: ${f.fromNear.toFixed(0)}→${f.near.toFixed(0)} ${f.ease.toFixed(2)} r${f.renders}`).join(', ');
  console.log(`TURN ${log}`);
  await info.attach('turn', { body: log });
  // Each ease: the frames that draw the same pair of ranges, from → to (the next fit waits for the ease to end). Each
  // one that ends within the frames took about EASE_S, and its ease stepped by the frames' time.
  const eases: { from: number; to: number; frames: number }[] = [];
  for (const f of frames) {
    const e = eases[eases.length - 1];
    if (e && e.from === f.fromNear && e.to === f.near) e.frames++;
    else eases.push({ from: f.fromNear, to: f.near, frames: 1 });
  }
  const ended = eases.slice(0, -1).filter((e) => e.from !== e.to);
  expect(ended.length, `eases that ended; ${log}`).toBeGreaterThanOrEqual(1);
  for (const e of ended) {
    expect(e.frames / 30, `seconds the ease ${e.from.toFixed(0)} → ${e.to.toFixed(0)} m took; ${log}`).toBeGreaterThanOrEqual(0.7);
    expect(e.frames / 30, `seconds the ease ${e.from.toFixed(0)} → ${e.to.toFixed(0)} m took; ${log}`).toBeLessThanOrEqual(0.8);
  }
  const first = frames.findIndex((f) => f.fromNear !== f.near);
  expect(Math.abs(frames[first].near - frames[first].fromNear), 'the near range changes').toBeGreaterThan(50);
});
