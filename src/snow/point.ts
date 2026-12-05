/**
 * One cell, one hour: the snowpack step. A single layer per cell, described by its snow water equivalent (SWE, mm),
 * its bulk density and its surface albedo. Every number comes from P (params.ts).
 *
 * The order of operations within an hour is fixed, because the result depends on it:
 *   1. precipitation and its phase (snow share from the wet-bulb); the forest holds back part of the snowfall;
 *   2. the snowfall is added: densities combine so that depths add, and the albedo is renewed;
 *   3. settling (settledDensity): fast for fresh, light, warm or wet snow, slow for old, dense, cold snow; groomed
 *      snow is packed towards P.pisteRho;
 *   4. albedo ageing (slow in the cold, towards the old-snow albedo in the warm);
 *   5. melt from the air temperature and the light the snow absorbs (none with the air at or below 0 °C), on a piste
 *      at most Site.maxMelt;
 *   6. off piste, steep ground sheds what is above its depth cap; a trace under SWE_TRACE_MM left over is removed.
 * Snowmaking and the recent-snowfall bookkeeping follow in the grid runner (model.ts). New snow is settled, aged and
 * melted in the hour it falls, so a warm, bright hour can melt it at once; settling before melt means the melt sees the
 * depth the snow has at the end of the hour's compaction, which is what decides the thin-snow albedo.
 */
import { MAGNUS, P } from './params';

/** The snowpack of a cell: SWE (mm), density (kg/m³), albedo (0..1). With swe = 0: P.rhoEmpty and P.albedoFresh. */
export interface Cell { swe: number; rho: number; albedo: number }
/**
 * The hour's weather at the cell: air temperature and wet-bulb (°C, the wet-bulb at the cell's own pressure, see
 * wetBulbAt), precipitation in the hour (mm, already scaled to the cell's height) and the light reaching the cell in the
 * open (W/m², before any forest; only read with the air above 0 °C). `rhoNew`, if given, is newSnowDensity(t) taken
 * from a table (the grid runner's), sparing an exp per cell; `coldFresh` and `coldLoad` likewise settleColdFresh(t)
 * and settleColdLoad(t).
 */
export interface HourAt { t: number; tw: number; precip: number; light: number; rhoNew?: number; coldFresh?: number; coldLoad?: number }
/**
 * Where the cell is: forest share (0..1), slope (radians), and whether it is a groomed piste. `maxMelt`, if given, caps
 * the hour's melt (mm SWE): the grid runner gives the piste layer its cell's natural layer's meltRate, so a piste never
 * melts faster than the snow beside it (a piste through forest is shaded by the trees of its aisle).
 */
export interface Site { forest: number; slope: number; groomed: boolean; maxMelt?: number }
/**
 * What crossed the cell's boundary in the hour (mm SWE): swe after = swe before + snowfall − melt − shed. `meltRate`:
 * the melt the hour's warmth and light would give this snow surface, before it is limited by the snow there is (0 with
 * no snow or the air at or below 0 °C).
 */
export interface Flux { snowfall: number; melt: number; shed: number; meltRate: number }

/** Snow depth (m); 0 when swe = 0. */
export const depthM = (c: Cell): number => c.swe / c.rho;

/**
 * SWE (mm) below which what is left of a snowpack after an hour is removed (booked as melt): a trace that would
 * otherwise lie as "snow" on bare ground. Not a tuning parameter.
 */
export const SWE_TRACE_MM = 0.01;

const DEG = Math.PI / 180;
const SETTLE_WET = 1 - Math.exp(-1 / P.settleWetTauH);
const SETTLE_PISTE = 1 - Math.exp(-1 / P.pisteSettleTauH);
const WARM_AGEING = Math.exp(-P.albedoWarmRatePerH);
const STEEP_FROM = P.steepFromDeg * DEG;
const STEEP_TO = P.steepToDeg * DEG;

/** Share of the precipitation that falls as snow at wet-bulb `tw` (°C): 1 at or below P.snowAllTw, 0 from P.rainAllTw. */
export function snowShare(tw: number): number {
  if (tw <= P.snowAllTw) return 1;
  if (tw >= P.rainAllTw) return 0;
  return (P.rainAllTw - tw) / (P.rainAllTw - P.snowAllTw);
}

const G = 9.81;
/** r_load per mm of SWE at 0 °C, before the density's viscosity factor: 3600 s · g · (SWE / 2) / η0. */
const LOAD_PER_MM = (3600 * G * 0.5) / P.settleViscosity;
/** exp(−P.settleFreshPerRho·max(0, ρ − P.settleFreshRho)) and exp(−P.settleViscPerRho·ρ), per kg/m³ from 0 to P.settleRhoMax. */
const RHO_TABLE_N = Math.ceil(P.settleRhoMax) + 2;
const FRESH_BY_RHO = new Float64Array(RHO_TABLE_N);
const VISC_BY_RHO = new Float64Array(RHO_TABLE_N);
for (let r = 0; r < RHO_TABLE_N; r++) {
  FRESH_BY_RHO[r] = Math.exp(-P.settleFreshPerRho * Math.max(0, r - P.settleFreshRho));
  VISC_BY_RHO[r] = Math.exp(-P.settleViscPerRho * r);
}

