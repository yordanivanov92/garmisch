import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { DataError, fetchMaskTile, loadCore, loadFeatures, loadLandcover } from '../../../src/data/load';
import { ForcingRangeError, SnowEngine, type Saved, type SavedParts, type SnowEngineOptions, type SnowFields, type SnowStatus } from '../../../src/snow/engine';
import { SECTORS, buildSnowGrid, cellAt, flatPoint, type SnowGrid } from '../../../src/snow/grid';
import { advance, newState } from '../../../src/snow/model';
import { STATIONS, type Reading } from '../../../src/snow/observations';
import { P } from '../../../src/snow/params';
import { buildForcing, trimRows, type BrightSkyRow, type Forcing } from '../../../src/snow/weather';
import { FIXTURE_BASE, readFileFetcher } from '../../fixtures/serve';
import { groomedShares } from '../../../tools/bake/snow';
import { recordedSeason } from '../../../tools/snow/validate';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------------------------- grids

const core = await loadCore(FIXTURE_BASE, readFileFetcher);
const features = await loadFeatures(FIXTURE_BASE, readFileFetcher);
const landcover = await loadLandcover(core.meta, FIXTURE_BASE, readFileFetcher);
const masks = new Map<string, Uint8Array>();
for (const [level, tx, tz, , , hasMask] of core.terrain.tiles) {
  if (level === 2 && hasMask) masks.set(`${tx}_${tz}`, await fetchMaskTile(2, tx, tz, FIXTURE_BASE, readFileFetcher));
}
const level2Mask = (tx: number, tz: number) => masks.get(`${tx}_${tz}`) ?? null;
/** The fixture map's snow grid with these features: shares by the snow bake's reader. */
function gridOf(f: typeof features): SnowGrid {
  const { pisteShare, snowmakingShare } = groomedShares(core.meta, f, level2Mask);
  return buildSnowGrid({ meta: core.meta, logic: core.logic, landcover, pisteShare, snowmakingShare });
}
/** The fixture map's snow grid (128 × 128 cells, 1048–1826 m); its pistes have no snowmaking. */
const fixtureGrid = gridOf(features);
/** The same with snow guns on the first piste (and its segments). */
const first = features.pistes[0].id;
const gunsGrid = gridOf({ ...features, pistes: features.pistes.map((p, k) => (k === 0 ? { ...p, snowmaking: true } : p)),
  segments: features.segments.map((s) => (s.pisteId === first ? { ...s, snowmaking: true } : s)) });

/** Open, flat cells at the given heights, row by row from the north-west corner. */
function flat(w: number, h: number, elevs: number[]): SnowGrid {
  const n = w * h;
  const f = () => new Float32Array(n);
  return { w, h, cell: 40, originE: 0, originN: 0, elev: Float32Array.from(elevs), nx: f(), ny: f().fill(1), nz: f(),
    slope: f(), forest: f(), piste: f(), snowmaking: f(), skyView: f().fill(1), horizon: new Float32Array(n * SECTORS) };
}
/** A row of open, flat cells at the given heights. */
const row = (elevs: number[]): SnowGrid => flat(elevs.length, 1, elevs);

// ---------------------------------------------------------------------------------------------- forcing

const season = recordedSeason();
const START = season.start;
const CU = season.observedUntil;                         // 4 December 2026, 23 UTC: the last fully observed hour's end
const NOW = at('2026-12-05T00:26:00Z');                  // the recording time
const day = (d: number) => START + d * DAY;
/** Tests that run the recorded season on the fixture grid take a few seconds alone; the machine's cores are shared. */
const SEASON_TIMEOUT = 60_000;

interface HourSpec { tV: number; tS: number; rhV: number; rhS: number; precipV: number; cloudV: number; cloudS: number; solarS: number }

/** Synthetic forcing of n hours from t0 (defaults: 0 °C, rh 0.8, dry, overcast), all observed unless said. */
function synthetic(t0: number, n: number, hour: (k: number) => Partial<HourSpec>, observedUntil = t0 + n * HOUR): Forcing {
  const f = () => new Float32Array(n);
  const out: Forcing = { t0, n, tV: f(), tS: f(), rhV: f(), rhS: f(), precipV: f(), cloudV: f(), cloudS: f(), solarS: f(),
    windS: f().fill(3), filled: new Uint8Array(n), observedUntil };
  for (let k = 0; k < n; k++) {
    const h: HourSpec = { tV: 0, tS: 0, rhV: 0.8, rhS: 0.8, precipV: 0, cloudV: 1, cloudS: 1, solarS: NaN, ...hour(k) };
    for (const key of Object.keys(h) as (keyof HourSpec)[]) out[key][k] = h[key];
  }
  return out;
}

/** Hours [from, to) of `f`, as they are; observed up to `to` at most. */
function slice(f: Forcing, from: number, to: number): Forcing {
  const a = (from - f.t0) / HOUR;
  const b = (to - f.t0) / HOUR;
  return { t0: from, n: b - a, tV: f.tV.slice(a, b), tS: f.tS.slice(a, b), rhV: f.rhV.slice(a, b), rhS: f.rhS.slice(a, b),
    precipV: f.precipV.slice(a, b), cloudV: f.cloudV.slice(a, b), cloudS: f.cloudS.slice(a, b), solarS: f.solarS.slice(a, b),
    windS: f.windS.slice(a, b), filled: f.filled.slice(a, b), observedUntil: Math.min(f.observedUntil, to) };
}

/** `a` followed by `b`, observed as `a` is. */
function join(a: Forcing, b: Forcing): Forcing {
  const cat = <T extends Float32Array | Uint8Array>(x: T, y: T): T => {
    const out = new (x.constructor as new (n: number) => T)(x.length + y.length);
    out.set(x);
    out.set(y, x.length);
    return out;
  };
  return { t0: a.t0, n: a.n + b.n, tV: cat(a.tV, b.tV), tS: cat(a.tS, b.tS), rhV: cat(a.rhV, b.rhV), rhS: cat(a.rhS, b.rhS),
    precipV: cat(a.precipV, b.precipV), cloudV: cat(a.cloudV, b.cloudV), cloudS: cat(a.cloudS, b.cloudS),
    solarS: cat(a.solarS, b.solarS), windS: cat(a.windS, b.windS), filled: cat(a.filled, b.filled), observedUntil: a.observedUntil };
}

/** A heavy snowfall: 3 mm an hour in the valley. */
const STORM: Partial<HourSpec> = { tV: -4, tS: -12, rhV: 0.95, rhS: 0.95, precipV: 3 };

/**
 * A forcing as fetched at `to`: `f`'s hours [from, to), observed up to `to` at most, then a day of forecast hours. The
 * forecast is a storm, so an update that computed any hour past the observed end would put its snow into the state.
 */
function cut(f: Forcing, from: number, to: number): Forcing {
  const obs = slice(f, from, to);
  return join(obs, synthetic(to, 24, () => STORM, to));
}

/** `f`'s observed hours followed by `days` synthetic forecast days. */
function appendForecast(f: Forcing, days: number, hour: (k: number) => Partial<HourSpec>): Forcing {
  return join(slice(f, f.t0, f.observedUntil), synthetic(f.observedUntil, days * 24, hour, f.observedUntil));
}

const reading = (station: string, iso: string, depthCm: number): Reading =>
  ({ station, elev: STATIONS[station].elev, at: at(iso), depthCm });
const band = (cm: number) => Math.max(P.deadbandMinCm, P.deadbandShare * cm);
const modelCm = (s: SnowStatus, station: string) => s.stations.find((x) => x.station === station)?.modelCm ?? NaN;

function expectSameFields(a: SnowFields, b: SnowFields): void {
  expect(a.at).toBe(b.at);
  expect([a.w, a.h]).toEqual([b.w, b.h]);
  for (const key of ['depthMm', 'pisteDepthMm', 'sweMm', 'pisteSweMm', 'freshMm'] as const) expect(a[key], key).toEqual(b[key]);
}

/** Every part of `e`'s saved state, as a store holds them: what restore() takes. */
function parts(e: SnowEngine): SavedParts {
  const s = e.save({ allSnapshots: true });
  return { version: s.version, grid: s.grid, current: s.current, snapshots: s.newSnapshots };
}

