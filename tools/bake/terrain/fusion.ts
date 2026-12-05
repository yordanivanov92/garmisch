/**
 * Elevation fusion on world-metre vertex grids: resampling the Bavarian models (DGM1 1 m, DGM5 5 m) and Copernicus
 * GLO-30, blending Copernicus in where Bavaria has no data without a step or a kink, and flattening lakes.
 * Everything works on typed arrays without allocating per sample; resampling, distance and fusion are linear in the
 * number of samples.
 */
import { utmToWorld } from '../lib/world';
import type { UtmRaster } from './decode';

/** Vertex grid in world metres: sample (c, r) at (x0 + c*step, z0 + r*step), r running south; NaN = no data. */
export interface Grid { x0: number; z0: number; step: number; w: number; h: number; data: Float32Array }

/** The raster's pixel centres become the grid's samples. The grid shares the raster's data. */
export function fromUtmRaster(r: UtmRaster): Grid {
  const { x, z } = utmToWorld(r.E0, r.N0);
  return { x0: x, z0: z, step: r.step, w: r.w, h: r.h, data: r.data };
}

// ---------------------------------------------------------------------------------------------------------------
// Resampling

/** 1-D tent taps from targets p0 + i*step onto sources s0 + k*sStep, k ∈ [0, n): per target the first source,
 *  the tap count and weights (all taps inside the source), and the full kernel's weight (as if every source existed). */
interface Taps { first: Int32Array; count: Int32Array; weight: Float64Array; full: Float64Array; stride: number }

function tentTaps(p0: number, step: number, m: number, s0: number, sStep: number, n: number, radius: number): Taps {
  const stride = Math.floor((2 * radius) / sStep) + 2;
  const first = new Int32Array(m);
  const count = new Int32Array(m);
  const weight = new Float64Array(m * stride);
  const full = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const p = p0 + i * step;
    const k0 = Math.ceil((p - radius - s0) / sStep);
    const k1 = Math.floor((p + radius - s0) / sStep);
    const lo = Math.max(k0, 0);
    const hi = Math.min(k1, n - 1);
    let sum = 0;
    for (let k = k0; k <= k1; k++) {
      const wt = Math.max(0, 1 - Math.abs(p - (s0 + k * sStep)) / radius);
      sum += wt;
      if (k >= lo && k <= hi) weight[i * stride + k - lo] = wt;
    }
    first[i] = lo;
    count[i] = Math.max(0, hi - lo + 1);
    full[i] = sum;
  }
  return { first, count, weight, full, stride };
}

/**
 * Resamples onto the grid (x0, z0, step, w, h) with a tent: value = Σ wv / Σ w over valid sources,
 * w = max(0, 1 − |dx|/R)·max(0, 1 − |dz|/R); NaN where Σ w is under half the full kernel's weight.
 * R = step when downsampling (the brief's kernel); when upsampling R = src.step, which makes it bilinear interpolation.
 * Source data must cover the target samples: a target sample on the edge of the source data (for example a target
 * midway between the last source sample and the missing one beyond it) can have exactly half its kernel, a
 * floating-point tie that may go either way. Give the sources a margin of at least R beyond the target grid, or extend
 * them, rather than relying on the half-kernel rule at their edge.
 * Separable: each needed source row is filtered along x once (kept in a small ring), then rows are combined along z.
 */
