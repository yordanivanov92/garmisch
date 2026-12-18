/**
 * A fixed number of slots (texture-array layers) holding terrain tiles. Pure: the loader is passed in. Pinned tiles load
 * first and are never evicted; tiles retained this frame or on the wish list are never evicted (so a wish list larger
 * than the free slots waits instead of thrashing); otherwise the least recently used tile makes room. A load that
 * fails is retried 3 times, then the tile counts as failed (a console.warn says which) and is not asked for again until
 * clear(); the selection keeps drawing its parent level.
 */
import type { TileRef } from './cdlod';

const RETRIES = 3;

/** One number per tile (levels < 16, tx and tz < 1024). */
const keyOf = (r: TileRef): number => (r.level * 1024 + r.tz) * 1024 + r.tx;
const nameOf = (r: TileRef): string => `${r.level}/${r.tx}_${r.tz}`;

interface Entry<T> { ref: TileRef; value: T; slot: number; used: number }

export class TileCache<T> {
  private readonly capacity: number;
  private readonly load: (ref: TileRef) => Promise<T>;
  private readonly concurrency: number;
  private readonly pinned: TileRef[];
  private readonly pinnedKeys: Set<number>;
  private readonly entries = new Map<number, Entry<T>>();
  private readonly loading = new Map<number, number>();   // key -> reserved slot
  private readonly failed = new Set<number>();
  private retained = new Set<number>();
  private wish: TileRef[] = [];
  private wishKeys = new Set<number>();
  private free: number[] = [];
  private clock = 0;
  private generation = 0;
  private closed = false;
  private readonly listeners: ((ref: TileRef, value: T, slot: number) => void)[] = [];
  private idleWaiters: (() => void)[] = [];

  /**
   * seed: tiles already at hand (from a cache this one replaces), resident from the start without loading: the pinned
   * among them first, then the others in the order given, as many as fit.
   */
  constructor(capacity: number, load: (ref: TileRef) => Promise<T>,
    opts: { pinned: TileRef[]; concurrency: number; seed?: { ref: TileRef; value: T }[] }) {
    if (opts.pinned.length > capacity) throw new RangeError(`${opts.pinned.length} pinned tiles exceed capacity ${capacity}`);
    this.capacity = capacity;
    this.load = load;
    this.concurrency = Math.max(1, opts.concurrency);
    this.pinned = opts.pinned.slice();
    this.pinnedKeys = new Set(this.pinned.map(keyOf));
    this.resetSlots();
    const seed = opts.seed ?? [];
    const ordered = seed.filter((t) => this.pinnedKeys.has(keyOf(t.ref))).concat(seed.filter((t) => !this.pinnedKeys.has(keyOf(t.ref))));
    for (const { ref, value } of ordered) {
      const k = keyOf(ref);
      if (this.entries.has(k) || this.free.length === 0) continue;
      this.entries.set(k, { ref, value, slot: this.free.pop()!, used: this.clock });
    }
    this.pump();
  }

  get(ref: TileRef): T | null {
    const e = this.entries.get(keyOf(ref));
    return e ? e.value : null;
  }

  resident(ref: TileRef): boolean {
    return this.entries.has(keyOf(ref));
  }

  /** The resident tiles. */
  residents(): TileRef[] {
    return [...this.entries.values()].map((e) => e.ref);
  }

  /** The tile's texture-array layer, or −1 if it is not resident. */
  slotOf(ref: TileRef): number {
    const e = this.entries.get(keyOf(ref));
    return e ? e.slot : -1;
  }

  /**
   * One frame's call: the tiles in use (not evictable until the next frame) and the wish list, nearest first. The two
   * are set together before anything loads, so evictions always see this frame's tiles in use.
   */
  use(inUse: TileRef[], wanted: TileRef[]): void {
    this.setRetained(inUse);
    this.setWish(wanted);
    this.pump();
  }

  /** Replaces the wish list; loads nearest-first (in the order given), `concurrency` at a time. */
  request(refs: TileRef[]): void {
    this.setWish(refs);
    this.pump();
  }

  /** The tiles in use this frame: not evictable until the next call. Call it before request(), or use use(). */
  retain(refs: TileRef[]): void {
    this.setRetained(refs);
    this.pump();
  }

  /** Nothing is loading (and, after use() or request(), nothing more can start). */
  idle(): boolean {
    return this.loading.size === 0;
  }

