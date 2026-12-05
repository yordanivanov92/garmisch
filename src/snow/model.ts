/**
 * The grid runner: the snowpack of every cell of a SnowGrid, hour by hour, in typed arrays. Every cell carries a natural
 * snowpack (off piste: forest, steep ground) and, where the grid holds piste, a second, groomed one (no forest, no slope
 * cap, denser, a little less melt, and never more melt in an hour than the natural snowpack of its cell) that snow guns
 * add to. Each cell's hour depends only on that cell and the hour's
 * weather, so the order of cells does not matter.
 *
 * Within an hour, per cell: the stepCell sequence (point.ts) for the natural snowpack, then for the piste snowpack, then
 * snowmaking on the piste snowpack, then the recent-snowfall bookkeeping (`fresh`).
 *
 * What depends only on the hour and on height is computed once an hour: the sun, and tables every P.bandStepM metres
 * of the air temperature, the new-snow density, the wet-bulb (at each height's pressure) and the all-sky light factor,
 * which cells interpolate in (the precipitation factor likewise, once per grid). The tables' nodes sit at fixed heights,
 * so a cell's result does not depend on which other cells share its grid. A cell with no snow, no snowfall and no snow
 * guns running costs only the decay of its recent snowfall: no sun, settling or melt work. The hourly loop allocates
 * nothing. Snow guns run on cold, dry nights (the wet-bulb, the sun at mid-hour and the valley's precipitation decide)
 * and spread their snow over the cell's piste: a cell gets snowmaking / piste (at most 1) of the rate.
 */
import type { SnowGrid } from './grid';
import { P, VALLEY } from './params';
import {
  addSnow, newSnowDensity, settleColdFresh, settleColdLoad, snowShare, stepCell, wetBulbAt, type Cell, type HourAt, type Site,
} from './point';
import { lightOnCell, skyFactor, sunAt } from './solar';
import { lapse, type Forcing } from './weather';

const HOUR = 3_600_000;
const FRESH_DECAY = Math.exp(-1 / P.freshTauH);

export interface SnowState {
  /** Epoch ms of the next hour to compute. */
  hour: number;
  /** Off piste: SWE (mm), density (kg/m³), albedo. */
  swe: Float32Array; rho: Float32Array; albedo: Float32Array;
  /** On piste, as above; left at their defaults where grid.piste = 0. */
  sweP: Float32Array; rhoP: Float32Array; albedoP: Float32Array;
  /** Snowfall (mm SWE) of the last hours, decaying with a P.freshTauH time constant: about the last 48 h. */
  fresh: Float32Array;
}

/**
 * Per-cell sums (mm SWE) of what crossed each snowpack's boundary, added to by advance when given:
 * swe changes by snowfall − melt − shed, sweP by snowfallP + machine − meltP.
 */
export interface Ledger {
  snowfall: Float64Array; melt: Float64Array; shed: Float64Array;
  snowfallP: Float64Array; meltP: Float64Array; machine: Float64Array;
}

/** A state with no snow anywhere at the start of the season (`seasonStartMs`, a whole hour). */
export function newState(g: SnowGrid, seasonStartMs: number): SnowState {
  const n = g.w * g.h;
  const filled = (v: number) => new Float32Array(n).fill(v);
  return { hour: seasonStartMs, swe: filled(0), rho: filled(P.rhoEmpty), albedo: filled(P.albedoFresh),
    sweP: filled(0), rhoP: filled(P.rhoEmpty), albedoP: filled(P.albedoFresh), fresh: filled(0) };
}

/** A deep copy of a state. */
export function cloneState(s: SnowState): SnowState {
  return { hour: s.hour, swe: s.swe.slice(), rho: s.rho.slice(), albedo: s.albedo.slice(), sweP: s.sweP.slice(),
    rhoP: s.rhoP.slice(), albedoP: s.albedoP.slice(), fresh: s.fresh.slice() };
}

/** A zeroed ledger for every cell of `g`. */
export function newLedger(g: SnowGrid): Ledger {
  const n = g.w * g.h;
  const f = () => new Float64Array(n);
  return { snowfall: f(), melt: f(), shed: f(), snowfallP: f(), meltP: f(), machine: f() };
}

/** Valley precipitation × this at height `elev` (m): 1 + P.precipGainPerKm per km above the valley, in 0..P.precipFactorMax. */
export function precipFactor(elev: number): number {
  return Math.min(P.precipFactorMax, Math.max(0, 1 + (P.precipGainPerKm * (elev - VALLEY.elev)) / 1000));
}

/** Whether snow guns may run in the hour starting at `ms` (P.snowmakingFromMonth through P.snowmakingToMonth, UTC). */
function snowmakingSeason(ms: number): boolean {
  const m = new Date(ms).getUTCMonth() + 1;
  const from = P.snowmakingFromMonth;
  const to = P.snowmakingToMonth;
  return from <= to ? m >= from && m <= to : m >= from || m <= to;
}

