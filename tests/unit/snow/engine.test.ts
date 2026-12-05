import { expect, test } from 'vitest';
import { DataError, fetchMaskTile, loadCore, loadFeatures, loadLandcover } from '../../../src/data/load';
import { HOURLY_DEADBAND, SnowEngine, type Saved, type SnowFields, type SnowStatus } from '../../../src/snow/engine';
import { SECTORS, buildSnowGrid, cellAt, flatPoint, pisteShares, type SnowGrid } from '../../../src/snow/grid';
import { advance, newState } from '../../../src/snow/model';
import { STATIONS, type Reading } from '../../../src/snow/observations';
import type { Forcing } from '../../../src/snow/weather';
import { FIXTURE_BASE, readFileFetcher } from '../../fixtures/serve';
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
/** The fixture map's snow grid (128 × 128 cells, 1048–1826 m); its pistes have no snowmaking. */
const fixtureGrid = buildSnowGrid({ meta: core.meta, logic: core.logic, landcover, ...pisteShares(core.meta, features, level2Mask) });
/** The same with snow guns on the first piste. */
const gunsGrid = buildSnowGrid({ meta: core.meta, logic: core.logic, landcover,
  ...pisteShares(core.meta, { ...features, pistes: features.pistes.map((p, k) => (k === 0 ? { ...p, snowmaking: true } : p)) }, level2Mask) });

/** A row of open, flat cells at the given heights. */
function row(elevs: number[]): SnowGrid {
  const n = elevs.length;
  const f = () => new Float32Array(n);
  return { w: n, h: 1, cell: 40, originE: 0, originN: 0, elev: Float32Array.from(elevs), nx: f(), ny: f().fill(1), nz: f(),
    slope: f(), forest: f(), piste: f(), snowmaking: f(), skyView: f().fill(1), horizon: new Float32Array(n * SECTORS) };
}

// ---------------------------------------------------------------------------------------------- forcing

const season = recordedSeason();
const START = season.start;
const CU = season.observedUntil;                         // 5 December 2026, 00 UTC: the last observed hour's end
const NOW = at('2026-12-05T00:26:00Z');                  // the recording time
const day = (d: number) => START + d * DAY;
/** Tests that run the recorded season on the fixture grid take a few seconds alone; the machine's cores are shared. */
const SEASON_TIMEOUT = 60_000;

/** Hours [from, to) of `f`, observed up to `to` at most. */
function cut(f: Forcing, from: number, to: number): Forcing {
  const a = (from - f.t0) / HOUR;
  const b = (to - f.t0) / HOUR;
  return { t0: from, n: b - a, tV: f.tV.slice(a, b), tS: f.tS.slice(a, b), rhV: f.rhV.slice(a, b), rhS: f.rhS.slice(a, b),
    precipV: f.precipV.slice(a, b), cloudV: f.cloudV.slice(a, b), cloudS: f.cloudS.slice(a, b), solarS: f.solarS.slice(a, b),
    windS: f.windS.slice(a, b), filled: f.filled.slice(a, b), observedUntil: Math.min(f.observedUntil, to) };
}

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

