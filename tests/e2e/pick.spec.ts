import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { pan, type CameraState } from '../../src/camera/mapCamera';
import type { MapFeatures, MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { liftMidpoint } from '../../src/labels/labelModel';
import { FIXTURE_VIEWS } from '../fixtures/makeFixtures';
import { FIXTURE_DIR } from '../fixtures/serve';
import { cheapRaster, expect, open, test, testConsoleErrors, touchscreen, type Point } from './helpers';

// Tapping the map: a tap on a piste, a lift, a hut, a station or a cross-country track opens its card; a tap on open
// ground opens the snow card (snowCard.spec.ts), one on a lake or the card's close button closes the card; a pan is not a tap. Taps go through the DevTools protocol's touch input.

const NOON = '2026-12-21T12:30:00Z';
const DEG = Math.PI / 180;
const fixture: MapFeatures = JSON.parse(readFileSync(`${FIXTURE_DIR}/features.json`, 'utf8'));
const fixtureMeta: MapMeta = JSON.parse(readFileSync(`${FIXTURE_DIR}/map.json`, 'utf8'));
const logic = readFileSync(`${FIXTURE_DIR}/terrain/logic.bin`);
const fixtureHf = new Heightfield(fixtureMeta, new Uint16Array(logic.buffer.slice(logic.byteOffset, logic.byteOffset + logic.length)));

type Card = { title: string; sub: string; facts: string[] } | null;
const card = (page: Page): Promise<Card> => page.evaluate(() => window.__garmisch.card());

/** One finger down and up at p. */
async function tap(page: Page, p: Point): Promise<void> {
  const touch = await touchscreen(page);
  await touch.send({ 0: p });
  await touch.send({});
  await touch.detach();
}

/** Points the camera at (x, z) from the given distance and tilt, waits until the view is complete. */
async function lookAt(page: Page, x: number, z: number, distance = 600, tiltDeg = 70, azimuthDeg = 200): Promise<void> {
  const s: CameraState = { tx: x, tz: z, distance, azimuth: azimuthDeg * DEG, tilt: tiltDeg * DEG };
  await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
}

/** Where a world point is on the page; it must be on screen. */
async function onScreen(page: Page, x: number, y: number, z: number): Promise<Point> {
  const p = await page.evaluate(([a, b, c]) => window.__garmisch.project(a, b, c), [x, y, z]);
  expect(p.visible, `(${x}, ${y}, ${z}) on screen`).toBe(true);
  return { x: p.x, y: p.y };
}

/** Taps the ground at world (x, z), with the camera pointed at it; returns the card shown (null: none). */
async function tapGround(page: Page, x: number, z: number): Promise<Card> {
  await lookAt(page, x, z);
  const y = await page.evaluate(([a, b]) => window.__garmisch.heightAt(a, b), [x, z]);
  await tap(page, await onScreen(page, x, y, z));
  await page.evaluate(() => window.__garmisch.frame());
  return card(page);
}

/** Taps world point (x, y, z), with the camera pointed at it; returns the card shown. */
async function tapPoint(page: Page, x: number, y: number, z: number, distance = 600): Promise<Card> {
  await lookAt(page, x, z, distance, 45);
  await tap(page, await onScreen(page, x, y, z));
  await page.evaluate(() => window.__garmisch.frame());
  return card(page);
}

/**
 * Points the camera (from 400 m, nearly straight down) so that the ground at world (x, z) shows at screen point `at`:
 * a few steps, each moving the target by what the point is off on screen, through the screen's change per metre there.
 */
async function placeAt(page: Page, x: number, z: number, at: Point): Promise<void> {
  let t = { x, z };
  for (let k = 0; k < 5; k++) {
    await lookAt(page, t.x, t.z, 400, 80);
    const [p, ex, ez] = await page.evaluate(([px, pz]) => {
      const g = window.__garmisch;
      const y = g.heightAt(px, pz);
      return [g.project(px, y, pz), g.project(px + 1, y, pz), g.project(px, y, pz + 1)];
    }, [x, z]);
    const [a, b, c, d] = [ex.x - p.x, ez.x - p.x, ex.y - p.y, ez.y - p.y];
    const det = a * d - b * c;
    const [dx, dy] = [at.x - p.x, at.y - p.y];
    // The point moves on screen by (dx, dy) when the target moves the other way by the world step that maps to it.
    t = { x: t.x - (d * dx - b * dy) / det, z: t.z - (-c * dx + a * dy) / det };
  }
  await lookAt(page, t.x, t.z, 400, 80);
}

/**
 * Puts the Kandahar's centreline (its second leg, (300, 200) to (0, 800)) under screen point `at`: the first point of it,
 * from the middle out, where a tap at `at` picks the Kandahar (elsewhere the gondola's cables may cross there).
 */
async function kandaharAt(page: Page, at: Point): Promise<void> {
  for (const f of [0.5, 0.375, 0.625, 0.25, 0.75]) {
    await placeAt(page, 300 - 300 * f, 200 + 600 * f, at);
    const hit = await page.evaluate(([x, y]) => window.__garmisch.pick(x, y), [at.x, at.y]);
    if (hit?.id === 'piste:fixture-kandahar') return;
  }
  throw new Error(`no point of the Kandahar's second leg picks at ${at.x}, ${at.y}`);
}

/** The card's state once the tap's follow-up events (the touch's click) are through and a frame is drawn. */
async function cardAfterTap(page: Page): Promise<Card> {
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  await page.evaluate(() => window.__garmisch.frame());
  return card(page);
}

/** The rendered frames while the page runs n animation frames. */
function rendersOver(page: Page, n: number): Promise<number> {
  return page.evaluate(async (frames) => {
    const before = window.__garmisch.stats().renders;
    for (let k = 0; k < frames; k++) await new Promise((r) => requestAnimationFrame(r));
    return window.__garmisch.stats().renders - before;
  }, n);
}

test.afterEach(() => { expect(testConsoleErrors()).toEqual([]); });

test.describe('fixture', () => {
  test.beforeEach(async ({ map: page }) => {
    await open(page, { still: '1', quality: 'low', time: NOON }, { fixture: true });
  });

  test('tap opens the right card', async ({ map: page }) => {
    await expect(page.locator('#card')).toBeHidden();
    // The Kandahar's centreline, half way down its second leg ((300, 200) to (0, 800)).
    expect(await tapGround(page, 150, 500)).toMatchObject({ title: 'Fixture Kandahar', sub: 'Black piste · groomed' });
    await expect(page.locator('#card')).toBeVisible();
    await expect(page.locator('#card')).toHaveAttribute('role', 'dialog');
    await expect(page.locator('#card-title')).toHaveText('Fixture Kandahar');
    await expect(page.locator('#card-sub')).toHaveText('Black piste · groomed');
    await expect(page.locator('#card-facts li')).toHaveCount(2);
    // The gondola mid-span.
    const gondola = fixture.lifts.find((l) => l.id === 'lift:fixture-gondola')!;
    const [mx, my, mz] = liftMidpoint(gondola);
    expect(await tapPoint(page, mx, my, mz)).toMatchObject({ title: 'Fixture Gondola', sub: 'Gondola' });
    await expect(page.locator('#card-title')).toHaveText('Fixture Gondola');
    // The hut.
    const hut = fixture.pois.find((p) => p.id === 'poi:fixture-hut')!;
    expect(await tapPoint(page, hut.x, hut.y + 3, hut.z)).toMatchObject({ title: 'Fixture Hut', sub: 'Mountain hut' });
    await expect(page.locator('#card-title')).toHaveText('Fixture Hut');
    // The cross-country track.
    expect(await tapGround(page, -1200, -2000)).toMatchObject({ title: 'Fixture Loipe', sub: 'Cross-country track · classic' });
    // Open ground: the snow there (snowCard.spec.ts). The lake has none to tell of: the card goes.
    expect((await tapGround(page, -600, -1200))?.title).toMatch(/^Snow here: /);
    expect(await tapGround(page, -1500, 1500)).toBeNull();
    await expect(page.locator('#card')).toBeHidden();
  });

  test('the close button closes the card; Back closes it first', async ({ map: page }) => {
    expect(await tapGround(page, 150, 500)).not.toBeNull();
    await page.locator('#card-close').click();
    await expect(page.locator('#card')).toBeHidden();
    expect(await card(page)).toBeNull();
    expect(await tapGround(page, 150, 500)).not.toBeNull();
    expect(await page.evaluate(() => window.garmischBack!())).toBe(true);
    await expect(page.locator('#card')).toBeHidden();
    expect(await page.evaluate(() => window.garmischBack!())).toBe(false);
  });

  test('a tap on the map where the card\'s close button will appear opens the card, and it stays open', async ({ map: page }) => {
    // Where the close button and the card's body stand when the Kandahar's card is open.
    expect(await tapGround(page, 150, 500)).not.toBeNull();
    const close = (await page.locator('#card-close').boundingBox())!;
    await page.locator('#card-close').click();
    await expect(page.locator('#card')).toBeHidden();
    const at = { x: close.x + close.width / 2, y: close.y + close.height / 2 };
    // The Kandahar's centreline under that point: a tap there picks it.
    await kandaharAt(page, at);
    // The tap opens the card under the finger; the touch's click that follows must not close it again.
    await tap(page, at);
    expect(await cardAfterTap(page)).toMatchObject({ title: 'Fixture Kandahar' });
    await expect(page.locator('#card')).toBeVisible();
    // A tap of its own on the close button, now on screen, closes it.
    await tap(page, at);
    expect(await cardAfterTap(page)).toBeNull();
    await expect(page.locator('#card')).toBeHidden();
  });

  test('a tap on the map where the card\'s body will appear opens the card; a tap on its body leaves it open', async ({ map: page }) => {
    expect(await tapGround(page, 150, 500)).not.toBeNull();
    const body = (await page.locator('#card .card-text').boundingBox())!;
    await page.locator('#card-close').click();
    await expect(page.locator('#card')).toBeHidden();
    const at = { x: body.x + Math.min(40, body.width / 2), y: body.y + body.height / 2 };
    await kandaharAt(page, at);
    await tap(page, at);
    expect(await cardAfterTap(page)).toMatchObject({ title: 'Fixture Kandahar' });
    // Now on the card's body: neither closes it nor picks through it.
    await tap(page, at);
    expect(await cardAfterTap(page)).toMatchObject({ title: 'Fixture Kandahar' });
    await expect(page.locator('#card')).toBeVisible();
  });

  test('a press on the card beside the close button whose click the browser moves onto the button closes the card', async ({ map: page }) => {
    // On a phone the browser may move a finger's click onto the nearest button (touch adjustment, by the finger's
    // contact area) but not its pointerdown, which stays on the card's text. That sequence, as events: the card's own
    // press, then a click (detail 1) on the button. (Desktop Chromium's emulated wide touch moves the press as well, so
    // a real touch cannot show it here.)
    expect(await tapGround(page, 150, 500)).not.toBeNull();
    await page.evaluate(() => {
      document.querySelector('#card .card-text')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
      document.getElementById('card-close')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(await cardAfterTap(page)).toBeNull();
    await expect(page.locator('#card')).toBeHidden();
    // A wide finger beside the button, as the browser here handles it, closes it too.
    expect(await tapGround(page, 150, 500)).not.toBeNull();
    const close = (await page.locator('#card-close').boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart',
      touchPoints: [{ id: 0, x: close.x - 6, y: close.y + close.height / 2, radiusX: 12, radiusY: 12 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
    expect(await cardAfterTap(page)).toBeNull();
  });

  test('the close button works from the keyboard: Enter and Space close the card', async ({ map: page }) => {
    for (const key of ['Enter', ' ']) {
      expect(await tapGround(page, 150, 500)).not.toBeNull();
      await page.locator('#card-close').focus();
      await page.keyboard.press(key);
      expect(await cardAfterTap(page), JSON.stringify(key)).toBeNull();
      await expect(page.locator('#card')).toBeHidden();
    }
  });

  test('card fits on screen', async ({ map: page }) => {
    const hut = fixture.pois.find((p) => p.id === 'poi:fixture-hut')!;
    expect(await tapPoint(page, hut.x, hut.y + 3, hut.z)).not.toBeNull();
    const box = (await page.locator('#card').boundingBox())!;
    const inset = await page.evaluate(() => {
      const probe = document.querySelector<HTMLElement>('.label-safe-probe');
      const cs = probe ? getComputedStyle(probe) : null;
      return cs ? { top: parseFloat(cs.paddingTop), right: parseFloat(cs.paddingRight), bottom: parseFloat(cs.paddingBottom),
        left: parseFloat(cs.paddingLeft) } : { top: 0, right: 0, bottom: 0, left: 0 };
    });
    const v = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(inset.left);
    expect(box.y).toBeGreaterThanOrEqual(inset.top);
    expect(box.x + box.width).toBeLessThanOrEqual(v.width - inset.right);
    expect(box.y + box.height).toBeLessThanOrEqual(v.height - inset.bottom);
    // Clear of the controls.
    for (const id of ['.presets', '#compass', '#open-settings']) {
      const c = (await page.locator(id).boundingBox())!;
      const apart = box.x >= c.x + c.width || c.x >= box.x + box.width || box.y >= c.y + c.height || c.y >= box.y + box.height;
      expect(apart, id).toBe(true);
    }
    // Bottom-centre upright, bottom-right on its side.
    if (v.height > v.width) expect(Math.abs(box.x + box.width / 2 - v.width / 2)).toBeLessThan(2);
    else expect(box.x + box.width / 2).toBeGreaterThan(v.width / 2);
    expect(box.y + box.height).toBeGreaterThan(v.height * 0.7);
  });

  test('a pan is not a tap', async ({ map: page }) => {
    await lookAt(page, 150, 500);
    const y = await page.evaluate(() => window.__garmisch.heightAt(150, 500));
    const p = await onScreen(page, 150, y, 500);
    expect(await page.evaluate(([x, py]) => window.__garmisch.pick(x, py), [p.x, p.y])).toEqual({ kind: 'piste', id: 'piste:fixture-kandahar' });
    const touch = await touchscreen(page);
    await touch.gesture([(t) => ({ x: p.x, y: p.y + 40 * t })], 8);
    await touch.detach();
    await page.evaluate(() => window.__garmisch.frame());
    expect(await card(page)).toBeNull();
    await expect(page.locator('#card')).toBeHidden();
  });

  test('a long press is not a tap', async ({ map: page }) => {
    await lookAt(page, 150, 500);
    const y = await page.evaluate(() => window.__garmisch.heightAt(150, 500));
    const p = await onScreen(page, 150, y, 500);
    const touch = await touchscreen(page);
    const t0 = Date.now() / 1000;
    // Down and up again where it landed, 600 ms apart (a tap is under 400 ms).
    await touch.send({ 0: p }, t0);
    await touch.send({}, t0 + 0.6);
    await touch.detach();
    await page.evaluate(() => window.__garmisch.frame());
    expect(await card(page)).toBeNull();
  });

  test('a card and its highlight draw one frame and leave the loop at rest', async ({ map: page }) => {
    await lookAt(page, 150, 500);
    const y = await page.evaluate(() => window.__garmisch.heightAt(150, 500));
    const p = await onScreen(page, 150, y, 500);
    expect(await rendersOver(page, 30)).toBe(0);
    const renders = () => page.evaluate(() => window.__garmisch.stats().renders);
    // Opening: the tap alone (no frame asked for here) draws one frame, then nothing.
    const before = await renders();
    await tap(page, p);
    await expect.poll(() => card(page)).not.toBeNull();
    await expect.poll(renders).toBeGreaterThan(before);
    expect(await rendersOver(page, 30)).toBe(0);
    expect(await renders()).toBe(before + 1);
    // Closing likewise.
    const open = await renders();
    await page.locator('#card-close').click();
    await expect.poll(() => card(page)).toBeNull();
    await expect.poll(renders).toBeGreaterThan(open);
    expect(await rendersOver(page, 30)).toBe(0);
    expect(await renders()).toBe(open + 1);
  });
});

test.describe('fixture, live loop', () => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('a tap never glides: a tap that moved a few pixels pans by those pixels only', async ({ page }) => {
    await cheapRaster(page);
    await open(page, { still: '0', quality: 'low', time: NOON }, { fixture: true });
    // Open snow: the tap opens the snow card, and moves nothing.
    const s: CameraState = { tx: -600, tz: -1200, distance: 1200, azimuth: 0, tilt: 60 * DEG };
    await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
    const before = await page.evaluate(() => window.__garmisch.getCamera());
    const v = page.viewportSize()!;
    const c = { x: v.width / 2, y: v.height / 2 };
    // Down, 6 px across in 30 ms (200 px/s: a release that fast glides after a pan), up 30 ms later.
    const touch = await touchscreen(page);
    const t0 = Date.now() / 1000;
    await touch.send({ 0: c }, t0);
    await touch.send({ 0: { x: c.x + 6, y: c.y } }, t0 + 0.03);
    await touch.send({}, t0 + 0.06);
    await touch.detach();
    await rendersOver(page, 3);
    await expect.poll(() => page.evaluate(() => window.__garmisch.moving()), { timeout: 60_000 }).toBe(false);
    await rendersOver(page, 3);
    const after = await page.evaluate(() => window.__garmisch.getCamera());
    const expected = pan(before, 6, 0, v.height, fixtureHf);
    expect(Math.hypot(after.tx - expected.tx, after.tz - expected.tz), JSON.stringify({ before, after, expected })).toBeLessThan(0.5);
    expect((await card(page))?.title).toMatch(/^Snow here: /);
  });
});

test.describe('fixture with labels', () => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('a tap on a label picks what it names, and no label lies under the card', async ({ page }) => {
    await cheapRaster(page);
    await open(page, { still: '1', quality: 'low', time: NOON, labels: 'on' }, { fixture: true });
    await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, FIXTURE_VIEWS.overview);
    const labels = await page.evaluate(() => window.__garmisch.labels());
    const named = labels.find((l) => l.kind === 'piste' || l.kind === 'hut' || l.kind === 'lift');
    expect(named, labels.map((l) => l.text).join(' | ')).toBeDefined();
    // The middle of the label's text, above its anchor.
    await tap(page, { x: named!.x + named!.w / 2, y: named!.y + named!.h / 2 });
    await page.evaluate(() => window.__garmisch.frame());
    expect((await card(page))?.title).toBe(named!.text);
    const box = (await page.locator('#card').boundingBox())!;
    const shown = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#labels .label')]
      .filter((el) => getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).opacity !== '0')
      .map((el) => { const r = el.getBoundingClientRect(); return { text: el.textContent, x: r.left, y: r.top, w: r.width, h: r.height }; }));
    for (const l of shown) {
      const apart = l.x >= box.x + box.width || box.x >= l.x + l.w || l.y >= box.y + box.height || box.y >= l.y + l.h;
      expect(apart, l.text ?? '').toBe(true);
    }
  });
});

// The real map: the Kandahar, the Hausbergbahn mid-span, the Kreuzeckbahn's valley station, a hut and a track at Farchant.
test.describe('real data', () => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('taps open the right cards', async ({ page }) => {
    await cheapRaster(page);
    test.setTimeout(600_000);
    const f: MapFeatures = JSON.parse(readFileSync('public/data/features.json', 'utf8'));
    await open(page, { still: '1', quality: 'low', time: NOON });
    const kandahar = f.pistes.find((p) => p.name === 'Kandahar-Abfahrt')!;
    // The middle point of its longest segment's line.
    const seg = kandahar.segments.map((i) => f.segments[i]).filter((s) => !s.area).sort((a, b) => b.line.length - a.line.length)[0];
    const k = 3 * Math.floor(seg.line.length / 6);
    expect(await tapGround(page, seg.line[k], seg.line[k + 2])).toMatchObject({ title: 'Kandahar-Abfahrt', sub: 'Black piste · groomed' });

    const hausberg = f.lifts.find((l) => l.name === 'Hausbergbahn')!;
    const [hx, hy, hz] = liftMidpoint(hausberg);
    expect(await tapPoint(page, hx, hy, hz)).toMatchObject({ title: 'Hausbergbahn', sub: 'Gondola' });

    const station = f.stations.find((s) => s.name === 'Kreuzeckbahn Talstation')!;
    expect(await tapPoint(page, station.x, station.y + 5, station.z, 500))
      .toEqual({ title: 'Kreuzeckbahn Talstation', sub: 'Lift station', facts: ['Kreuzeckbahn'] });

    const hut = f.pois.find((p) => p.name === 'Höllentaleingangshütte')!;
    expect(await tapPoint(page, hut.x, hut.y + 3, hut.z)).toMatchObject({ title: 'Höllentaleingangshütte', sub: 'Mountain hut' });

    const track = f.nordic.find((t) => t.id === 'nordic:w1348482753')!;
    const j = 3 * Math.floor(track.line.length / 6);
    expect(await tapGround(page, track.line[j], track.line[j + 2]))
      .toMatchObject({ title: 'Farchant West Blau', sub: 'Cross-country track · classic and skating' });
  });
});
