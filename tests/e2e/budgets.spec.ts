import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { MapFeatures } from '../../src/data/formats';
import { cheapRaster, FULL, open, touchscreen } from './helpers';
import { openView, REVIEW_VIEWS } from './views';

// Every test here has a page of its own: they run in parallel across the workers (playwright.config.ts).
test.describe.configure({ mode: 'parallel' });

// Every test here reads figures only, never pixels: each page draws with cheapRaster (helpers.ts).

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
/**
 * Shader programs made by a cold page once open (its first complete frame, settled, and one frame more), without the
 * live layers, by project: each is a compile at every start, seconds on a phone. A change here must be meant (phase-1
 * performance report: three were duplicates; the live sky's are made only once it comes, live/skySwitch.ts). The
 * batched meshes have their instance colours from the start (rowUpdates.ts RowBatchedMesh), so none is drawn once
 * without them and its programs made again with them (landscape made the buildings' colour and caster programs twice,
 * 23), and the lifts' carriers share the static models' colour program (portrait made 21).
 */
const PROGRAMS: Record<string, Partial<Record<string, number>>> = { portrait: { 'medium classic': 20 }, landscape: { 'medium classic': 20 } };
for (const q of ['low', 'medium', 'high'] as const) {
  for (const v of ['overview', 'classic', 'zugspitze', 'farchant']) {
    test(`budget ${q} ${v}`, async ({ page }, info) => {
      await cheapRaster(page);
      await open(page, { still: '1', quality: q, view: v, time: WORST_TIME });
      await page.evaluate(() => window.__garmisch.frame());
      const s = await page.evaluate(() => window.__garmisch.stats());
      const f = await page.evaluate(() => window.__garmisch.forestStats());
      const b = BUDGET[q];
      console.log(`budget ${q} ${v}: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls}; parts ${JSON.stringify(s.parts)}, `
        + `lifts ${((100 * s.parts.lifts) / s.triangles).toFixed(1)} %; ${s.programs} programs`);
      const programs = PROGRAMS[info.project.name]?.[`${q} ${v}`];
      if (programs !== undefined) expect(s.programs, 'shader programs made').toBe(programs);
      expect(s.triangles).toBeLessThanOrEqual(b.triangles);
      expect(s.calls).toBeLessThanOrEqual(b.calls);
      expect(s.pixels).toBeLessThanOrEqual(b.maxPixels);
      shares(q, s, `${q} ${v}`);
      treesWithin(q, v, s, f);
      if (v === 'classic') await test.step(`terrain and trees within ${SHARE.terrainAndTrees * 100} % of the budget: ${q} kreuzeck 400 m`, () => kreuzeck(page, q));
    });
  }
}

/** Over the Kreuzeck slopes, looking up them at the forest from 400 m (forest.spec's KREUZECK). */
const KREUZECK = { tx: -210.9, tz: 1994.4, distance: 400, azimuth: 3.4907, tilt: 0.6109 };

/**
 * forest.spec's "terrain and trees within 75 % of the budget" at Kreuzeck 400 m, on the classic preset's cold page: that
 * test opened exactly this page (still, quality q, the classic view, WORST_TIME) and went from there to Kreuzeck, as this
 * does after the classic preset's figures are read (a frame at the camera it opened with, which loads nothing). The same
 * checks and log line as treesWithin's.
 */
async function kreuzeck(page: Page, q: keyof typeof BUDGET): Promise<void> {
  await page.evaluate((c) => window.__garmisch.setCamera(c), KREUZECK);
  await page.evaluate(() => window.__garmisch.settle());
  await page.evaluate(() => window.__garmisch.frame());
  const s = await page.evaluate(() => window.__garmisch.stats());
  const f = await page.evaluate(() => window.__garmisch.forestStats());
  treesWithin(q, 'kreuzeck 400 m', s, f);
}

