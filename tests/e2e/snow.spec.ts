import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve, sep } from 'node:path';
import { expect, test, type Page, type Route } from '@playwright/test';
import { build } from 'vite';
import type { SnowStartMeta } from '../../src/data/load';
import type { BrightSkyRow } from '../../src/snow/weather';
import { ROOT } from '../fixtures/makeFixtures';
import { FIXTURE_DIR } from '../fixtures/serve';
import { ASPECT_FREE, cheapRaster, consoleErrors, open } from './helpers';

// Every test here has a page of its own: they run in parallel across the workers (playwright.config.ts). No test reads
// a pixel: the pages draw with cheap raster (helpers.ts).
test.describe.configure({ mode: 'parallel' });

// The snow worker on the fixture map's baked snow start (the map itself is the app's own). No request leaves the
// machine: the start comes from the fixture map, the weather and DWD's files from tests/fixtures/snow/start.

const SOURCES = resolve(ROOT, 'tests/fixtures/snow/start');
const SNOW_DIR = resolve(FIXTURE_DIR, 'snow');
const HOUR = 3_600_000;
const meta = (): SnowStartMeta => JSON.parse(readFileSync(resolve(SNOW_DIR, 'start.json'), 'utf8')) as SnowStartMeta;

/**
 * data/snow/** from the fixture map. With `encoded`, a .gz member reaches the app as through Vite's dev and preview
 * servers, which send it with Content-Type application/json and Content-Encoding gzip, so the browser decodes it before
 * the app sees it. Chromium does not decode a body given to route.fulfill, so the route gives the decoded bytes, with
 * the server's headers.
 */
async function serveSnowStart(page: Page, opts: { encoded?: boolean } = {}): Promise<void> {
  await page.route('**/data/snow/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const file = resolve(SNOW_DIR, decodeURIComponent(pathname.slice(pathname.indexOf('/data/snow/') + '/data/snow/'.length)));
    const body = file.startsWith(SNOW_DIR + sep) ? readFileSync(file, { flag: 'r' }) : null;
    if (!body) return route.fulfill({ status: 404, body: 'not found' });
    if (opts.encoded && file.endsWith('.gz')) {
      const headers = { 'content-type': 'application/json', 'content-encoding': 'gzip' };
      return route.fulfill({ status: 200, body: gunzipSync(body), headers });
    }
    return route.fulfill({ status: 200, body });
  });
}

/**
 * Bright Sky as of the real present: the fixture's 13 days of weather (from 24 November 2026) repeated day by day,
 * observed before the present hour, forecast from it for 7 days; DWD's files through the /dwd proxy path. Every answer
 * carries the server's Date. Returns the requests each host got.
 */
async function serveWeather(page: Page): Promise<{ weather: string[]; dwd: string[] }> {
  const seen = { weather: [] as string[], dwd: [] as string[] };
  const rows: Record<string, BrightSkyRow[]> = {};
  for (const dwd of ['01550', '05792']) {
    rows[dwd] = (JSON.parse(readFileSync(resolve(SOURCES, `weather-${dwd}.json`), 'utf8')) as { rows: BrightSkyRow[] }).rows.slice(0, 13 * 24);
  }
  const first = Date.parse(rows['01550'][0].timestamp);
  await page.route((url) => url.hostname === 'api.brightsky.dev', async (route: Route) => {
    const u = new URL(route.request().url());
    seen.weather.push(u.href);
    const station = rows[u.searchParams.get('dwd_station_id')!];
    const present = Math.floor(Date.now() / HOUR) * HOUR;
    const from = Math.ceil(Date.parse(u.searchParams.get('date')!) / HOUR) * HOUR;
    const to = Math.min(Date.parse(u.searchParams.get('last_date')!), present + 7 * 24 * HOUR);
    const weather = [];
    for (let h = from; h <= to; h += HOUR) {
      const k = ((((h - first) / HOUR) % station.length) + station.length) % station.length;
      weather.push({ ...station[k], timestamp: new Date(h).toISOString(), source_id: h >= present ? 2 : 1 });
    }
    const body = JSON.stringify({ weather, sources: [{ id: 1, observation_type: 'historical' }, { id: 2, observation_type: 'forecast' }] });
    return route.fulfill({ status: 200, contentType: 'application/json', body,
      headers: { 'access-control-allow-origin': '*', date: new Date().toUTCString() } });
  });
  await page.route('**/dwd/**', async (route) => {
    const u = new URL(route.request().url());
    seen.dwd.push(u.href);
    const file = resolve(SOURCES, u.pathname.split('/').pop()!);
    return route.fulfill({ status: 200, body: readFileSync(file), headers: { date: new Date().toUTCString() } });
  });
  return seen;
}

