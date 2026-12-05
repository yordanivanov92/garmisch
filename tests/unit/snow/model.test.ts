import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { fetchMaskTile, loadCore, loadFeatures, loadLandcover } from '../../../src/data/load';
import { SECTORS, buildSnowGrid, type SnowGrid } from '../../../src/snow/grid';
import { advance, cloneState, newLedger, newState, precipFactor, type SnowState } from '../../../src/snow/model';
import { P, SEASON_START, VALLEY } from '../../../src/snow/params';
import { SWE_TRACE_MM } from '../../../src/snow/point';
import { sunAt } from '../../../src/snow/solar';
import { buildForcing, trimRows, type BrightSkyRow, type Forcing } from '../../../src/snow/weather';
import { FIXTURE_BASE, readFileFetcher } from '../../fixtures/serve';
import { groomedShares } from '../../../tools/bake/snow';

const HOUR = 3_600_000;
const DEG = Math.PI / 180;
const at = (iso: string) => Date.parse(iso);

// ---------------------------------------------------------------------------------------------- synthetic grids

interface CellSpec {
  elev: number; slopeDeg?: number; aspectDeg?: number; forest?: number; piste?: number; snowmaking?: number;
  /** Horizon angle (degrees) in the direction azimuthDeg. */
  horizonDeg?: (azimuthDeg: number) => number;
}

/**
 * A w × 1 grid of the given cells. A sloping cell's horizons hold its own plane rising uphill, as built horizons do, and
 * its sky view is the mean cos² of the horizons, as grid.ts computes it.
 */
function grid(cells: CellSpec[]): SnowGrid {
  const n = cells.length;
  const f = () => new Float32Array(n);
  const g: SnowGrid = { w: n, h: 1, cell: 40, originE: 0, originN: 0, elev: f(), nx: f(), ny: f(), nz: f(), slope: f(),
    forest: f(), piste: f(), snowmaking: f(), skyView: f(), horizon: new Float32Array(n * SECTORS) };
  cells.forEach((c, i) => {
    const s = (c.slopeDeg ?? 0) * DEG;
    const a = (c.aspectDeg ?? 0) * DEG;
    g.elev[i] = c.elev;
    g.nx[i] = Math.sin(s) * Math.sin(a);
    g.ny[i] = Math.cos(s);
    g.nz[i] = -Math.sin(s) * Math.cos(a);
    g.slope[i] = s;
    g.forest[i] = c.forest ?? 0;
    g.piste[i] = c.piste ?? 0;
    g.snowmaking[i] = c.snowmaking ?? 0;
    let sum = 0;
    for (let k = 0; k < SECTORS; k++) {
      const az = (k * 360) / SECTORS;
      const plane = Math.max(0, Math.atan(-Math.tan(s) * Math.cos((az - (c.aspectDeg ?? 0)) * DEG)));
      g.horizon[i * SECTORS + k] = Math.max(plane, (c.horizonDeg?.(az) ?? 0) * DEG);
      sum += Math.cos(g.horizon[i * SECTORS + k]) ** 2;
    }
    g.skyView[i] = sum / SECTORS;
  });
  return g;
}

/** Copy of cell i of `g` as a 1 × 1 grid. */
function single(g: SnowGrid, i: number): SnowGrid {
  const one = (a: Float32Array) => Float32Array.of(a[i]);
  return { w: 1, h: 1, cell: g.cell, originE: 0, originN: 0, elev: one(g.elev), nx: one(g.nx), ny: one(g.ny), nz: one(g.nz),
    slope: one(g.slope), forest: one(g.forest), piste: one(g.piste), snowmaking: one(g.snowmaking), skyView: one(g.skyView),
    horizon: g.horizon.slice(i * SECTORS, (i + 1) * SECTORS) };
}

interface HourSpec { tV: number; tS: number; rhV: number; rhS: number; precipV: number; cloudV: number; cloudS: number; solarS: number }

