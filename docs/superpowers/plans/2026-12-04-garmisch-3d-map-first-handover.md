# Garmisch 3D Map — First Hand-over Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An installable Android package showing the real Garmisch–Farchant terrain as a stylised winter 3D map with trees, real-time sun, touch navigation and a diagnostics readout, so phone speed is measured before the detail is built on top.

**Architecture:** A Vite + TypeScript + three.js single-page app renders a tiled, level-of-detail terrain from a bundled heightmap, with instanced trees and a post-processing pass. All logic that can be pure (projection, sun, camera, tile selection, tree placement) is pure and unit-tested; the rendered app exposes a small test handle that Playwright drives in headless Chromium for screenshots, gestures and budget checks. Capacitor wraps the built site as an Android app.

**Tech Stack:** TypeScript, three.js 0.187, Vite 8, Vitest 5, `@playwright/test` 1.63.0 (must match the pre-installed browser; never run `playwright install`), Capacitor 9, Gradle, Node 22.

**Spec:** `docs/superpowers/specs/2026-12-04-garmisch-3d-map-design.md`

**Scope:** This plan is the spec's *first hand-over* ("terrain, trees and lighting only, in an installable package"). The second hand-over (OpenStreetMap pistes, lifts, huts, town, loipen, lakes, labels, tap cards, the labels setting, fine 1 m terrain, the three overlay hooks) gets its own plan after the owner reports phone speed.

**Execution:** Subagent-driven. The owner asked for implementer and reviewer agents to run on Opus 5.5 at high effort (`model: "opus"`, `effort: "high"`).

## Global Constraints

- Real terrain, **no vertical exaggeration**. World units are metres: `x` east, `y` up, `z` south, origin at the map centre.
- Works with **no network** at run time. All data ships in `public/data/`. No account, no server, no API key.
- Piece 1 may use **at most 70% of each budget**. Whole-frame limits, shadow pass included, for every camera preset: low 420,000 triangles / 70 draw calls; medium 1,050,000 / 105; high 2,100,000 / 150. Shadow map ≤ 1024 / 2048 / 4096. Rendered pixels capped at 1,200,000 / 2,500,000 / 4,000,000. These numbers are fixed; `lodD0`, `treeCap`, `treeDistance` are starting values to tune until the budget test passes.
- Landscape and portrait both work.
- After sunset the map stays readable (dusk or moonlit), never black.
- Personal sideload on one phone: debug-signed APK, no store packaging.
- Only hosts reachable today may be needed by Tasks 1–9: npm, Maven, Gradle, `s3.amazonaws.com`. Task 10 needs the Android SDK host and waits for the owner's network approval.
- Screenshot tests run headless with software rendering (about a second a frame). Use `?still=1` and render on demand; never wait on animation.
- Commit after every task on branch `ccr-ef7e0eac-y5bbr4`. No model names in commits or code.
- The spike is throwaway and not in the repository. Do not look for it.

## Review Focus

Things the spec implies but does not spell out, each pinned by a test in the task named:

1. **Graphics context lost** (app sent to background, phone reclaims memory): the map comes back, not a black screen. → Task 6.
2. **Rotation or resize mid-use**: picture is not stretched, camera keeps its target. → Task 8.
3. **Extreme gestures** (pinch to zero, fling past the map edge, NaN deltas): camera never goes under the ground, state never becomes non-finite. → Task 4.
4. **Phone clock at night**: scene is readable, not black. → Tasks 3 and 9.
5. **Data missing, corrupt, or no WebGL 2**: a plain message on screen, not a blank page. → Task 6.

---

## File Structure

```
package.json  tsconfig.json  vite.config.ts  vitest.config.ts  playwright.config.ts
index.html                      one canvas host, #loading, #error, #hud
public/data/height.bin          Uint16 LE decimetres, row-major, north to south
public/data/meta.json           MapMeta
src/main.ts                     boot: load data, build App, wire UI
src/app.ts                      App: owns renderer, scene, loop, resize, context loss
src/testApi.ts                  window.__garmisch
src/quality.ts                  Quality presets and budgets
src/geo/projection.ts           lat/lon <-> world metres
src/geo/heightfield.ts          height and slope sampling
src/sky/sun.ts                  sun position, lighting parameters (pure)
src/sky/skyRig.ts               lights, sky dome, fog; applies LightingParams
src/camera/mapCamera.ts         CameraState, limits, presets, gesture maths (pure)
src/camera/gestures.ts          pointer events -> mapCamera functions
src/camera/flyTo.ts             eased animation between states
src/terrain/tiles.ts            tile grid, LOD choice, tile geometry
src/terrain/terrainMaterial.ts  snow / rock / far-forest shader
src/terrain/terrainView.ts      keeps the right tile meshes in the scene
src/forest/placement.ts         density map and deterministic tree placement (pure)
src/forest/forestView.ts        instanced trees for near tiles
src/post/pipeline.ts            tilt-shift, grade, vignette
src/ui/hud.ts  src/ui/settings.ts  src/ui/diagnostics.ts  src/ui/styles.css
tools/bake/terrain.ts           fetch + stitch elevation tiles
tests/unit/*.test.ts            Vitest
tests/e2e/*.spec.ts             Playwright
tests/e2e/helpers.ts            open(page, params), touch helpers
android/                        generated by Capacitor
```

---

### Task 1: Project scaffold and geo core

**Files:**
- Create: `package.json`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `.gitignore`, `index.html`, `src/main.ts` (placeholder that logs nothing and renders nothing yet)
- Create: `src/geo/projection.ts`, `src/geo/heightfield.ts`
- Test: `tests/unit/projection.test.ts`, `tests/unit/heightfield.test.ts`

