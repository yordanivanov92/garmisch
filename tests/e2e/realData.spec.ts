import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type { MapFeatures } from '../../src/data/formats';
import { liftMidpoint, sameText } from '../../src/labels/labelModel';
import { cheapRaster, expect, FULL, open, test, testConsoleErrors, touchscreen, type Point } from './helpers';
import { KANDAHAR, NOON, openView, PRESET_NAMES } from './views';

// The real map (public/data), end to end: the name labels at each preset, taps on the Kandahar and on the Zugspitze's
// cable car, and a flight between the three areas that stays within every cache's cap.

const f = JSON.parse(readFileSync('public/data/features.json', 'utf8')) as MapFeatures;
const CONTROLS = ['#go-classic', '#go-zugspitze', '#go-farchant', '#compass', '#open-settings', '#time-chip'];
/** Labels are drawn at whole device pixels: their boxes on the page may lie this far from where they were placed. */
const SNAP = 0.5;
type Rect = { text: string; x: number; y: number; w: number; h: number };

const shown = (page: Page): Promise<Rect[]> => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#labels .label')]
  .filter((el) => getComputedStyle(el).visibility === 'visible')
  .map((el) => {
    const r = el.getBoundingClientRect();
    return { text: el.textContent ?? '', x: r.left, y: r.top, w: r.width, h: r.height };
  }));
const overlap = (a: Omit<Rect, 'text'>, b: Omit<Rect, 'text'>, pad: number) =>
  a.x - pad < b.x + b.w && b.x < a.x + a.w + pad && a.y - pad < b.y + b.h && b.y < a.y + a.h + pad;

async function tap(page: Page, p: Point): Promise<void> {
  const touch = await touchscreen(page);
  await touch.send({ 0: p });
  await touch.send({});
  await touch.detach();
  await page.evaluate(() => window.__garmisch.frame());
}

const cardShown = async (page: Page) => ({
  title: (await page.locator('#card-title').textContent()) ?? '',
  sub: (await page.locator('#card-sub').textContent()) ?? '',
});

test.afterEach(() => { expect(testConsoleErrors()).toEqual([]); });

/** The peak each preset must name: the Zugspitze over its platt, the Alpspitze over the classic area. */
const MUST: Partial<Record<string, { name: string; text: RegExp }>> = {
  zugspitze: { name: 'Zugspitze', text: /^Zugspitze( |$)/ }, classic: { name: 'Alpspitze', text: /^Alpspitze( |$)/ },
};

// Shared: the presets follow each other on one page, so which labels win a place depends on the presets before (labels
// already shown are placed first). The checks hold for any history: none overlapping, clipped or under a control, none
// twice, and the peak each preset must name.
for (const v of PRESET_NAMES) {
  test(`labels on the real map: ${v}, none overlapping, clipped or under a control`, async ({ map: page }) => {
    await openView(page, open, v, { quality: 'medium', labels: 'on' });
    const rects = await shown(page);
    console.log(`${v}: ${rects.map((r) => r.text).join(' | ')}`);
    expect(rects.length).toBeGreaterThanOrEqual(1);
    const size = page.viewportSize()!;
    for (const [i, a] of rects.entries()) {
      expect(a.x, a.text).toBeGreaterThanOrEqual(8 - SNAP);
      expect(a.y, a.text).toBeGreaterThanOrEqual(8 - SNAP);
      expect(a.x + a.w, a.text).toBeLessThanOrEqual(size.width - 8 + SNAP);
      expect(a.y + a.h, a.text).toBeLessThanOrEqual(size.height - 8 + SNAP);
      for (const b of rects.slice(i + 1)) expect(overlap(a, b, 6 - 2 * SNAP), `${a.text} / ${b.text}`).toBe(false);
      for (const id of CONTROLS) {
        const c = (await page.locator(id).boundingBox())!;
        expect(overlap(a, { x: c.x, y: c.y, w: c.width, h: c.height }, 0), `${a.text} / ${id}`).toBe(false);
      }
    }
    // One label per name: none shown twice (every two features of one name in the data are within SAME_NAME_M).
    const names = rects.map((r) => sameText(r.text));
    expect(rects.filter((_, i) => names.indexOf(names[i]) !== i).map((r) => r.text), `${v}: names shown twice`).toEqual([]);
    const must = MUST[v];
    if (must) expect(rects.map((r) => r.text).some((t) => must.text.test(t)), `${v} names ${must.name}`).toBe(true);
  });
}

