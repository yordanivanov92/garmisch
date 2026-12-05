/**
 * The finest baked terrain: bilinear in level 3 inside a detail area, level 2 elsewhere, read from the terrain tiles
 * in public/data, or GARMISCH_DATA_DIR (npm run bake:pyramid). Every baked point takes its height from here, so objects
 * sit on the surface the app draws at full detail. Tiles are read on first use.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TILE_CELLS, TILE_SAMPLES, levelSpacing, tileKey, type TerrainIndex } from '../../../src/data/formats';
import { DATA_DIR } from './dataDir';
import { LOGIC } from './world';

const DATA = DATA_DIR;
const HALF_W = (LOGIC.W * LOGIC.mPerPx) / 2;
const HALF_H = (LOGIC.H * LOGIC.mPerPx) / 2;

export class FinestTerrain {
  private readonly tiles = new Map<string, Uint16Array>();
  private readonly areas: [number, number, number, number][];
  private readonly grid: Map<number, { cols: number; rows: number }>;

  private constructor(private readonly dir: string, index: TerrainIndex) {
    this.areas = index.detailAreas.map((a) => a.l2);
    this.grid = new Map(index.grid.map((g) => [g.level, { cols: g.cols, rows: g.rows }]));
  }

  /** Reads terrain/index.json in dataDir (default public/data, or GARMISCH_DATA_DIR); tiles are read when first needed. */
  static load(dataDir: string = DATA): FinestTerrain {
    const index = JSON.parse(readFileSync(join(dataDir, 'terrain/index.json'), 'utf8')) as TerrainIndex;
    return new FinestTerrain(dataDir, index);
  }

  /** 3 inside a detail area (a point on a shared tile edge belongs to the tile east / south of it), else 2.
   *  Points off the map are moved onto its edge first. */
  levelAt(x: number, z: number): 2 | 3 {
    const g = this.grid.get(2)!;
    const s = levelSpacing(2) * TILE_CELLS;
    const tx = Math.min(g.cols - 1, Math.floor((clamp(x, HALF_W) + HALF_W) / s));
    const tz = Math.min(g.rows - 1, Math.floor((clamp(z, HALF_H) + HALF_H) / s));
    for (const [tx0, tz0, tx1, tz1] of this.areas) if (tx >= tx0 && tx <= tx1 && tz >= tz0 && tz <= tz1) return 3;
    return 2;
  }

  /** Height in metres: bilinear between the samples of the finest level at (x, z); off the map, the edge's height. */
  heightAt(x: number, z: number): number {
    const level = this.levelAt(x, z);
    const s = levelSpacing(level);
    const g = this.grid.get(level)!;
    const u = (clamp(x, HALF_W) + HALF_W) / s;
    const v = (clamp(z, HALF_H) + HALF_H) / s;
    const i = Math.min(Math.floor(u), g.cols * TILE_CELLS - 1);
    const j = Math.min(Math.floor(v), g.rows * TILE_CELLS - 1);
    const fu = u - i;
    const fv = v - j;
    const tx = Math.floor(i / TILE_CELLS);
    const tz = Math.floor(j / TILE_CELLS);
    const t = this.tile(level, tx, tz);
    const k = (j - tz * TILE_CELLS + 1) * TILE_SAMPLES + (i - tx * TILE_CELLS + 1);
    const top = t[k] + fu * (t[k + 1] - t[k]);
    const bottom = t[k + TILE_SAMPLES] + fu * (t[k + TILE_SAMPLES + 1] - t[k + TILE_SAMPLES]);
    return (top + fv * (bottom - top)) / 10;
  }

  private tile(level: number, tx: number, tz: number): Uint16Array {
    const key = `${level}/${tileKey(tx, tz)}`;
    let t = this.tiles.get(key);
    if (!t) {
      const buf = readFileSync(join(this.dir, 'terrain', `${key}.bin`));
      t = new Uint16Array(TILE_SAMPLES * TILE_SAMPLES);
      for (let i = 0; i < t.length; i++) t[i] = buf.readUInt16LE(2 * i);
      this.tiles.set(key, t);
    }
    return t;
  }
}

function clamp(v: number, half: number): number {
  return Math.min(half, Math.max(-half, v));
}
