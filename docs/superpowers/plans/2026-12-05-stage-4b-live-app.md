# Stage 4B: Live Layers in the App — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The map shows the weather and the resort as they are now: clouds and fog, rain and snow where the radar sees them, open and closed lifts and pistes, car parks, and an estimate of how busy each area is, drawn as skiers on the pistes and queues at the lifts.

**Architecture:** Stage 4A's live core (`src/live`) is pure: it says what is due, parses answers and turns a state into a snapshot and samples. This plan adds the runtime around it — a worker that fetches and parses, a main-thread state that applies answers, saves, and ticks a snapshot once a second — and the drawing: a sky layer (cloud shells, cloud shadows, slab fog, light), a precipitation layer (radar texture, veils, near particles), status on lifts, pistes and car parks, and figures for the busyness estimate. A layers sheet switches each part; a live panel says how old every part is.

**Tech Stack:** TypeScript, three.js 0.187, Vite 8 (module worker), Vitest 5, Playwright 1.63 (`--trace off`), IndexedDB, `Http` from `src/net/http.ts` (Stage 3B Task 4).

**Spec:** `docs/superpowers/specs/2026-12-05-stages-2-to-4-addendum.md` ("Stage 4: live layers", "Stage 4 findings so far"), extending `docs/superpowers/specs/2026-12-04-garmisch-3d-map-design.md`. Inputs from the 4A reviews: `.superpowers/sdd/2026-12-05-stage-4a-live-core/progress.md` lines "PLAN 4B INPUT", and the call-order block in `task-5-report.md` ("Final-review fix wave").

**Branch:** `stage4b-live-app`. Task 1 needs only `stage4-live`. Task 2 needs Stage 3B Task 4 (`src/net/http.ts`). Tasks 3–8 need Stage 2B complete (lifts, labels, tap cards, overlay hooks) and Stage 3B Task 6 (snow frames) merged.

## Global Constraints

