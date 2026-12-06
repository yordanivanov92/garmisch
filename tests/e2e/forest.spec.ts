import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { advanceClock, handClockBack, open, takeClock, virtualClock } from './helpers';

// The forest on the real map: its share of the frame, its draw calls, and its fade with distance.

// Literal copy of the whole-frame budgets in the global constraints; shadow pass included. Terrain and trees together
// may take TERRAIN_AND_TREES of them (buildings, lifts and huts take the rest).
const BUDGET = {
  low: { triangles: 420_000, calls: 70 },
  medium: { triangles: 1_050_000, calls: 105 },
  high: { triangles: 2_100_000, calls: 150 },
} as const;
const TERRAIN_AND_TREES = 0.75;
// Literal copies of the trees' own bounds per quality: their draw calls, both passes (the module's binding), the trees
// drawn, and the bytes of the chunks' card buffers, on the graphics chip and in their CPU copies together.
const TREE_CALLS = { low: 24, medium: 44, high: 64 } as const;
const TREE_CAP = { low: 36_000, medium: 90_000, high: 180_000 } as const;
const CARD_BYTES = { low: 16_000_000, medium: 32_000_000, high: 64_000_000 } as const;
/** The reach moves by at most a factor e^(0.7 dt) a frame (forestView.ts REACH_RATE): 1.2 % a frame at 60 a second. */
const REACH_RATE = 0.7;
/** The reach that keeps every tree within 1 km (forestView.ts NEAR_REACH_M, 1000 m / 0.6). */
const NEAR_REACH_M = 1000 / 0.6;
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
      expect(s.treeCalls, label).toBeLessThanOrEqual(TREE_CALLS[q]);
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

/** Over the Kreuzeck slopes from 1 km (the reviewer's orbit and pan). */
const KREUZECK_1KM = { tx: -210.9, tz: 1994.4, distance: 1000, azimuth: 3.4907, tilt: 0.5236 };
type Cam = typeof KREUZECK_1KM;
/** The camera paths, in the order flown (each starts where the last left the chunks loaded): a camera at u in [0, 1] and seconds. */
const PATHS: { name: string; seconds: number; at: (u: number, from: Cam) => Cam }[] = [
  // From the overview down to Kreuzeck 400 m in 3 s: the target eased across, the distance geometrically.
  { name: 'fly-to', seconds: 3, at: (u, from) => {
    const e = u * u * (3 - 2 * u);
    let dAz = KREUZECK.azimuth - from.azimuth;
    dAz -= 2 * Math.PI * Math.round(dAz / (2 * Math.PI));
    return { tx: from.tx + (KREUZECK.tx - from.tx) * e, tz: from.tz + (KREUZECK.tz - from.tz) * e,
      distance: from.distance * (KREUZECK.distance / from.distance) ** e, azimuth: from.azimuth + dAz * e,
      tilt: from.tilt + (KREUZECK.tilt - from.tilt) * e };
  } },
  // A quarter turn round the Kreuzeck forest in 2 s.
  { name: 'orbit', seconds: 2, at: (u) => ({ ...KREUZECK_1KM, azimuth: KREUZECK_1KM.azimuth + (Math.PI / 2) * u }) },
  // 1.2 km a second east along the Wetterstein's forested foot, through chunks not yet loaded.
  { name: 'fast pan', seconds: 2, at: (u) => ({ ...KREUZECK_1KM, tx: -2600 + 2400 * u }) },
];

/** Steps the virtual clock 0.1 s at a time, with real time for loads between, until the forest rests. */
async function rest(page: Page) {
  for (let k = 0; ; k++) {
    await page.waitForTimeout(30);
    await advanceClock(page, 100);
    const f = await page.evaluate(() => window.__garmisch.forestStats());
    if (!f.pending && !f.changing) return;
    expect(k).toBeLessThan(3000);
  }
}

test.describe('in motion', () => {
  // A phone's drawing buffer (device scale 2): the reach the screen asks for is twice a scale-1 one's, so the cap binds.
  test.use({ deviceScaleFactor: 2 });
  for (const q of ['low', 'medium', 'high'] as const) motion(q);
});

