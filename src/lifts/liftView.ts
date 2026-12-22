/**
 * The lifts as drawn: every lift's cables, pylons and moving carriers, the stations that have no building of their
 * own, and a chalet for each hut or restaurant without one. Five draw calls at most: the cables (one strip mesh, no
 * shadow), the static models (one BatchedMesh: pylons, stations, belts, chalets) and the carriers (one BatchedMesh),
 * each of the two with its shadow-caster pass (the carriers' only at medium and high quality); as many where the
 * graphics chip lacks WEBGL_multi_draw (mergedBatch.ts).
 *
 * - Cables (liftMaterial.ts cableMaterial): both cables of each lift, round the bull wheels of circulating lifts, as
 *   screen-aligned antialiased ribbons at least MIN_CABLE_PX wide; each lift's fade out between CABLE_FADE's distances.
 * - Stations with a building of their own (BuildingIndex.matches, loaded here, and the matched buildings' shapes from
 *   their chunks), by one rule (stations.ts): where the station's terminal fits in its building (its drawn point moved
 *   into it where its last span turns little for it), its ropes run on along their own line into the building and end
 *   there, and its carriers are hidden while they overlap it; where the building stands beside the station, the
 *   station's bare terminal is drawn where it clears the building. No station model is drawn into its building.
 * - Static models: one instance each, its own geometry where its size is its own (models.ts). Stations and chalets are
 *   drawn only where the station or the hut has no building match, and chalets only where no building of the map
 *   stands within their radius and CROWD_M (the match missed it); a station so crowded is drawn bare. A funicular's
 *   track lies on the true ground, in pieces, and its cars stand on it. Each stands on
 *   the ground as drawn: the terrain drawn farther away is coarser, lower or higher than the true ground (groundY), so
 *   in every frame each visible model's foot (its vertices flagged to sink) goes down to the lowest point of the drawn
 *   terrain under it (TerrainRenderer.heightAt) whenever that is below its true ground: nothing floats; where the drawn
 *   ground is higher, the foot is buried, which hides nothing but a little of its base. The drawn ground is read again
 *   only where it may have changed since it was last read (a tile in, a change of level, a fade, the morph as the eye
 *   moves: TerrainRenderer.surfaceToken).
 * - Status (setShown; liftRun.ts): a closed lift stands and its cables are drawn at half strength (aCable.w, with how
 *   far they are shown), a limited one runs at half speed; changes ease. A lift of no known status is drawn as if there
 *   were none.
 * - Carriers (carriers.ts): placed at the lifts' clock (liftClock: they move from 08:00 to 17:00 local time, and stand
 *   where 17:00 left them otherwise), from a pool of instances handed out each frame to the carriers worth drawing.
 *
 * Fades: everything fades out (its opacity, per instance) as it gets too small on screen to be worth drawing, and is
 * not drawn at all past that: carriers from FADE.carrier's pixels across down to its lower bound (in the overview none is
 * drawn), pylons and belts by their width, stations and chalets by their size. Distance alone decides, so the picture
 * changes smoothly with the camera, and a resting camera shows a resting picture.
 * A lift that is not on screen (or any lift, in a frame the eye jumped) is held back whole while the building of the map
 * at one of its stations is not in yet (endReady): its cables, carriers, pylons and station models are not drawn, from
 * the first frame, so no frame shows the lift ahead of its building. Once both are in it fades in over the buildings'
 * FADE_S. The lift is not picked meanwhile (pickLines). A lift already on screen is never held: a building arriving at
 * the edge of the view as the camera moves does not take it away.
 *
 * Fitting the lifts to their stations' buildings and the ground (profile.ts) is work of the order of a second in all:
 * it runs in the lifts' worker (liftWorker.ts), or where there is none (or it fails, or falls silent for
 * WORKER_SILENCE_MS) on the page in slices off the frame loop, none
 * longer than SLICE allows (run). The lifts appear in turn as they are fitted, each whole (its cables, models and
 * carriers together) in a task of its own that adds it to the meshes, which grow as they need.
 *
 * Render on demand: update() reports `pending` until the building matches and the buildings' shapes round the
 * stations and huts are in and every lift is fitted and placed (the frames keep coming meanwhile; a frame waits for
 * it only in still mode, app.ts), and `animating`
 * while the lifts are moving (the clock runs, the lifts run at this hour) and at least one carrier is drawn in the
 * view: then the app keeps drawing frames (at most 30 a second for this alone); `changing` while a lift's cables fade
 * in.
 *
 * Per lift, station and hut the view keeps which instances are theirs (lifts, huts, carrierOwner), by id.
 */
import {
  BufferAttribute, BufferGeometry, Frustum, Group, Matrix4, Mesh, Sphere, Vector2, Vector3, Vector4,
  type Camera, type OrthographicCamera, type PerspectiveCamera,
} from 'three';
import { CHUNK_SIZE, type BuildingIndex, type Lift, type LiftType, type MapFeatures, type MapMeta, type Poi, type TerrainIndex } from '../data/formats';
import { fetchBuildingChunk, fetchTerrainTile, loadBuildingIndex, type BuildingChunk } from '../data/load';
import { FADE_S, MAX_DT_S, type LiftEnd } from '../buildings/buildingView';
import { MergedBatchedMesh, type Merge } from '../mergedBatch';
import type { Quality } from '../quality';
import { RAIL_M, supportAxis } from './cable';
import { forEachCarrier, funicularPath, HANGER, liftClock, liftsRunning, type CarrierKind } from './carriers';
import { LiftRun, type RunFrame } from './liftRun';
import type { Shown } from '../live/shown';
import { BODY_COLOURS, createCableMaterial, createLiftCasterMaterial, createLiftMaterial, createLiftUniforms, type LiftUniforms } from './liftMaterial';
import {
  beltModel, CARRIER_VARIANTS, carrierModel, carrierVariant, chaletFootprint, chaletModel, modelBounds, pylonModel, pylonStyle,
  stationModel, trackModel, variantKind, type HutKind, type ModelData,
} from './models';
import {
  boxesOf, cableRuns, clippedEnds, CROWD_M, crowded, hiddenBy, housesOf, neighboursOf, topsOf, type HouseShape, type StationFit,
} from './stations';
import { groundWindows, type FitJob, type FitReply, type FitRequest } from './liftWorker';
import { drawnSteps, stationModelFor, stationOverLimits, type CarrierShape } from './profile';
import { loadStationPatches, patchGround, type GroundPatch, type PatchLoad } from './drawnGround';

/**
 * On-screen sizes, device pixels, over which things fade out: fully drawn above the upper bound, not drawn below the
 * lower. Carriers by their size (a cabin under about 3 pixels is not drawn); pylons and belts by their width (thin
 * lines under a pixel would shimmer); stations and chalets by their size.
 */
export const FADE = { carrier: [3, 5], thin: [0.5, 1.2], building: [1.5, 3] } as const;
/** Cables' diameter, m, and the distances, m, over which each lift's cable line fades out, by lift type. */
export const CABLE: Record<LiftType, { d: number; fade: [number, number] }> = {
  cable_car: { d: 0.065, fade: [6000, 12000] }, funicular: { d: 0.05, fade: [3500, 7000] },
  gondola: { d: 0.052, fade: [3500, 7000] }, mixed_lift: { d: 0.052, fade: [3500, 7000] },
  chair_lift: { d: 0.045, fade: [2500, 5000] },
  drag_lift: { d: 0.025, fade: [1500, 3000] }, 't-bar': { d: 0.025, fade: [1500, 3000] }, 'j-bar': { d: 0.025, fade: [1500, 3000] },
  platter: { d: 0.025, fade: [1500, 3000] }, rope_tow: { d: 0.025, fade: [1500, 3000] }, magic_carpet: { d: 0, fade: [0, 1] },
};
/**
 * Where each lift's cables end (its bottom and top stations) and how far they are drawn (CABLE's fade, to its end): the
 * buildings there are drawn as far (BuildingView's liftEnds), so no cable drawn ends in the air. Lifts without cables
 * (cableRuns: magic carpets, funiculars) have none.
 */
export function cableEnds(features: MapFeatures | null): LiftEnd[] {
  const out: LiftEnd[] = [];
  for (const l of features?.lifts ?? []) {
    if (l.type === 'magic_carpet' || l.type === 'funicular' || l.supports.length < 2) continue;
    const reach = CABLE[l.type].fade[1];
    const [a, b] = [l.supports[0], l.supports[l.supports.length - 1]];
    out.push({ station: l.stationIds[0], x: a.x, z: a.z, reach }, { station: l.stationIds[1], x: b.x, z: b.z, reach });
  }
  return out;
}
/** A lift without cables (a magic carpet, a funicular) is picked along its supports this far over the ground, m. */
const GROUND_LINE_M = 0.5;
/** A funicular's track: half its width, m, and the most points (2 m apart) in one piece of it. */
const TRACK_HALF_WIDTH = 0.8;
const TRACK_PIECE = 50;
/** Building chunks within this of a building's chunk may hold part of it, m (crowded: how far round to look). */
const CHUNK_REACH_M = 100;
/** Buildings this near a matched station's point (other than its own) are kept out of its terminal beside it, m. */
const NEIGHBOUR_M = 60;
/** Carrier instances the pool starts with (it doubles as needed). */
const POOL_START = 256;
/** Vertices the carriers' mesh starts with where it merges its draws: each carrier shown has a copy (about 100 of them). */
const MERGED_CARRIER_VERTICES = 16_384;
/** A carrier this far outside the view's frustum may still cast its shadow into it: it is drawn (both passes). */
const CARRIER_SHADOW_REACH_M = 40;
/** A sink depth that changed less than this is not written again, m. */
const SINK_EPS_M = 0.02;
/** An opacity that changed less than this is not written again. */
const ALPHA_EPS = 0.01;
/**
 * A task of the lifts' build gives the main thread back after this long (ms) or this many pieces of work (a lift's
 * cables made, its models made, it added to the meshes; or a slice of its fit on the page), whichever comes first; a
 * slice of the fit on the page after this many steps (each a bounded piece of work: profile.ts drawnSteps), this many
 * reads of the ground, or this long.
 */
export const SLICE = { ms: 4, pieces: 8, steps: 64, reads: 4000 } as const;
/** How long the lifts' worker may stay silent (after the hand-over, or between two lifts) before the page fits the rest
 *  itself, ms. The whole fit takes it of the order of a second; a lift, tens of ms. */
export const WORKER_SILENCE_MS = 15_000;

