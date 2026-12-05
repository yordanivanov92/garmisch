/**
 * The buildings as drawn: every LoD2 building of the map, at two levels (lod.ts), in three BatchedMeshes: the near
 * level and the far level, drawn in the view, and the near caster, drawn into the shadow map only (layer 1). The far
 * level casts no shadow. So at most three draw calls, one of them in the shadow pass.
 *
 * Chunks are fetched as they come within reach of the fitted far range, decoded and split into 320 m cells in a worker
 * (chunkGeometry.ts, buildingWorker.ts), and their cells' levels are uploaded into slots of the meshes as they come
 * into range and near a pass's frustum, a few per frame. The ranges are fitted to what the passes draw: each cell level
 * counts for each frustum it lies in (see inside()), so the near level reaches further where the view looks over few
 * buildings. Slots of cells that leave range are released and reused (best fit by size); when a mesh is full, the
 * slots of cells out of every frustum make room (and, if no slot fits, the free slots are compacted away). Each mesh
 * has a fixed capacity per quality, so the memory held is bounded.
 *
 * Render on demand: update() reports `pending` while a chunk the view needs is on its way or a cell it needs waits for
 * its upload, and `changing` while a cell that arrived in view still fades in or the ranges still grow towards the
 * fit; the loop draws on while either holds.
 * In still mode nothing fades: a cell is drawn at once, and pictures wait until every cell they need is in.
 */
import {
  BatchedMesh, BufferAttribute, BufferGeometry, Frustum, Group, Matrix4, MeshBasicMaterial, Sphere, Vector3, Vector4,
  type Camera, type OrthographicCamera,
} from 'three';
import { CHUNK_SIZE, type BuildingIndex, type MapMeta } from '../data/formats';
import { fetchBuildingChunk, loadBuildingIndex } from '../data/load';
import { QUALITY, type Quality } from '../quality';
import { createBuildingCasterMaterial, createBuildingMaterial, createBuildingUniforms, type BuildingUniforms } from './buildingMaterial';
import type { DecodeReply, DecodeRequest } from './buildingWorker';
import { CELLS, packBuildingChunk, type ChunkPlace, type PackedChunk, type PackedLod } from './chunkGeometry';
import {
  BUILDING_SHARE, boxReach, chooseBuildingLods, chunkBox, drawsFar, drawsNear, FADE_FROM, fitBuildingRanges, nearOpacity,
  type Box, type LodItem, type MapCorner,
} from './lod';

/** Cells' near levels are uploaded this far ahead of the fitted near range, and released twice as far out. */
const NEAR_AHEAD_M = 150;
/** Cells' far levels are uploaded this far ahead of the fitted far range, and released twice as far out. */
const FAR_AHEAD_M = 300;
/** Chunks are fetched this far ahead of the fitted far range, and forgotten twice as far out. */
const LOAD_AHEAD_M = 800;
/** A decoded cell's near level waiting for its upload is kept only this far beyond the near range; past it, it is fetched again when needed. */
const NEAR_KEEP_M = 1200;
/** Chunk fetches in flight at once, and attempts before a chunk is given up (with a console warning). */
const CONCURRENCY = 2;
const ATTEMPTS = 3;
/** In live frames, vertices uploaded per frame at most (at least one cell level per frame). */
const UPLOAD_VERTICES_PER_FRAME = 120_000;
/** A cell that arrives where it is seen fades in over this many seconds (live frames only). */
export const ARRIVAL_S = 0.35;
/**
 * In the fit, a cell level counts once for each pass whose frustum it is in (the near level twice: in the view and by
 * the shadow caster), and less as it lies further outside, to nothing at this distance outside: what the fit counts
 * changes smoothly as the camera turns, and everything drawn is counted whole.
 */
const OUTSIDE_RAMP_M = 200;
/**
 * The caster draws a cell only where its shadow may fall into the view: within this distance of the view's frustum
 * (a 40 m building's shadow with the light at its lowest, 8°, is 285 m long).
 */
const CASTER_REACH_M = 300;
/** In live frames, how fast the near and far ranges may grow. */
const NEAR_GROWTH_M_PER_S = 500;
const FAR_GROWTH_M_PER_S = 1500;
/**
 * Vertices each mesh holds at most, per quality (indices: INDICES_PER_VERTEX per vertex; the caster as many as the near
 * mesh). Measured over the towns, from 300 m to 3 km away, turning all round, in portrait and landscape: the cells
 * within reach of the fitted ranges and the views (plus the margins ahead) need at most about 126 000 / 291 000 /
 * 473 000 near and 210 000 / 364 000 / 444 000 far vertices at low / medium / high; slots round up by at most a fifth
 * (tests/unit/buildingView.test.ts checks that no cell finds its mesh full there). Should a mesh still be full, a cell
 * waits for room and the far level stands in.
 */