**Interfaces:**
- Produces:
```ts
export interface MapMeta { W: number; H: number; lonW: number; lonE: number; latN: number; latS: number;
  mPerPx: number; minElev: number; maxElev: number; source: string }
export class Projection {
  constructor(meta: MapMeta);
  readonly sizeX: number; readonly sizeZ: number;              // metres: W*mPerPx, H*mPerPx
  toWorld(lat: number, lon: number): { x: number; z: number }; // Web-Mercator inside the block
  toLatLon(x: number, z: number): { lat: number; lon: number };
}
export class Heightfield {
  constructor(meta: MapMeta, data: Uint16Array);               // decimetres
  readonly meta: MapMeta; readonly proj: Projection;
  cell(i: number, j: number): number;                          // metres, indices clamped
  heightAt(x: number, z: number): number;                      // bilinear, clamped at edges
  slopeDegAt(x: number, z: number): number;                    // central differences
  contains(x: number, z: number): boolean;
}
```
- `package.json` scripts: `dev`, `build` (`tsc --noEmit && vite build`), `test` (`vitest run`), `e2e` (`playwright test --trace off`), `bake:terrain` (`tsx tools/bake/terrain.ts`). Vite `base: './'` (the Android app loads from a file-like origin).

- [ ] **Step 1: Scaffold.** `npm init`, install `three`, and dev deps `typescript vite vitest tsx @types/three @types/node pngjs @types/pngjs @playwright/test@1.63.0`. `.gitignore`: `node_modules`, `dist`, `.cache`, `test-results`, `playwright-report`, `android/app/build`, `android/.gradle`.
- [ ] **Step 2: Write the failing tests.**

```ts
// projection.test.ts
const meta = { W: 1536, H: 1792, lonW: 10.9423828125, lonE: 11.2060546875,
  latN: 47.576525713746214, latS: 47.36859434521338, mPerPx: 12.916173131535267,
  minElev: 640, maxElev: 2954, source: 't' };
test('corners and centre', () => {
  const p = new Projection(meta);
  expect(p.sizeX).toBeCloseTo(1536 * meta.mPerPx, 6);
  const nw = p.toWorld(meta.latN, meta.lonW);
  expect(nw.x).toBeCloseTo(-p.sizeX / 2, 3); expect(nw.z).toBeCloseTo(-p.sizeZ / 2, 3);
  const se = p.toWorld(meta.latS, meta.lonE);
  expect(se.x).toBeCloseTo(p.sizeX / 2, 3); expect(se.z).toBeCloseTo(p.sizeZ / 2, 3);
});
test('round trip', () => {
  const p = new Projection(meta); const w = p.toWorld(47.4212, 10.9863); const g = p.toLatLon(w.x, w.z);
  expect(g.lat).toBeCloseTo(47.4212, 7); expect(g.lon).toBeCloseTo(10.9863, 7);
});
test('north is negative z, east is positive x', () => {
  const p = new Projection(meta);
  expect(p.toWorld(47.55, 11.0).z).toBeLessThan(p.toWorld(47.40, 11.0).z);
  expect(p.toWorld(47.5, 11.15).x).toBeGreaterThan(p.toWorld(47.5, 11.0).x);
});
// heightfield.test.ts — synthetic 5x5 field, mPerPx 10, height = 10 m per column (a 45° ramp to the east)
test('bilinear height on a ramp', () => { expect(hf.heightAt(-15, 0)).toBeCloseTo(5, 6); });
test('slope of a 45° ramp', () => { expect(hf.slopeDegAt(0, 0)).toBeCloseTo(45, 1); });
test('clamps outside the map', () => { expect(hf.heightAt(1e6, 0)).toBe(40); expect(hf.contains(1e6, 0)).toBe(false); });
test('decimetres to metres', () => { /* data value 12345 -> cell() === 1234.5 */ });
```
- [ ] **Step 3: Run `npm test`.** Expected: FAIL, modules not found.
- [ ] **Step 4: Implement `Projection` and `Heightfield`.** Mercator `y(lat) = asinh(tan(lat))`; `z` interpolates linearly in Mercator `y` between `latN` and `latS`.
- [ ] **Step 5: Run `npm test`.** Expected: PASS. Run `npm run build`. Expected: exits 0.
- [ ] **Step 6: Commit** `chore: scaffold project and geo core`.

### Task 2: Terrain data bake

**Files:**
- Create: `tools/bake/terrain.ts`, `public/data/height.bin`, `public/data/meta.json`
- Test: `tests/unit/terrainData.test.ts`

**Interfaces:**
- Consumes: `MapMeta`, `Heightfield`.
- Produces: the two data files, committed. `meta.source` = `"Mapzen Terrain Tiles (AWS Open Data), zoom 13"`.

Fixed values: zoom 13; box north 47.56, south 47.39, west 10.95, east 11.17; URL `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`; decode `metres = R*256 + G + B/256 - 32768`; store `round(metres*10)` as Uint16 little-endian. Expected result: 6 × 7 tiles, `W` 1536, `H` 1792, `mPerPx` ≈ 12.916 (`40075016.686 * cos(47.475°) / 2^13 / 256`). Cache downloaded tiles in `.cache/dem/`. Downloads are sometimes cut off mid-transfer by the proxy: retry each tile up to 5 times and verify it decodes as a 256 × 256 PNG before accepting it.

- [ ] **Step 1: Write the failing test** (reads the committed files):

