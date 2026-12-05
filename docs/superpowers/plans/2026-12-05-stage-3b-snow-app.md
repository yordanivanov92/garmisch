# Stage 3B: Snow in the App — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The snow model of Stage 3A runs on the phone and the map shows its result: honest snow cover on terrain, roofs and trees, a time control that runs over the forecast days, and a snow card that says what is measured and what is modelled.

**Architecture:** The engine (`src/snow`, Stage 3A) runs in one worker behind a pure, testable `SnowService` that owns fetching, the season's weather rows, the saved state and the forecast run. The worker hands the main thread small display frames (one RGBA8 picture of the 512 × 640 snow grid per time); the terrain, forest and building materials sample two frames and mix them. A start state baked at build time ships in the app, so the first start needs no network.

**Tech Stack:** TypeScript, three.js 0.187, Vite 8 (module worker), Vitest 5, Playwright 1.63 (`--trace off`), IndexedDB, `CapacitorHttp` from `@capacitor/core` 9.1 for hosts without cross-origin headers.

**Spec:** `docs/superpowers/specs/2026-12-05-stages-2-to-4-addendum.md` (section "Stage 3: snow" and "Stage 3 decisions"), extending `docs/superpowers/specs/2026-12-04-garmisch-3d-map-design.md`. Inputs from the 3A final review: `.superpowers/sdd/2026-12-05-stage-3a-snow-core/final-review.md` section "For Plan 3B".

**Branch:** `stage3b-snow-app`, cut from the main branch after `stage3-snow`, `stage2-app` (at least through its Task 7, buildings) and `stage2-data` (at least through its Task 7, paint masks) are merged there.

## Global Constraints

- Nothing janky: no white flash, no popping snow line, no translucent "milk" where snow is thin. Thin snow is patchy, not see-through.
- Frame budgets are unchanged and include everything: low 420,000 triangles / 70 draw calls, medium 1,050,000 / 105, high 2,100,000 / 150. Snow adds 0 draw calls and 0 triangles.
- The main thread never runs the engine. No call into `src/snow/engine.ts` outside the worker and the bake.
- The app renders on change (first plan, final fix wave): a new frame pair, a moved time control or a running play must request a render; an idle snow layer must not.
- Network manners: at least 1 s between two requests to one host, a generic `User-Agent` where the platform lets one be set, no personal data in any request, `Retry-After` honoured, back-off doubling from 1 min to 60 min after failures.
- Hosts: `api.brightsky.dev` (direct `fetch`), `opendata.dwd.de` (native `CapacitorHttp` on the phone; in the browser only through Playwright routes or the Vite dev proxy `/dwd`).
- Requests in the foreground: weather and the two hourly station files every 30 min, the daily station files every 6 h. Nothing in the background.
- No secrets, keys, personal data, or copied resort content in the repository. Frozen weather sources carry the DWD credit and licence (CC BY 4.0) in a README beside them.
- Wording in the app follows the claims the 3A review allows: "Depth at the measuring stations follows their readings", "Between stations it is modelled; expect ±5–10 cm in the valley", "Above 1800 m it rests on two sensors", "Sun and shade are modelled, not measured". No accuracy figure for a slope, aspect or piste.
- Display frame format (exact, shared by bake, worker, shaders and the card): 512 × 640 texels, row 0 is the north edge, column 0 the west edge, RGBA8, value `v` ↔ quantity `q = (v / 255)² · MAX`: R natural water content, MAX 2000 mm; G piste water content, MAX 2000 mm (equal to R where the cell has no piste); B new-snow depth of the last 48 h, MAX 1000 mm; A natural depth, MAX 8000 mm. Encoding rounds up for `q > 0` (a cell with any snow never encodes as 0).
- Frame times: "now" (the clock, to the minute), then every 00, 06, 12, 18 UTC after it up to the end of the forecast rows, at most 7 days: at most 29 frames.
- Commits: conventional prefixes, staged by path, never `public/data` outputs from a bake unless the task says so.

## Review Focus

1. **First start with no network:** the baked start frame shows, the status says how old it is, nothing spins forever. Test in Task 5 (`service starts offline from the baked state`) and Task 9.
2. **The phone's clock is wrong** (set ahead into next October, or a day behind): the season is not reset and no hour is skipped; the status carries `clockDiffers`. Test in Task 5.
3. **Storage fails or is full, or the app is killed mid-write:** the next start restores the previous complete state or falls back to the baked one; never a half state. Tests in Task 4 (`a torn write is not visible`) and Task 5.
4. **A fetch brings a partial answer** (one station missing a field for the window, forecast shorter than 7 days, empty station file): no throw reaches the UI, fewer frames are fine, the old frames stay until new ones are complete. Test in Task 5.
5. **An app update changes the snow grid:** a saved state with another fingerprint is discarded and the new baked state is used; saved rows and readings survive. Test in Task 5.

