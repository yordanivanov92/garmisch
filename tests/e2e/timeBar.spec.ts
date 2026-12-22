import type { Page } from '@playwright/test';
import type { MapFeatures } from '../../src/data/formats';
import { advanceClock, ASPECT_FREE, centre, cheapRaster, consoleErrors, expect, open, takeClock, test, virtualClock } from './helpers';

// The time bar (src/ui/timeBar.ts) over the fixture map, with the live data's fixture. The page's clock starts at
// NOW, and its snow worker is a stand-in that answers at once with a frame at NOW and one every six hours to LAST, each
// deeper than the one before (window.nextRound() sends another set, deeper still): what is tested is the bar, not the
// engine. The live fixture's stations report until Monday 7 December, 02:00 in Germany. Pages of their own: they run in
// parallel.
test.describe.configure({ mode: 'parallel' });

/** Saturday 5 December 2026, 11:00 in Germany (the live fixture's own clock). */
const NOW = Date.UTC(2026, 11, 5, 10, 0);
/** Monday 7 December, 13:00 in Germany. */
const LAST = Date.UTC(2026, 11, 7, 12, 0);
const HOUR = 3_600_000;
const FRAME_AT = [NOW, ...Array.from({ length: 9 }, (_, k) => Date.UTC(2026, 11, 5, 12 + 6 * k))];

declare global { interface Window { nextRound: () => void } }

/** Before the page loads: the clock from NOW on, and the snow worker's stand-in; `old`: its state is 30 h old, the phone's
 *  clock in doubt (the snow chip's longest words). */