/**
 * Advances `s` in place, hour by hour, up to `untilMs` (whole hours only: the last hour computed ends at or before it).
 * Each hour is read from the forcing by its time; an hour the forcing does not hold stops the run. Returns the hours
 * computed and how many of them had a filled forcing value. With `ledger`, each cell's snowfall, melt, shed and machine
 * snow are added to it. Throws RangeError when the state does not fit the grid.
 */
export function advance(g: SnowGrid, f: Forcing, s: SnowState, untilMs: number, ledger?: Ledger):
  { hours: number; filledHours: number } {
  const n = g.w * g.h;
  for (const key of ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP', 'fresh'] as const) {
    if (s[key].length !== n) throw new RangeError(`snow state: ${key} has ${s[key].length} cells, the grid ${n}`);
  }
  if (ledger) {
    for (const [key, a] of Object.entries(ledger)) {
      if (a.length !== n) throw new RangeError(`snow ledger: ${key} has ${a.length} cells, the grid ${n}`);
    }
  }
  const tables = heightTables(g);
  let hours = 0;
  let filledHours = 0;
  for (;;) {
    const h = s.hour;
    if (h + HOUR > untilMs) break;
    const k = (h - f.t0) / HOUR;
    if (!(Number.isInteger(k) && k >= 0 && k < f.n)) break;
    stepHour(g, f, k, h, s, tables, ledger);
    s.hour = h + HOUR;
    hours++;
    if (f.filled[k] !== 0) filledHours++;
  }
  return { hours, filledHours };
}

/**
 * Values that depend on height only, at nodes every P.bandStepM metres (absolute heights band·P.bandStepM, from band0 to
 * just above the grid's top): the precipitation factor, and per hour the air temperature, the new-snow density, the
 * wet-bulb at the node's pressure and the all-sky light factor. Each cell interpolates linearly between node `band[i]`
 * and the next, at fraction `frac[i]`.
 */
interface HeightTables {
  band0: number; band: Int32Array; frac: Float64Array;
  precip: Float64Array; t: Float64Array; rhoNew: Float64Array; coldFresh: Float64Array; coldLoad: Float64Array; tw: Float64Array;
  sky: Float64Array;
}

/** Height tables by grid: built on a grid's first advance and kept, so the grid must not change after it. */
const tablesByGrid = new WeakMap<SnowGrid, HeightTables>();

/** The height tables of `g` (cached); throws RangeError naming the first cell whose height is not a finite number. */
function heightTables(g: SnowGrid): HeightTables {
  const cached = tablesByGrid.get(g);
  if (cached) return cached;
  const n = g.w * g.h;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const e = g.elev[i];
    if (!Number.isFinite(e)) {
      throw new RangeError(`snow grid: cell ${i} (column ${i % g.w}, row ${Math.floor(i / g.w)}) has height ${e}`);
    }
    lo = Math.min(lo, e);
    hi = Math.max(hi, e);
  }
  if (!(lo <= hi)) { lo = 0; hi = 0; }
  const band0 = Math.floor(lo / BAND);
  const bands = Math.floor(hi / BAND) - band0 + 2;
  const band = new Int32Array(n);
  const frac = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const q = g.elev[i] / BAND;
    const qi = Math.floor(q);
    band[i] = qi - band0;
    frac[i] = q - qi;
  }
  const precip = new Float64Array(bands);
  for (let b = 0; b < bands; b++) precip[b] = precipFactor((band0 + b) * BAND);
  const f = () => new Float64Array(bands);
  const tables = { band0, band, frac, precip, t: f(), rhoNew: f(), coldFresh: f(), coldLoad: f(), tw: f(), sky: f() };
  tablesByGrid.set(g, tables);
  return tables;
}

// Scratch objects of stepHour; it is not re-entrant.
const CELL: Cell = { swe: 0, rho: P.rhoEmpty, albedo: P.albedoFresh };
const AT: HourAt = { t: 0, tw: 0, precip: 0, light: 0, rhoNew: P.newSnowRhoMin, coldFresh: 1, coldLoad: 1 };
const OPEN: Site = { forest: 0, slope: 0, groomed: false };
const GROOMED: Site = { forest: 0, slope: 0, groomed: true };
const BAND = P.bandStepM;
const MAKE_TW = P.snowmakingTw;
const MAKE_SPAN = P.snowmakingTw - P.snowmakingFullTw;
const MAKE_MIN = P.snowmakingMinMm;
const MAKE_GAIN = P.snowmakingMaxMm - P.snowmakingMinMm;
const MAKE_MAX_SWE = P.snowmakingMaxSwe;
const MAKE_MAX_SUN = (P.snowmakingMaxSunDeg * Math.PI) / 180;
const MAKE_MAX_PRECIP = P.snowmakingMaxPrecipMm;

