/**
 * The terrain as the app draws it close up, round the lifts' stations: the finest baked tile there (level 3, else 2,
 * else 1), each grid cell split along its north-west to south-east diagonal, as the terrain renderer draws it. The lifts
 * are fitted to the logic grid (10 m cells), which on a sharp ridge stands metres under the drawn rock; near a station,
 * where carriers come down to the ground and a station model stands on it, the fit and the choice of model read this
 * instead (profile.ts carrierDeficit, stations.ts stationDrawn).
 *
 * A patch is a square of the drawn terrain round a station, STATION_PATCH_M either way, on the finest level's grid
 * there; it is small (a few kB) and goes to the lifts' worker with the lifts.
 */
import { levelSpacing, TILE_SAMPLES, tileKey, tileSize, type MapMeta, type TerrainIndex } from '../data/formats';

/** How far round a station's point the drawn terrain is read, m (its model, its boarding and the carriers' approach). */
export const STATION_PATCH_M = 40;

/** A square of the drawn terrain: its north-west node (x0, z0), its spacing s, n × n heights (m), row-major from there. */
export interface GroundPatch { x0: number; z0: number; s: number; n: number; data: Float32Array }

type Size = Pick<MapMeta, 'W' | 'H' | 'mPerPx'>;
const LEVELS = [3, 2, 1] as const;

/** The finest baked tile's level at (x, z) among those `has` (keys `level/tx_tz`), or -1. */
function levelAt(meta: Size, has: (key: string) => boolean, x: number, z: number): number {
  for (const level of LEVELS) if (has(keyAt(meta, level, x, z))) return level;
  return -1;
}

function keyAt(meta: Size, level: number, x: number, z: number): string {
  const ts = tileSize(level);
  return `${level}/${tileKey(Math.floor((x + (meta.W * meta.mPerPx) / 2) / ts), Math.floor((z + (meta.H * meta.mPerPx) / 2) / ts))}`;
}

/**
 * The drawn terrain at (x, z) from baked tiles (by key `level/tx_tz`: TILE_SAMPLES² decimetres, apron included): the
 * finest one there. NaN where none is.
 */
export function tileGround(meta: Size, tiles: ReadonlyMap<string, Uint16Array>): (x: number, z: number) => number {
  const x0 = -(meta.W * meta.mPerPx) / 2;
  const z0 = -(meta.H * meta.mPerPx) / 2;
  return (x, z) => {
    for (const level of LEVELS) {
      const ts = tileSize(level);
      const s = levelSpacing(level);
      const tx = Math.floor((x - x0) / ts);
      const tz = Math.floor((z - z0) / ts);
      const t = tiles.get(`${level}/${tileKey(tx, tz)}`);
      if (!t) continue;
      const fc = (x - x0 - tx * ts) / s;
      const fr = (z - z0 - tz * ts) / s;
      const c = Math.min(TILE_SAMPLES - 4, Math.floor(fc));
      const r = Math.min(TILE_SAMPLES - 4, Math.floor(fr));
      const h = (cc: number, rr: number) => t[(rr + 1) * TILE_SAMPLES + cc + 1] / 10;
      return split(h(c, r), h(c + 1, r), h(c + 1, r + 1), h(c, r + 1), fc - c, fr - r);
    }
    return NaN;
  };
}

/** A cell's height at (u, v) in it: north-west a, north-east b, south-east d, south-west e, split from a to d. */
function split(a: number, b: number, d: number, e: number, u: number, v: number): number {
  return u >= v ? a + (b - a) * u + (d - b) * v : a + (d - e) * u + (e - a) * v;
}

/**
 * The patches round the stations (points) from the drawn terrain `at` (tileGround): each on the grid of the finest
 * level at its point (`has`: which tiles there are). None for a point with no tile.
 */
export function stationPatches(meta: Size, has: (key: string) => boolean, points: readonly { x: number; z: number }[],
  at: (x: number, z: number) => number): GroundPatch[] {
  const out: GroundPatch[] = [];
  const x0 = -(meta.W * meta.mPerPx) / 2;
  const z0 = -(meta.H * meta.mPerPx) / 2;
  for (const p of points) {
    const level = levelAt(meta, has, p.x, p.z);
    if (level < 0) continue;
    const s = levelSpacing(level);
    const px = x0 + Math.floor((p.x - STATION_PATCH_M - x0) / s) * s;
    const pz = z0 + Math.floor((p.z - STATION_PATCH_M - z0) / s) * s;
    const n = Math.ceil((2 * STATION_PATCH_M) / s) + 2;
    const data = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) data[j * n + i] = at(px + i * s, pz + j * s);
    out.push({ x0: px, z0: pz, s, n, data });
  }
  return out;
}