/** A static model to place: where it stands and its shape (by its key). */
type Item = Omit<StaticItem, 'instance' | 'sphere' | 'triangles' | 'alpha' | 'sink' | 'shown' | 'tokens' | 'ground'> & { key: string; m: ModelData };
/**
 * A lift's cables as strips (cablesOf): per vertex its point, the points before and after, its side and its cable (its
 * diameter, its fade distances and how much of it is shown: liftMaterial.ts aCable); and the cables' lines themselves
 * (line: x, y, z, runs split by a NaN point) for picking.
 */
interface Strips { pos: number[]; prev: number[]; next: number[]; side: number[]; cable: number[]; index: number[]; line: number[] }
/** The cables' buffers, room to grow (vertices and indices used so far), and their geometry. */
interface CableBuffers {
  pos: Float32Array; prev: Float32Array; next: Float32Array; side: Float32Array; cable: Float32Array; index: Uint32Array;
  vertices: number; indices: number; geometry: BufferGeometry;
}

/**
 * Pieces of work run off the frame loop in turn, in tasks of the page's own (a message to itself), each task SLICE's
 * pieces or time at most (stats: the tasks run, the most pieces in one and the longest, ms).
 */
class Tasks {
  private readonly queue: (() => void)[] = [];
  private readonly channel = typeof MessageChannel === 'undefined' ? null : new MessageChannel();
  private posted = false;
  constructor(private readonly stats: { tasks: number; maxPieces: number; maxTaskMs: number; maxPieceMs: number }) {
    if (this.channel) this.channel.port1.onmessage = () => this.next();
  }
  push(task: () => void): void {
    this.queue.push(task);
    this.post();
  }
  private post(): void {
    if (this.posted || this.queue.length === 0) return;
    this.posted = true;
    if (this.channel) this.channel.port2.postMessage(0);
    else setTimeout(() => this.next(), 0);
  }
  private next(): void {
    this.posted = false;
    const start = performance.now();
    let n = 0;
    while (this.queue.length > 0 && n < SLICE.pieces && (n === 0 || performance.now() - start < SLICE.ms)) {
      const t = performance.now();
      this.queue.shift()!();
      this.stats.maxPieceMs = Math.max(this.stats.maxPieceMs, performance.now() - t);
      n++;
    }
    const st = this.stats;
    st.tasks++;
    st.maxPieces = Math.max(st.maxPieces, n);
    st.maxTaskMs = Math.max(st.maxTaskMs, performance.now() - start);
    this.post();
  }
}

const yawOf = (dx: number, dz: number) => Math.atan2(dx, dz);

/** A model's highest point over its foot, m. */
function topOf(m: ModelData): number {
  let top = 0;
  for (let k = 1; k < m.position.length; k += 3) top = Math.max(top, m.position[k]);
  return top;
}

/** A lift's cables as drawn (cableRuns) as screen-aligned strips. */
function cablesOf(lift: Lift, fits: readonly StationFit[]): Strips {
  const out: Strips = { pos: [], prev: [], next: [], side: [], cable: [], index: [], line: [] };
  const c = CABLE[lift.type];
  for (const { points: pts, closed } of cableRuns(lift, fits)) {
    const n = pts.length / 3;
    if (n < 2) continue;
    if (out.line.length > 0) out.line.push(NaN, NaN, NaN);
    out.line.push(...pts);
    const base = out.pos.length / 3;
    for (let i = 0; i < n; i++) {
      const p = i > 0 ? i - 1 : closed ? n - 2 : 0;
      const q = i < n - 1 ? i + 1 : closed ? 1 : n - 1;
      for (const s of [-1, 1]) {
        out.pos.push(pts[3 * i], pts[3 * i + 1], pts[3 * i + 2]);
        out.prev.push(pts[3 * p], pts[3 * p + 1], pts[3 * p + 2]);
        out.next.push(pts[3 * q], pts[3 * q + 1], pts[3 * q + 2]);
        out.side.push(s);
        out.cable.push(c.d, c.fade[0], c.fade[1], 1);
      }
    }
    for (let i = 0; i + 1 < n; i++) {
      const a = base + 2 * i;
      out.index.push(a, a + 1, a + 3, a, a + 3, a + 2);
    }
  }
  return out;
}

/** Where a model stands, and what it is. */
interface StaticItem {
  /** `pylon` / `station` / `belt` / `track`: the lift's id; `chalet`: the poi's id. */
  owner: string;
  role: 'pylon' | 'station' | 'belt' | 'track' | 'chalet';
  /** The station's id (role station). */
  stationId: string | null;
  x: number; z: number; groundY: number; yaw: number;
  /** World points (x, z) under its foot, where the drawn ground is read. */
  foot: number[];
  /** What its fade measures, m (FADE.thin: its width; FADE.building: its size), and which fade. */
  size: number; fade: 'thin' | 'building';
  sphere: Sphere;
  triangles: number;
  seed: number;
  instance: number;
  /** As last written: opacity, sink depth, drawn. */
  alpha: number; sink: number; shown: boolean;
  /**
   * The drawn ground's tokens under its foot (LiftInput.groundToken) when it was last read, and the sink it gave
   * (null: not read yet).
   */
  tokens: Float64Array | null; ground: number;
}

export interface LiftRecord {
  lift: Lift;
  /** Static instances of its pylons, in support order. */
  pylons: number[];
  /** Static instances of its bottom and top stations; null where the station has a building (or none is drawn). */
  stations: [number | null, number | null];
  /** The magic carpet's belt instance. */
  belt: number | null;
  /** A funicular's track's instances. */
  track: number[];
}

export interface HutRecord { poi: Poi; /** Its chalet's static instance; null where the hut has a building. */ instance: number | null }

export interface LiftFrame {
  /** Triangles submitted this frame, both passes (cables, models, carriers). */
  triangles: number;
  /** The building matches are on their way: stations and chalets are not placed yet. */
  pending: boolean;
  /** The carriers move and at least one is drawn in the view: the next frame differs. */
  animating: boolean;
  /** Something was added to the meshes (or the last lift came in) since the last frame: this one shows it. */
  changed: boolean;
  /** A lift's cables (and carriers) fade in, let go once its stations' buildings are in (endReady): the next frame differs. */
  changing: boolean;
}

export interface LiftInput {
  /** The time the carriers are placed at, ms since the epoch: the app's motion clock (it holds while the app is idle). */
  timeMs: number;
  /** The time shown, ms since the epoch: whether the lifts run (their hours) goes by it. Default timeMs. */
  wallMs?: number;
  /** Whether the app's clock runs (time follows the clock, live frames): only then do the carriers move between frames. */
  clockRuns: boolean;
  /** Device pixels per radian of the view (vertically), and the drawing buffer's size in device pixels. */
  pxPerRad: number; width: number; height: number;
  /** How far night has come for lit windows (buildingView.ts windowLight). */
  windows: number;
  /** Height of the terrain as drawn at (x, z) (NaN where not known). */
  heightAt: (x: number, z: number) => number;
  /**
   * A token for the terrain as drawn at (x, z) (TerrainRenderer.surfaceToken): where it equals the one of the frame a
   * model's foot was last sunk in, heightAt there is unchanged and is not read again. Without it, every frame reads it.
   */
  groundToken?: (x: number, z: number) => number;
  /**
   * Seconds since the last frame: the cables let go after being held back fade in by it (at most MAX_DT_S a frame, as
   * the buildings do); Infinity (still mode) at once.
   */
  dt: number;
  /** The eye jumped this frame (BuildingView.jumped): any lift may be held back, not only those off screen. */
  jumped: boolean;
}

export interface LiftStats {
  /** Static models placed, drawn this frame; carriers drawn (in the view and just outside it, for their shadows). */
  models: number; modelsDrawn: number; carriers: number; carriersInView: number;
  /** Triangles: all, the cables', the shadow pass's. */
  triangles: number; cableTriangles: number; shadowTriangles: number;
  /** Ids of the huts that have a chalet and of the stations that have a station model. */
  chalets: string[]; stations: string[];
  /** Ids of the huts without a chalet and of the stations drawn bare because a building of the map stands close. */
  crowded: string[];
  /**
   * Per station with a building of its own: whether it is in it (or beside it), and where in it the drawn cable comes
   * in, over the building's top (m; negative: under it).
   */
  fits: { station: string; inside: boolean; beside: boolean; overTop: number }[];
  /** Ids of the lifts the map's edge cuts (stations.ts clippedEnds); of those not drawn, and why. */
  clipped: string[];
  unfit: { lift: string; why: string }[];
  /**
   * The lifts' build: their fit in the lifts' worker or on the page, and why on the page (no worker could be made; it
   * failed; it fell silent for WORKER_SILENCE_MS); the terrain tiles read for the drawn ground round the stations (how
   * many, the most on their way at once, when the first was asked for, ms); the lifts drawn so far, of all; its start (making
   * the worker; the lifts and their ground are handed to it in a piece of work of their own), ms; the page's tasks for it (SLICE), the most pieces of work in one, the longest task and
   * the longest piece, ms; of those, the slices of the fit on the page,
   * their steps, the most steps and reads of the ground in one and the longest, ms; the worker's time and the whole, ms.
   */
  build: { mode: 'worker' | 'slices' | ''; fallback: '' | 'refused' | 'failed' | 'silent'; tiles: PatchLoad; lifts: number; of: number; startMs: number; tasks: number; maxPieces: number; maxTaskMs: number;
    maxPieceMs: number; slices: number; steps: number; maxSteps: number; maxReads: number; maxSliceMs: number; workerMs: number; ms: number };
  pending: boolean; animating: boolean;
  /**
   * Ids of the lifts whose cables are held back this frame (a station's building of the map is not in yet: endReady),
   * and of those whose cables are fading in this frame (let go, not yet wholly drawn).
   */
  held: string[]; fading: string[];
  /** Carriers in the view not drawn this frame because their lift's cables are held back. */
  heldCarriers: number;
  /** The lifts' clock at the frame's time, s. */
  clock: number;
  /** Per lift of a known status (setShown), and per lift still on its way back from one: how it runs (liftRun.ts). */
  runs: Record<string, { shown: Shown; speed: number; presence: number; cable: number; time: number }>;
}