- Nothing janky: clouds and rain never pop in or out (the core cross-fades; the drawing must not undo it), no hard cloud edges cutting through ridges, no particles through roofs of the camera's own view, no flicker in the figures.
- Frame budgets include everything: low 420,000 triangles / 70 draw calls, medium 1,050,000 / 105, high 2,100,000 / 150. This plan may add at most: sky 6 draw calls, precipitation 2, figures 2, markers 2; at most 60,000 triangles in all at high, 20,000 at low.
- What is an estimate is labelled as one, in the core's words: `CLOUDS_LABEL` ("Clouds: reconstructed from station reports"), `BUSYNESS_LABEL` ("Busyness: estimate, not a count"). Figures on the pistes are never given as a number of people.
- Every part shows its age and its credit; a part that is stale or gone is not drawn as if it were fresh. The notices are the core's (`snapshot.notices`, at most 3).
- The core's call order is binding: `due` → `started` → fetch → `parseAnswer` → `applyAnswer`, one answer applied at a time; `snapshot` and `shownBusyness` once a second with `ShowOptions` always passed; one sampler, reused, per frame.
- Network manners as Stage 3B: at least 1 s between requests to one host, generic `User-Agent`, `Retry-After` honoured, no personal data. Hosts: `api.brightsky.dev` (direct), `opendata.dwd.de` and `zugspitze.de` (native route on the phone; Playwright routes or dev proxy in the browser). Nothing is fetched in the background.
- The resort's pages are read as a browser would, for the owner's own use; the status layer can be switched off in the layers sheet and nothing is fetched from `zugspitze.de` while it is off. The page text is never stored beyond the parsed items.
- Webcam pictures are shown unmodified, as the current picture with a link to its page and the credit `www.foto-webcam.eu`. No picture is processed, stored or analysed.
- The satellite hint stays off and has no switch in this version (its terms are unread).
- Animation and battery: live motion (cloud drift, precipitation, cabins, figures) runs while the app is in the foreground and for 2 minutes after the last touch; then the picture holds still and is redrawn once a minute, until the next touch. A setting "Keep animating" (default off) lifts the limit.
- Rain or snow at a place is decided by `precipKind` with the wet-bulb temperature at that height from the two stations (the snow model's `lapse`), never by a fixed snow line.
- No secrets, keys, personal data or copied resort content in the repository.

## Review Focus

1. **Overcast from above:** the camera is usually above the clouds, looking down. A closed deck must not hide the map: the user can still read pistes and lifts (cloud opacity seen from above is capped), and can switch clouds off. Test in Task 3.
2. **Everything stale at once** (the phone was offline for a day): no layer draws old weather as current; the panel says what is missing; the map falls back to fair weather with a notice. Test in Task 2 and Task 7.
3. **The resort page changes its layout:** the parser refuses, items read `unknown` at once, lifts are drawn neutral (not closed), busyness shows "unknown" or the last share with its uncertainty mark. Test in Task 5.
4. **Radar beyond its range:** the time control is moved 5 hours ahead; precipitation is not extrapolated; the chip says there is no radar for that time; clouds still follow the forecast. Test in Task 4.
5. **A name on the page matches no lift or piste on the map** (or two): nothing is coloured by a wrong match; unmatched items appear in the panel's list only. Test in Task 1 and Task 5.

## File Structure

| File | Responsibility |
|---|---|
| `src/live/busy.ts`, `engine.ts`, `resort.ts` (modify), `src/live/names.ts` | Task 1: core follow-ups and the map's name table |
| `src/live/worker.ts`, `src/live/client.ts`, `src/live/store.ts` | Runtime: fetch and parse in a worker; state, save, tick on the main thread |
| `src/live/skyLayer.ts`, `src/live/skyGlsl.ts` | Cloud shells, cloud shadows, slab fog, light |
| `src/live/precipLayer.ts` | Radar texture, veils, near particles |
| `src/live/statusLayer.ts` | Lift, piste and car-park states onto the map's features |
| `src/live/figures.ts`, `src/live/figureView.ts` | Where figures are (pure) and their drawing |
| `src/ui/layersSheet.ts`, `src/ui/livePanel.ts`, `src/ui/webcamCard.ts`, `src/ui/liveText.ts` | Switches, ages and notices, webcam card, every sentence |

---

### Task 1: Core follow-ups and the name table

**Files:**
- Create: `src/live/names.ts`
- Modify: `src/live/busy.ts`, `src/live/engine.ts`, `src/live/resort.ts`
- Test: `tests/unit/live/names.test.ts`, `busy.test.ts`, `engine.test.ts`

**Interfaces:**
- Consumes: `MapFeatures` (`src/data/formats.ts`), `MapName`, `matchToMap`, `Area`.
- Produces:

```ts
// names.ts
export interface MapNames { names: MapName[]; lifts: LiftInfo[]; pistes: { id: string; area: Area | ''; lengthM: number; difficulty: string }[] }
/** One entry per lift, piste and car park of the map; area by position (AREA_BOXES); lift roles as busyness needs them. */
export function mapNames(features: MapFeatures): MapNames;
export const AREA_BOXES: Readonly<Record<Area, { x0: number; z0: number; x1: number; z1: number }[]>>;
// engine.ts: applyAnswer and reject take an optional server time
export function applyAnswer(state: LiveState, parsed: ParsedAnswer, nowMs: number, serverMs?: number): LiveState;
```

Changes:
- **Hold flag:** while a new level waits out the hold, the shown level takes `uncertain` and `uncertainWhy` from the newest estimate.
- **Satellite:** `due` never lists `satellite` while the sun is below 10° at the map centre.
- **Night:** between `LIVE.nightFromMin` and `LIVE.nightToMin` an area's level is `closed` from the clock, whatever the lift page says or its age (lifts do not run at night); `uncertain` false.
- **Forecast-only weather:** a weather answer whose rows are all forecast is accepted when the state holds no rows, or only older forecast; its sky reads `amountSource: 'forecast'` and its age is the answer's.
- **Server time:** when `serverMs` is given and differs from `nowMs` by more than `LIVE.clockAheadMs`, the state records it and `snapshot` carries `NOTICES.clockDiffers`; ages are then computed against the server's time.
- **Names:** `mapNames` gives every lift an `area` and a `role` ('access' for lifts whose lower station lies outside every area box or below 900 m; the Hochalmbahn and the Gletscherbahn are 'area'), every piste an area, and one `MapName` per feature. Area boxes: `zugspitze` — the Platt and the glacier lifts above 2000 m; `garmisch-classic` — Hausberg, Kreuzeck, Alpspitz, Osterfelder; `wank` — the Wank's slopes. Take the boxes from the baked features and state them as world coordinates.

- [ ] **Step 1: Write the failing tests.**

```ts
test('the hold shows the newest uncertainty', () => { /* level 2 fresh → page goes stale while level 3 waits: shown level 2, uncertain true, why "lift status is N minutes old" */ });
test('no satellite request while the sun is low', () => { /* 5 December 06:30 and 15:30 local: not due; 12:00: due when enabled */ });
test('night reads closed from the clock', () => { /* 02:00 with a fresh page listing open lifts, with a stale page, with no page: level 0 'closed', uncertain false */ });
test('a forecast-only answer is accepted into an empty state and replaced by observations', () => {});
test('server time a day off the clock raises the notice and corrects ages', () => {});
// names.test.ts on the real features.json when present, else the fixture
test('every lift and piste has one name entry and an area or none', () => {});
test('the resort page items match the map', () => { /* tests/fixtures/live facilities page: each lift item matches exactly one lift id or none; no id is matched twice; Kreuzeckbahn, Hausbergbahn, Alpspitzbahn, Gletscherbahn, Sonnenkarlift match */ });
test('access and area roles', () => { /* Zahnradbahn and Seilbahn Zugspitze access; Gletscherbahn and Hochalmbahn area */ });
```
- [ ] **Step 2: Run `npx vitest run tests/unit/live`.** Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npx vitest run tests/unit/live && npx tsc --noEmit`.** Expected: PASS; the bench still shows no garbage in per-frame calls.
- [ ] **Step 5: Commit** `fix(live): hold shows the newest uncertainty, night is closed, forecast-only weather; map name table`.

### Task 2: The live runtime

**Files:**
- Create: `src/live/worker.ts`, `src/live/client.ts`, `src/live/store.ts`
- Modify: `src/app.ts` (`readonly live: LiveClient`), `src/main.ts` (`?live=off|fixture|on`, default `on`), `src/testApi.ts` (`live`), `src/overlays/overlays.ts` (the hooks are filled from the client), `tests/e2e/helpers.ts` (`open` adds `live=off` unless the test passes another value)
- Test: `tests/unit/live/client.test.ts`, `tests/e2e/live.spec.ts`

**Interfaces:**
- Consumes: Task 1; `due`, `started`, `reject`, `parseAnswer`, `applyAnswer`, `snapshot`, `createSampler`, `shownBusyness`, `saveLive`, `restoreLive`, `SOURCES`; `Http`; `Overlays`.
- Produces:

```ts
// store.ts
export interface LiveStore { read(): Promise<string | null>; write(text: string): Promise<void> }
export function memoryLiveStore(): LiveStore; export function idbLiveStore(): LiveStore;   // database 'garmisch-live', one key
// client.ts
export interface LiveSettings { clouds: boolean; precipitation: boolean; status: boolean; busyness: boolean; carParks: boolean; webcams: boolean; keepAnimating: boolean }
export const LIVE_DEFAULTS: LiveSettings;   // all true except keepAnimating
export interface LiveDeps { fetchParsed: (id: SourceId, url: string) => Promise<{ parsed: ParsedAnswer; serverMs?: number } | { error: string }>;
  store: LiveStore; now: () => number; names: MapNames; overlays: Overlays; settings: () => LiveSettings; visible: () => boolean }
export interface LiveClient {
  /** The snapshot of the last tick (once a second); null before the first. */
  snapshot(): LiveSnapshot | null;
  sampler(): LiveSampler;
  busyness(): Record<Area, BusyEstimate> | null;      // the shown (held) estimates
  matches(): { lifts: Map<string, State>; pistes: Map<string, State>; carParks: Map<string, State>; unmatched: StatusItem[] };
  /** The time the layers are shown for: null follows the clock. */
  setTime(tMs: number | null): void; time(): number;
  onTick(cb: () => void): () => void;
  start(): Promise<void>; dispose(): void;
}
export function createLiveClient(deps: LiveDeps): LiveClient;
```

Rules:
- The worker does `Http.get` and `parseAnswer` only and holds no state; the client holds the `LiveState`, calls `due` every 10 s while visible, marks `started`, and applies answers one at a time in arrival order. The state is saved (≤ 200 KB, the core's format) after every applied answer, at most once every 10 s, and when the page is hidden.
- `ShowOptions` is `{ statusEnabled: settings.status, satelliteEnabled: false }`. While `settings.status` is off, `facilities` and `parking` are never requested.
- `start()` restores the saved state (a save of another `LIVE_VERSION` restores empty), ticks at once, then asks what is due.
- Each tick fills the overlay hooks: weather cells for every kilometre square (rate at the square's centre at the shown time, snow fraction by `precipKind` at the square's mean height, cloud cover and base from the sampler; `approximate: true`), busyness (`skiersPerPiste`, `queueMinutes` turned into the hook's 0..1 and people-waiting figures), car parks (`free` for open, `occupied` for closed inside lift hours, else `unknown`). `clouds` volumes stay empty: the sky layer draws from the sampler.
- `live=fixture` answers every source from `tests/fixtures/live` at a fixed clock (2026-12-05T10:00Z) with no network, for pictures and e2e.

- [ ] **Step 1: Write the failing tests** (client with a scripted `fetchParsed`, `memoryLiveStore`, a fixed clock).

```ts
test('answers are applied one at a time in arrival order', async () => {});
test('status off: zugspitze.de is never requested and nothing of it is shown', async () => {});
test('a restart restores the state and asks only for what is due', async () => {});
test('everything stale after a day offline: no radar, no sky, notices say so, hooks are cleared', async () => {});
test('the hooks follow the shown time', async () => { /* setTime(now + 60 min): weather cells from the nowcast, flagged forecast; now + 5 h: precipitation cells empty, clouds from forecast rows */ });
test('save is at most 200 KB and at most once in 10 s', async () => {});
// live.spec.ts
test('fixture mode fills the three hooks without any request leaving the page', async ({ page }) => {});
test('on mode with routed hosts: all sources fresh within one minute of app time', async ({ page }) => {});
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test && npm run e2e -- --trace off`.** Expected: PASS; baselines unchanged.
- [ ] **Step 5: Commit** `feat(live): runtime around the live core; overlay hooks are fed`.

### Task 3: Sky — clouds, fog, shadows, light

**Files:**
- Create: `src/live/skyLayer.ts`, `src/live/skyGlsl.ts`
- Modify: the materials that draw opaque things (terrain, forest, buildings, lifts: one shared include), `src/sky/*` (sky colour and sun strength take the live values), `src/app.ts`, `src/quality.ts` (`cloudShells` 2 / 3 / 4 for low / medium / high)
- Test: `tests/unit/live/skyLayer.test.ts`, `tests/e2e/sky.spec.ts`, `tests/e2e/budgets.spec.ts`, review pictures

**Interfaces:**
- Consumes: `LiveClient.sampler().cloudsAt`, `driftAtHeight`, `CloudSlot`, `CLOUD_SLOTS`.
- Produces:

```ts
export class SkyLayer {
  constructor(app: App, client: LiveClient, quality: () => QualityPreset);
  /** Called once per frame before drawing; reads the sampler at the client's time. */
  update(): void;
  /** For tests and pictures: a fixed sky instead of the sampler's. */
  setTestSky(kind: 'clear' | 'broken-low' | 'overcast-mid' | 'sea-of-fog' | 'summit-in-cloud' | null): void;
  readonly uniforms: SkyUniforms;      // what the shared include reads: layer bases, tops, covers, kinds, drifts; fog slab; sun scale
  dispose(): void;
}
export const skyGlsl: string;   // float cloudShadow(vec3 worldPos); vec3 slabFog(vec3 colour, vec3 worldPos, vec3 eye)
```

Drawing rules:
- **Layers:** each of the sampler's layers that is `low`, `mid` or `high` is drawn as horizontal shells between its base and top over the map and 15 km beyond: `cloudShells` shells per layer, at most 2 layers' worth of shells per frame on low, 3 on medium and high (the thickest covers first; the rest only cast shadows). A shell's opacity comes from a tiling noise field offset by `driftAtHeight`, thresholded by the layer's cover so that cover 0.3 gives separate puffs and cover 1 a closed deck. Edges are soft; where terrain rises through a shell the cloud fades over 60 m of height difference instead of cutting a line.
- **From above:** when the camera is above a layer its total opacity is capped at 0.55, and it fades towards the point the camera looks at (a clear window of 1.5 times the view's ground width at full zoom-out, shrinking to nothing below 3 km camera distance), so the map stays readable.
- **Shadows:** `cloudShadow` darkens the direct light on every opaque surface by the same noise field projected along the sun; shadows move with the drift. At most 60 % darkening.
- **Fog and low stratus** (`fog` weight, `seaOfFog`): analytic slab fog between the ground and the layer's top in the shared include: a surface below the top fades into the fog colour with the length of the view ray inside the slab; the slab's top height is varied ±40 m by the noise field so the sea of fog has a soft, uneven surface. Fog base is the valley station's height (719 m) unless the layer says otherwise.
- **Summit in cloud** (`summitInCloud`): the same slab rule for the layer the summit stands in.
- **Light:** direct sun strength falls to 35 % under a closed deck and sky colour moves towards grey, by cover at the camera's target; visibility below 5 km raises haze. All changes follow the sampler's blended numbers, so nothing steps.
- **Clear sky:** with no layers the picture equals `live=off` within the visual threshold.

- [ ] **Step 1: Write the failing tests.**

```ts
test('layer choice: thickest covers are drawn, the rest only shade; shells per quality', () => {});
test('opacity from above is capped and opens around the target', () => {});
// sky.spec.ts (fixture map, still mode, test skies)
test('clear equals live=off', async ({ page }) => {});
test('overcast from above: piste and lift pixels at the target stay readable', async ({ page }) => { /* contrast between a piste edge line and its snow at the target ≥ 60 % of the clear picture's */ });
test('no hard line where a ridge meets a cloud', async ({ page }) => { /* along the intersection the opacity gradient spans ≥ 8 px at the classic preset */ });
test('sea of fog: valley floor fogged, summits clear, soft top', async ({ page }) => {});
test('cloud shadows move with the drift and never exceed 60 %', async ({ page }) => {});
test('budgets hold with an overcast and fog', async ({ page }) => { /* ≤ 6 extra draw calls */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all suites.** Expected: PASS.
- [ ] **Step 5: Look at it.** Review pictures to `.cache/review/4b-task-3` for the five test skies × overview, classic, zugspitze, farchant, plus the fixture's real sky; two frames 10 s apart for drift. By eye: clouds read as clouds (soft, lit from the sun side, darker below), no tiling pattern visible at overview, no banding in fog, shadows plausible.
- [ ] **Step 6: Commit** `feat(live): clouds, fog, cloud shadows and overcast light`.

### Task 4: Rain and snow

**Files:**
- Create: `src/live/precipLayer.ts`
- Modify: `src/live/skyGlsl.ts` (veil term), `src/app.ts`, `src/ui/timeBar.ts` (chip text for times without radar), `src/quality.ts` (`precipParticles` 1,500 / 4,000 / 8,000)
- Test: `tests/unit/live/precipLayer.test.ts`, `tests/e2e/precip.spec.ts`

**Interfaces:**
- Consumes: `sampler().precipFrame`, `precipAt`, `RADAR_BOX`, `worldToCell`, `precipKind`, the snow model's `lapse` and `wetBulbAt`.
- Produces:

```ts
export class PrecipLayer {
  constructor(app: App, client: LiveClient, quality: () => QualityPreset);
  update(): void;                                    // per frame
  setTestRain(kind: 'none' | 'rain-east' | 'snow-all' | 'mixed-by-height' | null): void;
  /** What a tap card says: rate, kind and whether it is the nowcast, at a world point and the shown time. */
  at(x: number, z: number): { available: boolean; rateMmH: number; kind: 'rain' | 'snow' | 'mixed' | 'none'; forecast: boolean };
}
```

Drawing rules:
- **Radar texture:** the 40 × 34 cells at the shown time as one small texture, refreshed when the core's frame or cross-fade changes; sampled with smooth interpolation between cell centres so no 1 km squares show.
- **Veils:** below cloud base, where the texture has precipitation, the air between the eye and the surface gains a soft veil in the shared include: grey and streaked downwards for rain, white and softer for snow, strength by rate (0.1 mm/h just visible, 5 mm/h heavy) and by the ray's length through the wet column. Seen from far away this gives showers their shafts.
- **Near particles:** one instanced draw of `precipParticles` streaks (rain) or flakes (snow) in a box around the camera's target, density by the rate there, falling and drifting with the valley or summit wind by height; they wrap inside the box so none pops. Kind by height through `precipKind`: in a mixed case the box shows flakes above the melting height and streaks below.
- **No radar for the shown time** (more than the nowcast ahead, or stale): nothing is drawn; the time chip adds "no radar for this time".
- Precipitation without any cloud layer above it still draws (radar is the measurement, clouds the reconstruction).

- [ ] **Step 1: Write the failing tests.**

```ts
test('kind by height: with −2 °C at the summit station and +4 °C in the valley, 2000 m is snow and 750 m is rain', () => {});
test('nothing beyond the nowcast; the chip says so', () => {});
// precip.spec.ts
test('rain in the east: veil and particles only there, smooth edge, no cell squares', async ({ page }) => { /* no straight horizontal or vertical step ≥ 1 km long in the veil mask */ });
test('snow everywhere: flakes, white veil, budget holds', async ({ page }) => { /* ≤ 2 extra draw calls */ });
test('particles wrap without popping', async ({ page }) => { /* count of lit particle pixels differs < 10 % between two frames 0.5 s apart */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all suites.** Expected: PASS.
- [ ] **Step 5: Look at it.** `.cache/review/4b-task-4`: the three test rains × overview, classic, farchant, by day and at dusk.
- [ ] **Step 6: Commit** `feat(live): rain and snow from the radar, by height`.

### Task 5: Lifts, pistes and car parks as they are

**Files:**
- Create: `src/live/statusLayer.ts`
- Modify: the lift view, the piste paint tint, labels and tap cards of Stage 2B (Tasks 5, 8, 9, 10), car-park markers
- Test: `tests/unit/live/statusLayer.test.ts`, `tests/e2e/status.spec.ts`

**Interfaces:**
- Consumes: `LiveClient.matches()`, `snapshot().ages`, Stage 2B's lift, paint, label and card interfaces.
- Produces:

```ts
export type Shown = 'open' | 'limited' | 'closed' | 'unknown';
export class StatusLayer { constructor(app: App, client: LiveClient); update(): void;   // on tick
  shown(kind: 'lift' | 'piste' | 'carPark', id: string): Shown }
```

Drawing rules:
- **Lifts:** open — cabins or chairs move; closed — they stand still at the stations and the cable is drawn at 50 % strength; limited — move at half speed; unknown — as Stage 2B draws them with no status (moving), with no badge.
- **Pistes:** closed — the edge lines turn neutral grey and the corduroy is not drawn; open and unknown — as Stage 2B.
- **Labels and cards:** a closed lift or piste gains "closed" on its label; cards show the state, the page's hours and note, the age ("status 12 min old") and the credit `STATUS_CREDIT`. Unknown says "status unknown".
- **Car parks:** marker green for free, red for "full or not available" (the page's "belegt"), grey for unknown; outside lift hours always grey. The card words it "full or not available".
- A refused or stale page makes everything `unknown` at once (the core does this); nothing stays drawn as closed.

- [ ] **Step 1: Write the failing tests** (unit: mapping of every `State` and age to `Shown`; e2e on the fixture with routed pages: a closed lift's cabins do not move between two frames, an open one's do; a refused page turns every badge off; car-park colours; unmatched items appear only in the panel).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all suites.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(live): open and closed lifts and pistes, car parks`.

### Task 6: Busyness as figures

**Files:**
- Create: `src/live/figures.ts`, `src/live/figureView.ts`
- Modify: `src/app.ts`, `src/quality.ts` (`figuresMax` 300 / 600 / 1,000), area labels
- Test: `tests/unit/live/figures.test.ts`, `tests/e2e/figures.spec.ts`

**Interfaces:**
- Consumes: `overlays.busyness.get()`, `LiveClient.busyness()`, piste centre lines and lift stations from the features, `StatusLayer.shown`.
- Produces:

```ts
// figures.ts — pure and deterministic: positions are a function of time, not of frames
export interface FigurePlan { pistes: { id: string; count: number }[]; queues: { liftId: string; count: number }[] }
export function planFigures(b: Busyness, max: number): FigurePlan;       // scaled so the total never exceeds max; a piste with any skiers gets at least 1
export function skierAt(piste: PisteLine, index: number, tSec: number, out: Vector3): void;   // runs down the line with its own speed and phase, sways across the width, loops
export function queueSpot(station: Vector3, bearing: number, index: number, out: Vector3): void;   // a tidy snake of spots before the lower station
```

Drawing rules:
- Skiers are small upright figures (one instanced draw, about 2 m tall, exaggerated to stay visible up to 3 km camera distance, fading out beyond 6 km), coloured in a few jacket colours, moving down open pistes at 6–14 m/s with gentle turns; none on closed pistes or where the piste has no snow in the snow frame. Queue figures stand in a snake before a lift's lower station and shuffle forward.
- Counts change by adding and removing figures over 20 s, never all at once.
- Each area's label carries its level in the core's words ("Garmisch-Classic · busy"), with "~" before it and the reason on the card when uncertain; "unknown" when there is no level. The card's first line is `BUSYNESS_LABEL`.
- Busyness follows the shown time (tomorrow at 11:00 shows the estimate for then).

- [ ] **Step 1: Write the failing tests.**

```ts
test('the plan never exceeds the cap and keeps every busy piste populated', () => {});
test('a skier stays on its piste and moves downhill', () => { /* over 600 s: distance to the centre line ≤ half width; height never rises more than 2 m between samples 1 s apart except at the loop */ });
test('positions depend on time only', () => { /* same t → same position; no state */ });
test('queue spots do not overlap and stay outside the station building', () => {});
// figures.spec.ts
test('busy shows more figures than quiet; closed shows none', async ({ page }) => {});
test('no figures on a bare piste', async ({ page }) => {});
test('budgets hold at very busy', async ({ page }) => { /* ≤ 2 extra draw calls */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all suites.** Expected: PASS.
- [ ] **Step 5: Look at it.** `.cache/review/4b-task-6`: classic and zugspitze at quiet, busy, very busy; a close-up of a queue; two frames 2 s apart.
- [ ] **Step 6: Commit** `feat(live): busyness drawn as skiers and queues`.

### Task 7: Layers sheet, live panel, webcams, credits

**Files:**
- Create: `src/ui/layersSheet.ts`, `src/ui/livePanel.ts`, `src/ui/webcamCard.ts`, `src/ui/liveText.ts`
- Modify: `src/ui/hud.ts` (layers button, live chip), `src/ui/settings.ts` ("Keep animating", credits), webcam markers in the label layer
- Test: `tests/unit/liveText.test.ts`, `tests/e2e/ui.spec.ts`

**Interfaces:**
- Consumes: `LiveClient`, `LiveSettings`, `WEBCAMS`, `webcamImageUrl`, `webcamPageUrl`, `WEBCAM_CREDIT`, the core's labels and credits.
- Produces: `liveText.ts` with every sentence as a pure function: `ageText(ms)`, `partLine(id, age)`, `liveChip(snapshot)`, `layerNote(key)`.

Behaviour:
- **Layers sheet** (button in the HUD): switches for Clouds, Rain and snow, Lifts and pistes, Busyness, Car parks, Webcams; each with one line of what it is ("Clouds: reconstructed from station reports", "Lifts and pistes: read from zugspitze.de", "Busyness: estimate, not a count"). Choices are remembered.
- **Live chip** in the HUD: nothing when all shown parts are fresh; otherwise the first notice. Tapping opens the **live panel**: one line per part with its age and state ("Rain radar · 4 min", "Lift status · unavailable"), the notices, the unmatched status items, and the credits of what is shown.
- **Webcams:** camera markers at the 18 cameras; a tap opens a card with the camera's name, the current picture (640 px, loaded by the card only while open, unmodified), "Open on foto-webcam.eu" and the credit. No picture loads before a tap.
- **Settings:** "Keep animating" (default off); credits gain the core's credit lines.
- System Back closes the sheet, the panel and the card.

- [ ] **Step 1: Write the failing tests** (every sentence; switches persist across a reload; status off removes the lines and stops requests; no webcam request before a tap; Back closes each).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all suites.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: layers sheet, live panel, webcam cards`.

### Task 8: Verification on the real map and the package

**Files:**
- Modify: `tests/e2e/review.spec.ts` (live scenes), `tools/android/verify-apk.sh`
- Test: `tests/e2e/realLive.spec.ts` (runs only with the real bake and network)

- [ ] **Step 1: One real round.** Against the real hosts, politely, once: every source reaches `fresh`; the names match (report the unmatched items); radar orientation checked against the station rows (`radarStationCheck`); report requests per host.
- [ ] **Step 2: Budgets and animation.** Three quality levels within budget on four presets with overcast, snowfall and "very busy"; after 2 minutes without touch the frame counter stops and advances once a minute; a touch resumes.
- [ ] **Step 3: Pictures.** `.cache/review/4b-task-8`: the real sky and radar now on four presets; the fixture's wet hour; a busy Saturday at 11:00 through the time control; night.
- [ ] **Step 4: Build the package** and verify it as in Stage 3B Task 9.
- [ ] **Step 5: Phone checklist.** Add: frame rate with clouds and snowfall, heat over 10 minutes, whether `zugspitze.de` and the DWD files arrive through the native route, radar position against the window on a wet day, the look of figures at arm's length.
- [ ] **Step 6: Commit** `test: live layers on the real map`.

## After the last task

Final whole-branch review, one fix wave, one scoped re-review; merge, rebuild the APK, send it with the pictures and the list of what could not be done (expected: clouds are a reconstruction; busyness is an estimate with untuned weights; radar scale unverified until the first wet day; publishing needs the operator's permission for the status pages and a read of the webcam and satellite terms).