export function tentResample(src: Grid, x0: number, z0: number, step: number, w: number, h: number): Grid {
  const radius = Math.max(step, src.step);
  const tx = tentTaps(x0, step, w, src.x0, src.step, src.w, radius);
  const tz = tentTaps(z0, step, h, src.z0, src.step, src.h, radius);
  const slots = tz.stride;
  const ringSum = new Float64Array(slots * w);   // Σ w·v along x of a source row, per target column
  const ringWt = new Float64Array(slots * w);    // Σ w along x over valid sources
  const ringRow = new Int32Array(slots).fill(-1);
  const accSum = new Float64Array(w);
  const accWt = new Float64Array(w);
  const out = new Float32Array(w * h);
  const sd = src.data;
  for (let r = 0; r < h; r++) {
    accSum.fill(0);
    accWt.fill(0);
    for (let t = 0; t < tz.count[r]; t++) {
      const wz = tz.weight[r * tz.stride + t];
      if (wz === 0) continue;
      const j = tz.first[r] + t;
      const slot = j % slots;
      const base = slot * w;
      if (ringRow[slot] !== j) {
        const row = j * src.w;
        for (let c = 0; c < w; c++) {
          let s = 0;
          let sw = 0;
          const k0 = tx.first[c];
          const tb = c * tx.stride;
          for (let k = 0; k < tx.count[c]; k++) {
            const v = sd[row + k0 + k];
            if (v === v) {
              const wx = tx.weight[tb + k];
              s += wx * v;
              sw += wx;
            }
          }
          ringSum[base + c] = s;
          ringWt[base + c] = sw;
        }
        ringRow[slot] = j;
      }
      for (let c = 0; c < w; c++) {
        accSum[c] += wz * ringSum[base + c];
        accWt[c] += wz * ringWt[base + c];
      }
    }
    const fz = tz.full[r];
    for (let c = 0; c < w; c++) {
      const sw = accWt[c];
      out[r * w + c] = sw > 0 && sw >= 0.5 * tx.full[c] * fz ? accSum[c] / sw : NaN;
    }
  }
  return { x0, z0, step, w, h, data: out };
}

/** Catmull-Rom weight of tap k ∈ 0..3 (samples i−1 .. i+2) at fraction t ∈ [0, 1). */
function catmullRom(k: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  switch (k) {
    case 0: return 0.5 * (-t + 2 * t2 - t3);
    case 1: return 0.5 * (2 - 5 * t2 + 3 * t3);
    case 2: return 0.5 * (t + 4 * t2 - 3 * t3);
    default: return 0.5 * (t3 - t2);
  }
}

/** Catmull-Rom interpolation at (x, z); NaN if any of its 16 samples is NaN or outside the grid. */
export function bicubicAt(src: Grid, x: number, z: number): number {
  const u = (x - src.x0) / src.step;
  const v = (z - src.z0) / src.step;
  const i = Math.floor(u);
  const j = Math.floor(v);
  if (i < 1 || j < 1 || i + 2 >= src.w || j + 2 >= src.h) return NaN;
  const fu = u - i;
  const fv = v - j;
  let sum = 0;
  for (let b = 0; b < 4; b++) {
    const row = (j - 1 + b) * src.w + i - 1;
    let line = 0;
    for (let a = 0; a < 4; a++) line += catmullRom(a, fu) * src.data[row + a];
    sum += catmullRom(b, fv) * line;
  }
  return sum;   // a NaN sample makes the sum NaN, whatever its weight
}

// ---------------------------------------------------------------------------------------------------------------
// Distance to missing data

/** Larger than any squared distance on a grid that fits in memory; marks "no NaN sample in this row". */
const FAR = 2 ** 52;

/**
 * Metres from each sample to the nearest NaN sample (exact Euclidean, over samples; 0 on NaN samples);
 * Infinity everywhere if the grid has no NaN. Only NaN samples on the grid count: the grid's edge is not taken as
 * missing data, so where the data actually ends just beyond the edge the distance is overestimated. Callers must
 * choose the grid so that it contains the data's edge (or the data really continues past the grid's edge).
 * Felzenszwalb–Huttenlocher: squared distance along each row, then the lower envelope of parabolas down each column.
 */
