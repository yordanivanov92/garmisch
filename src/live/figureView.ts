/**
 * The busyness drawn (figures.ts says where): small upright figures skiing down the pistes and standing in queues before
 * the lifts' lower stations. One instanced draw call; the figures cast no shadow (no second call).
 *
 * - Which: planFigures of the busyness hook (null: none), within the quality's figuresMax. A count that changes is
 *   reached over COUNT_RAMP_S: figures fade in or out one after another (each grows from its feet or shrinks back),
 *   never all at once. In still mode the plan shows at once.
 * - Where: skierAt and queueFigureAt at the figures' time, standing on the terrain as drawn (heightAt), sunk a little
 *   into it for the slope under their feet; none where the piste has no snow in the snow frame (snowAt), none in or
 *   within a little of a building's footprint (the buildings' boxes round the pistes and stations, from their chunks),
 *   so none skis through a station building. A queue is a snake behind its lift's lower station, on the side away from
 *   the cable or turned from it as little as needed to stay clear of buildings and on gentle ground.
 * - Size: about FIGURE_H tall, drawn larger with distance so that it stays at least MIN_CSS_PX tall on screen up to
 *   EXAGGERATE_TO_M; beyond FADE_M[0] it shrinks away, none beyond FADE_M[1].
 * - Motion: positions are a function of the motion's time (FigureInput.motionMs: the app's one clock for the carriers
 *   and the figures, live/motionClock.ts, held while the app is idle and going on from there); with a fixed time they
 *   stand, as the lifts' carriers do. `animating` asks the app for frames only while figures in view move or fade.
 */
import {
  BufferAttribute, BufferGeometry, Color, Frustum, InstancedBufferAttribute, InstancedMesh, Matrix4, MeshLambertMaterial,
  Sphere, Vector3, type PerspectiveCamera,
} from 'three';
import { CHUNK_SIZE, tileKey, type Lift, type LiftType, type MapFeatures, type MapMeta } from '../data/formats';
import { fetchBuildingChunk, loadBuildingIndex } from '../data/load';
import type { Busyness } from '../overlays/hooks';
import { QUALITY, type Quality } from '../quality';
import { boxesOf } from '../lifts/stations';
import { coverShare } from '../snow/cover';
import { bracket, sampleFrame, type SnowFrame } from '../snow/frames';
import {
  QUEUE, figureHash, pisteLines, planFigures, queueEntrance, queueFigureAt, queueIdentity, queuePlace, queueSpot, skierAt,
  type PisteLine, type XYZ,
} from './figures';

/** A figure's height and width (its shoulders), m. */
export const FIGURE_H = 1.9;
const FIGURE_W = 0.46;
/**
 * Smallest a figure is drawn on screen, CSS px tall, out to EXAGGERATE_TO_M; beyond it its size in metres holds. A
 * figure drawn larger than life is also drawn up to WIDEN times wider than its height says (fully from 4 times life
 * size): far away, a sliver a pixel wide would not be seen.
 */
export const MIN_CSS_PX = 8;
const WIDEN = 2;
export const EXAGGERATE_TO_M = 3000;
/** Distances from the eye over which figures shrink away, m. */
export const FADE_M: readonly [number, number] = [6000, 8000];
/** Seconds over which a count that changes is reached. */
export const COUNT_RAMP_S = 20;
/** Room kept from a building's box, m, plus this share of the figure's drawn height. */
const BUILDING_CLEAR = { m: 1, share: 0.25 } as const;
/**
 * Queue spots: the steepest ground they stand on (rise over run, sampled every metre: no cliff), and the most they lie
 * above or below the station (a far single file, longer, may follow the ground further).
 */
const QUEUE_GROUND = { slope: 0.45, rise: 8, fileRise: 30 } as const;
/**
 * What is in reach of the eye (the plan's weights): a piste's points at most REACH_STEP_M apart, in the view or within
 * REACH_MARGIN_M of it, weighted 1 out to REACH_NEAR_M from the eye and less beyond, to none at FADE_M[1]; weights in
 * steps of WEIGHT_STEP (a smaller change plans nothing anew).
 */
const REACH_STEP_M = 50;
const REACH_MARGIN_M = 150;
const REACH_NEAR_M = 1500;
const WEIGHT_STEP = 0.05;
/** A queue starts at least this far from its station's point, and at most this far out of its building, m. */
const STATION_M = 6;
const QUEUE_REACH_M = 80;
/**
 * Far away (the figures drawn ever larger), a queue's snake would be one blob: from QUEUE_FILE_K[0] times life size to
 * QUEUE_FILE_K[1] it changes into a single file running the snake's way, its people spaced by their drawn width (1.15
 * times), as many as fit in QUEUE_FILE_M of clear ground.
 */