const CAPACITY: Record<Quality, { near: number; far: number }> = {
  low: { near: 220_000, far: 290_000 },
  medium: { near: 400_000, far: 500_000 },
  high: { near: 720_000, far: 600_000 },
};
const INDICES_PER_VERTEX = 1.9;

/** How far night has come for lit windows, from the sun's elevation: none at sunset, all of them 6° below the horizon. */
export function windowLight(sunElevationRad: number): number {
  return Math.min(1, Math.max(0, -sunElevationRad / (6 * Math.PI / 180)));
}

/** Bytes per vertex in the near and far meshes (28) and in the caster (12), each plus 4 per index. */
const VERTEX_BYTES = 28;
const CASTER_VERTEX_BYTES = 12;

/** The memory the meshes may hold for a quality, in vertices and indices, and in bytes (graphics chip and CPU copies). */
export function buildingCapacity(q: Quality): { near: { vertices: number; indices: number }; far: { vertices: number; indices: number }; bytes: number } {
  const { near, far } = CAPACITY[q];
  const nearIdx = Math.round(near * INDICES_PER_VERTEX);
  const farIdx = Math.round(far * INDICES_PER_VERTEX);
  // The CPU copies are as large as the graphics chip's.
  const bytes = 2 * (near * (VERTEX_BYTES + CASTER_VERTEX_BYTES) + 2 * nearIdx * 4 + far * VERTEX_BYTES + farIdx * 4);
  return { near: { vertices: near, indices: nearIdx }, far: { vertices: far, indices: farIdx }, bytes };
}

/** Rounds a slot size up to a size class (steps of 2^¼), so freed slots fit later cells. */
function sizeClass(n: number): number {
  return Math.max(64, Math.ceil(2 ** (Math.ceil(4 * Math.log2(Math.max(n, 1))) / 4)));
}

interface Slot { geometryId: number; instanceId: number; vertices: number; indices: number; sphere: Sphere }

/** Slots in a BatchedMesh: one geometry and one instance per drawn cell level. */
class SlotPool {
  private readonly free: { geometryId: number; vertices: number; indices: number }[] = [];
  /** Vertices reserved by slots in use. */
  used = 0;
  /** Compactions so far (stats). */
  compactions = 0;

  constructor(readonly mesh: BatchedMesh) {}

  add(g: BufferGeometry, sphere: Sphere): Slot | null {
    const v = g.getAttribute('position').count;
    const i = g.getIndex()!.count;
    let best = -1;
    for (let k = 0; k < this.free.length; k++) {
      const s = this.free[k];
      if (s.vertices >= v && s.indices >= i && (best < 0 || s.vertices < this.free[best].vertices)) best = k;
    }
    if (best >= 0) {
      const s = this.free.splice(best, 1)[0];
      this.mesh.setGeometryAt(s.geometryId, g);
      return this.use(s.geometryId, s.vertices, s.indices, sphere);
    }
    const rv = sizeClass(v);
    const ri = sizeClass(i);
    const room = () => this.mesh.unusedVertexCount >= rv && this.mesh.unusedIndexCount >= ri;
    if (!room() && this.free.length > 0) {
      for (const s of this.free.splice(0)) this.mesh.deleteGeometry(s.geometryId);
      this.mesh.optimize();
      this.compactions++;
    }
    if (!room()) return null;
    return this.use(this.mesh.addGeometry(g, rv, ri), rv, ri, sphere);
  }

  private use(geometryId: number, vertices: number, indices: number, sphere: Sphere): Slot {
    this.used += vertices;
    return { geometryId, instanceId: this.mesh.addInstance(geometryId), vertices, indices, sphere };
  }

  /** Slots freed so far. */
  freed = 0;

  remove(s: Slot): void {
    this.freed++;
    this.mesh.deleteInstance(s.instanceId);
    this.free.push({ geometryId: s.geometryId, vertices: s.vertices, indices: s.indices });
    this.used -= s.vertices;
  }
}