export function distanceInside(g: Grid): Float32Array {
  const { w, h, data } = g;
  const rowD2 = new Float64Array(w * h);   // squared distance to the nearest NaN in the same row, or FAR
  let any = false;
  for (let r = 0; r < h; r++) {
    const base = r * w;
    let last = -1;
    for (let c = 0; c < w; c++) {
      if (data[base + c] !== data[base + c]) last = c;
      rowD2[base + c] = last < 0 ? FAR : (c - last) * (c - last);
    }
    last = -1;
    for (let c = w - 1; c >= 0; c--) {
      if (data[base + c] !== data[base + c]) {
        last = c;
        any = true;
      }
      if (last >= 0) rowD2[base + c] = Math.min(rowD2[base + c], (last - c) * (last - c));
    }
  }
  const out = new Float32Array(w * h);
  if (!any) return out.fill(Infinity);
  const f = new Float64Array(h);
  const v = new Int32Array(h);       // rows of the parabolas in the lower envelope
  const zb = new Float64Array(h + 1); // boundaries between them
  for (let c = 0; c < w; c++) {
    for (let r = 0; r < h; r++) f[r] = rowD2[r * w + c];
    let k = 0;
    v[0] = 0;
    zb[0] = -Infinity;
    zb[1] = Infinity;
    for (let q = 1; q < h; q++) {
      let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= zb[k]) {
        k--;
        s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++;
      v[k] = q;
      zb[k] = s;
      zb[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < h; q++) {
      while (zb[k + 1] < q) k++;
      const d2 = (q - v[k]) * (q - v[k]) + f[v[k]];
      out[q * w + c] = Math.sqrt(d2) * g.step;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Blending Copernicus into Bavaria

/** Width of the blend from Copernicus (at the edge of Bavarian data) to Bavaria. */
export const BLEND_M = 300;
const BIAS_BLOCK_M = 100;          // bias blocks
const BIAS_BAND_M = 1000;          // Bavarian samples this close to missing data measure the bias
const BIAS_SIGMA_M = 400;          // Gaussian over the block residuals
const BIAS_KERNEL_REACH_M = 3600;  // the Gaussian is cut off here (9 σ: below 1e-17 of its peak)
/** From this far outside Bavarian data, Copernicus is used as delivered (bias exactly 0). */
export const BIAS_REACH_M = 2000;
const BIAS_FADE_MARGIN_M = 400;    // bounds how far the B-spline read of the block distances strays from the true distance

/** Share of Bavaria at distance d (metres) from missing Bavarian data: smoothstep(0, BLEND_M, d). */
export function blendWeight(d: number): number {
  const t = Math.min(1, Math.max(0, d / BLEND_M));
  return t * t * (3 - 2 * t);
}

function assertSameGrid(a: Grid, b: Grid): void {
  if (a.x0 !== b.x0 || a.z0 !== b.z0 || a.step !== b.step || a.w !== b.w || a.h !== b.h || a.data.length !== b.data.length) {
    throw new Error(`grids differ: (${a.x0}, ${a.z0}, ${a.step}, ${a.w} x ${a.h}) vs (${b.x0}, ${b.z0}, ${b.step}, ${b.w} x ${b.h})`);
  }
}

/** Uniform cubic B-spline weights of nodes i−1 .. i+2 at fraction t ∈ [0, 1) (C2; approximates, does not interpolate). */
function bspline(t: number, out: Float64Array): void {
  const t2 = t * t;
  const t3 = t2 * t;
  const s = 1 - t;
  out[0] = (s * s * s) / 6;
  out[1] = (3 * t3 - 6 * t2 + 4) / 6;
  out[2] = (-3 * t3 + 3 * t2 + 3 * t + 1) / 6;
  out[3] = t3 / 6;
}

/** C2 smooth sample of the grid at (x, z): cubic B-spline over the 4 x 4 neighbourhood (it smooths, so it does not pass
 *  through the samples); NaN if any of its 16 samples is NaN or outside the grid, like bicubicAt. */
export function smoothAt(src: Grid, x: number, z: number): number {
  const u = (x - src.x0) / src.step;
  const v = (z - src.z0) / src.step;
  const i = Math.floor(u);
  const j = Math.floor(v);
  if (i < 1 || j < 1 || i + 2 >= src.w || j + 2 >= src.h) return NaN;
  const wu = new Float64Array(4);
  const wv = new Float64Array(4);
  bspline(u - i, wu);
  bspline(v - j, wv);
  let sum = 0;
  for (let b = 0; b < 4; b++) {
    const row = (j - 1 + b) * src.w + i - 1;
    let line = 0;
    for (let a = 0; a < 4; a++) line += wu[a] * src.data[row + a];
    sum += wv[b] * line;
  }
  return sum;   // a NaN sample makes the sum NaN, whatever its weight
}

/** Quintic smootherstep 6t⁵ − 15t⁴ + 10t³ of t clamped to [0, 1]: C2 at both ends, unlike the cubic smoothstep. */
function smootherstep(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return c * c * c * (c * (6 * c - 15) + 10);
}

/**
 * The offset to add to Copernicus so it meets Bavaria; C2 smooth, isotropic, and exactly 0 from BIAS_REACH_M away
 * from Bavarian data outward, so far from Bavaria the terrain is Copernicus as delivered.
 *
 * 1. Residual per 100 m block (world-aligned): the median of bav − cop over Bavarian samples with 0 < d ≤ 1000 m.
 * 2. Strength G per block: a normalised Gaussian average (σ = 400 m) of the block medians, each block weighted by its
 *    share of a quarter block's samples (at most 1). Isotropic, so a border block's residual reaches out in every
 *    direction alike, without rays.
 * 3. Reach S per block: the distance from the block centre to the nearest block holding Bavarian data.
 * 4. At (x, z): G and S are read with a cubic B-spline over the blocks (C2), and the bias is
 *    G · (1 − smootherstep((S − 400) / 1200)). The B-spline and the block size move S by at most 354 m from the true
 *    distance, so the bias is at full strength on the Bavarian side of the border and exactly 0 from 2000 m out.
 * 0 everywhere if no block is filled.
 */
export function biasField(bav: Grid, cop: Grid, d: Float32Array): (x: number, z: number) => number {
  assertSameGrid(bav, cop);
  const B = BIAS_BLOCK_M;
  const { w, h, step } = bav;
  const bx0 = Math.floor(bav.x0 / B);
  const bz0 = Math.floor(bav.z0 / B);
  const nbx = Math.floor((bav.x0 + (w - 1) * step) / B) - bx0 + 1;
  const nbz = Math.floor((bav.z0 + (h - 1) * step) / B) - bz0 + 1;
  const nb = nbx * nbz;
  const colBlock = new Int32Array(w);
  for (let c = 0; c < w; c++) colBlock[c] = Math.floor((bav.x0 + c * step) / B) - bx0;
  const blockOf = (r: number, c: number): number => (Math.floor((bav.z0 + r * step) / B) - bz0) * nbx + colBlock[c];

  // Block medians of the residual (counting sort of the samples into their blocks), and which blocks hold Bavaria.
  const cnt = new Int32Array(nb);
  const bavarian = new Uint8Array(nb);
  const residual = (i: number): number => {
    const di = d[i];
    return di > 0 && di <= BIAS_BAND_M ? bav.data[i] - cop.data[i] : NaN;
  };
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      if (bav.data[i] === bav.data[i]) bavarian[blockOf(r, c)] = 1;
      const v = residual(i);
      if (v === v) cnt[blockOf(r, c)]++;
    }
  }
  const start = new Int32Array(nb + 1);
  for (let b = 0; b < nb; b++) start[b + 1] = start[b] + cnt[b];
  if (start[nb] === 0) return () => 0;
  const values = new Float32Array(start[nb]);
  const fill = start.slice(0, nb);
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const v = residual(r * w + c);
      if (v === v) values[fill[blockOf(r, c)]++] = v;
    }
  }
  const filled: number[] = [];
  const med = new Float64Array(nb);
  const wt = new Float64Array(nb);
  const quarter = (B * B) / (4 * step * step);
  for (let b = 0; b < nb; b++) {
    if (cnt[b] === 0) continue;
    const s = values.subarray(start[b], start[b + 1]).sort();
    const m = s.length >> 1;
    med[b] = s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    wt[b] = Math.min(1, cnt[b] / quarter);
    filled.push(b);
  }

  // Strength: normalised Gaussian over the filled blocks, scattered within BIAS_KERNEL_REACH_M of each.
  const R = Math.ceil(BIAS_KERNEL_REACH_M / B);
  const kernel = new Float64Array((2 * R + 1) * (2 * R + 1));
  for (let dj = -R; dj <= R; dj++) {
    for (let di = -R; di <= R; di++) kernel[(dj + R) * (2 * R + 1) + di + R] = Math.exp(-((di * di + dj * dj) * B * B) / (2 * BIAS_SIGMA_M * BIAS_SIGMA_M));
  }
  const num = new Float64Array(nb);
  const den = new Float64Array(nb);
  for (const b of filled) {
    const bi = b % nbx;
    const bj = Math.floor(b / nbx);
    const v = med[b] * wt[b];
    for (let dj = Math.max(-R, -bj); dj <= Math.min(R, nbz - 1 - bj); dj++) {
      const krow = (dj + R) * (2 * R + 1) + R;
      const row = (bj + dj) * nbx;
      for (let di = Math.max(-R, -bi); di <= Math.min(R, nbx - 1 - bi); di++) {
        const k = kernel[krow + di];
        num[row + bi + di] += k * v;
        den[row + bi + di] += k * wt[b];
      }
    }
  }
  const strength = new Float64Array(nb);
  for (let b = 0; b < nb; b++) strength[b] = den[b] > 0 ? num[b] / den[b] : 0;

  // Reach: distance from each block centre to the nearest block holding Bavarian data (NaN marks those).
  const marks: Grid = { x0: 0, z0: 0, step: B, w: nbx, h: nbz, data: new Float32Array(nb) };
  for (let b = 0; b < nb; b++) if (bavarian[b]) marks.data[b] = NaN;
  const reach = distanceInside(marks);   // 0 on Bavarian blocks; Infinity if there are none (then no bias at all)

  const wu = new Float64Array(4);
  const wv = new Float64Array(4);
  return (x: number, z: number): number => {
    const u = x / B - 0.5 - bx0;
    const v = z / B - 0.5 - bz0;
    const i = Math.floor(u);
    const j = Math.floor(v);
    bspline(u - i, wu);
    bspline(v - j, wv);
    let g = 0;
    let s = 0;
    for (let b = 0; b < 4; b++) {
      const row = Math.min(nbz - 1, Math.max(0, j - 1 + b)) * nbx;
      let gl = 0;
      let sl = 0;
      for (let a = 0; a < 4; a++) {
        const k = row + Math.min(nbx - 1, Math.max(0, i - 1 + a));
        gl += wu[a] * strength[k];
        sl += wu[a] * Math.min(reach[k], 4 * BIAS_REACH_M);
      }
      g += wv[b] * gl;
      s += wv[b] * sl;
    }
    const fade = 1 - smootherstep((s - BIAS_FADE_MARGIN_M) / (BIAS_REACH_M - 2 * BIAS_FADE_MARGIN_M));
    return fade === 0 ? 0 : g * fade;
  };
}