```ts
test('file size matches meta', () => { expect(bytes.length).toBe(meta.W * meta.H * 2); expect(meta.W).toBe(1536); expect(meta.H).toBe(1792); });
test('elevation range is plausible', () => { expect(meta.minElev).toBeGreaterThan(600); expect(meta.minElev).toBeLessThan(700);
  expect(meta.maxElev).toBeGreaterThan(2900); expect(meta.maxElev).toBeLessThan(2970); });
const peakNear = (lat, lon, r = 150) => /* max heightAt over a 10 m grid within r metres */;
test('Zugspitze', () => { expect(Math.abs(peakNear(47.4212, 10.9863) - 2962)).toBeLessThan(30); });
test('Alpspitze', () => { expect(Math.abs(peakNear(47.4294, 11.0481) - 2628)).toBeLessThan(30); });
test('Farchant village', () => { const w = proj.toWorld(47.5297, 11.1117); expect(Math.abs(hf.heightAt(w.x, w.z) - 671)).toBeLessThan(25); });
test('no holes', () => { /* every sample between 500 and 3000 m */ });
```
The tolerances are wide because this source is roughly 30 m data. If a summit test fails by a small margin, report the measured value; do not widen a tolerance silently.
- [ ] **Step 2: Run `npm test`.** Expected: FAIL, files missing.
- [ ] **Step 3: Implement `tools/bake/terrain.ts`** and run `npm run bake:terrain`.
- [ ] **Step 4: Run `npm test`.** Expected: PASS.
- [ ] **Step 5: Commit** data files and tool: `feat: bake terrain heightmap`.

### Task 3: Sun and lighting parameters

**Files:**
- Create: `src/sky/sun.ts`
- Test: `tests/unit/sun.test.ts`

**Interfaces:**
- Produces:
```ts
export function sunPosition(date: Date, latDeg: number, lonDeg: number): { azimuthRad: number; elevationRad: number }; // azimuth clockwise from north
export interface LightingParams { lightDir: { x: number; y: number; z: number };   // unit vector towards the light, world axes
  sunColor: number; sunIntensity: number; hemiSky: number; hemiGround: number; hemiIntensity: number;
  skyTop: number; skyHorizon: number; fogColor: number; isNight: boolean }
export function lightingFor(azimuthRad: number, elevationRad: number): LightingParams;
export const GARMISCH = { lat: 47.49, lon: 11.09 };
```
Rules for `lightingFor`: full day at elevation ≥ 6° (warm white sun, intensity 3.1, sky blue hemisphere 1.9); blend to a warm low-sun look between 6° and −2°; below −2° `isNight` is true and the light becomes a fixed moon from the south-east at 35° elevation, cool blue, with `sunIntensity ≥ 0.6` and `hemiIntensity ≥ 0.5`. During the day `lightDir` never drops below 8° elevation (clamp), so shadows stay finite.

- [ ] **Step 1: Write the failing tests.**

```ts
const deg = (r: number) => r * 180 / Math.PI;
test('winter solstice solar noon', () => { const s = sunPosition(new Date('2026-12-21T11:14:00Z'), 47.49, 11.09);
  expect(deg(s.elevationRad)).toBeCloseTo(19.07, 0); expect(Math.abs(deg(s.azimuthRad) - 180)).toBeLessThan(2); });
test('summer solstice solar noon', () => { const s = sunPosition(new Date('2026-06-21T11:17:30Z'), 47.49, 11.09);
  expect(Math.abs(deg(s.elevationRad) - 65.95)).toBeLessThan(0.5); });
test('midnight is below the horizon', () => { expect(sunPosition(new Date('2026-12-21T23:00:00Z'), 47.49, 11.09).elevationRad).toBeLessThan(0); });
test('morning sun is in the east', () => { const a = deg(sunPosition(new Date('2026-12-21T08:00:00Z'), 47.49, 11.09).azimuthRad); expect(a).toBeGreaterThan(100); expect(a).toBeLessThan(160); });
test('never dark: light stays usable at every sun height', () => {
  for (let e = -60; e <= 70; e += 0.5) { const L = lightingFor(Math.PI, e * Math.PI / 180);
    expect(L.sunIntensity + L.hemiIntensity).toBeGreaterThanOrEqual(1.0); expect(L.lightDir.y).toBeGreaterThanOrEqual(0.13);
    expect(Math.hypot(L.lightDir.x, L.lightDir.y, L.lightDir.z)).toBeCloseTo(1, 5); } });
test('night flag', () => { expect(lightingFor(0, -0.2).isNight).toBe(true); expect(lightingFor(Math.PI, 0.3).isNight).toBe(false); });
test('south sun lights from +z', () => { expect(lightingFor(Math.PI, 0.4).lightDir.z).toBeGreaterThan(0.5); });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** using the NOAA low-accuracy solar position formulas (declination and equation of time from the fractional year).
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: sun position and lighting parameters`.

### Task 4: Map camera and gesture maths

**Files:**
- Create: `src/camera/mapCamera.ts`
- Test: `tests/unit/mapCamera.test.ts`

