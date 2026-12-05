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
  /** How far (m) the horizon of a snow cell is searched. Plan, Task 2. */
  horizonRangeM: 12_000,
  /** Height (m) above a cell's mean height that its horizon is seen from, so the cell does not shade itself. Plan, Task 2. */
  horizonEyeM: 2,
  /** Solar constant (W/m²). Kopp & Lean 2011. */
  solarConstant: 1361,
  /** Clear-sky direct normal light 1361·((1 − a·h)·b^(m^c) + a·h), h in km, m the air mass (Meinel & Meinel; Laue 1970): a. */
  clearSkyHeightGain: 0.14,
  /** b in the line above: clear-sky transmittance per air mass. */
  clearSkyTransmittance: 0.7,
  /** c in the line above: air-mass exponent. */
  clearSkyAirMassExp: 0.678,
  /** Lowest sun elevation (rad) the air mass m = 1/sin(elevation) is taken at: 1°. Plan, Task 2. */
  airMassMinElevation: Math.PI / 180,
  /** Clear-sky diffuse light on a horizontal surface as a share of the direct horizontal. Plan, Task 2. */
  clearSkyDiffuseShare: 0.12,
  /** Kasten–Czeplak (1980) cloud factor 1 − a·cloud^b: a. */
  cloudFactorA: 0.75,
  /** b in the line above. */
  cloudFactorB: 3.4,
  /** Diffuse share of all-sky light d = clamp(a − b·k, lo, 1), k the all-sky share of clear-sky light: a. Plan, Task 2. */
  diffuseShareA: 1.4,
  /** b in the line above. */
  diffuseShareB: 1.6,
  /** lo in the line above: the diffuse share under a clear sky. */
  diffuseShareMin: 0.15,
  /** Largest gain n·s / sin(sun elevation) of direct light on a slope over flat ground, so low sun on steep slopes stays bounded. Plan, Task 2. */
  slopeGainMax: 10,
  /** Largest all-sky share of clear-sky light (broken cloud can brighten a little above clear sky). Plan, Task 2. */
  skyFactorMax: 1.1,
  /** Lowest sun elevation (rad) at which the summit's measured light is used rather than its cloud cover: 5°. Plan, Task 2. */
  measuredLightMinElevation: (5 * Math.PI) / 180,
});