/** One level of one cell: its data until uploaded, its slot once uploaded, and how far it has faded in. */
interface LevelState {
  data: PackedLod | null; triangles: number; vertices: number;
  slot: Slot | null; casterSlot: Slot | null;
  /** Bounds of its vertices (the slots' spheres), null without any. */
  sphere: Sphere | null;
  /** Near level: whether its shadow may reach the view this frame (the caster draws it). */
  casts: boolean;
  /** In how many passes' frustums it lies this frame (see inside(); the far level is drawn in one pass, the near in two). */
  weight: number;
  /** Arrival fade, 0..1. */
  fade: number;
  /** Not uploaded for want of room while its mesh had freed this many slots; -1 if not waiting. */
  waitFor: number;
  /** What the meshes were last told: drawn or not, and the instance colour (both fades), to skip unchanged updates. */
  shown: boolean; colour: string;
}

interface CellState { cell: number; box: Box; dMin: number; dMax: number; near: LevelState; far: LevelState }

interface ChunkState {
  entry: BuildingIndex['chunks'][number];
  place: ChunkPlace;
  box: Box; sphere: Sphere; dMin: number; dMax: number;
  /** Cells once decoded; null before. */
  cells: CellState[] | null;
  loading: boolean; failed: boolean; attempts: number;
}

export interface BuildingFrame {
  /** Triangles submitted this frame: the near and far levels in the view, the near caster in the shadow map. */
  triangles: number;
  /** A chunk the view needs is on its way, or a cell it needs waits for its upload. */
  pending: boolean;
  /** A cell in view is still fading in. */
  changing: boolean;
}

export interface BuildingStats {
  /** The fitted ranges in metres. */
  near: number; far: number;
  /** Triangles and draw calls submitted in the last frame (shadow pass included). */
  triangles: number; calls: number;
  /** Chunks fetched and decoded, fetching, and given up. */
  chunks: number; loading: number; failed: number;
  /** Cell levels drawn, and held in the meshes. */
  nearDrawn: number; farDrawn: number; nearHeld: number; farHeld: number;
  /** Vertices reserved in the near and far meshes, and their capacity. */
  nearVertices: number; nearCap: number; farVertices: number; farCap: number;
  /** Bytes the meshes may hold at most (graphics chip and CPU copies). */
  capBytes: number;
  /** Cell levels that did not fit (should stay 0), and compactions. */
  dropped: number; compactions: number;
  /** Milliseconds update() took in the last frame, and at most since the last reset. */
  updateMs: number; worstUpdateMs: number;
  pending: boolean; changing: boolean;
}

export interface BuildingViewOptions {
  /** Loads the index; default from data/. */
  loadIndex?: () => Promise<BuildingIndex>;
  /** Fetches, decodes and packs a chunk; default: fetched on the page, decoded in a worker. */
  loadChunk?: (key: string, place: ChunkPlace) => Promise<PackedChunk>;
  /** Whether WEBGL_multi_draw is there (one draw call per mesh) or not (one per drawn cell level); default true. */
  multiDraw?: boolean;
}

const _view = new Frustum();
const _shadow = new Frustum();
const _m = new Matrix4();
const _v = new Vector3();
const _colour = new Vector4();

function frustumOf(camera: Camera, out: Frustum): Frustum {
  return out.setFromProjectionMatrix(_m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
}

/**
 * 1 if the sphere, grown by `grow`, is in the frustum (as three culls), falling to 0 at OUTSIDE_RAMP_M outside it;
 * 0 without a frustum.
 */
function inside(f: Frustum | null, s: Sphere, grow = 0): number {
  if (!f) return 0;
  let out = -Infinity;
  for (const p of f.planes) out = Math.max(out, -(p.distanceToPoint(s.center) + s.radius + grow));
  return out <= 0 ? 1 : Math.max(0, 1 - out / OUTSIDE_RAMP_M);
}

function sphereOf(b: Box): Sphere {
  const c = new Vector3((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, (b.minZ + b.maxZ) / 2);
  return new Sphere(c, Math.hypot(b.maxX - b.minX, b.maxY - b.minY, b.maxZ - b.minZ) / 2);
}

function geometryOf(p: PackedLod, caster: boolean, sphere: Sphere): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(p.position, 3));
  if (!caster) {
    g.setAttribute('normal', new BufferAttribute(p.normal, 4, true));
    g.setAttribute('aInfo', new BufferAttribute(p.info, 4));
    g.setAttribute('aRef', new BufferAttribute(p.ref, 2));
  }
  g.setIndex(new BufferAttribute(p.index, 1));
  // The mesh culls each cell by this sphere, which holds every vertex (footprints overhang the cell).
  g.boundingSphere = sphere;
  return g;
}

