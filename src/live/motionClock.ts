/**
 * The clock of the map's live motion (the lifts' carriers and the busyness figures): the wall time while the motion
 * runs, held where it stands while it is paused (the app idle: no touch for a while), and going on from there when it
 * runs again, so that nothing jumps. Each pause of up to `longPauseMs` adds to an offset behind the wall time; the sum
 * has no bound of its own: many short pauses can put the motion far behind the time shown. Only a longer pause (the
 * motion then takes up the wall time again: after so long a still picture a jump is not seen as one) and reset() (the
 * user moved the time, the page came back into view) drop it. A cap on the sum would be a jump after a short pause. So
 * the motion's time is good for the phase of what moves (where the carriers and figures are, how far the clouds have
 * drifted), not for what depends on the hour: that reads the wall time. Pure: the wall time is passed in.
 */
export class MotionClock {
  private offsetMs = 0;
  private pausedAt: number | null = null;

  constructor(private readonly longPauseMs = 5 * 60_000) {}

  /** The motion's time at wall time `nowMs` (ms): held while `running` is false, going on when it is true again. */
  at(nowMs: number, running: boolean): number {
    if (!running) {
      this.pausedAt ??= nowMs;
      return this.pausedAt - this.offsetMs;
    }
    if (this.pausedAt !== null) {
      // from where it stood, whatever the wall clock did meanwhile (set back included); after a long pause, the wall time
      const paused = nowMs - this.pausedAt;
      if (Math.abs(paused) > this.longPauseMs) this.offsetMs = 0;
      else this.offsetMs += paused;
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
