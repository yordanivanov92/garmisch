/**
 * Which quadtree terrain nodes to draw, and the morph that hides every change of level (CDLOD). Pure: no rendering,
 * no DOM, no fetch.
 *
 * Render level n has nodes NODE0 / 2^n metres square, drawn as a gridCells² mesh from the data tile of level
 * dataLevelFor(n) (`data`) and blended towards their parent's tile (`parentData`) by a per-vertex morph m ∈ [0, 1]:
 * at m = 1 odd grid vertices sit on their even neighbours and heights are the parent's, so the node looks exactly like
 * the corresponding part of its parent at m = 0. The surface is continuous in space (no cracks between nodes) and in time
 * (nothing pops when the eye moves, a tile arrives, or finer data stops) because of four rules, which the tests check:
 *
 * 1. Distance. LOD distance d is the max-norm distance across the ground, combined with the eye's height above (or
 *    below) the map's elevation range ("eye lift"): d = √(max(|Δx|, |Δz|)² + lift²). Over a node's box, d therefore
 *    varies by at most the node's size, whatever the relief.
 * 2. Splitting. A node splits when its box is within ranges[n+1] (and the tiles, capacity, its neighbours and fades
 *    allow it, see `selectNodes`). Its children are created at m = 1 (they are beyond ranges[n+1], where the distance
 *    morph of level n+1 is 1), so a split only changes the surface if the parent was still morphing. Hence the distance
 *    morph of level n starts at morphStart(n) = max(MORPH_START·R_n, R_{n+1} + node size): a node that is about to split
 *    has no point farther than that, and a coarse node never morphs where it borders a finer one. (With
 *    lodD0 ≥ MIN_LOD_D0, every range 5 node sizes or more, this is MORPH_START·R_n as specified; lodRanges refuses less.)
 * 3. Coarser neighbours. Where a neighbour (side or corner) is coarser for any reason (no finer data, tiles not
 *    resident, capacity, frustum), the node's morph ramps to 1 at that side over edgeRamp(n) = min(R_n − morphStart(n),
 *    size / 2). The ramp is never shallower than the distance morph (it rises over at most the distance morph's band),
 *    so when the neighbour is coarser because of distance the distance morph already exceeds the ramp, which is then
 *    hidden by it: appearing or disappearing changes nothing.
 * 4. Fades. A node created by a split fades from m = 1 to its distance morph over FADE_SECONDS (not in still mode), and
 *    the ramps of its neighbours towards it fade with it. A node does not split while it or one of its eight neighbours
 *    is fading, and only when all eight neighbours exist at its level, so levels differ by at most one across every
 *    side and corner and two fading levels never meet.
 *
 * Frustum tests use each box's own height range: the range of the terrain tiles under it (both the node's data level
 * and its parent's, since the morph mixes the two), so nodes under a high eye that the view does not reach stay coarse.
 * Times (`now`, `bornAt`) are in seconds.
 */
import { MASK_LEVELS, levelSpacing, tileSize, type MapMeta, type TerrainIndex } from '../data/formats';

export const RENDER_LEVELS = 8;            // render levels 0..7; a level-n node is NODE0 / 2**n metres square
export const NODE0 = 5120;                 // = tileSize(0); level-0 nodes are the level-0 data tiles
export const MORPH_START = 0.7;            // morph runs over the outer 30% of a level's range (or less, see header)
export const FADE_SECONDS = 0.5;
/** bornAt of a node that is not fading in (still mode, or present from the start): long enough ago for any clock. */
export const BORN_SETTLED = -1e6;
export const dataLevelFor = (n: number): number => Math.min(3, Math.max(0, n - 2));
export const maskLevelFor = (n: number): number => Math.min(n, 2);

/** Size in metres of the finest render level's nodes. */
export const FINEST = NODE0 / 2 ** (RENDER_LEVELS - 1);
/**
 * Least lodD0, at which a level's range spans 5 of its nodes: below it the morph band narrows (see morphStart), its
 * triangles thin to slivers over a few metres of eye travel and the surface changes faster than the eye moves.
 */
export const MIN_LOD_D0 = 5 * FINEST;

/** [lodD0·2^(L−1), ..., lodD0·2, lodD0] for n = 0..L−1 (L = RENDER_LEVELS). lodD0 must be at least MIN_LOD_D0. */
export function lodRanges(lodD0: number): number[] {
  if (!(lodD0 >= MIN_LOD_D0)) throw new RangeError(`lodD0 must be at least ${MIN_LOD_D0} m (got ${lodD0})`);
  const out: number[] = [];
  for (let n = 0; n < RENDER_LEVELS; n++) out.push(lodD0 * 2 ** (RENDER_LEVELS - 1 - n));
  return out;
}

/** Distance at which level n starts to morph towards its parent (rule 2 in the header). */
export function morphStart(n: number, ranges: number[]): number {
  const r = ranges[n];
  return n + 1 < ranges.length ? Math.max(MORPH_START * r, ranges[n + 1] + NODE0 / 2 ** n) : MORPH_START * r;
}

/** Width over which a node's morph ramps to 1 towards a coarser neighbour (rule 3 in the header). */
export function edgeRamp(n: number, ranges: number[]): number {
  return Math.min(ranges[n] - morphStart(n, ranges), NODE0 / 2 ** (n + 1));
}