/** `f`'s observed hours followed by `days` synthetic forecast days. */
function appendForecast(f: Forcing, days: number, hour: (k: number) => Partial<HourSpec>): Forcing {
  const obs = cut(f, f.t0, f.observedUntil);
  const add = synthetic(f.observedUntil, days * 24, hour);
  const join = <T extends Float32Array | Uint8Array>(a: T, b: T): T => {
    const out = new (a.constructor as new (n: number) => T)(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };
  return { t0: obs.t0, n: obs.n + add.n, tV: join(obs.tV, add.tV), tS: join(obs.tS, add.tS), rhV: join(obs.rhV, add.rhV),
    rhS: join(obs.rhS, add.rhS), precipV: join(obs.precipV, add.precipV), cloudV: join(obs.cloudV, add.cloudV),
    cloudS: join(obs.cloudS, add.cloudS), solarS: join(obs.solarS, add.solarS), windS: join(obs.windS, add.windS),
    filled: join(obs.filled, add.filled), observedUntil: f.observedUntil };
}

const reading = (station: string, iso: string, depthCm: number): Reading =>
  ({ station, elev: STATIONS[station].elev, at: at(iso), depthCm });

function expectSameFields(a: SnowFields, b: SnowFields): void {
  expect(a.at).toBe(b.at);
  expect([a.w, a.h]).toEqual([b.w, b.h]);
  for (const key of ['depthMm', 'pisteDepthMm', 'freshMm'] as const) expect(a[key], key).toEqual(b[key]);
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
  expect(status.lastReadingAt).toBe(CU);                 // the hourly stations' reading of 00 UTC
  expect(status.skippedReadings).toBe(0);
  expect(status.filledHours).toBeGreaterThanOrEqual(0);
  expect(status.filledHours).toBeLessThanOrEqual((CU - START) / HOUR);
  // The last correction: after the newest daily reading, at an hourly reading at most at the computed hour.
  expect(status.correctedAt).toBeGreaterThan(at('2026-12-03T06:00:00Z'));
  expect(status.correctedAt).toBeLessThanOrEqual(CU);
  expect(status.correctedAt! % HOUR).toBe(0);

  expect(status.stations.map((s) => s.station)).toEqual(['01550', '01734', 'Z917_', 'Z914_']);
  const measured = Object.fromEntries(status.stations.map((s) => [s.station, s.measuredCm]));
  // Garmisch: its hourly reading (10963, the same place) of 00 UTC is newer than its daily one; Eibsee: daily, 3 December.
  expect(measured).toEqual({ '01550': 6, '01734': 27, Z917_: 41, Z914_: 39 });
  for (const s of status.stations) {
    expect(s.elev).toBe(STATIONS[s.station].elev);
    expect(Number.isFinite(s.modelCm) && s.modelCm >= 0, s.station).toBe(true);
    if (s.station === '01734') continue;                 // a check station: not corrected
    // Read at the computed hour: either corrected to the reading or already within the deadband of it.
    const band = Math.max(HOURLY_DEADBAND.minCm, HOURLY_DEADBAND.share * (s.measuredCm as number));
    expect(Math.abs(s.modelCm - (s.measuredCm as number)), s.station).toBeLessThanOrEqual(band + 1e-9);
  }
  expect(status.stations.find((s) => s.station === 'Z914_')?.modelCm).toBeGreaterThan(20);

  const fields = engine.fieldsNow();
  expect(fields.at).toBe(CU);
  expect([fields.w, fields.h]).toEqual([fixtureGrid.w, fixtureGrid.h]);
  expect(fields.depthMm.some((v) => v > 100)).toBe(true);

  // With the daily readings alone, corrected at the newest daily reading, which brings Garmisch's point to it.
  const daily = season.readings.filter((r) => STATIONS[r.station].kind === 'daily');
  const newest = at('2026-12-03T06:00:00Z');
  const d = new SnowEngine(row([719, 1500]), START).update(season.forcing, daily, newest);
  expect(d.correctedAt).toBe(newest);
  expect(d.lastReadingAt).toBe(newest);
  expect(d.stations[0].measuredCm).toBe(5);
  expect(d.stations[0].modelCm).toBeCloseTo(5, 6);
  expect(d.quietReadings).toBe(0);                       // daily readings are always applied
}, SEASON_TIMEOUT);

test('incremental equals one go', () => {
  const full = fullSeason();
  // The readings as they arrive: the hourly ones an hour late, the daily ones (DWD publishes them the next day) a day
  // late. Each that arrives for an hour already computed re-runs from a saved state.
  const delivered = (now: number) => season.readings.filter((r) =>
    r.at <= now - (STATIONS[r.station].kind === 'daily' ? DAY : HOUR));

  // The forcing cut at day 30, then the whole forcing (with the reading of the morning of day 29 arriving only then).
  const a = new SnowEngine(fixtureGrid, START);
  const first = a.update(cut(season.forcing, START, day(30)), delivered(day(30)), day(30));
  expect(first.computedUntil).toBe(day(30));
  const at30 = a.save();
  expect(a.update(season.forcing, season.readings, NOW)).toEqual(full.status);
  expectSameFields(a.fieldsNow(), full.engine.fieldsNow());

  // From day 30 to the last day in one step, then hour by hour over the last day.
  const T0 = at('2026-12-04T00:00:00Z');
  const b = SnowEngine.restore(fixtureGrid, at30);
  b.update(cut(season.forcing, START, T0), delivered(T0), T0);
  for (let h = T0 + HOUR; h <= CU; h += HOUR) {
    const s = b.update(cut(season.forcing, START, h), delivered(h), h + 10 * 60_000);
    expect(s.computedUntil).toBe(h);
    expect(s.skippedReadings).toBe(0);
  }
  expect(b.update(season.forcing, season.readings, NOW)).toEqual(full.status);
  expectSameFields(b.fieldsNow(), full.engine.fieldsNow());
}, SEASON_TIMEOUT);

