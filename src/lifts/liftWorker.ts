/**
 * The lifts' worker: fits every lift to its stations' buildings and the ground and corrects its heights (profile.ts
 * drawnLift), off the page's thread, so that the work (of the order of a second in all) never holds a frame. It answers
 * lift by lift, as each is done, and then once more with `done`.
 *
 * It gets the ground as windows of the logic grid, one round each lift (groundWindows), handed over rather than copied:
 * the whole grid (10 MB on the real map) would take the page some 15 ms to send. A lift reads the ground only within
 * WINDOW_MARGIN_M of its line; a read outside its window throws, and the page then fits the rest itself.
 */
import type { Lift, MapMeta } from '../data/formats';
import { patchGround, type GroundPatch } from './drawnGround';
import { drawnLift, type CarrierShape } from './profile';
import type { Edge, HouseShape, StationFit } from './stations';

/** A lift to fit: its stations' buildings (by end, null: none), the other buildings near each, its carriers' shapes. */
export interface FitJob {
  lift: Lift; houses: (HouseShape | null)[]; others: HouseShape[][]; carriers: CarrierShape[]; edges: (Edge | null)[];
}
/** A window of the logic grid: its columns i … i + w − 1 and rows j … j + h − 1, row-major. */
export interface GroundWindow { i: number; j: number; w: number; h: number; data: Uint16Array }
/**
 * The map's size, and the lifts with their windows of the logic grid (the ground they are fitted to), by index; and the
 * terrain as drawn round the stations (drawnGround.ts), which their carriers clear too.
 */
export interface FitRequest { meta: MapMeta; windows: GroundWindow[]; patches: GroundPatch[]; jobs: FitJob[] }
/** A station's fit as sent back: its building as whether it has one (the page has its shape). */
export type SentFit = Omit<StationFit, 'house'> & { house: boolean };
export type FitReply =
  | { index: number; lift: Lift; fits: SentFit[]; ms: number }
  | { done: true; ms: number }
  | { error: string };

/** One lift's fit, as sent back. */
export function fitJob(job: FitJob, ground: (x: number, z: number) => number, drawn?: (x: number, z: number) => number): { lift: Lift; fits: SentFit[] } {
  const { lift, fits } = drawnLift(job.lift, job.houses, ground, job.carriers, job.others, job.edges, drawn);
  return { lift, fits: fits.map((f) => ({ ...f, house: f.house !== null })) };
}

/** How far from its line (supports and stations) a lift reads the ground at most, with room to spare (m). */
export const WINDOW_MARGIN_M = 300;

/** Each lift's window of the logic grid (meta, logic): round its supports, WINDOW_MARGIN_M wide, and the cells next. */
export function groundWindows(meta: MapMeta, logic: Uint16Array, lifts: readonly Lift[]): GroundWindow[] {
  const { W, H, mPerPx } = meta;
  const col = (x: number) => (x + (W * mPerPx) / 2) / mPerPx - 0.5;
  const row = (z: number) => (z + (H * mPerPx) / 2) / mPerPx - 0.5;
  return lifts.map((lift) => {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const s of lift.supports) {
      x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); z0 = Math.min(z0, s.z); z1 = Math.max(z1, s.z);
    }
    const i = Math.max(0, Math.floor(col(x0 - WINDOW_MARGIN_M)));
    const j = Math.max(0, Math.floor(row(z0 - WINDOW_MARGIN_M)));
    const w = Math.min(W - 1, Math.ceil(col(x1 + WINDOW_MARGIN_M)) + 1) - i + 1;
    const h = Math.min(H - 1, Math.ceil(row(z1 + WINDOW_MARGIN_M)) + 1) - j + 1;
    const data = new Uint16Array(w * h);
    for (let r = 0; r < h; r++) data.set(logic.subarray((j + r) * W + i, (j + r) * W + i + w), r * w);
    return { i, j, w, h, data };
  });
}

/**
 * The ground at (x, z) from a window of the logic grid: the logic grid's height there exactly (as Heightfield.heightAt
 * reads it, clamped to the map's edge samples outside it). Throws where it would need a cell outside the window.
 */
export function windowedGround(meta: MapMeta, g: GroundWindow): (x: number, z: number) => number {
  const { W, H, mPerPx } = meta;
  const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
  const cell = (ci: number, cj: number) => {
    const a = clamp(ci, 0, W - 1) - g.i;
    const b = clamp(cj, 0, H - 1) - g.j;
    if (a < 0 || b < 0 || a >= g.w || b >= g.h) throw new Error(`the ground read outside its lift's window, at cell ${ci}, ${cj}`);
    return g.data[b * g.w + a] / 10;
  };
  return (x, z) => {
    const fx = clamp((x + (W * mPerPx) / 2) / mPerPx - 0.5, 0, W - 1);
    const fz = clamp((z + (H * mPerPx) / 2) / mPerPx - 0.5, 0, H - 1);
    const i0 = Math.floor(fx);
    const j0 = Math.floor(fz);
    const tx = fx - i0;
    const tz = fz - j0;
    const h00 = cell(i0, j0);
    const h10 = cell(i0 + 1, j0);
    const h01 = cell(i0, j0 + 1);
    const h11 = cell(i0 + 1, j0 + 1);
    const top = h00 + (h10 - h00) * tx;
    const bottom = h01 + (h11 - h01) * tx;
    return top + (bottom - top) * tz;
  };
}

interface WorkerScope {
  onmessage: ((e: MessageEvent<FitRequest>) => void) | null;
  postMessage(msg: FitReply): void;
}

if (typeof self !== 'undefined' && typeof window === 'undefined') {
  const scope = self as unknown as WorkerScope;
  scope.onmessage = (e) => {
    const t0 = performance.now();
    try {
      const { meta, windows, patches, jobs } = e.data;
      const drawn = patchGround(patches);
      jobs.forEach((job, index) => {
        const t = performance.now();
        scope.postMessage({ index, ...fitJob(job, windowedGround(meta, windows[index]), drawn), ms: performance.now() - t });
      });
      scope.postMessage({ done: true, ms: performance.now() - t0 });
    } catch (err) {
      scope.postMessage({ error: (err as Error).message });
    }
  };
}
