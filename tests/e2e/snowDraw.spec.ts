import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type { SnowTestField } from '../../src/snow/snowLayer';
import { serveFixture } from '../fixtures/serve';
import { expect, FULL, open, test, testConsoleErrors } from './helpers';
import { openView } from './views';

// The snow frames as drawn (src/snow/snowGlsl.ts, terrain/groundSnow.ts): on the ground, the pistes, the trees and the
// roofs, by fixed test fields on the fixture map, and by the baked frames on the real one.

test.describe.configure({ mode: 'default' });
test.afterEach(() => { expect(testConsoleErrors()).toEqual([]); });

const NOON = '2026-12-21T12:30:00Z';
const DEG = Math.PI / 180;
/** Open meadow of the fixture map: no forest, road, piste or building within 300 m; ground of a few degrees. */
const MEADOW = { x: 1000, z: 1900 };
/** Straight down on it: x grows to the right of the picture. */
const DOWN = { tx: MEADOW.x, tz: MEADOW.z, distance: 420, azimuth: 0, tilt: 85 * DEG };
/** Over the fixture's village (12 houses on open ground). */
const VILLAGE = { tx: -1800, tz: -1800, distance: 260, azimuth: 0, tilt: 60 * DEG };

async function look(page: Page, cam: Record<string, number>): Promise<void> {
  await page.evaluate((s) => { window.__garmisch.setCamera(s); return window.__garmisch.settle(); }, cam);
}
const fixed = (page: Page, field: Extract<SnowTestField, string> | null) => page.evaluate((f) => window.__garmisch.snowField(f), field);
/** An even field: natural and piste water content and new snow, mm. */
const even = (page: Page, sweMm: number, pisteSweMm = sweMm, freshMm = 0) => page.evaluate(([n, p, f]) =>
  window.__garmisch.snowField(() => ({ sweMm: n, pisteSweMm: p, freshMm: f, depthMm: 4 * n })), [sweMm, pisteSweMm, freshMm]);

const picture = async (page: Page) => PNG.sync.read(await page.locator('canvas').screenshot());
/** Brightness (mean of red, green, blue) of a box of the picture, in shares of its size, row by row. */
function box(png: PNG, x0: number, y0: number, x1: number, y1: number): { w: number; h: number; v: Float64Array } {
  const [c0, c1, r0, r1] = [x0 * png.width, x1 * png.width, y0 * png.height, y1 * png.height].map(Math.round);
  const v = new Float64Array((c1 - c0) * (r1 - r0));
  for (let r = r0, k = 0; r < r1; r++) for (let c = c0; c < c1; c++, k++) {
    const o = (r * png.width + c) * 4;
    v[k] = (png.data[o] + png.data[o + 1] + png.data[o + 2]) / 3;
  }
  return { w: c1 - c0, h: r1 - r0, v };
}
/** The middle of the picture, clear of the controls. */
const middle = (png: PNG) => box(png, 0.05, 0.25, 0.95, 0.75);
const mean = (v: Float64Array) => v.reduce((a, b) => a + b, 0) / v.length;
const share = (v: Float64Array, is: (x: number) => boolean) => v.reduce((n, x) => n + (is(x) ? 1 : 0), 0) / v.length;
/** Whether two pictures are alike to within `by` at a pixel (i: where it starts in the data). */
const alike = (a: PNG, b: PNG, i: number, by: number) => [0, 1, 2].every((k) => Math.abs(a.data[i + k] - b.data[i + k]) <= by);
/** The share of the picture that differs by more than `by`, pixels to skip counting as alike. */
function differing(a: PNG, b: PNG, by: number, skip: (i: number) => boolean = () => false): number {
  let n = 0;
  for (let i = 0; i < a.data.length; i += 4) if (!alike(a, b, i, by) && !skip(i)) n++;
  return n / (a.data.length / 4);
}
const openFixture = (page: Page) => open(page, { still: '1', quality: 'medium', time: NOON, snow: 'off' }, { fixture: true });

