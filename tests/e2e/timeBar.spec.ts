import type { Page } from '@playwright/test';
import type { MapFeatures } from '../../src/data/formats';
import { advanceClock, ASPECT_FREE, centre, cheapRaster, consoleErrors, expect, open, takeClock, test, virtualClock } from './helpers';

// The time bar (src/ui/timeBar.ts) over the fixture map, with the live data's fixture. The page's clock starts at
// NOW, and its snow worker is a stand-in that answers at once with a frame at NOW and one every six hours to LAST, each
// deeper than the one before: what is tested is the bar, not the engine. Pages of their own: they run in parallel.
test.describe.configure({ mode: 'parallel' });

/** Saturday 5 December 2026, 11:00 in Germany (the live fixture's own clock). */
const NOW = Date.UTC(2026, 11, 5, 10, 0);
/** Monday 7 December, 13:00 in Germany. */
const LAST = Date.UTC(2026, 11, 7, 12, 0);
const HOUR = 3_600_000;
const FRAME_AT = [NOW, ...Array.from({ length: 9 }, (_, k) => Date.UTC(2026, 11, 5, 12 + 6 * k))];

/** Before the page loads: the clock from NOW on, and the snow worker's stand-in. */
async function forecast(page: Page, now = NOW, at = FRAME_AT): Promise<void> {
  await page.addInitScript(({ now, at }) => {
    const Real = Date;
    const offset = now - Real.now();
    window.Date = class extends Real {
      constructor(...a: unknown[]) {
        super(...(a.length === 0 ? [Real.now() + offset] : a) as [number]);
      }
      static now() { return Real.now() + offset; }
    } as DateConstructor;
    const Base = window.Worker;
    window.Worker = class extends Base {
      postMessage(msg: unknown, ...rest: unknown[]) {
        const m = msg as { type?: string; grid?: unknown; meta?: { w: number; h: number } };
        if (m?.type !== 'init' || !m.grid || !m.meta) {
          (super.postMessage as (...a: unknown[]) => void)(msg, ...rest);
          return;
        }
        const { w, h } = m.meta;
        const send = (data: unknown) => this.dispatchEvent(new MessageEvent('message', { data }));
        setTimeout(() => {
          at.forEach((t, k) => send({ type: 'frame', set: 1, frame: { at: t, w, h, rgba: new Uint8Array(w * h * 4).fill(20 + 10 * k) } }));
          send({ type: 'frames', set: 1, view: { phase: 'current', computedUntil: now, observedUntil: now, lastSuccessMs: now, clockDiffers: false,
            clockOffsetMs: 0, provisional: [], stations: [], lastReadingAt: now, frames: at.map((t) => ({ at: t })) } });
        }, 0);
      }
    } as typeof Worker;
  }, { now, at });
}

const chip = (page: Page) => page.locator('#time-chip-text');
const shown = (page: Page) => page.evaluate(() => window.__garmisch.shownTime());
const depth = (page: Page) => page.evaluate(() => window.__garmisch.snowShown(0, 0)!.depthMm);
const renders = (page: Page) => page.evaluate(() => window.__garmisch.stats().renders);
/** A click without the page's animation frames, which wait for advanceClock. */
const press = (page: Page, id: string) => page.evaluate((s) => document.querySelector<HTMLElement>(s)!.click(), id);