**Interfaces:**
- Consumes: `Heightfield`.
- Produces:
```ts
export interface CameraState { tx: number; tz: number; distance: number; azimuth: number; tilt: number }
// target is a ground point (world x,z). azimuth: radians, direction the camera looks, 0 = north, clockwise.
// tilt: radians above the horizon the camera sits at, as seen from the target (π/2 = straight down).
export const LIMITS = { minDistance: 250, maxDistance: 32000, minTilt: 12 * Math.PI / 180, maxTilt: 88 * Math.PI / 180, minClearance: 40 };
export const FOV_DEG = 32;
export type PresetName = 'overview' | 'classic' | 'zugspitze' | 'farchant';
export const PRESETS: Record<PresetName, { lat: number; lon: number; distance: number; azimuthDeg: number; tiltDeg: number }> = {
  overview:  { lat: 47.470, lon: 11.060, distance: 16000, azimuthDeg: 190, tiltDeg: 35 },
  classic:   { lat: 47.456, lon: 11.064, distance: 4500,  azimuthDeg: 200, tiltDeg: 28 },
  zugspitze: { lat: 47.418, lon: 10.985, distance: 5500,  azimuthDeg: 150, tiltDeg: 30 },
  farchant:  { lat: 47.528, lon: 11.110, distance: 3500,  azimuthDeg: 215, tiltDeg: 32 } };
export function presetState(name: PresetName, hf: Heightfield): CameraState;
export function cameraPosition(s: CameraState, hf: Heightfield): { x: number; y: number; z: number };
export function targetPosition(s: CameraState, hf: Heightfield): { x: number; y: number; z: number };
export function clampState(s: CameraState, hf: Heightfield): CameraState;
export function pan(s: CameraState, dxPx: number, dyPx: number, viewportH: number, hf: Heightfield): CameraState;
export function zoom(s: CameraState, scale: number, hf: Heightfield): CameraState;      // scale > 1 zooms in
export function rotate(s: CameraState, dAngle: number, hf: Heightfield): CameraState;
export function tiltBy(s: CameraState, dyPx: number, viewportH: number, hf: Heightfield): CameraState;
```
`clampState`: non-finite fields fall back to the `overview` preset's values; target kept inside the map; distance and tilt inside `LIMITS`; then, while the camera point is less than `minClearance` above the terrain under it, raise tilt (and once tilt is at max, raise distance). Every gesture function returns a clamped state. `pan` moves the ground with the finger: a full-height drag moves the target by the ground distance the view spans vertically at the target.

- [ ] **Step 1: Write the failing tests** against a `Heightfield` built from the committed data:

```ts
test('presets are valid and look at the right place', () => { for (const n of ['overview','classic','zugspitze','farchant'] as const) {
  const s = presetState(n, hf); expect(clampState(s, hf)).toEqual(s); const g = hf.proj.toLatLon(s.tx, s.tz); expect(g.lat).toBeCloseTo(PRESETS[n].lat, 4); } });
test('camera sits behind the target along the azimuth', () => { /* azimuth 0 (looking north): camera z > target z, same x */ });
test('zoom in halves the distance', () => { expect(zoom(s, 2, hf).distance).toBeCloseTo(s.distance / 2, 3); });
test('zoom respects limits', () => { expect(zoom(s, 1e9, hf).distance).toBeGreaterThanOrEqual(250); expect(zoom(s, 1e-9, hf).distance).toBeLessThanOrEqual(32000); });
test('pan: the ground follows the finger', () => { /* azimuth 0 (looking north), finger moves down the screen (dyPx > 0) -> target moves north: tz decreases, tx unchanged */ });
test('pan cannot leave the map', () => { const r = pan(s, 1e7, 1e7, 900, hf); expect(hf.contains(r.tx, r.tz)).toBe(true); });
test('rotate wraps', () => { const r = rotate(s, 7 * Math.PI, hf); expect(r.azimuth).toBeGreaterThanOrEqual(0); expect(r.azimuth).toBeLessThan(2 * Math.PI); });
test('never under the ground', () => { /* target in the Höllental gorge (47.445, 11.03), distance 250, tilt 12° -> camera y >= terrain + 40 */ });
test('fuzz: 5000 random gestures incl. 0, ±Infinity, NaN', () => { /* seeded RNG; after each step every field is finite, within LIMITS, in the map, and camera clearance >= 39.9 */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: map camera state and gesture maths`.

### Task 5: Terrain tiles and level of detail

**Files:**
- Create: `src/terrain/tiles.ts`, `src/quality.ts`
- Test: `tests/unit/tiles.test.ts`, `tests/unit/quality.test.ts`

**Interfaces:**
- Consumes: `Heightfield`.
- Produces:
```ts
// quality.ts
export type Quality = 'low' | 'medium' | 'high';
export interface QualityPreset { maxPixels: number; shadowMap: number; lodD0: number; treeCap: number; treeDistance: number;
  post: boolean; budget: { triangles: number; calls: number } }
export const QUALITY: Record<Quality, QualityPreset>;   // budgets, maxPixels, shadowMap exactly as in Global Constraints;
// starting values: lodD0 1500 / 2500 / 4000 m, treeCap 20000 / 60000 / 140000, treeDistance 2500 / 4000 / 7000 m, post false / true / true
export function pixelRatioFor(cssW: number, cssH: number, devicePixelRatio: number, maxPixels: number): number;
// tiles.ts
export const TILE_CELLS = 256; export const MAX_LOD = 4;
export interface Tile { ix: number; iz: number; i0: number; j0: number; cx: number; cz: number; minY: number; maxY: number; radius: number }
export function makeTiles(hf: Heightfield): Tile[];
export function lodFor(distance: number, d0: number): number;           // 0 below d0, +1 per doubling of distance, capped at MAX_LOD
export function buildTileGeometry(hf: Heightfield, tile: Tile, lod: number): THREE.BufferGeometry;
```
`buildTileGeometry`: a grid of `(n+1)²` vertices with `n = TILE_CELLS >> lod`, heights straight from `hf.cell`, normals computed from the **full-resolution** heightfield (so lighting does not change with LOD), plus a skirt strip on all four edges dropping `60 * 2^lod` metres to hide cracks between neighbours at different LODs. Attributes: `position`, `normal`. No `uv` (the material works in world space).

- [ ] **Step 1: Write the failing tests.**