## File Structure

| File | Responsibility |
|---|---|
| `src/snow/calibrate.ts`, `model.ts`, `engine.ts` (modify) | Task 1: exposure-aware correction, snow guns on cold dry nights, `forecastEach` |
| `src/snow/frames.ts` | Frame format: encode fields, decode a texel, frame times |
| `src/snow/cover.ts` | The cover rule as TypeScript, mirrored by the GLSL in `snowGlsl.ts` |
| `src/snow/rows.ts` | The season's weather rows per station: merge, trim, first forecast time |
| `src/snow/store.ts` | `SnowStore` on IndexedDB and in memory |
| `src/net/http.ts` | Polite HTTP: per-host spacing, back-off, native route for hosts without CORS |
| `src/snow/service.ts` | `SnowService`: start, refresh, forecast frames, status; pure, dependencies injected |
| `src/snow/worker.ts`, `src/snow/client.ts` | Worker entry and its main-thread client |
| `src/snow/snowLayer.ts`, `src/snow/snowGlsl.ts` | Two frame textures, the mix, uniforms and the shared GLSL |
| `src/terrain/terrainMaterial.ts`, `src/forest/forestView.ts`, `src/buildings/*` (modify) | Draw from the frames |
| `src/ui/timeBar.ts`, `src/ui/snowCard.ts`, `src/ui/settings.ts`, `src/ui/hud.ts` | Time over the forecast, the card, status, credit |
| `tools/bake/snow.ts`, `tools/bake/sources/snow/` | Real snow grid, start state, start rows, start frame |

---

### Task 1: Core follow-ups from the 3A review

**Files:**
- Modify: `src/snow/calibrate.ts`, `src/snow/model.ts`, `src/snow/engine.ts`, `src/snow/params.ts`, `tools/snow/validate.ts`
- Test: `tests/unit/snow/calibrate.test.ts`, `model.test.ts`, `engine.test.ts`, `season.test.ts`

**Interfaces:**
- Produces:

```ts
// engine.ts
/** Like forecast(), but hands each time's fields to `each` and reuses one SnowFields object: copy what you keep. */
forecastEach(forcing: Forcing, timesMs: number[], each: (fields: SnowFields, index: number) => void): void;
// params.ts additions
snowmakingMaxSunDeg: -3,      // guns run only while the sun is below this elevation at mid-hour (map centre)
snowmakingMaxPrecipMm: 0.1,   // and only in hours with less valley precipitation than this
```

`forecast()` becomes a wrapper around `forecastEach` that copies; its results stay bit-identical.

- [ ] **Step 1: Write the failing tests.**

```ts
// calibrate.test.ts — synthetic grid: three cells at one height: flat open, 30° south, 30° north; a station at that height
test('a positive correction leaves a bare sunny slope bare', () => {
  // state: all three bare, no snowfall in the last 48 h; reading 10 cm at the station, model 0
  // expect: flat and north gain water content > 0; south stays exactly 0
});
test('a positive correction reaches a bare sunny slope after fresh snowfall', () => {
  // as above but fresh > 0 on the south cell: it gains too
});
test('no daily white flash in a melt-out', () => {
  // 5 clear spring days (April sun, +8 °C by day), a daily 06 UTC reading 8 cm, model point bare each morning:
  // the south cell's water content is 0 at every hour of days 2–5
});
// model.test.ts
test('snow guns stay off by day and while it snows', () => {
  // wet bulb −8 °C all day: machine snow only in hours with sun elevation < −3° and precipitation < 0.1 mm
});
// engine.test.ts
test('forecastEach gives what forecast gives and allocates one fields object', () => {});
test('a piste through forest outlasts the forest floor', () => { /* existing I2 test, plus: expect(outP[i]).toBeLessThan(n) so it cannot pass on a piste that never melted */ });
```
- [ ] **Step 2: Run `npx vitest run tests/unit/snow`.** Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Correction rule for a positive addition while the station point holds less than 40 mm: a cell receives it only if it already has snow, or its new-snow counter is positive, or its clear-sky direct light summed over that day is at most that of flat open ground at its height. Removals and the factor rule are unchanged.
- [ ] **Step 4: Run the validation through the engine.** Change `tools/snow/validate.ts` so its "corrected" rows come from a `SnowEngine` on a row grid of the station heights (deadband, quiet anchors and replay included). Update the figures in `season.test.ts` to what it prints, and record old and new figures in the report.
- [ ] **Step 5: Run `npx vitest run tests/unit/snow && npx tsc --noEmit`.** Expected: PASS.
- [ ] **Step 6: Commit** `fix(snow): correction respects exposure, guns on cold dry nights, streaming forecast`.

### Task 2: Display frames and the cover rule (pure)