/** Keeps every view phase the snow worker posts in window.snowPhases (from before the app starts). */
async function recordPhases(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { snowPhases: string[]; Worker: typeof Worker };
    w.snowPhases = [];
    const Base = w.Worker;
    w.Worker = class extends Base {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.addEventListener('message', (e: MessageEvent) => {
          const d = e.data as { type?: string; view?: { phase: string } };
          if (d?.type === 'view' || d?.type === 'frames') w.snowPhases.push(d.view!.phase);
        });
      }
    };
  });
}

// Every test here is aspect-free (ASPECT_FREE: the landscape project leaves them out): src/snow (client, worker, engine,
// persist) takes no camera, canvas or viewport input, and what these tests check is the snow client's phases, its frames
// (their grid is the bake's), depthAt, requests, IndexedDB, console messages and timers. The one about the first frame
// checks that ready resolves while the snow start is held: ready resolves on the first complete frame at any viewport.

/** The phases the worker posted, a phase repeated in a row counted once (a start posts two frame sets). */
const phases = async (page: Page) => (await page.evaluate(() => (window as unknown as { snowPhases: string[] }).snowPhases))
  .filter((p, k, all) => k === 0 || all[k - 1] !== p);
const snowView = (page: Page) => page.evaluate(() => window.__garmisch.snow().view());
const frameInfo = (page: Page) => page.evaluate(() => window.__garmisch.snow().frames().map((f) => ({ at: f.at, w: f.w, h: f.h, bytes: f.rgba.length })));

test('baked mode shows frames without any request leaving the page', { tag: ASPECT_FREE }, async ({ page, baseURL }) => {
  await cheapRaster(page);
  const outside: string[] = [];
  page.context().on('request', (r) => { if (new URL(r.url()).origin !== new URL(baseURL!).origin) outside.push(r.url()); });
  await serveSnowStart(page);
  const seen = await serveWeather(page);
  await open(page, { still: '1', snow: 'baked' });
  await page.waitForFunction(() => window.__garmisch.snow().view()?.phase === 'baked');
  const m = meta();
  const view = (await snowView(page))!;
  expect(view.computedUntil).toBe(m.computedUntil);
  expect(view.provisional).toEqual(m.provisional);
  const frames = await frameInfo(page);
  expect(frames.length).toBeGreaterThanOrEqual(1);
  for (const f of frames) expect([f.w, f.h, f.bytes]).toEqual([m.w, m.h, m.w * m.h * 4]);
  expect(view.frames).toEqual(frames.map((f) => ({ at: f.at })));
  // the worker answers depths: the centre of the snow grid lies inside it
  const depth = await page.evaluate(() => window.__garmisch.snow().depthAt(0, 0));
  expect(depth).not.toBeNull();
  expect(depth!.naturalCm).toBeGreaterThanOrEqual(0);
  await page.waitForTimeout(1000);
  expect(seen).toEqual({ weather: [], dwd: [] });
  expect(outside).toEqual([]);
  expect(consoleErrors(page)).toEqual([]);
});

test('a start whose .gz member is served with Content-Encoding: gzip loads, and the snow runs', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  const messages: string[] = [];
  page.on('console', (m) => { if (m.text().includes('snow')) messages.push(`${m.type()}: ${m.text()}`); });
  await recordPhases(page);
  await serveSnowStart(page, { encoded: true });
  await serveWeather(page);
  await open(page, { still: '1', snow: 'live' });
  await page.waitForFunction(() => window.__garmisch.snow().view()?.phase === 'current', null, { timeout: 120_000 });
  expect(await phases(page)).toEqual(['baked', 'updating', 'current']);
  expect((await frameInfo(page)).length).toBeGreaterThanOrEqual(2);
  expect(messages).toEqual([]);
  expect(consoleErrors(page)).toEqual([]);
});

