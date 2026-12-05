import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { DataError } from '../../../src/data/load';
import { SEASON_START, seasonStart } from '../../../src/snow/params';
import {
  FILL_CLOUD, FILL_HUMIDITY, FILL_PRECIP, FILL_TEMPERATURE, FILL_WIND, brightSkyUrl, buildForcing, lapse, rhFromDewPoint,
  trimRows, type BrightSkyRow, type Forcing,
} from '../../../src/snow/weather';

const HOUR = 3_600_000;
const FIXTURES = new URL('../../fixtures/snow/', import.meta.url);

interface Recorded { recordedAt: string; url: string; firstForecastAt: string; rows: BrightSkyRow[] }

function recorded(dwd: string): Recorded {
  const file = JSON.parse(readFileSync(new URL(`weather-${dwd}.json`, FIXTURES), 'utf8')) as Recorded;
  return { ...file, rows: trimRows({ weather: file.rows }) };
}

const valley = recorded('01550');
const summit = recorded('05792');
/** The first forecast row of the two stations; the forcing's observations end an hour before it. */
const firstForecastAt = new Date(Math.min(Date.parse(valley.firstForecastAt), Date.parse(summit.firstForecastAt)));
const season = buildForcing(valley.rows, summit.rows, firstForecastAt);

const hourOf = (iso: string) => (Date.parse(iso) - Date.parse(SEASON_START)) / HOUR;
const rowAt = (rows: BrightSkyRow[], ms: number) => rows.find((r) => Date.parse(r.timestamp) === ms);

function expectNoNaN(f: Forcing): void {
  for (const key of ['tV', 'tS', 'rhV', 'rhS', 'precipV', 'cloudV', 'cloudS', 'windS'] as const) {
    expect(f[key].length, key).toBe(f.n);
    expect(f[key].findIndex((v) => Number.isNaN(v)), key).toBe(-1);
  }
}

test('humidity helpers', () => {
  expect(rhFromDewPoint(10, 10)).toBeCloseTo(1, 6);
  expect(Math.abs(rhFromDewPoint(20, 10) - 0.525)).toBeLessThan(0.01);
  expect(rhFromDewPoint(0, 0.5)).toBe(1);                 // dew point above the temperature (forecast rounding)
});

test('lapse handles inversions and limits', () => {
  expect(lapse(-8, -2, 719)).toBe(-8);
  expect(lapse(-8, -2, 2956)).toBe(-2);
  expect(lapse(-8, -2, 1837.5)).toBeCloseTo(-5, 9);
  const top = -2 + (6 * 300) / 2237;
  const bottom = -8 - (6 * 300) / 2237;
  expect(lapse(-8, -2, 3256)).toBeCloseTo(top, 9);
  expect(lapse(-8, -2, 4000)).toBeCloseTo(top, 9);
  expect(lapse(-8, -2, 419)).toBeCloseTo(bottom, 9);
  expect(lapse(-8, -2, 0)).toBeCloseTo(bottom, 9);
  expect(lapse(3, -9, 3500)).toBeCloseTo(-9 - (12 * 300) / 2237, 9);   // ordinary lapse
});

test('season start and request URL', () => {
  expect(seasonStart(new Date('2026-12-05T12:00:00Z')).toISOString()).toBe('2026-10-01T00:00:00.000Z');
  expect(seasonStart(new Date('2027-03-01T00:00:00Z')).toISOString()).toBe('2026-10-01T00:00:00.000Z');
  expect(seasonStart(new Date('2026-10-01T00:00:00Z')).toISOString()).toBe('2026-10-01T00:00:00.000Z');
  expect(seasonStart(new Date('2026-09-30T23:00:00Z')).toISOString()).toBe('2025-10-01T00:00:00.000Z');
  expect(brightSkyUrl('05792', new Date(SEASON_START), new Date('2026-12-15T00:00:00Z')))
    .toBe('https://api.brightsky.dev/weather?dwd_station_id=05792&date=2026-10-01T00:00:00Z&last_date=2026-12-15T00:00:00Z');
});