/** Fetches a chunk on the page and decodes it in a worker; on the page itself where no worker can be made. */
function defaultChunkLoader(): (key: string, place: ChunkPlace) => Promise<PackedChunk> {
  let worker: Worker | null = null;
  try {
    worker = new Worker(new URL('./buildingWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    worker = null;
  }
  if (!worker) return async (key, place) => packBuildingChunk(await fetchBuildingChunk(key), place);
  const waiting = new Map<number, { resolve: (p: PackedChunk) => void; reject: (e: Error) => void }>();
  let next = 1;
  worker.onmessage = (e: MessageEvent<DecodeReply>) => {
    const w = waiting.get(e.data.id);
    if (!w) return;
    waiting.delete(e.data.id);
    if ('error' in e.data) w.reject(new Error(e.data.error));
    else w.resolve(e.data.packed);
  };
  const w = worker;
  return async (key, place) => {
    const res = await fetch(`data/buildings/${key}.bin`);
    if (!res.ok) throw new Error(`data/buildings/${key}.bin: HTTP ${res.status}`);
    const bytes = await res.arrayBuffer();
    const id = next++;
    return new Promise<PackedChunk>((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      const msg: DecodeRequest = { id, key, place, bytes };
      w.postMessage(msg, [bytes]);
    });
  };
}

export class BuildingView {
  readonly object = new Group();
  private readonly uniforms: BuildingUniforms = createBuildingUniforms();
  private readonly corner: MapCorner;
  private readonly still: boolean;
  private quality: Quality;
  private readonly loadChunk: (key: string, place: ChunkPlace) => Promise<PackedChunk>;
  private readonly multiDraw: boolean;
  private index: BuildingIndex | null = null;
  private indexState: 'loading' | 'ready' | 'failed' = 'loading';
  private chunks: ChunkState[] = [];
  private near!: SlotPool;
  private far!: SlotPool;
  private caster!: SlotPool;
  private readonly nearMaterial = createBuildingMaterial('near', this.uniforms);
  private readonly farMaterial = createBuildingMaterial('far', this.uniforms);
  private readonly casterMaterial = createBuildingCasterMaterial(this.uniforms);
  /** A front-side material: the shadow pass draws the caster's back faces (see createBuildingCasterMaterial). */
  private readonly casterFront = new MeshBasicMaterial();
  private ranges = { near: 0, far: 0 };
  private loading = 0;
  private dropped = 0;
  private lastNow = -1;
  private last: BuildingFrame = { triangles: 0, pending: true, changing: false };
  private lastCalls = 0;
  private drawn = { near: 0, far: 0 };
  private updateMs = 0;
  private worstUpdateMs = 0;

  constructor(meta: MapMeta, quality: Quality, still: boolean, opts: BuildingViewOptions = {}) {
    this.corner = { x: -(meta.W * meta.mPerPx) / 2, z: -(meta.H * meta.mPerPx) / 2 };
    this.still = still;
    this.quality = quality;
    this.loadChunk = opts.loadChunk ?? defaultChunkLoader();
    this.multiDraw = opts.multiDraw ?? true;
    this.object.name = 'buildings';
    this.object.matrixAutoUpdate = false;
    (opts.loadIndex ?? (() => loadBuildingIndex()))().then((index) => {
      this.index = index;
      this.indexState = 'ready';
      this.buildMeshes();
    }, (e: unknown) => {
      this.indexState = 'failed';
      console.warn(`Buildings are not drawn: ${(e as Error).message}`);
    });
  }

  /** Creates the three meshes, empty, at the quality's capacity; any held before are disposed and their chunks forgotten. */
  private buildMeshes(): void {
    if (!this.index) return;
    for (const p of [this.near, this.far, this.caster]) {
      if (!p) continue;
      p.mesh.dispose();
      this.object.remove(p.mesh);
    }
    const cap = buildingCapacity(this.quality);
    const instances = this.index.chunks.length * CELLS * CELLS;
    const make = (name: string, v: number, i: number, material: MeshBasicMaterial | ReturnType<typeof createBuildingMaterial>) => {
      const m = new BatchedMesh(instances, v, i, material);
      m.name = name;
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      return m;
    };
    const near = make('buildings-near', cap.near.vertices, cap.near.indices, this.nearMaterial);
    near.receiveShadow = true;
    const far = make('buildings-far', cap.far.vertices, cap.far.indices, this.farMaterial);
    far.receiveShadow = true;
    // Drawn into the shadow map only (layer 1).
    const caster = make('buildings-caster', cap.near.vertices, cap.near.indices, this.casterFront);
    caster.layers.set(1);
    caster.castShadow = true;
    caster.customDepthMaterial = this.casterMaterial;
    this.object.add(near, far, caster);
    this.near = new SlotPool(near);
    this.far = new SlotPool(far);
    this.caster = new SlotPool(caster);
    this.chunks = this.index.chunks.map((entry) => ({
      entry, box: chunkBox(entry, this.corner), sphere: sphereOf(chunkBox(entry, this.corner)), dMin: Infinity, dMax: Infinity, cells: null, loading: false, failed: false,
      attempts: 0, place: { tx: entry.tx, tz: entry.tz, x0: this.corner.x + entry.tx * CHUNK_SIZE, z0: this.corner.z + entry.tz * CHUNK_SIZE },
    }));
  }

  setQuality(q: Quality): void {
    if (q === this.quality) return;
    this.quality = q;
    // Every slot goes with the old meshes; chunks are fetched again as needed.
    this.buildMeshes();
  }

  /**
   * Chooses, loads, uploads and fades the cells for this frame. camera: the view, its matrices up to date;
   * shadowCamera: the sun's, matrices up to date, or null; windows: windowLight(); now: seconds, on a clock that only
   * moves forward.
   */
  update(camera: Camera, shadowCamera: OrthographicCamera | null, windows: number, now: number): BuildingFrame {
    const t0 = performance.now();
    const frame = this.step(camera, shadowCamera, windows, now);
    this.updateMs = performance.now() - t0;
    this.worstUpdateMs = Math.max(this.worstUpdateMs, this.updateMs);
    this.last = frame;
    return frame;
  }

  private step(camera: Camera, shadowCamera: OrthographicCamera | null, windows: number, now: number): BuildingFrame {
    const dt = this.lastNow < 0 ? 0 : Math.max(0, now - this.lastNow);
    this.lastNow = now;
    this.uniforms.uWindows.value = windows;
    if (shadowCamera) shadowCamera.layers.enable(1);
    if (!this.index) {
      this.lastCalls = 0;
      return { triangles: 0, pending: this.indexState === 'loading', changing: false };
    }
    camera.getWorldPosition(_v);
    const eye = { x: _v.x, y: _v.y, z: _v.z };
    this.uniforms.uEye.value.copy(_v);

    // The meshes cull each cell level by its sphere against each pass's frustum: the fit weighs them so, and so is
    // the frame's cost counted below.
    const view = frustumOf(camera, _view);
    const shadow = shadowCamera ? frustumOf(shadowCamera, _shadow) : null;

    // Distances and the fitted ranges.
    const nearItems: LodItem[] = [];
    const farItems: LodItem[] = [];
    for (const c of this.chunks) {
      Object.assign(c, boxReach(c.box, eye));
      if (!c.cells) {
        if (c.failed) continue;
        const v = inside(view, c.sphere);
        const cast = inside(shadow, c.sphere) * inside(view, c.sphere, CASTER_REACH_M);
        nearItems.push({ dMin: c.dMin, dMax: c.dMax, triangles: c.entry.nearTriangles * (v + cast) });
        farItems.push({ dMin: c.dMin, dMax: c.dMax, triangles: c.entry.farTriangles * v });
        continue;
      }
      for (const cell of c.cells) {
        Object.assign(cell, boxReach(cell.box, eye));
        const n = cell.near;
        const f = cell.far;
        // The caster draws a cell in the shadow box whose shadow may reach the view (casts, below).
        n.casts = n.sphere !== null && inside(view, n.sphere, CASTER_REACH_M) === 1;
        n.weight = n.sphere ? inside(view, n.sphere) + inside(shadow, n.sphere) * inside(view, n.sphere, CASTER_REACH_M) : 0;
        f.weight = f.sphere ? inside(view, f.sphere) : 0;
        nearItems.push({ dMin: cell.dMin, dMax: cell.dMax, triangles: n.triangles * n.weight });
        farItems.push({ dMin: cell.dMin, dMax: cell.dMax, triangles: f.triangles * f.weight });
      }
    }
    const preset = QUALITY[this.quality];
    const fit = fitBuildingRanges(nearItems, farItems, preset.buildingNear, preset.buildingFar,
      BUILDING_SHARE * preset.budget.triangles);
    // In live frames the ranges grow at most so fast: where the fit leaps (across ground with few buildings), what it
    // brings in still passes through the hand-over band. They shrink at once, to stay within the budget (drawing
    // less than the fit allows costs no more: the fit counts every item either range covers).
    const F = Math.min(fit.far, this.still ? Infinity : this.ranges.far + dt * FAR_GROWTH_M_PER_S);
    const N = Math.min(fit.near, FADE_FROM * F, this.still ? Infinity : this.ranges.near + dt * NEAR_GROWTH_M_PER_S);
    const growing = N < fit.near || F < fit.far;
    this.ranges = { near: N, far: F };
    this.uniforms.uNearRange.value = N;
    this.uniforms.uFarRange.value = F;

    // Fetches: the chunks within reach of the ranges, a margin ahead.
    const reach = new Set(chooseBuildingLods(this.index, eye, N + NEAR_AHEAD_M, F + LOAD_AHEAD_M, this.corner).map((c) => c.key));
    const needed = new Set(chooseBuildingLods(this.index, eye, N, F, this.corner).map((c) => c.key));
    let pending = false;
    const lost = (l: LevelState, within: boolean) => within && l.weight > 0 && l.triangles > 0 && !l.slot && !l.data;
    for (const c of this.chunks) {
      const key = c.entry.key;
      if (c.failed) continue;
      // A level let go (or its data dropped while waiting), now wanted again: the chunk is fetched again.
      const refetch = c.cells?.some((cell) => lost(cell.near, cell.dMin < N + NEAR_AHEAD_M)
        || lost(cell.far, cell.dMin < F + FAR_AHEAD_M)) ?? false;
      if ((reach.has(key) && !c.cells) || refetch) {
        // Until a chunk within reach is in, the fit counts it whole: the ranges are not final.
        if (!c.cells || needed.has(key)) pending = true;
        if (!c.loading && this.loading < CONCURRENCY) this.fetch(c);
      } else if (!reach.has(key) && c.dMin > F + 2 * LOAD_AHEAD_M && c.cells) {
        this.forget(c);
      }
    }

    // Uploads, nearest first; releases.
    const uploads: { cell: CellState; level: 'near' | 'far' }[] = [];
    for (const c of this.chunks) {
      if (!c.cells) continue;
      for (const cell of c.cells) {
        const n = cell.near;
        if (n.slot && cell.dMin > N + 2 * NEAR_AHEAD_M) this.release(n, this.near);
        else if (!n.slot && n.data && n.weight > 0 && cell.dMin < N + NEAR_AHEAD_M && !this.waits(n, this.near)) uploads.push({ cell, level: 'near' });
        else if (!n.slot && n.data && cell.dMin > N + NEAR_KEEP_M) n.data = null;
        const f = cell.far;
        if (f.slot && cell.dMin > F + 2 * FAR_AHEAD_M) this.release(f, this.far);
        else if (!f.slot && f.data && f.weight > 0 && cell.dMin < F + FAR_AHEAD_M && !this.waits(f, this.far)) uploads.push({ cell, level: 'far' });
      }
    }
    uploads.sort((a, b) => a.cell.dMin - b.cell.dMin);
    let budget = this.still ? Infinity : UPLOAD_VERTICES_PER_FRAME;
    for (const u of uploads) {
      if (budget <= 0) break;
      const level = u.cell[u.level];
      budget -= level.vertices;
      this.upload(u.cell, u.level, N, F);
    }

    // What each held cell draws, its fade, and what the frame costs.
    let triangles = 0;
    let changing = growing;
    let nearCalls = 0;
    let farCalls = 0;
    let casterCalls = 0;
    this.drawn = { near: 0, far: 0 };
    const step = this.still ? 1 : dt / ARRIVAL_S;
    for (const c of this.chunks) {
      if (!c.cells) continue;
      for (const cell of c.cells) {
        const n = cell.near;
        const f = cell.far;
        const wantNear = drawsNear(cell, N);
        const showNear = n.slot !== null && wantNear;
        if (n.slot) n.fade = Math.min(1, n.fade + step);
        if (f.slot) f.fade = Math.min(1, f.fade + step);
        // The far level also fills in where the near level is wanted but has not fully arrived.
        const showFar = f.slot !== null && (drawsFar(cell, N, F) || (wantNear && n.triangles > 0 && !(n.slot && n.fade >= 1)));
        // Both levels read both fades (see buildingMaterial.ts): far draws where near does not.
        _colour.set(showNear ? n.fade : 0, f.slot ? f.fade : 0, 0, 1);
        if (n.slot) {
          this.show(this.near.mesh, n.slot, n, showNear);
          this.show(this.caster.mesh, n.casterSlot!, null, showNear && n.casts);
        }
        if (f.slot) this.show(this.far.mesh, f.slot, f, showFar);
        if (showNear) {
          this.drawn.near++;
          if (view.intersectsSphere(n.slot!.sphere)) {
            triangles += n.triangles;
            nearCalls++;
            if (n.fade < 1) changing = true;
          }
          if (n.casts && shadow?.intersectsSphere(n.casterSlot!.sphere)) {
            triangles += n.triangles;
            casterCalls++;
          }
        }
        if (showFar) {
          this.drawn.far++;
          if (view.intersectsSphere(f.slot!.sphere)) {
            triangles += f.triangles;
            farCalls++;
            if (f.fade < 1) changing = true;
          }
        }
        // Needed and not yet drawn: the picture is not complete.
        // (A level waiting for room does not hold the picture up: it may wait until the view moves on.)
        if ((n.weight > 0 && n.triangles > 0 && wantNear && !n.slot && !this.waits(n, this.near))
          || (f.weight > 0 && f.triangles > 0 && drawsFar(cell, N, F) && !f.slot && !this.waits(f, this.far))) pending = true;
      }
    }
    const calls = (n: number) => (this.multiDraw ? Math.min(n, 1) : n);
    this.lastCalls = calls(nearCalls) + calls(farCalls) + calls(casterCalls);
    return { triangles, pending, changing };
  }

  /**
   * Tells a mesh whether a slot is drawn and, given its level, the slot's colour (_colour: both fades), when either
   * changed (each change uploads the mesh's instance data again).
   */
  private show(mesh: BatchedMesh, slot: Slot, level: LevelState | null, shown: boolean): void {
    if (mesh.getVisibleAt(slot.instanceId) !== shown) mesh.setVisibleAt(slot.instanceId, shown);
    if (!level) return;
    level.shown = shown;
    const colour = `${_colour.x} ${_colour.y}`;
    if (level.colour !== colour) {
      level.colour = colour;
      mesh.setColorAt(slot.instanceId, _colour);
      // The caster reads the near fade from its own instance colour.
      if (level.casterSlot) this.caster.mesh.setColorAt(level.casterSlot.instanceId, _colour);
    }
  }

  private fetch(c: ChunkState): void {
    c.loading = true;
    this.loading++;
    c.attempts++;
    this.loadChunk(c.entry.key, c.place).then((packed) => {
      c.loading = false;
      this.loading--;
      if (!this.chunks.includes(c)) return;   // the meshes were rebuilt meanwhile
      this.receive(c, packed);
    }, (e: unknown) => {
      c.loading = false;
      this.loading--;
      if (c.attempts >= ATTEMPTS) {
        c.failed = true;
        console.warn(`Buildings of chunk ${c.entry.key} could not be loaded: ${(e as Error).message}`);
      }
    });
  }

  /** Takes a decoded chunk in: new cells, or the near data of cells that had dropped it. */
  private receive(c: ChunkState, packed: PackedChunk): void {
    if (c.cells) {
      for (const cell of c.cells) {
        const p = packed.cells.find((pc) => pc.cell === cell.cell);
        if (p?.near && cell.near.triangles > 0 && !cell.near.slot && !cell.near.data) cell.near.data = p.near;
        if (p?.far && cell.far.triangles > 0 && !cell.far.slot && !cell.far.data) cell.far.data = p.far;
      }
      return;
    }
    const level = (p: PackedLod | null): LevelState => ({ data: p, triangles: p ? p.index.length / 3 : 0,
      vertices: p ? p.position.length / 3 : 0, slot: null, casterSlot: null, sphere: p ? sphereOf(p.box) : null, casts: false, weight: 0, fade: 0, waitFor: -1, shown: false, colour: '' });
    c.cells = packed.cells.map((p) => ({ cell: p.cell, box: p.box, dMin: Infinity, dMax: Infinity, near: level(p.near), far: level(p.far) }));
  }

  /** Puts a cell's level into its mesh (and the near level into the caster too); drops it if the meshes are full. */
  private upload(cell: CellState, which: 'near' | 'far', N: number, F: number): void {
    const level = cell[which];
    const data = level.data!;
    const sphere = sphereOf(data.box);
    const pool = which === 'near' ? this.near : this.far;
    const g = geometryOf(data, false, sphere);
    let slot = pool.add(g, sphere);
    if (!slot && this.makeRoom(which, cell.dMin)) slot = pool.add(g, sphere);
    if (!slot) {
      // The mesh is full of cells that are drawn: this one waits (the far level stands in) until a slot is freed.
      this.dropped++;
      level.waitFor = pool.freed;
      return;
    }
    if (which === 'near') {
      const casterSlot = this.caster.add(geometryOf(data, true, sphere), sphere);
      // The caster holds the same cells as the near mesh, so it has room whenever the near mesh had.
      if (!casterSlot) {
        pool.remove(slot);
        this.dropped++;
        level.waitFor = pool.freed;
        return;
      }
      level.casterSlot = casterSlot;
    }
    level.slot = slot;
    level.data = null;
    // Arriving where it is not seen yet (ahead of its range), it is in at once; where it is seen, it fades in.
    const seen = which === 'near' ? nearOpacity(cell.dMin, N) > 0 : drawsFar(cell, N, F);
    level.fade = this.still || !seen ? 1 : 0;
  }

  /** Whether a level waits for room in its mesh: no slot has been freed since it found the mesh full. */
  private waits(level: LevelState, pool: SlotPool): boolean {
    return level.waitFor === pool.freed;
  }

  /**
   * Frees the held slots of one level that lie out of every pass's frustum (by more than OUTSIDE_RAMP_M: such a cell
   * is not uploaded this frame), or that are not drawn (kept ahead of the range) and lie farther than dMin, to make
   * room in a full mesh for a nearer cell. Returns whether any was freed.
   */
  private makeRoom(which: 'near' | 'far', dMin: number): boolean {
    let freed = false;
    for (const c of this.chunks) {
      for (const cell of c.cells ?? []) {
        const level = cell[which];
        // Out of every pass's frustum, or not drawn and farther than the cell that needs the room.
        if (level.slot && (level.weight === 0 || (!level.shown && cell.dMin > dMin))) {
          this.release(level, which === 'near' ? this.near : this.far);
          freed = true;
        }
      }
    }
    return freed;
  }

  /** Frees a level's slots (in pool, and the caster's); it is fetched again if needed later. */
  private release(level: LevelState, pool: SlotPool): void {
    if (level.slot) pool.remove(level.slot);
    if (level.casterSlot) this.caster.remove(level.casterSlot);
    level.slot = null;
    level.casterSlot = null;
    level.fade = 0;
    level.colour = '';
    level.shown = false;
  }

  /** Lets a chunk go: its slots are freed and its data dropped; it is fetched again when it comes back into reach. */
  private forget(c: ChunkState): void {
    for (const cell of c.cells ?? []) {
      this.release(cell.near, this.near);
      this.release(cell.far, this.far);
    }
    c.cells = null;
  }

  /** Whether, as of the last update, nothing is on its way and nothing fades. */
  get isSettled(): boolean {
    return !this.last.pending && !this.last.changing;
  }

  stats(): BuildingStats {
    let chunks = 0;
    let failed = 0;
    let nearHeld = 0;
    let farHeld = 0;
    for (const c of this.chunks) {
      if (c.cells) chunks++;
      if (c.failed) failed++;
      for (const cell of c.cells ?? []) {
        if (cell.near.slot) nearHeld++;
        if (cell.far.slot) farHeld++;
      }
    }
    const cap = buildingCapacity(this.quality);
    return {
      near: this.ranges.near, far: this.ranges.far, triangles: this.last.triangles, calls: this.lastCalls,
      chunks, loading: this.loading, failed, nearDrawn: this.drawn.near, farDrawn: this.drawn.far, nearHeld, farHeld,
      nearVertices: this.near?.used ?? 0, nearCap: cap.near.vertices, farVertices: this.far?.used ?? 0, farCap: cap.far.vertices,
      capBytes: cap.bytes, dropped: this.dropped, compactions: (this.near?.compactions ?? 0) + (this.far?.compactions ?? 0),
      updateMs: this.updateMs, worstUpdateMs: this.worstUpdateMs, pending: this.last.pending, changing: this.last.changing,
    };
  }

  /** Starts a new worst-update measurement. */
  resetWorst(): void {
    this.worstUpdateMs = 0;
  }

  dispose(): void {
    for (const p of [this.near, this.far, this.caster]) p?.mesh.dispose();
    this.nearMaterial.dispose();
    this.farMaterial.dispose();
    this.casterMaterial.dispose();
    this.casterFront.dispose();
  }
}
