# Garmisch 3D Map — Stage 2A: Map Data (data track) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bake every piece of data the full map needs — a terrain pyramid from the Bavarian 1 m and 5 m models (Copernicus beyond the border), OpenStreetMap features with true heights, ground-paint masks with feature ids, 3D buildings, trees, land cover and attribution — into exact, validated file formats under `public/data/` that the app track (Plan 2B) consumes.

**Architecture:** TypeScript scripts in `tools/bake/` download and cache the sources (retries, hash checks), fuse them on the ETRS89 / UTM 32N grid, which becomes the app's world frame, and write compact little-endian binaries plus small JSON indexes. One contract file, `src/data/formats.ts`, defines every output; both tracks import it. Each bake step is pinned by Vitest tests under `tests/data/` that read only committed outputs and committed source extracts.

**Tech Stack:** TypeScript on Node 22 with tsx; `geotiff` (TIFF and COG decoding), `fast-xml-parser` (metalinks, CityGML), `earcut` (triangulation), Node `zlib`, `curl` through the proxy; Vitest 5 with its own config `vitest.data.config.ts`. No GDAL. Python 3 with numpy/Pillow may be used for one-off inspection only, never inside the bake.

**Spec:** `docs/superpowers/specs/2026-12-04-garmisch-3d-map-design.md` and `docs/superpowers/specs/2026-12-05-stages-2-to-4-addendum.md` ("Stage 2: the full map"; the addendum wins). Source facts: `.superpowers/research/data-sources.md`. Conventions: `docs/superpowers/plans/2026-12-04-garmisch-3d-map-first-handover.md`.

**Scope:** Stage 2 data only. The app side is `docs/superpowers/plans/2026-12-05-stage-2b-map-app.md` (Plan 2B), which renders these files. Snow-model inputs (stage 3) are not baked here; the land cover raster and the paint table carry what it will need (forest, grooming, snowmaking).

**Execution:** Subagent-driven, implementer and reviewer on Opus 5.5 at high effort. Tasks run in order 1 → 10. Plan 2B runs at the same time on disjoint files.

## Global Constraints

- **Track and files.** This is the data track. It works in its own worktree: `git worktree add ../garmisch-data -b stage2-data ccr-ef7e0eac-y5bbr4`. The controller merges each reviewed task into `ccr-ef7e0eac-y5bbr4`. It writes only `tools/bake/**`, `public/data/**`, `tests/data/**`, `vitest.data.config.ts`, `package.json`, `package-lock.json`; plus `src/data/formats.ts` in Task 1 only and `tools/android/verify-apk.sh` in Task 10 only. Everything else under `src/`, `tests/`, `index.html` and the other root configs belongs to the app track.
- **The contract.** `src/data/formats.ts` (Task 1) defines every output. Once Task 1 is merged it is frozen: a change needs an edit to both Stage 2 plans and one reviewed commit that updates both tracks.
- **World frame.** Metres. `x = E − 656240`, `z = 5259800 − N` (ETRS89 / UTM 32N, EPSG:25832), `y` = height (DHHN2016 for Bavarian data). The map is the UTM rectangle **E 646 000–666 480, N 5 247 000–5 272 600** (20 480 m × 25 600 m, ≈ 47.355–47.590 N, 10.933–11.214 E). OpenStreetMap WGS84 coordinates are treated as ETRS89 (difference under 1 m).
- **Detail areas** (level-3 terrain at 2.5 m), as inclusive ranges of level-2 tiles (1 280 m; `tx` east from E 646 000, `tz` south from N 5 272 600):

| Name | Level-2 tiles `[tx0, tz0, tx1, tz1]` | UTM E / N | World x / z | ≈ lat / lon | Contains |
|---|---|---|---|---|---|
| `classic` | `[6, 8, 10, 13]` (30) | 653 680–660 080 / 5 254 680–5 262 360 | −2 560…3 840 / −2 560…5 120 | 47.428–47.495 N, 11.038–11.125 E | Hausberg, Kreuzeck, Osterfelder, Alpspitze, all valley stations, Olympia ski stadium, town centre |
| `zugspitze` | `[1, 10, 3, 16]` (21) | 647 280–651 120 / 5 250 840–5 259 800 | −8 960…−5 120 / 0…8 960 | 47.394–47.474 N, 10.952–11.006 E | summit, Zugspitzplatt, Sonnalpin, Schneefernerkopf, Eibsee and its valley station |
| `farchant` | `[9, 2, 11, 7]` (18) | 657 520–661 360 / 5 262 360–5 270 040 | 1 280…5 120 / −10 240…−2 560 | 47.495–47.564 N, 11.092–11.145 E | Farchant, the valley floor from Burgrain to Oberau, its loipen; touches `classic` |

- **Finest terrain.** "Finest terrain" means bilinear sampling of level 3 inside a detail area and level 2 elsewhere (`tools/bake/lib/sampler.ts`). Every baked point (stations, pylons, huts, peaks, buildings, trees, track and piste vertices) takes its height from it, so objects sit on the surface the app draws at full detail.
- **Downloads.** Hosts: `geodaten.bayern.de`, `download1.bayernwolke.de`, `copernicus-dem-30m.s3.amazonaws.com`, `overpass.kumi.systems` (never `overpass-api.de`: TLS reset). Every download goes through `tools/bake/lib/download.ts`: `curl` via the environment's proxy into a `.part` file, size check, sha-256 check where a metalink gives one, otherwise a decode check, then rename; 5 attempts with 2/4/8/16 s back-off. Never disable TLS verification.
- **Caches and what is committed.** Raw downloads in `.cache/sources/`, decoded intermediates in `.cache/work/` (both git-ignored). Committed: the frozen OpenStreetMap extract and source manifests (`tools/bake/sources/`), reports (`tools/bake/reports/`), outputs (`public/data/`).
- **Determinism.** Same inputs → byte-identical outputs: seeded random numbers (seed named in each task), stable sort orders, fixed JSON key order and number rounding. Reports record the sha-256 of every output file.
- **Size.** `public/data/` at most **250 000 000 bytes** in total (expected ≈ 150–200 MB; table in Task 10). A commit that changes more than 20 MB of data says why in its message.
- **Memory.** Bake scripts run with `NODE_OPTIONS=--max-old-space-size=6144` and work level by level or tile by tile; whole-map grids above level 2 are never held at 2.5 m.
- **Tests read committed files only**, except Task 3's decoder tests, which need `.cache/sources/` and fail with "run npm run bake:sources first" when it is missing.
- **Facts over guesses.** If a known fact (a summit height, a count floor) fails, report the measured value in the hand-back; never widen a tolerance silently.
- Commit after every task. No model names in commits or code.

## Review Focus

Failure modes the spec implies, each pinned by a test:

1. **Seams:** neighbouring tiles disagree on a shared edge or apron, which the app draws as a crack. → Task 5 `aprons equal neighbours`; Task 7 `mask aprons equal neighbours`.
2. **Steps and shifts:** a step at the Bavaria–Tyrol join, or a half-pixel misregistration between the 1 m and 5 m models. → Task 4 `half-pixel registration`; Task 5 `join has no step`, `level 3 and level 2 are registered`.
3. **Floating or buried objects:** a point whose height does not come from the finest terrain. → Task 6 `every point sits on the finest terrain`; Task 8 `walls reach below the ground`; Task 9 `trees stand on the ground`.
4. **Corrupt sources baked in silently:** a cut transfer or a wrong file accepted. → Task 1 `retries a cut transfer`, `rejects a wrong hash`.
5. **Silent loss in OpenStreetMap processing:** elements dropped by a filter nobody sees, pistes grouped wrongly. → Task 6 `every extracted element is kept or dropped for a listed reason`, `grouping`.

---

## File Structure

```
src/data/formats.ts                 THE CONTRACT (Task 1 only)
vitest.data.config.ts               tests/data/**, timeout 600 s
tools/bake/lib/utm.ts               ETRS89 / UTM 32N forward and inverse
tools/bake/lib/world.ts             map box, origin, detail areas, lat/lon -> world
tools/bake/lib/download.ts          curl with retries, size and hash checks
tools/bake/lib/metalink.ts          .meta4 parser
tools/bake/lib/osm.ts               frozen extract reader, rings and lines in world metres
tools/bake/lib/sampler.ts           FinestTerrain: heights from public/data tiles
tools/bake/lib/sdf.ts               signed distances to polygons and polylines
tools/bake/osmQueries.ts            Overpass query texts
tools/bake/probe.ts                 Task 2: freeze the OSM extract, probe metalinks and LoD2
tools/bake/sources.ts               Task 3: download DGM1, DGM5, Copernicus, LoD2
tools/bake/terrain/decode.ts        DGM1 TIFF, DGM5 XYZ zip, Copernicus COG readers
tools/bake/terrain/fusion.ts        tent resampling, blend, bias field, lakes (pure)
tools/bake/terrain/tiles.ts         cutting tiles with aprons (pure)
tools/bake/pyramid.ts               Task 5: terrain pyramid, logic grid, map.json
tools/bake/features.ts  features/{pistes,lifts,points,paint}.ts    Task 6
tools/bake/corrections.json         local OSM corrections (starts empty)
tools/bake/masks.ts                 Task 7: paint masks
tools/bake/buildings.ts  buildings/{citygml,mesh}.ts               Task 8
tools/bake/trees.ts  trees/placement.ts                            Task 9
tools/bake/release.ts               Task 10: attribution, size and determinism report
tools/bake/sources/                 osm/*.json.gz + manifest.json, dgm1.json, dgm5.json, lod2.json, copernicus.json
tools/bake/reports/                 *.json and *.png written by the bakes
public/data/                        outputs (formats in Task 1)
tests/data/*.test.ts                Vitest, npm run test:data
```