test('recorded season builds', () => {
  const f = season;
  expect(f.n).toBeGreaterThanOrEqual(1500);
  expect(f.t0).toBe(Date.parse(SEASON_START));
  // The hour before the first forecast row takes that row's precipitation and sunlight: it is not observed.
  expect(f.observedUntil).toBe(firstForecastAt.getTime() - HOUR);
  expectNoNaN(f);

  const observed = (f.observedUntil - f.t0) / HOUR;
  let sum = 0;
  for (let i = 0; i < observed; i++) sum += f.precipV[i];
  expect(Math.abs(sum - 199.5)).toBeLessThan(15);

  let max = 0;
  let midnights = 0;
  for (let i = 0; i < f.n; i++) {
    if (!Number.isNaN(f.solarS[i])) max = Math.max(max, f.solarS[i]);
    // local midnight: 22:00 UTC in summer time (until 25 October), 23:00 UTC after
    const ms = f.t0 + i * HOUR;
    const localMidnight = new Date(ms).getUTCHours() === (ms < Date.parse('2026-10-25T01:00:00Z') ? 22 : 23);
    if (localMidnight && !Number.isNaN(f.solarS[i])) {
      expect(Math.abs(f.solarS[i])).toBeLessThanOrEqual(5);
      midnights++;
    }
  }
  expect(max).toBeGreaterThan(300);
  expect(max).toBeLessThan(1100);
  expect(midnights).toBeGreaterThan(60);

  // Bright Sky's sums cover the 60 minutes before the timestamp; an hour of the forcing is named by its start.
  const h = hourOf('2026-11-28T15:00:00Z');
  expect(f.solarS[h]).toBeCloseTo(rowAt(summit.rows, Date.parse('2026-11-28T16:00:00Z'))!.solar! * 1000, 3);
  expect(f.solarS[h]).toBeGreaterThan(0);                 // last light before sunset (about 15:25 UTC)
  expect(f.solarS[h + 1]).toBe(0);
  for (let i = 0; i < observed; i++) {
    const next = rowAt(valley.rows, f.t0 + (i + 1) * HOUR)!;
    expect(f.precipV[i]).toBeCloseTo(next.precipitation!, 5);
  }
  expect(f.windS[h]).toBeCloseTo(rowAt(summit.rows, f.t0 + h * HOUR)!.wind_speed! / 3.6, 4);
  expect(f.cloudV[h]).toBeCloseTo(rowAt(valley.rows, f.t0 + h * HOUR)!.cloud_cover! / 100, 6);
});

test('gaps are filled and counted', () => {
  const vGap = hourOf('2026-11-10T06:00:00Z');     // 4 valley hours missing entirely
  const sGap = hourOf('2026-11-15T00:00:00Z');     // 30 summit temperatures missing
  const t0 = Date.parse(SEASON_START);
  const inVGap = (ms: number) => ms >= t0 + vGap * HOUR && ms < t0 + (vGap + 4) * HOUR;
  const inSGap = (ms: number) => ms >= t0 + sGap * HOUR && ms < t0 + (sGap + 30) * HOUR;
  const v = valley.rows.filter((r) => !inVGap(Date.parse(r.timestamp)));
  const s = summit.rows.map((r) => (inSGap(Date.parse(r.timestamp)) ? { ...r, temperature: null } : r));
  expect(v.length).toBe(valley.rows.length - 4);
  const f = buildForcing(v, s, firstForecastAt);
  expectNoNaN(f);
  expect(f.n).toBe(season.n);

  // the 4 valley hours: interpolated between the hours on either side
  for (const key of ['tV', 'rhV', 'cloudV'] as const) {
    const a = season[key][vGap - 1];
    const b = season[key][vGap + 4];
    for (let k = 0; k < 4; k++) expect(f[key][vGap + k], key).toBeCloseTo(a + ((b - a) * (k + 1)) / 5, 4);
  }
  // their precipitation (the sums of the removed rows: hours vGap-1 .. vGap+2) is 0
  for (let k = -1; k < 3; k++) expect(f.precipV[vGap + k]).toBe(0);

  // the 30 summit hours: valley plus the mean summit-minus-valley difference of the hours read before the gap
  let diff = 0;
  let count = 0;
  for (let i = 0; i < sGap; i++) {
    const tv = rowAt(v, t0 + i * HOUR)?.temperature;
    const ts = rowAt(s, t0 + i * HOUR)?.temperature;
    if (tv != null && ts != null) { diff += ts - tv; count++; }
  }
  diff /= count;
  for (let k = 0; k < 30; k++) expect(f.tS[sGap + k]).toBeCloseTo(f.tV[sGap + k] + diff, 3);

  // `filled` marks exactly those hours, on top of what the recording itself needed
  const expected = new Uint8Array(f.n);
  for (let k = 0; k < 4; k++) expected[vGap + k] |= FILL_TEMPERATURE | FILL_HUMIDITY | FILL_CLOUD;
  for (let k = -1; k < 3; k++) expected[vGap + k] |= FILL_PRECIP;
  for (let k = 0; k < 30; k++) expected[sGap + k] |= FILL_TEMPERATURE;
  for (let i = 0; i < f.n; i++) {
    if (expected[i] !== 0) expect(season.filled[i], `hour ${i} already filled in the recording`).toBe(0);
    expect(f.filled[i], `hour ${i}`).toBe(season.filled[i] | expected[i]);
  }
});

/** `n` hourly rows from `t0`: cold and dry, with summit wind unless `wind` is false. */
function rows(t0: number, n: number, wind = true, change: (k: number) => Partial<BrightSkyRow> = () => ({})): BrightSkyRow[] {
  return Array.from({ length: n }, (_, k) => ({
    timestamp: new Date(t0 + k * HOUR).toISOString(), temperature: -3, dew_point: null, relative_humidity: 80, precipitation: 0,
    cloud_cover: 100, solar: 0, sunshine: 0, wind_speed: wind ? 10 : null, ...change(k),
  }));
}

