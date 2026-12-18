import { test as base, expect, type BrowserContext, type Page, type ViewportSize } from '@playwright/test';
import { PNG } from 'pngjs';
import type {} from '../../src/testApi';
import { berlinMinutes } from '../../src/ui/settings';
import { serveFixture } from '../fixtures/serve';

const errorsByPage = new WeakMap<Page, string[]>();
/** Pages that report their console errors to errorsByPage (one listener a page, however often it is opened). */
const listening = new WeakSet<Page>();
/** The pages open() was called on in the running test. */
const openedThisTest = new Set<Page>();

/** Console errors and uncaught exceptions the page has reported since open(). */
export function consoleErrors(page: Page): string[] {
  return errorsByPage.get(page) ?? [];
}

/** Console errors of every page the running test opened (with a test from this module: see sharedMap). */
export function testConsoleErrors(): string[] {
  return [...openedThisTest].flatMap(consoleErrors);
}

/**
 * Opens the app with these URL parameters, waits until it is ready and settled, and fails on console errors.
 * With fixture: true the app's data requests are answered from the fixture map (tests/fixtures/makeFixtures.ts).
 * The snow shows only its baked state (snow=baked) unless params names another snow mode; the live data is off
 * (live=off) unless params names another live mode; the name labels are off (labels=off: the map's pixels are tested
 * unhidden) unless params says labels=on, or labels='' for the saved setting.
 * On the shared map page (the map fixture: see "The shared map page" below) a map already open with the same parameters
 * but for the view and the time of day is reset to them instead of loaded again.
 */
export async function open(page: Page, params: Record<string, string> = {}, opts: { fixture?: boolean } = {}): Promise<void> {
  openedThisTest.add(page);
  const errors: string[] = [];
  errorsByPage.set(page, errors);
  if (!listening.has(page)) {
    listening.add(page);
    page.on('console', (m) => { if (m.type() === 'error') errorsByPage.get(page)?.push(m.text()); });
    page.on('pageerror', (e) => errorsByPage.get(page)?.push(e.message));
  }
  const all = { snow: 'baked', live: 'off', labels: 'off', ...params };
  const shared = sharedPages.get(page);
  // The view and the time can be set on a map already open; whether a time is given cannot ("Now" on or off).
  const key = JSON.stringify({ ...all, view: undefined, time: 'time' in all, fixture: !!opts.fixture, viewport: page.viewportSize() });
  if (shared) {
    if (shared.key === key && await resetMap(page, shared, all)) return;
    await wipe(page);
    shared.key = null;
  }
  if (opts.fixture) await serveFixture(page);
  const query = new URLSearchParams(all).toString();
  await page.goto(query ? `/?${query}` : '/');
  await page.waitForFunction(() => window.__garmisch !== undefined);
  await page.evaluate(() => window.__garmisch.ready);
  await page.evaluate(() => window.__garmisch.settle());
  expect(errors).toEqual([]);
  if (shared) {
    await page.evaluate(watchTestHandle);
    shared.baseline = await page.evaluate(mapState);
    shared.key = key;
  }
}

// --- The shared map page ---
//
// Loading the map takes 20 s to minutes of software rendering, so a spec's tests can share one page: one load a spec
// file (and set of load parameters) instead of one a test.
//
// How to adopt it in a spec: import { expect, test } from './helpers' (instead of from '@playwright/test') and take the
// page as `async ({ map: page }) => ...` in the tests that may share it; then call open() as before. open() loads the
// map on the first test, and for each later test whose URL parameters are the same but for the view and the time of day
// (a time given, or none: "Now"), resets the map to what a fresh page shows (resetMap) instead of loading it again; other
// parameters load it afresh in the same page. In afterEach, check testConsoleErrors() rather than consoleErrors(page).
// Keep the built-in `page` for a test that must have a page of its own: one that routes requests, adds init scripts or
// installs a clock before opening; that watches the console itself; that is about the load (start-up, the URL
// parameters, quality at load, what a fresh page has or has not loaded yet); that loses the graphics context or fails
// the map; or whose result depends on caches being cold. A test may call page.setViewportSize: the next test starts at
// the project's viewport again (a different viewport at open() loads the map afresh).
// The page lives as long as the worker and the spec file: a new file (or another device scale or viewport, as
// test.use sets them) starts a new page, and a failed test ends the worker and with it the page.

