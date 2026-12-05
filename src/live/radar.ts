/**
 * DWD precipitation radar through Bright Sky: decoding, motion between the 5-minute frames, the rate at a place and
 * time, and the rain/snow split.
 *
 * Between two frames the field is advected along the estimated motion rather than cross-faded, so a shower moves
 * across the map instead of fading out in one place and in at the next. At a frame time the value is that frame's,
 * whatever the motion, so the rate is continuous in time.
 *
 * WHAT A 0 MEANS. The DWD composite does not cover every cell, and Bright Sky's documentation says that cells outside
 * its coverage always read 0: there is no separate "no data" value, so a cell without coverage reads, and is drawn,
 * as dry. Over the Wetterstein the radar beams are also partly blocked by the mountains, so rain and snow there read
 * low. A dry reading in the high mountains (above about 2000 m) is therefore weak evidence of no precipitation. The
 * data gives no way to tell these cells apart, so the snapshot carries no coverage flag; `radarStationCheck` compares
 * only the valley cell with its gauge.
 */
import { snowShare } from '../snow/point';
import { lonLatToWorld, radarToLonLat } from './geo';

/** The part of the DWD composite (full-grid rows/columns, inclusive) over the map. */
export const RADAR_BOX = { top: 996, left: 614, bottom: 1035, right: 647, rows: 40, cols: 34 } as const;
export const RADAR_URL = 'https://api.brightsky.dev/radar?bbox=996,614,1035,647&format=compressed';
/**
 * SCALE AND ORIENTATION live here and nowhere else: a raw value is 0.01 mm per 5 minutes (MM_PER_H), and a frame is
 * row-major with the north row (RADAR_BOX.top) first and the west column first (decodeRadar, worldToCell). Both are
 * taken from Bright Sky's and DWD's documentation: the recordings so far were dry, so neither has been seen against
 * real rain. The engine compares the radar with the valley station's rain gauge as a check (radarStationMismatch).
 */
export const MM_PER_H = 0.12;
/**
 * Ground clutter: a cell of at least this rate (mm/h) whose neighbours in the box are all below WET_VALUE is treated
 * as dry when decoding. The real composite carries single-cell spikes of 41–53 mm/h with nothing around them; real
 * rain that heavy is never a lone 1 km cell.
 */
export const CLUTTER_MM_H = 40;

export interface RadarSeries {
  timesMs: Float64Array;          // ascending, normally 5 min apart
  frames: Uint16Array[];          // rows*cols each, row-major, north row first
  analysisMs: number;             // newest measured frame; later frames are forecast
  motion: Float32Array;           // 2 per frame pair: cells per 5 min (dCol, dRow), 0 when unknown
  maxRate: number;                // mm/h over all frames
}
export type RadarResult = { ok: true; series: RadarSeries } | { ok: false; reason: string };

const ROWS = RADAR_BOX.rows;
const COLS = RADAR_BOX.cols;
const CELLS = ROWS * COLS;
const STEP_MS = 5 * 60_000;

// ---------------------------------------------------------------- world -> cell (affine fit)

/**
 * Least-squares affine map from world (x, z) to box-local cell coordinates, fitted to the exact projection of the
 * 40 × 34 cell centres. Both projections are conformal, so over 40 km the map is almost a similarity.
 */
