/**
 * The buildings as drawn: every LoD2 building of the map, at two levels (lod.ts), in up to four BatchedMeshes: the
 * near level and the far level, drawn in the view, and a caster for each, drawn into the shadow map only (layer 1).
 * The far level casts at medium and high quality only (FAR_CASTS). So at most four draw calls, two of them in the
 * shadow pass.
 *
 * Chunks are fetched as they come within reach of the ranges, decoded and split into 320 m cells in a worker
 * (chunkGeometry.ts, buildingWorker.ts), and their cells' levels are uploaded into slots of the meshes as they come
 * into range and near a pass's frustum, a few per frame. The ranges are fitted to what the passes draw: each cell level
 * counts for each frustum it lies in (see inside()), so the near level reaches further where the view looks over few
 * buildings. Slots of cells that leave range are released and reused (best fit by size); when a mesh is full, the
 * slots of cells out of every frustum make room (and, if no slot fits, the free slots are compacted away). Each mesh
 * has a fixed capacity per quality, allocated when the first cell is uploaded, and the decoded data waiting for its
 * upload is held within DATA_CAP: the memory held is bounded (buildingCapacity).
 *
 * In live frames the drawn ranges ease to the fit over EASE_S, growing or shrinking, and every building that changes
 * level on the way does so in its own turn of the ease (buildingMaterial.ts): nothing switches in one frame. While
 * they ease, the buildings may draw more than their share of the budget (both the old ranges and the new are drawn);
 * once settled they draw what the fit allows. The view steps by the app's frame time, which is 0 for the first frame
 * after a rest: what starts then starts from where it stood.
 *
 * Render on demand: update() reports `pending` while a chunk the view needs is on its way or a cell it needs waits for
 * its upload, and `changing` while the ranges ease or a drawn cell level still fades in; the loop draws on while either
 * holds.
 * In still mode nothing fades or eases: a cell is drawn at once, and pictures wait until every cell they need is in.
 */
import {
  BatchedMesh, BufferAttribute, BufferGeometry, Frustum, Group, Matrix4, MeshBasicMaterial, Sphere, Vector3, Vector4,
  type Camera, type OrthographicCamera,
} from 'three';
import { CHUNK_SIZE, type BuildingIndex, type MapMeta } from '../data/formats';
import { fetchBuildingBytes, loadBuildingIndex, parseBuildingChunk } from '../data/load';
import { QUALITY, type Quality } from '../quality';
import { createBuildingCasterMaterial, createBuildingMaterial, createBuildingUniforms, type BuildingUniforms } from './buildingMaterial';
import type { DecodeReply, DecodeRequest } from './buildingWorker';
import { CELLS, packBuildingChunk, type ChunkPlace, type PackedChunk, type PackedLod } from './chunkGeometry';
import {
  BUILDING_SHARE, boxReach, chooseBuildingLods, chunkBox, drawsFar, drawsNear, fitBuildingRanges, nearOpacity,
  type Box, type LodItem, type MapCorner,
} from './lod';

/** Cells' near levels are uploaded this far ahead of the near range, and released twice as far out. */
const NEAR_AHEAD_M = 150;
/** Cells' far levels are uploaded this far ahead of the far range, and released twice as far out. */
const FAR_AHEAD_M = 300;
/** Chunks are fetched this far ahead of the far range, and forgotten twice as far out. */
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
/** The drawn ranges ease to a new fit over this many seconds (live frames only). */
export const EASE_S = 0.75;
/** A fit within this many metres of the ranges drawn is the same. */
const RANGE_EPS_M = 0.01;
/**
 * An eye that moved more than this since the last frame jumped (a preset, a reset), and so did a view whose projection
 * changed (a resize): the whole picture changes in that frame, there is nothing to ease from, and the ranges are the
 * fit at once.
 */
const JUMP_M = 250;
/** A frame steps at most this many seconds. */
const MAX_DT_S = 0.1;
/**
 * In the fit, a cell level counts once for each pass whose frustum it is in (in the view, and by its caster), and less
 * as it lies further outside, to nothing at this distance outside: what the fit counts changes smoothly as the camera
 * turns, and everything drawn is counted whole.
 */
