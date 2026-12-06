/**
 * The forest as drawn: the baked trees (trees/{tx}_{tz}.bin, 4 million of them) shown with the tree models of
 * trees/treeAssets.ts, thinned with distance (thinning.ts) and handed over to the terrain's far tint.
 *
 * How far. The trees reach out to where one of TREE_REF_M stands TREE_MIN_PX device pixels tall (at most the quality's
 * treeDistance). Within FULL_SHARE_DISTANCE of the reach every tree is drawn; beyond, a share that falls to none at the
 * reach, each tree by its rank (thinning.ts), and the terrain's tint stands in for the rest.
 *
 * What gives way. The trees' draw calls (the quality's treeCalls, and the frame's call room), their number (treeCap) and
 * their triangles (the frame's room) are kept by the chunks drawn, nearest first, and by the reach (fitReach):
 *   1. past the calls, the farthest chunks are left to the tint;
 *   2. past the cap or the room, the reach comes in, but not inside NEAR_REACH_M (the trees within NEAR_FULL_M stay
 *      whole); past them still, the chunks beyond NEAR_FULL_M are left to the tint, and only where the chunks within
 *      it pass them alone (a chunk is drawn as a prefix of its trees by rank, so a chunk near the eye counts whole)
 *      does the reach come in further, for them;
 *   3. a chunk left to the tint fades out over LEAVE_S (its arrival), one taken up fades in over ARRIVAL_S. The goal
 *      keeps CALL_SPARE calls for chunks fading out, and in the live loop the reach and the goal aim TREE_SPARE under
 *      the cap and the room, for what a frame in motion adds before the reach has come in (a chunk nearing, one turning
 *      into view, those fading out); and a chunk taken up waits to arrive until it fits beside those drawn;
 *   4. the reach moves by at most REACH_RATE (a factor e^(REACH_RATE · dt)) a frame, both ways;
 *   5. and whatever a frame would still draw past the calls, the cap or the room (the trees fading out of a reach that
 *      came in, a chunk turning into view) is cut that frame, farthest first: first the trees only fading out, then the
 *      farthest chunks' highest ranks (their `limit`, which the tint reads as well, so it stands in for every tree cut).
 * Near trees are the last to give way (2).
 *
 * The far cards. Every tree is a far card (its shadow, and its view where nothing finer draws it). A loaded chunk holds
 * its trees' cards in its own InstancedMesh, in rank order (any prefix is an even thinning), as far as the prefix it
 * needs (the share at its nearest point). Cards are written CARDS_PER_FRAME a 60th of a second at most (a slow frame up
 * to CARD_FRAMES_MOST times as many), nearest chunk first (the chunks within NEAR_KEEP_M whether in view or not, so
 * turning finds them ready); a chunk fades in once written as far as it needs, and a partly written one draws its
 * written prefix only (its limit says so to the tint). A frame then only sets how many cards each chunk draws and in
 * which passes; within the prefix each tree's shader works out its own share and draws it or not (forestHook). A chunk
 * is one draw call in each pass it is drawn in.
 *
 * Card memory. The cards' buffers, on the graphics chip and their copies kept to write windows into, stay within the
 * quality's treeCardBytes: past it, the cards of chunks that draw none go, those out of view longest first, those in
 * view (beyond the reach, or left to the tint) after them, the near ones last; their trees are kept, and their cards are
 * written again, as on a first arrival, when they are needed.
 *
 * The levels. How a tree near enough to be larger than MIN_PLAN_PX on screen is drawn (its mesh, the bare tree's pruned
 * mesh, a near or a far card) comes from levels.ts: planTreeLevels sets the boundaries from the trees in view, within
 * the sets' caps, and each tree takes one level at a time at its own threshold (treeLevelOf), changing level by a timed
 * cross-fade (stepTreeFade). Only the trees above MIN_PLAN_PX on screen, found per CELL_M cell tallest first, and those
 * still at a finer level or fading are planned, and only in a frame where the camera, the trees or a fade moved. Their
 * far cards' windows are written into their chunk's buffer when they change; the near and mesh sets are filled from them.
 *
 * Fades, and the sleep rule. A tree's opacity is its rank's (thinning.ts treeOpacity: now and FADE_S ago, FadeLag) times
 * its chunk's arrival, within its chunk's limit; a change of level is a TREE_LEVEL_FADE_S cross-fade. Everything that
 * moves with time alone (the lag, the reach, a level fade, an arrival, cards still to write, a boundary easing) reports
 * `changing` until it is done, and a camera at rest then shows every tree wholly one thing (`partial` 0). A quality
 * change fades every chunk out, swaps the assets and fades them in.
 *
 * One dither. The shaders work each tree's opacity out again from its rank, its distance from the eye now and then and
 * its chunk's arrival and limit (FOREST_GLSL); a tree's windows are scaled by it, so its levels and its fade are one
 * screen-door pattern. In the shadow pass a tree shrinks about its base by its opacity instead. The terrain's tint reads
 * the same uniforms (FOREST_GLSL forestTreeShare): the trees drawn and the tint add up to the same forest at every moment.
 * Each chunk also writes, once, how many trees stand on each 20 m square (ForestTint.cover), so the terrain lays its
 * forest floor under every tree drawn, and not under land cover alone.
 *
 * Seating. The bake stores each trunk base on the finest terrain (formats.ts); farther off the terrain is drawn on a
 * coarser grid (cdlod.ts), up to several metres above or below. Each tree carries the coarse surface's height under it
 * on the 20 m and 40 m grids (packed into instanceColor.b), and the shaders seat it on the surface drawn at its
 * distance, morphing as the terrain does.
 *
 * Loading. Nothing waits for the trees: the tree index, the chunks near the eye and in view (CHUNK_CONCURRENCY at a
 * time, nearest first) and the tree assets load in the background, the chunks read and prepared in a Worker
 * (chunkWorker.ts, chunkPrep.ts), the assets in another; then prepare() runs a step each frame. If the assets cannot be
 * loaded or compiled, the forest draws no trees and the tint stands in.
 */
import {
  Box3, DataTexture, Frustum, Group, InstancedBufferAttribute, InstancedMesh, LinearFilter, Matrix4, RGFormat, Sphere,
  UnsignedByteType, Vector3, Vector4, RedFormat, type OrthographicCamera, type PerspectiveCamera, type Scene, type WebGLRenderer,
} from 'three';
import { CHUNK_SIZE, type MapMeta, type TreeIndex } from '../data/formats';
import { fetchTreeChunk, loadTreeIndex, type TreeChunk } from '../data/load';
import { QUALITY, type Quality } from '../quality';
import { lodRanges, morphStart } from '../terrain/cdlod';
import {
  CELL_M, CELL_TREE_STRIDE, ChunkGrid, COVER_PER_CHUNK, CROWN_MAX_M, CROWN_PER_HEIGHT, GIRTH_SPREAD, gridHeights, prepareTrees, SEAT_BASE,
  SEAT_GRIDS, SEAT_STEPS, SEAT_ZERO, seatOn, TREE_STRIDE, type PreparedTrees, type PrepRequest,
} from './chunkPrep';
import type { ChunkJob } from './chunkWorker';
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

