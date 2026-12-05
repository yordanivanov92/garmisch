/**
 * Correction of the modelled snowpack by measured snow depths. At each correcting station with a fresh reading, the
 * model's snow at that station (a flat, open point at the station's height, run beside the grid with the same weather)
 * is compared with the reading; the result is a factor on the SWE and an addition of SWE, per station height. Between
 * stations both are linear in height; beyond the lowest and the highest they fade to none over CORRECT.fadeM, so the
 * correction has no step anywhere. Applying it scales every snowpack by the factor and adds the addition, so a
 * station's own point ends at the measured depth.
 */
import type { SnowGrid } from './grid';
import type { SnowState } from './model';
import { STATIONS, type Reading } from './observations';
import { P } from './params';
import { addSnow, depthM, steepCapM, type Cell } from './point';

const HOUR = 3_600_000;

/** The numbers of the correction, as named in the plan (Task 4). */
export const CORRECT = Object.freeze({
  /** Oldest (h) a daily reading may be to correct the model. */
  maxAgeDailyH: 30,
  /** Oldest (h) an hourly reading may be to correct the model. */
  maxAgeHourlyH: 3,
  /** Model SWE (mm) at a station from which it is corrected by a factor (measured / model depth). */
  factorMinSwe: 20,
  /** Largest correction factor. */
  factorMax: 4,
  /** Reading (cm) from which snow the model lacks at a station is added. */
  addMinCm: 5,
  /** Density (kg/m³) of the snow the correction adds. */
  addRho: 250,
  /**
   * Height (m) over which the correction fades to none beyond the lowest and the highest station that gives one. Not
   * in the plan (it holds the correction there): see correctionAt.
   */
  fadeM: 500,
});

/** A correction at time `at`: per station height, the factor on the SWE and the SWE (mm) added after it. */
export interface Correction { at: number; points: { elev: number; factor: number; addMm: number; station: string }[] }

/**
 * The correction at time `at` from `readings`, or null when no station gives one. A correcting station (STATIONS, use
 * 'correct') takes part with its newest reading at or before `at`, if that is at most CORRECT.maxAgeDailyH (daily) or
 * CORRECT.maxAgeHourlyH (hourly) old and `modelAtStation` has a point for it. With measured depth m and the point's
 * SWE s and depth d:
 * - s ≥ CORRECT.factorMinSwe: factor m / d (at most CORRECT.factorMax), nothing added;
 * - otherwise, m ≥ CORRECT.addMinCm: the missing depth is added as snow of CORRECT.addRho, (m − d)·ρ mm, with factor
 *   1; where the thin model snow is deeper than the reading, factor m / d and nothing added. Either way the station
 *   ends at m. (For d = 0 the addition is m·ρ − s, as the plan has it.)
 * - otherwise (little snow measured and modelled): factor 1, nothing added. This point changes nothing at its own
 *   height but keeps another station's addition from spreading to it: a station that measures no snow is not given snow.
 * Two stations at the same height (within 1 m) give one point, the one with the newer reading. When every point
 * changes nothing, the result is null.
 */
