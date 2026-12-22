/** The test handle, window.__garmisch: drives the app from end-to-end tests. */
import type { App } from './app';
import { flyTo, isMoving } from './camera/flyTo';
import { clampState, presetState, type CameraState, type PresetName } from './camera/mapCamera';
import type { Busyness, Overlays } from './overlays/hooks';
import type { PickHit } from './pick/pick';
import type { Quality } from './quality';
import type { TestSky } from './live/skyLayer';
import type { TestRain } from './live/precipCore';
import type { PrecipAt, PrecipLayer } from './live/precipLayer';
import type { SnowTestField } from './snow/snowLayer';
import { setForestProbe } from './terrain/terrainMaterial';
import { shownCard } from './ui/card';

export interface TestApi {
  /** Resolves once the first frame is drawn; rejects if the app could not start. */
  ready: Promise<void>;
  getCamera(): CameraState;
  /** Changes some camera fields; the result is clamped into the valid range. */
  setCamera(s: Partial<CameraState>): void;
  /**
   * Moves to a preset view and resolves after the next frame once there. In the live loop it flies
   * there (unless animate is false); in still mode it jumps, so pictures stay the same run to run.
   */
  flyTo(name: PresetName, animate?: boolean): Promise<void>;
  /** As flyTo, to any camera state (clamped). */
  flyToState(s: CameraState, animate?: boolean): Promise<void>;
  /**
   * Resolves once the warm-up after the first complete frame of the live loop has run (App.warmed): the programs and
   * buffers drawn only near the towns are ready. At once in still mode.
   */
  warmed(): Promise<void>;
  /** True while a flight or the glide after a gesture is moving the camera. */
  moving(): boolean;
  /** Width over height of the camera's view. */
  aspect(): number;
  setQuality(q: Quality): void;
  /** Fixes the time of day to an ISO instant; null follows the clock. */
  setTime(iso: string | null): void;
  stats(): ReturnType<App['stats']>;
  frame(): Promise<void>;
  /** Draws frames until the terrain (later: every view) has nothing pending and no fade running, and the lifts are in. */
  settle(): Promise<void>;
  terrainStats(): ReturnType<App['terrainView']['stats']>;
  /** The forest's figures: its last frame, the trees' reach, chunks part way through arriving, chunks held, and more. */
  forestStats(): ReturnType<App['forestView']['stats']>;
  /** Holds the trees' reach at m metres (null: as the screen asks); the next frame drawn shows it. */
  forestReach(m: number | null): void;
  /**
   * Marks every terrain pixel where the forest's stand-in draws its crown pattern where the trees stand whole (within
   * 0.6 of their reach): magenta
   * (255, 0, 255) where its chunk's trees are drawn, cyan (0, 255, 255) elsewhere (the terrain's program is made again).
   */
  forestProbe(on: boolean): void;
  /** The buildings' ranges, cells, memory and update times; reset: start a new worst update time. */
  buildingStats(reset?: boolean): ReturnType<App['buildingView']['stats']>;
  /** Shows or hides the buildings (still chosen and counted as before); resolves once a frame is drawn so. */
  showBuildings(shown: boolean): Promise<void>;
  /** The lifts' models, carriers, triangles, chalets and stations drawn, and whether they keep the loop going. */
  liftStats(): ReturnType<App['liftView']['stats']>;
  /** Shows or hides the lifts (cables, models, carriers); resolves once a frame is drawn so. */
  showLifts(shown: boolean): Promise<void>;
  /**
   * Scales the terrain's level-of-detail ranges (1: the quality's), leaving the camera where it is; resolves once a
   * frame is drawn with them, and rejects if it throws.
   */
  setTerrainLodScale(k: number): Promise<void>;
  /** Scales the streets' reach (1: the quality's); resolves once a frame is drawn with it. */
  setStreetReachScale(k: number): Promise<void>;
  /** Height of the terrain as drawn at world (x, z). */
  heightAt(x: number, z: number): number;
  /**
   * Where a world point appears, in CSS pixels (off screen too); visible: in front of the camera and on screen; inFront:
   * between the camera's near and far planes.
   */
  project(x: number, y: number, z: number): { x: number; y: number; visible: boolean; inFront: boolean };
  /** The app's overlay hooks (weather, busyness, car parks). */
  readonly overlays: Overlays;
  /** The snow layer's client. */
  snow(): App['snow'];
  /**
   * A fixed test field instead of the snow frames (snow/snowLayer.ts setTestField; a function made in the page gives the
   * quantities at each 40 m cell), or the frames again (null); resolves once a frame is drawn so.
   */
  snowField(field: SnowTestField | null): Promise<void>;
  /** The snow at world (x, z) and the time shown, as drawn (mm); null without frames or outside the grid. */
  snowSample(x: number, z: number): ReturnType<App['snowLayer']['sampleAt']>;
  /** The live client. */
  live(): App['live'];
  /** The name labels shown, as placed in the last frame (CSS px boxes). */
  labels(): ReturnType<App['labels']>;
  /** Shows or hides the name labels (not saved; the settings' switch saves). */
  setLabels(on: boolean): void;
  /** How many labels there are and are shown, placements so far, the last and slowest placement (ms); null without labels. */
  labelStats(): ReturnType<App['labelStats']>;
  /** What a tap at client point (clientX, clientY) would pick (opening nothing). */
  pick(clientX: number, clientY: number): PickHit | null;
  /** The card shown: its title, subtitle and facts; null when none is open. */
  card(): { title: string; sub: string; facts: string[] } | null;
  /** The busyness figures: planned, drawn in the last frame (in all, by piste, by lift), triangles, whether they move. */
  figureStats(): ReturnType<App['figureView']['stats']>;
  /**
   * The snow on the pistes as the figures see it: cover 0..1 at (x, z) from `cover` (a function made in the page) instead
   * of the snow frames, or the frames again (null); resolves once a frame is drawn so.
   */
  figureSnow(cover: ((x: number, z: number) => number) | null): Promise<void>;
  /** Sets the busyness hook as the live client would (with live=off), and resolves once a frame is drawn with it. */
  setBusyness(b: Busyness | null): Promise<void>;
  /** As if the map had not been touched for two minutes: the live motion holds still; resolves after a frame. */
  holdStill(): Promise<void>;
  /** Draws a fixed test sky instead of the live one (null: the live one again); resolves once a frame shows it. */
  setTestSky(kind: TestSky | null): Promise<void>;
  /**
   * The sky's test modes: 'opacity' draws clouds and fog in magenta (255, 0, 255) at their opacity, 'shadow' shows every
   * surface's cloud shadow alone (grey: the share of direct light left), null draws them normally; resolves after a frame.
   */
  skyDebug(mode: 'opacity' | 'shadow' | null): Promise<void>;
  /** The light under the live sky this frame: the sun's scale, the sky's grey, the haze's scale. */
  skyLight(): { sunScale: number; grey: number; haze: number };
  /** Draws a fixed test rain instead of the radar's (null: the radar's again); resolves once a frame shows it. */
  setTestRain(kind: TestRain | null): Promise<void>;
  /**
   * The rain and snow's test modes: 'veil' draws the veil in magenta (255, 0, 255) at its opacity and no particles,
   * 'particles' draws the particles in magenta at theirs and no veil, 'particles-unoccluded' the same with nothing
   * hiding them (no depth test), 'streaks' and 'streaks-unoccluded' the same with the rain's streaks alone; null draws
   * them normally; resolves after a frame.
   */
  precipDebug(mode: 'veil' | 'particles' | 'particles-unoccluded' | 'streaks' | 'streaks-unoccluded' | null): Promise<void>;
  /** What the last frame drew of the rain and snow: veil on, its top, the particles' box, wet, particles, snow share at the
   *  target, the particles' ground (lowest, highest), their carriage and fall, and the motion time they were moved to. */
  precipStats(): ReturnType<PrecipLayer['stats']>;
  /** Precipitation at world (x, z) and the time shown, as a tap card says it. */
  precipAt(x: number, z: number): PrecipAt;
  /** The time chip's note for the time shown ('no radar for this time', or ''). */
  precipNote(): string;
}