export interface TileRef { level: number; tx: number; tz: number }
export interface NodeSel {
  n: number; ix: number; iz: number; x0: number; z0: number; size: number;
  data: TileRef; parentData: TileRef; mask: TileRef | null; parentMask: TileRef | null;
  /** N, E, S, W: 1 where the neighbour is coarser, the neighbour's fade where it is fading in, else 0. */
  edgeMorph: [number, number, number, number];
  /** NE, SE, SW, NW: the same for the diagonal neighbours (needed where coarser data stops at an inner corner). */
  cornerMorph: [number, number, number, number];
  mapEdge: number;                              // bits N 1, E 2, S 4, W 8: sides on the map boundary (skirt to the floor)
  bornAt: number;                               // time (s) the node first became drawable; BORN_SETTLED if not fading
}
export interface Selection {
  nodes: NodeSel[];
  wanted: TileRef[];                            // missing tiles, nearest first
  layersNeeded: number;                         // = inUse.length ≤ capacity
  /** Every tile the selection relies on (all nodes' data and parentData, and the tiles their splits required). */
  inUse: TileRef[];
  /** The eye's distance above the highest (or below the lowest) terrain sample; the vertical part of the LOD distance. */
  eyeLift: number;
}
export interface SelectInput {
  index: TerrainIndex; meta: MapMeta; eye: { x: number; y: number; z: number };
  /** Box test; the two arrays are reused between calls. */
  inFrustum(min: [number, number, number], max: [number, number, number]): boolean;
  lodD0: number; resident(ref: TileRef): boolean; capacity: number;
  /** Seconds, on any clock that only moves forward (fades are FADE_SECONDS long). */
  now: number;
  still: boolean;
  /** Finest render level to split to (default RENDER_LEVELS − 1); the shadow pass stops where its texels are coarser. */
  maxLevel?: number;
}

// ---------------------------------------------------------------------------------------------- workspace

const DRAWN = 1;
const SPLIT = 2;
const IN_USE = 1;
const WANTED = 2;
/** Directions N, E, S, W, NE, SE, SW, NW as [dx, dz]. */
const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]];

interface RenderLevel {
  cols: number; rows: number; size: number;
  mark: Int32Array;        // === stamp: the cell is a node of this call (drawn or split)
  split: Uint8Array;       // 1: split in this call (valid where marked)
  born: Float64Array;      // bornAt (valid where marked)
  dist: Float64Array;      // LOD distance of the cell's box (valid where marked)
  pmark: Int32Array;       // === stamp: pstate / pborn hold the previous selection's state of the cell
  pstate: Uint8Array;
  pborn: Float64Array;
  queue: Int32Array;       // cells of this level in this call, nearest first once sorted
  count: number;
}

interface DataLevel {
  cols: number; rows: number; size: number;
  exists: Uint8Array; hasMask: Uint8Array;
  /** Height range in metres of the tile, or of the nearest coarser tile that exists where it does not. */
  lo: Float32Array; hi: Float32Array;
  refs: (TileRef | undefined)[];
  mark: Int32Array;        // === stamp: role is valid
  role: Uint8Array;        // IN_USE or WANTED
}

interface Workspace {
  levels: RenderLevel[]; data: DataLevel[]; minY: number; maxY: number; stamp: number;
  ranges: Map<number, number[]>;
  boxMin: [number, number, number]; boxMax: [number, number, number];
  drawn: number[];         // pairs (level, cell) of drawn nodes in this call
  // Per-call context.
  ox: number; oz: number; eye: { x: number; y: number; z: number }; lift: number; now: number; fades: boolean;
  budget: number; inUse: TileRef[]; wanted: TileRef[]; wantDist: number[];
}

const workspaces = new WeakMap<TerrainIndex, Workspace>();

function workspaceFor(index: TerrainIndex): Workspace {
  let ws = workspaces.get(index);
  if (ws) return ws;
  const g0 = index.grid.find((g) => g.level === 0);
  if (!g0) throw new Error('terrain index has no level-0 grid');
  if (tileSize(0) !== NODE0) throw new Error('level-0 tiles must be NODE0 square');
  const levels: RenderLevel[] = [];
  for (let n = 0; n < RENDER_LEVELS; n++) {
    const cols = g0.cols * 2 ** n;
    const rows = g0.rows * 2 ** n;
    const cells = cols * rows;
    levels.push({ cols, rows, size: NODE0 / 2 ** n, mark: new Int32Array(cells), split: new Uint8Array(cells),
      born: new Float64Array(cells), dist: new Float64Array(cells), pmark: new Int32Array(cells),
      pstate: new Uint8Array(cells), pborn: new Float64Array(cells), queue: new Int32Array(cells), count: 0 });
  }
  const data: DataLevel[] = [];
  for (let level = 0; level <= dataLevelFor(RENDER_LEVELS - 1); level++) {
    const g = index.grid.find((e) => e.level === level) ?? { cols: g0.cols * 2 ** level, rows: g0.rows * 2 ** level };
    const cells = g.cols * g.rows;
    data.push({ cols: g.cols, rows: g.rows, size: tileSize(level), exists: new Uint8Array(cells),
      hasMask: new Uint8Array(cells), lo: new Float32Array(cells), hi: new Float32Array(cells),
      refs: new Array<TileRef | undefined>(cells), mark: new Int32Array(cells), role: new Uint8Array(cells) });
  }
  let minDm = Infinity;
  let maxDm = -Infinity;
  for (const [level, tx, tz, lo, hi, mask] of index.tiles) {
    minDm = Math.min(minDm, lo);
    maxDm = Math.max(maxDm, hi);
    const d = data[level];
    if (!d || tx < 0 || tz < 0 || tx >= d.cols || tz >= d.rows) continue;
    d.exists[tz * d.cols + tx] = 1;
    d.hasMask[tz * d.cols + tx] = mask;
    d.lo[tz * d.cols + tx] = lo / 10;
    d.hi[tz * d.cols + tx] = hi / 10;
  }
  // Tiles that do not exist take the range of the nearest coarser one (the whole map's above level 0).
  for (let level = 0; level < data.length; level++) {
    const d = data[level];
    for (let cell = 0; cell < d.cols * d.rows; cell++) {
      if (d.exists[cell]) continue;
      if (level === 0) { d.lo[cell] = minDm / 10; d.hi[cell] = maxDm / 10; continue; }
      const p = data[level - 1];
      const pc = Math.floor(Math.floor(cell / d.cols) / 2) * p.cols + Math.floor((cell % d.cols) / 2);
      d.lo[cell] = p.lo[pc];
      d.hi[cell] = p.hi[pc];
    }
  }
  ws = { levels, data, minY: minDm / 10, maxY: maxDm / 10, stamp: 0, ranges: new Map(), boxMin: [0, 0, 0], boxMax: [0, 0, 0],
    drawn: [], ox: 0, oz: 0, eye: { x: 0, y: 0, z: 0 }, lift: 0, now: 0, fades: false, budget: 0, inUse: [], wanted: [],
    wantDist: [] };
  workspaces.set(index, ws);
  return ws;
}