**Files:**
- Create: `src/snow/frames.ts`, `src/snow/cover.ts`
- Test: `tests/unit/snow/frames.test.ts`, `tests/unit/snow/cover.test.ts`

**Interfaces:**
- Consumes: `SnowFields`.
- Produces:

```ts
// frames.ts
export const FRAME_MAX = { sweMm: 2000, freshMm: 1000, depthMm: 8000 } as const;
export const FRAME_STEP_H = 6; export const FRAME_DAYS = 7;
export interface SnowFrame { at: number; w: number; h: number; rgba: Uint8Array }   // w·h·4 bytes, row 0 north
export function encodeFrame(f: SnowFields, out?: Uint8Array): SnowFrame;            // copies `at`; reuses `out` when given
export interface FrameSample { sweMm: number; pisteSweMm: number; freshMm: number; depthMm: number }
export function sampleFrame(fr: SnowFrame, ix: number, iz: number): FrameSample;     // nearest cell, clamped to the grid
export function frameTimes(nowMs: number, forecastEndMs: number): number[];          // now to the minute, then 00/06/12/18 UTC, ≤ 29
/** The two frames around t and the mix (0 = a, 1 = b); t outside the range clamps to the first or last frame. */
export function bracket(frames: readonly SnowFrame[], tMs: number): { a: number; b: number; mix: number };
// cover.ts — the drawing rule, mirrored in GLSL (Task 6)
export const COVER = { thresholdMm: 8, lo: 0.35, hi: 1.65, deepMm: 40, freshOnTreesFromMm: 20, freshOnTreesFullMm: 80,
  roofFromMm: 4, roofFullMm: 15 } as const;
/** Share of ground covered, 0..1. noise in 0..1. 0 for sweMm = 0; 1 from deepMm at any noise. */
export function coverShare(sweMm: number, noise: number): number;
export function treeSnow(freshMm: number): number;   // 0..1
export function roofSnow(sweMm: number): number;     // 0..1
```

`coverShare`: `T = thresholdMm · (0.5 + noise)`; result `smoothstep(lo·T, hi·T, sweMm)`, forced to 0 at `sweMm = 0`, and `max`ed with `smoothstep(0.6·deepMm, deepMm, sweMm)`.

- [ ] **Step 1: Write the failing tests.**

```ts
test('encode and decode agree within the step', () => { /* for q in [0, 0.01, 1, 8, 40, 500, 1999] mm: |decoded − q| ≤ step at q, decoded > 0 for q > 0, decoded = 0 for q = 0 */ });
test('values above MAX clamp, never wrap', () => {});
test('row 0 is north, column 0 west', () => { /* fields with one snowy cell at index iz·w + ix → rgba at the same index·4 */ });
test('frame times', () => { /* now 2026-12-05T10:17Z, end 2026-12-07T09:00Z → [10:17, 12:00, 18:00, 00:00, 06:00, 12:00, 18:00, 00:00, 06:00]; end 30 days later → 29 times; end before now → [now] */ });
test('bracket clamps and mixes linearly', () => {});
test('cover: nothing at 0, full from 40 mm, patchy between', () => { /* coverShare(0, n) = 0 and coverShare(40, n) = 1 for n in {0, 0.5, 1}; at 8 mm it spans from < 0.3 (n = 1) to > 0.9 (n = 0); monotonic in sweMm */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(snow): display frames and the cover rule`.

### Task 3: Bake the real snow grid and the start state

**Files:**
- Create: `tools/bake/snow.ts`, `tools/bake/sources/snow/README.md` (credit, licence, "trimmed to the fields used"), `tools/bake/reports/snow.json`
- Modify: `package.json` (`bake:snow-freeze`, `bake:snow`), `src/data/load.ts` (`loadSnowStart`), `tests/fixtures/makeFixtures.ts` (fixture snow start on the fixture map)
- Test: `tests/data/snow.test.ts`, `tests/unit/load.test.ts`

**Interfaces:**
- Consumes: `buildSnowGrid`, `pisteShares`, `packSnowGrid`, `SnowEngine`, `buildForcing`, `trimRows`, `parseDailyZip`, `parsePoiCsv`, `encodeFrame`; the baked map (`map.json`, logic grid, land cover, level-2 paint masks, `features.json`).
- Produces: under `public/data/snow/`:
  - `grid.zl` — `packSnowGrid`, deflated.
  - `start.json` — `{ version: 1, fingerprint, builtAt, computedUntil, provisional: string[], keep: {at,id}[], rows: {valley: n, summit: n} }`.
  - `start/current.zl`, `start/snap-<id>.zl` — the engine's saved parts, each deflated.
  - `start/rows.json.gz` — the trimmed Bright Sky rows of both stations from 1 October to the freeze, and the readings of all stations.
  - `start/frame.bin` — the frame for `computedUntil` (1,310,720 bytes, served as is).

