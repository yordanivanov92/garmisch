import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { MapFeatures } from '../../src/data/formats';
import { cheapRaster, consoleErrors, FULL, open } from './helpers';

// The busyness drawn as skiers and queues (src/live/figureView.ts), from the live client's fixture (live=fixture: the
// recorded weather and a made-up resort status on Saturday 5 December 2026, its clock at 11:00 in Germany). The time
// shown picks the estimate: the fixture's own minute is very busy in Garmisch-Classic, 08:31 (the lifts' first minute)
// moderate with a quarter of the skiers, 21:00 closed
// (tests/unit/live/figures.test.ts and client.test.ts cover the plan, the motion and the time).

// Every test here has a page of its own: they run in parallel across the workers (playwright.config.ts). Not the shared
// map page: most run the live client (live=fixture), whose state the shared page's reset does not restore, and the rest
// set the busyness hook or the figures' snow (setBusyness, figureSnow), or measure the whole frame on a cold page.
// The tests that read figures, labels and cards only draw with cheap raster (helpers.ts); the motion test reads pixels.
test.describe.configure({ mode: 'parallel' });

const features = JSON.parse(readFileSync(new URL('../../public/data/features.json', import.meta.url), 'utf8')) as MapFeatures;
/** A time of 5 December 2026 in Germany (CET), as an ISO instant. */
const local = (h: number, m = 0): string => new Date(Date.UTC(2026, 11, 5, h - 1, m)).toISOString();
const EARLY = local(8, 31);
const VERY_BUSY = local(11);
const NIGHT = local(21);

// Literal copy of the whole-frame budgets in the global constraints; shadow pass included.
const BUDGET = {
  low: { triangles: 420_000, calls: 70, figures: 300 },
  medium: { triangles: 1_050_000, calls: 105, figures: 600 },
  high: { triangles: 2_100_000, calls: 150, figures: 1000 },
} as const;

type Stats = Awaited<ReturnType<typeof figureStats>>;
const figureStats = (page: Page) => page.evaluate(() => window.__garmisch.figureStats());

/** Shows the time `iso` and waits until the figures drawn are those of its estimate (the live client sets the hook). */
async function showTime(page: Page, iso: string): Promise<Stats> {
  await page.evaluate((t) => window.__garmisch.setTime(t), iso);
  await page.waitForFunction((t) => window.__garmisch.overlays.busyness.get()?.at.getTime() === Math.floor(Date.parse(t) / 60_000) * 60_000, iso);
  await page.evaluate(() => window.__garmisch.frame());
  return figureStats(page);
}

/** Busy shows more figures than quiet; closed shows none (the page open at EARLY, labels on). */
async function busyQuietClosed(page: Page): Promise<void> {
  const quiet = await showTime(page, EARLY);
  const busy = await showTime(page, VERY_BUSY);
  const closed = await showTime(page, NIGHT);
  console.log(`figures planned / drawn: quiet ${JSON.stringify(quiet.planned)} / ${JSON.stringify(quiet.drawn)}, `
    + `very busy ${JSON.stringify(busy.planned)} / ${JSON.stringify(busy.drawn)}, closed ${JSON.stringify(closed.drawn)}`);
  expect(quiet.drawn.skiers).toBeGreaterThan(0);
  expect(busy.planned.skiers).toBeGreaterThan(2 * quiet.planned.skiers);
  expect(busy.drawn.skiers).toBeGreaterThan(2 * quiet.drawn.skiers);
  expect(busy.planned.skiers + busy.planned.queuers).toBeLessThanOrEqual(busy.max);
  expect([closed.planned, closed.drawn]).toEqual([{ skiers: 0, queuers: 0 }, { skiers: 0, queuers: 0 }]);
  expect(closed.triangles).toBe(0);
  // the area's label says the level in the core's words; at night, closed
  const label = async () => (await page.evaluate(() => window.__garmisch.labels())).find((l) => l.id.split('#')[0] === 'area:garmisch-classic')?.text;
  await showTime(page, VERY_BUSY);
  await expect.poll(label).toBe('Garmisch-Classic · very busy');
  await showTime(page, NIGHT);
  await expect.poll(label).toBe('Garmisch-Classic · closed');
  expect(consoleErrors(page)).toEqual([]);
}