async function forecast(page: Page, old = false, now = NOW, at = FRAME_AT): Promise<void> {
  await page.addInitScript(({ old, now, at }) => {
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
        let set = 0;
        const round = () => {
          set++;
          at.forEach((t, k) => send({ type: 'frame', set, frame: { at: t, w, h, rgba: new Uint8Array(w * h * 4).fill(100 * (set - 1) + 20 + 10 * k) } }));
          send({ type: 'frames', set, view: { phase: old ? 'offline' : 'current', computedUntil: old ? now - 30 * 3_600_000 : now, observedUntil: now, lastSuccessMs: now, clockDiffers: old,
            clockOffsetMs: 0, provisional: [], stations: [], lastReadingAt: now, frames: at.map((t) => ({ at: t })) } });
        };
        window.nextRound = round;
        setTimeout(round, 0);
      }
    } as typeof Worker;
  }, { old, now, at });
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
    // past the stations' last hour the snow alone is a forecast
    await expect(chip(page)).toHaveText('Mon 7 Dec 12:00 · snow forecast · sky not known');
    await expect(page.locator('#time-note')).toHaveText('no radar, cloud cover not known for this time');
    await expect(page.locator('#time-about')).toHaveText('');
    expect(await shown(page)).toBe('2026-12-07T11:00:00.000Z');
    await page.evaluate(() => window.__garmisch.frame());
    expect(await depth(page)).toBeGreaterThan(5 * now);
    // the last day ends with the last frame
    await page.locator('#time-slider').fill(String(20 * 60));
    await expect(page.locator('#time-slider')).toHaveValue(String(13 * 60));
    expect(await shown(page)).toBe(new Date(LAST).toISOString());
    // where the sky is known too, it is all the forecast's
    await page.locator('#time-day-list button', { hasText: 'Sun 6 Dec' }).click();
    await expect(chip(page)).toHaveText('Sun 6 Dec 13:00 · forecast');
    await expect(page.locator('#time-note')).toHaveText('no radar for this time');
    await expect(page.locator('#time-about')).toHaveText('Snow as forecast');
    // earlier today: that time's sun over the snow as it is now
    await page.locator('#time-day-list button', { hasText: 'Today' }).click();
    await page.locator('#time-slider').fill(String(7 * 60));
    await expect(chip(page)).toHaveText('Today 07:00 · snow as of now');
    await page.evaluate(() => window.__garmisch.frame());
    // (the first frame's, moments older than the depth read above, which follows the clock)
    expect(Math.abs(await depth(page) - now)).toBeLessThan(2);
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
    for (let k = 0; k < 20 && await page.evaluate(() => window.__garmisch.shownTime()) !== new Date(LAST).toISOString(); k++) await advanceClock(page, 500);
    expect(await shown(page)).toBe(new Date(LAST).toISOString());
    expect(await chip(page).textContent()).toBe('Mon 7 Dec 13:00 · snow forecast · sky not known');
    await expect(page.locator('#time-play')).toHaveAttribute('aria-label', 'Play the forecast');
    expect(await page.evaluate(() => document.querySelector<HTMLInputElement>('#time-slider')!.value)).toBe(String(13 * 60));
  });

  await test.step('idle after play: no frames are drawn', async () => {
    await rest();
    const before = await renders(page);
    for (let k = 0; k < 120; k++) expect(await advanceClock(page, 16)).toBe(0);
    expect(await renders(page)).toBe(before);
  });

  await test.step('a round of new snow that comes in during a play waits for its end', async () => {
    const code = () => page.evaluate(() => window.__garmisch.snow().frames()[0].rgba[0]);
    await press(page, '#time-play');
    for (const ms of [16, 500, 500]) await advanceClock(page, ms);
    let last = await depth(page);
    await page.evaluate(() => window.nextRound());
    for (let k = 0; k < 6; k++) {
      await advanceClock(page, 50);
      const d = await depth(page);
      // a twentieth of the way to the next frame; the new set is 100 codes deeper (over a metre)
      expect(d - last).toBeGreaterThan(0);
      expect(d - last).toBeLessThan(60);
      last = d;
    }
    expect(await code()).toBe(20);
    await press(page, '#time-play');
    expect(await code()).toBe(120);
    await rest();
    expect(await depth(page)).toBeGreaterThan(last + 1000);
  });

  await test.step('a tap on the map stops it where it is, and opens nothing', async () => {
    await press(page, '#time-now');
    await press(page, '#time-play');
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

// Aspect-free: words alone.
test('without live data the sky of a later time is not known; the present and earlier today say nothing of it', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  await forecast(page);
  await open(page, { still: '1', quality: 'low' }, { fixture: true });
  await page.waitForFunction((n) => window.__garmisch.snow().frames().length === n, FRAME_AT.length);
  await page.locator('#time-chip').click();
  await expect(chip(page)).toHaveText('Now');
  await expect(page.locator('#time-note')).toBeHidden();
  await page.locator('#time-day-list button', { hasText: 'Sun 6 Dec' }).click();
  await page.locator('#time-slider').fill(String(12 * 60));
  await expect(chip(page)).toHaveText('Sun 6 Dec 12:00 · snow forecast · sky not known');
  await expect(page.locator('#time-note')).toHaveText('cloud cover not known for this time');
  await page.locator('#time-day-list button', { hasText: 'Today' }).click();
  await page.locator('#time-slider').fill(String(7 * 60));
  await expect(chip(page)).toHaveText('Today 07:00 · snow as of now');
  await expect(page.locator('#time-note')).toBeHidden();
  expect(consoleErrors(page)).toEqual([]);
});

// Aspect-free: words and light.
test('with the clouds switched off no sky is missing: no words of it at a later time, and no grey light; switched on, both', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  await forecast(page);
  await page.addInitScript(() => { localStorage.setItem('garmisch.layers', JSON.stringify({ clouds: false })); });
  await open(page, { still: '1', quality: 'low', live: 'fixture' }, { fixture: true });
  await page.waitForFunction((n) => window.__garmisch.snow().frames().length === n && window.__garmisch.live().snapshot() !== null, FRAME_AT.length);
  await page.locator('#time-chip').click();
  await page.locator('#time-day-list button', { hasText: 'Mon 7 Dec' }).click();
  await page.locator('#time-slider').fill(String(12 * 60));
  const light = () => page.evaluate(async () => { await window.__garmisch.settle(); return window.__garmisch.skyLight(); });
  await expect(chip(page)).toHaveText('Mon 7 Dec 12:00 · forecast');
  await expect(page.locator('#time-note')).toHaveText('no radar for this time');
  expect(await light()).toEqual({ sunScale: 1, grey: 0, haze: 1 });
  // the bar has said it: the live chip does not say it too
  await expect(page.locator('#live-chip.for-time')).toBeHidden();
  await page.evaluate(() => document.querySelector<HTMLInputElement>('#layer-clouds')!.click());
  await expect(chip(page)).toHaveText('Mon 7 Dec 12:00 · snow forecast · sky not known');
  await expect.poll(async () => (await light()).grey).toBeGreaterThan(0.3);
  await page.evaluate(() => document.querySelector<HTMLInputElement>('#layer-clouds')!.click());
  await expect(chip(page)).toHaveText('Mon 7 Dec 12:00 · forecast');
  await expect.poll(async () => (await light()).grey).toBe(0);
  expect(consoleErrors(page)).toEqual([]);
});