```ts
// load.ts
export interface SnowStart { grid: Uint8Array; meta: SnowStartMeta; frame: SnowFrame }
export function loadSnowStart(base: string): Promise<SnowStart>;                 // main thread: grid bytes, meta, frame
export function loadSnowStartState(base: string, meta: SnowStartMeta): Promise<{ parts: SavedParts; rows: StartRows }>;   // worker
```

`bake:snow-freeze` downloads the season's rows and station files into `tools/bake/sources/snow/` (committed: small, CC BY 4.0). `bake:snow` reads only frozen files, so two runs are byte-identical. Where the map has no forest outlines or snowmaking tags yet, the bake runs with what exists and lists what is missing in `provisional`.

- [ ] **Step 1: Write the failing tests.**

```ts
test('the grid matches the map', () => { /* 512 × 640, 40 m; elevation of the Zugspitze cell within 60 m of 2960.9; fingerprint equals start.json's */ });
test('the start state restores and its frame matches', () => { /* SnowEngine.restore(grid, parts) works; encodeFrame(forecast-at-computedUntil) equals start/frame.bin */ });
test('snow increases with height in the start state', () => { /* mean water content above 2000 m > mean below 900 m */ });
test('two bakes are identical', () => {});
test('the bundle stays small', () => { /* public/data/snow ≤ 20 MB */ });
```
- [ ] **Step 2: Run `npm run -s test:data`.** Expected: FAIL (no outputs).
- [ ] **Step 3: Implement, freeze, bake.** Report in `reports/snow.json`: sizes, run time, station table (measured vs model at `computedUntil`), `provisional`.
- [ ] **Step 4: Look at it.** Write `.cache/task3b-3/start-frame.png` (cover drawn white over a hillshade, pistes outlined) and check it by eye: snow line plausible for the date, south faces barer than north faces at one height, pistes whiter than their surroundings where the surroundings are thin.
- [ ] **Step 5: Run the tests.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(bake): snow grid and a start state as of the build` (tools, tests, frozen sources, report; not `public/data`).

### Task 4: Polite HTTP and the snow store

**Files:**
- Create: `src/net/http.ts`, `src/snow/store.ts`, `src/snow/rows.ts`
- Modify: `vite.config.ts` (dev proxy `/dwd` → `https://opendata.dwd.de`)
- Test: `tests/unit/http.test.ts`, `tests/unit/snow/store.test.ts`, `tests/unit/snow/rows.test.ts`

**Interfaces:**
- Produces:

```ts
// http.ts
export type HttpBody = 'json' | 'text' | 'bytes';
export interface HttpAnswer<T> { ok: true; body: T; receivedMs: number } 
export interface HttpFailure { ok: false; kind: 'offline' | 'status' | 'timeout' | 'wait'; status?: number; retryAtMs: number }
export interface Http { get<T>(url: string, as: HttpBody): Promise<HttpAnswer<T> | HttpFailure> }
export interface HttpDeps { fetch: typeof fetch; native: null | ((url: string, as: HttpBody) => Promise<{ status: number; body: unknown; headers: Record<string, string> }>);
  now: () => number; sleep: (ms: number) => Promise<void>; nativeHosts: readonly string[] }
export function createHttp(deps: HttpDeps): Http;       // 1 s per host, 20 s timeout, back-off 1 → 60 min per host, Retry-After
export function capacitorNative(): HttpDeps['native'];  // CapacitorHttp on the phone, null elsewhere
// rows.ts
export interface StationRows { rows: BrightSkyRow[]; firstForecastAt: number | null }
export function mergeRows(stored: BrightSkyRow[], fetched: BrightSkyRow[], firstForecastAt: number): BrightSkyRow[];  // fetched wins per hour; stored forecast rows dropped; sorted; one row per hour
export function fetchWindow(stored: BrightSkyRow[], nowMs: number, seasonStartMs: number): { from: Date; to: Date };   // from: last observed stored hour − 48 h (or season start); to: now + 7 days
// store.ts
export interface SnowStore {
  readState(): Promise<{ parts: SavedParts } | null>;
  /** Writes current and new snapshots and deletes what is not in keep, all or nothing. */
  writeState(saved: Saved): Promise<void>;
  readRows(): Promise<{ valley: BrightSkyRow[]; summit: BrightSkyRow[] } | null>;
  writeRows(rows: { valley: BrightSkyRow[]; summit: BrightSkyRow[] }): Promise<void>;
  clearState(): Promise<void>;
}
export function memoryStore(): SnowStore & { failNextWrite(): void };
export function idbStore(name?: string): SnowStore;     // database 'garmisch-snow', one transaction per write
```

`http.get` never throws for network reasons: it returns a failure. A request to a host in back-off returns `kind: 'wait'` without touching the network.

- [ ] **Step 1: Write the failing tests.**

