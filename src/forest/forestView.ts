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
 *   2. past the cap or the room, the reach comes in, but never inside NEAR_REACH_M (so no tree within NEAR_FULL_M is
 *      thinned by distance); past them still, the chunks beyond NEAR_FULL_M are left to the tint, and where the chunks
 *      within it pass them alone (at low, over the densest forest) every chunk within the reach is thinned evenly
 *      instead, each tree by its stable rank, to the one share of its trees that fits (its limit, evenLimit): a chunk
 *      crossing NEAR_FULL_M changes nothing;
 *   3. a chunk left to the tint fades out over LEAVE_S (its arrival), one taken up fades in over ARRIVAL_S. The goal
 *      keeps CALL_SPARE calls for chunks fading out, and in the live loop the reach and the goal aim TREE_SPARE under
 *      the cap and the room, for what a frame in motion adds before the reach has come in (a chunk nearing, one turning
 *      into view, those fading out); and a chunk taken up waits to arrive until it fits beside those drawn;
 *   4. the reach moves by at most REACH_RATE (a factor e^(REACH_RATE · dt)) a frame, both ways, and a chunk's limit by
 *      at most LIMIT_RATE of its trees a second; the trees a limit passes cross-fade over FADE_S, as the reach's do
 *      (the limit now and FADE_S ago, both read by the trees and the tint);
 *   5. what a frame would still draw past the cap or the room (a chunk nearing, the trees fading out of a reach that
 *      came in) lowers the farthest chunks' limits, faded the same way; a chunk coming into view takes the limit there
 *      is room for at once (it showed nothing). Only past the calls, or what no fade can wait for, is a chunk cut at
 *      once (`cut`, none in the tests' flights).
 *   6. while the camera moves the room jumps, as large chunks come into the view or the shadow pass and leave it, and the
 *      far forest must not go out and in with it (steady.ts): the reach comes in at once, but once it has, it goes out
 *      again only as far as it could have for REACH_HOLD_S (at once in a zoom in); a chunk taken up stays while it fits with
 *      KEEP_SPARE and some of CALL_SPARE to spare; and one left to the tint for want of room is taken up again only once
 *      it has fitted for RETURN_S (its room kept meanwhile), or is much nearer (RETAKE_NEARER), or has come into view
 *      anew, or all is at rest. With the camera at rest FADE_S and the reach there, none of this counts:
 *      the trees are those that fit, however the view was reached (but for GOAL_STICKY).
 * Near trees are the last to give way (2), and they never give way by distance.
 *
 * The stand-in. Under a chunk taken up, within the reach, the tint stands in for the trees not drawn (arriving, thinned,
 * limited) by the crowns' mean colour only; its crown pattern belongs to the forest whose trees are not drawn: beyond
 * the reach, and under the chunks left to the tint or not loaded (their uptake, ForestTint.arrival's A; terrainMaterial.ts).
 *
 * The far cards. Every tree is a far card (its shadow, and its view where nothing finer draws it). A loaded chunk holds
 * its trees' cards in its own InstancedMesh, in rank order (any prefix is an even thinning), as far as the prefix it
 * needs (the share at its nearest point, within its limit). Its buffers are made once, for all its trees, and empty
 * (cardStore.ts); cards are written into them a range at a time, CARDS_MOST a frame at most and for no longer than
 * CARD_MS, nearest chunk first (the chunks within NEAR_KEEP_M whether in view or not, so turning finds them ready); a
 * chunk fades in once written as far as it needs, and a partly written one draws its written prefix only (its limit
 * says so to the tint). A frame then only sets how many cards each chunk draws and in which passes; within the prefix
 * each tree's shader works out its own share and draws it or not (forestHook). A chunk is one draw call in each pass.
 *
 * Card memory. The cards' buffers on the graphics chip (there is no other copy) stay within the quality's
 * treeCardBytes: past it, the cards of chunks that draw none go, those out of view longest first, those in view (beyond
 * the reach, or left to the tint) after them, the near ones last; their trees are kept, and their cards are written
 * again, as on a first arrival, when they are needed.
 *
 * The levels. How a tree near enough to be larger than MIN_PLAN_PX on screen is drawn (its mesh, the bare tree's pruned
 * mesh, a near or a far card) comes from levels.ts: planTreeLevels sets the boundaries from the trees in view, within
 * the sets' caps, and each tree takes one level at a time at its own threshold (treeLevelOf), changing level by a timed
 * cross-fade (stepTreeFade). Only the trees above MIN_PLAN_PX on screen, found per CELL_M cell (its bare trees and the
 * rest, each tallest first) best first, and those still at a finer level or fading are planned (in the live loop the
 * scan looks at no more than SCAN_MOST trees and CELLS_MOST cells, and at most PLAN_MOST trees are planned, the largest
 * on screen kept), and only when the camera, the trees or a fade moved; in the live loop a plan takes two frames, one
 * gathering the trees and the next planning them. Their far cards' windows are written into their chunk's buffer where they change; in the near and mesh
 * sets each tree keeps its slot while it stays, and only the slots that changed are sent. The plan works in scratch
 * kept from plan to plan.
 *
 * Work a frame. What a frame did is counted (stats): the cards written, the trees looked at and planned, the cells and
 * comparisons of the scan, the bytes sent to the graphics chip (cards, windows, sets, the tint's textures) and the time
 * update took. At rest all but the time are 0.
 *
 * Fades, and the sleep rule. A tree's opacity is its rank's (thinning.ts treeOpacity: now and FADE_S ago, FadeLag) times
 * its chunk's arrival, each share within its chunk's limit; a change of level is a TREE_LEVEL_FADE_S cross-fade. Everything that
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
  Box3, DataTexture, DataUtils, DynamicDrawUsage, Frustum, Group, HalfFloatType, InstancedBufferAttribute, InstancedMesh, LinearFilter,
  Matrix4, RGBAFormat, Sphere,
  UnsignedByteType, Vector3, Vector4, RedFormat, type OrthographicCamera, type PerspectiveCamera, type Scene, type WebGLRenderer, type WebGLRenderTarget,
} from 'three';
import { CHUNK_SIZE, type MapMeta, type TreeIndex } from '../data/formats';
import { fetchTreeChunk, loadTreeIndex, type TreeChunk } from '../data/load';
import { QUALITY, type Quality } from '../quality';
import { lodRanges, morphStart } from '../terrain/cdlod';
import {
  bareShare, CELL_M, CELL_STRIDE, CELL_TREE_STRIDE, ChunkGrid, COVER_PER_CHUNK, CROWN_MAX_M, CROWN_PER_HEIGHT, GIRTH_SPREAD, gridHeights, prepareTrees, SEAT_BASE,
  SEAT_GRIDS, SEAT_STEPS, SEAT_ZERO, seatOn, TREE_STRIDE, type PreparedTrees, type PrepRequest,
} from './chunkPrep';
import type { ChunkJob } from './chunkWorker';
import { CARD_BYTES, cardContext, createCards, releaseInstanced, type CardBuffers, type CardPart } from './cardStore';
import { KEEP_CALLS, KEEP_SPARE, ReachHold, RETAKE_NEARER, returnAfter, StillClock } from './steady';
import { chooseChunks, chunkShare, FADE_S, FadeLag, FULL_SHARE_DISTANCE, takeOf, treeOpacity } from './thinning';
import {
  fadeWindow, LEVEL_FAR, LEVEL_MESH, LEVEL_MIDDLE, LEVEL_NEAR, planFloorPx, planTreeLevels, stepTreeFade, treeLevelOf,
  treeMiddleMinPx, TREE_MIDDLE_BAND, TREE_MIDDLE_STEEP_PX, TREE_NEAR_BAND, TREE_NEAR_SHARE, TREE_PLAN_EASE,
  TREE_SWAP_BAND, TREE_SWAP_MIN_PX, type TreeLevelFade, type TreeLevelState,
} from './trees/levels';
import { TREE_PLANS, type TreePlan } from './trees/textureMemory';
import { loadTreeAssets, type TreeAssets } from './trees/treeAssets';
import { spruceTopView, type TreeShaderHook } from './trees/treeMaterials';
import { IMPOSTOR_TRIANGLES, TREE_VARIANTS } from './trees/variants';

export { CARD_BYTES } from './cardStore';
export {
  BARE_HIGH_M, BARE_LOW_M, BARE_SHARE, bareShare, CELL_M, CROWN_MAX_M, CROWN_PER_HEIGHT, CROWN_PER_SPACING, crownRadius, GIRTH_SPREAD, packSeat, SEAT_GRIDS, treeHashes,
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
/**
 * Seconds over which the stand-in's crown pattern under a chunk taken up gives way to the crowns' mean before its trees
 * arrive, and comes back after they have left (its uptake, the tint's A).
 */
export const UPTAKE_S = 0.25;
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
 * Cards written in a frame at most, whatever its length (no catching up after a long one), and the time they may take
 * (ms): writing stops at whichever comes first, checked every CARD_BLOCK cards (a range sent at a time).
 */
export const CARDS_MOST = 4000;
export const CARD_MS = 2;
const CARD_BLOCK = 500;
/**
 * A chunk's limit moves by at most this share of its trees a second (what gives way, 4), easing in and out over
 * LIMIT_EASE_S; its limit of FADE_S ago follows it with a time constant of half FADE_S, and is there once within
 * LIMIT_SNAP of it. (So a tree the limit passes fades over about FADE_S, by no more than a quarter of its opacity in a
 * frame of 0.05 s, and none fades by much at once where the limit starts or stops.)
 */
export const LIMIT_RATE = 0.5;
const LIMIT_EASE_S = 0.4;
const LIMIT_FOLLOW_S = FADE_S / 2;
const LIMIT_SNAP = 5e-4;
/** Trees planned in a frame of the live loop at most (the levels): those still finer than a far card, then the largest. */
export const PLAN_MOST = 4000;
/**
 * The scan for the trees large on screen (ForestView.scan) looks at most at this many trees and cells in a frame of the
 * live loop. Best first, it meets the PLAN_MOST largest in about half SCAN_MOST trees at worst (the tests' densest
 * stand); CELLS_MOST is the cells of 16 chunks, more than lie within the 2 km the tallest tree can be planned at.
 */
export const SCAN_MOST = 8000;
export const CELLS_MOST = 16 * 256;
/** A tree's record (Chunk.r8, rf, ru): its bytes, and where each field is (in bytes; in words). */
const REC_BYTES = 16;
const REC_WORDS = REC_BYTES / 4;
const REC_LEVEL = 0;
const REC_FROM = 1;
const REC_VARIANT = 2;
const REC_T = 1;
const REC_STAMP = 2;
const REC_SEED = 3;
/** The far cards' windows to send are keyed chunk id · DIRTY_SPAN + tree (a chunk has fewer trees than this). */
const DIRTY_SPAN = 1 << 20;
/** Far cards' windows that changed this close together (cards apart) are sent as one range. */
const WINDOW_GAP = 8;
/** Draw calls the chunk goal leaves for chunks fading out. */
const CALL_SPARE = 4;
/** In the live loop, the share of the cap and the room the reach and the chunk goal leave for motion (see the header). */
const TREE_SPARE = 0.1;
/** A chunk drawn is preferred to one not drawn as if this much nearer (a share of its distance): no flicker at the edge. */
const GOAL_STICKY = 0.9;
/** The room kept for the meshes (settleReserve): this much of what they took, plus this share of their plan's most. */
const RESERVE_GROWTH = 1.25;
const RESERVE_FLOOR = 0.1;
/** Less than this share of the plan's most over that, the reserve stays as it is. */
const RESERVE_STEADY = 0.03;
/** With the camera at rest, it goes down again after having come back up no more often than this. */
const RESERVE_TURNS = 3;

/**
 * Below this size on screen (px) every tree is a far card whatever the plan: the bottom of the lowest band any
 * boundary can reach (the bare tree's near band, TREE_NEAR_SHARE of its smallest middle size).
 */
export const MIN_PLAN_PX = Math.floor(Math.min(
  TREE_SWAP_MIN_PX * (1 - TREE_SWAP_BAND),
  TREE_MIDDLE_STEEP_PX * TREE_MIDDLE_BAND[0],
  TREE_NEAR_SHARE * TREE_MIDDLE_STEEP_PX * (1 - TREE_NEAR_BAND),
));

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
   * which its trees may be drawn (1: every one); B, its limit FADE_S ago (the trees between the two cross-fade); A, how
   * far it is taken up (its uptake: 1 from before its trees arrive until after they leave, 0 where none are drawn or on
   * their way), which the stand-in's crown pattern gives way to within the reach. Read through FOREST_GLSL.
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
 * limits now and FADE_S ago, a tree's opacity (thinning.ts treeOpacity of its rank, with the share at its distance now
 * and then, each within the limit of the time, times the arrival where it stands) and the share of the forest the drawn
 * trees stand for at a point (thinning.ts meanOpacity of the same shares, times the arrival).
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
vec4 forestChunkTexel(vec2 xz) {
  // The chunk's own (no filtering).
  ivec2 size = textureSize(uForestArrival, 0);
  ivec2 t = clamp(ivec2(floor((xz - uForestChunks.xy) * uForestChunks.z)), ivec2(0), size - 1);
  return texelFetch(uForestArrival, t, 0);
}
// The chunk's own limits (a tree is drawn by its own chunk's cards): now, and FADE_S ago.
vec2 forestLimits(vec2 xz) { return forestChunkTexel(xz).gb; }
float forestTakenUp(vec2 xz) {
  // The chunk's own uptake, and its neighbours' across its nearer edges and corner, each falling to none
  // 2 uForestChunks.w chunks past its edge: all of it over a chunk taken up, so whatever stands in for a chunk not taken
  // up starts at its edge, outside, and is whole that far in.
  ivec2 hi = textureSize(uForestArrival, 0) - 1;
  vec2 c = (xz - uForestChunks.xy) * uForestChunks.z;
  ivec2 t = ivec2(floor(c));
  vec2 f = c - vec2(t);
  ivec2 s = ivec2(f.x < 0.5 ? -1 : 1, f.y < 0.5 ? -1 : 1);
  vec2 w = 1.0 - smoothstep(vec2(0.0), vec2(2.0 * uForestChunks.w), min(f, 1.0 - f));
  float own = texelFetch(uForestArrival, clamp(t, ivec2(0), hi), 0).a;
  float x = texelFetch(uForestArrival, clamp(t + ivec2(s.x, 0), ivec2(0), hi), 0).a * w.x;
  float z = texelFetch(uForestArrival, clamp(t + ivec2(0, s.y), ivec2(0), hi), 0).a * w.y;
  float xz2 = texelFetch(uForestArrival, clamp(t + s, ivec2(0), hi), 0).a * min(w.x, w.y);
  return max(max(own, x), max(z, xz2));
}
float forestShareNow(vec3 p) { return 1.0 - smoothstep(uForestFade.x, uForestFade.y, distance(p, uForestEye)); }
float forestShareThen(vec3 p) { return 1.0 - smoothstep(uForestFade.z, uForestFade.w, distance(p, uForestEyeThen)); }
float forestOpacity(vec3 base, float rank) {
  vec2 l = forestLimits(base.xz);
  float a = min(forestShareNow(base), l.x) - rank;
  float b = min(forestShareThen(base), l.y) - rank;
  float sum = abs(a) + abs(b);
  return (sum > 0.0 ? (max(a, 0.0) + max(b, 0.0)) / sum : 0.0) * forestArrival(base.xz);
}
float forestTreeShare(vec3 p) {
  vec2 l = forestLimits(p.xz);
  return 0.5 * (min(forestShareNow(p), l.x) + min(forestShareThen(p), l.y)) * forestArrival(p.xz);
}`;

/** The forest's part of the trees' shaders: each tree's opacity, its windows scaled by it (see the header). */
export function forestHook(tint: ForestTint, seat: { value: Vector4 }, lift: { value: number },
  shadowTexel: { value: number }): TreeShaderHook {
  return {
    key: '-forest5',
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
  /** The render target the scene is drawn into (the post chain's), or null: the canvas. The trees' programs are made for it. */
  drawTarget?: WebGLRenderTarget | null;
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

/**
 * A near or mesh set: its mesh and arrays, and which tree holds each slot (its key, chunk id · 65536 + index; the plan
 * that last put it there; whether the slot changed since it was sent). A tree keeps its slot while it stays in the set;
 * one that leaves gives its slot to the last.
 */
interface SetSlots {
  mesh: InstancedMesh; slots: number; count: number;
  /** Its instance attributes (setAttributes). */
  attrs: InstancedBufferAttribute[];
  matrix: Float32Array; colour: Float32Array; win: Float32Array;
  key: Int32Array; stamp: Uint32Array; dirty: Uint8Array;
  at: Map<number, number>;
}

/**
 * A cell of a loaded chunk: its trees in two runs, its bare ones (the first `bare`) and the rest, each tallest first, and
 * their places and heights, for finding the trees large on screen.
 */
interface Cell {
  x0: number; z0: number; minY: number; maxY: number;
  maxH: number;
  bare: number;
  /** The tallest of its bare trees, and of the rest (0: none). */
  bareTop: number; restTop: number;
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
  /**
   * Per tree, one record of REC_BYTES (so that planning a tree reads one place, not one array each), through three views:
   * bytes REC_LEVEL, REC_FROM and REC_VARIANT (r8): its level, the level it fades from and, under the current plan, its
   * variant (as far as its cards are written); floats REC_T and REC_SEED (rf): how far its fade is (1: done) and its
   * levels' seed; REC_STAMP (ru): the plan it was last a candidate in.
   */
  r8: Uint8Array; rf: Float32Array; ru: Uint32Array;
  /** Its far cards: their buffers and mesh, the trees written into them (a prefix); whether memory stopped them short. */
  cards: CardBuffers | null; mesh: InstancedMesh | null; written: number; short: boolean;
  /** The prefix it would draw at the reach (now and then); the part of it the frame draws (the mesh's count). */
  need: number; drawn: number;
  /** The cards it should hold written (writeCards). */
  want: number;
  /** Whether it is taken up (fading in, or drawn) or left to the tint (fading out); how far it has arrived; once whole. */
  goal: boolean; arrived: number; whole: boolean;
  /** Left to the tint for want of room in this motion of the camera: how far off it was then (m); else 0 (what gives way, 6). */
  letGoAt: number;
  /** How long it has fitted again since (s); and how often it has been taken up again for that in this motion. */
  fitsFor: number; retaken: number;
  /** How far it is taken up for the stand-in (ForestTint.arrival's A; UPTAKE_S). */
  uptake: number;
  /**
   * Its limit (what gives way, 2 and 5): the share of its trees, by rank, that may be drawn: where it is heading, now
   * (and how fast it moves, a second) and FADE_S ago; and the two as the tint's texture holds them (G and B, half floats,
   * rounded down), which the trees, the tint and what it draws all go by.
   */
  limitGoal: number; limitNow: number; limitVel: number; limitThen: number; shownNow: number; shownThen: number;
  /** Whether it was among the chunks drawn in the last frame (stepLimits). */
  kept: boolean;
  /** The last frame's arrival, prefix drawn and limits (nearShare's loss). */
  was: { arrived: number; drawn: number; shownNow: number; shownThen: number; inView: boolean } | null;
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
  /** The slots of each; of the near set; of each mesh set by its variant; and all of them. */
  slots: Map<InstancedMesh, SetSlots>;
  nearSlots: SetSlots | undefined;
  byVariant: (SetSlots | undefined)[];
  list: SetSlots[];
}

const _frustum = new Frustum();
const _shadowFrustum = new Frustum();
const _m = new Matrix4();
const _eye = new Vector3();
const _sphere = new Sphere();
const _point = new Vector3();

/** Grows a typed array to hold at least n, keeping its contents. */
function grown<T extends Float64Array | Float32Array | Int32Array | Uint8Array>(a: T, n: number): T {
  if (a.length >= n) return a;
  const b = new (a.constructor as new (n: number) => T)(Math.max(n, 2 * a.length));
  b.set(a);
  return b;
}

const byNear = (a: Chunk, b: Chunk) => a.dNow - b.dNow;

/** Sorts the first n of a in place, ascending (a heap sort: no allocation). */
function sortPrefix(a: Float64Array, n: number): void {
  for (let i = (n >> 1) - 1; i >= 0; i--) siftDownMax(a, i, n);
  for (let end = n - 1; end > 0; end--) {
    const x = a[0];
    a[0] = a[end];
    a[end] = x;
    siftDownMax(a, 0, end);
  }
}
function siftDownMax(a: Float64Array, i: number, size: number): void {
  const x = a[i];
  for (;;) {
    let c = 2 * i + 1;
    if (c >= size) break;
    if (c + 1 < size && a[c + 1] > a[c]) c++;
    if (a[c] <= x) break;
    a[i] = a[c];
    i = c;
  }
  a[i] = x;
}

/** A share in [0, 1] as a half float no larger than it (the bits). */
function halfDown(x: number): number {
  const h = DataUtils.toHalfFloat(x);
  return h > 0 && DataUtils.fromHalfFloat(h) > x ? h - 1 : h;
}
/** A share as the tint's texture holds it: rounded down to a half float. */
function shown(x: number): number {
  return DataUtils.fromHalfFloat(halfDown(x));
}

export class ForestView {
  readonly object = new Group();
  readonly tint: ForestTint;
  private readonly hook: TreeShaderHook;
  private readonly meta: MapMeta;
  private still: boolean;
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
  /** The tint's arrival texture's data: per chunk, its arrival and its limits now and FADE_S ago (half floats). */
  private readonly arrivalHalf: Uint16Array;
  private readonly coverBytes: Uint8Array;
  private coverDirty = false;
  /** Bytes of cover rows written since the cover was last sent. */
  private coverRows = 0;
  private arrivalDirty = false;
  private readonly lag = new FadeLag();
  /** What keeps the forest steady in motion (what gives way, 6): the camera's rest, the reach held, and whether all is at rest. */
  private readonly stillClock = new StillClock();
  private readonly hold = new ReachHold();
  private resting = true;
  private reach: number;
  private reachWant = 0;
  private reachTarget = 0;
  /** Triangles of the room kept for the meshes, pruned meshes and near cards (see settleReserve). */
  private reserve = Infinity;
  /** At rest (settleReserve): how often it has come back up, whether it last went down, and the room then. */
  private reserveTurns = 0;
  private reserveFell = false;
  private reserveRoom = NaN;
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
  private candChunk: (Chunk | null)[] = [];
  /**
   * The scan's scratch (scan), reused: per run of a cell's trees, its chunk (in this.order) and cell, its next tree and
   * end, the focal length over the cell's nearest distance and its floor; the runs in order, with the largest size each
   * one's tallest tree could have (its key); and the kept candidates' heap.
   */
  private runChunk = new Int32Array(1024);
  private runCell = new Int32Array(1024);
  private runAt = new Int32Array(1024);
  private runEnd = new Int32Array(1024);
  private runHeap = new Int32Array(1024);
  private runScale = new Float64Array(1024);
  private runFloor = new Float64Array(1024);
  private runKey = new Float64Array(1024);
  private keptHeap = new Int32Array(PLAN_MOST);
  /**
   * The plan's other scratch: what fading trees hold of the sets, the candidates as planTreeLevels reads them, a fade,
   * planTreeLevels' options, the windows to send.
   */
  private readonly heldScratch = { meshTriangles: 0, middle: 0, near: 0 };
  private readonly listScratch: { n: number; px: Float32Array; variant: Uint8Array } = { n: 0, px: new Float32Array(0), variant: new Uint8Array(0) };
  private readonly planFade: TreeLevelFade = { level: LEVEL_FAR, from: LEVEL_FAR, t: 1 };
  private readonly optionsScratch = { dt: 0, middleMinPx: 0, held: this.heldScratch };
  private dirtyKey = new Float64Array(1024);
  /** The chunks loaded, by id. */
  private readonly chunkById: (Chunk | undefined)[] = [];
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
  /** Trees the last frame cut at once (what gives way, 5), and cards it wrote. */
  private cut = 0;
  private wrote = 0;
  /** Bytes of the chunks' card buffers on the graphics chip. */
  private cardBytes = 0;
  /** The context the cards are written through (null: in arrays, unit tests). */
  private gl: WebGL2RenderingContext | null = null;
  /** The last frame's work (stats): bytes sent to the graphics chip, trees planned, and how long update took (ms). */
  private uploaded = 0;
  private plannedNow = 0;
  private updateMs = 0;
  /** The last frame's planning work (stats): trees looked at (planned last time, and by the scan), the scan's trees and cells, its comparisons. */
  private visited = 0;
  private scanned = 0;
  private cellsSeen = 0;
  private compared = 0;
  /** Card buffers made again larger (none: each is made once, for all its trees, unless memory was short). */
  private cardGrowths = 0;
  /**
   * In the live loop a plan takes two frames (planLevels): the candidates gathered last frame (their number; -1: none)
   * and their stamp, the time since the last plan, and whether the eye moved between gathering and planning (one more
   * plan is owed, from where it is now).
   */
  private gathered = -1;
  private gatherStamp = 0;
  private planOwedDt = 0;
  private planOwed = false;
  /** The share of its trees each chunk may draw (what gives way, 2): 1 unless those within NEAR_FULL_M pass the cap alone. */
  private evenLimit = 1;
  /** The last frame's eye, eye and reach of FADE_S ago, and reach (nearShare's loss). */
  private was: number[] | null = null;
  /** Cards and windows on their way to the graphics chip, a block at a time. */
  private block = new Float32Array(CARD_BLOCK * 16);
  private readonly retry = new Map<string, number>();
  private readonly ground: ((x: number, z: number) => number) | null;
  private readonly seat = { value: new Vector4() };
  private readonly lift = { value: 0 };
  private readonly shadowTexel = { value: 1e9 };
  private seatGrids: [ChunkGrid, ChunkGrid] | null = null;

  /** ground: the map's height at (x, z), which trees are seated by (null: on their stored bases). */
  /** Leaves still mode (App.goLive, for tests): from the next update on, the trees fade, arrive and change level over time. */
  goLive(): void {
    this.still = false;
  }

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
    this.arrivalHalf = new Uint16Array(this.chunkCols * this.chunkRows * 4);
    const arrival = new DataTexture(this.arrivalHalf, this.chunkCols, this.chunkRows, RGBAFormat, HalfFloatType);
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
    if (c.cards) {
      this.object.remove(c.cards.mesh);
      this.cardBytes -= c.cards.capacity * CARD_BYTES;
      c.cards.dispose();
      c.cards = null;
      c.mesh = null;
    }
    c.written = 0;
    c.short = false;
    c.drawn = 0;
    for (let i = 0; i < c.count; i++) {
      c.r8[i * REC_BYTES + REC_LEVEL] = LEVEL_FAR;
      c.rf[i * REC_WORDS + REC_T] = 1;
    }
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
      // (Read from the cards' arrays: where they are on the graphics chip only, none.)
      const m = (c.mesh.instanceMatrix as InstancedBufferAttribute).array as Float32Array | undefined;
      if (!m) continue;
      for (let i = 0; i < c.drawn && out.length < most; i += 7) {
        const o = i * TREE_STRIDE;
        const t = c.trees;
        out.push({ stored: [t[o], t[o + 1], t[o + 2]], placed: [m[i * 16 + 12], m[i * 16 + 13], m[i * 16 + 14]],
          variant: c.r8[i * REC_BYTES + REC_VARIANT] });
      }
    }
    return out;
  }

  /** Steps the forest for a frame (see the header); call before rendering. */
  update(input: ForestInput): ForestFrame {
    const started = performance.now();
    const { camera } = input;
    const still = this.still || !Number.isFinite(input.dt);
    const dt = still ? Infinity : Math.max(input.dt, 0);
    this.frameNo++;
    this.uploaded = 0;
    this.visited = 0;
    this.scanned = 0;
    this.cellsSeen = 0;
    this.compared = 0;
    this.gl = cardContext(input.renderer);
    this.noteWas();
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
        if (this.assets.prepare(input.renderer, input.scene, camera, undefined, input.drawTarget ?? null)) this.assetState = 'ready';
        else mustDraw = true;
      } catch (e) {
        this.fail(e);
      }
    }
    if (this.assets && !this.sets && (this.assetState === 'preparing' || this.assetState === 'ready')) this.buildSets();

    // Snow on the spruces seen from high above goes by the camera's tilt, alike for every tree in the frame.
    if (this.assets) this.assets.uniforms.uTreeTopView.value = spruceTopView(input.pitchDeg);
    const focal = input.heightPx / (2 * Math.tan((camera.fov * Math.PI) / 360));
    _frustum.setFromProjectionMatrix(_m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const pending = this.choose(focal, shadow !== null);
    const limits = this.limits(input);
    const cameraRests = this.stillClock.step(dt, camera, focal) || !this.showing;
    const reachMoving = this.fitReach(limits, dt, cameraRests);
    this.resting = cameraRests && !reachMoving;
    // (While no tree shows there is nothing to fade from: the lag starts from now.)
    const lagging = this.lag.step(this.showing ? dt : Infinity, [_eye.x, _eye.y, _eye.z, this.reach]);
    const then = this.lag.then;
    this.tint.eye.value.copy(_eye);
    this.tint.eyeThen.value.set(then[0], then[1], then[2]);
    this.tint.fade.value.set(FULL_SHARE_DISTANCE * this.reach, this.reach, FULL_SHARE_DISTANCE * then[3], then[3]);
    const cardsMoving = this.layout(limits, shadow !== null, dt);
    const planChanging = this.planLevels(input, focal, dt, lagging || cardsMoving);
    const reserveMoving = this.settleReserve(dt, cameraRests && !pending && (input.room ?? Infinity) === this.reserveRoom);
    this.reserveRoom = input.room ?? Infinity;
    if (this.arrivalDirty) {
      this.tint.arrival.value.needsUpdate = true;
      this.arrivalDirty = false;
      this.uploaded += this.arrivalHalf.byteLength;
    }
    if (this.coverDirty) {
      this.tint.cover.value.needsUpdate = true;
      this.coverDirty = false;
      this.uploaded += this.coverRows;
      this.coverRows = 0;
    }
    // Faded out for a quality change: the new quality's assets load from the next frame.
    if (this.assetState === 'leaving' && this.loaded.every((c) => c.arrived === 0)) this.dropAssets();

    const frame = this.count();
    frame.pending = pending || this.indexState === 'loading' || this.assetState === 'loading' || this.assetState === 'preparing'
      || this.assetState === 'idle';
    frame.changing = lagging || !this.resting || cardsMoving || planChanging || reserveMoving || this.assetState === 'leaving'
      || this.assetState === 'loading' || this.assetState === 'preparing' || this.loading > 0;
    frame.mustDraw = mustDraw;
    this.lastFrame = frame;
    this.updateMs = performance.now() - started;
    return frame;
  }

  /** Notes the last frame's state, which nearShare measures what the frame took away against. */
  private noteWas(): void {
    const e = this.tint.eye.value;
    const t = this.tint.eyeThen.value;
    const f = this.tint.fade.value;
    this.was = [e.x, e.y, e.z, t.x, t.y, t.z, f.y, f.w];
    for (const c of this.loaded) {
      const w = c.was ??= { arrived: 0, drawn: 0, shownNow: 0, shownThen: 0, inView: false };
      w.arrived = c.arrived;
      w.drawn = c.drawn;
      w.shownNow = c.shownNow;
      w.shownThen = c.shownThen;
      w.inView = c.inView;
    }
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
      this.chunkById[data.id] = data;
      this.loadedChanged = true;
    }, (e: unknown) => {
      this.loading--;
      if (this.chunkStates.get(key)?.status !== 'loading') return;
      if (tries + 1 < CHUNK_TRIES) { this.chunkStates.delete(key); this.retry.set(key, tries + 1); return; }
      this.chunkStates.set(key, { status: 'failed' });
      console.warn(`Tree chunk ${key} could not be loaded; its forest is drawn as a tint: ${(e as Error).message}`);
    });
  }

  /** A chunk's trees' records (Chunk.r8, rf, ru): each a far card, done, its seed from its hashes. */
  private static records(trees: Float32Array, n: number): { r8: Uint8Array; rf: Float32Array; ru: Uint32Array } {
    const buffer = new ArrayBuffer(n * REC_BYTES);
    const r8 = new Uint8Array(buffer);
    const rf = new Float32Array(buffer);
    for (let i = 0; i < n; i++) {
      r8[i * REC_BYTES + REC_LEVEL] = LEVEL_FAR;
      r8[i * REC_BYTES + REC_FROM] = LEVEL_FAR;
      rf[i * REC_WORDS + REC_T] = 1;
      rf[i * REC_WORDS + REC_SEED] = (trees[i * TREE_STRIDE + 7] * 7.31 + trees[i * TREE_STRIDE + 5] * 3.17) % 1;
    }
    return { r8, rf, ru: new Uint32Array(buffer) };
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
      this.coverRows += sq;
    }
    this.coverDirty = true;
    const cells: Cell[] = [];
    let maxH = 0;
    for (let u = 0; u < p.cellStart.length - 1; u++) {
      const o = u * CELL_STRIDE;
      const [s, e] = [p.cellStart[u], p.cellStart[u + 1]];
      const bare = p.cells[o + 5];
      cells.push({ x0: p.cells[o], z0: p.cells[o + 1], minY: p.cells[o + 2], maxY: p.cells[o + 3], maxH: p.cells[o + 4], bare,
        bareTop: bare > 0 ? p.cellTrees[s * CELL_TREE_STRIDE + 3] : 0,
        restTop: s + bare < e ? p.cellTrees[(s + bare) * CELL_TREE_STRIDE + 3] : 0,
        byHeight: p.order.subarray(s, e), trees: p.cellTrees.subarray(s * CELL_TREE_STRIDE, e * CELL_TREE_STRIDE) });
      maxH = Math.max(maxH, p.cells[o + 4]);
    }
    const b = p.box;
    const box = new Box3(new Vector3(b[0], b[1], b[2]), new Vector3(b[3], b[4], b[5]));
    return {
      key: p.key, tx, tz, id: tz * this.chunkCols + tx, count: n, trees: p.trees, cells, maxH, box,
      sphere: box.getBoundingSphere(new Sphere()),
      ...ForestView.records(p.trees, n), cards: null, mesh: null, written: 0, short: false, need: 0, drawn: 0,
      want: 0, goal: false, arrived: 0, whole: false, letGoAt: 0, fitsFor: 0, retaken: 0, uptake: 0, limitGoal: 1, limitNow: 1, limitVel: 0, limitThen: 1, shownNow: 1, shownThen: 1, kept: false, was: null,
      inView: false, inShadow: false, seen: 0, dNow: Infinity, dThen: Infinity,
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
    const slots = new Map<InstancedMesh, SetSlots>();
    for (const m of [near, ...meshes.values()]) {
      if (!m) continue;
      m.count = 0;
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      for (const attr of ForestView.setAttributes(m)) attr.setUsage(DynamicDrawUsage);
      this.meterOn(m);
      this.object.add(m);
      const n = m.instanceMatrix.count;
      slots.set(m, { mesh: m, slots: n, count: 0, attrs: ForestView.setAttributes(m), matrix: m.instanceMatrix.array as Float32Array,
        colour: m.instanceColor!.array as Float32Array,
        win: (m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array,
        key: new Int32Array(n), stamp: new Uint32Array(n), dirty: new Uint8Array(n), at: new Map() });
    }
    const byVariant: (SetSlots | undefined)[] = TREE_VARIANTS.map((_, v) => { const m = meshes.get(v); return m ? slots.get(m) : undefined; });
    this.sets = { near, meshes, slots, nearSlots: near ? slots.get(near) : undefined, byVariant, list: [...slots.values()] };
  }

  private static setAttributes(m: InstancedMesh): InstancedBufferAttribute[] {
    return [m.instanceMatrix, m.instanceColor!, m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute];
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
    // A chunk is drawn in the shadow pass only if a fresh page at this view would hold it (wanted): one left from
    // earlier views, behind the eye, would cost the frame calls and triangles the trees in view would otherwise have,
    // so that the forest after a history of moves would differ from a fresh page's. (Gating on whether its shadows can
    // reach the view as well, shadowSweep, saves more, but makes the shadow pass's cost turn with the view, and at low
    // the near trees' share swung with it through an orbit, past its band.)
    const wantedKeys = new Set(wanted.map((w) => w.key));
    for (const c of this.loaded) {
      c.dNow = this.nearest(c, _eye.x, _eye.y, _eye.z);
      c.inView = _frustum.intersectsSphere(c.sphere);
      c.inShadow = shadows && c.count > 0 && wantedKeys.has(c.key) && this.castsShadow(c) && _shadowFrustum.intersectsBox(c.box);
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
    this.setUptake(c, 0);
    this.chunkStates.delete(c.key);
    this.loaded.splice(this.loaded.indexOf(c), 1);
    if (this.chunkById[c.id] === c) this.chunkById[c.id] = undefined;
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
  private static spared(l: { calls: number; trees: number; triangles: number }, dt: number, spare = TREE_SPARE) {
    const k = dt === Infinity ? 1 : 1 - spare;
    return { calls: l.calls, trees: l.trees * k, triangles: l.triangles * k };
  }

  /** The cost of a chunk drawing n trees: draw calls, trees in the view, triangles. */
  private static passes(c: Chunk): number {
    return (c.inView ? 1 : 0) + (c.inShadow ? 1 : 0);
  }

  /**
   * The reach (what gives way, 2 and 4): the largest, at most what the screen asks for and at least NEAR_REACH_M (or
   * what the screen asks for, if less), at which the chunks that the calls allow, nearest first, fit the cap and the
   * room with what they draw now; if even NEAR_REACH_M does not, the chunks farther than NEAR_FULL_M are left to the
   * tint, and if those within it do not fit alone either, all are thinned evenly to the largest share of their trees at
   * which they fit (evenLimit). Then the reach moves towards it by at most REACH_RATE (at once in still mode only); while the
   * camera moves (not cameraRests), it aims out only as far as 6 says. Returns whether it is still moving, or held in.
   */
  private fitReach(full: { calls: number; trees: number; triangles: number }, dt: number, cameraRests: boolean): boolean {
    const limits = ForestView.spared(full, dt);
    const fits = (reach: number, within: number, share = 1) => {
      let calls = 0;
      let trees = 0;
      let triangles = 0;
      for (const c of this.order) {
        if (c.dNow >= within) break;
        const n = Math.min(takeOf(c.count, chunkShare(c.dNow, reach)), takeOf(c.count, share));
        // (Nearest first: once one draws nothing, none farther does.)
        if (n === 0) break;
        calls += ForestView.passes(c);
        if (calls > limits.calls) break;
        if (c.inView) trees += n;
        triangles += n * IMPOSTOR_TRIANGLES * ForestView.passes(c);
      }
      return trees <= limits.trees && triangles <= limits.triangles;
    };
    const search = (lo: number, hi: number, ok: (x: number) => boolean) => {
      for (let k = 0; k < 16 && hi - lo > (hi > 1 ? 1 : 1e-4); k++) {
        const mid = (lo + hi) / 2;
        if (ok(mid)) lo = mid; else hi = mid;
      }
      return lo;
    };
    const want = this.reachWant;
    const least = Math.min(want, NEAR_REACH_M);
    let target = want;
    let share = 1;
    if (!fits(want, Infinity)) {
      if (fits(least, Infinity)) target = search(least, want, (r) => fits(r, Infinity));
      else {
        target = least;
        if (!fits(least, NEAR_FULL_M)) share = search(0, 1, (l) => fits(least, Infinity, l));
      }
    }
    // (In motion it goes out only once it could have for a while: what gives way, 6.)
    const affordable = target;
    target = this.hold.step(dt, affordable, cameraRests || dt === Infinity, this.stillClock.along);
    this.reachTarget = target;
    this.evenLimit = share;
    this.showing = this.loaded.some((c) => c.drawn > 0);
    if (dt === Infinity || this.frameNo === 1) this.reach = target;
    else {
      const k = Math.exp(REACH_RATE * dt);
      this.reach = Math.min(Math.max(target, this.reach / k), this.reach * k);
    }
    return this.reach !== affordable;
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
   *
   * What is left for the far cards may decide how many near trees stand at all (evenLimit), and those the reserve: left
   * alone, a few trees could come and go for ever with the camera at rest. So in the live loop it goes down only by more
   * than RESERVE_STEADY, and once it has come back up RESERVE_TURNS times with nothing else changing (`calm`: the camera
   * at rest, the room the same, no chunk to come) only up, which ends.
   */
  private settleReserve(dt: number, calm: boolean): boolean {
    const sets = this.sets;
    if (!sets) return false;
    let used = sets.near ? sets.near.count * IMPOSTOR_TRIANGLES : 0;
    for (const [v, m] of sets.meshes) used += m.count * TREE_VARIANTS[v].triangles;
    const most = this.planReserve();
    const next = Math.min(most, RESERVE_GROWTH * used + RESERVE_FLOOR * most);
    const moved = Math.abs(next - this.reserve) > RESERVE_STEADY * most;
    if (dt === Infinity) { this.reserve = next; return moved; }
    if (!calm) { this.reserveTurns = 0; this.reserveFell = false; }
    if (next > this.reserve) {
      if (this.reserveFell) this.reserveTurns++;
      this.reserveFell = false;
    } else if (!moved || this.reserveTurns >= RESERVE_TURNS) return false;
    else this.reserveFell = true;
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
   * the frame's work and the memory), their arrivals, their limits (2, 4 and 5) and what each draws. Returns whether
   * anything here still moves with time alone (an arrival, a limit, cards to write).
   */
  private layout(limits: { calls: number; trees: number; triangles: number }, shadows: boolean, dt: number): boolean {
    const ready = this.assets !== null && this.sets !== null && this.assetState !== 'leaving';
    const t = this.lag.then;
    const reach = this.reach;
    const thenReach = t[3] > 0 ? t[3] : reach;
    for (const c of this.loaded) {
      c.dThen = this.nearest(c, t[0], t[1], t[2]);
      c.need = c.inView || c.inShadow ? takeOf(c.count, Math.max(chunkShare(c.dNow, reach), chunkShare(c.dThen, thenReach))) : 0;
      // (fitReach's even thinning, where the chunks within NEAR_FULL_M pass the cap alone.)
      c.limitGoal = this.evenLimit;
    }
    /** At most the share its limit goal allows. */
    const capped = (c: Chunk, n: number) => Math.min(n, takeOf(c.count, c.limitGoal));

    // Taken up: nearest first (a chunk drawn as if a little nearer), as far as the calls (less CALL_SPARE for the chunks
    // fading out) and, at the reach fitReach aims for, the cap and the room allow; the rest are left to the tint.
    const goalOrder = this.order.filter((c) => c.need > 0);
    goalOrder.sort((a, b) => a.dNow * (a.goal ? GOAL_STICKY : 1) - b.dNow * (b.goal ? GOAL_STICKY : 1));
    let calls = 0;
    let trees = 0;
    let triangles = 0;
    // Whether those taken up already may stay, and whether more may be taken up.
    let open = ready;
    let openNew = ready;
    const goalCalls = limits.calls - Math.min(CALL_SPARE, Math.floor(limits.calls / 4));
    const stayCalls = Math.min(goalCalls + KEEP_CALLS, limits.calls);
    const aim = ForestView.spared(limits, dt);
    const stay = ForestView.spared(limits, dt, KEEP_SPARE);
    for (const c of goalOrder) {
      // (What it needs now, or at the reach fitReach aims for if more: the reach may still be on its way there.)
      const n = capped(c, Math.max(c.need, takeOf(c.count, chunkShare(c.dNow, this.reachTarget))));
      const passes = ForestView.passes(c);
      // In motion (what gives way, 6) one taken up already may use more than one to be taken up, and one let go waits.
      const keeps = c.goal && !this.resting;
      const entersView = c.arrived === 0 && c.inView && !c.was?.inView;
      if (this.resting || entersView) c.retaken = 0;
      if (this.resting || entersView || c.dNow < Math.max(NEAR_FULL_M, RETAKE_NEARER * c.letGoAt)) c.letGoAt = 0;
      const most = keeps ? stay : aim;
      // (Those within NEAR_FULL_M fit by the reach and the even limit: fitReach sets them so.)
      const fits = calls + passes <= (keeps ? stayCalls : goalCalls) && (c.dNow < NEAR_FULL_M
        || ((!c.inView || trees + n <= most.trees) && triangles + n * IMPOSTOR_TRIANGLES * passes <= most.triangles));
      // (Not one the reach is about to leave out.)
      const may = fits && (keeps ? open : openNew && chunkShare(c.dNow, this.reachTarget) > 0);
      if (c.letGoAt > 0) {
        c.fitsFor = may ? c.fitsFor + dt : 0;
        if (c.fitsFor >= returnAfter(c.retaken)) { c.letGoAt = 0; c.retaken++; }
      }
      c.goal = may && c.letGoAt === 0;
      if (!may) {
        // Nearest first: none farther is taken up either, and where one already up gives way, all farther do.
        openNew = false;
        if (keeps) { open = false; c.letGoAt = c.dNow; c.fitsFor = 0; }
      } else {
        // (One that waits to be taken up again keeps its room.)
        calls += passes;
        if (c.inView) trees += n;
        triangles += n * IMPOSTOR_TRIANGLES * passes;
      }
    }
    for (const c of this.loaded) {
      if (c.need === 0) c.goal = false;
      if (!c.inView && !c.inShadow) { c.letGoAt = 0; c.retaken = 0; }
    }

    let moving = this.writeCards(dt, ready, capped);

    // In the live loop a chunk taken up starts to arrive only once what it draws fits the limits beside what those
    // arriving or arrived draw, nearest first: until then it waits (the reach makes room for it), so that nothing need
    // be cut. (The first to arrive always may.)
    const held = new Set<Chunk>();
    if (dt !== Infinity && ready) {
      let used = 0;
      let trees = 0;
      let triangles = 0;
      const take = (c: Chunk) => {
        const n = capped(c, Math.min(c.need, c.written));
        const passes = ForestView.passes(c);
        used += passes;
        if (c.inView) trees += n;
        triangles += n * IMPOSTOR_TRIANGLES * passes;
      };
      for (const c of this.order) if (c.arrived > 0 && c.need > 0 && c.written > 0) take(c);
      for (const c of this.order) {
        if (c.arrived > 0 || !c.goal || !c.mesh || c.written === 0 || c.need === 0) continue;
        const n = capped(c, Math.min(c.need, c.written));
        const passes = ForestView.passes(c);
        if (used === 0 || (used + passes <= limits.calls && (!c.inView || trees + n <= limits.trees)
          && triangles + n * IMPOSTOR_TRIANGLES * passes <= limits.triangles)) take(c);
        else held.add(c);
      }
      if (held.size > 0) moving = true;
    }

    // Arrivals: towards 1 for a chunk taken up (once written as far as it needs, or as memory allows, and not held),
    // towards 0 for one left to the tint; a chunk neither in view nor in the shadow pass keeps a whole arrival (turning
    // finds it as it was). Its uptake: towards 1 while it is taken up or its trees show, towards 0 once they have left;
    // its trees start to arrive once it is 1 (the stand-in's crown pattern under them has given way to the mean).
    for (const c of this.loaded) {
      let goal: number;
      if (!c.mesh || c.written === 0 || !ready) goal = 0;
      // (Written as far as it would need in view: it arrives where it is, so that turning finds it there. Else one whole
      // stays so, and one part way goes on out: none is left part way.)
      else if (c.need === 0) goal = (c.want > 0 && c.written >= c.want) || c.arrived === 1 ? 1 : 0;
      else if (c.goal) goal = !held.has(c) && (c.arrived > 0 || c.written >= capped(c, c.need) || c.short) ? 1 : 0;
      else goal = 0;
      const up = c.goal || goal > 0 || c.arrived > 0 ? 1 : 0;
      const u = dt === Infinity ? up : up > c.uptake ? Math.min(up, c.uptake + dt / UPTAKE_S) : Math.max(up, c.uptake - dt / UPTAKE_S);
      if (u !== c.uptake) this.setUptake(c, u);
      if (u !== up) moving = true;
      const a = c.arrived;
      const next = !c.mesh ? 0 : dt === Infinity ? goal
        : goal > a ? (a > 0 || c.uptake >= 1 ? Math.min(goal, a + dt / ARRIVAL_S) : a) : Math.max(goal, a - dt / LEAVE_S);
      if (next !== a) this.setArrival(c, next);
      if (next === 1) c.whole = true;
      if (next !== goal) moving = true;
    }

    if (this.stepLimits(limits, ready, dt)) moving = true;

    // The limits (G now, B FADE_S ago) and the meshes.
    for (const c of this.loaded) {
      const g = halfDown(c.shownNow);
      const b = halfDown(c.shownThen);
      const o = c.id * 4;
      if (this.arrivalHalf[o + 1] !== g || this.arrivalHalf[o + 2] !== b) {
        this.arrivalHalf[o + 1] = g;
        this.arrivalHalf[o + 2] = b;
        this.arrivalDirty = true;
      }
      const m = c.mesh;
      if (!m) continue;
      m.count = c.drawn;
      m.visible = c.drawn > 0;
      m.castShadow = shadows && c.inShadow;
    }
    return moving;
  }

  /** The prefix a chunk draws with its limit at this share (as shown): within its need and its cards. */
  private static prefix(c: Chunk, limit: number): number {
    return Math.min(c.need, c.written, Math.ceil(limit * c.count));
  }

  /** The least limit, as shown, at which a chunk draws its first n trees (within its need and its cards). */
  private static shareFor(c: Chunk, n: number): number {
    let h = halfDown(n / c.count);
    while (Math.ceil(DataUtils.fromHalfFloat(h) * c.count) < n && DataUtils.fromHalfFloat(h) < 1) h++;
    return DataUtils.fromHalfFloat(h);
  }

  /** Sets a chunk's limits at once, now and FADE_S ago, to `l`; and what it draws by them. */
  private static setLimit(c: Chunk, l: number): void {
    c.limitNow = c.limitThen = l;
    c.limitVel = 0;
    c.shownNow = c.shownThen = shown(l);
    c.drawn = ForestView.prefix(c, c.shownNow);
  }

  /**
   * Each chunk's limits and what it draws (what gives way, 4 and 5). Its goal: the even limit, and no further than its
   * cards are written; lowered, farthest chunk first, where the goals would draw past the cap or the room. A chunk drawn
   * last frame moves its limit towards the goal (LIMIT_RATE, eased), the limit of FADE_S ago following (the trees
   * between cross-fade), and rises only as far as the cap and the room allow, as does what it draws as its need grows
   * (held at what it drew); one that drew nothing in view (coming into view, arriving) takes its goal at once, as far as
   * there is room. Past the calls, or past the cap or the room even so, a
   * chunk is cut at once (`cut`). Returns whether a limit still moves.
   */
  private stepLimits(limits: { calls: number; trees: number; triangles: number }, ready: boolean, dt: number): boolean {
    this.cut = 0;
    const drawn = this.order.filter((c) => ready && c.arrived > 0 && c.need > 0 && c.written > 0);
    const inDrawn = new Set(drawn);
    // Those that draw nothing take their goal at once (nothing shows of them).
    for (const c of this.loaded) if (!inDrawn.has(c)) { ForestView.setLimit(c, c.limitGoal); c.drawn = 0; }
    // The calls: nearest first; past them, cut.
    let calls = 0;
    const kept: Chunk[] = [];
    for (const c of drawn) {
      const passes = ForestView.passes(c);
      if (calls + passes > limits.calls) {
        this.cut += c.drawn;
        ForestView.setLimit(c, 0);
        c.drawn = 0;
        continue;
      }
      calls += passes;
      kept.push(c);
    }
    // The goals: within the cards written, then lowered to fit, farthest first.
    const goal = new Map<Chunk, number>();
    const writtenShare = (c: Chunk) => (c.written >= c.need ? 1 : c.written / c.count);
    let trees = 0;
    let triangles = 0;
    const cost = (c: Chunk, n: number) => [c.inView ? n : 0, n * IMPOSTOR_TRIANGLES * ForestView.passes(c)];
    for (const c of kept) {
      const g = Math.min(writtenShare(c), c.limitGoal);
      goal.set(c, g);
      const [nt, nr] = cost(c, ForestView.prefix(c, shown(g)));
      trees += nt;
      triangles += nr;
    }
    for (let k = kept.length - 1; k >= 0 && (trees > limits.trees || triangles > limits.triangles); k--) {
      const c = kept[k];
      const g = goal.get(c)!;
      const n = ForestView.prefix(c, shown(g));
      const per = IMPOSTOR_TRIANGLES * ForestView.passes(c);
      const over = Math.max(c.inView ? trees - limits.trees : 0, Math.ceil((triangles - limits.triangles) / per), 0);
      const lower = Math.min(g, Math.max(0, n - over) / c.count);
      goal.set(c, lower);
      const [nt, nr] = cost(c, n - ForestView.prefix(c, shown(lower)));
      trees -= nt;
      triangles -= nr;
    }
    // Step those drawn last frame towards their goals; then those that drew nothing, nearest first, take theirs as far
    // as there is room.
    const before = new Map<Chunk, [number, number, number]>();
    const entering: Chunk[] = [];
    const ease = LIMIT_RATE / LIMIT_EASE_S;
    const follow = 1 - Math.exp(-dt / LIMIT_FOLLOW_S);
    trees = 0;
    triangles = 0;
    for (const c of kept) {
      // (Not drawn last frame for want of a view, an arrival, a need or cards, or drawn in the shadow pass only:
      // nothing of it showed.)
      if (dt === Infinity || !c.kept || (c.inView && !c.was?.inView)) { entering.push(c); continue; }
      const g = goal.get(c)!;
      before.set(c, [c.limitNow, c.limitVel, c.limitThen]);
      const gap = g - c.limitNow;
      const speed = Math.sign(gap) * Math.min(LIMIT_RATE, Math.sqrt(2 * ease * Math.abs(gap)));
      c.limitVel += Math.min(Math.max(speed - c.limitVel, -ease * dt), ease * dt);
      let next = c.limitNow + c.limitVel * dt;
      if ((g - c.limitNow) * (g - next) <= 0) { next = g; c.limitVel = 0; }
      const written = writtenShare(c);
      c.limitNow = Math.min(next, written);
      c.limitThen += (c.limitNow - c.limitThen) * follow;
      if (Math.abs(c.limitThen - c.limitNow) < LIMIT_SNAP) c.limitThen = c.limitNow;
      c.limitThen = Math.min(c.limitThen, written);
      c.shownNow = shown(c.limitNow);
      c.shownThen = shown(c.limitThen);
      c.drawn = ForestView.prefix(c, Math.max(c.shownNow, c.shownThen));
      const [nt, nr] = cost(c, c.drawn);
      trees += nt;
      triangles += nr;
    }
    // A rise only as far as the cap and the room allow: past them, the farthest rises are taken back.
    for (let k = kept.length - 1; k >= 0 && (trees > limits.trees || triangles > limits.triangles); k--) {
      const c = kept[k];
      const b = before.get(c);
      if (!b || c.limitNow <= b[0]) continue;
      const [ot, orr] = cost(c, c.drawn);
      [c.limitNow, c.limitVel, c.limitThen] = [b[0], 0, b[2]];
      c.shownNow = shown(c.limitNow);
      c.shownThen = shown(c.limitThen);
      c.drawn = ForestView.prefix(c, Math.max(c.shownNow, c.shownThen));
      const [nt, nr] = cost(c, c.drawn);
      trees += nt - ot;
      triangles += nr - orr;
    }
    // What a chunk drew last frame it may go on drawing, but no more past the cap or the room: a need grown (the eye
    // nearer) is held back, farthest first, by lowering the limit to what it drew (nothing shown goes; the trees held
    // back come in by the limit's rise once there is room).
    for (let k = kept.length - 1; k >= 0 && (trees > limits.trees || triangles > limits.triangles); k--) {
      const c = kept[k];
      const was = c.was?.inView ? c.was.drawn : 0;
      if (!before.has(c) || c.drawn <= was) continue;
      const per = IMPOSTOR_TRIANGLES * ForestView.passes(c);
      const over = Math.max(c.inView ? trees - limits.trees : 0, Math.ceil((triangles - limits.triangles) / per), 0);
      const l = ForestView.shareFor(c, Math.max(was, c.drawn - over));
      if (l >= Math.max(c.limitNow, c.limitThen)) continue;
      const [ot, orr] = cost(c, c.drawn);
      c.limitNow = Math.min(c.limitNow, l);
      c.limitThen = Math.min(c.limitThen, l);
      c.limitVel = Math.min(c.limitVel, 0);
      c.shownNow = shown(c.limitNow);
      c.shownThen = shown(c.limitThen);
      c.drawn = ForestView.prefix(c, Math.max(c.shownNow, c.shownThen));
      const [nt, nr] = cost(c, c.drawn);
      trees += nt - ot;
      triangles += nr - orr;
    }
    for (const c of entering) {
      const g = goal.get(c)!;
      const per = IMPOSTOR_TRIANGLES * ForestView.passes(c);
      const room = Math.max(0, Math.min(c.inView ? limits.trees - trees : Infinity, Math.floor((limits.triangles - triangles) / per)));
      const n = ForestView.prefix(c, shown(g));
      ForestView.setLimit(c, n <= room ? g : room / c.count);
      const [nt, nr] = cost(c, c.drawn);
      trees += nt;
      triangles += nr;
    }
    // Past the cap or the room even so (a frame's growth no fade can wait for): cut at once, farthest first.
    for (let k = kept.length - 1; k >= 0 && (trees > limits.trees || triangles > limits.triangles); k--) {
      const c = kept[k];
      if (c.drawn === 0) continue;
      const per = IMPOSTOR_TRIANGLES * ForestView.passes(c);
      const over = Math.max(c.inView ? trees - limits.trees : 0, Math.ceil((triangles - limits.triangles) / per), 0);
      const [ot, orr] = cost(c, c.drawn);
      const was = c.drawn;
      ForestView.setLimit(c, Math.min(c.limitNow, Math.max(0, c.drawn - over) / c.count));
      this.cut += was - c.drawn;
      const [nt, nr] = cost(c, c.drawn);
      trees += nt - ot;
      triangles += nr - orr;
    }
    let moving = false;
    for (const c of kept) if (c.limitNow !== goal.get(c) || c.limitThen !== c.limitNow || c.limitVel !== 0) moving = true;
    for (const c of this.loaded) c.kept = false;
    for (const c of kept) c.kept = true;
    return moving;
  }

  /**
   * Writes cards, nearest chunk first, a block of CARD_BLOCK at a time, until CARDS_MOST are written or CARD_MS have
   * passed (all at once in still mode): for a chunk taken up, as far as it needs; for one within NEAR_KEEP_M, as far as
   * it would need in view; each within its limit's goal. Returns whether any is left to write.
   */
  private writeCards(dt: number, ready: boolean, capped: (c: Chunk, n: number) => number): boolean {
    this.wrote = 0;
    for (const c of this.loaded) c.want = 0;
    if (!ready) return false;
    let budget = dt === Infinity ? Infinity : CARDS_MOST;
    const until = dt === Infinity ? Infinity : performance.now() + CARD_MS;
    const bound = QUALITY[this.quality].treeCardBytes;
    let left = false;
    // Nearest first: those in view or in the shadow pass (this.order), then those within NEAR_KEEP_M.
    const near = this.loaded.filter((c) => !c.inView && !c.inShadow && c.dNow < NEAR_KEEP_M).sort(byNear);
    for (const c of [...this.order, ...near]) {
      const want = capped(c, c.goal ? c.need : c.dNow < NEAR_KEEP_M ? takeOf(c.count, chunkShare(c.dNow, this.reach)) : 0);
      c.want = want;
      // (Short of memory before, and still: tried again once there is room for a block.)
      const full = c.short && c.cards !== null && c.written >= c.cards.capacity;
      if (want <= c.written || (full && this.cardBytes + CARD_BLOCK * CARD_BYTES > bound)) continue;
      while (c.written < want && budget > 0 && performance.now() < until) {
        const before = c.written;
        this.cards(c, Math.min(want, c.written + Math.min(budget, CARD_BLOCK)), c.goal);
        if (c.written === before) break;
        budget -= c.written - before;
        this.wrote += c.written - before;
      }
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
   * Makes sure a chunk's cards hold its first n trees: its buffers made once, for all its trees (or as many as the
   * memory holds: short), and the trees from those written to n written into them, a block at a time.
   */
  private cards(c: Chunk, n: number, takenUp: boolean): void {
    const a = this.assets!;
    const capacity = c.cards ? c.cards.capacity : 0;
    if (n > capacity) {
      let size = c.count;
      if (!this.makeRoom((size - capacity) * CARD_BYTES, c, takenUp)) {
        const bound = QUALITY[this.quality].treeCardBytes;
        size = Math.max(capacity, Math.floor((bound - this.cardBytes) / CARD_BYTES) + capacity);
        c.short = true;
      } else c.short = false;
      if (size > capacity) {
        const cards = createCards(a, size, this.gl);
        const m = cards.mesh;
        m.name = `trees-far-${c.key}`;
        m.frustumCulled = true;
        m.boundingSphere = c.sphere;
        m.matrixAutoUpdate = false;
        m.count = 0;
        m.visible = false;
        this.meterOn(m);
        if (c.cards) {
          // Grown (memory was short): what is written already is copied over on the graphics chip.
          const old = c.cards;
          cards.copyFrom(old, c.written);
          m.visible = old.mesh.visible;
          m.count = old.mesh.count;
          this.object.remove(old.mesh);
          this.cardBytes -= capacity * CARD_BYTES;
          old.dispose();
          this.cardGrowths++;
        }
        c.cards = cards;
        c.mesh = m;
        this.cardBytes += size * CARD_BYTES;
        this.object.add(m);
      }
      n = Math.min(n, c.cards ? c.cards.capacity : 0);
    }
    const block = this.block;
    while (n > c.written) {
      const from = c.written;
      const k = Math.min(n - from, CARD_BLOCK);
      for (let j = 0; j < k; j++) {
        const i = from + j;
        c.r8[i * REC_BYTES + REC_VARIANT] = this.pick(c.trees[i * TREE_STRIDE + 1], c.trees[i * TREE_STRIDE + 5]);
        this.treeMatrix(c, i, block, j * 16);
      }
      this.uploaded += c.cards!.write(0, from, block, k);
      for (let j = 0; j < k; j++) this.treeColour(c, from + j, block, j * 3);
      this.uploaded += c.cards!.write(1, from, block, k);
      for (let j = 0; j < k; j++) this.farWindow(c, from + j, block, j * 3);
      this.uploaded += c.cards!.write(2, from, block, k);
      c.written = from + k;
    }
  }

  /** A tree's far card window (strip, from, to), from its level and fade. */
  private farWindow(c: Chunk, i: number, out: Float32Array, e: number): void {
    const w = fadeWindow(this.fadeOf(c, i), LEVEL_FAR, this.win);
    out[e] = this.assets!.stripOf(c.r8[i * REC_BYTES + REC_VARIANT]);
    out[e + 1] = w[0];
    out[e + 2] = w[1];
  }

  private readonly fadeScratch: TreeLevelFade = { level: LEVEL_FAR, from: LEVEL_FAR, t: 1 };
  private fadeOf(c: Chunk, i: number): TreeLevelFade {
    const f = this.fadeScratch;
    f.level = c.r8[i * REC_BYTES + REC_LEVEL];
    f.from = c.r8[i * REC_BYTES + REC_FROM];
    f.t = c.rf[i * REC_WORDS + REC_T];
    return f;
  }

  /** A tree's instance matrix: at its base, turned by its yaw, its height, its girth. */
  private treeMatrix(c: Chunk, i: number, out: Float32Array, e: number): void {
    const t = c.trees;
    const o = i * TREE_STRIDE;
    const h = t[o + 3];
    const yaw = t[o + 4];
    const w = t[o + 9] / this.assets!.models[c.r8[i * REC_BYTES + REC_VARIANT]].crownRadius;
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
    const h = DataUtils.toHalfFloat(a);
    if (this.arrivalHalf[c.id * 4] !== h) { this.arrivalHalf[c.id * 4] = h; this.arrivalDirty = true; }
  }

  private setUptake(c: Chunk, u: number): void {
    c.uptake = u;
    const h = DataUtils.toHalfFloat(u);
    if (this.arrivalHalf[c.id * 4 + 3] !== h) { this.arrivalHalf[c.id * 4 + 3] = h; this.arrivalDirty = true; }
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
   * sets; returns whether a fade or a boundary is still moving. Skipped when nothing it reads has moved. In the live loop
   * a plan takes two frames: one gathers the candidates (gather), the next plans them (planGathered), so that neither
   * does all of the work; the eye's move between the two is owed one more plan. Its work is bounded in the live loop
   * (scan: SCAN_MOST trees, CELLS_MOST cells, PLAN_MOST planned) and done in scratch kept from plan to plan.
   */
  private readonly floorScratch: number[] = [];
  private planLevels(input: ForestInput, focal: number, frameDt: number, fading: boolean): boolean {
    this.plannedNow = 0;
    if (!this.sets || !this.assets || this.assetState === 'leaving') { this.gathered = -1; return false; }
    const moved = this.planMoved(input, focal);
    if (frameDt === Infinity) {
      // Still: all at once.
      this.gathered = -1;
      this.planOwed = false;
      this.planOwedDt = 0;
      if (!moved && !fading && this.partialLevels === 0 && !this.planEasing) return false;
      const stamp = ++this.stampNow;
      return this.planGathered(input, this.gather(input, focal, Infinity, stamp), Infinity, stamp);
    }
    this.planOwedDt += frameDt;
    if (this.gathered >= 0) {
      // The second frame: plan what the first gathered; and once more if the eye has moved since.
      const n = this.gathered;
      const dt = this.planOwedDt;
      this.gathered = -1;
      this.planOwedDt = 0;
      this.planOwed = moved;
      return this.planGathered(input, n, dt, this.gatherStamp) || this.planOwed;
    }
    if (!moved && !fading && this.partialLevels === 0 && !this.planEasing && !this.planOwed) { this.planOwedDt = 0; return false; }
    // The first frame: gather, for a plan one frame on (its floors for the time until then, this frame's again).
    this.planOwed = false;
    this.gatherStamp = ++this.stampNow;
    this.gathered = this.gather(input, focal, this.planOwedDt + frameDt, this.gatherStamp);
    return true;
  }

  /**
   * The candidates of a plan (dt seconds after the last one; Infinity: still), from 0; returns their number: the trees
   * planned last time (still finer than a far card, or fading); then the trees larger on screen than MIN_PLAN_PX, and
   * than the least that can change the plan (planFloorPx), that show (scan).
   */
  private gather(input: ForestInput, focal: number, dt: number, stamp: number): number {
    const ex = _eye.x;
    const ey = _eye.y;
    const ez = _eye.z;
    const then = this.lag.then;
    const reach = this.reach;
    const full = FULL_SHARE_DISTANCE * reach;
    const plan = this.roomPlan(input.room ?? Infinity);
    const prev = dt === Infinity ? null : this.levelState;
    const floors = planFloorPx(prev, plan, dt === Infinity ? 0 : dt, this.floorScratch);
    for (let v = 0; v < floors.length; v++) floors[v] = Math.max(floors[v], this.minPx[v]);
    let n = 0;
    for (let k = 0; k < this.activeCount; k++) {
      const c = this.activeChunk[k];
      const i = this.activeTree[k];
      this.visited++;
      if (!c || c.ru[i * REC_WORDS + REC_STAMP] === stamp || !c.mesh || i >= c.written) continue;
      const o = i * TREE_STRIDE;
      const t = c.trees;
      // (Math.sqrt, not Math.hypot: many times faster.)
      const x = t[o] - ex;
      const y = t[o + 1] - ey;
      const z = t[o + 2] - ez;
      const d = Math.sqrt(x * x + y * y + z * z);
      const xt = t[o] - then[0];
      const yt = t[o + 1] - then[1];
      const zt = t[o + 2] - then[2];
      const dThen = Math.sqrt(xt * xt + yt * yt + zt * zt);
      const opacity = treeOpacity(i / c.count, Math.min(d <= full ? 1 : chunkShare(d, reach), c.shownNow),
        Math.min(chunkShare(dThen, then[3]), c.shownThen)) * c.arrived;
      // Out of view, too small, thinned out or cut: back to its far card (at once if it no longer shows).
      n = this.candidate(n, c, i, (t[o + 3] * focal) / d, c.inView && i < c.drawn ? opacity : 0, stamp);
    }
    return this.scan(n, focal, floors, stamp, dt !== Infinity && Number.isFinite(this.planMost));
  }

  /**
   * Plans the n candidates gathered (dt seconds after the last plan; Infinity: still) and fills the sets; returns whether
   * a fade or a boundary is still moving. A candidate whose chunk has lost its cards since it was gathered is left out.
   */
  private planGathered(input: ForestInput, n: number, dt: number, stamp: number): boolean {
    const sets = this.sets!;
    const plan = this.roomPlan(input.room ?? Infinity);
    const prev = dt === Infinity ? null : this.levelState;
    for (let k = 0; k < n; k++) {
      const c = this.candChunk[k]!;
      if (!c.mesh || this.candTree[k] >= c.written) this.candPx[k] = this.candOpacity[k] = 0;
    }

    // What the trees fading out of a set still hold of it.
    const held = this.heldScratch;
    held.meshTriangles = 0;
    held.middle = 0;
    held.near = 0;
    for (let k = 0; k < n; k++) {
      const c = this.candChunk[k]!;
      const i = this.candTree[k];
      if (c.rf[i * REC_WORDS + REC_T] >= 1) continue;
      const from = c.r8[i * REC_BYTES + REC_FROM];
      if (from === LEVEL_MESH) held.meshTriangles += TREE_VARIANTS[this.candVariant[k]].triangles;
      else if (from === LEVEL_MIDDLE) held.middle++;
      else if (from === LEVEL_NEAR) held.near++;
    }
    // Planned over the trees that may take a finer level (at least MIN_PLAN_PX on screen, and showing); the rest at 0.
    if (this.candPlanPx.length < n) this.candPlanPx = new Float32Array(this.candPx.length);
    for (let k = 0; k < n; k++) {
      this.candPlanPx[k] = this.candPx[k] >= this.minPx[this.candVariant[k]] && this.candOpacity[k] > 0 ? this.candPx[k] : 0;
    }
    const list = this.listScratch;
    list.n = n;
    list.px = this.candPlanPx;
    list.variant = this.candVariant;
    const floor = treeMiddleMinPx(input.pitchDeg);
    this.middleMin = dt === Infinity || floor <= this.middleMin ? floor : Math.min(floor, this.middleMin * Math.exp(TREE_PLAN_EASE * dt));
    const options = this.optionsScratch;
    options.dt = dt === Infinity ? 0 : dt;
    options.middleMinPx = this.middleMin;
    const levels = planTreeLevels(list, plan, prev, options);
    this.levelState = levels.state;
    this.planEasing = this.middleMin !== floor || levels.easing;

    // Each tree's level, its fade, its far card's window and its place in the near and mesh sets.
    const middleVariant = this.plan.middle?.variant ?? -1;
    const middleOf = middleVariant >= 0 ? TREE_VARIANTS[middleVariant].middleOf : undefined;
    const middleSlots = middleVariant >= 0 ? sets.byVariant[middleVariant] : undefined;
    let dirty = 0;
    let partial = 0;
    let active = 0;
    const activeBefore = this.activeCount;
    const f = this.planFade;
    for (let k = 0; k < n; k++) {
      const c = this.candChunk[k]!;
      const i = this.candTree[k];
      const v = this.candVariant[k];
      const b = i * REC_BYTES;
      const w4 = i * REC_WORDS;
      f.level = c.r8[b + REC_LEVEL]; f.from = c.r8[b + REC_FROM]; f.t = c.rf[w4 + REC_T];
      const was = fadeWindow(f, LEVEL_FAR, this.win);
      const was0 = was[0];
      const was1 = was[1];
      const shows = this.candPlanPx[k] > 0;
      const target = shows ? treeLevelOf(this.candPlanPx[k], levels.sizes[v], c.rf[w4 + REC_SEED], f.level) : LEVEL_FAR;
      stepTreeFade(f, target, this.candOpacity[k] > 0 ? dt : Infinity);
      c.r8[b + REC_LEVEL] = f.level; c.r8[b + REC_FROM] = f.from; c.rf[w4 + REC_T] = f.t;
      if (f.t < 1) partial++;
      // The far card's window, sent where it changed (sorted by chunk and tree below, to be sent in runs).
      if (i < c.written) {
        const w = fadeWindow(f, LEVEL_FAR, this.win);
        if (w[0] !== was0 || w[1] !== was1) {
          if (dirty === this.dirtyKey.length) this.dirtyKey = grown(this.dirtyKey, dirty + 1);
          this.dirtyKey[dirty++] = c.id * DIRTY_SPAN + i;
        }
      }
      if (f.level === LEVEL_FAR && f.t >= 1) continue;
      // Still finer than a far card, or fading: planned again next time.
      if (active === this.activeTree.length) this.activeTree = grown(this.activeTree, active + 1);
      this.activeChunk[active] = c;
      this.activeTree[active] = i;
      active++;
      this.put(sets.near ? sets.nearSlots : undefined, LEVEL_NEAR, c, i, v, f, stamp);
      this.put(sets.byVariant[v], LEVEL_MESH, c, i, v, f, stamp);
      if (middleOf === v) this.put(middleSlots, LEVEL_MIDDLE, c, i, v, f, stamp);
    }
    this.activeCount = active;
    // (Their chunks let go, the arrays kept.)
    for (let k = active; k < activeBefore; k++) this.activeChunk[k] = null;
    for (let k = 0; k < n; k++) this.candChunk[k] = null;
    this.partialLevels = partial;
    this.planned = n;
    this.plannedNow = n;
    // The far cards' windows that changed, in runs (a gap of a few cards is sent along rather than split).
    sortPrefix(this.dirtyKey, dirty);
    let k = 0;
    while (k < dirty) {
      const id = Math.floor(this.dirtyKey[k] / DIRTY_SPAN);
      const c = this.chunkById[id];
      const lo = this.dirtyKey[k] - id * DIRTY_SPAN;
      let hi = lo;
      while (k + 1 < dirty && this.dirtyKey[k + 1] - id * DIRTY_SPAN - hi <= WINDOW_GAP && this.dirtyKey[k + 1] - id * DIRTY_SPAN - lo < CARD_BLOCK) {
        hi = this.dirtyKey[++k] - id * DIRTY_SPAN;
      }
      k++;
      if (!c?.cards) continue;
      for (let i = lo; i <= hi; i++) this.farWindow(c, i, this.block, (i - lo) * 3);
      this.uploaded += c.cards.write(2 as CardPart, lo, this.block, hi - lo + 1);
    }
    // The sets: the slots of trees not put this time go (the last slot fills each), and the slots that changed are sent.
    for (const s of sets.list) {
      for (let slot = s.count - 1; slot >= 0; slot--) {
        if (s.stamp[slot] === stamp) continue;
        s.at.delete(s.key[slot]);
        const last = --s.count;
        if (slot !== last) {
          s.key[slot] = s.key[last];
          s.stamp[slot] = s.stamp[last];
          s.matrix.copyWithin(slot * 16, last * 16, last * 16 + 16);
          s.colour.copyWithin(slot * 3, last * 3, last * 3 + 3);
          s.win.copyWithin(slot * 3, last * 3, last * 3 + 3);
          s.at.set(s.key[slot], slot);
          s.dirty[slot] = 1;
        }
        s.dirty[last] = 0;
      }
      s.mesh.count = s.count;
      let lo = -1;
      for (let j = 0; j <= s.count; j++) {
        if (j < s.count && s.dirty[j]) {
          s.dirty[j] = 0;
          if (lo < 0) lo = j;
          continue;
        }
        if (lo < 0) continue;
        for (let a = 0; a < s.attrs.length; a++) {
          const attr = s.attrs[a];
          attr.addUpdateRange(lo * attr.itemSize, (j - lo) * attr.itemSize);
          attr.needsUpdate = true;
        }
        this.uploaded += (j - lo) * CARD_BYTES;
        lo = -1;
      }
    }
    return this.planEasing || partial > 0;
  }

  /** Puts candidate n (tree i of chunk c, px on screen, its opacity) among the candidates, grown if need be; returns n + 1. */
  private candidate(n: number, c: Chunk, i: number, px: number, opacity: number, stamp: number): number {
    if (n === this.candTree.length) {
      this.candTree = grown(this.candTree, n + 1);
      this.candPx = grown(this.candPx, n + 1);
      this.candOpacity = grown(this.candOpacity, n + 1);
      this.candVariant = grown(this.candVariant, n + 1);
    }
    this.setCandidate(n, c, i, px, opacity, stamp);
    return n + 1;
  }

  private setCandidate(k: number, c: Chunk, i: number, px: number, opacity: number, stamp: number): void {
    this.candChunk[k] = c;
    this.candTree[k] = i;
    this.candPx[k] = px;
    this.candOpacity[k] = opacity;
    this.candVariant[k] = c.r8[i * REC_BYTES + REC_VARIANT];
    c.ru[i * REC_WORDS + REC_STAMP] = stamp;
  }

  /**
   * The scan for the trees large on screen, after the candidates up to `from`; returns their end. In the chunks drawn in
   * view, the runs of each cell (its bare trees, and the rest: their floors differ) whose tallest could stand on screen
   * at least as large as their floor (its height over the cell's nearest distance) are sorted by that size and looked
   * through largest first, each down to where its trees could no longer reach its floor; each tree is measured (its
   * size, against its variant's floor; whether it shows) and kept. In the live loop (`bounded`) it looks at no more than
   * CELLS_MOST cells (nearest chunk first) and SCAN_MOST trees, keeps the largest PLAN_MOST less those planned last time
   * (a heap of them, the smallest first), and stops as soon as no tree left could be kept: the plan is the one all the
   * trees would give unless a bound is reached. Unbounded, it looks at every tree that could be kept. Its work is
   * counted (cellsSeen, scanned, compared).
   */
  private scan(from: number, focal: number, floors: number[], stamp: number, bounded: boolean): number {
    const ex = _eye.x;
    const ey = _eye.y;
    const ez = _eye.z;
    const then = this.lag.then;
    const reach = this.reach;
    const full = FULL_SHARE_DISTANCE * reach;
    // Each run's floor: the least of its variants' (the bare tree's for the bare run; the spruces' for the rest, and for
    // the bare run too if the plan has no bare tree).
    let bareFloor = Infinity;
    let spruceFloor = Infinity;
    let hasBare = false;
    const imp = this.plan.impostors;
    for (let k = 0; k < imp.length; k++) {
      const v = imp[k];
      if (TREE_VARIANTS[v].kind === 'bare') { hasBare = true; bareFloor = Math.min(bareFloor, floors[v]); }
      else spruceFloor = Math.min(spruceFloor, floors[v]);
    }
    if (!hasBare) bareFloor = spruceFloor;
    const least = Math.min(bareFloor, spruceFloor);
    const cellsMost = bounded ? CELLS_MOST : Infinity;
    const scanMost = bounded ? SCAN_MOST : Infinity;
    const room = bounded ? Math.max(0, this.planMost - from) : Infinity;
    if (!Number.isFinite(least)) return from;

    // The runs.
    let runs = 0;
    for (let q = 0; q < this.order.length; q++) {
      const c = this.order[q];
      if (!c.inView || c.arrived <= 0 || !c.mesh || c.drawn === 0) continue;
      // (None of its trees could be large enough: its tallest at its nearest point.)
      if (c.maxH * focal < least * c.dNow) continue;
      const cells = c.cells;
      for (let u = 0; u < cells.length && this.cellsSeen < cellsMost; u++) {
        const cell = cells[u];
        this.cellsSeen++;
        const dx = Math.max(cell.x0 - ex, 0, ex - cell.x0 - CELL_M);
        const dz = Math.max(cell.z0 - ez, 0, ez - cell.z0 - CELL_M);
        const dy = Math.max(cell.minY - ey, 0, ey - cell.maxY);
        const scale = focal / Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (cell.maxH * scale < least) continue;
        if (cell.bareTop * scale >= bareFloor) runs = this.addRun(runs, q, u, 0, cell.bare, cell.bareTop * scale, scale, bareFloor);
        if (cell.restTop * scale >= spruceFloor) {
          runs = this.addRun(runs, q, u, cell.bare, cell.byHeight.length, cell.restTop * scale, scale, spruceFloor);
        }
      }
    }
    // The runs by their tallest tree's largest size, smallest first (a heap sort of places and keys: runHeap, runKey).
    const order = this.runHeap;
    const key = this.runKey;
    for (let r = 0; r < runs; r++) order[r] = r;
    for (let r = (runs >> 1) - 1; r >= 0; r--) this.siftRuns(r, runs);
    for (let end = runs - 1; end > 0; end--) {
      const r = order[0];
      const kr = key[0];
      order[0] = order[end];
      key[0] = key[end];
      order[end] = r;
      key[end] = kr;
      this.siftRuns(0, end);
    }

    // Largest first, each run down to its floor, each tree measured and kept, until nothing left could be kept or a
    // bound is reached.
    if (bounded && this.keptHeap.length < room) this.keptHeap = new Int32Array(room);
    const keptHeap = this.keptHeap;
    let kept = 0;
    let n = from;
    for (let q = runs - 1; q >= 0 && this.scanned < scanMost; q--) {
      const r = order[q];
      // (Full: a tree no larger than the smallest kept is not kept, and none left can be larger than this run's tallest.)
      if (kept >= room) {
        this.compared++;
        if (room === 0 || key[q] <= this.candPx[keptHeap[0]]) break;
      }
      const c = this.order[this.runChunk[r]];
      const cell = c.cells[this.runCell[r]];
      const t = cell.trees;
      const scale = this.runScale[r];
      const runFloor = this.runFloor[r];
      for (let k = this.runAt[r]; k < this.runEnd[r] && this.scanned < scanMost; k++) {
        const o = k * CELL_TREE_STRIDE;
        const most = t[o + 3] * scale;
        // (Its trees from here are no larger than its floor even at the cell's nearest; or than the smallest kept.)
        if (most < runFloor) break;
        if (kept >= room) {
          this.compared++;
          if (most <= this.candPx[keptHeap[0]]) break;
        }
        this.scanned++;
        const i = cell.byHeight[k];
        // (Thinned out; no larger than its run's floor where it stands; then by its record: already a candidate, or no
        // larger than its own variant's floor.)
        if (i >= c.drawn) continue;
        const x = t[o] - ex;
        const y = t[o + 1] - ey;
        const z = t[o + 2] - ez;
        const d = Math.sqrt(x * x + y * y + z * z);
        const px = (t[o + 3] * focal) / d;
        if (px < runFloor || c.ru[i * REC_WORDS + REC_STAMP] === stamp || px < floors[c.r8[i * REC_BYTES + REC_VARIANT]]) continue;
        const xt = t[o] - then[0];
        const yt = t[o + 1] - then[1];
        const zt = t[o + 2] - then[2];
        const dThen = Math.sqrt(xt * xt + yt * yt + zt * zt);
        const shows = treeOpacity(i / c.count, Math.min(d <= full ? 1 : chunkShare(d, reach), c.shownNow),
          Math.min(chunkShare(dThen, then[3]), c.shownThen)) * c.arrived;
        if (shows <= 0) continue;
        if (kept < room) {
          n = this.candidate(n, c, i, px, shows, stamp);
          if (bounded) { keptHeap[kept] = n - 1; this.siftKeptUp(kept); }
          kept++;
        } else {
          this.compared++;
          if (px > this.candPx[keptHeap[0]]) {
            this.setCandidate(keptHeap[0], c, i, px, shows, stamp);
            this.siftKeptDown(0, kept);
          }
        }
      }
    }
    return n;
  }

  /**
   * Adds a run of cell u's trees of chunk q (in this.order), from `at` to `end`, tallest first, the largest its tallest
   * could stand on screen `key`; returns the runs.
   */
  private addRun(runs: number, q: number, u: number, at: number, end: number, key: number, scale: number, floor: number): number {
    if (runs === this.runAt.length) {
      this.runChunk = grown(this.runChunk, runs + 1);
      this.runCell = grown(this.runCell, runs + 1);
      this.runAt = grown(this.runAt, runs + 1);
      this.runEnd = grown(this.runEnd, runs + 1);
      this.runHeap = grown(this.runHeap, runs + 1);
      this.runScale = grown(this.runScale, runs + 1);
      this.runFloor = grown(this.runFloor, runs + 1);
      this.runKey = grown(this.runKey, runs + 1);
    }
    this.runChunk[runs] = q;
    this.runCell[runs] = u;
    this.runAt[runs] = at;
    this.runEnd[runs] = end;
    this.runScale[runs] = scale;
    this.runFloor[runs] = floor;
    this.runKey[runs] = key;
    return runs + 1;
  }

  /** The runs' heap (the largest tallest-tree size first; runKey holds each place's key): sifts the run at i down. */
  private siftRuns(i: number, size: number): void {
    const h = this.runHeap;
    const key = this.runKey;
    const r = h[i];
    const kr = key[i];
    for (;;) {
      let child = 2 * i + 1;
      if (child >= size) break;
      if (child + 1 < size) {
        this.compared++;
        if (key[child + 1] > key[child]) child++;
      }
      this.compared++;
      if (key[child] <= kr) break;
      h[i] = h[child];
      key[i] = key[child];
      i = child;
    }
    h[i] = r;
    key[i] = kr;
  }

  /** The kept candidates' heap (the smallest on screen first): sifts the one at i up, or down. */
  private siftKeptUp(i: number): void {
    const h = this.keptHeap;
    const px = this.candPx;
    const s = h[i];
    while (i > 0) {
      const p = (i - 1) >> 1;
      this.compared++;
      if (px[h[p]] <= px[s]) break;
      h[i] = h[p];
      i = p;
    }
    h[i] = s;
  }

  private siftKeptDown(i: number, size: number): void {
    const h = this.keptHeap;
    const px = this.candPx;
    const s = h[i];
    for (;;) {
      let child = 2 * i + 1;
      if (child >= size) break;
      if (child + 1 < size) {
        this.compared++;
        if (px[h[child + 1]] < px[h[child]]) child++;
      }
      this.compared++;
      if (px[h[child]] >= px[s]) break;
      h[i] = h[child];
      i = child;
    }
    h[i] = s;
  }

  /**
   * Puts tree i of chunk c, of variant v, in set s with its window at level l under fade f (if it has one there): in the
   * slot it holds, or the next; what changed marked to be sent.
   */
  private put(s: SetSlots | undefined, l: number, c: Chunk, i: number, v: number, f: TreeLevelFade, stamp: number): void {
    if (!s) return;
    const w = fadeWindow(f, l, this.win);
    if (!(w[0] < w[1])) return;
    const key = c.id * 65536 + i;
    let slot = s.at.get(key);
    if (slot === undefined) {
      if (s.count >= s.slots) return;
      slot = s.count++;
      s.at.set(key, slot);
      s.key[slot] = key;
      this.treeMatrix(c, i, s.matrix, slot * 16);
      this.treeColour(c, i, s.colour, slot * 3);
      s.win[slot * 3] = -1;
      s.dirty[slot] = 1;
    }
    s.stamp[slot] = stamp;
    const strip = this.assets!.stripOf(v);
    const o = slot * 3;
    if (s.win[o] !== strip || s.win[o + 1] !== w[0] || s.win[o + 2] !== w[1]) {
      s.win[o] = strip;
      s.win[o + 1] = w[0];
      s.win[o + 2] = w[1];
      s.dirty[slot] = 1;
    }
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

  /** For tests: the trees the live loop plans in a frame at most (PLAN_MOST; Infinity: all). */
  setPlanMost(n: number): void {
    this.planMost = n;
  }
  private planMost = PLAN_MOST;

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
   * Of the trees in view within NEAR_FULL_M of the eye (arriving chunks' too): the share drawn, as the shaders
   * draw them (each tree's opacity: its rank against the share at it, now and then, each within its chunk's limit of the
   * time, times its chunk's arrival, within the prefix its chunk draws); of those in view in the last frame too, the
   * share of the opacity this frame took away against the last frame's state, and how many stepped by more than a half.
   */
  private nearShare(): { share: number; loss: number; popped: number } {
    const t = this.lag.then;
    const thenReach = t[3] > 0 ? t[3] : this.reach;
    const w = this.was;
    const opacity = (i: number, count: number, d: number, dThen: number, reach: number, thenR: number, drawn: number,
      limitNow: number, limitThen: number, arrived: number) => i >= drawn ? 0
      : treeOpacity(i / count, Math.min(chunkShare(d, reach), limitNow), Math.min(chunkShare(dThen, thenR), limitThen)) * arrived;
    let sum = 0;
    let all = 0;
    let lost = 0;
    let both = 0;
    let popped = 0;
    for (const c of this.loaded) {
      if (!c.inView || c.dNow > NEAR_FULL_M) continue;
      const tr = c.trees;
      const p = w && c.was?.inView ? c.was : null;
      for (let i = 0; i < c.count; i++) {
        const o = i * TREE_STRIDE;
        const d = Math.hypot(tr[o] - _eye.x, tr[o + 1] - _eye.y, tr[o + 2] - _eye.z);
        if (d > NEAR_FULL_M || !_frustum.containsPoint(_point.set(tr[o], tr[o + 1], tr[o + 2]))) continue;
        all++;
        const dThen = Math.hypot(tr[o] - t[0], tr[o + 1] - t[1], tr[o + 2] - t[2]);
        const now = opacity(i, c.count, d, dThen, this.reach, thenReach, c.drawn, c.shownNow, c.shownThen, c.arrived);
        sum += now;
        if (!p || !w) continue;
        both++;
        const dw = Math.hypot(tr[o] - w[0], tr[o + 1] - w[1], tr[o + 2] - w[2]);
        const dwThen = Math.hypot(tr[o] - w[3], tr[o + 1] - w[4], tr[o + 2] - w[5]);
        const before = opacity(i, c.count, dw, dwThen, w[6], w[7] > 0 ? w[7] : w[6], p.drawn, p.shownNow, p.shownThen, p.arrived);
        lost += Math.max(0, before - now);
        if (Math.abs(before - now) > 0.5) popped++;
      }
    }
    return { share: all > 0 ? sum / all : 1, loss: both > 0 ? lost / both : 0, popped };
  }

  /**
   * For tests: the last frame's figures; the reach, the reach fitReach aims for and the one the screen asks for; chunks
   * part way through arriving; chunks loaded, the trees they hold and their bound (RESIDENT_TREES); planned trees part
   * way through a change of level; whether the trees'
   * thinning is still fading (the eye or reach of FADE_S ago differs from now); bytes of the chunks' card buffers and
   * their bound, and how many buffers there are and were made again larger; the trees cut at once, the cards written and
   * the trees planned in the last frame, the bytes it sent to the graphics chip and how long its update took (ms); the
   * planning's work in it (trees looked at, of them by the scan, cells, comparisons: see scan); and
   * the share drawn within NEAR_FULL_M, what of it the frame took away, and how many trees there stepped by more than a
   * half (nearShare).
   */
  stats(): ForestFrame & { reach: number; reachTarget: number; reachWant: number; arriving: number; chunks: number; held: number;
    heldBound: number; partial: number;
    planned: number; lagging: boolean; cardBytes: number; cardBound: number; cardBuffers: number; cardGrowths: number; cut: number;
    wrote: number; plannedNow: number; uploaded: number; updateMs: number; visited: number; scanned: number; cellsSeen: number;
    compared: number; nearShare: number; nearLoss: number; nearPopped: number } {
    let arriving = 0;
    let cardBuffers = 0;
    for (const c of this.loaded) {
      if (c.arrived > 0 && c.arrived < 1) arriving++;
      if (c.cards) cardBuffers++;
    }
    const t = this.lag.then;
    const lagging = t[0] !== _eye.x || t[1] !== _eye.y || t[2] !== _eye.z || t[3] !== this.reach;
    const near = this.nearShare();
    return { ...this.lastFrame, reach: this.reach, reachTarget: this.reachTarget, reachWant: this.reachWant, arriving,
      chunks: this.loaded.length, held: this.loaded.reduce((n, c) => n + c.count, 0), heldBound: RESIDENT_TREES, partial: this.partialLevels, planned: this.planned, lagging, cardBytes: this.cardBytes,
      cardBound: QUALITY[this.quality].treeCardBytes, cardBuffers, cardGrowths: this.cardGrowths, cut: this.cut, wrote: this.wrote,
      plannedNow: this.plannedNow, uploaded: this.uploaded, updateMs: this.updateMs, visited: this.visited, scanned: this.scanned,
      cellsSeen: this.cellsSeen, compared: this.compared, nearShare: near.share, nearLoss: near.loss,
      nearPopped: near.popped };
  }

  /** The last frame's work, for the diagnostics overlay: its update's time (ms), cards written, bytes sent, tree calls. */
  work(): { updateMs: number; wrote: number; uploaded: number; calls: number } {
    return { updateMs: this.updateMs, wrote: this.wrote, uploaded: this.uploaded, calls: this.lastFrame.calls };
  }
}
