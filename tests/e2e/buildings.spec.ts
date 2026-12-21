import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type { CameraState } from '../../src/camera/mapCamera';
import { FIXTURE_VIEWS } from '../fixtures/makeFixtures';
import { cheapRaster, expect, FULL, open, test } from './helpers';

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

test('village is drawn', async ({ map: page }) => {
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

test('windows light up at night', async ({ map: page }) => {
  await open(page, { still: '1', quality: 'medium', time: NIGHT }, { fixture: true });
  await look(page, VILLAGE_CLOSE);
  expect(await windowPixels(page), 'at 22:00').toBeGreaterThanOrEqual(30);
  await page.evaluate((t) => { window.__garmisch.setTime(t); return window.__garmisch.settle(); }, NOON);
  expect(await windowPixels(page), 'at noon').toBe(0);
});

// Real data: each preset and views over the towns (Garmisch also at a low sun, and the hand-over views), at each
// quality. Winter-solstice noon, as budgets.spec.ts, unless a time is given.
const BUDGET_TRIANGLES = { low: 420_000, medium: 1_050_000, high: 2_100_000 } as const;
const DEG = Math.PI / 180;
const VIEWS: Record<string, { camera: Partial<CameraState>; time?: string } | null> = {
  overview: null, classic: null, zugspitze: null, farchant: null,
  'Garmisch 1500 m': { camera: { tx: 800, tz: -2100, distance: 1500, azimuth: 200 * DEG, tilt: 35 * DEG } },
  'Garmisch 1500 m low sun': { camera: { tx: 800, tz: -2100, distance: 1500, azimuth: 200 * DEG, tilt: 35 * DEG }, time: '2026-12-21T14:15:00Z' },
  'Partenkirchen 400 m': { camera: { tx: 2800, tz: -2350, distance: 400, azimuth: 160 * DEG, tilt: 30 * DEG } },
  'hand-over a': { camera: { tx: 800, tz: -2100, distance: 1100, azimuth: 20 * DEG, tilt: 22 * DEG } },
  'hand-over b': { camera: { tx: 800, tz: -2140, distance: 1100, azimuth: 20 * DEG, tilt: 22 * DEG } },
};
for (const [name, view] of Object.entries(VIEWS)) {
  test(`buildings within 20% of the budget: ${name}`, { tag: FULL }, async ({ map: page }) => {
    test.setTimeout(180_000);
    await open(page, { still: '1', quality: 'low', time: view?.time ?? '2026-12-21T12:00:00Z', ...(view ? {} : { view: name }) });
    if (view) await page.evaluate((v) => window.__garmisch.setCamera(v), view.camera);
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
        + `far cells casting ${b.castCells} of ${b.castCandidates} in the shadow box`);
    }
  });
}

test.describe(() => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  // In the running app (the live loop on the page's own clock, paused, stepped 1/30 s at a time): turning towards
  // Partenkirchen, the drawn ranges move to each new fit, a new fit retargeting the move from where they stand; once the
  // fit stops changing they reach it in about 0.75 s, and the buildings that changed level on the way end their fades
  // (0.4 s) soon after: then the buildings stop asking for frames, with no building part-way.
  test('in the app, turning, the ranges follow the fit over about 0.75 s, and the buildings settle whole', async ({ page }, info) => {
    test.skip(info.project.name === 'landscape', 'portrait');
    // (Opening and settling the live loop with the trees, buildings and lifts in one frame: minutes in software rendering.)
    test.setTimeout(1_200_000);
    await page.clock.install();
    // Figures only (the buildings' ranges and cells): no pixel is read.
    await cheapRaster(page);
    await open(page, { still: 'open', quality: 'medium', time: NOON });
    // The trees held to a 1 m reach (none drawn): this is the buildings' timing, and a frame of software rendering with
    // the forest takes seconds, 180 of them here.
    await page.evaluate(() => window.__garmisch.forestReach(1));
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
    const frames: { near: number; nowNear: number; ease: number; fading: number; busy: string; renders: number }[] = [];
    for (let k = 1; k <= 90; k++) {
      await page.evaluate((a) => window.__garmisch.setCamera({ azimuth: a }), (45 - 45 * Math.min(1, k / 30)) * DEG);
      await page.clock.runFor(1000 / 30);
      const b = await page.evaluate(() => window.__garmisch.buildingStats());
      frames.push({ near: b.near, nowNear: b.nowNear, ease: b.ease, fading: b.fading,
        busy: `${b.pending ? 'p' : ''}${b.changing ? 'c' : ''}${b.partFaded ? `a${b.partFaded}` : ''}${b.castFading ? `s${b.castFading}` : ''}`,
        renders: await page.evaluate(() => window.__garmisch.stats().renders) });
    }
    const log = `settled near ${settled.near.toFixed(0)} m; then per 1/30 s (drawn → fit, move, buildings fading, renders): `
      + frames.map((f, k) => `${k + 1}: ${f.nowNear.toFixed(0)}→${f.near.toFixed(0)} ${f.ease.toFixed(2)} b${f.fading}${f.busy} r${f.renders}`).join(', ');
    console.log(`TURN ${log}`);
    await info.attach('turn', { body: log });
    // The drawn range moves, not jumps: no frame moves it by more than a fifth of the whole change.
    const total = Math.abs(frames[frames.length - 1].nowNear - settled.nowNear);
    expect(total, `the near range changes; ${log}`).toBeGreaterThan(50);
    for (let k = 1; k < frames.length; k++) {
      expect(Math.abs(frames[k].nowNear - frames[k - 1].nowNear), `frame ${k + 1} moves the range; ${log}`).toBeLessThan(0.2 * total);
    }
    // The last new fit, and the frame the move to it ended: about EASE_S later.
    let last = 0;
    for (let k = 1; k < frames.length; k++) if (frames[k].near !== frames[k - 1].near) last = k;
    const end = frames.findIndex((f, k) => k >= last && f.ease === 1);
    expect(end, `the move ended; ${log}`).toBeGreaterThan(last);
    expect((end - last) / 30, `seconds from the last new fit to the end of the move; ${log}`).toBeGreaterThanOrEqual(0.7);
    expect((end - last) / 30, `seconds from the last new fit to the end of the move; ${log}`).toBeLessThanOrEqual(0.8);
    // Then the buildings end their fades: they no longer keep the loop drawing (the trees and the terrain may, a while),
    // and none is part-way.
    const rest = frames.findIndex((f, k) => k > end && f.fading === 0 && f.busy === '');
    expect(rest, `the buildings settled; ${log}`).toBeGreaterThan(end);
    expect((rest - end) / 30, `seconds from the end of the move until the buildings settled; ${log}`).toBeLessThanOrEqual(0.5);
    expect(frames.slice(rest).every((f) => f.fading === 0 && f.busy === ''), `buildings at rest; ${log}`).toBe(true);
  });
});
