/**
 * What keeps the forest steady while the camera moves (forestView.ts, what gives way, 6). The room the trees may take
 * jumps as large chunks come into the view or the shadow pass and leave it; followed at once, both ways, the far forest
 * would fade out and in again within a pan. Pure: no rendering imports.
 */
import type { PerspectiveCamera } from 'three';
import { FADE_S } from './thinning';

/** The reach has come in once it has by this share. */
export const REACH_TURN = 0.05;
/** Seconds the reach must have been affordable, without a break, before it goes out again in the same motion. */
export const REACH_HOLD_S = 0.75;
/**
 * Seconds a chunk left to the tint must have fitted, without a break, before it is taken up again in the same motion:
 * the first time, and any time after that.
 */
export const RETURN_S = [0.25, 0.75] as const;
/** The same, by how often it has been taken up again already. */
export const returnAfter = (returns: number): number => RETURN_S[Math.min(returns, 1)];
/** A chunk left to the tint is taken up again at once when it is this near (a share of its distance then). */
export const RETAKE_NEARER = 0.75;
/** The camera moves along its view (a zoom in) if this much of its way is (the cosine between the two). */
export const ALONG_VIEW = 0.95;
/** The share of the cap and the room a chunk taken up leaves for motion, so as to stay (TREE_SPARE to be taken up). */
export const KEEP_SPARE = 0.05;
/** Draw calls a chunk taken up may use of those the goal leaves for chunks fading out, so as to stay. */
export const KEEP_CALLS = 2;

const SLOT_S = 0.125;
const SLOTS = REACH_HOLD_S / SLOT_S + 1;

/**
 * The reach to aim for, given what is affordable now. It comes in at once. It goes out at once too while the camera
 * rests or moves along its view (what it nears grows, and the rest leaves the view), and in any motion until it has
 * first come in: nothing comes back by that. After that only to the least of what was affordable over the last
 * REACH_HOLD_S (in slots of SLOT_S, no allocation), so that a room that opens for a moment does not fade the far forest
 * in and out again.
 */
export class ReachHold {
  private readonly least = new Float64Array(SLOTS).fill(Infinity);
  private slot = 0;
  private inSlot = 0;
  /** Whether the reach has come in in this motion, and the farthest it was before. */
  private cameIn = false;
  private farthest = 0;

  step(dt: number, affordable: number, resting: boolean, along = false): number {
    if (resting) {
      this.least.fill(affordable);
      this.inSlot = 0;
      this.cameIn = false;
      this.farthest = affordable;
      return affordable;
    }
    this.inSlot += dt;
    for (let k = Math.min(Math.floor(this.inSlot / SLOT_S), SLOTS); k > 0; k--) {
      this.slot = (this.slot + 1) % SLOTS;
      this.least[this.slot] = Infinity;
    }
    this.inSlot %= SLOT_S;
    this.least[this.slot] = Math.min(this.least[this.slot], affordable);
    let out = affordable;
    if (!along && this.cameIn) for (let k = 0; k < SLOTS; k++) out = Math.min(out, this.least[k]);
    this.farthest = Math.max(this.farthest, out);
    if (out < this.farthest * (1 - REACH_TURN)) this.cameIn = true;
    return out;
  }
}

/** Tells whether the camera has rested: its place, its direction and its focal length unchanged for FADE_S; and how it moves. */
export class StillClock {
  private readonly last = new Float64Array(8).fill(NaN);
  private still = 0;
  /** Whether it moved along its view in the last step (ALONG_VIEW). */
  along = false;

  step(dt: number, camera: PerspectiveCamera, focal: number): boolean {
    const e = camera.matrixWorld.elements;
    const l = this.last;
    let same = l[7] === focal;
    const dx = e[12] - l[0];
    const dy = e[13] - l[1];
    const dz = e[14] - l[2];
    // (The camera looks along its -z axis.)
    this.along = -(dx * e[8] + dy * e[9] + dz * e[10]) > ALONG_VIEW * Math.sqrt(dx * dx + dy * dy + dz * dz);
    for (let k = 0; k < 7; k++) {
      // The place, where it looks (its z axis), and its roll (the height of its x axis).
      const x = k < 3 ? e[12 + k] : k < 6 ? e[5 + k] : e[1];
      if (l[k] !== x) { same = false; l[k] = x; }
    }
    l[7] = focal;
    this.still = same ? this.still + dt : 0;
    // (Within a microsecond of it, as FadeLag: the frames' dt need not add up to FADE_S exactly.)
    return !Number.isFinite(dt) || this.still >= FADE_S - 1e-6;
  }
}