test('tap Kandahar: five points of its centreline close up, in the forest, each pick the Kandahar', async ({ map: page }) => {
  await openView(page, open, 'classic-close', { quality: 'medium' });
  // Points every 25 m along the centreline of its ribbons, on screen, nearest the middle first: five of them.
  const size = page.viewportSize()!;
  const along: [number, number][] = [];
  for (const i of KANDAHAR.segments) {
    const seg = f.segments[i];
    if (seg.area) continue;
    for (let k = 0; k + 5 < seg.line.length; k += 3) {
      const [ax, az, bx, bz] = [seg.line[k], seg.line[k + 2], seg.line[k + 3], seg.line[k + 5]];
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 25));
      for (let j = 0; j < n; j++) along.push([ax + ((bx - ax) * j) / n, az + ((bz - az) * j) / n]);
    }
  }
  const placed = await page.evaluate((pts) => pts.map(([x, z]) => {
    const y = window.__garmisch.heightAt(x, z);
    return { at: [x, y, z], p: window.__garmisch.project(x, y, z) };
  }), along);
  const points = placed.filter(({ p }) => p.visible && p.x > 30 && p.x < size.width - 30 && p.y > 100 && p.y < size.height - 140);
  points.sort((a, b) => Math.hypot(a.p.x - size.width / 2, a.p.y - size.height / 2) - Math.hypot(b.p.x - size.width / 2, b.p.y - size.height / 2));
  expect(points.length).toBeGreaterThanOrEqual(5);
  for (const { p, at } of points.slice(0, 5)) {
    await tap(page, p);
    await expect(page.locator('#card')).toBeVisible();
    const c = await cardShown(page);
    expect(c.title, `at ${at.map((v) => v.toFixed(0)).join(', ')}`).toMatch(/Kandahar/);
    expect(c.sub.startsWith('Black piste'), c.sub).toBe(true);
  }
});

test('tap Kandahar where a tree is drawn over it: the tap goes through the tree to the piste', async ({ map: page }) => {
  // The Kandahar's lane through the forest seen low (22°) from 600 m: the trees on its near side stand over it on screen.
  await openView(page, open, 'classic-close', { quality: 'medium' });
  await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); },
    { distance: 600, tilt: (22 * Math.PI) / 180 });
  // Pixels where a tree is drawn (its dark green, against snow and paint) and the ground under the pixel is the
  // Kandahar's (what a tap there would pick: pick() opens nothing), TAP_CLEAR px clear of the controls (the round
  // buttons at the top right, the presets at the bottom) and of the screen's edges; every fourth pixel. (Fixed bands
  // across the screen clear of the controls left the view on its side 122 px of height, where only 3 such pixels were
  // found.) The search may include taps where the card's close button will appear; pick.spec.ts tests that case.
  const png = PNG.sync.read(await page.screenshot());
  const size = page.viewportSize()!;
  const TAP_CLEAR = 30;
  const controls = await Promise.all(CONTROLS.map(async (id) => (await page.locator(id).boundingBox())!));
  const clear = (x: number, y: number) => x >= TAP_CLEAR && x < size.width - TAP_CLEAR && y >= TAP_CLEAR && y < size.height - TAP_CLEAR
    && controls.every((c) => x < c.x - TAP_CLEAR || x > c.x + c.width + TAP_CLEAR || y < c.y - TAP_CLEAR || y > c.y + c.height + TAP_CLEAR);
  const dark: Point[] = [];
  for (let y = 0; y < size.height; y += 4) {
    for (let x = 0; x < size.width; x += 4) {
      if (!clear(x, y)) continue;
      const o = (y * png.width + x) * 4;
      const [r, g, b] = [png.data[o], png.data[o + 1], png.data[o + 2]];
      if (r + g + b < 150 && g >= r && g >= b - 10) dark.push({ x, y });
    }
  }
  const onPiste = await page.evaluate(([pts, id]) => pts.filter((p) => window.__garmisch.pick(p.x, p.y)?.id === id),
    [dark, KANDAHAR.id] as const);
  console.log(`tree pixels ${dark.length}, of them over the Kandahar ${onPiste.length}`);
  expect(onPiste.length).toBeGreaterThanOrEqual(3);
  for (const p of [onPiste[0], onPiste[Math.floor(onPiste.length / 2)], onPiste[onPiste.length - 1]]) {
    await tap(page, p);
    console.log(`tap at ${p.x}, ${p.y}: ${JSON.stringify(await page.evaluate(() => window.__garmisch.card()))}`);
    await expect(page.locator('#card')).toBeVisible();
    expect((await cardShown(page)).title, `tree pixel at ${p.x}, ${p.y}`).toMatch(/Kandahar/);
    // Closed again, so the next tap lands on the map, not on the card; and the loop at rest again, so no frame the
    // closing asked for is drawn while the next tap's finger is down (in software rendering a frame takes about a
    // second, longer than a tap may last: TAP.ms).
    await page.locator('#card-close').click();
    await expect(page.locator('#card')).toBeHidden();
    await expect.poll(() => page.evaluate(async () => {
      const before = window.__garmisch.stats().renders;
      for (let k = 0; k < 10; k++) await new Promise((r) => requestAnimationFrame(r));
      return window.__garmisch.stats().renders - before;
    }), { intervals: [0] }).toBe(0);
  }
});

