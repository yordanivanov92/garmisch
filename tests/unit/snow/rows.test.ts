import { expect, test } from 'vitest';
import { fetchWindow, mergeRows } from '../../../src/snow/rows';
import type { BrightSkyRow } from '../../../src/snow/weather';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const H0 = Date.UTC(2026, 11, 1, 0);
const SEASON = Date.UTC(2026, 9, 1);

/** A row at hour k after H0 whose temperature tells where it came from. */
function row(k: number, temperature: number, timestamp = new Date(H0 + k * HOUR).toISOString()): BrightSkyRow {
  return { timestamp, temperature, dew_point: null, relative_humidity: 80, precipitation: 0, cloud_cover: 50, solar: null,
    sunshine: null, wind_speed: 3 };
}
const hourOf = (r: BrightSkyRow) => (Date.parse(r.timestamp) - H0) / HOUR;

test('merge: fetched rows replace stored hours, old forecast rows go, hours stay unique and sorted', () => {
  // stored: hours 0..9 (temperature 1); the last fetch's forecast started at hour 6
  const stored = Array.from({ length: 10 }, (_, k) => row(k, 1));
  // fetched: hours 4..8 (temperature 2), unsorted, hour 5 twice (once with an offset), forecast from hour 7
  const fetched = [row(8, 2), row(4, 2), row(6, 2), row(5, 2), row(7, 2),
    { ...row(5, 3, '2026-12-01T06:00:00+01:00'), temperature: 3 }];
  const merged = mergeRows(stored, fetched, H0 + 7 * HOUR);
  expect(merged.map(hourOf)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  expect(merged.map((r) => r.temperature)).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 2]);
  // stored hour 9 was forecast and the new answer has no forecast that far: it goes rather than stay as stale
  expect(merged.some((r) => hourOf(r) === 9)).toBe(false);
  // inputs are not changed
  expect(stored).toHaveLength(10);
  expect(fetched[0].timestamp).toBe(new Date(H0 + 8 * HOUR).toISOString());
});

test('merge: a duplicate fetched hour keeps the first row, its gaps filled from the second', () => {
  const a = { ...row(2, 5), precipitation: null };
  const b = { ...row(2, 9), precipitation: 0.4 };
  const merged = mergeRows([row(1, 1)], [a, b], H0 + 3 * HOUR);
  expect(merged).toEqual([row(1, 1), { ...a, precipitation: 0.4 }]);
});

test('merge: an empty answer keeps the stored observations and drops their forecast', () => {
  const stored = Array.from({ length: 6 }, (_, k) => row(k, 1));
  expect(mergeRows(stored, [], H0 + 4 * HOUR).map(hourOf)).toEqual([0, 1, 2, 3]);
});

test('fetch window: 48 h before the last observed hour, 7 days ahead, never before the season start', () => {
  const now = H0 + 10 * DAY + 30 * 60_000;
  // observed hours up to 10 days after H0, then forecast after now
  const stored = [...Array.from({ length: 241 }, (_, k) => row(k, 1)), row(242, 1), row(300, 1)];
  const w = fetchWindow(stored, now, SEASON);
  expect(w.from.getTime()).toBe(H0 + 10 * DAY - 48 * HOUR);
  expect(w.to.getTime()).toBe(now + 7 * DAY);
  // nothing stored: from the season start
  expect(fetchWindow([], now, SEASON).from.getTime()).toBe(SEASON);
  // the last observed hour is less than 48 h after the season start
  const early = [row(0, 1), row(5, 1)];
  expect(fetchWindow(early, H0 + 6 * HOUR, H0 + 2 * HOUR).from.getTime()).toBe(H0 + 2 * HOUR);
  // order of the stored rows does not matter
  expect(fetchWindow([...stored].reverse(), now, SEASON).from.getTime()).toBe(H0 + 10 * DAY - 48 * HOUR);
});

test('fetch window: rows from the stored first forecast hour on are not observations', () => {
  // the app was offline for 4 days: the stored rows hold the old forecast for those days
  const now = H0 + 10 * DAY;
  const stored = Array.from({ length: 24 * 13 }, (_, k) => row(k, 1));
  const firstForecastAt = H0 + 6 * DAY;
  const w = fetchWindow(stored, now, SEASON, firstForecastAt);
  expect(w.from.getTime()).toBe(firstForecastAt - HOUR - 48 * HOUR);
  expect(w.to.getTime()).toBe(now + 7 * DAY);
});