const AFFINE = (() => {
  const xs = new Float64Array(CELLS), zs = new Float64Array(CELLS);
  let mx = 0, mz = 0;
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const ll = radarToLonLat(RADAR_BOX.left + c, RADAR_BOX.top + r);
      const w = lonLatToWorld(ll.lonDeg, ll.latDeg);
      xs[r * COLS + c] = w.x; zs[r * COLS + c] = w.z;
      mx += w.x; mz += w.z;
    }
  }
  mx /= CELLS; mz /= CELLS;
  // Centred normal equations: [Sxx Sxz; Sxz Szz] [p; q] = [Sx·v; Sz·v] for v = col and for v = row.
  let sxx = 0, sxz = 0, szz = 0, sxc = 0, szc = 0, sxr = 0, szr = 0;
  const mc = (COLS - 1) / 2, mr = (ROWS - 1) / 2;
  for (let i = 0; i < CELLS; i++) {
    const dx = xs[i] - mx, dz = zs[i] - mz;
    const dc = (i % COLS) - mc, dr = Math.floor(i / COLS) - mr;
    sxx += dx * dx; sxz += dx * dz; szz += dz * dz;
    sxc += dx * dc; szc += dz * dc; sxr += dx * dr; szr += dz * dr;
  }
  const det = sxx * szz - sxz * sxz;
  const cx = (sxc * szz - szc * sxz) / det, cz = (szc * sxx - sxc * sxz) / det;
  const rx = (sxr * szz - szr * sxz) / det, rz = (szr * sxx - sxr * sxz) / det;
  // Largest residual in metres: each cell-space error taken back to world metres through the inverse of the map.
  const jdet = cx * rz - cz * rx;
  let maxErr = 0;
  for (let i = 0; i < CELLS; i++) {
    const dx = xs[i] - mx, dz = zs[i] - mz;
    const ec = mc + cx * dx + cz * dz - (i % COLS);
    const er = mr + rx * dx + rz * dz - Math.floor(i / COLS);
    const ex = (rz * ec - cz * er) / jdet, ez = (cx * er - rx * ec) / jdet;
    maxErr = Math.max(maxErr, Math.hypot(ex, ez));
  }
  return { mx, mz, mc, mr, cx, cz, rx, rz, maxErr };
})();

/** Largest distance (m) between a cell centre's true world position and where the affine map puts it. */
export const WORLD_TO_CELL_MAX_ERROR_M = AFFINE.maxErr;

/** World metres to box-local fractional cell coordinates (integers are cell centres; row 0 is the north row). */
export function worldToCell(x: number, z: number): { col: number; row: number } {
  return { col: cellCol(x, z), row: cellRow(x, z) };
}

/** worldToCell's column alone, without allocating (per-frame use). */
export function cellCol(x: number, z: number): number {
  return AFFINE.mc + AFFINE.cx * (x - AFFINE.mx) + AFFINE.cz * (z - AFFINE.mz);
}

/** worldToCell's row alone, without allocating (per-frame use). */
export function cellRow(x: number, z: number): number {
  return AFFINE.mr + AFFINE.rx * (x - AFFINE.mx) + AFFINE.rz * (z - AFFINE.mz);
}

/** Whether box-local (col, row) lies on the box: within half a cell of a cell centre. */
export function inBox(col: number, row: number): boolean {
  return col >= -0.5 && col <= COLS - 0.5 && row >= -0.5 && row <= ROWS - 0.5;
}

// ---------------------------------------------------------------- decoding

function refuse(reason: string): RadarResult {
  return { ok: false, reason };
}

