/**
 * Every fixed place and tunable number of the snow model, in one place. Each entry says what it means, its unit and
 * where the value comes from.
 */

/** Garmisch-Partenkirchen, the valley station: temperature, humidity, precipitation, cloud; no radiation. */
export const VALLEY = { dwd: '01550', elev: 719, lat: 47.483, lon: 11.0621 } as const;
/** Zugspitze, the summit station: temperature, humidity, cloud, radiation, wind; no precipitation. */
export const SUMMIT = { dwd: '05792', elev: 2956, lat: 47.4210, lon: 10.9848 } as const;

/** Start of the recorded season (1 October, 00:00 UTC); seasonStart() gives it for any date. */
export const SEASON_START = '2026-10-01T00:00:00Z';

/** 1 October, 00:00 UTC, on or before `date`: the start of the snow season `date` belongs to. */
export function seasonStart(date: Date): Date {
  const year = date.getUTCFullYear();
  const thisYear = Date.UTC(year, 9, 1);
  return new Date(date.getTime() >= thisYear ? thisYear : Date.UTC(year - 1, 9, 1));
}

export const P = Object.freeze({
  /** Longest gap (hours) bridged by linear interpolation; longer gaps are held. Plan, Task 1. */
  fillMaxInterpHours: 6,
  /** How far (m) the valley–summit temperature line is extended beyond either station before it is held. Plan, Task 1. */
  lapseExtendM: 300,
  /** Temperature change with height (K/m) when the two stations never overlap: ICAO standard atmosphere. */
  lapseStdKPerM: -0.0065,
});