/** Synthetic forcing of n hours from t0; `hour` gives each hour's values over the defaults (0 °C, rh 0.8, dry, overcast). */
function forcing(t0: number, n: number, hour: (k: number, ms: number) => Partial<HourSpec>): Forcing {
  const f = () => new Float32Array(n);
  const out: Forcing = { t0, n, tV: f(), tS: f(), rhV: f(), rhS: f(), precipV: f(), cloudV: f(), cloudS: f(), solarS: f(),
    windS: f(), filled: new Uint8Array(n), observedUntil: t0 + n * HOUR };
  for (let k = 0; k < n; k++) {
    const h: HourSpec = { tV: 0, tS: 0, rhV: 0.8, rhS: 0.8, precipV: 0, cloudV: 1, cloudS: 1, solarS: NaN, ...hour(k, t0 + k * HOUR) };
    for (const key of Object.keys(h) as (keyof HourSpec)[]) out[key][k] = h[key];
    out.windS[k] = 3;
  }
  return out;
}

/** The same temperature everywhere. */
const flat = (t: number): Partial<HourSpec> => ({ tV: t, tS: t });
const clear: Partial<HourSpec> = { cloudV: 0, cloudS: 0 };

// ---------------------------------------------------------------------------------------------- real data

const core = await loadCore(FIXTURE_BASE, readFileFetcher);
const features = await loadFeatures(FIXTURE_BASE, readFileFetcher);
const landcover = await loadLandcover(core.meta, FIXTURE_BASE, readFileFetcher);
const masks = new Map<string, Uint8Array>();
for (const [level, tx, tz, , , hasMask] of core.terrain.tiles) {
  if (level === 2 && hasMask) masks.set(`${tx}_${tz}`, await fetchMaskTile(2, tx, tz, FIXTURE_BASE, readFileFetcher));
}
// The fixture's pistes have no snowmaking: give it to the first one and its segments.
const withGuns = { ...features, pistes: features.pistes.map((p, k) => (k === 0 ? { ...p, snowmaking: true } : p)),
  segments: features.segments.map((s) => (s.pisteId === features.pistes[0].id ? { ...s, snowmaking: true } : s)) };
const { pisteShare, snowmakingShare } = groomedShares(core.meta, withGuns, (tx, tz) => masks.get(`${tx}_${tz}`) ?? null);
const fixtureGrid = buildSnowGrid({ meta: core.meta, logic: core.logic, landcover, pisteShare, snowmakingShare });

function recorded(dwd: string): { firstForecastAt: string; rows: BrightSkyRow[] } {
  const file = JSON.parse(readFileSync(new URL(`../../fixtures/snow/weather-${dwd}.json`, import.meta.url), 'utf8'));
  return { firstForecastAt: file.firstForecastAt, rows: trimRows({ weather: file.rows }) };
}
const valley = recorded('01550');
const summit = recorded('05792');
const season = buildForcing(valley.rows, summit.rows,
  new Date(Math.min(at(valley.firstForecastAt), at(summit.firstForecastAt))));
const seasonStart = at(SEASON_START);