/** The drawn terrain at (x, z) from the patches (the first holding it); NaN outside them all. */
export function patchGround(patches: readonly GroundPatch[]): (x: number, z: number) => number {
  return (x, z) => {
    for (const p of patches) {
      const fc = (x - p.x0) / p.s;
      const fr = (z - p.z0) / p.s;
      if (fc < 0 || fr < 0 || fc > p.n - 1 || fr > p.n - 1) continue;
      const c = Math.min(p.n - 2, Math.floor(fc));
      const r = Math.min(p.n - 2, Math.floor(fr));
      const h = (cc: number, rr: number) => p.data[rr * p.n + cc];
      const y = split(h(c, r), h(c + 1, r), h(c + 1, r + 1), h(c, r + 1), fc - c, fr - r);
      if (Number.isFinite(y)) return y;
    }
    return NaN;
  };
}

/** How many of the patches' tiles are on their way at once, at most. */
export const PATCH_TILES_IN_FLIGHT = 2;

/** What loading the patches' tiles did: tiles asked for, the most on their way at once, when the first was asked (ms). */
export interface PatchLoad { tiles: number; maxInFlight: number; firstAt: number }

/**
 * A tile whose load fails is asked for again this many times (as the terrain's own tiles are: tileCache.ts), after
 * PATCH_RETRY_MS times the attempt's number, so a passing failure (a busy file reader) has time to pass.
 */
export const PATCH_TILE_RETRIES = 3;
export const PATCH_RETRY_MS = 200;

/**
 * Loads the baked tiles the patches round these points need (the finest level at each node, from the terrain's index),
 * PATCH_TILES_IN_FLIGHT at a time, and makes the patches. load: the app's tile loader (data/sharedTiles.ts: a tile the
 * terrain has loaded or is loading is not fetched again); report: filled in as it goes. A tile that fails is retried
 * PATCH_TILE_RETRIES times; one that still fails is left out with a console.warn, and only the patches over it lose
 * their drawn ground there (NaN: the lifts fall back to the logic grid at those stations alone).
 */
export async function loadStationPatches(meta: Size, index: TerrainIndex, points: readonly { x: number; z: number }[],
  load: (level: number, tx: number, tz: number) => Promise<Uint16Array>,
  report: PatchLoad = { tiles: 0, maxInFlight: 0, firstAt: NaN }): Promise<GroundPatch[]> {
  const all = new Set(index.tiles.map(([level, tx, tz]) => `${level}/${tileKey(tx, tz)}`));
  const has = (key: string) => all.has(key);
  const want = new Set<string>();
  for (const p of points) {
    const level = levelAt(meta, has, p.x, p.z);
    if (level < 0) continue;
    const s = levelSpacing(level);
    for (let dz = -STATION_PATCH_M - s; dz <= STATION_PATCH_M + 2 * s; dz += s) {
      for (let dx = -STATION_PATCH_M - s; dx <= STATION_PATCH_M + 2 * s; dx += s) {
        const l = levelAt(meta, has, p.x + dx, p.z + dz);
        if (l >= 0) want.add(keyAt(meta, l, p.x + dx, p.z + dz));
      }
    }
  }
  const tiles = new Map<string, Uint16Array>();
  const queue = [...want];
  let inFlight = 0;
  const worker = async () => {
    for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
      const [level, rest] = key.split('/');
      const [tx, tz] = rest.split('_').map(Number);
      if (report.tiles === 0) report.firstAt = performance.now();
      report.tiles++;
      inFlight++;
      report.maxInFlight = Math.max(report.maxInFlight, inFlight);
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            tiles.set(key, await load(Number(level), tx, tz));
            break;
          } catch (e) {
            if (attempt < PATCH_TILE_RETRIES) {
              await new Promise((r) => setTimeout(r, PATCH_RETRY_MS * (attempt + 1)));
              continue;
            }
            console.warn(`Lift stations: terrain tile ${key} not loaded (${(e as Error).message}); the stations over it are fitted without the terrain as drawn`);
            break;
          }
        }
      } finally {
        inFlight--;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PATCH_TILES_IN_FLIGHT, queue.length) }, worker));
  return stationPatches(meta, has, points, tileGround(meta, tiles));
}