/** The bytes of base64 text; throws on text that is not base64. */
export function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function inflate(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Analysis time from a source such as "RADARCOMP::RV::2026-12-05T01:15:00+00:00"; NaN when there is none. */
function sourceTime(source: unknown): number {
  if (typeof source !== 'string') return NaN;
  const cut = source.lastIndexOf('::');
  return cut < 0 ? NaN : Date.parse(source.slice(cut + 2));
}

/** Decodes a Bright Sky `/radar?format=compressed` response; refuses anything it does not understand. */
export async function decodeRadar(json: unknown): Promise<RadarResult> {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return refuse('response is not an object');
  const items = (json as { radar?: unknown }).radar;
  if (!Array.isArray(items)) return refuse('no "radar" array');
  if (items.length < 2) return refuse(`${items.length} frame(s); at least 2 frames are needed`);
  const timesMs = new Float64Array(items.length);
  const frames: Uint16Array[] = [];
  let analysisMs = -Infinity;
  let maxValue = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as { timestamp?: unknown; source?: unknown; precipitation_5?: unknown } | null;
    if (typeof item !== 'object' || item === null) return refuse(`frame ${i} is not an object`);
    const t = typeof item.timestamp === 'string' ? Date.parse(item.timestamp) : NaN;
    if (!Number.isFinite(t)) return refuse(`frame ${i}: no readable timestamp`);
    if (i > 0 && !(t > timesMs[i - 1])) return refuse(`frame ${i}: timestamps not ascending`);
    timesMs[i] = t;
    const st = sourceTime(item.source);
    if (Number.isFinite(st)) analysisMs = Math.max(analysisMs, st);
    if (typeof item.precipitation_5 !== 'string') return refuse(`frame ${i}: no "precipitation_5" text`);
    let bytes: Uint8Array;
    try {
      bytes = await inflate(base64ToBytes(item.precipitation_5));
    } catch {
      return refuse(`frame ${i}: not base64 of zlib data`);
    }
    if (bytes.length !== CELLS * 2) return refuse(`frame ${i}: ${bytes.length} bytes, expected ${CELLS * 2}`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const f = new Uint16Array(CELLS);
    for (let k = 0; k < CELLS; k++) f[k] = view.getUint16(2 * k, true);
    despeckle(f);
    for (let k = 0; k < CELLS; k++) if (f[k] > maxValue) maxValue = f[k];
    frames.push(f);
  }
  // Without a readable analysis time only the first frame counts as measured: the label errs towards "forecast".
  if (!Number.isFinite(analysisMs)) analysisMs = timesMs[0];
  return {
    ok: true,
    series: { timesMs, frames, analysisMs, motion: estimateMotion(frames, timesMs), maxRate: maxValue * MM_PER_H },
  };
}

/** Raw value from which a lone cell is clutter (CLUTTER_MM_H). */
const CLUTTER_VALUE = Math.ceil(CLUTTER_MM_H / MM_PER_H);

/**
 * Sets to 0 every cell of at least CLUTTER_VALUE whose neighbours (8, or fewer on the box's edge: what lies outside
 * the box is not known and not counted) are all below WET_VALUE. Decided on the frame as decoded, so the result does
 * not depend on the order of the scan.
 */
function despeckle(f: Uint16Array): void {
  const lone: number[] = [];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      if (f[r * COLS + c] < CLUTTER_VALUE) continue;
      let wet = false;
      for (let dr = -1; dr <= 1 && !wet; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= ROWS) continue;
        for (let dc = -1; dc <= 1; dc++) {
          const cc = c + dc;
          if ((dr === 0 && dc === 0) || cc < 0 || cc >= COLS) continue;
          if (f[rr * COLS + cc] >= WET_VALUE) { wet = true; break; }
        }
      }
      if (!wet) lone.push(r * COLS + c);
    }
  }
  for (const k of lone) f[k] = 0;
}

// ---------------------------------------------------------------- motion

const MAX_SHIFT = 6;          // cells, each way
const WET_VALUE = 5;          // a cell counts as wet from 0.6 mm/h
const MIN_WET_CELLS = 12;     // in both frames
/**
 * The score of a shift d is the overlap of the rain both frames have where they are compared, as a share of that rain:
 * 2·Σmin(F₀(p), F₁(p + d)) / (ΣF₀ + ΣF₁), each sum over the compared cells only. Taking the share rather than the
 * raw Σmin matters for widespread rain: shifting it moves rain out of the compared area (about 3 % of it per cell), and
 * the raw sum then pulls the estimate towards zero by as much as the true shift gains (tests: 1.1 instead of 1.5).
 * For a shower inside the box both sums are the frames' whole mass, so the share is the raw Σmin scaled.
 */
/**
 * A shift is not considered when the compared cells hold less than this share of the two frames' rain. Raised from 0.5:
 * with half the rain left out, a shower straddling the box's edge or corner could match better on the part that is
 * left than on the whole. Whole-cell shifts of showers and of widespread rain are still found to 0.01 cell (tests).
 */