test('the hour before the first forecast row is not observed', () => {
  // Rows to 12:00; the first forecast row (12:00) brings 20 mm in the hour before it.
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  const first = Date.parse('2026-12-01T12:00:00Z');
  const storm = (k: number) => (t0 + k * HOUR === first ? { precipitation: 20 } : {});
  const f = buildForcing(rows(t0, 24, true, storm), rows(t0, 24), new Date(first));
  expect(f.observedUntil).toBe(first - HOUR);
  expect(f.precipV[(first - HOUR - t0) / HOUR]).toBe(20);           // forecast precipitation, in the first unobserved hour
  for (let k = 0; k < (f.observedUntil - t0) / HOUR; k++) expect(f.precipV[k]).toBe(0);
});

test('summit wind is optional', () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z');
  const f = buildForcing(rows(t0, 24), rows(t0, 24, false), new Date(t0 + 24 * HOUR));
  expect(Array.from(f.windS).every((v) => Number.isNaN(v))).toBe(true);
  expect(Array.from(f.filled).every((v) => (v & FILL_WIND) === 0)).toBe(true);
  // Some hours with wind: filled as before.
  const g = buildForcing(rows(t0, 24), rows(t0, 24, false, (k) => (k === 5 ? { wind_speed: 36 } : {})), new Date(t0 + 24 * HOUR));
  expect(Array.from(g.windS).every((v) => v === 10)).toBe(true);
});

test('a station that stops reporting', () => {
  const stop = Date.parse('2026-12-01T00:00:00Z');
  const s = summit.rows.filter((r) => Date.parse(r.timestamp) < stop);
  const f = buildForcing(valley.rows, s, firstForecastAt);
  expectNoNaN(f);
  expect(f.n).toBe(season.n);
  const a = (stop - f.t0) / HOUR;
  const diff = f.tS[a] - f.tV[a];
  for (let i = a; i < f.n; i++) {
    expect(f.tS[i] - f.tV[i]).toBeCloseTo(diff, 4);       // one mean difference over the whole gap
    expect(f.rhS[i]).toBe(f.rhS[a - 1]);
    expect(f.cloudS[i]).toBe(f.cloudS[a - 1]);
    expect(f.windS[i]).toBe(f.windS[a - 1]);
    expect(f.filled[i] & (FILL_TEMPERATURE | FILL_HUMIDITY | FILL_CLOUD | FILL_WIND)).toBe(FILL_TEMPERATURE | FILL_HUMIDITY | FILL_CLOUD | FILL_WIND);
  }
  expect(Number.isNaN(f.solarS[a - 1])).toBe(true);        // its sum would be in the first missing row
  expect(Number.isNaN(f.solarS[f.n - 1])).toBe(true);
});

test('forecast rows without humidity', () => {
  const f = season;
  let checked = 0;
  for (const [rows, rh, t] of [[valley.rows, f.rhV, f.tV], [summit.rows, f.rhS, f.tS]] as const) {
    for (const r of rows) {
      const ms = Date.parse(r.timestamp);
      if (ms < firstForecastAt.getTime()) continue;
      expect(r.relative_humidity).toBeNull();
      const i = (ms - f.t0) / HOUR;
      expect(rh[i]).toBeGreaterThan(0);
      expect(rh[i]).toBeLessThanOrEqual(1);
      expect(rh[i]).toBeCloseTo(rhFromDewPoint(r.temperature!, r.dew_point!), 5);
      expect(t[i]).toBeCloseTo(r.temperature!, 5);
      expect(f.filled[i] & FILL_HUMIDITY).toBe(0);
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(200);
});

test('trimRows rejects a wrong shape', () => {
  expect(() => trimRows({})).toThrow(DataError);
  expect(() => trimRows({ weather: 5 })).toThrow(DataError);
  expect(() => trimRows(null)).toThrow(DataError);
  expect(() => trimRows({ weather: [{ timestamp: 'yesterday' }] })).toThrow(DataError);
  expect(() => trimRows({ weather: [{ timestamp: '2026-11-24T04:00:00+00:00', temperature: '-1.4' }] })).toThrow(DataError);
  const raw = {
    weather: [{
      timestamp: '2026-11-24T04:00:00+00:00', source_id: 6981, precipitation: 0.0, pressure_msl: 1027.8, sunshine: null,
      temperature: -1.4, wind_direction: 50, wind_speed: 4.0, cloud_cover: 100, dew_point: -3.6, relative_humidity: 85,
      visibility: 65990, wind_gust_direction: 40, wind_gust_speed: 9.4, condition: 'dry', precipitation_probability: null,
      precipitation_probability_6h: null, solar: null, icon: 'cloudy',
    }],
    sources: [],
  };
  expect(trimRows(raw)).toEqual([{
    timestamp: '2026-11-24T04:00:00+00:00', temperature: -1.4, dew_point: -3.6, relative_humidity: 85,
    precipitation: 0, cloud_cover: 100, solar: null, sunshine: null, wind_speed: 4.0,
  }]);
});
