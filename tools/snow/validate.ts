/**
 * The season check: the model against the measured snow depths, from the recorded fixtures in tests/fixtures/snow/.
 * Run: npx tsx tools/snow/validate.ts
 *
 * Each station is a flat, open point at its height (flatPoint) driven by the recorded hourly weather from the season
 * start. Two runs: the free-running model, and the corrected one: the shipped SnowEngine on a row of flat, open cells
 * at the station heights (heightRow), given the readings as they come in (its deadband, quiet anchors and re-runs
 * included), its depth at each station's height read at every reading time before that hour's readings are given.
 * The corrected column is therefore always the engine's depth before that hour's correction: for the daily stations,
 * the morning after the previous correction. Prints, per station, the daily depths side by side and a summary with
 * bias and RMSE, over the season and over the snowy spell; then the evidence the snowpack is calibrated on (each
 * station's precipitation against Garmisch's, the measured density of new snow, the depth kept over the dry days after
 * the snowfall) and the correction by height at one hour when every correcting station has a fresh reading. The season
 * test (tests/unit/snow/season.test.ts) uses the same functions.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { applyCorrection, correctionAt, correctionFor, newSnowRhoFrom } from '../../src/snow/calibrate';
import { SnowEngine } from '../../src/snow/engine';
import { SECTORS, flatPoint, type SnowGrid } from '../../src/snow/grid';
import { advance, newState, precipFactor, type SnowState } from '../../src/snow/model';
import { STATIONS, type DailyRow, type Reading } from '../../src/snow/observations';
import { SEASON_START } from '../../src/snow/params';
import { newSnowDensity } from '../../src/snow/point';
import { buildForcing, lapse, trimRows, type Forcing } from '../../src/snow/weather';

const FIXTURES = new URL('../../tests/fixtures/snow/', import.meta.url);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Start of the season's one snowy spell (the snowfall of 26/27 November 2026): its statistics are the telling ones. */
export const SPELL_FROM = Date.parse('2026-11-27T00:00:00Z');
/**
 * The hour of the correction profile: every correcting station has a recent reading (the daily one of 3 December, 06 UTC,
 * a day before; the hourly ones of the last hours).
 */
export const PROFILE_AT = Date.parse('2026-12-04T06:00:00Z');
/** The daily stations. */
export const DAILY = Object.keys(STATIONS).filter((id) => STATIONS[id].kind === 'daily');

/** The recorded season: forcing, its start, the end of its observed part, and every recorded reading. */
export interface RecordedSeason { forcing: Forcing; start: number; observedUntil: number; readings: Reading[] }

type FixtureRow = { at: string; depthCm: number | null; newSnowCm?: number | null; precipMm?: number | null;
  precipForm?: number | null };

function fixtureRows(station: string): FixtureRow[] {
  const info = STATIONS[station];
  if (!info) throw new RangeError(`unknown snow station "${station}"`);
  return (JSON.parse(readFileSync(new URL(`${info.kind}-${station}.json`, FIXTURES), 'utf8')) as { readings: FixtureRow[] }).readings;
}

/** The snow depth readings of one recorded fixture (daily-{id}.json or poi-{id}.json); missing depths left out. */
export function recordedReadings(station: string): Reading[] {
  const elev = STATIONS[station]?.elev;
  return fixtureRows(station).flatMap((r) => (r.depthCm === null ? [] : [{ station, elev, at: Date.parse(r.at), depthCm: r.depthCm }]));
}

/** Every recorded day of a daily station (depth, new snow, precipitation of the 24 h from `at`, its form). */
export function recordedDaily(station: string): DailyRow[] {
  const elev = STATIONS[station].elev;
  return fixtureRows(station).map((r) => ({ station, elev, at: Date.parse(r.at), depthCm: r.depthCm,
    newSnowCm: r.newSnowCm ?? null, precipMm: r.precipMm ?? null, precipForm: r.precipForm ?? null }));
}