```ts
test('42 tiles cover the map exactly once', () => { const t = makeTiles(hf); expect(t.length).toBe(42); /* union of [i0,i0+256)x[j0,j0+256) covers 1536x1792 with no overlap */ });
test('tile bounds are real', () => { /* minY/maxY equal the min/max of hf.cell over the tile incl. its far edge */ });
test('lodFor', () => { expect(lodFor(100, 2500)).toBe(0); expect(lodFor(2499, 2500)).toBe(0); expect(lodFor(2500, 2500)).toBe(1);
  expect(lodFor(5000, 2500)).toBe(2); expect(lodFor(1e9, 2500)).toBe(4); expect(lodFor(NaN, 2500)).toBe(4); });
test('geometry size per lod', () => { for (const lod of [0, 2, 4]) { const n = 256 >> lod; const g = buildTileGeometry(hf, tiles[0], lod);
  expect(g.index!.count / 3).toBe(2 * n * n + 8 * n); } });
test('grid heights are real elevations', () => { /* lod 3: every grid vertex y equals hf.heightAt(x, z) within 0.05 */ });
test('neighbours share edge vertices at equal lod', () => { /* east edge of tile (0,0) equals west edge of tile (1,0) at lod 1 */ });
test('normals are unit and mostly up', () => { /* length ≈ 1; y > 0 for all */ });
test('pixel cap', () => { expect(pixelRatioFor(412, 915, 3, 2_500_000)).toBeCloseTo(Math.sqrt(2_500_000 / (412 * 915)), 3);
  expect(pixelRatioFor(412, 915, 1, 2_500_000)).toBe(1); });
test('budgets are 70% of the spec', () => { expect(QUALITY.medium.budget).toEqual({ triangles: 1_050_000, calls: 105 });
  expect(QUALITY.low.budget).toEqual({ triangles: 420_000, calls: 70 }); expect(QUALITY.high.budget).toEqual({ triangles: 2_100_000, calls: 150 }); });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: terrain tiles, level of detail, quality presets`.

### Task 6: The rendered app — terrain, sky, test handle, failure states

**Files:**
- Create: `src/app.ts`, `src/testApi.ts`, `src/sky/skyRig.ts`, `src/terrain/terrainMaterial.ts`, `src/terrain/terrainView.ts`, `playwright.config.ts`, `tests/e2e/helpers.ts`
- Modify: `src/main.ts`, `index.html`
- Test: `tests/e2e/smoke.spec.ts`, `tests/e2e/budgets.spec.ts`, `tests/e2e/failure.spec.ts`

**Interfaces:**
- Consumes: everything from Tasks 1–5.
- Produces:
```ts
// app.ts
export class App {
  static create(host: HTMLElement, opts: { quality: Quality; still: boolean; time: Date | null }): Promise<App>;
  readonly hf: Heightfield; camera: CameraState;
  setCamera(s: CameraState): void; setQuality(q: Quality): void; setTime(d: Date | null): void;   // null = follow the clock
  frame(): Promise<void>;                                   // render exactly one frame, resolve after it
  stats(): { triangles: number; calls: number; pixels: number; fps: number; gpu: string };
  readonly scene: THREE.Scene; onFrame(cb: (dtSeconds: number) => void): void;   // for Tasks 7–9
}
// testApi.ts — window.__garmisch
export interface TestApi { ready: Promise<void>; getCamera(): CameraState; setCamera(s: Partial<CameraState>): void;
  flyTo(name: PresetName, animate?: boolean): Promise<void>; setQuality(q: Quality): void; setTime(iso: string | null): void;
  stats(): ReturnType<App['stats']>; frame(): Promise<void> }
// tests/e2e/helpers.ts
export async function open(page: Page, params?: Record<string, string>): Promise<void>;   // goto, await __garmisch.ready, fail on console errors
```
- URL parameters: `view` (preset name, default `overview`), `quality` (default: `localStorage['garmisch.quality']` or `medium`), `time` (ISO instant), `still=1` (no continuous loop), `diag=1`.
- Whole-frame stats: set `renderer.info.autoReset = false` and call `renderer.info.reset()` once at the start of each frame, so shadow and post passes are counted.
- `terrainView`: each frame, for every tile in the camera frustum choose `lodFor(distance from camera to tile centre, QUALITY[q].lodD0)` and show that mesh; build geometries lazily and cache them; dispose the cache on quality change. Also adds one dark box under the whole map (top at the lowest elevation) so the edges read as a clean-cut diorama block.
- `terrainMaterial`: `MeshStandardMaterial` extended in the shader, world-space. Snow `#f6faff` drifting to `#e2eefc` with low-frequency noise. Rock where the surface is steep: blend starts at 36° (lowered by up to 6° between 1700 m and 2600 m, ±5° noise) over a 7° band; rock colour between `#767074` and `#968a80` with soft irregular strata (not regular stripes). Roughness 0.92.
- `skyRig`: one directional light with soft shadows fitted around the camera target (size scales with camera distance), one hemisphere light, gradient sky dome with a sun glow, exponential haze; all driven by `lightingFor`. Shadow map size from the quality preset.
- `index.html`: `#loading` ("Loading the mountain…") shown until the first frame; `#error` hidden unless set. Exact copy: data failure → "Map data could not be loaded."; no WebGL 2 → "This phone cannot show the 3D map (WebGL 2 is missing)."
- Context loss: on `webglcontextlost` call `preventDefault()` and show `#loading`; on `webglcontextrestored` rebuild what three.js does not restore itself and render again.
- `playwright.config.ts`: `webServer` runs `vite preview --port 4173` after `npm run build`; one worker; timeout 180 s per test; `use.trace: 'off'`; projects `portrait` (412 × 915) and `landscape` (915 × 412), `deviceScaleFactor: 1`.

- [ ] **Step 1: Write the failing e2e tests.**

