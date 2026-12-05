# Garmisch 3D Map — Stage 3A: Snow Model Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A deterministic snowpack model that turns the season's hourly weather into snow depth for every 40 m cell of the map, on and off the pistes, checked against what the weather stations measured this season.

**Architecture:** Pure TypeScript modules under `src/snow/`, with no three.js, no DOM and no direct network: every input arrives through an argument. A static snow grid (height, slope, forest, piste share, horizon angles) is derived from the Stage 2 map data. Hourly forcing is built from two stations (valley and summit), which gives every cell its own temperature, humidity and cloud. A point model (build-up, settling, albedo ageing, melt from temperature and sunlight) runs over the grid in typed arrays, twice where a cell holds piste. Measured depths correct the state by altitude. Stage 3B (a later plan) draws the result and wires it to the phone's network and storage.

**Tech Stack:** TypeScript, Vitest 5, Node 22, tsx. No new npm packages.

**Spec:** `docs/superpowers/specs/2026-12-05-stages-2-to-4-addendum.md` (section "Stage 3: snow" and "Stage 3 decisions after the source research"), on top of `docs/superpowers/specs/2026-12-04-garmisch-3d-map-design.md`. Data contract of the map: `src/data/formats.ts` (read-only). Source facts: `.superpowers/research/live-and-snow-sources.md` (git-ignored working notes; the facts this plan needs are copied below).

**Execution:** Subagent-driven, implementer and reviewer on Opus 5.5 at high effort, in the worktree `/home/user/garmisch-snow` on branch `stage3-snow` (branched from `stage2-app` after its Task 1). Tasks run in order 1 → 5.

## Global Constraints

- **Files.** This track writes only `src/snow/**`, `tests/unit/snow/**`, `tests/fixtures/snow/**` and `tools/snow/**`. It never writes `package.json`, `src/data/formats.ts`, `src/app.ts`, or anything another track owns, and it adds no npm packages. Tools run with `npx tsx tools/snow/<name>.ts`.
- **Pure and deterministic.** No `Date.now()`, `Math.random()`, `fetch`, DOM or three.js inside `src/snow/`. Time and data are arguments. The same inputs give bit-identical outputs.
- **Units.** Time is UTC, in whole hours; an hour is named by its start. Temperature °C, precipitation and snow water equivalent (SWE) in mm, depth in metres inside the model and millimetres in outputs, density kg/m³, radiation W/m², angles in radians unless a name ends in `Deg`, heights in metres above sea level.
- **World frame** as `src/data/formats.ts`: x east, z south, UTM 32N; north is −z. Azimuth is clockwise from north, as `src/sky/sun.ts`.
- **Stations.** Valley: Garmisch-Partenkirchen, DWD `01550`, 719 m, lat 47.483, lon 11.0621. Summit: Zugspitze, DWD `05792`, 2956 m, lat 47.4210, lon 10.9848. The valley has no radiation or sunshine measurement; the summit has no precipitation measurement. Calibration stations: `01550` (719 m, daily), Grainau-Eibsee `01734` (1008 m, daily), Osterfelder `Z917_` (1800 m, hourly, last 25 h only), Zugspitzplatt `Z914_` (2420 m, hourly, last 25 h only). Regional checks only: Krün `02759` (873 m), Mittenwald-Buckelwiesen `03307` (983 m), Oberammergau `03677` (832 m).
- **Season** starts 1 October, 00:00 UTC, with no snow anywhere except the glacier rule in Task 3.
- **Credit.** Weather and snow measurements: "Deutscher Wetterdienst (DWD), CC BY 4.0", fetched through Bright Sky (`api.brightsky.dev`) and `opendata.dwd.de`. Recorded fixtures carry this line in `tests/fixtures/snow/README.md`.
- **Network manners** (tools only): `User-Agent: garmisch-map-bake/1.0`, at most one request a second per host, retries with back-off, never any personal data in a request.
- **Nothing private** in the repository; no model names in code, comments or commits.
- Tests: `npx vitest run tests/unit/snow`. Output must be clean. Commit after every task.

## Review Focus