const MIN_COMPARED = 0.75;
/**
 * Least score of the best shift. A shower that moved keeps most of its rain aligned (0.7–1); scattered specks only
 * line up by chance (about 0.1), and such a match is no motion at all.
 */
const MIN_MATCH = 0.4;
/**
 * Least gain of the best shift's score over the zero shift's. Widespread rain overlaps itself well even unmoved, so its
 * true shift gains little: 0.02–0.04 for smooth rain of modest contrast moving 1.5–3 cells per 5 min (tests), far less
 * than the brief's ratio rule of 1.3 × zero. Noise alone gains less than this away from the box's edges; a noisy shower
 * cut by a corner of the box gains up to about 0.03 at a false shift of one cell, which CONFIRM_CELLS rejects instead
 * (scoring the zero shift over the same compared cells as the candidate does not remove that gain: 0.028–0.037 for
 * the variants tried, against 0.029 without). Specks are already stopped by MIN_MATCH.
 */
const MIN_GAIN = 0.015;
/**
 * A pair's motion counts only when the pair before or after it moves the same way, to within this many cells per
 * 5 minutes. Noise makes a false shift in one pair; the next pair shares a frame with it, and that frame's noise then
 * favours the opposite shift, so false shifts are not repeated, while real motion is. With MIN_GAIN alone a noisy
 * corner shower moved in 25 of 240 series; with this rule in none, and smooth widespread rain is still found moving
 * in 163 of 216 series (168 without the rule, 83 with the earlier bar of 0.04). A series of one pair has nothing to
 * confirm against and is taken as measured.
 */
const CONFIRM_CELLS = 1;

/** Σ min(F₀(p), F₁(p + d)) over the cells where both exist. */
function overlap(f0: Uint16Array, f1: Uint16Array, dc: number, dr: number): number {
  let s = 0;
  const r0 = Math.max(0, -dr), r1 = Math.min(ROWS, ROWS - dr);
  const c0 = Math.max(0, -dc), c1 = Math.min(COLS, COLS - dc);
  for (let r = r0; r < r1; r++) {
    const a = r * COLS, b = (r + dr) * COLS + dc;
    for (let c = c0; c < c1; c++) s += Math.min(f0[a + c], f1[b + c]);
  }
  return s;
}

/** Summed-area table, (ROWS + 1) × (COLS + 1): entry (r, c) is the sum of f over rows < r and columns < c. */
function summedArea(f: Uint16Array): Float64Array {
  const w = COLS + 1;
  const t = new Float64Array((ROWS + 1) * w);
  for (let r = 0; r < ROWS; r++) {
    let row = 0;
    for (let c = 0; c < COLS; c++) {
      row += f[r * COLS + c];
      t[(r + 1) * w + c + 1] = t[r * w + c + 1] + row;
    }
  }
  return t;
}

/** Sum of f over rows r0..r1 − 1 and columns c0..c1 − 1 from its summed-area table. */
function rectSum(t: Float64Array, r0: number, r1: number, c0: number, c1: number): number {
  const w = COLS + 1;
  return t[r1 * w + c1] - t[r0 * w + c1] - t[r1 * w + c0] + t[r0 * w + c0];
}

/**
 * Peak offset (−0.5..0.5) of a parabola through three scores; 0 when they do not form a peak, and when a neighbour
 * was left out of the comparison (NaN): a score of 0 there is not a measurement, and fitting through it would pull
 * the estimate away from that side by up to half a cell.
 */
function parabolaPeak(sm: number, s0: number, sp: number): number {
  const den = sm - 2 * s0 + sp;
  if (!(den < 0)) return 0;                     // also when sm or sp is NaN
  return Math.max(-0.5, Math.min(0.5, (0.5 * (sm - sp)) / den));
}