Outputs (all defined in `src/data/formats.ts`):

```
public/data/map.json                         MapMeta
public/data/terrain/index.json               TerrainIndex
public/data/terrain/logic.bin                2048 x 2560 u16 decimetres, 10 m cells
public/data/terrain/{0..3}/{tx}_{tz}.bin     259 x 259 u16 decimetres, corner-inclusive with apron
public/data/terrain/{0..2}/{tx}_{tz}.mask.zl zlib of 258 x 258 x 4 bytes: paint id, snow SDF, infrastructure SDF
public/data/landcover.zl                     zlib of 2048 x 2560 x 2 bytes: forest, built-up
public/data/features.json                    MapFeatures
public/data/buildings/index.json + {tx}_{tz}.bin   BuildingIndex, 'GBLD' chunks
public/data/trees/index.json + {tx}_{tz}.bin       TreeIndex, 'GTRE' chunks
public/data/attribution.json                 Attribution
```

---

### Task 1: Bake toolkit and the data contract

**Files:**
- Create: `src/data/formats.ts`, `tools/bake/lib/utm.ts`, `tools/bake/lib/world.ts`, `tools/bake/lib/download.ts`, `tools/bake/lib/metalink.ts`, `vitest.data.config.ts`
- Modify: `package.json` (devDependencies `geotiff`, `fast-xml-parser`, `earcut`, `@types/earcut`; script `test:data` = `vitest run -c vitest.data.config.ts`)
- Test: `tests/data/utm.test.ts`, `tests/data/download.test.ts`, `tests/data/metalink.test.ts`, `tests/data/formats.test.ts`

**Interfaces:**
- Produces `src/data/formats.ts`, verbatim apart from comment wording:

```ts
// The contract between the data bake (Plan 2A) and the app (Plan 2B). Types and constants only.
// World: metres; x east, y up, z south; x = E − originE, z = originN − N (ETRS89 / UTM 32N). Binaries are little-endian.
// ".zl" files are zlib streams (RFC 1950): Node zlib.inflateSync, browser DecompressionStream('deflate').
export interface MapMeta {               // public/data/map.json
  format: 'garmisch-map-2';
  W: number; H: number; mPerPx: number;  // logic grid; real map 2048 x 2560 cells of 10 m
  originE: number; originN: number;      // UTM of world (0, 0), the map centre; real map 656240, 5259800
  utmZone: 32;
  minElev: number; maxElev: number;      // metres, over the core samples of all level-2 and level-3 tiles
  source: string;                        // one line naming the elevation sources
}
// terrain/logic.bin: W*H u16 decimetres, row-major from the north-west. Cell (i, j) covers
// x ∈ [i*mPerPx − W*mPerPx/2, +mPerPx), z likewise; value = mean height over the cell.
export const TILE_CELLS = 256;
export const TILE_SAMPLES = 259;          // 257 corner-inclusive samples + one apron sample each side
export const TERRAIN_LEVELS = 4;          // levels 0..3
export const ROOT_SPACING = 20;           // metres between samples at level 0
export const MASK_LEVELS = 3;             // masks exist for levels 0..2
export const MASK_SAMPLES = 258;          // 256 pixels + one apron pixel each side
export const SDF_UNIT = 0.25;             // metres per mask distance step
export const SDF_ZERO = 128;
export const CHUNK_SIZE = 1280;           // buildings and trees are chunked on the level-2 tile grid
export const levelSpacing = (level: number): number => ROOT_SPACING / 2 ** level;    // 20, 10, 5, 2.5
export const tileSize = (level: number): number => TILE_CELLS * levelSpacing(level);  // 5120, 2560, 1280, 640
export const tileKey = (tx: number, tz: number): string => `${tx}_${tz}`;
export interface TerrainIndex {          // public/data/terrain/index.json
  format: 'garmisch-terrain-1';
  grid: { level: number; cols: number; rows: number }[];   // tile grid covering the map, per level
  tiles: TerrainTileEntry[];                                // one entry per tile file, sorted by level, tz, tx
  detailAreas: DetailArea[];
}
/** [level, tx, tz, minDm, maxDm, hasMask]; min/max over the 257 x 257 core; hasMask is always 0 at level 3. */
export type TerrainTileEntry = [number, number, number, number, number, 0 | 1];
export type DetailAreaName = 'classic' | 'zugspitze' | 'farchant';
/** Level-3 tiles exist exactly as the children of these inclusive level-2 ranges [tx0, tz0, tx1, tz1]. */
export interface DetailArea { name: DetailAreaName; l2: [number, number, number, number] }
// terrain/{level}/{tx}_{tz}.bin: TILE_SAMPLES² u16 decimetres (rounded half up). Sample (c, r), c, r ∈ [−1, 257], is at
//   index (r+1)*TILE_SAMPLES + (c+1) and lies at x = −W*mPerPx/2 + tx*tileSize(level) + c*levelSpacing(level), z likewise.
//   Column 256 of tile tx is column 0 of tile tx+1 (rows likewise); apron column 257 equals the neighbour's column 1,
//   apron column −1 the neighbour's column 255; outside the map an apron repeats the nearest edge sample.
// terrain/{level}/{tx}_{tz}.mask.zl (levels 0..2, iff hasMask = 1): zlib of MASK_SAMPLES² x 4 bytes. Pixel (c, r),
//   c, r ∈ [−1, 256], at index (r+1)*MASK_SAMPLES + (c+1), is the square of side s = levelSpacing(level) centred at
//   x = x0 + (c + 0.5)*s, z likewise (x0, z0 = the tile's north-west corner). Bytes [paintId & 255, paintId >> 8, sdfSnow, sdfInfra];
//   sdf = clamp(round(d / SDF_UNIT) + SDF_ZERO, 0, 255), d = signed distance in metres from the pixel centre to the edge of the
//   union of snow paint (kinds piste, nordic) resp. infrastructure paint (all other kinds), positive inside. paintId = the entry
//   on top at the pixel, 0 = none; it is also set on pixels up to 0.75*s outside an edge, so edge fragments find an id.
// landcover.zl: zlib of W*H*2 bytes on the logic grid: [forest 0..255, builtUp 0..255] per cell.
export type Difficulty = 'novice' | 'easy' | 'intermediate' | 'advanced' | 'expert' | 'freeride' | 'unknown';
export type LiftType = 'cable_car' | 'gondola' | 'mixed_lift' | 'chair_lift' | 'drag_lift' | 't-bar' | 'j-bar' | 'platter'
  | 'rope_tow' | 'magic_carpet' | 'funicular';
export type PaintKind = 'none' | 'piste' | 'nordic' | 'road_major' | 'road_minor' | 'railway' | 'lake' | 'river' | 'parking';
/** Mid-span cable sag as a share of the span. The bake checks clearance with it; the app draws with it. */
export const CABLE_SAG: Record<LiftType, number> = { cable_car: 0.03, gondola: 0.02, mixed_lift: 0.02, chair_lift: 0.02,
  drag_lift: 0.01, 't-bar': 0.01, 'j-bar': 0.01, platter: 0.01, rope_tow: 0, magic_carpet: 0, funicular: 0 };
export type Line3 = number[];            // flat [x, y, z, x, y, z, ...], 0.1 m precision
export interface MapFeatures {           // public/data/features.json
  format: 'garmisch-features-1';
  osmTimestamp: string;                  // timestamp_osm_base of the frozen extract
  pistes: Piste[]; segments: PisteSegment[]; nordic: NordicTrack[]; lifts: Lift[]; stations: Station[];
  pois: Poi[]; peaks: Peak[]; places: Place[]; carParks: CarPark[]; waters: WaterLabel[];
  paint: PaintEntry[];                   // index = paint id; paint[0] = { kind: 'none', ref: null }
}
export interface Piste { id: string; name: string; ref: string | null; difficulty: Difficulty; segments: number[];
  lengthM: number; dropM: number; topY: number; bottomY: number; label: [number, number, number];
  groomed: boolean; snowmaking: boolean }
export interface PisteSegment { pisteId: string; osmId: string; difficulty: Difficulty; area: boolean; widthM: number;
  line: Line3;                           // downhill order; areas: highest outline point, centroid, lowest outline point
  outline: number[] | null;              // areas only: closed ring [x, z, ...], counter-clockwise seen from above
  paintId: number; grooming: string | null; snowmaking: boolean }
export interface NordicTrack { id: string; name: string | null; style: 'classic' | 'skating' | 'both' | 'unknown';
  lengthM: number; line: Line3; paintId: number }
export interface Lift { id: string; name: string; ref: string | null; type: LiftType; occupancy: number | null;
  capacityPerHour: number | null; durationMin: number | null;
  path: Line3;                           // ground under the OSM line, bottom to top
  supports: Support[];                   // bottom station, pylons, top station, in order
  lengthM: number; riseM: number; stationIds: [string, string] }   // [bottom, top]
export interface Support { x: number; z: number; groundY: number; topY: number; kind: 'station' | 'pylon';
  osmId: string | null }                 // null: stand-in pylon placed by the bake
export interface Station { id: string; name: string; x: number; y: number; z: number; liftIds: string[] }
export interface Poi { id: string; name: string; x: number; y: number; z: number; ele: number | null;
  kind: 'alpine_hut' | 'wilderness_hut' | 'restaurant' | 'cafe' | 'bar' | 'biergarten' | 'fast_food' }
export interface Peak { id: string; name: string; x: number; y: number; z: number; ele: number | null; rank: number }  // rank 1 = highest
export interface Place { id: string; name: string; kind: 'town' | 'village' | 'hamlet'; x: number; y: number; z: number }
export interface CarPark { id: string; name: string | null; x: number; y: number; z: number; capacity: number | null; nearLiftIds: string[] }
export interface WaterLabel { id: string; name: string; kind: 'lake' | 'river'; x: number; y: number; z: number; level: number | null }
export interface PaintEntry { kind: PaintKind; ref: string | null }   // "seg:{index}", a NordicTrack id, or an OSM id "w123" / "r123"
export interface BuildingIndex {         // public/data/buildings/index.json
  format: 'garmisch-buildings-1'; count: number;
  chunks: { key: string; tx: number; tz: number; buildings: number; nearTriangles: number; farTriangles: number; minY: number; maxY: number }[];
  matches: Record<string, { chunk: string; index: number }>;   // Station.id or Poi.id -> its building
}
// buildings/{tx}_{tz}.bin: header 36 bytes: 'GBLD', u16 version = 1, u16 buildingCount, f32 x0, f32 z0, f32 y0,
//   u32 nearVertices, u32 nearIndices, u32 farVertices, u32 farIndices; then near vertices, near indices (u32), far vertices,
//   far indices (u32), then buildingCount x 8 bytes: u16 flags (bit 0 highlighted, bit 1 flat roof), u16 0, u32 CRC-32 of gml:id.
//   Vertex, 12 bytes: u16 qx, qy, qz (x = x0 − 384 + qx/32, y = y0 + qy/32, z = z0 − 384 + qz/32), i8 nx, ny, nz (unit normal
//   x 127), u8 part (0 wall, 1 roof), u16 building. x0, z0: chunk north-west corner; y0: lowest vertex y in the chunk.
//   Triangles are counter-clockwise seen from outside; vertices are not shared between faces of different normal.
export interface TreeIndex { format: 'garmisch-trees-1'; total: number; chunks: [number, number, number][] }   // [tx, tz, count]
// trees/{tx}_{tz}.bin: header 24 bytes: 'GTRE', u16 version = 1, u16 0, u32 count, f32 x0, f32 z0, f32 y0; then count x 8 bytes:
//   u16 qx, qz (x = x0 + qx/50, z = z0 + qz/50), u16 qy (trunk base y = y0 + qy/20), u8 h (height = 10 + h/10 m),
//   u8 yaw (yaw/256 of a turn). Seeded random order: every prefix is an even thinning of the chunk.
export interface Attribution { format: 'garmisch-attribution-1';
  lines: { id: 'bvv' | 'osm' | 'copernicus'; text: string; url: string }[] }
```