1. **A missing weather hour or field** (null temperature, a gap of several hours, a station that stops reporting). The model must carry on with a filled value and report how much was filled. → Task 1 `gaps are filled and counted`.
2. **Sun below the local horizon or below the true horizon.** No direct light, no negative radiation, no NaN at night. → Task 2 `no sun below the horizon`.
3. **Thin snow.** Depth must reach exactly zero, never go negative, and density must stay finite when the last snow melts. → Task 3 `melts to exactly zero`.
4. **A station that reads zero while the model has snow, or the reverse.** The correction must not divide by zero or create snow from nothing far from the station's altitude. → Task 4 `zero and missing readings`.
5. **Long gaps in use** (the app was closed for two weeks, or the forecast is all that is available). The engine must advance over the gap from stored hours and say how old its last measurement is. → Task 5 `resumes after a gap`.

---

## File Structure

```
src/snow/params.ts        every tunable number, in one frozen object
src/snow/weather.ts       Bright Sky rows -> hourly forcing; humidity and wet-bulb helpers
src/snow/grid.ts          the static snow grid: build from map data, pack/unpack, horizons, sky view
src/snow/solar.ts         clear-sky light, cloud factor, light on a slope
src/snow/point.ts         one cell, one hour: the snowpack step
src/snow/model.ts         the grid runner (typed arrays), piste layer, snowmaking, shedding
src/snow/observations.ts  DWD daily zip and POI csv parsers; the reading store
src/snow/calibrate.ts     correction by altitude from readings
src/snow/engine.ts        orchestration: advance, correct, forecast, outputs, save/restore
tools/snow/record.ts      records real weather and readings into tests/fixtures/snow/
tools/snow/validate.ts    prints the season comparison table (model vs stations)
tests/fixtures/snow/      recorded, trimmed real data (JSON) + README.md with the credit
tests/unit/snow/*.test.ts
```

---

### Task 1: Weather forcing

**Files:**
- Create: `src/snow/params.ts`, `src/snow/weather.ts`, `tools/snow/record.ts`, `tests/fixtures/snow/README.md`, `tests/fixtures/snow/weather-01550.json`, `tests/fixtures/snow/weather-05792.json`
- Test: `tests/unit/snow/weather.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:

```ts
// params.ts
export const VALLEY = { dwd: '01550', elev: 719, lat: 47.483, lon: 11.0621 } as const;
export const SUMMIT = { dwd: '05792', elev: 2956, lat: 47.4210, lon: 10.9848 } as const;
export const SEASON_START = '2026-10-01T00:00:00Z';   // helper seasonStart(date): 1 October on or before `date`
export const P = Object.freeze({ /* every number named in Tasks 1–4, with a one-line comment and its source */ });
// weather.ts
export interface BrightSkyRow { timestamp: string; temperature: number | null; dew_point: number | null; relative_humidity: number | null;
  precipitation: number | null; cloud_cover: number | null; solar: number | null; sunshine: number | null; wind_speed: number | null }
export interface Forcing {            // structure of arrays, one entry per hour from t0
  t0: number; n: number;              // t0 = epoch ms of the first hour
  tV: Float32Array; tS: Float32Array; // air temperature valley / summit
  rhV: Float32Array; rhS: Float32Array;   // relative humidity 0..1
  precipV: Float32Array;              // mm in the hour, valley
  cloudV: Float32Array; cloudS: Float32Array;   // 0..1
  solarS: Float32Array;               // W/m² mean over the hour on a horizontal surface at the summit; NaN where not measured
  windS: Float32Array;                // m/s
  filled: Uint8Array;                 // bit 0 temperature, 1 humidity, 2 precipitation, 3 cloud: set where a value was filled
  observedUntil: number }             // epoch ms: hours before this are observations, from here on forecast
export function trimRows(json: unknown): BrightSkyRow[];      // validates a Bright Sky /weather response; throws on a wrong shape
export function buildForcing(valley: BrightSkyRow[], summit: BrightSkyRow[], observedUntil: Date): Forcing;
export function brightSkyUrl(dwd: string, from: Date, to: Date): string;
  // https://api.brightsky.dev/weather?dwd_station_id={dwd}&date={ISO Z}&last_date={ISO Z}
export function rhFromDewPoint(tC: number, tdC: number): number;      // Magnus, over water, 0..1
export function wetBulb(tC: number, rh: number): number;              // Stull 2011
export function lapse(valley: number, summit: number, elev: number): number;
  // linear in height between 719 m and 2956 m; outside, extended by at most 300 m beyond either station and then held
