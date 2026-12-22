import { test as base, expect, type BrowserContext, type Page, type ViewportSize } from '@playwright/test';
import { PNG } from 'pngjs';
import type { TestApi } from '../../src/testApi';
import { berlinMinutes } from '../../src/ui/settings';
import { serveFixture } from '../fixtures/serve';

const errorsByPage = new WeakMap<Page, string[]>();
/** Pages that report their console errors to errorsByPage (one listener a page, however often it is opened). */
const listening = new WeakSet<Page>();
/** The pages open() was called on in the running test (openedBy: that test's id). */
const openedThisTest = new Set<Page>();
let openedBy: string | null = null;

/** Console errors and uncaught exceptions the page has reported since open(). */
export function consoleErrors(page: Page): string[] {
  return errorsByPage.get(page) ?? [];
}

/** Console errors of every page the running test opened. */
export function testConsoleErrors(): string[] {
  return [...openedThisTest].flatMap(consoleErrors);
}

/**
 * Opens the app with these URL parameters, waits until it is ready and settled, and fails on console errors.
 * With fixture: true the app's data requests are answered from the fixture map (tests/fixtures/makeFixtures.ts).
 * The snow shows only its baked state (snow=baked) unless params names another snow mode; the live data is off
 * (live=off) unless params names another live mode; the name labels are off (labels=off: the map's pixels are tested
 * unhidden) unless params says labels=on, or labels='' for the saved setting. The snow's status chip, which says how old
 * the baked snow is (another text every day), is left out of the page unless snowChip is true.
 * On the shared map page (the map fixture: see "The shared map page" below) a map already open with the same parameters
 * but for the view and the time of day is reset to them instead of loaded again, when the reset can restore it.
 */
export async function open(page: Page, params: Record<string, string> = {}, opts: { fixture?: boolean; snowChip?: boolean } = {}): Promise<void> {
  const testId = base.info().testId;
  if (openedBy !== testId) {
    openedThisTest.clear();
    openedBy = testId;
  }
  openedThisTest.add(page);
  // Errors since the last open() of this page that no one has seen yet: after the last test's own checks.
  const unseen = consoleErrors(page);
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
  const keyed = { ...all, view: undefined, time: 'time' in all, fixture: !!opts.fixture, snowChip: !!opts.snowChip, viewport: page.viewportSize() };
  const key = JSON.stringify(keyed);
  if (shared) {
    const why = shared.key === null ? 'the first map on this page'
      : shared.key !== key ? `other parameters: ${changed(JSON.parse(shared.key) as Record<string, unknown>, keyed)}`
        : unseen.length > 0 ? `console errors on the page since the last test's open(): ${unseen.join(' | ')}`
          // The live client's own state (its snapshot, its time, its poll timers) is not compared: never reset.
          : all.live !== 'off' ? `live=${all.live}: the live client's state is not restored`
            : await resetMap(page, shared, all);
    if (why === null) return;
    console.log(`shared map: loading afresh (${base.info().titlePath.slice(1).join(' › ')}): ${why}`);
    if (shared.key !== null) await wipe(page);
    shared.key = null;
  }
  if (opts.fixture) await serveFixture(page);
  const query = new URLSearchParams(all).toString();
  await page.goto(query ? `/?${query}` : '/');
  await page.waitForFunction(() => window.__garmisch !== undefined);
  if (!opts.snowChip) await page.addStyleTag({ content: '#snow-chip { display: none !important; }' });
  await page.evaluate(() => window.__garmisch.ready);
  await page.evaluate(() => window.__garmisch.settle());
  expect(errors).toEqual([]);
  if (shared) {
    await page.evaluate(watchTestHandle);
    shared.baseline = await page.evaluate(mapState);
    shared.key = key;
  }
}