/** An area's card says its level is an estimate, and why it is uncertain (the time 12:30 shown, labels on). */
async function areaCard(page: Page): Promise<void> {
  // (before the fixture's lift status has come: unknown)
  await page.waitForFunction(() => window.__garmisch.labels().some((l) => l.id.split('#')[0] === 'area:garmisch-classic' && l.text.includes('very busy')));
  // the area's label, at whichever of its points is in view
  const box = (await page.evaluate(() => window.__garmisch.labels())).find((l) => l.id.split('#')[0] === 'area:garmisch-classic')!;
  // 90 minutes after the fixture's lift status (11:00): the level carries that page, uncertain, "~" on the label, the
  // page's own time on the card
  expect(box.text).toBe('Garmisch-Classic · ~very busy');
  expect(await page.evaluate((b) => window.__garmisch.pick(b.x + b.w / 2, b.y + b.h / 2), box)).toEqual({ kind: 'area', id: 'area:garmisch-classic' });
  await page.mouse.click(box.x + box.w / 2, box.y + box.h / 2);
  await expect.poll(() => page.evaluate(() => window.__garmisch.card())).toEqual({
    title: 'Garmisch-Classic', sub: 'Busyness: estimate, not a count',
    facts: ['~very busy', 'weekend, sunny', 'lift status from 11:00', expect.stringMatching(/^1 figure ≈ \d+ (person|people)$/)],
  });
  // the scale said is the one in effect: the quality's share (medium: one figure for every 2), or more where the cap binds
  const scale = Number(/≈ (\d+)/.exec((await page.evaluate(() => window.__garmisch.card()))!.facts[3])![1]);
  expect(scale).toBe(Math.max(1, Math.round((await figureStats(page)).peoplePerFigure)));
  expect(scale).toBeGreaterThanOrEqual(2);
  expect(consoleErrors(page)).toEqual([]);
}

/** Shows the busyness hook `b` with these lifts' shares of the longest wait shown (30 min), and waits for a frame. */
async function withWaits(page: Page, lifts: Record<string, number>): Promise<void> {
  await page.evaluate((ls) => {
    const b = window.__garmisch.overlays.busyness.get();
    return window.__garmisch.setBusyness({ at: b?.at ?? new Date(), estimate: true, pistes: { ...(b?.pistes ?? {}) }, lifts: ls, queues: { ...(b?.queues ?? {}) } });
  }, lifts);
  await page.evaluate(() => window.__garmisch.frame());
}

const overlapping = (ls: { text: string; x: number; y: number; w: number; h: number }[]): string[] =>
  ls.flatMap((a, i) => ls.slice(i + 1).filter((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)
    .map((b) => `${a.text} / ${b.text}`));

// The wait is set here, on the lift the classic preset labels (the Längenfelderbahn): the fixture's estimate gives a
// wait of 5 minutes or more only to the Hochalmbahn, whose label the placement leaves out in this view and in the
// views round it that were tried (the lift labels' placement is not this task's).
test('a lift\'s label and card say its estimated wait; none under 5 minutes', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(400_000);
  await cheapRaster(page);
  await open(page, { still: '1', live: 'off', view: 'classic', time: VERY_BUSY, labels: 'on' });
  const id = (name: string) => features.lifts.find((l) => l.name === name)!.id;
  const L = id('Längenfelderbahn');
  await withWaits(page, { [L]: 0.5, [id('Osterfelderkopflift')]: 0.05 });
  await page.waitForFunction((l) => window.__garmisch.labels().some((x) => x.id === l && x.text === 'Längenfelderbahn · ~15 min'), L);
  const labels = await page.evaluate(() => window.__garmisch.labels());
  // no wait said for a lift under 5 minutes or without one
  expect(labels.filter((l) => l.kind === 'lift' && l.id !== L && / · ~\d+ min$/.test(l.text))).toEqual([]);
  expect(overlapping(labels)).toEqual([]);
  const box = labels.find((l) => l.id === L)!;
  await page.mouse.click(box.x + box.w / 2, box.y + box.h / 2);
  await expect.poll(async () => (await page.evaluate(() => window.__garmisch.card()))?.title).toBe('Längenfelderbahn');
  expect((await page.evaluate(() => window.__garmisch.card()))!.facts.at(-1)).toBe('~15 min queue');
  // busyness off: the label is the name again
  await page.evaluate(() => window.__garmisch.setBusyness(null));
  await page.waitForFunction((l) => window.__garmisch.labels().some((x) => x.id === l && x.text === 'Längenfelderbahn'), L);
  expect(consoleErrors(page)).toEqual([]);
});