/** The engine's status without changing it: an update to the hour it is at, with nothing new. */
function statusOf(e: SnowEngine, f: Forcing): SnowStatus {
  return e.update(f, [], e.fieldsNow().at);
}

/** Whether `run` throws the ForcingRangeError of a forcing that does not reach back far enough. */
function needsOlderForcing(run: () => unknown): boolean {
  try {
    run();
    return false;
  } catch (e) {
    if (e instanceof ForcingRangeError) {
      expect(e).toBeInstanceOf(DataError);
      expect(Number.isFinite(e.needFromMs) && e.needFromMs % HOUR === 0).toBe(true);
      return true;
    }
    throw e;
  }
}

/** The engine over the recorded season to its last observed hour, with every reading; computed once, never updated. */
let seasonRun: { engine: SnowEngine; status: SnowStatus } | null = null;
function fullSeason(): { engine: SnowEngine; status: SnowStatus } {
  if (!seasonRun) {
    const engine = new SnowEngine(fixtureGrid, START);
    seasonRun = { engine, status: engine.update(season.forcing, season.readings, NOW) };
  }
  return seasonRun;
}

// ---------------------------------------------------------------------------------------------- tests

test('update over the recorded season', () => {
  const { engine, status } = fullSeason();
  expect(status.computedUntil).toBe(CU);
  expect(status.observedUntil).toBe(CU);
  expect(status.lastReadingAt).toBe(CU);                 // the hourly stations' reading of 23 UTC (the 00 UTC one waits for its hour)
  expect(status.skippedReadings).toBe(0);
  expect(status.filledHours).toBeGreaterThanOrEqual(0);
  expect(status.filledHours).toBeLessThanOrEqual((CU - START) / HOUR);
  // The last correction: after the newest daily reading, at an hourly reading at most at the computed hour.
  expect(status.correctedAt).toBeGreaterThan(at('2026-12-03T06:00:00Z'));
  expect(status.correctedAt).toBeLessThanOrEqual(CU);
  expect(status.correctedAt! % HOUR).toBe(0);

  expect(status.stations.map((s) => s.station)).toEqual(['01550', '01734', 'Z917_', 'Z914_']);
  const measured = Object.fromEntries(status.stations.map((s) => [s.station, s.measuredCm]));
  // Garmisch: its hourly reading (10963, the same place) of 23 UTC is newer than its daily one; Eibsee: daily, 3 December.
  expect(measured).toEqual({ '01550': 6, '01734': 27, Z917_: 41, Z914_: 39 });
  // Each with its own time: the hourly ones of the computed hour, Eibsee's of its morning.
  expect(Object.fromEntries(status.stations.map((s) => [s.station, s.measuredAt])))
    .toEqual({ '01550': CU, '01734': at('2026-12-03T06:00:00Z'), Z917_: CU, Z914_: CU });
  for (const s of status.stations) {
    expect(s.elev).toBe(STATIONS[s.station].elev);
    expect(Number.isFinite(s.modelCm) && s.modelCm >= 0, s.station).toBe(true);
    if (s.station === '01734') continue;                 // a check station: not corrected
    // Read at the computed hour: either corrected to the reading or already within the deadband of it.
    expect(Math.abs(s.modelCm - (s.measuredCm as number)), s.station).toBeLessThanOrEqual(band(s.measuredCm as number) + 1e-9);
  }
  expect(modelCm(status, 'Z914_')).toBeGreaterThan(20);

  const fields = engine.fieldsNow();
  expect(fields.at).toBe(CU);
  expect([fields.w, fields.h]).toEqual([fixtureGrid.w, fixtureGrid.h]);
  expect(fields.depthMm.some((v) => v > 100)).toBe(true);
  expect(engine.fieldsNow()).toBe(fields);               // the same object until the state changes
  // Pistes are compared by water content: never less on a piste than beside it, whatever the forest, after a season with
  // its corrections.
  let pisteCells = 0;
  let below = 0;
  for (let i = 0; i < fixtureGrid.w * fixtureGrid.h; i++) {
    if (!(fixtureGrid.piste[i] > 0)) continue;
    pisteCells++;
    if (fields.pisteSweMm[i] < fields.sweMm[i]) below++;
  }
  expect(pisteCells).toBeGreaterThan(100);
  expect(below).toBe(0);

  // With the daily readings alone: the newest daily reading is applied, whatever the depth, and brings Garmisch's point
  // nearer to it than the run without that reading.
  const daily = season.readings.filter((r) => STATIONS[r.station].kind === 'daily');
  const newest = at('2026-12-03T06:00:00Z');
  const d = new SnowEngine(row([719, 1500]), START).update(season.forcing, daily, newest);
  const without = new SnowEngine(row([719, 1500]), START).update(season.forcing, daily.filter((r) => r.at < newest), newest);
  expect(d.correctedAt).toBe(newest);
  expect(d.lastReadingAt).toBe(newest);
  expect(d.stations[0].measuredCm).toBe(5);
  expect(Math.abs(d.stations[0].modelCm - 5)).toBeLessThan(Math.abs(without.stations[0].modelCm - 5));
  expect(d.quietReadings).toBe(0);                       // daily readings are always applied
}, SEASON_TIMEOUT);

test('incremental equals one go', () => {
  const full = fullSeason();
  // The readings as they arrive: the hourly ones an hour late, the daily ones (DWD publishes them the next day) a day
  // late. Each that arrives for an hour already computed is counted (a quiet hour stays quiet) or re-runs from a saved
  // state.
  const delivered = (now: number) => season.readings.filter((r) =>
    r.at <= now - (STATIONS[r.station].kind === 'daily' ? DAY : HOUR));

  // The forcing cut at day 30, then the whole forcing (with the reading of the morning of day 29 arriving only then).
  const a = new SnowEngine(fixtureGrid, START);
  const first = a.update(cut(season.forcing, START, day(30)), delivered(day(30)), day(30));
  expect(first.computedUntil).toBe(day(30));
  const at30 = parts(a);
  expect(a.update(season.forcing, season.readings, NOW)).toEqual(full.status);
  expectSameFields(a.fieldsNow(), full.engine.fieldsNow());

  // From day 30 to the last day in one step, then hour by hour over the last day, each time with the forcing from the
  // hour computed before if that is enough, else all of it. Without hourly copies, a re-run starts at a 06 UTC snapshot,
  // so the short forcing is enough only when the late readings left their hour quiet: counted, no re-run. On the
  // recorded last day every hourly reading stays in the band but the day-late daily reading re-runs; a re-run from an
  // hourly copy is tested below.
  const T0 = at('2026-12-04T00:00:00Z');
  const b = SnowEngine.restore(fixtureGrid, at30, { hourlyCopies: 0 });
  b.update(cut(season.forcing, START, T0), delivered(T0), T0);
  const used = { counted: 0, snapshot: 0 };
  for (let h = T0 + HOUR; h <= CU; h += HOUR) {
    const go = (from: number) => () => b.update(cut(season.forcing, from, h), delivered(h), h + 10 * 60_000);
    if (!needsOlderForcing(go(h - HOUR))) used.counted++;
    else {
      go(START)();
      used.snapshot++;
    }
    const s = statusOf(b, season.forcing);
    expect(s.computedUntil).toBe(h);
    expect(s.skippedReadings).toBe(0);
  }
  expect(used.counted, JSON.stringify(used)).toBeGreaterThan(used.snapshot);   // most hours: counted, not re-run
  expect(used.snapshot, JSON.stringify(used)).toBeGreaterThan(0);
  expect(b.update(season.forcing, season.readings, NOW)).toEqual(full.status);
  expectSameFields(b.fieldsNow(), full.engine.fieldsNow());
}, SEASON_TIMEOUT);

