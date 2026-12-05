/**
 * The forest as drawn: the baked trees (trees/{tx}_{tz}.bin, 4 million of them) shown with the tree models of
 * trees/treeAssets.ts, thinned with distance (thinning.ts) and handed over to the terrain's far tint.
 *
 * What is drawn. The map is cut into cells of CELL_M (8 x 8 per chunk). Each frame the cells near enough and in view
 * (their box, grown by CELL_VIEW_MARGIN_M for the shadows trees just off screen cast into it) are chosen, nearest first,
 * and each takes the prefix of its trees (in their chunk's order, an even thinning) that can show at its nearest point:
 * the share of chunkShare at the tree's distance from the eye, which a tree's rank turns into a screen-door opacity
 * (treeOpacity). Every tree chosen is an instance of the far set, a cell's trees in pages of PAGE slots, so a moving
 * camera only writes the pages that change and never rebuilds the buffer (a page given up takes the last page's
 * place). When the pages of the cells in view would pass the quality's treeCap, the distance the trees reach
 * (`reach`, treeDistance at most) comes in until they fit, eased so the ring where trees end moves smoothly.
 *
 * How a tree is drawn (its mesh, the bare tree's pruned mesh, a near or a far card) comes from levels.ts
 * planTreeLevels alone, as treeAssets.ts asks: each frame it plans over the trees larger on screen than MIN_PLAN_PX
 * (the smallest size any of its bands reaches; smaller trees are far cards whatever the plan), their size multiplied
 * by their opacity, and treeLevels gives each its windows. The far set holds every tree chosen; the near set and one
 * set per mesh variant (the pruned mesh's included) are refilled each frame with the trees the plan gives them.
 *
 * One dither. The shaders (FOREST_HOOK) work each tree's opacity out again from its rank, its distance from the eye
 * and its cell's arrival (cellAlpha): opacity = treeOpacity(rank, share at its distance) x arrival. A tree's windows
 * are scaled by it, so its levels and its fade are one screen-door pattern: the pixels whose dither is below the
 * opacity, split between its levels. In the shadow pass a tree shrinks about its base by its opacity instead. The
 * terrain's tint (terrainMaterial.ts) reads the same distance, reach and arrival, so trees fading out and tint fading
 * in add up to the same forest.
 *
 * Arrival. A cell fades in over ARRIVAL_S when its trees can first be drawn (its chunk loaded, the tree assets
 * prepared) and when it comes into view; a quality change fades every cell out, swaps the assets and fades them in
 * again. Sizes on screen times opacity, as the planner gets them, so trees fading in move up through the levels with
 * cross-fades, never jumping from card to mesh.
 *
 * Seating. The bake stores each trunk base on the finest terrain (formats.ts); farther off the terrain is drawn on a
 * coarser grid (cdlod.ts: 10 m nodes' grids out to the third level's range, then 20 m, then 40 m, each morphing into
 * the next), up to several metres above or below. Each tree carries the coarse surface's height under it on the 20 m
 * and 40 m grids (from the map's height grid, `ground`, when the chunk is prepared, packed into instanceColor.b), and
 * the shaders seat it on the surface drawn at its distance, morphing as the terrain does (seatGlsl).
 *
 * Loading. Nothing waits for the trees: the tree index, the chunks near the eye (chooseChunks, CHUNK_CONCURRENCY at a
 * time, nearest first) and the tree assets load in the background (the assets in a Worker), then prepare() runs a
 * step each frame. If the assets cannot be loaded or compiled, the forest draws no trees and the tint stands in.
 */
import {
  DataTexture, Frustum, Group, InstancedBufferAttribute, InstancedMesh, Matrix4, NearestFilter, RedFormat, Box3,
  UnsignedByteType, Vector3, Vector4, type BufferAttribute, type PerspectiveCamera, type Scene,
  type WebGLRenderer,
} from 'three';
import { CHUNK_SIZE, type MapMeta, type TreeIndex } from '../data/formats';
import { fetchTreeChunk, loadTreeIndex, type TreeChunk } from '../data/load';
import { QUALITY, type Quality } from '../quality';
import { lodRanges, morphStart } from '../terrain/cdlod';
import { chooseChunks, chunkShare, FULL_SHARE_DISTANCE, RANK_BAND, takeOf, treeOpacity } from './thinning';
import {
  planTreeLevels, treeLevels, treeMiddleMinPx, TREE_MIDDLE_BAND, TREE_MIDDLE_STEEP_PX, TREE_NEAR_BAND, TREE_NEAR_SHARE,
  TREE_PLAN_EASE, TREE_SWAP_BAND, TREE_SWAP_MIN_PX, type TreeCandidate, type TreeLevelState,
} from './trees/levels';
import { TREE_PLANS, type TreePlan } from './trees/textureMemory';
import { loadTreeAssets, type TreeAssets } from './trees/treeAssets';
import type { TreeShaderHook } from './trees/treeMaterials';
import { IMPOSTOR_TRIANGLES, TREE_VARIANTS } from './trees/variants';

/** Snow on the trees (treeMaterials.ts uTreeSnow: 0 green, 1 laden). A later stage drives it. */
export const TREE_SNOW = 0.5;

/** Cells the forest chooses and fades trees by, in metres: 8 x 8 per chunk. */
export const CELL_M = CHUNK_SIZE / 8;
/** Far-set slots per page. */
export const PAGE = 32;
/** A cell is chosen while its box, grown by this, meets the view: the trees just off screen cast into it. */
export const CELL_VIEW_MARGIN_M = 100;
/** Seconds over which a cell's trees fade in (or all fade out, for a quality change). */
export const ARRIVAL_S = 1;
/** Of the treeCap, the share the reach eases towards; the cap itself holds at once. */
const CAP_SOFT = 0.85;
/** How fast the reach moves towards what the cap allows, in log distance a second. */
const REACH_EASE = 0.35;
/** The reach never comes in closer than this (m). */
const MIN_REACH_M = 300;
/** Chunks loaded at once, and the most trees kept in memory (whole chunks, nearest first). */
const CHUNK_CONCURRENCY = 3;
const RESIDENT_TREES = 600_000;
/** A chunk that fails to load is tried this many times in all. */
const CHUNK_TRIES = 4;

/**
 * Below this size on screen (px) every tree is a far card whatever the plan: the bottom of the lowest band any
 * boundary can reach (the bare tree's near band, TREE_NEAR_SHARE of its smallest middle size).
 */
export const MIN_PLAN_PX = Math.floor(Math.min(
  TREE_SWAP_MIN_PX * (1 - TREE_SWAP_BAND),
  TREE_MIDDLE_STEEP_PX * TREE_MIDDLE_BAND[0],
  TREE_NEAR_SHARE * TREE_MIDDLE_STEEP_PX * (1 - TREE_NEAR_BAND),
));

