import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type { CameraState } from '../../src/camera/mapCamera';
import { consoleErrors, open } from './helpers';

// The lifts (src/lifts): cables, pylons, moving carriers, stations and chalets; within their share of the frame budget.

const DEG = Math.PI / 180;
// Garmisch is an hour ahead of UTC in December.
const TEN = '2026-12-21T09:00:00Z';         // 10:00:00 in Garmisch
const TEN_10S = '2026-12-21T09:00:10Z';     // 10:00:10
const NIGHT = '2026-12-21T21:00:00Z';

/** The fixture gondola from (−200, 1200) to (760, −540), its middle seen across the line from 450 m. */
const FIXTURE_GONDOLA: CameraState = { tx: 280, tz: 330, distance: 450, azimuth: 299 * DEG, tilt: 18 * DEG };

async function look(page: Page, view: CameraState, time?: string): Promise<void> {
  await page.evaluate(({ v, t }) => {
    if (t) window.__garmisch.setTime(t);
    window.__garmisch.setCamera(v);
    return window.__garmisch.settle();
  }, { v: view, t: time });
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

/** What the lifts add to the renderer's own count of the frame (shadow pass included): shown minus hidden. */
async function added(page: Page): Promise<{ triangles: number; calls: number; parts: number }> {
  const shown = await page.evaluate(() => window.__garmisch.stats());
  await page.evaluate(() => window.__garmisch.showLifts(false));
  const hidden = await page.evaluate(() => window.__garmisch.stats());
  await page.evaluate(() => window.__garmisch.showLifts(true));
  return { triangles: shown.triangles - hidden.triangles, calls: shown.calls - hidden.calls, parts: shown.parts.lifts };
}

test('lifts are drawn and move', async ({ page }) => {
  await open(page, { still: '1', quality: 'medium', time: TEN }, { fixture: true });
  await look(page, FIXTURE_GONDOLA);
  if (process.env.LIFT_SHOTS) await page.screenshot({ path: `${process.env.LIFT_SHOTS}/fixture-gondola.png` });
  const s = await page.evaluate(() => window.__garmisch.liftStats());
  expect(s.carriersInView).toBeGreaterThanOrEqual(3);
  expect(s.modelsDrawn).toBeGreaterThan(5);
  const ten = await canvasShot(page);
  await look(page, FIXTURE_GONDOLA, TEN_10S);
  const later = await canvasShot(page);
  // The cabins have moved on 50 m along the line (and the sun a little): the pictures differ.
  expect(changed(ten, later)).toBeGreaterThan(0.0005);
  // Same time again: the same picture.
  await look(page, FIXTURE_GONDOLA, TEN);
  expect(changed(ten, await canvasShot(page))).toBe(0);
  expect(consoleErrors(page)).toEqual([]);
});

test('unmatched huts get a chalet, matched ones do not', async ({ page }) => {
  await open(page, { still: '1', quality: 'medium', time: TEN }, { fixture: true });
  const s = await page.evaluate(() => window.__garmisch.liftStats());
  // The Fixture Hut stands in a building (buildings/index.json matches it); the Fixture Restaurant has none.
  expect(s.chalets).toContain('poi:fixture-restaurant');
  expect(s.chalets).not.toContain('poi:fixture-hut');
  // The fixture's stations have no buildings: each gets a station.
  expect([...s.stations].sort()).toEqual(['station:fixture-chair-bottom', 'station:fixture-chair-top',
    'station:fixture-gondola-bottom', 'station:fixture-gondola-top']);
});

test('carriers are not drawn in the overview, and the lifts there cost little', async ({ page }) => {
  await open(page, { still: '1', quality: 'low', time: TEN }, { fixture: true });
  await page.evaluate(() => window.__garmisch.flyTo('overview', false));
  await page.evaluate(() => window.__garmisch.settle());
  const s = await page.evaluate(() => window.__garmisch.liftStats());
  expect(s.carriers).toBe(0);
  expect(s.animating).toBe(false);
});

// Literal copy of the whole-frame budgets in the global constraints; the lifts' share is 8 % of the triangles.
const BUDGET = { low: { triangles: 420_000, calls: 70 }, medium: { triangles: 1_050_000, calls: 105 }, high: { triangles: 2_100_000, calls: 150 } } as const;
const LIFT_SHARE = 0.08;
const LIFT_CALLS = 10;

test.describe('real map', () => {
  // Views of the real map: the camera presets, the Classic area close to its lifts, the Zugspitzplatt.
  const VIEWS: Record<string, CameraState | string> = {
    overview: 'overview', classic: 'classic', zugspitze: 'zugspitze', farchant: 'farchant',
    // Over the Kreuzeck: the Kandahar-Express, the Hexenkesselbahn, the Kreuzeckbahn and the Alpspitzbahn from 400 m.
    'kreuzeck-400m': { tx: 150, tz: 1700, distance: 400, azimuth: 300 * DEG, tilt: 25 * DEG },
    // The Zugspitzplatt's T-bars and chairlifts from 1200 m.
    'platt-1200m': { tx: -6000, tz: 7200, distance: 1200, azimuth: 250 * DEG, tilt: 25 * DEG },
  };
  for (const q of ['low', 'medium', 'high'] as const) {
    for (const [name, v] of Object.entries(VIEWS)) {
      test(`lifts within 8% of the budget: ${q} ${name}`, async ({ page }) => {
        await open(page, { still: '1', quality: q, time: TEN, ...(typeof v === 'string' ? { view: v } : {}) });
        if (typeof v !== 'string') await look(page, v);
        const a = await added(page);
        expect(a.triangles).toBeLessThanOrEqual(LIFT_SHARE * BUDGET[q].triangles);
        expect(a.calls).toBeLessThanOrEqual(LIFT_CALLS);
        // The view's own count follows the renderer's (its culling of models and carriers, in both passes, is an estimate
        // from bounding spheres: within 10 %).
        expect(Math.abs(a.parts - a.triangles)).toBeLessThanOrEqual(0.1 * Math.max(a.triangles, 1000));
        const s = await page.evaluate(() => window.__garmisch.stats());
        expect(s.triangles).toBeLessThanOrEqual(BUDGET[q].triangles);
        expect(s.calls).toBeLessThanOrEqual(BUDGET[q].calls);
        console.log(`lifts ${q} ${name}: ${a.triangles} triangles (${(100 * a.triangles / BUDGET[q].triangles).toFixed(1)} %), `
          + `${a.calls} calls; frame ${s.triangles} triangles, ${s.calls} calls`);
      });
    }
  }

  test('lifts are drawn and move on the real map; no chalet stands on a matched building', async ({ page }) => {
    await open(page, { still: '1', quality: 'medium', time: TEN });
    const v = VIEWS['kreuzeck-400m'] as CameraState;
    await look(page, v);
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    expect(s.carriersInView).toBeGreaterThan(5);
    // Kreuzalm and the Kreuzeckhaus have buildings of their own: no chalet; the Tillfussalm and the Gamsalmhütte have none.
    expect(s.chalets).not.toContain('poi:w36384372');
    expect(s.chalets).not.toContain('poi:w360293635');
    expect(s.chalets).toContain('poi:w26931930');
    expect(s.chalets).toContain('poi:w86112884');
    const ten = await canvasShot(page);
    await look(page, v, TEN_10S);
    expect(changed(ten, await canvasShot(page))).toBeGreaterThan(0.0005);
    expect(consoleErrors(page)).toEqual([]);
  });

  test('stations in their buildings: the cable comes in under the roof; a building near a hut takes its chalet', async ({ page }) => {
    await open(page, { still: '1', quality: 'medium', time: TEN });
    await look(page, VIEWS['kreuzeck-400m'] as CameraState);
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    // Every matched station is placed: in its building (most) or beside it (an operator's hut by an open wheel).
    expect(s.fits.length).toBe(43);
    const inside = s.fits.filter((f) => f.inside);
    expect(inside.length).toBeGreaterThanOrEqual(30);
    // Where the station is in its building, the drawn cable enters it no higher than its top.
    for (const f of inside) expect(f.overTop, f.station).toBeLessThanOrEqual(0);
    // The Hausbergbahn's valley station and the Kreuzeckbahn's among them.
    expect(inside.map((f) => f.station)).toEqual(expect.arrayContaining(['station:n271150601', 'station:w36781976']));
    // The Panorama Gipfelrestaurant's point lies 30 m from the summit's buildings: no chalet; nor for a bar 18 m from a
    // building of 34 × 25 m.
    expect(s.crowded.sort()).toEqual(['poi:n357250496', 'poi:w726203690']);
    expect(s.chalets).not.toContain('poi:n357250496');
    expect(consoleErrors(page)).toEqual([]);
  });
});

test('after 17:00 the lifts stand where 17:00 left them, until 08:00', async ({ page }) => {
  await open(page, { still: '1', quality: 'medium', time: '2026-12-21T16:00:00Z' }, { fixture: true });   // 17:00
  await look(page, FIXTURE_GONDOLA);
  const closing = (await page.evaluate(() => window.__garmisch.liftStats())).clock;
  const shot = await canvasShot(page);
  for (const t of [NIGHT, '2026-12-21T23:00:00Z', '2026-12-22T06:59:00Z']) {
    await look(page, FIXTURE_GONDOLA, t);
    expect((await page.evaluate(() => window.__garmisch.liftStats())).clock, t).toBe(closing);
  }
  // Back at 17:00: the same picture (the carriers are where they were).
  await look(page, FIXTURE_GONDOLA, '2026-12-21T16:00:00Z');
  expect(changed(shot, await canvasShot(page))).toBe(0);
  // From 08:00 the next day they move on.
  await look(page, FIXTURE_GONDOLA, '2026-12-22T07:00:10Z');
  expect((await page.evaluate(() => window.__garmisch.liftStats())).clock).toBe(closing + 10);
});