test('resumes after a gap', () => {
  const upTo = (t: number) => season.readings.filter((r) => r.at <= t);
  const e = new SnowEngine(fixtureGrid, START);
  e.update(cut(season.forcing, START, day(30)), upTo(day(30)), day(30));
  const saved = parts(e);

  // The app was closed for 15 days; the forcing is fetched from day 20.
  const r = SnowEngine.restore(fixtureGrid, saved);
  expectSameFields(r.fieldsNow(), e.fieldsNow());
  const status = r.update(cut(season.forcing, day(20), day(45)), upTo(day(45)), day(45));
  expect(status.computedUntil).toBe(day(45));
  expect(status.lastReadingAt).toBe(day(44) + 6 * HOUR);  // how old the last measurement is
  const ref = new SnowEngine(fixtureGrid, START);
  expect(ref.update(cut(season.forcing, START, day(45)), upTo(day(45)), day(45))).toEqual(status);
  expectSameFields(r.fieldsNow(), ref.fieldsNow());

  // A forcing from day 40 does not reach the saved hour: ForcingRangeError naming it, and the engine is unchanged.
  const late = SnowEngine.restore(fixtureGrid, saved);
  const f40 = cut(season.forcing, day(40), day(45));
  expect(() => late.update(f40, upTo(day(45)), day(45))).toThrow(ForcingRangeError);
  expect(() => late.update(f40, upTo(day(45)), day(45))).toThrow(`forcing does not reach back to ${iso(day(30))}`);
  try {
    late.update(f40, upTo(day(45)), day(45));
  } catch (e) {
    expect((e as ForcingRangeError).needFromMs).toBe(day(30));
  }
  expect(parts(late)).toEqual(saved);
  // Without new readings, nothing older than the stored hour is needed.
  expect(() => late.update(cut(season.forcing, day(30), day(45)), [], day(45))).not.toThrow();
}, SEASON_TIMEOUT);

test('bad input leaves the engine as it was', () => {
  const g = row([719, 1500, 2420]);
  const T1 = at('2026-12-02T12:00:00Z');
  const T2 = at('2026-12-04T12:00:00Z');
  const upTo = (t: number) => season.readings.filter((r) => r.at <= t);
  const e = new SnowEngine(g, START);
  const s1 = e.update(cut(season.forcing, START, T1), upTo(T1), T1);
  const saved = parts(e);
  const fields = e.fieldsNow();
  const unchanged = () => {
    expect(parts(e)).toEqual(saved);
    expectSameFields(e.fieldsNow(), fields);
    expect(statusOf(e, cut(season.forcing, START, T1))).toEqual(s1);
  };

  /** What `run` throws: a DataError that is not a ForcingRangeError (bad data, not a forcing too short). */
  const malformed = (run: () => unknown, what: string) => {
    let thrown: unknown = null;
    try {
      run();
    } catch (err) {
      thrown = err;
    }
    expect(thrown, what).toBeInstanceOf(DataError);
    expect(thrown, what).not.toBeInstanceOf(ForcingRangeError);
  };
  // A value that is not a number in the middle of the hours to run (with a late daily reading, so a re-run too).
  for (const key of ['tV', 'precipV'] as const) {
    const bad = cut(season.forcing, START, T2);
    bad[key][(at('2026-12-03T18:00:00Z') - START) / HOUR] = NaN;
    malformed(() => e.update(bad, upTo(T2), T2), key);
    expect(() => e.update(bad, upTo(T2), T2), key).toThrow(`${key} is NaN in the hour 2026-12-03T18:00:00.000Z`);
    unchanged();
  }
  const negative = cut(season.forcing, START, T2);
  negative.precipV[(at('2026-12-03T18:00:00Z') - START) / HOUR] = -1;
  malformed(() => e.update(negative, upTo(T2), T2), 'negative precipitation');
  unchanged();
  const noHours = { ...cut(season.forcing, START, T2), n: -1 };
  malformed(() => e.update(noHours, upTo(T2), T2), 'malformed forcing');
  unchanged();
  // A forecast over such hours too.
  const nanAhead = cut(season.forcing, START, T2);
  nanAhead.tS[(T1 + 5 * HOUR - START) / HOUR] = NaN;
  malformed(() => e.forecast(nanAhead, [T1 + 10 * HOUR]), 'forecast');
  expect(e.forecast(nanAhead, [T1 + 5 * HOUR])).toHaveLength(1);   // the hours before it are fine

  // The next good update gives what a fresh engine gives.
  const good = e.update(cut(season.forcing, START, T2), upTo(T2), T2);
  const fresh = new SnowEngine(g, START);
  expect(fresh.update(cut(season.forcing, START, T2), upTo(T2), T2)).toEqual(good);
  expectSameFields(e.fieldsNow(), fresh.fieldsNow());
  expect(parts(e)).toEqual(parts(fresh));

  // An end of observations that is not a whole hour: the hours before it.
  const half = { ...cut(season.forcing, START, T2 + 2 * HOUR), observedUntil: T2 + HOUR + 30 * 60_000 };
  const s = e.update(half, [], T2 + 2 * HOUR);
  expect([s.computedUntil, s.observedUntil]).toEqual([T2 + HOUR, T2 + HOUR]);
  expect(fresh.update(cut(season.forcing, START, T2 + HOUR), [], T2 + 2 * HOUR)).toEqual(s);
  expect(parts(e)).toEqual(parts(fresh));

  expect(() => new SnowEngine(g, START + 1)).toThrow(RangeError);
  expect(() => new SnowEngine(g, START, { hourlyCopies: -1 })).toThrow(RangeError);
});

test('a forcing behind the state is nothing new: nothing is computed, its readings wait', () => {
  const g = row([719, 1500, 2420]);
  const T1 = at('2026-12-02T12:00:00Z');
  const T2 = at('2026-12-04T12:00:00Z');
  const late = reading('01550', '2026-12-02T06:00:00Z', 40);               // far from the model: a re-run when applied
  const others = season.readings.filter((r) => r.at <= T2 && !(r.station === late.station && r.at === late.at));
  const e = new SnowEngine(g, START);
  const s1 = e.update(cut(season.forcing, START, T1), others.filter((r) => r.at <= T1), T1);
  const fields = e.fieldsNow();

  // Observations that end 10 h before the hour computed: no throw, the status unchanged but for the forcing's end, which
  // says that nothing was computed from it; the late reading waits.
  const behind = cut(season.forcing, START, T1 - 10 * HOUR);
  const s2 = e.update(behind, [], T1 + 2 * HOUR);
  expect(s2).toEqual({ ...s1, observedUntil: T1 - 10 * HOUR });
  expect(s2.observedUntil).toBeLessThan(s2.computedUntil);
  const s3 = e.update(behind, [late], T1 + 2 * HOUR);
  expect(s3).toEqual({ ...s1, observedUntil: T1 - 10 * HOUR, pendingReadings: 1 });
  expect(e.fieldsNow()).toBe(fields);
  // The same reading again, or one the engine has already, adds nothing to wait for.
  const known = others.filter((r) => r.at <= T1);
  expect(e.update(behind, [late, known[known.length - 1]], T1 + 2 * HOUR).pendingReadings).toBe(1);
  // A forcing that starts after the state and ends before it: nothing new either.
  expect(e.update(cut(season.forcing, T1 - 20 * HOUR, T1 - 10 * HOUR), [], T1).computedUntil).toBe(T1);

  // The waiting reading is saved with the state.
  const r = SnowEngine.restore(g, parts(e));
  expect(parts(r)).toEqual(parts(e));
  expect(r.update(behind, [], T1 + 2 * HOUR).pendingReadings).toBe(1);

  // The next update that reaches the state applies it: the same as one go with every reading, with the readings given
  // then (and with them the restored engine).
  const ref = new SnowEngine(g, START);
  const refStatus = ref.update(cut(season.forcing, START, T2), [...others, late], T2);
  expect(refStatus.pendingReadings).toBe(0);
  for (const x of [e, r]) {
    const done = x.update(cut(season.forcing, START, T2), others, T2);
    expect(done).toEqual(refStatus);
    expect(done.observedUntil).toBe(done.computedUntil);
    expectSameFields(x.fieldsNow(), ref.fieldsNow());
    expect(parts(x)).toEqual(parts(ref));
  }
  expect(modelCm(refStatus, '01550')).not.toBe(modelCm(new SnowEngine(g, START).update(cut(season.forcing, START, T2), others, T2), '01550'));
});