test('resumes after a gap', () => {
  const upTo = (t: number) => season.readings.filter((r) => r.at <= t);
  const e = new SnowEngine(fixtureGrid, START);
  e.update(cut(season.forcing, START, day(30)), upTo(day(30)), day(30));
  const saved = e.save();

  // The app was closed for 15 days; the forcing is fetched from day 20.
  const r = SnowEngine.restore(fixtureGrid, saved);
  expectSameFields(r.fieldsNow(), e.fieldsNow());
  const status = r.update(cut(season.forcing, day(20), day(45)), upTo(day(45)), day(45));
  expect(status.computedUntil).toBe(day(45));
  expect(status.lastReadingAt).toBe(day(44) + 6 * HOUR);  // how old the last measurement is
  const ref = new SnowEngine(fixtureGrid, START);
  expect(ref.update(cut(season.forcing, START, day(45)), upTo(day(45)), day(45))).toEqual(status);
  expectSameFields(r.fieldsNow(), ref.fieldsNow());

  // A forcing from day 40 does not reach the saved hour: DataError naming it, and the engine is unchanged.
  const late = SnowEngine.restore(fixtureGrid, saved);
  const f40 = cut(season.forcing, day(40), day(45));
  expect(() => late.update(f40, upTo(day(45)), day(45))).toThrow(DataError);
  expect(() => late.update(f40, upTo(day(45)), day(45))).toThrow(`forcing does not reach back to ${iso(day(30))}`);
  expect(late.save().bytes).toEqual(saved.bytes);
  // Without new readings, nothing older than the stored hour is needed.
  expect(() => late.update(cut(season.forcing, day(30), day(45)), [], day(45))).not.toThrow();
}, SEASON_TIMEOUT);

test('a reading for a past hour re-runs from a saved state; one too old is skipped and counted', () => {
  const g = row([719, 1500, 1800, 2420]);
  const TL = at('2026-12-04T06:00:00Z');
  const f = cut(season.forcing, START, TL);
  const late = reading('01550', '2026-12-03T06:00:00Z', 5);              // the newest daily reading, published a day later
  const all = season.readings.filter((r) => !(r.station === late.station && r.at === late.at));
  const ref = new SnowEngine(g, START);
  const refStatus = ref.update(f, [...all, late], TL);

  const e = new SnowEngine(g, START);
  e.update(f, all, TL);
  const before = e.save().bytes;
  // The re-run needs the forcing from the saved state at or before the reading's hour (06 UTC, the snapshot hour).
  expect(() => e.update(cut(season.forcing, TL - 12 * HOUR, TL), [late], TL))
    .toThrow(`forcing does not reach back to ${iso(late.at)}`);
  expect(e.save().bytes).toEqual(before);
  expect(e.update(cut(season.forcing, TL - 2 * DAY, TL), [late], TL)).toEqual(refStatus);
  expectSameFields(e.fieldsNow(), ref.fieldsNow());

  // Older than the replay horizon (daily: 30 h behind the computed hour): skipped, counted once, the snow unchanged.
  const fields = e.fieldsNow();
  const old = reading('01550', '2026-12-02T06:00:00Z', 50);
  expect(e.update(f, [old], TL).skippedReadings).toBe(1);
  expect(e.update(f, [old], TL).skippedReadings).toBe(1);
  expectSameFields(e.fieldsNow(), fields);
  // The saved state keeps the count and what it has seen.
  const r = SnowEngine.restore(g, e.save());
  expect(r.update(f, [old], TL).skippedReadings).toBe(1);
  expect(r.save().bytes).toEqual(e.save().bytes);
});