/** exp(P.settleFreshColdPerK·min(t, 0)): how much colder snow's fresh settling is slowed. */
export const settleColdFresh = (t: number): number => Math.exp(P.settleFreshColdPerK * Math.min(0, t));
/** exp(P.settleViscColdPerK·min(t, 0)): how much colder snow's compaction under load is slowed. */
export const settleColdLoad = (t: number): number => Math.exp(P.settleViscColdPerK * Math.min(0, t));

/**
 * Density (kg/m³) after one hour of settling of natural snow of density `rho` and SWE `swe` (mm) at air temperature
 * `t` (°C, the snow taken at min(t, 0)), the form of Anderson (1976) as in SNTHERM. Dry: ρ·exp(r_fresh + r_load) (as
 * a second-order step: r stays below a few per cent an hour), with r_fresh = P.settleFreshPerH ·
 * exp(P.settleFreshColdPerK·t) · exp(−P.settleFreshPerRho·max(0, ρ − P.settleFreshRho)) — fresh snow losing its
 * structure, fast only while light and warm — and r_load = 3600·g·(SWE/2) / (P.settleViscosity ·
 * exp(−P.settleViscColdPerK·t + P.settleViscPerRho·ρ)) — the pack's own weight on a viscosity that grows with cold and
 * density; at most P.settleRhoMax. With the air above 0 °C (melt, wet snow) also at least the step towards
 * P.settleRhoMelt with time constant P.settleWetTauH. Never lower than `rho`. `coldFresh` and `coldLoad` are
 * settleColdFresh(t) and settleColdLoad(t), which the grid runner takes from its per-hour tables.
 */
export function settledDensity(rho: number, swe: number, t: number, coldFresh = settleColdFresh(t), coldLoad = settleColdLoad(t)):
  number {
  let out = rho;
  if (rho < P.settleRhoMax) {
    const q = Math.max(0, rho);
    const i = Math.floor(q);
    const fr = q - i;
    const fresh = FRESH_BY_RHO[i] + (FRESH_BY_RHO[i + 1] - FRESH_BY_RHO[i]) * fr;
    const visc = VISC_BY_RHO[i] + (VISC_BY_RHO[i + 1] - VISC_BY_RHO[i]) * fr;
    const r = P.settleFreshPerH * coldFresh * fresh + LOAD_PER_MM * swe * coldLoad * visc;
    out = Math.min(P.settleRhoMax, rho * (1 + r * (1 + 0.5 * r)));
  }
  if (t > 0 && rho < P.settleRhoMelt) out = Math.max(out, rho + (P.settleRhoMelt - rho) * SETTLE_WET);
  return Math.max(rho, out);
}

/** Density (kg/m³) of snow falling at air temperature t (°C), Hedstrom & Pomeroy (1998). */
export function newSnowDensity(t: number): number {
  const rho = P.newSnowRhoA + P.newSnowRhoB * Math.exp(t / P.newSnowRhoC);
  return Math.min(P.newSnowRhoMax, Math.max(P.newSnowRhoMin, rho));
}

/** Largest depth (m) off-piste snow keeps on a slope (radians): no cap to 40°, 3.0 m at 40° → 0.15 m at 60°, 0.10 m above. */
export function steepCapM(slope: number): number {
  if (slope <= STEEP_FROM) return Infinity;
  if (slope <= STEEP_TO) {
    return P.steepCapFromM + ((P.steepCapToM - P.steepCapFromM) * (slope - STEEP_FROM)) / (STEEP_TO - STEEP_FROM);
  }
  return P.steepCapAboveM;
}

/**
 * Adds `mm` of snow (SWE) of density `rho` on top of `c`, in place: the masses add and so do the depths, so the new
 * density is the total mass over the total depth. The albedo moves towards fresh snow's by min(1, mm / P.albedoRenewMm).
 */
export function addSnow(c: Cell, mm: number, rho: number): void {
  if (!(mm > 0)) return;
  c.rho = c.swe > 0 ? (c.swe + mm) / (c.swe / c.rho + mm / rho) : rho;
  c.swe += mm;
  c.albedo += (P.albedoFresh - c.albedo) * Math.min(1, mm / P.albedoRenewMm);
}

// Psychrometric constant per unit pressure, cp / (ε·Lv) (K⁻¹), and the sea-level pressure of the ICAO standard atmosphere.
const GAMMA = 1005 / (0.622 * 2.501e6);
const P0_HPA = 1013.25;
const { a: MAGNUS_A, b: MAGNUS_B, c: MAGNUS_C } = MAGNUS;

/** Air pressure (hPa) at height `elev` (m) in the ICAO standard atmosphere. */
export function pressureHpa(elev: number): number {
  return P0_HPA * (1 - 2.25577e-5 * elev) ** 5.25588;
}