test('a clock far ahead of the forcing does not start a new season', () => {
  // The device clock ten months on, the forcing unchanged: the season is the forcing's, nothing is reset or computed.
  const g = row([719, 1500, 2420]);
  const e = new SnowEngine(g, START);
  const s = e.update(season.forcing, season.readings, NOW);
  const saved = parts(e);
  const fields = e.fieldsNow();
  const ahead = NOW + 300 * DAY;
  expect(e.update(season.forcing, [], ahead)).toEqual(s);
  expect(e.update(cut(season.forcing, START, CU), season.readings, ahead)).toEqual(s);
  expect(parts(e)).toEqual(saved);
  expect(e.fieldsNow()).toBe(fields);
  // A reading that arrives late, with the clock ahead, is applied in the forcing's season as on time.
  const late = season.readings.find((r) => r.station === '01550' && r.at === at('2026-12-03T06:00:00Z')) as Reading;
  const l = new SnowEngine(g, START);
  l.update(season.forcing, season.readings.filter((r) => r !== late), NOW);
  expect(l.update(season.forcing, [late], ahead)).toEqual(s);
  expect(parts(l)).toEqual(saved);
  // A forcing of the next season does start it.
  const t1 = at('2027-10-01T00:00:00Z');
  const next = synthetic(t1, 24, () => ({ tV: 5, tS: -2 }));
  const reset = e.update(next, [], t1 + DAY + 300 * DAY);
  expect([reset.computedUntil, reset.lastReadingAt]).toEqual([t1 + DAY, null]);
});

test('the newest computed hour runs on observed weather only', () => {
  // Bright Sky's precipitation and sunshine are totals of the hour before a row. The recorded rows with a downpour and
  // full sun in the first forecast row: the state computed from them is the same as from the recorded ones.
  const file = (dwd: string) => JSON.parse(readFileSync(new URL(`../../fixtures/snow/weather-${dwd}.json`, import.meta.url), 'utf8'));
  const valley = file('01550');
  const summit = file('05792');
  const first = Math.min(at(valley.firstForecastAt), at(summit.firstForecastAt));
  const rows = (f: { rows: BrightSkyRow[] }, change: Partial<BrightSkyRow>) =>
    trimRows({ weather: f.rows.map((r) => (at(r.timestamp) === first ? { ...r, ...change } : r)) });
  const plain = buildForcing(rows(valley, {}), rows(summit, {}), new Date(first));
  const storm = { precipitation: 30, sunshine: 60, solar: 0.9, temperature: -5 };
  const stormy = buildForcing(rows(valley, storm), rows(summit, storm), new Date(first));
  expect(stormy.precipV[(first - HOUR - stormy.t0) / HOUR]).toBe(30);      // in the forcing: the hour before the row
  expect(plain.observedUntil).toBe(first - HOUR);

  const g = row([719, 1500, 2420]);
  const a = new SnowEngine(g, START);
  const b = new SnowEngine(g, START);
  const sa = a.update(plain, [], NOW);
  expect(b.update(stormy, [], NOW)).toEqual(sa);
  expect(sa.computedUntil).toBe(first - HOUR);
  expectSameFields(b.fieldsNow(), a.fieldsNow());
  expect(parts(b)).toEqual(parts(a));
  // The forecast does carry it.
  const fa = a.forecast(plain, [first])[0];
  const fb = b.forecast(stormy, [first])[0];
  expect(fb.sweMm[2]).toBeGreaterThan(fa.sweMm[2] + 20);
});

test('summit wind is not needed', () => {
  const g = row([719, 2420]);
  const calm = { ...season.forcing, windS: new Float32Array(season.forcing.n).fill(NaN) };
  const a = new SnowEngine(g, START);
  const b = new SnowEngine(g, START);
  expect(b.update(calm, season.readings, NOW)).toEqual(a.update(season.forcing, season.readings, NOW));
  expectSameFields(b.fieldsNow(), a.fieldsNow());
});

test('a daily reading up to the daily horizon late is applied; an older one is skipped and counted', () => {
  // The daily reading of 1 December arrives 70 h and 77 h late (the horizon is P.correctMaxAgeDailyH = 78 h): applied, as
  // if it had come on time. 80 h late: skipped, counted once, the snow unchanged.
  const g = row([719, 1500, 1800, 2420]);
  const late = reading('01550', '2026-12-01T06:00:00Z', 25);           // far from the model's few cm: it moves the snow
  const others = season.readings.filter((r) => !(r.station === late.station && r.at === late.at));
  const f = cut(season.forcing, START, CU);
  expect(P.correctMaxAgeDailyH).toBeGreaterThanOrEqual(77);
  for (const hoursLate of [70, 77]) {
    const T = late.at + hoursLate * HOUR;
    const ref = new SnowEngine(g, START);
    const refStatus = ref.update(f, [...others, late], T);
    const e = new SnowEngine(g, START);
    const before = e.update(f, others, T);
    // The re-run needs the forcing from the snapshot at or before the reading's hour.
    expect(needsOlderForcing(() => e.update(cut(season.forcing, late.at + HOUR, CU), [late], T))).toBe(true);
    expect(e.update(f, [late], T), `${hoursLate} h`).toEqual(refStatus);
    expectSameFields(e.fieldsNow(), ref.fieldsNow());
    expect(modelCm(refStatus, '01550')).not.toBe(modelCm(before, '01550'));
  }

  const T = late.at + 80 * HOUR;
  const e = new SnowEngine(g, START);
  e.update(f, others, T);
  const fields = e.fieldsNow();
  expect(e.update(f, [late], T).skippedReadings).toBe(1);
  expect(e.update(f, [late], T).skippedReadings).toBe(1);
  expectSameFields(e.fieldsNow(), fields);
  // The saved state keeps the count and what it has seen.
  const r = SnowEngine.restore(g, parts(e));
  expect(r.update(f, [late], T).skippedReadings).toBe(1);
  expect(parts(r)).toEqual(parts(e));
});

test('a reading of the first hours of the season, late, re-runs from the season start', () => {
  const g = row([719, 2420]);
  const f = synthetic(START, 12, (k) => (k < 3 ? { tV: -2, tS: -12, rhV: 0.95, rhS: 0.95, precipV: 1 } : {}));
  const first = reading('Z914_', iso(START + 2 * HOUR), 20);              // before the first 06 UTC snapshot
  const ref = new SnowEngine(g, START, { hourlyCopies: 0 });
  const refStatus = ref.update(f, [first], START + 4 * HOUR);
  const e = new SnowEngine(g, START, { hourlyCopies: 0 });
  e.update(f, [], START + 4 * HOUR);
  expect(e.update(f, [first], START + 4 * HOUR)).toEqual(refStatus);
  expect(refStatus.correctedAt).toBe(first.at);
  expectSameFields(e.fieldsNow(), ref.fieldsNow());
});

test('hourly readings within the deadband change nothing', () => {
  // 2420 m (Zugspitzplatt): snow, then cold, dry, overcast days. One reading sets the depth; the readings after it
  // scatter around the station point's depth by less than the band and must leave the snow exactly as without them.
  const g = row([1800, 2420, 2600]);
  const t0 = at('2026-12-01T00:00:00Z');
  const f = synthetic(t0, 4 * 24, (k) => (k < 20 ? { tV: -2, tS: -12, rhV: 0.95, rhS: 0.95, precipV: 2 } : { tV: -6, tS: -15 }));
  const set = reading('Z914_', '2026-12-02T00:00:00Z', 30);                // far from the model: applied
  const plain = new SnowEngine(g, t0);
  const depth: number[] = [];                                               // the point's depth k hours after the reading
  for (let k = 0; k <= 10; k++) depth.push(modelCm(plain.update(f, [set], set.at + k * HOUR), 'Z914_'));
  const noisy = [1, 2, 3, 4, 5, 6, 7, 8].map((k) => reading('Z914_', iso(set.at + k * HOUR), depth[k] + (k % 2 ? 0.9 : -0.9) * band(depth[k])));

  const quiet = new SnowEngine(g, t0);
  const fresh = new SnowEngine(g, t0);
  for (let h = set.at; h <= set.at + 10 * HOUR; h += HOUR) {
    const a = quiet.update(f, [set, ...noisy], h);
    const b = fresh.update(f, [set], h);
    expectSameFields(quiet.fieldsNow(), fresh.fieldsNow());
    expect(a.correctedAt).toBe(set.at);
    expect(a.quietReadings).toBe(Math.min(noisy.length, (h - set.at) / HOUR));
    expect(b.quietReadings).toBe(0);
    expect(modelCm(a, 'Z914_')).toBe(modelCm(b, 'Z914_'));
  }

  // A reading outside the band is applied.
  const jump = reading('Z914_', iso(set.at + 11 * HOUR), depth[10] + 3 * band(depth[10]));
  expect(quiet.update(f, [jump], jump.at).correctedAt).toBe(jump.at);
});

