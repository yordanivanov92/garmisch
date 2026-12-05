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
import { directGain, directHorizontalLine, sunAt, type Sun } from './solar';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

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
 * The change at one station: measured depth `mCm` (cm) against the model point `cell`, with model depth d, model SWE s
 * and the reading m (in m). Two rules, both bringing the station to m:
 * - thin snow, in millimetres: where the model has too much (d > m), the excess s·(1 − m / d) is removed as a negative
 *   addition, which acts only near the station (correctionAt); where it has too little, the missing depth (m − d) is
 *   added as snow of P.correctAddRho. A station that reads 3 cm over bare model ground gets 3 cm.
 * - deeper snow, by a factor m / d on the SWE (at most P.correctFactorMax, so a large rise may stop short of m).
 * The factor rule takes over from the millimetre rule linearly as s goes from P.correctFactorMinSwe to
 * P.correctFactorFullSwe: factor 1 + β·(F − 1) and addition (1 − β)·A, which still ends at m at the station, and makes
 * the change continuous in the model's SWE as well as in the reading. Where d = m nothing changes. A point with factor 1
 * and nothing added (no snow measured and none modelled) still keeps another station's addition from spreading to its
 * height: a station that measures no snow is not given snow.
 */
function stationChange(mCm: number, cell: Cell): { factor: number; addMm: number } {
  const m = mCm / 100;
  const s = cell.swe > 0 ? cell.swe : 0;
  const d = s > 0 ? depthM(cell) : 0;
  if (d === m) return { factor: 1, addMm: 0 };
  const beta = Math.min(1, Math.max(0, (s - P.correctFactorMinSwe) / (P.correctFactorFullSwe - P.correctFactorMinSwe)));
  const addMm = d > m ? -s * (1 - m / d) : (m - d) * P.correctAddRho;
  const factor = beta > 0 ? Math.min(P.correctFactorMax, m / d) : 1;
  const add = (1 - beta) * addMm;
  return { factor: 1 + beta * (factor - 1), addMm: add === 0 ? 0 : add };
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

/** 1 at 0, falling C¹-smoothly to 0 at 1 and beyond: 1 − smoothstep(u). */
const smoothFade = (u: number): number => (u >= 1 ? 0 : u <= 0 ? 1 : 1 - u * u * (3 - 2 * u));

/**
 * The factor and the addition (mm SWE) of `c` at height `elev` (m).
 * - The factor and the positive additions: linear in height between the points; beyond the lowest and the highest
 *   point, fading linearly from that point's values to none (factor 1, nothing added) over P.correctFadeM. The plan
 *   holds them there instead; but a correction made every day at the valley stations, held without end, multiplies day
 *   after day at heights no station brings back to a measurement: in the recorded season the daily factors at
 *   Grainau-Eibsee (1008 m), held up to 2420 m, made 157 cm there by 4 December where 38 cm were measured.
 * - A removal (negative addition, thin snow the model has and the station has not) acts only near its station: towards
 *   a neighbouring point at most P.correctFadeM away it falls linearly to none at that point, as the additions; on a
 *   side with no point that close it falls C¹-smoothly to none at P.correctFadeM from its station. A thin cover the
 *   model has between two stations far apart is left alone.
 * A height that is not a number gets no correction.
 */
export function correctionAt(c: Correction, elev: number): { factor: number; addMm: number } {
  const pts = c.points;
  if (pts.length === 0 || !Number.isFinite(elev)) return { factor: 1, addMm: 0 };
  const n = pts.length;
  const fade = P.correctFadeM;
  let factor: number;
  let add: number;
  if (elev <= pts[0].elev) {
    const w = Math.max(0, 1 - (pts[0].elev - elev) / fade);
    factor = 1 + (pts[0].factor - 1) * w;
    add = Math.max(0, pts[0].addMm) * w;
  } else if (elev >= pts[n - 1].elev) {
    const w = Math.max(0, 1 - (elev - pts[n - 1].elev) / fade);
    factor = 1 + (pts[n - 1].factor - 1) * w;
    add = Math.max(0, pts[n - 1].addMm) * w;
  } else {
    let k = 1;
    while (pts[k].elev < elev) k++;
    const a = pts[k - 1];
    const b = pts[k];
    const w = (elev - a.elev) / (b.elev - a.elev);
    factor = a.factor + (b.factor - a.factor) * w;
    add = Math.max(0, a.addMm) + (Math.max(0, b.addMm) - Math.max(0, a.addMm)) * w;
  }
  for (let k = 0; k < n; k++) {
    const p = pts[k];
    if (!(p.addMm < 0)) continue;
    const below = elev < p.elev;
    const dist = Math.abs(elev - p.elev);
    const next = below ? (k > 0 ? pts[k - 1] : null) : (k < n - 1 ? pts[k + 1] : null);
    const gap = next ? Math.abs(next.elev - p.elev) : Infinity;
    const w = gap <= fade ? Math.max(0, 1 - dist / gap) : smoothFade(dist / fade);
    add += p.addMm * w;
  }
  return { factor, addMm: add };
}

/**
 * Recent snowfall (mm SWE, SnowState.fresh) above which a cell counts as having new snow: where the engine starts to show
 * it (SnowFields.freshMm, P.freshTraceFromMm at P.freshShowRho). `fresh` decays without end, so after a season's first
 * snowfall it stays above 0 for months; above a trace, it means snow of the last days.
 */
const FRESH_MM = (P.freshTraceFromMm * P.freshShowRho) / 1000;

/** One UTC day of sunnierThanFlat on one grid: the day's hours with the sun up, and each cell's answer (−1: not asked). */
interface SunnyDay { day: number; suns: Sun[]; base: number[]; perM: number[]; sunny: Int8Array }

/** Days kept per grid: a re-run over the daily replay horizon touches at most this many UTC days. */
const SUNNY_DAYS = Math.ceil(P.correctMaxAgeDailyH / 24) + 1;
/** Per grid, its most recently used days, newest first (the grid must not change after its first correction). */
const sunnyDaysByGrid = new WeakMap<SnowGrid, SunnyDay[]>();

/** The SunnyDay of `g` for the UTC day starting at `day`, kept or new. */
function sunnyDay(g: SnowGrid, day: number): SunnyDay {
  let days = sunnyDaysByGrid.get(g);
  if (!days) sunnyDaysByGrid.set(g, days = []);
  const k = days.findIndex((d) => d.day === day);
  if (k >= 0) {
    const [d] = days.splice(k, 1);
    days.unshift(d);
    return d;
  }
  const d: SunnyDay = { day, suns: [], base: [], perM: [], sunny: new Int8Array(g.w * g.h).fill(-1) };
  for (let h = day; h < day + DAY; h += HOUR) {
    const sun = sunAt(h);
    if (!(sun.elevation > 0)) continue;
    const line = directHorizontalLine(sun.elevation);
    d.suns.push(sun);
    d.base.push(line.base);
    d.perM.push(line.perM);
  }
  days.unshift(d);
  if (days.length > SUNNY_DAYS) days.length = SUNNY_DAYS;
  return d;
}

/**
 * Whether cell i of `g` gets more clear-sky direct light over the day of `d` than flat open ground at its height. Each
 * hour's sun is taken at mid-hour (sunAt) and reaches the cell as the melt's does: through its horizon and onto its
 * slope (directGain), and under its forest by 1 − P.forestLightHeld·forest, as the natural snow's light. Flat open
 * ground with a clear horizon gets exactly as much. A cell is worked out when first asked and kept with its day (on the
 * real grid, all cells of a day cost about 70 ms here), so a day's corrections and the re-runs over it pay once, and
 * only for the cells that need it.
 */
function sunnierThanFlat(d: SunnyDay, g: SnowGrid, i: number): boolean {
  if (d.sunny[i] < 0) {
    const shade = 1 - P.forestLightHeld * g.forest[i];
    const elev = g.elev[i];
    let more = 0;
    for (let k = 0; k < d.suns.length; k++) {
      const gain = directGain(g, i, d.suns[k]) * shade;
      if (gain !== 1) more += (d.base[k] + d.perM[k] * elev) * (gain - 1);
    }
    d.sunny[i] = more > 0 ? 1 : 0;
  }
  return d.sunny[i] === 1;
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
 *   the same absolute change of SWE as open natural snow of this cell, SWE·(factor − 1) + the addition, but never a
 *   loss larger than the natural snow it has, floored at none. Where that would leave the piste with less water (SWE)
 *   than the natural snow beside it (a removal in a forest cell takes less from the natural snow), the piste gets the
 *   natural snow's SWE, keeping its own density and albedo (the natural snow's where it had none): pistes are compared
 *   with the snow beside them by water content, and never have less.
 * - Exposure: an addition (a station reads more than its bare or thinly covered point) goes onto a snowpack only if it
 *   already has snow (the piste's counts its natural snow too), or the cell has new snow (`fresh` above a trace,
 *   FRESH_MM), or its clear-sky direct light over the correction's UTC day is at most flat open ground's at its height
 *   (sunnierThanFlat): bare ground that sheds snow faster than the station's flat meadow stays bare, so a melt-out does
 *   not turn sunny slopes white each morning. Removals and the factor are not limited so.
 * `fresh` is left alone: the correction is not snowfall. Throws RangeError when the state does not fit the grid, and
 * DataError when a point is not finite, a factor is negative, or the points are not sorted by height, one per metre.
 */
export function applyCorrection(g: SnowGrid, s: SnowState, c: Correction): void {
  const n = g.w * g.h;
  for (const key of ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP', 'fresh'] as const) {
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
  const { swe, rho, albedo, sweP, rhoP, albedoP, fresh } = s;
  let today: SunnyDay | null = null;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(g.elev[i])) continue;
    const { factor, addMm } = correctionAt(c, g.elev[i]);
    if (factor === 1 && addMm === 0) continue;

    const swe0 = swe[i];
    const onPiste = g.piste[i] > 0;
    // Exposure (above): bare ground without new snow takes an addition only if it is not sunnier than flat open ground.
    let addNatural = addMm;
    if (addMm > 0 && !(swe0 > 0) && !(fresh[i] > FRESH_MM)) {
      today ??= sunnyDay(g, Math.floor(c.at / DAY) * DAY);
      if (sunnierThanFlat(today, g, i)) addNatural = 0;
    }
    const addPiste = addNatural === addMm || sweP[i] > 0 ? addMm : 0;

    CELL.swe = swe0 * factor;
    CELL.rho = rho[i];
    CELL.albedo = albedo[i];
    if (!(CELL.swe > 0)) { CELL.swe = 0; CELL.rho = P.rhoEmpty; CELL.albedo = P.albedoFresh; }
    changeCell(addNatural * (1 - P.forestSnowHeld * g.forest[i]));
    const keep = steepCapM(g.slope[i]) * CELL.rho;
    if (CELL.swe > keep) CELL.swe = keep;
    swe[i] = CELL.swe;
    rho[i] = CELL.rho;
    albedo[i] = CELL.albedo;
    const natSwe = CELL.swe;
    const natRho = CELL.rho;
    const natAlbedo = CELL.albedo;

    if (onPiste) {
      const change = Math.max(-swe0, swe0 * (factor - 1) + addPiste);
      const before = sweP[i];
      const rhoBefore = rhoP[i];
      const albedoBefore = albedoP[i];
      CELL.swe = before;
      CELL.rho = rhoBefore;
      CELL.albedo = albedoBefore;
      changeCell(change);
      if (CELL.swe < natSwe) {
        CELL.swe = natSwe;
        CELL.rho = before > 0 ? rhoBefore : natRho;
        CELL.albedo = before > 0 ? albedoBefore : natAlbedo;
      }
      sweP[i] = CELL.swe;
      rhoP[i] = CELL.rho;
      albedoP[i] = CELL.albedo;
    }
  }
}
