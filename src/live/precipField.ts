/**
 * The rain and snow's field (src/live/precipLayer.ts draws it, skyGlsl.ts precipField reads it): the radar's cells at the
 * shown time as a smooth field of the veil's strength, and that field drawn as shafts. The shafts are how the rain of a
 * cell is drawn: where the radar is dry there is none, and their mean is the field's own strength.
 */
import { PRECIP_DRAW, veilStrength } from './skyGlsl';
import { random } from './skyLayer';

/** The smooth field's points per radar cell, and the cells of no precipitation round the box (it fades out to them). */
export const FIELD_SCALE = 4, FIELD_MARGIN = 3;
/** The texture's texels per point of the smooth field, each way (about 125 m a texel: the shafts need them). */
export const TEXELS_PER_POINT = 2;
/** The shafts' pattern repeats after this many texels each way (a power of two; about 16 km, nowhere to be seen). */
const SHAFT_TILE = 128;
/** How soft its spots are (the spread of the blur that makes them, in texels). */
const SHAFT_SOFT = 1.35;
/** The field's points are moved by up to about this much of a cell (smooth, a few km across), so no outline follows a
 *  cell line. Kept under 1 / (the waves' steepest slope): the move never folds the field over. */
const WARP_CELLS = 0.3;

/** Quintic B-spline weight at distance t (cells): sums to 1 over the cells, so an even field stays even, and is close
 *  to a Gaussian of 0.7 cells, so a lone cell is round and the steps of a staircase of cells are smoothed away (a cubic
 *  one leaves them at about a sixth). */
function bspline5(t: number): number {
  const a = Math.abs(t);
  if (a >= 3) return 0;
  const p = (x: number): number => (x > 0 ? x * x * x * x * x : 0);
  return (p(3 - a) - 6 * p(2 - a) + 15 * p(1 - a)) / 120;
}

/** The smooth move (cells) of the field's point at cell coordinates (c, r): sums of waves 2–4 cells long in directions
 *  that share no common period, so it shows no pattern. */
function warp(c: number, r: number, out: { c: number; r: number }): void {
  out.c = WARP_CELLS * (0.45 * Math.sin(1.9 * c + 0.7 * r + 1.3) + 0.3 * Math.sin(-0.8 * c + 2.3 * r + 4.1) + 0.25 * Math.sin(2.6 * c - 1.4 * r + 2.2));
  out.r = WARP_CELLS * (0.45 * Math.sin(-0.6 * c + 2.0 * r + 0.4) + 0.3 * Math.sin(2.4 * c + 0.9 * r + 5.3) + 0.25 * Math.sin(1.1 * c - 2.7 * r + 3.0));
}

/** The B-spline's weights at a cell's own centre and one and two cells off. */
const B0 = bspline5(0), B1 = bspline5(1), B2 = bspline5(2);
/** Rounds of sharpening before the spline, which blurs: with none a lone cell is drawn at a tenth of its rate. */
const SHARPEN = 2;
let sharp: Float32Array | null = null, blurred: Float32Array | null = null, across: Float32Array | null = null;

/** The spline's blur of `c` (rows × cols) at the cells' own centres, into out; at the box's sides over the cells there are. */
function blurCells(c: Float32Array, rows: number, cols: number, tmp: Float32Array, out: Float32Array): void {
  for (let pass = 0; pass < 2; pass++) {
    const src = pass === 0 ? c : tmp, dst = pass === 0 ? tmp : out, n = pass === 0 ? cols : rows, step = pass === 0 ? 1 : cols;
    for (let k = 0; k < src.length; k++) {
      const i = pass === 0 ? k % cols : Math.floor(k / cols);
      let v = B0 * src[k], w = B0;
      if (i > 0) { v += B1 * src[k - step]; w += B1; }
      if (i > 1) { v += B2 * src[k - 2 * step]; w += B2; }
      if (i < n - 1) { v += B1 * src[k + step]; w += B1; }
      if (i < n - 2) { v += B2 * src[k + 2 * step]; w += B2; }
      dst[k] = v / w;
    }
  }
}

