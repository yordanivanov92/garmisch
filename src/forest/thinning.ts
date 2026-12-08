/**
 * How many of the baked trees are drawn, by distance from the eye. Pure: no rendering imports.
 *
 * Every chunk's trees are stored so that any prefix is an even thinning of the chunk (formats.ts), so a tree's rank (its
 * index in its chunk over the chunk's count, in [0, 1)) is its own threshold: at share s of the reach's fade (chunkShare,
 * worked out per tree from its own distance, the same in the shaders: forestView.ts forestHook, terrainMaterial.ts's
 * tint) the trees ranked below s are drawn, whole, and the rest not at all. The forest thins out over a ring, tree by
 * tree, never by chunk, and a camera at rest shows no tree part way.
 *
 * When a tree crosses its threshold it fades, over FADE_S of the app's time: the forest keeps the eye and the reach of
 * FADE_S ago (FadeLag) besides the current ones, and a tree's opacity is the share of the way between the two over
 * which it is in (treeOpacity: with the eye moving steadily, how long ago it crossed, over FADE_S). Once the camera has
 * rested FADE_S the two are the same and every tree is wholly in or out. The terrain's tint stands in for the trees not
 * drawn by their mean (meanOpacity), so the two add up to the same forest at every moment.
 */
import { CHUNK_SIZE, type TreeIndex } from '../data/formats';

/** Within this share of the reach every tree is drawn; beyond it the share falls smoothly to 0 at the reach. */
export const FULL_SHARE_DISTANCE = 0.6;
/** Seconds over which a tree crossing its threshold fades in or out. */
export const FADE_S = 0.4;

/** 1 within 0.6 · reach, smoothstep to 0 at the reach. */
export function chunkShare(distance: number, reach: number): number {
  const t = Math.min(Math.max((distance - FULL_SHARE_DISTANCE * reach) / ((1 - FULL_SHARE_DISTANCE) * reach), 0), 1);
  return 1 - t * t * (3 - 2 * t);
}

/**
 * The opacity of the tree of this rank (in [0, 1)) with the share at it now and FADE_S ago: 1 if it is in by both, 0
 * if by neither, and between them the share of the way from then to now over which it is in.
 */
export function treeOpacity(rank: number, shareNow: number, shareThen = shareNow): number {
  const a = shareNow - rank;
  const b = shareThen - rank;
  const sum = Math.abs(a) + Math.abs(b);
  return sum > 0 ? (Math.max(a, 0) + Math.max(b, 0)) / sum : 0;
}

/** The mean of treeOpacity over the ranks of a chunk: what share of the forest the drawn trees stand for (the tint's). */
export function meanOpacity(shareNow: number, shareThen = shareNow): number {
  const c = (s: number) => Math.min(Math.max(s, 0), 1);
  return (c(shareNow) + c(shareThen)) / 2;
}

/** How many of a chunk's trees (its prefix) can be drawn at share. */
export function takeOf(count: number, share: number): number {
  return Math.min(count, Math.ceil(count * Math.min(1, Math.max(share, 0))));
}

/**
 * The state (eye x, y, z, the reach) the fades start from, `then`: it follows the current one, `now`, along a straight
 * line, so as to reach it FADE_S after now last changed (on the app's clock, the frames' dt). A jump of the camera (the
 * first frame after a rest steps dt 0) is so faded over FADE_S, evenly; a camera moving steadily is followed about
 * FADE_S behind; once now has stood still FADE_S, then is now, exactly. Still mode (dt Infinity) has no past.
 */
export class FadeLag {
  /** The state the fades start from. */
  readonly then = [0, 0, 0, 0];
  private readonly last = [NaN, NaN, NaN, NaN];
  /** Seconds left until then reaches now. */
  private left = 0;

  /** Steps then dt seconds towards this frame's state; returns whether it still differs from it. */
  step(dt: number, now: readonly number[]): boolean {
    let moved = false;
    for (let k = 0; k < 4; k++) if (now[k] !== this.last[k]) moved = true;
    if (!Number.isFinite(dt) || Number.isNaN(this.last[0])) {
      for (let k = 0; k < 4; k++) { this.then[k] = now[k]; this.last[k] = now[k]; }
      this.left = 0;
      return false;
    }
    if (moved) {
      this.left = FADE_S;
      for (let k = 0; k < 4; k++) this.last[k] = now[k];
    }
    // (Within a microsecond of the end counts as there: the frames' dt need not add up to FADE_S exactly.)
    const u = this.left > Math.max(dt, 0) + 1e-6 ? Math.max(dt, 0) / this.left : 1;
    this.left = Math.max(0, this.left - Math.max(dt, 0));
    let differs = false;
    for (let k = 0; k < 4; k++) {
      this.then[k] = u >= 1 ? now[k] : this.then[k] + (now[k] - this.then[k]) * u;
      if (this.then[k] !== now[k]) differs = true;
    }
    return differs;
  }
}

/**
 * The chunks within `reach` of the eye that `wanted` accepts, nearest first (by the distance from the eye to the
 * chunk's nearest point), as many as hold at most `most` trees together. map: the map's half extents (chunk (tx, tz)
 * has its north-west corner at x = −halfX + tx · CHUNK_SIZE, likewise z).
 */
export function chooseChunks(index: TreeIndex, eye: { x: number; z: number }, reach: number, most: number,
  map: { halfX: number; halfZ: number }, wanted: (tx: number, tz: number, d: number) => boolean = () => true,
): { key: string; tx: number; tz: number; d: number; count: number }[] {
  const near: { key: string; tx: number; tz: number; d: number; count: number }[] = [];
  for (const [tx, tz, count] of index.chunks) {
    const x0 = -map.halfX + tx * CHUNK_SIZE;
    const z0 = -map.halfZ + tz * CHUNK_SIZE;
    const d = Math.hypot(Math.max(x0 - eye.x, 0, eye.x - x0 - CHUNK_SIZE), Math.max(z0 - eye.z, 0, eye.z - z0 - CHUNK_SIZE));
    if (d < reach && count > 0 && wanted(tx, tz, d)) near.push({ key: `${tx}_${tz}`, tx, tz, d, count });
  }
  near.sort((a, b) => a.d - b.d);
  let left = most;
  let n = 0;
  while (n < near.length && near[n].count <= left) left -= near[n++].count;
  return near.slice(0, n);
}

/**
 * The box a chunk's shadows can fall in: its box (min, max) swept along the light's travel (dir, a unit vector) down
 * to floorY, the lowest ground. A light lower than minSine (sine of its elevation) is taken as that low, as the shadow
 * box takes it (skyRig.ts). Only what lies in this box can be shaded by the chunk's trees.
 */
export function shadowSweep(min: readonly [number, number, number], max: readonly [number, number, number],
  dir: readonly [number, number, number], floorY: number, minSine = 0.05): { min: [number, number, number]; max: [number, number, number] } {
  const t = Math.max(max[1] - floorY, 0) / Math.max(-dir[1], minSine);
  const dx = dir[0] * t;
  const dz = dir[2] * t;
  return {
    min: [min[0] + Math.min(dx, 0), Math.min(min[1], floorY), min[2] + Math.min(dz, 0)],
    max: [max[0] + Math.max(dx, 0), max[1], max[2] + Math.max(dz, 0)],
  };
}
