import { expect, test } from 'vitest';
import { DataError } from '../../../src/data/load';
import { fetchWindow, firstForecastHour, firstForecastOf, forecastStart, mergeRows, type StationRows } from '../../../src/snow/rows';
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
/** Rows at hours from..to (inclusive) with the given temperature. */
const span = (from: number, to: number, temperature: number) => Array.from({ length: to - from + 1 }, (_, k) => row(from + k, temperature));
const stationRows = (rows: BrightSkyRow[], forecastHour: number | null): StationRows =>
  ({ rows, firstForecastAt: forecastHour === null ? null : H0 + forecastHour * HOUR });

test('merge: fetched rows replace stored hours, old forecast rows go, hours stay unique and sorted', () => {
  // stored: hours 0..9 (temperature 1); the last fetch's forecast started at hour 6
  const stored = stationRows(span(0, 9, 1), 6);
  // fetched: hours 4..8 (temperature 2), unsorted, hour 5 twice (once with an offset), forecast from hour 7
  const fetched = [row(8, 2), row(4, 2), row(6, 2), row(5, 2), row(7, 2),
    { ...row(5, 3, '2026-12-01T06:00:00+01:00'), temperature: 3 }];
  const merged = mergeRows(stored, fetched, H0 + 7 * HOUR);
  expect(merged.firstForecastAt).toBe(H0 + 7 * HOUR);
  expect(merged.rows.map(hourOf)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  expect(merged.rows.map((r) => r.temperature)).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 2]);
  // stored hour 9 was forecast and the new answer has no forecast that far: it goes rather than stay as stale
  expect(merged.rows.some((r) => hourOf(r) === 9)).toBe(false);
  // inputs are not changed
  expect(stored.rows).toHaveLength(10);
  expect(fetched[0].timestamp).toBe(new Date(H0 + 8 * HOUR).toISOString());
});

test('merge: an old forecast row does not fill a gap in the answer', () => {
  // stored: observed 0..5, the old forecast from hour 6 to 30
  const stored = stationRows([...span(0, 5, 1), ...span(6, 30, 9)], 6);
  // the answer observes 4..20 but misses hours 10 and 11 (a station gap), forecast from 21
  const fetched = [...span(4, 9, 2), ...span(12, 20, 2), ...span(21, 40, 3)];
  const merged = mergeRows(stored, fetched, H0 + 21 * HOUR);
  expect(merged.rows.map(hourOf)).toEqual([...Array.from({ length: 10 }, (_, k) => k), ...Array.from({ length: 29 }, (_, k) => 12 + k)]);
  // no row of the old forecast (temperature 9) is left
  expect(merged.rows.some((r) => r.temperature === 9)).toBe(false);
});

test('merge: a duplicate fetched hour keeps the first row, its gaps filled from the second', () => {
  const a = { ...row(2, 5), precipitation: null };
  const b = { ...row(2, 9), precipitation: 0.4 };
  const merged = mergeRows(stationRows([row(1, 1)], null), [a, b], H0 + 3 * HOUR);
  expect(merged.rows).toEqual([row(1, 1), { ...a, precipitation: 0.4 }]);
});

test('merge: an empty answer keeps the stored observations and drops their forecast', () => {
  expect(mergeRows(stationRows(span(0, 5, 1), 4), [], H0 + 10 * HOUR).rows.map(hourOf)).toEqual([0, 1, 2, 3]);
  // with no stored forecast hour, every stored row is an observation; only the new boundary limits them
  expect(mergeRows(stationRows(span(0, 5, 1), null), [], H0 + 4 * HOUR).rows.map(hourOf)).toEqual([0, 1, 2, 3]);
});

test('fetch window: 48 h before the last observed hour, 7 days ahead, never before the season start', () => {
  const now = H0 + 10 * DAY + 30 * 60_000;
  // observed hours up to 10 days after H0 (hour 240), then forecast from hour 241
  const stored = stationRows([...span(0, 240, 1), ...span(241, 300, 1)], 241);
  const w = fetchWindow(stored, now, SEASON);
  expect(w.from.getTime()).toBe(H0 + 10 * DAY - 48 * HOUR);
  expect(w.to.getTime()).toBe(now + 7 * DAY);
  // nothing stored: from the season start
  expect(fetchWindow(stationRows([], null), now, SEASON).from.getTime()).toBe(SEASON);
  // the last observed hour is less than 48 h after the season start
  expect(fetchWindow(stationRows([row(0, 1), row(5, 1)], null), H0 + 6 * HOUR, H0 + 2 * HOUR).from.getTime()).toBe(H0 + 2 * HOUR);
  // order of the stored rows does not matter
  expect(fetchWindow({ ...stored, rows: [...stored.rows].reverse() }, now, SEASON).from.getTime()).toBe(H0 + 10 * DAY - 48 * HOUR);
});