// Aspect-free: times, words, frames drawn and handlers; the layout is the test below.
test('days and times are picked; play runs to the last frame by the clock, a tap on the map stops it, and then nothing is drawn', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  await virtualClock(page);
  await forecast(page);
  await open(page, { still: 'open', quality: 'low', live: 'fixture', labels: 'on' }, { fixture: true });
  await page.waitForFunction((n) => window.__garmisch.snow().frames().length === n, FRAME_AT.length);

  await test.step('picking a forecast day moves sun and snow and labels the chip', async () => {
    await expect(chip(page)).toHaveText('Now');
    expect(await shown(page)).toBeNull();
    await page.locator('#time-chip').click();
    await expect(page.locator('#time-bar')).toBeVisible();
    await expect(page.locator('#time-day-list button')).toHaveText(['Today', 'Sun 6 Dec', 'Mon 7 Dec']);
    const now = await depth(page);
    await page.locator('#time-day-list button', { hasText: 'Mon 7 Dec' }).click();
    await page.locator('#time-slider').fill(String(12 * 60));
    await expect(chip(page)).toHaveText('Mon 7 Dec 12:00 · forecast');
    await expect(page.locator('#time-about')).toHaveText('Snow as forecast');
    expect(await shown(page)).toBe('2026-12-07T11:00:00.000Z');
    await page.evaluate(() => window.__garmisch.frame());
    expect(await depth(page)).toBeGreaterThan(5 * now);
    // the last day ends with the last frame
    await page.locator('#time-slider').fill(String(20 * 60));
    await expect(page.locator('#time-slider')).toHaveValue(String(13 * 60));
    expect(await shown(page)).toBe(new Date(LAST).toISOString());
    // earlier today: that time's sun over the snow as it is now
    await page.locator('#time-day-list button', { hasText: 'Today' }).click();
    await page.locator('#time-slider').fill(String(7 * 60));
    await expect(chip(page)).toHaveText('Today 07:00 · snow as of now');
    await page.evaluate(() => window.__garmisch.frame());
    expect(await depth(page)).toBe(now);
  });

  await test.step('Back closes the time bar', async () => {
    expect(await page.evaluate(() => window.garmischBack!())).toBe(true);
    await expect(page.locator('#time-bar')).toBeHidden();
    expect(await page.evaluate(() => window.garmischBack!())).toBe(false);
  });

  /** Runs the page's clock on until no frame is asked for; how many steps of 16 ms that took. */
  const rest = async () => {
    for (let k = 0; k < 400; k++) {
      if (await advanceClock(page, 16) === 0) return k;
      await page.evaluate(() => new Promise((r) => setTimeout(r, 0)));
    }
    throw new Error('the map does not come to rest');
  };

  await test.step('play runs from now at six hours a second, to the end, and stops', async () => {
    await page.locator('#time-chip').click();
    await page.locator('#time-now').check();
    await expect(chip(page)).toHaveText('Now');
    await page.evaluate(() => window.__garmisch.settle());
    await takeClock(page);
    const planned = () => page.evaluate(() => window.__garmisch.figureStats().planned);
    const texts = () => page.evaluate(() => [...document.querySelectorAll('#labels .label.on')].map((l) => l.textContent));
    console.log('before the play:', JSON.stringify([await planned(), await texts()]));
    await press(page, '#time-play');
    await advanceClock(page, 16);
    const start = Date.parse((await shown(page))!);
    expect(start - NOW).toBeLessThan(10 * 60_000);
    let last = start;
    const lifts = [await page.evaluate(() => window.__garmisch.liftStats().clock)];
    // by the clock, however unevenly the frames come
    for (const ms of [16, 100, 17, 367, 16, 33, 16, 435]) {
      await advanceClock(page, ms);
      const t = Date.parse((await shown(page))!);
      expect(t - last).toBeCloseTo(ms * 6 * 3600, -1);
      last = t;
      lifts.push(await page.evaluate(() => window.__garmisch.liftStats().clock));
    }
    await expect(page.locator('#time-play')).toHaveAttribute('aria-label', 'Stop');
    expect(await page.locator('#time-chip-text').textContent()).toMatch(/^Today 1[67]:00 · forecast$/);
    // the lifts' carriers go on at their own pace: a second of the clock, not the six hours
    expect(lifts.at(-1)! - lifts[0]).toBeCloseTo(1, 1);
    console.log('in the play:', JSON.stringify([await planned(), await texts()]));
    expect(await planned()).toEqual({ skiers: 0, queuers: 0 });
    for (let k = 0; k < 20 && await page.evaluate(() => window.__garmisch.shownTime()) !== new Date(LAST).toISOString(); k++) await advanceClock(page, 500);
    expect(await shown(page)).toBe(new Date(LAST).toISOString());
    expect(await chip(page).textContent()).toBe('Mon 7 Dec 13:00 · forecast');
    await expect(page.locator('#time-play')).toHaveAttribute('aria-label', 'Play the forecast');
    expect(await page.evaluate(() => document.querySelector<HTMLInputElement>('#time-slider')!.value)).toBe(String(13 * 60));
    console.log('after the play:', JSON.stringify([await planned(), await texts()]));
  });

  await test.step('idle after play: no frames are drawn', async () => {
    await rest();
    const before = await renders(page);
    for (let k = 0; k < 120; k++) expect(await advanceClock(page, 16)).toBe(0);
    expect(await renders(page)).toBe(before);
  });

  await test.step('a tap on the map stops it where it is, and opens nothing', async () => {
    await press(page, '#time-play'); // from the end: from now again
    for (const ms of [16, 500, 500, 500]) await advanceClock(page, ms);
    const at = await shown(page);
    expect(Date.parse(at!) - NOW).toBeGreaterThan(8 * HOUR);
    const { x, y } = centre(page);
    await page.mouse.click(x, y / 2);
    await advanceClock(page, 100);
    await advanceClock(page, 100);
    expect(await shown(page)).toBe(at);
    expect(await page.evaluate(() => window.__garmisch.card())).toBeNull();
    await rest();
    expect(await shown(page)).toBe(at);
    // on from there with play, and the page hidden stops it too
    await press(page, '#time-play');
    for (const ms of [16, 100]) await advanceClock(page, ms);
    expect(Date.parse((await shown(page))!) - Date.parse(at!)).toBeCloseTo(0.6 * HOUR, -1);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
      delete (document as unknown as Record<string, unknown>).hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const held = await shown(page);
    await advanceClock(page, 1000);
    expect(await shown(page)).toBe(held);
    // "Now" returns to the clock
    await press(page, '#time-now');
    await advanceClock(page, 16);
    expect(await shown(page)).toBeNull();
    expect(await chip(page).textContent()).toBe('Now');
  });
  expect(consoleErrors(page)).toEqual([]);
});

