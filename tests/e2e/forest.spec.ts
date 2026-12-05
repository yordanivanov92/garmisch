import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { open } from './helpers';

// The forest on the real map: its share of the frame, its draw calls, and its fade with distance.

// Literal copy of the whole-frame budgets in the global constraints; shadow pass included. Terrain and trees together
// may take TERRAIN_AND_TREES of them (buildings, lifts and huts take the rest).
const BUDGET = {
  low: { triangles: 420_000, calls: 70 },
  medium: { triangles: 1_050_000, calls: 105 },
  high: { triangles: 2_100_000, calls: 150 },
} as const;
const TERRAIN_AND_TREES = 0.75;
/** The tree module's draw calls at most (src/forest/trees/treeAssets.ts), both passes. */
const TREE_CALLS = { low: 4, medium: 7, high: 8 } as const;
const WORST_TIME = '2026-12-21T12:00:00Z';
/** Over the Kreuzeck slopes, looking up them at the forest from 400 m. */
const KREUZECK = { tx: -210.9, tz: 1994.4, distance: 400, azimuth: 3.4907, tilt: 0.6109 };

async function figures(page: Page) {
  return page.evaluate(() => ({ s: window.__garmisch.stats(), f: window.__garmisch.forestStats() }));
}

for (const q of ['low', 'medium', 'high'] as const) {
  for (const v of ['overview', 'classic', 'zugspitze', 'farchant', 'kreuzeck 400 m']) {
    test(`terrain and trees within ${TERRAIN_AND_TREES * 100} % of the budget: ${q} ${v}`, async ({ page }) => {
      await open(page, { still: '1', quality: q, view: v === 'kreuzeck 400 m' ? 'classic' : v, time: WORST_TIME });
      if (v === 'kreuzeck 400 m') {
        await page.evaluate((c) => window.__garmisch.setCamera(c), KREUZECK);
        await page.evaluate(() => window.__garmisch.settle());
      }
      await page.evaluate(() => window.__garmisch.frame());
      const { s, f } = await figures(page);
      const b = BUDGET[q];
      // Everything the renderer drew (terrain, trees, sky and table: nothing else is drawn yet), both passes.
      const label = `${q} ${v}: ${s.triangles} triangles (terrain ${s.parts.terrain}, trees ${s.parts.trees}), ${s.calls} calls (trees ${s.treeCalls}), ${s.trees} trees`;
      console.log(label);
      expect(s.triangles, label).toBeLessThanOrEqual(TERRAIN_AND_TREES * b.triangles);
      expect(s.calls, label).toBeLessThanOrEqual(TERRAIN_AND_TREES * b.calls);
      expect(s.treeCalls, label).toBeLessThanOrEqual(TREE_CALLS[q]);
      expect(f.pending, label).toBe(false);
      // The forest is drawn here. (That every set draws at once, the module's full count, tests/unit/forestView.test.ts.)
      if (v === 'kreuzeck 400 m') expect(s.trees, label).toBeGreaterThan(1000);
    });
  }
}

const canvasShot = async (page: Page) => PNG.sync.read(await page.locator('canvas').screenshot());
/** Mean absolute difference per channel between two screenshots. */
function difference(a: PNG, b: PNG): number {
  let sum = 0;
  for (let o = 0; o < a.data.length; o += 4) {
    sum += Math.abs(a.data[o] - b.data[o]) + Math.abs(a.data[o + 1] - b.data[o + 1]) + Math.abs(a.data[o + 2] - b.data[o + 2]);
  }
  return sum / (3 * a.width * a.height);
}

test('zooming out through the distance where trees give way to the tint, no step changes the picture much more than the others', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(600_000);
  await open(page, { still: '1', quality: 'medium', view: 'classic', time: WORST_TIME });
  // From 1.2 km to 2.1 km out over the Kreuzeck forest, in 20 steps of 3 %: the trees' reach (2 km) sweeps through it.
  const diffs: number[] = [];
  let before: PNG | null = null;
  for (let k = 0; k < 20; k++) {
    await page.evaluate((c) => window.__garmisch.setCamera(c), { ...KREUZECK, tilt: 0.35, distance: 1200 * 1.03 ** k });
    await page.evaluate(() => window.__garmisch.settle());
    const now = await canvasShot(page);
    if (before) diffs.push(difference(before, now));
    before = now;
  }
  const median = [...diffs].sort((a, b) => a - b)[Math.floor(diffs.length / 2)];
  console.log('per step', diffs.map((d) => d.toFixed(2)).join(' '));
  expect(Math.max(...diffs)).toBeLessThanOrEqual(2.5 * median);
});