/** No figures on a bare piste (labels off). */
async function barePiste(page: Page): Promise<void> {
  const before = await showTime(page, VERY_BUSY);
  // the piste with the most figures in view goes bare (no snow within 40 m of its centre lines), the rest keep theirs
  const [id] = Object.entries(before.byPiste).sort((a, b) => b[1] - a[1])[0];
  const piste = features.pistes.find((p) => p.id === id)!;
  const lines = piste.segments.map((i) => features.segments[i].line);
  await page.evaluate((ls) => window.__garmisch.figureSnow((x, z) => {
    for (const l of ls) {
      for (let k = 0; k + 5 < l.length; k += 3) {
        const ux = l[k + 3] - l[k], uz = l[k + 5] - l[k + 2];
        const len2 = ux * ux + uz * uz;
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - l[k]) * ux + (z - l[k + 2]) * uz) / len2)) : 0;
        if (Math.hypot(x - l[k] - t * ux, z - l[k + 2] - t * uz) < 40) return 0;
      }
    }
    return 1;
  }), lines);
  const bare = await figureStats(page);
  console.log(`bare ${id} (${piste.name}): ${before.byPiste[id]} figures before, ${bare.byPiste[id] ?? 0} after; `
    + `skiers ${before.drawn.skiers} -> ${bare.drawn.skiers}`);
  expect(before.byPiste[id]).toBeGreaterThan(0);
  expect(bare.byPiste[id] ?? 0).toBe(0);
  expect(bare.drawn.skiers).toBeGreaterThan(0);
  // all bare: no skier anywhere; the snow back: the skiers back
  await page.evaluate(() => window.__garmisch.figureSnow(() => 0));
  expect((await figureStats(page)).drawn.skiers).toBe(0);
  await page.evaluate(() => window.__garmisch.figureSnow(null));
  expect((await figureStats(page)).byPiste).toEqual(before.byPiste);
  expect(consoleErrors(page)).toEqual([]);
}

// The three tests above open the same page (still, the live client's fixture, the classic view) but for the time shown
// and the labels: one page for the three, a step each. The time is set as the tests set it (showTime: the busyness hook
// of that minute, from the live client), the card closed and the labels turned off between them, as each page opened.
test('busy shows more figures than quiet; closed shows none; an area\'s card says its level is an estimate, and why it is uncertain; no figures on a bare piste', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(900_000);
  await cheapRaster(page);
  await open(page, { still: '1', live: 'fixture', view: 'classic', time: EARLY, labels: 'on' });
  await test.step('busy shows more figures than quiet; closed shows none', () => busyQuietClosed(page));
  await showTime(page, local(12, 30));
  await test.step('an area\'s card says its level is an estimate, and why it is uncertain', () => areaCard(page));
  await page.evaluate(() => window.garmischBack?.());
  await expect.poll(() => page.evaluate(() => window.__garmisch.card())).toBeNull();
  await page.evaluate(() => window.__garmisch.setLabels(false));
  await test.step('no figures on a bare piste', () => barePiste(page));
});

test('figures that stand still draw no frame: a fixed time, the loop rests', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(600_000);
  // The render count only: no pixel is read. still=open: the live loop from the first complete frame on (the figures'
  // cold start in the live loop is the motion test's, below, in the full run).
  await cheapRaster(page);
  await open(page, { still: 'open', live: 'fixture', view: 'classic', time: VERY_BUSY });
  await page.waitForFunction(() => window.__garmisch.figureStats().drawn.skiers > 0);
  await page.evaluate(() => window.__garmisch.settle());
  // any count's fade takes 20 s; after it nothing moves (the time is fixed, as the lifts' carriers)
  await page.waitForFunction(() => !window.__garmisch.figureStats().animating, undefined, { timeout: 120_000 });
  const before = await page.evaluate(() => window.__garmisch.stats().renders);
  await page.waitForTimeout(3000);
  expect(await page.evaluate(() => window.__garmisch.stats().renders)).toBe(before);
  // The figures are in the live loop too (App.goLive hands it on to them): without busyness they fade out over 20 s,
  // where still mode would show them gone in the next frame.
  const drawn = (await figureStats(page)).drawn.skiers;
  await page.evaluate(() => window.__garmisch.setBusyness(null));
  const fading = await figureStats(page);
  expect(fading.animating, 'the figures fade').toBe(true);
  expect(fading.drawn.skiers).toBeGreaterThan(drawn / 2);
  expect(consoleErrors(page)).toEqual([]);
});