test('hourly readings within the deadband change nothing', () => {
  // 2420 m (Zugspitzplatt): 40 mm of snow, then cold, dry, overcast days. One reading sets the depth; the hourly
  // noise after it stays inside the band and must leave the snow exactly as without it.
  const g = row([1800, 2420, 2600]);
  const t0 = at('2026-12-01T00:00:00Z');
  const f = synthetic(t0, 4 * 24, (k) => (k < 20 ? { tV: -2, tS: -12, rhV: 0.95, rhS: 0.95, precipV: 2 } : { tV: -6, tS: -15 }));
  const set = reading('Z914_', '2026-12-02T00:00:00Z', 30);                // far from the model: applied
  // The set snow settles by about 0.13 cm an hour; the readings scatter by up to 0.9 cm around that (the band is 2 cm).
  const noise = [29.0, 30.6, 28.8, 30.4, 28.6, 30.0, 28.2, 29.6];
  const noisy = noise.map((cm, k) => reading('Z914_', iso(set.at + (k + 1) * HOUR), cm));
  expect(HOURLY_DEADBAND.minCm).toBe(2);

  const quiet = new SnowEngine(g, t0);
  const plain = new SnowEngine(g, t0);
  for (let h = set.at; h <= set.at + 10 * HOUR; h += HOUR) {
    const a = quiet.update(f, [set, ...noisy], h);
    const b = plain.update(f, [set], h);
    expectSameFields(quiet.fieldsNow(), plain.fieldsNow());
    expect(a.correctedAt).toBe(set.at);
    expect(a.quietReadings).toBe(Math.min(noise.length, (h - set.at) / HOUR));
    expect(b.quietReadings).toBe(0);
    expect(a.stations.find((s) => s.station === 'Z914_')?.modelCm).toBeCloseTo(b.stations.find((s) => s.station === 'Z914_')?.modelCm ?? NaN, 12);
  }
  const z914 = quiet.update(f, [], set.at + 10 * HOUR).stations.find((s) => s.station === 'Z914_');
  expect(Math.abs((z914?.modelCm ?? NaN) - 30)).toBeLessThan(1.5);   // the set depth, settled

  // A reading outside the band is applied.
  const jump = reading('Z914_', iso(set.at + 11 * HOUR), 36);
  expect(quiet.update(f, [jump], jump.at).correctedAt).toBe(jump.at);
  expect(Math.abs((quiet.update(f, [], jump.at).stations.find((s) => s.station === 'Z914_')?.modelCm ?? NaN) - 36)).toBeLessThan(0.01);
});

