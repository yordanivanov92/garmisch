/**
 * What keeps the forest steady while the camera moves (forestView.ts, what gives way, 6). The room the trees may take
 * jumps as large chunks come into the view or the shadow pass and leave it; followed at once, both ways, the far forest
 * would fade out and in again within a pan. Pure: no rendering imports.
 */
import type { PerspectiveCamera } from 'three';
import { FADE_S } from './thinning';

/** Seconds a longer reach must have been affordable, without a break, before the reach goes out while the camera moves. */
export const REACH_HOLD_S = 1;
/** And it goes out at this share of the rate it comes in at while the camera moves. */
export const REACH_OUT_SHARE = 0.25;
/** The share of the cap and the room a chunk taken up leaves for motion, so as to stay (TREE_SPARE to be taken up). */
export const KEEP_SPARE = 0.05;
/** A chunk left to the tint for want of room is taken up again in the same motion only once this near (a share of its distance then). */
export const RETAKE_NEARER = 0.75;
/** Draw calls a chunk taken up may use of those the goal leaves for chunks fading out, so as to stay. */
export const KEEP_CALLS = 2;

const SLOTS = 8;
const SLOT_S = REACH_HOLD_S / SLOTS;

/**
 * The reach to aim for: the least of what was affordable over the last REACH_HOLD_S (in slots of SLOT_S, no
 * allocation), so it comes in at once and goes out late. At rest, what is affordable now, whatever came before.
 */
export class ReachHold {
  private readonly least = new Float64Array(SLOTS + 1).fill(Infinity);
  private slot = 0;
  private inSlot = 0;

  step(dt: number, affordable: number, resting: boolean): number {
    if (resting) {
      this.least.fill(affordable);
      this.inSlot = 0;
      return affordable;
    }
    this.inSlot += dt;
    while (this.inSlot >= SLOT_S) {
      this.inSlot = Math.max(0, Math.min(this.inSlot - SLOT_S, REACH_HOLD_S));
      this.slot = (this.slot + 1) % this.least.length;
      this.least[this.slot] = Infinity;
    }
    this.least[this.slot] = Math.min(this.least[this.slot], affordable);
    let out = affordable;
    for (let k = 0; k < this.least.length; k++) out = Math.min(out, this.least[k]);
    return out;
  }
}

/** Tells whether the camera has rested: its place, its direction and its focal length unchanged for FADE_S. */
export class StillClock {
  private readonly last = new Float64Array(8).fill(NaN);
  private still = 0;

  step(dt: number, camera: PerspectiveCamera, focal: number): boolean {
    const e = camera.matrixWorld.elements;
    const l = this.last;
    let same = l[7] === focal;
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