test('live mode: one round reaches phase current and survives a reload from IndexedDB', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  await recordPhases(page);
  await serveSnowStart(page);
  const seen = await serveWeather(page);
  await open(page, { still: '1', snow: 'live' });
  await page.waitForFunction(() => window.__garmisch.snow().view()?.phase === 'current', null, { timeout: 120_000 });
  const first = (await snowView(page))!;
  expect(first.clockDiffers).toBe(false);
  expect(first.computedUntil).toBeGreaterThanOrEqual(meta().computedUntil);
  expect(first.observedUntil).toBeGreaterThanOrEqual(Date.now() - 3 * HOUR);
  expect(first.lastSuccessMs).not.toBeNull();
  const frames = await frameInfo(page);
  expect(frames.length).toBeGreaterThanOrEqual(2);
  expect(frames.length).toBeLessThanOrEqual(29);
  expect(first.frames).toEqual(frames.map((f) => ({ at: f.at })));
  expect(seen.weather).toHaveLength(2);
  expect(seen.dwd.length).toBeGreaterThanOrEqual(3);
  expect(await phases(page)).toEqual(['baked', 'updating', 'current']);

  // reloaded with the weather unreachable: the saved state comes back, not the baked one, and its frames show
  await page.unroute((url) => url.hostname === 'api.brightsky.dev');
  await page.route((url) => url.hostname === 'api.brightsky.dev', (route) => route.abort());
  await page.reload();
  await page.evaluate(() => window.__garmisch.ready);
  await page.waitForFunction(() => window.__garmisch.snow().view()?.phase === 'offline', null, { timeout: 120_000 });
  const again = (await snowView(page))!;
  expect(await phases(page)).toEqual(['restored', 'updating', 'offline']);
  expect(again.computedUntil).toBe(first.computedUntil);
  expect((await frameInfo(page)).length).toBeGreaterThanOrEqual(1);
  expect(consoleErrors(page)).toEqual([]);
});

test('idbStore: a torn write is not visible; snapshots that left keep are deleted', { tag: ASPECT_FREE }, async ({ page }) => {
  // the store and its contract (tests/unit/snow/storeContract.ts), bundled for the page
  const out = await build({
    configFile: false, logLevel: 'silent',
    build: { write: false, minify: false, lib: { entry: resolve(ROOT, 'tests/e2e/storeEntry.ts'), name: 'snowStoreCheck', formats: ['iife'] } },
  });
  const code = (Array.isArray(out) ? out[0] : out as { output: { code?: string }[] }).output[0].code!;
  // A blank page of the app's origin: the contract runs on Chromium's IndexedDB there, as on the map's page (the map
  // itself plays no part).
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/idb-contract.html', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>idbStore</title>' }));
  await page.goto('/idb-contract.html');
  await page.addScriptTag({ content: code });
  const results = await page.evaluate(async () => {
    type Check = { name: string; run(): Promise<void> };
    const { idbStore, storeContract } = (window as unknown as { snowStoreCheck: {
      idbStore: (name: string) => object; storeContract: (make: () => object) => Check[] } }).snowStoreCheck;
    // failNextWrite: the next write's put into 'meta' (the last request of a state write, the only one of a rows
    // write) throws inside the transaction, which then aborts with its earlier requests
    let failNext = false;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      if (failNext && this.name === 'meta') {
        failNext = false;
        throw new DOMException('put failed (as asked)', 'QuotaExceededError');
      }
      return put.apply(this, args);
    };
    let n = 0;
    const make = () => Object.assign(idbStore(`snow-contract-${n++}`), { failNextWrite: () => { failNext = true; } });
    const out: [string, string][] = [];
    for (const c of storeContract(make)) {
      try {
        await c.run();
        out.push([c.name, 'ok']);
      } catch (e) {
        out.push([c.name, (e as Error).message]);
      }
    }
    return out;
  });
  expect(results.length).toBe(4);
  for (const [name, result] of results) expect(`${name}: ${result}`).toBe(`${name}: ok`);
  expect(errors).toEqual([]);
});