function wetAndMass(f: Uint16Array): { wet: number; mass: number } {
  let wet = 0, mass = 0;
  for (let i = 0; i < CELLS; i++) {
    mass += f[i];
    if (f[i] >= WET_VALUE) wet++;
  }
  return { wet, mass };
}

/** Shift (cells over the pair) that best carries f0 onto f1, or null when the pair shows no reliable motion. */
function pairShift(f0: Uint16Array, f1: Uint16Array): [number, number] | null {
  const a = wetAndMass(f0), b = wetAndMass(f1);
  if (a.wet < MIN_WET_CELLS || b.wet < MIN_WET_CELLS) return null;
  const t0 = summedArea(f0), t1 = summedArea(f1);
  const size = 2 * MAX_SHIFT + 1;
  const score = new Float64Array(size * size);
  const at = (dc: number, dr: number): number => score[(dr + MAX_SHIFT) * size + dc + MAX_SHIFT];
  let best = -1, bc = 0, br = 0, bestDist = Infinity;
  for (let dr = -MAX_SHIFT; dr <= MAX_SHIFT; dr++) {
    for (let dc = -MAX_SHIFT; dc <= MAX_SHIFT; dc++) {
      const r0 = Math.max(0, -dr), r1 = Math.min(ROWS, ROWS - dr);
      const c0 = Math.max(0, -dc), c1 = Math.min(COLS, COLS - dc);
      const compared = rectSum(t0, r0, r1, c0, c1) + rectSum(t1, r0 + dr, r1 + dr, c0 + dc, c1 + dc);
      const s = compared >= MIN_COMPARED * (a.mass + b.mass) ? (2 * overlap(f0, f1, dc, dr)) / compared : NaN;
      score[(dr + MAX_SHIFT) * size + dc + MAX_SHIFT] = s;
      const dist = dc * dc + dr * dr;
      // On a tie the shorter shift wins, so the result does not depend on the search order.
      if (s > best || (s === best && dist < bestDist)) { best = s; bc = dc; br = dr; bestDist = dist; }
    }
  }
  if (best < MIN_MATCH) return null;
  // A best at zero shift is no motion: refining it would only turn the noise of stationary rain into a sub-cell
  // jitter (up to half a cell in tests), and a drift of less than half a cell per 5 minutes looks the same cross-faded.
  if (bc === 0 && br === 0) return [0, 0];
  if (best - at(0, 0) < MIN_GAIN) return null;
  const fc = Math.abs(bc) < MAX_SHIFT ? parabolaPeak(at(bc - 1, br), best, at(bc + 1, br)) : 0;
  const fr = Math.abs(br) < MAX_SHIFT ? parabolaPeak(at(bc, br - 1), best, at(bc, br + 1)) : 0;
  return [bc + fc, br + fr];
}

const median3 = (a: number, b: number, c: number): number => Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));

/**
 * Motion per frame pair in cells per 5 minutes: overlap search, confirmed by a neighbouring pair (CONFIRM_CELLS),
 * carried over unreliable and unconfirmed pairs, 3-pair median.
 */
function estimateMotion(frames: Uint16Array[], timesMs: Float64Array): Float32Array {
  const pairs = frames.length - 1;
  const shift = new Float64Array(2 * pairs);
  const found = new Uint8Array(pairs);
  for (let i = 0; i < pairs; i++) {
    const s = pairShift(frames[i], frames[i + 1]);
    if (!s) continue;
    const per5 = STEP_MS / (timesMs[i + 1] - timesMs[i]);
    shift[2 * i] = s[0] * per5; shift[2 * i + 1] = s[1] * per5;
    found[i] = 1;
  }
  const moving = (i: number): boolean => found[i] === 1 && (shift[2 * i] !== 0 || shift[2 * i + 1] !== 0);
  const agrees = (i: number, j: number): boolean =>
    j >= 0 && j < pairs && moving(j) && Math.hypot(shift[2 * i] - shift[2 * j], shift[2 * i + 1] - shift[2 * j + 1]) < CONFIRM_CELLS;
  const raw = new Float64Array(2 * pairs);
  let pc = 0, pr = 0;
  for (let i = 0; i < pairs; i++) {
    if (found[i] && (!moving(i) || pairs === 1 || agrees(i, i - 1) || agrees(i, i + 1))) {
      pc = shift[2 * i]; pr = shift[2 * i + 1];
    }
    raw[2 * i] = pc; raw[2 * i + 1] = pr;
  }
  const out = new Float32Array(2 * pairs);
  for (let i = 0; i < pairs; i++) {
    const p = Math.max(0, i - 1), q = Math.min(pairs - 1, i + 1);
    for (let k = 0; k < 2; k++) out[2 * i + k] = median3(raw[2 * p + k], raw[2 * i + k], raw[2 * q + k]);
  }
  return out;
}

