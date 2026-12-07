/**
 * One loader of terrain tiles for everyone who reads them (the terrain renderer, the lifts' drawn ground round their
 * stations): a tile already on its way is not asked for again, and one already loaded is handed out again while
 * anyone still holds it (the terrain's tile cache keeps its tiles; a weak reference here finds them). A tile nobody
 * holds any more is fetched afresh.
 */
import { fetchTerrainTile } from './load';

export type TileLoader = (level: number, tx: number, tz: number) => Promise<Uint16Array>;

export interface SharedTiles {
  load: TileLoader;
  /** Tiles fetched, and tiles handed out without a fetch (on their way, or still held). */
  readonly stats: { fetched: number; shared: number };
}

export function sharedTiles(fetch: TileLoader = (l, x, z) => fetchTerrainTile(l, x, z)): SharedTiles {
  const pending = new Map<string, Promise<Uint16Array>>();
  const held = new Map<string, WeakRef<Uint16Array>>();
  const stats = { fetched: 0, shared: 0 };
  const load: TileLoader = (level, tx, tz) => {
    const key = `${level}/${tx}_${tz}`;
    const on = pending.get(key);
    if (on) {
      stats.shared++;
      return on;
    }
    const kept = held.get(key)?.deref();
    if (kept) {
      stats.shared++;
      return Promise.resolve(kept);
    }
    stats.fetched++;
    const p = fetch(level, tx, tz).then((t) => {
      held.set(key, new WeakRef(t));
      return t;
    }).finally(() => pending.delete(key));
    pending.set(key, p);
    return p;
  };
  return { load, stats };
}
