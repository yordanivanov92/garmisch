import { describe, expect, test, vi } from 'vitest';
import { sharedTiles } from '../../src/data/sharedTiles';
import { loadStationPatches, patchGround, PATCH_TILE_RETRIES, PATCH_TILES_IN_FLIGHT } from '../../src/lifts/drawnGround';
import { TILE_SAMPLES, type TerrainIndex } from '../../src/data/formats';

// One loader of terrain tiles for the terrain and the lifts (data/sharedTiles.ts), and the lifts' patches loading
// their tiles a few at a time (drawnGround.ts loadStationPatches).

describe('the shared tile loader', () => {
  test('a tile on its way, or still held, is not fetched again', async () => {
    const fetched: string[] = [];
    const tiles = sharedTiles(async (l, x, z) => {
      fetched.push(`${l}/${x}_${z}`);
      return new Uint16Array(4);
    });
    const [a, b] = await Promise.all([tiles.load(3, 1, 2), tiles.load(3, 1, 2)]);
    expect(a).toBe(b);
    const c = await tiles.load(3, 1, 2);
    expect(c).toBe(a);
    await tiles.load(2, 1, 2);
    expect(fetched).toEqual(['3/1_2', '2/1_2']);
    expect(tiles.stats).toEqual({ fetched: 2, shared: 2 });
  });

  test('a failed fetch is tried afresh next time', async () => {
    let n = 0;
    const tiles = sharedTiles(async () => {
      if (n++ === 0) throw new Error('offline');
      return new Uint16Array(4);
    });
    await expect(tiles.load(3, 0, 0)).rejects.toThrow('offline');
    await expect(tiles.load(3, 0, 0)).resolves.toBeInstanceOf(Uint16Array);
  });
});

describe('the patches\' tiles', () => {
  test('are loaded PATCH_TILES_IN_FLIGHT at a time at most', async () => {
    const meta = { W: 256, H: 256, mPerPx: 10 };
    // Level-3 tiles (640 m) over the whole 2.56 km map: 4 × 4.
    const index = { tiles: [] as [number, number, number, number, number, 0 | 1][] } as unknown as TerrainIndex;
    for (let tz = 0; tz < 4; tz++) for (let tx = 0; tx < 4; tx++) index.tiles.push([3, tx, tz, 0, 0, 0]);
    // A station in each tile.
    const points = [];
    for (let tz = 0; tz < 4; tz++) for (let tx = 0; tx < 4; tx++) points.push({ x: -1280 + 320 + tx * 640, z: -1280 + 320 + tz * 640 });
    let now = 0;
    let most = 0;
    const report = { tiles: 0, maxInFlight: 0, firstAt: NaN };
    const patches = await loadStationPatches(meta, index, points, async () => {
      now++;
      most = Math.max(most, now);
      await new Promise((r) => setTimeout(r, 1));
      now--;
      return new Uint16Array(TILE_SAMPLES * TILE_SAMPLES).fill(10000);
    }, report);
    expect(patches).toHaveLength(16);
    expect(report.tiles).toBe(16);
    expect(most).toBe(PATCH_TILES_IN_FLIGHT);
    expect(report.maxInFlight).toBe(PATCH_TILES_IN_FLIGHT);
  });
});

describe('a patch tile that fails', () => {
  const meta = { W: 256, H: 256, mPerPx: 10 };
  // Two level-3 tiles side by side, a station in each.
  const index = { tiles: [[3, 0, 0, 0, 0, 0], [3, 1, 0, 0, 0, 0]] } as unknown as TerrainIndex;
  const points = [{ x: -1280 + 320, z: -1280 + 320 }, { x: -1280 + 640 + 320, z: -1280 + 320 }];
  const tile = () => new Uint16Array(TILE_SAMPLES * TILE_SAMPLES).fill(10000);

  test('is asked for again: a tile that fails a few times still comes in, and every station gets its drawn ground', async () => {
    const asked: string[] = [];
    let failures = 0;
    const patches = await loadStationPatches(meta, index, points, async (l, x, z) => {
      asked.push(`${l}/${x}_${z}`);
      if (x === 1 && failures < PATCH_TILE_RETRIES) {
        failures++;
        throw new Error('offline');
      }
      return tile();
    });
    expect(asked.filter((k) => k === '3/1_0')).toHaveLength(PATCH_TILE_RETRIES + 1);
    const ground = patchGround(patches);
    for (const p of points) expect(ground(p.x, p.z)).toBeCloseTo(1000, 6);
  });

  test('for good: only the station over it loses its drawn ground, with a warning; the other keeps it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const asked: string[] = [];
      const patches = await loadStationPatches(meta, index, points, async (l, x, z) => {
        asked.push(`${l}/${x}_${z}`);
        if (x === 1) throw new Error('offline');
        return tile();
      });
      expect(asked.filter((k) => k === '3/1_0')).toHaveLength(PATCH_TILE_RETRIES + 1);
      const ground = patchGround(patches);
      expect(ground(points[0].x, points[0].z)).toBeCloseTo(1000, 6);
      expect(ground(points[1].x, points[1].z)).toBeNaN();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('3/1_0');
    } finally {
      warn.mockRestore();
    }
  });
});
