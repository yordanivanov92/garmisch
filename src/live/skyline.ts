/**
 * The terrain's skyline as the eye sees it, by azimuth across the view (src/live/precipLayer.ts: a flake above it stands
 * against the sky): for each bin the highest elevation angle of the map's heights along that direction, out to the map's
 * edge. Reading it takes thousands of heights, so it is made again only when the eye has moved far enough for the ridges
 * to stand elsewhere (by `soft` rad, seen from the eye), or the view has turned out of the bins.
 */
import type { Heightfield } from '../geo/heightfield';

/** The parts of a height field the skyline reads. */
export type Heights = Pick<Heightfield, 'heightAt'> & { proj: { sizeX: number; sizeZ: number }; meta: { maxElev: number } };

/** Along a direction: the first distance (m) looked at, and each next one's ratio to it (as fine as the bins, about). */
const FROM_M = 20, STEP = 1.06;
/** A skyline's usual slope sideways (rise over run, as seen). */
const RIDGE = 0.3;

export class Skyline {
  /** The skyline's elevation (rad) by bin; the first bin's azimuth (rad, clockwise from north), bins per radian. */
  readonly bins: Float32Array;
  first = 0;
  perRad = 1;
  private x = NaN;
  private y = NaN;
  private z = NaN;
  /** How far the skyline moves (rad, on average over the bins) per metre the eye moves across and up. */
  private perAcross = Infinity;
  private perUp = Infinity;

  /** Bins `wider` times the view across (plus a little), made again once a ridge may stand `soft` rad elsewhere. */
  constructor(bins: number, private readonly wider: number, private readonly soft: number) {
    this.bins = new Float32Array(bins).fill(-1);
  }

  /** The skyline for an eye looking along azimuth `look` with half the view `half` (rad) to either side. True when made again. */
  update(hf: Heights, eye: { x: number; y: number; z: number }, look: number, half: number): boolean {
    const n = this.bins.length, last = this.first + (n - 1) / this.perRad;
    // azimuths about the bins' middle, so a turn through south does not read as a whole one
    const mid = 0.5 * (this.first + last), off = Math.abs(Math.atan2(Math.sin(look - mid), Math.cos(look - mid)));
    const moved = this.perAcross * Math.hypot(eye.x - this.x, eye.z - this.z) + this.perUp * Math.abs(eye.y - this.y);
    const covers = off + half <= 0.5 * (last - this.first) && half >= 0.5 * (last - this.first) / (2 * this.wider);
    if (covers && moved <= this.soft) return false;
    this.x = eye.x; this.y = eye.y; this.z = eye.z;
    const reach = half * this.wider + 0.05, step = (2 * reach) / (n - 1);
    this.first = look - reach;
    this.perRad = 1 / step;
    let across = 0, up = 0;
    const halfX = hf.proj.sizeX / 2, halfZ = hf.proj.sizeZ / 2, top = hf.meta.maxElev - eye.y;
    for (let i = 0; i < n; i++) {
      const az = this.first + i * step, dx = Math.sin(az), dz = -Math.cos(az);
      // where the direction enters and leaves the map
      let from = 0, to = Infinity;
      if (dx !== 0) { const a = (-halfX - eye.x) / dx, b = (halfX - eye.x) / dx; from = Math.max(from, Math.min(a, b)); to = Math.min(to, Math.max(a, b)); }
      if (dz !== 0) { const a = (-halfZ - eye.z) / dz, b = (halfZ - eye.z) / dz; from = Math.max(from, Math.min(a, b)); to = Math.min(to, Math.max(a, b)); }
      let best = -Infinity, at = Infinity;
      for (let d = Math.max(from, FROM_M); d < to; d *= STEP) {
        // nothing farther can stand higher than the map's highest point would
        if (top > 0 && top <= best * d) break;
        const t = (hf.heightAt(eye.x + dx * d, eye.z + dz * d) - eye.y) / d;
        if (t > best) { best = t; at = d; }
      }
      this.bins[i] = Math.atan(best);
      // moving by m across, a ridge at distance d rises by its own slope m / d, and the skyline's own shape (RIDGE) moves by
      if (at < Infinity) { across += (Math.abs(best) + RIDGE) / at; up += 1 / at; }
    }
    this.perAcross = across / n;
    this.perUp = up / n;
    return true;
  }
}