const OUTSIDE_RAMP_M = 200;
/**
 * The casters draw a cell only where its shadow may fall into the view: within this distance of the view's frustum
 * (a 40 m building's shadow with the light at its lowest, 8°, is 285 m long).
 */
const CASTER_REACH_M = 300;
/** Whether the far level casts shadows, per quality (the near level always does). */
export const FAR_CASTS: Record<Quality, boolean> = { low: false, medium: true, high: true };
/**
 * Vertices each mesh holds at most, per quality (indices: INDICES_PER_VERTEX per vertex; each caster as many as its
 * level's mesh). Measured over the towns, from 300 m to 3 km away, turning all round, in portrait and landscape: the
 * slots held (rounded up to their size class; while the ranges ease both ends' cells are held) reach at most about
 * 201 000 / 362 000 / 666 000 near and 331 000 / 438 000 / 607 000 far vertices at low / medium / high
 * (tests/unit/buildingView.test.ts checks that no cell finds its mesh full there). Should a mesh still be full, a cell
 * waits for room and the far level stands in. The meshes are allocated at the first cell upload, not before.
 */
const CAPACITY: Record<Quality, { near: number; far: number }> = {
  low: { near: 240_000, far: 360_000 },
  medium: { near: 420_000, far: 520_000 },
  high: { near: 760_000, far: 680_000 },
};
const INDICES_PER_VERTEX = 1.9;
/**
 * Bytes of decoded cell data held on the page while waiting for its upload, at most, per quality: past it the data
 * farthest away (and first what no pass needs now) is dropped, and fetched again when needed. A chunk received counts
 * from the next frame on, so up to CONCURRENCY chunks more are held for a moment (the largest decodes to about
 * MAX_CHUNK_BYTES).
 */
export const DATA_CAP: Record<Quality, number> = { low: 16_000_000, medium: 28_000_000, high: 40_000_000 };
/** The largest chunk of the map, decoded and packed (measured; tests/unit/buildingView.test.ts checks it). */
export const MAX_CHUNK_BYTES = 12_000_000;

/** How far night has come for lit windows, from the sun's elevation: none at sunset, all of them 6° below the horizon. */
export function windowLight(sunElevationRad: number): number {
  return Math.min(1, Math.max(0, -sunElevationRad / (6 * Math.PI / 180)));
}

/** Bytes per vertex in the near and far meshes (29) and in the casters (20), each plus 4 per index. */
const VERTEX_BYTES = 29;
const CASTER_VERTEX_BYTES = 20;

export interface BuildingCapacity {
  near: { vertices: number; indices: number }; far: { vertices: number; indices: number };
  /** Bytes the meshes hold at most, graphics chip and the CPU copies three keeps. */
  meshBytes: number;
  /** Bytes of decoded data held at most (DATA_CAP, plus the chunks in flight). */
  dataBytes: number;
  /** All of it. */
  bytes: number;
}

/**
 * The memory the buildings may hold for a quality: at low / medium / high about 57 / 121 / 185 MB of meshes (half on
 * the graphics chip, half the CPU copies; allocated at the first cell upload) and 40 / 52 / 64 MB of decoded cell data
 * in JS (released once uploaded): 97 / 173 / 249 MB in all.
 */
export function buildingCapacity(q: Quality): BuildingCapacity {
  const { near, far } = CAPACITY[q];
  const nearIdx = Math.round(near * INDICES_PER_VERTEX);
  const farIdx = Math.round(far * INDICES_PER_VERTEX);
  const farCasts = FAR_CASTS[q] ? 1 : 0;
  // The CPU copies are as large as the graphics chip's.
  const meshBytes = 2 * (near * (VERTEX_BYTES + CASTER_VERTEX_BYTES) + 2 * nearIdx * 4
    + far * (VERTEX_BYTES + farCasts * CASTER_VERTEX_BYTES) + (1 + farCasts) * farIdx * 4);
  const dataBytes = DATA_CAP[q] + CONCURRENCY * MAX_CHUNK_BYTES;
  return { near: { vertices: near, indices: nearIdx }, far: { vertices: far, indices: farIdx }, meshBytes, dataBytes,
    bytes: meshBytes + dataBytes };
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
  /** Slots freed so far. */
  freed = 0;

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

  remove(s: Slot): void {
    this.freed++;
    this.mesh.deleteInstance(s.instanceId);
    this.free.push({ geometryId: s.geometryId, vertices: s.vertices, indices: s.indices });
    this.used -= s.vertices;
  }
}

