/**
 * The display frame: the snow model's result as the renderer and the snow card read it. One RGBA8 texel per snow cell,
 * row 0 the north edge, column 0 the west edge (the snow grid's own order, index iz · w + ix). A channel's code v stands
 * for the quantity q = (v / 255)² · MAX:
 *   R natural water content (MAX 2000 mm), G piste water content (MAX 2000 mm; equal to R off the pistes),
 *   B new-snow depth of the last 48 h (MAX 1000 mm), A natural depth (MAX 8000 mm).
 * Encoding rounds up for q > 0, so a cell with any snow never encodes as 0; values above MAX clamp to 255.
 *
 * Also the frame times (now, then every 00, 06, 12, 18 UTC up to the end of the forecast, at most FRAME_DAYS ahead) and
 * the pair of frames to mix for a time.
 */
import { DataError } from '../data/load';
import type { SnowFields } from './engine';

export const FRAME_MAX = { sweMm: 2000, freshMm: 1000, depthMm: 8000 } as const;
/** Hours between forecast frames, on whole UTC hours that are a multiple of it. */
export const FRAME_STEP_H = 6;
/** How far ahead of now the frames reach, at most. */
export const FRAME_DAYS = 7;

const MINUTE = 60_000;
const STEP_MS = FRAME_STEP_H * 3_600_000;
const MAX_FRAMES = 1 + (FRAME_DAYS * 24) / FRAME_STEP_H;

export interface SnowFrame {
  /** Epoch ms the frame shows. */
  at: number;
  w: number; h: number;
  /** w · h · 4 bytes, RGBA per cell, row 0 north, column 0 west. */
  rgba: Uint8Array;
}

export interface FrameSample { sweMm: number; pisteSweMm: number; freshMm: number; depthMm: number }

/** The code for quantity q of a channel whose full scale is max: 0 for q ≤ 0, else ⌈√(q / max) · 255⌉, at least 1, at most 255. */
export function encodeValue(q: number, max: number): number {
  if (!(q > 0)) return 0;
  return Math.min(255, Math.max(1, Math.ceil(Math.sqrt(q / max) * 255)));
}

/** The quantity code v stands for: (v / 255)² · max. */
export function decodeValue(v: number, max: number): number {
  const u = v / 255;
  return u * u * max;
}

/** Encodes fields into a frame; copies `at`. Reuses `out` when given, which must be w · h · 4 bytes (else DataError). */
export function encodeFrame(f: SnowFields, out?: Uint8Array): SnowFrame {
  const n = f.w * f.h;
  if (out && out.length !== n * 4) {
    throw new DataError(`snow frame: buffer of ${out.length} bytes, expected ${n * 4} (${f.w} × ${f.h} × 4)`);
  }
  const rgba = out ?? new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    rgba[o] = encodeValue(f.sweMm[i], FRAME_MAX.sweMm);
    rgba[o + 1] = encodeValue(f.pisteSweMm[i], FRAME_MAX.sweMm);
    rgba[o + 2] = encodeValue(f.freshMm[i], FRAME_MAX.freshMm);
    rgba[o + 3] = encodeValue(f.depthMm[i], FRAME_MAX.depthMm);
  }
  return { at: f.at, w: f.w, h: f.h, rgba };
}

/**
 * The quantities of one cell. ix, iz in cell units (cell (c, r) spans [c, c + 1) × [r, r + 1)): the cell that holds the
 * point, clamped to the grid.
 */
export function sampleFrame(fr: SnowFrame, ix: number, iz: number): FrameSample {
  const c = Math.min(fr.w - 1, Math.max(0, Math.floor(ix)));
  const r = Math.min(fr.h - 1, Math.max(0, Math.floor(iz)));
  const o = (r * fr.w + c) * 4;
  const px = fr.rgba;
  return {
    sweMm: decodeValue(px[o], FRAME_MAX.sweMm),
    pisteSweMm: decodeValue(px[o + 1], FRAME_MAX.sweMm),
    freshMm: decodeValue(px[o + 2], FRAME_MAX.freshMm),
    depthMm: decodeValue(px[o + 3], FRAME_MAX.depthMm),
  };
}

/**
 * The times to show: now floored to the minute, then every whole 00, 06, 12, 18 UTC strictly after it and not after
 * forecastEndMs nor FRAME_DAYS after now. At most 1 + FRAME_DAYS · 4 = 29 times, ascending; just [now] when the forecast
 * ends before the next one.
 */
export function frameTimes(nowMs: number, forecastEndMs: number): number[] {
  const now = Math.floor(nowMs / MINUTE) * MINUTE;
  const end = Math.min(forecastEndMs, now + FRAME_DAYS * 24 * 3_600_000);
  const times = [now];
  for (let t = (Math.floor(now / STEP_MS) + 1) * STEP_MS; t <= end && times.length < MAX_FRAMES; t += STEP_MS) times.push(t);
  return times;
}

/**
 * The two frames around t and the mix (0 = a, 1 = b); t outside the range clamps to the first or last frame. Frames are
 * in ascending time. One frame gives { a: 0, b: 0, mix: 0 }; none throws DataError.
 */
export function bracket(frames: readonly SnowFrame[], tMs: number): { a: number; b: number; mix: number } {
  const n = frames.length;
  if (n === 0) throw new DataError('snow frames: none to show');
  if (!(tMs >= frames[0].at)) return { a: 0, b: 0, mix: 0 };
  for (let a = 0; a < n - 1; a++) {
    const t0 = frames[a].at;
    const t1 = frames[a + 1].at;
    if (tMs < t1) return { a, b: a + 1, mix: (tMs - t0) / (t1 - t0) };
  }
  return { a: n - 1, b: n - 1, mix: 0 };
}