```

Rules:
- Bright Sky units are the default `dwd` set: °C, mm, percent, `solar` kWh/m² per hour (× 1000 = W/m²), wind km/h (÷ 3.6).
- Rows are joined on the hour. Hours missing in one station are created. Humidity is taken from `relative_humidity`, else from the dew point; forecast rows have no `relative_humidity`.
- Filling: a missing value is interpolated linearly over gaps of up to 6 hours, otherwise held from the last value (temperature: from the other station with the season's mean difference so far); missing precipitation is 0. Every filled value sets its bit in `filled`. Summit `precipitation` and valley `solar` are never read.
- `record.ts` fetches both stations from the season start to ten days ahead and writes the trimmed rows (only the `BrightSkyRow` fields), `observedUntil`, the fetch time, and the request URLs.

- [ ] **Step 1: Run `npx tsx tools/snow/record.ts`** after writing just enough of it to fetch and trim; commit the two JSON files and the README (credit line, date recorded, how to re-record).
- [ ] **Step 2: Write the failing tests.**

```ts
test('humidity helpers', () => { /* rhFromDewPoint(10, 10) = 1 ± 1e-6; (20, 10) = 0.525 ± 0.01; wetBulb(20, 0.5) = 13.7 ± 0.3; wetBulb(-5, 1) = -5 ± 0.4; wetBulb(2, 0.4) < 0 */ });
test('lapse handles inversions and limits', () => { /* lapse(-8, -2, 719) = -8; (…, 2956) = -2; (…, 1837.5) = -5; held beyond 3256 m and below 419 m */ });
test('recorded season builds', () => { /* fixtures: n ≥ 1500; t0 = 2026-10-01T00Z; no NaN in tV, tS, rhV, rhS, precipV, cloudV, cloudS;
  Σ precipV over the observed part = 199.5 ± 15 mm; max solarS between 300 and 1100; solarS is 0 ± 5 at local midnight */ });
test('gaps are filled and counted', () => { /* remove 4 consecutive valley rows and null 30 consecutive summit temperatures:
  no NaN; the 4 hours are interpolated; the 30 use the valley plus mean difference; `filled` marks exactly those hours */ });
test('forecast rows without humidity', () => { /* rows after observedUntil: rh comes from the dew point, 0 < rh ≤ 1 */ });
test('trimRows rejects a wrong shape', () => { /* {} and {weather: 5} throw; unknown fields are dropped */ });
```
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(snow): hourly weather forcing from valley and summit stations`.

### Task 2: Snow grid and sunlight on a slope

**Files:**
- Create: `src/snow/grid.ts`, `src/snow/solar.ts`
- Test: `tests/unit/snow/grid.test.ts`, `tests/unit/snow/solar.test.ts`

**Interfaces:**
- Consumes: `MapMeta`, `MapFeatures`, `PaintEntry`, mask and logic layouts from `src/data/formats.ts`; `loadCore`, `loadFeatures`, `loadLandcover`, `fetchMaskTile` from `src/data/load.ts`; the fixture map (`tests/fixtures/makeFixtures.ts`, `FIXTURE`); `sunPosition`, `direction` from `src/sky/sun.ts`.
- Produces:

