/**
 * Where the forest grows, and where each tree stands. Pure: no rendering imports.
 *
 * The density map is a stand-in until real forest outlines arrive: it is derived from the terrain
 * alone. It is the single source of truth for the forest: trees are placed from it, and the
 * terrain tints distant ground from it where trees are not drawn.
 */
import type { Heightfield } from '../geo/heightfield';
import { sampleX, sampleZ, TILE_CELLS, type Tile } from '../terrain/tiles';

/** Mean tree line in metres; the actual line wanders TREELINE_NOISE_M either side of it. */
export const TREELINE_M = 1720;
const TREELINE_NOISE_M = 130;
/** Below the tree line, the forest thins out over this many metres of height. */
const TREELINE_FRINGE_M = 170;
/** No trees on slopes over this many degrees; they start to thin out at TREE_SLOPE_START_DEG. */
const TREE_SLOPE_MAX_DEG = 38;
const TREE_SLOPE_START_DEG = 30;
/** Valley meadows and town: ground below this height and flatter than this slope keeps VALLEY_SHARE of its forest. */
const VALLEY_TOP_M = 900;
const VALLEY_FLAT_DEG = 5;
const VALLEY_SHARE = 0.06;

/** Density cells are about this many metres across: the map is cut into ceil(size / DENSITY_CELL_M) cells per axis. */
const DENSITY_CELL_M = 52;
/**
 * Trees are placed on a jittered grid of this spacing in metres: at most one tree per grid cell,
 * kept with the probability the density map gives there.
 */
export const TREE_SPACING_M = 17;
export const TREE_MIN_HEIGHT_M = 14;
export const TREE_MAX_HEIGHT_M = 26;

/** Forest density over the map, one byte per cell (0 bare, 255 full forest), row-major from the north-west corner. */
export interface DensityMap { width: number; height: number; data: Uint8Array }

export interface TreeInstance { x: number; y: number; z: number; height: number; yaw: number }