const QUEUE_FILE_K: readonly [number, number] = [1.5, 3.5];
const QUEUE_FILE_M = 150;
/** A figure far away thins out at a distance of its own between FADE_M's, shrinking away over this many metres. */
const FAR_SHRINK_M = 150;
/** Snow cover under a skier: none below SNOW_COVER[0], whole from SNOW_COVER[1] (cover.ts coverShare at noise 1). */
const SNOW_COVER: readonly [number, number] = [0.35, 0.65];
/** Turns tried from straight behind the station, radians, in this order. */
const QUEUE_TURNS = [0, 0.5, -0.5, 1, -1, 1.5, -1.5, 2, -2].map((d) => d * (Math.PI / 3));
/** Seconds between two moves of a queue, by kind of lift (judgment: a cable car loads at intervals, a chair every few s). */
const QUEUE_STEP_S: Record<LiftType, number> = {
  cable_car: 9, funicular: 9, gondola: 4, mixed_lift: 4, chair_lift: 5, drag_lift: 6, 't-bar': 6, 'j-bar': 6, platter: 6,
  rope_tow: 6, magic_carpet: 6,
};
/** Jacket colours. */
const JACKETS = ['#d7263d', '#1b4f9c', '#f2b705', '#2a9d5b', '#ef6c1a', '#7b3fa0', '#2fb3c9', '#c2185b', '#222831']
  .map((c) => new Color(c));
/** Building boxes are looked up in cells of this size, m. */
const GRID_M = 64;

export interface FigureInput {
  /** The frame's time (the time shown), ms since the epoch: the snow under the figures. */
  timeMs: number;
  /** The motion's time, ms (the app's MotionClock; timeMs where the time is fixed): where the figures are. */
  motionMs: number;
  /** Whether the motion runs (the time follows the clock, the app in use): only then do the figures move between frames. */
  clockRuns: boolean;
  /** The motion is paused (the app idle): the counts' fades stand too, and no frame is wanted. */
  paused?: boolean;
  /** A monotonic clock, s (performance.now() / 1000): the counts' fades. */
  nowS: number;
  /** Device pixels per radian of the view (vertically) and per CSS pixel. */
  pxPerRad: number; pixelRatio: number;
  /** Height of the terrain as drawn at (x, z) (NaN where not known). */
  heightAt: (x: number, z: number) => number;
}

export interface FigureFrame {
  triangles: number;
  /** Figures in view move or fade: the next frame differs. */
  animating: boolean;
  /** The buildings round planned pistes or queues are on their way: those figures are not drawn yet. */
  pending: boolean;
}

export interface FigureStats {
  /** Figures planned (the counts reached at the end of their fades), skiers and queuers. */
  planned: { skiers: number; queuers: number };
  /** Figures drawn in the last frame (in view, present), skiers and queuers; by piste and by lift. */
  drawn: { skiers: number; queuers: number };
  byPiste: Record<string, number>; byQueue: Record<string, number>;
  /** Where each queue placed so far starts (its first spot), by lift. */
  queueAt: Record<string, { x: number; z: number }>;
  triangles: number; animating: boolean; pending: boolean; max: number;
}

export interface FigureViewOptions {
  meta: MapMeta;
  /** The true ground (logic grid) at (x, z): the queues' ground checks, and where the drawn ground is not known. */
  groundAt: (x: number, z: number) => number;
  /** Snow cover 0..1 on a piste at (x, z) at a time; 1 where unknown. Default: everywhere covered. */
  snowAt?: (x: number, z: number, tMs: number) => number;
  /** Asks the app for a frame (the buildings round the figures came in). */
  requestFrame?: () => void;
  /** For tests: loads the building index and chunks; default from data/. */
  loadBoxes?: (keys: string[]) => Promise<Map<string, Float32Array>>;
}

interface Ramp { from: number; to: number; t0: number | null }
/**
 * A queue's place: its snake of spots (x, y, z each, the front first), the time between two moves up, where it starts
 * and the way it grows (radians clockwise from north), and how far a single file may run that way on clear ground (m).
 */
interface QueuePlace { spots: Float64Array; stepS: number; entrance: XYZ; bearing: number; lineM: number }

/** The figure: legs, jacket (white: the instance's colour tints it), head; 22 triangles, its feet at the origin, facing +z. */
function figureGeometry(): BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const quad = (a: number[], b: number[], c: number[], d: number[], rgb: number[]) => {
    pos.push(...a, ...b, ...c, ...a, ...c, ...d);
    for (let i = 0; i < 6; i++) col.push(...rgb);
  };
  /** The four sides of a box (x half-width w, z half-depth d) from y0 to y1, its top when asked. */
  const box = (w: number, d: number, y0: number, y1: number, rgb: number[], top: boolean) => {
    const c = [[-w, -d], [w, -d], [w, d], [-w, d]];
    for (let i = 0; i < 4; i++) {
      const [x0, z0] = c[i];
      const [x1, z1] = c[(i + 1) % 4];
      quad([x0, y0, z0], [x1, y0, z1], [x1, y1, z1], [x0, y1, z0], rgb);
    }
    if (top) quad([-w, y1, -d], [w, y1, -d], [w, y1, d], [-w, y1, d], rgb);
  };
  const legs = [0.16, 0.17, 0.2];
  const jacket = [1, 1, 1];
  const helmet = [0.24, 0.24, 0.27];
  box(0.15, 0.11, 0, 0.88, legs, false);
  box(0.23, 0.14, 0.88, 1.5, jacket, true);
  // the head: a pyramid of four faces over the shoulders
  const h0 = 1.5, h1 = FIGURE_H, r = 0.13;
  const base = [[-r, -r], [r, -r], [r, r], [-r, r]];
  for (let i = 0; i < 4; i++) {
    const [x0, z0] = base[i];
    const [x1, z1] = base[(i + 1) % 4];
    pos.push(x0, h0, z0, x1, h0, z1, 0, h1, 0);
    for (let k = 0; k < 3; k++) col.push(...helmet);
  }
  // every face above was listed inward: flipped, they face out
  for (let t = 0; t < pos.length; t += 9) {
    for (let k = 0; k < 3; k++) [pos[t + 3 + k], pos[t + 6 + k]] = [pos[t + 6 + k], pos[t + 3 + k]];
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(Float32Array.from(pos), 3));
  g.setAttribute('color', new BufferAttribute(Float32Array.from(col), 3));
  g.computeVertexNormals();
  return g;
}