```ts
// smoke.spec.ts
test('boots, shows terrain, no console errors', async ({ page }) => { await open(page, { still: '1' });
  await expect(page.locator('#loading')).toBeHidden(); await expect(page.locator('#error')).toBeHidden();
  const s = await page.evaluate(() => window.__garmisch.stats()); expect(s.triangles).toBeGreaterThan(10_000); expect(s.gpu.length).toBeGreaterThan(0);
  /* canvas is not a flat colour: sample 5x5 pixels of a screenshot, at least 4 distinct colours */ });
test('view parameter selects a preset', async ({ page }) => { await open(page, { still: '1', view: 'farchant' });
  /* getCamera() equals presetState('farchant') within 1e-6 */ });
// budgets.spec.ts
for (const q of ['low', 'medium', 'high']) for (const v of ['overview', 'classic', 'zugspitze', 'farchant'])
  test(`budget ${q} ${v}`, async ({ page }) => { await open(page, { still: '1', quality: q, view: v }); await page.evaluate(() => window.__garmisch.frame());
    const s = await page.evaluate(() => window.__garmisch.stats()); const b = BUDGET[q];   // literal copy of the Global Constraints numbers
    expect(s.triangles).toBeLessThanOrEqual(b.triangles); expect(s.calls).toBeLessThanOrEqual(b.calls); expect(s.pixels).toBeLessThanOrEqual(b.maxPixels); });
// failure.spec.ts
test('missing data shows a message', async ({ page }) => { await page.route('**/data/height.bin', r => r.abort()); await page.goto('/?still=1');
  await expect(page.locator('#error')).toHaveText('Map data could not be loaded.'); });
test('truncated data shows a message', async ({ page }) => { /* fulfil height.bin with 100 bytes -> same message */ });
test('no WebGL 2 shows a message', async ({ page }) => { await page.addInitScript(() => { const g = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t: string, ...a: any[]) { return t === 'webgl2' ? null : g.call(this, t, ...a); } as any; });
  await page.goto('/?still=1'); await expect(page.locator('#error')).toHaveText('This phone cannot show the 3D map (WebGL 2 is missing).'); });
test('recovers from a lost graphics context', async ({ page }) => { await open(page, { still: '1' });
  /* getExtension('WEBGL_lose_context').loseContext(); then restoreContext(); await frame(); #loading hidden; stats().triangles > 10_000; canvas not a flat colour */ });
```
- [ ] **Step 2: Run `npm run e2e`.** Expected: FAIL.
- [ ] **Step 3: Implement.** Tune `lodD0` per quality until the budget tests pass with terrain alone using no more than about 40% of the triangle budget (trees come next).
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS.
- [ ] **Step 5: Save review screenshots** of the four presets (both orientations, medium) to `test-results/review/` and list their paths in the hand-back so the controller can look at them.
- [ ] **Step 6: Commit** `feat: render terrain with sky, budgets and failure handling`.

### Task 7: Forest

**Files:**
- Create: `src/forest/placement.ts`, `src/forest/forestView.ts`
- Modify: `src/app.ts`, `src/terrain/terrainMaterial.ts`
- Test: `tests/unit/placement.test.ts`; re-run `tests/e2e/budgets.spec.ts`

**Interfaces:**
- Consumes: `Heightfield`, `Tile`, `QUALITY`, `App.scene`, `App.onFrame`.
- Produces:
```ts
export const TREELINE_M = 1720;
export function buildDensityMap(hf: Heightfield): { width: number; height: number; data: Uint8Array };   // 384 x 448, 0..255, one value per ~52 m
export interface TreeInstance { x: number; y: number; z: number; height: number; yaw: number }
export function placeTrees(hf: Heightfield, density: ReturnType<typeof buildDensityMap>, tile: Tile, maxCount: number): TreeInstance[];
```
Density rules (stand-in until real forest outlines arrive in the second hand-over): zero above `TREELINE_M` ± 130 m of low-frequency noise; zero on slopes over 38°; multiplied by 0.06 on ground below 900 m that is flatter than 5° (valley meadows and town); otherwise smooth noise patches. `placeTrees` is deterministic per tile (seed from `ix`, `iz`), returns at most `maxCount`, tree height 14–26 m. The density map is the single source of truth: `forestView` uses it for placement, and `terrainMaterial` samples it as a texture to tint distant ground dark green where trees are not drawn, fading out inside `treeDistance` so there is no visible pop.

`forestView`: one `InstancedMesh` per tile within `treeDistance` of the camera target, built lazily, total instances capped at `treeCap` (nearest tiles first). Tree model: three stacked open cones, six sides, flat-shaded, green (`#1d5a3c`, `#26704a`, `#31845a`) with white tips; no more than 18 triangles a tree.

- [ ] **Step 1: Write the failing tests.**