- Produces in `tools/bake/lib/`:

```ts
// utm.ts — Krüger series, GRS80, zone 32 (central meridian 9° E, k0 0.9996, false easting 500 000 m)
export function toUtm(lat: number, lon: number): { E: number; N: number };
export function fromUtm(E: number, N: number): { lat: number; lon: number };
// world.ts
export const MAP_BOX = { west: 646000, east: 666480, south: 5247000, north: 5272600 };
export const ORIGIN = { E: 656240, N: 5259800 };
export const LOGIC = { W: 2048, H: 2560, mPerPx: 10 };
export const DETAIL_AREAS: DetailArea[];   // the three rows of the Global Constraints table, in that order
export const OVERPASS_BBOX = '47.353,10.931,47.593,11.217';   // S,W,N,E: MAP_BOX plus ~200 m
export function utmToWorld(E: number, N: number): { x: number; z: number };
export function worldToUtm(x: number, z: number): { E: number; N: number };
export function latLonToWorld(lat: number, lon: number): { x: number; z: number };
export function insideMap(x: number, z: number): boolean;          // |x| ≤ 10240 and |z| ≤ 12800
export function detailAreaAt(x: number, z: number): DetailAreaName | null;
// download.ts
export interface DownloadSpec { url: string; dest: string; size?: number; sha256?: string; post?: string;   // post: form body for curl --data-urlencode
  validate?: (path: string) => void | Promise<void> }                                                       // throws when the file is unusable
export function download(spec: DownloadSpec, opts?: { attempts?: number; backoffMs?: number[] }): Promise<'cached' | 'downloaded'>;
export function downloadAll(specs: DownloadSpec[], concurrency?: number): Promise<{ downloaded: number; cached: number }>;  // default 4
// metalink.ts
export interface MetalinkFile { name: string; size: number; sha256: string; urls: string[] }
export function parseMetalink(xml: string): { published: string; files: MetalinkFile[] };
```

`download`: when `dest` exists and passes size, hash and `validate`, it returns `'cached'` without network. Otherwise it runs `curl --silent --show-error --fail --location --max-time 600 --output dest.part`, then checks size, sha-256 and `validate`, renames, and returns `'downloaded'`. A failed attempt deletes `dest.part`; after the last attempt it throws and leaves neither file. `curl` inherits the proxy environment; `NO_PROXY` gains `127.0.0.1,localhost` so tests can use a local server.

- [ ] **Step 1: Install and configure.** Add the dependencies and the `test:data` script; `vitest.data.config.ts` includes `tests/data/**/*.test.ts`, `testTimeout: 600_000`, one thread.
- [ ] **Step 2: Write the failing tests.**

```ts
// utm.test.ts — reference values cross-checked against an independent series to 0.5 mm
test('central meridian', () => { const p = toUtm(0, 9); expect(p.E).toBeCloseTo(500000, 3); expect(p.N).toBeCloseTo(0, 3); });
test('Zugspitze', () => { const p = toUtm(47.42112, 10.98526); expect(p.E).toBeCloseTo(649738.053, 2); expect(p.N).toBeCloseTo(5253873.946, 2); });
test('Alpspitze', () => { const p = toUtm(47.4294, 11.0481); expect(p.E).toBeCloseTo(654453.357, 2); expect(p.N).toBeCloseTo(5254916.981, 2); });
test('Farchant', () => { const p = toUtm(47.5297, 11.1117); expect(p.E).toBeCloseTo(658946.526, 2); expect(p.N).toBeCloseTo(5266191.521, 2); });
test('inverse of the DGM1 Alpspitze summit', () => { const g = fromUtm(654418.5, 5254909.5); expect(g.lat).toBeCloseTo(47.42934, 5); expect(g.lon).toBeCloseTo(11.04764, 5); });
test('round trip', () => { /* 10 000 seeded points in MAP_BOX: fromUtm(toUtm(p)) within 1e-9 degrees */ });
test('world frame', () => { expect(utmToWorld(646000, 5272600)).toEqual({ x: -10240, z: -12800 }); expect(insideMap(10240.1, 0)).toBe(false);
  expect(detailAreaAt(utmToWorld(654453, 5254917).x, utmToWorld(654453, 5254917).z)).toBe('classic');
  /* Zugspitze summit -> 'zugspitze', Farchant -> 'farchant', Kramer (47.5005, 11.0390) -> null */ });
// formats.test.ts
test('levels', () => { expect([0, 1, 2, 3].map(levelSpacing)).toEqual([20, 10, 5, 2.5]); expect([0, 1, 2, 3].map(tileSize)).toEqual([5120, 2560, 1280, 640]);
  expect(TILE_SAMPLES).toBe(TILE_CELLS + 3); expect(MASK_SAMPLES).toBe(TILE_CELLS + 2); expect(CHUNK_SIZE).toBe(tileSize(2)); });
// metalink.test.ts — inline sample with the 654_5254.tif entry quoted in the research notes
test('parses name, size, hash, mirrors and published date', () => { /* size 3118420, sha256 82f84fd6…, 2 urls */ });
// download.test.ts — local http server on 127.0.0.1 serving a 1 MB seeded random file
test('downloads and verifies', async () => { /* returns 'downloaded'; file sha-256 equals the served one; no .part left */ });
test('second call is cached', async () => { /* returns 'cached'; the server saw no second request */ });
test('retries a cut transfer', async () => { /* first two responses send Content-Length 1 MB, then destroy the socket after 300 kB; third is whole -> resolves 'downloaded', server saw 3 requests */ });
test('rejects a wrong hash', async () => { /* sha256 of other bytes, attempts 2, backoff [10] -> rejects; neither dest nor dest.part exists */ });
test('validate can refuse a file', async () => { /* validate throws -> rejects after the attempts */ });
```
- [ ] **Step 3: Run `npm run test:data`.** Expected: FAIL, modules not found.
- [ ] **Step 4: Implement.** `toUtm` uses the third-order or higher Krüger n-series (GRS80 `a` 6378137, `1/f` 298.257222101).
- [ ] **Step 5: Run `npm run test:data` and `npm run build`.** Expected: PASS; build exits 0.
- [ ] **Step 6: Commit** `feat(data): bake toolkit and the stage 2 data contract`. The controller merges this task before Plan 2B starts.

