import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page, type Route } from '@playwright/test';
import { ROOT } from '../fixtures/makeFixtures';
import { HOUR, radarBody, rainCell, stationBody } from '../unit/live/answers';
import { makeResortHtml, type GroupSpec } from '../unit/live/makeResortHtml';
import { ASPECT_FREE, cheapRaster, consoleErrors, open, setHidden } from './helpers';

// Every test here has a page of its own: they run in parallel across the workers (playwright.config.ts). Two pairs
// that open the same page share it (the second test of each a step of the first). No test reads a pixel: every page
// draws with cheap raster (helpers.ts).
test.describe.configure({ mode: 'parallel' });

// The live client in the app (src/live/start.ts). No request leaves the machine: fixture mode answers from
// tests/fixtures/live inside the page; on mode is served by the routes below.

const SOURCES = ['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base'] as const;
const LIVE_HOSTS = new Set(['api.brightsky.dev', 'opendata.dwd.de', 'zugspitze.de', 'www.zugspitze.de', 'view.eumetsat.int']);
const CLOUD_BASE_CSV = readFileSync(resolve(ROOT, 'tests/fixtures/live/cloudbase-20261205T0140.csv'));
const LIFTS: GroupSpec[] = [
  {
    area: 'garmisch-classic', group: 'lifts', rows: [
      { name: 'Kreuzeckbahn', type: 'Kabinenbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
      { name: 'Hausbergbahn', type: 'Kabinenbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
    ],
  },
  { area: 'garmisch-classic', group: 'slopes', rows: [{ name: 'Kandahar (1)', type: 'Piste', state: 'open', time: '08:30 – 16:00 Uhr' }] },
];
const PARKING: GroupSpec[] = [
  { area: 'garmisch-classic', group: 'parking', rows: [{ name: 'Parkplatz Kreuzeck', state: 'closed' }, { name: 'Parkplatz Hausberg', state: 'open' }] },
];

/** Every request of the page (its workers included) that leaves its own origin. */
function outsideRequests(page: Page, origin: string): string[] {
  const outside: string[] = [];
  page.context().on('request', (r) => { if (new URL(r.url()).origin !== origin) outside.push(r.url()); });
  return outside;
}

/**
 * The live sources as of the real present: Bright Sky's radar (a rain cell, analysed 5 minutes ago) and weather (made-up
 * rows round the present), DWD's cloud-base file through the /dwd proxy path, and the resort's pages built by
 * makeResortHtml. Every answer carries the server's Date. Returns the requests each source got.
 */
async function serveSources(page: Page): Promise<Record<string, number>> {
  const seen: Record<string, number> = {};
  const count = (k: string) => { seen[k] = (seen[k] ?? 0) + 1; };
  const headers = (type: string) => ({ 'access-control-allow-origin': '*', 'content-type': type, date: new Date().toUTCString() });
  await page.route((url) => url.hostname === 'api.brightsky.dev', async (route: Route) => {
    const u = new URL(route.request().url());
    const now = Date.now();
    if (u.pathname === '/radar') {
      count('radar');
      const analysis = Math.floor((now - 5 * 60_000) / 300_000) * 300_000;
      const frames = Array.from({ length: 37 }, () => rainCell(17, 20, 30));
      return route.fulfill({ status: 200, headers: headers('application/json'), body: JSON.stringify(radarBody(frames, analysis)) });
    }
    const which = u.searchParams.get('dwd_station_id') === '05792' ? 'summit' : 'valley';
    count(`weather-${which}`);
    return route.fulfill({ status: 200, headers: headers('application/json'), body: JSON.stringify(stationBody(now - HOUR, which)) });
  });
  await page.route('**/dwd/**', async (route) => {
    count('cloud-base');
    return route.fulfill({ status: 200, headers: headers('text/csv; charset=iso-8859-1'), body: CLOUD_BASE_CSV });
  });
  await page.route((url) => url.hostname === 'zugspitze.de' || url.hostname === 'www.zugspitze.de', async (route) => {
    const parking = new URL(route.request().url()).pathname.startsWith('/parken');
    count(parking ? 'parking' : 'facilities');
    return route.fulfill({ status: 200, headers: headers('text/html; charset=utf-8'), body: makeResortHtml(parking ? PARKING : LIFTS) });
  });
  // anything else the live client might ask for must not leave the machine
  await page.route((url) => url.hostname === 'view.eumetsat.int', (route) => route.abort());
  return seen;
}

/** What the three hooks hold, in brief. */
function hooks(page: Page) {
  return page.evaluate(() => {
    const o = window.__garmisch.overlays;
    const w = o.weather.get();
    const b = o.busyness.get();
    return {
      weather: w && { cells: w.cells.length, clouds: w.cells.filter((c) => c.cloudCover !== null).length },
      busyness: b && { pistes: Object.keys(b.pistes).length, lifts: Object.keys(b.lifts).length },
      carParks: o.carParks.get(),
    };
  });
}

/** The page's requests for the live runtime's chunks (start.ts and what only it needs). */
function liveChunkRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (r) => {
    const m = /\/assets\/(start|names|fixture)-[\w-]+\.js$/.exec(new URL(r.url()).pathname);
    if (m) seen.push(m[1]);
  });
  return seen;
}