export interface LiftViewOptions {
  /** Loads the building index for its matches; default from data/. */
  loadIndex?: () => Promise<BuildingIndex>;
  /** Loads a building chunk (for the matched buildings' shapes and the buildings round huts); default from data/. */
  loadChunk?: (key: string) => Promise<BuildingChunk>;
  /** The map's size, for where its building chunks lie (without it, chalets are not checked for crowding). */
  meta?: MapMeta;
  /** Height of the true ground (the logic grid) at (x, z), for belts and the chalets' orientation. */
  groundAt: (x: number, z: number) => number;
  /** The logic grid groundAt reads (with meta): the lifts' worker fits the lifts to it. Without it, the page does. */
  logic?: Uint16Array;
  /** Makes the lifts' worker (liftWorker.ts); default a module worker. */
  makeWorker?: () => Worker;
  /** The terrain's tiles (with meta): the terrain as drawn round the stations is read from them (drawnGround.ts). */
  terrain?: TerrainIndex;
  /** Loads a terrain tile; default from data/ (the app's: data/sharedTiles.ts, shared with the terrain). */
  loadTile?: (level: number, tx: number, tz: number) => Promise<Uint16Array>;
  /** The terrain's tiles are asked for only once this resolves (the app: after the map's first complete frame). */
  tilesAfter?: Promise<void>;
  /** Whether WEBGL_multi_draw is there; without it the batched meshes merge their draws (mergedBatch.ts). Default true. */
  multiDraw?: boolean;
  /** Asks for a frame: a lift has been added to the meshes, or all are in (the loop need not run while they load). */
  requestFrame?: () => void;
  /**
   * Whether the building of the map at a station (its id) is in, where it should be drawn (BuildingView.liftEndReady):
   * a lift's cables, and its carriers with them, are held back, not drawn, until both its ends' are, so no cable ends in
   * the air while a station's building is still loading; then they fade in over FADE_S, as the buildings do. Default:
   * always.
   */
  endReady?: (station: string) => boolean;
}

/** The circle round a footprint's bounds x0, z0, x1, z1. */
function circleOf(x0: number, z0: number, x1: number, z1: number): { x: number; z: number; r: number } {
  return { x: (x0 + x1) / 2, z: (z0 + z1) / 2, r: Math.hypot(x1 - x0, z1 - z0) / 2 };
}

/** The smallest circle round two circles. */
function enclosing(a: { x: number; z: number; r: number }, b: { x: number; z: number; r: number }): { x: number; z: number; r: number } {
  const d = Math.hypot(b.x - a.x, b.z - a.z);
  if (d + b.r <= a.r) return a;
  if (d + a.r <= b.r) return b;
  const r = (d + a.r + b.r) / 2;
  const t = (r - a.r) / d;
  return { x: a.x + t * (b.x - a.x), z: a.z + t * (b.z - a.z), r };
}

/** A 12-bit seed from an id. */
export function seedOf(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  return (h >>> 0) % 4096;
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** A model's geometry, its attributes only. */
function attributesOf(m: ModelData): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(m.position, 3));
  g.setAttribute('normal', new BufferAttribute(m.normal, 3));
  g.setAttribute('aInfo', new BufferAttribute(m.info, 4));
  g.setAttribute('aUv', new BufferAttribute(m.uv, 4));
  return g;
}

function geometryOf(m: ModelData): BufferGeometry {
  const g = attributesOf(m);
  g.computeBoundingSphere();
  return g;
}

/** The layout of the models' geometry, empty (the meshes' buffers are made from it: rowUpdates.ts). */
const emptyModel = (): BufferGeometry => attributesOf({ position: new Float32Array(0), normal: new Float32Array(0), info: new Float32Array(0),
  uv: new Float32Array(0), triangles: 0, width: 0 });

const _view = new Frustum();
const _shadow = new Frustum();
const _m = new Matrix4();
const _eye = new Vector3();
const _c = new Vector4();
const _s = new Sphere();

/** Points of a cable's line in one sphere of lineSpheres. */
const SPHERE_POINTS = 16;

/**
 * Spheres round a lift's cables' line (flat x, y, z, runs split by a NaN point; cablesOf): the first round all of it,
 * then one round each SPHERE_POINTS points of each run (x, y, z, r each).
 */
export function lineSpheres(line: ArrayLike<number>): Float32Array {
  const out: number[] = [];
  const box = (from: number, to: number): void => {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let k = from; k < to; k += 3) {
      if (Number.isNaN(line[k])) continue;
      x0 = Math.min(x0, line[k]); x1 = Math.max(x1, line[k]);
      y0 = Math.min(y0, line[k + 1]); y1 = Math.max(y1, line[k + 1]);
      z0 = Math.min(z0, line[k + 2]); z1 = Math.max(z1, line[k + 2]);
    }
    if (x0 <= x1) out.push((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2, Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2);
  };
  box(0, line.length);
  let start = 0;
  for (let k = 0; k <= line.length; k += 3) {
    if (k < line.length && !Number.isNaN(line[k])) continue;
    // A run [start, k): pieces of SPHERE_POINTS points, each sharing its last point with the next.
    for (let a = start; a + 3 < k; a += 3 * (SPHERE_POINTS - 1)) box(a, Math.min(k, a + 3 * SPHERE_POINTS));
    start = k + 3;
  }
  return new Float32Array(out);
}

/** Whether a lift's cables (lineSpheres) are on screen: a piece of them in the view and nearer than reach, m. */
function onScreen(spheres: Float32Array, reach: number, view: Frustum, eye: Vector3): boolean {
  const near = (k: number) => {
    _s.center.set(spheres[k], spheres[k + 1], spheres[k + 2]);
    _s.radius = spheres[k + 3];
    return eye.distanceTo(_s.center) - _s.radius < reach && view.intersectsSphere(_s);
  };
  if (spheres.length === 0 || !near(0)) return false;
  for (let k = 4; k < spheres.length; k += 4) if (near(k)) return true;
  return false;
}