### Task 2: Probe the sources and freeze the OpenStreetMap extract

**Files:**
- Create: `tools/bake/osmQueries.ts`, `tools/bake/lib/osm.ts`, `tools/bake/probe.ts`; outputs `tools/bake/sources/osm/{name}.json.gz`, `tools/bake/sources/osm/manifest.json`, `tools/bake/sources/{dgm1,dgm5,lod2,copernicus}.json`, `tools/bake/reports/osm-probe.json`, `tools/bake/reports/lod2-probe.json`
- Modify: `package.json` (script `bake:probe`)
- Test: `tests/data/osm.test.ts`, `tests/data/probe.test.ts`

**Interfaces:**
- Consumes: Task 1 (`download`, `parseMetalink`, `world.ts`).
- Produces:

```ts
export type OsmQueryName = 'pistes' | 'nordic' | 'aerialways' | 'aerialwayNodes' | 'railways' | 'roads' | 'huts'
  | 'forest' | 'water' | 'waterways' | 'parking' | 'peaks' | 'places' | 'buildingCount';
export const QUERIES: Record<OsmQueryName, string>;   // full Overpass QL, each starting [out:json][timeout:300][bbox:OVERPASS_BBOX];
export interface OsmElement { type: 'node' | 'way' | 'relation'; id: number; tags: Record<string, string>;
  lat?: number; lon?: number; center?: { lat: number; lon: number }; nodes?: number[];
  geometry?: { lat: number; lon: number }[]; members?: { type: string; ref: number; role: string; geometry?: { lat: number; lon: number }[] }[] }
export function readExtract(name: OsmQueryName): { timestamp: string; elements: OsmElement[] };   // from the committed .json.gz
export function osmId(e: { type: string; id: number }): string;                                   // 'n123' | 'w123' | 'r123'
export function ringsOf(e: OsmElement): { outer: { x: number; z: number }[][]; inner: { x: number; z: number }[][] };
  // world metres; closed ways and multipolygon relations (member ways stitched end to end); outer rings counter-clockwise seen from above
export function lineOf(e: OsmElement): { x: number; z: number }[];
```

Query bodies (after the header; `out body geom` gives node ids and coordinates):

| name | body |
|---|---|
| pistes | `(way["piste:type"="downhill"];relation["piste:type"="downhill"];);out body geom;` |
| nordic | `(way["piste:type"="nordic"];relation["piste:type"="nordic"];);out body geom;` |
| aerialways | `way["aerialway"];out body geom;` |
| aerialwayNodes | `node["aerialway"];out body;` |
| railways | `way["railway"~"^(rail\|narrow_gauge\|funicular\|light_rail)$"];out body geom;` |
| roads | `way["highway"~"^(motorway\|trunk\|primary\|secondary\|tertiary)(_link)?$"];out body geom;` |
| huts | `nwr["tourism"~"^(alpine_hut\|wilderness_hut)$"];out body center;nwr["amenity"~"^(restaurant\|cafe\|bar\|biergarten\|fast_food)$"];out body center;` |
| forest | `(way["landuse"="forest"];relation["landuse"="forest"];way["natural"="wood"];relation["natural"="wood"];);out body geom;` |
| water | `(way["natural"="water"];relation["natural"="water"];way["waterway"="riverbank"];relation["waterway"="riverbank"];);out body geom;` |
| waterways | `way["waterway"~"^(river\|stream\|canal)$"];out body geom;` |
| parking | `nwr["amenity"="parking"];out body geom;` |
| peaks | `node["natural"="peak"]["name"];out body;` |
| places | `node["place"~"^(town\|village\|hamlet)$"]["name"];out body;` |
| buildingCount | `way["building"];out count;` (report only, compared with LoD2 in Task 8) |

- [ ] **Step 1: Write the failing tests.**

```ts
// osm.test.ts — synthetic Overpass JSON, no files
test('stitches a multipolygon from two member ways and keeps the hole', () => { /* 1 outer ring closed (first == last), counter-clockwise; 1 inner */ });
test('ids and world coordinates', () => { /* osmId -> 'r42'; lineOf uses latLonToWorld */ });
// probe.test.ts — committed files only
test('extract is frozen', () => { /* manifest lists 14 queries with query text, timestamp (starts "2026-"), byte size, sha-256; each .json.gz matches */ });
test('extract has what a ski map cannot lack', () => { /* way counts: pistes ≥ 40, aerialways ≥ 15, roads ≥ 50, forest ≥ 100;
  aerialwayNodes ≥ 50; peaks ≥ 20; places ≥ 5; huts ≥ 10; water ≥ 5 */ });
test('known places are in it', () => { /* an aerialway=cable_car named /Zugspitz/i; a piste with name or piste:name /Kandahar/i;
  water named "Eibsee"; place "Farchant"; peak "Alpspitze" */ });
test('probe report lists tag keys', () => { /* osm-probe.json: per query counts by element type, top 60 keys with counts, value counts for
  piste:difficulty, piste:grooming, piste:type, aerialway, area, snowmaking, piste:snowmaking, aerialway:occupancy, height */ });
test('metalink selections', () => { /* dgm1.json: 120–180 entries, each 64-hex sha256; dgm5.json ≥ 400; lod2.json ≥ 100 entries and tileKm ∈ {1, 2};
  copernicus.json: 2 files with byte sizes 41739228 and 41548999 */ });
test('LoD2 probe found buildings with walls and roofs', () => { /* lod2-probe.json: buildings > 0, roofSurfaces > 0, wallSurfaces > 0, srsName contains "25832" */ });
```
- [ ] **Step 2: Run `npm run test:data`.** Expected: FAIL.
- [ ] **Step 3: Implement `osm.ts`, `osmQueries.ts`, `probe.ts`.** The probe POSTs each query to `https://overpass.kumi.systems/api/interpreter` through `download` (`post` field), and accepts a response only when it parses as JSON with an `elements` array and no `remark` containing "error". It stores it gzip-compressed with sorted keys. It then parses the three county metalinks (`https://geodaten.bayern.de/odd/a/dgm/dgm1/meta/metalink/09180.meta4`, `.../dgm/dgm5xyz/meta/metalink/09180.meta4`, `.../lod2/citygml/meta/metalink/09180.meta4`) and keeps: DGM1 tiles overlapping the detail areas grown by 100 m; DGM5 and LoD2 tiles overlapping `MAP_BOX` grown by 1 km. It records `tileKm` for LoD2 from the spacing of the names. It downloads one LoD2 tile, the one containing Garmisch station (E 657 880, N 5 261 858), and records with element local names (ignoring namespace prefixes): root element and namespaces (CityGML version), `srsName` values, `srsDimension`, counts of Building, BuildingPart, RoofSurface, WallSurface, GroundSurface, ClosureSurface, lod2Solid, lod2MultiSurface, which of measuredHeight / roofType / function are present, and one `posList` sample. Finally it sends HEAD requests to the two Copernicus files and records size and Last-Modified.
- [ ] **Step 4: Run `npm run bake:probe`, then `npm run test:data`.** Expected: PASS. Put a table of the real counts and the five most frequent tag keys per query in the hand-back. Tasks 6–9 must not depend on a tag key this report does not show.
- [ ] **Step 5: Commit** `feat(data): probe sources and freeze the OpenStreetMap extract`.

### Task 3: Elevation sources — download and decode

**Files:**
- Create: `tools/bake/sources.ts`, `tools/bake/terrain/decode.ts`; output `tools/bake/reports/sources.json`
- Modify: `package.json` (script `bake:sources`)
- Test: `tests/data/decode.test.ts`

**Interfaces:**
- Consumes: `download`, the manifests from Task 2.
- Produces:

```ts
/** Cell-centred raster: pixel (c, r) centre at (E0 + c*step, N0 − r*step); row 0 is the north edge; NaN = no data. */
export interface UtmRaster { E0: number; N0: number; step: number; w: number; h: number; data: Float32Array }
export function readDgm1(path: string): Promise<UtmRaster>;   // 1000 x 1000, step 1, E0 = E_km*1000 + 0.5, N0 = (N_km+1)*1000 − 0.5; −9999 -> NaN
export function readDgm5(zipPath: string): UtmRaster;          // 200 x 200, step 5, from the "E N H" text; absent points -> NaN
/** Lat/lon raster: pixel (c, r) centre at (lat0 − r*dLat, lon0 + c*dLon). */
export interface GeoRaster { lat0: number; lon0: number; dLat: number; dLon: number; w: number; h: number; data: Float32Array }
export function readCopernicus(path: string, box: { latS: number; latN: number; lonW: number; lonE: number }): Promise<GeoRaster>;
export function cachedDgm1(name: string): Promise<UtmRaster>;  // decodes once into .cache/work/dgm1/{name}.f32, then memory-maps the cache
```