/** The one TileRef object for a tile (frozen; shared by all selections). */
function refOf(ws: Workspace, level: number, cell: number): TileRef {
  const d = ws.data[level];
  let ref = d.refs[cell];
  if (!ref) {
    ref = Object.freeze({ level, tx: cell % d.cols, tz: Math.floor(cell / d.cols) });
    d.refs[cell] = ref;
  }
  return ref;
}

/** The cell of data level `level` holding render-level-n cell (ix, iz). */
function dataCell(ws: Workspace, level: number, n: number, ix: number, iz: number): number {
  const d = ws.data[level];
  const k = d.size / ws.levels[n].size;
  return Math.floor(iz / k) * d.cols + Math.floor(ix / k);
}

/**
 * Height range over the box [x0, x1] x [z0, z1] of the tiles of data levels `a` and `b` under it, into ws.boxMin[1] and
 * ws.boxMax[1].
 */
function boxHeights(ws: Workspace, a: number, b: number, x0: number, z0: number, x1: number, z1: number): void {
  let lo = Infinity;
  let hi = -Infinity;
  for (let k = 0; k < 2; k++) {
    if (k === 1 && b === a) break;
    const d = ws.data[k === 0 ? a : b];
    const i0 = Math.max(0, Math.floor((x0 - ws.ox) / d.size));
    const i1 = Math.min(d.cols - 1, Math.ceil((x1 - ws.ox) / d.size) - 1);
    const j0 = Math.max(0, Math.floor((z0 - ws.oz) / d.size));
    const j1 = Math.min(d.rows - 1, Math.ceil((z1 - ws.oz) / d.size) - 1);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const c = j * d.cols + i;
        if (d.lo[c] < lo) lo = d.lo[c];
        if (d.hi[c] > hi) hi = d.hi[c];
      }
    }
  }
  ws.boxMin[1] = lo;
  ws.boxMax[1] = hi;
}

/**
 * Lowest and highest terrain under a node as drawn: the range of its data and parent-data tiles (the morph mixes the
 * two), written into `out` (no list made: the plan takes every node's, every frame). For frustum culling of drawn nodes.
 */
export function nodeHeightRangeInto(index: TerrainIndex, node: NodeSel, out: number[]): void {
  const ws = workspaceFor(index);
  boxHeights(ws, node.data.level, node.parentData.level, node.x0, node.z0, node.x0 + node.size, node.z0 + node.size);
  out[0] = ws.boxMin[1];
  out[1] = ws.boxMax[1];
}

/** LOD distance from the eye to a square box: max-norm across the ground, combined with the eye lift. */
function boxDistance(ws: Workspace, x0: number, z0: number, size: number): number {
  const e = ws.eye;
  const dx = Math.max(x0 - e.x, 0, e.x - (x0 + size));
  const dz = Math.max(z0 - e.z, 0, e.z - (z0 + size));
  const h = dx > dz ? dx : dz;
  return Math.sqrt(h * h + ws.lift * ws.lift);
}

const fadeOf = (ws: Workspace, bornAt: number): number => {
  if (!ws.fades) return 0;
  const f = 1 - (ws.now - bornAt) / FADE_SECONDS;
  return f > 0 ? (f < 1 ? f : 1) : 0;
};

/** Records the previous selection: drawn cells with their bornAt, and their ancestors as split. */
function markPrevious(ws: Workspace, previous: Selection, stamp: number): void {
  for (const p of previous.nodes) {
    let n = p.n;
    let ix = p.ix;
    let iz = p.iz;
    let L = ws.levels[n];
    if (!L || ix < 0 || iz < 0 || ix >= L.cols || iz >= L.rows) continue;
    let cell = iz * L.cols + ix;
    L.pmark[cell] = stamp;
    L.pstate[cell] = DRAWN;
    L.pborn[cell] = p.bornAt;
    while (n > 0) {
      n--;
      ix >>= 1;
      iz >>= 1;
      L = ws.levels[n];
      cell = iz * L.cols + ix;
      if (L.pmark[cell] === stamp) break;
      L.pmark[cell] = stamp;
      L.pstate[cell] = SPLIT;
    }
  }
}

