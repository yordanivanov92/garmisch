/**
 * The app: owns the renderer, scene, camera, frame loop, resizing and graphics-context loss.
 */
import {
  NeutralToneMapping, PCFShadowMap, PerspectiveCamera, Scene, Vector2, Vector3, WebGLRenderer,
} from 'three';
import { isMoving } from './camera/flyTo';
import { cameraPosition, clampState, FOV_DEG, presetState, targetPosition, type CameraState } from './camera/mapCamera';
import { DataError } from './data/load';
import { ForestView, treesWithin } from './forest/forestView';
import { buildDensityMap } from './forest/placement';
import { Heightfield } from './geo/heightfield';
import type { MapMeta } from './geo/projection';
import { PostPipeline, type PostPath } from './post/pipeline';
import { pixelRatioFor, QUALITY, type Quality } from './quality';
import { SkyRig } from './sky/skyRig';
import { direction, GARMISCH, lightingFor, sunPosition } from './sky/sun';
import { createSnowClient, type SnowClient } from './snow/client';
import { KEEP_IDLE_MS, MAX_IDLE_MS } from './terrain/geometryCache';
import { BASE_DEPTH, TerrainView } from './terrain/terrainView';

export { DataError };
/** The browser cannot create a WebGL 2 context. */
export class NoWebGL2Error extends Error {}

export interface AppOptions {
  quality: Quality;
  still: boolean;
  time: Date | null;
  /** How post-processing gets the scene (see choosePostPath); 'auto' unless a test forces one. */
  postPath?: PostPath | 'auto';
  /** The snow layer's client; off when not given. */
  snow?: SnowClient;
}

/** Share of the triangle budget kept for everything but terrain and trees (sky dome, base block). */
const OTHER_TRIANGLES_SHARE = 0.03;

/** Near plane as a share of the camera distance, and of the camera's height above the ground. */
const NEAR_PER_DISTANCE = 0.04;
const NEAR_PER_CLEARANCE = 0.25;

async function loadHeightfield(): Promise<Heightfield> {
  try {
    const [metaRes, heightRes] = await Promise.all([fetch('data/meta.json'), fetch('data/height.bin')]);
    if (!metaRes.ok || !heightRes.ok) throw new Error(`HTTP ${metaRes.status} / ${heightRes.status}`);
    const meta = (await metaRes.json()) as MapMeta;
    const bytes = await heightRes.arrayBuffer();
    if (bytes.byteLength % 2 !== 0) throw new Error(`height.bin has an odd length of ${bytes.byteLength} bytes`);
    return new Heightfield(meta, new Uint16Array(bytes));
  } catch (e) {
    throw new DataError(`Map data could not be loaded: ${(e as Error).message}`);
  }
}

export class App {
  readonly hf: Heightfield;
  /** The snow worker's frames and status (src/snow/client.ts). */
  readonly snow: SnowClient;
  readonly scene = new Scene();
  private readonly host: HTMLElement;
  private readonly renderer: WebGLRenderer;
  private readonly view = new PerspectiveCamera(FOV_DEG, 1, 1, 1000);
  private readonly sky: SkyRig;
  private readonly terrain: TerrainView;
  private readonly forest: ForestView;
  /** Post-processing, while the quality has it on; null draws straight to the screen. */
  private post: PostPipeline | null = null;
  private readonly postPath: PostPath | 'auto';
  /**
   * Still mode: a frame is drawn only once the scene is complete, and the forest shows its final
   * state at once (for tests and pictures). Either way frames are drawn only on demand: when
   * something changed, while something moves or fades, or when one is asked for.
   */
  readonly still: boolean;
  /** Draw every animation frame regardless (while diagnostics measure the frame rate). */
  private continuous = false;
  /** Frames drawn so far. */
  private renders = 0;
  private readonly gpu: string;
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
  private readonly cssSize = new Vector2();
  /** Trees drawn in the last frame (an upper bound, see ForestFrame). */
  private lastTrees = 0;
  /** Timers that release terrain geometries left unused once the map is at rest (no frames drawn). */
  private trimTimers: number[] = [];