`sources.ts` downloads every DGM1 and DGM5 manifest entry (sha-256 checked), both Copernicus DEM files (size checked, and validated by decoding a 16 × 16 window), and every LoD2 entry (sha-256 checked) into `.cache/sources/{dgm1,dgm5,copernicus,lod2}/`, four at a time. It writes `reports/sources.json` with counts, bytes, durations and failures; a run with failures exits non-zero.

- [ ] **Step 1: Write the failing tests** (verified facts from the research notes):

```ts
test('DGM1 tile reads as published', async () => { const r = await readDgm1(cache('dgm1/654_5254.tif'));
  /* 1000 x 1000; no NaN; min 2050.48 ± 0.01; max 2703.97 ± 0.01 at E 654109.5, N 5254155.5;
     highest pixel within 30 m of E 654418.5, N 5254909.5 is 2627.99 ± 0.01 */ });
test('DGM5 tile reads as published', () => { const r = readDgm5(cache('dgm5/654_5254.zip'));
  /* 200 x 200; pixel centre (654002.5, 5254997.5) = 2130.39; max 2702.85 ± 0.01 */ });
test('DGM5 sits on the DGM1 grid', async () => { /* each DGM5 cell vs the mean of the 25 DGM1 pixels inside it: median |Δ| ≤ 0.2 m */ });
test('Copernicus reads the Zugspitze', async () => { /* max within 300 m of 47.42112 N 10.98526 E = 2949.4 ± 1.0 */ });
test('every manifest entry is on disk', () => { /* sizes match dgm1.json, dgm5.json, lod2.json, copernicus.json */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, then run `npm run bake:sources` (about 0.5 GB DGM1, 90 MB DGM5, 83 MB Copernicus, plus LoD2).
- [ ] **Step 4: Run `npm run test:data`.** Expected: PASS. Report download totals and retry counts from `sources.json`.
- [ ] **Step 5: Commit** (tools and report only) `feat(data): download and decode the elevation sources`.

### Task 4: Elevation fusion maths

**Files:**
- Create: `tools/bake/terrain/fusion.ts`, `tools/bake/terrain/tiles.ts`
- Test: `tests/data/fusion.test.ts` (synthetic data only)

**Interfaces:**
- Produces:

```ts
/** Vertex grid in world metres: sample (c, r) at (x0 + c*step, z0 + r*step), r running south; NaN = no data. */
export interface Grid { x0: number; z0: number; step: number; w: number; h: number; data: Float32Array }
export function fromUtmRaster(r: UtmRaster): Grid;   // pixel centres become samples, via utmToWorld
export function tentResample(src: Grid, x0: number, z0: number, step: number, w: number, h: number): Grid;
  // value = Σ wv / Σ w, w = max(0, 1 − |dx|/step)·max(0, 1 − |dz|/step) over valid sources; NaN where Σ w < half the full kernel
export function bicubicAt(src: Grid, x: number, z: number): number;            // Catmull-Rom; NaN if any of its 16 samples is NaN
export function distanceInside(g: Grid): Float32Array;   // metres from each valid sample to the nearest NaN sample (exact Euclidean); Infinity if none
export const BLEND_M = 300;
export function blendWeight(d: number): number;         // smoothstep(0, BLEND_M, d)
export function biasField(bav: Grid, cop: Grid, d: Float32Array): (x: number, z: number) => number;
  // mean(bav − cop) per 100 m block over samples with 0 < d ≤ 1000 m; empty blocks: inverse-distance² mean of the 16 nearest
  // filled blocks; then a 500 m box blur; bilinear between block centres
export function fuse(bav: Grid, cop: Grid): { height: Grid; weight: Float32Array };   // same grid; h = w·bav + (1 − w)·(cop + bias); w = 0 where bav is NaN
export interface Lake { id: string; outer: { x: number; z: number }[]; holes: { x: number; z: number }[][] }
export function flattenLakes(g: Grid, lakes: Lake[], levels?: Map<string, number>): Map<string, number>;
  // lakes ≥ 2 000 m²: level = median of samples ≥ 10 m inside the shore (or the given level); inside -> level;
  // within 10 m outside -> linear blend back to the original; returns the levels used
export function cutTile(level: Grid, tLevel: number, tx: number, tz: number, mapW: number, mapH: number): Uint16Array;
  // TILE_SAMPLES², decimetres, rounded half up; samples outside the map take the nearest edge sample
```

- [ ] **Step 1: Write the failing tests.**

```ts
test('tent of a plane is the plane', () => { /* h = 3x − 2z + 100 on a 1 m grid -> 2.5 m: interior within 1e-4 */ });
test('half-pixel registration', () => { /* cell-centred 1 m source h = x (centres at k + 0.5) -> samples at 2.5 m multiples equal x within 1e-4 */ });
test('tent keeps the mean', () => { /* seeded random field, interior mean within 1e-3 */ });
test('distanceInside matches brute force', () => { /* 40 x 40 random masks, exact */ });
test('blend has no step with a constant bias', () => { /* bav = plane over x < 0, NaN beyond; cop = plane − 20: |fused − plane| < 0.5 m everywhere */ });
test('blend has no kink with a varying bias', () => { /* cop = plane − 10 − 0.002 z: along x, |Δh − slope·step| < 0.2 m */ });
test('Copernicus only where Bavaria has none', () => { /* d ≥ 300 m: fused === bav; bav NaN: fused === cop + bias */ });
test('lakes are flat', () => { /* bowl with a lake: inside === level === median; beyond 10 m outside unchanged */ });
test('tiles share edges and aprons', () => { /* plane: sample (c, r) at the documented position; tile (0,0) col 256 === tile (1,0) col 0,
  col 257 === its col 1, its col −1 === tile (0,0) col 255; outside-map aprons equal the edge */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** `distanceInside` uses the Felzenszwalb–Huttenlocher squared distance transform.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(data): elevation fusion maths`.

### Task 5: Bake the terrain pyramid and the logic grid

**Files:**
- Create: `tools/bake/pyramid.ts`, `tools/bake/lib/sampler.ts`; outputs `public/data/map.json`, `public/data/terrain/index.json`, `public/data/terrain/logic.bin`, `public/data/terrain/{0,1,2,3}/*.bin`, `tools/bake/reports/terrain.json`, `tools/bake/reports/terrain-source.png`, `tools/bake/reports/join-{1..5}.png`
- Modify: `package.json` (script `bake:pyramid`)
- Test: `tests/data/terrain.test.ts`

**Interfaces:**
- Consumes: Tasks 3–4; lakes from the frozen `water` extract (`natural=water` with `water` absent or one of lake, reservoir, pond).
- Produces: the terrain files exactly as in `formats.ts`, and

```ts
export class FinestTerrain {             // tools/bake/lib/sampler.ts; used by Tasks 6–9 and tests
  static load(dataDir?: string): FinestTerrain;   // default public/data
  heightAt(x: number, z: number): number;         // bilinear in level 3 inside a detail area, else level 2
  levelAt(x: number, z: number): 2 | 3;
}
```

Bake order (all grids are vertex grids aligned to the map's north-west corner):
1. **Level 2 (5 m, whole map, 4097 × 5121 samples):** DGM5 → `tentResample` (this averages the four 5 m cells around each sample). Copernicus at the same samples by `bicubicAt` in its lat/lon pixel space. `fuse`, then `flattenLakes`; the lake levels go to the report.
2. **Level 3 (2.5 m, each detail area plus one apron sample):** DGM1 → `tentResample`. Where DGM1 is NaN, use `bicubicAt` of the fused level 2; blend the two with `blendWeight(distanceInside(DGM1 validity))`. Then `flattenLakes` with level 2's lake levels.
3. **Level 1** = `tentResample(level 2, step 10)`; **level 0** = `tentResample(level 1, step 20)`; **logic grid** = `tentResample(level 2)` at the 10 m cell centres (which are level-2 samples).
4. Write tiles (levels 0–2 complete, level 3 only in the detail areas), `index.json` (`hasMask` 0 for now; Task 7 sets it), `logic.bin`, and `map.json` with `source` "DGM1/DGM5 Bayern (Bayerische Vermessungsverwaltung); Copernicus GLO-30 outside Bavaria". Write `terrain-source.png`: 2048 × 2560 8-bit grey, the level-2 blend weight × 255 at cell centres. Write `join-{1..5}.png`: 512 × 512 hillshades of the five places with the largest join statistic. Write `terrain.json`: per-level counts, min/max, lake levels, join statistics, sha-256 of every output.

Expected output: tiles 20 / 80 / 320 / 276 = 696 files × 134 162 bytes = 93 376 752 bytes; `logic.bin` 10 485 760 bytes.

- [ ] **Step 1: Write the failing tests.**

```ts
test('files match the index', () => { /* grid [{0,4,5},{1,8,10},{2,16,20},{3,32,40}]; 20/80/320/276 entries, each file 134162 bytes, no unlisted .bin;
  detailAreas equal DETAIL_AREAS */ });
