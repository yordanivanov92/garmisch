/**
 * The forest as drawn: the baked trees (trees/{tx}_{tz}.bin, 4 million of them) shown with the tree models of
 * trees/treeAssets.ts, thinned with distance (thinning.ts) and handed over to the terrain's far tint.
 *
 * How far. The trees reach out to where one of TREE_REF_M stands TREE_MIN_PX device pixels tall (at most the quality's
 * treeDistance), as far as the quality's treeCap, the frame's room for triangles and its draw calls allow: past those,
 * the reach comes in until they fit. Within FULL_SHARE_DISTANCE of the reach every tree is drawn; beyond, a share that
 * falls to none at the reach, each tree by its rank (thinning.ts), and the terrain's tint stands in for the rest.
 *
 * The far cards. Every tree is a far card (its shadow, and its view where nothing finer draws it). A loaded chunk holds
 * its trees' cards in its own InstancedMesh, in rank order, written once (as far as the prefix the chunk has needed so
 * far: a chunk further off needs fewer). A frame only sets how many of them each chunk draws (the prefix that can show
 * at its nearest point) and which chunks are drawn: those in the view, and in the shadow pass those the shadow box
 * meets whose trees cast a shadow of SHADOW_MIN_TEXELS or more (three culls each chunk by its bounding sphere in each
 * pass). Within the prefix, each tree's shader works out its own share and draws the tree or not (forestHook). So the
 * far cards cost no JavaScript per tree per frame; a chunk is one draw call in each pass it is drawn in.
 *
 * The levels. How a tree near enough to be larger than MIN_PLAN_PX on screen is drawn (its mesh, the bare tree's pruned
 * mesh, a near or a far card) comes from levels.ts: planTreeLevels sets the boundaries from the trees in view, within
 * the sets' caps, and each tree takes one level at a time at its own threshold (treeLevelOf), changing level by a timed
 * cross-fade (stepTreeFade). Only the trees above MIN_PLAN_PX on screen, found per 160 m cell tallest first, and those
 * still at a finer level or fading are planned, and only in a frame where the camera, the trees or a fade moved. Their
 * far cards' windows are written into their chunk's buffer when they change; the near and mesh sets are filled from them.
 *
 * Fades, and the sleep rule. A tree's opacity is its rank's (thinning.ts treeOpacity: now and FADE_S ago, FadeLag) times
 * its chunk's arrival; a change of level is a TREE_LEVEL_FADE_S cross-fade. A chunk arrives once (fades in over
 * ARRIVAL_S when it is loaded and the assets are ready) and keeps its arrival while it stays loaded, in view or not
 * (chunks are let go farthest first, only when memory needs it). Everything that moves with time alone (the lag, a
 * level fade, an arrival, a boundary easing) reports `changing` until it is done, and a camera at rest then shows every
 * tree wholly one thing (`partial` 0). A quality change fades every chunk out, swaps the assets and fades them in.
 *
 * One dither. The shaders work each tree's opacity out again from its rank, its distance from the eye now and then and
 * its chunk's arrival (FOREST_GLSL); a tree's windows are scaled by it, so its levels and its fade are one screen-door
 * pattern. In the shadow pass a tree shrinks about its base by its opacity instead. The terrain's tint reads the same
 * uniforms (FOREST_GLSL forestTreeShare): the trees drawn and the tint add up to the same forest at every moment.
 * Each chunk also writes, once, how many trees stand on each 20 m square (ForestTint.cover), so the terrain lays its
 * forest floor under every tree drawn, and not under land cover alone.
 *
 * Seating. The bake stores each trunk base on the finest terrain (formats.ts); farther off the terrain is drawn on a
 * coarser grid (cdlod.ts), up to several metres above or below. Each tree carries the coarse surface's height under it
 * on the 20 m and 40 m grids (packed into instanceColor.b), and the shaders seat it on the surface drawn at its
 * distance, morphing as the terrain does.
 *
 * Loading. Nothing waits for the trees: the tree index, the chunks near the eye and in view (CHUNK_CONCURRENCY at a
 * time, nearest first) and the tree assets load in the background (the assets in a Worker), then prepare() runs a step
 * each frame. If the assets cannot be loaded or compiled, the forest draws no trees and the tint stands in.
 */
import {
  Box3, DataTexture, Frustum, Group, InstancedBufferAttribute, InstancedMesh, LinearFilter, Matrix4, RedFormat, Sphere,
  UnsignedByteType, Vector3, Vector4, type OrthographicCamera, type PerspectiveCamera, type Scene, type WebGLRenderer,
} from 'three';
import { CHUNK_SIZE, type MapMeta, type TreeIndex } from '../data/formats';
import { fetchTreeChunk, loadTreeIndex, type TreeChunk } from '../data/load';
import { QUALITY, type Quality } from '../quality';
import { lodRanges, morphStart } from '../terrain/cdlod';
import { chooseChunks, chunkShare, FadeLag, FULL_SHARE_DISTANCE, takeOf, treeOpacity } from './thinning';
import {
  fadeWindow, LEVEL_FAR, LEVEL_MESH, LEVEL_MIDDLE, LEVEL_NEAR, planFloorPx, planTreeLevels, stepTreeFade, treeLevelOf,
  treeMiddleMinPx, TREE_MIDDLE_BAND, TREE_MIDDLE_STEEP_PX, TREE_NEAR_BAND, TREE_NEAR_SHARE, TREE_PLAN_EASE,
  TREE_SWAP_BAND, TREE_SWAP_MIN_PX, type TreeLevelFade, type TreeLevelState,
} from './trees/levels';
import { TREE_PLANS, type TreePlan } from './trees/textureMemory';
import { loadTreeAssets, type TreeAssets } from './trees/treeAssets';
import type { TreeShaderHook } from './trees/treeMaterials';
import { IMPOSTOR_TRIANGLES, TREE_VARIANTS } from './trees/variants';

/** Snow on the trees (treeMaterials.ts uTreeSnow: 0 green, 1 laden). A later stage drives it. */
export const TREE_SNOW = 0.5;

/** Cells the near trees are looked for by, in metres: 8 x 8 per chunk. */
export const CELL_M = CHUNK_SIZE / 8;
/** The trees reach to where a tree TREE_REF_M tall (about the real forest's median) stands TREE_MIN_PX tall on screen. */
export const TREE_REF_M = 20;
export const TREE_MIN_PX = 9;
/** The reach never comes in closer than this (m). */
export const MIN_REACH_M = 300;
/** Seconds over which a chunk's trees fade in when they can first be drawn (or all fade out, for a quality change). */
export const ARRIVAL_S = 0.6;
/** Half the width (m) of the soft edge between two chunks' arrivals, read the same by trees and tint. */
export const ARRIVAL_EDGE_M = 60;
/** A chunk is loaded while its bounding sphere, grown by this, meets the view, or it lies within NEAR_ALL_M of the eye. */
export const VIEW_MARGIN_M = 150;
export const NEAR_ALL_M = 900;
/** A tree casts a shadow if its crown spans at least this many shadow-map texels. */
export const SHADOW_MIN_TEXELS = 2;
/** Chunks loaded at once, and the most trees kept loaded (whole chunks; the farthest let go first). */
const CHUNK_CONCURRENCY = 3;
export const RESIDENT_TREES = 700_000;
/** A chunk that fails to load is tried this many times in all. */
const CHUNK_TRIES = 4;
/** The trees' cover (ForestTint.cover) is counted per square of this side (m); this many trees in one cover it. */
export const TREE_COVER_M = 20;
export const TREE_COVER_FULL = 2;
/** A chunk's card buffer holds at least this many trees, grown by doubling. */
const MIN_CAPACITY = 256;
/** The room kept for the meshes (settleReserve): this much of what they took, plus this share of their plan's most. */
const RESERVE_GROWTH = 1.25;
const RESERVE_FLOOR = 0.1;
const RESERVE_STEADY = 0.03;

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
 * CROWN_MAX_M and at most CROWN_PER_SPACING of the spacing of the trees round it (from how many stand within 30 m), then
 * ± GIRTH_SPREAD by a stable hash: chosen in pictures, so that a dense stand reads closed without its crowns running
 * into one mass, and an open one shows its gaps. The largest crowns reach up to a few metres over the 3 m the bake kept
 * trunks clear of snow paint (formats.ts).
 */