```ts
// grid.ts
export const SNOW_CELL = 4;            // logic cells per snow cell side: 40 m on the real map
export const SECTORS = 16;             // horizon directions, k·22.5° clockwise from north
export interface SnowGrid { w: number; h: number; cell: number;   // cell size in metres
  originE: number; originN: number;    // as MapMeta: world (0, 0)
  elev: Float32Array;                  // mean height, m
  nx: Float32Array; ny: Float32Array; nz: Float32Array;   // unit surface normal of the 40 m surface (world axes)
  slope: Float32Array;                 // radians
  forest: Float32Array;                // 0..1
  piste: Float32Array;                 // share of the cell painted as piste (PaintKind 'piste'), 0..1
  snowmaking: Float32Array;            // share of the cell that is piste with snowmaking
  skyView: Float32Array;               // 0..1
  horizon: Float32Array }              // w·h·SECTORS, elevation angle of the horizon, radians ≥ 0
export interface SnowGridInputs { meta: MapMeta; logic: Uint16Array; landcover: Uint8Array;
  pisteShare: Float32Array; snowmakingShare: Float32Array }    // the last two already on the snow grid
export function buildSnowGrid(inp: SnowGridInputs): SnowGrid;   // 3 × 3 plane fit for the normal; horizons searched to 12 km
export function pisteShares(meta: MapMeta, features: MapFeatures, level2Mask: (tx: number, tz: number) => Uint8Array | null):
  { pisteShare: Float32Array; snowmakingShare: Float32Array };  // counts 5 m mask pixels whose paint entry is a piste (with snowmaking)
export function packSnowGrid(g: SnowGrid): Uint8Array;          // 'GSNW', version 1; u16 dm, i8 normals, u8 shares, u8 horizon in 0.5° steps
export function unpackSnowGrid(bytes: Uint8Array): SnowGrid;    // strict: magic, version, exact length; throws DataError
export function cellAt(g: SnowGrid, x: number, z: number): number;   // index, or −1 outside
export function flatPoint(elev: number): SnowGrid;              // a 1 × 1 grid: flat, open, no horizon — a weather station's site
// solar.ts
export interface Sun { azimuth: number; elevation: number; x: number; y: number; z: number }   // unit vector towards the sun
export function sunAt(hourStartMs: number): Sun;                // at the middle of the hour, for the map centre
export function clearSky(elevationRad: number, heightM: number): { direct: number; diffuse: number };
  // on a horizontal surface, W/m². Direct normal = 1361·((1 − 0.14·h)·0.7^(m^0.678) + 0.14·h), h in km, m = 1/sin(elevation), elevation floored at 1°; diffuse = 12% of direct horizontal
export function cloudFactor(cloud: number): number;             // Kasten–Czeplak: 1 − 0.75·cloud^3.4
export function lightOnCell(g: SnowGrid, i: number, sun: Sun, k: number): number;
  // W/m² reaching cell i in the open: k = all-sky share of clear-sky light (0..1.1). Direct part only if the sun stands above
  // the cell's horizon in its direction (linear between sectors) and faces the slope; diffuse part × skyView.
export function skyFactor(solarS: number, cloudS: number, cloudV: number, sun: Sun, elev: number): number;
  // k for a cell: at the summit from the measured solarS / clear-sky (when the sun is ≥ 5° up and solarS is a number), else from cloud;
  // in the valley from cloud; between, linear in height
```

Rules:
- Direct share of the light: `1 − d`, with diffuse share `d = clamp(1.4 − 1.6·k, 0.15, 1)`.
- Direct light on the slope = horizontal direct × max(0, n·s) / max(sin(elevation), 0.1).
- Horizon of a cell in a direction: the largest elevation angle to any snow-grid cell along the ray, stepped one cell at a time, from 2 cells out to 12 km, from cell height + 2 m; 0 outside the map.
- Sky view = mean over sectors of cos²(horizon), further reduced by the slope: × (1 + cos(slope)) / 2.
- The packed grid is what Stage 3B ships as `public/data/snow/grid.zl`; this task only defines and tests the packing.

- [ ] **Step 1: Write the failing tests** (fixture map; the fixture has a ridge, a lake, forest and pistes):

```ts
test('grid sizes and heights', () => { /* fixture 512 × 512 logic cells -> 128 × 128; elev equals the mean of its 16 logic cells ± 0.06 m; lake cells: slope < 0.5° */ });
test('normals point up and downhill', () => { /* every ny > 0, |n| = 1 ± 1e-5; on a synthetic plane rising 30° to the north, n = (0, cos30°, sin30°) (north is −z) */ });
test('horizons on a synthetic wall', () => { /* flat ground with a 500 m wall 1000 m to the south: horizon south = atan(498/1000) ± 1.5°, north = 0; skyView drops accordingly */ });
test('piste shares come from the masks', () => { /* fixture: cells under the Red Area piste have piste ≥ 0.9; off-piste cells 0; snowmaking only where the fixture piste has it */ });
test('pack and unpack', () => { /* round trip within quantisation: elev ± 0.05 m, normals ± 0.01, horizon ± 0.25°; a truncated or wrong-magic buffer throws DataError */ });
test('clear sky', () => { /* elevation 30°, 700 m: direct horizontal 380–480; 60°, 2900 m: 820–980; diffuse = 12% of direct */ });
test('no sun below the horizon', () => { /* sun elevation −5°, 0°, and 10° behind a 20° horizon: direct part 0, result ≥ 0 and finite; at night exactly 0 */ });
test('slopes facing the sun get more', () => { /* noon, 21 Dec 2026, 30° slopes: south-facing > flat > north-facing; north-facing 30° gets diffuse only (sun at 19°) */ });
test('measured light wins at the summit', () => { /* solarS = half of clear sky -> k(2956 m) = 0.5 ± 0.03 whatever cloudS says; k(719 m) = cloudFactor(cloudV) */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(snow): snow grid with horizons and light on a slope`.

