/**
 * The app: owns the renderer, scene, camera, frame loop, resizing and graphics-context loss.
 */
import {
  Color, NeutralToneMapping, PCFShadowMap, PerspectiveCamera, Scene, Vector2, Vector3, WebGLRenderer, WebGLRenderTarget,
} from 'three';
import { buildingDistance } from './buildings/buildingHit';
import { BuildingView, windowLight } from './buildings/buildingView';
import { isMoving } from './camera/flyTo';
import { cameraPosition, clampState, FOV_DEG, LIMITS, presetState, targetPosition, turnedPreset, type CameraState } from './camera/mapCamera';
import type { MapFeatures } from './data/formats';
import { DataError, loadCore, loadFeatures, loadLandcover, loadMapTextures, type CoreData } from './data/load';
import { sharedTiles } from './data/sharedTiles';
import { ForestView } from './forest/forestView';
import { Heightfield } from './geo/heightfield';
import { AREA_LABELS, type PlacedLabel } from './labels/labelModel';
import { LabelView, type LabelStats } from './labels/labelView';
import { tappedWebcam, webcamCandidates, webcamGroups, type WebcamGroup } from './labels/webcamLabels';
import { cableEnds, LiftView } from './lifts/liftView';
import { AREA_BOXES } from './live/areas';
import { areaCardText, areaLabelText, figureScaleText, liftLabelText, liftWaitMin, queueWaitText } from './live/busyText';
import type { LiveClient } from './live/client';
import { COUNT_RAMP_S, FigureView, snowCoverAt } from './live/figureView';
import { lateLive, type LiveContext } from './live/late';
import { LayerFades, type LayerSwitches } from './live/layerFade';
import { MotionClock } from './live/motionClock';
import { PrecipLayer, type PrecipAt } from './live/precipLayer';
import type { TestRain } from './live/precipCore';
import { SkyLayer, type SkyFrame } from './live/skyLayer';
import { isSkyCompiled, setSkyCompiled, skyUniformsDraw } from './live/skyGlsl';
import { SkySwitch } from './live/skySwitch';
import { StatusLayer, type ParkingMark } from './live/statusLayer';
import { closedText } from './live/statusText';
import type { Overlays } from './overlays/hooks';
import { createOverlays } from './overlays/overlays';
import { openGroundAt, snowPlaceOf, type GroundContext, type GroundPoint } from './pick/ground';
import { cardFor, paintIdsOf, pickAt, type PickHit } from './pick/pick';
import { RingView } from './pick/ringView';
import { PostPipeline, type PostPath } from './post/pipeline';
import { compileFailed, compileInto, compileMesh, compileOffFrame, primeBuffers } from './programs';
import { pixelRatioFor, QUALITY, type Quality } from './quality';
import { SkyRig } from './sky/skyRig';
import { dayGrade, direction, GARMISCH, lightingFor, sunPosition } from './sky/sun';
import { createSnowClient, type SnowClient } from './snow/client';
import { holdableSnow, type HeldSnow } from './snow/heldSnow';
import { SnowLayer } from './snow/snowLayer';
import { paintInfo, paintNightShare } from './terrain/paint';
import { decodeMapTextures } from './terrain/mapTextures';
import type { MapTextureData } from './terrain/terrainMaterial';
import { BASE_DEPTH, TerrainRenderer } from './terrain/terrainRenderer';

export { DataError };
/** The browser cannot create a WebGL 2 context. */
export class NoWebGL2Error extends Error {}

export interface AppOptions {
  quality: Quality;
  /**
   * Still mode (for tests and pictures): a frame is drawn only once the scene is complete, and nothing moves or fades.
   * goLive() leaves it for the live loop (still=open: a test that is about the live loop, not about how it opens).
   */
  still: boolean;
  time: Date | null;
  /** How post-processing gets the scene (see choosePostPath); 'auto' unless a test forces one. */
  postPath?: PostPath | 'auto';
  /** For tests: 'cracks' draws the terrain alone over a magenta clear colour (no sky, haze, floor, table or post). */
  debug?: 'cracks' | null;
  /** For tests: false draws no shadows (default true). */
  shadows?: boolean;
  /** The snow layer's client; off when not given. */
  snow?: SnowClient;
  /**
   * Makes the live client over the app's hooks and height grid (src/live/late.ts), given the app's features (null when
   * they could not be loaded); off when not given.
   */
  live?: (ctx: LiveContext, features: MapFeatures | null) => LiveClient;
  /**
   * Whether a live sky or rain is likely (live data on, or a page that will show a test sky): then the live sky's include
   * is compiled into the materials from the start, as it always was. Otherwise it comes in only once a sky or rain is
   * first wanted (live/skySwitch.ts), and a page that never shows one does not compile it. Default false.
   */
  skyAtStart?: boolean;
  /** The name labels: the layer they are drawn in, and whether they start shown; none when not given. */
  labels?: { layer: HTMLElement; on: boolean };
  /** Whether live data is on (real or fixture): the busyness figures may be drawn, and are made ready (warm-up). */
  liveData?: boolean;
  /** The live layers' "Keep animating" setting (LiveSettings.keepAnimating): motion goes on without a touch; default off. */
  keepAnimating?: () => boolean;
  /** The live layers' switches as they start (setLayers changes them); webcams: their markers (none on a page without
   *  live data). Default: clouds, rain and snow on, no webcam markers. */
  layers?: LayerSwitches & { webcams: boolean };
}

/** Share of the triangle budget terrain and trees may take together (buildings, lifts and huts take the rest). */
const TERRAIN_AND_TREES_SHARE = 0.75;
/** Draw calls kept for everything but the trees (terrain both passes, sky, table, post-processing) before a frame is drawn. */
const OTHER_CALLS = 12;

/**
 * What the frame's budget leaves the trees, both passes. Triangles: of the terrain's and trees' share after the
 * terrain, and of the whole frame after the terrain and everything else drawn (buildings, lifts); the less of the two.
 * Draw calls: of that share after everything else the last frame drew (at least OTHER_CALLS), which is within the whole
 * frame too.
 */
export function treeRoom(budget: { triangles: number; calls: number }, terrainTriangles: number, otherTriangles: number,
  otherCalls: number): { room: number; callRoom: number } {
  return {
    room: Math.min(budget.triangles * TERRAIN_AND_TREES_SHARE - terrainTriangles, budget.triangles - terrainTriangles - otherTriangles),
    callRoom: Math.floor(budget.calls * TERRAIN_AND_TREES_SHARE) - Math.max(OTHER_CALLS, otherCalls),
  };
}

/**
 * Frames a second the lifts' carriers are drawn at, when their motion is all that changes; animation frames come a little
 * irregularly, so one comes up to this many milliseconds early.
 */
const LIFT_FPS = 30;
const LIFT_FPS_SLACK_MS = 4;

/**
 * Live motion (the lifts' carriers and the busyness figures, one MotionClock) runs for this long after the last touch,
 * ms; then it holds still where it stands, and no frame is drawn for it, until the next touch, from which it goes on
 * from there; unless "Keep animating" is on (global constraints).
 */
export const IDLE_MS = 120_000;

/**
 * The ring round a picked hut or station (pick/ringView.ts): its radius at least px CSS pixels at the point and minM
 * metres, and marginM clear of the building or model there. Round a place tapped on open ground: groundPx.
 */
const PICK_RING = { px: 20, minM: 12, marginM: 6, groundPx: 12 } as const;

/**
 * Whether the terrain is drawn from the snow layer's frames. Off in this build (the terrain shows its baked look, the
 * snow layer's drawing comes later): the busyness figures keep off bare pistes by the frames only when it is on, so that
 * none vanishes on a piste drawn white.
 */
export const TERRAIN_DRAWS_SNOW_FRAMES = false;

/** Near plane as a share of the camera distance, and of the camera's height above the ground. */
const NEAR_PER_DISTANCE = 0.04;
const NEAR_PER_CLEARANCE = 0.25;

/** Loads map.json, the logic grid and the terrain index; any failure is a DataError. */
async function loadCoreData(): Promise<CoreData> {
  try {
    return await loadCore();
  } catch (e) {
    throw new DataError(`Map data could not be loaded: ${(e as Error).message}`);
  }
}

/** landcover.zl, for the forest's ground; without it a warning says so and the ground is not tinted. */
async function loadLandcoverOrNull(core: CoreData): Promise<Uint8Array | null> {
  try {
    return await loadLandcover(core.meta);
  } catch (e) {
    console.warn(`The map's land cover (landcover.zl) could not be loaded, so the forest's ground is not tinted: ${(e as Error).message}`);
    return null;
  }
}

/**
 * The whole-map textures as baked (mapTextures.zl, see terrain/mapTextures.ts), for this logic grid and land cover; null
 * where the file is missing or was baked from other data or by other code: then a warning says so, and the terrain
 * computes them (buildMapTextures, seconds before the first frame).
 */
async function loadMapTexturesOrNull(bytes: Promise<Uint8Array>, core: CoreData, landcover: Uint8Array | null): Promise<MapTextureData | null> {
  let why: string;
  try {
    const out = decodeMapTextures(await bytes, core.meta.W, core.meta.H, core.logic, landcover);
    if (typeof out !== 'string') return out;
    why = out;
  } catch (e) {
    why = (e as Error).message;
  }
  console.warn(`The map's baked textures (mapTextures.zl) cannot be used, so they are computed (npm run bake:map-textures bakes them): ${why}`);
  return null;
}