test('level 3 exists exactly in the detail areas', () => { /* set of (tx, tz) at level 3 == children of the three level-2 ranges */ });
test('aprons equal neighbours', () => { /* every adjacent pair at every level: shared core edge equal, aprons equal the neighbour's
  first interior row/column; map-edge aprons equal the edge sample */ });
test('index min and max are true', () => {});
test('levels 0 and 1 are filtered level 2', () => { /* 5000 seeded samples: level 1 = tent(level 2) ± 0.1 m; level 0 = tent(level 1) ± 0.1 m */ });
test('logic grid and map.json', () => { /* 10 485 760 bytes; 10 000 cells = tent(level 2) ± 0.1 m;
  map.json {format 'garmisch-map-2', W 2048, H 2560, mPerPx 10, originE 656240, originN 5259800, utmZone 32}; min/maxElev = level 2–3 core extremes */ });
const top = (p: { x: number; z: number }, r: number) => /* max of FinestTerrain.heightAt over a 1 m grid within r of p */;
test('known summits on 1 m data', () => {
  expect(Math.abs(top(utmToWorld(654418.5, 5254909.5), 20) - 2628)).toBeLessThan(3);       // Alpspitze
  expect(Math.abs(top(latLonToWorld(47.42112, 10.98526), 40) - 2962)).toBeLessThan(3);      // Zugspitze
  expect(Math.abs(top(utmToWorld(654109.5, 5254155.5), 20) - 2703.97)).toBeLessThan(3); }); // DGM1 tile maximum (Hochblassen)
test('valley floor', () => { /* Farchant 47.5297 N 11.1117 E: 671 ± 8 m */ });
test('Eibsee is flat', () => { /* lake level in terrain.json 973 ± 1.5; every level-3 sample ≥ 10 m inside the shore equals it ± 0.05 */ });
test('level 3 and level 2 are registered', () => { /* Bavarian samples (weight 255) at even level-3 indices vs level 2:
  median |Δ| ≤ 0.3 m, 95th percentile ≤ 1.5 m; of the shifts {−2.5, 0, 2.5}² m, (0, 0) gives the smallest mean |Δ| */ });
test('join has no step', () => { /* level-2 rows and columns through band cells (0 < weight < 255) and 100 m around them: flag k when
  |h[k+1] − h[k]| > max(3·max(|h[k] − h[k−1]|, |h[k+2] − h[k+1]|), 2 m); flagged ≤ 0.05% of samples examined and no jump > 15 m */ });
test('band is wide', () => { /* every weight-255 cell is ≥ 280 m from every weight-0 cell */ });
test('plausible everywhere', () => { /* every sample 600–2970 m */ });
test('outputs are what the bake wrote', () => { /* sha-256 of every tile, logic.bin and map.json equals terrain.json (index.json is excluded: Task 7 sets hasMask) */ });
```
- [ ] **Step 2: Run.** Expected: FAIL, files missing.
- [ ] **Step 3: Implement**, run `npm run bake:pyramid`, then run it again and compare `terrain.json` hashes (must be identical).
- [ ] **Step 4: Run `npm run test:data`.** Expected: PASS. If the Zugspitze summit misses by more than 3 m (the summit is built over), report the measured value and the DGM1 maximum within 40 m; do not change the reference.
- [ ] **Step 5: Look at `join-1.png` … `join-5.png`** and list them in the hand-back with one line each on what they show.
- [ ] **Step 6: Commit** `feat(data): terrain pyramid from the 1 m and 5 m models` (≈ 104 MB of data; say so in the message).

### Task 6: Feature bake — pistes, tracks, lifts, points, paint table

**Files:**
- Create: `tools/bake/features.ts`, `tools/bake/features/pistes.ts`, `tools/bake/features/lifts.ts`, `tools/bake/features/points.ts`, `tools/bake/features/paint.ts`, `tools/bake/corrections.json` (`{ "tags": {}, "drop": [] }`); outputs `public/data/features.json`, `tools/bake/reports/features.json`
- Modify: `package.json` (script `bake:features`)
- Test: `tests/data/pisteGrouping.test.ts` (synthetic), `tests/data/features.test.ts`

**Interfaces:**
- Consumes: the frozen extract, `FinestTerrain`, `corrections.json` (`tags`: OSM id → tags to set; `drop`: OSM ids; applied before everything else and listed in the report).
- Produces: `features.json` (`MapFeatures`) and

```ts
type DropReason = 'outside_map' | 'not_on_mountain' | 'private' | 'too_small' | 'tunnel' | 'unsupported_type' | 'duplicate' | 'correction';
interface FeatureReport { categories: Record<string, { extracted: number; kept: number; dropped: { id: string; reason: DropReason }[] }>;
  standIns: { liftId: string; count: number; reason: 'no_osm_pylons' | 'clearance' }[]; pistesOutsideDetail: { pisteId: string; lengthM: number }[] }
```

Rules (fixed values):
- **Coordinates:** world metres, rounded to 0.1 m; lines are clipped to the map (cut at the edge); points outside are dropped as `outside_map`. Every y is `FinestTerrain.heightAt`, except `Support.topY` and the peak rule.
- **Piste segments:** each downhill way, plus each area (closed way with `area=yes`, or a multipolygon relation). Line widths unless a `width` tag of 5–120 m says otherwise: novice/easy 35, intermediate 30, advanced/expert 25, freeride 15, unknown 25 m. Lines are oriented downhill. `grooming` = `piste:grooming`; `groomed` = difficulty ≠ freeride and grooming ∉ {backcountry, no}; `snowmaking` = `snowmaking=yes` or `piste:snowmaking=yes`.
- **Grouping into pistes:** (1) members of one `piste:type=downhill` relation form one piste, id `piste:r{id}`; (2) otherwise segments with the same normalised name (`piste:name`, else `name`; trimmed, case-folded) whose lines come within 50 m of each other, chained; (3) otherwise the same `piste:ref` / `ref` and the same difficulty within 50 m; (4) otherwise alone. Ids for groups 2–4: `piste:w{smallest way id}`. Name: relation name > `piste:name` > `name` > "Piste {ref}" > "Blue run" / "Red run" / "Black run" / "Ski route" / "Piste". Difficulty: the one covering the most segment length. `lengthM` = Σ 3D segment length; `topY` / `bottomY` = extreme segment y; `dropM = topY − bottomY`; `label` = the point at 40% of the longest segment.
- **Nordic:** ways and relations, id `nordic:{osmId}`, style from `piste:grooming` (classic, skating, classic+skating → both, else unknown).
- **Lifts:** aerialway ways of a `LiftType` (others dropped as `unsupported_type`), plus `railway=funicular`; id `lift:w{id}`; path oriented bottom to top. Stations: `aerialway=station` nodes, or closed station ways' centroids, within 60 m of a line end (id `station:{osmId}`, shared by every lift ending there); otherwise synthesised at the end (`station:lift:w{id}:bottom` / `:top`, named "{lift name} bottom/top station"). Supports: the stations, plus `aerialway=pylon` nodes of the way in order. Heights above ground: the `height` tag, else pylons cable_car 40, gondola 18, mixed_lift 15, chair_lift 11, drag/t-bar/j-bar/platter 6, rope_tow 2, magic_carpet 0; stations cable_car 12, gondola 8, mixed 8, chair 6, others 3. **Stand-ins** (`osmId` null) when a gondola, mixed, chair or drag-type lift has no OSM pylons: evenly spaced every 150 m (gondola, mixed), 120 m (chair), 80 m (drag types). **Clearance:** for cable_car, gondola, mixed_lift and chair_lift, the cable between consecutive support tops, sagging by `CABLE_SAG[type] × span` at mid-span (parabola), must stay ≥ 2 m above the finest terrain at 5 m steps, excluding 20 m next to stations; otherwise insert a stand-in at the worst point with `topY` = terrain + default height, and repeat.
- **Ids:** `poi:{osmId}`, `peak:{osmId}`, `place:{osmId}`, `parking:{osmId}`, `water:{osmId}` (stable while OpenStreetMap ids are; later pieces key status data by them).
- **Points:** `alpine_hut` and `wilderness_hut` always; restaurant, cafe, bar, biergarten and fast_food only within 150 m of a piste segment or 100 m of a station (otherwise `not_on_mountain`); `access=private` is dropped. Peaks: moved to the highest finest-terrain point within 30 m, with `rank` by elevation (`ele` tag, else the terrain). Places: town, village, hamlet. Car parks: `access` not private and (named, or `capacity` ≥ 30, or within 300 m of a station); `nearLiftIds` = lifts with a station within 300 m. Waters: named lakes ≥ 20 000 m² (label at the interior point farthest from the shore, `level` from `terrain.json`) and named rivers (label at the middle of the longest in-map stretch, `level` null).
- **Paint table:** `paint[0]` none; then one entry per segment (`seg:{index}`), per nordic track, then infrastructure by OSM id ascending within kind: road_major (motorway, trunk, primary and their links), road_minor (secondary, tertiary and links), railway (rail, narrow_gauge, light_rail, funicular; not `tunnel` or `covered`), lake (water polygons ≥ 500 m² except `water=river`), river (`water=river` polygons, `waterway=riverbank`, and `waterway=river` lines not inside such a polygon), parking (polygons only).

- [ ] **Step 1: Write the failing tests.**

```ts
// pisteGrouping.test.ts — synthetic segments, no files
test('relation members form one piste', () => {});
test('same name joins only when connected', () => { /* two "Familienabfahrt" 2 km apart -> two pistes; touching -> one */ });
test('ref joins only with the same difficulty', () => {});
test('fallback names and downhill orientation', () => {});
// features.test.ts
test('every extracted element is kept or dropped for a listed reason', () => { /* per category: kept + dropped === count in the frozen extract
  (after corrections); every reason is a DropReason; categories: pistes, nordic, aerialways, pylons, stations, huts, peaks, places, parking,
  water, waterways, roads, railways */ });
