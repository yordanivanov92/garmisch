/**
 * The season check: the model against the measured snow depths, from the recorded fixtures in tests/fixtures/snow/.
 * Run: npx tsx tools/snow/validate.ts
 *
 * Each station is a flat, open point at its height (flatPoint) driven by the recorded hourly weather from the season
 * start. Two runs: the free-running model, and the corrected one, which at every reading of a correcting station
 * (daily at 06:00 UTC, hourly where recorded) first notes each point's depth and then applies the correction to every
 * point (correcting and checking stations alike). The corrected column is therefore always the model's depth before
 * that hour's correction: for the daily stations, the morning after the previous correction. Prints, per station, the
 * daily depths side by side and a summary with bias and RMSE; the season test (tests/unit/snow/season.test.ts) uses
 * the same functions.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { applyCorrection, correctionFor } from '../../src/snow/calibrate';
import { flatPoint, type SnowGrid } from '../../src/snow/grid';
import { advance, newState, type SnowState } from '../../src/snow/model';
import { STATIONS, type Reading } from '../../src/snow/observations';
import { SEASON_START } from '../../src/snow/params';
import { buildForcing, trimRows, type Forcing } from '../../src/snow/weather';

const FIXTURES = new URL('../../tests/fixtures/snow/', import.meta.url);

/** The recorded season: forcing, its start, the end of its observed part, and every recorded reading. */
export interface RecordedSeason { forcing: Forcing; start: number; observedUntil: number; readings: Reading[] }

/** The readings of one recorded fixture (daily-{id}.json or poi-{id}.json). */
export function recordedReadings(station: string): Reading[] {
  const info = STATIONS[station];
  if (!info) throw new RangeError(`unknown snow station "${station}"`);
  const file = JSON.parse(readFileSync(new URL(`${info.kind}-${station}.json`, FIXTURES), 'utf8')) as
    { readings: { at: string; depthCm: number }[] };
  return file.readings.map((r) => ({ station, elev: info.elev, at: Date.parse(r.at), depthCm: r.depthCm }));
}

/** The recorded weather of the season and every station's recorded readings. */
export function recordedSeason(): RecordedSeason {
  const weather = (dwd: string) => {
    const file = JSON.parse(readFileSync(new URL(`weather-${dwd}.json`, FIXTURES), 'utf8'));
    return { observedUntil: Date.parse(file.observedUntil), rows: trimRows({ weather: file.rows }) };
  };
  const valley = weather('01550');
  const summit = weather('05792');
  const observedUntil = Math.min(valley.observedUntil, summit.observedUntil);
  const forcing = buildForcing(valley.rows, summit.rows, new Date(observedUntil));
  const readings = Object.keys(STATIONS).flatMap(recordedReadings).sort((a, b) => a.at - b.at);
  return { forcing, start: Date.parse(SEASON_START), observedUntil, readings };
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
 * `free` from the free-running model, `corrected` with the correction at every correcting station's reading time.
 */
export function modelAtReadings(season: RecordedSeason): { readings: Reading[]; free: number[]; corrected: number[] } {
  const readings = season.readings.filter((r) => r.at <= season.observedUntil && r.at >= season.start);
  const times = [...new Set(readings.map((r) => r.at))].sort((a, b) => a - b);
  const free = stationPoints(season);
  const corr = stationPoints(season);
  const freeAt = new Map<string, number>();
  const corrAt = new Map<string, number>();
  const correctingTimes = new Set(readings.filter((r) => STATIONS[r.station].use === 'correct').map((r) => r.at));
  for (const t of times) {
    for (const [id, p] of free) {
      advance(p.g, season.forcing, p.s, t);
      freeAt.set(`${id}@${t}`, depthCm(p.s));
    }
    for (const [id, p] of corr) {
      advance(p.g, season.forcing, p.s, t);
      corrAt.set(`${id}@${t}`, depthCm(p.s));
    }
    if (!correctingTimes.has(t)) continue;
    const c = correctionFor(readings, (station) => {
      const p = corr.get(station);
      return p ? { swe: p.s.swe[0], rho: p.s.rho[0], albedo: p.s.albedo[0] } : null;
    }, t);
    if (c) for (const p of corr.values()) applyCorrection(p.g, p.s, c);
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

/** The comparison of every station: per station its readings, the two model runs and their statistics. */
export function seasonComparison(season: RecordedSeason = recordedSeason()):
  { station: string; readings: Reading[]; free: number[]; corrected: number[]; freeStats: Stats; correctedStats: Stats }[] {
  const all = modelAtReadings(season);
  return Object.keys(STATIONS).map((station) => {
    const idx = all.readings.flatMap((r, k) => (r.station === station ? [k] : []));
    const readings = idx.map((k) => all.readings[k]);
    const free = idx.map((k) => all.free[k]);
    const corrected = idx.map((k) => all.corrected[k]);
    return { station, readings, free, corrected, freeStats: stats(readings, free), correctedStats: stats(readings, corrected) };
  });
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