/**
 * Very busy beyond any estimate: every piste full and every lift's queue at its longest, so the figures reach the
 * quality's cap. The whole frame holds its budget, and the figures add at most 2 draw calls (the trees' calls, which
 * take what the frame leaves, set aside).
 */
for (const q of ['low', 'medium', 'high'] as const) {
  test(`budgets hold at very busy: ${q}`, async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'one orientation is enough');
    test.setTimeout(400_000);
    await cheapRaster(page);
    await open(page, { still: '1', quality: q, view: 'classic', time: VERY_BUSY, live: 'off' });
    await page.evaluate(() => window.__garmisch.frame());
    const without = await page.evaluate(() => window.__garmisch.stats());
    await page.evaluate(({ pistes, lifts }) => window.__garmisch.setBusyness({
      at: new Date(), estimate: true, pistes: Object.fromEntries(pistes.map((id) => [id, 1])), lifts: {},
      queues: Object.fromEntries(lifts.map((id) => [id, 5000])),
    }), { pistes: features.pistes.map((p) => p.id), lifts: features.lifts.map((l) => l.id) });
    await page.evaluate(() => window.__garmisch.frame());
    const s = await page.evaluate(() => window.__garmisch.stats());
    const f = await figureStats(page);
    const b = BUDGET[q];
    const extraCalls = (s.calls - s.treeCalls) - (without.calls - without.treeCalls);
    console.log(`very busy ${q}: ${s.triangles} triangles of ${b.triangles}, ${s.calls} calls of ${b.calls}; figures planned `
      + `${JSON.stringify(f.planned)}, drawn ${JSON.stringify(f.drawn)}, ${f.triangles} triangles, ${extraCalls} calls more than without `
      + `(${without.calls} calls, ${without.triangles} triangles); parts ${JSON.stringify(s.parts)}`);
    expect(f.planned.skiers + f.planned.queuers).toBeLessThanOrEqual(b.figures);
    expect(f.planned.skiers + f.planned.queuers).toBeGreaterThan(0.95 * b.figures);
    expect(f.drawn.skiers).toBeGreaterThan(0);
    expect(s.parts.figures).toBe(f.triangles);
    expect(s.triangles).toBeLessThanOrEqual(b.triangles);
    expect(s.calls).toBeLessThanOrEqual(b.calls);
    expect(extraCalls).toBeLessThanOrEqual(2);
    expect(consoleErrors(page)).toEqual([]);
  });
}