/** The recorded weather of the season and every station's recorded readings. */
export function recordedSeason(): RecordedSeason {
  const weather = (dwd: string) => {
    const file = JSON.parse(readFileSync(new URL(`weather-${dwd}.json`, FIXTURES), 'utf8'));
    return { firstForecastAt: Date.parse(file.firstForecastAt), rows: trimRows({ weather: file.rows }) };
  };
  const valley = weather('01550');
  const summit = weather('05792');
  const forcing = buildForcing(valley.rows, summit.rows, new Date(Math.min(valley.firstForecastAt, summit.firstForecastAt)));
  const readings = Object.keys(STATIONS).flatMap(recordedReadings).sort((a, b) => a.at - b.at);
  return { forcing, start: Date.parse(SEASON_START), observedUntil: forcing.observedUntil, readings };
}

/** Depth (cm) of the single cell of a station point. */
const depthCm = (s: SnowState): number => (s.swe[0] > 0 ? (s.swe[0] / s.rho[0]) * 100 : 0);

interface StationPoint { g: SnowGrid; s: SnowState }

function stationPoints(season: RecordedSeason): Map<string, StationPoint> {
  const points = new Map<string, StationPoint>();
  for (const [id, info] of Object.entries(STATIONS)) {
    const g = flatPoint(info.elev);
    points.set(id, { g, s: newState(g, season.start) });
  }
  return points;
}

/**
 * Model depth (cm) at every reading of the season up to its observed end, per reading (same order as `readings`):
 * `free` from the free-running model, `corrected` from the SnowEngine on a row of the station heights, before the
 * readings of that hour. Every reading time must be a whole hour, as DWD's are.
 */
export function modelAtReadings(season: RecordedSeason): { readings: Reading[]; free: number[]; corrected: number[] } {
  const readings = season.readings.filter((r) => r.at <= season.observedUntil && r.at >= season.start);
  const times = [...new Set(readings.map((r) => r.at))].sort((a, b) => a - b);
  const free = stationPoints(season);
  const freeAt = new Map<string, number>();
  const corrAt = new Map<string, number>();
  const ids = Object.keys(STATIONS);
  const row = heightRow(ids.map((id) => STATIONS[id].elev));
  const engine = new SnowEngine(row, season.start);
  /** World x of cell k of the row (z = 0 is its one row). */
  const xOf = (k: number) => (k + 0.5 - row.w / 2) * row.cell;
  let given = 0;
  for (const t of times) {
    if (t % HOUR !== 0) throw new RangeError(`reading time ${new Date(t).toISOString()} is not a whole hour`);
    for (const [id, p] of free) {
      advance(p.g, season.forcing, p.s, t);
      freeAt.set(`${id}@${t}`, depthCm(p.s));
    }
    // The readings before this hour's, then the engine's depth at hour t, before its correction.
    const before = given;
    while (given < readings.length && readings[given].at < t) given++;
    engine.update(season.forcing, readings.slice(before, given), t);
    ids.forEach((id, k) => corrAt.set(`${id}@${t}`, engine.depthAt(xOf(k), 0, false) * 100));
  }
  return {
    readings,
    free: readings.map((r) => freeAt.get(`${r.station}@${r.at}`) as number),
    corrected: readings.map((r) => corrAt.get(`${r.station}@${r.at}`) as number),
  };
}

/** Comparison of measured and modelled depths (cm) of one station. */
export interface Stats {
  days: number; meanMeasured: number; maxMeasured: number; meanModel: number; bias: number; rmse: number;
  /** Readings with snow measured (≥ 1 cm) and modelled (≥ 1 cm when rounded to whole cm, as the measurement). */
  snowMeasured: number; snowModel: number;
  /** Share of readings on which measured and modelled agree on snow / no snow. */
  agree: number;
  /** Times (epoch ms) of the first reading with snow, measured and modelled; NaN if none. */
  firstMeasured: number; firstModel: number;
}