/** What a fresh page shows of the controls, the settings and storage: the reset is checked against it. */
type MapState = Awaited<ReturnType<typeof mapState>>;
interface SharedPage { key: string | null; baseline: MapState | null }
const sharedPages = new WeakMap<Page, SharedPage>();

/** In the page: the controls, settings and storage a test can change, as a fresh page has them after open(). */
function mapState() {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const checked = (id: string) => $<HTMLInputElement>(id).checked;
  const g = window.__garmisch;
  const o = g.overlays;
  const stored = (s: Storage) => JSON.stringify(Object.keys(s).sort().map((k) => [k, s.getItem(k)]));
  return {
    quality: g.stats().quality,
    pressed: [...document.querySelectorAll('#settings .segmented button[aria-pressed="true"]')].map((b) => b.id),
    diag: checked('diag-toggle'),
    diagShown: !$('diag').hidden,
    labels: checked('labels-toggle'),
    now: checked('time-now'),
    // The slider follows the clock while "Now" is on.
    slider: checked('time-now') ? null : $<HTMLInputElement>('time-slider').value,
    settingsOpen: $('settings').classList.contains('open'),
    card: g.card(),
    error: !$('error').hidden,
    loading: !$('loading').hidden,
    hidden: document.hidden,
    moving: g.moving(),
    overlays: [o.weather.get() === null, o.busyness.get() === null, o.carParks.get() === null],
    local: stored(localStorage),
    session: stored(sessionStorage),
  };
}

/** In the page: notes which test-handle switches a test turns, so the reset turns back only those (each draws a frame). */
function watchTestHandle(): void {
  const g = window.__garmisch as unknown as Record<string, (...a: unknown[]) => unknown>;
  const touched = new Set<string>();
  (window as unknown as { __touched: Set<string> }).__touched = touched;
  for (const k of ['showBuildings', 'showLifts', 'setTerrainLodScale', 'setStreetReachScale']) {
    const f = g[k];
    g[k] = (...a: unknown[]) => { touched.add(k); return f(...a); };
  }
}

/**
 * Resets the shared map page to what open() with these parameters shows on a fresh page. The reset list: the page
 * shown (document.hidden as a test may have set it), the tap card and the settings sheet closed (as Back closes them),
 * the settings' switches (diagnostics, labels, "Now") and quality as at load, local and session storage as at load,
 * the overlay hooks emptied, the labels, the trees' reach and the forest probe as at load, the buildings and lifts shown
 * and the terrain's and streets' scales at 1 where a test changed them, the time and the camera (the view's preset,
 * framed for the page's shape) as the parameters say, the settings sheet scrolled to the top, nothing focused; then
 * settled. Returns false (load it afresh) when the page's state then differs from a fresh page's, or the map has
 * failed.
 */