  /**
   * Creates the app inside host: checks for WebGL 2, loads the map data and builds the scene.
   * Throws NoWebGL2Error or DataError. Nothing is drawn until the first frame.
   */
  static async create(host: HTMLElement, opts: AppOptions): Promise<App> {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: true, stencil: false, powerPreference: 'high-performance' });
    if (!gl) throw new NoWebGL2Error('WebGL 2 is not available');
    const hf = await loadHeightfield();
    return new App(host, canvas, gl, hf, opts);
  }

  private constructor(host: HTMLElement, canvas: HTMLCanvasElement, gl: WebGL2RenderingContext, hf: Heightfield,
    opts: AppOptions) {
    this.host = host;
    this.hf = hf;
    this.snow = opts.snow ?? createSnowClient('off', null);
    this.level = opts.quality;
    this.still = opts.still;
    this.time = opts.time;
    this.postPath = opts.postPath ?? 'auto';
    this.state = clampState(presetState('overview', hf), hf);

    this.renderer = new WebGLRenderer({ canvas, context: gl, antialias: true });
    this.renderer.info.autoReset = false;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;
    this.renderer.toneMapping = NeutralToneMapping;
    this.gpu = gpuName(gl);

    this.sky = new SkyRig(this.scene, QUALITY[this.level].shadowMap,
      { floorY: hf.meta.minElev - BASE_DEPTH, halfX: hf.proj.sizeX / 2, halfZ: hf.proj.sizeZ / 2 });
    // The forest's density map is a stand-in derived from the terrain until real forest outlines
    // arrive; the forest view places trees from it and the terrain tints the ground from it.
    const density = buildDensityMap(hf);
    this.forest = new ForestView(hf, density, this.level);
    this.terrain = new TerrainView(hf, this.level, { density, fade: this.forest.fade, share: this.forest.share });
    this.scene.add(this.terrain.object, this.forest.object);
    this.setPost(QUALITY[this.level].post);

    host.appendChild(canvas);
    this.resize();
    // A turn of the phone resizes the host; the window event covers browsers that report it late.
    new ResizeObserver(() => this.resize()).observe(host);
    window.addEventListener('resize', () => this.resize());
    // Back in view (another app, the lock screen): draw once, whatever the system kept of the canvas.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.invalidate(); });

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
      this.resize(true);
      this.contextLost = false;
      this.frame().then(() => { for (const cb of this.contextCallbacks) cb(false); });
    });

    if (!this.still) this.schedule();
  }

  get camera(): CameraState {
    return { ...this.state };
  }

  get quality(): Quality {
    return this.level;
  }

  /** The canvas the map is drawn on. */
  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  /** Width over height of the view. */
  get aspect(): number {
    return this.view.aspect;
  }

  /** Moves the camera; the state is clamped into its valid range. */
  setCamera(s: CameraState): void {
    this.state = clampState(s, this.hf);
    this.invalidate();
  }

  setQuality(q: Quality): void {
    if (q === this.level) return;
    this.level = q;
    this.terrain.setQuality(q);
    this.forest.setQuality(q);
    this.sky.setShadowMapSize(QUALITY[q].shadowMap);
    this.setPost(QUALITY[q].post);
    this.resize();
    this.invalidate();
  }

  /** Turns post-processing on or off; off releases its textures. */
  private setPost(on: boolean): void {
    if (on === (this.post !== null)) return;
    this.post?.dispose();
    this.post = on ? new PostPipeline(this.renderer, this.scene, this.view, this.postPath) : null;
    const size = this.renderer.getSize(new Vector2());
    this.post?.setSize(size.x, size.y, this.renderer.getPixelRatio());
  }

  /** Fixes the time of day for lighting; null follows the clock. */
  setTime(d: Date | null): void {
    this.time = d;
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

  /** Whole-frame figures for the last frame, shadow pass and post-processing included. */
  stats(): { triangles: number; calls: number; pixels: number; fps: number; gpu: string; quality: Quality; post: PostPath | null;
    trees: number; renders: number; loop: 'continuous' | 'on demand'; geometries: number[] } {
    const { render } = this.renderer.info;
    const c = this.renderer.domElement;
    return { triangles: render.triangles, calls: render.calls, pixels: c.width * c.height, fps: this.frameTimes.length,
      gpu: this.gpu, quality: this.level, post: this.post?.path ?? null, trees: this.lastTrees, renders: this.renders,
      loop: this.continuous ? 'continuous' : 'on demand', geometries: this.terrain.cacheStats().resident };
  }

  /**
   * Draws every animation frame while on, so the frame rate can be measured; off, frames are drawn
   * only when something changed. Still mode ignores it.
   */
  setContinuous(on: boolean): void {
    this.continuous = on && !this.still;
    this.invalidate();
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
    this.view.aspect = w / h;
    this.invalidate();
  }

  /** Something changed: draw a frame. */
  private invalidate(): void {
    this.schedule();
  }

  private schedule(): void {
    if (this.rafId === 0 && !this.failure) this.rafId = requestAnimationFrame((t) => this.tick(t));
  }

  private tick(nowMs: number): void {
    this.rafId = 0;
    // After a rest (lastFrameMs reset), the first frame steps nothing: a motion starting now must
    // not jump by the time the map stood still.
    const dt = this.lastFrameMs === 0 ? 0 : (nowMs - this.lastFrameMs) / 1000;
    this.lastFrameMs = nowMs;
    this.frameTimes.push(nowMs);
    while (this.frameTimes[0] <= nowMs - 1000) this.frameTimes.shift();
    let settled = true;
    let busy = false;
    try {
      // A copy: a callback may stop its own calls.
      for (const cb of [...this.frameCallbacks]) cb(dt);
      ({ settled, busy } = this.render(dt));
    } catch (e) {
      // The loop stops here: a frame that failed would most likely fail again, every frame.
      // Whoever waits for this frame learns how it went; with nobody waiting, the failure is
      // rethrown so it still reaches the console.
      // Set first: the failure callbacks switch things off, which would otherwise ask for a frame.
      this.failure = { error: e };
      for (const id of this.trimTimers.splice(0)) window.clearTimeout(id);
      const waiters = this.waiters.splice(0);
      for (const cb of this.failureCallbacks) cb(e);
      for (const w of waiters) w.reject(e);
      if (waiters.length === 0) throw e;
      return;
    }
    // Another frame follows while anything is still on its way: tile work, the forest fading, a
    // flight or glide; or always, while diagnostics are shown. Otherwise the loop rests until
    // something changes (invalidate) or a frame is asked for.
    if (wantsNextFrame({ continuous: this.continuous, settled, busy, moving: isMoving(this) })) this.schedule();
    for (const id of this.trimTimers.splice(0)) window.clearTimeout(id);
    if (this.rafId === 0) {
      this.lastFrameMs = 0;
      // At rest no frame runs the terrain's release policy; these do, once the hold and the longest
      // idle time are over.
      this.trimTimers = [KEEP_IDLE_MS, MAX_IDLE_MS].map((ms) => window.setTimeout(() => this.terrain.trim(), ms + 100));
    }
    // A frame counts as done once the scene is complete: while tile work is pending, waiters wait.
    if (!settled) return;
    for (const w of this.waiters.splice(0)) w.resolve();
  }

  /**
   * Draws a frame dt seconds after the previous one. settled is false while the scene still has
   * tile work pending (see ForestView); in still mode such a frame is not drawn, only stepped: the
   * picture is drawn once it is complete, and shows its final state (no fade in progress). busy is
   * true while the trees are still fading, so the next frame must be drawn too.
   */
  private render(dt: number): { settled: boolean; busy: boolean } {
    if (this.contextLost) return { settled: true, busy: false };
    const hf = this.hf;
    const { target, domeRadius } = placeCamera(this.view, this.state, hf);
    const date = this.time ?? new Date();
    const sun = sunPosition(date, GARMISCH.lat, GARMISCH.lon);
    const lighting = lightingFor(sun.azimuthRad, sun.elevationRad);
    this.sky.update(lighting, direction(sun.azimuthRad, sun.elevationRad), {
      target, distance: this.state.distance, cameraPosition: this.view.position, domeRadius,
      minY: hf.meta.minElev, maxY: hf.meta.maxElev,
    });
    const ground = this.terrain.update(this.view, this.sky.shadowCamera);
    // Trees get what the frame budget leaves after the terrain, up to the quality's tree cap.
    const budget = QUALITY[this.level].budget.triangles;
    // Per CSS pixel, not drawing-buffer pixel: what is worth drawing depends on how big it looks,
    // which is the same on a phone at 2.6 device pixels per CSS pixel as on a screen at 1.
    const metresPerPixel = (2 * Math.tan((FOV_DEG * Math.PI) / 360) * this.state.distance) / this.renderer.getSize(this.cssSize).y;
    const trees = this.forest.update(target, metresPerPixel, (k) => this.terrain.lodOf(k),
      treesWithin(budget * (1 - OTHER_TRIANGLES_SHARE), ground.triangles + ground.shadowTriangles),
      this.still ? Infinity : dt);
    if (this.still && trees.pending) return { settled: false, busy: true };
    this.lastTrees = trees.trees;

    this.renderer.info.reset();
    if (this.post) this.post.render(this.state.distance, lighting.isNight, this.state.tilt);
    else this.renderer.render(this.scene, this.view);
    this.renders++;
    return { settled: !trees.pending, busy: trees.fading };
  }
}

/**
 * Whether the frame loop draws another frame after this one: always while continuous (diagnostics
 * shown); otherwise while tile work is pending (not settled), the trees are fading (busy) or a
 * flight or glide moves the camera. Anything else that changes the picture asks for a frame itself.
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