```ts
test('two requests to one host are at least 1 s apart; other hosts are not delayed', () => {});
test('a 429 with Retry-After: 120 blocks the host for 120 s; failures double the wait up to 60 min; a success resets it', () => {});
test('a native host goes through the native route and never through fetch', () => {});
test('bytes come back as Uint8Array from both routes (the native route answers base64)', () => {});
test('merge: fetched rows replace stored hours, old forecast rows go, hours stay unique and sorted', () => {});
test('fetch window: 48 h before the last observed hour, 7 days ahead, never before the season start', () => {});
test('a torn write is not visible', async () => { /* memoryStore.failNextWrite(): writeState rejects, readState still gives the previous parts with all their snapshots */ });
test('writeState deletes snapshots that left keep', async () => {});
// idbStore runs in the e2e suite (tests/e2e/snow.spec.ts, Task 5): the same two store tests in a real browser
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: polite http and the snow store`.

### Task 5: The snow service, its worker and client

**Files:**
- Create: `src/snow/service.ts`, `src/snow/worker.ts`, `src/snow/client.ts`
- Modify: `src/app.ts` (`readonly snow: SnowClient`), `src/main.ts` (`?snow=off|baked|live`, default `live`), `src/testApi.ts` (`snow`), `tests/e2e/helpers.ts` (`open` adds `snow=baked` unless the test passes another value)
- Test: `tests/unit/snow/service.test.ts`, `tests/e2e/snow.spec.ts`

**Interfaces:**
- Consumes: Tasks 1–4; `SnowEngine`, `buildForcing`, `STATIONS`, `dailyUrl`, `poiUrl`, `brightSkyUrl`, `mergeReadings`.
- Produces:

```ts
// service.ts
export type SnowPhase = 'baked' | 'restored' | 'updating' | 'current' | 'waiting' | 'offline';
export interface SnowView {
  phase: SnowPhase;
  computedUntil: number; observedUntil: number;      // epoch ms
  lastSuccessMs: number | null;                      // last refresh that brought weather rows
  clockDiffers: boolean; provisional: string[];
  stations: SnowStatus['stations']; lastReadingAt: number | null;
  frames: { at: number }[];                          // the times of the frames now on the main thread
}
export interface SnowDeps { http: Http; store: SnowStore; now: () => number; base: string;
  post: (msg: { view: SnowView } | { frames: SnowFrame[]; view: SnowView }, transfer?: Transferable[]) => void }
export class SnowService {
  constructor(deps: SnowDeps);
  /** Restore the saved state, or the baked one; post its frames; never needs the network. */
  start(): Promise<void>;
  /** One round: fetch what is due, update, save, run the forecast, post frames. Safe to call any time; rounds do not overlap. */
  refresh(): Promise<void>;
  /** Depth at a world point from the engine at "now". */
  depthAt(x: number, z: number): { naturalCm: number; pisteCm: number | null; elev: number };
}
// client.ts (main thread)
export interface SnowClient {
  view(): SnowView | null; frames(): readonly SnowFrame[];
  onChange(cb: () => void): () => void;              // fired on new frames or a new view
  refresh(): void; depthAt(x: number, z: number): Promise<ReturnType<SnowService['depthAt']>>;
  dispose(): void;
}
export function createSnowClient(mode: 'off' | 'baked' | 'live', start: SnowStart): SnowClient;
```

Rules:
- `start()`: read the store; a state whose fingerprint differs from the grid's is cleared (rows are kept); with no state, load the baked parts and rows. Phase `restored` or `baked`. Post the "now" frame first (one forecast step from the state), then the rest.
- `refresh()`: fetch both stations' weather for `fetchWindow`, the two hourly station files, and the daily files when 6 h have passed. Merge into the row store and save it. Build the forcing from the whole store. `nowMs` for the engine is the device clock unless it is more than 6 h from the first forecast row's time; then that row's time is used and `clockDiffers` is true. `update`, then `store.writeState(engine.save())`; after a failed write the next round saves with `{ allSnapshots: true }`. A `ForcingRangeError` triggers one more fetch from `needFromMs` in the same round. Any other `DataError` leaves state and frames as they are and sets phase `waiting`.
- Phases after a round: `current` when rows arrived and `observedUntil ≥ now − 3 h`; `waiting` when rows arrived but observations lag or readings are pending; `offline` when the weather fetch failed (frames and state stay). The view always carries the ages; the UI words them.
- Frames: `frameTimes(now, end of forecast rows)` through `forecastEach`, each encoded into its own buffer and transferred. New frames replace the old set only when the whole set is done.
- The client calls `refresh()` at start, then every 30 min while the page is visible, and when the page becomes visible after more than 10 min. In `baked` mode it never refreshes; in `off` mode there are no frames and the map draws as before this plan.
- The engine runs with `hourlyCopies: 1`.