/**
 * Bavaria and Copernicus on the same grid fused into one: h = w·bav + (1 − w)·(cop + bias), w = blendWeight(distance
 * to missing Bavarian data), w = 0 where bav is NaN. Where w = 1 the height is exactly Bavaria, Copernicus or not.
 * Where 0 < w < 1 and Copernicus is NaN the height is NaN, not Bavaria alone: a jump to pure Bavaria inside the blend
 * band would be a visible step, so the coverage gap surfaces instead (cutTile throws on it); weight there is still w.
 * weight[i] is the share of Bavaria in height[i]; distance and bias are the distance to missing Bavarian data and the
 * bias field the fusion used, for diagnostics.
 */
export function fuse(bav: Grid, cop: Grid): {
  height: Grid; weight: Float32Array; distance: Float32Array; bias: (x: number, z: number) => number;
} {
  assertSameGrid(bav, cop);
  const d = distanceInside(bav);
  const bias = biasField(bav, cop, d);
  const { x0, z0, step, w, h } = bav;
  const out = new Float32Array(w * h);
  const weight = new Float32Array(w * h);
  for (let r = 0; r < h; r++) {
    const z = z0 + r * step;
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      const b = bav.data[i];
      const cv = cop.data[i];
      if (b !== b) {
        out[i] = cv + bias(x0 + c * step, z);
        continue;
      }
      const wt = blendWeight(d[i]);
      if (wt === 1) {
        out[i] = b;
        weight[i] = 1;
      } else if (cv !== cv) {
        out[i] = NaN;   // a gap in the blend band: never patched with pure Bavaria (that would be a step)
        weight[i] = wt;
      } else {
        out[i] = wt * b + (1 - wt) * (cv + bias(x0 + c * step, z));
        weight[i] = wt;
      }
    }
  }
  return { height: { x0, z0, step, w, h, data: out }, weight, distance: d, bias };
}