test('a quiet hourly station is not pulled to its reading when another station moves the hour', () => {
  // Cells at 1500, 1800 (Osterfelderkopf, Z917_), 2100, 2420 (Zugspitzplatt, Z914_) and 2600 m.
  const g = row([1500, 1800, 2100, 2420, 2600]);
  const xOf = (k: number) => (k + 0.5 - g.w / 2) * g.cell;
  const t0 = at('2026-12-01T00:00:00Z');
  const f = synthetic(t0, 3 * 24, (k) => (k < 20 ? { tV: -2, tS: -12, rhV: 0.95, rhS: 0.95, precipV: 2 } : { tV: -6, tS: -15 }));
  const H = at('2026-12-02T00:00:00Z');
  const before = new SnowEngine(g, t0);                                    // the state at H before its correction
  const probe = before.update(f, [], H);
  const z917 = modelCm(probe, 'Z917_');
  const z914 = modelCm(probe, 'Z914_');
  const inBand = [reading('Z917_', iso(H), z917 + 0.5 * band(z917)), reading('Z914_', iso(H), z914 - 0.5 * band(z914))];
  const out = reading('Z914_', iso(H), z914 + 3 * band(z914));

  // Both within the band: nothing applied, both counted.
  const q = new SnowEngine(g, t0).update(f, inBand, H);
  expect([q.correctedAt, q.quietReadings]).toEqual([null, 2]);
  // Z914_ out of it: the hour is applied; Z917_'s reading is counted, not applied. The order the readings come in does
  // not matter.
  const mixed = [inBand[0], out];
  const a = new SnowEngine(g, t0);
  const b = new SnowEngine(g, t0);
  const sa = a.update(f, mixed, H);
  expect(b.update(f, [...mixed].reverse(), H)).toEqual(sa);
  expect(parts(a)).toEqual(parts(b));
  expect([sa.correctedAt, sa.quietReadings]).toEqual([H, 1]);
  // The quiet station's point and cell are bit for bit as before the correction; the moving station's are not.
  expect(modelCm(sa, 'Z917_')).toBe(z917);
  expect(a.depthAt(xOf(1), 0, false)).toBe(before.depthAt(xOf(1), 0, false));
  expect(modelCm(sa, 'Z914_')).not.toBe(z914);
  expect(a.depthAt(xOf(3), 0, false)).not.toBe(before.depthAt(xOf(3), 0, false));
  // It anchors its height at the model's depth: between the two stations the correction differs from Z914_'s alone.
  const alone = new SnowEngine(g, t0);
  alone.update(f, [out], H);
  expect(a.depthAt(xOf(3), 0, false)).toBe(alone.depthAt(xOf(3), 0, false));
  expect(a.depthAt(xOf(2), 0, false)).not.toBe(alone.depthAt(xOf(2), 0, false));
  // Of two readings of one station in the hour, only the newest counts.
  const twice = [reading('Z914_', iso(H - 30 * 60_000), z914 + 5 * band(z914)), reading('Z914_', iso(H), z914)];
  expect(new SnowEngine(g, t0).update(f, twice, H)).toMatchObject({ correctedAt: null, quietReadings: 1 });
});

test('a late hourly reading: counted without a re-run when its hour stays quiet, else re-run from an hourly copy', () => {
  const g = row([719, 1500, 2100, 2420]);
  const f = cut(season.forcing, START, CU);
  const TL = at('2026-12-04T12:00:00Z');
  const others = season.readings.filter((r) => r.at <= TL);

  // Two hours late, within the band of the point's depth at its hour, which had no reading: counted, and the engine
  // needs no forcing before the hour it is at.
  const H = TL - 2 * HOUR;
  const atH = new SnowEngine(g, START).update(f, others.filter((r) => r.at <= H - HOUR), H);
  const depthAtH = modelCm(atH, 'Z914_');
  for (const opts of [{}, { hourlyCopies: 0 }] as SnowEngineOptions[]) {
    const withoutH = others.filter((r) => r.at !== H);                     // no reading at all in the hour H
    const lateQuiet = reading('Z914_', iso(H), depthAtH + 0.5 * band(depthAtH));
    const ref = new SnowEngine(g, START, opts);
    const refStatus = ref.update(f, [...withoutH, lateQuiet], TL);
    const e = new SnowEngine(g, START, opts);
    e.update(f, withoutH, TL);
    expect(e.update(cut(season.forcing, TL, CU), [lateQuiet], TL)).toEqual(refStatus);
    expect(parts(e)).toEqual(parts(ref));
    expectSameFields(e.fieldsNow(), ref.fieldsNow());
    // The count is in the saved states after H too: a re-run from one of them (a changed reading of the next hour)
    // still equals one go.
    const next = reading('Z914_', iso(H + HOUR), depthAtH + 6 * band(depthAtH));
    const withNext = [...withoutH.filter((r) => !(r.station === next.station && r.at === next.at)), lateQuiet, next];
    const refNext = new SnowEngine(g, START, opts).update(f, withNext, TL);
    expect(e.update(f, [next], TL)).toEqual(refNext);

    // Out of the band: re-run, from 3 h back at most with the hourly copies, from the 06 UTC snapshot without.
    const lateOut = reading('Z914_', iso(H), depthAtH + 4 * band(depthAtH));
    const ref2 = new SnowEngine(g, START, opts);
    const refStatus2 = ref2.update(f, [...withoutH, lateOut], TL);
    expect(modelCm(refStatus2, 'Z914_')).not.toBe(modelCm(refStatus, 'Z914_'));
    const e2 = new SnowEngine(g, START, opts);
    e2.update(f, withoutH, TL);
    expect(needsOlderForcing(() => e2.update(cut(season.forcing, TL, CU), [lateOut], TL))).toBe(true);
    expect(needsOlderForcing(() => e2.update(cut(season.forcing, TL - 3 * HOUR, CU), [lateOut], TL))).toBe(opts.hourlyCopies === 0);
    expect(e2.update(f, [lateOut], TL)).toEqual(refStatus2);
    expectSameFields(e2.fieldsNow(), ref2.fieldsNow());

    // In band, but for an hour that was applied (another station moved it): it adds an anchor, so the hour is re-run.
    const z917 = modelCm(atH, 'Z917_');
    const lateAnchor = reading('Z917_', iso(H), z917 + 0.5 * band(z917));
    const ref3 = new SnowEngine(g, START, opts);
    const refStatus3 = ref3.update(f, [...withoutH, lateOut, lateAnchor], TL);
    expect(ref3.depthAt((2 + 0.5 - g.w / 2) * g.cell, 0, false)).not.toBe(ref2.depthAt((2 + 0.5 - g.w / 2) * g.cell, 0, false));
    const e3 = new SnowEngine(g, START, opts);
    e3.update(f, [...withoutH, lateOut], TL);
    expect(needsOlderForcing(() => e3.update(cut(season.forcing, TL, CU), [lateAnchor], TL))).toBe(true);
    expect(e3.update(f, [lateAnchor], TL)).toEqual(refStatus3);
    expect(parts(e3)).toEqual(parts(ref3));
  }
});

test('forecast does not touch the state', () => {
  const { engine } = fullSeason();
  const before = engine.fieldsNow();
  const savedBefore = parts(engine);
  const end = season.forcing.t0 + season.forcing.n * HOUR;
  const times = [CU - HOUR, CU, CU + HOUR, CU + DAY + 30 * 60_000, CU + 5 * DAY, end, end + HOUR, end + 5 * DAY];
  const out = engine.forecast(season.forcing, times);
  // Before the computed hour or beyond the forcing: dropped. Each field names its hour.
  expect(out.map((f) => f.at)).toEqual([CU, CU + HOUR, CU + DAY, CU + 5 * DAY, end]);
  expectSameFields(out[0], before);
  expect(engine.fieldsNow()).toBe(before);
  expect(parts(engine)).toEqual(savedBefore);
  // The same forecast again gives the same fields.
  expectSameFields(engine.forecast(season.forcing, [CU + DAY])[0], out[2]);
  expect(() => engine.forecast(season.forcing, [CU + DAY, CU])).toThrow(RangeError);
  expect(() => engine.forecast(cut(season.forcing, CU + DAY, end), [CU + 2 * DAY])).toThrow(DataError);
}, SEASON_TIMEOUT);