/** A level's mesh and its caster's (null where the level casts no shadow at this quality). */
interface LevelPools { mesh: SlotPool; caster: SlotPool | null }

/** One level of one cell: its data until uploaded, its slots once uploaded, and how far it has faded in. */
interface LevelState {
  data: PackedLod | null; triangles: number; vertices: number;
  slot: Slot | null; casterSlot: Slot | null;
  /** Bounds of its vertices (the slots' spheres), null without any. */
  sphere: Sphere | null;
  /** Whether its shadow may reach the view this frame (its caster draws it). */
  casts: boolean;
  /** In how many passes' frustums it lies this frame (see inside()). */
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
  /** Triangles submitted this frame: both levels in the view and their casters in the shadow map. */
  triangles: number;
  /** A chunk the view needs is on its way, or a cell it needs waits for its upload. */
  pending: boolean;
  /** The ranges ease, or a drawn cell level is still fading in. */
  changing: boolean;
}

export interface BuildingStats {
  /** The ranges eased to (the fit, once settled), and from, in metres; how far the ease has come, 0..1. */
  near: number; far: number; fromNear: number; fromFar: number; ease: number;
  /** Triangles and draw calls submitted in the last frame (shadow pass included), and the shadow pass's triangles. */
  triangles: number; calls: number; shadowTriangles: number;
  /** Chunks fetched and decoded, fetching, given up, and fetches so far. */
  chunks: number; loading: number; failed: number; fetches: number;
  /** Cell levels drawn, and held in the meshes; drawn ones not yet fully faded in. */
  nearDrawn: number; farDrawn: number; nearHeld: number; farHeld: number; partFaded: number;
  /** Vertices reserved in the near and far meshes, and their capacity. */
  nearVertices: number; nearCap: number; farVertices: number; farCap: number;
  /** Bytes of decoded data held, and the most it was since the last reset; the cap (DATA_CAP). */
  dataBytes: number; worstDataBytes: number; dataCap: number;
  /** Bytes the buildings may hold at most (buildingCapacity: meshes, graphics chip and CPU copies, and data). */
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
  /** Fetches, decodes and packs a chunk; default: chunkLoader(). */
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

function dataBytes(p: PackedLod): number {
  return p.position.byteLength + p.normal.byteLength + p.info.byteLength + p.ref.byteLength + p.eave.byteLength + p.index.byteLength;
}

/** A level's geometry for its mesh, or for its caster: position, the building's height and seed, and its reference point. */
function geometryOf(p: PackedLod, caster: boolean): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(p.position, 3));
  if (caster) {
    const info = new Uint16Array((p.info.length / 4) * 2);
    for (let v = 0; v < info.length / 2; v++) {
      info[v * 2] = p.info[v * 4];
      info[v * 2 + 1] = p.info[v * 4 + 1];
    }
    g.setAttribute('aInfo', new BufferAttribute(info, 2));
  } else {
    g.setAttribute('normal', new BufferAttribute(p.normal, 4, true));
    g.setAttribute('aInfo', new BufferAttribute(p.info, 4));
    g.setAttribute('aEave', new BufferAttribute(p.eave, 1));
  }
  g.setAttribute('aRef', new BufferAttribute(p.ref, 2));
  g.setIndex(new BufferAttribute(p.index, 1));
  // (The mesh culls each slot by a bounding sphere it computes from the geometry's vertices.)
  return g;
}