test('without a baked snow start the snow is off: one console.info, no error, nothing retried', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  const messages: { type: string; text: string }[] = [];
  page.on('console', (m) => { if (m.text().includes('snow')) messages.push({ type: m.type(), text: m.text() }); });
  const snowRequests: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/data/snow/')) snowRequests.push(r.url()); });
  // No start, whatever public/data holds: the snow files answered as the dev and preview servers answer a file they do
  // not have, with their HTML fallback page, which the app reads as 404 (a bare 404 status Chromium logs as an error).
  const fallback = '<!doctype html><title>app</title>';
  await page.route('**/data/snow/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: fallback }));
  await open(page, { still: '1', snow: 'live' });
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => [window.__garmisch.snow().view(), window.__garmisch.snow().frames().length])).toEqual([null, 0]);
  expect(messages).toHaveLength(1);
  expect(messages[0].type).toBe('info');
  expect(messages[0].text).toContain('HTTP 404');
  // the three files of the start, once each
  expect(snowRequests).toHaveLength(3);
  expect(consoleErrors(page)).toEqual([]);
});

test('a baked snow start of another version is off with one console.warn naming why', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  const messages: { type: string; text: string }[] = [];
  page.on('console', (m) => { if (m.text().includes('snow')) messages.push({ type: m.type(), text: m.text() }); });
  await serveSnowStart(page);
  await page.route('**/data/snow/start.json', (route) => route.fulfill({ status: 200, body: JSON.stringify({ ...meta(), version: 2 }) }));
  await open(page, { still: '1', snow: 'live' });
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => [window.__garmisch.snow().view(), window.__garmisch.snow().frames().length])).toEqual([null, 0]);
  expect(messages).toEqual([{ type: 'warning', text: expect.stringContaining('version is 2, expected 1') }]);
  expect(consoleErrors(page)).toEqual([]);
});

test('the map does not wait for the snow: its first frame is drawn while the baked snow start is still loading', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await serveSnowStart(page);
  await page.route('**/data/snow/start.json', async (route) => { await held; await route.fallback(); });
  // (Not through open(): its settle() waits for the snow, as pictures do.)
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto('/?still=1&snow=baked&live=off&labels=off');
  await page.waitForFunction(() => window.__garmisch !== undefined);
  await page.evaluate(() => window.__garmisch.ready);
  expect(await page.evaluate(() => [window.__garmisch.snow().view(), window.__garmisch.snow().frames().length])).toEqual([null, 0]);
  release();
  await page.waitForFunction(() => window.__garmisch.snow().view()?.phase === 'baked');
  expect((await frameInfo(page)).length).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});

test('a snow worker that cannot be made leaves the map without snow, with one console.warn', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  const messages: { type: string; text: string }[] = [];
  page.on('console', (m) => { if (m.text().includes('snow')) messages.push({ type: m.type(), text: m.text() }); });
  await page.addInitScript(() => {
    (window as unknown as { Worker: unknown }).Worker = class {
      constructor() { throw new Error('workers are not allowed here'); }
    };
  });
  await serveSnowStart(page);
  // open() waits for the map's first frame and finds no error on the page
  await open(page, { still: '1', snow: 'live' });
  await expect.poll(() => messages.length).toBe(1);
  expect(messages).toEqual([{ type: 'warning', text: expect.stringContaining('workers are not allowed here') }]);
  expect(await page.evaluate(() => [window.__garmisch.snow().view(), window.__garmisch.snow().frames().length])).toEqual([null, 0]);
  expect(await page.locator('#error').isVisible().catch(() => false)).toBe(false);
  expect(consoleErrors(page)).toEqual([]);
});

