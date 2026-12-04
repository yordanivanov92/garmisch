# Garmisch 3D Map — Stage 2B: The Full Map in the App (app track) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the Stage 2 data into the full map: a quadtree terrain down to 2.5 m that neither cracks nor pops, real forest, pistes painted on the snow, tracks, roads, railway and ice, 3D lifts with moving cabins, LoD2 buildings with snowy roofs, crisp labels that thin themselves, tap cards, the three overlay hooks and attribution, all within the first plan's budgets.

**Architecture:** The terrain uses CDLOD. One shared grid mesh is drawn instanced for every selected quadtree node; heights come from a texture array of resident tiles; each vertex morphs smoothly towards the parent level's grid and heights. Selection, morph, cache and a CPU mirror of the vertex shader are pure, unit-tested modules. Every other layer (paint, forest, buildings, lifts, labels, picking, hooks) is a view module fed by `src/data/load.ts`, with its logic in a pure module beside it. A fixture generator writes a small map in the exact Plan 2A formats, so every task is built and tested before the real bake lands. Playwright checks pictures, gestures, labels, picks and budgets in headless Chromium.

**Tech Stack:** as the first plan (TypeScript, three.js 0.187, Vite 8, Vitest 5, `@playwright/test` 1.63.0, Node 22). No new npm packages.

**Spec:** `docs/superpowers/specs/2026-12-04-garmisch-3d-map-design.md`, `docs/superpowers/specs/2026-12-05-stages-2-to-4-addendum.md` (wins). Data formats: `src/data/formats.ts`, written by `docs/superpowers/plans/2026-12-05-stage-2a-map-data.md` (Plan 2A) Task 1. Conventions and carried-over constraints: `docs/superpowers/plans/2026-12-04-garmisch-3d-map-first-handover.md`.

**Scope:** Stage 2's second hand-over in the app: the pyramid terrain, OpenStreetMap pistes, lifts, huts, town, loipen, lakes, labels, tap cards, the labels setting, fine terrain, the three overlay hooks (empty), attribution, budgets and baselines. The data itself is Plan 2A.

**Execution:** Subagent-driven, implementer and reviewer on Opus 5.5 at high effort. Start after first-plan Task 9 (forest, HUD/settings/diagnostics, post-processing, visual baselines) and Plan 2A Task 1 are merged. Tasks run in order 1 → 12.

## Global Constraints

- **Everything in the first plan's Global Constraints stays in force:** no vertical exaggeration; offline; whole-frame budgets including the shadow pass — low 420 000 triangles / 70 draw calls, medium 1 050 000 / 105, high 2 100 000 / 150 — which already are the 70% share; shadow maps 1024 / 2048 / 4096; pixel caps 1.2 M / 2.5 M / 4 M; both orientations; readable at night; `still=1` renders on demand. The world frame is now UTM-based (Task 3): `x = E − originE`, `z = originN − N`, from `map.json`.
- **Track and files.** This is the app track, in the main checkout on `ccr-ef7e0eac-y5bbr4`. It writes `src/**` except `src/data/formats.ts`, `tests/**` except `tests/data/**`, `index.html`, `playwright.config.ts`, `vite.config.ts`, `vitest.config.ts`. It never writes `package.json`, `tools/` or `public/data/`, and it adds no npm packages. `src/data/formats.ts` is read-only (the contract; changing it needs both plans changed).
- **Data per task and merge gates.** Each task is developed and tested on fixtures. It is merged only after the Plan 2A task that produces its real data is merged, and then also passes on real data:

| Task | Plan 2A files it reads | Merge after 2A task |
|---|---|---|
| 1 Loaders, fixtures | `src/data/formats.ts` | 1 |
| 2 CDLOD maths | `terrain/index.json` (shape) | 1 |
| 3 World frame | `map.json`, `terrain/logic.bin` | 5 |
| 4 Terrain renderer | `terrain/index.json`, `terrain/{L}/*.bin` | 5 |
| 5 Ground paint | `features.json` (`paint`), `terrain/{0..2}/*.mask.zl` | 7 |
| 6 Forest | `trees/`, `landcover.zl` | 9 |
| 7 Buildings | `buildings/` | 8 |
| 8 Lifts, stations, huts | `features.json`, `buildings/index.json` (`matches`) | 8 |
| 9 Labels | `features.json` | 6 |
| 10 Picking, cards | `features.json`, masks | 7 |
| 11 Hooks, attribution | `attribution.json` | 10 |
| 12 Verification | everything | 10 |