export function stats(readings: Reading[], model: number[]): Stats {
  const n = readings.length;
  let sm = 0, smod = 0, max = 0, se = 0, snowM = 0, snowX = 0, agree = 0;
  let firstM = NaN, firstX = NaN;
  for (let k = 0; k < n; k++) {
    const m = readings[k].depthCm;
    const x = model[k];
    sm += m;
    smod += x;
    max = Math.max(max, m);
    se += (x - m) ** 2;
    const a = m >= 1;
    const b = Math.round(x) >= 1;
    if (a) snowM++;
    if (b) snowX++;
    if (a === b) agree++;
    if (a && Number.isNaN(firstM)) firstM = readings[k].at;
    if (b && Number.isNaN(firstX)) firstX = readings[k].at;
  }
  return { days: n, meanMeasured: sm / n, maxMeasured: max, meanModel: smod / n, bias: (smod - sm) / n,
    rmse: Math.sqrt(se / n), snowMeasured: snowM, snowModel: snowX, agree: agree / n, firstMeasured: firstM, firstModel: firstX };
}

export interface StationComparison {
  station: string; readings: Reading[]; free: number[]; corrected: number[];
  /** Over the whole recorded season. */
  freeStats: Stats; correctedStats: Stats;
  /** Over the snowy spell, from SPELL_FROM (for the hourly stations: the same as the season). */
  freeSpell: Stats; correctedSpell: Stats;
}

/** The comparison of every station: per station its readings, the two model runs and their statistics. */
export function seasonComparison(season: RecordedSeason = recordedSeason()): StationComparison[] {
  const all = modelAtReadings(season);
  return Object.keys(STATIONS).map((station) => {
    const idx = all.readings.flatMap((r, k) => (r.station === station ? [k] : []));
    const readings = idx.map((k) => all.readings[k]);
    const free = idx.map((k) => all.free[k]);
    const corrected = idx.map((k) => all.corrected[k]);
    const spell = readings.flatMap((r, k) => (r.at >= SPELL_FROM ? [k] : []));
    const pick = <T>(a: T[]) => spell.map((k) => a[k]);
    return { station, readings, free, corrected, freeStats: stats(readings, free), correctedStats: stats(readings, corrected),
      freeSpell: stats(pick(readings), pick(free)), correctedSpell: stats(pick(readings), pick(corrected)) };
  });
}

// ---------------------------------------------------------------------------------------------- calibration evidence

/** Garmisch's hourly precipitation (the forcing) over the 24 hours from `at`. */
function forcingDay(f: Forcing, at: number): number {
  let sum = 0;
  for (let h = at; h < at + DAY; h += HOUR) {
    const k = (h - f.t0) / HOUR;
    if (k >= 0 && k < f.n) sum += f.precipV[k];
  }
  return sum;
}

/**
 * Each daily station's precipitation (RS) against Garmisch's over the days from `from` to `to` (06 UTC starts, both
 * included) on which every daily station has a value; with the forcing's own sum for the same days and the model's
 * precipitation factor at each station's height.
 */
export function precipitationRatios(season: RecordedSeason, from: number, to: number):
  { days: number; forcingMm: number; stations: { station: string; mm: number; ratio: number; modelFactor: number }[] } {
  const daily = new Map(DAILY.map((id) => [id, new Map(recordedDaily(id).map((r) => [r.at, r.precipMm]))]));
  const days: number[] = [];
  for (let t = from; t <= to; t += DAY) if (DAILY.every((id) => (daily.get(id)?.get(t) ?? null) !== null)) days.push(t);
  const sum = (id: string) => days.reduce((s, t) => s + (daily.get(id)?.get(t) as number), 0);
  const garmisch = sum('01550');
  return {
    days: days.length,
    forcingMm: days.reduce((s, t) => s + forcingDay(season.forcing, t), 0),
    stations: DAILY.map((id) => ({ station: id, mm: sum(id), ratio: sum(id) / garmisch, modelFactor: precipFactor(STATIONS[id].elev) })),
  };
}

/**
 * Measured density of new snow: each day with at least `minCm` of new snow (NSH_TAG, else the rise in snow depth),
 * that new snow against the station's precipitation of the 24 hours before (kg/m³ = mm / m); beside it the model's
 * new-snow density at the station's height, weighted by the hourly precipitation of those 24 hours.
 */