const smoothstep = (a: number, b: number, v: number) => {
  const t = Math.min(Math.max((v - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};

/** Hash of an integer lattice point to [0, 1). */
function hash2(i: number, j: number, seed: number): number {
  let h = Math.imul(i, 0x27d4eb2d) ^ Math.imul(j, 0x165667b1) ^ Math.imul(seed, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth value noise in [0, 1] with unit lattice spacing. */
function noise(x: number, z: number, seed: number): number {
  const i = Math.floor(x);
  const j = Math.floor(z);
  const fx = x - i;
  const fz = z - j;
  const u = fx * fx * (3 - 2 * fx);
  const v = fz * fz * (3 - 2 * fz);
  const a = hash2(i, j, seed);
  const b = hash2(i + 1, j, seed);
  const c = hash2(i, j + 1, seed);
  const d = hash2(i + 1, j + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/** Three octaves of value noise in [0, 1]. */
function fbm(x: number, z: number, seed: number): number {
  return 0.5 * noise(x, z, seed) + 0.3 * noise(x * 2.03 + 17.1, z * 2.03 + 5.3, seed + 1)
    + 0.2 * noise(x * 4.01 + 31.7, z * 4.01 + 11.9, seed + 2);
}

/** Height of the tree line at world (x, z): TREELINE_M plus up to TREELINE_NOISE_M of low-frequency noise. */
function treelineAt(x: number, z: number): number {
  return TREELINE_M + TREELINE_NOISE_M * Math.min(Math.max(2 * fbm(x / 2600, z / 2600, 11) - 1, -1), 1);
}

/** Forest density in [0, 1] at world (x, z) by the stand-in rules. */
function densityRule(hf: Heightfield, x: number, z: number): number {
  const h = hf.heightAt(x, z);
  const slope = hf.slopeDegAt(x, z);
  const line = treelineAt(x, z);
  if (h >= line || slope >= TREE_SLOPE_MAX_DEG) return 0;
  const alpine = 1 - smoothstep(line - TREELINE_FRINGE_M, line, h);
  const steep = 1 - smoothstep(TREE_SLOPE_START_DEG, TREE_SLOPE_MAX_DEG, slope);
  // Exactly VALLEY_SHARE below VALLEY_TOP_M on ground flatter than VALLEY_FLAT_DEG, rising to 1 a little above and steeper.
  const low = 1 - smoothstep(VALLEY_TOP_M, VALLEY_TOP_M + 60, h);
  const flat = 1 - smoothstep(VALLEY_FLAT_DEG, VALLEY_FLAT_DEG + 4, slope);
  const valley = 1 - (1 - VALLEY_SHARE) * low * flat;
  // Patches of forest and clearings, some woods thinner than others.
  const patches = smoothstep(0.36, 0.58, fbm(x / 1150, z / 1150, 3)) * (0.7 + 0.3 * fbm(x / 400, z / 400, 7));
  return alpine * steep * valley * patches;
}

/**
 * Builds the stand-in density map: ceil(size / DENSITY_CELL_M) cells along each axis, spread evenly
 * over the map (so a little under DENSITY_CELL_M across), each valued at its centre.
 */
export function buildDensityMap(hf: Heightfield): DensityMap {
  const { sizeX, sizeZ } = hf.proj;
  const width = Math.ceil(sizeX / DENSITY_CELL_M);
  const height = Math.ceil(sizeZ / DENSITY_CELL_M);
  const cellX = sizeX / width;
  const cellZ = sizeZ / height;
  const data = new Uint8Array(width * height);
  for (let cj = 0; cj < height; cj++) {
    const z = (cj + 0.5) * cellZ - sizeZ / 2;
    for (let ci = 0; ci < width; ci++) {
      const x = (ci + 0.5) * cellX - sizeX / 2;
      data[cj * width + ci] = Math.round(255 * densityRule(hf, x, z));
    }
  }
  return { width, height, data };
}

/** Density in [0, 1] at world (x, z), bilinear between cell centres, clamped at the map edge. */
export function densityAt(hf: Heightfield, density: DensityMap, x: number, z: number): number {
  const { width, height, data } = density;
  const fx = Math.min(Math.max((x / hf.proj.sizeX + 0.5) * width - 0.5, 0), width - 1);
  const fz = Math.min(Math.max((z / hf.proj.sizeZ + 0.5) * height - 0.5, 0), height - 1);
  const i0 = Math.floor(fx);
  const j0 = Math.floor(fz);
  const i1 = Math.min(i0 + 1, width - 1);
  const j1 = Math.min(j0 + 1, height - 1);
  const tx = fx - i0;
  const tz = fz - j0;
  const top = data[j0 * width + i0] + (data[j0 * width + i1] - data[j0 * width + i0]) * tx;
  const bottom = data[j1 * width + i0] + (data[j1 * width + i1] - data[j1 * width + i0]) * tx;
  return (top + (bottom - top) * tz) / 255;
}

/** Small fast seeded generator (mulberry32), uniform in [0, 1). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The trees of one tile, in random order, at most maxCount. The tile's area is the ground its
 * geometry covers, between the sample centres of its first and its one-past-last row and column
 * (half-open), so neighbouring tiles neither overlap nor leave a gap. Each cell of a jittered grid
 * TREE_SPACING_M apart holds a tree with the probability the density map gives at its spot, unless
 * that spot is steeper than the slope limit or above the tree line. The order is random, so a lower
 * maxCount keeps a prefix of the same list, thinned evenly over the tile. Deterministic per tile.
 */
export function placeTrees(hf: Heightfield, density: DensityMap, tile: Tile, maxCount: number): TreeInstance[] {
  const x0 = sampleX(hf, tile.i0);
  const x1 = sampleX(hf, tile.i0 + TILE_CELLS);
  const z0 = sampleZ(hf, tile.j0);
  const z1 = sampleZ(hf, tile.j0 + TILE_CELLS);
  const nx = Math.max(1, Math.round((x1 - x0) / TREE_SPACING_M));
  const nz = Math.max(1, Math.round((z1 - z0) / TREE_SPACING_M));
  const cx = (x1 - x0) / nx;
  const cz = (z1 - z0) / nz;
  const rand = random(Math.imul(tile.ix + 1, 73_856_093) ^ Math.imul(tile.iz + 1, 19_349_663));
  const trees: TreeInstance[] = [];
  for (let r = 0; r < nz; r++) {
    for (let c = 0; c < nx; c++) {
      // Always draw the same five numbers per cell, so every cell's outcome is fixed.
      const x = x0 + (c + rand()) * cx;
      const z = z0 + (r + rand()) * cz;
      const keep = rand();
      const height = TREE_MIN_HEIGHT_M + (TREE_MAX_HEIGHT_M - TREE_MIN_HEIGHT_M) * rand();
      const yaw = 2 * Math.PI * rand();
      if (x >= x1 || z >= z1) continue;
      if (keep >= densityAt(hf, density, x, z)) continue;
      if (hf.slopeDegAt(x, z) > TREE_SLOPE_MAX_DEG) continue;
      const y = hf.heightAt(x, z);
      if (y >= treelineAt(x, z)) continue;
      trees.push({ x, y, z, height, yaw: yaw < 2 * Math.PI ? yaw : 0 });
    }
  }
  for (let k = trees.length - 1; k > 0; k--) {
    const m = Math.floor(rand() * (k + 1));
    const t = trees[k];
    trees[k] = trees[m];
    trees[m] = t;
  }
  return trees.length > maxCount ? trees.slice(0, Math.max(0, maxCount)) : trees;
}