/** Adds a cell to this call's nodes of level n. */
function addCell(ws: Workspace, n: number, cell: number, stamp: number): void {
  const L = ws.levels[n];
  L.mark[cell] = stamp;
  L.split[cell] = 0;
  let born = BORN_SETTLED;
  if (ws.fades) {
    if (L.pmark[cell] === stamp) born = L.pstate[cell] === DRAWN ? L.pborn[cell] : BORN_SETTLED;  // kept, or merged
    else born = ws.now;                                                                       // split from its parent
  }
  L.born[cell] = born;
  const ix = cell % L.cols;
  const iz = (cell - ix) / L.cols;
  L.dist[cell] = boxDistance(ws, ws.ox + ix * L.size, ws.oz + iz * L.size, L.size);
  L.queue[L.count++] = cell;
}

/** Sorts a level's queue by (distance, cell): insertion sort, the queues are short. */
function sortQueue(L: RenderLevel): void {
  const q = L.queue;
  for (let i = 1; i < L.count; i++) {
    const c = q[i];
    const d = L.dist[c];
    let j = i - 1;
    while (j >= 0 && (L.dist[q[j]] > d || (L.dist[q[j]] === d && q[j] > c))) {
      q[j + 1] = q[j];
      j--;
    }
    q[j + 1] = c;
  }
}

/** Marks a tile as relied on by this selection (counts towards capacity); lists it as wanted when it is missing. */
function useTile(ws: Workspace, input: SelectInput, level: number, cell: number, stamp: number): void {
  const d = ws.data[level];
  if (d.mark[cell] === stamp) return;
  d.mark[cell] = stamp;
  d.role[cell] = IN_USE;
  ws.budget++;
  const ref = refOf(ws, level, cell);
  ws.inUse.push(ref);
  if (!input.resident(ref)) wantTile(ws, ref);
}

function wantTile(ws: Workspace, ref: TileRef): void {
  const d = ws.data[ref.level];
  ws.wanted.push(ref);
  ws.wantDist.push(boxDistance(ws, ws.ox + ref.tx * d.size, ws.oz + ref.tz * d.size, d.size));
}

/** Decides whether level-n cell `cell` splits (rules in the header); claims the children's tile if it does. */
function trySplit(ws: Workspace, input: SelectInput, ranges: number[], n: number, cell: number, stamp: number): boolean {
  const L = ws.levels[n];
  if (!(L.dist[cell] < ranges[n + 1])) return false;
  const ix = cell % L.cols;
  const iz = (cell - ix) / L.cols;
  // Children's data must exist (no level 5 without level-3 data).
  const childLevel = dataLevelFor(n + 1);
  const childCell = dataCell(ws, childLevel, n, ix, iz);
  const cd = ws.data[childLevel];
  if (!cd.exists[childCell]) return false;
  // All eight neighbours exist at this level, and neither they nor this node are fading in.
  if (fadeOf(ws, L.born[cell]) > 0) return false;
  for (let k = 0; k < 8; k++) {
    const nx = ix + DIRS[k][0];
    const nz = iz + DIRS[k][1];
    if (nx < 0 || nz < 0 || nx >= L.cols || nz >= L.rows) continue;
    const nb = nz * L.cols + nx;
    if (L.mark[nb] !== stamp || fadeOf(ws, L.born[nb]) > 0) return false;
  }
  // In view (the box grown by one node, so the neighbours of everything visible refine with it).
  const x0 = ws.ox + ix * L.size;
  const z0 = ws.oz + iz * L.size;
  ws.boxMin[0] = x0 - L.size; ws.boxMin[2] = z0 - L.size;
  ws.boxMax[0] = x0 + 2 * L.size; ws.boxMax[2] = z0 + 2 * L.size;
  boxHeights(ws, dataLevelFor(n), dataLevelFor(n + 1), ws.boxMin[0], ws.boxMin[2], ws.boxMax[0], ws.boxMax[2]);
  if (!input.inFrustum(ws.boxMin, ws.boxMax)) return false;
  // The node's own data (the children's parent data) must be resident; level-0 tiles may still be loading.
  const ownLevel = dataLevelFor(n);
  if (!input.resident(refOf(ws, ownLevel, dataCell(ws, ownLevel, n, ix, iz)))) return false;
  // The children's tile: resident and within capacity, else wanted (if it fits).
  if (cd.mark[childCell] === stamp) return cd.role[childCell] === IN_USE && input.resident(refOf(ws, childLevel, childCell));
  if (ws.budget + 1 > input.capacity) return false;
  const ref = refOf(ws, childLevel, childCell);
  cd.mark[childCell] = stamp;
  ws.budget++;
  if (input.resident(ref)) {
    cd.role[childCell] = IN_USE;
    ws.inUse.push(ref);
    return true;
  }
  cd.role[childCell] = WANTED;
  wantTile(ws, ref);
  return false;
}

function maskRef(ws: Workspace, n: number, ix: number, iz: number): TileRef | null {
  const level = maskLevelFor(n);
  if (level >= MASK_LEVELS) return null;
  const cell = dataCell(ws, level, n, ix, iz);
  return ws.data[level].hasMask[cell] ? refOf(ws, level, cell) : null;
}