export function correctionFor(readings: Reading[], modelAtStation: (station: string, at: number) => Cell | null, at: number):
  Correction | null {
  const found: { elev: number; factor: number; addMm: number; station: string; readAt: number }[] = [];
  for (const [station, info] of Object.entries(STATIONS)) {
    if (info.use !== 'correct') continue;
    let newest: Reading | null = null;
    for (const r of readings) if (r.station === station && r.at <= at && (!newest || r.at > newest.at)) newest = r;
    if (!newest) continue;
    const maxAgeH = info.kind === 'daily' ? CORRECT.maxAgeDailyH : CORRECT.maxAgeHourlyH;
    if (at - newest.at > maxAgeH * HOUR) continue;
    const cell = modelAtStation(station, at);
    if (!cell) continue;
    const m = newest.depthCm / 100;
    const d = cell.swe > 0 ? depthM(cell) : 0;
    let factor = 1;
    let addMm = 0;
    if (cell.swe >= CORRECT.factorMinSwe) {
      factor = Math.min(CORRECT.factorMax, m / d);
    } else if (newest.depthCm >= CORRECT.addMinCm) {
      if (d > m) factor = m / d;
      else addMm = (m - d) * CORRECT.addRho;
    }
    if (!(Number.isFinite(factor) && Number.isFinite(addMm))) continue;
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
 * CORRECT.fadeM. The plan holds them there instead; but a correction made every day at the valley stations, held
 * without end, multiplies day after day at heights no station brings back to a measurement: in the recorded season the
 * daily factors at Grainau-Eibsee (1008 m), held up to 2420 m, made 157 cm there by 4 December where 38 cm were measured.
 */
export function correctionAt(c: Correction, elev: number): { factor: number; addMm: number } {
  const pts = c.points;
  if (pts.length === 0) return { factor: 1, addMm: 0 };
  const first = pts[0];
  const last = pts[pts.length - 1];
  const faded = (p: Correction['points'][number], beyond: number) => {
    const w = Math.max(0, 1 - beyond / CORRECT.fadeM);
    return { factor: 1 + (p.factor - 1) * w, addMm: p.addMm * w };
  };
  if (!(elev > first.elev)) return faded(first, first.elev - elev);
  if (elev >= last.elev) return faded(last, elev - last.elev);
  let k = 1;
  while (pts[k].elev < elev) k++;
  const a = pts[k - 1];
  const b = pts[k];
  const w = (elev - a.elev) / (b.elev - a.elev);
  return { factor: a.factor + (b.factor - a.factor) * w, addMm: a.addMm + (b.addMm - a.addMm) * w };
}

const CELL: Cell = { swe: 0, rho: P.rhoEmpty, albedo: P.albedoFresh };

/**
 * Applies `c` to every cell of `s` on grid `g`, in place, by the cell's height: both snowpacks' SWE × the factor
 * (density and albedo kept; a snowpack scaled to nothing is emptied), then the addition as snow of CORRECT.addRho —
 * off piste × (1 − P.forestSnowHeld·forest), as snowfall, on piste in full — then off piste the steep-ground depth cap.
 * The piste snowpack therefore keeps at least its lead over the snow around it. `fresh` is left alone: the correction is
 * not snowfall. Throws RangeError when the state does not fit the grid or the correction is not finite.
 */
export function applyCorrection(g: SnowGrid, s: SnowState, c: Correction): void {
  const n = g.w * g.h;
  for (const key of ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP'] as const) {
    if (s[key].length !== n) throw new RangeError(`snow state: ${key} has ${s[key].length} cells, the grid ${n}`);
  }
  for (const p of c.points) {
    if (!(Number.isFinite(p.elev) && p.factor >= 0 && Number.isFinite(p.factor) && p.addMm >= 0 && Number.isFinite(p.addMm))) {
      throw new RangeError(`snow correction: point ${p.station} is ${JSON.stringify(p)}`);
    }
  }
  const { swe, rho, albedo, sweP, rhoP, albedoP } = s;
  for (let i = 0; i < n; i++) {
    const { factor, addMm } = correctionAt(c, g.elev[i]);

    CELL.swe = swe[i] * factor;
    CELL.rho = rho[i];
    CELL.albedo = albedo[i];
    if (!(CELL.swe > 0)) { CELL.swe = 0; CELL.rho = P.rhoEmpty; CELL.albedo = P.albedoFresh; }
    addSnow(CELL, addMm * (1 - P.forestSnowHeld * g.forest[i]), CORRECT.addRho);
    const keep = steepCapM(g.slope[i]) * CELL.rho;
    if (CELL.swe > keep) CELL.swe = keep;
    swe[i] = CELL.swe;
    rho[i] = CELL.rho;
    albedo[i] = CELL.albedo;

    if (g.piste[i] > 0) {
      CELL.swe = sweP[i] * factor;
      CELL.rho = rhoP[i];
      CELL.albedo = albedoP[i];
      if (!(CELL.swe > 0)) { CELL.swe = 0; CELL.rho = P.rhoEmpty; CELL.albedo = P.albedoFresh; }
      addSnow(CELL, addMm, CORRECT.addRho);
      sweP[i] = CELL.swe;
      rhoP[i] = CELL.rho;
      albedoP[i] = CELL.albedo;
    }
  }
}
