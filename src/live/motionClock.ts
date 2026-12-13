/**
 * The clock of the map's live motion (the lifts' carriers and the busyness figures): the wall time while the motion
 * runs, held where it stands while it is paused (the app idle: no touch for a while), and going on from there when it
 * runs again, so that nothing jumps. The pauses add up to an offset behind the wall time; reset() drops it (the user
 * moved the time). Pure: the wall time is passed in.
 */
export class MotionClock {
  private offsetMs = 0;
  private pausedAt: number | null = null;

  /** The motion's time at wall time `nowMs` (ms): held while `running` is false, going on when it is true again. */
  at(nowMs: number, running: boolean): number {
    if (!running) {
      this.pausedAt ??= nowMs;
      return this.pausedAt - this.offsetMs;
    }
    if (this.pausedAt !== null) {
      // from where it stood, whatever the wall clock did meanwhile (set back included)
      this.offsetMs += nowMs - this.pausedAt;
      this.pausedAt = null;
    }
    return nowMs - this.offsetMs;
  }

  /** Whether the motion is paused. */
  get paused(): boolean {
    return this.pausedAt !== null;
  }

  /** Drops the offset: the motion follows the wall time again (a jump the user asked for, e.g. by moving the time). */
  reset(): void {
    this.offsetMs = 0;
    this.pausedAt = null;
  }
}