export function newSnowEvents(season: RecordedSeason, minCm = 5):
  { station: string; at: number; newCm: number; fromNsh: boolean; precipMm: number; measuredRho: number; modelRho: number; tC: number }[] {
  const f = season.forcing;
  const out = [];
  for (const id of DAILY) {
    const rows = new Map(recordedDaily(id).map((r) => [r.at, r]));
    for (const r of rows.values()) {
      const prev = rows.get(r.at - DAY);
      if (!prev || prev.precipMm === null || !(prev.precipMm > 0) || r.depthCm === null) continue;
      const fromNsh = r.newSnowCm !== null;
      const newCm = r.newSnowCm ?? r.depthCm - (prev.depthCm ?? 0);
      if (newCm < minCm) continue;
      let w = 0, rho = 0, tSum = 0;
      for (let h = prev.at; h < r.at; h += HOUR) {
        const k = (h - f.t0) / HOUR;
        if (!(f.precipV[k] > 0)) continue;
        const t = lapse(f.tV[k], f.tS[k], STATIONS[id].elev);
        w += f.precipV[k];
        rho += f.precipV[k] * newSnowDensity(t);
        tSum += f.precipV[k] * t;
      }
      out.push({ station: id, at: r.at, newCm, fromNsh, precipMm: prev.precipMm, measuredRho: (prev.precipMm * 100) / newCm,
        modelRho: rho / w, tC: tSum / w });
    }
  }
  return out;
}

/**
 * The snowpack alone: each daily station's point driven by its own measured precipitation (Garmisch's hours scaled,
 * day by day, so that each 06–06 UTC day holds the station's RS), so that what differs from the measurement is the
 * snow's phase, density, settling and melt, not where the precipitation fell. Per station: the readings from
 * SPELL_FROM, the model's depth (cm) and density (kg/m³) at them, and their statistics.
 */
export function ownPrecipitationRuns(season: RecordedSeason):
  { station: string; readings: Reading[]; depth: number[]; rho: number[]; stats: Stats }[] {
  const f = season.forcing;
  const garmisch = new Map(recordedDaily('01550').map((r) => [r.at, r.precipMm]));
  return DAILY.map((id) => {
    const precipV = f.precipV.slice();
    const factor = precipFactor(STATIONS[id].elev);
    for (const r of recordedDaily(id)) {
      const g = garmisch.get(r.at);
      const scale = g && g > 0 && r.precipMm !== null ? r.precipMm / g / factor : 1;
      for (let h = r.at; h < r.at + DAY; h += HOUR) {
        const k = (h - f.t0) / HOUR;
        if (k >= 0 && k < f.n) precipV[k] *= scale;
      }
    }
    const forcing: Forcing = { ...f, precipV };
    const g = flatPoint(STATIONS[id].elev);
    const s = newState(g, season.start);
    const readings = season.readings.filter((r) => r.station === id && r.at >= SPELL_FROM && r.at <= season.observedUntil);
    const depth: number[] = [];
    const rho: number[] = [];
    for (const r of readings) {
      advance(g, forcing, s, r.at);
      depth.push(depthCm(s));
      rho.push(s.swe[0] > 0 ? s.rho[0] : NaN);
    }
    return { station: id, readings, depth, rho, stats: stats(readings, depth) };
  });
}

/** A row of flat, open cells (as flatPoint) at the given heights. */
export function heightRow(elevs: number[]): SnowGrid {
  const g = flatPoint(elevs[0]);
  const n = elevs.length;
  const f = (v: number) => new Float32Array(n).fill(v);
  return { ...g, w: n, h: 1, elev: Float32Array.from(elevs), nx: f(0), ny: f(1), nz: f(0), slope: f(0), forest: f(0),
    piste: f(0), snowmaking: f(0), skyView: f(1), horizon: new Float32Array(n * SECTORS) };
}

