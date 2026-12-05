/**
 * The recorded season against the measured snow depths: flat, open points at the station heights, driven by the
 * recorded weather from 1 October, and the shipped SnowEngine on a row of those heights for the corrected run
 * (tools/snow/validate.ts prints the same comparison in full). The bounds pin the calibration of fix round 1 (Task 4
 * report) and the corrected figures of Stage 3B, Task 1, with some margin, so a change that breaks them fails here.
 */
import { expect, test } from 'vitest';
import {
  PROFILE_AT, correctionProfile, newSnowEvents, ownPrecipitationRuns, precipitationRatios, recordedSeason, seasonComparison,
} from '../../../tools/snow/validate';

const season = recordedSeason();
const rows = new Map(seasonComparison(season).map((r) => [r.station, r]));
const row = (station: string) => {
  const r = rows.get(station);
  if (!r) throw new Error(`no comparison for ${station}`);
  return r;
};
const day = (iso: string) => Date.parse(`${iso}T06:00:00Z`);

test('the recorded season is compared', () => {
  for (const id of ['01550', '01734', '02759', '03307', '03677']) expect(row(id).readings.length, id).toBeGreaterThanOrEqual(60);
  for (const id of ['Z917_', 'Z914_', '10963']) expect(row(id).readings.length, id).toBeGreaterThanOrEqual(23);
  for (const r of rows.values()) for (const v of [...r.free, ...r.corrected]) expect(Number.isFinite(v) && v >= 0).toBe(true);
});

test('Garmisch 719 m', () => {
  const s = row('01550').freeStats;
  expect(s.rmse).toBeLessThanOrEqual(2.5);
  expect(s.agree).toBeGreaterThanOrEqual(0.95);
  expect(row('01550').freeSpell.rmse).toBeLessThanOrEqual(6);
});

test('Grainau-Eibsee 1008 m', () => {
  expect(row('01734').freeStats.rmse).toBeLessThanOrEqual(4.5);
  // The snow of 27 November is kept rather than packed away: 12.9 cm on average with the settling of Task 3.
  expect(row('01734').freeSpell.meanModel).toBeGreaterThanOrEqual(16);
  expect(row('01734').freeSpell.rmse).toBeLessThanOrEqual(12);
});

test('regional checks', () => {
  for (const id of ['02759', '03307', '03677']) {
    expect(row(id).freeStats.rmse, id).toBeLessThanOrEqual(4);
    expect(row(id).freeStats.agree, id).toBeGreaterThanOrEqual(0.93);
  }
  const krun = row('02759').freeSpell;
  expect(Math.abs(krun.bias / krun.meanMeasured)).toBeLessThanOrEqual(0.25);
  // Mittenwald and Oberammergau got 65 % and 60 % of Garmisch's water in the snowfall of 26 November (a place effect
  // the one valley gauge cannot know): the free model has too much snow there, the snowpack alone does not (below).
  expect(row('03307').freeSpell.rmse).toBeLessThanOrEqual(8.5);
  expect(row('03677').freeSpell.rmse).toBeLessThanOrEqual(11);
});

test('high stations at the recording time', () => {
  const ratio = (id: string) => {
    const r = row(id);
    const last = r.readings.length - 1;
    return r.free[last] / r.readings[last].depthCm;
  };
  expect(ratio('Z917_')).toBeGreaterThanOrEqual(0.62);
  expect(ratio('Z917_')).toBeLessThanOrEqual(2);
  expect(ratio('Z914_')).toBeGreaterThanOrEqual(0.5);
  expect(ratio('Z914_')).toBeLessThanOrEqual(1.8);
});

test('precipitation: the model\'s height factor against the stations', () => {
  const s = precipitationRatios(season, day('2026-10-01'), day('2026-12-02'));
  expect(s.days).toBeGreaterThanOrEqual(60);
  expect(s.forcingMm).toBeCloseTo(s.stations[0].mm, 6);              // the daily RS day is the forcing's 06–06 UTC
  const eibsee = s.stations.find((x) => x.station === '01734');
  expect(Math.abs((eibsee?.ratio ?? 0) - (eibsee?.modelFactor ?? 0))).toBeLessThanOrEqual(0.1);   // not a wetter place
});

