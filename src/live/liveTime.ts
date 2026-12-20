/**
 * The live layers' time (engine's clock) for a frame: the client's own while it is fixed (a picked time, still mode);
 * while it follows the clock, the snapshot's time carried on by performance.now(), smoothed, so a new snapshot (once a
 * second) does not step it. One per layer that draws from the sampler (the sky, the rain and snow).
 */
export class LiveTime {
  /** Engine time minus performance.now(), as last seen (ms), and the snapshot it was taken from. */
  private offset: number | null = null;
  private seenSnap: unknown = null;

  /**
   * The time to sample at: `fixedTime` true takes the client's (`clientTime()`); else the snapshot's carried on by
   * performance.now() (`learn` false leaves the smoothing as it is: a look ahead between frames).
   */
  at(snap: { nowMs: number }, fixedTime: boolean, clientTime: () => number, learn = true): number {
    if (fixedTime) return clientTime();
    const now = performance.now();
    if (learn && snap !== this.seenSnap) {
      this.seenSnap = snap;
      const seen = snap.nowMs - now;
      this.offset = this.offset === null || Math.abs(seen - this.offset) > 2000 ? seen : this.offset + 0.1 * (seen - this.offset);
    }
    return now + (this.offset ?? snap.nowMs - now);
  }
}