/**
 * The default chunk loader: fetches a chunk's bytes on the page (data/load.ts) and decodes and packs them in a worker;
 * on the page itself where no worker can be made, or once the worker has failed (its waiting chunks then fail, and are
 * fetched again by the view). makeWorker and getBytes: for tests.
 */
export function chunkLoader(
  makeWorker: () => Worker = () => new Worker(new URL('./buildingWorker.ts', import.meta.url), { type: 'module' }),
  getBytes: (key: string) => Promise<{ bytes: ArrayBuffer; path: string }> = (key) => fetchBuildingBytes(key),
): (key: string, place: ChunkPlace) => Promise<PackedChunk> {
  let worker: Worker | null = null;
  try {
    worker = makeWorker();
  } catch {
    worker = null;
  }
  const waiting = new Map<number, { resolve: (p: PackedChunk) => void; reject: (e: Error) => void }>();
  let next = 1;
  const fail = (why: string) => {
    if (!worker) return;
    console.warn(`The building worker failed (${why}); buildings are decoded on the page.`);
    worker.terminate();
    worker = null;
    for (const w of waiting.values()) w.reject(new Error(`the building worker failed: ${why}`));
    waiting.clear();
  };
  if (worker) {
    worker.onmessage = (e: MessageEvent<DecodeReply>) => {
      const w = waiting.get(e.data.id);
      if (!w) return;
      waiting.delete(e.data.id);
      if ('error' in e.data) w.reject(new Error(e.data.error));
      else w.resolve(e.data.packed);
    };
    worker.onerror = (e: ErrorEvent) => {
      e.preventDefault();
      fail(e.message || 'it could not be loaded');
    };
    worker.onmessageerror = () => fail('a message could not be read');
  }
  return async (key, place) => {
    const { bytes, path } = await getBytes(key);
    const w = worker;
    if (!w) return packBuildingChunk(parseBuildingChunk(key, bytes, path), place);
    const id = next++;
    return new Promise<PackedChunk>((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      const msg: DecodeRequest = { id, key, place, bytes, path };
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
  /** The meshes, once the first cell is uploaded at this quality. */
  private pools: { near: LevelPools; far: LevelPools } | null = null;
  private readonly nearMaterial = createBuildingMaterial('near', this.uniforms);
  private readonly farMaterial = createBuildingMaterial('far', this.uniforms);
  private readonly nearCasterMaterial = createBuildingCasterMaterial('near', this.uniforms);
  private readonly farCasterMaterial = createBuildingCasterMaterial('far', this.uniforms);
  /** A front-side material: the shadow pass draws the casters' back faces (see createBuildingCasterMaterial). */
  private readonly casterFront = new MeshBasicMaterial();
  /** The ranges eased from and to, and how far the ease has come. */
  private from = { near: 0, far: 0 };
  private to = { near: 0, far: 0 };
  private ease = 1;
  private lastEye: Vector3 | null = null;
  private lastProjection = '';
  private loading = 0;
  private fetches = 0;
  private dropped = 0;
  private last: BuildingFrame = { triangles: 0, pending: true, changing: false };
  private lastCalls = 0;
  private lastShadowTriangles = 0;
  private drawn = { near: 0, far: 0, partFaded: 0 };
  private held = 0;
  private worstHeld = 0;
  private updateMs = 0;
  private worstUpdateMs = 0;

  constructor(meta: MapMeta, quality: Quality, still: boolean, opts: BuildingViewOptions = {}) {
    this.corner = { x: -(meta.W * meta.mPerPx) / 2, z: -(meta.H * meta.mPerPx) / 2 };
    this.still = still;
    this.quality = quality;
    this.loadChunk = opts.loadChunk ?? chunkLoader();
    this.multiDraw = opts.multiDraw ?? true;
    this.object.name = 'buildings';
    this.object.matrixAutoUpdate = false;
    (opts.loadIndex ?? (() => loadBuildingIndex()))().then((index) => {
      this.index = index;
      this.indexState = 'ready';
      this.reset();
    }, (e: unknown) => {
      this.indexState = 'failed';
      console.warn(`Buildings are not drawn: ${(e as Error).message}`);
    });
  }

  /** Disposes the meshes (if any) and forgets every chunk: they are fetched again as needed. */
  private reset(): void {
    if (!this.index) return;
    this.disposeMeshes();
    this.chunks = this.index.chunks.map((entry) => ({
      entry, box: chunkBox(entry, this.corner), sphere: sphereOf(chunkBox(entry, this.corner)), dMin: Infinity, dMax: Infinity, cells: null, loading: false, failed: false,
      attempts: 0, place: { tx: entry.tx, tz: entry.tz, x0: this.corner.x + entry.tx * CHUNK_SIZE, z0: this.corner.z + entry.tz * CHUNK_SIZE },
    }));
  }

  private disposeMeshes(): void {
    if (!this.pools) return;
    for (const l of [this.pools.near, this.pools.far]) {
      for (const p of [l.mesh, l.caster]) {
        if (!p) continue;
        p.mesh.dispose();
        this.object.remove(p.mesh);
      }
    }
    this.pools = null;
  }

  /** Creates the meshes, empty, at the quality's capacity. */
  private meshes(): { near: LevelPools; far: LevelPools } {
    if (this.pools) return this.pools;
    const cap = buildingCapacity(this.quality);
    const instances = this.index!.chunks.length * CELLS * CELLS;
    const make = (name: string, v: number, i: number, material: MeshBasicMaterial | ReturnType<typeof createBuildingMaterial>) => {
      const m = new BatchedMesh(instances, v, i, material);
      m.name = name;
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      this.object.add(m);
      return new SlotPool(m);
    };
    // Drawn into the shadow map only (layer 1).
    const caster = (name: string, v: number, i: number, depth: ReturnType<typeof createBuildingCasterMaterial>) => {
      const p = make(name, v, i, this.casterFront);
      p.mesh.layers.set(1);
      p.mesh.castShadow = true;
      p.mesh.customDepthMaterial = depth;
      return p;
    };
    const near = make('buildings-near', cap.near.vertices, cap.near.indices, this.nearMaterial);
    const far = make('buildings-far', cap.far.vertices, cap.far.indices, this.farMaterial);
    near.mesh.receiveShadow = true;
    far.mesh.receiveShadow = true;
    this.pools = {
      near: { mesh: near, caster: caster('buildings-near-caster', cap.near.vertices, cap.near.indices, this.nearCasterMaterial) },
      far: { mesh: far, caster: FAR_CASTS[this.quality] ? caster('buildings-far-caster', cap.far.vertices, cap.far.indices, this.farCasterMaterial) : null },
    };
    return this.pools;
  }

  setQuality(q: Quality): void {
    if (q === this.quality) return;
    this.quality = q;
    // Every slot goes with the old meshes; chunks are fetched again as needed.
    this.reset();
  }

  /**
   * Chooses, loads, uploads and fades the cells for this frame. camera: the view, its matrices up to date;
   * shadowCamera: the sun's, matrices up to date, or null; windows: windowLight(); dt: seconds since the last frame
   * (0 for the first frame after a rest; ignored in still mode).
   */
  update(camera: Camera, shadowCamera: OrthographicCamera | null, windows: number, dt: number): BuildingFrame {
    const t0 = performance.now();
    const frame = this.step(camera, shadowCamera, windows, this.still ? 0 : Math.min(MAX_DT_S, Math.max(0, dt)));
    this.updateMs = performance.now() - t0;
    this.worstUpdateMs = Math.max(this.worstUpdateMs, this.updateMs);
    this.last = frame;
    return frame;
  }

  private step(camera: Camera, shadowCamera: OrthographicCamera | null, windows: number, dt: number): BuildingFrame {
    this.uniforms.uWindows.value = windows;
    if (shadowCamera) shadowCamera.layers.enable(1);
    if (!this.index) {
      this.lastCalls = 0;
      return { triangles: 0, pending: this.indexState === 'loading', changing: false };
    }
    camera.getWorldPosition(_v);
    const eye = { x: _v.x, y: _v.y, z: _v.z };
    this.uniforms.uEye.value.copy(_v);
    const farCasts = FAR_CASTS[this.quality];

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
        farItems.push({ dMin: c.dMin, dMax: c.dMax, triangles: c.entry.farTriangles * (v + (farCasts ? cast : 0)) });
        continue;
      }
      for (const cell of c.cells) {
        Object.assign(cell, boxReach(cell.box, eye));
        // A caster draws a cell in the shadow box whose shadow may reach the view (casts, below).
        for (const [l, casts] of [[cell.near, true], [cell.far, farCasts]] as const) {
          l.casts = casts && l.sphere !== null && inside(view, l.sphere, CASTER_REACH_M) === 1;
          l.weight = l.sphere ? inside(view, l.sphere) + (casts ? inside(shadow, l.sphere) * inside(view, l.sphere, CASTER_REACH_M) : 0) : 0;
        }
        nearItems.push({ dMin: cell.dMin, dMax: cell.dMax, triangles: cell.near.triangles * cell.near.weight });
        farItems.push({ dMin: cell.dMin, dMax: cell.dMax, triangles: cell.far.triangles * cell.far.weight });
      }
    }
    const preset = QUALITY[this.quality];
    const fit = fitBuildingRanges(nearItems, farItems, preset.buildingNear, preset.buildingFar,
      BUILDING_SHARE * preset.budget.triangles);
    // The ranges drawn ease to the fit: in still mode, and after a jump, at once; in live frames over EASE_S, one ease
    // at a time (a new fit waits for the running ease to end).
    const projection = camera.projectionMatrix.elements.join(' ');
    const jumped = this.lastEye === null || this.lastEye.distanceTo(_v) > JUMP_M || projection !== this.lastProjection;
    this.lastEye = (this.lastEye ?? new Vector3()).copy(_v);
    this.lastProjection = projection;
    if (this.still || jumped) {
      this.from = this.to = { near: fit.near, far: fit.far };
      this.ease = 1;
    } else {
      this.ease = Math.min(1, this.ease + dt / EASE_S);
      if (this.ease >= 1) {
        this.from = this.to;
        if (Math.abs(fit.near - this.to.near) > RANGE_EPS_M || Math.abs(fit.far - this.to.far) > RANGE_EPS_M) {
          this.to = { near: fit.near, far: fit.far };
          this.ease = 0;
        }
      }
    }
    // Drawn at all: what either the old ranges or the new draw.
    const N = Math.max(this.from.near, this.to.near);
    const F = Math.max(this.from.far, this.to.far);
    this.uniforms.uRanges.value.set(this.from.near, this.to.near, this.from.far, this.to.far);
    this.uniforms.uEase.value = this.ease;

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
        if (n.slot && cell.dMin > N + 2 * NEAR_AHEAD_M) this.release(n, this.pools!.near);
        else if (!n.slot && n.data && n.weight > 0 && cell.dMin < N + NEAR_AHEAD_M && !this.waits(n, 'near')) uploads.push({ cell, level: 'near' });
        else if (!n.slot && n.data && cell.dMin > N + NEAR_KEEP_M) n.data = null;
        const f = cell.far;
        if (f.slot && cell.dMin > F + 2 * FAR_AHEAD_M) this.release(f, this.pools!.far);
        else if (!f.slot && f.data && f.weight > 0 && cell.dMin < F + FAR_AHEAD_M && !this.waits(f, 'far')) uploads.push({ cell, level: 'far' });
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
    this.trimData(N, F);

    // What each held cell draws, its fade, and what the frame costs.
    let triangles = 0;
    let shadowTriangles = 0;
    let changing = this.ease < 1;
    const calls = { near: 0, far: 0, nearCaster: 0, farCaster: 0 };
    this.drawn = { near: 0, far: 0, partFaded: 0 };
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
        if (n.slot) this.show(this.pools!.near, n, showNear);
        if (f.slot) this.show(this.pools!.far, f, showFar);
        for (const [l, shown, pools, key] of [[n, showNear, this.pools?.near, 'near'], [f, showFar, this.pools?.far, 'far']] as const) {
          if (!shown) continue;
          this.drawn[key]++;
          // Drawn and still fading in: the picture changes, in view or in a shadow cast into it.
          if (l.fade < 1) {
            changing = true;
            this.drawn.partFaded++;
          }
          if (view.intersectsSphere(l.slot!.sphere)) {
            triangles += l.triangles;
            calls[key]++;
          }
          if (pools!.caster && l.casts && shadow?.intersectsSphere(l.casterSlot!.sphere)) {
            triangles += l.triangles;
            shadowTriangles += l.triangles;
            calls[key === 'near' ? 'nearCaster' : 'farCaster']++;
          }
        }
        // Needed and not yet drawn: the picture is not complete.
        // (A level waiting for room does not hold the picture up: it may wait until the view moves on.)
        if ((n.weight > 0 && n.triangles > 0 && wantNear && !n.slot && !this.waits(n, 'near'))
          || (f.weight > 0 && f.triangles > 0 && drawsFar(cell, N, F) && !f.slot && !this.waits(f, 'far'))) pending = true;
      }
    }
    const count = (k: number) => (this.multiDraw ? Math.min(k, 1) : k);
    this.lastCalls = count(calls.near) + count(calls.far) + count(calls.nearCaster) + count(calls.farCaster);
    this.lastShadowTriangles = shadowTriangles;
    return { triangles, pending, changing };
  }

  /**
   * Tells a level's mesh, and its caster's, whether its slot is drawn (the caster: where its shadow may reach the
   * view) and the slot's colour (_colour: both fades), when either changed (each change uploads instance data again).
   */
  private show(pools: LevelPools, level: LevelState, shown: boolean): void {
    const slot = level.slot!;
    if (pools.mesh.mesh.getVisibleAt(slot.instanceId) !== shown) pools.mesh.mesh.setVisibleAt(slot.instanceId, shown);
    const cast = shown && level.casts;
    if (pools.caster && level.casterSlot && pools.caster.mesh.getVisibleAt(level.casterSlot.instanceId) !== cast) {
      pools.caster.mesh.setVisibleAt(level.casterSlot.instanceId, cast);
    }
    level.shown = shown;
    const colour = `${_colour.x} ${_colour.y}`;
    if (level.colour !== colour) {
      level.colour = colour;
      pools.mesh.mesh.setColorAt(slot.instanceId, _colour);
      if (pools.caster && level.casterSlot) pools.caster.mesh.setColorAt(level.casterSlot.instanceId, _colour);
    }
  }

  private fetch(c: ChunkState): void {
    c.loading = true;
    this.loading++;
    this.fetches++;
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

  /** Takes a decoded chunk in: new cells, or the data of cells that had dropped it. */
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

  /** Puts a cell's level into its mesh, and into its caster; waits if the meshes are full. */
  private upload(cell: CellState, which: 'near' | 'far', N: number, F: number): void {
    const level = cell[which];
    const data = level.data!;
    const sphere = sphereOf(data.box);
    const pools = this.meshes()[which];
    const g = geometryOf(data, false);
    let slot = pools.mesh.add(g, sphere);
    if (!slot && this.makeRoom(which, cell.dMin)) slot = pools.mesh.add(g, sphere);
    if (!slot) {
      // The mesh is full of cells that are drawn: this one waits (the far level stands in) until a slot is freed.
      this.dropped++;
      level.waitFor = pools.mesh.freed;
      return;
    }
    if (pools.caster) {
      const casterSlot = pools.caster.add(geometryOf(data, true), sphere);
      // The caster holds the same cells as its level's mesh, so it has room whenever that mesh had.
      if (!casterSlot) {
        pools.mesh.remove(slot);
        this.dropped++;
        level.waitFor = pools.mesh.freed;
        return;
      }
      level.casterSlot = casterSlot;
    }
    level.slot = slot;
    level.data = null;
    // Arriving where it is not drawn yet (ahead of its range), it is in at once; where it is, it fades in.
    const seen = which === 'near' ? nearOpacity(cell.dMin, N) > 0 : drawsFar(cell, N, F);
    level.fade = this.still || !seen ? 1 : 0;
  }

  /** Whether a level waits for room in its mesh: no slot has been freed since it found the mesh full. */
  private waits(level: LevelState, which: 'near' | 'far'): boolean {
    return this.pools !== null && level.waitFor === this.pools[which].mesh.freed;
  }

  /**
   * Keeps the decoded data held within DATA_CAP: past it, drops first the data no pass needs now (out of every
   * frustum, or out of upload reach), then any, farthest first. Dropped data is fetched again when needed.
   */
  private trimData(N: number, F: number): void {
    const held: { level: LevelState; d: number; wanted: boolean; bytes: number }[] = [];
    let total = 0;
    for (const c of this.chunks) {
      for (const cell of c.cells ?? []) {
        for (const [l, reach] of [[cell.near, N + NEAR_AHEAD_M], [cell.far, F + FAR_AHEAD_M]] as const) {
          if (!l.data) continue;
          const bytes = dataBytes(l.data);
          total += bytes;
          held.push({ level: l, d: cell.dMin, wanted: l.weight > 0 && cell.dMin < reach, bytes });
        }
      }
    }
    const cap = DATA_CAP[this.quality];
    if (total > cap) {
      held.sort((a, b) => (a.wanted === b.wanted ? b.d - a.d : a.wanted ? 1 : -1));
      for (const h of held) {
        if (total <= cap) break;
        h.level.data = null;
        total -= h.bytes;
      }
    }
    this.held = total;
    this.worstHeld = Math.max(this.worstHeld, total);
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
          this.release(level, this.pools![which]);
          freed = true;
        }
      }
    }
    return freed;
  }

  /** Frees a level's slots; it is fetched again if needed later. */
  private release(level: LevelState, pools: LevelPools): void {
    if (level.slot) pools.mesh.remove(level.slot);
    if (level.casterSlot) pools.caster!.remove(level.casterSlot);
    level.slot = null;
    level.casterSlot = null;
    level.fade = 0;
    level.colour = '';
    level.shown = false;
  }

  /** Lets a chunk go: its slots are freed and its data dropped; it is fetched again when it comes back into reach. */
  private forget(c: ChunkState): void {
    for (const cell of c.cells ?? []) {
      if (cell.near.slot) this.release(cell.near, this.pools!.near);
      if (cell.far.slot) this.release(cell.far, this.pools!.far);
    }
    c.cells = null;
  }

  /** Whether, as of the last update, nothing is on its way and nothing fades or eases. */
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
    const p = this.pools;
    return {
      near: this.to.near, far: this.to.far, fromNear: this.from.near, fromFar: this.from.far, ease: this.ease,
      triangles: this.last.triangles, calls: this.lastCalls, shadowTriangles: this.lastShadowTriangles,
      chunks, loading: this.loading, failed, fetches: this.fetches,
      nearDrawn: this.drawn.near, farDrawn: this.drawn.far, nearHeld, farHeld, partFaded: this.drawn.partFaded,
      nearVertices: p?.near.mesh.used ?? 0, nearCap: cap.near.vertices, farVertices: p?.far.mesh.used ?? 0, farCap: cap.far.vertices,
      dataBytes: this.held, worstDataBytes: this.worstHeld, dataCap: DATA_CAP[this.quality], capBytes: cap.bytes,
      dropped: this.dropped, compactions: (p?.near.mesh.compactions ?? 0) + (p?.far.mesh.compactions ?? 0),
      updateMs: this.updateMs, worstUpdateMs: this.worstUpdateMs, pending: this.last.pending, changing: this.last.changing,
    };
  }

  /** Starts a new worst-update and worst-data measurement. */
  resetWorst(): void {
    this.worstUpdateMs = 0;
    this.worstHeld = this.held;
  }

  dispose(): void {
    this.disposeMeshes();
    for (const m of [this.nearMaterial, this.farMaterial, this.nearCasterMaterial, this.farCasterMaterial, this.casterFront]) m.dispose();
  }
}