test('the snowpack alone, on each station\'s own precipitation', () => {
  const runs = ownPrecipitationRuns(season);
  let sum = 0;
  for (const r of runs) {
    const bias = r.stats.bias / r.stats.meanMeasured;
    expect(Math.abs(bias), r.station).toBeLessThanOrEqual(0.45);
    sum += Math.abs(bias);
    // The morning after the snowfall of 26 November: the stations' new snow was 71–122 kg/m³.
    expect(r.rho[0], r.station).toBeGreaterThanOrEqual(85);
    expect(r.rho[0], r.station).toBeLessThanOrEqual(115);
  }
  expect(sum / runs.length).toBeLessThanOrEqual(0.3);
  for (const id of ['03307', '03677']) {
    const r = runs.find((x) => x.station === id);
    expect(Math.abs((r?.stats.bias ?? Infinity) / (r?.stats.meanMeasured ?? 1)), id).toBeLessThanOrEqual(0.2);
  }
  // The model's new-snow density lies within the measured spread.
  for (const e of newSnowEvents(season)) if (e.newCm >= 10) expect(Math.abs(e.modelRho - e.measuredRho), e.station).toBeLessThan(40);
});

test('corrected run matches the correcting stations', () => {
  // The engine's depth before each hour's correction, against the reading: for a daily station the morning after the
  // previous correction. An hourly station within its deadband is left alone, so this is the engine's skill over the
  // hour, not a one-hour persistence: Garmisch's hourly 5–6 cm of 4 December stay at the 4.5 cm the morning left.
  expect(row('01550').correctedStats.rmse).toBeLessThanOrEqual(1);                   // 0.66 cm
  expect(row('10963').correctedStats.rmse).toBeLessThanOrEqual(1.2);                 // 0.79
  expect(row('Z917_').correctedStats.rmse).toBeLessThanOrEqual(3);                   // 2.37
  expect(row('Z914_').correctedStats.rmse).toBeLessThanOrEqual(6.5);                 // 5.71
  // The check stations, which the correction never sees, over the snowy spell: Krün 6.11, Mittenwald 4.87,
  // Oberammergau 6.66 cm.
  const check = ['02759', '03307', '03677'].map((id) => row(id).correctedSpell.rmse);
  expect(check.reduce((a, b) => a + b, 0) / check.length).toBeLessThanOrEqual(6.5);
});

test('the correction by height with every correcting station fresh', () => {
  const elevs: number[] = [];
  for (let e = 700; e <= 3000; e += 10) elevs.push(e);
  const p = correctionProfile(season, PROFILE_AT, elevs);
  expect(p?.points.map((x) => x.station)).toEqual(['10963', 'Z917_', 'Z914_']);
  const r = p?.rows ?? [];
  for (let i = 0; i < r.length; i++) {
    expect(Number.isFinite(r[i].corrected) && r[i].corrected >= 0).toBe(true);
    if (i === 0) continue;
    // No step of its own: the factor changes little per 10 m, and the depth changes little more than the free model's.
    expect(Math.abs(r[i].factor - r[i - 1].factor), `${r[i].elev} m`).toBeLessThanOrEqual(0.02);
    expect(Math.abs(r[i].corrected - r[i - 1].corrected), `${r[i].elev} m`)
      .toBeLessThanOrEqual(Math.abs(r[i].free - r[i - 1].free) + 1);
  }
  const at = (e: number) => r.find((x) => x.elev === e);
  expect(Math.abs((at(2420)?.corrected ?? 0) - 39)).toBeLessThanOrEqual(2);     // Zugspitzplatt read 39 cm then
  expect(Math.abs((at(1800)?.corrected ?? 0) - 41)).toBeLessThanOrEqual(2);     // Osterfelderkopf 41 cm
  expect(at(2900)?.corrected).toBeLessThanOrEqual(at(2900)?.free ?? 0);
  expect(at(3000)?.corrected).toBeCloseTo(at(3000)?.free ?? NaN, 6);           // faded out 500 m above the highest
});