/**
 * forest.spec's "terrain and trees within 75 % of the budget" for these four presets and Kreuzeck 400 m, on the same cold
 * page (it opened exactly this page: still, quality q, view v, WORST_TIME, then a frame): everything the renderer drew, both passes,
 * within TERRAIN_AND_TREES of the budget's triangles and calls; the trees' calls within their bound; nothing of the
 * forest pending; and trees drawn in the nearer forests of every view but the overview (the tint's alone, 26 km off) and
 * the Zugspitze (at device scale 1 its nearest forest is farther than a tree stays TREE_MIN_PX high). The same log line.
 */
function treesWithin(q: keyof typeof BUDGET, v: string, s: Stats & { trees: number }, f: { pending: boolean }): void {
  const b = BUDGET[q];
  const label = `${q} ${v}: ${s.triangles} triangles (terrain ${s.parts.terrain}, trees ${s.parts.trees}), ${s.calls} calls (trees ${s.treeCalls}), ${s.trees} trees`;
  console.log(label);
  expect(s.triangles, label).toBeLessThanOrEqual(SHARE.terrainAndTrees * b.triangles);
  expect(s.calls, label).toBeLessThanOrEqual(SHARE.terrainAndTrees * b.calls);
  expect(s.treeCalls, label).toBeLessThanOrEqual(TREE_CALLS[q]);
  expect(f.pending, label).toBe(false);
  if (v !== 'overview' && v !== 'zugspitze') expect(s.trees, label).toBeGreaterThan(1000);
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
test.describe('everything in one frame, on a phone (2.625)', { tag: FULL }, () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const q of ['low', 'medium', 'high'] as const) {
    for (const [name, cam] of Object.entries(BUSY)) {
      test(`budget ${q} ${name}: whole frame, and each part within its share`, async ({ page }, info) => {
        test.skip(info.project.name !== 'portrait', 'the phone held upright is enough');
        await cheapRaster(page);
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
test.describe('at a phone\'s pixel density (2.625)', { tag: FULL }, () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const q of ['low', 'medium', 'high'] as const) {
    for (const v of ['overview', 'classic', 'zugspitze', 'farchant']) {
      test(`budget ${q} ${v} at device scale 2.625`, async ({ page }, info) => {
        test.skip(info.project.name !== 'portrait', 'the phone held upright is enough');
        await cheapRaster(page);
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

// The review views (views.ts: the Kandahar close up, the town, the Eibsee, the tracks at Farchant, and the classic preset
// at night), likewise: upright and on its side at device scale 1, and on a phone held upright.
const VIEWS = Object.keys(REVIEW_VIEWS);
for (const q of ['low', 'medium', 'high'] as const) {
  for (const v of VIEWS) {
    test(`budget ${q} ${v}`, { tag: FULL }, async ({ page }) => {
      await cheapRaster(page);
      await openView(page, open, v, { quality: q, time: WORST_TIME });
      await page.evaluate(() => window.__garmisch.frame());
      const s = await page.evaluate(() => window.__garmisch.stats());
      const b = BUDGET[q];
      console.log(`budget ${q} ${v}: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls}; parts ${JSON.stringify(s.parts)}, tree calls ${s.treeCalls}`);
      expect(s.triangles).toBeLessThanOrEqual(b.triangles);
      expect(s.calls).toBeLessThanOrEqual(b.calls);
      expect(s.pixels).toBeLessThanOrEqual(b.maxPixels);
      shares(q, s, `${q} ${v}`);
    });
  }
}
test.describe('the review views at a phone\'s pixel density (2.625)', { tag: FULL }, () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const q of ['low', 'medium', 'high'] as const) {
    for (const v of VIEWS) {
      test(`budget ${q} ${v} at device scale 2.625`, async ({ page }, info) => {
        test.skip(info.project.name !== 'portrait', 'the phone held upright is enough');
        await cheapRaster(page);
        await openView(page, open, v, { quality: q, time: WORST_TIME });
        await page.evaluate(() => window.__garmisch.frame());
        const s = await page.evaluate(() => window.__garmisch.stats());
        const b = BUDGET[q];
        console.log(`budget ${q} ${v} at 2.625: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls}; parts ${JSON.stringify(s.parts)}, tree calls ${s.treeCalls}`);
        expect(s.triangles).toBeLessThanOrEqual(b.triangles);
        expect(s.calls).toBeLessThanOrEqual(b.calls);
        expect(s.pixels).toBeLessThanOrEqual(b.maxPixels);
        shares(q, s, `${q} ${v} at 2.625`);
      });
    }
  }
});

// With the snow of the model on the real map (every other test here has snow=off): the same views, on a phone, one page a
// quality. The snow is uniforms and textures of the materials there are: no triangle, draw call or program more.
test.describe('with the snow model\'s snow, on a phone (2.625)', { tag: FULL }, () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const q of ['low', 'medium', 'high'] as const) {
    test(`budgets hold with the baked snow (${q})`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright is enough');
      test.setTimeout(900_000);
      await cheapRaster(page);
      await open(page, { still: '1', quality: q, view: 'overview', time: WORST_TIME, snow: 'baked' });
      expect(await page.evaluate(() => window.__garmisch.snowSample(0, 0)), 'the snow is in').not.toBeNull();
      const b = BUDGET[q];
      for (const v of ['overview', 'classic', 'zugspitze', 'farchant', ...VIEWS.filter((v) => v !== 'classic-night'), ...Object.keys(BUSY)]) {
        await page.evaluate(([preset, cam]) => {
          if (cam) window.__garmisch.setCamera(cam);
          else window.__garmisch.flyTo(preset as 'classic', false);
          return window.__garmisch.settle();
        }, [v, (REVIEW_VIEWS as Record<string, { state: Parameters<Window['__garmisch']['setCamera']>[0] }>)[v]?.state ?? (BUSY as Record<string, (typeof BUSY)[keyof typeof BUSY]>)[v] ?? null] as const);
        const s = await frameStats(page);
        console.log(`budget ${q} ${v} with snow: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls}; parts ${JSON.stringify(s.parts)}, tree calls ${s.treeCalls}`);
        expect(s.triangles, v).toBeLessThanOrEqual(b.triangles);
        expect(s.calls, v).toBeLessThanOrEqual(b.calls);
        expect(s.pixels, v).toBeLessThanOrEqual(b.maxPixels);
        shares(q, s, `${q} ${v} with snow`);
      }
    });
  }
});

/**
 * Taps the station drawn nearest the middle of the screen (of those in view, tried in that order) until one is picked;
 * returns its name. A picked station adds its ring (pick/ringView.ts: two draw calls).
 */
async function selectStation(page: Page): Promise<string> {
  const f = JSON.parse(readFileSync('public/data/features.json', 'utf8')) as MapFeatures;
  const v = page.viewportSize()!;
  const placed = await page.evaluate((stations) => stations.map((st) => ({ name: st.name, p: window.__garmisch.project(st.x, st.y + 5, st.z) })),
    f.stations.map((st) => ({ name: st.name, x: st.x, y: st.y, z: st.z })));
  const candidates = placed.filter((c) => c.p.visible && c.p.x > 40 && c.p.x < v.width - 40 && c.p.y > 120 && c.p.y < v.height - 120)
    .sort((a, b) => Math.hypot(a.p.x - v.width / 2, a.p.y - v.height / 2) - Math.hypot(b.p.x - v.width / 2, b.p.y - v.height / 2));
  for (const c of candidates.slice(0, 8)) {
    const touch = await touchscreen(page);
    await touch.send({ 0: { x: c.p.x, y: c.p.y } });
    await touch.send({});
    await touch.detach();
    await page.evaluate(() => window.__garmisch.frame());
    const card = await page.evaluate(() => window.__garmisch.card());
    if (card?.sub === 'Lift station') return card.title;
  }
  throw new Error(`no station picked among ${candidates.length} in view`);
}

// With a station picked, its ring adds two draw calls and its triangles: at each quality's busiest view (the most
// triangles and calls in the runs above, on a phone: Garmisch from 1.5 km at low and medium, the farchant preset at
// high), the whole frame and the parts still hold.
const BUSIEST: Record<'low' | 'medium' | 'high', { name: string; view: string; cam: (typeof BUSY)[keyof typeof BUSY] | null }> = {
  low: { name: 'Garmisch 1.5 km', view: 'classic', cam: BUSY['Garmisch 1.5 km'] },
  medium: { name: 'Garmisch 1.5 km', view: 'classic', cam: BUSY['Garmisch 1.5 km'] },
  high: { name: 'farchant', view: 'farchant', cam: null },
};
/**
 * A station picked at the quality's busiest view (the page there, `before` its figures): whole frame and parts, the
 * ring's two calls included.
 */
async function stationPicked(page: Page, q: keyof typeof BUDGET, before: Awaited<ReturnType<typeof frameStats>>): Promise<void> {
  const station = await selectStation(page);
  await page.evaluate(() => window.__garmisch.settle());
  await page.evaluate(() => window.__garmisch.frame());
  const s = await page.evaluate(() => window.__garmisch.stats());
  const b = BUDGET[q];
  console.log(`budget ${q} ${BUSIEST[q].name}, ${station} picked: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls} `
    + `(${before.calls} before); parts ${JSON.stringify(s.parts)} (lifts ${before.parts.lifts} before), tree calls ${s.treeCalls}`);
  // The ring is drawn: the lifts' share holds its triangles (2 passes of 512).
  expect(s.parts.lifts).toBeGreaterThanOrEqual(before.parts.lifts + 1024);
  expect(s.triangles).toBeLessThanOrEqual(b.triangles);
  expect(s.calls).toBeLessThanOrEqual(b.calls);
  shares(q, s, `${q} ${BUSIEST[q].name} with ${station} picked`);
}

// The live sky (src/live/skyLayer.ts): its cloud shells are one draw call however many there are (2 to 4 a layer, 2 or 3
// layers), and the shadows and fog are drawn by the materials already there. With an overcast, a broken low deck and a
// sea of fog over the busiest frame of each quality, on a phone: at most 6 calls more than the clear sky (the global
// constraints' share for the sky), and the whole frame within its budget. Release only (FULL): a sweep of three skies
// at each quality; the gate keeps the rain and snow test below, whose frames hold the broken low deck and the overcast,
// sky and precipitation both on, and check the sky's calls there too.
const SKY_CALLS = 6;
test.describe('the live sky over the busiest frames, on a phone (2.625)', { tag: FULL }, () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const q of ['low', 'medium', 'high'] as const) {
    test(`budgets hold with an overcast and fog (${q}, ${BUSIEST[q].name})`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright is enough');
      test.setTimeout(600_000);
      await cheapRaster(page);
      await open(page, { still: '1', sky: '1', quality: q, view: BUSIEST[q].view, time: WORST_TIME });
      const cam = BUSIEST[q].cam;
      if (cam) {
        await page.evaluate((c) => window.__garmisch.setCamera(c), cam);
        await page.evaluate(() => window.__garmisch.settle());
      }
      await page.evaluate(() => window.__garmisch.frame());
      const clear = await page.evaluate(() => window.__garmisch.stats());
      const b = BUDGET[q];
      for (const kind of ['overcast-mid', 'broken-low', 'sea-of-fog'] as const) {
        await page.evaluate((k) => window.__garmisch.setTestSky(k), kind);
        await page.evaluate(() => window.__garmisch.frame());
        const s = await page.evaluate(() => window.__garmisch.stats());
        console.log(`budget ${q} ${BUSIEST[q].name}, ${kind}: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls} `
          + `(${clear.calls} clear, ${clear.triangles} triangles)`);
        expect(s.calls - clear.calls).toBeLessThanOrEqual(SKY_CALLS);
        expect(s.triangles).toBeLessThanOrEqual(b.triangles);
        expect(s.calls).toBeLessThanOrEqual(b.calls);
        shares(q, s, `${q} ${BUSIEST[q].name} under ${kind}`);
      }
    });
  }
});

// Rain and snow (src/live/precipLayer.ts) under the live sky: the near particles are one instanced draw call, and the veil
// is drawn by the materials already there. With snow everywhere and a broken low deck, and with rain and snow by height
// under an overcast, over the busiest frame of each quality, on a phone: at most 2 calls more than the sky alone (the
// global constraints' share for precipitation), the sky alone at most SKY_CALLS more than the clear sky, and the whole
// frame, sky and precipitation both on, within its budget.
const PRECIP_CALLS = 2;
// (These pages, and the live sky's above, open with sky=1: the materials carry the live sky's include from the start, as
// with live data on, so the test sky and rain do not compile them again.)
/** Snow and rain under the sky at the quality's busiest view (the page there, `clear` its figures): budgets hold. */
async function rainAndSnow(page: Page, q: keyof typeof BUDGET, clear: Awaited<ReturnType<typeof frameStats>>): Promise<void> {
  const b = BUDGET[q];
  for (const [sky, rain] of [['broken-low', 'snow-all'], ['overcast-mid', 'mixed-by-height']] as const) {
    await page.evaluate((k) => window.__garmisch.setTestRain(k), null);
    await page.evaluate((k) => window.__garmisch.setTestSky(k), sky);
    const skyOnly = await page.evaluate(() => window.__garmisch.stats());
    expect(skyOnly.calls - clear.calls).toBeLessThanOrEqual(SKY_CALLS);
    await page.evaluate((k) => window.__garmisch.setTestRain(k), rain);
    const s = await page.evaluate(() => window.__garmisch.stats());
    const st = await page.evaluate(() => window.__garmisch.precipStats());
    console.log(`budget ${q} ${BUSIEST[q].name}, ${sky} + ${rain}: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls} `
      + `(${skyOnly.calls} calls, ${skyOnly.triangles} triangles under the sky alone; ${clear.calls} clear, ${clear.triangles} triangles); `
      + `particles ${st.particles}`);
    expect(st.particles).toBeGreaterThan(0);
    expect(s.calls - skyOnly.calls).toBeLessThanOrEqual(PRECIP_CALLS);
    expect(s.triangles).toBeLessThanOrEqual(b.triangles);
    expect(s.calls).toBeLessThanOrEqual(b.calls);
    shares(q, s, `${q} ${BUSIEST[q].name} under ${sky} with ${rain}`);
  }
}

/** The renderer's figures of a frame drawn now. */
async function frameStats(page: Page) {
  await page.evaluate(() => window.__garmisch.frame());
  return page.evaluate(() => window.__garmisch.stats());
}

// The station test and the rain and snow test open the same page, the quality's busiest view on a phone (sky=1 changes
// nothing drawn: the materials carry the sky's include, which with no sky returns its input): one page for both. The
// rain and snow first, from the page as it opened; then the sky and the rain off again, the frame back to the clear
// one's figures (checked), and the station picked, from there.
test.describe('the busiest frames, on a phone (2.625)', () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const q of ['low', 'medium', 'high'] as const) {
    test(`budgets hold with snow and rain under the sky (${q}, ${BUSIEST[q].name}); budget ${q} ${BUSIEST[q].name} with a station picked: whole frame and parts, the ring's two calls included`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright is enough');
      // Opening, the rain and snow, the tap and the settle after it take up to about 4 min at high on this machine.
      test.setTimeout(600_000);
      await cheapRaster(page);
      await open(page, { still: '1', sky: '1', quality: q, view: BUSIEST[q].view, time: WORST_TIME });
      const cam = BUSIEST[q].cam;
      if (cam) {
        await page.evaluate((c) => window.__garmisch.setCamera(c), cam);
        await page.evaluate(() => window.__garmisch.settle());
      }
      const clear = await frameStats(page);
      await test.step(`budgets hold with snow and rain under the sky (${q}, ${BUSIEST[q].name})`, () => rainAndSnow(page, q, clear));
      await page.evaluate(() => window.__garmisch.setTestRain(null));
      await page.evaluate(() => window.__garmisch.setTestSky(null));
      const before = await frameStats(page);
      expect({ triangles: before.triangles, calls: before.calls, parts: before.parts }, 'the clear frame again')
        .toEqual({ triangles: clear.triangles, calls: clear.calls, parts: clear.parts });
      await test.step(`budget ${q} ${BUSIEST[q].name} with a station picked: whole frame and parts, the ring's two calls included`, () => stationPicked(page, q, before));
    });
  }
});
