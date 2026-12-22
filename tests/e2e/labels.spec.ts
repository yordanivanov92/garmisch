import type { Page } from '@playwright/test';
import { FIXTURE_VIEWS } from '../fixtures/makeFixtures';
import { cheapRaster, expect, open, test, testConsoleErrors } from './helpers';

// The name labels (src/labels) on the fixture map: DOM text over the map that never overlaps itself or the controls,
// never leaves the screen, follows the Labels setting, and keeps the frame loop at rest.

const NOON = '2026-12-21T12:30:00Z';
const CONTROLS = ['#go-classic', '#go-zugspitze', '#go-farchant', '#compass', '#open-settings', '#time-chip'];
/** Labels are drawn at whole device pixels: their boxes on the page may lie this far from where they were placed. */
const SNAP = 0.5;

type Rect = { text: string; x: number; y: number; w: number; h: number };

/** The labels to be seen: their text and their boxes on the page. */
const shown = (page: Page): Promise<Rect[]> => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#labels .label')]
  .filter((el) => getComputedStyle(el).visibility === 'visible')
  .map((el) => {
    const r = el.getBoundingClientRect();
    return { text: el.textContent ?? '', x: r.left, y: r.top, w: r.width, h: r.height };
  }));

/** The fixture's overview, still, with the saved labels setting (on unless switched off). */
async function overview(page: Page, params: Record<string, string> = {}): Promise<void> {
  await open(page, { still: '1', quality: 'low', time: NOON, labels: '', ...params }, { fixture: true });
  await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, FIXTURE_VIEWS.overview);
}

const overlap = (a: Omit<Rect, 'text'>, b: Omit<Rect, 'text'>, pad: number) =>
  a.x - pad < b.x + b.w && b.x < a.x + a.w + pad && a.y - pad < b.y + b.h && b.y < a.y + a.h + pad;

test.afterEach(() => { expect(testConsoleErrors()).toEqual([]); });

test('labels never overlap or clip on screen', async ({ map: page }) => {
  await overview(page);
  const rects = await shown(page);
  console.log(`labels shown: ${rects.map((r) => r.text).join(' | ')}`);
  expect(rects.length).toBeGreaterThanOrEqual(3);
  const v = page.viewportSize()!;
  for (const [i, a] of rects.entries()) {
    expect(a.x, a.text).toBeGreaterThanOrEqual(8 - SNAP);
    expect(a.y, a.text).toBeGreaterThanOrEqual(8 - SNAP);
    expect(a.x + a.w, a.text).toBeLessThanOrEqual(v.width - 8 + SNAP);
    expect(a.y + a.h, a.text).toBeLessThanOrEqual(v.height - 8 + SNAP);
    // 6 px apart, less what drawing at whole pixels may take from it.
    for (const b of rects.slice(i + 1)) expect(overlap(a, b, 6 - 2 * SNAP), `${a.text} / ${b.text}`).toBe(false);
    for (const id of CONTROLS) {
      const c = (await page.locator(id).boundingBox())!;
      expect(overlap(a, { x: c.x, y: c.y, w: c.width, h: c.height }, 0), `${a.text} / ${id}`).toBe(false);
    }
  }
  // What the page shows is what was placed.
  const placed = await page.evaluate(() => window.__garmisch.labels());
  expect(placed.map((p) => p.text).sort()).toEqual(rects.map((r) => r.text).sort());
  for (const p of placed) {
    const r = rects.find((q) => q.text === p.text)!;
    expect(Math.abs(r.x - p.x) + Math.abs(r.y - p.y) + Math.abs(r.w - p.w) + Math.abs(r.h - p.h), p.text).toBeLessThanOrEqual(4 * SNAP);
  }
  // At most 18 upright, 26 on its side.
  expect(rects.length).toBeLessThanOrEqual(v.height >= v.width ? 18 : 26);
});

test('peak label shows', async ({ map: page }) => {
  await overview(page);
  expect((await shown(page)).map((r) => r.text)).toContain('Fixture Peak 1800 m');
  await expect(page.locator('#labels .label', { hasText: 'Fixture Peak 1800 m' })).toBeVisible();
});

