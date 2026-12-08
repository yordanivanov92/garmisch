import { expect, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type {} from '../../src/testApi';
import { serveFixture } from '../fixtures/serve';

const errorsByPage = new WeakMap<Page, string[]>();

/** Console errors and uncaught exceptions the page has reported since open(). */
export function consoleErrors(page: Page): string[] {
  return errorsByPage.get(page) ?? [];
}

/**
 * Opens the app with these URL parameters, waits until it is ready and settled, and fails on console errors.
 * With fixture: true the app's data requests are answered from the fixture map (tests/fixtures/makeFixtures.ts).
 * The snow shows only its baked state (snow=baked) unless params names another snow mode; the live data is off
 * (live=off) unless params names another live mode; the name labels are off (labels=off: the map's pixels are tested
 * unhidden) unless params says labels=on, or labels='' for the saved setting.
 */
export async function open(page: Page, params: Record<string, string> = {}, opts: { fixture?: boolean } = {}): Promise<void> {
  const errors: string[] = [];
  errorsByPage.set(page, errors);
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  if (opts.fixture) await serveFixture(page);
  const query = new URLSearchParams({ snow: 'baked', live: 'off', labels: 'off', ...params }).toString();
  await page.goto(query ? `/?${query}` : '/');
  await page.waitForFunction(() => window.__garmisch !== undefined);
  await page.evaluate(() => window.__garmisch.ready);
  await page.evaluate(() => window.__garmisch.settle());
  expect(errors).toEqual([]);
}

/**
 * Puts the page's animation frames and clock in the test's hands (before the app loads): once `__manual()` is called,
 * requestAnimationFrame only queues, and `__advance(ms)` moves performance.now on by ms and runs what was queued,
 * returning how many callbacks that was (0: nobody asked for a frame, the loop sleeps). `__auto()` hands back.
 */
export async function virtualClock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let now = 0;
    let queue: FrameRequestCallback[] = [];
    let manual = false;
    const realRaf = window.requestAnimationFrame.bind(window);
    const realNow = performance.now.bind(performance);
    performance.now = () => (manual ? now : realNow());
    window.requestAnimationFrame = (cb) => {
      if (!manual) return realRaf(cb);
      queue.push(cb);
      return queue.length;
    };
    const w = window as unknown as Record<string, unknown>;
    w.__manual = () => { now = realNow(); manual = true; };
    w.__advance = (ms: number) => {
      now += ms;
      const q = queue;
      queue = [];
      for (const cb of q) cb(now);
      return q.length;
    };
    w.__auto = () => {
      manual = false;
      const q = queue;
      queue = [];
      for (const cb of q) realRaf(cb);
    };
  });
}

/** From now on the page's frames and clock wait for advanceClock (see virtualClock). */
export async function takeClock(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { __manual: () => void }).__manual());
}

/** Moves the page's clock on by ms and runs the frames asked for; returns how many were (0: the loop sleeps). */
export function advanceClock(page: Page, ms: number): Promise<number> {
  return page.evaluate((t) => (window as unknown as { __advance: (ms: number) => number }).__advance(t), ms);
}

/** Hands the page its own clock and frames back. */
export async function handClockBack(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { __auto: () => void }).__auto());
}

/** Number of distinct colours among a 5 x 5 grid of pixels sampled from a screenshot of the map canvas. */
export async function distinctCanvasColours(page: Page): Promise<number> {
  const png = PNG.sync.read(await page.locator('canvas').screenshot());
  const colours = new Set<number>();
  for (let gy = 0; gy < 5; gy++) {
    for (let gx = 0; gx < 5; gx++) {
      const x = Math.floor(((gx + 0.5) / 5) * png.width);
      const y = Math.floor(((gy + 0.5) / 5) * png.height);
      const o = (y * png.width + x) * 4;
      colours.add((png.data[o] << 16) | (png.data[o + 1] << 8) | png.data[o + 2]);
    }
  }
  return colours.size;
}

export interface Point { x: number; y: number }

/**
 * Sends touch input through the DevTools protocol. Each call to send() gives every finger that is
 * down after it, by id: a new id is a finger landing, a missing one a finger lifting.
 */