// Aspect-free (ASPECT_FREE: the landscape project leaves them out) are all but "filling the hooks every second draws no
// frame": the live client (src/live: client, worker, sources, sampler) takes no viewport input; only the layers that draw
// it (skyLayer, precipLayer, figureView) read the view, and nothing they read flows back into the client, the hooks or
// the requests. These tests check chunk fetches against the first frame, the hooks' contents, requests and their
// freshness, the snapshot's clock while hidden, and the worker's warning. Whether a frame is drawn at rest depends on
// what is in view (a carrier on screen draws), so that one runs in both projects.
// The chunk test's second page is the fixture test's page (still, live=fixture): the fixture test runs on it, its
// requests watched from before that page's load, as on a page of its own.
test('the live runtime is a chunk of its own: never fetched with live=off, fetched after the first frame otherwise; fixture mode fills the three hooks without any request leaving the page', { tag: ASPECT_FREE }, async ({ page, baseURL }) => {
  await cheapRaster(page);
  const off = liveChunkRequests(page);
  await open(page, { still: '1', live: 'off' });
  await page.waitForTimeout(1500);
  expect(off).toEqual([]);
  expect(await page.evaluate(() => window.__garmisch.live().snapshot())).toBeNull();
  const fixture = liveChunkRequests(page);
  const outside = outsideRequests(page, new URL(baseURL!).origin);
  await open(page, { still: '1', live: 'fixture' });
  await page.waitForFunction(() => window.__garmisch.live().snapshot() !== null);
  expect([...new Set(fixture)].sort()).toEqual(['fixture', 'names', 'start']);
  expect(consoleErrors(page)).toEqual([]);
  await test.step('fixture mode fills the three hooks without any request leaving the page', () => fixtureHooks(page, outside));
});

/** Fixture mode fills the three hooks without any request leaving the page (requests watched since its load). */
async function fixtureHooks(page: Page, outside: string[]): Promise<void> {
  await page.waitForFunction(() => {
    const o = window.__garmisch.overlays;
    return o.weather.get() !== null && o.busyness.get() !== null && o.carParks.get() !== null;
  });
  const h = await hooks(page);
  expect(h.weather!.cells).toBeGreaterThan(0);
  expect(h.weather!.clouds).toBeGreaterThan(0);
  expect(h.busyness!.lifts).toBeGreaterThan(0);
  expect(Object.keys(h.carParks!).length).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__garmisch.live().snapshot()!.nowMs)).toBe(Date.UTC(2026, 11, 5, 10, 0));
  await page.waitForTimeout(2000);
  expect(outside).toEqual([]);
  expect(consoleErrors(page)).toEqual([]);
}