test('a restart after days offline: the stored forecast before now is not taken for observations', () => {
  // last fetch on day 6 (observed to hour 143, forecast from hour 144 for 7 days); the app reopens on day 10
  const now = H0 + 10 * DAY;
  const stored = stationRows([...span(0, 143, 1), ...span(144, 144 + 7 * 24, 9)], 144);
  const w = fetchWindow(stored, now, SEASON);
  expect(w.from.getTime()).toBe(H0 + 143 * HOUR - 48 * HOUR);
  expect(w.to.getTime()).toBe(now + 7 * DAY);
  // the fetch brings observations from `from` to hour 239 and a forecast from hour 240; the old forecast is gone
  const fetched = [...span(95, 239, 2), ...span(240, 240 + 7 * 24, 3)];
  const merged = mergeRows(stored, fetched, H0 + 240 * HOUR);
  expect(merged.rows.some((r) => r.temperature === 9)).toBe(false);
  expect(merged.rows.filter((r) => hourOf(r) >= 144 && hourOf(r) < 240).every((r) => r.temperature === 2)).toBe(true);
  expect(merged.rows).toHaveLength(240 + 7 * 24 + 1);
});

test('fetch window: a clock far behind the stored rows gives a window that ends no earlier than it starts', () => {
  // observed to hour 240; the device clock says a month before H0
  const stored = stationRows(span(0, 240, 1), null);
  const w = fetchWindow(stored, H0 - 30 * DAY, SEASON);
  expect(w.from.getTime()).toBe(H0 + 240 * HOUR - 48 * HOUR);
  expect(w.to.getTime()).toBe(w.from.getTime());
});

/** A Bright Sky answer: rows of hours `observed` from an observation source, then `forecast` from MOSMIX. */
function answer(observed: number[], forecast: number[]): unknown {
  const r = (k: number, source: number) => ({ ...row(k, 1), source_id: source });
  return {
    weather: [...observed.map((k) => r(k, 7)), ...forecast.map((k) => r(k, 9))],
    sources: [{ id: 7, observation_type: 'historical' }, { id: 9, observation_type: 'forecast' }],
  };
}

test('an answer\'s first forecast hour: the first MOSMIX row, else the hour after its last row', () => {
  expect(forecastStart(answer([0, 1, 2], [3, 4]), 'u')).toEqual({ first: H0 + 3 * HOUR, last: H0 + 4 * HOUR });
  expect(firstForecastHour(answer([0, 1, 2], [3, 4]), 'u')).toBe(H0 + 3 * HOUR);
  expect(firstForecastHour(answer([0, 1, 2], []), 'u')).toBe(H0 + 3 * HOUR);
  expect(() => forecastStart(answer([], []), 'u')).toThrow(DataError);
  expect(() => forecastStart({ weather: [{ ...row(0, 1), source_id: 3 }], sources: [] }, 'u')).toThrow(/unknown source/);
  expect(() => forecastStart({ weather: [] }, 'u')).toThrow(DataError);
});

test('the forcing\'s first forecast hour: the earlier station\'s; the hour after the last row when neither has one', () => {
  expect(firstForecastOf({ valley: stationRows(span(0, 9, 1), 6), summit: stationRows(span(0, 9, 1), 5) })).toBe(H0 + 5 * HOUR);
  expect(firstForecastOf({ valley: stationRows(span(0, 9, 1), null), summit: stationRows(span(0, 9, 1), 7) })).toBe(H0 + 7 * HOUR);
  expect(firstForecastOf({ valley: stationRows(span(0, 9, 1), null), summit: stationRows(span(0, 11, 1), null) })).toBe(H0 + 12 * HOUR);
});