### Task 3: The snowpack model

**Files:**
- Create: `src/snow/point.ts`, `src/snow/model.ts`
- Test: `tests/unit/snow/point.test.ts`, `tests/unit/snow/model.test.ts`

**Interfaces:**
- Consumes: `Forcing`, `lapse`, `wetBulb`, `P`; `SnowGrid`, `sunAt`, `lightOnCell`, `skyFactor`.
- Produces:

```ts
// point.ts
export interface Cell { swe: number; rho: number; albedo: number }       // mm, kg/m³, 0..1; rho and albedo are P defaults when swe = 0
export interface HourAt { t: number; rh: number; precip: number; light: number }   // at the cell: °C, 0..1, mm, W/m² in the open
export interface Site { forest: number; slope: number; groomed: boolean }
export function stepCell(c: Cell, w: HourAt, s: Site, out: Cell): { snowfall: number; melt: number };   // writes `out`; returns mm
export const depthM = (c: Cell): number => c.swe / c.rho;     // 0 when swe = 0
// model.ts
export interface SnowState { hour: number;                    // epoch ms of the next hour to compute
  swe: Float32Array; rho: Float32Array; albedo: Float32Array;        // off piste
  sweP: Float32Array; rhoP: Float32Array; albedoP: Float32Array;     // on piste; unused where grid.piste = 0
  fresh: Float32Array }                                       // mm of snowfall (SWE) in the last 48 h, decaying
export function newState(g: SnowGrid, seasonStartMs: number): SnowState;
export function advance(g: SnowGrid, f: Forcing, s: SnowState, untilMs: number): { hours: number; filledHours: number };   // in place
export function cloneState(s: SnowState): SnowState;
```

