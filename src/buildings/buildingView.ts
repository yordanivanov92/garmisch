/**
 * The buildings as drawn: every LoD2 building of the map, at two levels (lod.ts), in two BatchedMeshes, the near level
 * and the far level. Each casts its own shadow through a depth material (the far level at medium and high quality only,
 * FAR_CASTS, and only as far as the share left by the fitted ranges allows). So at most four draw calls, two of them in
 * the shadow pass; also where the graphics chip lacks WEBGL_multi_draw (mergedBatch.ts).
 *
 * Chunks are fetched as they come within reach of the ranges, decoded and split into 320 m cells in a worker
 * (chunkGeometry.ts, buildingWorker.ts), which packs only the cell levels asked for: those coming within their upload
 * reach, as they come (the worker keeps the raw bytes of the chunks asked for last, RAW_CACHE, so a chunk is downloaded
 * once on the way). The cell levels are uploaded into slots of the meshes as they come into range and near a pass's
 * frustum, a few per frame. The ranges are fitted to what the passes draw: each cell level
 * counts for each frustum it lies in (see inside()), so the near level reaches further where the view looks over few
 * buildings. Slots of cells that leave range are released and reused (best fit by size); when a mesh is full, the
 * slots of cells out of every frustum make room (and, if no slot fits, the free slots are compacted away). Each mesh
 * has a fixed capacity per quality, allocated when the index comes in (and sent to the graphics chip, empty, before
 * the first approach: App's warm-up), and filled cell by cell over the frames; the packed data waiting for its upload is
 * held within DATA_CAP, and the raw bytes within RAW_CACHE: the memory held is bounded (buildingCapacity).
 *
 * Each building is drawn at one level, by the distance from the eye to its reference point: near within its near
 * threshold, a place in the last 15 % of the near range seeded by the building (SEED_NEAR), far beyond it up to its far
 * threshold (SEED_FAR); a building crossing its threshold, as the camera moves or the ranges move, goes to its new level
 * over FADE_S through the screen-door (buildingMaterial.ts), and is then wholly that level; HYSTERESIS keeps one at its
 * threshold from going to and fro. The view keeps each building's state and writes it into a texture the materials read.
 * The drawn ranges follow the fit linearly over EASE_S, and a new fit retargets the ease from where it stands. While they
 * move the buildings may draw more than their share of the budget; once settled they draw what the fit allows. The far
 * level casts shadows by whole cells, as many as the frame's own count leaves of the share, nearest first (castCells);
 * a cell's shadow comes and goes over FADE_S, each building in its own turn. The view steps by the app's frame time,
 * which is 0 for the first frame after a rest: what starts then starts from where it stood.
 *
 * Render on demand: update() reports `pending` while a chunk the view needs is on its way or a cell it needs waits for
 * its upload, and `changing` while the ranges move or anything drawn fades (a cell arriving, a building changing level,
 * a far cell's shadow); the loop draws on while either holds.
 * In still mode nothing fades or eases: a cell is drawn at once, and pictures wait until every cell they need is in.
 *
 * Where a lift's cables end (BuildingViewOptions.liftEnds), its station's building and those within LIFT_END_M of the
 * end are drawn as far as the cables are (and LIFT_END_M more), beyond the ranges if need be, so a cable drawn never
 * ends in the air: their chunks are fetched and their cells' far levels uploaded that far, and the fit counts those
 * cells from the start, so the rest of the buildings make room for them within the share.
 */
import {
  BatchedMesh, BufferAttribute, BufferGeometry, Frustum, Group, Matrix4, Mesh, Sphere, Vector3, Vector4,
  type Camera, type OrthographicCamera, type PerspectiveCamera,
} from 'three';
import { CHUNK_SIZE, type BuildingIndex, type MapMeta } from '../data/formats';
import { fetchBuildingBytes, loadBuildingIndex, parseBuildingChunk } from '../data/load';
import { QUALITY, type Quality } from '../quality';
import { MergedBatchedMesh, type Merge } from '../mergedBatch';
import { PAGE, pagedTriangles } from '../mergedDraws';
import { RowUpdates, type RowBatchedMesh } from '../rowUpdates';
import {
  createBuildingCasterMaterial, createBuildingMaterial, createBuildingStateTexture, createBuildingUniforms, SEED_FAR, SEED_NEAR,
  type BuildingUniforms,
} from './buildingMaterial';
import type { DecodeReply, DecodeRequest } from './buildingWorker';
import {
  buildingSeed, CELL_SIZE, CELLS, packBuildingChunk, packedLodBytes, type ChunkPlace, type LodSize, type PackedChunk, type PackedLod, type PackWant,
} from './chunkGeometry';
import {
  BUILDING_SHARE, boxReach, boxReachInto, choosesChunk, chunkBox, FADE_FROM, fitBuildingRanges,
  type Box, type LodItem, type MapCorner,
} from './lod';

/** Cells' near levels are uploaded this far ahead of the near range, and released twice as far out. */
const NEAR_AHEAD_M = 150;
/** Cells' far levels are uploaded this far ahead of the far range, and released twice as far out. */
const FAR_AHEAD_M = 300;
/** Chunks are fetched this far ahead of the far range (their cells' sizes, for the fit), and forgotten twice as far out. */
const LOAD_AHEAD_M = 800;
/**
 * Buildings whose reference point lies this near a lift's end, besides its station's own (BuildingIndex.matches), are
 * drawn as far as its cables too (the summit complexes a cable ends in or beside), m.
 */
export const LIFT_END_M = 60;
/**
 * A cell level's data is fetched once it comes within the distance its slot is kept to (the range plus twice the margin
 * ahead: so what is released is not fetched again at once), with the other levels of its chunk a fetch is made for; it
 * is held until uploaded, and let go only once it lies this much further out (or, over DATA_CAP, to make room for a
 * level within reach).
 */
const PREFETCH_M = 320;
/** Chunk fetches in flight at once, and attempts before a chunk is given up (with a console warning). */
const CONCURRENCY = 2;
const ATTEMPTS = 3;
/** In live frames, vertices uploaded per frame at most (at least one cell level per frame). */
const UPLOAD_VERTICES_PER_FRAME = 120_000;
/** A cell that arrives where it is seen fades in over this many seconds (live frames only). */
export const ARRIVAL_S = 0.35;
/** The drawn ranges move to a new fit over this many seconds (live frames only). */
export const EASE_S = 0.75;
/** A building that crosses its threshold goes to its new level over this many seconds (live frames only). */
export const FADE_S = 0.4;
/**
 * A building's thresholds lie in the last 15 % of its range (from FADE_FROM of it), at least this share of the range
 * inside it; a building goes to the far level once this share of the range beyond its threshold, and back once as far
 * within it: a camera hovering about a threshold does not flip the building to and fro.
 */
export const HYSTERESIS = 0.015;
/** A far cell starts to cast only where the frame, with it, stays within this share of what is left (its shadow stays while within all). */
const CAST_JOIN = 0.97;
/** A fit within this many metres of the ranges drawn is the same. */
const RANGE_EPS_M = 0.01;
/**
 * An eye that moved more than this share of the camera's distance to the ground since the last frame jumped (a
 * teleport, a reset), and so did a view whose aspect or field of view changed (a resize): the whole picture changes in
 * that frame, there is nothing to ease from, and the ranges are the fit at once. Nothing else snaps: the near and far
 * planes, which the app moves with every step of the camera, do not count. (A fast fling at 1500 m and 10 frames a
 * second moves the eye about 250 m a frame, a third of this.)
 */
export const JUMP_PER_DISTANCE = 0.5;
/** A frame steps at most this many seconds (the lifts' cables fade by the same step: liftView.ts). */
export const MAX_DT_S = 0.1;
/**
 * In the fit, a cell level counts once for each pass whose frustum it is in (in the view, and by its caster), and less
 * as it lies further outside, to nothing at this distance outside: what the fit counts changes smoothly as the camera
 * turns, and everything drawn is counted whole.
 */
const OUTSIDE_RAMP_M = 200;
/**
 * The meshes draw a cell only where it or its shadow may fall into the view: within this distance of the view's
 * frustum (a 40 m building's shadow with the light at its lowest, 8°, is 285 m long).
 */
const CASTER_REACH_M = 300;
/** Whether the far level casts shadows, per quality (the near level always does). */
export const FAR_CASTS: Record<Quality, boolean> = { low: false, medium: true, high: true };
/**
 * Vertices each mesh holds at most, per quality (indices: INDICES_PER_VERTEX per vertex; each mesh casts its own
 * shadow, from the same buffers). Measured over the towns, from 300 m to 3 km away, turning all round, in portrait and
 * landscape: the slots held (rounded up to their size class; while the ranges ease both ends' cells are held) reach
 * about 199 000 / 420 000 / 760 000 near and 330 000 / 510 000 / 643 000 far vertices at low / medium / high; where a
 * mesh fills, the slots kept ahead of the range make room (tests/unit/buildingView.test.ts checks that no cell finds its
 * mesh full there). Should a mesh still be full, a cell waits for room and the far level stands in. The meshes are
 * allocated when the index comes in (see meshes).
 */
const CAPACITY: Record<Quality, { near: number; far: number }> = {
  low: { near: 215_000, far: 345_000 },
  medium: { near: 420_000, far: 520_000 },
  high: { near: 760_000, far: 680_000 },
};
const INDICES_PER_VERTEX = 1.9;
/**
 * Bytes of packed cell data held on the page while waiting for its upload, and asked for in fetches on their way, at
 * most, per quality. A fetch asks for the levels within reach first and then those a little ahead, as many as fit
 * what is left (the worker packs no more), and at least the first: so up to CONCURRENCY levels of at most
 * MAX_LEVEL_BYTES each may come on top. Data is held only until uploaded (a few frames for what is within reach); over
 * the cap, what is held ahead of its reach goes first.
 */
export const DATA_CAP: Record<Quality, number> = { low: 3_000_000, medium: 4_000_000, high: 6_000_000 };
/**
 * Bytes of raw chunk data kept for chunks asked for (their cells' levels are asked for one after another, as they come
 * within reach; the largest chunk is 4.5 MB, Garmisch's four 11.6 MB), per quality; past it, the chunk needed last
 * goes first (see neededIn). Crossing Garmisch, a chunk is downloaded at most twice (tests/unit/buildingView.test.ts).
 */
export const RAW_CACHE: Record<Quality, number> = { low: 12_000_000, medium: 12_000_000, high: 16_000_000 };
/** The largest cell level of the map, packed, is 0.66 MB (measured; tests/unit/buildingView.test.ts checks it). */
export const MAX_LEVEL_BYTES = 750_000;