test.describe(() => {
  // Pages of their own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('labels setting', async ({ page }) => {
    await cheapRaster(page);
    await page.addInitScript(() => { if (!sessionStorage.getItem('seeded')) { localStorage.clear(); sessionStorage.setItem('seeded', '1'); } });
    await overview(page);
    expect((await shown(page)).length).toBeGreaterThan(0);
    const toggle = page.locator('#labels-toggle');
    await page.locator('#open-settings').click();
    await expect(toggle).toBeChecked();
    await page.locator('label[for="labels-toggle"]').click();
    await expect(toggle).not.toBeChecked();
    await page.locator('#close-settings').click();
    await expect(page.locator('#labels .label:visible')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('garmisch.labels'))).toBe('off');

    // Reloaded: still off.
    await page.reload();
    await page.evaluate(() => window.__garmisch.ready);
    await page.evaluate(() => window.__garmisch.settle());
    await expect(page.locator('#labels .label:visible')).toHaveCount(0);
    expect(await page.evaluate(() => window.__garmisch.labels())).toEqual([]);
    await page.locator('#open-settings').click();
    await expect(toggle).not.toBeChecked();

    // On again: back, at once (no frame is needed for it).
    const renders = await page.evaluate(() => window.__garmisch.stats().renders);
    await page.locator('label[for="labels-toggle"]').click();
    await expect(toggle).toBeChecked();
    await page.locator('#close-settings').click();
    await expect(page.locator('#labels .label', { hasText: 'Fixture Peak 1800 m' })).toBeVisible();
    expect(await page.evaluate(() => window.__garmisch.stats().renders)).toBe(renders);
    expect(await page.evaluate(() => localStorage.getItem('garmisch.labels'))).toBe('on');
  });

  /** Renders the app made while the page ran n animation frames. */
  function rendersOver(page: Page, n: number): Promise<number> {
    return page.evaluate(async (frames) => {
      const before = window.__garmisch.stats().renders;
      for (let k = 0; k < frames; k++) await new Promise((r) => requestAnimationFrame(r));
      return window.__garmisch.stats().renders - before;
    }, n);
  }

  test('in the live loop the labels keep nothing drawing, and are placed again only when the camera moves', async ({ page }) => {
    await cheapRaster(page);
    await open(page, { quality: 'low', time: NOON, labels: 'on' }, { fixture: true });
    await page.evaluate((cam) => window.__garmisch.setCamera(cam), FIXTURE_VIEWS.overview);
    await expect.poll(() => rendersOver(page, 20), { timeout: 150_000, intervals: [0] }).toBe(0);
    const rest = (await page.evaluate(() => window.__garmisch.labelStats()))!;
    expect(rest.shown).toBeGreaterThan(0);
    expect(await rendersOver(page, 60)).toBe(0);
    expect((await page.evaluate(() => window.__garmisch.labelStats()))!.placements).toBe(rest.placements);
    // Hidden and shown again: placed (once each) without a frame.
    await page.evaluate(() => { window.__garmisch.setLabels(false); window.__garmisch.setLabels(true); });
    expect(await rendersOver(page, 10)).toBe(0);
    expect((await page.evaluate(() => window.__garmisch.labelStats()))!.placements).toBe(rest.placements + 2);
    // A turn of the camera draws and places again; then all rests again.
    await page.evaluate(() => window.__garmisch.setCamera({ azimuth: window.__garmisch.getCamera().azimuth + 0.02 }));
    await expect.poll(() => rendersOver(page, 20), { timeout: 150_000, intervals: [0] }).toBe(0);
    const after = (await page.evaluate(() => window.__garmisch.labelStats()))!;
    expect(after.placements).toBeGreaterThan(rest.placements + 2);
    expect(await rendersOver(page, 60)).toBe(0);
    expect((await page.evaluate(() => window.__garmisch.labelStats()))!.placements).toBe(after.placements);
  });
});

test('a slow turn keeps the labels steady: none goes and comes back', async ({ map: page }) => {
  test.setTimeout(300_000);
  await overview(page);
  const home = await page.evaluate(() => window.__garmisch.getCamera());
  // 24 steps of a quarter degree: each label shown changes at most once (it comes or it goes), never back and forth.
  const changes = new Map<string, number>();
  let before = new Set((await page.evaluate(() => window.__garmisch.labels())).map((l) => l.id));
  for (let k = 1; k <= 24; k++) {
    await page.evaluate((a) => { window.__garmisch.setCamera({ azimuth: a }); return window.__garmisch.frame(); }, home.azimuth + (k * Math.PI) / 720);
    const now = new Set((await page.evaluate(() => window.__garmisch.labels())).map((l) => l.id));
    for (const id of new Set([...before, ...now])) if (before.has(id) !== now.has(id)) changes.set(id, (changes.get(id) ?? 0) + 1);
    before = now;
  }
  console.log(`labels that came or went: ${[...changes].map(([id, n]) => `${id} ${n}`).join(', ') || 'none'}`);
  for (const [id, n] of changes) expect(n, id).toBeLessThanOrEqual(1);
  expect(before.size).toBeGreaterThan(0);
});