function makeNode(ws: Workspace, n: number, cell: number, stamp: number): NodeSel {
  const L = ws.levels[n];
  const ix = cell % L.cols;
  const iz = (cell - ix) / L.cols;
  const dl = dataLevelFor(n);
  const pn = n > 0 ? n - 1 : 0;
  const pl = dataLevelFor(pn);
  const pix = n > 0 ? ix >> 1 : ix;
  const piz = n > 0 ? iz >> 1 : iz;
  // Sides N, E, S, W into edgeMorph, corners NE, SE, SW, NW into cornerMorph (written straight in: no list between).
  const edgeMorph: [number, number, number, number] = [0, 0, 0, 0];
  const cornerMorph: [number, number, number, number] = [0, 0, 0, 0];
  let mapEdge = 0;
  for (let k = 0; k < 8; k++) {
    const nx = ix + DIRS[k][0];
    const nz = iz + DIRS[k][1];
    if (nx < 0 || nz < 0 || nx >= L.cols || nz >= L.rows) {
      if (k < 4) mapEdge |= 1 << k;
      continue;
    }
    const nb = nz * L.cols + nx;
    const m = L.mark[nb] !== stamp ? 1                              // coarser
      : !L.split[nb] ? fadeOf(ws, L.born[nb]) : 0;                  // same level: its fade
    if (k < 4) edgeMorph[k] = m;
    else cornerMorph[k - 4] = m;
  }
  return {
    n, ix, iz, x0: ws.ox + ix * L.size, z0: ws.oz + iz * L.size, size: L.size,
    data: refOf(ws, dl, dataCell(ws, dl, n, ix, iz)),
    parentData: refOf(ws, pl, dataCell(ws, pl, pn, pix, piz)),
    mask: maskRef(ws, n, ix, iz),
    parentMask: maskRef(ws, pn, pix, piz),
    edgeMorph,
    cornerMorph,
    mapEdge,
    bornAt: L.born[cell],
  };
}

/**
 * The nodes to draw for this frame. Deterministic for the same input and `previous`; bornAt carries over from
 * `previous` for nodes that stay drawable (a node that reappears because its children merged gets BORN_SETTLED: it is
 * exactly what they showed). Splits are decided level by level, nearest node first; `capacity` bounds the tiles in use
 * plus the tiles wanted.
 */
export function selectNodes(input: SelectInput, previous?: Selection): Selection {
  const { index, meta, eye } = input;
  const ws = workspaceFor(index);
  const stamp = ++ws.stamp;
  let ranges = ws.ranges.get(input.lodD0);
  if (!ranges) {
    ranges = lodRanges(input.lodD0);
    ws.ranges.set(input.lodD0, ranges);
  }
  ws.ox = -(meta.W * meta.mPerPx) / 2;
  ws.oz = -(meta.H * meta.mPerPx) / 2;
  ws.eye = eye;
  ws.lift = Math.max(0, eye.y - ws.maxY, ws.minY - eye.y);
  ws.now = input.now;
  ws.fades = !input.still && previous !== undefined;
  ws.budget = 0;
  ws.inUse = [];
  ws.wanted = [];
  ws.wantDist.length = 0;
  ws.drawn.length = 0;
  if (ws.fades) markPrevious(ws, previous!, stamp);

  const L0 = ws.levels[0];
  const maxLevel = Math.min(input.maxLevel ?? RENDER_LEVELS - 1, RENDER_LEVELS - 1);
  for (const L of ws.levels) L.count = 0;
  for (let cell = 0; cell < L0.cols * L0.rows; cell++) {
    addCell(ws, 0, cell, stamp);
    useTile(ws, input, 0, cell, stamp);
  }
  for (let n = 0; n < RENDER_LEVELS; n++) {
    const L = ws.levels[n];
    sortQueue(L);
    for (let q = 0; q < L.count; q++) {
      const cell = L.queue[q];
      if (n < maxLevel && trySplit(ws, input, ranges, n, cell, stamp)) {
        L.split[cell] = 1;
        const C = ws.levels[n + 1];
        const ix = cell % L.cols;
        const iz = (cell - ix) / L.cols;
        for (let k = 0; k < 4; k++) addCell(ws, n + 1, (2 * iz + (k >> 1)) * C.cols + 2 * ix + (k & 1), stamp);
      } else {
        ws.drawn.push(n, cell);
      }
    }
  }

  const nodes: NodeSel[] = [];
  for (let i = 0; i < ws.drawn.length; i += 2) nodes.push(makeNode(ws, ws.drawn[i], ws.drawn[i + 1], stamp));

  // Wanted tiles nearest first (ties: level, tz, tx).
  const wanted = ws.wanted;
  const dist = ws.wantDist;
  for (let i = 1; i < wanted.length; i++) {
    const r = wanted[i];
    const d = dist[i];
    let j = i - 1;
    while (j >= 0 && (dist[j] > d || (dist[j] === d && (wanted[j].level > r.level || (wanted[j].level === r.level
      && (wanted[j].tz > r.tz || (wanted[j].tz === r.tz && wanted[j].tx > r.tx))))))) {
      wanted[j + 1] = wanted[j];
      dist[j + 1] = dist[j];
      j--;
    }
    wanted[j + 1] = r;
    dist[j + 1] = d;
  }
  return { nodes, wanted, layersNeeded: ws.inUse.length, inUse: ws.inUse, eyeLift: ws.lift };
}

// ---------------------------------------------------------------------------------------------- morph and heights

const clamp01 = (v: number) => (v > 0 ? (v < 1 ? v : 1) : 0);