// ---------------------------------------------------------------------------------------------------------------
// Lakes

/** A lake polygon in world metres; holes are islands. */
export interface Lake { id: string; outer: { x: number; z: number }[]; holes: { x: number; z: number }[][] }

const LAKE_MIN_AREA_M2 = 2000;
const LAKE_SHORE_M = 10;

function ringArea(ring: { x: number; z: number }[]): number {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += ring[j].x * ring[i].z - ring[i].x * ring[j].z;
  return Math.abs(s) / 2;
}

/** The lake's window on the grid (its bounding box plus the shore band), which samples are in the lake and their
 *  distance to the shore (Infinity beyond the band). */
interface LakeWindow { c0: number; r0: number; nw: number; nh: number; inside: Uint8Array; shore: Float32Array }

function lakeWindow(g: Grid, lake: Lake): LakeWindow | null {
  const rings = [lake.outer, ...lake.holes];
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of lake.outer) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z);
  }
  const c0 = Math.max(0, Math.ceil((minX - LAKE_SHORE_M - g.x0) / g.step));
  const c1 = Math.min(g.w - 1, Math.floor((maxX + LAKE_SHORE_M - g.x0) / g.step));
  const r0 = Math.max(0, Math.ceil((minZ - LAKE_SHORE_M - g.z0) / g.step));
  const r1 = Math.min(g.h - 1, Math.floor((maxZ + LAKE_SHORE_M - g.z0) / g.step));
  if (c0 > c1 || r0 > r1) return null;
  const nw = c1 - c0 + 1;
  const nh = r1 - r0 + 1;
  const inside = new Uint8Array(nw * nh);
  const shore = new Float32Array(nw * nh).fill(Infinity);
  let edges = 0;
  for (const ring of rings) edges += ring.length;
  const cross = new Float64Array(edges);
  // Inside: even-odd crossings of each sample row, counted strictly east of the sample.
  for (let r = 0; r < nh; r++) {
    const z = g.z0 + (r0 + r) * g.step;
    let n = 0;
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i];
        const b = ring[j];
        if ((a.z > z) !== (b.z > z)) cross[n++] = ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x;
      }
    }
    const xs = cross.subarray(0, n).sort();
    for (let k = 0; k + 1 < n; k += 2) {
      // x in [xs[k], xs[k+1]): an odd number of crossings lie east of x.
      const ca = Math.max(0, Math.ceil((xs[k] - g.x0) / g.step) - c0);
      const cb = Math.min(nw - 1, Math.ceil((xs[k + 1] - g.x0) / g.step) - 1 - c0);
      for (let c = ca; c <= cb; c++) inside[r * nw + c] = 1;
    }
  }
  // Shore distance: each edge visits the samples within the shore band of its bounding box.
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[j];
      const b = ring[i];
      const ex = b.x - a.x;
      const ez = b.z - a.z;
      const len2 = ex * ex + ez * ez;
      const ca = Math.max(c0, Math.ceil((Math.min(a.x, b.x) - LAKE_SHORE_M - g.x0) / g.step));
      const cb = Math.min(c0 + nw - 1, Math.floor((Math.max(a.x, b.x) + LAKE_SHORE_M - g.x0) / g.step));
      const ra = Math.max(r0, Math.ceil((Math.min(a.z, b.z) - LAKE_SHORE_M - g.z0) / g.step));
      const rb = Math.min(r0 + nh - 1, Math.floor((Math.max(a.z, b.z) + LAKE_SHORE_M - g.z0) / g.step));
      for (let r = ra; r <= rb; r++) {
        const z = g.z0 + r * g.step;
        for (let c = ca; c <= cb; c++) {
          const x = g.x0 + c * g.step;
          const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - a.x) * ex + (z - a.z) * ez) / len2)) : 0;
          const dist = Math.hypot(x - a.x - t * ex, z - a.z - t * ez);
          const k = (r - r0) * nw + (c - c0);
          if (dist < shore[k]) shore[k] = dist;
        }
      }
    }
  }
  return { c0, r0, nw, nh, inside, shore };
}

