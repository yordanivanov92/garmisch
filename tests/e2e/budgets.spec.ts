import { expect, test } from '@playwright/test';
import { open } from './helpers';

// Literal copy of the whole-frame budgets in the global constraints; shadow pass included.
const BUDGET = {
  low: { triangles: 420_000, calls: 70, maxPixels: 1_200_000 },
  medium: { triangles: 1_050_000, calls: 105, maxPixels: 2_500_000 },
  high: { triangles: 2_100_000, calls: 150, maxPixels: 4_000_000 },
} as const;

// Runs in both projects, portrait and landscape, at a fixed instant: winter-solstice noon (UTC),
// when the low midday sun stretches the shadow box furthest across the map in the direction all
// presets look. The terrain's share of the budget at every hour of both solstices is checked in
// tests/unit/terrainBudget.test.ts.
const WORST_TIME = '2026-12-21T12:00:00Z';
for (const q of ['low', 'medium', 'high'] as const) {
  for (const v of ['overview', 'classic', 'zugspitze', 'farchant']) {
    test(`budget ${q} ${v}`, async ({ page }) => {
      await open(page, { still: '1', quality: q, view: v, time: WORST_TIME });
      await page.evaluate(() => window.__garmisch.frame());
      const s = await page.evaluate(() => window.__garmisch.stats());
      const b = BUDGET[q];
      console.log(`budget ${q} ${v}: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls}; parts ${JSON.stringify(s.parts)}, `
        + `lifts ${((100 * s.parts.lifts) / s.triangles).toFixed(1)} %`);
      expect(s.triangles).toBeLessThanOrEqual(b.triangles);
      expect(s.calls).toBeLessThanOrEqual(b.calls);
      expect(s.pixels).toBeLessThanOrEqual(b.maxPixels);
      shares(q, s, `${q} ${v}`);
    });
  }
}

/** Literal copies of each part's share of the budget (global constraints and the tasks' briefs), and the trees' calls. */
const SHARE = { buildings: 0.2, lifts: 0.08, terrainAndTrees: 0.75 } as const;
const TREE_CALLS = { low: 24, medium: 44, high: 64 } as const;
type Stats = { triangles: number; calls: number; treeCalls: number; parts: { terrain: number; trees: number; buildings: number; lifts: number } };
/** Each part within its share of the quality's budget, from the renderer's own numbers (both passes). */
function shares(q: keyof typeof BUDGET, s: Stats, label: string): void {
  const b = BUDGET[q];
  const where = `${label}: parts ${JSON.stringify(s.parts)}, tree calls ${s.treeCalls}`;
  expect(s.parts.buildings, where).toBeLessThanOrEqual(SHARE.buildings * b.triangles);
  expect(s.parts.lifts, where).toBeLessThanOrEqual(SHARE.lifts * b.triangles);
  expect(s.parts.terrain + s.parts.trees, where).toBeLessThanOrEqual(SHARE.terrainAndTrees * b.triangles);
  expect(s.treeCalls, where).toBeLessThanOrEqual(TREE_CALLS[q]);
}

// Where everything is in one frame: the town with its buildings and streets and the forest round it from 1.5 km, and
// a valley station (lift, station, car park, street, trees) from 450 m. On a phone (device scale 2.625), where the trees
// reach farthest, the trees take what the terrain, the buildings and the lifts leave: the whole frame holds.
const BUSY = {
  'Garmisch 1.5 km': { tx: 1636, tz: -2225, distance: 1500, azimuth: 3.4, tilt: 0.45 },
  'Hausberg valley station 450 m': { tx: 1568.7, tz: -1032, distance: 450, azimuth: 3.4, tilt: 0.55 },
} as const;
test.describe('everything in one frame, on a phone (2.625)', () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const q of ['low', 'medium', 'high'] as const) {
    for (const [name, cam] of Object.entries(BUSY)) {
      test(`budget ${q} ${name}: whole frame, and each part within its share`, async ({ page }, info) => {
        test.skip(info.project.name !== 'portrait', 'the phone held upright is enough');
        await open(page, { still: '1', quality: q, view: 'classic', time: WORST_TIME });
        await page.evaluate((c) => window.__garmisch.setCamera(c), cam);
        await page.evaluate(() => window.__garmisch.settle());
        await page.evaluate(() => window.__garmisch.frame());
        const s = await page.evaluate(() => window.__garmisch.stats());
        const b = BUDGET[q];
        console.log(`budget ${q} ${name}: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls}; parts ${JSON.stringify(s.parts)}, tree calls ${s.treeCalls}`);
        expect(s.triangles).toBeLessThanOrEqual(b.triangles);
        expect(s.calls).toBeLessThanOrEqual(b.calls);
        shares(q, s, `${q} ${name}`);
        // Exercised: buildings, lifts and trees are all in the frame.
        expect(s.parts.buildings).toBeGreaterThan(0);
        expect(s.parts.lifts).toBeGreaterThan(0);
        expect(s.parts.trees).toBeGreaterThan(0);
      });
    }
  }
});

// A phone draws at about 2.6 device pixels per CSS pixel (pixel ratio capped by maxPixels). What
// the app chooses to draw (trees, detail) must follow CSS pixels, so the budgets hold here too.
test.describe('at a phone\'s pixel density (2.625)', () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const q of ['low', 'medium', 'high'] as const) {
    for (const v of ['overview', 'classic', 'zugspitze', 'farchant']) {
      test(`budget ${q} ${v} at device scale 2.625`, async ({ page }, info) => {
        test.skip(info.project.name !== 'portrait', 'the phone held upright is enough');
        await open(page, { still: '1', quality: q, view: v, time: WORST_TIME });
        await page.evaluate(() => window.__garmisch.frame());
        const s = await page.evaluate(() => window.__garmisch.stats());
        const b = BUDGET[q];
        console.log(`budget ${q} ${v} at 2.625: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls}; parts ${JSON.stringify(s.parts)}, `
          + `lifts ${((100 * s.parts.lifts) / s.triangles).toFixed(1)} %`);
        expect(s.triangles).toBeLessThanOrEqual(b.triangles);
        expect(s.calls).toBeLessThanOrEqual(b.calls);
        expect(s.pixels).toBeLessThanOrEqual(b.maxPixels);
        shares(q, s, `${q} ${v} at 2.625`);
      });
    }
  }
});
