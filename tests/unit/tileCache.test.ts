import { afterEach, expect, test, vi } from 'vitest';
import type { TileRef } from '../../src/terrain/cdlod';
import { TileCache } from '../../src/terrain/tileCache';

const ref = (level: number, tx: number, tz = 0): TileRef => ({ level, tx, tz });
const name = (r: TileRef) => `${r.level}/${r.tx}_${r.tz}`;

/** A loader whose loads finish only when the test says so. */
function manualLoader() {
  const waiting: { r: TileRef; resolve: (v: string) => void; reject: (e: Error) => void }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const load = (r: TileRef) => new Promise<string>((resolve, reject) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    waiting.push({ r, resolve: (v) => { inFlight--; resolve(v); }, reject: (e) => { inFlight--; reject(e); } });
  });
  return {
    load, waiting,
    get maxInFlight() { return maxInFlight; },
    /** Finishes the oldest waiting load. */
    finish() { const w = waiting.shift()!; w.resolve(name(w.r)); },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.restoreAllMocks());

test('LRU eviction spares retained and pinned', async () => {
  const cache = new TileCache(4, async (r) => name(r), { pinned: [ref(0, 0)], concurrency: 1 });
  cache.request([ref(3, 1), ref(3, 2), ref(3, 3)]);
  await cache.whenIdle();
  expect(cache.stats()).toMatchObject({ resident: 4, capacity: 4, pending: 0, failed: 0 });
  cache.retain([ref(3, 1)]);
  cache.request([ref(3, 4)]);
  await cache.whenIdle();
  // 3/2 was the least recently used tile that is neither pinned nor retained.
  expect([0, 1, 2, 3, 4].map((tx) => cache.resident(ref(tx === 0 ? 0 : 3, tx)))).toEqual([true, true, false, true, true]);
  expect(cache.get(ref(3, 4))).toBe('3/4_0');
  expect(cache.get(ref(3, 2))).toBeNull();
  expect(cache.slotOf(ref(3, 2))).toBe(-1);

  cache.retain([ref(3, 3)]);
  cache.request([ref(3, 5)]);
  await cache.whenIdle();
  // 3/1 was last used when retained, before 3/4 arrived: it goes now that it is no longer retained.
  expect(cache.resident(ref(3, 1))).toBe(false);
  expect(cache.resident(ref(3, 4))).toBe(true);
  expect(cache.resident(ref(0, 0))).toBe(true);

  // Everything retained or pinned: nothing can be evicted, so nothing more loads.
  cache.retain([ref(3, 3), ref(3, 4), ref(3, 5)]);
  cache.request([ref(3, 6)]);
  await cache.whenIdle();
  expect(cache.resident(ref(3, 6))).toBe(false);
  expect(cache.stats()).toMatchObject({ resident: 4, pending: 1 });
});

test('never more resident than capacity', async () => {
  let seed = 3;
  const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const capacity = 6;
  const cache = new TileCache(capacity, (r) => new Promise<string>((res) => setTimeout(() => res(name(r)), random() * 3)),
    { pinned: [ref(0, 0), ref(0, 1)], concurrency: 3 });
  const loaded: [TileRef, string, number][] = [];
  cache.onLoaded((r, v, slot) => loaded.push([r, v, slot]));
  for (let step = 0; step < 60; step++) {
    const refs = Array.from({ length: 1 + Math.floor(random() * 5) }, () => ref(3, Math.floor(random() * 12)));
    cache.request(refs);
    cache.retain(refs.slice(0, 2).filter((r) => cache.resident(r)));
    await new Promise((r) => setTimeout(r, random() * 2));
    expect(cache.stats().resident).toBeLessThanOrEqual(capacity);
    const slots = [0, 1].map((tx) => cache.slotOf(ref(0, tx)))
      .concat(Array.from({ length: 12 }, (_, tx) => cache.slotOf(ref(3, tx)))).filter((s) => s >= 0);
    expect(new Set(slots).size).toBe(slots.length);
    expect(slots.every((s) => s < capacity)).toBe(true);
  }
  await cache.whenIdle();
  expect(cache.resident(ref(0, 0)) && cache.resident(ref(0, 1))).toBe(true);
  expect(loaded.length).toBeGreaterThan(capacity);
  for (const [r, v, slot] of loaded) { expect(v).toBe(name(r)); expect(slot).toBeLessThan(capacity); }
});

test('failed loads retry 3 times then count as failed', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const calls = new Map<string, number>();
  const cache = new TileCache(4, async (r) => {
    const n = (calls.get(name(r)) ?? 0) + 1;
    calls.set(name(r), n);
    if (r.tx === 1 || (r.tx === 2 && n <= 2)) throw new Error(`no ${name(r)}`);
    return name(r);
  }, { pinned: [], concurrency: 2 });
  cache.request([ref(2, 1), ref(2, 2)]);
  await cache.whenIdle();
  expect(calls.get('2/1_0')).toBe(4);
  expect(calls.get('2/2_0')).toBe(3);
  expect(cache.resident(ref(2, 1))).toBe(false);
  expect(cache.resident(ref(2, 2))).toBe(true);
  expect(cache.stats()).toMatchObject({ resident: 1, failed: 1, pending: 0 });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0][0])).toContain('2/1_0');
  // A failed tile is not asked for again.
  cache.request([ref(2, 1)]);
  await cache.whenIdle();
  expect(calls.get('2/1_0')).toBe(4);
  expect(cache.stats().pending).toBe(0);
});