/** Median of the lake's valid samples at least LAKE_SHORE_M inside the shore; failing those (a narrow lake), of all
 *  its valid samples; null if it has none on the grid. Even counts take the mean of the middle two. */
function lakeMedian(g: Grid, win: LakeWindow): number | null {
  for (const minShore of [LAKE_SHORE_M, 0]) {
    let n = 0;
    for (let k = 0; k < win.inside.length; k++) {
      const v = g.data[(win.r0 + Math.floor(k / win.nw)) * g.w + win.c0 + (k % win.nw)];
      if (win.inside[k] && win.shore[k] >= minShore && v === v) n++;
    }
    if (n === 0) continue;
    const vals = new Float64Array(n);
    n = 0;
    for (let k = 0; k < win.inside.length; k++) {
      const v = g.data[(win.r0 + Math.floor(k / win.nw)) * g.w + win.c0 + (k % win.nw)];
      if (win.inside[k] && win.shore[k] >= minShore && v === v) vals[n++] = v;
    }
    vals.sort();
    const m = n >> 1;
    return n % 2 ? vals[m] : (vals[m - 1] + vals[m]) / 2;
  }
  return null;
}

/**
 * Flattens lakes of at least 2 000 m² (outer area minus islands), in place. Level: levels.get(id) if given, else the
 * median of the samples at least 10 m inside the shore. In the lake -> level; within 10 m outside (islands included)
 * -> linear blend from the level at the shore back to the original height at 10 m. Levels come from the unflattened
 * grid; all lakes' shore blends are applied before any lake's interior, so every lake ends flat. A lake partly off the
 * grid uses its samples on the grid. Returns the level of every lake it flattened (a given level is returned even if
 * the lake misses the grid).
 */
