/**
 * Correction of the modelled snowpack by measured snow depths. At each correcting station with a reading in the hour
 * ending at the correction's time, the model's snow at that station (a flat, open point at the station's height, run
 * beside the grid with the same weather) is compared with the reading; the result is a factor on the SWE and an
 * addition (or, for thin snow, a removal) of SWE, per station height. Between stations both are linear in height;
 * beyond the lowest and the highest they fade to none over P.correctFadeM, so the correction has no step anywhere.
 * Applying it brings a station's own point to the measured depth.
 *
 * A reading is applied once, at its own time: a correction never looks back further than the hour ending at `at`.
 * Readings arrive late (the daily ones by about a day), so the engine applies them by going back to a saved state at
 * the reading's time and running forward again, as far back as replayHorizonH allows.
 */
import { DataError } from '../data/load';
import type { SnowGrid } from './grid';
import type { SnowState } from './model';
import { STATIONS, type Reading } from './observations';
import { P } from './params';
import { addSnow, depthM, steepCapM, type Cell } from './point';

const HOUR = 3_600_000;

/**
 * A correction at time `at`: per station height (sorted by height, at most one per metre), the factor on the SWE and
 * the SWE (mm) added after it; a negative addition removes thin snow (never below none).
 */
export interface Correction { at: number; points: { elev: number; factor: number; addMm: number; station: string }[] }

/**
 * How far back (h) the engine may re-run to apply a reading of `station` that arrives late: P.correctMaxAgeDailyH for a
 * daily station, P.correctMaxAgeHourlyH for an hourly one; null for a station that does not correct.
 */
export function replayHorizonH(station: string): number | null {
  const info = STATIONS[station];
  if (!info || info.use !== 'correct') return null;
  return info.kind === 'daily' ? P.correctMaxAgeDailyH : P.correctMaxAgeHourlyH;
}

/**
 * The change at one station: measured depth `mCm` (cm) against the model point `cell`. With model depth d and SWE s
 * (m the reading in m):
 * - d > m (the model has too much): s ≥ P.correctFactorMinSwe, factor m / d; thin snow, the excess s·(1 − m / d) is
 *   removed as a negative addition (so thin, light model snow is removed at the station even under a reading of 0,
 *   without a factor of 0 spreading to the deep snow above);
 * - d < m: s ≥ P.correctFactorMinSwe, factor m / d (at most P.correctFactorMax); thin snow, the missing depth
 *   (m − d) as snow of P.correctAddRho: none for readings under P.correctAddFromCm, growing linearly to all of it at
 *   P.correctAddMinCm and above.
 * The station ends at m (but for the factor's cap and the ramp of the addition), and the change is continuous in the
 * reading. A point with factor 1 and nothing added (little snow measured and no more modelled) still keeps another
 * station's addition from spreading to its height: a station that measures no snow is not given snow.
 */
function stationChange(mCm: number, cell: Cell): { factor: number; addMm: number } {
  const m = mCm / 100;
  const s = cell.swe > 0 ? cell.swe : 0;
  const d = s > 0 ? depthM(cell) : 0;
  if (d > m) return s >= P.correctFactorMinSwe ? { factor: m / d, addMm: 0 } : { factor: 1, addMm: -s * (1 - m / d) };
  if (d === m) return { factor: 1, addMm: 0 };
  if (s >= P.correctFactorMinSwe) return { factor: Math.min(P.correctFactorMax, m / d), addMm: 0 };
  const ramp = Math.min(1, Math.max(0, (mCm - P.correctAddFromCm) / (P.correctAddMinCm - P.correctAddFromCm)));
  return { factor: 1, addMm: (m - d) * P.correctAddRho * ramp };
}

/**
 * The correction at time `at` from `readings`, or null when no station gives one. A correcting station (STATIONS, use
 * 'correct') takes part with its newest reading in the hour ending at `at` (at − 1 h < reading time ≤ at), if the
 * reading is a finite depth ≥ 0 and `modelAtStation` has a point for it; the change is stationChange's. Readings before
 * that hour are not used again: each was applied at its own time. Two stations at the same height (within 1 m) give one
 * point, the one with the newer reading (on a tie, the first station key). When every point changes nothing, the
 * result is null.
 */
export function correctionFor(readings: Reading[], modelAtStation: (station: string, at: number) => Cell | null, at: number):
  Correction | null {
  const found: { elev: number; factor: number; addMm: number; station: string; readAt: number }[] = [];
  for (const [station, info] of Object.entries(STATIONS)) {
    if (info.use !== 'correct') continue;
    let newest: Reading | null = null;
    for (const r of readings) {
      if (r.station !== station || !(r.at <= at && r.at > at - HOUR)) continue;
      if (!(Number.isFinite(r.depthCm) && r.depthCm >= 0)) continue;
      if (!newest || r.at > newest.at) newest = r;
    }
    if (!newest) continue;
    const cell = modelAtStation(station, at);
    if (!cell || !(Number.isFinite(cell.swe) && Number.isFinite(cell.rho))) continue;
    const { factor, addMm } = stationChange(newest.depthCm, cell);
    if (!(Number.isFinite(factor) && factor >= 0 && Number.isFinite(addMm))) continue;
    found.push({ elev: info.elev, factor, addMm, station, readAt: newest.at });
  }
  found.sort((a, b) => a.elev - b.elev || b.readAt - a.readAt || (a.station < b.station ? -1 : 1));
  const points: Correction['points'] = [];
  for (const p of found) {
    if (points.length > 0 && p.elev - points[points.length - 1].elev < 1) continue;
    points.push({ elev: p.elev, factor: p.factor, addMm: p.addMm, station: p.station });
  }
  if (points.every((p) => p.factor === 1 && p.addMm === 0)) return null;
  return { at, points };
}