test('a snowfall the model missed is added as new snow, at the model\'s snowfall density', () => {
  // Garmisch reads 0 cm one morning and 12 cm the next, while the model rained through the night (+3 °C): the rise is
  // all new snow, and its water is what 12 cm of new snow holds by the model's snowfall rule (about 12 mm), not 12 cm
  // at the repair density P.correctAddRho (30 mm).
  const t0 = at('2026-12-08T00:00:00Z');
  const f = synthetic(t0, 36, (k) => (k >= 18 && k < 30 ? { tV: 3, tS: 3, rhV: 0.95, rhS: 0.95, precipV: 1.5 } : { tV: -1, tS: -1 }));
  const g = row([719]);
  const readings = [reading('01550', '2026-12-08T06:00:00Z', 0), reading('01550', '2026-12-09T06:00:00Z', 12)];
  const e = new SnowEngine(g, t0);
  e.update(f, readings.slice(0, 1), at('2026-12-09T05:00:00Z'));
  const before = e.fieldsNow().sweMm[0];
  expect(before).toBe(0);                                                            // the model has no snow
  const status = e.update(f, readings, at('2026-12-09T06:00:00Z'));
  expect(status.correctedAt).toBe(at('2026-12-09T06:00:00Z'));
  const after = e.fieldsNow();
  expect(after.depthMm[0]).toBeCloseTo(120, -1);
  expect(Math.abs(after.sweMm[0] - before - 12)).toBeLessThanOrEqual(0.3 * 12);
});

test('forecastEach gives what forecast gives and allocates one fields object', () => {
  const g = row([900, 1500, 2400]);
  g.piste[1] = 1;
  const e = new SnowEngine(g, START);
  e.update(season.forcing, season.readings, NOW);
  // A light snowfall in the first forecast hour, then dry and cold: at 900 m the new snow shows, then fades below a trace.
  const f = appendForecast(season.forcing, 6, (k) => ({ ...STORM, precipV: k === 0 ? 0.6 : 0, tV: -2 }));
  const end = f.t0 + f.n * HOUR;
  const times = [CU - HOUR, CU, CU + 90 * 60_000, CU + DAY, CU + 2 * DAY, end, end + HOUR];
  const want = e.forecast(f, times);
  expect(want.map((x) => x.at)).toEqual([CU, CU + HOUR, CU + DAY, CU + 2 * DAY, end]);
  const got: SnowFields[] = [];
  const indices: number[] = [];
  let first: SnowFields | null = null;
  e.forecastEach(f, times, (fields, index) => {
    first ??= fields;
    // One object, one set of arrays, refilled for each time.
    expect(fields).toBe(first);
    for (const key of ['depthMm', 'pisteDepthMm', 'sweMm', 'pisteSweMm', 'freshMm'] as const) expect(fields[key]).toBe(first?.[key]);
    indices.push(index);
    got.push({ ...fields, depthMm: fields.depthMm.slice(), pisteDepthMm: fields.pisteDepthMm.slice(), sweMm: fields.sweMm.slice(),
      pisteSweMm: fields.pisteSweMm.slice(), freshMm: fields.freshMm.slice() });
  });
  // Each call names the time it answers by its place in `times`; the dropped times are not called.
  expect(indices).toEqual([1, 2, 3, 4, 5]);
  expect(got.length).toBe(want.length);
  got.forEach((x, k) => expectSameFields(x, want[k]));
  // A refilled field forgets what the time before held.
  expect(want[1].freshMm[0]).toBeGreaterThan(0);
  expect(want[4].freshMm[0]).toBe(0);
  // forecast hands out its own arrays: no two times share one.
  expect(want[0].depthMm).not.toBe(want[1].depthMm);
  // A caller that transfers the arrays it is handed (as a worker posting them does) gets full fields every time.
  const sent: SnowFields[] = [];
  e.forecastEach(f, times, (fields) => {
    const keys = ['depthMm', 'pisteDepthMm', 'sweMm', 'pisteSweMm', 'freshMm'] as const;
    const moved = structuredClone(fields, { transfer: keys.map((key) => fields[key].buffer) });
    for (const key of keys) expect(fields[key].length, key).toBe(0);                  // detached here
    sent.push(moved);
  });
  expect(sent.length).toBe(want.length);
  sent.forEach((x, k) => expectSameFields(x, want[k]));
  // The same checks as forecast, before any call.
  let calls = 0;
  expect(() => e.forecastEach(f, [CU + DAY, CU], () => calls++)).toThrow(RangeError);
  expect(() => e.forecastEach(cut(f, CU + DAY, end), [CU + 2 * DAY], () => calls++)).toThrow(DataError);
  expect(calls).toBe(0);
});

test('warm forecast melts, cold snowy forecast builds', () => {
  const g = row([900, 1500]);
  const e = new SnowEngine(g, START);
  e.update(season.forcing, season.readings, NOW);
  const now = e.fieldsNow().depthMm[0];
  expect(now).toBeGreaterThan(20);
  const days = [1, 2, 3, 4, 5].map((d) => CU + d * DAY);
  const warm = e.forecast(appendForecast(season.forcing, 5, () => ({ tV: 8, tS: 0, rhV: 0.6, rhS: 0.5, cloudV: 0, cloudS: 0 })), days);
  const cold = e.forecast(appendForecast(season.forcing, 5,
    () => ({ tV: -4, tS: -14, rhV: 0.95, rhS: 0.95, precipV: 1 })), days);
  expect(warm.map((f) => f.at)).toEqual(days);
  expect(cold.map((f) => f.at)).toEqual(days);
  let prev = now;
  for (const f of warm) {
    expect(f.depthMm[0]).toBeLessThanOrEqual(prev);
    prev = f.depthMm[0];
  }
  expect(warm[4].depthMm[0]).toBeLessThan(now / 2);
  prev = now;
  for (const f of cold) {
    expect(f.depthMm[0]).toBeGreaterThan(prev);
    expect(f.freshMm[0]).toBeGreaterThan(0);
    prev = f.depthMm[0];
  }
  expect(e.fieldsNow().depthMm[0]).toBe(now);
});