/** Bare (leafless broadleaf) trees: at most this share at or below BARE_LOW_M, falling linearly to none at BARE_HIGH_M. */
export const BARE_SHARE = 0.15;
export const BARE_LOW_M = 800;
export const BARE_HIGH_M = 1300;
/**
 * Crown width. The models' crowns reach crownRadius (0.33–0.44) of their height from the axis; drawn at that they would
 * be twice the bake's spacing. A tree is drawn with its crown CROWN_PER_HEIGHT of its height from the axis, at most
 * CROWN_MAX_M, then ± GIRTH_SPREAD by a stable hash: chosen in pictures, so that a forest reads closed from 400 m and
 * close up the trees stand apart. That is wider than the 3 m the bake kept trunks clear of snow paint for (formats.ts):
 * the lowest boughs of the largest trees reach up to a few metres over a piste's edge.
 */
export const CROWN_PER_HEIGHT = 0.33;
export const CROWN_MAX_M = 6.5;
export const GIRTH_SPREAD = 0.12;

/** The bare share at a trunk base this high above sea level. */
export function bareShare(y: number): number {
  return BARE_SHARE * Math.min(Math.max((BARE_HIGH_M - y) / (BARE_HIGH_M - BARE_LOW_M), 0), 1);
}

/** Stable hashes of a tree from where it stands (its stored centimetre-ish position): three numbers in [0, 1). */
export function treeHashes(x: number, z: number): [number, number, number] {
  const qx = Math.round(x * 50) | 0;
  const qz = Math.round(z * 50) | 0;
  let h = Math.imul(qx, 0x27d4eb2d) ^ Math.imul(qz, 0x165667b1);
  const out: number[] = [];
  for (let k = 0; k < 3; k++) {
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) + k * 0x9e3779b9;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
    out.push((h >>> 0) / 4294967296);
  }
  return out as [number, number, number];
}

/** Which variant (an index into TREE_VARIANTS) a tree is under a plan: a bare tree by height and hash, else a spruce. */
export function treeVariant(plan: TreePlan, y: number, hashA: number): number {
  const spruces = plan.impostors.filter((v) => TREE_VARIANTS[v].kind === 'spruce');
  const bare = plan.impostors.find((v) => TREE_VARIANTS[v].kind === 'bare');
  const p = bareShare(y);
  if (bare !== undefined && hashA < p) return bare;
  // The rest of [p, 1) spread over the spruces.
  const u = p < 1 ? (hashA - p) / (1 - p) : 0;
  return spruces[Math.min(spruces.length - 1, Math.floor(u * spruces.length))];
}

/** The girth (x and z scale over the height) of a tree of height h, crown radius crownR (in heights), girth hash u. */
export function treeGirth(h: number, crownR: number, u: number): number {
  const radius = Math.min(CROWN_PER_HEIGHT * h, CROWN_MAX_M) * (1 + GIRTH_SPREAD * (2 * u - 1));
  return radius / (crownR * h);
}

/** The coarse terrain grids trees are seated on (m): the drawn grids of render levels 4 and 3 (cdlod.ts). */
export const SEAT_GRIDS = [20, 40] as const;
/** Seat offsets are stored in steps of 1 / SEAT_STEPS m, within ± SEAT_MAX_M, two to a float. */
const SEAT_STEPS = 20;
const SEAT_MAX_M = 25;
const SEAT_ZERO = SEAT_MAX_M * SEAT_STEPS;
const SEAT_BASE = 2 * SEAT_ZERO + 1;

/**
 * The vertices of a grid of spacing s over a chunk whose north-west corner is (x0, z0) (on the map's grid lines), and its
 * height at (x, z) in the chunk, split as the terrain's quads are.
 */
