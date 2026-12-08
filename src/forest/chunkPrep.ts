/**
 * A chunk's trees made ready to draw, once, when it is loaded: each tree's hashes, its seats on the coarse terrain
 * grids, its crown, the cells it is found by and the cover it gives the ground. Pure (no rendering imports), so that it
 * runs in a Worker (chunkWorker.ts) and the main thread only takes the result (forestView.ts).
 */
import { CHUNK_SIZE } from '../data/formats';
import type { TreeChunk } from '../data/load';

/** Cells per chunk side, and their side in metres: the trees large on screen are looked for cell by cell. */
export const CELLS_PER_CHUNK = 16;
export const CELL_M = CHUNK_SIZE / CELLS_PER_CHUNK;
/** The trees' cover (ForestTint.cover) is counted per square of this side (m); this many trees in one cover it. */
export const TREE_COVER_M = 20;
export const TREE_COVER_FULL = 2;
/** Squares of TREE_COVER_M per chunk side. */
export const COVER_PER_CHUNK = CHUNK_SIZE / TREE_COVER_M;
/** Per tree: x, y, z, height, yaw, three hashes, the packed seat, the crown radius (m). */
export const TREE_STRIDE = 10;
/** Per tree in a cell's order: x, y, z, height. */
export const CELL_TREE_STRIDE = 4;
/** Per cell: x0, z0, lowest base, highest top, tallest tree, how many of its trees are bare (the first run). */
export const CELL_STRIDE = 6;

/** Bare (leafless broadleaf) trees: at most this share at or below BARE_LOW_M, falling linearly to none at BARE_HIGH_M. */
export const BARE_SHARE = 0.15;
export const BARE_LOW_M = 800;
export const BARE_HIGH_M = 1300;

/** The bare share at a trunk base this high above sea level (a tree is bare where its first hash is below it). */
export function bareShare(y: number): number {
  return BARE_SHARE * Math.min(Math.max((BARE_HIGH_M - y) / (BARE_HIGH_M - BARE_LOW_M), 0), 1);
}

/**
 * Crown width. The models' crowns reach crownRadius (0.33–0.44) of their height from the axis; drawn at that they would
 * be twice the bake's spacing. A tree is drawn with its crown CROWN_PER_HEIGHT of its height from the axis, at most
 * CROWN_MAX_M and at most CROWN_PER_SPACING of the spacing of the trees round it (from how many stand within 30 m), then
 * ± GIRTH_SPREAD by a stable hash: chosen in pictures, so that a dense stand reads closed without its crowns running
 * into one mass, and an open one shows its gaps. The largest crowns reach up to a few metres over the 3 m the bake kept
 * trunks clear of snow paint (formats.ts).
 */
export const CROWN_PER_HEIGHT = 0.33;
export const CROWN_MAX_M = 6.5;
export const CROWN_PER_SPACING = 0.62;
export const GIRTH_SPREAD = 0.12;

/** A tree's crown radius (m): height h, the spacing of the trees round it, its girth hash u. */
export function crownRadius(h: number, spacing: number, u: number): number {
  return Math.min(CROWN_PER_HEIGHT * h, CROWN_MAX_M, CROWN_PER_SPACING * spacing) * (1 + GIRTH_SPREAD * (2 * u - 1));
}

/** Stable hashes of a tree from where it stands (its stored centimetre-ish position): three numbers in [0, 1). */
export function treeHashes(x: number, z: number, out: [number, number, number] = [0, 0, 0]): [number, number, number] {
  const qx = Math.round(x * 50) | 0;
  const qz = Math.round(z * 50) | 0;
  let h = Math.imul(qx, 0x27d4eb2d) ^ Math.imul(qz, 0x165667b1);
  for (let k = 0; k < 3; k++) {
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) + k * 0x9e3779b9;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
    out[k] = (h >>> 0) / 4294967296;
  }
  return out;
}

/** The coarse terrain grids trees are seated on (m): the drawn grids of render levels 4 and 3 (cdlod.ts). */
export const SEAT_GRIDS = [20, 40] as const;
/** Seat offsets are stored in steps of 1 / SEAT_STEPS m, within ± SEAT_MAX_M, two to a float. */
export const SEAT_STEPS = 20;
const SEAT_MAX_M = 25;
export const SEAT_ZERO = SEAT_MAX_M * SEAT_STEPS;
export const SEAT_BASE = 2 * SEAT_ZERO + 1;

/** The two seat offsets (m: coarse surface minus the finest) packed into one float, exact in a float32. */
export function packSeat(o20: number, o40: number): number {
  const q = (o: number) => Math.round(Math.min(Math.max(o, -SEAT_MAX_M), SEAT_MAX_M) * SEAT_STEPS) + SEAT_ZERO;
  return q(o20) * SEAT_BASE + q(o40);
}
export function unpackSeat(p: number): [number, number] {
  const a = Math.floor((p + 0.5) / SEAT_BASE);
  return [(a - SEAT_ZERO) / SEAT_STEPS, (p - a * SEAT_BASE - SEAT_ZERO) / SEAT_STEPS];
}