/** How far night has come for lit windows, from the sun's elevation: none at sunset, all of them 6° below the horizon. */
export function windowLight(sunElevationRad: number): number {
  return Math.min(1, Math.max(0, -sunElevationRad / (6 * Math.PI / 180)));
}

/** Bytes per vertex in the near and far meshes, plus 4 per index. */
const VERTEX_BYTES = 29;
/** Merged, more room for indices in each mesh: its slots keep whole pages of them (half a page more each, of about 400). */
const MERGED_INDICES = 200 * PAGE;

export interface BuildingCapacity {
  near: { vertices: number; indices: number }; far: { vertices: number; indices: number };
  /** Bytes the meshes hold at most, graphics chip and the CPU copies three keeps. */
  meshBytes: number;
  /** Bytes of packed cell data held on the page at most (DATA_CAP, plus the levels in flight). */
  dataBytes: number;
  /** Bytes of raw chunk data kept at most (RAW_CACHE, in the worker). */
  rawBytes: number;
  /** All of it. */
  bytes: number;
}

/**
 * The memory the buildings may hold for a quality: at low / medium / high about 41 / 69 / 105 MB of meshes (half on
 * the graphics chip, half the CPU copies three keeps to update slots; allocated when the index comes in; the shadow
 * pass draws the same buffers), 4.5 / 5.5 / 7.5 MB of packed cell data on the page (released once uploaded) and 12 /
 * 12 / 16 MB of raw chunk bytes in the worker: 58 / 86 / 129 MB in all. (While the worker decodes a chunk it also
 * holds the chunk decoded, up to 11 MB for the largest, for a moment.)
 * merged: the meshes merge their draws (no WEBGL_multi_draw: mergedBatch.ts). Then each vertex says whose it is, the slots
 * keep whole pages of indices, and the indices drawn are a list besides the slots' own, which stay on the page: about
 * 8 / 13 / 19 MB more.
 */
export function buildingCapacity(q: Quality, merged = false): BuildingCapacity {
  const { near, far } = CAPACITY[q];
  const nearIdx = Math.round(near * INDICES_PER_VERTEX) + (merged ? MERGED_INDICES : 0);
  const farIdx = Math.round(far * INDICES_PER_VERTEX) + (merged ? MERGED_INDICES : 0);
  // The CPU copies are as large as the graphics chip's. The shadow pass draws the same buffers.
  const meshBytes = 2 * (near + far) * (VERTEX_BYTES + (merged ? 2 : 0)) + (merged ? 3 : 2) * (nearIdx + farIdx) * 4;
  const dataBytes = DATA_CAP[q] + CONCURRENCY * MAX_LEVEL_BYTES;
  const rawBytes = RAW_CACHE[q];
  return { near: { vertices: near, indices: nearIdx }, far: { vertices: far, indices: farIdx }, meshBytes, dataBytes,
    rawBytes, bytes: meshBytes + dataBytes + rawBytes };
}

/** Rounds a slot size up to a size class (steps of 2^¼), so freed slots fit later cells. */
function sizeClass(n: number): number {
  return Math.max(64, Math.ceil(2 ** (Math.ceil(4 * Math.log2(Math.max(n, 1))) / 4)));
}

interface Slot { geometryId: number; instanceId: number; vertices: number; indices: number; sphere: Sphere }

/**
 * A cell level a fetch is made for: its distance, whether it is within its upload reach now (else it is fetched ahead),
 * and its packed bytes (0 where not known yet: the chunk is not decoded).
 */
interface Want { cell: number; level: 'near' | 'far'; d: number; now: boolean; bytes: number }

/**
 * A BatchedMesh that casts its own shadow, but leaves some of the slots it draws in the view out of the shadow pass
 * (noShadow: the far cells beyond the far casters' reach). three culls each pass's slots to that pass's camera; this
 * hides the listed ones for the shadow pass only, and shows them again right after it. (Without multi-draw the mesh
 * leaves them out itself: MergedBatchedMesh.)
 */
class CastingMesh extends MergedBatchedMesh {
  private readonly hidden: number[] = [];

  override onBeforeShadow(...args: Parameters<BatchedMesh['onBeforeShadow']>): void {
    this.hidden.length = 0;
    if (this.merge) {
      super.onBeforeShadow(...args);
      return;
    }
    for (const id of this.noShadow) {
      if (!this.getVisibleAt(id)) continue;
      this.hidden.push(id);
      this.setVisibleAt(id, false);
    }
    super.onBeforeShadow(...args);
  }

  override onAfterShadow(): void {
    for (const id of this.hidden) this.setVisibleAt(id, true);
    this.hidden.length = 0;
  }

  /** The compaction under way (SlotPool): where the next slot moves to, vertices and indices; null when none. */
  compaction: { vertex: number; index: number } | null = null;

  /**
   * Closes the gaps of a compaction under way, as BatchedMesh.optimize does, a part at a time: moves slots down to the
   * compaction's point, lowest first, at most `vertices` vertices of them (and at least one slot). A slot that has not
   * moved yet keeps its place and is drawn from there; one that has is drawn from its new place: its data and its
   * start change together, and the ranges it moved over go up with the next draw. Once no slot is left above the
   * point, the space above it is free again and the compaction ends. Returns the vertices moved.
   */
  compact(vertices: number): number {
    return this.withStore(() => this.moveDown(vertices));
  }

  private moveDown(vertices: number): number {
    const c = this.compaction;
    if (!c) return 0;
    const self = this as unknown as BatchedInternals;
    const infos = self._geometryInfo;
    const above: number[] = [];
    for (let i = 0; i < infos.length; i++) if (infos[i].active && infos[i].vertexStart >= c.vertex) above.push(i);
    above.sort((a, b) => infos[a].vertexStart - infos[b].vertexStart);
    const geometry = this.geometry;
    let moved = 0;
    for (const id of above) {
      const g = infos[id];
      const moves = g.vertexStart !== c.vertex || (geometry.index !== null && g.indexStart !== c.index);
      if (moves && moved > 0 && moved + g.reservedVertexCount > vertices) {
        self._visibilityChanged = true;
        return moved;
      }
      // The indices first: they point at the vertices where they are now.
      if (geometry.index !== null && g.indexStart !== c.index) {
        const index = geometry.index;
        const array = index.array;
        const delta = c.vertex - g.vertexStart;
        for (let j = g.indexStart; j < g.indexStart + g.reservedIndexCount; j++) array[j] += delta;
        array.copyWithin(c.index, g.indexStart, g.indexStart + g.reservedIndexCount);
        index.addUpdateRange(c.index, g.reservedIndexCount);
        index.needsUpdate = true;
        g.indexStart = c.index;
      }
      if (g.vertexStart !== c.vertex) {
        for (const name in geometry.attributes) {
          const a = geometry.attributes[name] as BufferAttribute;
          const n = a.itemSize;
          a.array.copyWithin(c.vertex * n, g.vertexStart * n, (g.vertexStart + g.reservedVertexCount) * n);
          a.addUpdateRange(c.vertex * n, g.reservedVertexCount * n);
          a.needsUpdate = true;
        }
        g.vertexStart = c.vertex;
      }
      if (moves) {
        moved += g.reservedVertexCount;
        this.rewritten(id);
      }
      g.start = geometry.index !== null ? g.indexStart : g.vertexStart;
      c.vertex += g.reservedVertexCount;
      if (geometry.index !== null) c.index += g.reservedIndexCount;
    }
    self._nextVertexStart = c.vertex;
    self._nextIndexStart = c.index;
    self._visibilityChanged = true;
    this.compaction = null;
    return moved;
  }
}

/** three's own bookkeeping of a batched mesh's slots (not in its types): what the compaction moves. */
interface BatchedInternals {
  _geometryInfo: { vertexStart: number; reservedVertexCount: number; indexStart: number; reservedIndexCount: number;
    start: number; active: boolean }[];
  _nextVertexStart: number; _nextIndexStart: number; _visibilityChanged: boolean;
}

/** Slots in a BatchedMesh: one geometry and one instance per drawn cell level. */
class SlotPool {
  private readonly free: { geometryId: number; vertices: number; indices: number }[] = [];
  /** Vertices reserved by slots in use. */
  used = 0;
  /** Compactions so far (stats). */
  compactions = 0;
  /** Slots freed so far. */
  freed = 0;
  /** Instances drawn (visible): while none is, the mesh is not drawn at all. */
  shown = 0;

  constructor(readonly mesh: CastingMesh) {}

  /** Shows or hides a slot's instance. */
  setShown(s: Slot, shown: boolean): void {
    if (this.mesh.getVisibleAt(s.instanceId) === shown) return;
    this.mesh.setVisibleAt(s.instanceId, shown);
    this.shown += shown ? 1 : -1;
  }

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
    // (Without multi-draw, whole pages of indices: the drawn list then has room for every slot, mergedDraws.ts.)
    const ri = this.mesh.merge ? Math.ceil(sizeClass(i) / PAGE) * PAGE : sizeClass(i);
    const room = () => this.mesh.unusedVertexCount >= rv && this.mesh.unusedIndexCount >= ri;
    if (!room() && this.free.length > 0 && !this.mesh.compaction) {
      // Full but for the free slots' gaps: they are closed over the next frames (compact), within the frames' upload
      // limit, not all in one (a compaction moves most of the mesh: up to 14 MB sent in one frame).
      for (const s of this.free.splice(0)) this.mesh.deleteGeometry(s.geometryId);
      this.mesh.compaction = { vertex: 0, index: 0 };
      this.compactions++;
    }
    if (!room()) return null;
    return this.use(this.mesh.addGeometry(g, rv, ri), rv, ri, sphere);
  }

  /** Whether a compaction is under way: room comes when it ends (freed counts it). */
  get compacting(): boolean {
    return this.mesh.compaction !== null;
  }

  /** Moves a compaction under way on by at most `vertices` vertices (CastingMesh.compact); returns the vertices moved. */
  compact(vertices: number): number {
    if (!this.mesh.compaction) return 0;
    const moved = this.mesh.compact(vertices);
    // Done: the levels that waited for room try again.
    if (!this.mesh.compaction) this.freed++;
    return moved;
  }

  private use(geometryId: number, vertices: number, indices: number, sphere: Sphere): Slot {
    this.used += vertices;
    // (A new instance is visible.)
    this.shown++;
    return { geometryId, instanceId: this.mesh.addInstance(geometryId), vertices, indices, sphere };
  }

  remove(s: Slot): void {
    this.freed++;
    if (this.mesh.getVisibleAt(s.instanceId)) this.shown--;
    this.mesh.deleteInstance(s.instanceId);
    this.free.push({ geometryId: s.geometryId, vertices: s.vertices, indices: s.indices });
    this.used -= s.vertices;
  }
}


