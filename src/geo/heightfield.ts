import type { MapMeta } from '../data/formats';
import { Projection } from './projection';

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Elevation raster over the map block. Samples are stored row-major from the north-west
 * corner in decimetres; sample (i, j) sits at the centre of its pixel in world space.
 */
export class Heightfield {
  readonly meta: MapMeta;
  readonly proj: Projection;
  private readonly data: Uint16Array;

  constructor(meta: MapMeta, data: Uint16Array) {
    if (data.length !== meta.W * meta.H) {
      throw new Error(`Heightfield data has ${data.length} samples, expected ${meta.W * meta.H}`);
    }
    this.meta = meta;
    this.data = data;
    this.proj = new Projection(meta);
  }

  /** Height in metres of sample column i, row j; indices are clamped to the raster. */
  cell(i: number, j: number): number {
    const { W, H } = this.meta;
    const ci = clamp(Math.round(i), 0, W - 1);
    const cj = clamp(Math.round(j), 0, H - 1);
    return this.data[cj * W + ci] / 10;
  }

  /** Bilinearly interpolated height in metres at world (x, z); clamped to the edge samples outside. */
  heightAt(x: number, z: number): number {
    const { W, H, mPerPx } = this.meta;
    const fx = clamp((x + this.proj.sizeX / 2) / mPerPx - 0.5, 0, W - 1);
    const fz = clamp((z + this.proj.sizeZ / 2) / mPerPx - 0.5, 0, H - 1);
    const i0 = Math.floor(fx);
    const j0 = Math.floor(fz);
    const tx = fx - i0;
    const tz = fz - j0;
    const h00 = this.cell(i0, j0);
    const h10 = this.cell(i0 + 1, j0);
    const h01 = this.cell(i0, j0 + 1);
    const h11 = this.cell(i0 + 1, j0 + 1);
    const top = h00 + (h10 - h00) * tx;
    const bottom = h01 + (h11 - h01) * tx;
    return top + (bottom - top) * tz;
  }

  /** Terrain slope in degrees at world (x, z), from central differences one pixel either side. */
  slopeDegAt(x: number, z: number): number {
    const d = this.meta.mPerPx;
    const dhdx = (this.heightAt(x + d, z) - this.heightAt(x - d, z)) / (2 * d);
    const dhdz = (this.heightAt(x, z + d) - this.heightAt(x, z - d)) / (2 * d);
    return Math.atan(Math.hypot(dhdx, dhdz)) * (180 / Math.PI);
  }

  /** True when world (x, z) lies inside the map block. */
  contains(x: number, z: number): boolean {
    const hx = this.proj.sizeX / 2;
    const hz = this.proj.sizeZ / 2;
    return x >= -hx && x <= hx && z >= -hz && z <= hz;
  }
}