test('save and restore', () => {
  const { engine } = fullSeason();
  const saved = parts(engine);
  expect(saved.version).toBe(2);
  expect(saved.grid).toMatchObject({ w: fixtureGrid.w, h: fixtureGrid.h });
  expect(saved.grid.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  // Snapshots: the season's 06 UTC states reaching back at least the daily horizon, and not much more.
  const ats = saved.snapshots.map((s) => s.at);
  expect(ats.every((t) => (t - 6 * HOUR) % DAY === 0)).toBe(true);
  expect(ats[0]).toBeLessThanOrEqual(CU - P.correctMaxAgeDailyH * HOUR);
  expect(ats[1]).toBeGreaterThan(CU - P.correctMaxAgeDailyH * HOUR);
  expect(ats.length).toBeLessThanOrEqual(Math.ceil(P.correctMaxAgeDailyH / 24) + 2);
  // The piste layer only where there is piste: a snapshot is about a quarter smaller than seven full arrays.
  const n = fixtureGrid.w * fixtureGrid.h;
  expect(saved.snapshots[0].bytes.length).toBeLessThan(4 * n * 4 + 3 * 4 * 1000 + 4096);
  // All bytes were returned just now: a save lists the same snapshots and returns none of them again.
  const again = engine.save();
  expect(again.keep).toEqual(saved.snapshots.map(({ at, id }) => ({ at, id })));
  expect(again.newSnapshots).toEqual([]);

  const r = SnowEngine.restore(fixtureGrid, saved);
  expect(parts(r)).toEqual(saved);
  expect(SnowEngine.restore(fixtureGrid, saved).save().newSnapshots).toEqual([]);   // the store has them
  expectSameFields(r.fieldsNow(), engine.fieldsNow());
  expect(r.depthAt(0, 0, false)).toBe(engine.depthAt(0, 0, false));
  // Both carry on alike (with a forecast, as update would need new observations).
  expectSameFields(r.forecast(season.forcing, [CU + 12 * HOUR])[0], engine.forecast(season.forcing, [CU + 12 * HOUR])[0]);

  const refused = (s: SavedParts, g: SnowGrid = fixtureGrid) => expect(() => SnowEngine.restore(g, s)).toThrow(DataError);
  const snap = (k: number, bytes: Uint8Array) => ({ ...saved, snapshots: saved.snapshots.map((s, j) => (j === k ? { ...s, bytes } : s)) });
  refused({ ...saved, current: saved.current.subarray(0, saved.current.length - 1) });
  refused({ ...saved, current: saved.current.subarray(0, 100) });
  refused({ ...saved, current: new Uint8Array(0) });
  refused(snap(1, saved.snapshots[1].bytes.subarray(0, 1000)));
  refused({ ...saved, version: 1 as 2 });
  refused(saved, flatPoint(1000));
  refused({ ...saved, grid: { w: 1, h: 1, fingerprint: saved.grid.fingerprint } }, flatPoint(1000));
  // Another grid of the same size: other heights, or another piste.
  const higher = { ...fixtureGrid, elev: fixtureGrid.elev.slice() };
  higher.elev[5000] += 1;
  refused(saved, higher);
  const morePiste = { ...fixtureGrid, piste: fixtureGrid.piste.slice() };
  morePiste.piste[morePiste.piste.findIndex((v) => v === 0)] = 0.5;
  refused(saved, morePiste);
  // A length claimed past the end is refused before anything is allocated from it.
  const long = saved.current.slice();
  new DataView(long.buffer).setUint32(24, 0xffffffff, true);
  refused({ ...saved, current: long });
  // Snapshots listed wrongly.
  refused({ ...saved, snapshots: [...saved.snapshots].reverse() });
  refused({ ...saved, snapshots: saved.snapshots.map((s, k) => (k === 0 ? { ...s, id: `${s.at}-00000000` } : s)) });
  refused({ ...saved, snapshots: saved.snapshots.slice(0, -1).concat(saved.snapshots.slice(-1).map((s) => ({ ...s, at: s.at + DAY }))) });
  refused({ ...saved, snapshots: [] });
}, SEASON_TIMEOUT);

test('every corrupted part is refused', () => {
  const g = row([719, 1500, 2420]);
  const e = new SnowEngine(g, START);
  const T = at('2026-12-03T12:00:00Z');
  e.update(season.forcing, season.readings.filter((r) => r.at <= T), T);
  const saved = parts(e);
  expect(() => SnowEngine.restore(g, saved)).not.toThrow();
  // 2000 changes of 1 to 3 random bytes, anywhere in the current part or a snapshot (a fixed pseudo-random sequence).
  let seed = 12345;
  const rand = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return Math.floor(((seed >>> 8) / 2 ** 24) * n);
  };
  const accepted: string[] = [];
  for (let k = 0; k < 2000; k++) {
    const which = rand(saved.snapshots.length + 1);
    const bytes = (which === 0 ? saved.current : saved.snapshots[which - 1].bytes).slice();
    const changes = 1 + rand(3);
    for (let c = 0; c < changes; c++) bytes[rand(bytes.length)] ^= 1 + rand(255);
    const bad = which === 0 ? { ...saved, current: bytes }
      : { ...saved, snapshots: saved.snapshots.map((s, j) => (j === which - 1 ? { ...s, bytes } : s)) };
    if (bytes.every((v, i) => v === (which === 0 ? saved.current : saved.snapshots[which - 1].bytes)[i])) continue;
    try {
      SnowEngine.restore(g, bad);
      accepted.push(`${k}`);
    } catch (err) {
      if (!(err instanceof DataError)) throw err;
    }
  }
  expect(accepted).toEqual([]);
  // In particular the format's reserved field (bytes 6 and 7, before the checksummed bytes).
  for (const i of [6, 7]) {
    const bad = saved.current.slice();
    bad[i] = 1;
    expect(() => SnowEngine.restore(g, { ...saved, current: bad })).toThrow('reserved field');
  }
});

test('save returns only the snapshots a store does not have yet', () => {
  const g = row([719, 1500, 2420]);
  /** A caller's store of parts, brought up to date as Saved says. */
  const store = { current: new Uint8Array(0), snapshots: new Map<string, { at: number; bytes: Uint8Array }>(), grid: null as SavedParts['grid'] | null };
  const put = (s: Saved) => {
    store.current = s.current.slice();
    store.grid = s.grid;
    for (const x of s.newSnapshots) store.snapshots.set(x.id, { at: x.at, bytes: x.bytes.slice() });
    for (const id of [...store.snapshots.keys()]) if (!s.keep.some((k) => k.id === id)) store.snapshots.delete(id);
    expect([...store.snapshots.keys()].sort()).toEqual(s.keep.map((k) => k.id).sort());
  };
  const stored = (s: Saved): SavedParts => ({ version: 2, grid: store.grid as SavedParts['grid'], current: store.current,
    snapshots: s.keep.map((k) => ({ ...k, bytes: store.snapshots.get(k.id)?.bytes as Uint8Array })) });

  const e = new SnowEngine(g, START);
  const T = at('2026-12-03T12:00:00Z');
  e.update(season.forcing, season.readings.filter((r) => r.at <= T), T);
  const s1 = e.save();
  expect(s1.newSnapshots.map((x) => x.id)).toEqual(s1.keep.map((k) => k.id));    // the first save: all of them
  put(s1);
  // Nothing changed: the same list, no bytes.
  const s1b = e.save();
  expect(s1b.keep).toEqual(s1.keep);
  expect(s1b.newSnapshots).toEqual([]);
  expect(s1b.current).toEqual(s1.current);

  // A day later: the new 06 UTC snapshot is the only bytes returned; the oldest is no longer kept; the others keep their ids.
  const T2 = T + DAY;
  e.update(season.forcing, season.readings.filter((r) => r.at <= T2 - DAY), T2);
  const s2 = e.save();
  expect(s2.newSnapshots.map((x) => x.at)).toEqual([T2 - 6 * HOUR]);
  expect(s2.keep.map((k) => k.id)).toEqual([...s1.keep.slice(1).map((k) => k.id), s2.newSnapshots[0].id]);
  put(s2);
  const r = SnowEngine.restore(g, stored(s2));
  expect(parts(r)).toEqual(parts(e));
  // allSnapshots: every snapshot's bytes again, the same ids and bytes.
  const all = e.save({ allSnapshots: true });
  expect(all.keep).toEqual(s2.keep);
  expect(all.newSnapshots.map((x) => x.id)).toEqual(s2.keep.map((k) => k.id));
  for (const x of all.newSnapshots) expect(x.bytes).toEqual(store.snapshots.get(x.id)?.bytes);

  // Before the first 06 UTC snapshot that far back, the season's start is the base.
  const early = new SnowEngine(g, START);
  early.update(season.forcing, [], START + 30 * HOUR);
  expect(early.save().keep.map((k) => k.at)).toEqual([START, START + 6 * HOUR, START + 30 * HOUR]);
  // A part that is not 4-byte aligned is read as well.
  const shifted = new Uint8Array(store.current.length + 1);
  shifted.set(store.current, 1);
  expect(parts(SnowEngine.restore(g, { ...stored(s2), current: shifted.subarray(1) }))).toEqual(parts(e));
});

