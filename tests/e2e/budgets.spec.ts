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
    });
  }
}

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
      });
    }
  }
});