/** The heights of a grid of spacing s over a chunk (its vertices, row-major from the north-west corner). */
export function gridHeights(ground: (x: number, z: number) => number, s: number, x0: number, z0: number): Float32Array {
  const n = CHUNK_SIZE / s + 1;
  const h = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) h[j * n + i] = ground(x0 + i * s, z0 + j * s);
  return h;
}

/**
 * A grid of spacing s over a chunk whose north-west corner is (x0, z0) (on the map's grid lines): its height at (x, z)
 * in the chunk, split as the terrain's quads are.
 */
export class ChunkGrid {
  private readonly n: number;
  constructor(readonly h: Float32Array, readonly s: number, readonly x0: number, readonly z0: number) {
    this.n = CHUNK_SIZE / s + 1;
  }
  at(x: number, z: number): number {
    const fx = Math.min(Math.max((x - this.x0) / this.s, 0), this.n - 1.001);
    const fz = Math.min(Math.max((z - this.z0) / this.s, 0), this.n - 1.001);
    const i = Math.floor(fx);
    const j = Math.floor(fz);
    const u = fx - i;
    const v = fz - j;
    const k = j * this.n + i;
    const h00 = this.h[k];
    const h11 = this.h[k + this.n + 1];
    // Quads split along their north-west to south-east diagonal (terrainRenderer.ts buildNodeGeometry).
    if (u >= v) { const h10 = this.h[k + 1]; return h00 + u * (h10 - h00) + v * (h11 - h10); }
    const h01 = this.h[k + this.n];
    return h00 + v * (h01 - h00) + u * (h11 - h01);
  }
}

/** How far a tree with this stored base must move up to stand on the 20 m and the 40 m grid's surface (m). */
export function seatOn(x: number, y: number, z: number, g20: ChunkGrid, g40: ChunkGrid, out: [number, number] = [0, 0]): [number, number] {
  // The bake's base is 0.5 m under the finest surface.
  const fine = y + 0.5;
  out[0] = g20.at(x, z) - fine;
  out[1] = g40.at(x, z) - fine;
  return out;
}

/** What preparing a chunk needs besides its trees: where it lies, and the heights of its seat grids (none: unseated). */
export interface PrepRequest {
  tx: number; tz: number;
  /** Its north-west corner (m). */
  x0: number; z0: number;
  /** gridHeights on SEAT_GRIDS[0] and SEAT_GRIDS[1], or null. */
  seats: [Float32Array, Float32Array] | null;
}

/** A chunk's trees made ready (see the header). Every array is its own buffer, so it can be transferred. */
export interface PreparedTrees {
  key: string;
  count: number;
  /** TREE_STRIDE floats per tree, in the chunk's (rank) order. */
  trees: Float32Array;
  /**
   * Per cell with trees (CELL_STRIDE floats): x0, z0, lowest base, highest top, tallest tree, how many of its trees are
   * bare (bareShare): its trees come in two runs, the bare ones and then the rest, each
   * tallest first (the levels look for them down to different sizes).
   */
  cells: Float32Array;
  /** Per cell, where its trees start in `order` (one more than the cells: the end). */
  cellStart: Uint32Array;
  /** The trees of each cell: its bare trees tallest first, then the rest tallest first. */
  order: Uint32Array;
  /** Their x, y, z and height (CELL_TREE_STRIDE floats each), in the same order: read in sequence while looking for the
   * trees large on screen, not tree by tree across the chunk. */
  cellTrees: Float32Array;
  /** The trees per TREE_COVER_M square, as cover bytes (ForestTint.cover), COVER_PER_CHUNK squared, rows from the north. */
  cover: Uint8Array;
  /** Where its trees stand, crowns and tops included: min x, y, z, max x, y, z. */
  box: Float32Array;
}

export function transferablesOf(p: PreparedTrees): ArrayBuffer[] {
  return [p.trees, p.cells, p.cellStart, p.order, p.cellTrees, p.cover, p.box].map((a) => a.buffer as ArrayBuffer);
}