test('nothing outside the map', () => { /* every coordinate: |x| ≤ 10240, |z| ≤ 12800 */ });
test('every point sits on the finest terrain', () => { /* stations, pois, places, car parks, water labels, every line/path vertex, support
  groundY: |y − heightAt| ≤ 0.06; peaks: y ≥ heightAt(x, z) − 0.06 and no point within 30 m higher */ });
test('lift stations on the ground at the line ends', () => { /* first and last support are stations within 1 m of the path ends;
  Station records match those supports; every lift has ≥ 2 supports, topY > groundY for pylons */ });
test('OSM elevations agree', () => { /* stations, pois and peaks with ele inside Bavarian detail areas: median |y − ele| ≤ 5 m (peaks ≤ 3 m) */ });
test('cables clear the ground', () => { /* the rule above holds for every cable_car, gondola, mixed_lift, chair_lift */ });
test('known features', () => { /* a cable_car with top station ≤ 150 m from the Zugspitze summit and bottom ≤ 300 m from 47.4567 N 10.9895 E;
  a piste /Kandahar/i, difficulty advanced or expert, dropM > 500; peak Alpspitze rank ≤ 5; place Farchant; Eibsee level = terrain.json ± 0.1 */ });
test('grouping', () => { /* ids unique; each segment in exactly one piste; lengthM = Σ segment 3D length ± 0.5; dropM ≥ 0 */ });
test('paint table', () => { /* paint[0] none; every segment/nordic paintId points to an entry whose ref names it back;
  infrastructure refs unique and present in the extract */ });
