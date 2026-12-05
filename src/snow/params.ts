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

/**
 * Magnus formula over water, coefficients of WMO No. 8 (2008): e_s(t) = a · exp(b·t / (c + t)) hPa, t in °C. The one set
 * used for humidity from the dew point (weather.ts) and for the wet-bulb temperature (point.ts).
 */
export const MAGNUS = Object.freeze({ a: 6.112, b: 17.62, c: 243.12 });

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

  // -------------------------------------------------------------------- the snowpack (Task 3)
  // † marks the six numbers tuned against the stations' measured snow depths (Task 4), each within its stated range.

  /** † Precipitation gain with height: valley precipitation × (1 + gain·(elev − 719 m) / 1 km). Range 0.2–0.9. */
  precipGainPerKm: 0.45,
  /** † Wet-bulb (°C) from which all precipitation is rain; all snow at or below snowAllTw, linear between. Range 1.0–2.0. */
  rainAllTw: 1.5,
  /** † Melt per degree above 0 °C (mm h⁻¹ K⁻¹), enhanced temperature index (Pellicciotti et al. 2005). 0.02–0.08. */
  meltTempFactor: 0.04,
  /** † Melt per W/m² of absorbed light (mm h⁻¹ W⁻¹ m²), as meltTempFactor. Range 0.004–0.015. */
  meltRadFactor: 0.0094,
  /** † Melt on a groomed piste as a share of the same snow's melt off piste (denser, smoother snow). Range 0.7–1. */
  pisteMeltFactor: 0.9,
  /** † Machine snow per hour (mm SWE) at a wet-bulb of snowmakingFullTw and below. Range 4–8. */
  snowmakingMaxMm: 6,

  /** Largest precipitation factor with height (× the valley's). Plan, Task 3. */
  precipFactorMax: 2.5,
  /** Wet-bulb (°C) at and below which all precipitation is snow. Plan, Task 3. */
  snowAllTw: 0,
  /** Share of the snowfall a full forest canopy holds back (it sublimates there and never reaches the ground). Plan, Task 3. */
  forestSnowHeld: 0.3,
  /** Share of the light a full forest canopy keeps off the snow. Plan, Task 3. */
  forestLightHeld: 0.75,
  /** New-snow density clamp(a + b·exp(t / c), lo, hi) kg/m³, t the air temperature (°C), Hedstrom & Pomeroy 1998: a. */
  newSnowRhoA: 67.9,
  /** b in the line above (kg/m³). */
  newSnowRhoB: 51.3,
  /** c in the line above (K). */
  newSnowRhoC: 2.6,
  /** lo in the line above (kg/m³). */
  newSnowRhoMin: 50,
  /** hi in the line above (kg/m³). */
  newSnowRhoMax: 200,
  // Settling of natural snow (point.ts settledDensity), the form of Anderson (1976) as in SNTHERM (Jordan 1991): the
  // density grows by ρ·(r_fresh + r_load) per hour in the dry, r_fresh = a·exp(b·t)·exp(−c·max(0, ρ − ρ0)) (fresh
  // snow losing its structure, fast only while light and warm), r_load = 3600·g·(SWE/2) / (η0·exp(−d·t + e·ρ)) (the
  // pack's own weight on a viscosity that grows with cold and density). Constants as SNTHERM unless marked "fitted".
  /** a: fresh-snow settling rate (h⁻¹) at 0 °C below settleFreshRho. Fitted to the stations' dry-day depths (Task 4). */
  settleFreshPerH: 0.003,
  /** b: its fall with cold (K⁻¹). Anderson's c4. */
  settleFreshColdPerK: 0.04,
  /** ρ0: density (kg/m³) up to which fresh snow settles at the full rate. Anderson. */
  settleFreshRho: 150,
  /** c: its fall with density above ρ0 (m³/kg). Anderson. */
  settleFreshPerRho: 0.046,
  /** η0: viscosity (N s m⁻²) of snow at 0 °C and 0 kg/m³. Fitted (Task 4); SNTHERM 3.6e6. */
  settleViscosity: 1e7,
  /** d: growth of the viscosity with cold (K⁻¹). SNTHERM. */
  settleViscColdPerK: 0.08,
  /** e: growth of the viscosity with density (m³/kg). SNTHERM. */
  settleViscPerRho: 0.021,
  /** Largest density (kg/m³) dry settling reaches. */
  settleRhoMax: 450,
  /** Density (kg/m³) wet snow packs towards in an hour with melt (air above 0 °C). Plan, Task 3. */
  settleRhoMelt: 450,
  /** Time constant (h) of wet snow packing towards settleRhoMelt; never slower than dry settling at 0 °C. Plan, Task 3. */
  settleWetTauH: 100,
  /** Density (kg/m³) groomed piste snow is packed towards, melting or not. Plan, Task 3. */
  pisteRho: 500,
  /** Time constant (h) of packing on a groomed piste. Plan, Task 3. */
  pisteSettleTauH: 24,
  /** Density (kg/m³) of a cell with no snow: any finite value, as its depth is 0. */
  rhoEmpty: 100,
  /** Albedo of fresh snow, and of a cell with no snow. ISBA (Douville et al. 1995). */
  albedoFresh: 0.85,
  /** Albedo old melting snow decays towards, and the floor of cold ageing. ISBA. */
  albedoMin: 0.5,
  /** Albedo lost per hour with the air below 0 °C: 0.008 a day. ISBA. */
  albedoColdLossPerH: 0.008 / 24,
  /** Rate per hour at which the albedo decays towards albedoMin with the air at or above 0 °C: 0.24 a day. ISBA. */
  albedoWarmRatePerH: 0.24 / 24,
  /** Snowfall (mm SWE) that renews the albedo fully; less renews it in proportion. ISBA. */
  albedoRenewMm: 10,
  /** Albedo of the ground under thin snow. Plan, Task 3. */
  albedoGround: 0.2,
  /** Depth (m) under which the albedo that melts the snow blends linearly towards the ground's. Plan, Task 3. */
  albedoThinM: 0.1,
  /** Slope (degrees) up to which off-piste snow depth is not capped. Plan, Task 3. */
  steepFromDeg: 40,
  /** Slope (degrees) where the depth cap reaches steepCapToM; above it the cap is steepCapAboveM. Plan, Task 3. */
  steepToDeg: 60,
  /** Depth cap (m) at steepFromDeg, falling linearly to steepCapToM at steepToDeg. Plan, Task 3. */
  steepCapFromM: 3.0,
  /** Depth cap (m) at steepToDeg. Plan, Task 3. */
  steepCapToM: 0.15,
  /** Depth cap (m) above steepToDeg: snow does not stay on steep rock. Plan, Task 3. */
  steepCapAboveM: 0.1,
  /** First month of snowmaking (1 = January), from its first day … Plan, Task 3. */
  snowmakingFromMonth: 11,
  /** … to the last day of this month (February: the 28th, the 29th in a leap year). Plan, Task 3. */
  snowmakingToMonth: 2,
  /** Wet-bulb (°C) at and below which the snow guns run, making snowmakingMinMm an hour. Plan, Task 3. */
  snowmakingTw: -2.5,
  /** Wet-bulb (°C) at and below which they make snowmakingMaxMm an hour; linear in between. Plan, Task 3. */
  snowmakingFullTw: -7,
  /** Machine snow per hour (mm SWE) at snowmakingTw. Plan, Task 3. */
  snowmakingMinMm: 3,
  /** Piste SWE (mm) from which no more snow is made. Plan, Task 3. */
  snowmakingMaxSwe: 250,
  /** Density (kg/m³) of machine snow. Plan, Task 3. */
  snowmakingRho: 450,
  /** Snow guns run only while the sun is below this elevation (degrees) at mid-hour, seen from the map centre. Stage 3B, Task 1. */
  snowmakingMaxSunDeg: -3,
  /** … and only in hours with less valley precipitation (mm) than this. Stage 3B, Task 1. */
  snowmakingMaxPrecipMm: 0.1,
  /** Time constant (h) of the decay of `fresh`, the recent snowfall. Plan, Task 3. */
  freshTauH: 48,
  /**
   * New-snow depth (mm, at 100 kg/m³) below which the engine shows no new snow: a trace (DWD reports new snow in whole
   * centimetres), and the tail `fresh` keeps of a snowfall for days (0.7 % after ten). Task 5, fix round 1.
   */
  freshTraceFromMm: 2.5,
  /**
   * New-snow depth (mm) from which it is shown in full; between freshTraceFromMm and this it fades in (smoothstep), so
   * new snow neither appears nor vanishes at once and has no hard edge. Task 5, fix round 1.
   */
  freshTraceToMm: 7.5,
  /** Density (kg/m³) new snow is shown at in the engine's SnowFields.freshMm. Task 5. */
  freshShowRho: 100,
  /** Height step (m) of the per-hour tables (temperature, wet-bulb, sky factor) that cells interpolate in. */
  bandStepM: 10,

  // -------------------------------------------------------------------- correction by measured snow depths (Task 4)

  /**
   * How far back (h) the engine may go to apply a daily reading that arrives late: a correction uses only readings of
   * the hour ending at its own time, so a reading is applied by re-running from a saved state at the reading's time,
   * and only while it is at most this old. DWD publishes the daily reading of 06 UTC on day D about a day later, and the
   * app may be opened only that evening or the next morning: 36 to 50 h after the reading's time, and later after a
   * weekend away; 30 h would drop the most valuable readings. The engine keeps saved states reaching this far back.
   * Task 5, fix round 1 (was 30 h: Plan, Task 4, the readings' greatest age).
   */
  correctMaxAgeDailyH: 78,
  /** The same for an hourly reading. Plan, Task 4. */
  correctMaxAgeHourlyH: 3,
  /**
   * Model SWE (mm) at a station from which the correction by a factor on the SWE (measured / model depth) starts to take
   * over from the correction in millimetres (thin snow added or removed). Plan, Task 4 (there a hard switch; a linear
   * hand-over from fix round 3).
   */
  correctFactorMinSwe: 20,
  /** Model SWE (mm) from which the correction is by the factor alone. Task 4, fix round 3. */
  correctFactorFullSwe: 40,
  /** Largest correction factor. Plan, Task 4. */
  correctFactorMax: 4,
  /** Density (kg/m³) of the snow the correction adds, but for its measured new snow (calibrate.ts newSnowRhoFrom). Plan, Task 4. */
  correctAddRho: 250,
  /**
   * Clear-sky direct light over a day on bare ground, over flat open ground's at its height, from which the ground takes
   * none of the snow a correction adds beyond the station's measured new snow; from a ratio of 1 down it takes all of
   * it, smoothly between (calibrate.ts exposureShare). Stage 3B, Task 1, fix round 1.
   */
  correctSunnyLimit: 1.12,
  /** A daily station's previous reading counts for its rise in depth (its measured new snow) up to this age (h). Stage 3B, Task 1, fix round 1. */
  correctRiseGapDailyH: 30,
  /** An hourly station's rise is from its lowest reading up to this long (h) before the one applied. Stage 3B, Task 1, fix round 2. */
  correctRiseGapHourlyH: 3,
  /**
   * Height (m) over which the correction fades to none beyond the lowest and the highest station that gives one (the
   * plan held it there; held, daily corrections multiply at heights no station anchors). Task 4.
   */
  correctFadeM: 500,
  /**
   * An hourly reading moves the snow only when it differs from its station point's depth by more than
   * max(deadbandMinCm, deadbandShare × the reading): hourly depths are noisy (Zugspitzplatt read 38 → 33 → 39 cm over
   * eight dry hours), and correcting each hour by that noise makes the snow above 1800 m jitter. The band is wider than
   * the noise of the recorded hourly series. Task 5.
   */
  deadbandMinCm: 2,
  /** See deadbandMinCm. Task 5. */
  deadbandShare: 0.05,
  /** How many days of readings the store keeps (observations.ts mergeReadings), counted back from its newest. Task 4. */
  readingsKeepDays: 400,
});