```ts
test('density map shape', () => { const d = buildDensityMap(hf); expect([d.width, d.height]).toEqual([384, 448]); /* some zeros, some > 128 */ });
test('deterministic', () => { expect(placeTrees(hf, d, tiles[10], 5000)).toEqual(placeTrees(hf, d, tiles[10], 5000)); });
test('respects the cap', () => { expect(placeTrees(hf, d, tiles[10], 100).length).toBeLessThanOrEqual(100); });
test('no trees high up, on cliffs, or outside the tile', () => { for (const t of all) { expect(t.y).toBeLessThan(1720 + 131); expect(hf.slopeDegAt(t.x, t.z)).toBeLessThanOrEqual(38.5);
  /* inside tile bounds; y within 1.5 m of hf.heightAt */ } });
test('summit tile is bare, valley-side tile is wooded', () => { /* tile containing Zugspitze: < 50 trees at cap 5000; tile containing 47.47, 11.08: > 1000 */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** placement, the view and the far tint.
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS, including every budget test. Tune `treeCap` and `treeDistance` (not the budgets) if needed.
- [ ] **Step 5: Save review screenshots** as in Task 6.
- [ ] **Step 6: Commit** `feat: forest with instanced trees and far tint`.

### Task 8: Touch navigation, fly-to, HUD, settings, diagnostics

**Files:**
- Create: `src/camera/gestures.ts`, `src/camera/flyTo.ts`, `src/ui/hud.ts`, `src/ui/settings.ts`, `src/ui/diagnostics.ts`, `src/ui/styles.css`
- Modify: `src/main.ts`, `src/app.ts`, `src/testApi.ts`, `index.html`
- Test: `tests/unit/flyTo.test.ts`, `tests/e2e/gestures.spec.ts`, `tests/e2e/ui.spec.ts`

**Interfaces:**
- Consumes: `mapCamera` functions, `App`.
- Produces:
```ts
export function attachGestures(el: HTMLElement, app: App): () => void;     // returns detach
export function interpolate(a: CameraState, b: CameraState, t: number): CameraState;   // eased; azimuth takes the short way round
export function flyTo(app: App, to: CameraState, ms?: number): Promise<void>;          // default 1200 ms; a new gesture cancels it
```
- Gestures (Pointer Events, `touch-action: none` on the canvas): one finger drag = `pan`; two fingers = `zoom` by the change in finger spacing, `rotate` by the change in the angle between them, and `tiltBy` by the vertical movement of their midpoint, all in the same frame. Mouse for desktop testing: drag = pan, wheel = zoom, right-drag = rotate and tilt.
- HUD, exact copy and ids: buttons `#go-classic` "Classic", `#go-zugspitze` "Zugspitze", `#go-farchant` "Farchant"; `#compass` (needle shows north; tap flies to azimuth 0 keeping everything else); `#open-settings` (gear).
- Settings sheet `#settings`: "Quality" with `#q-low` "Low", `#q-medium` "Medium", `#q-high` "High" (saved to `localStorage['garmisch.quality']`); "Time of day" with `#time-now` "Now" toggle (on by default) and `#time-slider` (minutes 0–1439 of today, local time; moving it turns "Now" off); `#diag-toggle` "Diagnostics"; attribution line: "Terrain: Mapzen Terrain Tiles on AWS (includes EU-DEM © European Union, Copernicus, and SRTM, NASA/USGS)."
- Diagnostics overlay `#diag`: frames per second (average over the last second), quality, triangles, draw calls, rendered pixels, graphics chip string. Hidden unless toggled or `diag=1`.
- Resize and rotation: on `resize`, recompute the pixel ratio with `pixelRatioFor`, resize renderer and post chain, update camera aspect, keep `CameraState` unchanged.
- With "Now" on, the sun is recomputed at least once a minute.
- Look: calm, snowy, translucent controls that do not compete with the map; thumb-reachable; respects display cut-outs with `env(safe-area-inset-*)`. Details are the implementer's.

- [ ] **Step 1: Write the failing tests.**

```ts
// flyTo.test.ts
test('ends exactly at the goal', () => { expect(interpolate(a, b, 1)).toEqual(b); expect(interpolate(a, b, 0)).toEqual(a); });
test('azimuth takes the short way', () => { /* 350° -> 10°: at t = 0.5 azimuth is 0° ± 1°, not 180° */ });
// gestures.spec.ts — touch via CDP Input.dispatchTouchEvent, helpers in tests/e2e/helpers.ts
test('one-finger drag pans', async () => { /* setCamera({azimuth: 0}); drag 200 px down: target moves north (tz decreases), distance/azimuth/tilt unchanged */ });
test('pinch out zooms in', async () => { /* fingers 100 px -> 300 px apart: distance ≈ before / 3 (±10%) */ });
test('twist rotates', async () => { /* rotate the finger pair by 90°: |Δazimuth| ≈ 90° ± 8° */ });
test('two-finger vertical drag tilts', async () => { /* both fingers 150 px up: tilt changes, target unchanged ±1 m */ });
test('pinching to nothing is safe', async () => { /* fingers converge to the same point: state finite and within LIMITS */ });
// ui.spec.ts
test('fly-to buttons', async () => { /* tap #go-zugspitze, await idle: getCamera() equals presetState('zugspitze') within 1e-3 */ });
test('compass resets north', async () => { /* setCamera({azimuth: 2}); tap #compass; azimuth ≈ 0 (mod 2π) */ });
test('quality persists', async () => { /* tap #q-low, reload without quality param: stats().pixels <= 1_200_000 and #q-low is selected */ });
test('diagnostics shows speed and chip', async () => { /* enable #diag-toggle: #diag text matches /fps/i and contains stats().gpu */ });
test('time slider moves the sun and turns Now off', async () => { /* set slider to 1320 (22:00): #time-now unchecked; screenshot mean brightness lower than at 720 but above 40/255 */ });
test('rotation keeps the picture right', async () => { /* portrait -> page.setViewportSize(915, 412): canvas fills the window, camera aspect = 915/412 ± 0.01, CameraState unchanged, stats().pixels within the cap */ });
```
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run `npm test && npm run e2e`.** Expected: PASS.
- [ ] **Step 5: Save review screenshots** with the HUD, the settings sheet open, and diagnostics on, both orientations.
- [ ] **Step 6: Commit** `feat: touch navigation, fly-to, settings and diagnostics`.

### Task 9: The look — post-processing, night check, visual baselines

**Files:**
- Create: `src/post/pipeline.ts`, `tests/e2e/visual.spec.ts`
- Modify: `src/app.ts`, `src/sky/skyRig.ts`, `src/terrain/terrainMaterial.ts` as the look pass needs
- Test: `tests/unit/pipeline.test.ts`, `tests/e2e/visual.spec.ts`, re-run budgets

