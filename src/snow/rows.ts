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
 * The stored rows updated with a fetched answer whose forecast starts at `firstForecastAt` (epoch ms): a fetched row
 * replaces the stored row of its hour; stored rows from `firstForecastAt` on are forecast and go (the fetched forecast
 * takes their place, and where it is shorter nothing does). One row per hour, in time order; where the answer holds an
 * hour twice, its first row is kept with its missing fields taken from the second (as buildForcing reads them).
 */
export function mergeRows(stored: BrightSkyRow[], fetched: BrightSkyRow[], firstForecastAt: number): BrightSkyRow[] {
  const byHour = new Map<number, BrightSkyRow>();
  for (const row of stored) {
    const h = hourOf(row);
    if (h < firstForecastAt) byHour.set(h, row);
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
  return [...byHour.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row);
}

/**
 * The next fetch's window: from 48 h before the last observed stored hour (never before the season start; the season
 * start when there is none) to 7 days after now. Observed are the stored rows at or before now and, when the stored
 * rows' first forecast hour is given, before it: after a few days offline the stored forecast for those days is not
 * mistaken for observations.
 */
export function fetchWindow(stored: BrightSkyRow[], nowMs: number, seasonStartMs: number, firstForecastAt: number | null = null): { from: Date; to: Date } {
  let last = -Infinity;
  for (const row of stored) {
    const h = hourOf(row);
    if (h <= nowMs && (firstForecastAt === null || h < firstForecastAt) && h > last) last = h;
  }
  return { from: new Date(Math.max(seasonStartMs, last - REFETCH_MS)), to: new Date(nowMs + FORECAST_MS) };
}