export {
  CELL_M, CROWN_MAX_M, CROWN_PER_HEIGHT, CROWN_PER_SPACING, crownRadius, GIRTH_SPREAD, packSeat, SEAT_GRIDS, treeHashes,
  TREE_COVER_FULL, TREE_COVER_M, unpackSeat,
} from './chunkPrep';

/** Snow on the trees (treeMaterials.ts uTreeSnow: 0 green, 1 laden). A later stage drives it. */
export const TREE_SNOW = 0.5;

/** The trees reach to where a tree TREE_REF_M tall (about the real forest's median) stands TREE_MIN_PX tall on screen. */
export const TREE_REF_M = 20;
export const TREE_MIN_PX = 9;
/** The reach the screen asks for is never closer than this (m). */
export const MIN_REACH_M = 300;
/** Within this distance of the eye (m) the trees are never thinned to fit: the reach comes in no closer than NEAR_REACH_M. */
export const NEAR_FULL_M = 1000;
export const NEAR_REACH_M = NEAR_FULL_M / FULL_SHARE_DISTANCE;
/** The reach changes by at most a factor e^(REACH_RATE · dt) a frame, in or out (about 1.2 % a frame at 60 a second). */
export const REACH_RATE = 0.7;
/** Seconds over which a chunk's trees fade in when they can first be drawn; and out when left to the tint. */
export const ARRIVAL_S = 0.6;
export const LEAVE_S = 0.3;
/** Half the width (m) of the soft edge between two chunks' arrivals, read the same by trees and tint. */
export const ARRIVAL_EDGE_M = 60;
/** A chunk is loaded while its bounding sphere, grown by this, meets the view, or it lies within NEAR_ALL_M of the eye. */
export const VIEW_MARGIN_M = 150;
export const NEAR_ALL_M = 900;
/** Chunks within this distance keep their cards written (and lose them last), in view or not. */
export const NEAR_KEEP_M = 1300;
/** A tree casts a shadow if its crown spans at least this many shadow-map texels. */
export const SHADOW_MIN_TEXELS = 2;
/** Chunks loaded at once, and the most trees kept loaded (whole chunks; the farthest let go first). */
const CHUNK_CONCURRENCY = 3;
export const RESIDENT_TREES = 700_000;
/** A chunk that fails to load is tried this many times in all. */
const CHUNK_TRIES = 4;
/**
 * Cards written in a frame at most, at 60 frames a second (about 1 ms at a fourfold CPU throttle, the measure of a
 * phone). A longer frame writes as many more as its length asks, up to CARD_FRAMES_MOST times (half a second's worth):
 * the cards arrive in the same time however slowly the frames come, and writing them stays the same small share of a
 * frame, whatever its length.
 */
export const CARDS_PER_FRAME = 1500;
const CARD_FRAMES_MOST = 30;
/** Bytes a card takes: its matrix, instanceColor and window (floats), on the graphics chip and again in its CPU copy. */
export const CARD_BYTES = (16 + 3 + 3) * 4 * 2;
/** A chunk's card buffer holds at least this many trees; it is sized to what it needs and this much more, in blocks. */
const MIN_CAPACITY = 256;
const CAPACITY_SPARE = 1.2;
/** Draw calls the chunk goal leaves for chunks fading out. */
const CALL_SPARE = 4;
/** In the live loop, the share of the cap and the room the reach and the chunk goal leave for motion (see the header). */
const TREE_SPARE = 0.1;
/** A chunk drawn is preferred to one not drawn as if this much nearer (a share of its distance): no flicker at the edge. */
const GOAL_STICKY = 0.9;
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

/** The bare share at a trunk base this high above sea level. */
export function bareShare(y: number): number {
  return BARE_SHARE * Math.min(Math.max((BARE_HIGH_M - y) / (BARE_HIGH_M - BARE_LOW_M), 0), 1);
}

/** Which variant (an index into TREE_VARIANTS) a tree is under a plan: a bare tree by height and hash, else a spruce. */
export function treeVariant(plan: TreePlan, y: number, hashA: number): number {
  return variantPicker(plan)(y, hashA);
}

/** The girth (x and z scale over the height) of a tree of height h, crown radius crownR (in heights), girth hash u. */
export function treeGirth(h: number, crownR: number, u: number, spacing = Infinity): number {
  return Math.min(CROWN_PER_HEIGHT * h, CROWN_MAX_M, 0.62 * spacing) * (1 + GIRTH_SPREAD * (2 * u - 1)) / (crownR * h);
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
    // The rest of [p, 1) spread over the spruces.
    const u = p < 1 ? (hashA - p) / (1 - p) : 0;
    return spruces[Math.min(spruces.length - 1, Math.floor(u * spruces.length))];
  };
}