async function resetMap(page: Page, shared: SharedPage, params: Record<string, string>): Promise<boolean> {
  const minutes = params.time === undefined ? null : String(berlinMinutes(new Date(params.time)));
  const base = { ...shared.baseline!, slider: shared.baseline!.now ? null : minutes };
  let now: MapState;
  try {
    const running = await page.evaluate(async ({ base, view, time, minutes }) => {
      const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
      const g = window.__garmisch;
      if (!$('error').hidden || !$('loading').hidden) return false;
      let shownAgain = false;
      for (const k of ['hidden', 'visibilityState']) {
        if (Object.getOwnPropertyDescriptor(document, k)) {
          delete (document as unknown as Record<string, unknown>)[k];
          shownAgain = true;
        }
      }
      if (shownAgain) document.dispatchEvent(new Event('visibilitychange'));
      while (window.garmischBack?.()) { /* closes the card, then the settings sheet */ }
      // The switches as a tap sets them (the sheet is inert while closed: set and announced, not clicked).
      const turn = (id: string, on: boolean) => {
        const el = $<HTMLInputElement>(id);
        if (el.checked === on) return;
        el.checked = on;
        el.dispatchEvent(new Event('change'));
      };
      turn('diag-toggle', base.diag);
      turn('labels-toggle', base.labels);
      if (base.now) turn('time-now', true);
      // A fixed time of day on the slider, as a fresh page with that time shows it.
      const slider = $<HTMLInputElement>('time-slider');
      if (slider.value !== minutes && minutes !== null && !$<HTMLInputElement>('time-now').checked) {
        slider.value = minutes;
        slider.dispatchEvent(new Event('input'));
      }
      if (g.stats().quality !== base.quality) g.setQuality(base.quality);
      if (base.pressed.join() !== [...document.querySelectorAll('#settings .segmented button[aria-pressed="true"]')].map((b) => b.id).join()) {
        $(`q-${base.quality}`).dispatchEvent(new MouseEvent('click'));
      }
      for (const [s, saved] of [[localStorage, base.local], [sessionStorage, base.session]] as const) {
        s.clear();
        for (const [k, v] of JSON.parse(saved) as [string, string][]) s.setItem(k, v);
      }
      const [weather, busyness, carParks] = base.overlays;
      if (weather) g.overlays.weather.set(null);
      if (busyness) g.overlays.busyness.set(null);
      if (carParks) g.overlays.carParks.set(null);
      g.setLabels(base.labels);
      g.forestReach(null);
      g.forestProbe(false);
      g.setTime(time ?? null);
      await g.flyTo(view as Parameters<typeof g.flyTo>[0], false);
      const touched = (window as unknown as { __touched: Set<string> }).__touched;
      if (touched.has('showBuildings')) await g.showBuildings(true);
      if (touched.has('showLifts')) await g.showLifts(true);
      if (touched.has('setTerrainLodScale')) await g.setTerrainLodScale(1);
      if (touched.has('setStreetReachScale')) await g.setStreetReachScale(1);
      touched.clear();
      $('settings').scrollTop = 0;
      window.scrollTo(0, 0);
      (document.activeElement as HTMLElement | null)?.blur?.();
      await g.settle();
      return true;
    }, { base, view: params.view ?? 'overview', time: params.time ?? null, minutes });
    if (!running) return false;
    now = await page.evaluate(mapState);
  } catch (e) {
    console.log(`shared map: the reset failed (${(e as Error).message}): loading afresh`);
    return false;
  }
  if (JSON.stringify(now) !== JSON.stringify(base)) {
    console.log(`shared map: reset left ${JSON.stringify(now)}, a fresh page has ${JSON.stringify(base)}: loading afresh`);
    return false;
  }
  expect(consoleErrors(page)).toEqual([]);
  return true;
}

/** Leaves the shared page as a new context has it, before loading another map in it: no routes, no storage. */
async function wipe(page: Page): Promise<void> {
  await page.unrouteAll({ behavior: 'wait' });
  if (page.url().startsWith('http')) {
    await page.evaluate(async () => {
      localStorage.clear();
      sessionStorage.clear();
      for (const d of await indexedDB.databases()) if (d.name) indexedDB.deleteDatabase(d.name);
    }).catch(() => {});
  }
  await page.context().clearCookies();
}

interface MapSlot { context: BrowserContext | null; page: Page | null; owner: string }

/**
 * The test with the shared map page: `map` is a page that lives across a spec file's tests (see above); the worker
 * fixture keeps it.
 */
export const test = base.extend<{ map: Page; testPages: void }, { mapSlot: MapSlot }>({
  mapSlot: [async ({}, use) => {
    const slot: MapSlot = { context: null, page: null, owner: '' };
    await use(slot);
    await slot.context?.close().catch(() => {});
  }, { scope: 'worker' }],
  map: async ({ mapSlot, browser, viewport, deviceScaleFactor, baseURL }, use, info) => {
    const owner = JSON.stringify({ file: info.file, viewport, deviceScaleFactor });
    if (mapSlot.owner !== owner || !mapSlot.page || mapSlot.page.isClosed()) {
      await mapSlot.context?.close().catch(() => {});
      mapSlot.context = await browser.newContext({ viewport, deviceScaleFactor, baseURL });
      mapSlot.page = await mapSlot.context.newPage();
      mapSlot.owner = owner;
      sharedPages.set(mapSlot.page, { key: null, baseline: null });
    } else if (viewport && !sameSize(mapSlot.page.viewportSize(), viewport)) {
      // A test before turned the page: back to the project's viewport, as a fresh page has it.
      await mapSlot.page.setViewportSize(viewport);
    }
    await use(mapSlot.page);
  },
  testPages: [async ({}, use) => {
    openedThisTest.clear();
    await use();
  }, { auto: true }],
});
export { expect };

function sameSize(a: ViewportSize | null, b: ViewportSize): boolean {
  return a !== null && a.width === b.width && a.height === b.height;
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