// Pictures for review, on request only: REVIEW_DIR=<dir> npx playwright test figures --project portrait --trace off
// Classic and Zugspitze at quiet, busy and very busy (the fixture's estimate at those times), a queue close up, and two
// frames 2 s apart.
test.describe('pictures', () => {
  test.skip(!process.env.REVIEW_DIR, 'pictures are made on request (REVIEW_DIR)');
  const dir = process.env.REVIEW_DIR!;
  const TIMES = {
    classic: { 'early-moderate': EARLY, busy: local(10), 'very-busy': VERY_BUSY },
    zugspitze: { quiet: local(8, 45), busy: local(10), 'very-busy': VERY_BUSY },
  } as const;
  for (const [view, times] of Object.entries(TIMES)) {
    test(`pictures of ${view}`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'one orientation is enough');
      test.setTimeout(900_000);
      await open(page, { still: '1', live: 'fixture', view, time: Object.values(times)[0], quality: 'medium', labels: 'on' });
      for (const [name, t] of Object.entries(times)) {
        const s = await showTime(page, t);
        console.log(`${view} ${name}: ${JSON.stringify(s.planned)} planned, ${JSON.stringify(s.drawn)} drawn`);
        await page.screenshot({ path: `${dir}/${view}-${name}.png` });
      }
    });
  }

  // The longest lift labels: the fixture's estimate at very busy with every lift's wait at 30 minutes, so each lift
  // label is as long as it gets ("· ~30 min"); no two labels overlap. Then a lift's card with its wait.
  test('pictures of the waits on the lift labels, classic and Zugspitze at very busy; a lift card', async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'one orientation is enough');
    test.setTimeout(900_000);
    await open(page, { still: '1', live: 'fixture', view: 'classic', time: VERY_BUSY, quality: 'medium', labels: 'on' });
    const all = Object.fromEntries(features.lifts.map((l) => [l.id, 1]));
    await showTime(page, VERY_BUSY);
    const estimated = await page.evaluate(() => window.__garmisch.overlays.busyness.get());
    for (const view of ['classic', 'zugspitze'] as const) {
      await page.evaluate((v) => window.__garmisch.flyTo(v, false), view);
      await page.evaluate((b) => window.__garmisch.setBusyness(b), estimated);
      const texts = async () => (await page.evaluate(() => window.__garmisch.labels())).map((l) => l.text);
      const before = await texts();
      await withWaits(page, all);
      await page.waitForFunction(() => window.__garmisch.labels().filter((l) => l.kind === 'lift').every((l) => l.text.endsWith(' · ~30 min')));
      const labels = await page.evaluate(() => window.__garmisch.labels());
      console.log(`${view} labels without waits: ${JSON.stringify(before)}; with every lift at 30 min: ${JSON.stringify(labels.map((l) => l.text))}`);
      expect(overlapping(labels)).toEqual([]);
      await page.screenshot({ path: `${dir}/${view}-very-busy-waits.png` });
    }
    await page.evaluate(() => window.__garmisch.flyTo('classic', false));
    await showTime(page, VERY_BUSY);
    const L = features.lifts.find((l) => l.name === 'Längenfelderbahn')!.id;
    await withWaits(page, { [L]: 0.5 });
    await page.waitForFunction((l) => window.__garmisch.labels().some((x) => x.id === l && x.text.endsWith(' · ~15 min')), L);
    const box = (await page.evaluate(() => window.__garmisch.labels())).find((l) => l.id === L)!;
    await page.mouse.click(box.x + box.w / 2, box.y + box.h / 2);
    await expect.poll(async () => (await page.evaluate(() => window.__garmisch.card()))?.facts.at(-1)).toBe('~15 min queue');
    await page.evaluate(() => window.__garmisch.frame());
    await page.screenshot({ path: `${dir}/classic-lift-card.png` });
  });

  const DEG = Math.PI / 180;
  test('pictures close up: two queues at 110 m, 1.5 km and 3 km; skiers from 1.2 km, 2 s apart', async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'one orientation is enough');
    test.setTimeout(900_000);
    // 09:30: queues at the cable cars' valley stations (the morning's wave up)
    const T = local(9, 30);
    await open(page, { still: '1', live: 'fixture', time: T, quality: 'medium' });
    await showTime(page, T);
    for (const [name, liftName] of [['eibsee', 'Seilbahn Zugspitze'], ['alpspitz', 'Alpspitzbahn']] as const) {
      const lift = features.lifts.find((l) => l.name === liftName)!;
      const s0 = lift.supports[0], s1 = lift.supports[1];
      // looking up the lift from a little to one side
      const up = Math.atan2(s1.x - s0.x, -(s1.z - s0.z));
      const look = (x: number, z: number, distance: number, tilt: number) => page.evaluate((cam) => {
        window.__garmisch.setCamera(cam);
        return window.__garmisch.settle();
      }, { tx: x, tz: z, distance, azimuth: up + 0.5, tilt: tilt * DEG });
      await look(s0.x, s0.z, 300, 30);
      const front = (await figureStats(page)).queueAt[lift.id] ?? { x: s0.x, z: s0.z };
      for (const [d, tilt] of [[110, 30], [1500, 30], [3000, 25]] as const) {
        await look(front.x, front.z, d, tilt);
        const st = await figureStats(page);
        console.log(`queue ${name} ${d} m: ${JSON.stringify(st.byQueue)}, planned ${JSON.stringify(st.planned)}, 1 figure ≈ ${st.peoplePerFigure} people`);
        await page.screenshot({ path: `${dir}/queue-${name}-${d}m.png` });
      }
    }
    // skiers from 1.2 km on the piste with the most of them in the classic view, at T and 2 s later
    await page.evaluate(() => window.__garmisch.flyTo('classic', false));
    const most = Object.entries((await showTime(page, VERY_BUSY)).byPiste).sort((x, y) => y[1] - x[1])[0][0];
    const k = features.pistes.find((p) => p.id === most)!;
    console.log(`skiers close up: ${k.name}, at its label`);
    for (const [name, t] of [['close-1.2km-t0', VERY_BUSY], ['close-1.2km-t2s', new Date(Date.parse(VERY_BUSY) + 2000).toISOString()]]) {
      await page.evaluate((iso) => window.__garmisch.setTime(iso), t);
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); },
        { tx: k.label[0], tz: k.label[2], distance: 1200, azimuth: 194.5 * DEG, tilt: 30 * DEG });
      console.log(`${name}: ${JSON.stringify((await figureStats(page)).drawn)}`);
      await page.screenshot({ path: `${dir}/${name}.png` });
    }
  });
});