Rules (every number lives in `P`; the implementer may tune the six marked † within the stated range to meet Task 4's bar, and records the final values in the report):
- **At the cell:** temperature and humidity by `lapse`; precipitation = valley × (1 + PG·(elev − 719)/1000), PG† = 0.45 (range 0.2–0.9), capped at × 2.5.
- **Rain or snow:** snow share is 1 at wet-bulb ≤ 0.0 °C and 0 at ≥ 1.5 °C†, linear between.
- **Forest:** snowfall reaching the ground × (1 − 0.3·forest); light × (1 − 0.75·forest).
- **New snow density:** clamp(67.9 + 51.3·exp(t / 2.6), 50, 200). Added snow mixes by mass.
- **Settling:** density moves towards 350 (450 in an hour with melt) with a time constant of 100 h.
- **Albedo:** fresh 0.85. Ageing per hour: − 0.008/24 when t < 0; otherwise towards 0.50 with rate 0.24/24. Snowfall of S mm moves it towards 0.85 by min(1, S/10). Under 0.10 m depth the effective albedo blends linearly towards 0.20 (the ground).
- **Melt** (mm in the hour) when t > 0 °C: TF·t + SRF·(1 − albedo)·light, TF† = 0.04 (range 0.02–0.08), SRF† = 0.0094 (range 0.004–0.015); none at t ≤ 0. Melt cannot exceed the SWE; when SWE reaches 0 the cell resets to defaults.
- **Steep ground:** off piste, depth is capped: no cap up to 40°; from 3.0 m at 40° linearly to 0.15 m at 60°; 0.10 m above. The excess is removed.
- **Piste layer** (cells with `piste` > 0): the same step with `groomed: true`: no forest effect, no slope cap, density towards 500 with a time constant of 24 h, melt × 0.9†.
- **Snowmaking** on the piste layer where `snowmaking` > 0: between 1 November and 28 February, when the wet-bulb is ≤ −2.5 °C and piste SWE < 250 mm, add 3 mm per hour at −2.5 °C rising linearly to 6 mm† at ≤ −7 °C, at density 450.
- **Glacier and old firn:** not modelled; cells start the season empty.
- `fresh` gains each hour's snowfall and decays with a 48 h time constant.
- `advance` reads forcing hours by time; an hour missing from the forcing stops it (it returns the hours done). It skips the sun and melt work for a cell with no snow and no snowfall in the hour.

- [ ] **Step 1: Write the failing tests.**

```ts
// point.test.ts
test('cold snowfall builds up', () => { /* 10 h of 2 mm at −5 °C, rh 0.9: swe = 20 ± 0.01; depth 0.15–0.30 m; albedo 0.85 ± 0.01 */ });
test('rain does not build up', () => { /* 2 mm at +5 °C: swe unchanged */ });
test('warm sun melts faster than warm shade', () => { /* same snow, t = +4: light 500 melts ≥ 2× the mm of light 0 */ });
test('old snow is darker and melts faster', () => { /* 10 days at +1 °C without snowfall: albedo ≤ 0.60; fresh snow of 10 mm restores ≥ 0.84 */ });
test('melts to exactly zero', () => { /* 3 mm SWE, t = +10, light 600: swe = 0 exactly, rho and albedo finite defaults, depthM = 0; a further hour stays at 0; nothing negative, no NaN */ });
test('settling', () => { /* 0.5 m of new snow at −10 °C: after 200 h without melt, density between 280 and 350, swe unchanged */ });
test('forest keeps the sun off', () => { /* forest 1 vs 0 at t = +2, light 600: forest melt < 50% */ });
// model.test.ts — synthetic grids and synthetic forcing unless stated
test('snow line follows the temperature', () => { /* 0 °C level at 1500 m, 20 mm precipitation: cells above 1700 m gain ≥ 18 mm × their gradient factor, cells below 1300 m gain 0 */ });
test('south slopes melt first', () => { /* equal snow, sunny week at +3 °C in March: south-facing 30° cells hold less SWE than north-facing ones, and a cell behind a 40° horizon to the south holds the most */ });
test('steep rock sheds', () => { /* 2 m of snowfall on a 65° cell: depth ≤ 0.10 m; on 30°: no loss */ });
test('pistes keep more snow', () => { /* cold dry November nights then a warm week: on a snowmaking cell sweP > swe, and sweP ≤ 250 + one hour of production while it was cold */ });
test('no snowmaking in October or when it is warm', () => {});
test('deterministic and resumable', () => { /* advance to T in one call == advance to T/2 then to T (bit-identical arrays) */ });
test('stops at the end of the forcing', () => { /* untilMs beyond the last hour: returns the hours actually done; state.hour = first missing hour */ });
test('recorded season runs clean', () => { /* fixture forcing on the fixture map's snow grid: no NaN, no negative, max depth < 6 m; the fixture's lowest cells and highest cells differ in SWE */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Measure** one season (1 October to the end of the fixture) on a synthetic 512 × 640 grid in Node; put the seconds in the report. Target: under 10 s on this machine with one core.
- [ ] **Step 6: Commit** `feat(snow): snowpack model on the grid with pistes and snowmaking`.

### Task 4: Measurements, correction and the season check

**Files:**
- Create: `src/snow/observations.ts`, `src/snow/calibrate.ts`, `tools/snow/validate.ts`; extend `tools/snow/record.ts`; `tests/fixtures/snow/daily-{01550,01734,02759,03307,03677}.json`, `tests/fixtures/snow/poi-{Z914_,Z917_,10963}.json`, plus one raw sample each for the parsers: `tests/fixtures/snow/raw/tageswerte_RR_01550_akt.zip`, `tests/fixtures/snow/raw/Z914_-BEOB.csv`
- Test: `tests/unit/snow/observations.test.ts`, `tests/unit/snow/calibrate.test.ts`, `tests/unit/snow/season.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:

```ts
// observations.ts
export interface Reading { station: string; elev: number; at: number; depthCm: number }     // at = epoch ms
export const STATIONS: Record<string, { name: string; elev: number; kind: 'daily' | 'poi'; use: 'correct' | 'check' }>;
export function dailyUrl(dwd: string): string;   // https://opendata.dwd.de/climate_environment/CDC/observations_germany/climate/daily/more_precip/recent/tageswerte_RR_{id}_akt.zip
export function poiUrl(id: string): string;      // https://opendata.dwd.de/weather/weather_reports/poi/{id}-BEOB.csv
export function parseDailyZip(bytes: Uint8Array, station: string): Promise<Reading[]>;   // finds produkt_*.txt in the zip, inflates it, reads SH_TAG; −999 skipped; time = that day 06:00 UTC
export function parsePoiCsv(text: string, station: string): Reading[];   // ';' separated, decimal comma, '---' missing; column found by its header name total_snow_depth
export function mergeReadings(store: Reading[], add: Reading[]): Reading[];   // one per station and time, sorted; newest 400 days kept
// calibrate.ts
export interface Correction { at: number; points: { elev: number; factor: number; addMm: number; station: string }[] }
export function correctionFor(readings: Reading[], modelAtStation: (station: string, at: number) => Cell | null, at: number): Correction | null;
export function applyCorrection(g: SnowGrid, s: SnowState, c: Correction): void;
```

Rules:
- The engine (Task 5) runs one flat, open point per station (`flatPoint(elev)`) beside the grid, with the same forcing; `modelAtStation` reads it.
- A reading is used for correction at time `at` if it is the station's newest and at most 30 h old (daily) or 3 h old (hourly).
- Per station: if the model has ≥ 20 mm SWE there, `factor` = measured depth / model depth, clamped to [0, 4], `addMm` = 0. If the model has less and the reading is ≥ 5 cm: `factor` = 1, `addMm` = reading × 250 kg/m³ − model SWE. If both are below: no point.
- Between stations the factor and the addition are linear in height; below the lowest and above the highest station with a point they are held. With one point, it applies everywhere. With none, `correctionFor` returns null.
- Applying: SWE × factor (both layers; density and albedo kept), then + addMm × (1 − 0.3·forest) off piste and + addMm on piste, then the steep-ground cap. The station points receive the same correction, so the next hour starts from the measured depth.
- `validate.ts` prints, per station, the daily measured depth beside the free-running model and the corrected model, with RMSE and bias, from the recorded fixtures.

- [ ] **Step 1: Extend and run `record.ts`**; commit the fixtures (trimmed JSON readings since the season start; the two raw samples as fetched).
- [ ] **Step 2: Write the failing tests.**

```ts
test('daily zip', async () => { /* raw sample: ≥ 60 readings for 01550 this season; 2026-11-27 = 20 cm, 2026-12-03 = 5 cm; times are 06:00 UTC; a corrupt zip throws DataError */ });
test('poi csv', () => { /* raw sample: 25 readings ± 2; the newest total_snow_depth equals the value recorded in poi-Z914_.json; '---' rows skipped; a file without the column gives [] */ });
test('merge keeps one per station and hour', () => {});
test('factor and addition by altitude', () => { /* model 100 mm at 719 m and 1008 m (depth 0.40 m each); readings 20 cm and 60 cm:
  factors 0.5 and 1.5; at 863.5 m = 1.0; held at 500 m and 2500 m */ });
test('zero and missing readings', () => { /* reading 0 with model 80 mm -> factor 0 at that height, SWE there becomes 0, no NaN;
  model 0 with reading 30 cm -> addMm 75; both 0 -> no point; a 5-day-old reading is ignored; no readings -> null */ });
test('correction is applied once and station points follow', () => { /* after applyCorrection the station point's depth equals the reading ± 1 cm */ });
// season.test.ts — the recorded season, free-running (no correction), flat open points at the station heights
test('Garmisch 719 m', () => { /* daily 06 UTC depth vs readings: RMSE ≤ 6 cm; snow / no snow agrees on ≥ 85% of days */ });
test('Grainau-Eibsee 1008 m', () => { /* RMSE ≤ 10 cm */ });
test('regional checks', () => { /* Krün, Mittenwald-Buckelwiesen, Oberammergau: RMSE ≤ 12 cm each */ });
test('high stations at the recording time', () => { /* model depth at 1800 m and 2420 m within a factor 0.5–2 of the recorded readings */ });
test('corrected run matches the correcting stations', () => { /* with daily correction: RMSE at 719 m and 1008 m ≤ 3 cm on the following mornings */ });
```
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement**, tuning only the † parameters within their ranges. If a bar cannot be met inside the ranges, stop tuning, keep the best values, and report the achieved numbers as a concern; do not loosen a test.
- [ ] **Step 5: Run** the tests and `npx tsx tools/snow/validate.ts`; put the table in the report.
- [ ] **Step 6: Commit** `feat(snow): station readings, correction by altitude and the season check`.

### Task 5: The engine

**Files:**
- Create: `src/snow/engine.ts`
- Test: `tests/unit/snow/engine.test.ts`

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces:

```ts
export interface SnowFields { at: number; w: number; h: number;
  depthMm: Uint16Array; pisteDepthMm: Uint16Array;   // 65535 = 65.5 m cap; pisteDepthMm = depthMm where the cell has no piste
  freshMm: Uint16Array }                             // new-snow depth of the last 48 h (fresh SWE / 100 kg/m³ × 1000)
export interface SnowStatus { computedUntil: number; observedUntil: number; lastReadingAt: number | null;
  correctedAt: number | null; filledHours: number; stations: { station: string; elev: number; measuredCm: number | null; modelCm: number }[] }
export interface Saved { version: 1; grid: { w: number; h: number }; bytes: Uint8Array }    // state + station points + status, one buffer
export class SnowEngine {
  constructor(grid: SnowGrid, seasonStartMs: number);
  update(forcing: Forcing, readings: Reading[], nowMs: number): SnowStatus;   // advance to the last observed hour ≤ now, correcting at each usable reading time
  fieldsNow(): SnowFields;
  forecast(forcing: Forcing, timesMs: number[]): SnowFields[];               // from a copy of the state; times ascending; never changes the engine
  depthAt(x: number, z: number, onPiste: boolean): number;                   // metres, nearest cell; 0 outside
  save(): Saved; static restore(grid: SnowGrid, saved: Saved): SnowEngine;   // restore throws DataError on a wrong version, size or length
}
```

Rules:
- `update` is incremental: it continues from the stored hour. If the forcing starts later than the stored hour (the app was closed for longer than the fetched range), it throws `DataError('forcing does not reach back to …')` so the caller fetches from the stored hour.
- Corrections are applied at reading times in order, at most once per reading.
- A new season (the stored state is from before the current season start) resets the state.
- `forecast` runs over hours after `observedUntil` too, with no correction.

- [ ] **Step 1: Write the failing tests.**

```ts
test('update over the recorded season', () => { /* fixture grid + fixtures: status.computedUntil = observedUntil; stations list has 4 entries with measured and model depths; corrected at the newest daily reading */ });
test('incremental equals one go', () => { /* update with forcing cut at day 30, then the full forcing == a fresh engine with the full forcing (bit-identical fields) */ });
test('resumes after a gap', () => { /* save at day 30; restore; update with forcing that starts at day 20: continues from the saved hour; with forcing starting at day 40: DataError naming the hour needed */ });
test('forecast does not touch the state', () => { /* fieldsNow before and after forecast() identical; forecast times beyond the forcing are dropped */ });
test('warm forecast melts, cold snowy forecast builds', () => { /* synthetic 5-day forecasts appended: depth at a 900 m cell falls / rises */ });
test('save and restore', () => { /* round trip bit-identical; a truncated buffer, a wrong version and a different grid size each throw DataError */ });
test('new season resets', () => {});
test('fields encode depth', () => { /* depthMm = round(1000·swe/rho) capped; pisteDepthMm ≥ depthMm on snowmaking cells after a cold spell; freshMm 0 after 10 dry days */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run tests/unit/snow`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(snow): snow engine with correction, forecast and saved state`.

---

## What Stage 3B does with this (separate plan, after Stage 2B's terrain and paint tasks)

- Bakes the real snow grid to `public/data/snow/grid.zl` and a start state computed at build time, so a first start without network shows the snow as of the build.
- Runs the engine in a worker; stores state and readings on the phone; fetches Bright Sky directly and the DWD files natively (they send no cross-origin headers).
- Draws depth honestly on the terrain (bare ground, patchy edges, deep white), on roofs and trees after fresh snow, with the piste layer under the piste paint; extends the time slider over the forecast days; shows a snow card (depth here, measured at the stations, age of the data) and the credit line.