/** One level of one cell: its data until uploaded, its slots once uploaded, and how far it has faded in. */
interface LevelState {
  data: PackedLod | null; triangles: number; vertices: number;
  slot: Slot | null;
  /** Bounds of its vertices (the slots' spheres), null without any. */
  sphere: Sphere | null;
  /**
   * Whether it, or its shadow, may reach the view this frame (within CASTER_REACH_M of the view's frustum): only then
   * is its slot drawn, in the view (where three culls it to the frustum) and into the shadow map (culled to the box).
   */
  reaches: boolean;
  /** In how many passes' frustums it lies this frame (see inside()). */
  weight: number;
  /** Arrival fade, 0..1. */
  fade: number;
  /** Not uploaded for want of room while its mesh had freed this many slots; -1 if not waiting. */
  waitFor: number;
  /** Its slot was released to make room in a full mesh: it is fetched again only once within its upload reach. */
  roomed: boolean;
  /** What the meshes were last told: drawn or not, and the instance colour (NaN: none yet), to skip unchanged updates. */
  shown: boolean; colour: Vector4;
  /** The far level: whether its cell casts (see castCells), and its shadow's fade, 0..1. */
  casts: boolean; cast: number;
}

/** What a cell's buildings ask for, this frame (CellState.flags). */
const SOME_NEAR = 1;        // some building drawn at the near level, if only in part
const SOME_FAR = 2;         // some building drawn at the far level, if only in part (where the near level is in)
const SOME_SHOWN = 4;       // some building drawn at all
const NEEDS_NEAR = 8;       // some building headed for the near level
const NEEDS_FAR = 16;       // some building headed for the far level

interface CellState {
  cell: number; box: Box; dMin: number; dMax: number; near: LevelState; far: LevelState;
  /** What its buildings ask for this frame (SOME_NEAR...), and how many of them are on their way between levels. */
  flags: number; fading: number;
  /** The farthest any of its buildings is drawn for a lift's end (0: none); its far level is fetched that far. */
  keep: number;
  /** Its chunk's first building's id (ChunkState.base). */
  base: number;
  /** This frame, held: whether each level is shown; and the frame it was last a far shadow candidate in (castCells). */
  showNear: boolean; showFar: boolean; candidate: number;
}

interface ChunkState {
  entry: BuildingIndex['chunks'][number];
  /** The lifts' ends that may keep a building of it drawn (LIFT_END_M), and the farthest they keep one (0: none). */
  ends: LiftEnd[]; keep: number;
  /** Bytes the fetch on its way may bring (counted against DATA_CAP until it is in). */
  asked: number;
  place: ChunkPlace;
  box: Box; sphere: Sphere; dMin: number; dMax: number;
  /** Cells once decoded; null before. */
  cells: CellState[] | null;
  /** Its first building's id on the map (buildings counted in index order). */
  base: number;
  /** Before it is decoded: its cells' squares as boxes (between the chunk's heights) and their spheres; made once. */
  guess?: { box: Box; sphere: Sphere }[];
  /** Once decoded: each building's reference point and lowest vertex (x, y, z), and its cell (into cellAt). */
  refs: Float32Array | null; cellOf: Uint8Array | null; cellAt: (CellState | null)[];
  /** The frame its buildings were last stepped in (a chunk not stepped in the last frame starts where its buildings should be). */
  stepped: number;
  /**
   * As its buildings were last stepped one by one: the eye and the ranges drawn, how far either could move before any
   * of its buildings would change where it is headed (the least distance from a building to the threshold it would
   * cross: see stepBuildings), and whether every one of them stood where it was headed (no fade running).
   */
  steppedAt: { x: number; y: number; z: number; N: number; F: number; margin: number; settled: boolean };
  loading: boolean; failed: boolean; attempts: number;
}

export interface BuildingFrame {
  /** Triangles submitted this frame: both levels in the view and their casters in the shadow map. */
  triangles: number;
  /** A chunk the view needs is on its way, or a cell it needs waits for its upload. */
  pending: boolean;
  /** The ranges move, or something drawn fades (a cell level arriving, a building changing level, a far shadow). */
  changing: boolean;
}

export interface BuildingStats {
  /**
   * The ranges moving to (the fit, once settled), from, and drawn now, in metres; how far the move has come, 0..1 (a
   * new fit starts a new move from where the ranges stand).
   */
  near: number; far: number; fromNear: number; fromFar: number; nowNear: number; nowFar: number; ease: number;
  /** Far cells inside the shadow box (in the view's reach), those that cast, and those whose shadow still fades. */
  castCandidates: number; castCells: number; castFading: number;
  /** Buildings in drawn cells on their way between levels (or in or out). */
  fading: number;
  /** Triangles and draw calls submitted in the last frame (shadow pass included), and the shadow pass's triangles. */
  triangles: number; calls: number; shadowTriangles: number;
  /** Of the shadow pass's triangles, the far level's. */
  farShadowTriangles: number;
  /** Chunks fetched and decoded, fetching, given up, and fetches so far. */
  chunks: number; loading: number; failed: number; fetches: number;
  /**
   * Cell levels' data taken in so far, how many of those had been taken before (fetched again: released as the ranges
   * shrank, or to make room, and needed again), and the most times one level was taken.
   */
  levelsTaken: number; retaken: number; mostTaken: number;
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
  /** Decoded chunks in the last frame, and those of them whose buildings were stepped one by one. */
  chunksDecoded: number; chunksStepped: number;
  pending: boolean; changing: boolean;
}

export interface BuildingViewOptions {
  /** Loads the index; default from data/. */
  loadIndex?: () => Promise<BuildingIndex>;
  /**
   * Fetches, decodes and packs a chunk: every cell's sizes, and the data of the cell levels asked for (want; a loader
   * may bring more, or all: what is not wanted is let go on arrival); default: chunkLoader().
   */
  loadChunk?: (key: string, place: ChunkPlace, want?: PackWant | null) => Promise<PackedChunk>;
  /** Whether WEBGL_multi_draw is there; without it the meshes merge their draws (mergedBatch.ts). Default true. */
  multiDraw?: boolean;
  /** Where the lifts' cables end, and how far they are drawn: the buildings there are drawn as far; default none. */
  liftEnds?: readonly LiftEnd[];
  /** For tests: every decoded chunk's buildings are stepped one by one every frame (see stepBuildings); default false. */
  stepAll?: boolean;
}

/** A lift's cable end: its station's id (BuildingIndex.matches), where it is, and how far its cables are drawn, m. */
export interface LiftEnd { station: string; x: number; z: number; reach: number }

const _view = new Frustum();
const _shadow = new Frustum();
const _m = new Matrix4();
const _v = new Vector3();
const _colour = new Vector4();
const _eye = { x: 0, y: 0, z: 0 };
const LEVELS = ['near', 'far'] as const;
const NO_WANTS: Want[] = [];
/** Nearest first (a sign, not the difference: the sort would box a fractional result at every comparison). */
const byDMin = (a: CellState, b: CellState): number => (a.dMin < b.dMin ? -1 : a.dMin > b.dMin ? 1 : 0);
/** Within reach first, then nearest first. */
const byWant = (a: Want, b: Want): number => Number(b.now) - Number(a.now) || (a.d < b.d ? -1 : a.d > b.d ? 1 : 0);
const _reach = { dMin: 0.5, dMax: 0.5 };

/** Sets the k-th item of a list kept from frame to frame (made the first time). */
function lodItem(list: LodItem[], k: number, dMin: number, dMax: number, triangles: number): void {
  const it = list[k];
  if (it === undefined) {
    list[k] = { dMin, dMax, triangles };
    return;
  }
  it.dMin = dMin;
  it.dMax = dMax;
  it.triangles = triangles;
}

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

/** A level's geometry, empty: the layout the meshes' buffers are made in (RowBatchedMesh). */
const emptyLevel = (): BufferGeometry => geometryOf({ position: new Float32Array(0), normal: new Int8Array(0), info: new Uint16Array(0),
  ref: new Int16Array(0), eave: new Uint8Array(0), index: new Uint32Array(0),
  box: { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 } });

/** A level's geometry for its mesh: position, normal, the building's height, seed and wall data, its reference point. */
function geometryOf(p: PackedLod): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(p.position, 3));
  g.setAttribute('normal', new BufferAttribute(p.normal, 4, true));
  g.setAttribute('aInfo', new BufferAttribute(p.info, 4));
  g.setAttribute('aEave', new BufferAttribute(p.eave, 1));
  g.setAttribute('aRef', new BufferAttribute(p.ref, 2));
  g.setIndex(new BufferAttribute(p.index, 1));
  // (The mesh culls each slot by a bounding sphere it computes from the geometry's vertices.)
  return g;
}

/**
 * The default chunk loader: fetches a chunk's bytes on the page (data/load.ts), and decodes them and packs the levels
 * asked for in a worker; on the page itself where no worker can be made, or once the worker has failed (its waiting
 * chunks then fail, and are fetched again by the view). The raw bytes of the chunks asked for last are kept (in the
 * worker, or on the page), within cacheBytes(): a chunk whose levels are asked for one after another, as they come
 * within reach, is downloaded once; past it, those that rank highest (farthest from the eye, by default those asked
 * for least recently) are let go first. makeWorker and getBytes: for tests.
 */