/** A chunk's trees with their hashes, seats and crowns, sorted into cells tallest first, and its cover. */
export function prepareTrees(c: TreeChunk, req: PrepRequest): PreparedTrees {
  const { x0, z0 } = req;
  const n = c.count;
  const d = c.data;
  const trees = new Float32Array(n * TREE_STRIDE);
  const g20 = req.seats ? new ChunkGrid(req.seats[0], SEAT_GRIDS[0], x0, z0) : null;
  const g40 = req.seats ? new ChunkGrid(req.seats[1], SEAT_GRIDS[1], x0, z0) : null;
  // The spacing round each tree: trees per 20 m square, summed over the 3 x 3 squares round its own (within the chunk).
  const SQ = TREE_COVER_M;
  const sq = COVER_PER_CHUNK;
  const perSq = new Uint16Array(sq * sq);
  const sqOf = (v: number, o: number) => Math.min(sq - 1, Math.max(0, Math.floor((v - o) / SQ)));
  for (let i = 0; i < n; i++) perSq[sqOf(d[i * 5 + 2], z0) * sq + sqOf(d[i * 5], x0)]++;
  const cover = new Uint8Array(sq * sq);
  for (let k = 0; k < sq * sq; k++) cover[k] = Math.min(255, Math.round((perSq[k] * 255) / TREE_COVER_FULL));
  const N = CELLS_PER_CHUNK;
  const cellOf = new Uint16Array(n);
  const perCell = new Uint32Array(N * N);
  const cellMin = new Float32Array(N * N).fill(Infinity);
  const cellMax = new Float32Array(N * N).fill(-Infinity);
  const cellH = new Float32Array(N * N);
  const box = new Float32Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  const hashes: [number, number, number] = [0, 0, 0];
  const seat: [number, number] = [0, 0];
  for (let i = 0; i < n; i++) {
    const x = d[i * 5];
    const y = d[i * 5 + 1];
    const z = d[i * 5 + 2];
    const h = d[i * 5 + 3];
    const o = i * TREE_STRIDE;
    trees[o] = x; trees[o + 1] = y; trees[o + 2] = z; trees[o + 3] = h; trees[o + 4] = d[i * 5 + 4];
    const [a, b, s] = treeHashes(x, z, hashes);
    trees[o + 5] = a; trees[o + 6] = b; trees[o + 7] = s;
    if (g20 && g40) {
      seatOn(x, y, z, g20, g40, seat);
      trees[o + 8] = packSeat(seat[0], seat[1]);
    } else trees[o + 8] = packSeat(0, 0);
    const si = sqOf(x, x0);
    const sj = sqOf(z, z0);
    let around = 0;
    let squares = 0;
    for (let j = Math.max(0, sj - 1); j <= Math.min(sq - 1, sj + 1); j++) {
      for (let k = Math.max(0, si - 1); k <= Math.min(sq - 1, si + 1); k++) { around += perSq[j * sq + k]; squares++; }
    }
    trees[o + 9] = crownRadius(h, Math.sqrt((squares * SQ * SQ) / around), b);
    if (x < box[0]) box[0] = x;
    if (y < box[1]) box[1] = y;
    if (z < box[2]) box[2] = z;
    if (x > box[3]) box[3] = x;
    if (y + h > box[4]) box[4] = y + h;
    if (z > box[5]) box[5] = z;
    const cx = Math.min(N - 1, Math.max(0, Math.floor((x - x0) / CELL_M)));
    const cz = Math.min(N - 1, Math.max(0, Math.floor((z - z0) / CELL_M)));
    const k = cz * N + cx;
    cellOf[i] = k;
    perCell[k]++;
    if (y < cellMin[k]) cellMin[k] = y;
    if (y + h > cellMax[k]) cellMax[k] = y + h;
    if (h > cellH[k]) cellH[k] = h;
  }
  // The cells with trees, each one's bare trees tallest first, then the rest tallest first.
  const bare = (i: number) => trees[i * TREE_STRIDE + 5] < bareShare(trees[i * TREE_STRIDE + 1]);
  const used: number[] = [];
  for (let k = 0; k < N * N; k++) if (perCell[k] > 0) used.push(k);
  const cells = new Float32Array(used.length * CELL_STRIDE);
  const cellStart = new Uint32Array(used.length + 1);
  const slot = new Int32Array(N * N).fill(-1);
  used.forEach((k, u) => {
    slot[k] = u;
    cells.set([x0 + (k % N) * CELL_M, z0 + Math.floor(k / N) * CELL_M, cellMin[k], cellMax[k], cellH[k], 0], u * CELL_STRIDE);
    cellStart[u + 1] = cellStart[u] + perCell[k];
  });
  const order = new Uint32Array(n);
  const fill = cellStart.slice(0, used.length);
  for (let i = 0; i < n; i++) order[fill[slot[cellOf[i]]]++] = i;
  for (let u = 0; u < used.length; u++) {
    const part = order.subarray(cellStart[u], cellStart[u + 1]);
    part.sort((p, q) => Number(bare(q)) - Number(bare(p)) || trees[q * TREE_STRIDE + 3] - trees[p * TREE_STRIDE + 3] || p - q);
    let nb = 0;
    while (nb < part.length && bare(part[nb])) nb++;
    cells[u * CELL_STRIDE + 5] = nb;
  }
  const cellTrees = new Float32Array(n * CELL_TREE_STRIDE);
  for (let k = 0; k < n; k++) cellTrees.set(trees.subarray(order[k] * TREE_STRIDE, order[k] * TREE_STRIDE + 4), k * CELL_TREE_STRIDE);
  if (n === 0) box.set([x0, 0, z0, x0, 0, z0]);
  const grow = CROWN_MAX_M * (1 + GIRTH_SPREAD);
  box[0] -= grow; box[2] -= grow; box[3] += grow; box[5] += grow;
  return { key: c.key, count: n, trees, cells, cellStart, order, cellTrees, cover, box };
}