/** Default loader of the buildings' boxes (stations.ts boxesOf: id, x0, z0, x1, z1 each) of the chunks that exist. */
function defaultLoadBoxes(): (keys: string[]) => Promise<Map<string, Float32Array>> {
  let index: Promise<Set<string>> | null = null;
  return async (keys) => {
    index ??= loadBuildingIndex().then((i) => new Set(i.chunks.map((c) => c.key)), () => new Set<string>());
    const have = await index;
    const out = new Map<string, Float32Array>();
    await Promise.all(keys.map(async (k) => {
      if (!have.has(k)) { out.set(k, new Float32Array(0)); return; }
      try {
        out.set(k, boxesOf((await fetchBuildingChunk(k)).near));
      } catch (e) {
        console.warn(`Figures: the buildings of chunk ${k} could not be loaded, so figures near them are not kept out of them: ${(e as Error).message}`);
        out.set(k, new Float32Array(0));
      }
    }));
    return out;
  };
}

const smooth = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
/** A number of its own for a piste or lift id: its figures' colours differ from another's. */
function seedOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) | 0;
  return (h & 0xffff) * 4096;
}

/**
 * Snow cover on a piste at (x, z) and time tMs from the snow frames (the piste channel, bilinear between cells, the two
 * frames round tMs mixed), as the drawing rule has it where its patchy band is widest (cover.ts coverShare at noise 1):
 * a skier coming to bare ground shrinks away over a few metres; 1 without frames.
 */
export function snowCoverAt(frames: readonly SnowFrame[], meta: MapMeta, x: number, z: number, tMs: number): number {
  if (frames.length === 0) return 1;
  const { a, b, mix } = bracket(frames, tMs);
  const cell = (meta.W * meta.mPerPx) / frames[a].w;
  const swe = (fr: SnowFrame): number => {
    const fx = (x + (fr.w * cell) / 2) / cell - 0.5;
    const fz = (z + (fr.h * cell) / 2) / cell - 0.5;
    const ix = Math.floor(fx), iz = Math.floor(fz);
    const u = fx - ix, v = fz - iz;
    const s = (c: number, r: number) => sampleFrame(fr, c, r).pisteSweMm;
    return (1 - v) * ((1 - u) * s(ix, iz) + u * s(ix + 1, iz)) + v * ((1 - u) * s(ix, iz + 1) + u * s(ix + 1, iz + 1));
  };
  const w = a === b ? swe(frames[a]) : (1 - mix) * swe(frames[a]) + mix * swe(frames[b]);
  return coverShare(w, 1);
}

const _m = new Matrix4();
const _frustum = new Frustum();
const _sphere = new Sphere();
const _scale = new Vector3();
const _p: XYZ = { x: 0, y: 0, z: 0 };
const _h = { x: 0, z: 1 };

export class FigureView {
  readonly object: InstancedMesh;
  private readonly lines: Map<string, PisteLine>;
  private readonly lifts: Map<string, Lift>;
  private readonly lengths: Record<string, number> = {};
  private readonly opts: FigureViewOptions;
  private readonly corner: { x: number; z: number };
  private readonly still: boolean;
  private level: Quality;
  private busyness: Busyness | null = null;
  /** Counts by piste id and by lift id, each with its fade. */
  private readonly pisteRamps = new Map<string, Ramp>();
  private readonly queueRamps = new Map<string, Ramp>();
  /** The buildings' boxes by chunk key (loaded or on their way), and in cells of GRID_M. */
  private readonly chunks = new Map<string, Float32Array | 'loading'>();
  private readonly grid = new Map<number, number[]>();
  private readonly boxes: number[] = [];
  /** Chunk keys each piste and queue needs, and the circle round it (x, z, radius). */
  private readonly needs = new Map<string, string[]>();
  private readonly bounds = new Map<string, { x: number; z: number; r: number }>();
  /** The eye at the last frame (null before the first). */
  private lastEye: { x: number; z: number } | null = null;
  private readonly queues = new Map<string, QueuePlace | null>();
  private snowOverride: ((x: number, z: number) => number) | null = null;
  /** Points of each piste and lift station in reach of the eye: x, y, z, the length each stands for (m). */
  private readonly reach = new Map<string, Float64Array>();
  /** How much of each piste and queue is in reach of the eye, and how near (viewWeights); null before the first frame. */
  private weights: Record<string, number> | null = null;
  /** The view the weights are of (the camera's projection times its inverse world matrix). */
  private readonly viewOf = new Float64Array(16).fill(NaN);
  /** The counts' fades' clock at the last frame, s (FigureInput.nowS). */
  private lastNowS = 0;
  /** The motion was paused at the last frame. */
  private paused = false;
  /** FigureInput.nowS at the last frame (null before the first). */
  private lastInputS: number | null = null;
  private readonly trianglesEach: number;
  private readonly capacity: number;
  private readonly last: FigureStats = {
    planned: { skiers: 0, queuers: 0 }, drawn: { skiers: 0, queuers: 0 }, byPiste: {}, byQueue: {}, queueAt: {}, triangles: 0, animating: false,
    pending: false, max: 0,
  };
  private readonly loadBoxes: (keys: string[]) => Promise<Map<string, Float32Array>>;