class ChunkGrid {
  private readonly n: number;
  private readonly h: Float32Array;
  constructor(ground: (x: number, z: number) => number, readonly s: number, readonly x0: number, readonly z0: number) {
    this.n = CHUNK_SIZE / s + 1;
    this.h = new Float32Array(this.n * this.n);
    for (let j = 0; j < this.n; j++) for (let i = 0; i < this.n; i++) this.h[j * this.n + i] = ground(x0 + i * s, z0 + j * s);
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

/** The two seat offsets (m: coarse surface minus the finest) packed into one float, exact in a float32. */
export function packSeat(o20: number, o40: number): number {
  const q = (o: number) => Math.round(Math.min(Math.max(o, -SEAT_MAX_M), SEAT_MAX_M) * SEAT_STEPS) + SEAT_ZERO;
  return q(o20) * SEAT_BASE + q(o40);
}
export function unpackSeat(p: number): [number, number] {
  const a = Math.floor((p + 0.5) / SEAT_BASE);
  return [(a - SEAT_ZERO) / SEAT_STEPS, (p - a * SEAT_BASE - SEAT_ZERO) / SEAT_STEPS];
}

/**
 * The seat's morph constants for a finest LOD range lodD0: (morph start, 1 / morph width) of render level 5 (whose
 * nodes' 10 m grids morph into the 20 m one) and of level 4 (20 m into 40 m).
 */
export function seatMorph(lodD0: number): Vector4 {
  const r = lodRanges(lodD0);
  const s5 = morphStart(5, r);
  const s4 = morphStart(4, r);
  return new Vector4(s5, 1 / (r[5] - s5), s4, 1 / (r[4] - s4));
}

/** The uniforms the forest shares with the terrain's tint (terrainMaterial.ts) and its own trees' shaders. */
export interface ForestTint {
  /** Per cell (row-major from the north-west, CELL_M square), how far its trees have arrived, 0 to 1 (R8). */
  cellAlpha: { value: DataTexture };
  /** West x, north z of the cell grid, 1 / CELL_M, the grid's columns. */
  cells: { value: Vector4 };
  /** The share's full distance (FULL_SHARE_DISTANCE of the reach), the reach, 1 + RANK_BAND, RANK_BAND. */
  fade: { value: Vector4 };
  /** The eye the distances are measured from. */
  eye: { value: Vector3 };
}

/** The forest's part of the trees' shaders: each tree's opacity, its windows scaled by it (see the header). */
export function forestHook(tint: ForestTint, seat: { value: Vector4 }, lift: { value: number }): TreeShaderHook {
  return {
    key: '-forest2',
    uniforms: { uForestCellAlpha: tint.cellAlpha, uForestCells: tint.cells, uForestFade: tint.fade, uForestEye: tint.eye,
      uForestSeat: seat, uForestLift: lift },
    pars: /* glsl */ `
uniform sampler2D uForestCellAlpha;
uniform vec4 uForestCells;
uniform vec4 uForestFade;
uniform vec3 uForestEye;
uniform vec4 uForestSeat;
uniform float uForestLift;`,
    vertex: /* glsl */ `
{
  vec3 forestBase = treeWorld()[3].xyz;
  #ifdef USE_INSTANCING_COLOR
    float forestRank = instanceColor.r;
  #else
    float forestRank = 0.0;
  #endif
  ivec2 forestCell = ivec2(floor((forestBase.xz - uForestCells.xy) * uForestCells.z));
  float forestArrived = texelFetch(uForestCellAlpha, clamp(forestCell, ivec2(0), textureSize(uForestCellAlpha, 0) - 1), 0).r;
  float forestShare = 1.0 - smoothstep(uForestFade.x, uForestFade.y, distance(forestBase, uForestEye));
  float forestOpacity = clamp((forestShare * uForestFade.z - forestRank) / uForestFade.w, 0.0, 1.0) * forestArrived;
  #ifdef STANDARD
    // The view (the tree materials are MeshStandardMaterials): the windows.
    vTreeWindow *= forestOpacity;
    if (forestOpacity <= 0.0) transformed = vec3(0.0);
  #else
    // The shadow pass (a MeshDepthMaterial): the tree shrinks about its base.
    transformed *= forestOpacity;
  #endif
  #ifdef USE_INSTANCING_COLOR
    // Seated on the surface drawn at its distance: the LOD distance and morphs of cdlod.ts vertexMorph.
    float forestPacked = instanceColor.b;
    float forestHi = floor((forestPacked + 0.5) / ${SEAT_BASE.toFixed(1)});
    vec2 forestSeats = (vec2(forestHi, forestPacked - forestHi * ${SEAT_BASE.toFixed(1)}) - ${SEAT_ZERO.toFixed(1)}) / ${SEAT_STEPS.toFixed(1)};
    vec2 forestAway = abs(forestBase.xz - uForestEye.xz);
    float forestLod = length(vec2(max(forestAway.x, forestAway.y), uForestLift));
    float forestM5 = clamp((forestLod - uForestSeat.x) * uForestSeat.y, 0.0, 1.0);
    float forestM4 = clamp((forestLod - uForestSeat.z) * uForestSeat.w, 0.0, 1.0);
    transformed.y += mix(forestSeats.x * forestM5, forestSeats.y, forestM4) / length(treeWorld()[1].xyz);
  #endif
}`,
  };
}

/** What the forest needs from outside: its data and its assets (tests give their own). */
export interface ForestSource {
  index(): Promise<TreeIndex>;
  chunk(key: string): Promise<TreeChunk>;
  assets(plan: TreePlan, hook: TreeShaderHook): Promise<TreeAssets>;
}

export const DEFAULT_SOURCE: ForestSource = {
  index: () => loadTreeIndex(),
  chunk: (key) => fetchTreeChunk(key),
  assets: (plan, hook) => loadTreeAssets(plan, { hook }),
};

export interface ForestInput {
  camera: PerspectiveCamera;
  renderer: WebGLRenderer;
  scene: Scene;
  /** Height of the drawing buffer in device pixels: sizes on screen are measured in them. */
  heightPx: number;
  /** Seconds since the last frame; Infinity in still mode (no fades: everything at once). */
  dt: number;
  /** The camera's pitch below the horizon, degrees. */
  pitchDeg: number;
  /** Triangles the trees may take this frame, both passes (the frame's room); Infinity: the plan's. */
  room?: number;
}

export interface ForestFrame {
  /** Trees chosen (far-set instances, each a card in the shadow map). */
  trees: number;
  /** Triangles the trees ask for, both passes; and draw calls, both passes. */
  triangles: number;
  calls: number;
  /** Something the view needs is still loading or being prepared: the picture is not complete. */
  pending: boolean;
  /** The trees on screen still change with time alone (fades, a boundary easing): draw the next frame too. */
  changing: boolean;
  /** The tree assets' preparation needs this frame drawn even if the picture is not complete (still mode). */
  mustDraw: boolean;
}

/** A cell of a loaded chunk: its trees in rank order, and while chosen, its pages in the far set. */
interface Cell {
  id: number;
  chunk: ChunkData;
  /** Indices into the chunk, ascending: rank order. */
  trees: Uint32Array;
  /** Their ranks (index / chunk count), ascending. */
  ranks: Float32Array;
  x0: number; z0: number; minY: number; maxY: number;
  /** The tallest tree's height. */
  maxH: number;
  pages: number[];
  /** Trees of the prefix that may show (the rest of the pages hold trees that cannot). */
  take: number;
}

/** A loaded chunk: per tree x, y, z, height, yaw, three hashes, the packed seat (TREE_STRIDE floats). */
interface ChunkData { key: string; count: number; trees: Float32Array; cells: Cell[] }
const TREE_STRIDE = 9;

type ChunkState = { status: 'loading'; tries: number } | { status: 'ready'; data: ChunkData } | { status: 'failed' };

/** The sets the trees are drawn in for one plan. */
interface TreeSets {
  far: InstancedMesh;
  near: InstancedMesh | null;
  /** Per mesh variant (TREE_VARIANTS index; the pruned mesh's too). */
  meshes: Map<number, InstancedMesh>;
}

const _frustum = new Frustum();
const _m = new Matrix4();
const _box = new Box3();
const _eye = new Vector3();

export class ForestView {
  readonly object = new Group();
  readonly tint: ForestTint;
  private readonly hook: TreeShaderHook;
  private readonly meta: MapMeta;
  private readonly still: boolean;
  private readonly source: ForestSource;
  private quality: Quality;
  private plan: TreePlan;
  private index: TreeIndex | null = null;
  private indexState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
  private readonly chunks = new Map<string, ChunkState>();
  private readonly chunkCounts = new Map<string, number>();
  private loading = 0;
  private assets: TreeAssets | null = null;
  private assetState: 'idle' | 'loading' | 'preparing' | 'ready' | 'failed' | 'leaving' = 'idle';
  /** Bumped when assets are dropped, so a load that finishes late is let go. */
  private assetEpoch = 0;
  private sets: TreeSets | null = null;
  private readonly cols: number;
  private readonly rows: number;
  /** Per cell: how far its trees have arrived (0 to 1); and its R8 copy for the shaders. */
  private readonly arrived: Float32Array;
  private readonly alphaBytes: Uint8Array;
  private alphaDirty = false;
  /** Cells whose arrival is not 0, or that hold pages. */
  private readonly live = new Set<Cell>();
  /** Far set: pages in use, and the cell holding each. */
  private pages = 0;
  private pageOwner: Cell[] = [];
  /** Slots whose far window is not the whole [0, 1) (planned last frame). */
  private planned: number[] = [];
  private reach: number;
  private levelState: TreeLevelState | null = null;
  private middleMin = treeMiddleMinPx(0);
  private lastFrame: ForestFrame = { trees: 0, triangles: 0, calls: 0, pending: true, changing: false, mustDraw: false };
  /** Triangles and draw calls the renderer counted for the trees in the last frame drawn (both passes). */
  readonly measured = { triangles: 0, calls: 0 };
  private readonly retry = new Map<string, number>();
  private readonly ground: ((x: number, z: number) => number) | null;
  private readonly seat = { value: new Vector4() };
  private readonly lift = { value: 0 };
  private seatGrids: ChunkGrid[] | null = null;

  /** ground: the map's height at (x, z), which trees are seated by (null: on their stored bases). */
  constructor(meta: MapMeta, quality: Quality, still: boolean, source: ForestSource = DEFAULT_SOURCE,
    ground: ((x: number, z: number) => number) | null = null) {
    this.meta = meta;
    this.ground = ground;
    this.quality = quality;
    this.plan = TREE_PLANS[quality];
    this.still = still;
    this.source = source;
    this.reach = QUALITY[quality].treeDistance;
    this.object.name = 'forest';
    const sizeX = meta.W * meta.mPerPx;
    const sizeZ = meta.H * meta.mPerPx;
    this.cols = Math.ceil(sizeX / CELL_M);
    this.rows = Math.ceil(sizeZ / CELL_M);
    this.arrived = new Float32Array(this.cols * this.rows);
    this.alphaBytes = new Uint8Array(this.cols * this.rows);
    const alpha = new DataTexture(this.alphaBytes, this.cols, this.rows, RedFormat, UnsignedByteType);
    alpha.minFilter = NearestFilter;
    alpha.magFilter = NearestFilter;
    alpha.generateMipmaps = false;
    alpha.unpackAlignment = 1;
    alpha.needsUpdate = true;
    this.tint = {
      cellAlpha: { value: alpha },
      cells: { value: new Vector4(-sizeX / 2, -sizeZ / 2, 1 / CELL_M, this.cols) },
      fade: { value: new Vector4(FULL_SHARE_DISTANCE * this.reach, this.reach, 1 + RANK_BAND, RANK_BAND) },
      eye: { value: new Vector3() },
    };
    this.hook = forestHook(this.tint, this.seat, this.lift);
  }

  /** Switches to a quality's plan: the trees fade out, the assets are swapped, and they fade in again. */
  setQuality(q: Quality): void {
    if (q === this.quality) return;
    this.quality = q;
    this.leave();
  }

  /** After the graphics context is restored: the tree assets are loaded and prepared again. */
  restoreAfterContextLoss(): void {
    this.dropAssets();
  }

  /** Fades the trees out before the assets are dropped (at once in still mode). */
  private leave(): void {
    if (this.still || this.sets === null) this.dropAssets();
    else this.assetState = 'leaving';
  }

  /** Drops the assets and the sets; the next update loads the current quality's. */
  private dropAssets(): void {
    this.assetEpoch++;
    for (const c of [...this.live]) this.releaseCell(c);
    this.pages = 0;
    this.pageOwner = [];
    this.planned = [];
    this.levelState = null;
    if (this.sets) {
      for (const m of [this.sets.far, this.sets.near, ...this.sets.meshes.values()]) {
        if (!m) continue;
        this.object.remove(m);
        m.geometry.deleteAttribute('treeInstance');
        m.dispose();
      }
      this.sets = null;
    }
    this.assets?.dispose();
    this.assets = null;
    this.assetState = 'idle';
    this.plan = TREE_PLANS[this.quality];
    this.reach = QUALITY[this.quality].treeDistance;
  }

  dispose(): void {
    this.dropAssets();
    this.assetState = 'failed';
    this.tint.cellAlpha.value.dispose();
  }

  /** For tests: the trees the far set holds now, as stored and as placed (position from its instance matrix). */
  sample(most: number): { stored: [number, number, number]; placed: [number, number, number]; variant: number }[] {
    const out: { stored: [number, number, number]; placed: [number, number, number]; variant: number }[] = [];
    if (!this.sets) return out;
    const m = this.sets.far.instanceMatrix.array as Float32Array;
    for (const cell of this.live) {
      for (let k = 0; k < cell.take && out.length < most; k += 7) {
        const slot = cell.pages[k >> 5] * PAGE + (k & (PAGE - 1));
        const o = cell.trees[k] * TREE_STRIDE;
        const t = cell.chunk.trees;
        out.push({ stored: [t[o], t[o + 1], t[o + 2]], placed: [m[slot * 16 + 12], m[slot * 16 + 13], m[slot * 16 + 14]],
          variant: treeVariant(this.plan, t[o + 1], t[o + 5]) });
      }
    }
    return out;
  }

  /** Steps the forest for a frame (see the header); call before rendering. */
  update(input: ForestInput): ForestFrame {
    const { camera } = input;
    const still = this.still || !Number.isFinite(input.dt);
    const dt = still ? Infinity : Math.max(input.dt, 0);
    camera.updateMatrixWorld();
    camera.getWorldPosition(_eye);
    this.tint.eye.value.copy(_eye);
    this.seat.value.copy(seatMorph(QUALITY[this.quality].lodD0));
    this.lift.value = Math.max(0, _eye.y - this.meta.maxElev, this.meta.minElev - _eye.y);
    this.measureReset();

    if (this.indexState === 'idle') this.loadIndex();
    if (this.assetState === 'idle') this.loadAssets();
    let mustDraw = false;
    if (this.assetState === 'preparing' && this.assets) {
      try {
        if (this.assets.prepare(input.renderer, input.scene, camera)) this.assetState = 'ready';
        else mustDraw = true;
      } catch (e) {
        this.fail(e);
      }
    }
    if (this.assets && !this.sets && (this.assetState === 'preparing' || this.assetState === 'ready')) this.buildSets();

    // Whatever the far set's windows were planned to last frame goes back to whole before pages move.
    this.resetPlanned();
    const pending = this.choose(input, dt);
    const changing = this.fade(dt);
    const planChanging = this.planLevels(input, dt);
    if (this.alphaDirty) {
      this.tint.cellAlpha.value.needsUpdate = true;
      this.alphaDirty = false;
    }
    // Faded out for a quality change: the new quality's assets load from the next frame.
    if (this.assetState === 'leaving' && [...this.live].every((c) => this.arrived[c.id] === 0)) this.dropAssets();

    const frame = this.count();
    frame.pending = pending || this.indexState === 'loading' || this.assetState === 'loading' || this.assetState === 'preparing'
      || this.assetState === 'idle';
    frame.changing = changing || planChanging || this.assetState === 'leaving' || this.assetState === 'loading'
      || this.assetState === 'preparing' || this.loading > 0;
    frame.mustDraw = mustDraw;
    this.lastFrame = frame;
    return frame;
  }

  /** The last update's figures. */
  get frame(): ForestFrame {
    return this.lastFrame;
  }

  // ------------------------------------------------------------------------------------------ loading

  private loadIndex(): void {
    this.indexState = 'loading';
    this.source.index().then((index) => {
      this.index = index;
      for (const [tx, tz, count] of index.chunks) this.chunkCounts.set(`${tx}_${tz}`, count);
      this.indexState = 'ready';
    }, (e: unknown) => {
      this.indexState = 'failed';
      console.warn(`The forest's tree index could not be loaded, so no trees are drawn: ${(e as Error).message}`);
    });
  }

  private loadAssets(): void {
    this.assetState = 'loading';
    const epoch = this.assetEpoch;
    const plan = this.plan;
    this.source.assets(plan, this.hook).then((assets) => {
      if (epoch !== this.assetEpoch) { assets.dispose(); return; }
      assets.uniforms.uTreeSnow.value = TREE_SNOW;
      this.assets = assets;
      this.assetState = 'preparing';
    }, (e: unknown) => {
      if (epoch !== this.assetEpoch) return;
      this.fail(e);
    });
  }

  /** The tree assets could not be loaded or compiled: no trees, the tint stands in. */
  private fail(e: unknown): void {
    console.warn(`The tree models could not be loaded, so the forest is drawn as a tint: ${e instanceof Error ? e.message : String(e)}`);
    this.dropAssets();
    this.assetState = 'failed';
  }

  private loadChunk(key: string, tries: number): void {
    this.chunks.set(key, { status: 'loading', tries });
    this.loading++;
    this.source.chunk(key).then((c) => {
      this.loading--;
      if (this.chunks.get(key)?.status !== 'loading') return;
      this.chunks.set(key, { status: 'ready', data: this.prepareChunk(c) });
    }, (e: unknown) => {
      this.loading--;
      if (this.chunks.get(key)?.status !== 'loading') return;
      if (tries + 1 < CHUNK_TRIES) { this.chunks.delete(key); this.retry.set(key, tries + 1); return; }
      this.chunks.set(key, { status: 'failed' });
      console.warn(`Tree chunk ${key} could not be loaded; its forest is drawn as a tint: ${(e as Error).message}`);
    });
  }

  /** A chunk's trees with their hashes, sorted into cells. */
  private prepareChunk(c: TreeChunk): ChunkData {
    const [tx, tz] = c.key.split('_').map(Number);
    const trees = new Float32Array(c.count * TREE_STRIDE);
    const perCell: number[][] = Array.from({ length: 64 }, () => []);
    const x0 = this.tint.cells.value.x + tx * CHUNK_SIZE;
    const z0 = this.tint.cells.value.y + tz * CHUNK_SIZE;
    const grids = this.ground ? SEAT_GRIDS.map((s) => new ChunkGrid(this.ground!, s, x0, z0)) : null;
    for (let i = 0; i < c.count; i++) {
      const x = c.data[i * 5];
      const z = c.data[i * 5 + 2];
      const o = i * TREE_STRIDE;
      trees.set(c.data.subarray(i * 5, i * 5 + 5), o);
      const [a, b, s] = treeHashes(x, z);
      trees[o + 5] = a; trees[o + 6] = b; trees[o + 7] = s;
      trees[o + 8] = packSeat(...this.seatOf(x, c.data[i * 5 + 1], z, grids));
      const cx = Math.min(7, Math.max(0, Math.floor((x - x0) / CELL_M)));
      const cz = Math.min(7, Math.max(0, Math.floor((z - z0) / CELL_M)));
      perCell[cz * 8 + cx].push(i);
    }
    const data: ChunkData = { key: c.key, count: c.count, trees, cells: [] };
    perCell.forEach((list, k) => {
      if (list.length === 0) return;
      const cx = k % 8;
      const cz = Math.floor(k / 8);
      let minY = Infinity;
      let maxY = -Infinity;
      let maxH = 0;
      for (const i of list) {
        minY = Math.min(minY, trees[i * TREE_STRIDE + 1]);
        maxY = Math.max(maxY, trees[i * TREE_STRIDE + 1] + trees[i * TREE_STRIDE + 3]);
        maxH = Math.max(maxH, trees[i * TREE_STRIDE + 3]);
      }
      const cell: Cell = {
        id: (tz * 8 + cz) * this.cols + tx * 8 + cx, chunk: data, trees: Uint32Array.from(list),
        ranks: Float32Array.from(list, (i) => i / c.count), x0: x0 + cx * CELL_M, z0: z0 + cz * CELL_M, minY, maxY, maxH, pages: [], take: 0,
      };
      data.cells.push(cell);
    });
    return data;
  }

  /**
   * How far a tree with this stored base must move up to stand on the 20 m and the 40 m grid's surface (m). grids: its
   * chunk's (made here if not given).
   */
  seatOf(x: number, y: number, z: number, grids: ChunkGrid[] | null = null): [number, number] {
    const g = this.ground;
    if (!g) return [0, 0];
    const { x: mapX, y: mapZ } = this.tint.cells.value;
    const x0 = mapX + Math.floor((x - mapX) / CHUNK_SIZE) * CHUNK_SIZE;
    const z0 = mapZ + Math.floor((z - mapZ) / CHUNK_SIZE) * CHUNK_SIZE;
    if (!grids && (this.seatGrids?.[0].x0 !== x0 || this.seatGrids[0].z0 !== z0)) {
      this.seatGrids = SEAT_GRIDS.map((s) => new ChunkGrid(g, s, x0, z0));
    }
    const [g20, g40] = grids ?? this.seatGrids!;
    // The bake's base is 0.5 m under the finest surface.
    const fine = y + 0.5;
    return [g20.at(x, z) - fine, g40.at(x, z) - fine];
  }

  // ------------------------------------------------------------------------------------------ the sets

  private buildSets(): void {
    const a = this.assets!;
    const cap = QUALITY[this.quality].treeCap;
    const far = a.createImpostors(cap);
    far.name = 'trees-far';
    const near = this.plan.nearCards ? a.createNearImpostors(this.plan.nearCap) : null;
    if (near) near.name = 'trees-near';
    const meshes = new Map<number, InstancedMesh>();
    const middle = this.plan.middle;
    for (const v of [...this.plan.meshes, ...(middle ? [middle.variant] : [])]) {
      const capacity = v === middle?.variant ? middle.cap
        : Math.floor((this.plan.meshTriangles + (middle ? middle.cap * TREE_VARIANTS[middle.variant].triangles : 0)) / TREE_VARIANTS[v].triangles);
      const m = a.createMeshes(v, capacity);
      m.name = `trees-${TREE_VARIANTS[v].name}`;
      meshes.set(v, m);
    }
    for (const m of [far, near, ...meshes.values()]) {
      if (!m) continue;
      m.count = 0;
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      this.meterOn(m);
      this.object.add(m);
    }
    this.sets = { far, near, meshes };
    this.pages = 0;
    this.pageOwner = [];
  }

  /** Counts what the renderer draws of a set, view and shadow pass (WebGLRenderer.info, not reset within a frame). */
  private meterOn(m: InstancedMesh): void {
    let t = 0;
    let c = 0;
    const before = (r: WebGLRenderer) => { t = r.info.render.triangles; c = r.info.render.calls; };
    const after = (r: WebGLRenderer) => {
      this.measured.triangles += r.info.render.triangles - t;
      this.measured.calls += r.info.render.calls - c;
    };
    m.onBeforeRender = before;
    m.onAfterRender = after;
    m.onBeforeShadow = before;
    m.onAfterShadow = after;
  }

  private measureReset(): void {
    this.measured.triangles = 0;
    this.measured.calls = 0;
  }

  // ------------------------------------------------------------------------------------------ choosing the trees

  /**
   * Chooses the cells and the trees each may show (see the header), and lays out the far set's pages. Returns whether a
   * chunk the view needs is still loading.
   */
  private choose(input: ForestInput, dt: number): boolean {
    const index = this.index;
    if (!index) return false;
    const td = QUALITY[this.quality].treeDistance;
    const halfX = -this.tint.cells.value.x;
    const halfZ = -this.tint.cells.value.y;
    const eye = { x: _eye.x, y: _eye.y, z: _eye.z };

    // Chunks to hold: nearest first within the full distance, as many trees as memory allows.
    const wanted = chooseChunks(index, eye, td + CELL_VIEW_MARGIN_M, RESIDENT_TREES, { halfX, halfZ });
    const keep = new Set(wanted.map((w) => w.key));
    for (const [key, s] of this.chunks) {
      if (keep.has(key)) continue;
      if (s.status === 'ready') for (const c of s.data.cells) this.releaseCell(c);
      if (s.status !== 'loading') this.chunks.delete(key);
    }
    for (const { key } of wanted) {
      if (this.loading >= CHUNK_CONCURRENCY) break;
      if (!this.chunks.has(key)) this.loadChunk(key, this.retry.get(key) ?? 0);
    }

    const cam = input.camera;
    _frustum.setFromProjectionMatrix(_m.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    let pending = false;
    const inView: { cell: Cell; d: number }[] = [];
    for (const { key } of wanted) {
      const s = this.chunks.get(key);
      if (!s || s.status === 'loading') {
        const [tx, tz] = key.split('_').map(Number);
        _box.min.set(-halfX + tx * CHUNK_SIZE - CELL_VIEW_MARGIN_M, this.meta.minElev, -halfZ + tz * CHUNK_SIZE - CELL_VIEW_MARGIN_M);
        _box.max.set(_box.min.x + CHUNK_SIZE + 2 * CELL_VIEW_MARGIN_M, this.meta.maxElev, _box.min.z + CHUNK_SIZE + 2 * CELL_VIEW_MARGIN_M);
        if (_frustum.intersectsBox(_box)) pending = true;
        continue;
      }
      if (s.status !== 'ready') continue;
      for (const cell of s.data.cells) {
        const dx = Math.max(cell.x0 - eye.x, 0, eye.x - cell.x0 - CELL_M);
        const dz = Math.max(cell.z0 - eye.z, 0, eye.z - cell.z0 - CELL_M);
        const dy = Math.max(cell.minY - eye.y, 0, eye.y - cell.maxY);
        const d = Math.hypot(dx, dy, dz);
        if (d >= td) continue;
        _box.min.set(cell.x0 - CELL_VIEW_MARGIN_M, cell.minY, cell.z0 - CELL_VIEW_MARGIN_M);
        _box.max.set(cell.x0 + CELL_M + CELL_VIEW_MARGIN_M, cell.maxY, cell.z0 + CELL_M + CELL_VIEW_MARGIN_M);
        if (!_frustum.intersectsBox(_box)) continue;
        inView.push({ cell, d });
      }
    }

    // The reach: as far as the quality's distance, in as far as the cap needs (at once), eased towards the soft cap.
    const cap = QUALITY[this.quality].treeCap;
    const pagesAt = (reach: number) => {
      let n = 0;
      for (const { cell, d } of inView) n += Math.ceil(cellTake(cell, d, reach) / PAGE);
      return n * PAGE;
    };
    const fit = (most: number) => {
      if (pagesAt(td) <= most) return td;
      let lo = MIN_REACH_M;
      let hi = td;
      for (let k = 0; k < 14; k++) {
        const mid = (lo + hi) / 2;
        if (pagesAt(mid) <= most) lo = mid; else hi = mid;
      }
      return lo;
    };
    const soft = fit(CAP_SOFT * cap);
    if (dt === Infinity) this.reach = soft;
    else if (pagesAt(this.reach) > cap) this.reach = fit(cap);
    else {
      const step = Math.exp(REACH_EASE * dt);
      this.reach = soft > this.reach ? Math.min(soft, this.reach * step) : Math.max(soft, this.reach / step);
      if (pagesAt(this.reach) > cap) this.reach = fit(cap);
    }
    this.reachTarget = soft;
    this.tint.fade.value.set(FULL_SHARE_DISTANCE * this.reach, this.reach, 1 + RANK_BAND, RANK_BAND);

    // The pages: cells no longer chosen give theirs up; chosen ones grow or shrink to their take.
    // While the trees fade out for a quality change, the pages stay as they are.
    if (this.sets === null || this.assetState === 'leaving') return pending;
    const chosen = new Set<Cell>();
    for (const { cell, d } of inView) {
      cell.take = cellTake(cell, d, this.reach);
      if (cell.take > 0) chosen.add(cell);
    }
    for (const c of [...this.live]) if (!chosen.has(c)) this.releaseCell(c);
    for (const c of chosen) this.layoutCell(c);
    return pending;
  }
  private reachTarget = 0;

  /** Gives up a cell's pages and its arrival: it fades in again when it is chosen again. */
  private releaseCell(c: Cell): void {
    while (c.pages.length > 0) this.freePage(c);
    c.take = 0;
    if (this.arrived[c.id] !== 0 || this.alphaBytes[c.id] !== 0) this.alphaDirty = true;
    this.arrived[c.id] = 0;
    this.alphaBytes[c.id] = 0;
    this.live.delete(c);
  }

  /** Grows or shrinks a chosen cell's pages to its take, writing new pages. */
  private layoutCell(c: Cell): void {
    this.live.add(c);
    const need = Math.ceil(c.take / PAGE);
    while (c.pages.length > need) this.freePage(c);
    const far = this.sets!.far;
    while (c.pages.length < need) {
      const p = this.pages++;
      if ((p + 1) * PAGE > far.instanceMatrix.count) { this.pages--; break; }
      this.pageOwner[p] = c;
      c.pages.push(p);
      this.writePage(c, c.pages.length - 1, p);
    }
    far.count = this.pages * PAGE;
  }

  /** Frees a cell's last page; the far set's last page takes its place. */
  private freePage(c: Cell): void {
    const p = c.pages.pop()!;
    const last = --this.pages;
    if (p !== last && this.sets) {
      const owner = this.pageOwner[last];
      owner.pages[owner.pages.indexOf(last)] = p;
      this.pageOwner[p] = owner;
      const far = this.sets.far;
      for (const attr of [far.instanceMatrix, far.instanceColor!, far.geometry.getAttribute('treeInstance') as InstancedBufferAttribute]) {
        const n = attr.itemSize * PAGE;
        const arr = attr.array as Float32Array;
        arr.copyWithin(p * n, last * n, last * n + n);
        attr.addUpdateRange(p * n, n);
        attr.needsUpdate = true;
      }
    }
    this.pageOwner.length = this.pages;
    if (this.sets) this.sets.far.count = this.pages * PAGE;
  }

  /** Writes page k of cell c into far-set page p: its trees from k · PAGE on, and beyond the cell's trees, none. */
  private writePage(c: Cell, k: number, p: number): void {
    const far = this.sets!.far;
    const assets = this.assets!;
    const mat = far.instanceMatrix.array as Float32Array;
    const col = far.instanceColor!.array as Float32Array;
    const inst = far.geometry.getAttribute('treeInstance') as InstancedBufferAttribute;
    const win = inst.array as Float32Array;
    const t = c.chunk.trees;
    for (let j = 0; j < PAGE; j++) {
      const slot = p * PAGE + j;
      const i = k * PAGE + j;
      const tree = c.trees[Math.min(i, c.trees.length - 1)] * TREE_STRIDE;
      const x = t[tree];
      const y = t[tree + 1];
      const z = t[tree + 2];
      const h = t[tree + 3];
      const yaw = t[tree + 4];
      const v = treeVariant(this.plan, y, t[tree + 5]);
      const w = h * treeGirth(h, assets.models[v].crownRadius, t[tree + 6]);
      const cs = Math.cos(yaw);
      const sn = Math.sin(yaw);
      const e = slot * 16;
      mat[e] = cs * w; mat[e + 1] = 0; mat[e + 2] = -sn * w; mat[e + 3] = 0;
      mat[e + 4] = 0; mat[e + 5] = h; mat[e + 6] = 0; mat[e + 7] = 0;
      mat[e + 8] = sn * w; mat[e + 9] = 0; mat[e + 10] = cs * w; mat[e + 11] = 0;
      mat[e + 12] = x; mat[e + 13] = y; mat[e + 14] = z; mat[e + 15] = 1;
      // Rank (past the cell's trees: past every share, so nothing shows), shade, seat.
      col[slot * 3] = i < c.trees.length ? c.ranks[i] : 2;
      col[slot * 3 + 1] = 0.9 + 0.16 * t[tree + 7];
      col[slot * 3 + 2] = t[tree + 8];
      win[slot * 3] = assets.stripOf(v);
      win[slot * 3 + 1] = 0;
      win[slot * 3 + 2] = 1;
    }
    for (const attr of [far.instanceMatrix, far.instanceColor!, inst] as BufferAttribute[]) {
      attr.addUpdateRange(p * PAGE * attr.itemSize, PAGE * attr.itemSize);
      attr.needsUpdate = true;
    }
  }

  // ------------------------------------------------------------------------------------------ arrival

  /** Moves each live cell's arrival towards its target; returns whether any is still moving. */
  private fade(dt: number): boolean {
    const target = this.assetState === 'ready' ? 1 : 0;
    const step = dt === Infinity ? 1 : dt / ARRIVAL_S;
    let moving = false;
    for (const c of [...this.live]) {
      const goal = c.pages.length > 0 ? target : 0;
      const a = this.arrived[c.id];
      const next = goal > a ? Math.min(goal, a + step) : Math.max(goal, a - step);
      if (next !== a) {
        this.arrived[c.id] = next;
        const byte = Math.round(next * 255);
        if (byte !== this.alphaBytes[c.id]) { this.alphaBytes[c.id] = byte; this.alphaDirty = true; }
      }
      if (next !== goal) moving = true;
      if (next === 0 && c.pages.length === 0) this.live.delete(c);
    }
    return moving;
  }

  // ------------------------------------------------------------------------------------------ levels

  /** Plans the levels of the trees large on screen and fills the sets; returns whether a boundary is still easing. */
  private planLevels(input: ForestInput, dt: number): boolean {
    const sets = this.sets;
    const assets = this.assets;
    if (!sets || !assets) return false;
    const focal = input.heightPx / (2 * Math.tan((input.camera.fov * Math.PI) / 360));
    const reach = this.reach;
    const full = FULL_SHARE_DISTANCE * reach;
    const far = sets.far;
    const mat = far.instanceMatrix.array as Float32Array;
    const col = far.instanceColor!.array as Float32Array;
    const farInst = far.geometry.getAttribute('treeInstance') as InstancedBufferAttribute;
    const win = farInst.array as Float32Array;
    const ex = _eye.x;
    const ey = _eye.y;
    const ez = _eye.z;

    // The candidates: trees larger than MIN_PLAN_PX on screen, at their size times their opacity.
    const cands: (TreeCandidate & { slot: number })[] = [];
    for (const cell of this.live) {
      const arrived = this.alphaBytes[cell.id] / 255;
      if (arrived <= 0 || cell.take === 0) continue;
      const dx = Math.max(cell.x0 - ex, 0, ex - cell.x0 - CELL_M);
      const dz = Math.max(cell.z0 - ez, 0, ez - cell.z0 - CELL_M);
      const dy = Math.max(cell.minY - ey, 0, ey - cell.maxY);
      if (cell.maxH * focal < MIN_PLAN_PX * Math.hypot(dx, dy, dz)) continue;
      for (let k = 0; k < cell.take; k++) {
        const slot = cell.pages[k >> 5] * PAGE + (k & (PAGE - 1));
        const e = slot * 16;
        const d = Math.hypot(mat[e + 12] - ex, mat[e + 13] - ey, mat[e + 14] - ez);
        const px = (mat[e + 5] * focal) / d;
        if (px < MIN_PLAN_PX) continue;
        const share = d <= full ? 1 : chunkShare(d, reach);
        const size = px * treeOpacity(col[slot * 3], 1, share) * arrived;
        if (size < MIN_PLAN_PX) continue;
        cands.push({ px: size, variant: this.variantOfStrip(win[slot * 3]), slot });
      }
    }

    // The frame's room for meshes: what the cards leave of it, shared out as the plan shares its own.
    const plan = this.roomPlan(input.room ?? Infinity, far.count);
    // The middle size's floor: lowered at once as the view steepens, raised no faster than a boundary falls.
    const floor = treeMiddleMinPx(input.pitchDeg);
    this.middleMin = dt === Infinity || floor <= this.middleMin ? floor : Math.min(floor, this.middleMin * Math.exp(TREE_PLAN_EASE * dt));
    const prev = dt === Infinity ? null : this.levelState;
    const levels = planTreeLevels(cands, plan, prev, { dt: dt === Infinity ? 0 : dt, middleMinPx: this.middleMin });
    this.levelState = levels.state;
    const easing = this.middleMin !== floor || levels.easing;

    // Windows: the far set's for the candidates, and the near and mesh sets filled from scratch.
    const fills = new Map<InstancedMesh, number>();
    const middleVariant = this.plan.middle?.variant ?? -1;
    const midOf = middleVariant >= 0 ? TREE_VARIANTS[middleVariant].middleOf! : -1;
    const dirtyPages = new Set<number>();
    const put = (m: InstancedMesh | null | undefined, slot: number, strip: number, lo: number, hi: number) => {
      if (!m) return;
      const n = fills.get(m) ?? 0;
      if (n >= m.instanceMatrix.count) return;
      (m.instanceMatrix.array as Float32Array).set(mat.subarray(slot * 16, slot * 16 + 16), n * 16);
      (m.instanceColor!.array as Float32Array).set(col.subarray(slot * 3, slot * 3 + 3), n * 3);
      const w = (m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
      w[n * 3] = strip; w[n * 3 + 1] = lo; w[n * 3 + 2] = hi;
      fills.set(m, n + 1);
    };
    for (const m of [sets.near, ...sets.meshes.values()]) if (m) fills.set(m, 0);
    for (const c of cands) {
      const l = treeLevels(c.px, levels.sizes[c.variant]);
      const strip = win[c.slot * 3];
      win[c.slot * 3 + 1] = l.far[0];
      win[c.slot * 3 + 2] = l.far[1];
      this.planned.push(c.slot);
      dirtyPages.add(Math.floor(c.slot / PAGE));
      if (l.near[0] < l.near[1]) put(sets.near, c.slot, strip, l.near[0], l.near[1]);
      if (l.mesh[0] < l.mesh[1]) put(sets.meshes.get(c.variant), c.slot, strip, l.mesh[0], l.mesh[1]);
      if (l.middle[0] < l.middle[1] && c.variant === midOf) put(sets.meshes.get(middleVariant), c.slot, strip, l.middle[0], l.middle[1]);
    }
    for (const p of dirtyPages) {
      farInst.addUpdateRange(p * PAGE * 3, PAGE * 3);
      farInst.needsUpdate = true;
    }
    for (const [m, n] of fills) {
      m.count = n;
      for (const attr of [m.instanceMatrix, m.instanceColor!, m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute]) {
        attr.clearUpdateRanges();
        attr.addUpdateRange(0, Math.max(n, 1) * attr.itemSize);
        attr.needsUpdate = true;
      }
    }
    return easing;
  }

  /** Puts the far windows planned last frame back to whole. */
  private resetPlanned(): void {
    if (!this.sets || this.planned.length === 0) { this.planned = []; return; }
    const inst = this.sets.far.geometry.getAttribute('treeInstance') as InstancedBufferAttribute;
    const win = inst.array as Float32Array;
    const pages = new Set<number>();
    for (const slot of this.planned) {
      if (slot >= this.pages * PAGE) continue;
      win[slot * 3 + 1] = 0;
      win[slot * 3 + 2] = 1;
      pages.add(Math.floor(slot / PAGE));
    }
    for (const p of pages) inst.addUpdateRange(p * PAGE * 3, PAGE * 3);
    if (pages.size > 0) inst.needsUpdate = true;
    this.planned = [];
  }

  private variantOfStrip(strip: number): number {
    return this.plan.impostors[Math.round(strip)];
  }

  /**
   * The plan this frame can afford: what the room leaves after the cards (each far card in both passes, the near cap in
   * the view) for the meshes and the pruned meshes, shared between them as the plan shares its own.
   */
  private roomPlan(room: number, farCount: number): TreePlan {
    const p = this.plan;
    if (!Number.isFinite(room)) return p;
    const middleTris = p.middle ? p.middle.cap * TREE_VARIANTS[p.middle.variant].triangles : 0;
    const want = p.meshTriangles + middleTris;
    const left = room - farCount * IMPOSTOR_TRIANGLES * 2 - (p.nearCards ? p.nearCap * IMPOSTOR_TRIANGLES : 0);
    const k = Math.min(1, Math.max(0, left / want));
    if (k >= 1) return p;
    return {
      ...p,
      meshTriangles: Math.floor(p.meshTriangles * k),
      middle: p.middle ? { ...p.middle, cap: Math.floor(p.middle.cap * k) } : null,
    };
  }

  /** What the sets ask the renderer for, both passes. */
  private count(): ForestFrame {
    const out: ForestFrame = { trees: 0, triangles: 0, calls: 0, pending: false, changing: false, mustDraw: false };
    const sets = this.sets;
    if (!sets) return out;
    out.trees = sets.far.count;
    if (sets.far.count > 0) { out.triangles += 2 * sets.far.count * IMPOSTOR_TRIANGLES; out.calls += 2; }
    if (sets.near && sets.near.count > 0) { out.triangles += sets.near.count * IMPOSTOR_TRIANGLES; out.calls++; }
    for (const [v, m] of sets.meshes) if (m.count > 0) { out.triangles += m.count * TREE_VARIANTS[v].triangles; out.calls++; }
    return out;
  }

  /** The reach this frame (for tests), and the one it eases towards. */
  get reachNow(): { reach: number; target: number } {
    return { reach: this.reach, target: this.reachTarget };
  }

  /** For tests: the sets as drawn. */
  get drawSets(): Readonly<TreeSets> | null {
    return this.sets;
  }

  /** For tests: the last frame's figures, the reach, cells part way through arriving, and chunks held. */
  stats(): ForestFrame & { reach: number; arriving: number; chunks: number } {
    let arriving = 0;
    for (const c of this.live) if (this.arrived[c.id] > 0 && this.arrived[c.id] < 1) arriving++;
    const chunks = [...this.chunks.values()].filter((c) => c.status === 'ready').length;
    return { ...this.lastFrame, reach: this.reach, arriving, chunks };
  }
}

/** How many of a cell's trees (its prefix) can show at its nearest point, d from the eye, with the trees reaching `reach`. */
function cellTake(cell: Cell, d: number, reach: number): number {
  const share = chunkShare(d, reach);
  if (share <= 0) return 0;
  const limit = takeOf(cell.chunk.count, share) / cell.chunk.count;
  // The trees whose rank is below the limit: a binary search in the ascending ranks.
  let lo = 0;
  let hi = cell.ranks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cell.ranks[mid] < limit) lo = mid + 1; else hi = mid;
  }
  return lo;
}