/** The uniforms the forest shares with the terrain's tint (terrainMaterial.ts) and its own trees' shaders. */
export interface ForestTint {
  /**
   * Per chunk (row-major from the north-west): R, how far its trees have arrived, 0 to 1; G, its limit, the rank below
   * which its trees may be drawn at all (1: every one). Read through FOREST_GLSL.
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
 * GLSL for both the trees and the terrain's tint: the uniforms of ForestTint, a chunk's arrival with soft edges and its
 * limit, a tree's opacity (thinning.ts treeOpacity at its distance now and then, times the arrival where it stands,
 * within the limit) and the share of the forest the drawn trees stand for at a point (thinning.ts meanOpacity, each
 * share within the limit, times the arrival).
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
float forestLimit(vec2 xz) {
  // The chunk's own (no filtering: a tree is drawn by its own chunk's cards).
  ivec2 size = textureSize(uForestArrival, 0);
  ivec2 t = clamp(ivec2(floor((xz - uForestChunks.xy) * uForestChunks.z)), ivec2(0), size - 1);
  return texelFetch(uForestArrival, t, 0).g;
}
float forestShareNow(vec3 p) { return 1.0 - smoothstep(uForestFade.x, uForestFade.y, distance(p, uForestEye)); }
float forestShareThen(vec3 p) { return 1.0 - smoothstep(uForestFade.z, uForestFade.w, distance(p, uForestEyeThen)); }
float forestOpacity(vec3 base, float rank) {
  if (rank >= forestLimit(base.xz)) return 0.0;
  float a = forestShareNow(base) - rank;
  float b = forestShareThen(base) - rank;
  float sum = abs(a) + abs(b);
  return (sum > 0.0 ? (max(a, 0.0) + max(b, 0.0)) / sum : 0.0) * forestArrival(base.xz);
}
float forestTreeShare(vec3 p) {
  float l = forestLimit(p.xz);
  return 0.5 * (min(forestShareNow(p), l) + min(forestShareThen(p), l)) * forestArrival(p.xz);
}`;

/** The forest's part of the trees' shaders: each tree's opacity, its windows scaled by it (see the header). */
export function forestHook(tint: ForestTint, seat: { value: Vector4 }, lift: { value: number },
  shadowTexel: { value: number }): TreeShaderHook {
  return {
    key: '-forest4',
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
  /** A chunk loaded and prepared elsewhere (a Worker); without it, chunk() is prepared on the main thread. */
  prepared?(key: string, req: PrepRequest): Promise<PreparedTrees>;
  assets(plan: TreePlan, hook: TreeShaderHook): Promise<TreeAssets>;
}

/** The chunks' Worker (one, kept), its jobs by id; null once it failed (the main thread prepares from then on). */
let chunkWorker: Worker | null | undefined;
const chunkJobs = new Map<number, { resolve: (p: PreparedTrees) => void; reject: (e: Error) => void }>();
let nextJob = 0;

function prepareInWorker(key: string, req: PrepRequest): Promise<PreparedTrees> {
  if (chunkWorker === undefined) {
    try {
      chunkWorker = new Worker(new URL('./chunkWorker.ts', import.meta.url), { type: 'module' });
      chunkWorker.onmessage = (e: MessageEvent<{ id: number; ok: true; data: PreparedTrees } | { id: number; ok: false; reason: string }>) => {
        const job = chunkJobs.get(e.data.id);
        chunkJobs.delete(e.data.id);
        if (!job) return;
        if (e.data.ok) job.resolve(e.data.data); else job.reject(new Error(e.data.reason));
      };
      chunkWorker.onerror = (e) => {
        chunkWorker?.terminate();
        chunkWorker = null;
        for (const job of chunkJobs.values()) job.reject(new Error(e.message || 'the chunk worker failed'));
        chunkJobs.clear();
      };
    } catch {
      chunkWorker = null;
    }
  }
  if (!chunkWorker) return fetchTreeChunk(key).then((c) => prepareTrees(c, req));
  const id = nextJob++;
  const job: ChunkJob = { id, key, base: new URL('data/', document.baseURI).href, req };
  return new Promise((resolve, reject) => {
    chunkJobs.set(id, { resolve, reject });
    chunkWorker!.postMessage(job, req.seats ? req.seats.map((s) => s.buffer as ArrayBuffer) : []);
  });
}

export const DEFAULT_SOURCE: ForestSource = {
  index: () => loadTreeIndex(),
  chunk: (key) => fetchTreeChunk(key),
  prepared: typeof Worker !== 'undefined' && typeof document !== 'undefined' ? prepareInWorker : undefined,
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
  /** Draw calls the trees may take this frame, both passes; Infinity: no limit but the quality's treeCalls. */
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

/** A near or mesh set as planLevels fills it: its arrays, its slots, the next slot. */
interface SetFill {
  mesh: InstancedMesh; at: number; slots: number;
  matrix: Float32Array; colour: Float32Array; win: Float32Array;
}

/** A cell of a loaded chunk: its trees, tallest first, and their places and heights, for finding the trees large on screen. */
interface Cell {
  x0: number; z0: number; minY: number; maxY: number;
  maxH: number;
  byHeight: Uint32Array;
  /** x, y, z, height of each, CELL_TREE_STRIDE floats, in byHeight's order. */
  trees: Float32Array;
}

/** A loaded chunk. */
interface Chunk {
  key: string; tx: number; tz: number; id: number;
  count: number;
  trees: Float32Array;
  cells: Cell[];
  /** Its tallest tree (m). */
  maxH: number;
  /** Where its trees stand, crowns and tops included: a box, and the sphere round it (three culls by the sphere). */
  box: Box3;
  sphere: Sphere;
  /** Per tree: its level, the level it fades from, how far (1: done), and the frame it was last planned in. */
  level: Uint8Array; from: Uint8Array; t: Float32Array; stamp: Uint32Array;
  /** Per tree under the current plan: its variant (as far as its cards are written). */
  variant: Uint8Array;
  /** Its far cards: the mesh, the trees written into it (a prefix); whether memory stopped them short of what it needs. */
  mesh: InstancedMesh | null; written: number; short: boolean;
  /** The prefix it would draw at the reach (now and then); the part of it the frame draws (the mesh's count). */
  need: number; drawn: number;
  /** The cards it should hold written (writeCards). */
  want: number;
  /** Whether it is taken up (fading in, or drawn) or left to the tint (fading out); how far it has arrived; once whole. */
  goal: boolean; arrived: number; whole: boolean;
  /** Its limit, as stored (G, 0 to 255). */
  limit: number;
  inView: boolean; inShadow: boolean;
  /** The frame it was last in the view or the shadow pass. */
  seen: number;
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

const byNear = (a: Chunk, b: Chunk) => a.dNow - b.dNow;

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
  /** The chunks loaded, in no order; and those in the view or the shadow pass, nearest first (this frame's). */
  private readonly loaded: Chunk[] = [];
  private order: Chunk[] = [];
  /** Whether any chunk drew trees in the last frame (fitReach). */
  private showing = false;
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
  private reachTarget = 0;
  /** Triangles of the room kept for the meshes, pruned meshes and near cards (see settleReserve). */
  private reserve = Infinity;
  private levelState: TreeLevelState | null = null;
  private middleMin = treeMiddleMinPx(0);
  private planEasing = false;
  /** The trees planned last frame that are not wholly far cards (chunk, index). */
  private activeChunk: (Chunk | null)[] = [];
  private activeTree = new Int32Array(1024);
  private activeCount = 0;
  private stampNow = 0;
  private frameNo = 0;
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
  /** Trees the last frame cut to keep within its limits (what gives way, 5), and cards it wrote. */
  private cut = 0;
  private wrote = 0;
  /** Bytes of the chunks' card buffers (both copies), and the most they may take. */
  private cardBytes = 0;
  private readonly retry = new Map<string, number>();
  private readonly ground: ((x: number, z: number) => number) | null;
  private readonly seat = { value: new Vector4() };
  private readonly lift = { value: 0 };
  private readonly shadowTexel = { value: 1e9 };
  private seatGrids: [ChunkGrid, ChunkGrid] | null = null;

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
    this.arrivalBytes = new Uint8Array(this.chunkCols * this.chunkRows * 2);
    const arrival = new DataTexture(this.arrivalBytes, this.chunkCols, this.chunkRows, RGFormat, UnsignedByteType);
    const per = COVER_PER_CHUNK;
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
    this.tint.cover.value.clearUpdateRanges();
    this.tint.cover.value.needsUpdate = true;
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

  /** A chunk's cards and level state go (its trees stay); it arrives again once its cards are written again. */
  private dropCards(c: Chunk): void {
    if (c.mesh) {
      this.object.remove(c.mesh);
      this.cardBytes -= c.mesh.instanceMatrix.count * CARD_BYTES;
      releaseInstanced(c.mesh);
      c.mesh = null;
    }
    c.written = 0;
    c.short = false;
    c.drawn = 0;
    c.level.fill(LEVEL_FAR);
    c.t.fill(1);
    // Its trees planned go with it.
    for (let k = 0; k < this.activeCount; k++) if (this.activeChunk[k] === c) this.activeChunk[k] = null;
    this.setArrival(c, 0);
  }

  dispose(): void {
    this.dropAssets();
    this.assetState = 'failed';
    this.tint.arrival.value.dispose();
    this.tint.cover.value.dispose();
  }

  /** For tests: trees the chunks' cards draw now, as stored and as placed (position from its instance matrix). */
  sample(most: number): { stored: [number, number, number]; placed: [number, number, number]; variant: number }[] {
    const out: { stored: [number, number, number]; placed: [number, number, number]; variant: number }[] = [];
    for (const c of this.loaded) {
      if (!c.mesh) continue;
      const m = c.mesh.instanceMatrix.array as Float32Array;
      for (let i = 0; i < c.drawn && out.length < most; i += 7) {
        const o = i * TREE_STRIDE;
        const t = c.trees;
        out.push({ stored: [t[o], t[o + 1], t[o + 2]], placed: [m[i * 16 + 12], m[i * 16 + 13], m[i * 16 + 14]],
          variant: c.variant[i] });
      }
    }
    return out;
  }

  /** Steps the forest for a frame (see the header); call before rendering. */
  update(input: ForestInput): ForestFrame {
    const { camera } = input;
    const still = this.still || !Number.isFinite(input.dt);
    const dt = still ? Infinity : Math.max(input.dt, 0);
    this.frameNo++;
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
    const pending = this.choose(focal, shadow !== null);
    const limits = this.limits(input);
    const reachMoving = this.fitReach(limits, dt);
    // (While no tree shows there is nothing to fade from: the lag starts from now.)
    const lagging = this.lag.step(this.showing ? dt : Infinity, [_eye.x, _eye.y, _eye.z, this.reach]);
    const then = this.lag.then;
    this.tint.eye.value.copy(_eye);
    this.tint.eyeThen.value.set(then[0], then[1], then[2]);
    this.tint.fade.value.set(FULL_SHARE_DISTANCE * this.reach, this.reach, FULL_SHARE_DISTANCE * then[3], then[3]);
    const cardsMoving = this.layout(limits, shadow !== null, dt);
    const planChanging = this.planLevels(input, focal, dt, lagging || cardsMoving);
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
    frame.changing = lagging || reachMoving || cardsMoving || planChanging || reserveMoving || this.assetState === 'leaving'
      || this.assetState === 'loading' || this.assetState === 'preparing' || this.loading > 0;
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
    const [tx, tz] = key.split('_').map(Number);
    const x0 = this.tint.chunks.value.x + tx * CHUNK_SIZE;
    const z0 = this.tint.chunks.value.y + tz * CHUNK_SIZE;
    const g = this.ground;
    const req: PrepRequest = { tx, tz, x0, z0,
      seats: g ? [gridHeights(g, SEAT_GRIDS[0], x0, z0), gridHeights(g, SEAT_GRIDS[1], x0, z0)] : null };
    const ready = this.source.prepared ? this.source.prepared(key, req) : this.source.chunk(key).then((c) => prepareTrees(c, req));
    ready.then((p) => {
      this.loading--;
      if (this.chunkStates.get(key)?.status !== 'loading') return;
      const data = this.adopt(p, tx, tz);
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

  /** Takes a prepared chunk in: its cover into the tint's (those rows uploaded), its cells and its bounds. */
  private adopt(p: PreparedTrees, tx: number, tz: number): Chunk {
    const n = p.count;
    const sq = COVER_PER_CHUNK;
    const cols = this.chunkCols * sq;
    const cover = this.tint.cover.value;
    for (let j = 0; j < sq && tx >= 0 && tx < this.chunkCols && tz >= 0 && tz < this.chunkRows; j++) {
      const at = (tz * sq + j) * cols + tx * sq;
      this.coverBytes.set(p.cover.subarray(j * sq, (j + 1) * sq), at);
      // (three counts a texture's update ranges in four components a texel, whatever its format.)
      cover.addUpdateRange(at * 4, sq * 4);
    }
    this.coverDirty = true;
    const cells: Cell[] = [];
    let maxH = 0;
    for (let u = 0; u < p.cellStart.length - 1; u++) {
      const o = u * 5;
      const [s, e] = [p.cellStart[u], p.cellStart[u + 1]];
      cells.push({ x0: p.cells[o], z0: p.cells[o + 1], minY: p.cells[o + 2], maxY: p.cells[o + 3], maxH: p.cells[o + 4],
        byHeight: p.order.subarray(s, e), trees: p.cellTrees.subarray(s * CELL_TREE_STRIDE, e * CELL_TREE_STRIDE) });
      maxH = Math.max(maxH, p.cells[o + 4]);
    }
    const b = p.box;
    const box = new Box3(new Vector3(b[0], b[1], b[2]), new Vector3(b[3], b[4], b[5]));
    return {
      key: p.key, tx, tz, id: tz * this.chunkCols + tx, count: n, trees: p.trees, cells, maxH, box,
      sphere: box.getBoundingSphere(new Sphere()),
      level: new Uint8Array(n).fill(LEVEL_FAR), from: new Uint8Array(n).fill(LEVEL_FAR), t: new Float32Array(n).fill(1),
      stamp: new Uint32Array(n), variant: new Uint8Array(n), mesh: null, written: 0, short: false, need: 0, drawn: 0, want: 0,
      goal: false, arrived: 0, whole: false, limit: 0, inView: false, inShadow: false, seen: 0, dNow: Infinity, dThen: Infinity,
    };
  }

  /**
   * How far a tree with this stored base must move up to stand on the 20 m and the 40 m grid's surface (m), on its
   * chunk's grids.
   */
  seatOf(x: number, y: number, z: number): [number, number] {
    const g = this.ground;
    if (!g) return [0, 0];
    const { x: mapX, y: mapZ } = this.tint.chunks.value;
    const x0 = mapX + Math.floor((x - mapX) / CHUNK_SIZE) * CHUNK_SIZE;
    const z0 = mapZ + Math.floor((z - mapZ) / CHUNK_SIZE) * CHUNK_SIZE;
    if (this.seatGrids?.[0].x0 !== x0 || this.seatGrids[0].z0 !== z0) {
      this.seatGrids = [new ChunkGrid(gridHeights(g, SEAT_GRIDS[0], x0, z0), SEAT_GRIDS[0], x0, z0),
        new ChunkGrid(gridHeights(g, SEAT_GRIDS[1], x0, z0), SEAT_GRIDS[1], x0, z0)];
    }
    return seatOn(x, y, z, this.seatGrids[0], this.seatGrids[1]);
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

  /** The sets' draw calls at most (each is drawn in the view only). */
  private setCalls(): number {
    const p = this.plan;
    return (p.nearCards ? 1 : 0) + p.meshes.length + (p.middle ? 1 : 0);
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
   * farthest past RESIDENT_TREES; marks each loaded chunk in view, in the shadow pass or neither, and orders those in
   * either nearest first. Returns whether a chunk in view is loading.
   */
  private choose(focal: number, shadows: boolean): boolean {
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
    this.order.length = 0;
    for (const c of this.loaded) {
      c.dNow = this.nearest(c, _eye.x, _eye.y, _eye.z);
      c.inView = _frustum.intersectsSphere(c.sphere);
      c.inShadow = shadows && c.count > 0 && this.castsShadow(c) && _shadowFrustum.intersectsBox(c.box);
      if (c.inView || c.inShadow) { c.seen = this.frameNo; this.order.push(c); }
    }
    this.order.sort(byNear);
    return pending;
  }

  /** The distance from a point to a chunk's nearest tree base or top could be at (its box). */
  private nearest(c: Chunk, x: number, y: number, z: number): number {
    const b = c.box;
    const dx = Math.max(b.min.x - x, 0, x - b.max.x);
    const dy = Math.max(b.min.y - y, 0, y - b.max.y);
    const dz = Math.max(b.min.z - z, 0, z - b.max.z);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  private unload(c: Chunk): void {
    this.dropCards(c);
    this.chunkStates.delete(c.key);
    this.loaded.splice(this.loaded.indexOf(c), 1);
    this.loadedChanged = true;
  }

  // ------------------------------------------------------------------------------------------ the reach and what gives way

  /** This frame's limits on the far cards: draw calls (the sets' kept aside), trees, triangles (the meshes' kept aside). */
  private limits(input: ForestInput): { calls: number; trees: number; triangles: number } {
    const q = QUALITY[this.quality];
    return {
      calls: Math.min(q.treeCalls, input.callRoom ?? Infinity) - this.setCalls(),
      trees: q.treeCap,
      triangles: (input.room ?? Infinity) - this.reserve,
    };
  }

  /** The limits the reach and the chunk goal aim for: in the live loop, TREE_SPARE under the cap and the room. */
  private static spared(l: { calls: number; trees: number; triangles: number }, dt: number) {
    const k = dt === Infinity ? 1 : 1 - TREE_SPARE;
    return { calls: l.calls, trees: l.trees * k, triangles: l.triangles * k };
  }

  /** The cost of a chunk drawing n trees: draw calls, trees in the view, triangles. */
  private static passes(c: Chunk): number {
    return (c.inView ? 1 : 0) + (c.inShadow ? 1 : 0);
  }

  /**
   * The reach (what gives way, 2 and 4): the largest, at most what the screen asks for and at least NEAR_REACH_M, at
   * which the chunks that the calls allow, nearest first, fit the cap and the room with what they draw now; if even
   * NEAR_REACH_M does not, the chunks farther than NEAR_FULL_M are left to the tint, and only if those within it do not
   * fit alone does the reach come in further, as far as they need. Then the reach moves towards it by at most REACH_RATE
   * (at once in still mode, or while no tree shows). Returns whether it is still moving.
   */
  private fitReach(full: { calls: number; trees: number; triangles: number }, dt: number): boolean {
    const limits = ForestView.spared(full, dt);
    const fits = (reach: number, within: number) => {
      let calls = 0;
      let trees = 0;
      let triangles = 0;
      for (const c of this.order) {
        if (c.dNow >= within) break;
        const n = takeOf(c.count, chunkShare(c.dNow, reach));
        // (Nearest first: once one draws nothing, none farther does.)
        if (n === 0) break;
        calls += ForestView.passes(c);
        if (calls > limits.calls) break;
        if (c.inView) trees += n;
        triangles += n * IMPOSTOR_TRIANGLES * ForestView.passes(c);
      }
      return trees <= limits.trees && triangles <= limits.triangles;
    };
    const search = (lo: number, hi: number, within: number) => {
      for (let k = 0; k < 16 && hi - lo > 1; k++) {
        const mid = (lo + hi) / 2;
        if (fits(mid, within)) lo = mid; else hi = mid;
      }
      return lo;
    };
    const want = this.reachWant;
    const least = Math.min(want, NEAR_REACH_M);
    let target = want;
    if (!fits(want, Infinity)) {
      if (fits(least, Infinity)) target = search(least, want, Infinity);
      else if (fits(least, NEAR_FULL_M)) target = least;
      else target = search(Math.min(want, MIN_REACH_M), least, NEAR_FULL_M);
    }
    this.reachTarget = target;
    const shows = this.loaded.some((c) => c.drawn > 0);
    this.showing = shows;
    if (dt === Infinity || !shows) this.reach = target;
    else {
      const k = Math.exp(REACH_RATE * dt);
      this.reach = Math.min(Math.max(target, this.reach / k), this.reach * k);
    }
    return this.reach !== target;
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
    return 2 * Math.min(CROWN_PER_HEIGHT * c.maxH, CROWN_MAX_M) * (1 + GIRTH_SPREAD) >= SHADOW_MIN_TEXELS * this.shadowTexel.value;
  }

  // ------------------------------------------------------------------------------------------ the far cards

  /**
   * The chunks for the frame: what each needs, which are taken up (what gives way, 1 and 2), their cards written (within
   * the frame's share and the memory), their arrivals, and what each draws, cut to the limits (5). Returns whether
   * anything here still moves with time alone (an arrival, cards to write).
   */
  private layout(limits: { calls: number; trees: number; triangles: number }, shadows: boolean, dt: number): boolean {
    const ready = this.assets !== null && this.sets !== null && this.assetState !== 'leaving';
    const t = this.lag.then;
    const reach = this.reach;
    const thenReach = t[3] > 0 ? t[3] : reach;
    for (const c of this.loaded) {
      c.dThen = this.nearest(c, t[0], t[1], t[2]);
      c.need = c.inView || c.inShadow ? takeOf(c.count, Math.max(chunkShare(c.dNow, reach), chunkShare(c.dThen, thenReach))) : 0;
    }

    // Taken up: nearest first (a chunk drawn as if a little nearer), as far as the calls (less CALL_SPARE for the chunks
    // fading out) and, at the reach fitReach aims for, the cap and the room allow; the rest are left to the tint.
    const goalOrder = this.order.filter((c) => c.need > 0);
    goalOrder.sort((a, b) => a.dNow * (a.goal ? GOAL_STICKY : 1) - b.dNow * (b.goal ? GOAL_STICKY : 1));
    let calls = 0;
    let trees = 0;
    let triangles = 0;
    let open = ready;
    const goalCalls = limits.calls - Math.min(CALL_SPARE, Math.floor(limits.calls / 4));
    const aim = ForestView.spared(limits, dt);
    for (const c of goalOrder) {
      // (What it needs now, or at the reach fitReach aims for if more: the reach may still be on its way there.)
      const n = Math.max(c.need, takeOf(c.count, chunkShare(c.dNow, this.reachTarget)));
      const passes = ForestView.passes(c);
      // (Those within NEAR_FULL_M fit by the reach: fitReach brings it in for them.)
      if (open && (calls + passes > goalCalls || (c.dNow >= NEAR_FULL_M && ((c.inView && trees + n > aim.trees)
        || triangles + n * IMPOSTOR_TRIANGLES * passes > aim.triangles)))) open = false;
      c.goal = open;
      if (open) { calls += passes; if (c.inView) trees += n; triangles += n * IMPOSTOR_TRIANGLES * passes; }
    }
    for (const c of this.loaded) if (c.need === 0) c.goal = false;

    let moving = this.writeCards(dt, ready);

    // In the live loop a chunk taken up starts to arrive only once what it draws fits the limits beside what those
    // arriving or arrived draw, nearest first: until then it waits (the reach makes room for it), so that nothing need
    // be cut. (The first to arrive always may.)
    const held = new Set<Chunk>();
    if (dt !== Infinity && ready) {
      let used = 0;
      let trees = 0;
      let triangles = 0;
      const take = (c: Chunk) => {
        const n = Math.min(c.need, c.written);
        const passes = ForestView.passes(c);
        used += passes;
        if (c.inView) trees += n;
        triangles += n * IMPOSTOR_TRIANGLES * passes;
      };
      for (const c of this.order) if (c.arrived > 0 && c.need > 0 && c.written > 0) take(c);
      for (const c of this.order) {
        if (c.arrived > 0 || !c.goal || !c.mesh || c.written === 0 || c.need === 0) continue;
        const n = Math.min(c.need, c.written);
        const passes = ForestView.passes(c);
        if (used === 0 || (used + passes <= limits.calls && (!c.inView || trees + n <= limits.trees)
          && triangles + n * IMPOSTOR_TRIANGLES * passes <= limits.triangles)) take(c);
        else held.add(c);
      }
      if (held.size > 0) moving = true;
    }

    // Arrivals: towards 1 for a chunk taken up (once written as far as it needs, or as memory allows, and not held),
    // towards 0 for one left to the tint; a chunk neither in view nor in the shadow pass keeps a whole arrival (turning
    // finds it as it was).
    for (const c of this.loaded) {
      let goal: number;
      if (!c.mesh || c.written === 0 || !ready) goal = 0;
      // (Written as far as it would need in view: it arrives where it is, so that turning finds it there. Else one whole
      // stays so, and one part way goes on out: none is left part way.)
      else if (c.need === 0) goal = (c.want > 0 && c.written >= c.want) || c.arrived === 1 ? 1 : 0;
      else if (c.goal) goal = !held.has(c) && (c.arrived > 0 || c.written >= c.need || c.short) ? 1 : 0;
      else goal = 0;
      const a = c.arrived;
      const next = !c.mesh ? 0 : dt === Infinity ? goal : goal > a ? Math.min(goal, a + dt / ARRIVAL_S) : Math.max(goal, a - dt / LEAVE_S);
      if (next !== a) this.setArrival(c, next);
      if (next === 1) c.whole = true;
      if (next !== goal) moving = true;
    }

    // What each draws: its written prefix of what it needs, nearest first, within the calls; then cut to the cap and
    // the room, farthest first, first to what it draws now (the trees only fading out go), then further.
    this.cut = 0;
    const drawn = this.order.filter((c) => ready && c.arrived > 0 && c.need > 0 && c.written > 0);
    calls = 0;
    trees = 0;
    triangles = 0;
    for (const c of drawn) {
      const passes = ForestView.passes(c);
      c.drawn = Math.min(c.need, c.written);
      if (calls + passes > limits.calls) { this.cut += c.drawn; c.drawn = 0; continue; }
      calls += passes;
      if (c.inView) trees += c.drawn;
      triangles += c.drawn * IMPOSTOR_TRIANGLES * passes;
    }
    for (let pass = 0; pass < 2 && (trees > limits.trees || triangles > limits.triangles); pass++) {
      for (let k = drawn.length - 1; k >= 0 && (trees > limits.trees || triangles > limits.triangles); k--) {
        const c = drawn[k];
        if (c.drawn === 0) continue;
        const passes = ForestView.passes(c);
        const per = IMPOSTOR_TRIANGLES * passes;
        const overTrees = c.inView ? trees - limits.trees : 0;
        const over = Math.max(overTrees, Math.ceil((triangles - limits.triangles) / per));
        const floor = pass === 0 ? Math.min(c.drawn, takeOf(c.count, chunkShare(c.dNow, reach))) : 0;
        const n = Math.max(floor, c.drawn - Math.max(over, 0));
        if (n === c.drawn) continue;
        this.cut += c.drawn - n;
        if (c.inView) trees -= c.drawn - n;
        triangles -= (c.drawn - n) * per;
        c.drawn = n;
      }
    }

    // The limits (G) and the meshes.
    for (const c of this.loaded) {
      const inDrawn = ready && c.arrived > 0 && c.need > 0 && c.written > 0;
      let limit = 255;
      if (inDrawn && c.drawn < c.need) {
        // The rank below which its trees may be drawn: at most what it draws.
        limit = Math.floor((c.drawn * 255) / c.count);
        c.drawn = Math.ceil((limit / 255) * c.count);
      }
      if (!inDrawn) c.drawn = 0;
      if (c.limit !== limit) {
        c.limit = limit;
        if (this.arrivalBytes[c.id * 2 + 1] !== limit) { this.arrivalBytes[c.id * 2 + 1] = limit; this.arrivalDirty = true; }
      }
      const m = c.mesh;
      if (!m) continue;
      m.count = c.drawn;
      m.visible = c.drawn > 0;
      m.castShadow = shadows && c.inShadow;
    }
    return moving;
  }

  /**
   * Writes cards, nearest chunk first, CARDS_PER_FRAME a 60th of a second of dt at most, up to CARD_FRAMES_MOST times
   * that (all at once in still mode): for a chunk taken up, as far
   * as it needs; for one within NEAR_KEEP_M, as far as it would need in view. Returns whether any is left to write.
   */
  private writeCards(dt: number, ready: boolean): boolean {
    this.wrote = 0;
    for (const c of this.loaded) c.want = 0;
    if (!ready) return false;
    let budget = dt === Infinity ? Infinity : Math.round(CARDS_PER_FRAME * Math.min(CARD_FRAMES_MOST, Math.max(1, dt * 60)));
    let left = false;
    // Nearest first: those in view or in the shadow pass (this.order), then those within NEAR_KEEP_M.
    const near = this.loaded.filter((c) => !c.inView && !c.inShadow && c.dNow < NEAR_KEEP_M).sort(byNear);
    for (const c of [...this.order, ...near]) {
      const want = c.goal ? c.need : c.dNow < NEAR_KEEP_M ? takeOf(c.count, chunkShare(c.dNow, this.reach)) : 0;
      c.want = want;
      // (Short of memory before, and still: tried again once there is room.)
      const full = c.short && c.mesh !== null && c.written >= c.mesh.instanceMatrix.count;
      if (want <= c.written || (full && this.cardBytes + MIN_CAPACITY * CARD_BYTES > QUALITY[this.quality].treeCardBytes)) continue;
      if (budget <= 0) { left = true; continue; }
      const before = c.written;
      this.cards(c, Math.min(want, c.written + budget), want, c.goal);
      budget -= c.written - before;
      this.wrote += c.written - before;
      if (c.written < want && !c.short) left = true;
    }
    return left;
  }

  /** Whether the cards may take `bytes` more, letting go of other chunks' cards if need be (see the header). */
  private makeRoom(bytes: number, self: Chunk, mayTakeNear: boolean): boolean {
    const bound = QUALITY[this.quality].treeCardBytes;
    if (this.cardBytes + bytes <= bound) return true;
    // Those that draw none: out of view longest first (those in view or the shadow pass, seen this frame, after them);
    // within NEAR_KEEP_M only for a chunk taken up, and after the rest.
    const spare = this.loaded.filter((c) => c !== self && c.mesh && !c.goal && c.drawn === 0
      && (mayTakeNear || c.dNow >= NEAR_KEEP_M));
    spare.sort((a, b) => (a.dNow < NEAR_KEEP_M ? 1 : 0) - (b.dNow < NEAR_KEEP_M ? 1 : 0) || a.seen - b.seen || b.dNow - a.dNow);
    for (const c of spare) {
      if (this.cardBytes + bytes <= bound) break;
      this.dropCards(c);
    }
    return this.cardBytes + bytes <= bound;
  }

  /**
   * Makes sure a chunk's cards hold its first n trees (want: what it will need, for the buffer's size): a buffer sized to
   * it, within the memory (short if not), the new trees written once.
   */
  private cards(c: Chunk, n: number, want: number, takenUp: boolean): void {
    const a = this.assets!;
    const capacity = c.mesh ? c.mesh.instanceMatrix.count : 0;
    if (n > capacity) {
      let size = Math.min(c.count, Math.max(MIN_CAPACITY, Math.ceil((want * CAPACITY_SPARE) / MIN_CAPACITY) * MIN_CAPACITY));
      if (!this.makeRoom((size - capacity) * CARD_BYTES, c, takenUp)) {
        const bound = QUALITY[this.quality].treeCardBytes;
        size = Math.floor((bound - this.cardBytes) / CARD_BYTES) + capacity;
        c.short = true;
      } else c.short = false;
      if (size > capacity) {
        const m = a.createImpostors(size);
        m.name = `trees-far-${c.key}`;
        m.frustumCulled = true;
        m.boundingSphere = c.sphere;
        m.matrixAutoUpdate = false;
        m.count = 0;
        m.visible = false;
        this.meterOn(m);
        if (c.mesh) {
          // What is written already is copied over (no work per tree).
          const old = c.mesh;
          (m.instanceMatrix.array as Float32Array).set((old.instanceMatrix.array as Float32Array).subarray(0, c.written * 16));
          (m.instanceColor!.array as Float32Array).set((old.instanceColor!.array as Float32Array).subarray(0, c.written * 3));
          const ow = (old.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
          ((m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array).set(ow.subarray(0, c.written * 3));
          m.visible = old.visible;
          m.count = old.count;
          this.object.remove(old);
          this.cardBytes -= capacity * CARD_BYTES;
          releaseInstanced(old);
        }
        c.mesh = m;
        this.cardBytes += size * CARD_BYTES;
        this.object.add(m);
        for (const attr of this.cardAttributes(m)) {
          attr.clearUpdateRanges();
          attr.addUpdateRange(0, Math.max(c.written, 1) * attr.itemSize);
          attr.needsUpdate = true;
        }
      }
      n = Math.min(n, c.mesh ? c.mesh.instanceMatrix.count : 0);
    }
    if (n > c.written) {
      const m = c.mesh!;
      const mat = m.instanceMatrix.array as Float32Array;
      const col = m.instanceColor!.array as Float32Array;
      const win = (m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
      for (let i = c.written; i < n; i++) {
        c.variant[i] = this.pick(c.trees[i * TREE_STRIDE + 1], c.trees[i * TREE_STRIDE + 5]);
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
    const w = t[o + 9] / this.assets!.models[c.variant[i]].crownRadius;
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
    if (this.arrivalBytes[c.id * 2] !== byte) { this.arrivalBytes[c.id * 2] = byte; this.arrivalDirty = true; }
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
      this.candVariant[n] = c.variant[i];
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
    // (Measured inline, the size first: this runs for every tree tall enough in the cells near enough, thousands a frame,
    // reading the cells' own copies of the trees' places in sequence.)
    for (const c of this.loaded) {
      if (!c.inView || c.arrived <= 0 || !c.mesh || c.drawn === 0) continue;
      const variant = c.variant;
      const drawn = c.drawn;
      for (const cell of c.cells) {
        const dx = Math.max(cell.x0 - ex, 0, ex - cell.x0 - CELL_M);
        const dz = Math.max(cell.z0 - ez, 0, ez - cell.z0 - CELL_M);
        const dy = Math.max(cell.minY - ey, 0, ey - cell.maxY);
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const least = floorPx * d;
        if (cell.maxH * focal < least) continue;
        const list = cell.byHeight;
        const t = cell.trees;
        for (let k = 0; k < list.length; k++) {
          const o = k * CELL_TREE_STRIDE;
          const hf = t[o + 3] * focal;
          if (hf < least) break;
          const i = list[k];
          // (Thinned out, or no larger than its variant's floor even at the cell's nearest: not measured.)
          if (i >= drawn) continue;
          const floor = floors[variant[i]];
          if (hf < floor * d) continue;
          const x = t[o] - ex;
          const y = t[o + 1] - ey;
          const z = t[o + 2] - ez;
          const dist = Math.sqrt(x * x + y * y + z * z);
          const size = hf / dist;
          if (size < floor) continue;
          const xt = t[o] - then[0];
          const yt = t[o + 1] - then[1];
          const zt = t[o + 2] - then[2];
          const dThen = Math.sqrt(xt * xt + yt * yt + zt * zt);
          const shows = treeOpacity(i / c.count, dist <= full ? 1 : chunkShare(dist, reach), chunkShare(dThen, then[3])) * c.arrived;
          if (shows <= 0) continue;
          add(c, i, size, shows);
        }
      }
    }
    for (let k = 0; k < this.activeCount; k++) {
      const c = this.activeChunk[k];
      const i = this.activeTree[k];
      if (!c || c.stamp[i] === stamp || !c.mesh || i >= c.written) continue;
      measure(c, i);
      // Out of view, too small, thinned out or cut: back to its far card (at once if it no longer shows).
      add(c, i, px, c.inView && i < c.drawn ? opacity : 0);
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
    // Each set's arrays, looked up once a frame; at: the next slot.
    const fillOf = (s: InstancedMesh | null | undefined): SetFill | null => s ? {
      mesh: s, at: 0, slots: s.instanceMatrix.count, matrix: s.instanceMatrix.array as Float32Array,
      colour: s.instanceColor!.array as Float32Array,
      win: (s.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array,
    } : null;
    const nearFill = fillOf(sets.near);
    const meshFills = new Map<number, SetFill>();
    for (const [v, s] of sets.meshes) meshFills.set(v, fillOf(s)!);
    const middleFill = middleVariant >= 0 ? meshFills.get(middleVariant) ?? null : null;
    const middleOf = middleVariant >= 0 ? TREE_VARIANTS[middleVariant].middleOf : undefined;
    const dirty = new Map<Chunk, [number, number]>();
    let partial = 0;
    let active = 0;
    const f: TreeLevelFade = { level: LEVEL_FAR, from: LEVEL_FAR, t: 1 };
    // Puts tree i (its far card's matrix and colour, fm and fc), of variant v, in set s with its window at level l (if
    // it has one there).
    const put = (s: SetFill | null | undefined, l: number, fm: Float32Array, fc: Float32Array, i: number, v: number) => {
      if (!s || s.at >= s.slots) return;
      const w = fadeWindow(f, l, this.win);
      if (!(w[0] < w[1])) return;
      const at = s.at++;
      const sm = s.matrix;
      for (let k = 0; k < 16; k++) sm[at * 16 + k] = fm[i * 16 + k];
      const sc = s.colour;
      for (let k = 0; k < 3; k++) sc[at * 3 + k] = fc[i * 3 + k];
      s.win[at * 3] = assets.stripOf(v);
      s.win[at * 3 + 1] = w[0];
      s.win[at * 3 + 2] = w[1];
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
      const fm = c.mesh!.instanceMatrix.array as Float32Array;
      const fc = c.mesh!.instanceColor!.array as Float32Array;
      put(nearFill, LEVEL_NEAR, fm, fc, i, v);
      put(meshFills.get(v), LEVEL_MESH, fm, fc, i, v);
      if (middleOf === v) put(middleFill, LEVEL_MIDDLE, fm, fc, i, v);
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
    for (const s of [nearFill, ...meshFills.values()]) {
      if (!s) continue;
      const count = s.at;
      s.mesh.count = count;
      for (const attr of this.cardAttributes(s.mesh)) {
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
      if (c.inView) t += c.drawn * IMPOSTOR_TRIANGLES;
      if (c.mesh.castShadow) t += c.drawn * IMPOSTOR_TRIANGLES;
    }
    return t;
  }

  /** What the sets ask the renderer for, both passes. */
  private count(): ForestFrame {
    const out: ForestFrame = { trees: 0, triangles: 0, calls: 0, pending: false, changing: false, mustDraw: false };
    for (const c of this.loaded) {
      if (!c.mesh || !c.mesh.visible) continue;
      if (c.inView) { out.trees += c.drawn; out.triangles += c.drawn * IMPOSTOR_TRIANGLES; out.calls++; }
      if (c.mesh.castShadow) { out.triangles += c.drawn * IMPOSTOR_TRIANGLES; out.calls++; }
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
   * The share of the trees within NEAR_FULL_M of the eye that are drawn, as the shaders draw them (each tree's opacity:
   * its rank's now and then, its chunk's arrival, within what its chunk draws), over the chunks in view that have once
   * arrived whole (1 when there are none).
   */
  private nearShare(): number {
    const t = this.lag.then;
    const thenReach = t[3] > 0 ? t[3] : this.reach;
    let sum = 0;
    let all = 0;
    for (const c of this.loaded) {
      if (!c.inView || !c.whole || c.dNow > NEAR_FULL_M) continue;
      const tr = c.trees;
      for (let i = 0; i < c.count; i++) {
        const o = i * TREE_STRIDE;
        const x = tr[o] - _eye.x;
        const y = tr[o + 1] - _eye.y;
        const z = tr[o + 2] - _eye.z;
        const d = Math.sqrt(x * x + y * y + z * z);
        if (d > NEAR_FULL_M) continue;
        all++;
        if (i >= c.drawn) continue;
        const dThen = Math.hypot(tr[o] - t[0], tr[o + 1] - t[1], tr[o + 2] - t[2]);
        sum += treeOpacity(i / c.count, chunkShare(d, this.reach), chunkShare(dThen, thenReach)) * c.arrived;
      }
    }
    return all > 0 ? sum / all : 1;
  }

  /**
   * For tests: the last frame's figures; the reach, and the reach fitReach aims for; chunks part way through arriving;
   * chunks loaded; planned trees part way through a change of level; whether the trees' thinning is still fading (the
   * eye or reach of FADE_S ago differs from now); bytes of the chunks' card buffers (both copies) and their bound; the
   * trees cut to keep within the limits, and the cards written, in the last frame; the share drawn within NEAR_FULL_M.
   */
  stats(): ForestFrame & { reach: number; reachTarget: number; arriving: number; chunks: number; partial: number; planned: number;
    lagging: boolean; cardBytes: number; cardBound: number; cut: number; wrote: number; nearShare: number } {
    let arriving = 0;
    for (const c of this.loaded) if (c.arrived > 0 && c.arrived < 1) arriving++;
    const t = this.lag.then;
    const lagging = t[0] !== _eye.x || t[1] !== _eye.y || t[2] !== _eye.z || t[3] !== this.reach;
    return { ...this.lastFrame, reach: this.reach, reachTarget: this.reachTarget, arriving, chunks: this.loaded.length,
      partial: this.partialLevels, planned: this.planned, lagging, cardBytes: this.cardBytes,
      cardBound: QUALITY[this.quality].treeCardBytes, cut: this.cut, wrote: this.wrote, nearShare: this.nearShare() };
  }
}