/**
 * Morph of the grid vertex at (x, z) (its unmorphed position) of a node: max(distance morph, coarser-neighbour ramps,
 * fade). `eyeLift` is the selection's (Selection.eyeLift); `now` in seconds, on the clock the selection was made with.
 * gridCells does not enter the morph; it is part of the signature so the CPU mirror and the shader take the same inputs.
 */
export function vertexMorph(node: NodeSel, x: number, z: number, eye: { x: number; y: number; z: number }, ranges: number[],
  _gridCells: number, now: number, eyeLift: number): number {
  const r = ranges[node.n];
  const s = morphStart(node.n, ranges);
  const dx = Math.abs(x - eye.x);
  const dz = Math.abs(z - eye.z);
  const h = dx > dz ? dx : dz;
  let m = clamp01((Math.sqrt(h * h + eyeLift * eyeLift) - s) / (r - s));
  const w = edgeRamp(node.n, ranges);
  const tn = (z - node.z0) / w;
  const te = (node.x0 + node.size - x) / w;
  const ts = (node.z0 + node.size - z) / w;
  const tw = (x - node.x0) / w;
  // (Indexed, not destructured: this runs tens of thousands of times a frame, and a destructuring allocates.)
  const e = node.edgeMorph;
  const k = node.cornerMorph;
  m = Math.max(m, e[0] * clamp01(1 - tn), e[1] * clamp01(1 - te), e[2] * clamp01(1 - ts), e[3] * clamp01(1 - tw),
    k[0] * clamp01(1 - Math.max(te, tn)), k[1] * clamp01(1 - Math.max(te, ts)), k[2] * clamp01(1 - Math.max(tw, ts)),
    k[3] * clamp01(1 - Math.max(tw, tn)));
  m = Math.max(m, clamp01(1 - (now - node.bornAt) / FADE_SECONDS));
  return m;
}

/** Bilinear height in metres of a tile at world (x, z); originX/Z is the map's north-west corner. */
function tileHeight(t: Uint16Array, ref: TileRef, originX: number, originZ: number, x: number, z: number): number {
  const s = levelSpacing(ref.level);
  const ts = tileSize(ref.level);
  const fc = (x - (originX + ref.tx * ts)) / s;
  const fr = (z - (originZ + ref.tz * ts)) / s;
  const c = fc < 0 ? 0 : fc >= 255 ? 255 : Math.floor(fc);
  const r = fr < 0 ? 0 : fr >= 255 ? 255 : Math.floor(fr);
  const u = fc - c;
  const v = fr - r;
  const i = (r + 1) * 259 + c + 1;
  const top = t[i] + (t[i + 1] - t[i]) * u;
  const bottom = t[i + 259] + (t[i + 260] - t[i + 259]) * u;
  return (top + (bottom - top) * v) / 10;
}

// Scratch for nodeHeightAt: a 4 x 4 block of morphed vertices (x, z, height).
const VX = new Float64Array(16);
const VZ = new Float64Array(16);
const VH = new Float64Array(16);

/** Morphs grid vertex (i, j) of a node into scratch slot k. */
function morphVertex(node: NodeSel, i: number, j: number, k: number, c: number, eye: { x: number; y: number; z: number },
  ranges: number[], gridCells: number, now: number, eyeLift: number, dataT: Uint16Array, parentT: Uint16Array): void {
  const originX = node.x0 - node.ix * node.size;
  const originZ = node.z0 - node.iz * node.size;
  const gx = node.x0 + i * c;
  const gz = node.z0 + j * c;
  const m = vertexMorph(node, gx, gz, eye, ranges, gridCells, now, eyeLift);
  const px = i & 1 ? gx - m * c : gx;
  const pz = j & 1 ? gz - m * c : gz;
  // The heights blend by the morph where the vertex now is, so vertices that coincide have the same height.
  const mh = px === gx && pz === gz ? m : vertexMorph(node, px, pz, eye, ranges, gridCells, now, eyeLift);
  const hd = tileHeight(dataT, node.data, originX, originZ, px, pz);
  const hp = tileHeight(parentT, node.parentData, originX, originZ, px, pz);
  VX[k] = px;
  VZ[k] = pz;
  VH[k] = hd + (hp - hd) * mh;
}

/**
 * The surface of one node at (x, z), as the vertex shader draws it: grid vertices morphed by vertexMorph, heights
 * mix(h(data), h(parentData), m') at the morphed position p', with m' = vertexMorph at p' (not at the unmorphed
 * position: a vertex collapsed onto its even neighbour then has that neighbour's height, so the surface is a single-valued
 * function of position and has no vertical steps where the morph reaches 1 inside a node), each cell split along the diagonal from its north-west to its
 * south-east corner, linear within each triangle. On the node's boundary it is the boundary polyline, which is what the
 * neighbour shares. NaN outside the
 * node or if a tile is missing. gridCells must be even (odd vertices morph onto even ones).
 */