export function flattenLakes(g: Grid, lakes: Lake[], levels?: Map<string, number>): Map<string, number> {
  const used = new Map<string, number>();
  const work: { win: LakeWindow; level: number }[] = [];
  for (const lake of lakes) {
    const area = ringArea(lake.outer) - lake.holes.reduce((s, hole) => s + ringArea(hole), 0);
    if (area < LAKE_MIN_AREA_M2) continue;
    const win = lakeWindow(g, lake);
    const level = levels?.get(lake.id) ?? (win ? lakeMedian(g, win) : null);
    if (level === null) continue;
    used.set(lake.id, level);
    if (win) work.push({ win, level });
  }
  for (const { win, level } of work) {
    for (let k = 0; k < win.inside.length; k++) {
      if (win.inside[k] || !(win.shore[k] < LAKE_SHORE_M)) continue;
      const i = (win.r0 + Math.floor(k / win.nw)) * g.w + win.c0 + (k % win.nw);
      g.data[i] = level + (win.shore[k] / LAKE_SHORE_M) * (g.data[i] - level);
    }
  }
  for (const { win, level } of work) {
    for (let k = 0; k < win.inside.length; k++) {
      if (win.inside[k]) g.data[(win.r0 + Math.floor(k / win.nw)) * g.w + win.c0 + (k % win.nw)] = level;
    }
  }
  return used;
}
