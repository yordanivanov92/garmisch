import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { advanceClock, open, takeClock, virtualClock } from './helpers';

// The forest on the real map: its share of the frame, its draw calls, and its fade with distance.

// Literal copy of the whole-frame budgets in the global constraints; shadow pass included. Terrain and trees together
// may take TERRAIN_AND_TREES of them (buildings, lifts and huts take the rest).
const BUDGET = {
  low: { triangles: 420_000, calls: 70 },
  medium: { triangles: 1_050_000, calls: 105 },
  high: { triangles: 2_100_000, calls: 150 },
} as const;
const TERRAIN_AND_TREES = 0.75;
const WORST_TIME = '2026-12-21T12:00:00Z';
/** Over the Kreuzeck slopes, looking up them at the forest from 400 m. */
const KREUZECK = { tx: -210.9, tz: 1994.4, distance: 400, azimuth: 3.4907, tilt: 0.6109 };
/** Into the forest on the Hausberg from 150 m. */
const HAUSBERG = { tx: 701.9, tz: -532.2, distance: 150, azimuth: 3.3161, tilt: 0.5236 };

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
      expect(f.pending, label).toBe(false);
      // Trees are drawn in the nearer forests of every view but the overview (the tint's alone, 26 km off) and the
      // Zugspitze: at this density (device scale 1) its nearest forest is farther than a tree stays TREE_MIN_PX high
      // (at a phone's scale 2 the reach doubles and it draws a few thousand).
      if (v !== 'overview' && v !== 'zugspitze') expect(s.trees, label).toBeGreaterThan(1000);
    });
  }
}

const canvasShot = async (page: Page) => PNG.sync.read(await page.locator('canvas').screenshot());
/** Means of square blocks of `side` pixels: what the eye reads of a forest at a glance (its tone, not its trees). */
function blockMeans(a: PNG, side: number): Float64Array {
  const bw = Math.floor(a.width / side);
  const bh = Math.floor(a.height / side);
  const out = new Float64Array(bw * bh * 3);
  for (let y = 0; y < bh * side; y++) {
    for (let x = 0; x < bw * side; x++) {
      const o = (y * a.width + x) * 4;
      const b = (Math.floor(y / side) * bw + Math.floor(x / side)) * 3;
      for (let c = 0; c < 3; c++) out[b + c] += a.data[o + c] / (side * side);
    }
  }
  return out;
}

test('the camera still, the reach swept from 800 m to 6 km: where the tint stands in for the trees, the forest keeps its tone', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(600_000);
  await open(page, { still: '1', quality: 'medium', view: 'classic', time: WORST_TIME });
  // Over the Kreuzeck forest from 2 km, low: forest from a few hundred metres to several km away fills the picture.
  await page.evaluate((c) => window.__garmisch.setCamera(c), { ...KREUZECK, distance: 2000, tilt: 0.42 });
  await page.evaluate(() => window.__garmisch.forestReach(null));
  await page.evaluate(() => window.__garmisch.settle());
  const full = blockMeans(await canvasShot(page), 24);
  const steps: string[] = [];
  const means: number[] = [];
  for (let k = 0; k <= 10; k++) {
    const reach = 800 * (6000 / 800) ** (k / 10);
    await page.evaluate((r) => window.__garmisch.forestReach(r), reach);
    await page.evaluate(() => window.__garmisch.settle());
    const now = blockMeans(await canvasShot(page), 24);
    // The camera does not move: every difference is trees given over to the tint. Per block, the mean difference of
    // its colour from the picture with every tree drawn; a band would be blocks a step apart from their neighbours.
    let sum = 0;
    let most = 0;
    for (let b = 0; b < now.length; b += 3) {
      const d = (Math.abs(now[b] - full[b]) + Math.abs(now[b + 1] - full[b + 1]) + Math.abs(now[b + 2] - full[b + 2])) / 3;
      sum += d;
      most = Math.max(most, d);
    }
    const mean = sum / (now.length / 3);
    means.push(mean);
    steps.push(`${Math.round(reach)} m: mean ${mean.toFixed(2)}, most ${most.toFixed(1)}`);
  }
  console.log(steps.join('\n'));
  await page.evaluate(() => window.__garmisch.forestReach(null));
  // With the reach short of the forest, the tint stands in for all of it: its tone within 7 levels in 255 of the trees'
  // on average (the blocks still differ in where the trees stand, and the tint leaves out the few trees off its cover).
  expect(means[0]).toBeLessThanOrEqual(7);
  // As the reach sweeps through the forest (trees near, tint beyond, a ring of thinning between), no step is further
  // from the picture with every tree drawn than the tint alone is: the ring adds no band of its own.
  for (const m of means) expect(m).toBeLessThanOrEqual(means[0] + 0.5);
  // And the sweep is exercised: the reach reached into the forest and out past it.
  expect(means[means.length - 1]).toBeLessThan(0.5);
  expect(means.some((m) => m > 0.5 && m < means[0] - 0.5)).toBe(true);
});

for (const [name, cam] of [['Kreuzeck 400 m', KREUZECK], ['Hausberg 150 m', HAUSBERG]] as const) {
  test(`at rest over ${name}, the live loop shows no tree part way: no fade, no level change, no arrival left`, async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'one orientation is enough');
    test.setTimeout(300_000);
    // The app's clock in steps of 0.1 s whatever a frame of software rendering takes, so the fades are seen part way.
    await virtualClock(page);
    await open(page, { quality: 'medium', view: 'classic', time: WORST_TIME });
    await takeClock(page);
    await page.evaluate((c) => window.__garmisch.setCamera(c), cam);
    let sawPartial = false;
    for (let k = 0; ; k++) {
      await page.waitForTimeout(30);
      await advanceClock(page, 100);
      const f = await page.evaluate(() => window.__garmisch.forestStats());
      if (f.partial > 0 || f.arriving > 0 || f.lagging) sawPartial = true;
      if (!f.pending && !f.changing) break;
      expect(k).toBeLessThan(3000);
    }
    const f = await page.evaluate(() => window.__garmisch.forestStats());
    console.log(`${name}: ${f.trees} trees, ${f.planned} planned, part way while arriving: ${sawPartial}`);
    expect(sawPartial).toBe(true);
    expect(f).toMatchObject({ pending: false, changing: false, partial: 0, arriving: 0, lagging: false });
    expect(f.trees).toBeGreaterThan(1000);
    expect(f.planned).toBeGreaterThan(0);
  });
}