/** Each fine texel's first cell (column, row) and its six weights across and down: fixed for a box's size. */
interface Taps { w: number; h: number; c0: Int16Array; r0: Int16Array; wc: Float32Array; wr: Float32Array }
let taps: Taps | null = null;

/** Runs steps to their end at once. */
function atOnce<T>(steps: Generator<unknown, T>): T {
  let r = steps.next();
  while (!r.done) r = steps.next();
  return r.value;
}

function* tapSteps(rows: number, cols: number): Generator<void, Taps> {
  const S = FIELD_SCALE, M = FIELD_MARGIN;
  const w = (cols + 2 * M) * S, h = (rows + 2 * M) * S;
  if (taps && taps.w === w && taps.h === h) return taps;
  const n = w * h;
  const t: Taps = { w, h, c0: new Int16Array(n), r0: new Int16Array(n), wc: new Float32Array(6 * n), wr: new Float32Array(6 * n) };
  const mv = { c: 0, r: 0 };
  for (let i = 0; i < h; i++) {
    const r0 = (i + 0.5) / S - 0.5 - M;
    for (let j = 0; j < w; j++) {
      const c0 = (j + 0.5) / S - 0.5 - M;
      warp(c0, r0, mv);
      const c = c0 + mv.c, r = r0 + mv.r, k = i * w + j;
      t.c0[k] = Math.floor(c) - 2; t.r0[k] = Math.floor(r) - 2;
      for (let q = 0; q < 6; q++) { t.wc[6 * k + q] = bspline5(c - (t.c0[k] + q)); t.wr[6 * k + q] = bspline5(r - (t.r0[k] + q)); }
    }
    yield;
  }
  taps = t;
  return t;
}

/**
 * The veil's strength (skyGlsl.ts veilStrength) of a frame of rates (mm/h per cell, rows × cols, north row first) into
 * `out` (((cols + 2 FIELD_MARGIN) × FIELD_SCALE) per row, ((rows + 2 FIELD_MARGIN) × FIELD_SCALE) rows, north first): at
 * each point the quintic B-spline of the cells, moved by warp; cells beyond the box count as dry. The square roots of the
 * rates are smoothed, not the rates: a heavy cell then does not fill the dry one beside it (the strength is logarithmic,
 * and would turn a tenth of a heavy rate into a third of its strength), and they are sharpened first (SHARPEN), so the
 * centre of a cell keeps about its own rate.
 */
export function upsampleStrength(rates: Float32Array, rows: number, cols: number, out: Float32Array): void {
  const t = atOnce(tapSteps(rows, cols)), n = t.w * t.h, N = rows * cols;
  if (sharp?.length !== N) { sharp = new Float32Array(N); blurred = new Float32Array(N); across = new Float32Array(N); }
  const c = sharp as Float32Array, b = blurred as Float32Array, tmp = across as Float32Array;
  for (let k = 0; k < N; k++) c[k] = Math.sqrt(Math.max(rates[k], 0));
  for (let round = 0; round < SHARPEN; round++) {
    blurCells(c, rows, cols, tmp, b);
    for (let k = 0; k < N; k++) c[k] = rates[k] > 0 ? Math.max(0, c[k] + Math.sqrt(rates[k]) - b[k]) : 0;
  }
  for (let k = 0; k < n; k++) {
    const ci = t.c0[k], ri = t.r0[k];
    let v = 0;
    for (let a = 0; a < 6; a++) {
      const rr = ri + a;
      if (rr < 0 || rr >= rows) continue;
      const row = rr * cols;
      let u = 0;
      for (let q = 0; q < 6; q++) {
        const cc = ci + q;
        if (cc >= 0 && cc < cols) u += t.wc[6 * k + q] * c[row + cc];
      }
      v += t.wr[6 * k + a] * u;
    }
    out[k] = v > 0 ? veilStrength(v * v) : 0;
  }
}

/**
 * The shafts: a tiling pattern (size² values, 0..shaftPeak, their mean 1) of soft spots a few texels across. The spots are
 * spread evenly over 0..1 by rank (n) and drawn as 3 n²: narrow denser shafts, thinner rain between them.
 */
