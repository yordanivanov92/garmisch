import { existsSync, readFileSync } from 'node:fs';
import { levelSpacing, tileSize, TILE_SAMPLES, type MapMeta } from '../../src/data/formats';

// The terrain as the app draws it close up, read from the baked tiles in public/data/terrain: the finest level's tile
// where there is one (level 3, else 2, else 1), each grid cell split along its north-west to south-east diagonal
// (terrainRenderer.ts, cdlod.ts nodeHeightAt). The lifts are fitted to the logic grid (10 m cells); this is what the
// eye sees under them.

const DIR = new URL('../../public/data/terrain/', import.meta.url);

/** The drawn terrain's height at (x, z), m; `fallback` where no tile covers it. Null where the tiles are not there. */
export function drawnTerrain(meta: Pick<MapMeta, 'W' | 'H' | 'mPerPx'>, fallback: (x: number, z: number) => number): ((x: number, z: number) => number) | null {
  if (!existsSync(new URL('3/', DIR)) && !existsSync(new URL('2/', DIR))) return null;
  const cache = new Map<string, Uint16Array | null>();
  const tile = (level: number, tx: number, tz: number): Uint16Array | null => {
    const key = `${level}/${tx}_${tz}`;
    if (cache.has(key)) return cache.get(key)!;
    const url = new URL(`${key}.bin`, DIR);
    let t: Uint16Array | null = null;
    if (existsSync(url)) {
      const b = readFileSync(url);
      t = new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    }
    cache.set(key, t);
    return t;
  };
  const x0 = -(meta.W * meta.mPerPx) / 2;
  const z0 = -(meta.H * meta.mPerPx) / 2;
  return (x, z) => {
    for (const level of [3, 2, 1]) {
      const ts = tileSize(level);
      const s = levelSpacing(level);
      const tx = Math.floor((x - x0) / ts);
      const tz = Math.floor((z - z0) / ts);
      const t = tile(level, tx, tz);
      if (!t) continue;
      const fc = (x - x0 - tx * ts) / s;
      const fr = (z - z0 - tz * ts) / s;
      const c = Math.min(TILE_SAMPLES - 4, Math.floor(fc));
      const r = Math.min(TILE_SAMPLES - 4, Math.floor(fr));
      const u = fc - c;
      const v = fr - r;
      // Samples with a one-sample apron each side, in decimetres.
      const h = (cc: number, rr: number) => t[(rr + 1) * TILE_SAMPLES + cc + 1] / 10;
      const a = h(c, r);
      const b = h(c + 1, r);
      const d = h(c + 1, r + 1);
      const e = h(c, r + 1);
      // North-west a, north-east b, south-east d, south-west e; split from a to d.
      return u >= v ? a + (b - a) * u + (d - b) * v : a + (d - e) * u + (e - a) * v;
    }
    return fallback(x, z);
  };
}