export function nodeHeightAt(node: NodeSel, x: number, z: number, eye: { x: number; y: number; z: number },
  ranges: number[], gridCells: number, now: number, tile: (ref: TileRef) => Uint16Array | null, eyeLift: number): number {
  const g = gridCells;
  if (!(g > 0 && g % 2 === 0)) throw new RangeError(`gridCells must be even (got ${g})`);
  const c = node.size / g;
  const u = (x - node.x0) / c;
  const v = (z - node.z0) / c;
  if (!(u >= 0 && v >= 0 && u <= g && v <= g)) return NaN;
  const dataT = tile(node.data);
  const parentT = tile(node.parentData);
  if (!dataT || !parentT) return NaN;
  const ci = Math.min(Math.floor(u), g - 1);
  const cj = Math.min(Math.floor(v), g - 1);
  if (u === 0 || u === g || v === 0 || v === g) {
    // Boundary: walk the edge's vertices (only the along-edge coordinate morphs there).
    const alongX = v === 0 || v === g;
    const fixed = alongX ? v : u;
    const t0 = Math.max((alongX ? ci : cj) - 1, 0);
    const t1 = Math.min((alongX ? ci : cj) + 2, g);
    for (let t = t0; t <= t1; t++) {
      morphVertex(node, alongX ? t : fixed, alongX ? fixed : t, t - t0, c, eye, ranges, g, now, eyeLift, dataT, parentT);
    }
    const P = alongX ? VX : VZ;
    const q = alongX ? x : z;
    for (let k = 0; k < t1 - t0; k++) {
      if (P[k + 1] > P[k] && q >= P[k] && q <= P[k + 1]) return VH[k] + ((VH[k + 1] - VH[k]) * (q - P[k])) / (P[k + 1] - P[k]);
    }
    for (let k = 0; k <= t1 - t0; k++) if (P[k] === q) return VH[k];
    return NaN;
  }
  // Morphed vertices only move towards lower indices, by at most one cell: the triangle holding (x, z) belongs to one
  // of the cells [ci − 1, ci + 1] x [cj − 1, cj + 1].
  const i0 = Math.max(ci - 1, 0);
  const j0 = Math.max(cj - 1, 0);
  const i1 = Math.min(ci + 2, g);
  const j1 = Math.min(cj + 2, g);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      morphVertex(node, i, j, (j - j0) * 4 + (i - i0), c, eye, ranges, g, now, eyeLift, dataT, parentT);
    }
  }
  const eps = 1e-9;
  for (let j = cj - 1; j <= cj + 1; j++) {
    if (j < 0 || j >= g) continue;
    for (let i = ci - 1; i <= ci + 1; i++) {
      if (i < 0 || i >= g) continue;
      const a = (j - j0) * 4 + (i - i0);   // north-west corner; b north-east, d south-east, e south-west
      const b = a + 1;
      const d = a + 5;
      const e = a + 4;
      const h1 = barycentric(a, b, d, x, z, eps);
      if (!Number.isNaN(h1)) return h1;
      const h2 = barycentric(a, d, e, x, z, eps);
      if (!Number.isNaN(h2)) return h2;
    }
  }
  return NaN;
}

/** Height at (x, z) interpolated in triangle (p, q, r) of the scratch block, or NaN if outside or degenerate. */
function barycentric(p: number, q: number, r: number, x: number, z: number, eps: number): number {
  const ax = VX[p];
  const az = VZ[p];
  const e1x = VX[q] - ax;
  const e1z = VZ[q] - az;
  const e2x = VX[r] - ax;
  const e2z = VZ[r] - az;
  const det = e1x * e2z - e2x * e1z;
  const scale = e1x * e1x + e1z * e1z + e2x * e2x + e2z * e2z;
  if (!(Math.abs(det) > 1e-12 * scale)) return NaN;
  const px = x - ax;
  const pz = z - az;
  const s = (px * e2z - e2x * pz) / det;
  const t = (e1x * pz - px * e1z) / det;
  if (s < -eps || t < -eps || s + t > 1 + eps) return NaN;
  return VH[p] + (VH[q] - VH[p]) * s + (VH[r] - VH[p]) * t;
}

/** CPU mirror of the vertex shader: the drawn surface at (x, z) (NaN outside the map or where a tile is missing). */
export function renderedHeightAt(sel: Selection, x: number, z: number, eye: { x: number; y: number; z: number },
  ranges: number[], gridCells: number, now: number, tile: (ref: TileRef) => Uint16Array | null): number {
  for (const node of sel.nodes) {
    if (x >= node.x0 && z >= node.z0 && x <= node.x0 + node.size && z <= node.z0 + node.size) {
      return nodeHeightAt(node, x, z, eye, ranges, gridCells, now, tile, sel.eyeLift);
    }
  }
  return NaN;
}

// ---------------------------------------------------------------------------------------------- surface tokens

/** A node's stamp: what of the surface it draws can change without its stamp changing (the eye's distance morph). */
interface Stamped {
  node: NodeSel; stamp: number;
  /** Renewed with its stamp, and whenever the eye moves: the token where the surface moves with the eye. */
  moving: number;
  /** Both its tiles are at hand (else the surface is NaN all over it). */
  complete: boolean;
  /** It, or a neighbour's ramp towards it, is fading: its surface changes with time alone. */
  fading: boolean;
}

/**
 * Which parts of the drawn surface (renderedHeightAt) can have changed from one selection to the next, for whatever stands
 * on it (the lifts' models sink to it, liftView.ts): token(x, z) is equal in two frames only where the surface there is
 * the same in both. A node keeps its stamp while its tiles, its edge and corner morphs and its fade stay as they were
 * (the same tiles at hand, no fade running) and the ranges and grid do not change; within it, a point's surface also
 * depends on the eye, through the distance morph of the grid vertices round it, except where that morph is 0 or 1 all
 * round it (nearer than the morph's start or beyond the range): there the token is the node's stamp and which of the
 * two; elsewhere the token is new every update. So the tile arriving, a split or a merge (a change of level), a fade
 * and the morph as the eye moves each give a new token, and an eye that moves without changing the surface under a point
 * does not.
 */