- [ ] **Step 1: Write the failing tests** (service with `memoryStore`, a scripted `Http`, a fixed clock, fixture rows from `tests/fixtures/snow`).

```ts
test('service starts offline from the baked state', async () => { /* every http answer is a failure: start() posts frames from the baked state, phase 'baked'; refresh() → phase 'offline', frames unchanged */ });
test('a refresh updates, saves, and posts a full frame set', async () => { /* frames[0].at = now to the minute; ≤ 29; later frames at 00/06/12/18 UTC; store has a state whose restore gives the same computedUntil */ });
test('a restart restores what the last round saved and fetches only the window', async () => {});
test('a wrong clock does not reset the season', async () => { /* now = next 20 October: clockDiffers true, computedUntil stays in this season, no throw */ });
test('a failed write is repaired by the next round', async () => { /* failNextWrite → round resolves, phase as usual; next round writes all snapshots; a restart after either round restores */ });
test('a partial answer keeps the old frames', async () => { /* summit answer without temperature for the window; forecast only 2 days; an empty hourly file */ });
test('a saved state for another grid is dropped, rows are kept', async () => {});
test('rounds do not overlap', async () => { /* two refresh() calls at once: one fetch per URL */ });
// snow.spec.ts (Playwright, fixture map, routes serve tests/fixtures/snow)
test('baked mode shows frames without any request leaving the page', async ({ page }) => {});
test('live mode: one round reaches phase current and survives a reload from IndexedDB', async ({ page }) => {});
test('idbStore: a torn write is not visible; snapshots that left keep are deleted', async ({ page }) => {});
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** The worker is a thin shell: it builds `createHttp`, `idbStore`, `SnowService` and forwards messages.
- [ ] **Step 4: Run `npm test && npm run e2e -- --trace off`.** Expected: PASS; existing baselines unchanged (no drawing yet).
- [ ] **Step 5: Measure.** In the report: worker memory after a round, time of a round and of the forecast run on this machine, bytes posted per round.
- [ ] **Step 6: Commit** `feat(snow): the snow service runs in a worker and survives restarts`.

### Task 6: Draw the snow

**Files:**
- Create: `src/snow/snowLayer.ts`, `src/snow/snowGlsl.ts`
- Modify: `src/terrain/terrainMaterial.ts` (and the ground-paint code it includes), `src/forest/forestView.ts`, the building material of Stage 2B Task 7, `src/app.ts`, `src/testApi.ts`
- Test: `tests/unit/snowLayer.test.ts`, `tests/unit/snowGlsl.test.ts`, `tests/e2e/snowDraw.spec.ts`, `tests/e2e/visual.spec.ts` (new baselines), `tests/e2e/budgets.spec.ts`

**Interfaces:**
- Consumes: `SnowClient`, `bracket`, `COVER`, the piste coverage value of the ground paint.
- Produces:

```ts
// snowLayer.ts
export interface SnowUniforms { uSnowA: { value: Texture }; uSnowB: { value: Texture }; uSnowMix: { value: number };
  uSnowRect: { value: Vector4 } }                      // world x0, z0 of the grid's NW corner, 1/width, 1/depth