/**
 * Wet-bulb temperature (°C) of air at t (°C) and relative humidity rh (0..1) at height `elev` (m), from the
 * psychrometric equation e_s(Tw) + γ·p·(Tw − t) = rh·e_s(t) at the standard-atmosphere pressure p of that height
 * (Magnus over water, params.ts MAGNUS; γ = cp / (ε·Lv)), solved by Newton's method from Tw = t (it converges from
 * above, without overshoot, as the left side is increasing and convex). The one wet-bulb of the snow code: Stull's
 * sea-level fit is off by up to 0.7 K near 0 °C, where rain turns to snow, and knows no pressure; at the summit
 * (≈ 700 hPa) in dry air the true wet-bulb is 1–1.5 K lower than at sea level. Saturated air: Tw = t.
 */
export function wetBulbAt(t: number, rh: number, elev: number): number {
  const gp = GAMMA * pressureHpa(elev);
  const e = Math.min(1, Math.max(0, rh)) * MAGNUS_A * Math.exp((MAGNUS_B * t) / (MAGNUS_C + t));
  let tw = t;
  for (let k = 0; k < 20; k++) {
    const es = MAGNUS_A * Math.exp((MAGNUS_B * tw) / (MAGNUS_C + tw));
    const step = (es + gp * (tw - t) - e) / ((es * MAGNUS_B * MAGNUS_C) / (MAGNUS_C + tw) ** 2 + gp);
    tw -= step;
    if (!(step > 1e-9)) break;
  }
  return tw;
}

/** The flux of the last stepCell call; reused, so read it before the next call. */
const flux: Flux = { snowfall: 0, melt: 0, shed: 0, meltRate: 0 };

/**
 * One hour of the snowpack of cell `c` in weather `w` at site `s` (see the order of operations above). Writes the new
 * state into `out` (which may be `c` itself) and returns the hour's snowfall reaching the ground, melt and shed snow
 * (mm SWE). The returned object is reused by the next call: copy what you need from it first. Allocates nothing.
 */
export function stepCell(c: Cell, w: HourAt, s: Site, out: Cell): Flux {
  const t = w.t;
  out.swe = c.swe;
  out.rho = c.rho;
  out.albedo = c.albedo;

  // 1–2. Precipitation, its phase, and the snowfall on top.
  let snowfall = 0;
  if (w.precip > 0) {
    snowfall = w.precip * snowShare(w.tw);
    if (!s.groomed) snowfall *= 1 - P.forestSnowHeld * s.forest;
    addSnow(out, snowfall, w.rhoNew ?? newSnowDensity(t));
  }

  let swe = out.swe;
  let rho = out.rho;
  let albedo = out.albedo;
  let melt = 0;
  let meltRate = 0;
  let shed = 0;
  if (swe > 0) {
    // 3. Settling. Snow does not loosen: a density above the target stays.
    if (s.groomed) {
      if (rho < P.pisteRho) rho += (P.pisteRho - rho) * SETTLE_PISTE;
    } else {
      rho = settledDensity(rho, swe, t, w.coldFresh ?? settleColdFresh(t), w.coldLoad ?? settleColdLoad(t));
    }

    // 4. Albedo ageing.
    albedo = t < 0 ? Math.max(P.albedoMin, albedo - P.albedoColdLossPerH) : P.albedoMin + (albedo - P.albedoMin) * WARM_AGEING;

    // 5. Melt, with the air above 0 °C only. Thin snow lets the darker ground show.
    if (t > 0) {
      const depth = swe / rho;
      const a = depth < P.albedoThinM ? P.albedoGround + ((albedo - P.albedoGround) * depth) / P.albedoThinM : albedo;
      const light = s.groomed ? w.light : w.light * (1 - P.forestLightHeld * s.forest);
      melt = P.meltTempFactor * t + P.meltRadFactor * (1 - a) * light;
      if (s.groomed) melt *= P.pisteMeltFactor;
      if (s.maxMelt !== undefined && melt > s.maxMelt) melt = s.maxMelt;
      meltRate = melt;
      if (melt >= swe) {
        melt = swe;
        swe = 0;
      } else {
        swe -= melt;
      }
    }

    // 6. Steep ground sheds the snow above its cap (off piste).
    if (swe > 0 && !s.groomed) {
      const keep = steepCapM(s.slope) * rho;
      if (swe > keep) {
        shed = swe - keep;
        swe = keep;
      }
    }

    // A trace below SWE_TRACE_MM is not snow: it goes as melt (or sublimation), so the cell is bare and the ledger exact.
    if (swe > 0 && swe < SWE_TRACE_MM) {
      melt += swe;
      swe = 0;
    }
  }

  if (swe > 0) {
    out.swe = swe;
    out.rho = rho;
    out.albedo = albedo;
  } else {
    out.swe = 0;
    out.rho = P.rhoEmpty;
    out.albedo = P.albedoFresh;
  }
  flux.snowfall = snowfall;
  flux.melt = melt;
  flux.shed = shed;
  flux.meltRate = meltRate;
  return flux;
}