/**
 * features.json: the features for the overlays, and the same for the ground's paint if its paint table can be read.
 * The map can be drawn without it: then a warning says so and the ground is not painted; if only the paint table
 * cannot be read, a warning says so, the ground is not painted, and the overlays keep the features.
 */
async function loadFeaturesOrNull(): Promise<{ features: MapFeatures | null; paint: MapFeatures | null }> {
  let features: MapFeatures;
  try {
    features = await loadFeatures();
  } catch (e) {
    console.warn(`The map's features (features.json) could not be loaded, so the ground is not painted: ${(e as Error).message}`);
    return { features: null, paint: null };
  }
  try {
    paintInfo(features);
    return { features, paint: features };
  } catch (e) {
    console.warn(`The map's paint table (features.json) could not be read, so the ground is not painted: ${(e as Error).message}`);
    return { features, paint: null };
  }
}

export class App {
  readonly hf: Heightfield;
  /** The map's features (features.json); null when they could not be loaded. */
  readonly features: MapFeatures | null;
  /** The live-data hooks (weather, busyness, car parks); stored only, nothing is drawn from them yet. */
  readonly overlays: Overlays;
  /** The snow worker's frames and status (src/snow/client.ts); its set of frames stays the same during a play of the time. */
  readonly snow: HeldSnow;
  /** The snow at the time shown, as the map draws it (src/snow/snowLayer.ts); sampleAt for the card. */
  readonly snowLayer: SnowLayer;
  /** The live data (src/live/late.ts): fills the overlay hooks once started (main.ts starts it after the first frame). */
  readonly live: LiveClient;
  readonly scene = new Scene();
  private readonly host: HTMLElement;
  private readonly renderer: WebGLRenderer;
  private readonly view = new PerspectiveCamera(FOV_DEG, 1, 1, 1000);
  private readonly sky: SkyRig;
  private readonly terrain: TerrainRenderer;
  private readonly forest: ForestView;
  private readonly buildings: BuildingView;
  private readonly lifts: LiftView;
  /** The busyness drawn as skiers and queues (live/figureView.ts). */
  private readonly figures: FigureView;
  /** The live sky: cloud shells, cloud shadows, slab fog, overcast light (live/skyLayer.ts). */
  private readonly skyLayer: SkyLayer;
  /** What the sky layer reads in this frame (set before it updates); null before the first frame. */
  skyFrame: SkyFrame | null = null;
  /** Rain and snow from the radar: veils and near particles (live/precipLayer.ts); it reads skyFrame too. */
  private readonly precipLayer: PrecipLayer;
  /** The clouds' and the rain and snow's switches: the two layers read the live data through it (live/layerFade.ts). */
  private readonly layerFades: LayerFades;
  private cloudsOn: boolean;
  /** The webcams' markers in the label layer; none on a page without live data. */
  private readonly webcams: readonly WebcamGroup[];
  /** The height of the map block's floor (the table under it), m. */
  readonly floorY: number;
  /** The resort's status on the map: lifts, pistes, car parks (live/statusLayer.ts). */
  readonly status: StatusLayer;
  private readonly labelView: LabelView | null;
  private readonly ring = new RingView();
  /** Triangles of the last frame's parts, both passes. */
  private parts = { terrain: 0, trees: 0, buildings: 0, lifts: 0, figures: 0 };
  /**
   * When the map was last touched (performance.now, ms): live motion runs until IDLE_MS after it. The count starts at
   * the first complete frame (however long the map took to load), so it is never idle before that.
   */
  private touchedAt = Number.POSITIVE_INFINITY;
  /** A complete frame has been drawn (from then on touches count). */
  private drawnComplete = false;
  private readonly keepAnimating: () => boolean;
  /** The ski area (AREA_LABELS id) of each piste and lift in one. */
  private readonly areaOfId = new Map<string, string>();
  /** The one clock of the live motion: the lifts' carriers and the busyness figures (live/motionClock.ts). */
  private readonly motion = new MotionClock();
  /**
   * Something other than the lifts' carriers asked for a frame since the last one (invalidate); and whether the next
   * frame is wanted for the carriers' motion alone, which is drawn at most LIFT_FPS times a second.
   */
  private dirty = true;
  private paced = false;
  private lastDrawMs = 0;
  private readonly debug: 'cracks' | null;
  /** Post-processing, while the quality has it on; null draws straight to the screen. */
  private post: PostPipeline | null = null;
  private readonly postPath: PostPath | 'auto';
  /**
   * Still mode: a frame is drawn only once the scene is complete, and the forest shows its final
   * state at once (for tests and pictures). Either way frames are drawn only on demand: when
   * something changed, while something moves or fades, or when one is asked for.
   */
  private stillMode: boolean;
  /** In still mode without a time, the time of its first frame: every later frame keeps it (the sun, the carriers). */
  private stillAt: Date | null = null;
  /**
   * A play of the time (playTo), or the last one while its last time stays: the live motion's time (ms) meanwhile. It
   * runs on by the clock during the play and holds after it, until the time is set again: at the shown time's own
   * motion, hours apart from frame to frame, the lifts' carriers and the clouds' drift would jump every frame. running:
   * the play is on. figureS: how far the figures' fades have been hurried on (s).
   */
  private play: { motionMs: number; running: boolean } | null = null;
  private readonly playDate = new Date(0);
  private figureS = 0;
  /** Draw every animation frame regardless (while diagnostics measure the frame rate). */
  private continuous = false;
  /** What setContinuous last asked for (still mode ignores it until goLive). */
  private continuousWanted = false;
  /** Frames drawn so far. */
  private renders = 0;
  /** Resolves the lifts' wait for the map's first complete frame (then null). */
  private mapDrawn: (() => void) | null = null;
  private readonly gpu: string;
  /** Extensions that decide how the map draws: many ranges in one call (or mergedBatch.ts), programs made in parallel. */
  private readonly gpuHas: { multiDraw: boolean; parallelCompile: boolean };
  private level: Quality;
  private time: Date | null;
  private state: CameraState;
  private rafId = 0;
  /** Set once a frame has thrown: the loop has stopped for good, and nothing schedules a frame again. */
  private failure: { error: unknown } | null = null;
  private lastFrameMs = 0;
  private readonly frameTimes: number[] = [];
  private readonly waiters: { resolve: () => void; reject: (e: unknown) => void }[] = [];
  private frameCallbacks: ((dt: number) => void)[] = [];
  private readonly contextCallbacks: ((lost: boolean) => void)[] = [];
  private readonly failureCallbacks: ((e: unknown) => void)[] = [];
  private contextLost = false;
  /** The drawing buffer was resized (which clears it) and nothing has been drawn into it since. */
  private cleared = false;
  private readonly bufferSize = new Vector2();
  /** The view's size in CSS px, for the labels. */
  private readonly cssSize = new Vector2();
  /** Trees drawn in the last frame (an upper bound, see ForestFrame). */
  private lastTrees = 0;
  /** The trees' draw calls in the last frame drawn (forest.measured is cleared by every update, drawn or not). */
  private lastTreeCalls = 0;
  /** Set once the level-0 terrain tiles are in: until then nothing schedules a frame (see create). */
  private started = false;
  /** What is picked (select): highlighted on the map; and the open ground tapped, ringed, where nothing is. */
  private picked: PickHit | null = null;
  private pickedGround: GroundPoint | null = null;
  /**
   * Start-up compile (startCompile): 'idle' before the first frame that would be drawn; 'compiling' while the scene's
   * programs compile off the frame; 'done' once they have, or where the browser cannot compile in parallel.
   */
  private startup: 'idle' | 'compiling' | 'done' = 'idle';
  /** The live sky's include in the materials, switched once compiled (live/skySwitch.ts). */
  private readonly skySwitch: SkySwitch;
  /** Programs linked while frames were drawn (for tests: a frame that links one waits for it). */
  private frameLinks = 0;
  /**
   * The warm-up (warmUp): due until it has run after the first complete frame of the live loop (and again after a
   * quality change or a restored context); its run (gen, a newer one stops an older one), and those waiting for it.
   */
  private readonly warm = { due: true, running: false, gen: 0, waiters: [] as (() => void)[] };
  private readonly liveData: boolean;
  /** The live data has been started, or cannot be (startLive). */
  private liveStarted = false;
  /**
   * A quality switched to whose first programs are being made (setQuality); its post chain, if it turns one on; ready
   * once they are made: the next frame drawn applies it, first thing.
   */
  private pendingQuality: { q: Quality; post: PostPipeline | null; ready: boolean } | null = null;
  /** The terrain's height as drawn (one function for every frame's parts, not one made per frame). */
  private readonly drawnHeightAt = (x: number, z: number): number => this.terrain.heightAt(x, z);
  private readonly drawnToken = (x: number, z: number): number => this.terrain.surfaceToken(x, z);