export class SnowLayer {
  constructor(client: SnowClient, rect: { x0: number; z0: number; width: number; depth: number }, requestRender: () => void);
  readonly uniforms: SnowUniforms;
  /** The time the snow is shown for; picks the two frames and the mix. Past times clamp to "now". */
  setTime(tMs: number): void;
  /** For tests: fixed fields instead of the client's frames. */
  setTestField(kind: 'bare' | 'deep' | 'ramp-east' | null): void;
  sampleAt(x: number, z: number): FrameSample | null;  // at the shown time, mixed
  dispose(): void;
}
// snowGlsl.ts
export const snowGlsl: string;   // vec4 snowAt(vec2 xz) → (natural mm, piste mm, fresh mm, depth mm); float coverShare(float sweMm, float noise); float treeSnow(float); float roofSnow(float)
```

Textures: RGBA8, linear filtering, no mipmaps, clamp to edge, texel centres at cell centres, `premultiplyAlpha` off, no colour-space conversion. Exactly two textures live on the GPU; a frame is uploaded only when it becomes one of the two.

Drawing rules:
- **Ground:** water content `S = mix(natural, piste, pisteCoverage)`; cover `c = coverShare(S, n)` with `n` from two noise scales (about 18 m and 3 m) plus a lift on convex, wind-exposed ground and a cut in hollows taken from the fine surface normal the material already has. Close up the patch edge is crisp and ragged; from far away the same share is a smooth blend. Steep rock keeps showing by the existing fine-slope rule whatever `S` says.
- **Bare ground** (where `c < 1`): meadow below the tree line (dull winter green-ochre in the valley, paler ochre higher up), scree and rock above it and on steep ground, the existing forest-floor colour in forest; varied by the existing large-scale noise so it is not flat paint.
- **Snow colour:** as now; new snow (`fresh ≥ 20 mm`) is a touch brighter and cooler, old thin snow a touch greyer.
- **Pistes:** corduroy only where the piste's cover is above 0.5; the difficulty-coloured edge lines stay at 60 % strength on bare ground so a piste can still be found in autumn.
- **Trees:** snow on the branches by `treeSnow(fresh)` sampled at the tree's position in the vertex stage; the far-forest tint follows the same value.
- **Roofs:** `roofSnow(natural)` at the building's position; bare roofs show a roof colour (dark red-brown tiles in the towns, grey sheet metal on lift stations and huts above 1200 m).
- **No frames (`snow=off`):** every `snowAt` reads as deep snow, so the map looks as it did before this plan.

- [ ] **Step 1: Write the failing tests.**

```ts
// snowGlsl.test.ts — the GLSL constants are generated from COVER; a headless render of a 64 × 1 strip compares coverShare in the shader with cover.ts within 1/255
// snowLayer.test.ts
test('exactly two textures; a frame uploads once', () => {});
test('setTime mixes between the bracketing frames and asks for one render per change', () => {});
// snowDraw.spec.ts (fixture map, still mode)
test('bare field: no near-white pixels on the meadow sample, rock and forest untouched', async ({ page }) => {});
test('deep field: the picture equals the snow=off picture within the visual threshold', async ({ page }) => {});
test('ramp: cover grows from west to east with a patchy band between, no straight edge', async ({ page }) => { /* column means of whiteness rise monotonically (5-column smoothing); in the band, 20–80 % of pixels are white; no row has a single transition */ });
test('thin snow is patchy, not translucent', async ({ page }) => { /* in the band, the histogram of whiteness is two-peaked: < 25 % of pixels between the ground and snow clusters at preset "classic" close-up */ });
test('pistes stay white where their surroundings are bare', async ({ page }) => { /* test field: natural 3 mm, piste 60 mm */ });
test('trees and roofs follow fresh snow and cover', async ({ page }) => {});
test('budgets hold with snow on', async ({ page }) => { /* draw calls and triangles equal to snow=off */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all suites.** Expected: PASS. Regenerate visual baselines with the fixture's baked start frame.
- [ ] **Step 5: Look at it.** `REVIEW_DIR=.cache/review/3b-task-6 npx playwright test review --trace off` on the real map with the real start frame and with a synthetic melt-out sequence (ramp with a snow line at 1200 m, 1600 m, 2000 m): overview, classic, zugspitze, farchant, each by day and at low sun. Check by eye: snow line reads natural, no grid steps of 40 m visible in the patch pattern, south faces barer, pistes as white ribbons below the snow line, roofs and trees consistent with the ground, no shimmer when the camera moves (compare two frames 1 m apart).
- [ ] **Step 6: Commit** `feat: snow cover drawn from the model on ground, pistes, trees and roofs`.

### Task 7: Time over the forecast

**Files:**
- Create: `src/ui/timeBar.ts`
- Modify: `src/ui/settings.ts` (the time group moves into the time bar), `src/ui/hud.ts` (time chip), `src/app.ts` (`setTime` also drives `SnowLayer.setTime`), `src/ui/styles.css`
- Test: `tests/unit/timeBar.test.ts`, `tests/e2e/ui.spec.ts`

**Interfaces:**
- Consumes: `App.setTime`, `SnowClient.frames()`, `berlinTimeAt`, `berlinMinutes`.
- Produces:

```ts
export interface TimeBarState { mode: 'now' | 'fixed' | 'playing'; day: number; minutes: number }   // day: 0 = today … 7; minutes of the Berlin day
export function daysOffered(nowMs: number, lastFrameMs: number | null): { label: string; day: number }[];   // "Today", "Sun 6 Dec", …; only days the frames reach; today alone without frames
export function createTimeBar(app: App, opts: { time: Date | null }): { open(): void; close(): void; state(): TimeBarState };
```

Behaviour: the HUD shows a time chip ("Now", or "Mon 7 Dec 14:00 · forecast"); tapping it opens the bar: day chips, the time-of-day slider, "Now", and a play button. Play runs from now to the last frame at 6 map hours per second, moves the sun with it, renders only while playing, stops at the end or on any touch of the map, and returns to "Now" with the "Now" button. A time earlier than now on "Today" shows the sun for that time and the snow as of now, and the chip says "snow as of now". The system Back button closes the bar.

- [ ] **Step 1: Write the failing tests.**

```ts
test('days offered follow the frames', () => { /* frames to +2 days 06:00 → Today, +1, +2; no frames → Today */ });
test('labels are Berlin dates across midnight UTC', () => {});
// ui.spec.ts
test('picking a forecast day moves sun and snow and labels the chip', async ({ page }) => {});
test('play runs to the end and stops; a tap on the map stops it', async ({ page }) => {});
test('idle after play: no frames are drawn', async ({ page }) => { /* stats().frames unchanged over 2 s */ });
test('Back closes the time bar', async ({ page }) => {});
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: time control runs over the forecast days`.

### Task 8: Snow card, status and credit

**Files:**
- Create: `src/ui/snowCard.ts`, `src/ui/snowText.ts`
- Modify: the tap handling of Stage 2B Task 10 (a tap on open ground opens the snow card; a tap on a piste, lift or hut card gains a snow line), `src/ui/hud.ts` (status chip), `src/ui/settings.ts` (credit lines, "About the snow" text), `public/data/attribution.json` source in the bake (DWD line)
- Test: `tests/unit/snowText.test.ts`, `tests/e2e/ui.spec.ts`

**Interfaces:**
- Consumes: `SnowView`, `SnowLayer.sampleAt`, `SnowClient.depthAt`, `LogicGrid.heightAt`.
- Produces:

```ts
// snowText.ts — every sentence the UI says about snow, pure
export function statusChip(v: SnowView | null, nowMs: number): { text: string; tone: 'ok' | 'info' | 'warn' } | null;
export function cardLines(s: { sample: FrameSample; elev: number; onPiste: boolean; forecast: boolean }): string[];
export function stationLines(v: SnowView, nowMs: number): string[];
export const ABOUT_SNOW: readonly string[];   // the four allowed claims, word for word from Global Constraints
```

Wording (exact):
- Chip: `current` → none; `updating` → "Updating snow…"; `waiting` → "Waiting for weather data"; `offline`, `baked`, `restored` → "Snow as of {age} ago" with age as "25 min", "5 h", "3 days"; with `clockDiffers` add "· check the phone's clock"; a non-empty `provisional` adds nothing to the chip but a line in "About the snow".
- Card: "Snow here: about {n} cm" (natural depth, rounded to 1 cm below 20 cm, to 5 cm above; "no snow" at 0; "a dusting" below 1 cm); on a piste "On the piste: about {n} cm, packed"; "New snow, last 48 h: {n} cm" when ≥ 1 cm; "{elev} m"; under it in small type "Modelled, not measured"; in forecast time the first line starts "Forecast: about".
- Stations: "Garmisch 719 m: 12 cm measured {age} ago · model 11 cm" for each of the four stations; "no reading yet" where none.
- Credit: "Weather and snow measurements: Deutscher Wetterdienst (CC BY 4.0), via Bright Sky".

- [ ] **Step 1: Write the failing tests** (every wording above as a unit test; e2e: tap on open ground opens the card with a depth line; the chip shows the age in baked mode; settings list the credit and the four claims).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: snow card, status chip and credit`.

### Task 9: Verification on the real map and the package

**Files:**
- Modify: `tests/e2e/review.spec.ts` (snow scenes), `tools/android/verify-apk.sh` (the snow files are in the APK)
- Test: `tests/e2e/realSnow.spec.ts` (runs only when the real bake is present)

- [ ] **Step 1: Real-data checks.** On the real map in live mode against the real hosts (one round only, polite): phase reaches `current`; the station lines show four stations; `depthAt` at the Zugspitzplatt station point is within 15 cm of its reading and at the Garmisch station within 5 cm; a second start with the network blocked shows "Snow as of … ago".
- [ ] **Step 2: Budgets and memory.** All three quality levels within budget on overview, classic, zugspitze and farchant with snow on; page memory after 10 minutes of play and scrubbing is stable (no growth over 5 MB between minute 2 and minute 10).
- [ ] **Step 3: Pictures.** Review set to `.cache/review/3b-task-9`: the four presets now, at +3 days, and the play sequence as six stills; one close-up each of a piste crossing bare ground, a village with roofs, a forest edge after new snow.
- [ ] **Step 4: Build the package.** `tools/android/setup-sdk.sh && PATH=/opt/node24/bin:$PATH npm run android:build && tools/android/verify-apk.sh`. Expected: the APK contains `public/data/snow/grid.zl`, `start.json`, `start/frame.bin`; size reported.
- [ ] **Step 5: Phone checklist.** Add to the hand-over list: time of the first round and of a later round on the phone, heat and battery over 10 minutes, whether the DWD files arrive through the native route, the look of thin snow at arm's length.
- [ ] **Step 6: Commit** `test: snow on the real map; package carries the start state`.

## After the last task

Final whole-branch review, one fix wave, one scoped re-review. Then merge into the main branch, rebuild the APK, send it with the pictures and the list of what could not be done (expected: melt unvalidated until spring, forest shading provisional until the forest outlines are baked, forecast depth good to about ±40 %).