// The hidden test opens the same page (still, live=on, the sources routed) and runs on it once the sources are fresh:
// what it checks is the snapshot's clock from the moment it is hidden.
test('on mode with routed hosts: all sources fresh within one minute of app time; hidden, the live client stands still; shown again, it ticks and asks at once', { tag: ASPECT_FREE }, async ({ page, baseURL }) => {
  await cheapRaster(page);
  const outside = outsideRequests(page, new URL(baseURL!).origin);
  const seen = await serveSources(page);
  await open(page, { still: '1', live: 'on' });
  const started = await page.evaluate(() => Date.now());
  await page.waitForFunction((ids) => {
    const s = window.__garmisch.live().snapshot();
    return s !== null && ids.every((id) => s.ages[id].state === 'fresh');
  }, SOURCES, { timeout: 60_000 });
  expect(await page.evaluate(() => Date.now()) - started).toBeLessThan(60_000);
  expect(Object.keys(seen).sort()).toEqual([...SOURCES].sort());
  const snap = await page.evaluate(() => window.__garmisch.live().snapshot()!);
  expect(snap.notices).toEqual([]);
  expect(snap.radar).not.toBeNull();
  // every request of the live client was answered by a route: none reached the hosts
  expect(outside.filter((u) => !LIVE_HOSTS.has(new URL(u).hostname))).toEqual([]);
  expect(consoleErrors(page)).toEqual([]);
  await test.step('hidden, the live client stands still; shown again, it ticks and asks at once', () => hiddenStandsStill(page));
});

/** Hidden, the live client stands still; shown again, it ticks and asks at once. */
async function hiddenStandsStill(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__garmisch.live().snapshot() !== null);
  await setHidden(page, true);
  const held = await page.evaluate(() => window.__garmisch.live().snapshot()!.nowMs);
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => window.__garmisch.live().snapshot()!.nowMs)).toBe(held);
  await setHidden(page, false);
  // a tick at once on showing, then once a second
  expect(await page.evaluate(() => window.__garmisch.live().snapshot()!.nowMs)).toBeGreaterThan(held);
  const shown = await page.evaluate(() => window.__garmisch.live().snapshot()!.nowMs);
  await page.waitForFunction((t) => window.__garmisch.live().snapshot()!.nowMs > t, shown);
  expect(consoleErrors(page)).toEqual([]);
}

// The page's clock is in the test's hands (Playwright's clock: Date, timers, animation frames), so the minute is known:
// the settings' clock (src/ui/settings.ts, every 10 s) redraws the map once when a new minute begins (the sun moves on).
// Within a minute nothing may draw, however often the hooks are filled. (A window of real time could cross a minute,
// about one run in twenty: that was the one extra frame seen.)
test('filling the hooks every second draws no frame within a minute; a new minute draws one (the sun)', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-05T10:00:00Z') });
  await page.clock.resume();
  // The render count only: no pixel is read.
  await cheapRaster(page);
  await open(page, { still: 'open', live: 'fixture' });
  await page.waitForFunction(() => window.__garmisch.overlays.weather.get() !== null);
  await page.evaluate(() => window.__garmisch.settle());
  // the live motion held still (as after two minutes untouched): the fixture's clouds drift while the map is in use, and
  // what is measured here is what the hooks alone draw
  await page.evaluate(() => window.__garmisch.holdStill());
  // held at 15 s into the next minute: the settings' clock has seen the minute by then; its frame is drawn
  const now = await page.evaluate(() => Date.now());
  const minute = Math.ceil(now / 60_000) * 60_000;
  await page.clock.pauseAt(minute + 15_000);
  await page.clock.runFor(5_000);
  // 35 s more within that minute: the hooks filled 35 times, no frame
  const before = await page.evaluate(() => window.__garmisch.stats().renders);
  await page.clock.runFor(35_000);
  expect(await page.evaluate(() => window.__garmisch.stats().renders)).toBe(before);
  // across the next minute (and the 10 s check after it): the sun's frame
  await page.clock.runFor(20_000);
  expect(await page.evaluate(() => window.__garmisch.stats().renders)).toBeGreaterThan(before);
  expect(consoleErrors(page)).toEqual([]);
});

test('a live worker that cannot be made leaves the map without live data, not broken', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  await page.addInitScript(() => {
    (window as unknown as { Worker: unknown }).Worker = class { constructor() { throw new Error('no workers here'); } };
  });
  const warnings: string[] = [];
  page.on('console', (m) => { if (m.type() === 'warning') warnings.push(m.text()); });
  await open(page, { still: '1', live: 'on' });
  await page.waitForTimeout(1500);
  await expect(page.locator('#error')).toBeHidden();
  expect(warnings.filter((w) => w.startsWith('live:'))).toEqual([
    'live: the live worker cannot be started (no workers here); no live data',
  ]);
  expect(await page.evaluate(() => window.__garmisch.live().snapshot())).toBeNull();
  expect(await hooks(page)).toEqual({ weather: null, busyness: null, carParks: null });
});