test('pistes lie in the detail areas', () => { /* report.pistesOutsideDetail has no piste longer than 300 m */ });
test('size', () => { /* features.json ≤ 6 000 000 bytes */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, run `npm run bake:features`. If `pistes lie in the detail areas` fails, stop and report the pistes and where they are; growing a detail area changes `DETAIL_AREAS` and needs the controller's approval plus a re-bake of Task 5.
- [ ] **Step 4: Run `npm run test:data`.** Expected: PASS. Hand back: counts per category, stand-ins per lift, the ten longest pistes with names, difficulties, lengths and drops.
- [ ] **Step 5: Commit** `feat(data): pistes, lifts, huts and labels with true heights`.

### Task 7: Ground-paint masks

**Files:**
- Create: `tools/bake/masks.ts`, `tools/bake/lib/sdf.ts`; outputs `public/data/terrain/{0,1,2}/*.mask.zl`, `tools/bake/reports/masks.json`
- Modify: `public/data/terrain/index.json` (`hasMask` flags), `package.json` (script `bake:masks`)
- Test: `tests/data/sdf.test.ts` (synthetic), `tests/data/masks.test.ts`

**Interfaces:**
- Consumes: `features.json` (segments, nordic, paint table), the frozen extract for infrastructure geometry (by paint `ref`).
- Produces: mask files exactly as in `formats.ts`, and

```ts
export function polygonDistance(p: { x: number; z: number }, outer: Pt[], holes: Pt[][]): number;   // signed, positive inside
export function polylineDistance(p: Pt, line: Pt[]): number;                                       // unsigned to the centreline
```

Painted shapes: piste lines `widthM`, piste areas their outline; nordic 4 m; road_major 9 m; road_minor 6.5 m; railway 4 m; river lines 14 m; lakes, river polygons and parking their outline. Snow paint lies over infrastructure. Order on top, highest first: piste > nordic; railway > road_major > road_minor > parking > river > lake. Among pistes the segment with the largest signed distance (deepest inside) wins. Distances are exact: brute force over the segments in a spatial hash, within 32 m of the pixel. A tile gets a file iff any pixel, apron included, has a non-zero id.

- [ ] **Step 1: Write the failing tests.**

```ts
// sdf.test.ts
test('polygon with a hole', () => {}); test('polyline', () => {}); test('id is set up to 0.75 px outside an edge', () => {});
// masks.test.ts
test('mask files match the index', () => { /* inflate to 266 256 bytes; file exists iff hasMask = 1; level 3 has none */ });
test('ids are valid', () => { /* every id < paint.length */ });
test('mask aprons equal neighbours', () => {});
test('every piste is painted', () => { /* level 2, centreline points every 2.5 m: bilinear sdfSnow > 0 at ≥ 97% and the id there belongs to the
  same piste or to an overlapping segment; areas ≥ 2 000 m²: painted pixel area within ±10% of the outline area */ });
test('tracks, roads and railways are painted', () => { /* ≥ 95% of centreline points have the right kind and sdf > 0 at level 2 */ });
test('Eibsee is ice', () => { /* painted area within ±5% of the polygon area, kind lake */ });
test('coarse levels keep wide features', () => { /* where level-2 sdf (bilinear) > 2·s at a level-1 or level-0 pixel centre, that pixel's sdf > 0 */ });
test('size', () => { /* all masks ≤ 20 000 000 bytes */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, run `npm run bake:masks`.
- [ ] **Step 4: Run `npm run test:data`.** Expected: PASS. Save `tools/bake/reports/mask-classic.png`, a level-2 colour rendering of the Classic area (snow paint by difficulty, infrastructure grey, lakes blue). Look at it and list it in the hand-back.
- [ ] **Step 5: Commit** `feat(data): ground-paint masks with feature ids`.

### Task 8: 3D buildings from the LoD2 models

**Files:**
- Create: `tools/bake/buildings.ts`, `tools/bake/buildings/citygml.ts`, `tools/bake/buildings/mesh.ts`; outputs `public/data/buildings/index.json`, `public/data/buildings/*.bin`, `tools/bake/reports/buildings.json`
- Modify: `package.json` (script `bake:buildings`)
- Test: `tests/data/citygml.test.ts` (synthetic), `tests/data/buildings.test.ts`

**Interfaces:**
- Consumes: LoD2 tiles in `.cache/sources/lod2/`, `lod2-probe.json` (structure), `FinestTerrain`, `features.json` (stations, pois).
- Produces: the building files exactly as in `formats.ts`, and

```ts
export interface ParsedBuilding { gmlId: string; measuredHeight: number | null;
  surfaces: { kind: 'roof' | 'wall' | 'ground' | 'other'; rings: [number, number, number][][] }[] }   // UTM E, N, height; ring 0 outer
export function parseCityGml(xml: string): ParsedBuilding[];   // element local names only; BuildingParts merged into their Building
```

Rules:
- Dedupe by `gml:id` (`duplicate`). The chunk is the level-2 tile containing the footprint centroid (ground rings, else the convex hull of all vertices). Outside the map → `outside_map`.
- Polygons under 0.25 m² are dropped. Untyped surfaces: roof if the normal's `ny` > 0.25, wall if |`ny`| ≤ 0.25, dropped if below. Ground and closure surfaces are not drawn. Planar polygons with holes are triangulated with earcut in their own plane. Normals are flat.
- **Plinth:** `gMin` = lowest finest terrain at the footprint vertices. Wall vertices within 0.3 m of their wall's lowest vertex move down to `min(y, gMin − 1.0)`.
- **Buried:** if the highest roof point is less than 2 m above the terrain at the centroid → `buried`.
- **Far LOD:** the largest ground ring (else the convex hull), Douglas–Peucker simplified from 1.0 m tolerance ×1.5 until ≤ 12 vertices, extruded from `gMin − 1.0` to the area-weighted mean roof height, with a flat top (part 1). Flag bit 1 when every roof polygon has `ny` > 0.97.
- **Matches:** each station and poi whose point lies in a ground ring, else whose nearest ground-ring edge is within 20 m, matches that building (flag bit 0).

- [ ] **Step 1: Write the failing tests.**

```ts
// citygml.test.ts — inline CityGML 2.0 and 1.0 documents with a Building, a BuildingPart and roof, wall and ground surfaces
test('parses 2.0 and 1.0 alike', () => {}); test('parts merge into their building', () => {}); test('untyped surfaces classified by normal', () => {});
// buildings.test.ts
test('every LoD2 building in the map is baked or dropped for a reason', () => { /* report: source count = baked + Σ dropped; index.count = baked */ });
test('files match the index', () => { /* magic, version, counts; byte length 36 + 12(nv + fv) + 4(ni + fi) + 8·count; all indices < vertex count */ });
test('walls and roofs', () => { /* every building has ≥ 1 roof and ≥ 3 wall triangles at both LODs; part ∈ {0, 1}; |n| = 1 ± 0.02; roof ny > 0 */ });
test('walls reach below the ground', () => { /* every far-LOD footprint vertex: lowest wall y there ≤ heightAt − 0.95, at both LODs */ });
test('roofs are above the ground', () => { /* highest roof point ≥ heightAt(centroid) + 2 */ });
test('far is cheap', () => { /* far ≤ 40 triangles per building; near ≤ 600, outliers listed in the report */ });
test('highlights', () => { /* every match points at a building with flag bit 0; ≥ 50% of named stations and huts inside Bavaria are matched */ });
test('size', () => { /* buildings ≤ 60 000 000 bytes */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, run `npm run bake:buildings`.
- [ ] **Step 4: Run `npm run test:data`.** Expected: PASS. Hand back: buildings baked and dropped by reason, compared with the OSM `buildingCount`; triangles near and far; size; the list of unmatched named stations and huts.
- [ ] **Step 5: Commit** `feat(data): LoD2 buildings in two levels of detail`.

### Task 9: Forest, trees and land cover

**Files:**
- Create: `tools/bake/trees.ts`, `tools/bake/trees/placement.ts`; outputs `public/data/landcover.zl`, `public/data/trees/index.json`, `public/data/trees/*.bin`, `tools/bake/reports/trees.json`
- Modify: `package.json` (script `bake:trees`)
- Test: `tests/data/placement.test.ts` (synthetic), `tests/data/trees.test.ts`

**Interfaces:**
- Consumes: the frozen `forest` extract, `FinestTerrain`, level-2 masks, building chunks (far-LOD roof triangles as footprints), `features.json` (lift supports, stations).
- Produces: land cover and tree files exactly as in `formats.ts`, and

```ts
export function treelineFactor(y: number, noise: number): number;   // 1 at ≤ 1550 m, linear to 0 at 1800 + noise (noise ∈ [−60, 60])
export function slopeFactor(slopeDeg: number): number;              // 1 below 35°, linear to 0 at 42°
export function suitability(x: number, z: number): number;          // forest polygon × treeline × slope × clearings, 0..1
export function poissonDisc(x0: number, z0: number, size: number, r: number, seed: number): { x: number; z: number }[];   // Bridson
```

Rules: the treeline noise is value noise with 400 m wavelength, seed 1. Slope is measured on the finest terrain over ±1 sample. Clearings (suitability 0): pixels with a non-zero mask id or snow/infrastructure SDF > −2 m; inside a building's far footprint grown by 3 m; within 12 m (horizontally) of a lift's support polyline; within 6 m of a station. Trees: Poisson disc r = 7.5 m per chunk, seed `tx * 1000 + tz`, each candidate kept with probability = suitability. Height `(14 + 12u) · (0.6 + 0.4 · treeline)`, yaw uniform, base y = finest − 0.5 m. Order: Fisher–Yates with the same seed. Land cover forest = 255 × mean suitability over 4 × 4 sub-samples per 10 m cell; builtUp = 255 × footprint coverage per cell, then a 3 × 3 box blur.

- [ ] **Step 1: Write the failing tests.**

```ts
// placement.test.ts
test('treeline and slope factors', () => {}); test('poisson spacing and determinism', () => { /* min distance ≥ r; same seed same points */ });
// trees.test.ts
test('files match the index', () => { /* header, 24 + 8·count bytes, total = Σ */ });
test('trees stand on the ground', () => { /* every 50th tree: |y − (heightAt − 0.5)| ≤ 0.08 */ });
test('no tree where it must not be', () => { /* no tree on a non-zero level-2 mask id; none within 3 m of a far footprint; none within 12 m of a
  lift line; none above 1860 m; none on slopes over 42° */ });
test('trees only in forest', () => { /* 10 000 seeded trees: each inside a forest polygon */ });
test('spacing', () => { /* 20 seeded chunks: min distance ≥ 7.4 m */ });
test('land cover agrees with the trees', () => { /* inflates to 10 485 760 bytes; cells with forest 0 hold no tree; per-100 m-block tree count vs mean
  forest value: correlation > 0.8 */ });
test('prefixes are even thinnings', () => { /* chunks with ≥ 2000 trees: the first 10% span ≥ 80% of the chunk's tree bounding box */ });
test('count and size', () => { /* total 1 000 000–4 500 000; trees ≤ 40 000 000 bytes; landcover.zl ≤ 4 000 000 bytes */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, run `npm run bake:trees`.
- [ ] **Step 4: Run `npm run test:data`.** Expected: PASS. Save `tools/bake/reports/forest-overview.png` (land cover forest channel, 4× reduced), look at it, and list it.
- [ ] **Step 5: Commit** `feat(data): forest, trees and land cover`.

### Task 10: Attribution, size check and release

Starts after Plan 2B Task 3 (which moves the app off the 30 m files this task deletes) and first-plan Task 10 (which creates `verify-apk.sh`) are merged.

**Files:**
- Create: `tools/bake/release.ts`; outputs `public/data/attribution.json`, `tools/bake/reports/release.json`
- Modify: `tools/android/verify-apk.sh` (data file list, 300 MB APK limit), `package.json` (scripts `bake:release`, `bake:all` = sources, pyramid, features, masks, buildings, trees, release; remove `bake:terrain`)
- Delete: `tools/bake/terrain.ts`, `public/data/height.bin`, `public/data/meta.json`
- Test: `tests/data/release.test.ts`

**Interfaces:**
- Produces `attribution.json`, lines in this order:
  - `bvv`: "Terrain and 3D buildings: Bayerische Vermessungsverwaltung – www.geodaten.bayern.de, licence CC BY 4.0. Resampled, merged and simplified for this map.", url `https://www.geodaten.bayern.de`
  - `osm`: "Pistes, lifts, huts, forest, water and roads: © OpenStreetMap contributors, ODbL.", url `https://www.openstreetmap.org/copyright`
  - `copernicus`: the attribution sentence required by `INFO/eula_F.pdf` of the Copernicus DEM, expected to be "Terrain outside Bavaria produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.", url `https://spacedata.copernicus.eu`

Expected sizes (bytes):

| Output | Files | Size |
|---|---|---|
| terrain tiles | 696 | 93 376 752 (exact) |
| `terrain/logic.bin` | 1 | 10 485 760 (exact) |
| masks | ≤ 420 | 5–15 M (cap 20 M) |
| `landcover.zl` | 1 | 1–4 M |
| `features.json` | 1 | 1–4 M (cap 6 M) |
| buildings | ≈ 150 chunks | 15–45 M (cap 60 M) |
| trees | ≈ 300 chunks | 12–35 M (cap 40 M) |
| JSON indexes, map, attribution | 5 | < 0.5 M |
| **total** | | ≈ 140–200 M, **cap 250 000 000** |

- [ ] **Step 1: Read the EULA.** `download` the Copernicus `INFO/eula_F.pdf` (path from the bucket listing), run `pdftotext`, copy the required attribution clause into `release.json`, and use its wording for the `copernicus` line if it differs from the expected text.
- [ ] **Step 2: Write the failing tests.**

```ts
test('attribution lists every source used', () => { /* ids exactly bvv, osm, copernicus (Copernicus because terrain.json reports
  samples with weight < 1); texts contain "Bayerische Vermessungsverwaltung", "© OpenStreetMap contributors", "Copernicus" */ });
test('every file is referenced and none is missing', () => { /* files under public/data == map.json, attribution.json, features.json,
  landcover.zl, terrain/index.json, terrain/logic.bin, tile and mask files from the index, buildings/index.json and its chunks,
  trees/index.json and its chunks */ });
test('size', () => { /* total ≤ 250 000 000; each row of the table within its cap */ });
test('formats', () => { /* each JSON has its format string; MapMeta fields as in Task 5 */ });
test('whole bake is deterministic', () => { /* release.json holds sha-256 of every file; recomputed hashes equal it */ });
```
- [ ] **Step 3: Run.** Expected: FAIL.
- [ ] **Step 4: Implement `release.ts`**, delete the legacy files, and update `verify-apk.sh` to require `assets/public/data/map.json`, `terrain/index.json`, `terrain/logic.bin`, `features.json`, `attribution.json`, one tile per level, and an APK under 300 MB. Then run `npm run bake:all` from a warm cache and confirm `release.json` is unchanged after a second run.
- [ ] **Step 5: Run `npm run test:data`, `npm test`, `npm run build`.** Expected: PASS (the app tests run on Plan 2B's code, which no longer reads the deleted files).
- [ ] **Step 6: Commit** `feat(data): attribution, size check and release of the stage 2 data`. Hand back the size table filled with real numbers.

---

## After the last task

The controller merges `stage2-data`, removes the worktree (`git worktree remove ../garmisch-data`), and tells the app track that real data is complete so Plan 2B Task 12 can run. The data side of the stage-end "what could not be done" list is: any lowered count floor, the Zugspitze summit result, unmatched named stations and huts, and pistes outside the detail areas.