export function chunkLoader(
  makeWorker: () => Worker = () => new Worker(new URL('./buildingWorker.ts', import.meta.url), { type: 'module' }),
  getBytes: (key: string) => Promise<{ bytes: ArrayBuffer; path: string }> = (key) => fetchBuildingBytes(key),
  cacheBytes: () => number = () => RAW_CACHE.medium,
  rank: (key: string) => number = () => 0,
): (key: string, place: ChunkPlace, want?: PackWant | null) => Promise<PackedChunk> {
  let worker: Worker | null = null;
  try {
    worker = makeWorker();
  } catch {
    worker = null;
  }
  const waiting = new Map<number, { resolve: (p: PackedChunk) => void; reject: (e: Error) => void }>();
  let next = 1;
  // The chunks whose bytes are kept (in the worker, or in `page`), least recently asked for first, and their sizes.
  const kept = new Map<string, { bytes: number; path: string }>();
  const page = new Map<string, ArrayBuffer>();
  const fail = (why: string) => {
    if (!worker) return;
    console.warn(`The building worker failed (${why}); buildings are decoded on the page.`);
    worker.terminate();
    worker = null;
    kept.clear();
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
  return async (key, place, want = null) => {
    let fresh: ArrayBuffer | null = null;
    let path = kept.get(key)?.path ?? '';
    if (!kept.has(key)) {
      const got = await getBytes(key);
      fresh = got.bytes;
      path = got.path;
    }
    // Most recently asked for last; let go of the least recent beyond the cache (never this one).
    const size = fresh ? fresh.byteLength : kept.get(key)!.bytes;
    kept.delete(key);
    kept.set(key, { bytes: size, path });
    let total = 0;
    for (const k of kept.values()) total += k.bytes;
    const drop: string[] = [];
    // (A stable sort: equal ranks go least recently asked for first.)
    for (const k of [...kept.keys()].filter((k) => k !== key).sort((a, b) => rank(b) - rank(a))) {
      if (total <= cacheBytes()) break;
      drop.push(k);
      total -= kept.get(k)!.bytes;
      kept.delete(k);
    }
    const w = worker;
    if (!w) {
      for (const k of drop) page.delete(k);
      if (fresh) page.set(key, fresh);
      const bytes = page.get(key);
      if (!bytes) {
        // Kept by a worker that has failed since: fetched again.
        kept.delete(key);
        const got = await getBytes(key);
        page.set(key, got.bytes);
        kept.set(key, { bytes: got.bytes.byteLength, path: got.path });
        return packBuildingChunk(parseBuildingChunk(key, got.bytes, got.path), place, want);
      }
      return packBuildingChunk(parseBuildingChunk(key, bytes, path), place, want);
    }
    const id = next++;
    return new Promise<PackedChunk>((resolve, reject) => {
      waiting.set(id, { resolve, reject: (e) => {
        kept.delete(key);   // the worker may not keep it: fetched again next time
        reject(e);
      } });
      const msg: DecodeRequest = { id, key, place, bytes: fresh, path, want, drop };
      w.postMessage(msg, fresh ? [fresh] : []);
    });
  };
}

export class BuildingView {
  readonly object = new Group();
  private readonly uniforms: BuildingUniforms = createBuildingUniforms();
  /** The rows of the state texture that changed (rowUpdates.ts). */
  private readonly stateRows = new RowUpdates();
  private readonly corner: MapCorner;
  private readonly minElev: number;
  private still: boolean;
  private quality: Quality;
  private readonly loadChunk: (key: string, place: ChunkPlace, want?: PackWant | null) => Promise<PackedChunk>;
  private readonly merge: Merge;
  private readonly liftEnds: readonly LiftEnd[];
  private readonly stepAll: boolean;
  /** Chunks decoded, and stepped building by building, in the last frame. */
  private stepCount = { decoded: 0, stepped: 0 };
  private index: BuildingIndex | null = null;
  private indexState: 'loading' | 'ready' | 'failed' = 'loading';
  private chunks: ChunkState[] = [];
  private byKey = new Map<string, ChunkState>();
  /** The meshes, once the index is in, at this quality. */
  private pools: { near: SlotPool; far: SlotPool } | null = null;
  private readonly nearMaterial: ReturnType<typeof createBuildingMaterial>;
  private readonly farMaterial: ReturnType<typeof createBuildingMaterial>;
  private readonly nearCasterMaterial: ReturnType<typeof createBuildingCasterMaterial>;
  private readonly farCasterMaterial: ReturnType<typeof createBuildingCasterMaterial>;
  /** The ranges moving from and to, how far the move has come, and the ranges drawn now. */
  private from = { near: 0, far: 0 };
  private to = { near: 0, far: 0 };
  private ease = 1;
  private now = { near: 0, far: 0 };
  /**
   * Each building's state, by id: the share drawn at the near level and how far it is drawn at all (0..1, eased over
   * FADE_S), whether it is headed for each (1 or 0), and its thresholds' places in their bands (from its seed). The
   * texture holds the first two for the materials.
   */
  private nearAt = new Float32Array(0);
  private farAt = new Float32Array(0);
  private nearTo = new Uint8Array(0);
  private farTo = new Uint8Array(0);
  private seedNear = new Float32Array(0);
  private seedFar = new Float32Array(0);
  /** How far each building is drawn for a lift's end, by id (0: not kept, the ranges alone decide), m. */
  private keepAt = new Float32Array(0);
  private frame = 0;
  private fading = 0;
  private cast = { candidates: 0, cells: 0, fading: 0 };
  private lastEye: Vector3 | null = null;
  private lastLens = { aspect: NaN, fov: NaN };
  private eyeJumped = true;
  private loading = 0;
  private fetches = 0;
  /** How often each cell level's data was taken in (chunk/cell/level), and how many times one came again. */
  private taken = new Map<string, number>();
  private retaken = 0;
  /** The ranges as of the last frame (fetches arrive between frames). */
  private lastRanges = { N: 0, F: 0 };
  private dropped = 0;
  private last: BuildingFrame = { triangles: 0, pending: true, changing: false };
  private lastCalls = 0;
  private lastShadowTriangles = 0;
  private lastFarShadowTriangles = 0;
  private drawn = { near: 0, far: 0, partFaded: 0 };
  /** The step's lists, kept from frame to frame (see step). */
  private readonly nearItems: LodItem[] = [];
  private readonly farItems: LodItem[] = [];
  private readonly heldCells: CellState[] = [];
  private readonly candidates: CellState[] = [];
  private readonly noShadow: number[] = [];
  private held = 0;
  private worstHeld = 0;
  private updateMs = 0;
  private worstUpdateMs = 0;

  /** Leaves still mode (App.goLive, for tests): from the next update on, cells upload a few a frame and fade in over time. */
  goLive(): void {
    this.still = false;
  }

  constructor(meta: MapMeta, quality: Quality, still: boolean, opts: BuildingViewOptions = {}) {
    this.minElev = meta.minElev;
    this.corner = { x: -(meta.W * meta.mPerPx) / 2, z: -(meta.H * meta.mPerPx) / 2 };
    this.still = still;
    this.quality = quality;
    this.loadChunk = opts.loadChunk ?? chunkLoader(undefined, undefined, () => RAW_CACHE[this.quality], (key) => this.neededIn(key));
    this.merge = (opts.multiDraw ?? true) ? null : 'paged';
    const merged = this.merge !== null;
    this.nearMaterial = createBuildingMaterial('near', this.uniforms, merged);
    this.farMaterial = createBuildingMaterial('far', this.uniforms, merged);
    this.nearCasterMaterial = createBuildingCasterMaterial('near', this.uniforms, merged);
    this.farCasterMaterial = createBuildingCasterMaterial('far', this.uniforms, merged);
    this.liftEnds = opts.liftEnds ?? [];
    this.stepAll = opts.stepAll ?? false;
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

  /**
   * How far a chunk's bytes are from being needed, as of the last frame (for the loader's cache, which lets go of the
   * highest first): how far its nearest cell level that is in or near a pass's frustum, has triangles, and has neither
   * slot nor data lies beyond its upload reach (0 within it); Infinity if it has none (all its levels in view are in,
   * or it lies behind). A chunk not decoded yet: how far it lies beyond the far level's reach.
   */
  neededIn(key: string): number {
    const c = this.byKey.get(key);
    if (!c) return Infinity;
    const { N, F } = this.lastRanges;
    if (!c.cells) return Math.max(0, c.dMin - Math.max(F, c.keep) - FAR_AHEAD_M);
    let d = Infinity;
    for (const cell of c.cells) {
      // (No list per cell: the loader's cache ranks every chunk it keeps by this, at every fetch.)
      const n = cell.near;
      if (n.triangles > 0 && n.weight > 0 && !n.slot && !n.data) d = Math.min(d, Math.max(0, cell.dMin - (N + NEAR_AHEAD_M)));
      const f = cell.far;
      if (f.triangles > 0 && f.weight > 0 && !f.slot && !f.data) d = Math.min(d, Math.max(0, cell.dMin - (Math.max(F, cell.keep) + FAR_AHEAD_M)));
    }
    return d;
  }

  /** Disposes the meshes (if any) and forgets every chunk: they are fetched again as needed. */
  private reset(): void {
    if (!this.index) return;
    this.disposeMeshes();
    this.chunks = this.index.chunks.map((entry) => ({
      entry, asked: 0, box: chunkBox(entry, this.corner), sphere: sphereOf(chunkBox(entry, this.corner)), dMin: Infinity, dMax: Infinity, cells: null, loading: false, failed: false,
      attempts: 0, place: { tx: entry.tx, tz: entry.tz, x0: this.corner.x + entry.tx * CHUNK_SIZE, z0: this.corner.z + entry.tz * CHUNK_SIZE },
      base: 0, refs: null, cellOf: null, cellAt: [], stepped: -1, ends: [], keep: 0,
      steppedAt: { x: 0, y: 0, z: 0, N: 0, F: 0, margin: 0, settled: false },
    }));
    this.byKey = new Map(this.chunks.map((c) => [c.entry.key, c]));
    let count = 0;
    for (const c of this.chunks) {
      c.base = count;
      count += c.entry.buildings;
    }
    this.nearAt = new Float32Array(count);
    this.farAt = new Float32Array(count);
    this.nearTo = new Uint8Array(count);
    this.farTo = new Uint8Array(count);
    this.seedNear = new Float32Array(count);
    this.seedFar = new Float32Array(count);
    this.keepAt = new Float32Array(count);
    // The lifts' ends each chunk may keep a building of: its station's own building, and those round the end.
    for (const e of this.liftEnds) {
      const own = this.index.matches[e.station]?.chunk;
      for (const c of this.chunks) {
        if (c.entry.key !== own && boxReach(c.box, e).dMin > LIFT_END_M) continue;
        c.ends.push(e);
        c.keep = Math.max(c.keep, e.reach + LIFT_END_M);
      }
    }
    for (let id = 0; id < count; id++) {
      const seed = buildingSeed(id);
      this.seedNear[id] = (seed * SEED_NEAR) % 1;
      this.seedFar[id] = (seed * SEED_FAR) % 1;
    }
    this.uniforms.uState.value.dispose();
    this.uniforms.uState.value = createBuildingStateTexture(count);
    // The meshes, at the quality's capacity, now: not in the frame that first uploads a cell.
    this.meshes();
  }

  private disposeMeshes(): void {
    if (!this.pools) return;
    for (const p of [this.pools.near, this.pools.far]) {
      p.mesh.dispose();
      this.object.remove(p.mesh);
    }
    this.pools = null;
  }

  /** Creates the meshes, empty, at the quality's capacity. */
  /**
   * Creates the meshes, empty, at the quality's capacity. Each casts its own shadow (no second copy of the geometry):
   * the shadow pass draws its slots inside the shadow box, through the caster depth material (position, height, seed
   * and reference point only: the building's draw rule, no normals, no windows). The far level casts at medium and
   * high only.
   */
  private meshes(): { near: SlotPool; far: SlotPool } {
    if (this.pools) return this.pools;
    const cap = buildingCapacity(this.quality, this.merge !== null);
    const instances = this.index!.chunks.length * CELLS * CELLS;
    const make = (name: string, v: number, i: number, material: ReturnType<typeof createBuildingMaterial>,
      depth: ReturnType<typeof createBuildingCasterMaterial>, casts: boolean) => {
      const m = new CastingMesh(instances, v, i, material, emptyLevel(), this.merge);
      // The buildings' state goes up by the rows that changed, before either mesh's draw.
      m.alsoFlush.push({ rows: this.stateRows, texture: () => this.uniforms.uState.value });
      m.name = name;
      m.frustumCulled = false;
      m.matrixAutoUpdate = false;
      m.receiveShadow = true;
      m.castShadow = casts;
      m.customDepthMaterial = depth;
      // Not drawn until it has something to draw (see step).
      m.visible = false;
      this.object.add(m);
      return new SlotPool(m);
    };
    this.pools = {
      near: make('buildings-near', cap.near.vertices, cap.near.indices, this.nearMaterial, this.nearCasterMaterial, true),
      far: make('buildings-far', cap.far.vertices, cap.far.indices, this.farMaterial, this.farCasterMaterial, FAR_CASTS[this.quality]),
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
   * (0 for the first frame after a rest; ignored in still mode); distance: the camera's distance to the ground (the
   * map camera's), which scales what counts as a jump (JUMP_PER_DISTANCE; by default the eye's height over the map's
   * lowest point).
   */
  update(camera: PerspectiveCamera, shadowCamera: OrthographicCamera | null, windows: number, dt: number, distance?: number): BuildingFrame {
    const t0 = performance.now();
    const frame = this.step(camera, shadowCamera, windows, this.still ? 0 : Math.min(MAX_DT_S, Math.max(0, dt)), distance);
    this.updateMs = performance.now() - t0;
    this.worstUpdateMs = Math.max(this.worstUpdateMs, this.updateMs);
    this.last = frame;
    return frame;
  }

  private step(camera: PerspectiveCamera, shadowCamera: OrthographicCamera | null, windows: number, dt: number, distance?: number): BuildingFrame {
    this.uniforms.uWindows.value = windows;
    camera.getWorldPosition(this.uniforms.uBuildingEye.value);
    if (!this.index) {
      this.lastCalls = 0;
      return { triangles: 0, pending: this.indexState === 'loading', changing: false };
    }
    camera.getWorldPosition(_v);
    const eye = _eye;
    eye.x = _v.x;
    eye.y = _v.y;
    eye.z = _v.z;
    const farCasts = FAR_CASTS[this.quality];

    // The meshes cull each cell level by its sphere against each pass's frustum: the fit weighs them so, and so is
    // the frame's cost counted below.
    const view = frustumOf(camera, _view);
    const shadow = shadowCamera ? frustumOf(shadowCamera, _shadow) : null;

    // Distances and the fitted ranges. (The items are kept from frame to frame: nothing is allocated per cell.)
    const nearItems = this.nearItems;
    const farItems = this.farItems;
    let items = 0;
    for (const c of this.chunks) {
      // (Through one scratch object, then stored here: a store shared by chunks and cells would box the numbers.)
      boxReachInto(c.box, eye, _reach);
      c.dMin = _reach.dMin;
      c.dMax = _reach.dMax;
      if (!c.cells) {
        if (c.failed) continue;
        const v = inside(view, c.sphere);
        const cast = inside(shadow, c.sphere) * inside(view, c.sphere, CASTER_REACH_M);
        lodItem(nearItems, items, c.dMin, c.dMax, c.entry.nearTriangles * (v + cast));
        lodItem(farItems, items, c.dMin, c.dMax, c.entry.farTriangles * v);
        items++;
        continue;
      }
      for (const cell of c.cells) {
        boxReachInto(cell.box, eye, _reach);
        cell.dMin = _reach.dMin;
        cell.dMax = _reach.dMax;
        // A slot is drawn where it or its shadow may reach the view (reaches); the shadow pass draws it inside the shadow
        // box. The fit counts the near level in both passes, the far level in the view only: far shadows never shorten
        // the ranges (they take what the share leaves, see FAR_CASTS).
        cell.near.reaches = cell.near.sphere !== null && inside(view, cell.near.sphere, CASTER_REACH_M) === 1;
        cell.far.reaches = cell.far.sphere !== null && inside(view, cell.far.sphere, CASTER_REACH_M) === 1;
        const n = cell.near.sphere;
        cell.near.weight = n ? inside(view, n) + inside(shadow, n) * inside(view, n, CASTER_REACH_M) : 0;
        cell.far.weight = cell.far.sphere ? inside(view, cell.far.sphere) : 0;
        lodItem(nearItems, items, cell.dMin, cell.dMax, cell.near.triangles * cell.near.weight);
        // A cell drawn for a lift's end whatever the ranges is counted from the start.
        lodItem(farItems, items, cell.dMin < cell.keep ? 0 : cell.dMin, cell.dMax, cell.far.triangles * cell.far.weight);
        items++;
      }
    }
    nearItems.length = items;
    farItems.length = items;
    const preset = QUALITY[this.quality];
    const share = BUILDING_SHARE * preset.budget.triangles;
    const fit = fitBuildingRanges(nearItems, farItems, preset.buildingNear, preset.buildingFar, share);
    // The ranges drawn follow the fit: in still mode, and after a jump, at once; in live frames linearly over EASE_S,
    // and a new fit retargets the move from where the ranges stand (no move waits for another to end).
    const lensChanged = camera.aspect !== this.lastLens.aspect || camera.fov !== this.lastLens.fov;
    const jumpM = JUMP_PER_DISTANCE * Math.max(1, distance ?? eye.y - this.minElev);
    this.eyeJumped = this.lastEye === null || this.lastEye.distanceTo(_v) > jumpM;
    const jumped = this.eyeJumped || lensChanged;
    this.lastEye = (this.lastEye ?? new Vector3()).copy(_v);
    this.lastLens.aspect = camera.aspect;
    this.lastLens.fov = camera.fov;
    const fresh = this.still || jumped;
    if (fresh) {
      this.from = { near: fit.near, far: fit.far };
      this.to = { near: fit.near, far: fit.far };
      this.ease = 1;
    } else {
      this.ease = Math.min(1, this.ease + dt / EASE_S);
    }
    const lerp = (a: number, b: number) => a + (b - a) * this.ease;
    this.now.near = lerp(this.from.near, this.to.near);
    this.now.far = lerp(this.from.far, this.to.far);
    if (!fresh && (Math.abs(fit.near - this.to.near) > RANGE_EPS_M || Math.abs(fit.far - this.to.far) > RANGE_EPS_M)) {
      this.from = { ...this.now };
      this.to = { near: fit.near, far: fit.far };
      this.ease = 0;
    }
    // Held and fetched for: what the ranges drawn now or those they move to draw.
    const N = Math.max(this.now.near, this.to.near);
    const F = Math.max(this.now.far, this.to.far);

    // Each building's level, at the ranges drawn now.
    this.stepBuildings(eye, fresh, dt);

    // Fetches: the chunks within reach of the ranges (for their cells' sizes), and the cell levels coming within reach
    // of their uploads, nearest first. (A chunk is within reach, or needed, where chooseBuildingLods would pick it at
    // those ranges: its distances are those of its box, taken above.)
    this.lastRanges.N = N;
    this.lastRanges.F = F;
    let pending = false;
    const asks: { c: ChunkState; want: Want[] }[] = [];
    // Chunks fetched only for a lift's end and lying out of the view: fetched once nothing else holds the picture up,
    // and never holding it up themselves (the lifts hold a cable back until its end's building is in: liftEndReady).
    const later: { c: ChunkState; want: Want[] }[] = [];
    for (const c of this.chunks) {
      if (c.failed) continue;
      const inReach = choosesChunk(c, N + NEAR_AHEAD_M, F + LOAD_AHEAD_M);
      // A chunk with a building kept for a lift's end within reach of where it is kept to.
      const kept = c.keep > 0 && c.dMin < c.keep + LOAD_AHEAD_M;
      if (!c.cells && !inReach && !kept) continue;
      if (c.cells && !inReach && c.dMin > Math.max(F, c.keep) + 2 * LOAD_AHEAD_M) {
        this.forget(c);
        continue;
      }
      const want = this.wanted(c, N, F, eye, view, shadow);
      let now = false;
      for (const w of want) now ||= w.now;
      const aside = !c.cells && !inReach && inside(view, c.sphere) <= 0;
      // Until a chunk within reach is in, the fit counts it whole: the ranges are not final; nor is the picture while
      // a level within reach has no data.
      if ((!c.cells && !aside) || (now && (choosesChunk(c, N, F) || c.dMin < c.keep))) pending = true;
      if (!c.loading && (!c.cells || want.length > 0)) (aside ? later : asks).push({ c, want });
    }
    if (!pending) asks.push(...later);
    asks.sort((a, b) => Number(b.want.some((w) => w.now)) - Number(a.want.some((w) => w.now)) || (a.c.dMin < b.c.dMin ? -1 : a.c.dMin > b.c.dMin ? 1 : 0));
    if (asks.length > 0 && this.loading < CONCURRENCY) {
      const room = { left: DATA_CAP[this.quality] - this.heldTotal() };
      for (const c of this.chunks) room.left -= c.asked;
      for (const a of asks) {
        if (this.loading >= CONCURRENCY) break;
        this.ask(a.c, a.want, room, N, F);
      }
    }

    // Uploads, nearest first; releases.
    const uploads: { cell: CellState; level: 'near' | 'far' }[] = [];
    for (const c of this.chunks) {
      if (!c.cells) continue;
      for (const cell of c.cells) {
        const n = cell.near;
        if (n.slot && cell.dMin > N + 2 * NEAR_AHEAD_M && !(cell.flags & SOME_NEAR)) this.release(n, this.pools!.near);
        else if (!n.slot && n.data && n.weight > 0 && cell.dMin < N + NEAR_AHEAD_M && !this.waits(n, 'near')) uploads.push({ cell, level: 'near' });
        else if (!n.slot && n.data && cell.dMin > N + 2 * NEAR_AHEAD_M + PREFETCH_M) n.data = null;
        const f = cell.far;
        const Fc = Math.max(F, cell.keep);
        if (f.slot && cell.dMin > Fc + 2 * FAR_AHEAD_M && !(cell.flags & SOME_SHOWN)) this.release(f, this.pools!.far);
        else if (!f.slot && f.data && f.weight > 0 && cell.dMin < Fc + FAR_AHEAD_M && !this.waits(f, 'far')) uploads.push({ cell, level: 'far' });
        else if (!f.slot && f.data && cell.dMin > Fc + 2 * FAR_AHEAD_M + PREFETCH_M) f.data = null;
      }
    }
    uploads.sort((a, b) => byDMin(a.cell, b.cell));
    let budget = this.still ? Infinity : UPLOAD_VERTICES_PER_FRAME;
    // A compaction under way moves its slots first, within half the frame's upload limit (the cells keep the rest).
    if (this.pools) {
      for (const p of [this.pools.near, this.pools.far]) budget -= p.compact(Math.min(budget, UPLOAD_VERTICES_PER_FRAME / 2));
    }
    for (const u of uploads) {
      if (budget <= 0) break;
      const level = u.cell[u.level];
      budget -= level.vertices;
      this.upload(u.cell, u.level);
    }
    this.trimData(N, F);

    // What each held cell draws, its fades, and what the frame costs.
    let triangles = 0;
    let shadowTriangles = 0;
    let farShadowTriangles = 0;
    // Merged, a level's last page of triangles is filled up with ones of no size: drawn, and counted, but no part of the
    // share (the ranges are the same as with multi-draw).
    let filled = 0;
    let changing = this.ease < 1;
    const calls = { near: 0, far: 0, nearCaster: 0, farCaster: 0 };
    this.drawn = { near: 0, far: 0, partFaded: 0 };
    this.fading = 0;
    const step = this.still ? 1 : dt / ARRIVAL_S;
    // (Both lists are kept from frame to frame: nothing is allocated per cell.)
    const held = this.heldCells;
    held.length = 0;
    const candidates = this.candidates;
    candidates.length = 0;
    for (const c of this.chunks) {
      if (!c.cells) continue;
      for (const cell of c.cells) {
        const n = cell.near;
        const f = cell.far;
        if (!n.slot && !f.slot) continue;
        if (n.slot) n.fade = Math.min(1, n.fade + step);
        if (f.slot) f.fade = Math.min(1, f.fade + step);
        const showNear = n.slot !== null && (cell.flags & SOME_NEAR) !== 0;
        // The far level draws its buildings' far parts, and stands in for the near level until that has fully arrived.
        const showFar = f.slot !== null
          && ((cell.flags & SOME_FAR) !== 0 || ((cell.flags & SOME_SHOWN) !== 0 && !(showNear && n.fade >= 1)));
        cell.showNear = showNear;
        cell.showFar = showFar;
        held.push(cell);
        if ((showNear || showFar) && cell.fading > 0) {
          changing = true;
          this.fading += cell.fading;
        }
        for (let which = 0; which < 2; which++) {
          const isNear = which === 0;
          if (!(isNear ? showNear : showFar)) continue;
          const l = isNear ? n : f;
          if (isNear) this.drawn.near++;
          else this.drawn.far++;
          // Drawn and still fading in: the picture changes, in view or in a shadow cast into it.
          if (l.fade < 1) {
            changing = true;
            this.drawn.partFaded++;
          }
          if (!l.reaches) continue;
          if (view.intersectsSphere(l.slot!.sphere)) {
            triangles += l.triangles;
            filled += this.fillOf(l);
            if (isNear) calls.near++;
            else calls.far++;
          }
          if (!shadow?.intersectsSphere(l.slot!.sphere)) continue;
          if (isNear) {
            triangles += l.triangles;
            filled += this.fillOf(l);
            shadowTriangles += l.triangles;
            calls.nearCaster++;
          } else if (farCasts) candidates.push(cell);
        }
        // Needed and not yet drawn: the picture is not complete.
        // (A level waiting for room does not hold the picture up: it may wait until the view moves on.)
        if ((n.weight > 0 && n.triangles > 0 && (cell.flags & NEEDS_NEAR) && !n.slot && !this.waits(n, 'near'))
          || (f.weight > 0 && f.triangles > 0 && (cell.flags & NEEDS_FAR) && !f.slot && !this.waits(f, 'far'))) pending = true;
      }
    }

    // Far shadows: the cells inside the shadow box cast, nearest first, as many as the frame's count leaves of the share
    // (all of them, wherever they fit).
    const left = share - triangles;
    this.castCells(candidates, left, fresh);
    const castStep = this.still || fresh ? 1 : dt / FADE_S;
    const noShadow = this.noShadow;
    noShadow.length = 0;
    this.cast.candidates = candidates.length;
    this.cast.cells = 0;
    this.cast.fading = 0;
    for (const h of held) {
      const f = h.far;
      if (!f.slot) continue;
      f.cast = f.casts ? Math.min(1, f.cast + castStep) : Math.max(0, f.cast - castStep);
      if (!h.showFar) continue;
      if (f.cast > 0 && f.cast < 1) {
        changing = true;
        this.cast.fading++;
      }
      if (f.cast > 0 && f.casts) this.cast.cells++;
      if (f.cast > 0 && f.reaches && farCasts && shadow?.intersectsSphere(f.slot.sphere)) {
        triangles += f.triangles;
        filled += this.fillOf(f);
        shadowTriangles += f.triangles;
        farShadowTriangles += f.triangles;
        calls.farCaster++;
      } else noShadow.push(f.slot.instanceId);
    }
    for (const cell of held) {
      _colour.set(cell.showNear ? cell.near.fade : 0, cell.far.slot ? cell.far.fade : 0, cell.base, cell.far.cast);
      if (cell.near.slot) this.show(this.pools!.near, cell.near, cell.showNear);
      if (cell.far.slot) this.show(this.pools!.far, cell.far, cell.showFar);
    }
    if (this.pools) {
      this.pools.far.mesh.noShadow = noShadow;
      // A mesh with nothing to draw is not drawn (nor its programs made, nor its buffers sent, before it has any).
      this.pools.near.mesh.visible = this.pools.near.shown > 0;
      this.pools.far.mesh.visible = this.pools.far.shown > 0;
    }
    const count = (k: number) => Math.min(k, 1);
    this.lastCalls = count(calls.near) + count(calls.far) + count(calls.nearCaster) + count(calls.farCaster);
    this.lastShadowTriangles = shadowTriangles;
    this.lastFarShadowTriangles = farShadowTriangles;
    return { triangles: triangles + filled, pending, changing };
  }

  /** Triangles of no size a cell level is drawn with besides its own, each time (merged: mergedDraws.ts). */
  private fillOf(l: LevelState): number {
    return this.merge ? pagedTriangles(l.triangles) - l.triangles : 0;
  }

  /**
   * Steps every decoded chunk's buildings: each one's thresholds at the ranges drawn now (its places in the bands, with
   * HYSTERESIS about them unless the picture starts afresh), where it is headed, and its fades by dt over FADE_S (at
   * once where the picture starts afresh, or its chunk was not stepped in the last frame: nothing of it was drawn);
   * and each cell's flags. Writes the state texture where it changed.
   *
   * A chunk whose buildings all stood where they were headed when last stepped one by one, and where neither the eye nor
   * the ranges have moved since by as much as the nearest any of them stood to the threshold it would cross, is not
   * stepped building by building: none of them can be headed elsewhere (a building's distance moves no more than the
   * eye, and its thresholds no more than the ranges), so nothing of it would change. Most chunks, those well inside or
   * beyond the ranges, are so in most frames.
   */
  private stepBuildings(eye: { x: number; y: number; z: number }, fresh: boolean, dt: number): void {
    const { near: N, far: F } = this.now;
    const hN = HYSTERESIS * N;
    const hF = HYSTERESIS * F;
    const nearFrom = FADE_FROM * N + hN;
    const nearBand = Math.max(0, N - hN - nearFrom);
    const farFrom = FADE_FROM * F + hF;
    const farBand = Math.max(0, F - hF - farFrom);
    const step = dt / FADE_S;
    const tex = this.uniforms.uState.value;
    const bytes = tex.image.data as Uint8Array;
    this.frame++;
    this.stepCount.decoded = 0;
    this.stepCount.stepped = 0;
    for (const c of this.chunks) {
      if (!c.cells || !c.refs || !c.cellOf) continue;
      this.stepCount.decoded++;
      const at = c.steppedAt;
      if (!fresh && !this.stepAll && c.stepped === this.frame - 1 && at.settled) {
        const ex = eye.x - at.x, ey = eye.y - at.y, ez = eye.z - at.z;
        if (Math.sqrt(ex * ex + ey * ey + ez * ez) + Math.abs(N - at.N) + Math.abs(F - at.F) < at.margin) {
          c.stepped = this.frame;
          continue;
        }
      }
      this.stepCount.stepped++;
      for (const cell of c.cells) {
        cell.flags = 0;
        cell.fading = 0;
      }
      const snap = fresh || c.stepped !== this.frame - 1;
      // Decoded just now, in a live frame: its buildings kept for a lift's end may already be due (their chunk is
      // fetched late when out of view), so they fade in from nothing rather than start drawn.
      const late = !fresh && c.stepped === -1;
      c.stepped = this.frame;
      const refs = c.refs;
      // How near any building stands to the threshold it would cross next (with the hysteresis where it applies next
      // frame), and whether every one stands where it is headed.
      let margin = Infinity;
      let settled = true;
      for (let i = 0; i < c.cellOf.length; i++) {
        const id = c.base + i;
        const dx = refs[3 * i] - eye.x;
        const dy = refs[3 * i + 1] - eye.y;
        const dz = refs[3 * i + 2] - eye.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const tn = nearFrom + nearBand * this.seedNear[id];
        const tf = farFrom + farBand * this.seedFar[id];
        const toNear = snap ? d < tn : this.nearTo[id] ? d < tn + hN : d < tn - hN;
        // Within the ranges, or as far as a lift's cables ending at it are drawn.
        const keep = this.keepAt[id];
        const hK = HYSTERESIS * keep;
        const toFar = toNear || (snap ? d < tf : this.farTo[id] ? d < tf + hF : d < tf - hF)
          || (keep > 0 && (snap ? d < keep : this.farTo[id] ? d < keep + hK : d < keep - hK));
        this.nearTo[id] = toNear ? 1 : 0;
        this.farTo[id] = toFar ? 1 : 0;
        let a = this.nearAt[id];
        let b = this.farAt[id];
        if (late && this.keepAt[id] > 0) {
          a = toNear ? Math.min(1, step) : 0;
          b = toFar ? Math.min(1, step) : 0;
        } else if (snap) {
          a = toNear ? 1 : 0;
          b = toFar ? 1 : 0;
        } else {
          a = toNear ? Math.min(1, a + step) : Math.max(0, a - step);
          b = toFar ? Math.min(1, b + step) : Math.max(0, b - step);
        }
        this.nearAt[id] = a;
        this.farAt[id] = b;
        if (a !== (toNear ? 1 : 0) || b !== (toFar ? 1 : 0)) settled = false;
        margin = Math.min(margin, Math.abs(d - (toNear ? tn + hN : tn - hN)), Math.abs(d - (toFar ? tf + hF : tf - hF)));
        if (keep > 0) margin = Math.min(margin, Math.abs(d - (toFar ? keep + hK : keep - hK)));
        const r = Math.round(a * 255);
        const g = Math.round(b * 255);
        const o = 4 * id;
        if (bytes[o] !== r || bytes[o + 1] !== g) {
          bytes[o] = r;
          bytes[o + 1] = g;
          this.stateRows.mark(tex, id);
        }
        const cell = c.cellAt[c.cellOf[i]];
        if (!cell) continue;
        let flags = (toNear ? NEEDS_NEAR : 0) | (toFar && !toNear ? NEEDS_FAR : 0);
        if (a > 0) flags |= SOME_NEAR;
        if (b > 0) flags |= SOME_SHOWN;
        if (b > 0 && a < 1) flags |= SOME_FAR;
        cell.flags |= flags;
        if (a !== (toNear ? 1 : 0) || b !== (toFar ? 1 : 0)) cell.fading++;
      }
      at.x = eye.x;
      at.y = eye.y;
      at.z = eye.z;
      at.N = N;
      at.F = F;
      at.margin = margin;
      at.settled = settled;
    }
  }

  /**
   * Which far cells cast (LevelState.casts): of the candidates (drawn, reaching the view, inside the shadow box), the
   * nearest, as many as fit what the frame leaves of the share (left): all of them wherever they fit. A cell casting
   * already stays while the frame fits; one that does not starts only within CAST_JOIN of it (unless the picture
   * starts afresh), so a frame near the limit does not switch a cell's shadow on and off.
   */
  private castCells(candidates: CellState[], left: number, fresh: boolean): void {
    for (const cell of candidates) cell.candidate = this.frame;
    for (const c of this.chunks) {
      if (!c.cells) continue;
      for (const cell of c.cells) cell.far.casts &&= cell.candidate === this.frame;
    }
    candidates.sort(byDMin);
    let used = 0;
    let full = false;
    for (const cell of candidates) {
      used += cell.far.triangles;
      full ||= used > (cell.far.casts || fresh ? left : CAST_JOIN * left);
      cell.far.casts = !full;
    }
  }

  /**
   * Tells a level's mesh whether its slot is drawn (where it or its shadow may reach the view) and the slot's colour
   * (_colour: both fades), when either changed (each change uploads instance data again).
   */
  private show(pool: SlotPool, level: LevelState, shown: boolean): void {
    const slot = level.slot!;
    pool.setShown(slot, shown && level.reaches);
    level.shown = shown;
    if (!level.colour.equals(_colour)) {
      level.colour.copy(_colour);
      pool.mesh.setColorAt(slot.instanceId, _colour);
    }
  }

  /**
   * The cell levels of a chunk to fetch now: those with triangles, in or near a pass's frustum, with neither slot nor
   * data, within their upload reach (now) or within the distance their slots are kept to; within reach first, then
   * nearest first. For
   * a chunk not decoded yet, its cells are guessed from their squares and the chunk's heights (the worker skips the
   * empty ones).
   */
  private wanted(c: ChunkState, N: number, F: number, eye: { x: number; y: number; z: number }, view: Frustum, shadow: Frustum | null): Want[] {
    // (Every decoded chunk in reach is asked every frame, and most want nothing: no list is made for them.)
    let out = NO_WANTS;
    const reachOf = { near: N + NEAR_AHEAD_M, far: F + FAR_AHEAD_M };
    const ahead = { near: NEAR_AHEAD_M, far: FAR_AHEAD_M };
    if (c.cells) {
      for (const cell of c.cells) {
        reachOf.far = Math.max(F, cell.keep) + FAR_AHEAD_M;
        for (const which of LEVELS) {
          const l = cell[which];
          if (l.triangles === 0 || l.slot || l.data || l.weight <= 0 || this.waits(l, which)) continue;
          if (cell.dMin >= reachOf[which] + (l.roomed ? 0 : ahead[which])) continue;
          if (out === NO_WANTS) out = [];
          out.push({ cell: cell.cell, level: which, d: cell.dMin, now: cell.dMin < reachOf[which],
            bytes: packedLodBytes(l.vertices, l.triangles) });
        }
      }
      if (out === NO_WANTS) return out;
    } else {
      out = [];
      // (The guessed cells' boxes and spheres, made once per chunk: they are asked every frame until it is in.)
      c.guess ??= Array.from({ length: CELLS * CELLS }, (_, k) => {
        const x0 = c.place.x0 + (k % CELLS) * CELL_SIZE;
        const z0 = c.place.z0 + Math.floor(k / CELLS) * CELL_SIZE;
        const box: Box = { minX: x0, maxX: x0 + CELL_SIZE, minY: c.box.minY, maxY: c.box.maxY, minZ: z0, maxZ: z0 + CELL_SIZE };
        return { box, sphere: sphereOf(box) };
      });
      for (let k = 0; k < CELLS * CELLS; k++) {
        const { box, sphere } = c.guess[k];
        const dMin = boxReachInto(box, eye, _reach).dMin;
        if (inside(view, sphere) + inside(shadow, sphere) * inside(view, sphere, CASTER_REACH_M) <= 0) continue;
        for (const which of LEVELS) {
          if (dMin < reachOf[which] + ahead[which]) out.push({ cell: k, level: which, d: dMin, now: dMin < reachOf[which], bytes: 0 });
        }
      }
    }
    return out.sort(byWant);
  }

  /**
   * Fetches a chunk (its cells' sizes) with the data of the levels wanted, as much as fits the room left under DATA_CAP
   * (at least the first, if any is wanted now: then data held ahead makes room first, farthest first). A decoded chunk
   * with nothing wanted now waits for room; one not decoded yet is fetched for its sizes alone.
   */
  private ask(c: ChunkState, want: Want[], room: { left: number }, N: number, F: number): void {
    const now = want.some((w) => w.now);
    if (room.left <= 0 && now) room.left += this.evict(N, F, -room.left);
    if (room.left <= 0 && !now && c.cells) return;
    const maxBytes = Math.max(0, room.left);
    const levels = room.left <= 0 && !now ? [] : want.map((w) => ({ cell: w.cell, level: w.level }));
    // What it may bring: the levels as the worker packs them (unknown sizes: up to the room), the first at least.
    let asked = 0;
    if (levels.length > 0) {
      if (c.cells) {
        for (const w of want) {
          if (asked > 0 && asked + w.bytes > maxBytes) break;
          asked += w.bytes;
        }
      } else asked = maxBytes;
    }
    c.asked = asked;
    room.left -= asked;
    c.loading = true;
    this.loading++;
    this.fetches++;
    c.attempts++;
    this.loadChunk(c.entry.key, c.place, { levels, maxBytes }).then((packed) => {
      c.loading = false;
      c.asked = 0;
      this.loading--;
      if (!this.chunks.includes(c)) return;   // the meshes were rebuilt meanwhile
      c.attempts = 0;
      this.receive(c, packed);
    }, (e: unknown) => {
      c.loading = false;
      c.asked = 0;
      this.loading--;
      if (c.attempts >= ATTEMPTS) {
        c.failed = true;
        console.warn(`Buildings of chunk ${c.entry.key} could not be loaded: ${(e as Error).message}`);
      }
    });
  }

  /** Lets go of data held ahead of its upload reach, farthest first, until `bytes` are freed; returns the bytes freed. */
  private evict(N: number, F: number, bytes: number): number {
    const ahead = this.heldBytes(N, F).held.filter((h) => !h.wanted).sort((a, b) => b.d - a.d);
    let freed = 0;
    for (const h of ahead) {
      if (freed >= bytes) break;
      h.level.data = null;
      freed += h.bytes;
    }
    return freed;
  }

  /** The decoded data held: each level's, whether it is within its upload reach and a pass's frustum (wanted), and all. */
  private heldBytes(N: number, F: number): { held: { level: LevelState; d: number; wanted: boolean; bytes: number }[]; total: number } {
    const held: { level: LevelState; d: number; wanted: boolean; bytes: number }[] = [];
    let total = 0;
    for (const c of this.chunks) {
      if (!c.cells) continue;
      for (const cell of c.cells) {
        for (let which = 0; which < 2; which++) {
          const l = which === 0 ? cell.near : cell.far;
          if (!l.data) continue;
          const reach = which === 0 ? N + NEAR_AHEAD_M : Math.max(F, cell.keep) + FAR_AHEAD_M;
          const bytes = dataBytes(l.data);
          total += bytes;
          held.push({ level: l, d: cell.dMin, wanted: l.weight > 0 && cell.dMin < reach, bytes });
        }
      }
    }
    return { held, total };
  }

  /** The bytes of decoded data held (heldBytes' total, without its list: this is taken every frame). */
  private heldTotal(): number {
    let total = 0;
    for (const c of this.chunks) {
      if (!c.cells) continue;
      for (const cell of c.cells) {
        if (cell.near.data) total += dataBytes(cell.near.data);
        if (cell.far.data) total += dataBytes(cell.far.data);
      }
    }
    return total;
  }

  /**
   * Takes a fetched chunk in: its cells (from their sizes) if new, and the data of levels that have neither slot nor data
   * and still lie within keeping distance (what came for a view since gone is let go).
   */
  private receive(c: ChunkState, packed: PackedChunk): void {
    const eye = this.lastEye ?? new Vector3();
    if (!c.cells) {
      const level = (size: LodSize | null): LevelState => ({ data: null, triangles: size?.triangles ?? 0, vertices: size?.vertices ?? 0,
        slot: null, sphere: size ? sphereOf(size.box) : null, reaches: false, weight: 0, fade: 0, waitFor: -1, roomed: false, shown: false,
        colour: new Vector4(NaN, NaN, NaN, NaN), casts: false, cast: 0 });
      c.cells = packed.cells.map((p) => {
        const r = boxReachInto(p.box, eye, _reach);
        return { cell: p.cell, box: p.box, dMin: r.dMin, dMax: r.dMax, near: level(p.nearSize), far: level(p.farSize),
          flags: 0, fading: 0, keep: 0, base: c.base, showNear: false, showFar: false, candidate: -1 };
      });
      c.refs = packed.refs;
      c.cellOf = packed.cellOf;
      c.cellAt = Array.from({ length: CELLS * CELLS }, (_, k) => c.cells!.find((cell) => cell.cell === k) ?? null);
      c.stepped = -1;
      this.keepFor(c);
    }
    for (const p of packed.cells) {
      const cell = c.cells.find((k) => k.cell === p.cell);
      if (!cell) continue;
      const keep = { near: this.lastRanges.N + 2 * NEAR_AHEAD_M + PREFETCH_M,
        far: Math.max(this.lastRanges.F, cell.keep) + 2 * FAR_AHEAD_M + PREFETCH_M };
      for (const which of ['near', 'far'] as const) {
        const data = p[which];
        const l = cell[which];
        if (!data || l.triangles === 0 || l.slot || l.data || boxReach(cell.box, eye).dMin > keep[which]) continue;
        l.data = data;
        const key = `${c.entry.key}/${cell.cell}/${which}`;
        const n = this.taken.get(key) ?? 0;
        if (n > 0) this.retaken++;
        this.taken.set(key, n + 1);
      }
    }
  }

  /**
   * How far each building of a decoded chunk is drawn for the lifts' ends (keepAt): as far as the cables of a lift
   * whose station it is, or whose end lies within LIFT_END_M of its reference point, are drawn, and LIFT_END_M more; and
   * each cell's farthest.
   */
  private keepFor(c: ChunkState): void {
    if (c.ends.length === 0 || !c.refs || !c.cellOf) return;
    const matches = this.index!.matches;
    for (let i = 0; i < c.cellOf.length; i++) {
      let keep = 0;
      for (const e of c.ends) {
        const own = matches[e.station];
        const near = Math.hypot(c.refs[3 * i] - e.x, c.refs[3 * i + 2] - e.z) <= LIFT_END_M;
        if (near || (own?.chunk === c.entry.key && own.index === i)) keep = Math.max(keep, e.reach + LIFT_END_M);
      }
      if (keep === 0) continue;
      this.keepAt[c.base + i] = keep;
      const cell = c.cellAt[c.cellOf[i]];
      if (cell) cell.keep = Math.max(cell.keep, keep);
    }
  }

  /** Puts a cell's level into its mesh; waits if the mesh is full. */
  private upload(cell: CellState, which: 'near' | 'far'): void {
    const level = cell[which];
    const data = level.data!;
    const sphere = sphereOf(data.box);
    const pool = this.meshes()[which];
    const g = geometryOf(data);
    let slot = pool.add(g, sphere);
    const { N, F } = this.lastRanges;
    if (!slot && !pool.compacting && this.makeRoom(which, cell.dMin, which === 'near' ? N + NEAR_AHEAD_M : Math.max(F, cell.keep) + FAR_AHEAD_M)) slot = pool.add(g, sphere);
    // In still mode a compaction ends at once: the picture waits for every cell it needs.
    if (!slot && pool.compacting && this.still) {
      pool.compact(Infinity);
      slot = pool.add(g, sphere);
    }
    if (!slot) {
      // The mesh is being compacted (room comes when it ends, in a few frames), or full of cells that are drawn: this
      // one waits (the far level stands in) until then, or until a slot is freed.
      if (!pool.compacting) this.dropped++;
      level.waitFor = pool.freed;
      return;
    }
    level.slot = slot;
    level.data = null;
    level.roomed = false;
    // Arriving where it is not drawn yet (ahead of its range), it is in at once; where it is, it fades in.
    const seen = (cell.flags & (which === 'near' ? SOME_NEAR : SOME_SHOWN)) !== 0;
    level.fade = this.still || !seen ? 1 : 0;
  }

  /** Whether a level waits for room in its mesh: no slot has been freed since it found the mesh full. */
  private waits(level: LevelState, which: 'near' | 'far'): boolean {
    return this.pools !== null && level.waitFor === this.pools[which].freed;
  }

  /**
   * Keeps the decoded data held within DATA_CAP: past it, lets go of the data held ahead (out of every frustum, or out
   * of upload reach), farthest first. Data within reach stays: it is uploaded within a few frames.
   */
  private trimData(N: number, F: number): void {
    const cap = DATA_CAP[this.quality];
    let total = this.heldTotal();
    if (total > cap) total -= this.evict(N, F, total - cap);
    this.held = total;
    this.worstHeld = Math.max(this.worstHeld, total);
  }

  /**
   * Frees the held slots of one level that lie out of every pass's frustum (by more than OUTSIDE_RAMP_M: such a cell
   * is not uploaded this frame), or that are kept beyond the upload reach (ahead of the range, not drawn) and lie farther
   * than dMin, to make room in a full mesh for a nearer cell. The latter are fetched again only once within reach (not
   * ahead of it: that would take the room again). Returns whether any was freed.
   */
  private makeRoom(which: 'near' | 'far', dMin: number, reach: number): boolean {
    let freed = false;
    for (const c of this.chunks) {
      for (const cell of c.cells ?? []) {
        const level = cell[which];
        if (!level.slot) continue;
        if (level.weight === 0) {
          this.release(level, this.pools![which]);
          freed = true;
        } else if (!level.shown && cell.dMin > dMin && cell.dMin >= reach) {
          this.release(level, this.pools![which]);
          level.roomed = true;
          freed = true;
        }
      }
    }
    return freed;
  }

  /** Frees a level's slot; it is fetched again if needed later. */
  private release(level: LevelState, pool: SlotPool): void {
    if (level.slot) pool.remove(level.slot);
    level.slot = null;
    level.fade = 0;
    level.colour.set(NaN, NaN, NaN, NaN);
    level.shown = false;
    level.casts = false;
    level.cast = 0;
  }

  /** Lets a chunk go: its slots are freed and its data dropped; it is fetched again when it comes back into reach. */
  private forget(c: ChunkState): void {
    for (const cell of c.cells ?? []) {
      if (cell.near.slot) this.release(cell.near, this.pools!.near);
      if (cell.far.slot) this.release(cell.far, this.pools!.far);
    }
    c.cells = null;
    c.refs = null;
    c.cellOf = null;
    c.cellAt = [];
  }

  /**
   * The meshes, made with the index (at the quality's capacity), not yet drawn while they hold nothing to draw: their
   * programs and buffers can be made ready before they are first drawn (App's warm-up). None before the index is in.
   */
  get meshesMade(): readonly (Mesh & Pick<RowBatchedMesh, 'instanceTextures'>)[] {
    return this.pools ? [this.pools.near.mesh, this.pools.far.mesh] : [];
  }

  /** Whether, as of the last update, nothing is on its way and nothing fades or eases. */
  get isSettled(): boolean {
    return !this.last.pending && !this.last.changing;
  }
  get nowFar(): number { return this.now.far; }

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
    const cap = buildingCapacity(this.quality, this.merge !== null);
    const p = this.pools;
    return {
      near: this.to.near, far: this.to.far, fromNear: this.from.near, fromFar: this.from.far, nowNear: this.now.near,
      nowFar: this.now.far, ease: this.ease, castCandidates: this.cast.candidates, castCells: this.cast.cells,
      castFading: this.cast.fading, fading: this.fading,
      triangles: this.last.triangles, calls: this.lastCalls, shadowTriangles: this.lastShadowTriangles,
      farShadowTriangles: this.lastFarShadowTriangles,
      chunks, loading: this.loading, failed, fetches: this.fetches,
      levelsTaken: [...this.taken.values()].reduce((a, b) => a + b, 0), retaken: this.retaken,
      mostTaken: Math.max(0, ...this.taken.values()),
      nearDrawn: this.drawn.near, farDrawn: this.drawn.far, nearHeld, farHeld, partFaded: this.drawn.partFaded,
      nearVertices: p?.near.used ?? 0, nearCap: cap.near.vertices, farVertices: p?.far.used ?? 0, farCap: cap.far.vertices,
      dataBytes: this.held, worstDataBytes: this.worstHeld, dataCap: DATA_CAP[this.quality], capBytes: cap.bytes,
      dropped: this.dropped, compactions: (p?.near.compactions ?? 0) + (p?.far.compactions ?? 0),
      updateMs: this.updateMs, worstUpdateMs: this.worstUpdateMs, pending: this.last.pending, changing: this.last.changing,
      chunksDecoded: this.stepCount.decoded, chunksStepped: this.stepCount.stepped,
    };
  }

  /**
   * Each building's state, by id (its chunk's first id in index order plus its index in the chunk): the share drawn at
   * the near level and how far it is drawn at all, 0..1, and whether it is headed for each, 1 or 0. Live arrays.
   */
  buildingStates(): { near: Float32Array; far: Float32Array; toNear: Uint8Array; toFar: Uint8Array } {
    return { near: this.nearAt, far: this.farAt, toNear: this.nearTo, toFar: this.farTo };
  }

  /**
   * Whether a building (its chunk's key and its index in the chunk) is drawn now: its state draws it, and a level of
   * its cell that draws it is in its mesh, shown and reaching the view.
   */
  isDrawn(chunk: string, index: number): boolean {
    const c = this.byKey.get(chunk);
    const cell = c?.cellOf ? c.cellAt[c.cellOf[index]] : null;
    if (!c || !cell || this.farAt[c.base + index] <= 0) return false;
    const up = (l: LevelState) => l.slot !== null && l.shown && l.reaches;
    return (this.nearAt[c.base + index] > 0 && up(cell.near)) || (this.nearAt[c.base + index] < 1 && up(cell.far));
  }

  /**
   * Whether the building of the map at a lift's station (its id) is in where it should be drawn, as of the last
   * update: true where the station has no building (BuildingIndex.matches), its chunk failed, it (or its chunk, not yet
   * in) lies out of the view, or it is not to be drawn (beyond the ranges and its lift's reach); false while its chunk or
   * its cell's level is still on its way, or it is still fading in.
   */
  liftEndReady(station: string): boolean {
    const m = this.index?.matches[station];
    if (!this.index) return this.indexState === 'failed';
    if (!m) return true;
    const c = this.byKey.get(m.chunk);
    if (!c || c.failed) return true;
    if (!c.cells || !c.cellOf) return c.dMin >= Math.max(this.lastRanges.F, c.keep) || inside(_view, c.sphere) <= 0;
    const id = c.base + m.index;
    const cell = c.cellAt[c.cellOf[m.index]];
    if (!cell || !this.farTo[id]) return true;
    // The level it is due at lies out of the view (not counting the shadow pass): nothing of it shows.
    const due = this.nearTo[id] === 1 ? cell.near : cell.far;
    if (!due.sphere || inside(_view, due.sphere) <= 0) return true;
    // In, and wholly faded in (state and arrival): the cable never shows before its building does.
    const up = (l: LevelState) => l.slot !== null && l.fade >= 1;
    return this.farAt[id] >= 1 && (up(cell.far) || (this.nearTo[id] === 1 && up(cell.near)));
  }

  /**
   * Whether the eye jumped in the last update (moved more than JUMP_PER_DISTANCE of the camera's distance since the
   * frame before: a teleport, a reset; true before the first): the whole picture changed in that frame. A resize alone
   * does not count here.
   */
  get jumped(): boolean {
    return this.eyeJumped;
  }

  /** Starts a new worst-update and worst-data measurement. */
  resetWorst(): void {
    this.worstUpdateMs = 0;
    this.worstHeld = this.held;
  }

  dispose(): void {
    this.disposeMeshes();
    for (const m of [this.nearMaterial, this.farMaterial, this.nearCasterMaterial, this.farCasterMaterial]) m.dispose();
  }
}