// ---------------------------------------------------------------- sampling

/** Value of cell (c, r) of a frame; cells beyond the box count as dry. */
function cellValue(f: Uint16Array, c: number, r: number): number {
  return c >= 0 && c < COLS && r >= 0 && r < ROWS ? f[r * COLS + c] : 0;
}

/** Index of the frame pair whose span holds tMs (the last pair at the last frame time), or −1 outside the series. */
function pairAt(s: RadarSeries, tMs: number): number {
  const t = s.timesMs;
  const last = t.length - 1;
  if (!(tMs >= t[0] && tMs <= t[last])) return -1;
  let lo = 0, hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t[mid] <= tMs) lo = mid; else hi = mid;
  }
  return lo;
}

/** Whether tMs lies within the series' frames (first to last frame time). */
export function inSpan(s: RadarSeries, tMs: number): boolean {
  return tMs >= s.timesMs[0] && tMs <= s.timesMs[s.timesMs.length - 1];
}

/*
 * Between frames i and i + 1, at fraction a of the pair, the raw value at box-local p is
 * (1 − a)·F₀(p − a·d) + a·F₁(p + (1 − a)·d), d the pair's motion over its own duration, each frame read bilinearly
 * with cells beyond the box counting as dry. These run every frame, and V8 boxes (allocates) a fractional number
 * passed to or returned from a call it does not inline: the per-frame forms take their numbers in a reused object
 * (rateInto) or write into an array (frameAt), and call no helper with a fractional argument
 * (tools/live/bench-engine.ts counts the collections).
 */

/** A query for rateInto: the box-local place and time in, the rate (mm/h) out. Reuse one; never allocate per call. */
export interface RateQuery { col: number; row: number; tMs: number; rateMmH: number }

/** rateAt for q's box-local (col, row) at q.tMs into q.rateMmH: 0 off the box and outside the series' time span. */
export function rateInto(s: RadarSeries, q: RateQuery): void {
  q.rateMmH = 0;
  const col = q.col, row = q.row, tMs = q.tMs;
  if (!inBox(col, row)) return;
  const i = pairAt(s, tMs);
  if (i < 0) return;
  const t = s.timesMs;
  const a = (tMs - t[i]) / (t[i + 1] - t[i]);
  const span = (t[i + 1] - t[i]) / STEP_MS;
  const dc = s.motion[2 * i] * span, dr = s.motion[2 * i + 1] * span;
  // The two bilinear reads are written out: a helper taking fractional arguments is not always inlined.
  let v = 0;
  if (a < 1) {
    const f = s.frames[i], x = col - a * dc, y = row - a * dr;
    const c0 = Math.floor(x), r0 = Math.floor(y), fc = x - c0, fr = y - r0;
    v += (1 - a) * ((1 - fr) * ((1 - fc) * cellValue(f, c0, r0) + fc * cellValue(f, c0 + 1, r0))
      + fr * ((1 - fc) * cellValue(f, c0, r0 + 1) + fc * cellValue(f, c0 + 1, r0 + 1)));
  }
  if (a > 0) {
    const f = s.frames[i + 1], x = col + (1 - a) * dc, y = row + (1 - a) * dr;
    const c0 = Math.floor(x), r0 = Math.floor(y), fc = x - c0, fr = y - r0;
    v += a * ((1 - fr) * ((1 - fc) * cellValue(f, c0, r0) + fc * cellValue(f, c0 + 1, r0))
      + fr * ((1 - fc) * cellValue(f, c0, r0 + 1) + fc * cellValue(f, c0 + 1, r0 + 1)));
  }
  q.rateMmH = v * MM_PER_H;
}