test('new season resets', () => {
  const g = row([1500]);
  const t0 = at('2026-10-01T00:00:00Z');
  const f1 = synthetic(t0, 45 * 24, (k) => (k >= 31 * 24 && k < 32 * 24 ? { tV: -4, tS: -12, rhV: 0.95, rhS: 0.95, precipV: 1 }
    : { tV: -3, tS: -10 }));
  const e = new SnowEngine(g, t0);
  const s1 = e.update(f1, [reading('01550', '2026-11-14T06:00:00Z', 10)], at('2026-11-15T00:00:00Z'));
  expect(e.fieldsNow().depthMm[0]).toBeGreaterThan(50);
  expect(s1.lastReadingAt).toBe(at('2026-11-14T06:00:00Z'));
  const before = e.fieldsNow();
  const savedBefore = parts(e);

  // A year later: the forcing must reach back to the new season's start.
  const t1 = at('2027-10-01T00:00:00Z');
  const now = at('2027-10-10T00:00:00Z');
  const f2 = synthetic(t1, 9 * 24, () => ({ tV: 5, tS: -2 }));
  expect(() => e.update(cut(f2, t1 + DAY, now), [], now)).toThrow(ForcingRangeError);
  expect(() => e.update(cut(f2, t1 + DAY, now), [], now)).toThrow(`forcing does not reach back to ${iso(t1)}`);
  expectSameFields(e.fieldsNow(), before);
  expect(parts(e)).toEqual(savedBefore);

  const s2 = e.update(f2, [reading('01550', '2026-11-14T06:00:00Z', 10)], now);
  expect(s2).toEqual({ computedUntil: now, observedUntil: now, lastReadingAt: null, correctedAt: null, filledHours: 0,
    skippedReadings: 0, quietReadings: 0, pendingReadings: 0, stations: s2.stations });
  expect(s2.stations.every((s) => s.measuredCm === null && s.measuredAt === null && s.modelCm === 0)).toBe(true);
  const fields = e.fieldsNow();
  expect(fields.at).toBe(now);
  expect(fields.depthMm.every((v) => v === 0)).toBe(true);
  expect(fields.freshMm.every((v) => v === 0)).toBe(true);
});

test('fields encode depth', () => {
  // A snowfall, then cold, dry days with the snow guns running. The engine without readings is the model; its fields
  // are the model's state in millimetres.
  const t0 = at('2026-12-01T00:00:00Z');
  const f = synthetic(t0, 6 * 24, (k) => (k < 24 ? { tV: -3, tS: -12, rhV: 0.95, rhS: 0.95, precipV: 1 }
    : { tV: -10, tS: -18, rhV: 0.5, rhS: 0.5 }));
  const e = new SnowEngine(gunsGrid, t0);
  e.update(f, [], t0 + 2 * DAY);
  const s = newState(gunsGrid, t0);
  advance(gunsGrid, f, s, t0 + 2 * DAY);
  const fields = e.fieldsNow();
  const mm = (swe: number, rho: number) => (swe > 0 ? Math.min(65535, Math.round((1000 * swe) / rho)) : 0);
  const water = (swe: number) => (swe > 0 ? Math.min(65535, Math.round(swe)) : 0);
  /** New snow (mm) as shown: none below P.freshTraceFromMm, all from P.freshTraceToMm, smoothly in between. */
  const shown = (fresh: number) => {
    const t = Math.min(1, Math.max(0, (fresh - P.freshTraceFromMm) / (P.freshTraceToMm - P.freshTraceFromMm)));
    return Math.min(65535, Math.round(fresh * t * t * (3 - 2 * t)));
  };
  let snowy = 0;
  for (let i = 0; i < gunsGrid.w * gunsGrid.h; i++) {
    expect(fields.depthMm[i]).toBe(mm(s.swe[i], s.rho[i]));
    expect(fields.pisteDepthMm[i]).toBe(gunsGrid.piste[i] > 0 ? mm(s.sweP[i], s.rhoP[i]) : fields.depthMm[i]);
    expect(fields.sweMm[i]).toBe(water(s.swe[i]));
    expect(fields.pisteSweMm[i]).toBe(gunsGrid.piste[i] > 0 ? water(s.sweP[i]) : fields.sweMm[i]);
    expect(fields.freshMm[i]).toBe(shown((s.fresh[i] * 1000) / 100));
    if (fields.depthMm[i] > 0) snowy++;
  }
  expect(snowy).toBeGreaterThan(1000);
  expect([shown(P.freshTraceFromMm), shown(P.freshTraceToMm)]).toEqual([0, Math.round(P.freshTraceToMm)]);
  // depthAt: metres, nearest cell, the piste layer where asked for and present; 0 outside.
  const [x, z] = [130, -250];
  const i = cellAt(gunsGrid, x, z);
  expect(e.depthAt(x, z, false)).toBe(s.swe[i] > 0 ? s.swe[i] / s.rho[i] : 0);
  expect(e.depthAt(1e6, 0, false)).toBe(0);
  const p = gunsGrid.piste.findIndex((v) => v > 0);
  const [px, pz] = [((p % gunsGrid.w) + 0.5 - gunsGrid.w / 2) * gunsGrid.cell, (Math.floor(p / gunsGrid.w) + 0.5 - gunsGrid.h / 2) * gunsGrid.cell];
  expect(e.depthAt(px, pz, true)).toBe(s.sweP[p] > 0 ? s.sweP[p] / s.rhoP[p] : 0);

  // The first cell is the north-west one: world x grows east, z south. Four cells, the snow deeper the higher.
  const quad = flat(2, 2, [2600, 1900, 1200, 2200]);                       // NW, NE, SW, SE
  const q = new SnowEngine(quad, t0);
  q.update(f, [], t0 + DAY);
  const depth = q.fieldsNow().depthMm;
  expect(new Set(depth).size).toBe(4);
  const half = quad.cell / 2;
  for (const [k, [qx, qz]] of [[-half, -half], [half, -half], [-half, half], [half, half]].entries()) {
    expect(Math.round(q.depthAt(qx, qz, false) * 1000), `cell ${k}`).toBe(depth[k]);
  }

  // After the cold spell, the snow guns' pistes hold more water than the snow beside them (pistes are compared by water
  // content: groomed snow is denser, so its depth can read lower); off piste, the two layers are one.
  e.update(f, [], t0 + 6 * DAY);
  const c = e.fieldsNow();
  let guns = 0;
  for (let k = 0; k < gunsGrid.w * gunsGrid.h; k++) {
    if (gunsGrid.snowmaking[k] > 0) {
      guns++;
      expect(c.pisteSweMm[k]).toBeGreaterThan(c.sweMm[k]);
    }
    if (gunsGrid.piste[k] > 0) expect(c.pisteSweMm[k]).toBeGreaterThanOrEqual(c.sweMm[k]);
    if (gunsGrid.piste[k] === 0) {
      expect(c.pisteDepthMm[k]).toBe(c.depthMm[k]);
      expect(c.pisteSweMm[k]).toBe(c.sweMm[k]);
    }
  }
  expect(guns).toBeGreaterThan(0);

  // Capped at 65535 mm.
  const point = flatPoint(719);
  const deep = new SnowEngine(point, t0);
  deep.update(synthetic(t0, 100, () => ({ tV: -20, tS: -30, rhV: 0.95, rhS: 0.95, precipV: 1000 })), [], t0 + 100 * HOUR);
  expect(deep.depthAt(0, 0, false)).toBeGreaterThan(65.535);
  expect(deep.fieldsNow().depthMm[0]).toBe(65535);
  expect(deep.fieldsNow().sweMm[0]).toBe(65535);

  // New snow shows for about two days and is gone once its decay (P.freshTauH) takes it below the trace; the snow stays.
  const fresh = new SnowEngine(row([1500]), t0);
  const ff = synthetic(t0, 30 * 24, (k) => (k < 24 ? { tV: -3, tS: -12, rhV: 0.95, rhS: 0.95, precipV: 1 } : { tV: -5, tS: -12 }));
  fresh.update(ff, [], t0 + DAY);
  const fresh1 = fresh.fieldsNow().freshMm[0];
  expect(fresh1).toBeGreaterThan(100);
  fresh.update(ff, [], t0 + 3 * DAY);
  expect(fresh.fieldsNow().freshMm[0]).toBeGreaterThan(20);
  const goneAfterH = Math.ceil(P.freshTauH * Math.log((fresh1 + 1) / P.freshTraceFromMm));
  expect(goneAfterH).toBeLessThan(28 * 24);
  fresh.update(ff, [], t0 + DAY + goneAfterH * HOUR);
  expect(fresh.fieldsNow().freshMm[0]).toBe(0);
  expect(fresh.fieldsNow().depthMm[0]).toBeGreaterThan(50);
});