declare global {
  interface Window { __garmisch: TestApi }
}

/** Builds the test handle around the app that appReady resolves to, once its first frame is drawn. */
export function createTestApi(appReady: Promise<App>): TestApi {
  let app: App | null = null;
  const ready = appReady.then((a) => { app = a; });
  const need = (): App => {
    if (!app) throw new Error('The map is not ready yet');
    return app;
  };
  return {
    ready,
    getCamera: () => need().camera,
    setCamera: (s) => {
      const a = need();
      a.setCamera(clampState({ ...a.camera, ...s }, a.hf));
    },
    flyTo: async (name, animate = true) => {
      const a = need();
      await flyTo(a, presetState(name, a.hf, a.aspect), animate ? undefined : 0);
      await a.frame();
    },
    flyToState: async (s, animate = true) => {
      const a = need();
      await flyTo(a, clampState(s, a.hf), animate ? undefined : 0);
      await a.frame();
    },
    warmed: () => need().warmed(),
    moving: () => isMoving(need()),
    aspect: () => need().aspect,
    setQuality: (q) => need().setQuality(q),
    setTime: (iso) => {
      const d = iso === null ? null : new Date(iso);
      if (d && Number.isNaN(d.getTime())) throw new Error(`Not an ISO instant: ${iso}`);
      need().setTime(d);
    },
    stats: () => need().stats(),
    frame: () => need().frame(),
    settle: async () => {
      const a = need();
      // The snow comes in after the map's first frame: a picture waits for its frames.
      await a.snow.loaded;
      // A frame resolves once the scene is complete (still mode draws only then); one more draws what settled.
      await a.frame();
      await a.terrainView.whenSettled();
      // The lifts come in after the first frames (fitted off the frame loop): until they are all in.
      while (a.liftView.stats().pending) await a.frame();
      await a.frame();
    },
    terrainStats: () => need().terrainView.stats(),
    forestStats: () => need().forestView.stats(),
    forestReach: (m) => need().forestView.setReachLimit(m),
    forestProbe: (on) => setForestProbe(on),
    buildingStats: (reset = false) => {
      const s = need().buildingView.stats();
      if (reset) need().buildingView.resetWorst();
      return s;
    },
    showBuildings: async (shown) => {
      const a = need();
      a.buildingView.object.visible = shown;
      await a.frame();
    },
    liftStats: () => need().liftView.stats(),
    showLifts: async (shown) => {
      const a = need();
      a.liftView.object.visible = shown;
      await a.frame();
    },
    setTerrainLodScale: async (k) => {
      const a = need();
      a.terrainView.lodScale = k;
      await a.frame();
    },
    setStreetReachScale: async (k) => {
      const a = need();
      a.terrainView.streetReachScale = k;
      await a.frame();
    },
    heightAt: (x, z) => need().terrainView.heightAt(x, z),
    project: (x, y, z) => need().project(x, y, z),
    get overlays() { return need().overlays; },
    snow: () => need().snow,
    snowField: async (field) => {
      const a = need();
      a.snowLayer.setTestField(field);
      await a.frame();
    },
    snowSample: (x, z) => need().snowLayer.sampleAt(x, z),
    live: () => need().live,
    labels: () => need().labels(),
    setLabels: (on) => need().setLabels(on),
    labelStats: () => need().labelStats(),
    pick: (x, y) => need().pick(x, y),
    card: () => shownCard(),
    figureStats: () => need().figureView.stats(),
    holdStill: async () => {
      const a = need();
      a.holdStill();
      await a.frame();
    },
    setBusyness: async (b) => {
      const a = need();
      a.overlays.busyness.set(b);
      a.hooksChanged();
      await a.frame();
    },
    setTestSky: async (kind) => {
      const a = need();
      await a.liveSky.setTestSky(kind);
      await a.frame();
    },
    skyDebug: async (mode) => {
      const a = need();
      a.liveSky.setDebug(mode === 'opacity' ? 1 : mode === 'shadow' ? 2 : 0);
      await a.frame();
    },
    skyLight: () => ({ ...need().liveSky.light }),
    setTestRain: async (kind) => {
      const a = need();
      a.setTestRain(kind);
      await a.livePrecip.loaded();
      await a.frame();
    },
    precipDebug: async (mode) => {
      const a = need();
      const modes = { veil: 1, particles: 2, 'particles-unoccluded': 3, streaks: 4, 'streaks-unoccluded': 5 } as const;
      a.livePrecip.setDebug(mode === null ? 0 : modes[mode]);
      await a.frame();
    },
    precipStats: () => need().livePrecip.stats(),
    precipAt: (x, z) => need().precipAt(x, z),
    precipNote: () => need().precipNote(),
    figureSnow: async (cover) => {
      const a = need();
      a.figureView.setSnowOverride(cover);
      await a.frame();
    },
  };
}