/**
 * The correction by height at `at`: flat open cells at `elevs` run freely from the season start, the correcting
 * stations' points likewise, the correction from their readings applied to the cells. Per height: the free depth
 * (cm), the factor, the addition (mm SWE) and the corrected depth (cm). Null when there is nothing to correct.
 */
export function correctionProfile(season: RecordedSeason, at: number, elevs: number[]):
  { points: { station: string; elev: number; factor: number; addMm: number }[];
    rows: { elev: number; free: number; factor: number; addMm: number; corrected: number }[] } | null {
  const g = heightRow(elevs);
  const s = newState(g, season.start);
  advance(g, season.forcing, s, at);
  const free = elevs.map((_, i) => (s.swe[i] > 0 ? (s.swe[i] / s.rho[i]) * 100 : 0));
  const points = stationPoints(season);
  for (const p of points.values()) advance(p.g, season.forcing, p.s, at);
  const c = correctionFor(season.readings.filter((r) => r.at <= at), (id) => {
    const p = points.get(id);
    return p ? { swe: p.s.swe[0], rho: p.s.rho[0], albedo: p.s.albedo[0] } : null;
  }, at, newSnowRhoFrom(season.forcing, at));
  if (!c) return null;
  applyCorrection(g, s, c);
  return {
    points: c.points.map((p) => ({ station: p.station, elev: p.elev, factor: p.factor, addMm: p.addMm })),
    rows: elevs.map((elev, i) => ({ elev, free: free[i], ...correctionAt(c, elev),
      corrected: s.swe[i] > 0 ? (s.swe[i] / s.rho[i]) * 100 : 0 })),
  };
}

// ---------------------------------------------------------------------------------------------- printing

const day = (ms: number) => (Number.isNaN(ms) ? '—' : new Date(ms).toISOString().slice(5, 10));
const hourly = (ms: number) => new Date(ms).toISOString().slice(5, 13).replace('T', ' ');
const f1 = (v: number) => v.toFixed(1);

function summaryRow(station: string, s: Stats): string {
  const info = STATIONS[station];
  return `| ${station} ${info.name} | ${info.elev} | ${s.days} | ${f1(s.meanMeasured)} | ${s.maxMeasured} | ${f1(s.meanModel)} | ` +
    `${s.bias >= 0 ? '+' : ''}${f1(s.bias)} | ${f1(s.rmse)} | ${s.snowMeasured} / ${s.snowModel} | ${Math.round(s.agree * 100)} % | ` +
    `${day(s.firstMeasured)} / ${day(s.firstModel)} |`;
}