/**
 * The factor and the addition (mm SWE) of `c` at height `elev` (m): linear in height between its points; beyond the
 * lowest and the highest point, fading linearly from that point's values to none (factor 1, nothing added) over
 * P.correctFadeM. The plan holds them there instead; but a correction made every day at the valley stations, held
 * without end, multiplies day after day at heights no station brings back to a measurement: in the recorded season the
 * daily factors at Grainau-Eibsee (1008 m), held up to 2420 m, made 157 cm there by 4 December where 38 cm were measured.
 * A height that is not a number gets no correction.
 */
export function correctionAt(c: Correction, elev: number): { factor: number; addMm: number } {
  const pts = c.points;
  if (pts.length === 0 || !Number.isFinite(elev)) return { factor: 1, addMm: 0 };
  const first = pts[0];
  const last = pts[pts.length - 1];
  const faded = (p: Correction['points'][number], beyond: number) => {
    const w = Math.max(0, 1 - beyond / P.correctFadeM);
    return { factor: 1 + (p.factor - 1) * w, addMm: p.addMm * w };
  };
  if (elev <= first.elev) return faded(first, first.elev - elev);
  if (elev >= last.elev) return faded(last, elev - last.elev);
  let k = 1;
  while (pts[k].elev < elev) k++;
  const a = pts[k - 1];
  const b = pts[k];
  const w = (elev - a.elev) / (b.elev - a.elev);
  return { factor: a.factor + (b.factor - a.factor) * w, addMm: a.addMm + (b.addMm - a.addMm) * w };
}

const CELL: Cell = { swe: 0, rho: P.rhoEmpty, albedo: P.albedoFresh };

/** `CELL` changed by `mm` of SWE: snow of P.correctAddRho added, or SWE removed at the snow's own density. */
function changeCell(mm: number): void {
  if (mm > 0) addSnow(CELL, mm, P.correctAddRho);
  else CELL.swe += mm;
  if (!(CELL.swe > 0)) { CELL.swe = 0; CELL.rho = P.rhoEmpty; CELL.albedo = P.albedoFresh; }
}

/**
 * Applies `c` to every cell of `s` on grid `g`, in place, by the cell's height (a cell whose height is not a number is
 * left alone).
 * - The natural snowpack: SWE × the factor (density and albedo kept), then the addition × (1 − P.forestSnowHeld·forest)
 *   — added as snow of P.correctAddRho, or, negative, removed — then the steep-ground depth cap. A snowpack brought to
 *   nothing is emptied.
 * - The piste snowpack (groomed, with any machine snow) is not what a station measures, so it is not scaled: it gets
 *   the same absolute change of SWE as open natural snow of this cell, SWE·(factor − 1) + the addition, floored at
 *   none. Where that change is a loss and would leave the piste shallower than the natural snow beside it, the piste
 *   keeps that depth (at its own density; never more than it had).
 * `fresh` is left alone: the correction is not snowfall. Throws RangeError when the state does not fit the grid, and
 * DataError when a point is not finite, a factor is negative, or the points are not sorted by height, one per metre.
 */
export function applyCorrection(g: SnowGrid, s: SnowState, c: Correction): void {
  const n = g.w * g.h;
  for (const key of ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP'] as const) {
    if (s[key].length !== n) throw new RangeError(`snow state: ${key} has ${s[key].length} cells, the grid ${n}`);
  }
  for (let k = 0; k < c.points.length; k++) {
    const p = c.points[k];
    if (!(Number.isFinite(p.elev) && p.factor >= 0 && Number.isFinite(p.factor) && Number.isFinite(p.addMm))) {
      throw new DataError(`snow correction: point ${p.station} is ${JSON.stringify(p)}`);
    }
    if (k > 0 && !(p.elev - c.points[k - 1].elev >= 1)) {
      throw new DataError(`snow correction: point ${p.station} at ${p.elev} m follows ${c.points[k - 1].elev} m; points must rise by ≥ 1 m`);
    }
  }
  const { swe, rho, albedo, sweP, rhoP, albedoP } = s;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(g.elev[i])) continue;
    const { factor, addMm } = correctionAt(c, g.elev[i]);
    if (factor === 1 && addMm === 0) continue;

    const swe0 = swe[i];
    CELL.swe = swe0 * factor;
    CELL.rho = rho[i];
    CELL.albedo = albedo[i];
    if (!(CELL.swe > 0)) { CELL.swe = 0; CELL.rho = P.rhoEmpty; CELL.albedo = P.albedoFresh; }
    changeCell(addMm * (1 - P.forestSnowHeld * g.forest[i]));
    const keep = steepCapM(g.slope[i]) * CELL.rho;
    if (CELL.swe > keep) CELL.swe = keep;
    swe[i] = CELL.swe;
    rho[i] = CELL.rho;
    albedo[i] = CELL.albedo;
    const natDepth = CELL.swe > 0 ? CELL.swe / CELL.rho : 0;

    if (g.piste[i] > 0) {
      const change = swe0 * (factor - 1) + addMm;
      const before = sweP[i];
      const rhoBefore = rhoP[i];
      const albedoBefore = albedoP[i];
      CELL.swe = before;
      CELL.rho = rhoBefore;
      CELL.albedo = albedoBefore;
      changeCell(change);
      if (change < 0 && before > 0 && (CELL.swe > 0 ? CELL.swe / CELL.rho : 0) < natDepth) {
        CELL.rho = rhoBefore;
        CELL.albedo = albedoBefore;
        CELL.swe = Math.min(before, natDepth * rhoBefore);
      }
      sweP[i] = CELL.swe;
      rhoP[i] = CELL.rho;
      albedoP[i] = CELL.albedo;
    }
  }
}