  constructor(features: MapFeatures | null, quality: Quality, still: boolean, opts: FigureViewOptions) {
    this.opts = opts;
    this.still = still;
    this.level = quality;
    // the pistes as runs on the true ground (it slows a skier where a run climbs, and narrows its turns across steep
    // ground)
    this.lines = features ? pisteLines(features, (x, z) => opts.groundAt(x, z)) : new Map();
    // points along every piste (at most REACH_STEP_M apart, each with the length it stands for) and each lift's lower
    // station: what is in reach of the eye (viewWeights)
    for (const [id, line] of this.lines) {
      const pts: number[] = [];
      for (const r of line.runs) {
        for (let i = 0; i + 1 < r.along.length; i++) {
          const len = r.along[i + 1] - r.along[i];
          const n = Math.max(1, Math.ceil(len / REACH_STEP_M));
          for (let j = 0; j < n; j++) {
            const u = (j + 0.5) / n;
            pts.push(r.points[3 * i] + u * (r.points[3 * i + 3] - r.points[3 * i]), r.points[3 * i + 1] + u * (r.points[3 * i + 4] - r.points[3 * i + 1]),
              r.points[3 * i + 2] + u * (r.points[3 * i + 5] - r.points[3 * i + 2]), len / n);
          }
        }
      }
      this.reach.set(id, Float64Array.from(pts));
    }
    for (const l of features?.lifts ?? []) {
      if (l.supports.length > 0) this.reach.set(l.id, Float64Array.of(l.supports[0].x, l.supports[0].groundY, l.supports[0].z, 1));
    }
    this.lifts = new Map((features?.lifts ?? []).map((l) => [l.id, l]));
    for (const p of features?.pistes ?? []) this.lengths[p.id] = p.lengthM;
    this.corner = { x: -(opts.meta.W * opts.meta.mPerPx) / 2, z: -(opts.meta.H * opts.meta.mPerPx) / 2 };
    this.loadBoxes = opts.loadBoxes ?? defaultLoadBoxes();
    // every lift station is kept out of too, as a box STATION_M across each way: where it has no building of its own the
    // lifts draw a station model there (lifts/models.ts), which no building box covers
    for (const l of features?.lifts ?? []) {
      for (const sp of l.supports) if (sp.kind === 'station') this.addBox(sp.x - STATION_M, sp.z - STATION_M, sp.x + STATION_M, sp.z + STATION_M);
    }
    const geometry = figureGeometry();
    this.trianglesEach = geometry.getAttribute('position').count / 3;
    // Room for the most a frame may draw: at the highest quality, while counts fade (each piste and queue one more).
    this.capacity = QUALITY.high.figuresMax + (features ? features.pistes.length + 2 * features.lifts.length : 0);
    const material = new MeshLambertMaterial({ vertexColors: true });
    this.object = new InstancedMesh(geometry, material, this.capacity);
    this.object.instanceColor = new InstancedBufferAttribute(new Float32Array(3 * this.capacity), 3);
    this.object.count = 0;
    this.object.frustumCulled = false;
    this.object.castShadow = false;
    this.object.receiveShadow = true;
    this.object.visible = false;
    this.object.name = 'figures';
  }

  setQuality(q: Quality): void {
    if (q === this.level) return;
    this.level = q;
    this.plan();
  }

  /** The busyness hook's value (null: none); a changed plan fades in over COUNT_RAMP_S from the next frame. Returns
   *  whether the plan changed (a frame is wanted). */
  setBusyness(b: Busyness | null): boolean {
    this.busyness = b;
    return this.plan();
  }

  /** For tests: snow cover on the pistes from `cover` instead of the snow frames (null: the frames again). */
  setSnowOverride(cover: ((x: number, z: number) => number) | null): void {
    this.snowOverride = cover;
  }

  stats(): FigureStats {
    return { ...this.last, planned: { ...this.last.planned }, drawn: { ...this.last.drawn }, byPiste: { ...this.last.byPiste },
      byQueue: { ...this.last.byQueue }, queueAt: Object.fromEntries([...this.queues].filter(([, q]) => q !== null)
        .map(([id, q]) => [id, { x: q!.spots[0], z: q!.spots[2] }])) };
  }