test('bare field: no near-white pixels on the meadow; deep field: the picture without the snow model', async ({ map: page }) => {
  await openFixture(page);
  await look(page, DOWN);
  const off = await picture(page);
  const white = mean(middle(off).v);
  expect(white).toBeGreaterThan(165);
  await fixed(page, 'bare');
  const bare = middle(await picture(page)).v;
  // (A hut or two stand in the wide picture.)
  expect(share(bare, (x) => x > 165)).toBeLessThan(0.005);
  expect(mean(bare)).toBeGreaterThan(50);
  expect(mean(bare)).toBeLessThan(0.7 * white);
  // Deep snow, from high over the whole map (rock, forest, village, pistes, lake) and close up.
  await fixed(page, 'deep');
  expect(differing(await picture(page), off, 2)).toBe(0);
  const over = { tx: 0, tz: 0, distance: 6000, azimuth: 0, tilt: 50 * DEG };
  await look(page, over);
  const deep = await picture(page);
  await fixed(page, null);
  const without = await picture(page);
  // Wherever snow lies the picture is the same, but for the rock among trees, which frays into them: no more than that
  // differs. (What bare ground and deep snow leave alike is the bare rock: it has a colour of its own with the model.)
  await fixed(page, 'bare');
  const bareMap = await picture(page);
  expect(differing(deep, without, 2, (i) => alike(deep, bareMap, i, 2))).toBeLessThan(0.03);
  // Eight metres of snow are still the model's, not "no model": the picture of the deep field.
  await page.evaluate(() => window.__garmisch.snowField(() => ({ sweMm: 2000, pisteSweMm: 2000, freshMm: 1000, depthMm: 8000 })));
  expect(differing(await picture(page), deep, 2)).toBeLessThan(0.001);
  await fixed(page, 'none');
  expect(differing(await picture(page), without, 0)).toBe(0);
  await fixed(page, null);
  // The rock (the ridge's steep flanks) is the same whether snow lies round it or not, and paler than without the model.
  await look(page, { tx: -1135, tz: -400, distance: 250, azimuth: 0, tilt: 80 * DEG });
  const rock = async () => mean(box(await picture(page), 0.45, 0.45, 0.55, 0.55).v);
  const rockOff = await rock();
  await fixed(page, 'bare');
  const rockBare = await rock();
  await fixed(page, 'deep');
  expect(Math.abs((await rock()) - rockBare)).toBeLessThan(12);
  expect(rockBare).toBeGreaterThan(rockOff + 15);
});

test('ramp: cover grows with the snow, with a patchy band between: crisp patches, no straight edge', async ({ map: page }) => {
  await openFixture(page);
  await look(page, DOWN);
  await fixed(page, 'bare');
  const bare = middle(await picture(page));
  await even(page, 100);
  const deep = middle(await picture(page));
  const [b, w] = [mean(bare.v), mean(deep.v)];
  expect(w - b).toBeGreaterThan(70);
  // From 0 mm in the west to 18 mm in the east of the picture.
  const half = await page.evaluate(() => {
    const g = window.__garmisch;
    const a = g.project(1000, g.heightAt(1000, 1900), 1900), c = g.project(1100, g.heightAt(1100, 1900), 1900);
    return ((window.innerWidth / 2) / (c.x - a.x)) * 100;
  });
  await page.evaluate((half) => window.__garmisch.snowField((x) => {
    const q = Math.max(0, 9 + (9 * (x - 1000)) / half);
    return { sweMm: q, pisteSweMm: q, freshMm: 0, depthMm: 4 * q };
  }), half);
  const m = middle(await picture(page));
  const white = m.v.map((x) => (x - b) / (w - b));
  const cols = Array.from({ length: m.w }, (_, c) => { let s = 0; for (let r = 0; r < m.h; r++) s += white[r * m.w + c]; return s / m.h; });
  // In tenths of the picture's width: from bare to white, each no less white than the one before (patches make single
  // columns wander).
  const tenths = Array.from({ length: 10 }, (_, k) => mean(Float64Array.from(cols.slice(Math.round((k * m.w) / 10), Math.round(((k + 1) * m.w) / 10)))));
  expect(tenths[0]).toBeLessThan(0.05);
  expect(tenths[9]).toBeGreaterThan(0.95);
  for (let k = 1; k < 10; k++) expect(tenths[k]).toBeGreaterThan(tenths[k - 1] - 0.06);
  // The band where 20 to 80 % is white: patches, bare or white, few pixels between; and rows cross it more than once.
  const band = cols.map((c, k) => (c > 0.2 && c < 0.8 ? k : -1)).filter((k) => k >= 0);
  const [from, to] = [band[0], band[band.length - 1]];
  expect(to - from).toBeGreaterThan(0.08 * m.w);
  let between = 0;
  let crossings = 0;
  for (let r = 0; r < m.h; r++) {
    let last = white[r * m.w] > 0.5;
    for (let c = 0; c < m.w; c++) {
      const x = white[r * m.w + c];
      if (c >= from && c <= to && x > 0.25 && x < 0.75) between++;
      if (x > 0.5 !== last) { crossings++; last = !last; }
    }
  }
  expect(between / (m.h * (to - from + 1))).toBeLessThan(0.25);
  expect(crossings / m.h).toBeGreaterThan(1.8);
});

test('pistes stay white where their surroundings are bare, and are bare with a line round them without snow', async ({ map: page }) => {
  await openFixture(page);
  // The Kandahar's last segment, over open ground: across its middle.
  const at = await page.evaluate(() => {
    const s = [[0, 800], [-53.6, 907]];
    return { x: (s[0][0] + s[1][0]) / 2, z: (s[0][1] + s[1][1]) / 2 };
  });
  await look(page, { tx: at.x, tz: at.z, distance: 250, azimuth: 0, tilt: 80 * DEG });
  const middleOf = async () => mean(box(await picture(page), 0.48, 0.49, 0.52, 0.51).v);
  const beside = async (dx: number) => {
    const png = await picture(page);
    const p = await page.evaluate(([x, z]) => window.__garmisch.project(x, window.__garmisch.heightAt(x, z), z), [at.x + dx, at.z]);
    return mean(box(png, p.x / png.width - 0.01, p.y / png.height - 0.005, p.x / png.width + 0.01, p.y / png.height + 0.005).v);
  };
  await even(page, 100);
  const white = await middleOf();
  await even(page, 1, 60);
  expect(await middleOf()).toBeGreaterThan(0.85 * white);
  expect(await beside(35)).toBeLessThan(0.7 * white);
  await fixed(page, 'bare');
  expect(await middleOf()).toBeLessThan(0.7 * white);
});