/** A skier that rose by more than this between two frames started its run again at the top, m. */
const LOOP_RISE_M = 20;

// The live motion in the running app: the time follows the clock (the page's clock set to the fixture's day and
// running), not still mode. While in use the skiers move down their pistes; idle, everything holds and no frame is
// drawn; a touch, and they go on from where they stood. It compares pictures: no cheap raster.
// In the gate the page opens with still=open (the first complete frame in still mode, then the live loop): what the test
// checks is what the live loop does once open. The same test from a true cold start in the live loop (no still=open:
// the live layers' own start, from the first frame, about 3 minutes in software) is release only (FULL). The live
// loop's cold opening stays in the gate (ondemand.spec's first test), as do the live layers' start after the first
// frame (live.spec: the runtime fetched after it, the hooks filled) and the figures in the live loop (the rest test).
for (const opening of ['still=open', 'a cold start in the live loop'] as const) {
  test(`the figures move while the map is in use, hold still when idle, and go on from there (${opening})`, { tag: opening === 'still=open' ? [] : FULL }, async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'one orientation is enough');
    test.setTimeout(900_000);
    const dir = process.env.REVIEW_DIR;
    await page.clock.install({ time: new Date(VERY_BUSY) });
    await page.clock.resume();
    await open(page, { ...(opening === 'still=open' ? { still: 'open' } : {}), live: 'fixture', view: 'classic', quality: 'medium' });
    await page.waitForFunction(() => window.__garmisch.figureStats().drawn.skiers > 50, undefined, { timeout: 300_000 });
    // in use: a touch (the camera set where it is), then two frames 2 s apart
    await page.evaluate(() => window.__garmisch.setCamera({}));
    await page.evaluate(() => window.__garmisch.frame());
    const a = await figureStats(page);
    const rendersA = await page.evaluate(() => window.__garmisch.stats().renders);
    const shotA = await page.screenshot(dir ? { path: `${dir}/motion-a.png` } : {});
    await page.waitForTimeout(2000);
    await page.evaluate(() => window.__garmisch.frame());
    const b = await figureStats(page);
    const rendersB = await page.evaluate(() => window.__garmisch.stats().renders);
    const shotB = await page.screenshot(dir ? { path: `${dir}/motion-b-2s-later.png` } : {});
    expect(rendersB).toBeGreaterThan(rendersA);
    expect(shotA.equals(shotB)).toBe(false);
    // the same skiers, moved down their pistes by the motion time between the two frames (measured: however slow the
    // frames, the bounds follow it) at 6-14 m/s along their runs; seen from above, and slowed where a run climbs, at least
    // 1 m/s; at most 14 m/s and the turns (× 1.5). Those that reached the bottom of their run meanwhile start again at
    // the top: they rose (by more than LOOP_RISE_M, which no skier on a run climbs in that time) and are left out; the
    // longer the time between the frames, the more of them
    const dt = (b.motionMs - a.motionMs) / 1000;
    expect(dt).toBeGreaterThan(1);
    const all = a.sample.flatMap((p) => {
      const q = b.sample.find((x) => x.id === p.id && x.k === p.k);
      return q ? [{ d: Math.hypot(q.x - p.x, q.z - p.z), dy: q.y - p.y }] : [];
    });
    const moves = all.filter((m) => m.dy <= LOOP_RISE_M);
    console.log(`motion over ${dt.toFixed(2)} s: ${all.length} skiers tracked, ${all.length - moves.length} started again at the top; `
      + `moved ${all.map((m) => m.d.toFixed(1)).join(', ')} m; down ${all.map((m) => (-m.dy).toFixed(1)).join(', ')} m`);
    expect(moves.length).toBeGreaterThanOrEqual(5);
    const plausible = moves.filter((m) => m.d >= 1 * dt && m.d <= 21 * dt + 5);
    expect(plausible.length).toBeGreaterThanOrEqual(Math.ceil(moves.length * 0.8));
    expect(moves.filter((m) => m.dy < 0).length).toBeGreaterThanOrEqual(Math.ceil(moves.length * 0.6));
    // idle: held, no frame drawn. Watched on the page's clock, within one minute: a new minute draws a frame of its own
    // (the settings' clock moves the sun on, every 10 s; the live client's busyness is the new minute's), as in live.spec's
    // hooks test. A window of real time can cross a minute (one frame more was seen in a gate run at 4 workers). Held at
    // 15 s into the next minute: 5 s later the settings' clock has seen it.
    await page.evaluate(() => window.__garmisch.holdStill());
    const heldAt = await page.evaluate(() => Date.now());
    const heldStats = await figureStats(page);
    const heldFrom = await page.evaluate(() => window.__garmisch.stats().renders);
    await page.clock.pauseAt(Math.ceil(heldAt / 60_000) * 60_000 + 15_000);
    await page.clock.runFor(5_000);
    const held = await page.evaluate(() => window.__garmisch.stats().renders);
    // the new minute's frame was drawn (the sun moved on), and the held figures stand where they stood in it: the motion's
    // time unchanged (no jump to the clock's time in a picture held still)
    expect(held).toBeGreaterThan(heldFrom);
    expect((await figureStats(page)).motionMs).toBe(heldStats.motionMs);
    if (dir) await page.screenshot({ path: `${dir}/idle-held.png` });
    await page.clock.runFor(3_000);
    expect(await page.evaluate(() => window.__garmisch.stats().renders)).toBe(held);
    if (dir) await page.screenshot({ path: `${dir}/idle-held-3s-later.png` });
    await page.clock.resume();
    // a touch: on from where they stood. The motion's time goes on by the frame's time only, not by the idle time (from
    // the hold, through the clock's move to the next minute, to the touch)
    await page.evaluate(() => window.__garmisch.setCamera({}));
    await page.evaluate(() => window.__garmisch.frame());
    const resumed = await figureStats(page);
    const wall = ((await page.evaluate(() => Date.now())) - heldAt) / 1000;
    const dtResume = (resumed.motionMs - heldStats.motionMs) / 1000;
    console.log(`resume: ${wall.toFixed(1)} s on the clock since held, ${dtResume.toFixed(2)} s of motion`);
    expect(dtResume).toBeLessThan(wall - 2.5);
    if (dir) await page.screenshot({ path: `${dir}/idle-resumed.png` });
    // (one that reached the bottom of its run meanwhile starts again at the top: left out, as above)
    const jumps = heldStats.sample.flatMap((p) => {
      const q = resumed.sample.find((x) => x.id === p.id && x.k === p.k);
      return q && q.y - p.y <= LOOP_RISE_M ? [Math.hypot(q.x - p.x, q.z - p.z)] : [];
    });
    console.log(`resume: ${jumps.length} skiers tracked; moved ${jumps.map((d) => d.toFixed(1)).join(', ')} m`);
    expect(jumps.length).toBeGreaterThanOrEqual(5);
    expect(jumps.filter((d) => d <= 21 * dtResume + 5).length).toBeGreaterThanOrEqual(Math.ceil(jumps.length * 0.8));
    expect(consoleErrors(page)).toEqual([]);
  });
}