/** The parameters that differ, as "name: was → is". */
function changed(was: Record<string, unknown>, is: Record<string, unknown>): string {
  const names = [...new Set([...Object.keys(was), ...Object.keys(is)])];
  return names.filter((k) => JSON.stringify(was[k]) !== JSON.stringify(is[k]))
    .map((k) => `${k}: ${JSON.stringify(was[k])} → ${JSON.stringify(is[k])}`).join(', ');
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
// Every load on the shared page is logged as a "shared map:" line with its reason.
//
// What the reset cannot restore forces a load, by construction: after each load the test handle (window.__garmisch) is
// replaced by a proxy that records every member a test touches (watchTestHandle). Only the members listed there as
// read-only or as restored by the reset are free; any other member (one added to the handle later included) marks the
// page as changed, and the next open() loads the map afresh. The live layers' members are listed in RELOADS there, so
// the choice is explicit. To let a new switch share, add it to RESTORED in watchTestHandle and undo it in resetMap;
// to let a new read-only member share, add it to READ. The overlays are compared by value against the load's, before
// the reset: any change (by a test, or by the live client when live is not off) loads afresh. A map opened with the
// live client on (live other than off) is never reset: the client's own state (its snapshot, its time, its poll
// timers) is not compared, so every open() of it loads afresh.
// The same holds for the address (history or goto), the handle being replaced, the time controls being used (the
// sheet keeps the day the slider is on), console errors between tests, and a failed map.
//
// Keep the built-in `page` for a test that must have a page of its own: one that routes requests, adds init scripts or
// installs a clock before opening; that watches the console itself; that is about the load (start-up, the URL
// parameters, quality at load, what a fresh page has or has not loaded yet); that loses the graphics context or fails
// the map; whose result depends on caches being cold; or that measures a budget or a count that depends on what the
// page has loaded before (trees, the whole frame, label placement): on a shared page such a figure depends on the
// tests before it and on -g filters, in either direction. A test may call page.setViewportSize: the next test starts at
// the project's viewport again (a different viewport at open() loads the map afresh).
// The page lives as long as the worker and the spec file: a new file (or other context options, as test.use sets
// them: viewport, device scale, locale, time zone, touch and so on) starts a new page, and a failed test ends the worker
// and with it the page. Traces and failure screenshots are not taken of the shared page's context.

/** What a fresh page shows of the controls, the settings and storage: the reset is checked against it. */
type MapState = Awaited<ReturnType<typeof mapState>>;
interface SharedPage { key: string | null; baseline: MapState | null }
const sharedPages = new WeakMap<Page, SharedPage>();

/** In the page: what watchTestHandle records (window.__garmischRecord). */
interface HandleRecord {
  raw: TestApi;
  proxy: TestApi;
  /** Restored members a test used since the last reset. */
  touched: Set<string>;
  /** What a test changed that the reset does not restore: the next open() loads afresh. */
  unrestored: Set<string>;
  /** True while the reset runs (its own changes are not a test's). */
  resetting: boolean;
}

/** In the page: the controls, settings, storage and handle state a test can change, as a fresh page has them after open(). */
function mapState() {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const checked = (id: string) => $<HTMLInputElement>(id).checked;
  const rec = (window as unknown as { __garmischRecord?: HandleRecord }).__garmischRecord;
  const g = rec?.raw ?? window.__garmisch;
  const o = g.overlays;
  const stored = (s: Storage) => JSON.stringify(Object.keys(s).sort().map((k) => [k, s.getItem(k)]));
  const canvas = document.querySelector('canvas');
  return {
    href: location.href,
    handle: rec !== undefined && window.__garmisch === rec.proxy,
    unrestored: rec ? [...rec.unrestored] : null,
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
    // The camera's shape is the canvas's (after a resize the app has seen it).
    aspect: canvas !== null && canvas.clientHeight > 0 && Math.abs(g.aspect() - canvas.clientWidth / canvas.clientHeight) < 0.01,
    overlays: [JSON.stringify(o.weather.get()), JSON.stringify(o.busyness.get()), JSON.stringify(o.carParks.get())],
    local: stored(localStorage),
    session: stored(sessionStorage),
  };
}

/**
 * In the page, after a load: replaces the test handle by a proxy that records what a test touches. READ members change
 * nothing (the overlays are compared by value); RESTORED members are undone by the reset; any other member, a
 * buildingStats(true), a property set on the handle, or the time controls used, marks the page as changed.
 */
function watchTestHandle(): void {
  const READ = new Set(['ready', 'getCamera', 'moving', 'aspect', 'stats', 'frame', 'settle', 'terrainStats',
    'forestStats', 'liftStats', 'heightAt', 'project', 'overlays', 'labels', 'labelStats', 'pick', 'card', 'shownTime', 'snowShown']);
  const RESTORED = new Set(['setCamera', 'flyTo', 'setQuality', 'setTime', 'forestReach', 'forestProbe', 'setLabels',
    'showBuildings', 'showLifts', 'setTerrainLodScale', 'setStreetReachScale']);
  // The live layers' members (stage 4B): the reset restores none of them. Their switches (the test skies and rains and
  // their test modes, the figures' snow and busyness, the idle hold) leave state in the layers that the reset cannot
  // check; their reads are not needed by any shared test. Touching any of them loads the map afresh, as any member
  // outside READ and RESTORED does: listed so that the choice is explicit.
  const RELOADS = new Set(['setTestSky', 'skyDebug', 'skyLight', 'setTestRain', 'precipDebug', 'precipStats', 'precipAt',
    'precipNote', 'figureStats', 'figureSnow', 'setBusyness', 'holdStill']);
  const raw = window.__garmisch;
  const rec: HandleRecord = { raw, proxy: raw, touched: new Set(), unrestored: new Set(), resetting: false };
  rec.proxy = new Proxy(raw, {
    get(t, k) {
      const v = Reflect.get(t, k, t) as unknown;
      if (typeof k !== 'string' || READ.has(k)) return v;
      if (RESTORED.has(k)) rec.touched.add(k);
      else if (RELOADS.has(k)) rec.unrestored.add(k);
      else if (k === 'buildingStats') {
        return (reset?: boolean) => {
          if (reset) rec.unrestored.add('buildingStats(true)');
          return t.buildingStats(reset);
        };
      } else rec.unrestored.add(k);
      return v;
    },
    set(t, k, v) { rec.unrestored.add(`${String(k)} =`); return Reflect.set(t, k, v); },
    defineProperty(t, k, d) { rec.unrestored.add(`${String(k)} =`); return Reflect.defineProperty(t, k, d); },
    deleteProperty(t, k) { rec.unrestored.add(`delete ${String(k)}`); return Reflect.deleteProperty(t, k); },
  });
  window.__garmisch = rec.proxy;
  Object.defineProperty(window, '__garmischRecord', { value: rec, configurable: true });
  // The sheet keeps the day the slider is on (it changes when the slider or "Now" is used): not restorable.
  for (const id of ['time-slider', 'time-now']) {
    for (const type of ['input', 'change']) {
      document.getElementById(id)!.addEventListener(type, () => { if (!rec.resetting) rec.unrestored.add(`#${id}`); });
    }
  }
}

/**
 * Resets the shared map page to what open() with these parameters shows on a fresh page. The reset list: the page
 * shown (document.hidden as a test may have set it), the tap card and the settings sheet closed (as Back closes them),
 * the settings' switches (diagnostics, labels, "Now") and quality as at load, local and session storage as at load,
 * the labels, the trees' reach and the forest probe as at
 * load, the buildings and lifts shown and the terrain's and streets' scales at 1 where a test changed them, the time
 * and the camera (the view's preset, framed for the page's shape) as the parameters say, the settings sheet scrolled
 * to the top, nothing focused; then settled. Returns null when reset, or why the map must be loaded afresh instead:
 * the test changed what the reset cannot restore (see watchTestHandle), the map failed, the reset threw, or the page's
 * state then differs from a fresh page's.
 */
async function resetMap(page: Page, shared: SharedPage, params: Record<string, string>): Promise<string | null> {
  const minutes = params.time === undefined ? null : String(berlinMinutes(new Date(params.time)));
  const base = { ...shared.baseline!, slider: shared.baseline!.now ? null : minutes };
  let now: MapState;
  try {
    const refused = await page.evaluate(async ({ base, view, time, minutes }) => {
      const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
      const rec = (window as unknown as { __garmischRecord?: HandleRecord }).__garmischRecord;
      if (!rec || window.__garmisch !== rec.proxy) return 'the test handle was replaced (the page was loaded again)';
      if (location.href !== base.href) return `the page's address changed to ${location.href}`;
      if (!$('error').hidden) return `the map failed: ${$('error').textContent?.trim()}`;
      if (!$('loading').hidden) return 'the map is still loading';
      if (rec.unrestored.size > 0) return `the last test changed what the reset does not restore: ${[...rec.unrestored].join(', ')}`;
      const g = rec.raw;
      // The overlays, by value: whoever changed them (a test, or the live client with live other than off), not restored.
      const o = g.overlays;
      const overlays = [o.weather.get(), o.busyness.get(), o.carParks.get()].map((v) => JSON.stringify(v));
      const names = ['weather', 'busyness', 'car parks'].filter((_, i) => overlays[i] !== base.overlays[i]);
      if (names.length > 0) return `the overlays differ from the load's: ${names.join(', ')}`;
      rec.resetting = true;
      try {
        let shownAgain = false;
        for (const k of ['hidden', 'visibilityState']) {
          if (Object.getOwnPropertyDescriptor(document, k)) {
            delete (document as unknown as Record<string, unknown>)[k];
            shownAgain = true;
          }
        }
        if (shownAgain) document.dispatchEvent(new Event('visibilitychange'));
        // Closes the card, then the settings sheet (a few calls at most: what stays open fails the check below).
        for (let i = 0; i < 4 && window.garmischBack?.(); i++) { /* closed one */ }
        // The switches as a tap sets them (the sheet is inert while closed: set and announced, not clicked).
        const turn = (id: string, on: boolean) => {
          const el = $<HTMLInputElement>(id);
          if (el.checked === on) return;
          el.checked = on;
          el.dispatchEvent(new Event('change'));
        };
        turn('diag-toggle', base.diag);
        turn('labels-toggle', base.labels);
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
        g.setLabels(base.labels);
        g.forestReach(null);
        g.forestProbe(false);
        g.setTime(time ?? null);
        await g.flyTo(view as Parameters<typeof g.flyTo>[0], false);
        if (rec.touched.has('showBuildings')) await g.showBuildings(true);
        if (rec.touched.has('showLifts')) await g.showLifts(true);
        if (rec.touched.has('setTerrainLodScale')) await g.setTerrainLodScale(1);
        if (rec.touched.has('setStreetReachScale')) await g.setStreetReachScale(1);
        rec.touched.clear();
        $('settings').scrollTop = 0;
        window.scrollTo(0, 0);
        (document.activeElement as HTMLElement | null)?.blur?.();
        await g.settle();
      } finally {
        rec.resetting = false;
      }
      return null;
    }, { base, view: params.view ?? 'overview', time: params.time ?? null, minutes });
    if (refused !== null) return refused;
    now = await page.evaluate(mapState);
  } catch (e) {
    return `the reset failed: ${(e as Error).message}`;
  }
  if (JSON.stringify(now) !== JSON.stringify(base)) {
    const was = base as unknown as Record<string, unknown>;
    return `the reset left ${changed(was, now as unknown as Record<string, unknown>)} (a fresh page's → this one's)`;
  }
  expect(consoleErrors(page)).toEqual([]);
  return null;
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
  map: async ({ mapSlot, browser, viewport, deviceScaleFactor, baseURL, locale, timezoneId, colorScheme, reducedMotion,
    hasTouch, isMobile, userAgent, contextOptions }, use, info) => {
    const options = { ...contextOptions, deviceScaleFactor, baseURL, locale, timezoneId, colorScheme, reducedMotion,
      hasTouch, isMobile, userAgent };
    const owner = JSON.stringify({ file: info.file, viewport, ...options });
    if (mapSlot.owner !== owner || !mapSlot.page || mapSlot.page.isClosed()) {
      await mapSlot.context?.close().catch(() => {});
      mapSlot.context = await browser.newContext({ ...options, viewport });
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

// --- Cheap raster: for tests that read no pixel ---
//
// SwiftShader spends most of a test's time filling pixels (one thread a browser). A test that reads only figures (the
// renderer's triangles and calls, the forest's, the terrain's, the lifts' stats) can have every pass rasterise one
// pixel: cheapRaster(page), before the page loads, forces the WebGL scissor test on with a 1 x 1 box. Three.js and the
// app make the same calls, with the same geometry and programs, and count the same: nothing in the app reads the GPU
// back (no readPixels, queries or getBufferSubData in src/). rasterOn(page) gives the scissor back to the app; the
// frames drawn after it are whole pictures.
//
// It cannot be on while a test reads pixels: while it is on, the page throws on every read-back (readPixels,
// getBufferSubData, getQueryParameter, getSyncParameter, toDataURL, toBlob, drawImage or createImageBitmap of a
// canvas), and a screenshot of a page that ran cheap throws unless rasterOn was called and a frame has been drawn
// since. It cannot be put on the shared map page (it would outlive the test).

/** Pages that loaded with cheapRaster (screenshots of them are checked). */
const cheapPages = new WeakSet<Page>();
let screenshotsGuarded = false;

/** From the next load on, every pass of the page rasterises at most one pixel, until rasterOn(page). */
export async function cheapRaster(page: Page): Promise<void> {
  if (sharedPages.has(page)) throw new Error('cheapRaster: not on the shared map page (it would outlive the test)');
  guardScreenshots(page);
  cheapPages.add(page);
  await page.addInitScript(() => {
    type Cheap = { on: boolean; drawsSinceOn: number; contexts: WebGL2RenderingContext[] };
    const w = window as unknown as { __cheapRaster: Cheap; __rasterOn: () => void };
    if (w.__cheapRaster) return;
    const cheap: Cheap = { on: true, drawsSinceOn: 0, contexts: [] };
    w.__cheapRaster = cheap;
    const P = WebGL2RenderingContext.prototype;
    const enable = P.enable;
    const disable = P.disable;
    const scissor = P.scissor;
    // What the app last asked for, per context: given back by rasterOn.
    const asked = new WeakMap<WebGL2RenderingContext, { on: boolean; box: [number, number, number, number] }>();
    const state = (gl: WebGL2RenderingContext) => {
      let s = asked.get(gl);
      if (!s) {
        s = { on: false, box: [0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight] };
        asked.set(gl, s);
        cheap.contexts.push(gl);
      }
      return s;
    };
    const apply = (gl: WebGL2RenderingContext) => {
      const s = state(gl);
      if (cheap.on) {
        enable.call(gl, gl.SCISSOR_TEST);
        scissor.call(gl, 0, 0, 1, 1);
      } else {
        (s.on ? enable : disable).call(gl, gl.SCISSOR_TEST);
        scissor.call(gl, ...s.box);
      }
    };
    P.enable = function (this: WebGL2RenderingContext, cap: number) {
      if (cap !== this.SCISSOR_TEST) return enable.call(this, cap);
      state(this).on = true;
      apply(this);
    };
    P.disable = function (this: WebGL2RenderingContext, cap: number) {
      if (cap !== this.SCISSOR_TEST) return disable.call(this, cap);
      state(this).on = false;
      apply(this);
    };
    P.scissor = function (this: WebGL2RenderingContext, x: number, y: number, width: number, height: number) {
      state(this).box = [x, y, width, height];
      apply(this);
    };
    // Every draw counts once the raster is on: a screenshot needs one drawn whole.
    for (const name of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced', 'drawRangeElements'] as const) {
      const draw = P[name] as (...a: unknown[]) => void;
      (P as unknown as Record<string, unknown>)[name] = function (this: WebGL2RenderingContext, ...a: unknown[]) {
        if (!cheap.on) cheap.drawsSinceOn++;
        return draw.apply(this, a);
      };
    }
    const refuse = (what: string) => {
      throw new Error(`cheap raster: ${what} reads pixels that were not drawn (call rasterOn(page) before the frames read)`);
    };
    const guard = <T extends object>(proto: T, names: string[], when: (args: unknown[]) => boolean = () => true) => {
      for (const name of names) {
        const f = (proto as Record<string, unknown>)[name] as ((...a: unknown[]) => unknown) | undefined;
        if (typeof f !== 'function') continue;
        (proto as Record<string, unknown>)[name] = function (this: unknown, ...a: unknown[]) {
          if (cheap.on && when(a)) refuse(name);
          return f.apply(this, a);
        };
      }
    };
    guard(P, ['readPixels', 'getBufferSubData', 'getQueryParameter', 'getSyncParameter']);
    guard(WebGLRenderingContext.prototype, ['readPixels']);
    guard(HTMLCanvasElement.prototype, ['toDataURL', 'toBlob']);
    if (typeof OffscreenCanvas !== 'undefined') guard(OffscreenCanvas.prototype, ['convertToBlob', 'transferToImageBitmap']);
    const isCanvas = (a: unknown[]) => a[0] instanceof HTMLCanvasElement || (typeof OffscreenCanvas !== 'undefined' && a[0] instanceof OffscreenCanvas);
    guard(CanvasRenderingContext2D.prototype, ['drawImage'], isCanvas);
    const bitmap = window.createImageBitmap;
    window.createImageBitmap = function (this: unknown, ...a: unknown[]) {
      if (cheap.on && isCanvas(a)) refuse('createImageBitmap');
      return (bitmap as (...x: unknown[]) => Promise<ImageBitmap>).apply(this, a);
    } as typeof window.createImageBitmap;
    w.__rasterOn = () => {
      cheap.on = false;
      cheap.drawsSinceOn = 0;
      for (const gl of cheap.contexts) apply(gl);
    };
  });
}

/**
 * Counts the bytes the page sends to the graphics chip in each animation frame callback (the app's frame is one):
 * buffers (bufferData, bufferSubData) and textures (texImage*, texSubImage*), the size a call sends (an allocation
 * without data is not counted). Recording starts with uploadsFrom; uploadsSince gives the frames' counts since.
 */
export async function countUploads(page: Page): Promise<void> {
  await page.addInitScript(() => {
    type Uploads = { recording: boolean; cur: number; frames: number[]; calls: Record<string, number>; worst: { bytes: number; calls: Record<string, number> } };
    const w = window as unknown as { __uploads: Uploads };
    if (w.__uploads) return;
    const u: Uploads = { recording: false, cur: 0, frames: [], calls: {}, worst: { bytes: 0, calls: {} } };
    w.__uploads = u;
    const P = WebGL2RenderingContext.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    const bytesOf = (d: unknown, off = 0, len = 0): number => {
      if (!d || typeof d !== 'object') return 0;
      if (ArrayBuffer.isView(d)) {
        const per = (d as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
        return len ? len * per : d.byteLength - off * per;
      }
      if (d instanceof ArrayBuffer) return d.byteLength;
      const img = d as { width?: number; height?: number };
      return (img.width ?? 0) * (img.height ?? 0) * 4;
    };
    // texels a texture call sends times the texel's size (RGBA, RG, R; 1, 2 or 4 bytes a channel)
    const CH: Record<number, number> = { 0x1908: 4, 0x1907: 3, 0x8227: 2, 0x1903: 1, 0x8D99: 4, 0x8D98: 3, 0x8228: 2, 0x8D94: 1, 0x1909: 1, 0x190A: 2 };
    const TY: Record<number, number> = { 0x1401: 1, 0x1400: 1, 0x1403: 2, 0x1402: 2, 0x1405: 4, 0x1404: 4, 0x1406: 4, 0x140B: 2 };
    const texels = (n: number, format: unknown, type: unknown, data: unknown) => (data ? n * (CH[format as number] ?? 4) * (TY[type as number] ?? 1) : 0);
    const count: Record<string, (a: unknown[]) => number> = {
      bufferData: (a) => (typeof a[1] === 'number' ? 0 : bytesOf(a[1], (a[3] as number) || 0, (a[4] as number) || 0)),
      bufferSubData: (a) => bytesOf(a[2], (a[3] as number) || 0, (a[4] as number) || 0),
      texImage2D: (a) => (a.length === 6 ? bytesOf(a[5]) : texels((a[3] as number) * (a[4] as number), a[6], a[7], a[8])),
      texSubImage2D: (a) => (a.length === 7 ? bytesOf(a[6]) : texels((a[4] as number) * (a[5] as number), a[6], a[7], a[8])),
      texImage3D: (a) => texels((a[3] as number) * (a[4] as number) * (a[5] as number), a[7], a[8], a[9]),
      texSubImage3D: (a) => texels((a[5] as number) * (a[6] as number) * (a[7] as number), a[8], a[9], a[10]),
    };
    for (const [name, bytes] of Object.entries(count)) {
      const f = P[name];
      P[name] = function (this: unknown, ...a: unknown[]) {
        const b = bytes(a);
        u.cur += b;
        // by call and size, for the frame that sends the most
        if (b > 0) {
          const k = `${name} ${b >= 1e6 ? `${Math.round(b / 1e5) / 10} MB` : `${Math.round(b / 1e3)} KB`}`;
          u.calls[k] = (u.calls[k] ?? 0) + 1;
        }
        return f.apply(this, a);
      };
    }
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => raf((t) => {
      u.cur = 0;
      u.calls = {};
      try {
        cb(t);
      } finally {
        if (u.recording && u.cur > 0) {
          u.frames.push(u.cur);
          if (u.cur > u.worst.bytes) u.worst = { bytes: u.cur, calls: u.calls };
        }
        u.cur = 0;
      }
    });
  });
}

/** Starts recording the bytes sent in each frame (countUploads). */
export async function uploadsFrom(page: Page): Promise<void> {
  await page.evaluate(() => {
    const u = (window as unknown as { __uploads: { recording: boolean; frames: number[]; worst: unknown } }).__uploads;
    u.frames = [];
    u.worst = { bytes: 0, calls: {} };
    u.recording = true;
  });
}

/**
 * The bytes sent in each frame since uploadsFrom (frames that sent nothing left out), and what the frame that sent the
 * most sent: its calls, by name and size.
 */
export function uploadsSince(page: Page): Promise<{ frames: number[]; worst: { bytes: number; calls: Record<string, number> } }> {
  return page.evaluate(() => {
    const u = (window as unknown as { __uploads: { frames: number[]; worst: { bytes: number; calls: Record<string, number> } } }).__uploads;
    return { frames: u.frames, worst: u.worst };
  });
}

/** Gives the scissor back to the app: frames drawn from now on are whole pictures. Draws nothing itself. */
export async function rasterOn(page: Page): Promise<void> {
  await page.evaluate(() => (window as unknown as { __rasterOn: () => void }).__rasterOn());
}

/** Why a screenshot of this page now would read pixels cheap raster did not draw, or null. */
async function cheapRefusal(page: Page): Promise<string | null> {
  if (!cheapPages.has(page)) return null;
  const s = await page.evaluate(() => {
    const c = (window as unknown as { __cheapRaster?: { on: boolean; drawsSinceOn: number } }).__cheapRaster;
    return c ? { on: c.on, draws: c.drawsSinceOn } : null;
  }).catch(() => null);
  if (s === null) return null;
  if (s.on) return 'cheap raster is on: call rasterOn(page) before the frames a screenshot reads';
  if (s.draws === 0) return 'no frame has been drawn since rasterOn(page): the canvas still holds a cheap frame';
  return null;
}

/** Makes page.screenshot and locator.screenshot refuse pages whose canvas holds pixels cheap raster did not draw. */
function guardScreenshots(page: Page): void {
  if (screenshotsGuarded) return;
  screenshotsGuarded = true;
  const pageProto = Object.getPrototypeOf(page) as { screenshot: (...a: unknown[]) => Promise<Buffer> };
  const shot = pageProto.screenshot;
  pageProto.screenshot = async function (this: Page, ...a: unknown[]) {
    const why = await cheapRefusal(this);
    if (why) throw new Error(`screenshot refused: ${why}`);
    return shot.apply(this, a);
  };
  // expect(page).toHaveScreenshot goes through the page's own (internal) _expectScreenshot.
  const expectShot = (pageProto as unknown as Record<string, unknown>)._expectScreenshot as ((...a: unknown[]) => Promise<unknown>) | undefined;
  if (typeof expectShot === 'function') {
    (pageProto as unknown as Record<string, unknown>)._expectScreenshot = async function (this: Page, ...a: unknown[]) {
      const why = await cheapRefusal(this);
      if (why) throw new Error(`screenshot refused: ${why}`);
      return expectShot.apply(this, a);
    };
  }
  const locatorProto = Object.getPrototypeOf(page.locator('canvas')) as { screenshot: (...a: unknown[]) => Promise<Buffer>; page(): Page };
  const locShot = locatorProto.screenshot;
  locatorProto.screenshot = async function (this: { page(): Page }, ...a: unknown[]) {
    const why = await cheapRefusal(this.page());
    if (why) throw new Error(`screenshot refused: ${why}`);
    return locShot.apply(this, a);
  };
}

/**
 * Tag of a test whose outcome cannot depend on the page's shape: nothing it checks reads the viewport, and each such
 * test says why next to the tag. The landscape project leaves it out (playwright.config.ts); portrait runs it.
 */
export const ASPECT_FREE = '@aspect-free';

/**
 * Tag of a release-only test: the full run (npm run test:full) runs it, the gate (npm run test:gate) leaves it out. For
 * sweeps that repeat the gate's code paths at more cameras, densities or qualities, and the slowest sign-offs; see the
 * note in playwright.config.ts. A test without the tag is in the gate (in portrait).
 */
export const FULL = '@full';