export async function touchscreen(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  let down: Record<number, Point> = {};
  type Kind = 'touchStart' | 'touchMove' | 'touchEnd';
  const dispatch = (type: Kind, fingers: Record<number, Point>, timestamp?: number) => cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: Object.entries(fingers).map(([id, p]) => ({ id: Number(id), x: p.x, y: p.y })),
    ...(timestamp === undefined ? {} : { timestamp }),
  });
  const pick = (from: Record<number, Point>, keep: (id: number) => boolean) =>
    Object.fromEntries(Object.entries(from).filter(([id]) => keep(Number(id))));
  return {
    /**
     * Fingers that stay down move, then fingers missing from this call lift, then new ones land.
     * timestamp, if given, is the event time in seconds since the epoch.
     */
    async send(fingers: Record<number, Point>, timestamp?: number): Promise<void> {
      const staying = pick(fingers, (id) => id in down);
      const lifting = pick(down, (id) => !(id in fingers));
      const landing = pick(fingers, (id) => !(id in down));
      if (Object.keys(staying).length > 0) await dispatch('touchMove', staying, timestamp);
      if (Object.keys(lifting).length > 0) await dispatch('touchEnd', lifting, timestamp);
      if (Object.keys(landing).length > 0) await dispatch('touchStart', landing, timestamp);
      down = { ...fingers };
    },
    async cancel(): Promise<void> {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      down = {};
    },
    /**
     * Fingers follow paths(t) for t from 0 to 1 in the given number of moves, then lift. With
     * intervalMs the events are stamped that far apart, however long they take to deliver.
     */
    async gesture(paths: ((t: number) => Point)[], steps = 10, intervalMs?: number): Promise<void> {
      const at = (t: number) => Object.fromEntries(paths.map((p, i) => [i, p(t)]));
      const start = Date.now() / 1000;
      const stamp = (k: number) => (intervalMs === undefined ? undefined : start + (k * intervalMs) / 1000);
      for (let k = 0; k <= steps; k++) await this.send(at(k / steps), stamp(k));
      await this.send({}, stamp(steps + 1));
    },
    detach: () => cdp.detach(),
  };
}

/** The centre of the viewport. */
export function centre(page: Page): Point {
  const v = page.viewportSize()!;
  return { x: v.width / 2, y: v.height / 2 };
}

/**
 * Waits two animation frames and returns the camera. Touch input is acknowledged before the page
 * handles it, and moves are handed to the page at the start of a frame: by the second frame the
 * page has seen all input sent so far and applied it.
 */
export function cameraAfterFrame(page: Page) {
  return page.evaluate(() => new Promise<ReturnType<typeof window.__garmisch.getCamera>>((r) => {
    requestAnimationFrame(() => requestAnimationFrame(() => r(window.__garmisch.getCamera())));
  }));
}

/** Mean brightness (0-255) of a screenshot of the map canvas. */
export async function meanBrightness(page: Page): Promise<number> {
  const png = PNG.sync.read(await page.locator('canvas').screenshot());
  let sum = 0;
  for (let o = 0; o < png.data.length; o += 4) sum += (png.data[o] + png.data[o + 1] + png.data[o + 2]) / 3;
  return sum / (png.data.length / 4);
}

/**
 * Before the page loads, keeps a list of the delays of the page's running intervals: read it with
 * activeIntervals(page). Also lets the test hide and show the page with setHidden(page, hidden).
 */
export async function watchTimers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const active = new Map<number, number>();
    const set = window.setInterval.bind(window);
    const clear = window.clearInterval.bind(window);
    window.setInterval = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      const id = set(fn, ms, ...args);
      active.set(id, ms ?? 0);
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = ((id?: number) => { if (id !== undefined) active.delete(id); clear(id); }) as typeof window.clearInterval;
    (window as unknown as { intervals: () => number[] }).intervals = () => [...active.values()].sort((a, b) => a - b);
  });
}

export function activeIntervals(page: Page): Promise<number[]> {
  return page.evaluate(() => (window as unknown as { intervals: () => number[] }).intervals());
}

/** Makes the page report itself hidden or visible, and tells it so. */
export function setHidden(page: Page, hidden: boolean): Promise<void> {
  return page.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}
