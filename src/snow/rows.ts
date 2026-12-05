/**
 * The season's hourly weather rows of one station, kept between fetches: merging a fetched window into the stored rows,
 * the window the next fetch asks for, and where forecast rows begin (in an answer, and for the forcing). Pure: time is
 * an argument. The bake (tools/bake/snow.ts), the recorder (tools/snow/record.ts) and the app's snow service use these
 * same rules.
 *
 * A fetch from Bright Sky gives observed rows up to about now, then forecast rows (from its first forecast hour,
 * `firstForecastAt`, see buildForcing). Observed rows are kept for the season; forecast rows only until the next fetch
 * replaces them.
 */
import { DataError } from '../data/load';
import type { BrightSkyRow } from './weather';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A fetch asks again for this much before the last observed hour, so late and corrected observations come in. */
const REFETCH_MS = 48 * HOUR;
const FORECAST_MS = 7 * DAY;

/** A station's rows and the start of the first forecast hour among them (null: no forecast rows). */
export interface StationRows { rows: BrightSkyRow[]; firstForecastAt: number | null }

const hourOf = (r: BrightSkyRow): number => Math.floor(Date.parse(r.timestamp) / HOUR) * HOUR;
const FIELDS = ['temperature', 'dew_point', 'relative_humidity', 'precipitation', 'cloud_cover', 'solar', 'sunshine', 'wind_speed'] as const;

/**
 * The stored rows updated with a fetched answer whose forecast starts at `firstForecastAt` (epoch ms), with that as the
 * result's first forecast hour. Only the stored observations are kept: the stored rows before `stored.firstForecastAt`
 * (all of them when it is null) and before `firstForecastAt`; an old forecast row never stays, not even where the
 * answer has a gap. A fetched row replaces the stored row of its hour. One row per hour, in time order; where the
 * answer holds an hour twice, its first row is kept with its missing fields taken from the second (as buildForcing
 * reads them).
 */
export function mergeRows(stored: StationRows, fetched: BrightSkyRow[], firstForecastAt: number): StationRows {
  const observedBefore = Math.min(stored.firstForecastAt ?? Infinity, firstForecastAt);
  const byHour = new Map<number, BrightSkyRow>();
  for (const row of stored.rows) {
    const h = hourOf(row);
    if (h < observedBefore) byHour.set(h, row);
  }
  const seen = new Set<number>();
  for (const row of fetched) {
    const h = hourOf(row);
    if (!seen.has(h)) {
      seen.add(h);
      byHour.set(h, row);
      continue;
    }
    const first = { ...byHour.get(h)! };
    for (const key of FIELDS) first[key] ??= row[key];
    byHour.set(h, first);
  }
  return { rows: [...byHour.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row), firstForecastAt };
}

/**
 * The next fetch's window: from 48 h before the last observed stored hour (never before the season start; the season
 * start when there is none) to 7 days after now, but never ending before it starts (a clock far behind the stored rows
 * gives a window of one instant). Observed are the stored rows before `stored.firstForecastAt` (all of them when it
 * is null): after days offline, the stored forecast for those days, now in the past, is not taken for observations,
 * and the window reaches back to the last real one.
 */
export function fetchWindow(stored: StationRows, nowMs: number, seasonStartMs: number): { from: Date; to: Date } {
  let last = -Infinity;
  for (const row of stored.rows) {
    const h = hourOf(row);
    if ((stored.firstForecastAt === null || h < stored.firstForecastAt) && h > last) last = h;
  }
  const from = Math.max(seasonStartMs, last - REFETCH_MS);
  return { from: new Date(from), to: new Date(Math.max(from, nowMs + FORECAST_MS)) };
}

/**
 * Of a Bright Sky /weather answer: the start of the first hour whose row comes from a forecast source (MOSMIX), null
 * when no row does, and the start of the last row's hour. Throws DataError (naming `url`) when the answer's `sources` do
 * not describe its rows or it has no rows.
 */
export function forecastStart(json: unknown, url: string): { first: number | null; last: number } {
  const { weather, sources } = (json ?? {}) as { weather?: unknown; sources?: unknown };
  if (!Array.isArray(weather)) throw new DataError(`${url}: "weather" is not an array`);
  if (!Array.isArray(sources)) throw new DataError(`${url}: "sources" is not an array`);
  const types = new Map<unknown, unknown>(sources.map((s: { id?: unknown; observation_type?: unknown } | null) => [s?.id, s?.observation_type]));
  let first = Infinity;
  let last = -Infinity;
  for (const row of weather as ({ timestamp?: unknown; source_id?: unknown } | null)[]) {
    const type = types.get(row?.source_id);
    if (typeof type !== 'string') throw new DataError(`${url}: row ${String(row?.timestamp)} has unknown source ${JSON.stringify(row?.source_id)}`);
    const hour = Math.floor(Date.parse(String(row?.timestamp)) / HOUR) * HOUR;
    if (!Number.isFinite(hour)) throw new DataError(`${url}: a row has no valid timestamp`);
    if (type === 'forecast') first = Math.min(first, hour);
    last = Math.max(last, hour);
  }
  if (last === -Infinity) throw new DataError(`${url}: no rows`);
  return { first: first === Infinity ? null : first, last };
}

/**
 * An answer's first forecast hour as mergeRows takes it: its first forecast row's hour, or the hour after its last row
 * when every row is observed. Throws as forecastStart.
 */
export function firstForecastHour(json: unknown, url: string): number {
  const { first, last } = forecastStart(json, url);
  return first ?? last + HOUR;
}

/**
 * The first forecast hour to build the forcing with (buildForcing's firstForecastAt): the earlier of the two stations';
 * the hour after the last row when neither has forecast rows.
 */
export function firstForecastOf(rows: { valley: StationRows; summit: StationRows }): number {
  const firsts = [rows.valley.firstForecastAt, rows.summit.firstForecastAt].filter((t): t is number => t !== null);
  if (firsts.length > 0) return Math.min(...firsts);
  let last = -Infinity;
  for (const r of [...rows.valley.rows, ...rows.summit.rows]) last = Math.max(last, hourOf(r));
  return last + HOUR;
}