test('forecast does not touch the state', () => {
  const { engine } = fullSeason();
  const before = engine.fieldsNow();
  const savedBefore = engine.save().bytes;
  const end = season.forcing.t0 + season.forcing.n * HOUR;
  const times = [CU - HOUR, CU, CU + HOUR, CU + DAY + 30 * 60_000, CU + 5 * DAY, end, end + HOUR, end + 5 * DAY];
  const out = engine.forecast(season.forcing, times);
  // Before the computed hour or beyond the forcing: dropped. Each field names its hour.
  expect(out.map((f) => f.at)).toEqual([CU, CU + HOUR, CU + DAY, CU + 5 * DAY, end]);
  expectSameFields(out[0], before);
  expectSameFields(engine.fieldsNow(), before);
  expect(engine.save().bytes).toEqual(savedBefore);
  // The same forecast again gives the same fields.
  expectSameFields(engine.forecast(season.forcing, [CU + DAY])[0], out[2]);
  expect(() => engine.forecast(season.forcing, [CU + DAY, CU])).toThrow(RangeError);
  expect(() => engine.forecast(cut(season.forcing, CU + DAY, end), [CU + 2 * DAY])).toThrow(DataError);
}, SEASON_TIMEOUT);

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
  const saved = engine.save();
  expect(saved.version).toBe(1);
  expect(saved.grid).toEqual({ w: fixtureGrid.w, h: fixtureGrid.h });
  const r = SnowEngine.restore(fixtureGrid, saved);
  expect(r.save().bytes).toEqual(saved.bytes);
  expectSameFields(r.fieldsNow(), engine.fieldsNow());
  expect(r.depthAt(0, 0, false)).toBe(engine.depthAt(0, 0, false));
  // Both carry on alike (with a forecast, as update would need new observations).
  expectSameFields(r.forecast(season.forcing, [CU + 12 * HOUR])[0], engine.forecast(season.forcing, [CU + 12 * HOUR])[0]);

  const refused = (s: Saved, g: SnowGrid = fixtureGrid) => expect(() => SnowEngine.restore(g, s)).toThrow(DataError);
  refused({ ...saved, bytes: saved.bytes.subarray(0, saved.bytes.length - 1) });
  refused({ ...saved, bytes: saved.bytes.subarray(0, 100) });
  refused({ ...saved, bytes: new Uint8Array(0) });
  refused({ ...saved, version: 2 as 1 });
  refused(saved, flatPoint(1000));
  refused({ ...saved, grid: { w: 1, h: 1 } }, flatPoint(1000));
  const bad = saved.bytes.slice();
  bad[0] ^= 0xff;
  refused({ ...saved, bytes: bad });
  // A value that is not a number in the state.
  const nan = saved.bytes.slice();
  nan.set([0, 0, 0xc0, 0x7f], nan.length - 4);
  refused({ ...saved, bytes: nan });
}, SEASON_TIMEOUT);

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

  // A year later: the forcing must reach back to the new season's start.
  const t1 = at('2027-10-01T00:00:00Z');
  const now = at('2027-10-10T00:00:00Z');
  const f2 = synthetic(t1, 9 * 24, () => ({ tV: 5, tS: -2 }));
  expect(() => e.update(cut(f2, t1 + DAY, now), [], now)).toThrow(`forcing does not reach back to ${iso(t1)}`);
  expectSameFields(e.fieldsNow(), before);

  const s2 = e.update(f2, [reading('01550', '2026-11-14T06:00:00Z', 10)], now);
  expect(s2).toEqual({ computedUntil: now, observedUntil: now, lastReadingAt: null, correctedAt: null, filledHours: 0,
    skippedReadings: 0, quietReadings: 0, stations: s2.stations });
  expect(s2.stations.every((s) => s.measuredCm === null && s.modelCm === 0)).toBe(true);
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
  let snowy = 0;
  for (let i = 0; i < gunsGrid.w * gunsGrid.h; i++) {
    expect(fields.depthMm[i]).toBe(mm(s.swe[i], s.rho[i]));
    expect(fields.pisteDepthMm[i]).toBe(gunsGrid.piste[i] > 0 ? mm(s.sweP[i], s.rhoP[i]) : fields.depthMm[i]);
    const fresh = s.fresh[i] * 10;
    expect(fields.freshMm[i]).toBe(fresh < 5 ? 0 : Math.round(fresh));
    if (fields.depthMm[i] > 0) snowy++;
  }
  expect(snowy).toBeGreaterThan(1000);
  // depthAt: metres, nearest cell, the piste layer where asked for and present; 0 outside.
  const [x, z] = [130, -250];
  const i = cellAt(gunsGrid, x, z);
  expect(e.depthAt(x, z, false)).toBe(s.swe[i] > 0 ? s.swe[i] / s.rho[i] : 0);
  expect(e.depthAt(1e6, 0, false)).toBe(0);
  const p = gunsGrid.piste.findIndex((v) => v > 0);
  const [px, pz] = [((p % gunsGrid.w) + 0.5 - gunsGrid.w / 2) * gunsGrid.cell, (Math.floor(p / gunsGrid.w) + 0.5 - gunsGrid.h / 2) * gunsGrid.cell];
  expect(e.depthAt(px, pz, true)).toBe(s.sweP[p] > 0 ? s.sweP[p] / s.rhoP[p] : 0);

  // After the cold spell, the snow guns' pistes are deeper than the snow beside them; off piste, the two are one.
  e.update(f, [], t0 + 6 * DAY);
  const c = e.fieldsNow();
  let guns = 0;
  for (let k = 0; k < gunsGrid.w * gunsGrid.h; k++) {
    if (gunsGrid.snowmaking[k] > 0) {
      guns++;
      expect(c.pisteDepthMm[k]).toBeGreaterThan(c.depthMm[k]);
    }
    if (gunsGrid.piste[k] === 0) expect(c.pisteDepthMm[k]).toBe(c.depthMm[k]);
  }
  expect(guns).toBeGreaterThan(0);

  // Capped at 65535 mm.
  const point = flatPoint(719);
  const deep = new SnowEngine(point, t0);
  deep.update(synthetic(t0, 100, () => ({ tV: -20, tS: -30, rhV: 0.95, rhS: 0.95, precipV: 1000 })), [], t0 + 100 * HOUR);
  expect(deep.depthAt(0, 0, false)).toBeGreaterThan(65.535);
  expect(deep.fieldsNow().depthMm[0]).toBe(65535);

  // New snow shows for about two days and is gone after ten dry ones; the snow itself stays.
  const fresh = new SnowEngine(row([1500]), t0);
  const ff = synthetic(t0, 12 * 24, (k) => (k < 24 ? { tV: -3, tS: -12, rhV: 0.95, rhS: 0.95, precipV: 1 } : { tV: -5, tS: -12 }));
  fresh.update(ff, [], t0 + DAY);
  expect(fresh.fieldsNow().freshMm[0]).toBeGreaterThan(100);
  fresh.update(ff, [], t0 + 3 * DAY);
  expect(fresh.fieldsNow().freshMm[0]).toBeGreaterThan(20);
  fresh.update(ff, [], t0 + 11 * DAY);
  expect(fresh.fieldsNow().freshMm[0]).toBe(0);
  expect(fresh.fieldsNow().depthMm[0]).toBeGreaterThan(50);
});