export class SurfaceStamps {
  private stamps = new Map<number, Stamped>();
  private previous = new Map<number, Stamped>();
  private next = 1;
  private settings = '';
  private eye = { x: NaN, y: NaN, z: NaN };
  private eyeLift = 0;
  private ranges: number[] = [];
  private gridCells = 2;
  private originX = 0;
  private originZ = 0;
  private any = false;

  /**
   * Takes a frame's selection, as renderedHeightAt reads it: the eye, ranges and grid, the clock (`now`, for fades) and
   * which tiles are at hand (`has`, as the tile getter it reads).
   */
  update(sel: Selection, eye: { x: number; y: number; z: number }, ranges: number[], gridCells: number, now: number,
    has: (ref: TileRef) => boolean): void {
    const settings = `${ranges.join(' ')} ${gridCells}`;
    if (settings !== this.settings) {
      this.settings = settings;
      this.stamps.clear();
    }
    const old = this.stamps;
    const stamps = this.previous;
    stamps.clear();
    const moved = eye.x !== this.eye.x || eye.y !== this.eye.y || eye.z !== this.eye.z || sel.eyeLift !== this.eyeLift;
    for (const node of sel.nodes) {
      const key = nodeKey(node.n, node.ix, node.iz);
      const complete = has(node.data) && has(node.parentData);
      const fading = node.bornAt !== BORN_SETTLED && now - node.bornAt < FADE_SECONDS || partial(node.edgeMorph) || partial(node.cornerMorph);
      const was = old.get(key);
      if (was && was.complete === complete && !was.fading && !fading && sameRef(was.node.data, node.data)
        && sameRef(was.node.parentData, node.parentData) && same4(was.node.edgeMorph, node.edgeMorph)
        && same4(was.node.cornerMorph, node.cornerMorph)) {
        was.node = node;
        if (moved) was.moving = this.next++;
        stamps.set(key, was);
        continue;
      }
      const s = was ?? { node, stamp: 0, moving: 0, complete, fading };
      s.node = node;
      s.stamp = this.next++;
      s.moving = this.next++;
      s.complete = complete;
      s.fading = fading;
      stamps.set(key, s);
    }
    this.previous = old;
    this.stamps = stamps;
    this.eye.x = eye.x;
    this.eye.y = eye.y;
    this.eye.z = eye.z;
    this.eyeLift = sel.eyeLift;
    this.ranges = ranges;
    this.gridCells = gridCells;
    this.any = sel.nodes.length > 0;
    if (this.any) {
      const n = sel.nodes[0];
      this.originX = n.x0 - n.ix * n.size;
      this.originZ = n.z0 - n.iz * n.size;
    }
  }

  /**
   * The token of the drawn surface at (x, z): equal to one taken at an earlier update only if the surface there is the
   * same now. Positive while it is fixed by its node (the node's stamp, and whether the morph round it is 0 or 1);
   * negative where it moves with the eye (new whenever the eye moves or the node changes), or where the node fades or
   * is not found (new whenever anything changed).
   */
  token(x: number, z: number): number {
    // New whenever anything changed (every change hands out a stamp), and never a stamp's. (Every token is a whole
    // number: a fractional one would be boxed in a heap number at every call.)
    const fresh = -(4 * this.next + 2);
    if (!this.any) return fresh;
    let s: Stamped | undefined;
    for (let n = 0; n < RENDER_LEVELS && !s; n++) {
      const size = NODE0 / 2 ** n;
      s = this.stamps.get(nodeKey(n, Math.floor((x - this.originX) / size), Math.floor((z - this.originZ) / size)));
    }
    if (!s || s.fading) return fresh;
    const node = s.node;
    // The grid vertices whose morph enters the surface at (x, z) lie within three cells of it (nodeHeightAt).
    const c = (3 * node.size) / this.gridCells;
    const hMin = Math.max(gap(this.eye.x, x - c, x + c), gap(this.eye.z, z - c, z + c));
    const hMax = Math.max(Math.abs(this.eye.x - (x - c)), Math.abs(this.eye.x - (x + c)), Math.abs(this.eye.z - (z - c)), Math.abs(this.eye.z - (z + c)));
    const lift2 = this.eyeLift * this.eyeLift;
    const dMin = Math.sqrt(hMin * hMin + lift2);
    const dMax = Math.sqrt(hMax * hMax + lift2);
    // Morph 0 all round (nearer than its start), or 1 all round (beyond the range): the eye does not enter.
    if (dMax <= morphStart(node.n, this.ranges)) return 4 * s.stamp;
    if (dMin >= this.ranges[node.n]) return 4 * s.stamp + 1;
    return -4 * s.moving;
  }
}

/** A node's key by level and cell (cells per side stay well under 4096 at every level). */
function nodeKey(n: number, ix: number, iz: number): number {
  return (n * 4096 + (iz & 4095)) * 4096 + (ix & 4095);
}
const sameRef = (a: TileRef, b: TileRef): boolean => a.level === b.level && a.tx === b.tx && a.tz === b.tz;
const same4 = (a: number[], b: number[]): boolean => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
/** Whether a ramp is part-way (a neighbour fading in): it changes with time. */
const partial = (m: number[]): boolean => (m[0] > 0 && m[0] < 1) || (m[1] > 0 && m[1] < 1) || (m[2] > 0 && m[2] < 1) || (m[3] > 0 && m[3] < 1);
/** Distance from v to the interval [lo, hi] (0 inside). */
const gap = (v: number, lo: number, hi: number): number => (v < lo ? lo - v : v > hi ? v - hi : 0);