  /** The plan of the busyness at this quality: each count's fade retargeted from where it stands; whether any changed. */
  private plan(): boolean {
    const b = this.busyness;
    const max = QUALITY[this.level].figuresMax;
    const plan = b && this.weights ? planFigures(b, max, this.lengths, this.weights) : { pistes: [], queues: [] };
    const pistes = new Map(plan.pistes.filter((p) => this.lines.has(p.id)).map((p) => [p.id, p.count]));
    const queues = new Map(plan.queues.filter((q) => this.lifts.has(q.liftId)).map((q) => [q.liftId, Math.min(q.count, QUEUE.maxFigures)]));
    // retargeted from where each stands at the last frame; the new fade starts with the next frame
    const now = this.lastNowS;
    const changed: string[] = [];
    const retarget = (ramps: Map<string, Ramp>, want: Map<string, number>) => {
      for (const id of ramps.keys()) if (!want.has(id)) want.set(id, 0);
      for (const [id, to] of want) {
        const r = ramps.get(id);
        if (!r) {
          if (to > 0) { ramps.set(id, { from: 0, to, t0: null }); changed.push(id); }
          continue;
        }
        if (r.to === to) continue;
        const at = this.countOf(r, now);
        ramps.set(id, { from: at, to, t0: null });
        changed.push(id);
      }
    };
    retarget(this.pisteRamps, pistes);
    retarget(this.queueRamps, queues);
    for (const id of [...this.pisteRamps.keys(), ...this.queueRamps.keys()]) this.need(id);
    this.last.planned = { skiers: [...pistes.values()].reduce((s, x) => s + x, 0), queuers: [...queues.values()].reduce((s, x) => s + x, 0) };
    this.last.max = max;
    return changed.some((id) => this.mayShow(id));
  }

  /** Whether figures of a piste or queue may be drawn from where the eye stood at the last frame (or there was none). */
  private mayShow(id: string): boolean {
    const b = this.bounds.get(id);
    const e = this.lastEye;
    return !e || !b || Math.hypot(b.x - e.x, b.z - e.z) - b.r < FADE_M[1];
  }

  /** A count where its fade stands at `now` (s); the end at once in still mode, the start while it waits for buildings. */
  private countOf(r: Ramp, now: number): number {
    if (this.still || this.paused) return r.to;
    if (r.t0 === null) return r.from;
    return r.from + (r.to - r.from) * Math.min(1, Math.max(0, (now - r.t0) / COUNT_RAMP_S));
  }