function main(): void {
  const rows = seasonComparison();
  for (const r of rows) {
    const info = STATIONS[r.station];
    console.log(`\n${r.station} ${info.name}, ${info.elev} m (${info.use === 'correct' ? 'corrects' : 'check only'}): ` +
      'time, measured, free model, corrected model (cm)');
    const fromSnow = info.kind === 'daily' ? r.readings.findIndex((x, k) => x.depthCm > 0 || r.free[k] >= 0.5) : 0;
    const from = Math.max(0, fromSnow < 0 ? r.readings.length : fromSnow - 1);
    if (from > 0) console.log(`  (${from} earlier readings: measured 0, modelled < 0.5)`);
    for (let k = from; k < r.readings.length; k++) {
      const x = r.readings[k];
      console.log(`  ${info.kind === 'daily' ? day(x.at) : hourly(x.at)}  ${String(x.depthCm).padStart(3)}  ` +
        `${f1(r.free[k]).padStart(5)}  ${f1(r.corrected[k]).padStart(5)}`);
    }
  }
  const head = '| station | m | days | mean meas. | max meas. | mean model | bias | RMSE | snow days meas. / model | agree | first snow meas. / model |\n' +
    '|---|---|---|---|---|---|---|---|---|---|---|';
  console.log('\nFree-running model (cm):\n' + head);
  for (const r of rows) console.log(summaryRow(r.station, r.freeStats));
  console.log('\nCorrected model, before each correction (cm):\n' + head);
  for (const r of rows) console.log(summaryRow(r.station, r.correctedStats));
  console.log(`\nSnowy spell from ${day(SPELL_FROM)}, free-running model (cm):\n` + head);
  for (const r of rows) console.log(summaryRow(r.station, r.freeSpell));
  // As achieved, without a target: one valley gauge drives every height, and in the one storm the stations' new snow
  // ranged 71–122 kg/m³ (Task 4 report, fix rounds 1 and 2); no setting brings every station within ±25 %.
  console.log('Spell-mean bias of the free run (no target): ' + rows
    .map((r) => `${r.station} ${r.freeSpell.bias >= 0 ? '+' : ''}${Math.round((r.freeSpell.bias / r.freeSpell.meanMeasured) * 100)} %`)
    .join(', '));
  console.log(`\nSnowy spell from ${day(SPELL_FROM)}, corrected model (cm):\n` + head);
  for (const r of rows) console.log(summaryRow(r.station, r.correctedSpell));

  const season = recordedSeason();
  for (const [name, from, to] of [['season', '2026-10-01', '2026-12-02'], ['snowy spell', '2026-11-22', '2026-12-02'],
    ['snowfall of 26/27 Nov', '2026-11-26', '2026-11-26']]) {
    const p = precipitationRatios(season, Date.parse(`${from}T06:00:00Z`), Date.parse(`${to}T06:00:00Z`));
    console.log(`\nPrecipitation, ${name} (${p.days} days from 06 UTC; Garmisch's hourly forcing over them: ${f1(p.forcingMm)} mm)`);
    for (const x of p.stations) {
      console.log(`  ${x.station} ${STATIONS[x.station].name.padEnd(24)} ${String(STATIONS[x.station].elev).padStart(4)} m  ` +
        `${f1(x.mm).padStart(6)} mm  × ${x.ratio.toFixed(2)} of Garmisch  (model's height factor ${x.modelFactor.toFixed(2)})`);
    }
  }
  console.log('\nNew snow: measured density (precipitation of the 24 h before / new snow) and the model\'s new-snow density');
  for (const e of newSnowEvents(season)) {
    console.log(`  ${e.station} ${day(e.at)}  ${e.newCm} cm ${e.fromNsh ? '(NSH)' : '(depth rise)'} from ${f1(e.precipMm)} mm: ` +
      `${e.measuredRho.toFixed(0)} kg/m³; model ${e.modelRho.toFixed(0)} kg/m³ at ${f1(e.tC)} °C`);
  }

  console.log(`\nThe snowpack alone, each station on its own measured precipitation, from ${day(SPELL_FROM)}: ` +
    'measured / model cm (model density kg/m³)');
  for (const r of ownPrecipitationRuns(season)) {
    console.log(`  ${r.station} ${STATIONS[r.station].name.padEnd(24)} ` +
      r.readings.map((x, k) => `${x.depthCm}/${r.depth[k].toFixed(0)} (${r.rho[k].toFixed(0)})`).join('  ') +
      `   bias ${(100 * r.stats.bias / r.stats.meanMeasured).toFixed(0)} %, RMSE ${f1(r.stats.rmse)}`);
  }

  const elevs: number[] = [];
  for (let e = 700; e <= 3000; e += 100) elevs.push(e);
  const profile = correctionProfile(season, PROFILE_AT, elevs);
  console.log(`\nCorrection at ${new Date(PROFILE_AT).toISOString()}: ` +
    (profile ? profile.points.map((p) => `${p.station} ${p.elev} m × ${p.factor.toFixed(2)} + ${f1(p.addMm)} mm`).join(', ') : 'none'));
  if (profile) {
    console.log('  height  free cm  factor  add mm  corrected cm');
    for (const r of profile.rows) {
      console.log(`  ${String(r.elev).padStart(6)}  ${f1(r.free).padStart(7)}  ${r.factor.toFixed(2).padStart(6)}  ${f1(r.addMm).padStart(6)}  ` +
        `${f1(r.corrected).padStart(12)}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