// Both shapes in one page: aspect-free.
test('the time bar, the chip, the views, the round buttons, the diagnostics and a card lie apart, upright and on its side', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  await forecast(page);
  await open(page, { still: '1', quality: 'low', diag: '1' }, { fixture: true });
  await page.waitForFunction((n) => window.__garmisch.snow().frames().length === n, FRAME_AT.length);
  await page.locator('#time-chip').click();
  await page.locator('#time-day-list button', { hasText: 'Mon 7 Dec' }).click();
  // a card: the fixture's piste, picked where its label point shows
  const features = await page.evaluate(async () => (await fetch('data/features.json')).json()) as MapFeatures;
  const [px, , pz] = features.pistes[0].label;
  for (const size of [{ width: 412, height: 915 }, { width: 915, height: 412 }, { width: 360, height: 640 }, { width: 640, height: 360 }]) {
    await page.setViewportSize(size);
    const p = await page.evaluate(async ([x, z]) => {
      const g = window.__garmisch;
      g.setCamera({ tx: x, tz: z, distance: 900, tilt: 1.2 });
      await g.settle();
      return g.project(x, g.heightAt(x, z), z);
    }, [px, pz]);
    // (on its side the middle of the view is clear of the bar and the card; upright too)
    await page.mouse.click(p.x, p.y);
    await expect(page.locator('#card'), `${size.width} × ${size.height}`).toBeVisible();
    const ids = ['#time-chip', '#time-bar', '.presets', '#open-settings', '#compass', '#card', '#diag'];
    const boxes = await Promise.all(ids.map(async (id) => ({ id, ...(await page.locator(id).boundingBox())! })));
    for (const a of boxes) {
      expect(a.x, a.id).toBeGreaterThanOrEqual(0);
      expect(a.y, a.id).toBeGreaterThanOrEqual(0);
      expect(a.x + a.width, a.id).toBeLessThanOrEqual(size.width);
      expect(a.y + a.height, a.id).toBeLessThanOrEqual(size.height);
      // the diagnostics, over the map for whoever turned them on, may meet the card and the bar on a low screen
      for (const b of boxes) {
        if (a.id >= b.id || (size.height < 600 && (a.id === '#diag' || b.id === '#diag') && /bar|card/.test(a.id + b.id))) continue;
        const apart = a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height;
        expect(apart, `${size.width} × ${size.height}: ${a.id} and ${b.id}, ${JSON.stringify([a, b])}`).toBe(true);
      }
    }
    for (const id of ['#time-chip', '#time-play', '#close-time', '#time-slider', '#time-now', '#time-day-list button']) {
      const box = (await page.locator(id).first().boundingBox())!;
      expect(box.width, id).toBeGreaterThanOrEqual(44);
      expect(box.height, id).toBeGreaterThanOrEqual(44);
    }
    // nothing in it is cut off: the words fit their boxes
    const cut = await page.evaluate(() => ['#time-label', '#time-about', '#time-chip-text'].filter((s) => {
      const el = document.querySelector<HTMLElement>(s)!;
      return el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline';
    }));
    expect(cut, `${size.width} × ${size.height}`).toEqual([]);
    await page.locator('#card-close').click();
  }
  // the settings take over: chip and bar make way, and come back
  await page.locator('#open-settings').click();
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.getElementById('hud')!).opacity)).toBe('0');
  expect(consoleErrors(page)).toEqual([]);
});