test('live mode: a round every 30 min while visible, no timer while hidden, a round on return after 10 min; dispose stops all', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  // The page's timers of 30 min and the rounds asked of the worker are recorded; the page's two clocks, monotonic
  // (performance.now) and wall (Date.now), can be moved by hand. The browser cannot be put to sleep here: that the
  // monotonic clock stands still while an Android phone sleeps, and the wall clock goes on, is what the moved clocks
  // stand for (to be seen on the device: Task 9's checklist). The decision itself: roundDue, tests/unit/snow/client.test.ts.
  await page.addInitScript(() => {
    const w = window as unknown as { snowTimers: Map<number, () => void>; refreshes: number; terminated: number; skew: number;
      wallSkew: number; Worker: typeof Worker };
    w.snowTimers = new Map();
    w.refreshes = 0;
    w.terminated = 0;
    w.skew = 0;
    w.wallSkew = 0;
    const wall = Date.now.bind(Date);
    Date.now = () => wall() + w.wallSkew;
    const set = window.setTimeout.bind(window);
    const clear = window.clearTimeout.bind(window);
    window.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) => {
      const id = set(fn, ms, ...a);
      if (ms === 30 * 60_000) w.snowTimers.set(id, fn);
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id?: number) => { if (id !== undefined) w.snowTimers.delete(id); clear(id); }) as typeof window.clearTimeout;
    const now = performance.now.bind(performance);
    performance.now = () => now() + w.skew;
    const Base = w.Worker;
    // Only the snow's worker counts: the one asked for rounds (the trees' loader is a worker too, ended once it is done).
    w.Worker = class extends Base {
      private snow = false;
      postMessage(msg: unknown, opts?: unknown) {
        if ((msg as { type?: string })?.type === 'refresh') { w.refreshes++; this.snow = true; }
        super.postMessage(msg, opts as Transferable[]);
      }
      terminate() {
        if (this.snow) w.terminated++;
        super.terminate();
      }
    };
  });
  await serveSnowStart(page);
  await serveWeather(page);
  await open(page, { still: '1', snow: 'live' });
  const state = () => page.evaluate(() => {
    const w = window as unknown as { snowTimers: Map<number, () => void>; refreshes: number; terminated: number };
    return { timers: w.snowTimers.size, refreshes: w.refreshes, terminated: w.terminated };
  });
  const hidden = (h: boolean) => page.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    document.dispatchEvent(new Event('visibilitychange'));
  }, h);
  // the snow starts once its baked start is loaded, which the map does not wait for
  await expect.poll(state).toEqual({ timers: 1, refreshes: 1, terminated: 0 });
  // the 30 min timer fires: a round, and the next timer
  await page.evaluate(() => {
    const w = window as unknown as { snowTimers: Map<number, () => void> };
    const [[id, fn]] = [...w.snowTimers];
    w.snowTimers.delete(id);
    fn();
  });
  expect(await state()).toEqual({ timers: 1, refreshes: 2, terminated: 0 });
  // hidden: no timer; back within 10 min: no round, the schedule starts again
  await hidden(true);
  expect(await state()).toEqual({ timers: 0, refreshes: 2, terminated: 0 });
  await hidden(false);
  expect(await state()).toEqual({ timers: 1, refreshes: 2, terminated: 0 });
  const move = (clocks: { monotonic?: number; wall?: number }) => page.evaluate((c) => {
    const w = window as unknown as { skew: number; wallSkew: number };
    w.skew += c.monotonic ?? 0;
    w.wallSkew += c.wall ?? 0;
  }, clocks);
  // hidden for 11 min by both clocks: a round at once on return
  await hidden(true);
  await move({ monotonic: 11 * 60_000, wall: 11 * 60_000 });
  await hidden(false);
  expect(await state()).toEqual({ timers: 1, refreshes: 3, terminated: 0 });
  // asleep for 20 min: the monotonic clock stood still, the wall clock went on: a round on return
  await hidden(true);
  await move({ wall: 20 * 60_000 });
  await hidden(false);
  expect(await state()).toEqual({ timers: 1, refreshes: 4, terminated: 0 });
  // the wall clock set back 5 h, 1 min by the monotonic one: no round; nor once the monotonic clock passes 10 min
  // without one at every return
  await hidden(true);
  await move({ monotonic: 60_000, wall: -5 * 3_600_000 });
  await hidden(false);
  expect(await state()).toEqual({ timers: 1, refreshes: 4, terminated: 0 });
  await hidden(true);
  await move({ monotonic: 10 * 60_000 });
  await hidden(false);
  expect(await state()).toEqual({ timers: 1, refreshes: 5, terminated: 0 });
  await hidden(true);
  await hidden(false);
  expect(await state()).toEqual({ timers: 1, refreshes: 5, terminated: 0 });
  await page.evaluate(() => window.__garmisch.snow().dispose());
  expect(await state()).toEqual({ timers: 0, refreshes: 5, terminated: 1 });
  await hidden(true);
  await hidden(false);
  expect(await state()).toEqual({ timers: 0, refreshes: 5, terminated: 1 });
  expect(consoleErrors(page)).toEqual([]);
});