/** Hour k of the forcing (starting at h) for every cell of the grid. */
function stepHour(g: SnowGrid, f: Forcing, k: number, h: number, s: SnowState, tab: HeightTables, ledger: Ledger | undefined):
  void {
  const tV = f.tV[k];
  const tS = f.tS[k];
  const precipV = f.precipV[k];
  const sun = sunAt(h);
  const sunUp = sun.elevation > 0;
  // Snow guns run on cold, dry nights: in their season, with the sun below P.snowmakingMaxSunDeg and less than
  // P.snowmakingMaxPrecipMm falling in the valley (the wet-bulb is the cell's, below).
  const making = snowmakingSeason(h) && sun.elevation < MAKE_MAX_SUN && precipV < MAKE_MAX_PRECIP;
  const { band0, band, frac, precip: pfTab, t: tTab, rhoNew: rhoTab, tw: twTab, sky: skyTab } = tab;
  const { coldFresh: cfTab, coldLoad: clTab } = tab;
  for (let b = 0; b < twTab.length; b++) {
    const e = (band0 + b) * BAND;
    tTab[b] = lapse(tV, tS, e);
    rhoTab[b] = newSnowDensity(tTab[b]);
    cfTab[b] = settleColdFresh(tTab[b]);
    clTab[b] = settleColdLoad(tTab[b]);
    twTab[b] = wetBulbAt(tTab[b], lapse(f.rhV[k], f.rhS[k], e), e);
    skyTab[b] = sunUp ? skyFactor(f.solarS[k], f.cloudS[k], f.cloudV[k], sun, e) : 0;
  }
  const { piste, snowmaking, forest, slope } = g;
  const { swe, rho, albedo, sweP, rhoP, albedoP, fresh } = s;
  const n = g.w * g.h;

  for (let i = 0; i < n; i++) {
    const swe0 = swe[i];
    const onPiste = piste[i] > 0;
    const sweP0 = onPiste ? sweP[i] : 0;
    const guns = making && onPiste && snowmaking[i] > 0;
    const b = band[i];
    const fr = frac[i];
    const precip = precipV > 0 ? precipV * (pfTab[b] + (pfTab[b + 1] - pfTab[b]) * fr) : 0;
    const tw = precip > 0 || guns ? twTab[b] + (twTab[b + 1] - twTab[b]) * fr : NaN;
    const snowing = precip > 0 && snowShare(tw) > 0;

    if (swe0 === 0 && sweP0 === 0 && !snowing && !guns) {
      // Nothing to settle, melt or make: only the recent snowfall decays.
      if (fresh[i] !== 0) fresh[i] *= FRESH_DECAY;
      continue;
    }

    const t = tTab[b] + (tTab[b + 1] - tTab[b]) * fr;
    AT.t = t;
    AT.tw = tw;
    AT.precip = precip;
    AT.rhoNew = snowing ? rhoTab[b] + (rhoTab[b + 1] - rhoTab[b]) * fr : P.newSnowRhoMin;
    AT.coldFresh = cfTab[b] + (cfTab[b + 1] - cfTab[b]) * fr;
    AT.coldLoad = clTab[b] + (clTab[b + 1] - clTab[b]) * fr;
    AT.light = t > 0 && sunUp ? lightOnCell(g, i, sun, skyTab[b] + (skyTab[b + 1] - skyTab[b]) * fr) : 0;

    // The natural snowpack. Its melt rate caps the piste layer's: a piste never melts faster than the snow beside it.
    let snowfall = 0;
    let naturalMelt = Infinity;
    if (swe0 > 0 || snowing) {
      CELL.swe = swe0;
      CELL.rho = rho[i];
      CELL.albedo = albedo[i];
      OPEN.forest = forest[i];
      OPEN.slope = slope[i];
      const r = stepCell(CELL, AT, OPEN, CELL);
      snowfall = r.snowfall;
      naturalMelt = r.meltRate;
      if (ledger) {
        ledger.snowfall[i] += r.snowfall;
        ledger.melt[i] += r.melt;
        ledger.shed[i] += r.shed;
      }
      swe[i] = CELL.swe;
      rho[i] = CELL.rho;
      albedo[i] = CELL.albedo;
    }
    fresh[i] = fresh[i] * FRESH_DECAY + snowfall;

    // The piste snowpack, and the snow guns on it.
    if (onPiste && (sweP0 > 0 || snowing || guns)) {
      CELL.swe = sweP0;
      CELL.rho = rhoP[i];
      CELL.albedo = albedoP[i];
      GROOMED.maxMelt = naturalMelt;
      const r = stepCell(CELL, AT, GROOMED, CELL);
      if (ledger) {
        ledger.snowfallP[i] += r.snowfall;
        ledger.meltP[i] += r.melt;
      }
      if (guns && tw <= MAKE_TW && CELL.swe < MAKE_MAX_SWE) {
        // Spread over the cell's piste: only its share with snowmaking gets machine snow.
        const share = Math.min(1, snowmaking[i] / piste[i]);
        const mm = share * (MAKE_MIN + MAKE_GAIN * Math.min(1, (MAKE_TW - tw) / MAKE_SPAN));
        addSnow(CELL, mm, P.snowmakingRho);
        if (ledger) ledger.machine[i] += mm;
      }
      sweP[i] = CELL.swe;
      rhoP[i] = CELL.rho;
      albedoP[i] = CELL.albedo;
    }
  }
}