test('trees and roofs follow the new snow and the cover; no program, draw call or triangle more', async ({ map: page }) => {
  await openFixture(page);
  await look(page, VILLAGE);
  const drawn = () => page.evaluate(() => { const s = window.__garmisch.stats(); return { triangles: s.triangles, calls: s.calls, programs: s.programs }; });
  const off = await drawn();
  // White on the roofs: snow only on them (the ground bare: its water content too thin for a patch, a roof's threshold too).
  const whites = async () => share(middle(await picture(page)).v, (x) => x > 175);
  const snowed = await whites();
  expect(snowed).toBeGreaterThan(0.25);
  await fixed(page, 'bare');
  expect(await whites()).toBeLessThan(0.02);
  expect(await drawn()).toEqual(off);
  await even(page, 60, 60, 200);
  expect(await whites()).toBeGreaterThan(0.85 * snowed);
  // Forest, close: new snow whitens the trees, old snow leaves them green.
  await look(page, { tx: 1000, tz: 300, distance: 300, azimuth: 0, tilt: 35 * DEG });
  await even(page, 100, 100, 0);
  const green = await picture(page);
  const before = await drawn();
  await even(page, 100, 100, 200);
  const laden = await picture(page);
  expect(await drawn()).toEqual(before);
  expect(mean(middle(laden).v)).toBeGreaterThan(mean(middle(green).v) + 3);
});

// The snow as the user meets it: the live loop, and the baked frames coming in after the map's first pictures (every other
// test and picture has them from the start, or draws in still mode).
test('in the live loop the snow comes in after the map: it fades in, no program is linked, and at rest nothing is drawn', async ({ page }) => {
  await serveFixture(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/data/snow/start.json', async (route) => { await held; await route.fallback(); });
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  /** Frames drawn over n animation frames. */
  const drawnOver = (n: number) => page.evaluate(async (n) => {
    const before = window.__garmisch.stats().renders;
    for (let k = 0; k < n; k++) await new Promise((r) => requestAnimationFrame(r));
    return window.__garmisch.stats().renders - before;
  }, n);
  const rest = () => expect.poll(() => drawnOver(20), { timeout: 60_000, intervals: [0] }).toBe(0);
  // (Not through open(): its settle() waits for the snow.)
  await page.goto(`/?quality=medium&snow=baked&live=off&labels=off&time=${NOON}`);
  await page.waitForFunction(() => window.__garmisch !== undefined);
  await page.evaluate(() => window.__garmisch.ready);
  await page.evaluate(() => window.__garmisch.warmed());
  await rest();
  const stats = () => page.evaluate(() => { const s = window.__garmisch.stats(); return { programs: s.programs, links: s.frameLinks, renders: s.renders, textures: s.textures }; });
  const before = await stats();
  const without = await picture(page);
  expect(await page.evaluate(() => window.__garmisch.snowSample(0, 0))).toBeNull();
  release();
  await page.waitForFunction(() => window.__garmisch.snowSample(0, 0) !== null);
  // The fade's pictures are made off the frames, then it is drawn: several frames, and the last is the snow's own.
  await expect.poll(async () => (await stats()).renders - before.renders, { timeout: 60_000 }).toBeGreaterThan(3);
  await rest();
  const after = await stats();
  expect([after.programs, after.links]).toEqual([before.programs, before.links]);
  // its two frames and nothing else (one, where the time is before the first or after the last)
  expect(after.textures - before.textures).toBeLessThanOrEqual(2);
  expect(await drawnOver(60)).toBe(0);
  const shown = await picture(page);
  // (Most of the fixture lies under deep snow, which draws as no model does: in the wide picture 0.7 % changes. At rest
  // two pictures are the same to the pixel, below, so all of that is the snow.)
  expect(differing(shown, without, 8)).toBeGreaterThan(0.004);
  await page.evaluate(() => window.__garmisch.frame());
  expect(differing(shown, await picture(page), 0)).toBe(0);
  expect(errors).toEqual([]);
});

// The real map with its baked frames, 5 December 2026 at noon and a low sun: the snow line, the pistes, the towns.
const looks = [['classic', {}], ['farchant', {}], ['town', {}], ['overview', { tag: FULL }], ['zugspitze', { tag: FULL }],
  ['eibsee', { tag: FULL }], ['farchant-tracks', { tag: FULL }]] as const;
for (const [v, details] of looks) {
  test(`look ${v} with the baked snow`, details, async ({ map: page }) => {
    await openView(page, open, v, { quality: 'medium', time: '2026-12-05T11:00:00Z', snow: 'baked' });
    await page.evaluate(() => window.__garmisch.frame());
    await expect(page).toHaveScreenshot(`snow-${v}.png`, { threshold: 0.05, maxDiffPixelRatio: 0.003 });
  });
}