test('tap the Zugspitze cable car: mid-span, from the zugspitze preset', async ({ map: page }) => {
  await openView(page, open, 'zugspitze', { quality: 'medium' });
  const size = page.viewportSize()!;
  let tapped = false;
  for (const lift of f.lifts.filter((l) => l.type === 'cable_car' && /Zugspitz/.test(l.name))) {
    const [x, y, z] = liftMidpoint(lift);
    const p = await page.evaluate(([a, b, c]) => window.__garmisch.project(a, b, c), [x, y, z]);
    if (!p.visible || p.x < 30 || p.x > size.width - 30 || p.y < 100 || p.y > size.height - 140) continue;
    await tap(page, p);
    await expect(page.locator('#card')).toBeVisible();
    expect(await cardShown(page)).toEqual({ title: lift.name, sub: 'Cable car' });
    tapped = true;
    break;
  }
  expect(tapped, 'a Zugspitze cable car mid-span on screen').toBe(true);
});

test.describe('three-area flight', () => {
  // Pages of their own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  for (const q of ['low', 'high'] as const) {
    test(`three-area flight stays within caps, ${q}: classic, zugspitze, farchant, three times`, { tag: FULL }, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'one orientation is enough');
      test.setTimeout(3_600_000);
      // Figures and the JS heap only: no pixel is read.
      await cheapRaster(page);
      await open(page, { still: '1', quality: q, view: 'classic', time: NOON });
      // Garbage is collected before the heap is read, so only what is kept counts.
      const cdp = await page.context().newCDPSession(page);
      // The page's JS heap, exact (performance.memory.usedJSHeapSize is rounded and refreshed only now and then).
      const heap = async () => {
        await cdp.send('HeapProfiler.collectGarbage');
        return (await cdp.send('Runtime.getHeapUsage')).usedSize;
      };
      const first = await heap();
      let last = first;
      for (let round = 1; round <= 3; round++) {
        for (const v of ['zugspitze', 'farchant', 'classic'] as const) {
          await page.evaluate((name) => window.__garmisch.flyTo(name), v);
          await page.evaluate(() => window.__garmisch.settle());
          const t = await page.evaluate(() => window.__garmisch.terrainStats());
          const b = await page.evaluate(() => window.__garmisch.buildingStats());
          const tr = await page.evaluate(() => window.__garmisch.forestStats());
          last = await heap();
          const where = `${q} round ${round} at ${v}`;
          console.log(`${where}: terrain layers ${t.layersUsed}/${t.layersCap}, masks ${t.masks.used}/${t.masks.cap}; buildings `
            + `${(b.dataBytes / 1e6).toFixed(1)}/${(b.dataCap / 1e6).toFixed(1)} MB, near ${b.nearVertices}/${b.nearCap}, far ${b.farVertices}/${b.farCap}; `
            + `trees ${tr.held}/${tr.heldBound} in ${tr.chunks} chunks, cards ${(tr.cardBytes / 1e6).toFixed(1)}/${(tr.cardBound / 1e6).toFixed(1)} MB; `
            + `heap ${(last / 1e6).toFixed(1)} MB (${((last - first) / 1e6).toFixed(1)} MB more)`);
          expect(t.layersUsed, where).toBeLessThanOrEqual(t.layersCap);
          expect(t.masks.used, where).toBeLessThanOrEqual(t.masks.cap);
          expect(b.dataBytes, where).toBeLessThanOrEqual(b.dataCap);
          expect(b.nearVertices, where).toBeLessThanOrEqual(b.nearCap);
          expect(b.farVertices, where).toBeLessThanOrEqual(b.farCap);
          expect(tr.held, where).toBeLessThanOrEqual(tr.heldBound);
          expect(tr.cardBytes, where).toBeLessThanOrEqual(tr.cardBound);
        }
      }
      expect(last - first, 'heap growth over the flight').toBeLessThan(60e6);
    });
  }
});