**Interfaces:**
- Consumes: `App`, `QUALITY[q].post`.
- Produces:
```ts
export function tiltShiftAmount(distance: number): number;   // 1 at <= 2000 m, 0 at >= 12000 m, smooth in between
export class PostPipeline { constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera);
  setSize(w: number, h: number, pixelRatio: number): void; render(distance: number, isNight: boolean): void; dispose(): void }
```
Passes: scene, separable tilt-shift blur (sharp band across the middle 40% of the screen, strength × `tiltShiftAmount`, enough taps that no grid pattern shows), grade (slight saturation lift, cool shadows, warm highlights, gentle vignette), output. With `post: false` the app renders straight to the screen.

The bar is the Grand Mountain Adventure miniature look: clean bright snow with blue shade, readable rock, toy-like trees, long soft shadows, soft haze. This task includes a look pass over the materials and light from Tasks 6–7.

- [ ] **Step 1: Write the failing tests.**

```ts
// pipeline.test.ts
test('tilt-shift eases off when zoomed out', () => { expect(tiltShiftAmount(500)).toBe(1); expect(tiltShiftAmount(2000)).toBe(1);
  expect(tiltShiftAmount(12000)).toBe(0); expect(tiltShiftAmount(50000)).toBe(0); const m = tiltShiftAmount(7000); expect(m).toBeGreaterThan(0); expect(m).toBeLessThan(1); });
// visual.spec.ts — fixed time 2026-12-21T12:30:00Z, quality medium, still=1
for (const v of ['overview', 'classic', 'zugspitze', 'farchant'])
  test(`look ${v}`, async ({ page }) => { await open(page, { still: '1', view: v, time: '2026-12-21T12:30:00Z' });
    await page.evaluate(() => window.__garmisch.frame()); await expect(page).toHaveScreenshot(`${v}.png`, { maxDiffPixelRatio: 0.02 }); });
test('night is readable', async ({ page }) => { await open(page, { still: '1', view: 'classic', time: '2026-12-21T22:00:00Z' });
  /* mean brightness of the lower two thirds of the screenshot between 40 and 150 of 255; standard deviation > 12 (terrain shapes visible) */
  await expect(page).toHaveScreenshot('classic-night.png', { maxDiffPixelRatio: 0.02 }); });
test('low quality renders without post', async ({ page }) => { /* quality=low: no console errors, canvas not a flat colour */ });
```
- [ ] **Step 2: Run.** Expected: unit FAIL; visual tests fail for missing baselines.
- [ ] **Step 3: Implement** the pipeline and the look pass.
- [ ] **Step 4: Generate baselines** with `npx playwright test tests/e2e/visual.spec.ts --update-snapshots --trace off`, then **open every baseline image and look at it**. Fix anything that looks wrong (banding, black shadows, grid patterns in the blur, teal trees, flat light) and regenerate. Do not commit a baseline that has not been looked at.
- [ ] **Step 5: Run `npm test && npm run e2e`.** Expected: PASS, budgets included.
- [ ] **Step 6: Commit** baselines and code: `feat: post-processing and visual baselines`. List the baseline paths in the hand-back for the controller to inspect.

### Task 10: Android package

**Blocked until the owner approves network access** to the Android SDK host (`dl.google.com`). The controller requests this before dispatching the task.

**Files:**
- Create: `capacitor.config.ts`, `android/` (generated), `tools/android/setup-sdk.sh`, `tools/android/verify-apk.sh`
- Modify: `package.json` (scripts `android:build`), `android/app/src/main/AndroidManifest.xml`, `android/app/src/main/java/.../MainActivity.java`

**Interfaces:**
- Consumes: `npm run build` output in `dist/`.
- Produces: `android/app/build/outputs/apk/debug/app-debug.apk`; `npm run android:build` = `npm run build && npx cap sync android && cd android && ./gradlew assembleDebug`.

Fixed values: app id `de.garmisch.map3d`; app name "Garmisch 3D"; `webDir: 'dist'`; no orientation lock (both orientations); immersive full screen (system bars hidden, swipe to reveal); screen stays on while the app is in front; hardware acceleration on; no internet permission needed for this hand-over, leave Capacitor's default. Install `@capacitor/core @capacitor/cli @capacitor/android` at major version 9 and follow its stated Java, Gradle and SDK level requirements (`npx cap doctor`); if the installed Java is too old for it, report that instead of downgrading Capacitor silently. `setup-sdk.sh` installs the Android command-line tools, the platform and build-tools that Capacitor asks for into `$HOME/android-sdk`, and accepts licences non-interactively.

- [ ] **Step 1: Write `tools/android/verify-apk.sh`** (the failing check): exits non-zero unless the APK exists, is under 150 MB, and `unzip -l` lists `assets/public/index.html`, `assets/public/data/height.bin`, `assets/public/data/meta.json`; prints the APK size and its SHA-256.
- [ ] **Step 2: Run it.** Expected: FAIL, no APK.
- [ ] **Step 3: Set up the SDK, add Capacitor, configure, build** with `npm run android:build`.
- [ ] **Step 4: Run `tools/android/verify-apk.sh`.** Expected: PASS.
- [ ] **Step 5: Emulator smoke test, time-boxed to 30 minutes.** There is no hardware acceleration here. Try an x86_64 system image with `-no-accel -no-window -gpu swiftshader_indirect`; if it boots, install the APK, launch it, wait, and save `adb exec-out screencap -p`. Report honestly whichever happened: screenshot path, or "did not boot within the time box". Not being able to run it is an accepted outcome, not a failure of the task.
- [ ] **Step 6: Commit** the Android project (not build outputs): `feat: Android package`. Report the APK path.

---

## After the last task

The controller copies the APK into the repository root as `garmisch-3d-debug.apk` only for hand-over (not committed), sends it to the owner with the review screenshots, and asks for one screenshot from the phone with diagnostics on at each quality level. That measurement opens the plan for the second hand-over.