test('concurrency respected; whenIdle resolves', async () => {
  const loader = manualLoader();
  const cache = new TileCache(8, loader.load, { pinned: [ref(0, 0)], concurrency: 2 });
  const seen: string[] = [];
  cache.onLoaded((r, v, slot) => seen.push(`${name(r)}=${v}@${slot}`));
  cache.request([ref(3, 1), ref(3, 2), ref(3, 3), ref(3, 4), ref(3, 5)]);
  let idle = false;
  const done = cache.whenIdle().then(() => { idle = true; });
  expect(loader.waiting.map((w) => name(w.r))).toEqual(['0/0_0', '3/1_0']);
  expect(cache.stats().pending).toBe(6);
  while (loader.waiting.length > 0) {
    loader.finish();
    await settle();
    expect(loader.waiting.length).toBeLessThanOrEqual(2);
    expect(idle).toBe(loader.waiting.length === 0);
  }
  await done;
  expect(loader.maxInFlight).toBe(2);
  // Pinned first, then the wish list in order; slots are handed out from 0.
  expect(seen).toEqual(['0/0_0=0/0_0@0', '3/1_0=3/1_0@1', '3/2_0=3/2_0@2', '3/3_0=3/3_0@3', '3/4_0=3/4_0@4', '3/5_0=3/5_0@5']);
  expect(cache.stats()).toMatchObject({ resident: 6, pending: 0, failed: 0 });

  // request replaces the wish list: tiles dropped before they start are never loaded.
  cache.request([ref(2, 1), ref(2, 2), ref(2, 3)]);
  cache.request([ref(2, 3)]);
  expect(loader.waiting.map((w) => name(w.r))).toEqual(['2/1_0', '2/2_0']);
  loader.finish();
  loader.finish();
  await settle();
  expect(loader.waiting.map((w) => name(w.r))).toEqual(['2/3_0']);
  loader.finish();
  await cache.whenIdle();
  expect(cache.resident(ref(2, 1)) && cache.resident(ref(2, 2)) && cache.resident(ref(2, 3))).toBe(true);

  cache.clear();
  expect(cache.stats()).toMatchObject({ resident: 0, failed: 0 });
  expect(loader.waiting.map((w) => name(w.r))).toEqual(['0/0_0']);
  loader.finish();
  await cache.whenIdle();
  expect(cache.resident(ref(0, 0))).toBe(true);
  expect(await Promise.race([cache.whenIdle().then(() => 'idle'), settle().then(() => 'late')])).toBe('idle');
});

test('a wish list larger than the free slots waits instead of thrashing', async () => {
  let loads = 0;
  const cache = new TileCache(4, async (r) => { loads++; return name(r); }, { pinned: [ref(0, 0)], concurrency: 2 });
  cache.request([1, 2, 3, 4, 5].map((tx) => ref(3, tx)));
  await cache.whenIdle();
  expect(loads).toBe(4);
  expect([1, 2, 3, 4, 5].map((tx) => cache.resident(ref(3, tx)))).toEqual([true, true, true, false, false]);
  expect(cache.stats()).toMatchObject({ resident: 4, pending: 2 });
  // Once the list moves on, the tiles no longer wished make room, least recently used first.
  cache.request([ref(3, 5)]);
  await cache.whenIdle();
  expect(cache.resident(ref(3, 5)) && !cache.resident(ref(3, 1))).toBe(true);
});

test('use() evicts with this frame\'s tiles in use, not the last frame\'s', async () => {
  const cache = new TileCache(2, async (r) => name(r), { pinned: [], concurrency: 1 });
  cache.use([], [ref(3, 1), ref(3, 2)]);
  await cache.whenIdle();
  expect(cache.idle()).toBe(true);
  cache.use([ref(3, 1)], [ref(3, 1)]);
  // This frame draws 3/2 only: 3/1, in use last frame, is the one to go.
  cache.use([ref(3, 2)], [ref(3, 2), ref(3, 3)]);
  expect(cache.idle()).toBe(false);
  await cache.whenIdle();
  expect(cache.idle()).toBe(true);
  expect([1, 2, 3].map((tx) => cache.resident(ref(3, tx)))).toEqual([false, true, true]);
});

test('a new cache can start with tiles it is given: pinned ones first, the rest up to its capacity, none loaded again', async () => {
  const load = vi.fn(async (r: TileRef) => name(r));
  const seed = [ref(3, 1), ref(0, 0), ref(3, 2), ref(3, 3), ref(3, 4)].map((r) => ({ ref: r, value: `seeded ${name(r)}` }));
  const cache = new TileCache(3, load, { pinned: [ref(0, 0)], concurrency: 2, seed });
  // Resident at once, before any load could finish.
  expect(cache.get(ref(0, 0))).toBe('seeded 0/0_0');
  expect(cache.residents()).toHaveLength(3);
  expect(cache.resident(ref(3, 1))).toBe(true);
  expect(cache.resident(ref(3, 2))).toBe(true);
  expect(cache.resident(ref(3, 3))).toBe(false);
  expect(new Set([ref(0, 0), ref(3, 1), ref(3, 2)].map((r) => cache.slotOf(r)))).toEqual(new Set([0, 1, 2]));
  await cache.whenIdle();
  expect(load).not.toHaveBeenCalled();
});

test('a closed cache loads nothing more and drops what it held', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const load = vi.fn(async (r: TileRef) => { await gate; return name(r); });
  const cache = new TileCache(4, load, { pinned: [ref(0, 0)], concurrency: 1 });
  cache.request([ref(3, 1), ref(3, 2)]);
  expect(load).toHaveBeenCalledTimes(1);
  cache.close();
  release();
  await settle();
  cache.request([ref(3, 3)]);
  await settle();
  expect(load).toHaveBeenCalledTimes(1);
  expect(cache.residents()).toEqual([]);
});