export function shaftPattern(size = SHAFT_TILE, seed = 31): Float32Array {
  return atOnce(shaftSteps(size, seed));
}

function* shaftSteps(size: number, seed: number): Generator<void, Float32Array> {
  const rnd = random(seed), n = size * size, wrap = size - 1;
  let a = Float32Array.from({ length: n }, () => rnd() - 0.5), b = new Float32Array(n);
  const w = [-4, -3, -2, -1, 0, 1, 2, 3, 4].map((d) => Math.exp((-d * d) / (2 * SHAFT_SOFT ** 2)));
  for (const down of [false, true]) {
    for (let k = 0; k < n; k++) {
      const x = k % size, y = Math.floor(k / size);
      let v = 0;
      for (let d = -4; d <= 4; d++) v += w[d + 4] * (down ? a[((y + d) & wrap) * size + x] : a[y * size + ((x + d) & wrap)]);
      b[k] = v;
      if (x === wrap && (y & 15) === 15) yield;
    }
    [a, b] = [b, a];
  }
  // each spot's rank: its value and its place packed into one number, as numbers sort many times faster than by a function
  const keys = new Float64Array(n);
  for (let k = 0; k < n; k++) keys[k] = Math.round((a[k] + 8) * 2 ** 30) * n + k;
  yield;
  keys.sort();
  yield;
  for (let r = 0; r < n; r++) b[keys[r] % n] = PRECIP_DRAW.shaftPeak * ((r + 0.5) / n) ** 2;
  return b;
}

/**
 * The field's texels (two bytes each: the strength drawn as shafts, over shaftPeak, and even) from the smooth field
 * `strength` (w × h points), TEXELS_PER_POINT each way.
 */
export function fieldTexels(strength: Float32Array, w: number, h: number, shafts: Float32Array, out: Uint8Array): void {
  const T = TEXELS_PER_POINT, size = Math.sqrt(shafts.length), wrap = size - 1;
  const at = (v: number, most: number): number => Math.min(Math.max(v, 0), most);
  for (let i = 0; i < h * T; i++) {
    const v = (i + 0.5) / T - 0.5, v0 = Math.floor(v), fv = v - v0, r0 = at(v0, h - 1) * w, r1 = at(v0 + 1, h - 1) * w, tile = (i & wrap) * size;
    for (let j = 0; j < w * T; j++) {
      const u = (j + 0.5) / T - 0.5, u0 = Math.floor(u), fu = u - u0, c0 = at(u0, w - 1), c1 = at(u0 + 1, w - 1);
      const s = (1 - fv) * ((1 - fu) * strength[r0 + c0] + fu * strength[r0 + c1]) + fv * ((1 - fu) * strength[r1 + c0] + fu * strength[r1 + c1]);
      const k = 2 * (i * w * T + j);
      out[k] = Math.round((255 / PRECIP_DRAW.shaftPeak) * s * shafts[tile + (j & wrap)]);
      out[k + 1] = Math.round(255 * s);
    }
  }
}

/** Makes, step by step, what the field needs once: upsampleStrength's tables for a box's size (kept here), and the shafts'
 *  pattern, returned. Some tens of ms in all, a step a fraction of one or little more. */
export function* fieldTables(rows: number, cols: number): Generator<void, Float32Array> {
  yield* tapSteps(rows, cols);
  return yield* shaftSteps(SHAFT_TILE, 31);
}

/** Runs steps to their end in slices of about `ms` while the page is idle, so no frame waits for them. */
export function inIdleSlices<T>(steps: Generator<unknown, T>, ms = 6): Promise<T> {
  return new Promise((resolve, reject) => {
    const next = (): void => {
      if (typeof requestIdleCallback === 'function') requestIdleCallback(slice, { timeout: 100 });
      else setTimeout(slice, 0);
    };
    const slice = (): void => {
      try {
        const until = performance.now() + ms;
        for (let r = steps.next(); ; r = steps.next()) {
          if (r.done) { resolve(r.value); return; }
          if (performance.now() >= until) break;
        }
        next();
      } catch (e) { reject(e as Error); }
    };
    next();
  });
}
