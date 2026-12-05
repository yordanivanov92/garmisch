/**
 * The forest's tiles: the heightfield the forest is placed on is cut into square tiles of TILE_CELLS x TILE_CELLS
 * samples, and each tile's trees are placed, grounded and drawn together.
 */
import { Heightfield } from '../geo/heightfield';

export const TILE_CELLS = 256;

/** A tile owns samples [i0, i0 + TILE_CELLS) x [j0, j0 + TILE_CELLS). */
export interface Tile {
  /** Tile column (east) and row (south) in the tile grid. */
  ix: number; iz: number;
  /** First sample column and row the tile owns. */
  i0: number; j0: number;
  /** World centre of the tile's block of pixels. */
  cx: number; cz: number;
  /** Lowest and highest sample height in metres, the shared far edge included. */
  minY: number; maxY: number;
}

/**
 * World x of sample column i (pixel centre). Column W lies past the last sample: tiles on the
 * east edge reach it with a clamped index, and it is placed on the map's east edge instead.
 */
export function sampleX(hf: Heightfield, i: number): number {
  const half = hf.proj.sizeX / 2;
  return i >= hf.meta.W ? half : (i + 0.5) * hf.meta.mPerPx - half;
}

/** World z of sample row j; row H is placed on the map's south edge, as for sampleX. */
export function sampleZ(hf: Heightfield, j: number): number {
  const half = hf.proj.sizeZ / 2;
  return j >= hf.meta.H ? half : (j + 0.5) * hf.meta.mPerPx - half;
}

/** Cuts the heightfield into tiles, row by row from the north-west corner. */
export function makeTiles(hf: Heightfield): Tile[] {
  const { W, H, mPerPx } = hf.meta;
  if (W % TILE_CELLS !== 0 || H % TILE_CELLS !== 0) {
    throw new Error(`Heightfield ${W}x${H} is not a whole number of ${TILE_CELLS}-sample tiles`);
  }
  const tiles: Tile[] = [];
  for (let iz = 0; iz < H / TILE_CELLS; iz++) {
    for (let ix = 0; ix < W / TILE_CELLS; ix++) {
      const i0 = ix * TILE_CELLS;
      const j0 = iz * TILE_CELLS;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let j = j0; j <= j0 + TILE_CELLS; j++) {
        for (let i = i0; i <= i0 + TILE_CELLS; i++) {
          const h = hf.cell(i, j);
          if (h < minY) minY = h;
          if (h > maxY) maxY = h;
        }
      }
      const cx = (i0 + TILE_CELLS / 2) * mPerPx - hf.proj.sizeX / 2;
      const cz = (j0 + TILE_CELLS / 2) * mPerPx - hf.proj.sizeZ / 2;
      tiles.push({ ix, iz, i0, j0, cx, cz, minY, maxY });
    }
  }
  return tiles;
}

/**
 * A copy of the heightfield at half the resolution: each sample is the mean of a 2 x 2 block, so it
 * covers the same map with W / 2 x H / 2 samples twice as far apart. The forest is placed on this
 * copy (20 tiles of 5 km for the real map), which keeps its tile work coarse.
 */
export function halfResolution(hf: Heightfield): Heightfield {
  const { W, H, mPerPx } = hf.meta;
  if (W % 2 !== 0 || H % 2 !== 0) throw new Error(`Heightfield ${W}x${H} cannot be halved`);
  const w = W / 2;
  const h = H / 2;
  const data = new Uint16Array(w * h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const metres = hf.cell(2 * i, 2 * j) + hf.cell(2 * i + 1, 2 * j) + hf.cell(2 * i, 2 * j + 1) + hf.cell(2 * i + 1, 2 * j + 1);
      data[j * w + i] = Math.round(metres * 2.5); // the mean in decimetres: metres / 4 * 10
    }
  }
  return new Heightfield({ ...hf.meta, W: w, H: h, mPerPx: 2 * mPerPx }, data);
}