function motion(q: 'low' | 'medium' | 'high') {
  test(`in motion (orbit, fast pan, fly-to) on a phone at ${q}: the reach moves smoothly, the trees keep the cap, the calls and the memory, and near trees never give way`, async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'one orientation is enough');
    test.setTimeout(3_600_000);
    await virtualClock(page);
    await open(page, { quality: q, view: 'overview', time: WORST_TIME });
    const overview = await page.evaluate(() => window.__garmisch.getCamera());
    await takeClock(page);
    const b = BUDGET[q];
    const lines: string[] = [];
    for (const path of PATHS) {
      const from = path.name === 'fly-to' ? overview : path.at(0, overview);
      await page.evaluate((c) => window.__garmisch.setCamera(c), from);
      await rest(page);
      // Frames 0.05 s apart on the app's clock (a software frame on a phone's buffer takes seconds of real time).
      const dt = 1 / 20;
      const frames = Math.round(path.seconds / dt);
      let prev = await page.evaluate(() => ({ s: window.__garmisch.stats(), f: window.__garmisch.forestStats() }));
      const worst = { step: 0, trees: 0, treeCalls: 0, calls: 0, cardBytes: 0, drop: 0, minNear: 1, cutFrames: 0, minReach: Infinity,
        nearOver: 0 };
      for (let k = 1; k <= frames; k++) {
        await page.evaluate((c) => window.__garmisch.setCamera(c), path.at(k / frames, from));
        // Real time for loads to come in, then one frame of the app's clock.
        await page.waitForTimeout(10);
        await advanceClock(page, dt * 1000);
        const now = await page.evaluate(() => ({ s: window.__garmisch.stats(), f: window.__garmisch.forestStats() }));
        const { s, f } = now;
        const at = `${q} ${path.name} frame ${k}: reach ${Math.round(prev.f.reach)} -> ${Math.round(f.reach)}, ${f.trees} trees, ${s.treeCalls} tree calls, ${s.calls} calls, ${(f.cardBytes / 1e6).toFixed(1)} MB of cards, near share ${f.nearShare?.toFixed(4)}`;
        // The reach moves by at most REACH_RATE a frame, both ways (while trees show: before, nothing is drawn by it).
        if (prev.f.trees > 0 && f.trees > 0) {
          const step = Math.abs(Math.log(f.reach / prev.f.reach));
          worst.step = Math.max(worst.step, step);
          expect.soft(step, at).toBeLessThanOrEqual(REACH_RATE * dt + 1e-9);
        }
        worst.minReach = Math.min(worst.minReach, f.reach);
        worst.trees = Math.max(worst.trees, f.trees);
        worst.treeCalls = Math.max(worst.treeCalls, s.treeCalls);
        worst.calls = Math.max(worst.calls, s.calls);
        worst.cardBytes = Math.max(worst.cardBytes, f.cardBytes);
        if (f.cut > 0) worst.cutFrames++;
        expect.soft(f.trees, at).toBeLessThanOrEqual(TREE_CAP[q]);
        expect.soft(s.treeCalls, at).toBeLessThanOrEqual(TREE_CALLS[q]);
        expect.soft(f.calls, at).toBeLessThanOrEqual(TREE_CALLS[q]);
        expect.soft(s.calls, at).toBeLessThanOrEqual(TERRAIN_AND_TREES * b.calls);
        expect.soft(f.cardBytes, at).toBeLessThanOrEqual(CARD_BYTES[q]);
        // The share drawn of the trees within 1 km (as the shaders draw them: rank, fade, arrival, cut) never drops, as
        // long as the chunks that hold them fit the cap (the reach aims at NEAR_REACH_M or farther). At medium and high
        // they always do. At low over the densest forest they do not (a chunk is drawn as a prefix of its trees by rank,
        // and the six chunks round Kreuzeck hold 94,000 trees for 23,000 within 1 km against a cap of 36,000): there the
        // reach comes in for them, at the rate above.
        const nearFit = prev.f.reachTarget >= NEAR_REACH_M - 1 && f.reachTarget >= NEAR_REACH_M - 1;
        if (q !== 'low') expect.soft(nearFit, at).toBe(true);
        if (!nearFit) worst.nearOver++;
        const drop = prev.f.nearShare - f.nearShare;
        if (nearFit) {
          worst.drop = Math.max(worst.drop, drop);
          worst.minNear = Math.min(worst.minNear, f.nearShare);
          expect.soft(drop, at).toBeLessThanOrEqual(1e-3);
        }
        prev = now;
      }
      const line = `${q} ${path.name}: reach ${Math.round(worst.minReach)} m at least, worst step ${(100 * (Math.exp(worst.step) - 1)).toFixed(2)} % a frame; at most ${worst.trees} trees, ${worst.treeCalls} tree calls, ${worst.calls} calls in all, ${(worst.cardBytes / 1e6).toFixed(1)} MB of cards; near share at least ${worst.minNear.toFixed(4)}, worst drop ${worst.drop.toFixed(4)} (frames with the near chunks past the cap: ${worst.nearOver}); frames with trees cut: ${worst.cutFrames} of ${frames}`;
      console.log(line);
      lines.push(line);
    }
    await handClockBack(page);
  });
}