function frustumOf(camera: Camera, out: Frustum): Frustum {
  return out.setFromProjectionMatrix(_m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
}

export class LiftView {
  readonly object = new Group();
  /** Per lift: its instances (see LiftRecord). */
  readonly lifts = new Map<string, LiftRecord>();
  /** Per hut or restaurant: its chalet instance, if any. */
  readonly huts = new Map<string, HutRecord>();
  /**
   * Per lift drawn: its line as drawn, for picking (flat x, y, z, runs split by a NaN point): its cables, or a magic
   * carpet's belt and a funicular's track along its supports, a little over the ground.
   */
  readonly cableLines = new Map<string, Float32Array>();
  /** Per lift drawn: its cables' vertices in the strip mesh [first, end), for its highlight. */
  private readonly cableRanges = new Map<string, [number, number]>();
  /**
   * Per lift drawn with cables, for holding them back (endReady): its two stations; how far its cables are drawn (CABLE's
   * fade, to its end), m; and spheres round its cables' line in pieces (x, y, z, r each; the first round all of it), to
   * tell whether it is on screen.
   */
  private readonly cableEnds = new Map<string, { stations: [string, string]; reach: number; spheres: Float32Array;
    /** Its strength as last written to the strip mesh (aCable.w: how far it is shown, by its status' strength). */ strength: number }>();
  /** Per lift: how it runs by its status (liftRun.ts); those whose status is not unknown, or still easing. */
  private readonly runs = new Map<string, LiftRun>();
  private readonly statusRuns = new Map<string, LiftRun>();
  private readonly runFrame: RunFrame = { clock: 0, dClock: 0, dMotion: 0, runs: false, dt: 0, visible: false };
  /** The lifts' clock and the motion time of the last frame (NaN before the first), s. */
  private lastClock = NaN;
  private lastMotionS = NaN;
  private pickedLift: string | null = null;
  /** The lifts with cables on screen in the last frame: drawn (shown above 0), in the view and within their reach. */
  private readonly seen = new Set<string>();
  /**
   * Per lift drawn with cables: how much of its cables and carriers is shown (0..1; its cables' aCable.w), and those
   * placed since the last frame (not drawn yet: shown at once in their first frame unless held). The lifts whose cables
   * are held back now (shown 0), and those whose cables are fading in.
   */
  private readonly shownOf = new Map<string, number>();
  private readonly fresh = new Set<string>();
  private readonly held = new Set<string>();
  private readonly fading = new Set<string>();
  private readonly endReady: (station: string) => boolean;
  /** Per station and hut: the circle round what stands there (its building's footprint, or its model), m. */
  private readonly footprints = new Map<string, { x: number; z: number; r: number }>();
  private readonly features: MapFeatures | null;
  private readonly groundAt: (x: number, z: number) => number;
  private readonly uniforms: LiftUniforms = createLiftUniforms();
  /** How the models' and the carriers' meshes are drawn (LiftViewOptions.multiDraw). */
  private readonly merge: Merge;
  private readonly staticMaterial: ReturnType<typeof createLiftMaterial>;
  private readonly carrierMaterial: ReturnType<typeof createLiftMaterial>;
  // One caster each for the models and the carriers: three culls them differently and the carriers have no instance
  // colours at first; one material between them would make each program again, keyed by the lights then (a duplicate).
  private readonly staticCasterMaterial: ReturnType<typeof createLiftCasterMaterial>;
  private readonly carrierCasterMaterial: ReturnType<typeof createLiftCasterMaterial>;
  private readonly cableMaterial = createCableMaterial();
  private cables: Mesh | null = null;
  private cableTriangles = 0;
  private statics: MergedBatchedMesh | null = null;
  private items: StaticItem[] = [];
  private readonly carriers: MergedBatchedMesh;
  /** Carrier variant name → its geometry id and triangles, its model's size across (m) and its bounds (modelBounds). */
  private readonly variants = new Map<string, { id: number; triangles: number; size: number; box: Float32Array }>();
  /** Per pool instance: which lift's carrier it shows this frame (index into the lift's carriers), or null. */
  private owners: ({ liftId: string; index: number } | null)[] = [];
  /** Per pool instance: its geometry id (to skip unchanged ones) and whether it is shown. */
  private poolGeometry: number[] = [];
  private poolShown: boolean[] = [];
  /**
   * Per lift with carriers: the lift as drawn (profile.ts drawnLift), its stations' fits, its bounds (centre and
   * radius, m), its carriers' variants and body colour.
   */
  private readonly reach: { id: string; lift: Lift; fits: StationFit[]; cx: number; cy: number; cz: number; r: number; body: number;
    seed: number; variant: Partial<Record<CarrierKind, string>>; ready: boolean;
    /** The size across of its biggest carrier (its variants'), m; −1 until first needed. */
    biggest: number }[] = [];
  /** Every lift is fitted and placed (or none can be). */
  private done = false;
  /** The huts' tops as drawn, by poi id, once they are placed (hutsPlaced). */
  private readonly tops = new Map<string, number>();
  private hutsPlaced = false;
  private readonly meta: MapMeta | undefined;
  /** The static models' shapes by key, made once; their geometry ids in the mesh, and its vertices used and room. */
  private readonly shapes = new Map<string, ModelData>();
  private readonly staticIds = new Map<string, number>();
  private staticVertices = { used: 0, max: 0 };
  private cableBuffers: CableBuffers | null = null;
  /** Reads of the ground by the lifts' fit (a slice's work), and the ground so counted. */
  private reads = 0;
  /** The terrain as drawn round the stations (drawnGround.ts patchGround; NaN elsewhere), once the tiles are in. */
  private drawn: (x: number, z: number) => number = () => NaN;
  private readonly counted = (x: number, z: number): number => {
    this.reads++;
    return this.groundAt(x, z);
  };
  /** What the stats list, made as the lifts are placed. */
  private lists: Pick<LiftStats, 'chalets' | 'stations' | 'crowded' | 'fits' | 'clipped' | 'unfit' | 'build'> = {
    chalets: [], stations: [], crowded: [], fits: [], clipped: [], unfit: [],
    build: { mode: '', fallback: '', tiles: { tiles: 0, maxInFlight: 0, firstAt: NaN }, lifts: 0, of: 0, startMs: 0, tasks: 0, maxPieces: 0, maxTaskMs: 0, maxPieceMs: 0, slices: 0, steps: 0, maxSteps: 0, maxReads: 0, maxSliceMs: 0,
      workerMs: 0, ms: 0 },
  };
  private readonly frame: LiftFrame = { triangles: 0, pending: true, animating: false, changed: false, changing: false };
  /** Something new to show since the last frame (changed); and who to tell (LiftViewOptions.requestFrame). */
  private news = false;
  private readonly requestFrame: () => void;
  private readonly last: LiftStats = { models: 0, modelsDrawn: 0, carriers: 0, carriersInView: 0, triangles: 0, cableTriangles: 0,
    shadowTriangles: 0, chalets: [], stations: [], crowded: [], fits: [], clipped: [], unfit: [], build: this.lists.build,
    pending: true, animating: false, held: [], fading: [], heldCarriers: 0, clock: 0, runs: {} };

  constructor(features: MapFeatures | null, quality: Quality, opts: LiftViewOptions) {
    this.features = features;
    this.requestFrame = opts.requestFrame ?? (() => {});
    this.endReady = opts.endReady ?? (() => true);
    this.groundAt = opts.groundAt;
    this.meta = opts.meta;
    this.merge = (opts.multiDraw ?? true) ? null : 'ordered';
    const merged = this.merge !== null;
    this.staticMaterial = createLiftMaterial('static', this.uniforms, merged);
    this.carrierMaterial = createLiftMaterial('carriers', this.uniforms, merged);
    this.staticCasterMaterial = createLiftCasterMaterial(merged);
    this.carrierCasterMaterial = createLiftCasterMaterial(merged);
    this.object.name = 'lifts';
    this.object.matrixAutoUpdate = false;

    // Carriers: every variant's geometry, a pool of instances.
    const models = CARRIER_VARIANTS.map((v) => ({ v, m: carrierModel(v, HANGER[variantKind(v)]) }));
    const vertices = models.reduce((n, { m }) => n + m.position.length / 3, 0);
    this.carriers = new MergedBatchedMesh(POOL_START, merged ? MERGED_CARRIER_VERTICES : vertices, 0, this.carrierMaterial, emptyModel(), this.merge);
    this.carriers.name = 'lift-carriers';
    this.carriers.matrixAutoUpdate = false;
    this.carriers.frustumCulled = false;
    this.carriers.receiveShadow = true;
    this.carriers.castShadow = quality !== 'low';
    this.carriers.customDepthMaterial = this.carrierCasterMaterial;
    for (const { v, m } of models) {
      const g = geometryOf(m);
      this.variants.set(v, { id: this.carriers.addGeometry(g), triangles: m.triangles, size: 2 * m.width, box: modelBounds(m) });
      g.dispose();
    }
    this.object.add(this.carriers);

    if (!features) {
      this.done = true;
      this.hutsPlaced = true;
      return;
    }
    this.lists.build.of = features.lifts.length;
    for (const lift of features.lifts) {
      this.lifts.set(lift.id, { lift, pylons: [], stations: [null, null], belt: null, track: [] });
      this.runs.set(lift.id, new LiftRun(lift));
      const kinds = new Set<CarrierKind>();
      forEachCarrier(lift, 0, (_i, _x, _y, _z, _yaw, k) => kinds.add(k));
      if (kinds.size === 0) continue;
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const s of lift.supports) {
        x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); z0 = Math.min(z0, s.z); z1 = Math.max(z1, s.z);
        y0 = Math.min(y0, s.groundY); y1 = Math.max(y1, s.topY);
      }
      const variant: Partial<Record<CarrierKind, string>> = {};
      for (const k of kinds) variant[k] = carrierVariant(k, lift.occupancy, lift.type);
      const seed = seedOf(lift.id);
      this.reach.push({ id: lift.id, lift, fits: [], cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, cz: (z0 + z1) / 2,
        r: Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2 + 10, body: seed % BODY_COLOURS.length, seed, variant, ready: false, biggest: -1 });
    }
    for (const poi of features.pois) this.huts.set(poi.id, { poi, instance: null });
    const patches = this.patches(opts);
    (opts.loadIndex ?? (() => loadBuildingIndex()))().then(async (index) => {
      const [{ houses, neighbours, boxes, hutTops }, near] = await Promise.all([this.survey(index, opts), patches]);
      this.build(new Set(Object.keys(index.matches)), houses, neighbours, boxes, near, opts, hutTops);
    }, async (e: unknown) => {
      console.warn(`Lift stations and huts are drawn without their buildings' matches: ${(e as Error).message}`);
      this.build(new Set(), new Map(), new Map(), null, await patches, opts, new Map());
    });
  }

  setQuality(q: Quality): void {
    this.carriers.castShadow = q !== 'low';
  }

  /** The meshes that cast shadows at a quality (its programs made before the quality is drawn: App.setQuality). */
  castersAt(q: Quality): Mesh[] {
    return q === 'low' ? [] : [this.carriers as unknown as Mesh];
  }

  stats(): LiftStats {
    const st = this.last;
    st.runs = {};
    for (const [id, r] of this.statusRuns) {
      st.runs[id] = { shown: r.shown, speed: r.speed, presence: r.presence, cable: r.cable, time: r.time(this.lastClock) };
    }
    return st;
  }

  /** What the resort's status shows a lift as (live/statusLayer.ts); drawn so from the next frame on (the caller asks
   *  for it), easing there. */
  setShown(liftId: string, shown: Shown): void {
    const r = this.runs.get(liftId);
    if (!r) return;
    r.set(shown);
    this.statusRuns.set(liftId, r);
  }

  /**
   * Whether the huts are placed (with their chalets, or in their buildings): from then on hutTop answers. True at once
   * without features.
   */
  get hutsKnown(): boolean {
    return this.hutsPlaced;
  }

  /** The height of a hut's top as drawn, m: its chalet's chimney or its building's highest point; null where neither is drawn. */
  hutTop(id: string): number | null {
    return this.tops.get(id) ?? null;
  }

  /** Whether every lift is placed (drawn, or listed as not drawn): from then on liftDrawn answers. */
  get liftsKnown(): boolean {
    return this.done;
  }

  /** Whether a lift is drawn (once liftsKnown): false for a lift left out (LiftStats.unfit). */
  liftDrawn(id: string): boolean {
    return !this.lists.unfit.some((u) => u.lift === id);
  }

  /**
   * The circle round what stands at a station or hut (its id): its building's footprint where it has one, else its
   * station model or chalet, m; null where nothing is known of it (yet).
   */
  footprintOf(id: string): { x: number; z: number; r: number } | null {
    return this.footprints.get(id) ?? null;
  }

  /**
   * Draws a lift's cables in the pick colour (liftMaterial.ts), or none (null); from the next frame on. Its cables are
   * drawn so only as far as they are shown: a held lift's not at all. A closed lift's are at full strength meanwhile.
   */
  highlight(liftId: string | null): void {
    this.pickedLift = liftId;
    const [a, b] = (liftId !== null ? this.cableRanges.get(liftId) : undefined) ?? [0, 0];
    (this.cableMaterial.uniforms.uPicked.value as Vector2).set(a, b);
  }

  /**
   * The lines of the lifts that may be picked now (cableLines, for pick.ts): every lift drawn but those whose cables are
   * held back, not yet drawn (placed since the last frame) or not yet half faded in. The map itself where none is left
   * out (no copy).
   */
  pickLines(): Map<string, Float32Array> {
    let out: Map<string, Float32Array> | null = null;
    for (const [id, shown] of this.shownOf) {
      if (!this.held.has(id) && !this.fresh.has(id) && shown >= 0.5) continue;
      out ??= new Map(this.cableLines);
      out.delete(id);
    }
    return out ?? this.cableLines;
  }

  /** Which lift's carrier a carrier instance showed in the last frame, or null. */
  carrierOwner(instance: number): { liftId: string; index: number } | null {
    return this.owners[instance] ?? null;
  }

  // ------------------------------------------------------------------ building

  /** The lift's carriers' shapes (every kind it has). */
  private shapesOf(id: string): CarrierShape[] {
    const r = this.reach.find((q) => q.id === id);
    const carriers: CarrierShape[] = [];
    for (const [k, v] of Object.entries(r?.variant ?? {})) carriers.push({ kind: k as CarrierKind, hanger: HANGER[k as CarrierKind], box: this.variants.get(v!)!.box });
    return carriers;
  }

  /** The terrain as drawn round every station (drawnGround.ts); none without the terrain's tiles, or where they fail. */
  private async patches(opts: LiftViewOptions): Promise<GroundPatch[]> {
    if (!opts.terrain || !this.meta) return [];
    const points = this.features!.lifts.flatMap((l) => [l.supports[0], l.supports[l.supports.length - 1]]);
    try {
      // Not before the map's first frame (and its own tiles) is in; then in a task of its own, after that frame's
      // waiters.
      await opts.tilesAfter;
      await new Promise((r) => setTimeout(r, 0));
      return await loadStationPatches(this.meta, opts.terrain, points, opts.loadTile ?? ((l, x, z) => fetchTerrainTile(l, x, z)),
        this.lists.build.tiles);
    } catch (e) {
      console.warn(`Lift stations are fitted without the terrain as drawn: ${(e as Error).message}`);
      return [];
    }
  }

  /**
   * The buildings the lifts need from the chunks: the matched stations' shapes (by station id), the footprints of
   * every building near a station or hut without a match (null without the map's size), and the matched huts' buildings'
   * tops (by poi id: the huts' labels stand over them). A chunk that fails to load leaves its buildings out.
   */
  private async survey(index: BuildingIndex, opts: LiftViewOptions): Promise<{ houses: Map<string, HouseShape>;
    neighbours: Map<string, HouseShape[]>; boxes: Float32Array[] | null; hutTops: Map<string, number> }> {
    const features = this.features!;
    const want = new Map<string, Map<number, string[]>>();
    // The matched huts' buildings, for their tops (the labels stand over them).
    const hutWant = new Map<string, Map<number, string[]>>();
    const wanted = (into: Map<string, Map<number, string[]>>, id: string) => {
      const m = index.matches[id];
      if (!m) return;
      let byBuilding = into.get(m.chunk);
      if (!byBuilding) into.set(m.chunk, (byBuilding = new Map()));
      byBuilding.set(m.index, [...(byBuilding.get(m.index) ?? []), id]);
    };
    for (const lift of features.lifts) for (const id of lift.stationIds) wanted(want, id);
    for (const poi of features.pois) wanted(hutWant, poi.id);
    const keys = new Set([...want.keys(), ...hutWant.keys()]);
    const near = new Set<string>();
    if (opts.meta) {
      const have = new Set(index.chunks.map((c) => c.key));
      const cx = -(opts.meta.W * opts.meta.mPerPx) / 2;
      const cz = -(opts.meta.H * opts.meta.mPerPx) / 2;
      const around = (x: number, z: number) => {
        const r = CROWD_M.chalet + 20 + CHUNK_REACH_M;
        for (let tx = Math.floor((x - r - cx) / CHUNK_SIZE); tx <= Math.floor((x + r - cx) / CHUNK_SIZE); tx++) {
          for (let tz = Math.floor((z - r - cz) / CHUNK_SIZE); tz <= Math.floor((z + r - cz) / CHUNK_SIZE); tz++) {
            const key = `${tx}_${tz}`;
            if (have.has(key)) near.add(key);
          }
        }
      };
      for (const lift of features.lifts) {
        lift.stationIds.forEach((id, end) => {
          const s = lift.supports[end === 0 ? 0 : lift.supports.length - 1];
          if (!index.matches[id]) around(s.x, s.z);
        });
      }
      for (const poi of features.pois) if (!index.matches[poi.id]) around(poi.x, poi.z);
    }
    for (const k of near) keys.add(k);
    const load = opts.loadChunk ?? ((key: string) => fetchBuildingChunk(key));
    const chunks = await Promise.all([...keys].map((key) => load(key).catch((e: unknown) => {
      console.warn(`Lifts: building chunk ${key} not loaded: ${(e as Error).message}`);
      return null;
    })));
    const houses = new Map<string, HouseShape>();
    const neighbours = new Map<string, HouseShape[]>();
    const points = new Map<string, { x: number; z: number }>();
    for (const lift of features.lifts) lift.stationIds.forEach((id, end) => points.set(id, lift.supports[end === 0 ? 0 : lift.supports.length - 1]));
    const boxes: Float32Array[] = [];
    const hutTops = new Map<string, number>();
    [...keys].forEach((key, k) => {
      const chunk = chunks[k];
      if (!chunk) return;
      const byBuilding = want.get(key);
      if (byBuilding) {
        for (const [b, shape] of housesOf(chunk.near, byBuilding.keys())) {
          for (const id of byBuilding.get(b)!) {
            houses.set(id, shape);
            this.footprints.set(id, circleOf(shape.box[0], shape.box[1], shape.box[2], shape.box[3]));
            const p = points.get(id)!;
            neighbours.set(id, neighboursOf(chunk.near, b, p.x, p.z, NEIGHBOUR_M));
          }
        }
      }
      if (near.has(key)) boxes.push(boxesOf(chunk.near));
      const huts = hutWant.get(key);
      if (huts) {
        for (const [b, top] of topsOf(chunk.near, huts.keys())) for (const id of huts.get(b)!) hutTops.set(id, top);
        const all = boxesOf(chunk.near);
        for (let q = 0; q + 4 < all.length; q += 5) {
          for (const id of huts.get(all[q]) ?? []) this.footprints.set(id, circleOf(all[q + 1], all[q + 2], all[q + 3], all[q + 4]));
        }
      }
    });
    return { houses, neighbours, boxes: opts.meta ? boxes : null, hutTops };
  }

  /**
   * Everything placed once the matches are in (matched: the ids with a building; houses: their shapes, by station id;
   * neighbours: the other buildings near each; boxes: the footprints round the stations and huts without one). The
   * huts' chalets first; then each lift fitted to its stations' buildings and its heights corrected (profile.ts
   * drawnLift): in the lifts' worker (liftWorker.ts) where there is one, else on the page in slices off the frame loop
   * (run). As each lift comes back, a task of its own makes its cables and models and adds them to the meshes (addLift):
   * it appears whole, cables, models and carriers. A lift whose station model cannot be drawn within its limits
   * (profile.ts stationOverLimits) is not drawn at all; the stats list it.
   */
  private build(matched: Set<string>, houses: Map<string, HouseShape>, neighbours: Map<string, HouseShape[]>,
    boxes: Float32Array[] | null, patches: GroundPatch[], opts: LiftViewOptions, hutTops: Map<string, number>): void {
    const b = this.lists.build;
    this.drawn = patchGround(patches);
    const t0 = performance.now();
    const crowdedAt = (x: number, z: number, r: number, margin: number) => boxes !== null && boxes.some((q) => crowded(x, z, r, q, margin));
    const tasks = new Tasks(b);
    tasks.push(() => {
      const huts = this.hutItems(matched, crowdedAt);
      this.addItems(huts.items);
      this.lists.chalets = huts.items.map((i) => i.owner);
      this.lists.crowded.push(...huts.crowded);
      for (const [id, top] of hutTops) if (matched.has(id)) this.tops.set(id, top);
      for (const i of huts.items) this.tops.set(i.owner, i.groundY + topOf(i.m));
      this.hutsPlaced = true;
      this.shown();
    });
    // The lifts to fit, made in a piece of work of their own (they are read only from the pieces after it).
    let jobs: FitJob[] = [];
    tasks.push(() => {
      jobs = this.features!.lifts.map((lift) => {
        // Its carriers' shapes, its stations' buildings and their neighbours, and where the map's edge cuts it.
        const carriers = this.shapesOf(lift.id);
        const edges = clippedEnds(lift, this.meta);
        if (edges[0] || edges[1]) this.lists.clipped.push(lift.id);
        return { lift, houses: lift.stationIds.map((id) => (matched.has(id) ? houses.get(id) ?? null : null)),
          others: lift.stationIds.map((id) => neighbours.get(id) ?? []), carriers, edges };
      });
    });
    const placed = new Set<number>();
    const finish = () => {
      b.ms = performance.now() - t0;
      this.done = true;
      this.shown();
    };
    const place = (index: number, shown: Lift, fits: StationFit[]) => {
      placed.add(index);
      for (const piece of this.addLift(matched, shown, fits, crowdedAt)) tasks.push(piece);
    };
    // On the page, in slices: what the worker has not sent back.
    const onPage = () => {
      b.mode = 'slices';
      const self = this;
      this.run(tasks, (function* (): Generator<'place' | void, void, void> {
        for (const [index, job] of jobs.entries()) {
          if (placed.has(index)) continue;
          const { lift: shown, fits } = yield* drawnSteps(job.lift, job.houses, self.counted, job.carriers, job.others, job.edges, self.drawn);
          yield 'place';
          place(index, shown, fits);
        }
      })(), finish);
    };
    let worker: Worker | null = null;
    try {
      if (opts.logic && this.meta && typeof Worker !== 'undefined') {
        worker = (opts.makeWorker ?? (() => new Worker(new URL('./liftWorker.ts', import.meta.url), { type: 'module' })))();
      }
    } catch (e) {
      console.warn(`Lifts: no worker (${(e as Error).message}); fitting them on the page`);
    }
    if (!worker) {
      b.fallback = 'refused';
      onPage();
      b.startMs = performance.now() - t0;
      return;
    }
    b.mode = 'worker';
    const w = worker;
    // Once the worker is done, has failed or has been given up on, nothing more comes from it.
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const giveUp = (why: string, fallback: 'failed' | 'silent') => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      w.terminate();
      console.warn(`Lifts: the worker ${why}; fitting the rest on the page`);
      b.fallback = fallback;
      tasks.push(onPage);
    };
    // A worker that falls silent for WORKER_SILENCE_MS (from the hand-over, or from its last answer) is given up on.
    const listen = () => {
      clearTimeout(timer);
      timer = setTimeout(() => giveUp(`did not answer in ${WORKER_SILENCE_MS / 1000} s`, 'silent'), WORKER_SILENCE_MS);
    };
    w.onmessage = (e: MessageEvent<FitReply>) => {
      if (over) return;
      const r = e.data;
      if ('index' in r) {
        listen();
        const job = jobs[r.index];
        const fits: StationFit[] = r.fits.map((f) => ({ ...f, house: f.house ? job.houses[f.end] : null }));
        place(r.index, r.lift, fits);
      } else if ('done' in r) {
        over = true;
        clearTimeout(timer);
        w.terminate();
        b.workerMs = r.ms;
        tasks.push(finish);
      } else giveUp(`failed (${r.error})`, 'failed');
    };
    w.onerror = (e) => {
      e.preventDefault();
      giveUp(`failed (${e.message})`, 'failed');
    };
    // The ground goes as each lift's window of the logic grid, handed over (not copied): a piece of work of its own.
    tasks.push(() => {
      const windows = groundWindows(this.meta!, opts.logic!, jobs.map((j) => j.lift));
      w.postMessage({ meta: this.meta!, windows, patches, jobs } satisfies FitRequest, windows.map((g) => g.data.buffer));
      listen();
    });
    b.startMs = performance.now() - t0;
  }

  /**
   * Runs the steps in slices off the frame loop (pieces of the tasks'), and then `then`. A slice ends after SLICE.ms,
   * SLICE.steps steps or SLICE.reads reads of the ground, whichever comes first; at a 'place' (the next step queues
   * the pieces that add a lift, ahead of the next slice).
   */
  private run(tasks: Tasks, steps: Generator<'place' | void, void, void>, then: () => void): void {
    const b = this.lists.build;
    let placeNext = false;
    const slice = () => {
      const start = performance.now();
      const reads = this.reads;
      let n = 0;
      let done = false;
      if (placeNext) {
        placeNext = false;
        done = steps.next().done === true;
      } else {
        for (;;) {
          const r = steps.next();
          if (r.done) {
            done = true;
            break;
          }
          if (r.value === 'place') {
            placeNext = true;
            break;
          }
          n++;
          if (n >= SLICE.steps || this.reads - reads >= SLICE.reads || performance.now() - start >= SLICE.ms) break;
        }
        b.slices++;
        b.steps += n;
        b.maxSteps = Math.max(b.maxSteps, n);
        b.maxReads = Math.max(b.maxReads, this.reads - reads);
        b.maxSliceMs = Math.max(b.maxSliceMs, performance.now() - start);
      }
      tasks.push(done ? then : slice);
    };
    tasks.push(slice);
  }

  /**
   * The pieces of work that add a lift to the meshes (shown: as drawn; fits: its stations' fits): its static models
   * made, its cables made, then both added to the meshes and its carriers drawn from then on (the lift appears whole);
   * or, where a station model of it would be over its limits, it listed as not drawn.
   */
  private addLift(matched: Set<string>, shown: Lift, fits: StationFit[],
    crowdedAt: (x: number, z: number, r: number, margin: number) => boolean): (() => void)[] {
    let made: ReturnType<LiftView['liftItems']> | null = null;
    let strips: Strips | null = null;
    return [
      () => {
        made = this.liftItems(shown, matched, fits, crowdedAt);
      },
      () => {
        if (!made!.why) strips = cablesOf(shown, fits);
      },
      () => this.placeLift(matched, shown, fits, made!, strips),
    ];
  }

  /** Adds a lift made (addLift) to the meshes, or lists it as not drawn. */
  private placeLift(matched: Set<string>, shown: Lift, fits: StationFit[],
    { items, crowded: crowdedIds, why }: ReturnType<LiftView['liftItems']>, strips: Strips | null): void {
    if (why || !strips) {
      this.lists.unfit.push({ lift: shown.id, why: why ?? '' });
      console.warn(`Lifts: ${shown.name} (${shown.id}) is not drawn: ${why}`);
      return;
    }
    const first = this.cableBuffers?.vertices ?? 0;
    this.appendCables(strips);
    this.cableRanges.set(shown.id, [first, this.cableBuffers?.vertices ?? first]);
    if ((this.cableBuffers?.vertices ?? first) > first) {
      this.cableEnds.set(shown.id, { stations: shown.stationIds, reach: CABLE[shown.type].fade[1], spheres: lineSpheres(strips.line), strength: 1 });
      this.shownOf.set(shown.id, 1);
      this.fresh.add(shown.id);
    }
    this.cableLines.set(shown.id, new Float32Array(strips.line.length > 0 ? strips.line
      : shown.supports.flatMap((p) => [p.x, p.groundY + GROUND_LINE_M, p.z])));
    this.addItems(items);
    for (const it of items) if (it.role === 'station') this.lists.stations.push(it.stationId!);
    this.lists.crowded.push(...crowdedIds);
    fits.forEach((f, end) => {
      if (matched.has(shown.stationIds[end])) {
        this.lists.fits.push({ station: shown.stationIds[end], inside: f.inside, beside: f.beside, overTop: f.entryY - f.houseTopY });
      }
    });
    const r = this.reach.find((q) => q.id === shown.id);
    if (r) {
      r.fits = fits;
      r.lift = shown;
      // Its bounds, round its stations as drawn.
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const s of shown.supports) {
        x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); z0 = Math.min(z0, s.z); z1 = Math.max(z1, s.z);
        y0 = Math.min(y0, s.groundY); y1 = Math.max(y1, s.topY);
      }
      r.cx = (x0 + x1) / 2; r.cy = (y0 + y1) / 2; r.cz = (z0 + z1) / 2;
      r.r = Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2 + 10;
      r.ready = true;
    }
    this.lists.build.lifts++;
    this.shown();
  }

  /** Something new is in the meshes, or the lifts are all in: the next frame shows it (and is asked for). */
  private shown(): void {
    this.news = true;
    this.requestFrame();
  }

  /**
   * Holds back each lift whose end has a building of the map not in yet (endReady), and lets it go once both are. Only
   * a lift not on screen now or in the last frame (seen), one placed since then (not drawn yet), or any in a frame the
   * eye jumped (the whole picture changes) is held: one that stays on screen stays drawn, whatever arrives at the view's
   * edge. A
   * lift's cables are shown (aCable.w, which its carriers, pylons and station models follow) from 0 to 1: 0 from the
   * first frame held (no frame shows the lift ahead of the building); let go, they go up to 1 by step (dt over FADE_S)
   * a frame, as the buildings fade in. A lift placed since the last frame and not held is shown at once. On screen:
   * drawn, a piece of its cables in the view (view, eye) within its reach. Returns whether any is still fading in (the
   * next frame differs). Written with it: the cable's strength by the lift's status (liftRun.ts).
   */
  private holdCables(step: number, jumped: boolean, view: Frustum, eye: Vector3): boolean {
    const buf = this.cableBuffers;
    if (!buf) return false;
    const cable = buf.geometry.getAttribute('aCable') as BufferAttribute;
    let changing = false;
    for (const [id, ends] of this.cableEnds) {
      const { stations, reach, spheres } = ends;
      const due = !this.endReady(stations[0]) || !this.endReady(stations[1]);
      const visible = this.shownOf.get(id)! > 0 && onScreen(spheres, reach, view, eye);
      const hold = due && (jumped || this.held.has(id) || this.fresh.has(id) || !this.seen.has(id) || !visible);
      if (hold) this.held.add(id);
      else this.held.delete(id);
      const was = this.shownOf.get(id)!;
      const to = hold ? 0 : 1;
      const now = hold || this.fresh.has(id) ? to : Math.min(1, was + step);
      if (now !== to) changing = true;
      if (now > 0 && now < 1) this.fading.add(id);
      else this.fading.delete(id);
      if (now > 0 && visible) this.seen.add(id);
      else this.seen.delete(id);
      if (now !== was) this.shownOf.set(id, now);
      const strength = now * (id === this.pickedLift ? 1 : this.runs.get(id)!.cable);
      if (strength === ends.strength) continue;
      ends.strength = strength;
      const [a, b] = this.cableRanges.get(id)!;
      for (let v = a; v < b; v++) buf.cable[4 * v + 3] = strength;
      cable.addUpdateRange(4 * a, 4 * (b - a));
      cable.needsUpdate = true;
    }
    this.fresh.clear();
    return changing;
  }

  /** Appends a lift's cables to the one strip mesh (its buffers grow by doubling; only what is added is uploaded). */
  private appendCables(c: Strips): void {
    const add = c.pos.length / 3;
    if (add === 0) return;
    let buf = this.cableBuffers;
    if (!buf || buf.vertices + add > buf.pos.length / 3 || buf.indices + c.index.length > buf.index.length) {
      const vertices = Math.max(2 * (buf ? buf.pos.length / 3 : 0), (buf?.vertices ?? 0) + add, 4096);
      const indices = Math.max(2 * (buf ? buf.index.length : 0), (buf?.indices ?? 0) + c.index.length, 6144);
      const next: CableBuffers = {
        pos: new Float32Array(3 * vertices), prev: new Float32Array(3 * vertices), next: new Float32Array(3 * vertices),
        side: new Float32Array(vertices), cable: new Float32Array(4 * vertices), index: new Uint32Array(indices),
        vertices: buf?.vertices ?? 0, indices: buf?.indices ?? 0, geometry: new BufferGeometry(),
      };
      if (buf) {
        for (const k of ['pos', 'prev', 'next', 'side', 'cable', 'index'] as const) (next[k] as Float32Array).set(buf[k] as Float32Array);
        buf.geometry.dispose();
      }
      const g = next.geometry;
      g.setAttribute('position', new BufferAttribute(next.pos, 3));
      g.setAttribute('aPrev', new BufferAttribute(next.prev, 3));
      g.setAttribute('aNext', new BufferAttribute(next.next, 3));
      g.setAttribute('aSide', new BufferAttribute(next.side, 1));
      g.setAttribute('aCable', new BufferAttribute(next.cable, 4));
      g.setIndex(new BufferAttribute(next.index, 1));
      if (!this.cables) {
        const mesh = new Mesh(g, this.cableMaterial);
        mesh.name = 'lift-cables';
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        // After the models and carriers: blended over them.
        mesh.renderOrder = 1;
        this.cables = mesh;
        this.object.add(mesh);
      } else this.cables.geometry = g;
      this.cableBuffers = buf = next;
    } else {
      // Only what is added goes up to the graphics chip. The range is added to those not yet uploaded (several lifts
      // can come in between two frames); three.js uploads them all at the next frame, then clears them.
      const g = buf.geometry;
      for (const [name, size] of [['position', 3], ['aPrev', 3], ['aNext', 3], ['aSide', 1], ['aCable', 4]] as const) {
        const a = g.getAttribute(name) as BufferAttribute;
        a.addUpdateRange(buf.vertices * size, add * size);
        a.needsUpdate = true;
      }
      const ix = g.getIndex()!;
      ix.addUpdateRange(buf.indices, c.index.length);
      ix.needsUpdate = true;
    }
    const v = buf.vertices;
    buf.pos.set(c.pos, 3 * v);
    buf.prev.set(c.prev, 3 * v);
    buf.next.set(c.next, 3 * v);
    buf.side.set(c.side, v);
    buf.cable.set(c.cable, 4 * v);
    for (let k = 0; k < c.index.length; k++) buf.index[buf.indices + k] = c.index[k] + v;
    buf.vertices += add;
    buf.indices += c.index.length;
    buf.geometry.setDrawRange(0, buf.indices);
    this.cableTriangles = buf.indices / 3;
  }

  /**
   * A lift's pylons and stations (fits: its stations' fits; matched: the station ids with a building; a station beside
   * its building bare, where that clears it; one crowded by a building of the map bare), its belt or its track: the
   * models, the stations drawn bare for a building close by, and why it cannot be drawn (null where it can: its station
   * models within their limits). lift: as drawn (drawnLift).
   */
  private liftItems(lift: Lift, matched: Set<string>, fits: readonly StationFit[],
    crowdedAt: (x: number, z: number, r: number, margin: number) => boolean): { items: Item[]; crowded: string[]; why: string | null } {
    const items: Item[] = [];
    const crowdedIds: string[] = [];
    const s = lift.supports;
    const last = s.length - 1;
    for (let i = 0; i <= last; i++) {
      const p = s[i];
      const h = Math.max(1, p.topY - p.groundY);
      const { dx, dz } = supportAxis(lift, i);
      if (p.kind === 'pylon' || (i > 0 && i < last)) {
        if (!pylonStyle(lift.type)) continue;
        const { key, m } = this.shape(`pylon:${lift.type}:${h.toFixed(1)}`, () => pylonModel(lift.type, h));
        items.push({ key, m, owner: lift.id, role: 'pylon', stationId: null, x: p.x, z: p.z, groundY: p.groundY,
          yaw: yawOf(dx, dz), foot: [p.x, p.z], size: 2 * m.width, fade: 'thin', seed: 0 });
        continue;
      }
      const stationId = lift.stationIds[i === 0 ? 0 : 1];
      const end = i === 0 ? 0 : 1;
      const fit = fits[end];
      const own = matched.has(stationId) && fit.house !== null;
      const crowdedHere = !own && crowdedAt(p.x, p.z, stationModel(lift.type, h).width, CROWD_M.station);
      const { model: drawn, need } = stationModelFor(lift, end, fits, own, crowdedHere, this.shapesOf(lift.id), this.drawn);
      if (!drawn) continue;
      const why = stationOverLimits(lift.type, p.topY - p.groundY, drawn, need);
      if (why) return { items: [], crowded: [], why: `${end === 0 ? 'bottom' : 'top'} station: ${why}` };
      const bare = drawn === 'bare';
      // Listed as crowded only where a building near made it bare (not the terrain).
      if (!own && bare && crowdedHere) crowdedIds.push(stationId);
      // +z into the line: uphill at the bottom station, downhill at the top one.
      const into = i === 0 ? 1 : -1;
      const { key, m } = this.shape(`station:${lift.type}:${h.toFixed(1)}:${bare ? 'bare' : 'full'}`, () => stationModel(lift.type, h, bare));
      const r = m.width;
      const foot = [p.x, p.z];
      for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) foot.push(p.x + u * r * 0.8 * dz + v * r * 0.8 * dx, p.z - u * r * 0.8 * dx + v * r * 0.8 * dz);
      items.push({ key, m, owner: lift.id, role: 'station', stationId, x: p.x, z: p.z, groundY: p.groundY,
        yaw: yawOf(into * dx, into * dz), foot, size: 2 * m.width, fade: 'building', seed: seedOf(stationId) });
    }
    if (lift.type === 'magic_carpet') {
      const a = s[0];
      const b = s[last];
      const len = Math.hypot(b.x - a.x, b.z - a.z);
      const n = Math.max(1, Math.ceil(len / 4));
      const heights: number[] = [];
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const g = this.groundAt(a.x + t * (b.x - a.x), a.z + t * (b.z - a.z));
        heights.push((Number.isFinite(g) ? g : a.groundY + t * (b.groundY - a.groundY)) - a.groundY);
      }
      const key = `belt:${lift.id}`;
      const { m } = this.shape(key, () => beltModel(heights, len / n));
      items.push({ key, m, owner: lift.id, role: 'belt', stationId: null, x: a.x, z: a.z, groundY: a.groundY,
        yaw: yawOf(b.x - a.x, b.z - a.z), foot: [a.x, a.z, b.x, b.z], size: 2 * m.width, fade: 'thin', seed: 0 });
    }
    if (lift.type === 'funicular') {
      // The track on the true ground, in pieces: the line of the cars on side +1, and the other car's side of the
      // passing loop where it leaves that line.
      const one = funicularPath(lift, 1);
      const other = funicularPath(lift, -1);
      const apart = (k: number) => Math.hypot(one[k] - other[k], one[k + 2] - other[k + 2]) > 0.05;
      let first = -1;
      let lastApart = -1;
      for (let k = 0; k < other.length; k += 3) {
        if (!apart(k)) continue;
        if (first < 0) first = k;
        lastApart = k;
      }
      const pieces: number[][] = [one];
      if (first >= 0) pieces.push(other.slice(Math.max(first - 3, 0), Math.min(lastApart + 6, other.length)));
      for (const [p, path] of pieces.entries()) {
        for (let k0 = 0; k0 + 3 < path.length; k0 += 3 * (TRACK_PIECE - 1)) {
          const k1 = Math.min(path.length, k0 + 3 * TRACK_PIECE);
          const ox = path[k0];
          const oz = path[k0 + 2];
          const g0 = this.groundAt(ox, oz);
          const oy = Number.isFinite(g0) ? g0 : path[k0 + 1] - RAIL_M;
          const pts: number[] = [];
          for (let k = k0; k < k1; k += 3) {
            const g = this.groundAt(path[k], path[k + 2]);
            pts.push(path[k] - ox, (Number.isFinite(g) ? g : path[k + 1] - RAIL_M) - oy, path[k + 2] - oz);
          }
          const key = `track:${lift.id}:${p}:${k0}`;
          const { m } = this.shape(key, () => trackModel(pts, TRACK_HALF_WIDTH, RAIL_M));
          items.push({ key, m, owner: lift.id, role: 'track', stationId: null, x: ox, z: oz, groundY: oy, yaw: 0,
            foot: [ox, oz, path[k1 - 3], path[k1 - 1]], size: 2 * m.width, fade: 'thin', seed: 0 });
        }
      }
    }
    return { items, crowded: crowdedIds, why: null };
  }

  /** The chalets of the huts and restaurants without a building (matched), but those crowded by one (listed). */
  private hutItems(matched: Set<string>, crowdedAt: (x: number, z: number, r: number, margin: number) => boolean): { items: Item[]; crowded: string[] } {
    const items: Item[] = [];
    const crowdedIds: string[] = [];
    for (const poi of this.features!.pois) {
      if (matched.has(poi.id)) continue;
      const kind = poi.kind as HutKind;
      const { hx: fx, hz: fz } = chaletFootprint(kind);
      if (crowdedAt(poi.x, poi.z, Math.hypot(fx, fz), CROWD_M.chalet)) {
        crowdedIds.push(poi.id);
        continue;
      }
      const { key, m } = this.shape(`chalet:${kind}`, () => chaletModel(kind));
      // Gable downhill: +z down the fall line of the true ground.
      const e = 8;
      const gx = this.groundAt(poi.x + e, poi.z) - this.groundAt(poi.x - e, poi.z);
      const gz = this.groundAt(poi.x, poi.z + e) - this.groundAt(poi.x, poi.z - e);
      const seed = seedOf(poi.id);
      const yaw = Number.isFinite(gx) && Number.isFinite(gz) && Math.hypot(gx, gz) > 0.05 ? yawOf(-gx, -gz) : (seed / 4096) * 2 * Math.PI;
      const { hx, hz } = chaletFootprint(kind);
      const c = Math.cos(yaw);
      const sn = Math.sin(yaw);
      const foot = [poi.x, poi.z];
      for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) foot.push(poi.x + u * hx * c + v * hz * sn, poi.z - u * hx * sn + v * hz * c);
      items.push({ key, m, owner: poi.id, role: 'chalet', stationId: null, x: poi.x, z: poi.z, groundY: poi.y, yaw, foot,
        size: 2 * Math.max(hx, hz), fade: 'building', seed });
    }
    return { items, crowded: crowdedIds };
  }

  /** A model by its key, made once. */
  private shape(key: string, make: () => ModelData): { key: string; m: ModelData } {
    let m = this.shapes.get(key);
    if (!m) this.shapes.set(key, (m = make()));
    return { key, m };
  }

  /** Adds static models to the one mesh (pylons, stations, belts, tracks and chalets); it grows by doubling. */
  private addItems(items: readonly Item[]): void {
    if (items.length === 0) return;
    let mesh = this.statics;
    if (!mesh) {
      mesh = new MergedBatchedMesh(Math.max(256, items.length), 65536, 0, this.staticMaterial, emptyModel(), this.merge);
      mesh.name = 'lift-models';
      mesh.matrixAutoUpdate = false;
      mesh.frustumCulled = false;
      mesh.receiveShadow = true;
      mesh.castShadow = true;
      mesh.customDepthMaterial = this.staticCasterMaterial;
      this.statics = mesh;
      this.staticVertices = { used: 0, max: 65536 };
      this.object.add(mesh);
    }
    for (const it of items) {
      if (this.staticIds.has(it.key)) continue;
      const m = this.shapes.get(it.key)!;
      const n = m.position.length / 3;
      const sv = this.staticVertices;
      if (sv.used + n > sv.max) {
        sv.max = Math.max(2 * sv.max, sv.used + n);
        mesh.setGeometrySize(sv.max, 0);
      }
      const g = geometryOf(m);
      // Room in its bounds for the foot sinking to the drawn ground.
      g.boundingSphere!.radius += 30;
      this.staticIds.set(it.key, mesh.addGeometry(g));
      g.dispose();
      sv.used += n;
    }
    for (const it of items) {
      if (mesh.instanceCount >= mesh.maxInstanceCount) mesh.setInstanceCount(2 * mesh.maxInstanceCount);
      const id = this.staticIds.get(it.key)!;
      const instance = mesh.addInstance(id);
      _m.makeRotationY(it.yaw).setPosition(it.x, it.groundY, it.z);
      mesh.setMatrixAt(instance, _m);
      mesh.setColorAt(instance, _c.set(0, 0, it.seed, it.seed % BODY_COLOURS.length));
      mesh.setVisibleAt(instance, false);
      const sphere = mesh.getBoundingSphereAt(id, new Sphere())!.applyMatrix4(_m);
      const { key: _k, m, ...rest } = it;
      this.items.push({ ...rest, instance, sphere, triangles: m.triangles, alpha: 0, sink: 0, shown: false, tokens: null, ground: 0 });
      const rec = this.lifts.get(it.owner);
      if (rec && it.role === 'pylon') rec.pylons.push(instance);
      if (rec && it.role === 'belt') rec.belt = instance;
      if (rec && it.role === 'track') rec.track.push(instance);
      if (rec && it.role === 'station') rec.stations[it.stationId === rec.lift.stationIds[0] ? 0 : 1] = instance;
      const hut = this.huts.get(it.owner);
      if (hut && it.role === 'chalet') hut.instance = instance;
      if (it.role === 'chalet' || it.role === 'station') {
        let r = 0;
        for (let v = 0; v < m.position.length; v += 3) r = Math.max(r, Math.hypot(m.position[v], m.position[v + 2]));
        const id = it.role === 'chalet' ? it.owner : it.stationId!;
        const own = { x: it.x, z: it.z, r };
        const before = this.footprints.get(id);
        // A bare station beside its building: round both.
        this.footprints.set(id, before ? enclosing(before, own) : own);
      }
    }
  }

  // ------------------------------------------------------------------ frames

  /**
   * Places everything for this frame. camera: the view, matrices up to date; shadowCamera: the sun's, or null.
   */
  update(camera: PerspectiveCamera, shadowCamera: OrthographicCamera | null, input: LiftInput): LiftFrame {
    this.uniforms.uWindows.value = input.windows;
    (this.cableMaterial.uniforms.uResolution.value as Vector2).set(input.width, input.height);
    const eye = camera.getWorldPosition(_eye);
    const view = frustumOf(camera, _view);
    const shadow = shadowCamera ? frustumOf(shadowCamera, _shadow) : null;
    const shadowCarriers = shadow !== null && this.carriers.castShadow;
    let triangles = this.cables ? this.cableTriangles : 0;
    let shadowTriangles = 0;
    const clock = liftClock(input.timeMs);
    const easing = this.stepRuns(clock, input);
    const holding = this.holdCables(input.dt === Infinity ? 1 : Math.min(MAX_DT_S, Math.max(0, input.dt)) / FADE_S,
      input.jumped, view, eye);

    // Static models: fade, sink to the drawn ground.
    let modelsDrawn = 0;
    const mesh = this.statics;
    if (mesh) {
      for (const it of this.items) {
        const d = Math.max(1, eye.distanceTo(_s.center.set(it.x, it.groundY, it.z)));
        const px = (it.size / d) * input.pxPerRad;
        const [lo, hi] = FADE[it.fade];
        // A lift's pylons and station models are shown as far as its cables are: held back and faded in with them.
        const alpha = smooth(lo, hi, px) * (this.shownOf.get(it.owner) ?? 1);
        const shown = alpha > 0;
        if (shown !== it.shown) {
          mesh.setVisibleAt(it.instance, shown);
          it.shown = shown;
        }
        if (!shown) continue;
        // The drawn ground under its foot is read again only where it may have changed (a tile in, a change of level, a
        // fade, the morph as the eye moves: groundToken); else the sink it gave stands.
        const sink = this.footSink(it, input);
        if (Math.abs(sink - it.sink) > SINK_EPS_M || Math.abs(alpha - it.alpha) > ALPHA_EPS || (alpha === 1) !== (it.alpha === 1)) {
          it.sink = sink;
          it.alpha = alpha;
          mesh.setColorAt(it.instance, _c.set(alpha, sink, it.seed, it.seed % BODY_COLOURS.length));
        }
        modelsDrawn++;
        if (view.intersectsSphere(it.sphere)) triangles += it.triangles;
        if (shadow?.intersectsSphere(it.sphere)) {
          triangles += it.triangles;
          shadowTriangles += it.triangles;
        }
      }
    }

    // Carriers: each lift's at its own time (the lifts' clock, by its status: liftRun.ts), those big enough on screen, in
    // or near the view.
    const byHours = liftsRunning(input.wallMs ?? input.timeMs);
    let moving = false;
    let used = 0;
    let inViewCount = 0;
    let heldCarriers = 0;
    const pool = this.carriers;
    // Each lift once it is fitted to its stations' buildings and placed.
    for (const r of this.reach) {
      if (!r.ready) continue;
      // The farthest any of its carriers is drawn: where its biggest is FADE.carrier[0] pixels across.
      if (r.biggest < 0) {
        r.biggest = 0;
        for (const v of Object.values(r.variant)) r.biggest = Math.max(r.biggest, this.variants.get(v!)!.size);
      }
      const farthest = (r.biggest / FADE.carrier[0]) * input.pxPerRad;
      const ex = eye.x - r.cx, ey = eye.y - r.cy, ez = eye.z - r.cz;
      const dc = Math.sqrt(ex * ex + ey * ey + ez * ez);
      if (dc - r.r > farthest) continue;
      _s.center.set(r.cx, r.cy, r.cz);
      _s.radius = r.r + CARRIER_SHADOW_REACH_M;
      if (!view.intersectsSphere(_s)) continue;
      // Its carriers are shown as far as its cables are: held back with them, faded in with them; and none while it is
      // closed and its line is empty.
      const run = this.runs.get(r.id)!;
      if (run.presence <= 0) continue;
      const liftShown = (this.shownOf.get(r.id) ?? 1) * run.presence;
      const seenBefore = inViewCount;
      forEachCarrier(r.lift, run.time(clock), (index, x, y, z, yaw, kind) => {
        const variant = this.variants.get(r.variant[kind]!)!;
        // While it overlaps a station's building: not drawn.
        if (hiddenBy(r.fits, x, y, z, yaw, variant.box)) return;
        // A funicular's car on its track, on the true ground.
        if (kind === 'car') {
          const g = this.groundAt(x, z);
          if (Number.isFinite(g)) y = g + RAIL_M;
        }
        const cx = eye.x - x, cy = eye.y - y, cz = eye.z - z;
        const d = Math.max(1, Math.sqrt(cx * cx + cy * cy + cz * cz));
        const alpha = smooth(FADE.carrier[0], FADE.carrier[1], (variant.size / d) * input.pxPerRad);
        if (alpha <= 0) return;
        _s.center.set(x, y, z);
        _s.radius = variant.size + HANGER[kind] + CARRIER_SHADOW_REACH_M;
        if (!view.intersectsSphere(_s)) return;
        _s.radius = variant.size + HANGER[kind];
        const inView = view.intersectsSphere(_s);
        if (liftShown <= 0) {
          if (inView) heldCarriers++;
          return;
        }
        if (inView) {
          inViewCount++;
          triangles += variant.triangles;
        }
        if (shadowCarriers && shadow!.intersectsSphere(_s)) {
          triangles += variant.triangles;
          shadowTriangles += variant.triangles;
        }
        const i = this.carrierInstance(used++, variant.id);
        pool.setMatrixAt(i, _m.makeRotationY(yaw).setPosition(x, y, z));
        pool.setColorAt(i, _c.set(alpha * liftShown, run.presence - 1, (r.seed + index * 7) % 4096, r.body));
        this.owners[i] = { liftId: r.lift.id, index };
      });
      if (inViewCount > seenBefore && input.clockRuns && run.moving(byHours)) moving = true;
    }
    for (let i = used; i < this.poolShown.length; i++) {
      if (this.poolShown[i]) {
        pool.setVisibleAt(i, false);
        this.poolShown[i] = false;
      }
      this.owners[i] = null;
    }

    const pending = !this.done;
    const animating = moving;
    const changing = holding || easing;
    // Written in place: nothing is allocated per frame.
    const st = this.last;
    st.models = this.items.length;
    st.modelsDrawn = modelsDrawn;
    st.carriers = used;
    st.carriersInView = inViewCount;
    st.triangles = triangles;
    st.cableTriangles = this.cables ? this.cableTriangles : 0;
    st.shadowTriangles = shadowTriangles;
    st.chalets = this.lists.chalets;
    st.stations = this.lists.stations;
    st.crowded = this.lists.crowded;
    st.fits = this.lists.fits;
    st.clipped = this.lists.clipped;
    st.unfit = this.lists.unfit;
    st.pending = pending;
    st.animating = animating;
    if (st.held.length !== this.held.size || st.held.some((id) => !this.held.has(id))) st.held = [...this.held];
    if (st.fading.length !== this.fading.size || st.fading.some((id) => !this.fading.has(id))) st.fading = [...this.fading];
    st.heldCarriers = heldCarriers;
    st.clock = clock;
    const frame = this.frame;
    frame.triangles = this.object.visible ? triangles : 0;
    frame.pending = pending;
    frame.animating = this.object.visible && animating;
    frame.changed = this.news;
    frame.changing = this.object.visible && changing;
    this.news = false;
    return frame;
  }

  /**
   * Moves each lift on by its status (liftRun.ts), before anything of it is drawn; whether one on screen is still fading
   * (the next frame differs even while the motion is held). A funicular (cars, no cables) counts as on screen.
   */
  private stepRuns(clock: number, input: LiftInput): boolean {
    const f = this.runFrame;
    const motionS = input.timeMs / 1000;
    f.clock = clock;
    f.dClock = Number.isNaN(this.lastClock) ? 0 : clock - this.lastClock;
    f.dMotion = Number.isNaN(this.lastMotionS) ? 0 : motionS - this.lastMotionS;
    f.runs = input.clockRuns;
    f.dt = input.dt === Infinity ? Infinity : Math.min(MAX_DT_S, Math.max(0, input.dt));
    this.lastClock = clock;
    this.lastMotionS = motionS;
    let easing = false;
    for (const [id, r] of this.runs) {
      f.visible = this.seen.has(id) || (r.type === 'funicular' && this.done);
      r.step(f);
      if (r.changing) easing = true;
      else if (r.shown === 'unknown') this.statusRuns.delete(id);
    }
    return easing;
  }

  /**
   * How deep a model's foot goes to reach the lowest point of the drawn terrain under it (0 where that is not below its
   * true ground, or not known): read again only where the ground's token changed since it was last read.
   */
  private footSink(it: StaticItem, input: LiftInput): number {
    const token = input.groundToken;
    if (token) {
      let same = it.tokens !== null;
      it.tokens ??= new Float64Array(it.foot.length / 2);
      for (let k = 0; k < it.foot.length; k += 2) {
        const t = token(it.foot[k], it.foot[k + 1]);
        if (t !== it.tokens[k / 2]) {
          same = false;
          it.tokens[k / 2] = t;
        }
      }
      if (same) return it.ground;
    }
    let low = Infinity;
    for (let k = 0; k < it.foot.length; k += 2) low = Math.min(low, input.heightAt(it.foot[k], it.foot[k + 1]));
    it.ground = Number.isFinite(low) ? Math.max(0, it.groundY - low) : 0;
    return it.ground;
  }

  /** The pool's k-th instance, showing the given geometry; the pool grows (doubling) as needed. */
  private carrierInstance(k: number, geometryId: number): number {
    const pool = this.carriers;
    if (k >= this.poolGeometry.length) {
      if (pool.instanceCount >= pool.maxInstanceCount) pool.setInstanceCount(pool.maxInstanceCount * 2);
      const id = pool.addInstance(geometryId);
      this.poolGeometry[id] = geometryId;
      this.poolShown[id] = true;
      return id;
    }
    if (this.poolGeometry[k] !== geometryId) {
      pool.setGeometryIdAt(k, geometryId);
      this.poolGeometry[k] = geometryId;
    }
    if (!this.poolShown[k]) {
      pool.setVisibleAt(k, true);
      this.poolShown[k] = true;
    }
    return k;
  }
}
