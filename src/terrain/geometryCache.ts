/**
 * Which built terrain tile geometries to release. A full-detail tile holds about 3.5 MB of arrays
 * and as much again on the graphics chip, so exploring the map up close would otherwise keep
 * building up memory until the phone kills the page.
 *
 * - A geometry drawn this frame is always kept.
 * - One left out of the view is kept for at least KEEP_IDLE_MS, so that panning back and forth
 *   across a tile boundary, or zooming in and out a little, never rebuilds anything.
 * - Past that, the full-detail and next-to-full levels keep at most RESIDENT_CAP geometries each
 *   (those in use count towards it); the ones idle longest go first.
 * - Those two levels are also released after MAX_IDLE_MS out of use, however few. The coarser
 *   levels are small (the whole map at level 2 is about 10 MB) and stay.
 * - A fast flight can leave many tiles behind within KEEP_IDLE_MS; past HARD_CAP the hold is cut
 *   short and the ones idle longest go at once.
 *
 * The policy runs on every frame drawn, and once more after the map comes to rest (TerrainView.trim),
 * as no frames are drawn then.
 */

export const KEEP_IDLE_MS = 5_000;
export const MAX_IDLE_MS = 120_000;
/** Most geometries kept at level of detail 0 and 1; up to 4 full-detail tiles can be in view at once. */
export const RESIDENT_CAP: readonly number[] = [8, 16];
/** Most geometries kept at level of detail 0 and 1 however recently used (those in use excepted). */
export const HARD_CAP: readonly number[] = RESIDENT_CAP.map((c) => 2 * c);

export interface CacheEntry {
  key: number;
  lod: number;
  /** Time it was last drawn, ms. */
  lastUsed: number;
}

/** Keys of the entries to release at time now (ms), given the keys drawn this frame. */
export function toRelease(entries: Iterable<CacheEntry>, now: number, inUse: ReadonlySet<number>): number[] {
  const out: number[] = [];
  const byLod = new Map<number, CacheEntry[]>();
  for (const e of entries) {
    if (e.lod >= RESIDENT_CAP.length) continue;
    const list = byLod.get(e.lod) ?? [];
    list.push(e);
    byLod.set(e.lod, list);
  }
  for (const [lod, list] of byLod) {
    let resident = list.length;
    // Not in use, longest idle first.
    const idle = list.filter((e) => !inUse.has(e.key)).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const e of idle) {
      const held = now - e.lastUsed < KEEP_IDLE_MS;
      if (held ? resident > HARD_CAP[lod] : resident > RESIDENT_CAP[lod] || now - e.lastUsed >= MAX_IDLE_MS) {
        out.push(e.key);
        resident--;
      }
    }
  }
  return out;
}