  private setWish(refs: TileRef[]): void {
    this.wish = refs.slice();
    this.wishKeys = new Set(this.wish.map(keyOf));
  }

  private setRetained(refs: TileRef[]): void {
    this.clock++;
    this.retained = new Set();
    for (const r of refs) {
      const k = keyOf(r);
      this.retained.add(k);
      const e = this.entries.get(k);
      if (e) e.used = this.clock;
    }
  }

  onLoaded(cb: (ref: TileRef, value: T, slot: number) => void): void {
    this.listeners.push(cb);
  }

  /** pending: loads in flight plus pinned or wished tiles still to load (failed ones excluded). */
  stats(): { resident: number; capacity: number; pending: number; failed: number } {
    const queued = new Set<number>();
    for (const r of this.pinned.concat(this.wish)) {
      const k = keyOf(r);
      if (!this.entries.has(k) && !this.loading.has(k) && !this.failed.has(k)) queued.add(k);
    }
    return { resident: this.entries.size, capacity: this.capacity, pending: this.loading.size + queued.size,
      failed: this.failed.size };
  }

  /** Resolves once nothing is loading and nothing more can start (done, or blocked by capacity). */
  whenIdle(): Promise<void> {
    if (this.loading.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** Forgets every tile, load and failure (results of loads in flight are dropped), then reloads the pinned tiles. */
  clear(): void {
    this.generation++;
    this.entries.clear();
    this.loading.clear();
    this.failed.clear();
    this.retained = new Set();
    this.wish = [];
    this.wishKeys = new Set();
    this.resetSlots();
    this.pump();
  }

  /** Drops every tile and stops for good: loads in flight are ignored and nothing more is asked for. */
  close(): void {
    this.closed = true;
    this.generation++;
    this.entries.clear();
    this.loading.clear();
    this.wish = [];
    this.wishKeys = new Set();
    for (const w of this.idleWaiters.splice(0)) w();
  }

  private resetSlots(): void {
    this.free = Array.from({ length: this.capacity }, (_, i) => this.capacity - 1 - i);   // pop() gives the lowest
  }

  /** The first pinned, then wished, tile that is not resident, loading or failed. */
  private next(): TileRef | null {
    for (const list of [this.pinned, this.wish]) {
      for (const r of list) {
        const k = keyOf(r);
        if (!this.entries.has(k) && !this.loading.has(k) && !this.failed.has(k)) return r;
      }
    }
    return null;
  }

  /** A free slot, evicting the least recently used tile that is not pinned, retained or wished; −1 if there is none. */
  private takeSlot(): number {
    const slot = this.free.pop();
    if (slot !== undefined) return slot;
    let victim: Entry<T> | null = null;
    let victimKey = 0;
    for (const [k, e] of this.entries) {
      if (this.pinnedKeys.has(k) || this.retained.has(k) || this.wishKeys.has(k)) continue;
      if (!victim || e.used < victim.used || (e.used === victim.used && k < victimKey)) {
        victim = e;
        victimKey = k;
      }
    }
    if (!victim) return -1;
    this.entries.delete(victimKey);
    return victim.slot;
  }

  private pump(): void {
    while (!this.closed && this.loading.size < this.concurrency) {
      const ref = this.next();
      if (!ref) break;
      const slot = this.takeSlot();
      if (slot < 0) break;
      this.loading.set(keyOf(ref), slot);
      this.attempt(ref, slot, 0);
    }
    if (this.loading.size === 0 && this.idleWaiters.length > 0) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const w of waiters) w();
    }
  }

  private attempt(ref: TileRef, slot: number, retries: number): void {
    const generation = this.generation;
    let p: Promise<T>;
    try {
      p = Promise.resolve(this.load(ref));
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then((value) => {
      if (generation !== this.generation) return;
      this.loading.delete(keyOf(ref));
      this.clock++;
      this.entries.set(keyOf(ref), { ref, value, slot, used: this.clock });
      for (const cb of this.listeners) cb(ref, value, slot);
      this.pump();
    }, (err: unknown) => {
      if (generation !== this.generation) return;
      if (retries < RETRIES) {
        this.attempt(ref, slot, retries + 1);
        return;
      }
      this.loading.delete(keyOf(ref));
      this.free.push(slot);
      this.free.sort((a, b) => b - a);
      this.failed.add(keyOf(ref));
      console.warn(`Terrain tile ${nameOf(ref)} failed to load after ${RETRIES} retries: ${String(err)}`);
      this.pump();
    });
  }
}
