/**
 * Terrain tiles (src/data/formats.ts): TILE_SAMPLES² u16 decimetres. Sample (c, r), c, r ∈ [−1, 257], lies at
 * x = −mapW/2 + tx*tileSize(level) + c*levelSpacing(level), z likewise; outside the map it takes the nearest edge sample.
 */
import { TILE_SAMPLES, levelSpacing, tileSize } from '../../../src/data/formats';
import type { Grid } from './fusion';

/** Index along one axis of the level grid for tile samples −1 .. TILE_SAMPLES − 2, clamped onto the map. */
function axisIndex(tileStart: number, s: number, half: number, g0: number, n: number, axis: string): Int32Array {
  const idx = new Int32Array(TILE_SAMPLES);
  for (let k = 0; k < TILE_SAMPLES; k++) {
    const p = Math.min(half, Math.max(-half, tileStart + (k - 1) * s));
    const f = (p - g0) / s;
    const i = Math.round(f);
    if (Math.abs(f - i) > 1e-6 || i < 0 || i >= n) {
      throw new Error(`cutTile: ${axis} = ${p} is not a sample of the grid (${axis}0 = ${g0}, step ${s}, ${n} samples)`);
    }
    idx[k] = i;
  }
  return idx;
}

/**
 * Cuts tile (tx, tz) of terrain level tLevel from `level`, a grid at levelSpacing(tLevel) holding every sample the tile
 * needs on the map. mapW, mapH: the map's width and height in metres (centred on world (0, 0)).
 * Heights become decimetres rounded half up; a NaN or a height outside 0 .. 6553.5 m throws.
 */
export function cutTile(level: Grid, tLevel: number, tx: number, tz: number, mapW: number, mapH: number): Uint16Array {
  const s = levelSpacing(tLevel);
  if (level.step !== s) throw new Error(`cutTile: grid step ${level.step} is not the level ${tLevel} spacing ${s}`);
  const ts = tileSize(tLevel);
  const cols = axisIndex(-mapW / 2 + tx * ts, s, mapW / 2, level.x0, level.w, 'x');
  const rows = axisIndex(-mapH / 2 + tz * ts, s, mapH / 2, level.z0, level.h, 'z');
  const out = new Uint16Array(TILE_SAMPLES * TILE_SAMPLES);
  for (let r = 0; r < TILE_SAMPLES; r++) {
    const base = rows[r] * level.w;
    for (let c = 0; c < TILE_SAMPLES; c++) {
      const v = level.data[base + cols[c]];
      const dm = Math.floor(v * 10 + 0.5);
      if (!(dm >= 0 && dm <= 0xffff)) {
        throw new Error(`cutTile: level ${tLevel} tile ${tx}_${tz} sample (${c - 1}, ${r - 1}) height ${v} does not fit u16 decimetres`);
      }
      out[r * TILE_SAMPLES + c] = dm;
    }
  }
  return out;
}
