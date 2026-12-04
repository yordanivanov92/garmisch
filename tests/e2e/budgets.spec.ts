import { expect, test } from '@playwright/test';
import { open } from './helpers';

// Literal copy of the whole-frame budgets in the global constraints; shadow pass included.
const BUDGET = {
  low: { triangles: 420_000, calls: 70, maxPixels: 1_200_000 },
  medium: { triangles: 1_050_000, calls: 105, maxPixels: 2_500_000 },
  high: { triangles: 2_100_000, calls: 150, maxPixels: 4_000_000 },
} as const;

// Runs in both projects, portrait and landscape. The terrain's share of the budget across the
// year's sun positions is checked in tests/unit/terrainView.test.ts.
for (const q of ['low', 'medium', 'high'] as const) {
  for (const v of ['overview', 'classic', 'zugspitze', 'farchant']) {
    test(`budget ${q} ${v}`, async ({ page }) => {
      await open(page, { still: '1', quality: q, view: v });
      await page.evaluate(() => window.__garmisch.frame());
      const s = await page.evaluate(() => window.__garmisch.stats());
      const b = BUDGET[q];
      expect(s.triangles).toBeLessThanOrEqual(b.triangles);
      expect(s.calls).toBeLessThanOrEqual(b.calls);
      expect(s.pixels).toBeLessThanOrEqual(b.maxPixels);
    });
  }
}