- **Fixtures.** `tests/fixtures/makeFixtures.ts` writes a complete small map in the exact formats to `.cache/fixtures/map/` (regenerated when the generator's source hash changes; run by the Vitest and Playwright global setups). E2e tests use it through `open(page, params, { fixture: true })`, which routes `**/data/**` to that directory. Nothing binary is committed under `tests/`.
- **Budget shares.** `App.stats()` gains `parts: { terrain, trees, buildings, lifts }`: triangles each view submitted this frame, shadow pass included. Caps as shares of the triangle budget: terrain 40%, trees 25%, buildings 20%, lifts with stations and huts 8%. Draw calls are capped for the whole frame only.
- **Shadow casters** are separate meshes on three.js layer 1, which only the shadow camera renders. So the shadow pass draws what lies off screen, and the main pass does not pay for it.
- **Nothing janky.** These are defects: popping, cracks, z-fighting, floating or buried objects, shimmer or moiré, labels that overlap, clip or sit under controls, UI under display cut-outs. A task that changes the picture saves review screenshots (fixture and, once merged, real) to `test-results/review/`, looks at every one, and lists them. If `tests/e2e/visual.spec.ts` fails, it regenerates the baselines and looks at each before committing.
- **Tiles at run time.** A tile that fails to load is retried 3 times; then its parent level stays drawn and a `console.warn` is logged (e2e fails on `console.error` only). A file the app cannot start without gives the existing message "Map data could not be loaded."
- **Still mode** (`still=1`): no fades, cabins placed from the `time` parameter, and `TestApi.settle()` waits until everything the view needs is loaded.
- Commit after every task. No model names in commits or code.

## Review Focus

1. **Popping** when the camera moves or tiles arrive. → Task 2 `rendered height is continuous`, `new tiles fade in from the parent`; Task 4 `no pops on a zoom path`; Task 6 `trees fade, they do not pop`.
2. **Cracks** between detail levels, at detail-area edges, at the map edge. → Task 2 `shared edges match`; Task 4 `no cracks`.
3. **Floating or buried objects** on a surface that morphs. → Task 12 `objects sit on the drawn terrain`.
4. **Memory that grows without bound** on a long session. → Task 2 `cache never exceeds its cap`; Task 12 `three-area flight stays within caps`.
5. **Labels that collide, clip or hide under the HUD; taps that pick the wrong thing.** → Task 9 `labels never overlap or clip`; Task 10 `tap opens the right card`; Task 12 real-data versions.

---

## File Structure

```
src/data/formats.ts            (Plan 2A, read-only) the contract
src/data/load.ts               loaders and parsers for every Plan 2A file; DataError
src/geo/utm.ts                 ETRS89 / UTM 32N
src/geo/projection.ts          Projection on map.json (UTM); MapMeta re-exported from formats
src/terrain/cdlod.ts           node selection, morph, renderedHeightAt (pure)
src/terrain/tileCache.ts       resident tiles, LRU, capacity, loading queue (pure)
src/terrain/terrainRenderer.ts instanced CDLOD meshes, texture arrays, base floor
src/terrain/cdlodShader.ts     shared vertex code for colour and depth materials
src/terrain/terrainMaterial.ts snow and rock look on the pyramid; paint; far tints
src/terrain/paint.ts           paint colours and the paint-info texture (pure)
src/forest/forestView.ts  src/forest/thinning.ts
src/buildings/buildingView.ts  src/buildings/buildingMaterial.ts  src/buildings/lod.ts
src/lifts/cable.ts  src/lifts/carriers.ts  src/lifts/models.ts  src/lifts/liftView.ts
src/labels/labelModel.ts  src/labels/labelView.ts
src/pick/pick.ts  src/ui/card.ts
src/overlays/hooks.ts  src/overlays/overlays.ts
tests/fixtures/makeFixtures.ts  tests/fixtures/serve.ts
tests/unit/globalSetup.ts  tests/e2e/globalSetup.ts
removed: src/terrain/tiles.ts, src/terrain/terrainView.ts, src/forest/placement.ts and their unit tests, tests/unit/terrainData.test.ts
```

---

### Task 1: Data loaders and the fixture map

**Files:**
- Create: `src/data/load.ts`, `tests/fixtures/makeFixtures.ts`, `tests/fixtures/serve.ts`, `tests/unit/globalSetup.ts`, `tests/e2e/globalSetup.ts`
- Modify: `vitest.config.ts` and `playwright.config.ts` (global setups), `tests/e2e/helpers.ts` (`open(page, params, opts?: { fixture?: boolean })`), `src/app.ts` (`DataError` moves to `load.ts` and is re-exported)
- Test: `tests/unit/load.test.ts`, `tests/unit/fixtures.test.ts`

**Interfaces:**
- Consumes: every type and constant in `src/data/formats.ts`.
- Produces:

```ts
export class DataError extends Error {}
export type Fetcher = (path: string) => Promise<Response>;          // default: fetch; tests pass a file reader
export interface CoreData { meta: MapMeta; logic: Uint16Array; terrain: TerrainIndex }
export function loadCore(base?: string, get?: Fetcher): Promise<CoreData>;     // map.json, terrain/logic.bin, terrain/index.json
export function loadFeatures(base?: string, get?: Fetcher): Promise<MapFeatures>;
export function loadBuildingIndex(base?: string, get?: Fetcher): Promise<BuildingIndex>;
export function loadTreeIndex(base?: string, get?: Fetcher): Promise<TreeIndex>;
export function loadLandcover(meta: MapMeta, base?: string, get?: Fetcher): Promise<Uint8Array>;   // W*H*2
export function loadAttribution(base?: string, get?: Fetcher): Promise<Attribution>;
export function fetchTerrainTile(level: number, tx: number, tz: number, base?: string, get?: Fetcher): Promise<Uint16Array>; // TILE_SAMPLES²
export function fetchMaskTile(level: number, tx: number, tz: number, base?: string, get?: Fetcher): Promise<Uint8Array>;     // MASK_SAMPLES² * 4
export function fetchBuildingChunk(key: string, base?: string, get?: Fetcher): Promise<BuildingChunk>;
export function fetchTreeChunk(key: string, base?: string, get?: Fetcher): Promise<TreeChunk>;
export function parseBuildingChunk(key: string, buf: ArrayBuffer): BuildingChunk;
export function parseTreeChunk(key: string, buf: ArrayBuffer): TreeChunk;
export interface BuildingLod { position: Float32Array; normal: Float32Array; part: Uint8Array; building: Uint16Array; index: Uint32Array }
export interface BuildingChunk { key: string; count: number; near: BuildingLod; far: BuildingLod; flags: Uint16Array }
export interface TreeChunk { key: string; count: number; data: Float32Array }   // 5 floats per tree in stored order: x, y, z, height, yaw (rad)
export function inflate(bytes: ArrayBuffer): Promise<Uint8Array>;               // DecompressionStream('deflate')
// tests/fixtures/makeFixtures.ts
export const FIXTURE: { dir: '.cache/fixtures/map'; W: 512; H: 512; mPerPx: 10; originE: 655600; originN: 5258000;
  detail: { name: 'classic'; l2: [1, 1, 2, 2] }; tileCounts: [1, 4, 16, 16] };
export function fixtureHeight(x: number, z: number): number;      // the analytic terrain
export function levelNoise(level: number, x: number, z: number): number;   // deterministic, |·| ≤ 4 m, so levels differ by ≤ 8 m
export const FIXTURE_VIEWS: Record<'overview' | 'peak' | 'kandaharTop' | 'village', CameraState>;
export function makeFixtureMap(dir?: string): void;
```

Every parser checks its format string, magic, version and exact byte lengths, and throws `DataError` naming the file and the broken rule.

Fixture map, exact (world metres; the map spans ±2560):
- **Terrain:** `fixtureHeight = 1100 + 700·exp(−((x−800)² + (z+600)²)/1e6) + 30·sin(x/170)·cos(z/230) + ridge`, where the ridge adds `120·max(0, 1 − |x+1200|/100)` for −2000 ≤ z ≤ 1500; inside 260 m of (−1500, 1500) the value is `min(h, 1050)`. Level L samples = `fixtureHeight + levelNoise(L)`. Lake flat at 1050 within 220 m.
- **Features:** pistes "Fixture Kandahar" (advanced, line through (700, −450), (300, 200), (0, 800), (−250, 1300), three segments, width 25), "Fixture Red Area" (intermediate, 300 × 150 m area centred (1200, 200)), "Fixture Blue" (easy, (900, −300) → (1500, 900)); nordic "Fixture Loipe" (classic, z = −2000, x −2200 → −200); lifts "Fixture Gondola" (gondola, (−200, 1200) → (760, −540), three OSM pylons at quarter points) and "Fixture Chair" (chair_lift, (300, 900) → (1000, 200), stand-ins every 120 m); stations at their ends; pois "Fixture Hut" (alpine_hut, (780, −500)) and "Fixture Restaurant" (restaurant, (−160, 1160)); peaks "Fixture Peak" ((800, −600), ele 1800, rank 1) and "Fixture Ridge" ((−1200, 0), rank 2); place "Fixture Village" ((−1800, −1800), village); car park "Fixture Parking" (60 × 40 m at (−300, 1350)); water "Fixture Lake" ((−1500, 1500), level 1050); a road_major at x = −2300 and a railway at x = 2300, both running north–south. Heights from the finest fixture level; paint table as Plan 2A Task 6.
- **Masks** for levels 0–2, by Plan 2A Task 7's rules (brute force). **Buildings:** chunk `0_0` holds 12 village houses (10 × 12 m, gable roof, ridge 9 m); chunk `2_1` holds the hut's building, highlighted, matched to `poi:fixture-hut`. **Trees** on a 15 m jittered grid where 1150 < y < 1600, slope < 35° and nothing is painted or built. **Land cover** consistent with the trees and buildings. **Attribution** has the three Plan 2A lines.

- [ ] **Step 1: Write the failing tests.**

```ts
// load.test.ts (fixture, read through a file Fetcher)
test('fixture core loads', async () => { /* meta.W 512; logic length 512*512; terrain.tiles.length 37 */ });
test('broken files are DataErrors', async () => { /* 404 map.json; wrong format string; logic 2 bytes short; tile length ≠ 259²·2;
  mask inflating to ≠ 258²·4; building chunk with bad magic -> each rejects with DataError */ });
test('building and tree chunks parse', async () => { /* counts equal the indexes; positions inside chunk ± 384 m; |normal| ≈ 1; parts ∈ {0,1} */ });
// fixtures.test.ts
test('generator is deterministic', () => { /* two runs into temp dirs: identical sha-256 for every file */ });
test('fixture obeys the contract', () => { /* aprons equal neighbours on 5 pairs; paint ids < paint.length; 16 level-3 tiles exactly */ });
```
- [ ] **Step 2: Run `npm test`.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test && npm run build`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: data loaders and a fixture map in the stage 2 formats`.

### Task 2: CDLOD selection, morph and tile cache (pure)

**Files:**
- Create: `src/terrain/cdlod.ts`, `src/terrain/tileCache.ts`
- Test: `tests/unit/cdlod.test.ts`, `tests/unit/tileCache.test.ts`

**Interfaces:**
- Consumes: `TerrainIndex`, `MapMeta`, `TILE_SAMPLES`, `levelSpacing`, `tileSize`; the fixture.
- Produces:

```ts
export const RENDER_LEVELS = 6;            // render levels 0..5; a level-n node is NODE0 / 2**n metres square
export const NODE0 = 5120;                 // = tileSize(0); level-0 nodes are the level-0 data tiles
export const MORPH_START = 0.7;            // morph runs over the outer 30% of a level's range
export const FADE_SECONDS = 0.5;
export const dataLevelFor = (n: number): number => Math.min(3, Math.max(0, n - 2));
export const maskLevelFor = (n: number): number => Math.min(n, 2);
export function lodRanges(lodD0: number): number[];   // [lodD0·32, lodD0·16, lodD0·8, lodD0·4, lodD0·2, lodD0] for n = 0..5
export interface TileRef { level: number; tx: number; tz: number }
export interface NodeSel { n: number; ix: number; iz: number; x0: number; z0: number; size: number;
  data: TileRef; parentData: TileRef; mask: TileRef | null; parentMask: TileRef | null;
  edgeMorph: [number, number, number, number];  // N, E, S, W: 1 where the neighbour is coarser for lack of data
  mapEdge: number;                              // bits N 1, E 2, S 4, W 8: sides on the map boundary (skirt to the floor)
  bornAt: number }                              // time the node first became drawable; −Infinity in still mode
export interface Selection { nodes: NodeSel[]; wanted: TileRef[]; layersNeeded: number }   // wanted: missing tiles, nearest first
export interface SelectInput { index: TerrainIndex; meta: MapMeta; eye: { x: number; y: number; z: number };
  inFrustum(min: [number, number, number], max: [number, number, number]): boolean;
  lodD0: number; resident(ref: TileRef): boolean; capacity: number; now: number; still: boolean }
export function selectNodes(input: SelectInput, previous?: Selection): Selection;
export function vertexMorph(node: NodeSel, x: number, z: number, eye: { x: number; y: number; z: number },
  ranges: number[], gridCells: number, now: number): number;   // max(distance morph, data-edge morph, 1 − (now − bornAt)/FADE_SECONDS)
export function renderedHeightAt(sel: Selection, x: number, z: number, eye: { x: number; y: number; z: number }, ranges: number[],
  gridCells: number, now: number, tile: (ref: TileRef) => Uint16Array | null): number;   // CPU mirror of the vertex shader, same triangle split
// tileCache.ts
export class TileCache<T> {
  constructor(capacity: number, load: (ref: TileRef) => Promise<T>, opts: { pinned: TileRef[]; concurrency: number });
  get(ref: TileRef): T | null; resident(ref: TileRef): boolean; slotOf(ref: TileRef): number;   // slot = texture-array layer
  request(refs: TileRef[]): void;          // replaces the wish list; loads nearest-first, `concurrency` at a time
  retain(refs: TileRef[]): void;           // in use this frame: not evictable
  onLoaded(cb: (ref: TileRef, value: T, slot: number) => void): void;
  stats(): { resident: number; capacity: number; pending: number; failed: number };
  whenIdle(): Promise<void>; clear(): void;
}
```

Rules:
- A node splits when the eye is within `ranges[n+1]` of its box, and its four children's data and parent data are resident, and the layers stay within `capacity`. Otherwise it is drawn whole.
- Distance morph `m = clamp((d − MORPH_START·R_n) / ((1 − MORPH_START)·R_n), 0, 1)`, where `d` is the eye-to-vertex distance and `R_n = ranges[n]`. At `m = 1` odd grid vertices sit on their even neighbours (the parent's grid), and heights equal `parentData`'s bilinear height there.
- Height = `mix(h(data), h(parentData), m)`, each bilinear from its tile. Pinned tiles: all level-0 tiles.
- Data-edge morph: within one node width of a side where finer data stops, `edgeMorph` ramps the morph to 1 at that side.

- [ ] **Step 1: Write the failing tests** (fixture index and tiles; 40 seeded eyes, including outside the map, at 50 m and 20 km heights):

```ts
test('lodRanges', () => { expect(lodRanges(480)).toEqual([15360, 7680, 3840, 1920, 960, 480]); });
test('selection covers the map exactly once', () => { /* Σ node areas = map area; no two nodes overlap */ });
test('neighbours differ by at most one level', () => {});
test('shared edges match', () => { /* every adjacent pair, 33 points on the shared edge: surface evaluated from either node differs ≤ 0.001 m */ });
test('no level 5 without level-3 data', () => { /* eye over the fixture outside the detail area: no n = 5; inside: some n = 5 at 300 m */ });
test('rendered height is continuous', () => { /* eye flies from 6 km to 300 m towards a point in 0.5% distance steps, all tiles resident:
  at 200 points per step |Δh| ≤ 0.25 m */ });
test('new tiles fade in from the parent', () => { /* child tile becomes resident at now = t: at t the rendered heights equal those with the
  child absent (± 0.001); at t + FADE_SECONDS they equal the distance-morph surface */ });
test('still mode has no fades', () => {});
test('cache never exceeds its cap', () => { /* capacity 12: layersNeeded ≤ 12, coverage still complete, wanted sorted by distance */ });
test('far views stay coarse', () => { /* lodD0 480, eye 16 km away: no node finer than n = 2 */ });
// tileCache.test.ts
test('LRU eviction spares retained and pinned', () => {}); test('never more resident than capacity', () => {});
test('failed loads retry 3 times then count as failed', () => {}); test('concurrency respected; whenIdle resolves', () => {});
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: CDLOD selection, morph and tile cache`.

### Task 3: World frame and logic heightfield on the baked data

**Files:**
- Create: `src/geo/utm.ts`
- Modify: `src/geo/projection.ts` (MapMeta from `formats.ts`, UTM), `src/app.ts` (`loadCore`; `Heightfield` on the logic grid), the first-plan forest files where they assume the 1536 × 1792 grid, `tests/unit/projection.test.ts`, `tests/unit/terrain.ts` (reads `public/data/map.json` and `terrain/logic.bin`), `tests/unit/placement.test.ts` (sizes), `tests/e2e/failure.spec.ts` (routes `**/data/map.json`, `**/data/terrain/logic.bin`)
- Delete: `tests/unit/terrainData.test.ts` (terrain facts now live in Plan 2A's `tests/data/terrain.test.ts`)
- Test: the files above, plus all existing unit and e2e tests

**Interfaces:**
- Consumes: `MapMeta`; `loadCore`.
- Produces: `toUtm` / `fromUtm` (same signatures and reference values as Plan 2A Task 1). `Projection` keeps its API (`sizeX = W·mPerPx`, `sizeZ = H·mPerPx`, `toWorld(lat, lon)`, `toLatLon(x, z)`) but works in UTM: `x = E − originE`, `z = originN − N`. `Heightfield` is unchanged. Until Task 4 replaces it, the old `TerrainView` draws a 2 × 2-averaged copy of the logic grid (1024 × 1280 at 20 m, 20 tiles), so the draw-call budgets hold. Wherever first-plan forest code assumed 384 × 448 density cells, it now uses `ceil(size / 52)` per axis (394 × 493).

- [ ] **Step 1: Write the failing tests.**

```ts
// projection.test.ts (real map.json)
test('UTM reference points', () => { /* toUtm(47.42112, 10.98526) = (649738.053, 5253873.946) ± 0.01; toWorld of the same = (−6501.947, 5926.054) ± 0.01 */ });
test('corners', () => { /* toLatLon(−10240, −12800) -> toUtm = (646000, 5272600) ± 0.01; sizeX 20480, sizeZ 25600 */ });
test('round trip and axes', () => { /* 10 000 seeded points < 1e-6 m; north is −z, east is +x */ });
```
- [ ] **Step 2: Run `npm test`.** Expected: FAIL.
- [ ] **Step 3: Implement**; update the tests listed above.
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS, including the camera fuzz and Höllental gorge tests on the new heightfield and every budget test.
- [ ] **Step 5: Save review screenshots** of the four presets and look at them.
- [ ] **Step 6: Commit** `feat: UTM world frame and the 10 m logic heightfield`.

### Task 4: Quadtree terrain renderer

**Files:**
- Create: `src/terrain/terrainRenderer.ts`, `src/terrain/cdlodShader.ts`
- Modify: `src/terrain/terrainMaterial.ts`, `src/app.ts`, `src/testApi.ts`, `src/quality.ts`, `src/main.ts` (`debug=cracks`), `tests/e2e/helpers.ts` (`open` awaits `settle()`)
- Delete: `src/terrain/terrainView.ts`, `src/terrain/tiles.ts`, `tests/unit/tiles.test.ts`, `tests/unit/terrainView.test.ts`
- Test: `tests/unit/quality.test.ts`, `tests/unit/terrainBudget.test.ts`, `tests/e2e/terrain.spec.ts`; re-run `smoke`, `failure`, `budgets`, `visual`

**Interfaces:**
- Consumes: Task 2; `fetchTerrainTile`; `CoreData`.
- Produces:

```ts
// quality.ts additions (lodD0 is now the range of render level 5)
interface QualityPreset { terrainGrid: 32 | 64; terrainLayers: number; maskLayers: number; /* existing fields */ }
// starting values low / medium / high: terrainGrid 32 / 64 / 64; lodD0 400 / 520 / 760; terrainLayers 96 / 160 / 256; maskLayers 32 / 48 / 64
export class TerrainRenderer {
  constructor(core: CoreData, quality: Quality, still: boolean);
  readonly object: THREE.Group;                       // main mesh (layer 0), shadow caster mesh (layer 1), base floor
  update(camera: THREE.Camera, shadowCamera: THREE.Camera | null, now: number): { triangles: number; nodes: number };
  setQuality(q: Quality): void; whenSettled(): Promise<void>; restoreAfterContextLoss(): void;
  stats(): { nodes: number; perLevel: number[]; layersUsed: number; layersCap: number; pending: number; failed: number };
  heightAt(x: number, z: number): number;             // renderedHeightAt for the current selection
  dispose(): void;
}
// TestApi additions
settle(): Promise<void>;                               // terrain (later: every view) has nothing pending, no fade running
terrainStats(): ReturnType<TerrainRenderer['stats']>;
heightAt(x: number, z: number): number;
project(x: number, y: number, z: number): { x: number; y: number; visible: boolean };   // CSS pixels
// App.stats() gains parts: { terrain: number; trees: number; buildings: number; lifts: number }
```

GPU layout:
- Heights: `DataArrayTexture` R16UI, 259 × 259 × `terrainLayers`, one layer per resident tile, updated per layer with `addLayerUpdate`.
- Normals: RG8 array of the same size, computed on load from the apron samples.
- Whole-map RGBA8 texture on the logic grid: R = sky openness (the first plan's near/wide local-mean rule); G and B are left for land cover (Task 6).
- The vertex shader reads heights with `texelFetch` and does its own bilinear blend, then applies `vertexMorph` exactly as `cdlod.ts` does.
- Per-instance attributes: node (x0, z0, size, n), layers (data, parent, mask, parent mask), uv offsets, flags (edgeMorph bits, mapEdge bits, bornAt).
- The grid carries one ring of skirt vertices. On `mapEdge` sides they drop to `minElev − 1000` and become the diorama wall, coloured like the first plan's base walls. Elsewhere they collapse onto the edge. A floor quad closes the bottom.
- The colour material (snow, rock, strata, openness, as the first plan) and the depth material share `cdlodShader.ts`.
- The shadow caster mesh uses `selectNodes` with the shadow camera's frustum and the main eye, and only resident tiles.
- After context restore, every resident layer is uploaded again from the CPU copies the cache keeps.
- `debug=cracks`: clear colour `#ff00ff`, no sky dome, no fog, no floor.

- [ ] **Step 1: Write the failing tests.**

```ts
// terrainBudget.test.ts (real data, CPU only)
test('terrain within 40% of the triangle budget', () => { /* every preset × quality × orientation, sun at every hour on the solstices:
  (main + shadow nodes) × (2·grid² + 8·grid) ≤ 0.4 × budget */ });
// quality.test.ts: new fields present; terrainLayers ≥ 60; budgets unchanged
// terrain.spec.ts
test('no cracks', async ({ page }) => { /* fixture and real, debug=cracks: tilt 60° and 88° × distances 400, 1500, 5000 m × targets on a detail-area
  corner and inside; settle; lower 60% of the screenshot has 0 pixels with R > 200, G < 60, B > 200 */ });
test('no pops on a zoom path', async ({ page }) => { /* real, classic: 30 geometric steps 6000 -> 400 m, settle each; mean |ΔRGB| of consecutive
  frames (lower 60%): max ≤ 2.5 × median and ≤ 12/255 */ });
test('stays within its layers', async ({ page }) => { /* quality low, visit the 4 presets twice: layersUsed ≤ layersCap; overview has no level-3 tile resident */ });
test('detail where it matters', async ({ page }) => { /* camera 600 m from the Alpspitze summit (47.42934 N 11.04764 E): perLevel[5] > 0;
  max of heightAt within 20 m of the summit is 2628 ± 3 */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Tune `lodD0` and `terrainGrid` (not the budgets) until `terrainBudget` and the `budgets` e2e tests pass. The selection tests in Task 2 set how low `lodD0` may go.
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS, including `failure.spec.ts` "recovers from a lost graphics context".
- [ ] **Step 5: Review screenshots** of the four presets plus a 600 m close-up of the Alpspitze, both orientations. Regenerate the visual baselines and look at them.
- [ ] **Step 6: Commit** `feat: quadtree terrain with smooth level blending`.

### Task 5: Ground paint — pistes, tracks, roads, railway, ice, river, car parks

**Files:**
- Create: `src/terrain/paint.ts`
- Modify: `src/terrain/terrainMaterial.ts`, `src/terrain/terrainRenderer.ts` (mask cache and arrays), `src/app.ts` (`loadFeatures`)
- Test: `tests/unit/paint.test.ts`, `tests/e2e/paint.spec.ts`

**Interfaces:**
- Consumes: `fetchMaskTile`, `MapFeatures.paint`, `segments`, `maskLevelFor`, `NodeSel.mask` / `parentMask`.
- Produces:

```ts
export const PAINT_COLOURS = { groomed: '#f9fcff', nordic: '#c8dcef', road: '#8d949c', railway: '#5b5552', ice: '#d4e8f3',
  river: '#2f4b5c', parking: '#a7adb4',
  edge: { novice: '#2b6fd6', easy: '#2b6fd6', intermediate: '#d63a34', advanced: '#1d1f24', expert: '#1d1f24', freeride: '#e8891c', unknown: '#8a96a8' } } as const;
export const EDGE_BAND_M = 1.6;          // difficulty-coloured band inside a piste's outer edge
export const KIND_CODE: Record<PaintKind, number>; export const DIFFICULTY_CODE: Record<Difficulty, number>;
export function paintInfo(f: MapFeatures): { width: 1024; height: number; data: Uint8Array };
  // RGBA8 per paint id: R kind code, G difficulty code, B flags (1 groomed, 2 snowmaking, 4 area), A highlight (0; Task 10 sets 255)
```

Shader rules:
- Ids come from `texelFetch` (`R + 256·G`); distances from bilinear samples of B (snow) and A (infrastructure): `d = (byte − SDF_ZERO) · SDF_UNIT` metres, positive inside.
- Coverage = `smoothstep(−w, w, d)` with `w = fwidth(d)`.
- Groomed pistes: `groomed` colour with corduroy stripes across the fall line (0.45 m period), faded to nothing once a pixel covers more than 0.15 m.
- Edge band: `d ∈ [0, EDGE_BAND_M]` in the difficulty colour; freeride dashed 6 m on, 4 m off.
- Nordic: two 0.12 m grooves 0.55 m either side of the centreline (centreline at `d = 2 m`) for classic; a brushed lane for skating.
- Roads: grey with a lighter 0.8 m snow-bank fringe. Railway: two dark rails. Lakes: ice with faint cracks and drifted snow. River: a dark ribbon with frosted edges. Parking: grey with faint bays.
- Where `maskLevelFor(n) ≠ maskLevelFor(n − 1)`, both masks are sampled and blended with the vertex morph.

- [ ] **Step 1: Write the failing tests.**

```ts
// paint.test.ts
test('paint info encodes the fixture table', () => { /* Kandahar segments: kind piste, difficulty advanced, flag groomed; Red Area flag area */ });
test('edges stand out from snow', () => { /* WCAG contrast of each edge colour against groomed ≥ 3 (freeride ≥ 2) */ });
// paint.spec.ts (fixture, FIXTURE_VIEWS.kandaharTop, noon)
test('pistes are painted', async ({ page }) => { /* project Kandahar centreline points: luma > 215; points 0.8 m inside its edge: luma < 90;
  Red Area edge: R − G > 60 */ });
test('ice, road and railway', async ({ page }) => { /* lake centre B > R + 8; road centre luma 110–180 with |R − B| < 25; rail pixels darker than road */ });
test('no shimmer far away', async ({ page }) => { /* overview: luma standard deviation in a 64 × 64 patch over a groomed area < 6 */ });
test('paint adds no draw calls', async ({ page }) => { /* stats().calls equal with and without features loaded */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS.
- [ ] **Step 5: Review screenshots:** a piste close-up (300 m), Eibsee, the town and the Farchant tracks (real data once merged). Regenerate baselines and look at them.
- [ ] **Step 6: Commit** `feat: pistes, tracks, roads, rail and ice painted on the snow`.

### Task 6: Forest from the real outlines

**Files:**
- Create: `src/forest/thinning.ts`
- Modify: `src/forest/forestView.ts` (baked chunks, one instanced mesh plus a shadow caster), `src/terrain/terrainMaterial.ts` (far forest and built-up tint from land cover), `src/terrain/terrainRenderer.ts` (G and B of the whole-map texture), `src/app.ts`, `src/quality.ts` (retune `treeCap`, `treeDistance`)
- Delete: `src/forest/placement.ts`, `tests/unit/placement.test.ts`
- Test: `tests/unit/thinning.test.ts`, `tests/e2e/forest.spec.ts`

**Interfaces:**
- Consumes: `loadTreeIndex`, `fetchTreeChunk`, `loadLandcover`.
- Produces:

```ts
export function chunkShare(distance: number, treeDistance: number): number;   // 1 within 0.6·treeDistance, smoothstep to 0 at treeDistance
export function treeOpacity(rank: number, count: number, share: number): number;
  // screen-door opacity: 1 when rank < (share − 0.1)·count, 0 when rank ≥ share·count, linear between
export function chooseChunks(index: TreeIndex, eye: { x: number; z: number }, treeDistance: number, treeCap: number):
  { key: string; take: number }[];   // nearest first; take = ceil(count·share); Σ take ≤ treeCap
```

The tree model is the first plan's (≤ 18 triangles, white tips). Instance slots are reused chunk by chunk, so a moving camera never rebuilds the whole buffer. The far tint darkens ground by land-cover forest × (1 − the local tree share), so trees fading out and tint fading in add up to a constant look. Built-up land cover gives distant town ground a faint roof-grey speckle wherever buildings are not drawn.

- [ ] **Step 1: Write the failing tests.**

```ts
test('chunkShare is continuous and monotone', () => {}); test('Σ take ≤ cap, nearest first', () => {});
test('treeOpacity is continuous in share', () => { /* steps of 0.001 in share change any tree's opacity by ≤ 0.011 */ });
// forest.spec.ts (fixture, then real)
test('trees stand where the data puts them', async ({ page }) => { /* parts.trees > 0 at FIXTURE_VIEWS.overview; a sample of instance
  matrices equals the baked x, y, z */ });
test('trees fade, they do not pop', async ({ page }) => { /* 20 steps of 3% distance around treeDistance: frame diff max ≤ 2.5 × median */ });
test('trees within 25% of the budget', async ({ page }) => { /* every preset and quality */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS, budgets included.
- [ ] **Step 5: Review screenshots** and baselines, as in Task 5.
- [ ] **Step 6: Commit** `feat: forest from real outlines with baked trees`.

### Task 7: Buildings with snowy roofs

**Files:**
- Create: `src/buildings/buildingView.ts`, `src/buildings/buildingMaterial.ts`, `src/buildings/lod.ts`
- Modify: `src/app.ts`, `src/quality.ts` (`buildingNear`, `buildingFar`: 1200 / 2000 / 3500 m and 3500 / 6000 / 10 000 m)
- Test: `tests/unit/buildingLod.test.ts`, `tests/e2e/buildings.spec.ts`

**Interfaces:**
- Consumes: `loadBuildingIndex`, `fetchBuildingChunk`.
- Produces:

```ts
export interface BuildingLodChoice { key: string; near: number; far: number }   // screen-door opacities 0..1
export function chooseBuildingLods(index: BuildingIndex, eye: { x: number; z: number }, near: number, far: number): BuildingLodChoice[];
  // chunk distance d to its box: near = 1 below 0.85·near, linear to 0 at near; far = 1 − near up to 0.85·far, linear to 0 at far
```

Drawing: one `BatchedMesh` for near chunks, one for far, and one near caster on layer 1, so at most 4 draw calls; chunks are added and removed as they come into range.
- Roof faces with `ny` > 0.42 are snow `#f4f8fc`; steeper roof faces are tiles `#6e4b3c`.
- Walls take a colour by building index hash from `#f2ede4`, `#ebe1cf`, `#dccbb0`, `#cdb796`.
- Highlighted buildings (flag bit 0) get warm wood walls `#b57a4a`.
- At night, wall fragments show windows: 1.2 × 1.0 m, every 3 m along, 2.8 m per floor, 40% lit by hash, emissive `#ffcf7a`.
- Opacity < 1 uses a 4 × 4 Bayer screen-door pattern that is stable from frame to frame.

- [ ] **Step 1: Write the failing tests.**

```ts
test('near and far cross-fade without a gap', () => { /* for d in 0..far step 1 m: near + far ≥ 1 until 0.85·far, both continuous */ });
// buildings.spec.ts (fixture, then real)
test('village is drawn', async ({ page }) => { /* FIXTURE_VIEWS.village: parts.buildings > 0; calls added ≤ 4 */ });
test('windows light up at night', async ({ page }) => { /* 22:00: ≥ 30 pixels with R > 200, G > 150, B < 140 in the village box; noon: 0 */ });
test('buildings within 20% of the budget', async ({ page }) => { /* every preset and quality, real data */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS.
- [ ] **Step 5: Review screenshots** of Garmisch town at 1500 m by day and by night, and baselines.
- [ ] **Step 6: Commit** `feat: LoD2 buildings with snowy roofs and night windows`.

### Task 8: Lifts, stations and huts

**Files:**
- Create: `src/lifts/cable.ts`, `src/lifts/carriers.ts`, `src/lifts/models.ts`, `src/lifts/liftView.ts`
- Modify: `src/app.ts`
- Test: `tests/unit/cable.test.ts`, `tests/unit/carriers.test.ts`, `tests/e2e/lifts.spec.ts`

**Interfaces:**
- Consumes: `MapFeatures.lifts`, `stations`, `pois`; `BuildingIndex.matches`; `CABLE_SAG`.
- Produces:

```ts
export const TRACK_HALF_GAUGE: Record<LiftType, number>;   // cable_car 3, gondola 3, mixed_lift 3, chair_lift 2.5, others 0
export function cablePoints(lift: Lift, side: 1 | -1, stepM?: number): Float32Array;
  // xyz through every support top, offset side·gauge sideways; between supports a parabola sagging CABLE_SAG[type]·span at mid-span; default step 5 m
export const SPEED: Record<LiftType, number>;              // m/s: cable_car 8, gondola 5, mixed_lift 5, chair_lift 4, drag types 3, rope_tow 2, magic_carpet 1, funicular 8
export const SPACING: Record<LiftType, number>;            // m: gondola 60, mixed_lift 45, chair_lift 22, drag types 15; cable_car and funicular 0 (two cars)
export interface Carrier { x: number; y: number; z: number; yaw: number; kind: 'cabin_large' | 'cabin' | 'chair' | 'tbar' }
export function carriersAt(lift: Lift, secondsOfDay: number): Carrier[];
  // circulating lifts: evenly spaced on the up and down tracks, moving at SPEED; cable cars and funiculars: two cars shuttling
  // with period 2·(length/SPEED + 60 s); hanger below the cable: cabin_large 6 m, cabin 4 m, chair 3 m, tbar 1.5 m
```

Models (instanced, flat-shaded, snow on top faces):
- pylon ≤ 28 triangles, scaled to `topY − groundY + 1` and sunk 1 m;
- large cabin ≤ 48; cabin ≤ 40; chair ≤ 24; T-bar ≤ 8;
- station ≤ 80, aligned with the line, drawn only where the station has no building match;
- chalet ≤ 60 with a snowy roof and lit windows at night, drawn for each hut or restaurant without a building match.

Cables are screen-aligned ribbons at least 1.25 px wide, all in one draw call; they cast no shadow. The whole view uses ≤ 10 draw calls.

- [ ] **Step 1: Write the failing tests.**

```ts
test('cable passes through every support top', () => {}); test('sag is CABLE_SAG × span at mid-span and never upwards', () => {});
test('carriers are deterministic and evenly spaced', () => { /* count = floor(loop length / SPACING); same t, same result */ });
test('cable cars shuttle', () => { /* at t = 0 the cars are at the two stations; at half period they have swapped */ });
// lifts.spec.ts (fixture, then real)
test('lifts are drawn and move', async ({ page }) => { /* time 10:00:00 vs 10:00:10: screenshots along the gondola differ; same time twice: identical */ });
test('unmatched huts get a chalet, matched ones do not', async ({ page }) => { /* fixture: Fixture Restaurant has a chalet instance, Fixture Hut none */ });
test('lifts within 8% of the budget', async ({ page }) => {});
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS.
- [ ] **Step 5: Review screenshots:** the Zugspitze cable car pylon from 800 m, a Classic chairlift at 400 m, a hut at night.
- [ ] **Step 6: Commit** `feat: 3D lifts with moving cabins, stations and huts`.

### Task 9: Labels and the labels setting

**Files:**
- Create: `src/labels/labelModel.ts`, `src/labels/labelView.ts`
- Modify: `index.html` (`#labels` layer between the canvas and the HUD), `src/ui/settings.ts` (`#labels-toggle` "Labels", checked by default, saved to `localStorage['garmisch.labels']` as `on` / `off`), `src/ui/styles.css`, `src/app.ts`, `src/testApi.ts`
- Test: `tests/unit/labelModel.test.ts`, `tests/e2e/labels.spec.ts`

**Interfaces:**
- Consumes: `MapFeatures`, `Heightfield` (occlusion), `TestApi.project`.
- Produces:

```ts
export type LabelKind = 'peak' | 'place' | 'lift' | 'piste' | 'hut' | 'lake' | 'parking';
export interface LabelCandidate { id: string; kind: LabelKind; text: string; x: number; y: number; z: number; priority: number; maxDistance: number }
export function labelCandidates(f: MapFeatures): LabelCandidate[];
export interface PlacedLabel { id: string; kind: LabelKind; text: string; x: number; y: number; w: number; h: number }   // CSS px box
export function placeLabels(c: LabelCandidate[], o: { project(x: number, y: number, z: number): { x: number; y: number; visible: boolean };
  distance(x: number, y: number, z: number): number; occluded(x: number, y: number, z: number): boolean;
  measure(text: string, kind: LabelKind): { w: number; h: number }; width: number; height: number;
  safe: { top: number; right: number; bottom: number; left: number }; obstacles: { x: number; y: number; w: number; h: number }[]; max: number }): PlacedLabel[];
// TestApi additions
labels(): PlacedLabel[]; setLabels(on: boolean): void;
```

Rules:
- Text: peaks "{name} {ele or rounded y} m"; places, lifts, pistes, huts, lakes by name; car parks "P {name}" (unnamed ones get no label).
- Anchors: lifts at the cable midpoint; pistes at `Piste.label`; others at the point plus 3 m.
- Priority and maxDistance: peak `100 − rank` (≥ 60) and 40 km for rank ≤ 10, else 12 km; town 90 / 30 km; village 70 / 20 km; hamlet 40 / 8 km; lift 60 / 9 km; lake 55 / 15 km; hut 50 / 5 km; piste 45 / 6 km; parking 20 / 3 km.
- Placement is greedy by priority. A label is kept only if its box, padded by 6 px, overlaps no kept label and no obstacle (the HUD buttons, compass, settings button, card) and lies wholly inside the viewport minus the safe-area insets and 8 px.
- Occluded means a ray from the eye to the anchor passes more than 5 m under the logic heightfield (25 m steps).
- `max` is 18 when portrait, 26 when landscape.
- Labels are DOM text (system font, 13–15 px, dark text with a white halo); they fade over 200 ms, instantly in still mode.

- [ ] **Step 1: Write the failing tests.**

```ts
test('candidates from features', () => { /* fixture: "Fixture Peak 1800 m"; no label for an unnamed car park */ });
test('labels never overlap or clip', () => { /* 500 seeded random projections: kept boxes disjoint (6 px padding), inside safe area, off obstacles */ });
test('priority wins', () => { /* a kept label never overlaps a dropped label of higher priority */ });
test('occluded and too-far labels are dropped', () => {}); test('max is respected', () => {});
// labels.spec.ts (fixture: FIXTURE_VIEWS.overview, both orientations)
test('labels never overlap or clip on screen', async ({ page }) => { /* DOM rects of .label: pairwise disjoint, inside viewport minus 8 px,
  not intersecting #go-classic, #go-zugspitze, #go-farchant, #compass, #open-settings */ });
test('peak label shows', async ({ page }) => { /* "Fixture Peak 1800 m" present */ });
test('labels setting', async ({ page }) => { /* tap #labels-toggle: 0 visible .label; reload: still off; tap again: back */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS.
- [ ] **Step 5: Review screenshots** of the four presets with labels, both orientations.
- [ ] **Step 6: Commit** `feat: crisp labels that thin themselves, and the labels setting`.

### Task 10: Picking and tap cards

**Files:**
- Create: `src/pick/pick.ts`, `src/ui/card.ts`
- Modify: `src/camera/gestures.ts` (tap = pointer down and up within 8 px and 400 ms), `src/terrain/terrainRenderer.ts` (`paintIdAt(x, z)` from CPU mask copies, finest resident level; `highlight(paintIds)`), `src/lifts/liftView.ts` and `src/app.ts` (highlight), `index.html`, `src/ui/styles.css`, `src/testApi.ts`
- Test: `tests/unit/pick.test.ts`, `tests/e2e/pick.spec.ts`

**Interfaces:**
- Consumes: features, masks, `Heightfield`, `project`.
- Produces:

```ts
export type PickHit = { kind: 'piste' | 'lift' | 'poi' | 'station' | 'nordic'; id: string };
export const PICK_RADIUS_PX = { point: 28, lift: 20 }; export const GROUND_SEARCH_M = 8;
export interface PickContext { project(x: number, y: number, z: number): { x: number; y: number; visible: boolean };
  ray(px: number, py: number): { origin: [number, number, number]; dir: [number, number, number] };
  hf: Heightfield; paintIdAt(x: number, z: number): number; features: MapFeatures; cables: Map<string, Float32Array> }
export function pickAt(px: number, py: number, ctx: PickContext): PickHit | null;
export function cardFor(hit: PickHit, f: MapFeatures): { title: string; sub: string; facts: string[] };
// TestApi additions
pick(clientX: number, clientY: number): PickHit | null; card(): { title: string; sub: string; facts: string[] } | null;
```

Order:
1. Visible pois and stations within 28 px; the nearest wins.
2. Lifts whose projected cable lies within 20 px.
3. The ground: the ray meets the logic heightfield (5 m march, then bisection). The paint id there, or else the nearest piste or nordic id within 8 m, maps through `paint` to a segment and its piste, or to a nordic track.

Card texts:
- Piste: title = name; sub = "Blue piste" (novice, easy), "Red piste", "Black piste" (advanced, expert), "Ski route" (freeride), or "Piste", then " · groomed" / " · ungroomed"; facts "{lengthM/1000, 1 decimal} km", "↓ {dropM} m".
- Lift: sub = "Cable car", "Gondola", "Combined lift", "Chairlift" (+ " · {occupancy} seats" when known), "Drag lift", "T-bar", "J-bar", "Platter lift", "Rope tow", "Magic carpet" or "Funicular"; facts length, "↑ {riseM} m", "{capacity} people/h" and "{duration} min" when known.
- Poi: sub = "Mountain hut", "Shelter", "Restaurant", "Café", "Bar", "Beer garden" or "Snack bar"; fact "{y} m".
- Station: sub "Lift station"; facts are its lifts' names.
- Nordic: sub "Cross-country track · classic | skating | classic and skating"; fact length.

Thousands are separated with a comma. Markup: `#card` (`role="dialog"`), `#card-title`, `#card-sub`, `#card-facts` (`li` items), `#card-close`. The card sits bottom-centre in portrait and bottom-right in landscape, inside the safe area. Tapping empty ground or `#card-close` hides it. The picked item is highlighted (paint-info A channel; cable colour; a ring under a poi).

- [ ] **Step 1: Write the failing tests.**

```ts
test('card texts', () => { /* fixture Kandahar: title "Fixture Kandahar", sub "Black piste · groomed", facts computed from its lengthM and dropM;
  Fixture Gondola: sub "Gondola"; Fixture Hut: sub "Mountain hut" */ });
test('points beat lines, lines beat ground', () => { /* tap near both the hut and the piste -> hut; on the cable above a piste -> lift */ });
test('ground ray stops at the first hit', () => { /* behind the fixture ridge -> the ridge side, not the far valley */ });
// pick.spec.ts (fixture, both orientations; taps through CDP touch)
test('tap opens the right card', async ({ page }) => { /* Kandahar centreline -> #card-title "Fixture Kandahar"; gondola mid-span -> "Fixture Gondola";
  hut -> "Fixture Hut"; empty snow -> #card hidden */ });
test('card fits on screen', async ({ page }) => { /* #card rect inside the viewport minus safe-area insets */ });
test('a pan is not a tap', async ({ page }) => { /* drag 40 px over the piste: no card */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS.
- [ ] **Step 5: Review screenshots** of each card type, both orientations.
- [ ] **Step 6: Commit** `feat: tap cards for pistes, lifts and huts`.

### Task 11: Overlay hooks and attribution

**Files:**
- Create: `src/overlays/hooks.ts`, `src/overlays/overlays.ts`
- Modify: `src/app.ts` (`readonly overlays: Overlays`), `src/testApi.ts` (`overlays`), `src/ui/settings.ts` (attribution from `attribution.json` in `#attribution`, replacing the Mapzen line)
- Test: `tests/unit/overlays.test.ts`, `tests/e2e/ui.spec.ts` (attribution)

**Interfaces:**
- Consumes: `loadAttribution`, `MapMeta`, feature ids.
- Produces (exact):

```ts
export interface WeatherCell { eKm: number; nKm: number;   // the UTM kilometre square [eKm·1000, +1000) × [nKm·1000, +1000), EPSG:25832
  precipMmH: number; snowFraction: number; cloudCover: number; cloudBaseM: number | null }   // fractions 0..1
export interface CloudVolume { x: number; z: number; baseY: number; topY: number; radiusM: number; density: number }   // world metres; density 0..1
export interface WeatherState { validAt: Date; cells: WeatherCell[]; clouds: CloudVolume[];
  haze: number;          // 0..1, scales the fog density from 1× to 4×
  sunScale: number;      // 0..1, multiplies the direct light
  approximate: boolean } // true: the UI must say the picture is approximate
export interface WeatherLayer { set(state: WeatherState | null): void; get(): WeatherState | null }
export interface Busyness { at: Date; estimate: boolean;
  pistes: Record<string, number>;   // Piste.id -> 0..1
  lifts: Record<string, number>;    // Lift.id -> 0..1
  queues: Record<string, number> }  // Lift.id -> people waiting, ≥ 0
export interface BusynessLayer { set(b: Busyness | null): void; get(): Busyness | null }
export type CarParkStatus = 'free' | 'occupied' | 'unknown';
export interface CarParkLayer { set(s: Record<string, CarParkStatus> | null): void; get(): Record<string, CarParkStatus> | null }   // CarPark.id keys
export interface Overlays { weather: WeatherLayer; busyness: BusynessLayer; carParks: CarParkLayer;
  weatherCells(): { eKm: number; nKm: number }[] }   // every kilometre square touching the map, west to east, then north to south
```

Stage 2 behaviour: `set` validates and stores. Unknown ids and cells outside the map are dropped, with one `console.warn` listing them. Fractions are clamped to [0, 1]. A non-finite number or an invalid `Date` throws `TypeError`. Nothing is drawn: weather stays fair, no figures, no markers.

- [ ] **Step 1: Write the failing tests.**

```ts
test('weather cells cover the real map', () => { /* real meta: 21 × 26 = 546 cells; first {eKm 646, nKm 5272}; last {eKm 666, nKm 5247} */ });
test('set and get round trip; null clears', () => {});
test('unknown ids dropped, fractions clamped, NaN throws', () => {});
// ui.spec.ts
test('hooks draw nothing yet', async ({ page }) => { /* set all three through window.__garmisch.overlays: stats().triangles and a screenshot unchanged */ });
test('attribution', async ({ page }) => { /* open #settings: #attribution has 3 lines equal to attribution.json; no "Mapzen" text */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: overlay hooks for weather, busyness and car parks; attribution`.

### Task 12: Full-map verification on real data

**Files:**
- Create: `tests/unit/grounding.test.ts`, `tests/unit/realData.test.ts`, `tests/e2e/realData.spec.ts`
- Modify: `tests/e2e/budgets.spec.ts`, `tests/e2e/visual.spec.ts`, `src/quality.ts` (tuning only)
- Test: all of the above, then the whole suite

**Interfaces:**
- Consumes: everything; all of Plan 2A merged.
- Produces: review views used by `budgets.spec.ts` and `visual.spec.ts`, in addition to the four presets:

| View | Target | distance / azimuth / tilt |
|---|---|---|
| `classic-close` | `Piste.label` of the piste named /Kandahar/ | 700 m / 200° / 35° |
| `town` | 47.4910 N 11.0960 E (Garmisch station) | 1500 m / 200° / 40° |
| `eibsee` | 47.4566 N 10.9760 E | 2500 m / 200° / 35° |
| `farchant-tracks` | 47.5297 N 11.1117 E | 1200 m / 180° / 40° |
| `classic-night` | preset `classic` at 2026-12-21T22:00:00Z | preset |

- [ ] **Step 1: Write the tests.**

```ts
// grounding.test.ts — CPU: selection with every tile resident, eye at each preset and view, now = Infinity
test('objects sit on the drawn terrain', () => { /* for each station, support foot, building far-footprint vertex (2 000 sampled) and tree
  (20 000 sampled within treeDistance): |renderedHeightAt − baked ground y| ≤ max(0.3 m, 1 px × metres per pixel at that distance);
  building walls: lowest wall y ≤ renderedHeightAt at every footprint vertex */ });
// realData.test.ts
test('every real file loads through the app loaders', async () => { /* loadCore, features, indexes, attribution; 30 seeded tiles, 30 masks,
  10 building chunks, 10 tree chunks parse; every paint id in features exists; every match points at an existing building */ });
// realData.spec.ts
test('labels on the real map', async ({ page }) => { /* each preset: no overlap or clipping; "Zugspitze" at zugspitze, "Alpspitze" at classic */ });
test('tap Kandahar', async ({ page }) => { /* classic-close: tap the projected centreline -> #card-title matches /Kandahar/, sub starts "Black piste" */ });
test('tap the Zugspitze cable car', async ({ page }) => { /* zugspitze: tap its cable mid-span -> sub "Cable car" */ });
test('three-area flight stays within caps', async ({ page }) => { /* quality low and high: classic -> zugspitze -> farchant × 3 with flyTo
  and settle: layersUsed ≤ layersCap, building and tree chunks resident ≤ their caps, performance.memory.usedJSHeapSize grows < 60 MB */ });
// budgets.spec.ts: presets and views × quality × orientation, whole frame as before, plus the parts caps
// visual.spec.ts: every preset and view at medium in both projects (portrait, landscape), noon 2026-12-21T12:30:00Z; night view; low overview
```
- [ ] **Step 2: Run `npm test && npm run e2e`.** Fix what fails in the task that owns the code. Tune quality values, never budgets.
- [ ] **Step 3: Generate the visual baselines** (`npx playwright test tests/e2e/visual.spec.ts --update-snapshots --trace off`), **open every image and look at it**, fix anything janky (popping, cracks, z-fighting, floating objects, shimmer, overlapping labels), and regenerate. Commit no baseline that has not been looked at.
- [ ] **Step 4: Run `npm test && npm run e2e && npm run build`.** Expected: PASS.
- [ ] **Step 5: Commit** `test: full-map budgets, grounding, labels, picks and baselines`. List the baseline paths for the controller.

---

## After the last task

The controller rebuilds the APK (`npm run android:build`, then `tools/android/verify-apk.sh` as updated by Plan 2A Task 10), sends the owner the APK and the review screenshots, and asks again for one diagnostics screenshot per quality level. The stage-end list of what could not be done includes Plan 2A's data notes and any view whose budget needed a quality value lowered.
