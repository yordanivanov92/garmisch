/**
 * The season's hourly weather rows of one station, kept between fetches: merging a fetched window into the stored rows,
 * and the window the next fetch asks for. Pure: time is an argument.
 *
 * A fetch from Bright Sky gives observed rows up to about now, then forecast rows (from its first forecast hour,
 * `firstForecastAt`, see buildForcing). Observed rows are kept for the season; forecast rows only until the next fetch
 * replaces them.
 */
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
 * start when there is none) to 7 days after now. Observed are the stored rows before `stored.firstForecastAt` (all of
 * them when it is null): after days offline, the stored forecast for those days, now in the past, is not taken for
 * observations, and the window reaches back to the last real one.
 */
export function fetchWindow(stored: StationRows, nowMs: number, seasonStartMs: number): { from: Date; to: Date } {
  let last = -Infinity;
  for (const row of stored.rows) {
    const h = hourOf(row);
    if ((stored.firstForecastAt === null || h < stored.firstForecastAt) && h > last) last = h;
  }
  return { from: new Date(Math.max(seasonStartMs, last - REFETCH_MS)), to: new Date(nowMs + FORECAST_MS) };
}