  /**
   * Creates the app inside host: checks for WebGL 2, loads the map data and builds the scene.
   * Throws NoWebGL2Error or DataError. Nothing is drawn until the first frame.
   */
  static async create(host: HTMLElement, opts: AppOptions): Promise<App> {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: true, stencil: false, powerPreference: 'high-performance' });
    if (!gl) throw new NoWebGL2Error('WebGL 2 is not available');
    // The baked map textures are fetched alongside the core data; they are checked against it once it is in.
    const mapBytes = loadMapTextures();
    mapBytes.catch(() => {});
    const [[core, landcover, mapTextures], { features, paint }] = await Promise.all([
      loadCoreData().then(async (c) => {
        const lc = await loadLandcoverOrNull(c);
        return [c, lc, await loadMapTexturesOrNull(mapBytes, c, lc)] as const;
      }), loadFeaturesOrNull()]);
    const app = new App(host, canvas, gl, core, features, paint, landcover, mapTextures, opts);
    // The level-0 terrain tiles are needed before anything can be drawn: no frame runs before they are in, so a frame
    // that fails always has its caller waiting (none asked for while loading, such as the first resize's).
    await app.terrain.ready();
    app.started = true;
    app.schedule();
    return app;
  }

  private constructor(host: HTMLElement, canvas: HTMLCanvasElement, gl: WebGL2RenderingContext, core: CoreData,
    features: MapFeatures | null, paint: MapFeatures | null, landcover: Uint8Array | null, mapTextures: MapTextureData | null,
    opts: AppOptions) {
    // Before any material is made: they take the live sky's include from the start if a sky is likely.
    setSkyCompiled(opts.skyAtStart ?? false);
    const hf = new Heightfield(core.meta, core.logic);
    this.host = host;
    this.hf = hf;
    this.features = features;
    // Without features the busyness and car-park layers accept every id.
    // Creating the layers schedules nothing; once a layer is drawn, its set must call this.invalidate() (none is yet).
    this.overlays = createOverlays(core.meta, features);
    const live: LiveContext = { overlays: this.overlays, meta: core.meta, heightAt: (x, z) => hf.heightAt(x, z) };
    this.live = opts.live ? opts.live(live, features) : lateLive('off', live);
    this.live.onHooksChanged(() => this.hooksChanged());
    this.live.onTick(() => {
      this.status.update();
      this.showLabelTexts();
    });
    // each piste (by its label point) and lift (by its upper station) in a ski area: its figures, for the area's card
    const inArea = (x: number, z: number) => AREA_LABELS.find((a) => AREA_BOXES[a.area].some((b) => x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1));
    for (const p of features?.pistes ?? []) { const a = inArea(p.label[0], p.label[2]); if (a) this.areaOfId.set(p.id, a.id); }
    for (const l of features?.lifts ?? []) {
      const top = l.supports[l.supports.length - 1];
      const a = top ? inArea(top.x, top.z) : undefined;
      if (a) this.areaOfId.set(l.id, a.id);
    }
    // The live layers show the time shown (the busyness then).
    if (opts.time) this.live.setTime(opts.time.getTime());
    this.keepAnimating = opts.keepAnimating ?? (() => false);
    this.liveData = opts.liveData ?? false;
    this.debug = opts.debug ?? null;
    this.snow = holdableSnow(opts.snow ?? createSnowClient('off', null));
    const { sizeX, sizeZ } = hf.proj;
    this.snowLayer = new SnowLayer(this.snow, { x0: -sizeX / 2, z0: -sizeZ / 2, width: sizeX, depth: sizeZ }, () => this.invalidate());
    this.level = opts.quality;
    this.stillMode = opts.still;
    this.time = opts.time;
    this.postPath = opts.postPath ?? 'auto';
    this.state = clampState(presetState('overview', hf), hf);

    this.renderer = new WebGLRenderer({ canvas, context: gl, antialias: true });
    this.renderer.info.autoReset = false;
    this.renderer.shadowMap.enabled = opts.shadows ?? true;
    this.renderer.shadowMap.type = PCFShadowMap;
    this.renderer.toneMapping = NeutralToneMapping;
    this.gpu = gpuName(gl);
    this.gpuHas = { multiDraw: this.renderer.extensions.has('WEBGL_multi_draw'),
      parallelCompile: this.renderer.extensions.has('KHR_parallel_shader_compile') };

    this.sky = new SkyRig(this.scene, QUALITY[this.level].shadowMap,
      { floorY: hf.meta.minElev - BASE_DEPTH, halfX: hf.proj.sizeX / 2, halfZ: hf.proj.sizeZ / 2 });
    // The baked trees, and the terrain's tint of forest ground where they are not drawn (the two share the forest's
    // fade). The trees load with the first frame, which waits for them: the tree index, the tree assets (loaded,
    // uploaded and compiled) and the chunks in view (ForestView.update's pending).
    this.forest = new ForestView(core.meta, this.level, this.still, undefined, (x, z) => hf.heightAt(x, z));
    // One loader of terrain tiles for the terrain and the lifts (a tile is not fetched twice); the lifts ask for theirs
    // only after the map's first complete frame.
    const tiles = sharedTiles();
    this.terrain = new TerrainRenderer(core, this.level, this.still,
      { forest: this.forest.tint, paint, landcover, mapTextures, load: (r) => tiles.load(r.level, r.tx, r.tz) });
    // The buildings where the lifts' cables end are drawn as far as the cables.
    this.buildings = new BuildingView(core.meta, this.level, this.still,
      { multiDraw: this.gpuHas.multiDraw, liftEnds: cableEnds(features) });
    this.lifts = new LiftView(features, this.level, { groundAt: (x, z) => hf.heightAt(x, z), meta: core.meta, logic: core.logic, terrain: core.terrain,
      loadTile: tiles.load, tilesAfter: new Promise((r) => { this.mapDrawn = r; }), requestFrame: () => this.invalidate(),
      endReady: (station) => this.buildings.liftEndReady(station), multiDraw: this.gpuHas.multiDraw });
    // The figures stand on the terrain as drawn, out of the buildings round them, only where the pistes have snow.
    const cell = core.meta.mPerPx, halfW = (core.meta.W * cell) / 2, halfH = (core.meta.H * cell) / 2;
    this.figures = new FigureView(features, this.level, this.still, {
      meta: core.meta, groundAt: (x, z) => hf.heightAt(x, z), requestFrame: () => this.invalidate(),
      snowAt: (x, z, tMs) => snowCoverAt(this.snow.frames(), core.meta, x, z, tMs), snowGate: TERRAIN_DRAWS_SNOW_FRAMES,
      // the land cover's forest share (landcover.zl: forest, built-up per logic cell)
      forestAt: (x, z) => {
        if (!landcover) return 0;
        const c = Math.floor((x + halfW) / cell), r = Math.floor((z + halfH) / cell);
        return c < 0 || r < 0 || c >= core.meta.W || r >= core.meta.H ? 0 : landcover[(r * core.meta.W + c) * 2] / 255;
      },
    });
    this.scene.add(this.terrain.object, this.forest.object, this.buildings.object, this.lifts.object, this.figures.object, this.ring.object);
    // The live sky reads the live client's sampler at its time, through the frame the app gives it (skyFrame).
    this.floorY = hf.meta.minElev - BASE_DEPTH;
    this.cloudsOn = opts.layers?.clouds ?? true;
    this.layerFades = new LayerFades(this.live, opts.layers ?? { clouds: true, precipitation: true });
    this.skyLayer = new SkyLayer(this, this.layerFades.clouds, () => QUALITY[this.level]);
    this.scene.add(this.skyLayer.object);
    this.precipLayer = new PrecipLayer(this, this.layerFades.precipitation, () => QUALITY[this.level], this.layerFades.precipFaded);
    this.scene.add(this.precipLayer.object);
    this.status = new StatusLayer(this, this.live);
    this.skySwitch = new SkySwitch({ renderer: this.renderer, scene: this.scene, camera: this.view,
      sceneTarget: () => this.post?.sceneDrawTarget ?? null, requestFrame: () => this.invalidate() });
    // The labels come from the features; the huts' and lifts' wait until those are placed (only drawn lifts are labelled).
    this.webcams = this.liveData ? webcamGroups(core.meta, (x, z) => hf.heightAt(x, z)) : [];
    this.labelView = opts.labels && this.debug !== 'cracks' ? new LabelView(opts.labels.layer, features,
      { still: this.still, on: opts.labels.on, heightAt: (x, z) => hf.heightAt(x, z), models: this.lifts,
        webcams: { markers: webcamCandidates(this.webcams), on: opts.layers?.webcams ?? false } }) : null;
    if (this.debug === 'cracks') {
      this.buildings.object.visible = false;
      this.lifts.object.visible = false;
      this.scene.remove(this.figures.object);
      this.scene.remove(this.skyLayer.object);
      this.scene.remove(this.precipLayer.object);
      // The trees and the pick ring would cover the gaps too (the ring shows and hides itself, so it leaves the scene).
      this.forest.object.visible = false;
      this.scene.remove(this.ring.object);
      // Wherever the terrain leaves a gap, the clear colour shows: nothing else is drawn behind it.
      this.scene.background = new Color('#ff00ff');
      this.scene.fog = null;
      this.sky.dome.visible = false;
      if (this.sky.table) this.sky.table.visible = false;
      this.terrain.floor.visible = false;
    }
    this.setPost(QUALITY[this.level].post);

    host.appendChild(canvas);
    this.resize();
    // A turn of the phone resizes the host; the window event covers browsers that report it late.
    new ResizeObserver(() => this.resize()).observe(host);
    window.addEventListener('resize', () => this.resize());
    // Back in view (another app, the lock screen): draw once, whatever the system kept of the canvas; that counts as a touch.
    // The motion takes up the time shown again (a jump after an absence is not seen as one).
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      this.touch();
      this.motion.reset();
      this.invalidate();
    });
    // A touch (or the mouse) on the map: live motion goes on (a frame for it, if it was holding still).
    const touched = () => {
      const was = this.idle();
      this.touch();
      if (was) this.invalidate();
    };
    canvas.addEventListener('pointerdown', touched);
    canvas.addEventListener('wheel', touched, { passive: true });

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.contextLost = true;
      for (const cb of this.contextCallbacks) cb(true);
    });
    canvas.addEventListener('webglcontextrestored', () => {
      // three.js re-creates its GL state and re-uploads geometry, textures and programs on the
      // next render. The shadow map is released so it is rebuilt at its size, and the drawing
      // buffer size and viewport are set again.
      this.sky.resetShadowMap();
      this.terrain.restoreAfterContextLoss();
      this.forest.restoreAfterContextLoss();
      this.resize(true);
      this.contextLost = false;
      // Every program and buffer is made again by three: the warm-up runs again once a frame is drawn.
      this.warmAgain();
      // A frame that throws is reported by the failure callbacks; its rejection here is not reported twice.
      this.frame().then(() => { for (const cb of this.contextCallbacks) cb(false); }, () => {});
    });
  }

  get camera(): CameraState {
    return { ...this.state };
  }

  /** Still mode: see AppOptions.still. */
  get still(): boolean {
    return this.stillMode;
  }

  /**
   * For tests (still=open): leaves still mode for the live loop. The page has opened in still mode, so the picture it
   * rests on is complete; from the next frame on it is the live loop's: frames are drawn as they come, fades, arrivals
   * and flights run on the clock, the time follows the clock where no time was given, and diagnostics draw every frame.
   */
  goLive(): void {
    if (!this.stillMode) return;
    this.stillMode = false;
    this.stillAt = null;
    this.forest.goLive();
    this.terrain.goLive();
    this.buildings.goLive();
    this.labelView?.goLive();
    this.figures.goLive();
    this.continuous = this.continuousWanted;
    this.invalidate();
  }

  /** The canvas the map is drawn on. */
  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  /** Width over height of the view. */
  get aspect(): number {
    return this.view.aspect;
  }

  /** Moves the camera; the state is clamped into its valid range. A move counts as a touch (live motion goes on). */
  setCamera(s: CameraState): void {
    this.state = clampState(s, this.hf);
    this.touch();
    this.invalidate();
  }

  /** A touch (or the page shown again): live motion runs on for IDLE_MS (once the map has been drawn whole). */
  private touch(): void {
    if (this.drawnComplete) this.touchedAt = performance.now();
  }

  /** Whether live motion holds still: no touch for IDLE_MS, and "Keep animating" off. */
  private idle(): boolean {
    return !this.keepAnimating() && performance.now() - this.touchedAt > IDLE_MS;
  }

  /** For tests: as if the map had not been touched for IDLE_MS (the next frame holds the motion still). */
  holdStill(): void {
    this.touchedAt = performance.now() - IDLE_MS - 1;
    this.invalidate();
  }

  /**
   * Switches to a quality. What it draws first is made ready before any frame draws it: a post chain coming back on (its
   * programs), the carriers' caster where they start to cast; the new trees make theirs themselves, off the frame
   * (treeAssets.ts), and the rest after its first complete frame (warmUp). Meanwhile, a task or more (without
   * KHR_parallel_shader_compile, one task: its first use waits for the links), the old quality draws on, whole, and no
   * frame counts as complete; `quality` says the new one.
   */
  setQuality(q: Quality): void {
    if (q === this.quality) return;
    const superseded = this.pendingQuality;
    if (superseded) {
      superseded.post?.dispose();
      this.pendingQuality = null;
    }
    if (q === this.level) {
      this.invalidate();
      return;
    }
    const post = QUALITY[q].post && !this.post && this.debug !== 'cracks'
      ? new PostPipeline(this.renderer, this.scene, this.view, this.postPath) : null;
    const pending = { q, post, ready: false };
    this.pendingQuality = pending;
    this.invalidate();
    setTimeout(() => {
      if (this.pendingQuality !== pending) return;
      const r = this.renderer;
      const shadowTarget = new WebGLRenderTarget(1, 1);
      // Applied by the next frame drawn, before it draws anything (render): no state of half a switch is seen between
      // frames (the terrain's selection, say, is made again by that frame).
      const apply = () => {
        shadowTarget.dispose();
        if (this.pendingQuality !== pending) return;
        pending.ready = true;
        this.invalidate();
      };
      // (Where it fails the switch is made all the same: apply is called first.)
      compileOffFrame(r, () => {
        post?.compileAll();
        for (const m of this.lifts.castersAt(q)) compileMesh(r, m, this.view, this.scene, null, shadowTarget, 'caster');
      }, apply, (e) => compileFailed(r, 'the quality change', e));
    }, 0);
  }

  /** The quality, whatever is still being made ready for one it switches to (setQuality). */
  get quality(): Quality {
    return this.pendingQuality?.q ?? this.level;
  }

  /** Switches to a quality, now (setQuality: once what it draws first is ready); post: its post chain, compiled. */
  private applyQuality(q: Quality, post: PostPipeline | null): void {
    this.level = q;
    // The new quality's meshes and programs are made ready again, after its first complete frame.
    this.warmAgain();
    this.terrain.setQuality(q);
    this.forest.setQuality(q);
    this.buildings.setQuality(q);
    this.primeBuildings();
    this.lifts.setQuality(q);
    this.figures.setQuality(q);
    this.sky.setShadowMapSize(QUALITY[q].shadowMap);
    this.setPost(QUALITY[q].post, post);
    this.resize();
    this.invalidate();
  }

  /** Turns post-processing on (with `made`, where given: compiled ahead) or off; off releases its textures. */
  private setPost(on: boolean, made: PostPipeline | null = null): void {
    if (this.debug === 'cracks') on = false;
    if (on === (this.post !== null)) {
      made?.dispose();
      return;
    }
    this.post?.dispose();
    this.post = on ? made ?? new PostPipeline(this.renderer, this.scene, this.view, this.postPath) : null;
    const size = this.renderer.getSize(new Vector2());
    this.post?.setSize(size.x, size.y, this.renderer.getPixelRatio());
  }

  /**
   * Fixes the time shown (lighting, the live layers: the busyness then); null follows the clock. `jump` false: the clock
   * shown moved on by itself (the settings' clock at a new minute, the sun moving on), which is no jump: the live motion
   * stays where it stands, held or running.
   */
  setTime(d: Date | null, jump = true): void {
    const played = this.play?.running ?? false;
    this.play = null;
    this.time = d;
    // the motion follows the clock again from the time set (a jump the user asked for)
    if (jump) this.motion.reset();
    this.live.setTime(d === null ? null : d.getTime());
    this.snowLayer.setTime(d === null ? this.presentMs() : d.getTime());
    this.snow.hold(false);
    if (played) this.hooksChanged();
    this.invalidate();
  }

  /**
   * The present, ms: the device's clock, put right where it is far off (SnowView.clockOffsetMs). The one present of the
   * page: the sun, the snow, the motion and the time bar go by it. (SnowView's own times are on this clock.)
   */
  presentMs(): number {
    return Date.now() + (this.snow.view()?.clockOffsetMs ?? 0);
  }

  /**
   * The time shown: null follows the clock. A play's is one object, moved on every frame.
   */
  get shownTime(): Date | null {
    return this.time;
  }

  /** Whether a play of the time runs (playTo). */
  get playing(): boolean {
    return this.play?.running ?? false;
  }

  /**
   * Shows a play's time tMs in the next frame (ui/timeBar.ts calls it every frame); `last`: the play ends there, and
   * the time stays fixed. The live motion runs on by the clock through the play and holds after it. Sky and snow follow
   * every frame (the snow over the set of frames there was at its start: a round that comes in meanwhile fades in at
   * its end); the busyness is an estimate for a time picked, so during the play its figures (faded out in a second) and
   * its words on the labels are off, and come back for the last time.
   */
  playTo(tMs: number, last: boolean): void {
    const starts = !this.play?.running;
    this.play ??= { motionMs: this.skyFrame?.motionMs ?? this.presentMs(), running: true };
    this.play.running = !last;
    if (last) this.time = new Date(tMs);
    else {
      this.playDate.setTime(tMs);
      this.time = this.playDate;
    }
    this.live.setTime(tMs, last);
    // (the last time first: the frames let go fade in for it)
    if (last) this.snowLayer.setTime(tMs);
    this.snow.hold(!last);
    if (starts || last) {
      this.touch();
      this.hooksChanged();
    }
    this.invalidate();
  }

  /**
   * Renders a frame and resolves once it is drawn complete, after any tile work it needed (spread
   * over several animation frames); rejects if a frame throws.
   */
  frame(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.failure) { reject(this.failure.error); return; }
      this.waiters.push({ resolve, reject });
      this.schedule();
    });
  }

  /**
   * Whole-frame figures for the last frame, shadow pass and post-processing included; parts: the triangles each part of
   * the scene asked for, both passes (the trees' as the renderer counted them). trees: trees drawn, treeCalls: their draw
   * calls (both passes, as counted). renders: frames drawn so far; loop: whether
   * every animation frame is drawn (diagnostics shown) or only those something asks for; textures: those held on the
   * graphics chip; programs: the shader programs made so far; frameLinks: those of them made while a frame was drawn.
   */
  stats(): { triangles: number; calls: number; pixels: number; fps: number; gpu: string;
    gpuHas: { multiDraw: boolean; parallelCompile: boolean }; quality: Quality; post: PostPath | null;
    parts: { terrain: number; trees: number; buildings: number; lifts: number; figures: number };
    trees: number; treeCalls: number; renders: number; loop: 'continuous' | 'on demand'; textures: number;
    programs: number; frameLinks: number } {
    const { render } = this.renderer.info;
    const c = this.renderer.domElement;
    return { triangles: render.triangles, calls: render.calls, pixels: c.width * c.height, fps: this.frameTimes.length,
      gpu: this.gpu, gpuHas: this.gpuHas, quality: this.quality, post: this.post?.path ?? null,
      parts: { ...this.parts, trees: this.forest.measured.triangles },
      trees: this.lastTrees, treeCalls: this.forest.measured.calls, renders: this.renders, loop: this.continuous ? 'continuous' : 'on demand',
      textures: this.renderer.info.memory.textures, programs: this.renderer.info.programs?.length ?? 0, frameLinks: this.frameLinks };
  }

  /**
   * Draws every animation frame while on, so the frame rate can be measured; off, frames are drawn
   * only when something changed. Still mode ignores it.
   */
  setContinuous(on: boolean): void {
    this.continuousWanted = on;
    this.continuous = on && !this.still;
    this.invalidate();
  }

  /** The terrain as drawn: its statistics, the height it draws at a point, and when it has settled. */
  get terrainView(): Pick<TerrainRenderer, 'setClosed' | 'stats' | 'heightAt' | 'whenSettled' | 'lodScale' | 'streetReachScale'> {
    return this.terrain;
  }

  /** The forest as drawn (for tests; its last frame's work for the diagnostics). */
  get forestView(): Pick<ForestView, 'stats' | 'setReachLimit' | 'work'> {
    return this.forest;
  }

  /** The buildings as drawn: their statistics, and their scene object (tests hide it to count what it adds). */
  get buildingView(): Pick<BuildingView, 'stats' | 'resetWorst' | 'object'> {
    return this.buildings;
  }

  /** The lifts as drawn: their statistics, their per-lift and per-hut instances, and their scene object. */
  get liftView(): Pick<LiftView, 'setShown' | 'stats' | 'lifts' | 'huts' | 'carrierOwner' | 'object'> {
    return this.lifts;
  }

  /** The busyness figures as drawn: their figures, and the snow they are drawn on for tests (setSnowOverride). */
  get figureView(): Pick<FigureView, 'stats' | 'setSnowOverride' | 'object'> {
    return this.figures;
  }

  /**
   * A ski area's card (its label's id, labelModel AREA_LABELS): its busyness in the core's words (live/busyText.ts), and
   * while the area's figures are drawn, what one figure stands for (the quality's share, and the cap where it binds; one
   * plan, so the same for every area in view).
   */
  areaCard(id: string): { title: string; sub: string; facts: string[] } {
    const a = AREA_LABELS.find((l) => l.id === id);
    const est = a ? this.live.busyness()?.[a.area] ?? null : null;
    const card = areaCardText(a?.name ?? id, est);
    const st = this.figures.stats();
    const drawn = Object.keys(st.plannedIds).some((k) => this.areaOfId.get(k) === id);
    if (est && (est.level ?? 0) > 0 && drawn && Number.isFinite(st.peoplePerFigure)) card.facts.push(figureScaleText(st.peoplePerFigure));
    return card;
  }

  /** A lift's estimated wait, minutes, in the estimate's steps (live/busyText.ts liftWaitMin); null where none is known. */
  private liftWait(id: string, hook = this.overlays.busyness.get()): number | null {
    return hook ? liftWaitMin(hook.lifts[id]) : null;
  }

  /**
   * The card of what a tap picked (pick.ts cardFor): a ski area's says its busyness (areaCard); a lift's adds the
   * estimated wait at its lower station ("~N min queue": the estimate's own minutes, whatever the queue drawn holds;
   * nothing when unknown, closed or under 5 minutes). A lift's, a piste's and a car park's begin with the resort's status
   * (a station's gives its lifts') and end with its age and credit (statusLayer.ts card), while the status is on.
   */
  cardOf(hit: PickHit): { title: string; sub: string; facts: string[]; credit?: string } | null {
    if (hit.kind === 'area') return this.areaCard(hit.id);
    if (!this.features) return null;
    const card: { title: string; sub: string; facts: string[]; credit?: string } = cardFor(hit, this.features);
    if (hit.kind === 'carPark') card.title = this.status.parkingName(hit.id) ?? card.title;
    const status = this.status.card(hit.kind, hit.id);
    if (status) {
      // a station's facts are its lifts' names: with each one's status
      if (hit.kind === 'station') card.facts = status.facts;
      else card.facts.unshift(...status.facts);
      if (status.credit) card.credit = status.credit;
    }
    const wait = hit.kind === 'lift' ? queueWaitText(this.liftWait(hit.id)) : null;
    if (wait) card.facts.push(wait);
    return card;
  }

  /**
   * The labels carry the busyness (live/busyText.ts): each area's level, each lift's estimated wait ("· ~N min" from 5
   * minutes; none while busyness is off); and a closed lift's or piste's says so. A text that is unchanged is not set
   * again.
   */
  private showLabelTexts(): void {
    if (!this.labelView) return;
    // (the busyness is off during a play: playTo)
    const playing = this.play?.running ?? false;
    const est = playing ? null : this.live.busyness();
    const texts: [string, string][] = AREA_LABELS.map((a) => [a.id, areaLabelText(a.name, est ? est[a.area] : null)]);
    const hook = playing ? null : this.overlays.busyness.get();
    for (const l of this.features?.lifts ?? []) {
      texts.push([l.id, closedText(liftLabelText(l.name, this.liftWait(l.id, hook)), this.status.shown('lift', l.id))]);
    }
    for (const p of this.features?.pistes ?? []) texts.push([p.id, closedText(p.name, this.status.shown('piste', p.id))]);
    this.labelView.setTexts(texts);
  }

  /** The car-park labels' badges (statusLayer.ts). */
  setParkingMarks(marks: ReadonlyMap<string, ParkingMark>): void {
    this.labelView?.setMarks(marks);
  }

  /** Whether the name labels are shown. */
  get labelsOn(): boolean {
    return this.labelView?.enabled ?? false;
  }

  /** Shows or hides the name labels (they are DOM text over the map: no frame is drawn for it). */
  setLabels(on: boolean): void {
    this.labelView?.setEnabled(on);
  }

  /** Switches the live layers: the clouds and the rain and snow fade out or in (live/layerFade.ts), the webcams' markers
   *  as labels do. The lifts' status, the busyness and the car parks go by the live client's settings. */
  setLayers(on: LayerSwitches & { webcams: boolean }): void {
    this.cloudsOn = on.clouds;
    this.layerFades.set(on);
    this.labelView?.setWebcams(on.webcams);
    this.invalidate();
  }

  /** The webcams' marker a tap at client point (clientX, clientY) means (labels/webcamLabels.ts), or null. */
  webcamAt(clientX: number, clientY: number): WebcamGroup | null {
    const r = this.host.getBoundingClientRect();
    const id = tappedWebcam(this.labels(), clientX - r.left, clientY - r.top);
    return id === null ? null : this.webcams.find((g) => g.id === id) ?? null;
  }

  /** The labels shown, as placed in the last frame (CSS px boxes); and the placements' figures. */
  labels(): PlacedLabel[] {
    return this.labelView?.labels() ?? [];
  }

  labelStats(): LabelStats | null {
    return this.labelView?.stats() ?? null;
  }

  /**
   * What a tap at client point (clientX, clientY) picks (pick/pick.ts), in the view as the camera stands now: a piste,
   * lift, hut, station or cross-country track, or null. Picks nothing without features.
   */
  pick(clientX: number, clientY: number): PickHit | null {
    const t = this.tapContext(clientX, clientY);
    return t && pickAt(t.px, t.py, t.ctx);
  }

  /** The open ground a tap that picks nothing meets (pick/ground.ts), or null: a lake, a building, a road, the sky. */
  openGround(clientX: number, clientY: number): GroundPoint | null {
    const t = this.tapContext(clientX, clientY);
    return t && openGroundAt(t.px, t.py, t.ctx);
  }

  /** Where the card of what a tap picked gives the snow of (pick/ground.ts), or null where it gives none. */
  snowPlace(hit: PickHit, clientX: number, clientY: number): (GroundPoint & { onPiste: boolean }) | null {
    const t = this.tapContext(clientX, clientY);
    return t && snowPlaceOf(hit, t.px, t.py, t.ctx);
  }

  /** A tap at a client point, in the view's CSS px, and what picking reads of the map; null without features. */
  private tapContext(clientX: number, clientY: number): { px: number; py: number; ctx: GroundContext } | null {
    const features = this.features;
    if (!features) return null;
    // The camera as its state is now: a tap that moved a few pixels has panned it since the last frame.
    placeCamera(this.view, this.state, this.hf);
    const r = this.host.getBoundingClientRect();
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    const eye = this.view.position;
    return { px: clientX - r.left, py: clientY - r.top, ctx: {
      project: (x, y, z) => this.project(x, y, z),
      ray: (px, py) => {
        const d = new Vector3((px / w) * 2 - 1, 1 - (py / h) * 2, 0.5).unproject(this.view).sub(eye).normalize();
        return { origin: [eye.x, eye.y, eye.z], dir: [d.x, d.y, d.z] };
      },
      hf: this.hf, paintIdAt: (x, z) => this.terrain.paintIdAt(x, z), features,
      cables: this.lifts.object.visible ? this.lifts.pickLines() : new Map(),
      labels: this.labelsOn ? this.labels() : [],
      buildingAt: (origin, dir) => (this.buildings.object.visible ? buildingDistance(this.buildings.meshesMade, origin, dir) : Infinity),
      infraAt: (x, z) => this.terrain.infraAt(x, z),
    } };
  }

  /**
   * Highlights what is picked, or nothing (null): a piste's or track's paint, a lift's cables, a ring round a hut or a
   * station; `ground`: the place on open ground the snow card is of, ringed. One frame is drawn for it; the loop then rests.
   */
  select(hit: PickHit | null, ground: GroundPoint | null = null): void {
    this.picked = hit;
    this.pickedGround = ground;
    this.touch();
    this.terrain.highlight(this.features ? paintIdsOf(hit, this.features) : []);
    this.lifts.highlight(hit?.kind === 'lift' ? hit.id : null);
    this.invalidate();
  }

  /**
   * The ring round a picked hut or station, sized for the camera as placed: round its building or model (LiftView
   * footprintOf) with PICK_RING.marginM to spare, and at least PICK_RING.px across on screen; or round the open ground
   * the snow card is of; null for anything else.
   */
  private pickRing(cssHeight: number): { x: number; z: number; r: number } | null {
    const hit = this.picked;
    const f = this.features;
    const g = this.pickedGround;
    if (g) return { x: g.x, z: g.z, r: Math.max(PICK_RING.minM, PICK_RING.groundPx * this.metresPerPx(g.x, this.hf.heightAt(g.x, g.z), g.z, cssHeight)) };
    const p = hit && f ? (hit.kind === 'poi' ? f.pois : hit.kind === 'station' ? f.stations : hit.kind === 'carPark' ? f.carParks : []).find((q) => q.id === hit.id) : undefined;
    if (!p) return null;
    const at = this.lifts.footprintOf(p.id) ?? { x: p.x, z: p.z, r: 0 };
    return { x: at.x, z: at.z, r: Math.max(at.r + PICK_RING.marginM, PICK_RING.minM, PICK_RING.px * this.metresPerPx(p.x, p.y, p.z, cssHeight)) };
  }

  /** The size of a CSS pixel at a world point in the view, m. */
  private metresPerPx(x: number, y: number, z: number, cssHeight: number): number {
    return (this.view.position.distanceTo(new Vector3(x, y, z)) * 2 * Math.tan((FOV_DEG * Math.PI) / 360)) / cssHeight;
  }

  /** Where world point (x, y, z) appears in the view, in CSS pixels; visible: in front of the camera and on screen. */
  project(x: number, y: number, z: number): { x: number; y: number; visible: boolean; inFront: boolean } {
    const p = new Vector3(x, y, z).project(this.view);
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    const inFront = p.z >= -1 && p.z <= 1;
    return { x: ((p.x + 1) / 2) * w, y: ((1 - p.y) / 2) * h, visible: inFront && Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1, inFront };
  }

  /**
   * Calls cb before every frame with the seconds since the previous frame (0 on the first).
   * Returns a function that stops the calls.
   */
  onFrame(cb: (dtSeconds: number) => void): () => void {
    this.frameCallbacks.push(cb);
    // A new callback is usually a motion starting: it needs frames to run.
    this.invalidate();
    return () => { this.frameCallbacks = this.frameCallbacks.filter((c) => c !== cb); };
  }

  /** Calls cb with the error when a frame throws: the frame loop has stopped and the map no longer changes. */
  onFailure(cb: (e: unknown) => void): void {
    this.failureCallbacks.push(cb);
  }

  /** Calls cb with true when the graphics context is lost, and with false once a frame is drawn after it is restored. */
  onContextChange(cb: (lost: boolean) => void): void {
    this.contextCallbacks.push(cb);
  }

  private resize(force = false): void {
    const w = Math.max(this.host.clientWidth, 1);
    const h = Math.max(this.host.clientHeight, 1);
    const ratio = pixelRatioFor(w, h, window.devicePixelRatio || 1, QUALITY[this.level].maxPixels);
    const size = this.renderer.getSize(new Vector2());
    if (!force && size.x === w && size.y === h && this.renderer.getPixelRatio() === ratio) return;
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(w, h);
    this.post?.setSize(w, h, ratio);
    // A view at a preset framed differently on its side takes that preset's framing for the new shape when turned
    // (the picture a fresh page of this shape shows); a view anywhere else, or on its way somewhere, stays.
    const turned = isMoving(this) ? null : turnedPreset(this.state, this.hf, this.view.aspect, w / h);
    if (turned) this.state = clampState(turned, this.hf);
    this.view.aspect = w / h;
    this.cleared = true;
    this.invalidate();
  }

  /**
   * A live hook was set to a value that differs from the one before by more than a layer could show (see
   * LiveClient.onHooksChanged): the figures take the busyness, and a frame shows it when their plan changed. (Weather
   * is not drawn from its hook, and the car parks' labels follow the status: no frame for them.) The labels' waits follow the
   * hook too (showLabelTexts). Tests that
   * set a hook themselves call it too.
   */
  hooksChanged(): void {
    this.showLabelTexts();
    if (this.figures.setBusyness(this.play?.running ? null : this.overlays.busyness.get())) this.invalidate();
  }

  /** Asks for a frame (something drawn has changed). */
  requestFrame(): void {
    this.invalidate();
  }

  /** The live sky as drawn: its test skies and test modes (for tests and pictures). */
  get liveSky(): Pick<SkyLayer, 'setTestSky' | 'setDebug' | 'light' | 'object'> {
    return this.skyLayer;
  }

  /** Rain and snow as drawn: test rains, test modes and what the last frame drew (for tests and pictures). */
  get livePrecip(): Pick<PrecipLayer, 'setTestRain' | 'setDebug' | 'loaded' | 'stats' | 'object'> {
    return this.precipLayer;
  }

  /** The terrain's height as drawn at world (x, z) (the rain and snow's particles stand on it). */
  groundAt(x: number, z: number): number {
    return this.terrain.heightAt(x, z);
  }

  /** Precipitation at world (x, z) and the time shown, as a tap card says it: rate, kind, whether it is the nowcast. */
  precipAt(x: number, z: number): PrecipAt {
    return this.precipLayer.at(x, z);
  }

  /** The time chip's note for the time shown: 'no radar for this time' when there is none, else ''. */
  precipNote(): string {
    return this.precipLayer.note();
  }

  /** Whether the live data knows no sky for the time shown (live/skyLayer.ts): the time chip and its bar say so. */
  get skyUnknown(): boolean {
    return this.skyLayer.skyUnknown;
  }

  /** Without any live data (off, or not to be started): whether the snow forecast of a later time is shown, under a sky
   *  nobody knows (SkyHost). By the live client itself: the clouds switched off are no missing data. */
  noSky(): 'awaited' | 'none' | null {
    if (this.time === null || (this.liveData && !this.cloudsOn) || this.live.snapshot() !== null) return null;
    const t = this.time.getTime(), frames = this.snow.frames();
    if (frames.length === 0 || t <= this.presentMs() || t > frames[frames.length - 1].at) return null;
    return this.liveStarted ? 'none' : 'awaited';
  }

  /** Starts the live data; whether any will come is known then. Never fails. */
  async startLive(): Promise<void> {
    await this.live.start();
    this.liveStarted = true;
    if (this.noSky() !== null) this.invalidate();
  }

  /** A fixed test rain instead of the radar's (null: the radar's again). */
  setTestRain(kind: TestRain | null): void {
    this.precipLayer.setTestRain(kind);
  }

  /** Something changed: draw a frame. */
  private invalidate(): void {
    this.dirty = true;
    this.schedule();
  }

  /**
   * The warm-up, after the first complete frame of the live loop (and again after a quality change): what the map
   * draws only near the towns is made ready off the frame loop, a piece a task (programs.ts compileOffFrame), so the
   * first approach to a town does not wait for it in its frames, and the first frame does not wait for it either:
   *   - the buildings' meshes: their colour and caster programs, then their buffers (made empty at their full size when
   *     the index came, sent to the graphics chip here: three sends a buffer whole the first time it is drawn);
   *   - the tilt-shift blur (drawn only close to the ground);
   *   - the busyness figures, the clouds and the rain and snow's particles, where live data is on (a layer may come long
   *     after the first frame, or be switched on).
   * Programs already made (a first view over a town) are not made again. Still mode (tests and pictures) makes them in
   * the frame that first draws them, as always.
   */
  private warmUp(): void {
    const w = this.warm;
    w.due = false;
    w.running = true;
    const gen = ++w.gen;
    const r = this.renderer;
    const shadowTarget = new WebGLRenderTarget(1, 1);
    const sceneTarget = () => this.post?.sceneDrawTarget ?? null;
    const steps: (() => void)[] = [];
    const meshes = this.buildings.meshesMade;
    for (const m of meshes) steps.push(() => compileMesh(r, m, this.view, this.scene, sceneTarget(), shadowTarget, 'colour'));
    for (const m of meshes) steps.push(() => compileMesh(r, m, this.view, this.scene, sceneTarget(), shadowTarget, 'caster'));
    for (const m of meshes) steps.push(() => primeBuffers(r, m.geometry, this.view, shadowTarget, m.instanceTextures()));
    steps.push(() => this.post?.compileBlur());
    if (this.liveData) for (const o of [this.figures.object, this.skyLayer.object, this.precipLayer.object]) steps.push(() => compileInto(r, o, this.view, this.scene, sceneTarget()));
    const finish = () => {
      shadowTarget.dispose();
      if (gen !== w.gen) return;
      w.running = false;
      for (const cb of w.waiters.splice(0)) cb();
    };
    const run = (k: number) => {
      // A newer warm-up (a quality change, a restored context) takes over; a lost context waits for it.
      if (gen !== w.gen || this.contextLost || k === steps.length) {
        finish();
        return;
      }
      setTimeout(() => {
        if (gen !== w.gen || this.contextLost) {
          finish();
          return;
        }
        // (Where a step fails the warm-up goes on with the next all the same.)
        compileOffFrame(r, steps[k], () => run(k + 1), (e) => compileFailed(r, 'the warm-up', e));
      }, 0);
    };
    run(0);
  }

  /**
   * Sends the buffers of the buildings' meshes, just made anew for a quality, to the graphics chip off the frame loop, a
   * mesh a task: before their first cells are in (fetched again, from the next frame on). The warm-up would only come
   * after the first complete frame, which over a town has drawn them: three would send them whole (20 to 52 MB) in it.
   */
  private primeBuildings(): void {
    if (this.still) return;
    const r = this.renderer;
    for (const m of this.buildings.meshesMade) {
      setTimeout(() => {
        if (this.contextLost || !this.buildings.meshesMade.includes(m)) return;
        const target = new WebGLRenderTarget(1, 1);
        compileOffFrame(r, () => primeBuffers(r, m.geometry, this.view, target, m.instanceTextures()), () => target.dispose(),
          (e) => compileFailed(r, 'the buildings', e));
      }, 0);
    }
  }

  /** The warm-up is due again (and one running stops): a quality change, a restored context. */
  private warmAgain(): void {
    this.warm.gen++;
    this.warm.running = false;
    this.warm.due = true;
  }

  /**
   * For tests: resolves once the warm-up has run (at once where it has, or does not run: still mode). Waits for one due
   * in the live loop.
   */
  warmed(): Promise<void> {
    if (this.still || (!this.warm.due && !this.warm.running)) return Promise.resolve();
    return new Promise((resolve) => this.warm.waiters.push(resolve));
  }

  /**
   * Compiles the programs of the scene and of the post chain in parallel (KHR_parallel_shader_compile, through
   * three's compileAsync), as the frame would draw them. Where the browser lacks the extension (some Android GPUs) it
   * does nothing: the first frame drawn compiles them, as it always did.
   */
  private startCompile(): void {
    if (!this.renderer.extensions.has('KHR_parallel_shader_compile')) {
      this.startup = 'done';
      return;
    }
    this.startup = 'compiling';
    const done = () => {
      this.startup = 'done';
      this.invalidate();
    };
    // A program that fails to compile throws when the frame draws with it, as before: here, only wait for the rest.
    Promise.all([this.renderer.compileAsync(this.scene, this.view), this.post?.compileAsync() ?? Promise.resolve()]).then(done, done);
  }

  private schedule(): void {
    if (this.rafId === 0 && this.started && !this.failure) this.rafId = requestAnimationFrame((t) => this.tick(t));
  }

  private tick(nowMs: number): void {
    this.rafId = 0;
    // A frame wanted for the lifts' carriers alone waits until 1/LIFT_FPS s after the last one drawn (animation frames in
    // between are skipped: the battery's sake); anything else asking for a frame draws it at once.
    if (this.paced && !this.dirty && this.waiters.length === 0 && nowMs - this.lastDrawMs < 1000 / LIFT_FPS - LIFT_FPS_SLACK_MS) {
      this.schedule();
      return;
    }
    this.dirty = false;
    this.lastDrawMs = nowMs;
    // After a rest (lastFrameMs reset), the first frame steps nothing: a motion starting now must
    // not jump by the time the map stood still.
    const dt = this.lastFrameMs === 0 ? 0 : (nowMs - this.lastFrameMs) / 1000;
    this.lastFrameMs = nowMs;
    this.frameTimes.push(nowMs);
    while (this.frameTimes[0] <= nowMs - 1000) this.frameTimes.shift();
    let settled = true;
    let busy = false;
    let animating = false;
    let held = false;
    try {
      // A copy: a callback may stop its own calls.
      for (const cb of [...this.frameCallbacks]) cb(dt);
      ({ settled, busy, animating, held } = this.render(dt));
    } catch (e) {
      // The loop stops here: a frame that failed would most likely fail again, every frame.
      // Whoever waits for this frame learns how it went; with nobody waiting, the failure is
      // rethrown so it still reaches the console.
      // Set first: the failure callbacks switch things off, which would otherwise ask for a frame.
      this.failure = { error: e };
      const waiters = this.waiters.splice(0);
      for (const cb of this.failureCallbacks) cb(e);
      this.snow.hold(false);
      for (const w of waiters) w.reject(e);
      if (waiters.length === 0) throw e;
      return;
    }
    // Another frame follows while anything is still on its way: tile work, the forest fading, a
    // flight or glide; or always, while diagnostics are shown. Otherwise the loop rests until
    // something changes (invalidate) or a frame is asked for.
    // A frame held back only by the live sky's compile (held) needs no next frame for it: the compile asks for one.
    const wanted = wantsNextFrame({ continuous: this.continuous, settled: settled || held, busy, moving: isMoving(this) });
    this.paced = !wanted && animating;
    if (wanted || animating) this.schedule();
    // At rest: the next frame, whenever something asks for it, starts a motion from where it stands.
    if (this.rafId === 0) this.lastFrameMs = 0;
    // A frame counts as done once the scene is complete: while tile work is pending, waiters wait.
    if (!settled) return;
    for (const w of this.waiters.splice(0)) w.resolve();
  }

  /**
   * Draws a frame dt seconds after the previous one. settled is false while the scene still has
   * tile work pending or the terrain is still fading between levels (see ForestView,
   * TerrainRenderer); in still mode such a frame is not drawn, only stepped: the picture is drawn
   * once it is complete, and shows its final state (no fade in progress). busy is true while the
   * trees or the terrain are still fading or loading, so the next frame must be drawn too.
   */
  private render(dt: number): { settled: boolean; busy: boolean; animating: boolean; held: boolean } {
    if (this.contextLost) return { settled: true, busy: false, animating: false, held: false };
    // A quality switched to whose programs are made: this frame is its first (setQuality).
    const switched = this.pendingQuality;
    if (switched?.ready) {
      this.pendingQuality = null;
      this.applyQuality(switched.q, switched.post);
    }
    const hf = this.hf;
    const { target, domeRadius } = placeCamera(this.view, this.state, hf);
    const date = this.time ?? (this.still ? (this.stillAt ??= new Date(this.presentMs())) : new Date(this.presentMs()));
    // The live motion (carriers, figures) runs while the clock does and the map is in use (IDLE_MS, keep-animating);
    // paused, it holds where it stands and goes on from there: no jump, and no frame drawn for it meanwhile.
    const clockRuns = this.time === null && !this.still;
    // During a play it runs on from where it stood, and holds there after it (playTo).
    const play = this.play;
    const playing = play !== null && play.running;
    if (playing) {
      play.motionMs += dt * 1000;
      this.figureS += dt * (COUNT_RAMP_S - 1);
    }
    const moving = (clockRuns && !this.idle()) || playing;
    const motionMs = clockRuns ? this.motion.at(date.getTime(), moving) : play ? play.motionMs : date.getTime();
    const snowFading = this.snowLayer.update(this.still ? Infinity : dt, date.getTime());
    const sun = sunPosition(date, GARMISCH.lat, GARMISCH.lon);
    const lighting = lightingFor(sun.azimuthRad, sun.elevationRad);
    // The live sky for this frame: its clouds drift on the live motion's clock (held while the map is idle).
    this.skyFrame = { camera: this.view, target, distance: this.state.distance, aspect: this.view.aspect, fovDeg: FOV_DEG,
      maxDistance: LIMITS.maxDistance, heightPx: this.renderer.domElement.height, widthPx: this.renderer.domElement.width,
      pixelRatio: this.renderer.getPixelRatio(), lighting, wallMs: date.getTime(), motionMs, moving, fixedTime: !clockRuns, playing,
      dt: this.still ? Infinity : dt };
    // A layer switched on or off fades: a step before the layers read their data (it keeps the loop going until done).
    const switching = this.layerFades.step(performance.now(), this.still);
    if (this.debug !== 'cracks') this.skyLayer.update();
    // Rain and snow after the sky (its light), before the terrain and the rest draw with the veil.
    if (this.debug !== 'cracks') this.precipLayer.update();
    // The live sky's include is in the materials from the start where a sky is likely (AppOptions.skyAtStart); else it
    // comes in, for the rest of the page's life, once a sky or rain is first wanted and its programs are compiled
    // (live/skySwitch.ts). Until then they wait: this frame is the one without them (no clouds, rain, veil or overcast
    // light), and is not complete.
    const skyWanted = skyUniformsDraw() || this.skyLayer.object.visible || this.precipLayer.object.visible;
    this.skySwitch.step(skyWanted);
    const skyHeld = skyWanted && !isSkyCompiled();
    if (skyHeld) {
      this.skyLayer.object.visible = false;
      this.precipLayer.object.visible = false;
    }
    this.sky.update(lighting, direction(sun.azimuthRad, sun.elevationRad), {
      target, distance: this.state.distance, cameraPosition: this.view.position, domeRadius,
      minY: hf.meta.minElev, maxY: hf.meta.maxElev,
    }, skyHeld ? this.skyLayer.heldLight : this.skyLayer.light);
    // The closed pistes' paint, on its way to grey or back.
    const painting = this.status.step(this.still ? Infinity : dt);
    const ground = this.terrain.update(this.view, this.sky.shadowCamera, performance.now() / 1000, paintNightShare(sun.elevationRad));
    const houses = this.buildings.update(this.view, this.sky.shadowCamera, windowLight(sun.elevationRad), dt, this.state.distance);
    // The streets end before the buildings do, at the range the buildings are drawn to this frame.
    this.terrain.setBuildingFar(this.buildings.nowFar);
    // The lifts stand on the terrain as drawn; their carriers move with the time of day while the clock runs.
    const size = this.renderer.getDrawingBufferSize(this.bufferSize);
    const lifts = this.lifts.update(this.view, this.sky.shadowCamera, {
      timeMs: motionMs, wallMs: date.getTime(), clockRuns: moving, windows: windowLight(sun.elevationRad),
      pxPerRad: size.y / (2 * Math.tan((FOV_DEG * Math.PI) / 360)), width: size.x, height: size.y,
      heightAt: this.drawnHeightAt, groundToken: this.drawnToken, dt: this.still ? Infinity : dt, jumped: this.buildings.jumped,
    });
    // The busyness figures, on the terrain as drawn this frame; moving while the clock runs and the map is in use.
    const figs = this.figures.update(this.view, {
      timeMs: date.getTime(), motionMs, clockRuns: moving, paused: clockRuns && !moving, nowS: performance.now() / 1000 + this.figureS,
      pxPerRad: size.y / (2 * Math.tan((FOV_DEG * Math.PI) / 360)), pixelRatio: this.renderer.getPixelRatio(),
      heightAt: this.drawnHeightAt,
    });
    // The ring round a picked hut or station, on the terrain as drawn this frame.
    this.ring.update(this.pickRing(this.renderer.getSize(this.cssSize).y), (x, z) => hf.heightAt(x, z),
      (x, z) => this.terrain.heightAt(x, z), size.x, size.y, this.renderer.getPixelRatio());
    // Trees get what the frame budget leaves (treeRoom): of the terrain's and trees' share after the terrain, and of the
    // whole frame after the terrain, the buildings, the lifts and the ring; at most their plan. Draw calls likewise, after
    // everything else the last frame drew (at least OTHER_CALLS).
    const { room, callRoom } = treeRoom(QUALITY[this.level].budget, ground.triangles,
      houses.triangles + lifts.triangles + this.ring.triangles + figs.triangles + (skyHeld ? 0 : this.precipLayer.triangles),
      this.renderer.info.render.calls - this.lastTreeCalls);
    const shadow = this.renderer.shadowMap.enabled ? { camera: this.sky.shadowCamera, mapSize: QUALITY[this.level].shadowMap } : null;
    const trees = this.forest.update({ camera: this.view, renderer: this.renderer, scene: this.scene,
      heightPx: this.renderer.domElement.height, dt: this.still ? Infinity : dt, pitchDeg: (this.state.tilt * 180) / Math.PI,
      room, callRoom, shadow, drawTarget: this.post?.sceneDrawTarget ?? null });
    this.parts = { terrain: ground.triangles, trees: trees.triangles, buildings: houses.triangles,
      lifts: lifts.triangles + this.ring.triangles, figures: figs.triangles };
    // The terrain is unsettled while a tile it asked for is loading or a level is fading or morphing in; the buildings
    // while a chunk or cell they need is on its way, or a cell that arrived in view fades in; the lifts until they know
    // which stations and huts have buildings and are fitted. The lifts come in after the map: a frame waits for them
    // only in still mode (complete pictures only); otherwise they keep the loop going (busy) until they are in.
    const ready = !trees.pending && this.terrain.isSettled && !houses.pending && (!lifts.pending || !this.still)
      && (!figs.pending || !this.still);
    // A quality switched to whose first programs are being made: the old one draws on, and no frame is complete.
    const qualityHeld = this.pendingQuality !== null;
    const complete = ready && !skyHeld && !qualityHeld;
    // Complete but for the live sky, or the quality, whose compile asks for a frame once it is in.
    const held = ready && (skyHeld || qualityHeld);
    // The lifts keep the loop going only for what they add (they ask for a frame then) and while a lift's cables fade in:
    // not while they wait for their tiles or their fit.
    const busy = trees.changing || !this.terrain.isSettled || houses.pending || houses.changing || lifts.changed || lifts.changing
      || painting || snowFading || switching;
    // The map is in but for the lifts: they may now ask for their terrain tiles.
    if (this.mapDrawn && !trees.pending && this.terrain.isSettled && !houses.pending && this.startup !== 'compiling') {
      this.mapDrawn();
      this.mapDrawn = null;
    }
    // Still mode draws only complete pictures, except right after a resize (a cleared canvas would show black) and while
    // the tree assets need a frame drawn to get ready.
    if (this.still && !complete && !this.cleared && !trees.mustDraw) return { settled: false, busy: !held, animating: false, held };
    // Start-up: the first frame to be drawn would compile every program of the scene, one after another, while
    // nothing else runs (seconds on a phone, 15 s in software). They compile in parallel instead, and the loop goes on
    // stepping meanwhile (the data keeps loading); the frame is drawn once they are in.
    if (this.startup !== 'done') {
      if (this.startup === 'idle') this.startCompile();
      if (this.startup === 'compiling') return { settled: false, busy: true, animating: false, held: false };
    }
    this.cleared = false;
    this.lastTrees = trees.trees;
    // The first complete frame is drawn now (after the start-up compile): from here on, touches count (IDLE_MS).
    if (complete && !this.drawnComplete) {
      this.drawnComplete = true;
      this.touchedAt = performance.now();
    }

    this.renderer.info.reset();
    // Programs made by this frame: newer than any before it (three numbers them as it makes them). Not the change in
    // their count, in which programs let go during the frame (a material disposed) would hide as many made.
    const programs = this.renderer.info.programs;
    let newest = -1;
    if (programs) for (let i = 0; i < programs.length; i++) newest = Math.max(newest, programs[i].id);
    if (this.post) this.post.render(this.state.distance, dayGrade(sun.elevationRad), this.state.tilt);
    else this.renderer.render(this.scene, this.view);
    if (programs) for (let i = 0; i < programs.length; i++) if (programs[i].id > newest) this.frameLinks++;
    this.lastTreeCalls = this.forest.measured.calls;
    this.renders++;
    if (complete && !this.still && this.warm.due) this.warmUp();
    // The labels follow the frame just drawn (placed again only if the camera or the view changed).
    const css = this.renderer.getSize(this.cssSize);
    this.labelView?.update(this.view, css.x, css.y);
    return { settled: complete, busy, held,
      animating: lifts.animating || figs.animating || (!skyHeld && (this.skyLayer.animating || this.precipLayer.animating)) };
  }
}