  /** Asks for the buildings' chunks round a piste or a queue's station (once). */
  private need(id: string): void {
    if (this.needs.has(id)) return;
    const keys = new Set<string>();
    const add = (x: number, z: number, r: number) => {
      for (const dx of [-r, 0, r]) {
        for (const dz of [-r, 0, r]) {
          keys.add(tileKey(Math.floor((x + dx - this.corner.x) / CHUNK_SIZE), Math.floor((z + dz - this.corner.z) / CHUNK_SIZE)));
        }
      }
    };
    const line = this.lines.get(id);
    if (line) for (const run of line.runs) for (let k = 0; k < run.points.length; k += 3) add(run.points[k], run.points[k + 2], 60);
    const lift = this.lifts.get(id);
    if (lift && lift.supports.length > 0) add(lift.supports[0].x, lift.supports[0].z, 120);
    const list = [...keys];
    this.needs.set(id, list);
    const xs: number[] = [], zs: number[] = [];
    if (line) for (const run of line.runs) for (let k = 0; k < run.points.length; k += 3) { xs.push(run.points[k]); zs.push(run.points[k + 2]); }
    if (lift && lift.supports.length > 0) { xs.push(lift.supports[0].x); zs.push(lift.supports[0].z); }
    if (xs.length > 0) {
      const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs);
      this.bounds.set(id, { x: (x0 + x1) / 2, z: (z0 + z1) / 2, r: Math.hypot(x1 - x0, z1 - z0) / 2 + QUEUE_REACH_M + 60 });
    }
    const fresh = list.filter((k) => !this.chunks.has(k));
    if (fresh.length === 0) return;
    for (const k of fresh) this.chunks.set(k, 'loading');
    // a frame once they are in, if what waited for them may be drawn from where the eye stands
    const arrived = (got: Map<string, Float32Array> | null) => {
      for (const k of fresh) this.addBoxes(k, got?.get(k) ?? new Float32Array(0));
      const waited = [...this.needs].filter(([, ks]) => ks.some((k) => fresh.includes(k))).map(([i]) => i);
      if (waited.some((i) => this.mayShow(i))) this.opts.requestFrame?.();
    };
    this.loadBoxes(fresh).then(arrived, () => arrived(null));
  }

  private addBoxes(key: string, boxes: Float32Array): void {
    this.chunks.set(key, boxes);
    for (let k = 0; k + 4 < boxes.length; k += 5) this.addBox(boxes[k + 1], boxes[k + 2], boxes[k + 3], boxes[k + 4]);
  }

  /** A box (x0, z0, x1, z1) the figures keep out of, in the boxes and their grid. */
  private addBox(x0: number, z0: number, x1: number, z1: number): void {
    const i = this.boxes.length / 4;
    this.boxes.push(x0, z0, x1, z1);
    const c0 = Math.floor(x0 / GRID_M), c1 = Math.floor(x1 / GRID_M);
    const r0 = Math.floor(z0 / GRID_M), r1 = Math.floor(z1 / GRID_M);
    for (let c = c0; c <= c1; c++) {
      for (let r = r0; r <= r1; r++) {
        const cellKey = c * 100_003 + r;
        const list = this.grid.get(cellKey);
        if (list) list.push(i);
        else this.grid.set(cellKey, [i]);
      }
    }
  }

  private ready(id: string): boolean {
    return (this.needs.get(id) ?? []).every((k) => this.chunks.get(k) !== 'loading');
  }

  /** Distance from (x, z) to the nearest building box within `reach`, m (0 inside one); reach where none is nearer. */
  private buildingDistance(x: number, z: number, reach: number): number {
    let best = reach;
    const c0 = Math.floor((x - reach) / GRID_M), c1 = Math.floor((x + reach) / GRID_M);
    const r0 = Math.floor((z - reach) / GRID_M), r1 = Math.floor((z + reach) / GRID_M);
    for (let c = c0; c <= c1; c++) {
      for (let r = r0; r <= r1; r++) {
        const list = this.grid.get(c * 100_003 + r);
        if (!list) continue;
        for (const i of list) {
          const b = this.boxes;
          const dx = Math.max(b[4 * i] - x, 0, x - b[4 * i + 2]);
          const dz = Math.max(b[4 * i + 1] - z, 0, z - b[4 * i + 3]);
          best = Math.min(best, Math.hypot(dx, dz));
        }
      }
    }
    return best;
  }

  /**
   * A lift's queue spots: behind its lower station (away from its first span), past the buildings there, turned by
   * QUEUE_TURNS until the most spots in a row from the front are clear of buildings and on gentle ground; null where not
   * one is.
   */
  private queueSite(liftId: string): QueuePlace | null {
    if (this.queues.has(liftId)) return this.queues.get(liftId)!;
    const lift = this.lifts.get(liftId)!;
    const s = lift.supports;
    if (s.length < 2) { this.queues.set(liftId, null); return null; }
    const station = { x: s[0].x, y: s[0].groundY, z: s[0].z };
    const up = Math.atan2(s[1].x - s[0].x, -(s[1].z - s[0].z));
    // the station's building, along a bearing: the queue starts where the way out of the station leaves the buildings
    // there (at least STATION_M out, the size of a station drawn without a building of its own)
    const outOf = (bearing: number): number => {
      let d = STATION_M;
      while (d < QUEUE_REACH_M && this.buildingDistance(station.x + d * Math.sin(bearing), station.z - d * Math.cos(bearing), 1) < 1) d += 1;
      return d;
    };
    const ground = this.opts.groundAt;
    // the pistes' ribbons round the station (skiers arrive there): kept clear where the ground allows
    const ribbons = [...this.lines.values()].flatMap((l) => l.runs).filter((r) => {
      for (let k = 0; k < r.points.length; k += 3) if (Math.hypot(r.points[k] - station.x, r.points[k + 2] - station.z) < 400) return true;
      return false;
    });
    const onPiste = (p: XYZ): boolean => ribbons.some((r) => {
      for (let k = 0; k + 5 < r.points.length; k += 3) {
        const ax = r.points[k], az = r.points[k + 2], ux = r.points[k + 3] - ax, uz = r.points[k + 5] - az;
        const len2 = ux * ux + uz * uz;
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - ax) * ux + (p.z - az) * uz) / len2)) : 0;
        if (Math.hypot(p.x - ax - t * ux, p.z - az - t * uz) < r.halfWidthM + 1) return true;
      }
      return false;
    });
    const ok = (p: XYZ, avoidPistes: boolean, rise: number = QUEUE_GROUND.rise): boolean => {
      if (this.buildingDistance(p.x, p.z, 2) < BUILDING_CLEAR.m + 0.5) return false;
      const g = ground(p.x, p.z);
      if (!Number.isFinite(g) || Math.abs(g - station.y) > rise) return false;
      const sx = (ground(p.x + 2, p.z) - ground(p.x - 2, p.z)) / 4, sz = (ground(p.x, p.z + 2) - ground(p.x, p.z - 2)) / 4;
      return Math.hypot(sx, sz) <= QUEUE_GROUND.slope && !(avoidPistes && onPiste(p));
    };
    let best: { spots: number[]; bearing: number; entrance: XYZ; avoid: boolean } | null = null;
    for (const avoid of [true, false]) {
      for (const turn of QUEUE_TURNS) {
        const bearing = up + Math.PI + turn;
        const entrance: XYZ = { x: 0, y: 0, z: 0 };
        queueEntrance(station, outOf(bearing), bearing, entrance);
        const spots: number[] = [];
        for (let i = 0; i < QUEUE.maxFigures + 1; i++) {
          queueSpot(entrance, bearing, i, _p);
          if (!ok(_p, avoid)) break;
          spots.push(_p.x, ground(_p.x, _p.z), _p.z);
        }
        if (!best || spots.length > best.spots.length) best = { spots, bearing, entrance, avoid };
        if (spots.length >= 3 * (QUEUE.maxFigures + 1)) break;
      }
      // off the pistes where a fair snake fits there; else wherever it does
      if (best && best.spots.length >= 3 * 10) break;
    }
    let place: QueuePlace | null = null;
    if (best && best.spots.length >= 3) {
      const { entrance, bearing, avoid } = best;
      let lineM = 0;
      while (lineM < QUEUE_FILE_M) {
        _p.x = entrance.x + (lineM + 1) * Math.sin(bearing);
        _p.z = entrance.z - (lineM + 1) * Math.cos(bearing);
        if (!ok(_p, avoid, QUEUE_GROUND.fileRise)) break;
        lineM += 1;
      }
      place = { spots: Float64Array.from(best.spots), stepS: QUEUE_STEP_S[lift.type] ?? 6, entrance, bearing, lineM };
    }
    this.queues.set(liftId, place);
    return place;
  }

  /**
   * How much of each piste (its length) and queue (its station) is in or near the view (_frustum, set for this frame),
   * weighted by nearness: 1 out to REACH_NEAR_M from the eye, falling to 0 at FADE_M[1]. Ids with none are left out.
   */
  private viewWeights(eye: { x: number; y: number; z: number }): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, pts] of this.reach) {
      let sum = 0, total = 0;
      for (let k = 0; k < pts.length; k += 4) {
        total += pts[k + 3];
        const d = Math.hypot(pts[k] - eye.x, pts[k + 1] - eye.y, pts[k + 2] - eye.z);
        if (d >= FADE_M[1]) continue;
        _sphere.center.set(pts[k], pts[k + 1], pts[k + 2]);
        _sphere.radius = REACH_MARGIN_M + pts[k + 3] / 2;
        if (!_frustum.intersectsSphere(_sphere)) continue;
        sum += pts[k + 3] * smooth((FADE_M[1] - d) / (FADE_M[1] - REACH_NEAR_M));
      }
      if (sum > 0 && total > 0) out[id] = Math.round((sum / total) / WEIGHT_STEP) * WEIGHT_STEP || WEIGHT_STEP;
    }
    return out;
  }

  /**
   * Places the figures for this frame: in the view, on the drawn ground. Returns the triangles drawn and whether the
   * next frame differs.
   */
  update(camera: PerspectiveCamera, input: FigureInput): FigureFrame {
    const st = this.last;
    st.byPiste = {};
    st.byQueue = {};
    let pending = false;
    let changing = false;
    // the fades' clock: the monotonic clock. While the motion is paused (the app idle) nothing fades: a frame drawn then
    // (the hooks change, once a minute at most) shows the counts as planned, as the still picture it is
    const step = this.lastInputS === null ? 0 : Math.max(0, input.nowS - this.lastInputS);
    this.lastInputS = input.nowS;
    const now = this.lastNowS + step;
    this.lastNowS = now;
    if (input.paused && !this.paused) {
      // the fades end where they were going
      for (const ramps of [this.pisteRamps, this.queueRamps]) for (const r of ramps.values()) { r.from = r.to; }
    }
    this.paused = input.paused === true;
    this.lastEye = { x: camera.position.x, z: camera.position.z };
    _frustum.setFromProjectionMatrix(_m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    // the view moved: what is in reach again, and the plan over it (counts that change fade, COUNT_RAMP_S)
    if (_m.elements.some((v, i) => v !== this.viewOf[i])) {
      this.viewOf.set(_m.elements);
      const w = this.viewWeights(camera.position);
      const old = this.weights;
      const moved = !old || Object.keys(w).length !== Object.keys(old).length
        || Object.entries(w).some(([id, x]) => Math.abs(x - (old[id] ?? 0)) > WEIGHT_STEP);
      if (moved) {
        this.weights = w;
        this.plan();
      }
    }
    for (const ramps of [this.pisteRamps, this.queueRamps]) {
      for (const [id, r] of ramps) {
        if (!this.ready(id)) { pending = true; continue; }
        if (r.t0 === null) r.t0 = now;
        const done = this.still || this.paused || now - r.t0 >= COUNT_RAMP_S || r.from === r.to;
        if (!done) changing = true;
        else if (r.to === 0) ramps.delete(id);
      }
    }
    // the figures' time: the motion's
    const tS = input.motionMs / 1000;
    const eye = camera.position;
    const pxPerM = input.pxPerRad;
    const minPx = MIN_CSS_PX * input.pixelRatio;
    const snowT = input.timeMs;
    const snow = this.snowOverride ? ((x: number, z: number) => this.snowOverride!(x, z)) : this.opts.snowAt
      ? ((x: number, z: number) => this.opts.snowAt!(x, z, snowT)) : null;
    const mesh = this.object;
    const colors = mesh.instanceColor!;
    let used = 0;
    let skiers = 0, queuers = 0;

    /** Draws one figure at _p facing _h with presence `presence` (before the distance's fade); false when not drawn. */
    const place = (presence: number, who: number, keepOut: boolean): boolean => {
      if (!(presence > 0.001) || used >= this.capacity) return false;
      const d = Math.hypot(_p.x - eye.x, _p.y - eye.y, _p.z - eye.z);
      if (d >= FADE_M[1]) return false;
      const k = Math.max(1, (minPx * Math.min(d, EXAGGERATE_TO_M)) / (FIGURE_H * pxPerM));
      _sphere.center.set(_p.x, _p.y + (FIGURE_H * k) / 2, _p.z);
      _sphere.radius = FIGURE_H * k + 20;
      if (!_frustum.intersectsSphere(_sphere)) return false;
      // on the ground as drawn, out of the buildings
      let g = input.heightAt(_p.x, _p.z);
      if (!Number.isFinite(g)) g = this.opts.groundAt(_p.x, _p.z);
      if (!Number.isFinite(g)) return false;
      // out of the buildings (a skier; a queue's places are clear of them already), by more as it is drawn larger
      let clearOf = 1;
      if (keepOut && this.boxes.length > 0) {
        const clear = BUILDING_CLEAR.m + BUILDING_CLEAR.share * FIGURE_H * k;
        clearOf = smooth((this.buildingDistance(_p.x, _p.z, clear + 2) - clear) / 2);
      }
      // far away, each thins out at a distance of its own
      const far = FADE_M[0] + (FADE_M[1] - FADE_M[0] - FAR_SHRINK_M) * figureHash(who, 8);
      const size = k * presence * smooth((far + FAR_SHRINK_M - d) / FAR_SHRINK_M) * clearOf;
      if (!(size > 0.001)) return false;
      // sunk a little: the ground under its far foot may lie lower than under its middle
      const y = g - 0.12 * size;
      const yaw = Math.atan2(_h.x, _h.z);
      _m.makeRotationY(yaw);
      const wide = size * (1 + (WIDEN - 1) * smooth((k - 1) / 3));
      _m.scale(_scale.set(wide, size, wide));
      _m.setPosition(_p.x, y, _p.z);
      mesh.setMatrixAt(used, _m);
      const c = JACKETS[Math.floor(figureHash(who, 6) * JACKETS.length)];
      colors.setXYZ(used, c.r, c.g, c.b);
      used++;
      return true;
    };

    for (const [id, r] of this.pisteRamps) {
      if (!this.ready(id)) continue;
      const c = this.countOf(r, now);
      if (c <= 0) continue;
      const line = this.lines.get(id)!;
      let n = 0;
      for (let k = 0; k < Math.ceil(c); k++) {
        let presence = skierAt(line, k, tS, _p, _h) * Math.min(1, c - k);
        if (presence <= 0) continue;
        if (snow) presence *= smooth((snow(_p.x, _p.z) - SNOW_COVER[0]) / (SNOW_COVER[1] - SNOW_COVER[0]));
        if (place(presence, seedOf(id) + k, true)) n++;
      }
      if (n > 0) st.byPiste[id] = n;
      skiers += n;
    }
    for (const [id, r] of this.queueRamps) {
      if (!this.ready(id)) continue;
      const c = this.countOf(r, now);
      if (c <= 0) continue;
      const q = this.queueSite(id);
      if (!q) continue;
      // near, a snake; far (figures drawn large), a single file spaced by their drawn width (QUEUE_FILE_K)
      const de = Math.hypot(q.entrance.x - eye.x, q.entrance.y - eye.y, q.entrance.z - eye.z);
      const kq = Math.max(1, (minPx * Math.min(de, EXAGGERATE_TO_M)) / (FIGURE_H * pxPerM));
      const file = smooth((kq - QUEUE_FILE_K[0]) / (QUEUE_FILE_K[1] - QUEUE_FILE_K[0]));
      const gap = Math.max(QUEUE.spotM, 1.15 * FIGURE_W * kq * (1 + (WIDEN - 1) * smooth((kq - 1) / 3)));
      const snakeN = Math.min(c, q.spots.length / 3 - 1);
      const fileN = Math.min(c, Math.max(1, Math.floor(q.lineM / gap)));
      const length = snakeN + (fileN - snakeN) * file;
      const dx = Math.sin(q.bearing), dz = -Math.cos(q.bearing);
      let n = 0;
      for (let k = 0; k <= Math.ceil(length); k++) {
        const presence = queueFigureAt(q.spots, length, k, tS, q.stepS, _p, _h);
        if (file > 0) {
          const p = queuePlace(k, tS, q.stepS);
          _p.x += file * (q.entrance.x + p * gap * dx - _p.x);
          _p.z += file * (q.entrance.z + p * gap * dz - _p.z);
          if (file > 0.5) { _h.x = -dx; _h.z = -dz; }
        }
        if (place(presence, seedOf(id) + queueIdentity(k, tS, q.stepS), false)) n++;
      }
      if (n > 0) st.byQueue[id] = n;
      queuers += n;
    }
    mesh.count = used;
    mesh.visible = used > 0;
    mesh.instanceMatrix.needsUpdate = true;
    colors.needsUpdate = true;
    const moving = input.clockRuns && !this.still;
    st.drawn = { skiers, queuers };
    st.triangles = used * this.trianglesEach;
    st.animating = used > 0 && !input.paused && (moving || changing);
    st.pending = pending;
    return { triangles: st.triangles, animating: st.animating, pending };
  }
}
