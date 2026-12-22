import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { MapMeta } from '../../../src/data/formats';
import { createLive, type LiveWorkerPort, type PageLike } from '../../../src/live/start';
import { memoryLiveStore } from '../../../src/live/store';
import type { LiveRequest } from '../../../src/live/worker';
import { createOverlays } from '../../../src/overlays/overlays';
import { MIN, NAMES } from './answers';

// The live client as the app starts it (start.ts): the worker, the page's visibility and the map's names around
// createLiveClient. Fake timers and a fake worker: nothing leaves the test.

const T = Date.UTC(2026, 11, 5, 9, 1);
/** The real map's frame (the live core's world frame is the same: UTM 32N moved to this origin). */
const META: MapMeta = {
  format: 'garmisch-map-2', W: 2048, H: 2560, mPerPx: 10, originE: 656240, originN: 5259800, utmZone: 32,
  minElev: 638.9, maxElev: 2960.9, source: 'test',
};

function context() {
  const overlays = createOverlays(META);
  return { overlays, meta: META, heightAt: () => 1200 };
}

/** A page whose visibility the test sets; `listeners` counts what is registered. */
function fakePage(): PageLike & { set(hidden: boolean): void; listeners: number } {
  const ls = new Set<() => void>();
  const page = {
    hidden: false,
    get listeners() { return ls.size; },
    addEventListener: (_t: 'visibilitychange', l: () => void) => { ls.add(l); },
    removeEventListener: (_t: 'visibilitychange', l: () => void) => { ls.delete(l); },
    set(hidden: boolean) {
      page.hidden = hidden;
      for (const l of [...ls]) l();
    },
  };
  return page;
}

/** A worker that keeps every request and never answers. */
function fakeWorker() {
  const requests: LiveRequest[] = [];
  let terminated = false;
  const port: LiveWorkerPort = {
    postMessage: (m: unknown) => { if ((m as LiveRequest).type === 'request') requests.push(m as LiveRequest); },
    addEventListener: () => {},
    removeEventListener: () => {},
    terminate: () => { terminated = true; },
  };
  return { port, requests, terminated: () => terminated };
}

beforeEach(() => { vi.useFakeTimers({ now: T }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('starting the live client', () => {
  test('off: no worker, no timer, no listener, nothing asked', async () => {
    const page = fakePage();
    const make = vi.fn(() => fakeWorker().port);
    const live = createLive('off', context(), { worker: make, page, names: async () => NAMES, store: memoryLiveStore() });
    await live.start();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(make).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(page.listeners).toBe(0);
    expect(live.snapshot()).toBeNull();
    live.dispose();
  });

  test('a worker that cannot be made: no live data, one console.warn, start does not fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = fakePage();
    const ctx = context();
    const live = createLive('on', ctx, {
      worker: () => { throw new Error('workers are not allowed here'); }, page, names: async () => NAMES, store: memoryLiveStore(),
    });
    await expect(live.start()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      'live: the live worker cannot be started (workers are not allowed here); no live data',
    ]);
    expect(live.failed!()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(page.listeners).toBe(0);
    expect(live.snapshot()).toBeNull();
    expect([ctx.overlays.weather.get(), ctx.overlays.busyness.get(), ctx.overlays.carParks.get()]).toEqual([null, null, null]);
    live.dispose();
  });

  test('the page\'s visibilitychange reaches the client: hidden, nothing is asked and no timer runs; shown, it asks at once', async () => {
    const page = fakePage();
    const w = fakeWorker();
    const live = createLive('on', context(), { worker: () => w.port, page, names: async () => NAMES, store: memoryLiveStore(), native: null });
    await live.start();
    expect(w.requests.map((r) => r.id)).toEqual(['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base']);
    expect(page.listeners).toBe(1);

    page.set(true);
    expect(vi.getTimerCount()).toBe(0);
    const from = w.requests.length;
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(w.requests.length).toBe(from);

    // back in view after 30 min: every request counted as lost long ago, so all are asked again at once
    page.set(false);
    expect(w.requests.slice(from).map((r) => r.id)).toEqual(['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base']);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    live.dispose();
    expect(page.listeners).toBe(0);
    expect(w.terminated()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('without the map\'s names: live data without matching, one console.info', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const w = fakeWorker();
    const live = createLive('on', context(), {
      worker: () => w.port, page: fakePage(), names: () => Promise.reject(new Error('data/features.json: HTTP 404')),
      store: memoryLiveStore(), native: null,
    });
    await live.start();
    expect(info.mock.calls.map((c) => String(c[0]))).toEqual([
      'live: the map\'s features are not loaded (data/features.json: HTTP 404); lifts, pistes and car parks are not matched',
    ]);
    expect(w.requests.length).toBe(6);
    expect(live.matches().unmatched).toEqual([]);
    live.dispose();
  });

  test('fixture: the three hooks are filled from the recorded answers, at the fixed clock, with no worker', async () => {
    const ctx = context();
    const make = vi.fn(() => fakeWorker().port);
    const live = createLive('fixture', ctx, { worker: make, page: fakePage(), names: async () => NAMES });
    await live.start();
    // every answer applied (the radar's frames are inflated off the timers)
    await vi.waitFor(() => {
      expect(Object.values(live.snapshot()?.ages ?? {}).filter((a) => a.state !== 'never')).toHaveLength(6);
    }, { timeout: 20_000, interval: 20 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(make).not.toHaveBeenCalled();
    const snap = live.snapshot()!;
    expect(snap.nowMs).toBe(Date.UTC(2026, 11, 5, 10, 0));
    // the recordings are hours old at the fixed clock, and shown as such
    expect(Object.fromEntries(Object.entries(snap.ages).map(([id, a]) => [id, a.state]))).toEqual({
      radar: 'gone', 'weather-valley': 'stale', 'weather-summit': 'stale', 'cloud-base': 'fresh', satellite: 'never',
      facilities: 'fresh', parking: 'fresh',
    });
    const weather = ctx.overlays.weather.get()!;
    expect(weather.validAt.getTime()).toBe(Date.UTC(2026, 11, 5, 10, 0));
    expect(weather.cells.length).toBeGreaterThan(0);
    expect(weather.cells.some((c) => c.cloudCover !== null)).toBe(true);
    expect(ctx.overlays.busyness.get()).not.toBeNull();
    expect(ctx.overlays.carParks.get()).toEqual({ 'carpark:kreuzeck': expect.any(String), 'carpark:hausberg': expect.any(String) });
    // the clock stands still: nothing is asked again
    const ages = snap.ages;
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(live.snapshot()!.ages).toEqual(ages);
    live.dispose();
  }, 30_000); // longer than the wait above (20 s), so a slow machine fails on the wait, not on the test's limit
});
