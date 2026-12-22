import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { MapFeatures, MapMeta } from '../../../src/data/formats';
import { lateLive } from '../../../src/live/late';
import type { LiveWorkerPort, PageLike } from '../../../src/live/start';
import { memoryLiveStore } from '../../../src/live/store';
import { createOverlays } from '../../../src/overlays/overlays';
import { MIN } from './answers';

// The live client as the app holds it (late.ts): nothing of the live runtime is loaded before start(), which main.ts
// calls after the first frame; with 'off' it is never loaded.

const T = Date.UTC(2026, 11, 5, 9, 1);
const META: MapMeta = {
  format: 'garmisch-map-2', W: 2048, H: 2560, mPerPx: 10, originE: 656240, originN: 5259800, utmZone: 32,
  minElev: 638.9, maxElev: 2960.9, source: 'test',
};

function context() {
  return { overlays: createOverlays(META), meta: META, heightAt: () => 1200 };
}

function fakePage(): PageLike & { listeners: number } {
  const ls = new Set<() => void>();
  return {
    hidden: false,
    get listeners() { return ls.size; },
    addEventListener: (_t: 'visibilitychange', l: () => void) => { ls.add(l); },
    removeEventListener: (_t: 'visibilitychange', l: () => void) => { ls.delete(l); },
  };
}

function fakeWorker() {
  let terminated = false;
  const port: LiveWorkerPort = {
    postMessage: () => {}, addEventListener: () => {}, removeEventListener: () => {},
    terminate: () => { terminated = true; },
  };
  return { port, terminated: () => terminated };
}

const NO_FEATURES = { lifts: [], pistes: [], carParks: [] } as unknown as MapFeatures;

beforeEach(() => { vi.useFakeTimers({ now: T }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.doUnmock('../../../src/live/start'); vi.resetModules(); });

describe('the live client before its runtime is loaded', () => {
  test('off: start() loads nothing, makes no worker and asks for no features; the client has nothing', async () => {
    const make = vi.fn(() => fakeWorker().port);
    const features = vi.fn(async () => NO_FEATURES);
    const page = fakePage();
    const live = lateLive('off', context(), { worker: make, page, features, store: memoryLiveStore() });
    await expect(live.start()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(make).not.toHaveBeenCalled();
    expect(features).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(page.listeners).toBe(0);
    expect(live.snapshot()).toBeNull();
    expect(live.busyness()).toBeNull();
    expect(live.matches()).toEqual({ lifts: new Map(), pistes: new Map(), carParks: new Map(), unmatched: [] });
    const out = new Float32Array(4).fill(1);
    expect(live.sampler().precipFrame(null as never, T, out)).toBe(false);
    expect([...out]).toEqual([0, 0, 0, 0]);
    expect(live.sampler().cloudsAt(null as never, T).available).toBe(false);
    expect(live.time()).toBe(Date.now());
    live.setTime(T + 3 * MIN);
    expect(live.time()).toBe(T + 3 * MIN);
    live.dispose();
  });

  test('on: nothing is made before start(); start() loads the runtime, which takes the time already set', async () => {
    const w = fakeWorker();
    const make = vi.fn(() => w.port);
    const features = vi.fn(async () => NO_FEATURES);
    const page = fakePage();
    const live = lateLive('on', context(), { worker: make, page, features, store: memoryLiveStore() });
    const ticks = vi.fn();
    live.onTick(ticks);
    live.setTime(T - 30 * MIN);
    await vi.advanceTimersByTimeAsync(MIN);
    expect([make.mock.calls.length, features.mock.calls.length, page.listeners]).toEqual([0, 0, 0]);
    await live.start();
    expect(live.start()).toBe(live.start()); // once
    expect([make.mock.calls.length, features.mock.calls.length, page.listeners]).toEqual([1, 1, 1]);
    expect(live.time()).toBe(T - 30 * MIN);
    await vi.advanceTimersByTimeAsync(2000);
    expect(ticks).toHaveBeenCalled();
    live.dispose();
    expect(w.terminated()).toBe(true);
    expect(page.listeners).toBe(0);
  });

  test('a runtime that cannot be loaded: no live data, one console.warn, start does not fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.resetModules();
    vi.doMock('../../../src/live/start', () => { throw new Error('the chunk is not there'); });
    const { lateLive: late } = await import('../../../src/live/late');
    const make = vi.fn(() => fakeWorker().port);
    const ctx = context();
    const live = late('on', ctx, { worker: make, page: fakePage(), store: memoryLiveStore() });
    const ticks = vi.fn();
    live.onTick(ticks);
    expect(live.failed!()).toBe(false);
    await expect(live.start()).resolves.toBeUndefined();
    // whoever shows the live data is told, and can say so
    expect(live.failed!()).toBe(true);
    expect(ticks).toHaveBeenCalledTimes(1);
    expect(make).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/^live: the live data cannot be loaded \(.+\); no live data$/);
    expect(live.snapshot()).toBeNull();
    expect([ctx.overlays.weather.get(), ctx.overlays.busyness.get(), ctx.overlays.carParks.get()]).toEqual([null, null, null]);
    live.dispose();
  });
});