const QUERY: RateQuery = { col: 0, row: 0, tMs: 0, rateMmH: 0 };

/** Precipitation rate (mm/h) at world (x, z) at tMs; 0 outside the radar box and outside the series' time span. */
export function rateAt(s: RadarSeries, x: number, z: number, tMs: number): number {
  QUERY.col = cellCol(x, z); QUERY.row = cellRow(x, z); QUERY.tMs = tMs;
  rateInto(s, QUERY);
  return QUERY.rateMmH;
}

/** Rates (mm/h) at every box cell centre at tMs into `out` (rows*cols, north row first); zeros outside the span. */
export function frameAt(s: RadarSeries, tMs: number, out: Float32Array): void {
  const i = pairAt(s, tMs);
  if (i < 0) {
    out.fill(0);
    return;
  }
  const t = s.timesMs;
  const a = (tMs - t[i]) / (t[i + 1] - t[i]);
  const span = (t[i + 1] - t[i]) / STEP_MS;
  const dc = s.motion[2 * i] * span, dr = s.motion[2 * i + 1] * span;
  // Every cell is displaced by the same amount, so the cell offsets and bilinear weights are the same for all cells.
  const f0 = s.frames[i], f1 = s.frames[i + 1];
  const use0 = a < 1, use1 = a > 0;
  const x0 = -a * dc, y0 = -a * dr, x1 = (1 - a) * dc, y1 = (1 - a) * dr;
  const oc0 = Math.floor(x0), or0 = Math.floor(y0), oc1 = Math.floor(x1), or1 = Math.floor(y1);
  const fc0 = x0 - oc0, fr0 = y0 - or0, fc1 = x1 - oc1, fr1 = y1 - or1;
  const k0 = (1 - a) * MM_PER_H, k1 = a * MM_PER_H;
  const w00 = k0 * (1 - fr0) * (1 - fc0), w01 = k0 * (1 - fr0) * fc0, w10 = k0 * fr0 * (1 - fc0), w11 = k0 * fr0 * fc0;
  const u00 = k1 * (1 - fr1) * (1 - fc1), u01 = k1 * (1 - fr1) * fc1, u10 = k1 * fr1 * (1 - fc1), u11 = k1 * fr1 * fc1;
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      let v = 0;
      if (use0) {
        const cc = c + oc0, rr = r + or0;
        v += w00 * cellValue(f0, cc, rr) + w01 * cellValue(f0, cc + 1, rr)
          + w10 * cellValue(f0, cc, rr + 1) + w11 * cellValue(f0, cc + 1, rr + 1);
      }
      if (use1) {
        const cc = c + oc1, rr = r + or1;
        v += u00 * cellValue(f1, cc, rr) + u01 * cellValue(f1, cc + 1, rr)
          + u10 * cellValue(f1, cc, rr + 1) + u11 * cellValue(f1, cc + 1, rr + 1);
      }
      out[r * COLS + c] = v;
    }
  }
}

/** True when tMs lies after the newest measured frame. */
export function isForecast(s: RadarSeries, tMs: number): boolean {
  return tMs > s.analysisMs;
}

/** Splits a rate (mm/h) into rain and snow by the snow model's wet-bulb rule. */
export function precipKind(rate: number, wetBulbC: number): { rain: number; snow: number } {
  const share = snowShare(wetBulbC);
  return { rain: rate * (1 - share), snow: rate * share };
}