// Both shapes in one page: aspect-free.
test('the time bar, the chips, the views, the round buttons, the diagnostics and a card lie apart, upright and on its side', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  await forecast(page, true);
  await open(page, { still: '1', quality: 'low', diag: '1', live: 'fixture' }, { fixture: true, snowChip: true });
  await page.waitForFunction((n) => window.__garmisch.snow().frames().length === n, FRAME_AT.length);
  await page.locator('#time-chip').click();
  await page.locator('#time-day-list button', { hasText: 'Mon 7 Dec' }).click();
  // the longest words of all
  await expect(chip(page)).toHaveText(/^Mon 7 Dec \d\d:\d\d · snow forecast · sky not known$/);
  await expect(page.locator('#time-note')).toHaveText('no radar, cloud cover not known for this time');
  await expect(page.locator('#snow-chip')).toHaveText('Snow as of 30 h ago · check the phone\'s clock');
  await expect(page.locator('#live-chip')).toHaveText('Rain radar unavailable');
  // a card: the fixture's piste, picked where its label point shows; with the longest it may say (its status and whose it
  // is come with the resort's page alone)
  const features = await page.evaluate(async () => (await fetch('data/features.json')).json()) as MapFeatures;
  const [px, , pz] = features.pistes[0].label;
  for (const size of [{ width: 412, height: 915 }, { width: 915, height: 412 }, { width: 800, height: 360 }, { width: 360, height: 640 }, { width: 640, height: 360 }]) {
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
    await expect(page.locator('#card-snow')).toHaveText(/^Forecast: /);
    await page.evaluate(() => {
      document.getElementById('card-facts')!.innerHTML = '<li>Limited · 08:30–16:30</li><li>3.1 km</li><li>↓ 900 m</li>';
      document.getElementById('card-credit')!.textContent = 'Status 59 min old · Lift, piste and parking status: zugspitze.de (Bayerische Zugspitzbahn)';
    });
    const ids = ['#time-chip', '#snow-chip', '#live-chip', '#time-bar', '.presets', '#open-settings', '#compass', '#open-layers', '#card', '#diag'];
    const boxes = await Promise.all(ids.map(async (id) => ({ id, ...(await page.locator(id).boundingBox())! })));
    for (const a of boxes) {
      expect(a.x, a.id).toBeGreaterThanOrEqual(0);
      expect(a.y, a.id).toBeGreaterThanOrEqual(0);
      expect(a.x + a.width, a.id).toBeLessThanOrEqual(size.width);
      expect(a.y + a.height, a.id).toBeLessThanOrEqual(size.height);
      // the diagnostics, over the map for whoever turned them on, may meet the card and the bar on a low screen
      for (const b of boxes) {
        if (a.id >= b.id || (size.height < 700 && (a.id === '#diag' || b.id === '#diag') && /bar|card/.test(a.id + b.id))) continue;
        const apart = a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height;
        expect(apart, `${size.width} × ${size.height}: ${a.id} and ${b.id}, ${JSON.stringify([a, b])}`).toBe(true);
      }
    }
    for (const id of ['#time-chip', '#snow-chip', '#time-play', '#close-time', '#time-slider', '#time-now', '#time-day-list button']) {
      const box = (await page.locator(id).first().boundingBox())!;
      expect(box.width, id).toBeGreaterThanOrEqual(44);
      expect(box.height, id).toBeGreaterThanOrEqual(44);
    }
    // nothing in it is cut off: the words fit their boxes
    const cut = () => page.evaluate(() => ['#time-label', '#time-about', '#time-note', '#time-chip-text'].filter((s) => {
      const el = document.querySelector<HTMLElement>(s)!;
      return el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline';
    }));
    expect(await cut(), `${size.width} × ${size.height}`).toEqual([]);
    // the chip in two lines at most, at the width it keeps while playing too
    for (const playing of [false, true]) {
      await page.evaluate((on) => document.querySelector('#time-chip')!.classList.toggle('playing', on), playing);
      expect((await page.locator('#time-chip').boundingBox())!.height, `${size.width} × ${size.height}`).toBeLessThanOrEqual(64);
      expect(await cut(), `${size.width} × ${size.height}, playing: ${playing}`).toEqual([]);
    }
    await page.evaluate(() => document.querySelector('#time-chip')!.classList.remove('playing'));
    await page.locator('#card-close').click();
  }
  // the settings take over: chip and bar make way, and come back
  await page.locator('#open-settings').click();
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.getElementById('hud')!).opacity)).toBe('0');
  expect(consoleErrors(page)).toEqual([]);
});