/**
 * Whether the frame loop draws another frame after this one: always while continuous (diagnostics
 * shown); otherwise while tile work is pending (not settled), the trees or the terrain are fading
 * or a terrain tile is loading (busy; see TerrainRenderer.isSettled), or a flight or glide moves
 * the camera. Anything else that changes the picture asks for a frame itself.
 */
export function wantsNextFrame(s: { continuous: boolean; settled: boolean; busy: boolean; moving: boolean }): boolean {
  return s.continuous || !s.settled || s.busy || s.moving;
}

/**
 * Points the camera for a camera state and sets its depth range: near scales with the camera
 * distance but stays well short of the ground under the camera; far reaches past the farthest
 * corner of the map block and the sky dome around it. Returns the target and the dome radius.
 */
export function placeCamera(cam: PerspectiveCamera, s: CameraState, hf: Heightfield):
  { target: { x: number; y: number; z: number }; domeRadius: number } {
  const eye = cameraPosition(s, hf);
  const target = targetPosition(s, hf);
  cam.fov = FOV_DEG;
  cam.position.set(eye.x, eye.y, eye.z);
  cam.lookAt(target.x, target.y, target.z);
  const clearance = eye.y - hf.heightAt(eye.x, eye.z);
  const reach = farthestCorner(hf, cam.position);
  cam.near = Math.max(1, Math.min(s.distance * NEAR_PER_DISTANCE, clearance * NEAR_PER_CLEARANCE));
  cam.far = reach * 1.2 + 1000;
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld();
  return { target, domeRadius: reach * 1.1 + 500 };
}

/** Distance from p to the farthest corner of the map block, base included. */
function farthestCorner(hf: Heightfield, p: Vector3): number {
  const hx = hf.proj.sizeX / 2;
  const hz = hf.proj.sizeZ / 2;
  let d = 0;
  for (const x of [-hx, hx]) for (const z of [-hz, hz]) for (const y of [hf.meta.minElev - BASE_DEPTH, hf.meta.maxElev]) {
    d = Math.max(d, Math.hypot(x - p.x, y - p.y, z - p.z));
  }
  return d;
}

function gpuName(gl: WebGL2RenderingContext): string {
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const name = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  return typeof name === 'string' && name.length > 0 ? name : 'unknown';
}