export const CROWN_PER_HEIGHT = 0.33;
export const CROWN_MAX_M = 6.5;
export const CROWN_PER_SPACING = 0.62;
export const GIRTH_SPREAD = 0.12;

/** The bare share at a trunk base this high above sea level. */
export function bareShare(y: number): number {
  return BARE_SHARE * Math.min(Math.max((BARE_HIGH_M - y) / (BARE_HIGH_M - BARE_LOW_M), 0), 1);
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

/** A tree's crown radius (m): height h, the spacing of the trees round it, its girth hash u. */
export function crownRadius(h: number, spacing: number, u: number): number {
  return Math.min(CROWN_PER_HEIGHT * h, CROWN_MAX_M, CROWN_PER_SPACING * spacing) * (1 + GIRTH_SPREAD * (2 * u - 1));
}

/** The girth (x and z scale over the height) of a tree of height h, crown radius crownR (in heights), girth hash u. */
export function treeGirth(h: number, crownR: number, u: number, spacing = Infinity): number {
  return crownRadius(h, spacing, u) / (crownR * h);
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

/**
 * Per variant, the size on screen below which no boundary of the plan can make it finer than a far card: the bottom of
 * its lowest band (planTreeLevels never sets a boundary below its floor).
 */
function planMinPx(plan: TreePlan): Float32Array {
  const out = new Float32Array(TREE_VARIANTS.length).fill(Infinity);
  const midOf = plan.middle ? TREE_VARIANTS[plan.middle.variant].middleOf ?? -1 : -1;
  TREE_VARIANTS.forEach((_, v) => {
    if (v === midOf) {
      out[v] = Math.min(TREE_MIDDLE_STEEP_PX * TREE_MIDDLE_BAND[0], plan.nearCards ? TREE_NEAR_SHARE * TREE_MIDDLE_STEEP_PX * (1 - TREE_NEAR_BAND) : Infinity);
    } else if (plan.meshes.includes(v) || plan.nearCards) {
      out[v] = Math.min(plan.meshes.includes(v) ? TREE_SWAP_MIN_PX * (1 - TREE_SWAP_BAND) : Infinity,
        plan.nearCards ? TREE_NEAR_SHARE * TREE_SWAP_MIN_PX * (1 - TREE_NEAR_BAND) : Infinity);
    }
  });
  for (let v = 0; v < out.length; v++) out[v] = Math.max(MIN_PLAN_PX, Math.floor(out[v]));
  return out;
}

/** treeVariant for every tree of a plan, without allocating: the plan's spruces and bare tree looked up once. */
function variantPicker(plan: TreePlan): (y: number, hashA: number) => number {
  const spruces = plan.impostors.filter((v) => TREE_VARIANTS[v].kind === 'spruce');
  const bare = plan.impostors.find((v) => TREE_VARIANTS[v].kind === 'bare');
  return (y, hashA) => {
    const p = bareShare(y);
    if (bare !== undefined && hashA < p) return bare;
    const u = p < 1 ? (hashA - p) / (1 - p) : 0;
    return spruces[Math.min(spruces.length - 1, Math.floor(u * spruces.length))];
  };
}

/** The uniforms the forest shares with the terrain's tint (terrainMaterial.ts) and its own trees' shaders. */
export interface ForestTint {
  /**
   * Per chunk (row-major from the north-west), how far its trees have arrived, 0 to 1 (R8, read through FOREST_GLSL).
   */
  arrival: { value: DataTexture };
  /**
   * The trees' own cover of the ground per TREE_COVER_M square, from the chunks loaded so far (0 elsewhere): the share
   * of TREE_COVER_FULL trees a square holds (R8). terrainMaterial.ts forestCover counts it where the trees are drawn
   * (forestTreeShare), so the ground under every drawn tree is forest floor, and beyond the trees land cover alone
   * says where forest is, whatever was loaded before.
   */
  cover: { value: DataTexture };
  /** West x, north z of the chunk grid, 1 / CHUNK_SIZE, the half width of the soft edge in chunks. */
  chunks: { value: Vector4 };
  /** The share's full distance and the reach now, and the same FADE_S ago (thinning.ts FadeLag). */
  fade: { value: Vector4 };
  /** The eye now, and FADE_S ago. */
  eye: { value: Vector3 };
  eyeThen: { value: Vector3 };
}

/**
 * GLSL for both the trees and the terrain's tint: the uniforms of ForestTint, a chunk's arrival with soft edges, a
 * tree's opacity (thinning.ts treeOpacity at its distance now and then, times the arrival where it stands) and the
 * share of the forest the drawn trees stand for at a point (thinning.ts meanOpacity, times the arrival).
 */
export const FOREST_GLSL = /* glsl */ `
uniform sampler2D uForestArrival;
uniform vec4 uForestChunks;
uniform vec4 uForestFade;
uniform vec3 uForestEye;
uniform vec3 uForestEyeThen;
float forestArrival(vec2 xz) {
  // Linear filtering between chunk centres, sharpened to a smooth edge uForestChunks.w chunks either side of a border.
  vec2 c = (xz - uForestChunks.xy) * uForestChunks.z - 0.5;
  vec2 i = floor(c);
  vec2 f = smoothstep(0.5 - uForestChunks.w, 0.5 + uForestChunks.w, c - i);
  return texture(uForestArrival, (i + f + 0.5) / vec2(textureSize(uForestArrival, 0))).r;
}
float forestShareNow(vec3 p) { return 1.0 - smoothstep(uForestFade.x, uForestFade.y, distance(p, uForestEye)); }
float forestShareThen(vec3 p) { return 1.0 - smoothstep(uForestFade.z, uForestFade.w, distance(p, uForestEyeThen)); }
float forestOpacity(vec3 base, float rank) {
  float a = forestShareNow(base) - rank;
  float b = forestShareThen(base) - rank;
  float sum = abs(a) + abs(b);
  return (sum > 0.0 ? (max(a, 0.0) + max(b, 0.0)) / sum : 0.0) * forestArrival(base.xz);
}
float forestTreeShare(vec3 p) {
  return 0.5 * (forestShareNow(p) + forestShareThen(p)) * forestArrival(p.xz);
}`;

/** The forest's part of the trees' shaders: each tree's opacity, its windows scaled by it (see the header). */
export function forestHook(tint: ForestTint, seat: { value: Vector4 }, lift: { value: number },
  shadowTexel: { value: number }): TreeShaderHook {
  return {
    key: '-forest3',
    uniforms: { uForestArrival: tint.arrival, uForestChunks: tint.chunks, uForestFade: tint.fade, uForestEye: tint.eye,
      uForestEyeThen: tint.eyeThen, uForestSeat: seat, uForestLift: lift, uForestShadowTexel: shadowTexel },
    pars: /* glsl */ `
${FOREST_GLSL}
uniform vec4 uForestSeat;
uniform float uForestLift;
uniform float uForestShadowTexel;`,
    vertex: /* glsl */ `
{
  vec3 forestBase = treeWorld()[3].xyz;
  #ifdef USE_INSTANCING_COLOR
    float forestRank = instanceColor.r;
  #else
    float forestRank = 0.0;
  #endif
  float forestOpacityHere = forestOpacity(forestBase, forestRank);
  #ifdef STANDARD
    // The view (the tree materials are MeshStandardMaterials): the windows.
    vTreeWindow *= forestOpacityHere;
    if (forestOpacityHere <= 0.0) transformed = vec3(0.0);
  #else
    // The shadow pass (a MeshDepthMaterial): the tree shrinks about its base, and casts nothing if its crown would
    // span less than ${SHADOW_MIN_TEXELS} texels of the shadow map.
    transformed *= forestOpacityHere * step(${SHADOW_MIN_TEXELS.toFixed(1)} * uForestShadowTexel, 0.8 * length(treeWorld()[0].xyz));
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
  /** Triangles the trees may take this frame, both passes (the frame's room); Infinity: no limit but the cap. */
  room?: number;
  /** Draw calls the trees may take this frame, both passes; Infinity: no limit. */
  callRoom?: number;
  /** The sun's shadow camera and its map's size (texels per side), if shadows are drawn. */
  shadow?: { camera: OrthographicCamera; mapSize: number } | null;
}

export interface ForestFrame {
  /** Trees whose far cards are drawn in the view (the chunks' prefixes, each a card unless its shader leaves it out). */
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

/** A cell of a loaded chunk: its trees, tallest first, for finding the trees large on screen. */
interface Cell {
  x0: number; z0: number; minY: number; maxY: number;
  maxH: number;
  byHeight: Uint32Array;
}

/** Per tree: x, y, z, height, yaw, three hashes, the packed seat, the crown radius (m). */
const TREE_STRIDE = 10;

/** A loaded chunk. */
interface Chunk {
  key: string; tx: number; tz: number; id: number;
  count: number;
  trees: Float32Array;
  cells: Cell[];
  /** Where its trees stand, crowns and tops included: a box, and the sphere round it (three culls by the sphere). */
  box: Box3;
  sphere: Sphere;
  /** Lowest base and highest top (m). */
  minY: number; maxY: number;
  /** Per tree: its level, the level it fades from, how far (1: done), and the frame it was last planned in. */
  level: Uint8Array; from: Uint8Array; t: Float32Array; stamp: Uint32Array;
  /** Per tree under the current plan: its variant. */
  variant: Uint8Array | null;
  /** Its far cards: the mesh, the trees written into it (a prefix), how many it draws this frame. */
  mesh: InstancedMesh | null; written: number; need: number;
  arrived: number;
  inView: boolean; inShadow: boolean;
  /** Distance from the eye to its nearest point, now and then (m). */
  dNow: number; dThen: number;
}

type ChunkState = { status: 'loading'; tries: number } | { status: 'ready'; data: Chunk } | { status: 'failed' };

/** The sets the planned trees are drawn in besides their far cards. */
interface TreeSets {
  near: InstancedMesh | null;
  /** Per mesh variant (TREE_VARIANTS index; the pruned mesh's too). */
  meshes: Map<number, InstancedMesh>;
}

const _frustum = new Frustum();
const _shadowFrustum = new Frustum();
const _m = new Matrix4();
const _eye = new Vector3();
const _sphere = new Sphere();
const _v = new Vector3();
const _v2 = new Vector3();

/** Frees an InstancedMesh made by the tree assets: its own buffers only (treeAssets.ts: the rest are shared). */
function releaseInstanced(m: InstancedMesh): void {
  const g = m.geometry;
  for (const name of Object.keys(g.attributes)) if (name !== 'treeInstance') g.deleteAttribute(name);
  g.setIndex(null);
  g.dispose();
  m.dispose();
}

/** Grows a typed array to hold at least n, keeping its contents. */
function grown<T extends Float32Array | Int32Array | Uint8Array>(a: T, n: number): T {
  if (a.length >= n) return a;
  const b = new (a.constructor as new (n: number) => T)(Math.max(n, 2 * a.length));
  b.set(a);
  return b;
}

export class ForestView {
  readonly object = new Group();
  readonly tint: ForestTint;
  private readonly hook: TreeShaderHook;
  private readonly meta: MapMeta;
  private readonly still: boolean;
  private readonly source: ForestSource;
  private quality: Quality;
  private plan: TreePlan;
  private pick: (y: number, hashA: number) => number;
  /** Per variant: the size on screen below which it is a far card whatever the plan. */
  private minPx: Float32Array;
  private index: TreeIndex | null = null;
  private indexState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
  private readonly chunkStates = new Map<string, ChunkState>();
  /** The chunks loaded, in no order. */
  private readonly loaded: Chunk[] = [];
  private loading = 0;
  private loadedChanged = false;
  private assets: TreeAssets | null = null;
  private assetState: 'idle' | 'loading' | 'preparing' | 'ready' | 'failed' | 'leaving' = 'idle';
  /** Bumped when assets are dropped, so a load that finishes late is let go. */
  private assetEpoch = 0;
  private sets: TreeSets | null = null;
  private readonly chunkCols: number;
  private readonly chunkRows: number;
  private readonly arrivalBytes: Uint8Array;
  private readonly coverBytes: Uint8Array;
  private coverDirty = false;
  private arrivalDirty = false;
  private readonly lag = new FadeLag();
  private reach: number;
  private reachWant = 0;
  /** Triangles of the room kept for the meshes, pruned meshes and near cards (see settleReserve). */
  private reserve = Infinity;
  private levelState: TreeLevelState | null = null;
  private middleMin = treeMiddleMinPx(0);
  private planEasing = false;
  /** The trees planned last frame that are not wholly far cards (chunk, index). */
  private activeChunk: Chunk[] = [];
  private activeTree = new Int32Array(1024);
  private activeCount = 0;
  private stampNow = 0;
  /** The candidates of a plan, reused. */
  private candChunk: Chunk[] = [];
  private candTree = new Int32Array(1024);
  private candPx = new Float32Array(1024);
  private candOpacity = new Float32Array(1024);
  private candVariant = new Uint8Array(1024);
  private candPlanPx = new Float32Array(1024);
  private readonly win: [number, number] = [0, 0];
  /** What the last plan was made for: eye, camera axis, focal length, room, quality epoch. */
  private readonly planKey = new Float64Array(10);
  private lastFrame: ForestFrame = { trees: 0, triangles: 0, calls: 0, pending: true, changing: false, mustDraw: false };
  /** Triangles and draw calls the renderer counted for the trees in the last frame drawn (both passes). */
  readonly measured = { triangles: 0, calls: 0 };
  /** Trees mid-fade among the planned ones, and the trees planned, in the last frame planned (for tests). */
  private partialLevels = 0;
  private planned = 0;
  private readonly retry = new Map<string, number>();
  private readonly ground: ((x: number, z: number) => number) | null;
  private readonly seat = { value: new Vector4() };
  private readonly lift = { value: 0 };
  private readonly shadowTexel = { value: 1e9 };
  private seatGrids: ChunkGrid[] | null = null;

  /** ground: the map's height at (x, z), which trees are seated by (null: on their stored bases). */
  constructor(meta: MapMeta, quality: Quality, still: boolean, source: ForestSource = DEFAULT_SOURCE,
    ground: ((x: number, z: number) => number) | null = null) {
    this.meta = meta;
    this.ground = ground;
    this.quality = quality;
    this.plan = TREE_PLANS[quality];
    this.pick = variantPicker(this.plan);
    this.minPx = planMinPx(this.plan);
    this.reserve = this.planReserve();
    this.still = still;
    this.source = source;
    this.reach = QUALITY[quality].treeDistance;
    this.object.name = 'forest';
    const sizeX = meta.W * meta.mPerPx;
    const sizeZ = meta.H * meta.mPerPx;
    this.chunkCols = Math.ceil(sizeX / CHUNK_SIZE);
    this.chunkRows = Math.ceil(sizeZ / CHUNK_SIZE);
    this.arrivalBytes = new Uint8Array(this.chunkCols * this.chunkRows);
    const arrival = new DataTexture(this.arrivalBytes, this.chunkCols, this.chunkRows, RedFormat, UnsignedByteType);
    const per = CHUNK_SIZE / TREE_COVER_M;
    this.coverBytes = new Uint8Array(this.chunkCols * per * this.chunkRows * per);
    const cover = new DataTexture(this.coverBytes, this.chunkCols * per, this.chunkRows * per, RedFormat, UnsignedByteType);
    for (const t of [arrival, cover]) {
      t.minFilter = LinearFilter;
      t.magFilter = LinearFilter;
      t.generateMipmaps = false;
      t.unpackAlignment = 1;
      t.needsUpdate = true;
    }
    this.tint = {
      arrival: { value: arrival },
      cover: { value: cover },
      chunks: { value: new Vector4(-sizeX / 2, -sizeZ / 2, 1 / CHUNK_SIZE, ARRIVAL_EDGE_M / CHUNK_SIZE) },
      fade: { value: new Vector4(FULL_SHARE_DISTANCE * this.reach, this.reach, FULL_SHARE_DISTANCE * this.reach, this.reach) },
      eye: { value: new Vector3() },
      eyeThen: { value: new Vector3() },
    };
    this.hook = forestHook(this.tint, this.seat, this.lift, this.shadowTexel);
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

  /** Drops the assets, the sets and the chunks' cards; the next update loads the current quality's. */
  private dropAssets(): void {
    this.assetEpoch++;
    for (const c of this.loaded) this.dropCards(c);
    this.activeCount = 0;
    this.activeChunk = [];
    this.levelState = null;
    if (this.sets) {
      for (const m of [this.sets.near, ...this.sets.meshes.values()]) {
        if (!m) continue;
        this.object.remove(m);
        releaseInstanced(m);
      }
      this.sets = null;
    }
    this.assets?.dispose();
    this.assets = null;
    this.assetState = 'idle';
    this.plan = TREE_PLANS[this.quality];
    this.pick = variantPicker(this.plan);
    this.minPx = planMinPx(this.plan);
    this.reserve = this.planReserve();
    this.planKey.fill(NaN);
  }

  /** A chunk's cards and level state go; it arrives again once there are assets. */
  private dropCards(c: Chunk): void {
    if (c.mesh) {
      this.object.remove(c.mesh);
      releaseInstanced(c.mesh);
      c.mesh = null;
    }
    c.written = 0;
    c.need = 0;
    c.variant = null;
    c.level.fill(LEVEL_FAR);
    c.t.fill(1);
    this.setArrival(c, 0);
  }

  dispose(): void {
    this.dropAssets();
    this.assetState = 'failed';
    this.tint.arrival.value.dispose();
    this.tint.cover.value.dispose();
  }

  /** For tests: trees the chunks' cards hold now, as stored and as placed (position from its instance matrix). */
  sample(most: number): { stored: [number, number, number]; placed: [number, number, number]; variant: number }[] {
    const out: { stored: [number, number, number]; placed: [number, number, number]; variant: number }[] = [];
    for (const c of this.loaded) {
      if (!c.mesh) continue;
      const m = c.mesh.instanceMatrix.array as Float32Array;
      for (let i = 0; i < c.need && out.length < most; i += 7) {
        const o = i * TREE_STRIDE;
        const t = c.trees;
        out.push({ stored: [t[o], t[o + 1], t[o + 2]], placed: [m[i * 16 + 12], m[i * 16 + 13], m[i * 16 + 14]],
          variant: c.variant![i] });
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
    this.seat.value.copy(seatMorph(QUALITY[this.quality].lodD0));
    this.lift.value = Math.max(0, _eye.y - this.meta.maxElev, this.meta.minElev - _eye.y);
    const shadow = input.shadow ?? null;
    if (shadow) {
      const sc = shadow.camera;
      this.shadowTexel.value = (sc.right - sc.left) / sc.zoom / shadow.mapSize;
      sc.updateMatrixWorld();
      _shadowFrustum.setFromProjectionMatrix(_m.multiplyMatrices(sc.projectionMatrix, sc.matrixWorldInverse));
    }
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

    const focal = input.heightPx / (2 * Math.tan((camera.fov * Math.PI) / 360));
    _frustum.setFromProjectionMatrix(_m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const pending = this.choose(focal);
    this.fit(input, shadow !== null);
    const lagging = this.lag.step(dt, [_eye.x, _eye.y, _eye.z, this.reach]);
    const then = this.lag.then;
    this.tint.eye.value.copy(_eye);
    this.tint.eyeThen.value.set(then[0], then[1], then[2]);
    this.tint.fade.value.set(FULL_SHARE_DISTANCE * this.reach, this.reach, FULL_SHARE_DISTANCE * then[3], then[3]);
    this.layout(shadow !== null);
    const arriving = this.arrive(dt);
    const planChanging = this.planLevels(input, focal, dt, lagging || arriving);
    const reserveMoving = this.settleReserve();
    if (this.arrivalDirty) {
      this.tint.arrival.value.needsUpdate = true;
      this.arrivalDirty = false;
    }
    if (this.coverDirty) {
      this.tint.cover.value.needsUpdate = true;
      this.coverDirty = false;
    }
    // Faded out for a quality change: the new quality's assets load from the next frame.
    if (this.assetState === 'leaving' && this.loaded.every((c) => c.arrived === 0)) this.dropAssets();

    const frame = this.count();
    frame.pending = pending || this.indexState === 'loading' || this.assetState === 'loading' || this.assetState === 'preparing'
      || this.assetState === 'idle';
    frame.changing = lagging || arriving || planChanging || reserveMoving || this.assetState === 'leaving' || this.assetState === 'loading'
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
    this.chunkStates.set(key, { status: 'loading', tries });
    this.loading++;
    this.source.chunk(key).then((c) => {
      this.loading--;
      if (this.chunkStates.get(key)?.status !== 'loading') return;
      const data = this.prepareChunk(c);
      this.chunkStates.set(key, { status: 'ready', data });
      this.loaded.push(data);
      this.loadedChanged = true;
    }, (e: unknown) => {
      this.loading--;
      if (this.chunkStates.get(key)?.status !== 'loading') return;
      if (tries + 1 < CHUNK_TRIES) { this.chunkStates.delete(key); this.retry.set(key, tries + 1); return; }
      this.chunkStates.set(key, { status: 'failed' });
      console.warn(`Tree chunk ${key} could not be loaded; its forest is drawn as a tint: ${(e as Error).message}`);
    });
  }

  /** A chunk's trees with their hashes, seats and crowns, sorted into cells tallest first. */
  private prepareChunk(c: TreeChunk): Chunk {
    const [tx, tz] = c.key.split('_').map(Number);
    const n = c.count;
    const trees = new Float32Array(n * TREE_STRIDE);
    const x0 = this.tint.chunks.value.x + tx * CHUNK_SIZE;
    const z0 = this.tint.chunks.value.y + tz * CHUNK_SIZE;
    const grids = this.ground ? SEAT_GRIDS.map((s) => new ChunkGrid(this.ground!, s, x0, z0)) : null;
    // The spacing round each tree: trees per 20 m square, summed over the 3 x 3 squares round its own (within the chunk).
    const SQ = TREE_COVER_M;
    const sq = CHUNK_SIZE / SQ;
    const perSq = new Uint16Array(sq * sq);
    const sqOf = (v: number, o: number) => Math.min(sq - 1, Math.max(0, Math.floor((v - o) / SQ)));
    for (let i = 0; i < n; i++) perSq[sqOf(c.data[i * 5 + 2], z0) * sq + sqOf(c.data[i * 5], x0)]++;
    // The trees' cover of the ground (ForestTint.cover; SQ is TREE_COVER_M): written once, kept when the chunk is let go.
    const coverCols = this.chunkCols * sq;
    for (let j = 0; j < sq; j++) {
      for (let k = 0; k < sq; k++) {
        this.coverBytes[(tz * sq + j) * coverCols + tx * sq + k] = Math.min(255, Math.round(perSq[j * sq + k] * 255 / TREE_COVER_FULL));
      }
    }
    this.coverDirty = true;
    const perCell: number[][] = Array.from({ length: 64 }, () => []);
    let minY = Infinity;
    let maxY = -Infinity;
    const box = new Box3();
    const hashes: [number, number, number] = [0, 0, 0];
    const seat: [number, number] = [0, 0];
    for (let i = 0; i < n; i++) {
      const x = c.data[i * 5];
      const y = c.data[i * 5 + 1];
      const z = c.data[i * 5 + 2];
      const h = c.data[i * 5 + 3];
      const o = i * TREE_STRIDE;
      for (let k = 0; k < 5; k++) trees[o + k] = c.data[i * 5 + k];
      const [a, b, s] = treeHashes(x, z, hashes);
      trees[o + 5] = a; trees[o + 6] = b; trees[o + 7] = s;
      const [s20, s40] = this.seatOf(x, y, z, grids, seat);
      trees[o + 8] = packSeat(s20, s40);
      const si = sqOf(x, x0);
      const sj = sqOf(z, z0);
      let around = 0;
      let squares = 0;
      for (let j = Math.max(0, sj - 1); j <= Math.min(sq - 1, sj + 1); j++) {
        for (let k = Math.max(0, si - 1); k <= Math.min(sq - 1, si + 1); k++) { around += perSq[j * sq + k]; squares++; }
      }
      trees[o + 9] = crownRadius(h, Math.sqrt((squares * SQ * SQ) / around), b);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y + h);
      box.expandByPoint(_v.set(x, y, z)).expandByPoint(_v.set(x, y + h, z));
      const cx = Math.min(7, Math.max(0, Math.floor((x - x0) / CELL_M)));
      const cz = Math.min(7, Math.max(0, Math.floor((z - z0) / CELL_M)));
      perCell[cz * 8 + cx].push(i);
    }
    const cells: Cell[] = [];
    perCell.forEach((list, k) => {
      if (list.length === 0) return;
      let cMinY = Infinity;
      let cMaxY = -Infinity;
      let maxH = 0;
      for (const i of list) {
        cMinY = Math.min(cMinY, trees[i * TREE_STRIDE + 1]);
        cMaxY = Math.max(cMaxY, trees[i * TREE_STRIDE + 1] + trees[i * TREE_STRIDE + 3]);
        maxH = Math.max(maxH, trees[i * TREE_STRIDE + 3]);
      }
      list.sort((p, q) => trees[q * TREE_STRIDE + 3] - trees[p * TREE_STRIDE + 3]);
      cells.push({ x0: x0 + (k % 8) * CELL_M, z0: z0 + Math.floor(k / 8) * CELL_M, minY: cMinY, maxY: cMaxY, maxH,
        byHeight: Uint32Array.from(list) });
    });
    if (n === 0) { minY = 0; maxY = 0; box.setFromCenterAndSize(_v.set(x0, 0, z0), _v2.set(0, 0, 0)); }
    box.expandByVector(_v.set(CROWN_MAX_M * (1 + GIRTH_SPREAD), 0, CROWN_MAX_M * (1 + GIRTH_SPREAD)));
    const sphere = box.getBoundingSphere(new Sphere());
    return {
      key: c.key, tx, tz, id: tz * this.chunkCols + tx, count: n, trees, cells, box, sphere, minY, maxY,
      level: new Uint8Array(n).fill(LEVEL_FAR), from: new Uint8Array(n).fill(LEVEL_FAR), t: new Float32Array(n).fill(1),
      stamp: new Uint32Array(n), variant: null, mesh: null, written: 0, need: 0, arrived: 0, inView: false, inShadow: false,
      dNow: Infinity, dThen: Infinity,
    };
  }

  /**
   * How far a tree with this stored base must move up to stand on the 20 m and the 40 m grid's surface (m). grids: its
   * chunk's (made here if not given).
   */
  seatOf(x: number, y: number, z: number, grids: ChunkGrid[] | null = null, out: [number, number] = [0, 0]): [number, number] {
    const g = this.ground;
    if (!g) { out[0] = 0; out[1] = 0; return out; }
    const { x: mapX, y: mapZ } = this.tint.chunks.value;
    const x0 = mapX + Math.floor((x - mapX) / CHUNK_SIZE) * CHUNK_SIZE;
    const z0 = mapZ + Math.floor((z - mapZ) / CHUNK_SIZE) * CHUNK_SIZE;
    if (!grids && (this.seatGrids?.[0].x0 !== x0 || this.seatGrids[0].z0 !== z0)) {
      this.seatGrids = SEAT_GRIDS.map((s) => new ChunkGrid(g, s, x0, z0));
    }
    const [g20, g40] = grids ?? this.seatGrids!;
    // The bake's base is 0.5 m under the finest surface.
    const fine = y + 0.5;
    out[0] = g20.at(x, z) - fine;
    out[1] = g40.at(x, z) - fine;
    return out;
  }

  // ------------------------------------------------------------------------------------------ the sets

  private buildSets(): void {
    const a = this.assets!;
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
    for (const m of [near, ...meshes.values()]) {
      if (!m) continue;
      m.count = 0;
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      this.meterOn(m);
      this.object.add(m);
    }
    this.sets = { near, meshes };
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

  // ------------------------------------------------------------------------------------------ choosing the chunks

  /**
   * Loads the chunks near the eye or in view within the reach the screen asks for, nearest first, and lets go of the
   * farthest past RESIDENT_TREES; marks each loaded chunk in view or not. Returns whether a chunk in view is loading.
   */
  private choose(focal: number): boolean {
    const index = this.index;
    this.reachWant = this.reachLimit ?? Math.min(QUALITY[this.quality].treeDistance, Math.max(MIN_REACH_M, (TREE_REF_M * focal) / TREE_MIN_PX));
    if (!index) return false;
    const halfX = -this.tint.chunks.value.x;
    const halfZ = -this.tint.chunks.value.y;
    const sphereOf = (tx: number, tz: number, grow: number) => {
      _sphere.center.set(-halfX + (tx + 0.5) * CHUNK_SIZE, (this.meta.minElev + this.meta.maxElev) / 2, -halfZ + (tz + 0.5) * CHUNK_SIZE);
      _sphere.radius = Math.hypot(CHUNK_SIZE / 2, (this.meta.maxElev - this.meta.minElev) / 2, CHUNK_SIZE / 2) + grow;
      return _sphere;
    };
    const wanted = chooseChunks(index, _eye, this.reachWant + VIEW_MARGIN_M, RESIDENT_TREES, { halfX, halfZ },
      (tx, tz, d) => d < NEAR_ALL_M || _frustum.intersectsSphere(sphereOf(tx, tz, VIEW_MARGIN_M)));
    let pending = false;
    for (const w of wanted) {
      const s = this.chunkStates.get(w.key);
      if (!s) {
        if (this.loading < CHUNK_CONCURRENCY) this.loadChunk(w.key, this.retry.get(w.key) ?? 0);
        pending = true;
      } else if (s.status === 'loading') pending = true;
    }
    // Memory: past RESIDENT_TREES, the chunks loaded but no longer wanted go, farthest first.
    let held = 0;
    for (const c of this.loaded) held += c.count;
    if (held > RESIDENT_TREES) {
      const want = new Set(wanted.map((w) => w.key));
      const spare = this.loaded.filter((c) => !want.has(c.key));
      const dist = (c: Chunk) => _eye.distanceTo(c.sphere.center);
      spare.sort((a, b) => dist(b) - dist(a));
      for (const c of spare) {
        if (held <= RESIDENT_TREES) break;
        held -= c.count;
        this.unload(c);
      }
    }
    for (const c of this.loaded) {
      c.dNow = this.nearest(c, _eye.x, _eye.y, _eye.z);
      c.inView = _frustum.intersectsSphere(c.sphere);
    }
    return pending;
  }

  /** The distance from a point to a chunk's nearest tree base or top could be at (its box). */
  private nearest(c: Chunk, x: number, y: number, z: number): number {
    const b = c.box;
    return Math.hypot(Math.max(b.min.x - x, 0, x - b.max.x), Math.max(b.min.y - y, 0, y - b.max.y), Math.max(b.min.z - z, 0, z - b.max.z));
  }

  private unload(c: Chunk): void {
    this.dropCards(c);
    // Its trees planned go with it.
    for (let k = 0; k < this.activeCount; k++) if (this.activeChunk[k] === c) this.activeChunk[k] = null as unknown as Chunk;
    this.chunkStates.delete(c.key);
    this.loaded.splice(this.loaded.indexOf(c), 1);
    this.loadedChanged = true;
  }

  /** The trees a chunk draws at a reach: the prefix that can show at its nearest point, now or then. */
  private needAt(c: Chunk, reach: number): number {
    const then = this.lag.then[3] > 0 ? this.lag.then[3] : reach;
    return takeOf(c.count, Math.max(chunkShare(c.dNow, reach), chunkShare(c.dThen, then)));
  }

  /**
   * The reach: what the screen asks for, in as far as the cap, the room for triangles and the draw calls need. The room
   * keeps what the plan's meshes, pruned meshes and near cards may take; the far cards share the rest.
   */
  private fit(input: ForestInput, shadows: boolean): void {
    const cap = QUALITY[this.quality].treeCap;
    const p = this.plan;
    const room = (input.room ?? Infinity) - this.reserve;
    const otherCalls = (p.nearCards ? 1 : 0) + p.meshes.length + (p.middle ? 1 : 0);
    const callRoom = (input.callRoom ?? Infinity) - otherCalls;
    for (const c of this.loaded) c.inShadow = shadows && c.count > 0 && this.castsShadow(c) && _shadowFrustum.intersectsBox(c.box);
    const fits = (reach: number) => {
      let trees = 0;
      let triangles = 0;
      let calls = 0;
      for (const c of this.loaded) {
        if (!c.inView && !c.inShadow) continue;
        const n = this.needAt(c, reach);
        if (n === 0) continue;
        if (c.inView) { trees += n; triangles += n * IMPOSTOR_TRIANGLES; calls++; }
        if (c.inShadow) { triangles += n * IMPOSTOR_TRIANGLES; calls++; }
      }
      return trees <= cap && triangles <= room && calls <= callRoom;
    };
    if (fits(this.reachWant)) { this.reach = this.reachWant; return; }
    let lo = Math.min(MIN_REACH_M, this.reachWant);
    let hi = this.reachWant;
    for (let k = 0; k < 16; k++) {
      const mid = (lo + hi) / 2;
      if (fits(mid)) lo = mid; else hi = mid;
    }
    this.reach = lo;
  }

  /** The most the plan's meshes, pruned meshes and near cards may take. */
  private planReserve(): number {
    const p = this.plan;
    return p.meshTriangles + (p.middle ? p.middle.cap * TREE_VARIANTS[p.middle.variant].triangles : 0)
      + (p.nearCards ? p.nearCap * IMPOSTOR_TRIANGLES : 0);
  }

  /**
   * After a plan: what the room keeps for the meshes, pruned meshes and near cards from the next frame, RESERVE_GROWTH
   * of what they took, plus RESERVE_FLOOR of the plan's most, at most that (so they can grow by as much in a frame).
   * Returns whether it moved by more than RESERVE_STEADY of the plan's most (the trees are still settling).
   */
  private settleReserve(): boolean {
    const sets = this.sets;
    if (!sets) return false;
    let used = sets.near ? sets.near.count * IMPOSTOR_TRIANGLES : 0;
    for (const [v, m] of sets.meshes) used += m.count * TREE_VARIANTS[v].triangles;
    const most = this.planReserve();
    const next = Math.min(most, RESERVE_GROWTH * used + RESERVE_FLOOR * most);
    const moved = Math.abs(next - this.reserve) > RESERVE_STEADY * most;
    this.reserve = next;
    return moved;
  }

  /** Whether a chunk's tallest tree's crown spans SHADOW_MIN_TEXELS of the shadow map. */
  private castsShadow(c: Chunk): boolean {
    let most = 0;
    for (const cell of c.cells) most = Math.max(most, Math.min(CROWN_PER_HEIGHT * cell.maxH, CROWN_MAX_M));
    return 2 * most * (1 + GIRTH_SPREAD) >= SHADOW_MIN_TEXELS * this.shadowTexel.value;
  }

  // ------------------------------------------------------------------------------------------ the far cards

  /** Sets each chunk's cards for the frame: how many it draws, written as far as that, and in which passes. */
  private layout(shadows: boolean): void {
    const ready = this.assets && this.sets && this.assetState !== 'leaving';
    const t = this.lag.then;
    for (const c of this.loaded) {
      c.dThen = this.nearest(c, t[0], t[1], t[2]);
      c.need = this.needAt(c, this.reach);
      if (!ready || c.need === 0 || (!c.inView && !c.inShadow)) {
        if (c.mesh) c.mesh.visible = false;
        continue;
      }
      this.cards(c, c.need);
      const m = c.mesh!;
      m.count = c.need;
      m.visible = true;
      m.castShadow = shadows && c.inShadow;
    }
  }

  /** Makes sure a chunk's cards hold its first n trees: a buffer grown by doubling, the new trees written once. */
  private cards(c: Chunk, n: number): void {
    const a = this.assets!;
    if (!c.variant) {
      c.variant = new Uint8Array(c.count);
      for (let i = 0; i < c.count; i++) c.variant[i] = this.pick(c.trees[i * TREE_STRIDE + 1], c.trees[i * TREE_STRIDE + 5]);
    }
    const capacity = c.mesh ? c.mesh.instanceMatrix.count : 0;
    if (n > capacity) {
      let size = Math.max(MIN_CAPACITY, capacity);
      while (size < n) size *= 2;
      size = Math.min(size, c.count);
      const m = a.createImpostors(size);
      m.name = `trees-far-${c.key}`;
      m.frustumCulled = true;
      m.boundingSphere = c.sphere;
      m.matrixAutoUpdate = false;
      this.meterOn(m);
      if (c.mesh) {
        // What is written already is copied over (no work per tree).
        const old = c.mesh;
        (m.instanceMatrix.array as Float32Array).set((old.instanceMatrix.array as Float32Array).subarray(0, c.written * 16));
        (m.instanceColor!.array as Float32Array).set((old.instanceColor!.array as Float32Array).subarray(0, c.written * 3));
        const ow = (old.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
        ((m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array).set(ow.subarray(0, c.written * 3));
        this.object.remove(old);
        releaseInstanced(old);
      }
      c.mesh = m;
      this.object.add(m);
      for (const attr of this.cardAttributes(m)) { attr.clearUpdateRanges(); attr.needsUpdate = true; }
    }
    if (n > c.written) {
      const m = c.mesh!;
      const mat = m.instanceMatrix.array as Float32Array;
      const col = m.instanceColor!.array as Float32Array;
      const win = (m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
      for (let i = c.written; i < n; i++) {
        this.treeMatrix(c, i, mat, i * 16);
        this.treeColour(c, i, col, i * 3);
        win[i * 3] = a.stripOf(c.variant[i]);
        const w = fadeWindow(this.fadeOf(c, i), LEVEL_FAR, this.win);
        win[i * 3 + 1] = w[0];
        win[i * 3 + 2] = w[1];
      }
      for (const attr of this.cardAttributes(m)) {
        attr.addUpdateRange(c.written * attr.itemSize, (n - c.written) * attr.itemSize);
        attr.needsUpdate = true;
      }
      c.written = n;
    }
  }

  private cardAttributes(m: InstancedMesh): InstancedBufferAttribute[] {
    return [m.instanceMatrix, m.instanceColor!, m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute];
  }

  private readonly fadeScratch: TreeLevelFade = { level: LEVEL_FAR, from: LEVEL_FAR, t: 1 };
  private fadeOf(c: Chunk, i: number): TreeLevelFade {
    const f = this.fadeScratch;
    f.level = c.level[i];
    f.from = c.from[i];
    f.t = c.t[i];
    return f;
  }

  /** A tree's instance matrix: at its base, turned by its yaw, its height, its girth. */
  private treeMatrix(c: Chunk, i: number, out: Float32Array, e: number): void {
    const t = c.trees;
    const o = i * TREE_STRIDE;
    const h = t[o + 3];
    const yaw = t[o + 4];
    const w = t[o + 9] / this.assets!.models[c.variant![i]].crownRadius;
    const cs = Math.cos(yaw);
    const sn = Math.sin(yaw);
    out[e] = cs * w; out[e + 1] = 0; out[e + 2] = -sn * w; out[e + 3] = 0;
    out[e + 4] = 0; out[e + 5] = h; out[e + 6] = 0; out[e + 7] = 0;
    out[e + 8] = sn * w; out[e + 9] = 0; out[e + 10] = cs * w; out[e + 11] = 0;
    out[e + 12] = t[o]; out[e + 13] = t[o + 1]; out[e + 14] = t[o + 2]; out[e + 15] = 1;
  }

  /** A tree's instanceColor: its rank, its shade, its seat. */
  private treeColour(c: Chunk, i: number, out: Float32Array, e: number): void {
    const o = i * TREE_STRIDE;
    out[e] = i / c.count;
    out[e + 1] = 0.9 + 0.16 * c.trees[o + 7];
    out[e + 2] = c.trees[o + 8];
  }

  // ------------------------------------------------------------------------------------------ arrival

  private setArrival(c: Chunk, a: number): void {
    c.arrived = a;
    const byte = Math.round(a * 255);
    if (this.arrivalBytes[c.id] !== byte) { this.arrivalBytes[c.id] = byte; this.arrivalDirty = true; }
  }

  /** Moves each loaded chunk's arrival towards its goal; returns whether any is still moving. */
  private arrive(dt: number): boolean {
    const goal = this.assetState === 'ready' && this.sets ? 1 : 0;
    const step = dt === Infinity ? 1 : dt / ARRIVAL_S;
    let moving = false;
    for (const c of this.loaded) {
      // A chunk arrives once, whether in view or not, and keeps its arrival while it stays loaded.
      const g = goal;
      const a = c.arrived;
      const next = g > a ? Math.min(g, a + step) : Math.max(g, a - step);
      if (next !== a) this.setArrival(c, next);
      if (next !== g) moving = true;
    }
    return moving;
  }

  // ------------------------------------------------------------------------------------------ levels

  /** Whether the camera, the room or the loaded chunks moved since the last plan (and notes them for the next). */
  private planMoved(input: ForestInput, focal: number): boolean {
    const e = input.camera.matrixWorld.elements;
    const key = [_eye.x, _eye.y, _eye.z, e[8], e[9], e[10], focal, this.reach, this.assetEpoch, input.pitchDeg];
    let moved = this.loadedChanged;
    for (let k = 0; k < key.length; k++) if (key[k] !== this.planKey[k]) { moved = true; this.planKey[k] = key[k]; }
    this.loadedChanged = false;
    return moved;
  }

  /**
   * Plans the levels of the trees large on screen (and of those still finer than a far card, or fading) and fills the
   * sets; returns whether a fade or a boundary is still moving. Skipped when nothing it reads has moved.
   */
  private readonly floorScratch: number[] = [];
  private planLevels(input: ForestInput, focal: number, dt: number, fading: boolean): boolean {
    const sets = this.sets;
    const assets = this.assets;
    if (!sets || !assets || this.assetState === 'leaving') return false;
    const moved = this.planMoved(input, focal);
    if (!moved && !fading && this.partialLevels === 0 && !this.planEasing) return false;
    const ex = _eye.x;
    const ey = _eye.y;
    const ez = _eye.z;
    const then = this.lag.then;
    const reach = this.reach;
    const full = FULL_SHARE_DISTANCE * reach;
    const stamp = ++this.stampNow;

    // The candidates: trees larger on screen than MIN_PLAN_PX, and than the least that can change the plan this frame
    // (planFloorPx), that show; then the trees planned last time not found.
    const plan = this.roomPlan(input.room ?? Infinity);
    const prev = dt === Infinity ? null : this.levelState;
    const floors = planFloorPx(prev, plan, dt === Infinity ? 0 : dt, this.floorScratch);
    for (let v = 0; v < floors.length; v++) floors[v] = Math.max(floors[v], this.minPx[v]);
    const floorPx = Math.min(...floors);
    let n = 0;
    const add = (c: Chunk, i: number, px: number, opacity: number) => {
      if (n === this.candTree.length) {
        this.candTree = grown(this.candTree, n + 1);
        this.candPx = grown(this.candPx, n + 1);
        this.candOpacity = grown(this.candOpacity, n + 1);
        this.candVariant = grown(this.candVariant, n + 1);
      }
      this.candChunk[n] = c;
      this.candTree[n] = i;
      this.candPx[n] = px;
      this.candOpacity[n] = opacity;
      this.candVariant[n] = c.variant![i];
      c.stamp[i] = stamp;
      n++;
    };
    let px = 0;
    let opacity = 0;
    const measure = (c: Chunk, i: number) => {
      const o = i * TREE_STRIDE;
      const t = c.trees;
      // (Math.sqrt, not Math.hypot: this runs for every candidate, and hypot is many times slower.)
      const x = t[o] - ex;
      const y = t[o + 1] - ey;
      const z = t[o + 2] - ez;
      const d = Math.sqrt(x * x + y * y + z * z);
      px = (t[o + 3] * focal) / d;
      const now = d <= full ? 1 : chunkShare(d, reach);
      const xt = t[o] - then[0];
      const yt = t[o + 1] - then[1];
      const zt = t[o + 2] - then[2];
      const dThen = Math.sqrt(xt * xt + yt * yt + zt * zt);
      opacity = treeOpacity(i / c.count, now, chunkShare(dThen, then[3])) * c.arrived;
    };
    for (const c of this.loaded) {
      if (!c.inView || c.arrived <= 0 || !c.mesh || c.need === 0) continue;
      for (const cell of c.cells) {
        const dx = Math.max(cell.x0 - ex, 0, ex - cell.x0 - CELL_M);
        const dz = Math.max(cell.z0 - ez, 0, ez - cell.z0 - CELL_M);
        const dy = Math.max(cell.minY - ey, 0, ey - cell.maxY);
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const least = floorPx * d;
        if (cell.maxH * focal < least) continue;
        const list = cell.byHeight;
        for (let k = 0; k < list.length; k++) {
          const i = list[k];
          const hf = c.trees[i * TREE_STRIDE + 3] * focal;
          if (hf < least) break;
          // (Thinned out, or no larger than its variant's floor even at the cell's nearest: not measured.)
          if (i >= c.need || hf < floors[c.variant![i]] * d) continue;
          measure(c, i);
          if (px < floors[c.variant![i]] || opacity <= 0) continue;
          add(c, i, px, opacity);
        }
      }
    }
    for (let k = 0; k < this.activeCount; k++) {
      const c = this.activeChunk[k];
      const i = this.activeTree[k];
      if (!c || c.stamp[i] === stamp || !c.mesh) continue;
      measure(c, i);
      // Out of view, too small or thinned out: back to its far card (at once if it no longer shows).
      add(c, i, px, c.inView ? opacity : 0);
    }

    // What the trees fading out of a set still hold of it.
    const held = { meshTriangles: 0, middle: 0, near: 0 };
    for (let k = 0; k < n; k++) {
      const c = this.candChunk[k];
      const i = this.candTree[k];
      if (c.t[i] >= 1) continue;
      const from = c.from[i];
      if (from === LEVEL_MESH) held.meshTriangles += TREE_VARIANTS[this.candVariant[k]].triangles;
      else if (from === LEVEL_MIDDLE) held.middle++;
      else if (from === LEVEL_NEAR) held.near++;
    }
    // Planned over the trees that may take a finer level (at least MIN_PLAN_PX on screen, and showing); the rest at 0.
    if (this.candPlanPx.length < n) this.candPlanPx = new Float32Array(this.candPx.length);
    for (let k = 0; k < n; k++) {
      this.candPlanPx[k] = this.candPx[k] >= this.minPx[this.candVariant[k]] && this.candOpacity[k] > 0 ? this.candPx[k] : 0;
    }
    const list = { n, px: this.candPlanPx, variant: this.candVariant };
    const floor = treeMiddleMinPx(input.pitchDeg);
    this.middleMin = dt === Infinity || floor <= this.middleMin ? floor : Math.min(floor, this.middleMin * Math.exp(TREE_PLAN_EASE * dt));
    const levels = planTreeLevels(list, plan, prev, { dt: dt === Infinity ? 0 : dt, middleMinPx: this.middleMin, held });
    this.levelState = levels.state;
    this.planEasing = this.middleMin !== floor || levels.easing;

    // Each tree's level, its fade, its far card's window and its place in the near and mesh sets.
    const middleVariant = this.plan.middle?.variant ?? -1;
    const fills = new Map<InstancedMesh, number>();
    for (const s of [sets.near, ...sets.meshes.values()]) if (s) fills.set(s, 0);
    const dirty = new Map<Chunk, [number, number]>();
    let partial = 0;
    let active = 0;
    const f: TreeLevelFade = { level: LEVEL_FAR, from: LEVEL_FAR, t: 1 };
    // Puts tree i of chunk c, of variant v, in set s with its window at level l (if it has one there).
    const put = (s: InstancedMesh | null | undefined, l: number, c: Chunk, i: number, v: number) => {
      if (!s) return;
      const w = fadeWindow(f, l, this.win);
      if (!(w[0] < w[1])) return;
      const at = fills.get(s)!;
      if (at >= s.instanceMatrix.count) return;
      this.treeMatrix(c, i, s.instanceMatrix.array as Float32Array, at * 16);
      this.treeColour(c, i, s.instanceColor!.array as Float32Array, at * 3);
      const win = (s.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
      win[at * 3] = assets.stripOf(v);
      win[at * 3 + 1] = w[0];
      win[at * 3 + 2] = w[1];
      fills.set(s, at + 1);
    };
    for (let k = 0; k < n; k++) {
      const c = this.candChunk[k];
      const i = this.candTree[k];
      const v = this.candVariant[k];
      f.level = c.level[i]; f.from = c.from[i]; f.t = c.t[i];
      const before = f.t >= 1 ? f.level : -1;
      const shows = this.candPlanPx[k] > 0;
      const seed = (c.trees[i * TREE_STRIDE + 7] * 7.31 + c.trees[i * TREE_STRIDE + 5] * 3.17) % 1;
      const target = shows ? treeLevelOf(this.candPlanPx[k], levels.sizes[v], seed, f.level) : LEVEL_FAR;
      stepTreeFade(f, target, this.candOpacity[k] > 0 ? dt : Infinity);
      c.level[i] = f.level; c.from[i] = f.from; c.t[i] = f.t;
      if (f.t < 1) partial++;
      // The far card's window, written when it changes.
      if (i < c.written && (before !== LEVEL_FAR || f.level !== LEVEL_FAR || f.t < 1)) {
        const win = (c.mesh!.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
        const w = fadeWindow(f, LEVEL_FAR, this.win);
        if (win[i * 3 + 1] !== w[0] || win[i * 3 + 2] !== w[1]) {
          win[i * 3 + 1] = w[0];
          win[i * 3 + 2] = w[1];
          const r = dirty.get(c);
          if (r) { r[0] = Math.min(r[0], i); r[1] = Math.max(r[1], i); } else dirty.set(c, [i, i]);
        }
      }
      if (f.level === LEVEL_FAR && f.t >= 1) continue;
      // Still finer than a far card, or fading: planned again next time.
      if (active === this.activeTree.length) this.activeTree = grown(this.activeTree, active + 1);
      this.activeChunk[active] = c;
      this.activeTree[active] = i;
      active++;
      put(sets.near, LEVEL_NEAR, c, i, v);
      put(sets.meshes.get(v), LEVEL_MESH, c, i, v);
      if (middleVariant >= 0 && TREE_VARIANTS[middleVariant].middleOf === v) put(sets.meshes.get(middleVariant), LEVEL_MIDDLE, c, i, v);
    }
    this.activeCount = active;
    this.activeChunk.length = active;
    this.candChunk.length = 0;
    this.partialLevels = partial;
    this.planned = n;
    for (const [c, [lo, hi]] of dirty) {
      const attr = c.mesh!.geometry.getAttribute('treeInstance') as InstancedBufferAttribute;
      attr.addUpdateRange(lo * 3, (hi - lo + 1) * 3);
      attr.needsUpdate = true;
    }
    for (const [s, count] of fills) {
      s.count = count;
      for (const attr of this.cardAttributes(s)) {
        attr.clearUpdateRanges();
        attr.addUpdateRange(0, Math.max(count, 1) * attr.itemSize);
        attr.needsUpdate = true;
      }
    }
    return this.planEasing || partial > 0;
  }

  /**
   * The plan this frame can afford: what the room leaves after the far cards (as counted) and the near cap for the
   * meshes and the pruned meshes, shared between them as the plan shares its own.
   */
  private roomPlan(room: number): TreePlan {
    const p = this.plan;
    if (!Number.isFinite(room)) return p;
    const middleTris = p.middle ? p.middle.cap * TREE_VARIANTS[p.middle.variant].triangles : 0;
    const want = p.meshTriangles + middleTris;
    const left = room - this.farTriangles() - (p.nearCards ? p.nearCap * IMPOSTOR_TRIANGLES : 0);
    const k = Math.min(1, Math.max(0, left / want));
    if (k >= 1) return p;
    return {
      ...p,
      meshTriangles: Math.floor(p.meshTriangles * k),
      middle: p.middle ? { ...p.middle, cap: Math.floor(p.middle.cap * k) } : null,
    };
  }

  private farTriangles(): number {
    let t = 0;
    for (const c of this.loaded) {
      if (!c.mesh || !c.mesh.visible) continue;
      if (c.inView) t += c.need * IMPOSTOR_TRIANGLES;
      if (c.mesh.castShadow) t += c.need * IMPOSTOR_TRIANGLES;
    }
    return t;
  }

  /** What the sets ask the renderer for, both passes. */
  private count(): ForestFrame {
    const out: ForestFrame = { trees: 0, triangles: 0, calls: 0, pending: false, changing: false, mustDraw: false };
    for (const c of this.loaded) {
      if (!c.mesh || !c.mesh.visible) continue;
      if (c.inView) { out.trees += c.need; out.triangles += c.need * IMPOSTOR_TRIANGLES; out.calls++; }
      if (c.mesh.castShadow) { out.triangles += c.need * IMPOSTOR_TRIANGLES; out.calls++; }
    }
    const sets = this.sets;
    if (!sets) return out;
    if (sets.near && sets.near.count > 0) { out.triangles += sets.near.count * IMPOSTOR_TRIANGLES; out.calls++; }
    for (const [v, m] of sets.meshes) if (m.count > 0) { out.triangles += m.count * TREE_VARIANTS[v].triangles; out.calls++; }
    return out;
  }

  /**
   * For tests: holds the reach the trees ask for at `m` metres (at least 1; null: back to what the screen asks for),
   * so the fade from trees to tint can be looked at with the camera still.
   */
  setReachLimit(m: number | null): void {
    this.reachLimit = m === null ? null : Math.max(1, m);
  }
  private reachLimit: number | null = null;

  /** The reach this frame (for tests), and the one the screen asks for. */
  get reachNow(): { reach: number; target: number } {
    return { reach: this.reach, target: this.reachWant };
  }

  /** For tests: the sets as drawn (the chunks' far cards drawn this frame). */
  get drawSets(): { far: InstancedMesh[]; near: InstancedMesh | null; meshes: Map<number, InstancedMesh> } | null {
    if (!this.sets) return null;
    const far = this.loaded.filter((c) => c.mesh?.visible).map((c) => c.mesh!);
    return { far, near: this.sets.near, meshes: this.sets.meshes };
  }

  /**
   * For tests: the last frame's figures; the reach; chunks part way through arriving; chunks loaded; planned trees
   * part way through a change of level; whether the trees' thinning is still fading (the eye or reach of FADE_S ago
   * differs from now); GPU bytes of the chunks' card buffers.
   */
  stats(): ForestFrame & { reach: number; arriving: number; chunks: number; partial: number; planned: number; lagging: boolean;
    cardBytes: number } {
    let arriving = 0;
    let cardBytes = 0;
    for (const c of this.loaded) {
      if (c.arrived > 0 && c.arrived < 1) arriving++;
      if (c.mesh) cardBytes += c.mesh.instanceMatrix.count * (16 + 3 + 3) * 4;
    }
    const t = this.lag.then;
    const lagging = t[0] !== _eye.x || t[1] !== _eye.y || t[2] !== _eye.z || t[3] !== this.reach;
    return { ...this.lastFrame, reach: this.reach, arriving, chunks: this.loaded.length, partial: this.partialLevels,
      planned: this.planned, lagging, cardBytes };
  }
}