function expectSameState(a: SnowState, b: SnowState): void {
  expect(a.hour).toBe(b.hour);
  for (const key of ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP', 'fresh'] as const) expect(a[key], key).toEqual(b[key]);
}

// ---------------------------------------------------------------------------------------------- tests

test('a new state is empty', () => {
  const g = grid([{ elev: 1000 }, { elev: 2000, piste: 1 }]);
  const s = newState(g, seasonStart);
  expect(s.hour).toBe(seasonStart);
  for (const key of ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP', 'fresh'] as const) expect(s[key].length).toBe(2);
  expect([...s.swe, ...s.sweP, ...s.fresh]).toEqual([0, 0, 0, 0, 0, 0]);
  expect(s.rho[0]).toBe(Math.fround(P.rhoEmpty));
  expect(s.albedoP[1]).toBe(Math.fround(P.albedoFresh));
  const c = cloneState(s);
  c.swe[0] = 5;
  c.hour += HOUR;
  expect(s.swe[0]).toBe(0);
  expect(s.hour).toBe(seasonStart);
});

test('snow line follows the temperature', () => {
  // 0 °C at 1500 m, 0.65 K per 100 m, nearly saturated air, 20 mm of valley precipitation over four night hours.
  const lapse = -0.0065;
  const tV = -lapse * (1500 - VALLEY.elev);
  const tS = tV + lapse * (2956 - VALLEY.elev);
  const elevs = Array.from({ length: 17 }, (_, k) => 900 + 100 * k);
  const g = grid(elevs.map((elev) => ({ elev })));
  const t0 = at('2026-11-15T00:00:00Z');
  const f = forcing(t0, 52, (k) => ({ tV, tS, rhV: 0.95, rhS: 0.95, precipV: k < 4 ? 5 : 0 }));
  const s = newState(g, t0);
  advance(g, f, s, t0 + 4 * HOUR);
  const factor = (e: number) => Math.min(P.precipFactorMax, 1 + (P.precipGainPerKm * (e - VALLEY.elev)) / 1000);
  elevs.forEach((e, i) => {
    if (e >= 1700) expect(s.swe[i], `${e} m`).toBeCloseTo(20 * factor(e), 3);
    // The snowfall limit lies about 300 m below the 0 °C level (wet-bulb 1.5 °C in nearly saturated air).
    if (e <= 1200) expect(s.swe[i], `${e} m`).toBe(0);
    if (i > 0) expect(s.swe[i], `${e} m`).toBeGreaterThanOrEqual(s.swe[i - 1]);
  });
  expect(s.swe[elevs.indexOf(1300)]).toBeGreaterThan(0);
  // Fresh snow: all of it now, 1/e of it two days later.
  const top = elevs.length - 1;
  expect(s.fresh[top]).toBeGreaterThan(0.95 * s.swe[top]);
  advance(g, f, s, t0 + 52 * HOUR);
  expect(s.fresh[top] / s.swe[top]).toBeGreaterThan(0.33);
  expect(s.fresh[top] / s.swe[top]).toBeLessThan(0.39);
});

test('south slopes melt first', () => {
  const g = grid([
    { elev: 1500, slopeDeg: 30, aspectDeg: 180 },
    { elev: 1500 },
    { elev: 1500, slopeDeg: 30, aspectDeg: 0 },
    { elev: 1500, horizonDeg: (az) => (az >= 90 && az <= 270 ? 40 : 0) },
  ]);
  const t0 = at('2027-03-01T00:00:00Z');
  const s = newState(g, t0);
  s.swe.fill(300);
  s.rho.fill(300);
  const f = forcing(t0, 7 * 24, () => ({ ...flat(3), ...clear, rhV: 0.5, rhS: 0.5 }));
  expect(advance(g, f, s, t0 + 7 * 24 * HOUR).hours).toBe(7 * 24);
  const [south, level, north, shaded] = s.swe;
  expect(south).toBeLessThan(level);
  expect(level).toBeLessThan(north);
  expect(north).toBeLessThan(shaded);
  expect(south).toBeGreaterThan(0);
});

test('steep rock sheds', () => {
  const g = grid([{ elev: 719, slopeDeg: 65 }, { elev: 719, slopeDeg: 30 }, { elev: 719, slopeDeg: 50 },
    { elev: 719, slopeDeg: 65, piste: 1 }]);
  const t0 = at('2026-12-01T00:00:00Z');
  const f = forcing(t0, 10, () => ({ ...flat(-10), precipV: 20 }));
  const s = newState(g, t0);
  const ledger = newLedger(g);
  advance(g, f, s, t0 + 10 * HOUR, ledger);
  const depth = (i: number) => s.swe[i] / s.rho[i];
  expect(depth(1)).toBeGreaterThan(2);
  expect(s.swe[1]).toBeCloseTo(200, 3);
  expect(ledger.shed[1]).toBe(0);
  expect(depth(0)).toBeLessThanOrEqual(0.1 + 1e-6);
  expect(depth(2)).toBeCloseTo(1.575, 3);
  expect(ledger.shed[0]).toBeCloseTo(200 - s.swe[0], 3);
  expect(s.sweP[3]).toBeCloseTo(200, 3);                         // a piste on steep ground keeps its snow
});

test('pistes keep more snow', () => {
  const g = grid([{ elev: 1500, piste: 1, snowmaking: 1 }, { elev: 1500, piste: 1 }, { elev: 1500 }]);
  const t0 = at('2026-11-10T00:00:00Z');
  const cold = 6 * 24;
  const n = cold + 7 * 24;
  const f = forcing(t0, n, (k, ms) => {
    if (k < 20) return { ...flat(-5), rhV: 0.95, rhS: 0.95, precipV: 5 };         // 100 mm of snow to start
    if (k < cold) {                                                                   // dry: cold nights, mild days
      const night = new Date(ms).getUTCHours() < 6 || new Date(ms).getUTCHours() >= 18;
      return { ...flat(night ? -8 : 1), ...clear, rhV: 0.6, rhS: 0.6 };
    }
    return { ...flat(6), ...clear, rhV: 0.6, rhS: 0.6 };                             // a warm week
  });
  const s = newState(g, t0);
  let mostWhileCold = 0;
  for (let k = 0; k < n; k++) {
    advance(g, f, s, t0 + (k + 1) * HOUR);
    if (k < cold) mostWhileCold = Math.max(mostWhileCold, s.sweP[0]);
    else expect(s.sweP[1], `hour ${k}`).toBeGreaterThanOrEqual(s.swe[1]);
    if (k === cold + 24) expect(s.sweP[1]).toBeGreaterThan(s.swe[1]);
  }
  expect(mostWhileCold).toBeGreaterThanOrEqual(P.snowmakingMaxSwe);
  expect(mostWhileCold).toBeLessThanOrEqual(P.snowmakingMaxSwe + P.snowmakingMaxMm);
  expect(s.sweP[0]).toBeGreaterThan(s.swe[0]);
  expect(s.sweP[0]).toBeGreaterThan(100);
  // No piste: the piste layer is left alone.
  expect(s.sweP[2]).toBe(0);
  expect(s.rhoP[2]).toBe(Math.fround(P.rhoEmpty));
  expect(s.albedoP[2]).toBe(Math.fround(P.albedoFresh));
});

test('a piste through forest stays white at least as long as the forest floor beside it', () => {
  // Spring sun on pistes without snow guns: the open piste would take more light than the shaded forest floor, but its
  // hourly melt is capped at the natural layer's.
  const shares = [0, 0.3, 0.6];
  const g = grid(shares.map(forest => ({ elev: 1500, piste: 1, forest })));
  const t0 = at('2027-03-20T00:00:00Z');
  const n = 40 * 24;
  const f = forcing(t0, n, (k, ms) => {
    if (k < 20) return { ...flat(-5), rhV: 0.95, rhS: 0.95, precipV: 5 };         // 100 mm of snow to start
    const h = new Date(ms).getUTCHours();
    return { ...flat(h >= 7 && h < 17 ? 6 : -1), ...clear, rhV: 0.6, rhS: 0.6 };      // sunny days, light night frost
  });
  const s = newState(g, t0);
  const outN = shares.map(() => Infinity);
  const outP = shares.map(() => Infinity);
  for (let k = 0; k < n; k++) {
    advance(g, f, s, t0 + (k + 1) * HOUR);
    shares.forEach((_, i) => {
      expect(s.sweP[i], `forest ${shares[i]}, hour ${k}`).toBeGreaterThanOrEqual(s.swe[i]);
      if (k >= 20 && s.swe[i] === 0 && outN[i] === Infinity) outN[i] = k;
      if (k >= 20 && s.sweP[i] === 0 && outP[i] === Infinity) outP[i] = k;
    });
  }
  shares.forEach((_, i) => {
    expect(outN[i], `forest ${shares[i]}: the natural layer melts out`).toBeLessThan(n);
    expect(outP[i], `forest ${shares[i]}: the piste melts out too`).toBeLessThan(n);
    expect(Math.floor(outP[i] / 24), `forest ${shares[i]}`).toBeGreaterThanOrEqual(Math.floor(outN[i] / 24));
    expect(outP[i], `forest ${shares[i]}`).toBeGreaterThanOrEqual(outN[i]);
  });
});

test('no snowmaking in October, in March or when it is warm', () => {
  const g = grid([{ elev: 1500, piste: 1, snowmaking: 1 }]);
  const run = (iso: string, h: Partial<HourSpec>, hours = 48): SnowState => {
    const t0 = at(iso);
    const s = newState(g, t0);
    advance(g, forcing(t0, hours, () => h), s, t0 + hours * HOUR);
    return s;
  };
  const dryCold = { ...flat(-8), rhV: 0.5, rhS: 0.5 };
  expect(run('2026-10-20T00:00:00Z', dryCold).sweP[0]).toBe(0);
  expect(run('2027-03-01T00:00:00Z', dryCold).sweP[0]).toBe(0);
  expect(run('2026-11-20T00:00:00Z', { ...flat(2), rhV: 0.5, rhS: 0.5 }).sweP[0]).toBe(0);
  expect(run('2026-10-31T23:00:00Z', dryCold, 1).sweP[0]).toBe(0);
  // The season's first and last hours, and the rate: 3 mm at a wet-bulb of −2.5 °C, 6 mm from −7 °C.
  expect(run('2026-11-01T00:00:00Z', { ...flat(-15), rhV: 0.5, rhS: 0.5 }, 1).sweP[0]).toBeCloseTo(P.snowmakingMaxMm, 5);
  expect(run('2027-02-28T23:00:00Z', { ...flat(-15), rhV: 0.5, rhS: 0.5 }, 1).sweP[0]).toBeCloseTo(P.snowmakingMaxMm, 5);
  const mild = run('2026-12-01T00:00:00Z', { ...flat(-2.4), rhV: 0.95, rhS: 0.95 }, 1).sweP[0];
  expect(mild).toBeGreaterThanOrEqual(3);
  expect(mild).toBeLessThan(3.5);
  // Machine snow stays on the piste layer.
  expect(run('2026-12-01T00:00:00Z', dryCold, 5).swe[0]).toBe(0);
});

test('snow guns stay off by day and while it snows', () => {
  // A wet-bulb of −8 °C all day (saturated air: the wet-bulb is the air temperature); snow in some hours of the night
  // and of the day, a trace in one. Machine snow only where the sun stood below P.snowmakingMaxSunDeg at mid-hour and
  // less than P.snowmakingMaxPrecipMm fell.
  const g = grid([{ elev: 1500, piste: 1, snowmaking: 1 }]);
  const t0 = at('2026-12-10T00:00:00Z');
  const most = P.snowmakingMaxPrecipMm;
  const precip = (k: number) => (k === 2 || k === 3 || k === 11 ? 5 * most : k === 4 || k === 20 ? most / 2 : 0);
  const f = forcing(t0, 24, (k) => ({ ...flat(-8), rhV: 1, rhS: 1, precipV: precip(k) }));
  const s = newState(g, t0);
  const seen = { night: 0, day: 0, twilight: 0, snowing: 0, trace: 0 };
  for (let k = 0; k < 24; k++) {
    const ledger = newLedger(g);
    advance(g, f, s, t0 + (k + 1) * HOUR, ledger);
    const sun = sunAt(t0 + k * HOUR).elevation / DEG;
    const run = sun < P.snowmakingMaxSunDeg && precip(k) < P.snowmakingMaxPrecipMm;
    if (run) expect(ledger.machine[0], `hour ${k}`).toBeCloseTo(P.snowmakingMaxMm, 5);
    else expect(ledger.machine[0], `hour ${k}`).toBe(0);
    if (run) seen.night++;
    if (sun > 0) seen.day++;
    if (sun >= P.snowmakingMaxSunDeg && sun <= 0) seen.twilight++;
    if (precip(k) >= P.snowmakingMaxPrecipMm) seen.snowing++;
    if (run && precip(k) > 0) seen.trace++;
  }
  // Every case came up: guns running at night (also in a trace of snow), off by day, in twilight and while it snows.
  for (const [key, count] of Object.entries(seen)) expect(count, key).toBeGreaterThan(0);
});

test('machine snow covers only the piste share that has snow guns', () => {
  // Where a piste without guns meets one with them: 0.8 of the cell is piste, 0.2 of it with snowmaking.
  const g = grid([{ elev: 1500, piste: 1, snowmaking: 1 }, { elev: 1500, piste: 0.8, snowmaking: 0.2 },
    { elev: 1500, piste: 0.5, snowmaking: 0.6 }]);
  const t0 = at('2026-12-01T00:00:00Z');
  const s = newState(g, t0);
  const ledger = newLedger(g);
  advance(g, forcing(t0, 1, () => ({ ...flat(-15), rhV: 0.5, rhS: 0.5 })), s, t0 + HOUR, ledger);
  expect(s.sweP[0]).toBeCloseTo(P.snowmakingMaxMm, 5);
  expect(s.sweP[1]).toBeCloseTo(0.25 * P.snowmakingMaxMm, 5);
  expect(ledger.machine[1]).toBeCloseTo(0.25 * P.snowmakingMaxMm, 12);
  expect(s.sweP[2]).toBeCloseTo(P.snowmakingMaxMm, 5);           // a share above the piste's (rounding) counts as all
});

test('a height that is not a number is refused', () => {
  const g = grid([{ elev: 1500 }, { elev: 1600 }, { elev: 1700 }]);
  g.elev[2] = NaN;
  const s = newState(g, at('2026-11-15T00:00:00Z'));
  expect(() => advance(g, forcing(s.hour, 2, () => ({})), s, s.hour + HOUR)).toThrow(/cell 2 .*NaN/);
  expect(() => advance(g, forcing(s.hour, 2, () => ({})), s, s.hour + HOUR)).toThrow(RangeError);
  expect(s.hour).toBe(at('2026-11-15T00:00:00Z'));
});

test('deterministic and resumable', () => {
  const T = seasonStart + 1400 * HOUR;
  const one = newState(fixtureGrid, seasonStart);
  expect(advance(fixtureGrid, season, one, T).hours).toBe(1400);
  const two = newState(fixtureGrid, seasonStart);
  advance(fixtureGrid, season, two, seasonStart + 700 * HOUR);
  const mid = cloneState(two);
  advance(fixtureGrid, season, two, T);
  expectSameState(one, two);
  // A cell's result does not depend on its neighbours or on where it sits in the grid.
  const g = fixtureGrid;
  const picks = [0, g.w * g.h - 1];
  for (const pred of [(i: number) => g.piste[i] > 0.5, (i: number) => g.snowmaking[i] > 0, (i: number) => g.forest[i] > 0.5,
    (i: number) => g.slope[i] > 35 * DEG]) {
    const i = g.elev.findIndex((_, k) => pred(k));
    if (i >= 0) picks.push(i);
  }
  for (const i of picks) {
    const g1 = single(g, i);
    const s1 = newState(g1, seasonStart);
    for (const key of ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP', 'fresh'] as const) s1[key][0] = mid[key][i];
    s1.hour = mid.hour;
    advance(g1, season, s1, T);
    for (const key of ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP', 'fresh'] as const) {
      expect(s1[key][0], `cell ${i} ${key}`).toBe(one[key][i]);
    }
  }
}, 20_000);

test('stops at the end of the forcing', () => {
  const g = grid([{ elev: 1500 }]);
  const t0 = at('2026-11-15T00:00:00Z');
  const f = forcing(t0, 10, () => ({ ...flat(-3), precipV: 1 }));
  f.filled[2] = 1;
  f.filled[7] = 4;
  const s = newState(g, t0);
  expect(advance(g, f, s, t0 + 3.5 * HOUR)).toEqual({ hours: 3, filledHours: 1 });   // whole hours only
  expect(s.hour).toBe(t0 + 3 * HOUR);
  expect(advance(g, f, s, t0 + 20 * HOUR)).toEqual({ hours: 7, filledHours: 1 });
  expect(s.hour).toBe(t0 + 10 * HOUR);
  expect(advance(g, f, s, t0 + 30 * HOUR)).toEqual({ hours: 0, filledHours: 0 });
  expect(s.hour).toBe(t0 + 10 * HOUR);
  expect(s.swe[0]).toBeGreaterThan(9);
  // A state from before the forcing starts cannot move.
  const early = newState(g, t0 - HOUR);
  expect(advance(g, f, early, t0 + 5 * HOUR).hours).toBe(0);
  expect(early.hour).toBe(t0 - HOUR);
});

test('the grid and the state must match', () => {
  const g = grid([{ elev: 1500 }, { elev: 1600 }]);
  const s = newState(grid([{ elev: 1500 }]), at('2026-11-15T00:00:00Z'));
  expect(() => advance(g, forcing(s.hour, 2, () => ({})), s, s.hour + HOUR)).toThrow(RangeError);
});

test('recorded season runs clean and keeps its mass', () => {
  const g = fixtureGrid;
  const n = g.w * g.h;
  const s = newState(g, seasonStart);
  const ledger = newLedger(g);
  let worst = 0;
  let bad = 0;
  let snowfall = 0;
  let melt = 0;
  let machine = 0;
  let traces = 0;
  let pisteBelow = 0;                                    // piste cell-hours with less water on the piste than beside it
  let precipV = 0;                                      // the valley's precipitation over the hours run
  const season1 = { snowfall: new Float64Array(n), snowfallP: new Float64Array(n), machine: new Float64Array(n) };
  for (;;) {
    const swe = s.swe.slice();
    const sweP = s.sweP.slice();
    for (const a of Object.values(ledger) as Float64Array[]) a.fill(0);
    const k = (s.hour - season.t0) / HOUR;
    if (advance(g, season, s, s.hour + HOUR, ledger).hours === 0) break;
    precipV += season.precipV[k];
    for (let i = 0; i < n; i++) {
      const off = s.swe[i] - (swe[i] + ledger.snowfall[i] - ledger.melt[i] - ledger.shed[i]);
      const on = s.sweP[i] - (sweP[i] + ledger.snowfallP[i] + ledger.machine[i] - ledger.meltP[i]);
      const err = Math.max(Math.abs(off) / Math.max(1, s.swe[i]), Math.abs(on) / Math.max(1, s.sweP[i]));
      worst = Math.max(worst, err);
      if (!(err < 1e-5)) bad++;
      snowfall += ledger.snowfall[i];
      melt += ledger.melt[i];
      machine += ledger.machine[i];
      season1.snowfall[i] += ledger.snowfall[i];
      season1.snowfallP[i] += ledger.snowfallP[i];
      season1.machine[i] += ledger.machine[i];
      if ((s.swe[i] > 0 && s.swe[i] < SWE_TRACE_MM) || (s.sweP[i] > 0 && s.sweP[i] < SWE_TRACE_MM)) traces++;
      if (g.piste[i] > 0 && s.sweP[i] < s.swe[i]) pisteBelow++;
    }
  }
  expect(traces).toBe(0);
  expect(pisteBelow).toBe(0);
  // No snow from nothing: per cell, the season's snowfall is at most the precipitation that reached its height, and
  // machine snow falls only where there are snow guns.
  let fromNothing = 0;
  for (let i = 0; i < n; i++) {
    const most = precipV * precipFactor(g.elev[i]) * (1 + 1e-9) + 1e-9;
    if (season1.snowfall[i] > most || season1.snowfallP[i] > most) fromNothing++;
    if (season1.machine[i] > 0 && !(g.snowmaking[i] > 0)) fromNothing++;
  }
  expect(fromNothing).toBe(0);
  expect(precipV).toBeGreaterThan(100);
  expect(s.hour).toBe(season.t0 + season.n * HOUR);
  expect(bad, `worst relative ledger error ${worst}`).toBe(0);
  expect(snowfall).toBeGreaterThan(0);
  expect(melt).toBeGreaterThan(0);
  expect(machine).toBeGreaterThan(0);

  let maxDepth = 0;
  for (let i = 0; i < n; i++) {
    for (const v of [s.swe[i], s.rho[i], s.albedo[i], s.sweP[i], s.rhoP[i], s.albedoP[i], s.fresh[i]]) {
      expect(Number.isFinite(v) && v >= 0, `cell ${i}`).toBe(true);
    }
    maxDepth = Math.max(maxDepth, s.swe[i] / s.rho[i], s.sweP[i] / s.rhoP[i]);
    if (g.piste[i] === 0) expect(s.sweP[i]).toBe(0);
  }
  expect(maxDepth).toBeGreaterThan(0);
  expect(maxDepth).toBeLessThan(6);
  // The lowest and the highest tenth of the map.
  const order = [...g.elev.keys()].sort((a, b) => g.elev[a] - g.elev[b]);
  const mean = (idx: number[]) => idx.reduce((sum, i) => sum + s.swe[i], 0) / idx.length;
  const tenth = Math.floor(n / 10);
  expect(mean(order.slice(-tenth))).toBeGreaterThan(mean(order.slice(0, tenth)) + 10);
}, 20_000);   // 4 s alone; the machine's cores are shared

