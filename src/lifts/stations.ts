/**
 * Lift stations that have a building of their own, and huts and stations crowded by one: pure, from the building
 * chunks' own triangles (data/load.ts parseBuildingChunk), which is all the map says of a building's shape and height.
 *
 * A building's volume is what lies under its roof triangles: over its footprint, below the roof there. A station's
 * building is the one the map matched it to with every building standing on or under it (housesOf).
 *
 * One rule for how a lift meets its station's building:
 * - A rope runs on along its own line, heading and slope, from its last support, and never bends there by more than
 *   MAX_TURN_DEG. It ends where that line enters the building's volume (INTO_M in).
 * - A station is in its building where its terminal fits in the building's volume: the cables' ends and the back of
 *   the bull wheel all over its footprint and its carriers under its roof there. Its drawn point may move (fitStation)
 *   back along the line (up to BACK_M), a little forward, or across it (up to SIDE_M), so long as its last span turns
 *   by no more than MAX_TURN_DEG at the support before. The cable's height there is the rope's own line run on where
 *   that enters the building; else it is brought down to END_CLEAR_M under the roof, no lower than lets the carriers
 *   clear the ground once out of the building. Of the lift nothing is drawn there: its ropes end in the building, its
 *   carriers turn inside it.
 * - Otherwise the station stands beside its building (moved back or across a little if need be), with its terminal
 *   drawn bare (stationDrawn): the bull wheel (or a shuttle's rope anchor) without a hut or hall of its own, a hall
 *   where that clears the building, or nothing where the building stands over its point (it houses the wheel). A
 *   station model is drawn only where its box meets no part of the building's volume.
 * - A carrier is hidden exactly while its box overlaps a building's volume (hiddenBy).
 *
 * A chalet, or a station model, is not drawn where a building of the map stands within its radius plus CROWD_M of its
 * point (crowded): that building is most likely the hut or the station the match missed.
 *
 * A lift cut by the map's edge (clippedEnds: an end support on the map's boundary, within EDGE_M) has no station at that
 * end: no model is drawn there, its ropes run to the edge and end on it, and its carriers are drawn only while their
 * middle is on the map's side of the edge (they appear and vanish at it).
 */
import { CABLE_SAG, type Lift, type MapMeta } from '../data/formats';
import { cableLine, cableY, lineY, spanOf, supportAxis, TRACK_HALF_GAUGE, wheelPoints } from './cable';
import { carrierKind, HANGER, shuttles } from './carriers';
import { modelBounds, stationModel } from './models';

/** A station point this close to its building's footprint may be in it, m. */
const NEAR_M = 6;
/** How far a station's drawn point may move: back beyond its point, forward into the line, across it, and the step, m. */
const BACK_M = 36;
const AHEAD_M = 3;
/** How far forward a station's drawn point may yet move into a building that reaches out over its line, m. */
const OUT_M = 20;
const SIDE_M = 6;
const STEP_M = 0.5;
/** How far into the building a station's cable ends are at least, from its front wall, m. */
const IN_M = 0.5;
/** How far a station beside its building may move, back and across, for its terminal to clear the building, m; and how
 * far out from it its ropes must clear the building. */
const BESIDE_BACK_M = 6;
const BESIDE_SIDE_M = 6;
const BESIDE_ROPE_M = 40;
/** The most a fitted station turns its last span at the support before it (heading and slope), degrees. */
export const MAX_TURN_DEG = 8;
/** Room left under a building's top, and between a carrier and the ground at a station, m. */
export const CLEAR_M = 0.5;
/** How far out from a station (its point, or where its rope comes into its building) its carriers come down to be
 *  boarded: there they keep CLEAR_M over the ground, beyond it the lift's whole rule (profile.ts GROUND_CLEAR_M), m. */
export const APPROACH_M = 8;
/** Room left under a building's roof over a station's cable ends, and over its underside under its carriers, m. */
const END_CLEAR_M = 0.3;
/** An underside this far over the ground has open air under it (lower: the bake's cut of a wall at the ground), m. */
const UNDERSIDE_M = 1;
/** How far under the ground a carrier's floor may come where it comes into a building too low for it, where there is no
 *  room for its station beside the building either, m. */
const LAST_DIP_M = 0.5;
/** Steps in which a fitted station's cable height is tried, m. */
const Y_STEP_M = 0.25;
/** How far into its building a rope runs, m. */
export const INTO_M = 0.2;
/** Segments of the drawn cable round half a bull wheel. */
const WHEEL_SEGMENTS = 12;
/** How near a building may stand to a model's radius before the model is not drawn, m (crowded). */
export const CROWD_M = { chalet: 20, station: 15 } as const;

/** A building as the lifts need it. */
export interface HouseShape {
  /** Its triangles, world x, y, z: nine numbers each. */
  tris: Float32Array;
  /** Its lowest roof vertex (its eaves) and its highest point, m. */
  eaveY: number;
  topY: number;
  /** Its footprint's bounds: x0, z0, x1, z1. */
  box: Float32Array;
}

/** A level of detail of a building chunk (data/load.ts BuildingLod): positions in world coordinates. */
export interface HouseLod {
  position: ArrayLike<number>; index: ArrayLike<number>; building: ArrayLike<number>; part: ArrayLike<number>;
}

/**
 * The shapes of the wanted buildings (by their index in the chunk): each with every building of the chunk standing on
 * or under it (their footprints overlapping: a part on its roof, the house a roof part was mapped on), one building.
 */
export function housesOf(lod: HouseLod, wanted: Iterable<number>): Map<number, HouseShape> {
  const want = new Set(wanted);
  const tris = new Map<number, number[]>();
  const eave = new Map<number, number>();
  for (let t = 0; t + 2 < lod.index.length; t += 3) {
    const b = lod.building[lod.index[t]];
    let list = tris.get(b);
    if (!list) tris.set(b, (list = []));
    for (let k = 0; k < 3; k++) {
      const v = lod.index[t + k];
      list.push(lod.position[3 * v], lod.position[3 * v + 1], lod.position[3 * v + 2]);
      if (lod.part[v] === 1) eave.set(b, Math.min(eave.get(b) ?? Infinity, lod.position[3 * v + 1]));
    }
  }
  const boxOf = (list: number[]) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity, top = -Infinity;
    for (let k = 0; k < list.length; k += 3) {
      x0 = Math.min(x0, list[k]); x1 = Math.max(x1, list[k]);
      z0 = Math.min(z0, list[k + 2]); z1 = Math.max(z1, list[k + 2]);
      top = Math.max(top, list[k + 1]);
    }
    return { box: [x0, z0, x1, z1], top };
  };
  const bounds = new Map<number, number[]>();
  for (const [b, list] of tris) bounds.set(b, boxOf(list).box);
  const out = new Map<number, HouseShape>();
  for (const a of want) {
    const own = tris.get(a);
    if (!own) continue;
    const list = own.slice();
    let low = eave.get(a) ?? Infinity;
    const ba = bounds.get(a)!;
    for (const [b, other] of tris) {
      const bb = bounds.get(b)!;
      if (b === a || bb[0] >= ba[2] || bb[2] <= ba[0] || bb[1] >= ba[3] || bb[3] <= ba[1]) continue;
      if (!footprintsOverlap(own, other)) continue;
      for (let k = 0; k < other.length; k++) list.push(other[k]);
      low = Math.min(low, eave.get(b) ?? Infinity);
    }
    const { box, top } = boxOf(list);
    out.set(a, { tris: Float32Array.from(list), eaveY: Number.isFinite(low) ? low : top, topY: top, box: Float32Array.from(box) });
  }
  return out;
}

/** The plan area of triangle k (x, y, z nine numbers each) of t, twice over, signed. */
function planArea2(t: ArrayLike<number>, k: number): number {
  return (t[k + 3] - t[k]) * (t[k + 8] - t[k + 2]) - (t[k + 6] - t[k]) * (t[k + 5] - t[k + 2]);
}

/** Whether (x, z) is over one of the roof triangles (those with a plan area) of t. */
function overRoofs(t: ArrayLike<number>, x: number, z: number): boolean {
  for (let k = 0; k + 8 < t.length; k += 9) {
    const area = planArea2(t, k);
    if (Math.abs(area) <= 2e-4) continue;
    const w0 = ((t[k + 3] - x) * (t[k + 8] - z) - (t[k + 6] - x) * (t[k + 5] - z)) / area;
    const w1 = ((t[k + 6] - x) * (t[k + 2] - z) - (t[k] - x) * (t[k + 8] - z)) / area;
    if (w0 > 0 && w1 > 0 && w0 + w1 < 1) return true;
  }
  return false;
}

/** Whether two buildings' footprints overlap: a roof triangle's centre of either over the other's footprint. */
function footprintsOverlap(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (const [p, q] of [[a, b], [b, a]]) {
    for (let k = 0; k + 8 < p.length; k += 9) {
      if (Math.abs(planArea2(p, k)) <= 2e-4) continue;
      if (overRoofs(q, (p[k] + p[k + 3] + p[k + 6]) / 3, (p[k + 2] + p[k + 5] + p[k + 8]) / 3)) return true;
    }
  }
  return false;
}

/** Every building's footprint bounds in a chunk: [building, x0, z0, x1, z1] each. */
/**
 * The other buildings standing within r m (in plan) of (x, z): their shapes (housesOf), but the building `own` and those
 * standing on or under it. A station beside its building keeps its terminal out of these too.
 */
export function neighboursOf(lod: HouseLod, own: number, x: number, z: number, r: number): HouseShape[] {
  const boxes = boxesOf(lod);
  const near: number[] = [];
  for (let k = 0; k + 4 < boxes.length; k += 5) {
    const dx = Math.max(boxes[k + 1] - x, 0, x - boxes[k + 3]);
    const dz = Math.max(boxes[k + 2] - z, 0, z - boxes[k + 4]);
    if (boxes[k] !== own && dx * dx + dz * dz < r * r) near.push(boxes[k]);
  }
  const mine = housesOf(lod, [own]).get(own);
  return [...housesOf(lod, near).values()].filter((h) => !mine || !sameHouse(h, mine));
}

/** Whether two shapes are the same building (one merged with the other: the same triangles). */
const sameHouse = (a: HouseShape, b: HouseShape) => a.tris.length === b.tris.length && a.box.every((v, k) => v === b.box[k]);

/** The highest point of each wanted building (by its index in the chunk), m. */
export function topsOf(lod: Pick<HouseLod, 'position' | 'building'>, wanted: Iterable<number>): Map<number, number> {
  const want = new Set(wanted);
  const tops = new Map<number, number>();
  for (let v = 0; v < lod.building.length; v++) {
    const b = lod.building[v];
    if (want.has(b)) tops.set(b, Math.max(tops.get(b) ?? -Infinity, lod.position[3 * v + 1]));
  }
  return tops;
}

export function boxesOf(lod: Pick<HouseLod, 'position' | 'building'>): Float32Array {
  const boxes = new Map<number, number[]>();
  for (let v = 0; v < lod.building.length; v++) {
    const b = lod.building[v];
    const x = lod.position[3 * v];
    const z = lod.position[3 * v + 2];
    const e = boxes.get(b);
    if (!e) boxes.set(b, [b, x, z, x, z]);
    else {
      e[1] = Math.min(e[1], x); e[2] = Math.min(e[2], z); e[3] = Math.max(e[3], x); e[4] = Math.max(e[4], z);
    }
  }
  return Float32Array.from([...boxes.values()].flat());
}

/** Whether a building (boxes: boxesOf's) stands within r + margin of (x, z). */
export function crowded(x: number, z: number, r: number, boxes: Float32Array, margin: number): boolean {
  const reach = r + margin;
  for (let k = 0; k + 4 < boxes.length; k += 5) {
    const dx = Math.max(boxes[k + 1] - x, 0, x - boxes[k + 3]);
    const dz = Math.max(boxes[k + 2] - z, 0, z - boxes[k + 4]);
    if (dx * dx + dz * dz < reach * reach) return true;
  }
  return false;
}

// ---------------------------------------------------------------- a building's volume
//
// A building's volume is the solid its triangles close: over its footprint, under its roof and above its underside. The
// chunks' triangles face out (counter-clockwise seen from outside), so a point is in the building where, of the
// triangles over it in plan and above it, more face up than down (each roof over it counts +1, each underside over it
// −1). A building open underneath (its walls reaching down into the ground) has no underside: there the ground is its
// floor, and what lies under it is the ground's business, not the building's (see the lifts' ground clearance). A
// building cantilevered out over a slope, or closed underneath where the bake cut it, has its underside: a point under
// that is in the open air.

/**
 * A building's triangles with a footprint (roofs, undersides, sloping walls), the sign of each one's facing (+1 up, −1
 * down), each one's highest and lowest point, all its triangles (for boxes), and its bounding circle in plan and heights.
 */
interface Volume {
  faces: Float32Array; sign: Int8Array; high: Float32Array; low: Float32Array; tris: Float32Array;
  cx: number; cz: number; r: number; top: number; bottom: number;
  /** Its faces by the cells of a grid over its bounds that their plan bounds touch: cell c's are at[start[c]..start[c + 1]). */
  cell: number; cols: number; rows: number; start: Int32Array; at: Int32Array;
}

const VOLUMES = new WeakMap<HouseShape, Volume>();

function volumeOf(h: HouseShape): Volume {
  let v = VOLUMES.get(h);
  if (v) return v;
  const t = h.tris;
  const faces: number[] = [];
  const sign: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  let bottom = Infinity;
  for (let k = 0; k < t.length; k += 9) {
    bottom = Math.min(bottom, t[k + 1], t[k + 4], t[k + 7]);
    // Twice the plan area, signed: the normal's y is −area2 (x east, z south).
    const area2 = planArea2(t, k);
    if (Math.abs(area2) <= 2e-4) continue;
    for (let c = 0; c < 9; c++) faces.push(t[k + c]);
    sign.push(area2 < 0 ? 1 : -1);
    high.push(Math.max(t[k + 1], t[k + 4], t[k + 7]));
    low.push(Math.min(t[k + 1], t[k + 4], t[k + 7]));
  }
  const b = h.box;
  const cell = Math.max(1, Math.max(b[2] - b[0], b[3] - b[1]) / 32);
  const cols = Math.max(1, Math.ceil((b[2] - b[0]) / cell));
  const rows = Math.max(1, Math.ceil((b[3] - b[1]) / cell));
  const lists: number[][] = Array.from({ length: cols * rows }, () => []);
  const cl = (v: number, n: number) => Math.min(n - 1, Math.max(0, v));
  for (let k = 0, n = 0; k < faces.length; k += 9, n++) {
    const c0 = cl(Math.floor((Math.min(faces[k], faces[k + 3], faces[k + 6]) - b[0]) / cell), cols);
    const c1 = cl(Math.floor((Math.max(faces[k], faces[k + 3], faces[k + 6]) - b[0]) / cell), cols);
    const r0 = cl(Math.floor((Math.min(faces[k + 2], faces[k + 5], faces[k + 8]) - b[1]) / cell), rows);
    const r1 = cl(Math.floor((Math.max(faces[k + 2], faces[k + 5], faces[k + 8]) - b[1]) / cell), rows);
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) lists[r * cols + c].push(n);
  }
  const start = new Int32Array(cols * rows + 1);
  for (let c = 0; c < lists.length; c++) start[c + 1] = start[c] + lists[c].length;
  v = {
    faces: Float32Array.from(faces), sign: Int8Array.from(sign), high: Float32Array.from(high), low: Float32Array.from(low),
    tris: t, cx: (b[0] + b[2]) / 2, cz: (b[1] + b[3]) / 2, r: Math.hypot(b[2] - b[0], b[3] - b[1]) / 2, top: h.topY, bottom,
    cell, cols, rows, start, at: Int32Array.from(lists.flat()),
  };
  VOLUMES.set(h, v);
  return v;
}

/** The range of v.at holding the faces whose plan bounds may hold (x, z) (a point in the building's bounds). */
function cellOf(v: Volume, h: HouseShape, x: number, z: number): [number, number] {
  const b = h.box;
  const c = Math.min(v.cols - 1, Math.max(0, Math.floor((x - b[0]) / v.cell)));
  const r = Math.min(v.rows - 1, Math.max(0, Math.floor((z - b[1]) / v.cell)));
  return [v.start[r * v.cols + c], v.start[r * v.cols + c + 1]];
}

/** The height at (x, z) of face k (an index into faces' nine numbers each) of t, or NaN off it in plan. */
function faceAt(t: ArrayLike<number>, k: number, x: number, z: number): number {
  const ax = t[k], az = t[k + 2], bx = t[k + 3], bz = t[k + 5], cx = t[k + 6], cz = t[k + 8];
  if ((x < ax && x < bx && x < cx) || (x > ax && x > bx && x > cx) || (z < az && z < bz && z < cz) || (z > az && z > bz && z > cz)) return NaN;
  const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
  if (Math.abs(d) < 1e-12) return NaN;
  const l0 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
  const l1 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
  const l2 = 1 - l0 - l1;
  if (l0 < -1e-9 || l1 < -1e-9 || l2 < -1e-9) return NaN;
  return l0 * t[k + 1] + l1 * t[k + 4] + l2 * t[k + 7];
}

/** The building's roof over (x, z) (its highest upward face there), m: −∞ off its footprint. */
export function roofAt(h: HouseShape, x: number, z: number): number {
  const b = h.box;
  if (x < b[0] - 1e-6 || x > b[2] + 1e-6 || z < b[1] - 1e-6 || z > b[3] + 1e-6) return -Infinity;
  const v = volumeOf(h);
  let best = -Infinity;
  const [i0, i1] = cellOf(v, h, x, z);
  for (let i = i0; i < i1; i++) {
    const n = v.at[i];
    if (v.sign[n] < 0 || v.high[n] <= best) continue;
    const y = faceAt(v.faces, 9 * n, x, z);
    if (y > best) best = y;
  }
  return best;
}

/**
 * The stretches of height at (x, z) that are in the building, from the top down: [hi, lo] pairs (lo −∞ where it is open
 * underneath there). None off its footprint.
 */
export function columnAt(h: HouseShape, x: number, z: number): number[] {
  const b = h.box;
  if (x < b[0] - 1e-6 || x > b[2] + 1e-6 || z < b[1] - 1e-6 || z > b[3] + 1e-6) return [];
  const v = volumeOf(h);
  const hits: [number, number][] = [];
  const [i0, i1] = cellOf(v, h, x, z);
  for (let i = i0; i < i1; i++) {
    const n = v.at[i];
    const y = faceAt(v.faces, 9 * n, x, z);
    if (!Number.isNaN(y)) hits.push([y, v.sign[n]]);
  }
  hits.sort((p, q) => q[0] - p[0]);
  const out: number[] = [];
  let w = 0;
  for (const [y, s] of hits) {
    const was = w > 0;
    w += s;
    if (!was && w > 0) out.push(y);
    else if (was && w <= 0) out.push(y);
  }
  if (out.length % 2 === 1) out.push(-Infinity);
  return out;
}

/** Whether a point is in the building's volume. */
export function inBuilding(h: HouseShape, x: number, y: number, z: number): boolean {
  const b = h.box;
  if (x < b[0] - 1e-6 || x > b[2] + 1e-6 || z < b[1] - 1e-6 || z > b[3] + 1e-6) return false;
  const v = volumeOf(h);
  if (y >= v.top) return false;
  let w = 0;
  const [i0, i1] = cellOf(v, h, x, z);
  for (let i = i0; i < i1; i++) {
    const n = v.at[i];
    if (v.high[n] <= y) continue;
    const f = faceAt(v.faces, 9 * n, x, z);
    if (f > y) w += v.sign[n];
  }
  return w > 0;
}

// Scratch polygons for boxInBuilding's clipping: up to 24 points of (x, z, y).
const _a = new Float64Array(72);
const _b = new Float64Array(72);

/** Clips the polygon src (n points of x, z, y) to the side of `axis` (0: x, 1: z, 2: y) where sign × value ≤ sign × bound. */
function clip(src: Float64Array, n: number, dst: Float64Array, axis: 0 | 1 | 2, sign: 1 | -1, bound: number): number {
  let m = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const pi = sign * (src[3 * i + axis] - bound);
    const pj = sign * (src[3 * j + axis] - bound);
    if (pi <= 0) {
      dst[3 * m] = src[3 * i]; dst[3 * m + 1] = src[3 * i + 1]; dst[3 * m + 2] = src[3 * i + 2];
      m++;
    }
    if ((pi < 0 && pj > 0) || (pi > 0 && pj < 0)) {
      const f = pi / (pi - pj);
      for (let c = 0; c < 3; c++) dst[3 * m + c] = src[3 * i + c] + f * (src[3 * j + c] - src[3 * i + c]);
      m++;
    }
  }
  return m;
}

/**
 * Whether a box (b: its bounds in its own frame, x0, y0, z0, x1, y1, z1) placed at (x, y, z) and turned by yaw as
 * three.js turns it (Matrix4.makeRotationY) overlaps the building's volume: some triangle of the building (roof, wall or
 * underside) passes through the box, or the box lies wholly within the building.
 */
export function boxInBuilding(h: HouseShape, x: number, y: number, z: number, yaw: number, b: ArrayLike<number>): boolean {
  const v = volumeOf(h);
  const bottom = y + b[1];
  const top = y + b[4];
  if (bottom >= v.top || top <= v.bottom) return false;
  const reach = Math.hypot(Math.max(-b[0], b[3]), Math.max(-b[2], b[5]));
  if (Math.hypot(x - v.cx, z - v.cz) > v.r + reach) return false;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const t = v.tris;
  for (let k = 0; k < t.length; k += 9) {
    if (Math.max(t[k + 1], t[k + 4], t[k + 7]) <= bottom || Math.min(t[k + 1], t[k + 4], t[k + 7]) >= top) continue;
    if (Math.min(t[k], t[k + 3], t[k + 6]) > x + reach || Math.max(t[k], t[k + 3], t[k + 6]) < x - reach) continue;
    if (Math.min(t[k + 2], t[k + 5], t[k + 8]) > z + reach || Math.max(t[k + 2], t[k + 5], t[k + 8]) < z - reach) continue;
    // Into the box's frame: world = (lx c + lz s, −lx s + lz c).
    for (let p = 0; p < 3; p++) {
      const dx = t[k + 3 * p] - x;
      const dz = t[k + 3 * p + 2] - z;
      _a[3 * p] = dx * c - dz * s;
      _a[3 * p + 1] = dx * s + dz * c;
      _a[3 * p + 2] = t[k + 3 * p + 1];
    }
    let m = clip(_a, 3, _b, 0, -1, b[0]);
    m = clip(_b, m, _a, 0, 1, b[3]);
    m = clip(_a, m, _b, 1, -1, b[2]);
    m = clip(_b, m, _a, 1, 1, b[5]);
    m = clip(_a, m, _b, 2, -1, bottom);
    m = clip(_b, m, _a, 2, 1, top);
    if (m > 0) return true;
  }
  // No triangle passes through it: it is wholly in the building or wholly out of it.
  const lx = (b[0] + b[3]) / 2;
  const lz = (b[2] + b[5]) / 2;
  return inBuilding(h, x + lx * c + lz * s, (bottom + top) / 2, z - lx * s + lz * c);
}

// ---------------------------------------------------------------- stations

/** How a lift's station end meets its building. */
export interface StationFit {
  end: 0 | 1;
  /** The map's edge cuts the lift here (clippedEnds): not a station; its ropes end at the edge. */
  clipped: boolean;
  /** There, the edge's outward normal (0, 0 elsewhere): the edge runs through the station's point across it. */
  edgeX: number; edgeZ: number;
  /** The station is in its building: nothing of it is drawn, its ropes end in the building. */
  inside: boolean;
  /** It has a building, beside its point: its terminal is drawn bare (where it clears the building). */
  beside: boolean;
  /** The station's point as drawn (moved into its building where it is in it), and the unit vector into the line. */
  x: number; z: number; ux: number; uz: number;
  /** How far the drawn point was moved from the map's, along the line (into it: +) and across it, m. */
  moved: { along: number; across: number };
  /** How much that turns the last span at the support before, degrees. */
  turn: number;
  /** The lines the cables run on, across the line (m), and the centre line. */
  lines: number[];
  /** Its building, if it has one (inside or beside); and beside it, whether that holds the ends of its cables. */
  house: HouseShape | null;
  housed: boolean;
  /** The cable's height at the station as drawn, and the ground there (the map's, moved with the station by the
   *  ground's change), m. */
  topY: number; groundY: number;
  /** Where the centre line enters the building (in plan and its height as drawn), and the building's top, m (NaN
   *  unless inside). */
  entryX: number; entryZ: number; entryY: number; houseTopY: number;
}

/** Lowest a lift's cable may come in at its station's ground and still let its carriers clear it, m (depth: theirs). */
export function minCableHeight(lift: Lift, depth: number): number {
  const kind = carrierKind(lift.type);
  return kind ? HANGER[kind] + depth + CLEAR_M : 0;
}

/**
 * How much too near the ground the carriers hanging from a cable at (x, y, z), facing yaw, come, m (≤ 0: clear of it as
 * the lift's rule asks; profile.ts carrierDeficit).
 */
export type Clearance = (x: number, y: number, z: number, yaw: number) => number;

const stationIndex = (lift: Lift, end: 0 | 1) => (end === 0 ? 0 : lift.supports.length - 1);

/**
 * The ground as the lift's own supports give it: at a point, the ground of the span nearest it in plan, interpolated
 * between its two supports. The stand-in where nothing better is known (the app passes the terrain's logic grid).
 */
export function groundUnder(lift: Lift): (x: number, z: number) => number {
  const s = lift.supports;
  return (x, z) => {
    let best = Infinity;
    let y = s[0].groundY;
    for (let i = 0; i + 1 < s.length; i++) {
      const dx = s[i + 1].x - s[i].x;
      const dz = s[i + 1].z - s[i].z;
      const l = dx * dx + dz * dz;
      const t = l > 0 ? Math.min(1, Math.max(0, ((x - s[i].x) * dx + (z - s[i].z) * dz) / l)) : 0;
      const d = Math.hypot(x - s[i].x - t * dx, z - s[i].z - t * dz);
      if (d < best) {
        best = d;
        y = s[i].groundY + t * (s[i + 1].groundY - s[i].groundY);
      }
    }
    return y;
  };
}

/** A 2D point's distance to a triangle (the house's, projected on the ground). */
function distanceToTriangle(px: number, pz: number, t: Float32Array, k: number): number {
  const ax = t[k], az = t[k + 2], bx = t[k + 3], bz = t[k + 5], cx = t[k + 6], cz = t[k + 8];
  const side = (x0: number, z0: number, x1: number, z1: number) => (x1 - x0) * (pz - z0) - (z1 - z0) * (px - x0);
  const s0 = side(ax, az, bx, bz);
  const s1 = side(bx, bz, cx, cz);
  const s2 = side(cx, cz, ax, az);
  if ((s0 >= 0 && s1 >= 0 && s2 >= 0) || (s0 <= 0 && s1 <= 0 && s2 <= 0)) return 0;
  const seg = (x0: number, z0: number, x1: number, z1: number) => {
    const dx = x1 - x0;
    const dz = z1 - z0;
    const l = dx * dx + dz * dz;
    const t = l > 0 ? Math.min(1, Math.max(0, ((px - x0) * dx + (pz - z0) * dz) / l)) : 0;
    return Math.hypot(px - x0 - t * dx, pz - z0 - t * dz);
  };
  return Math.min(seg(ax, az, bx, bz), seg(bx, bz, cx, cz), seg(cx, cz, ax, az));
}

/**
 * Where a station's drawn point may go, along and across (m), nearest first (across counts double); then on forward
 * into the line, up to OUT_M, nearest first.
 */
const CANDIDATES: [number, number][] = (() => {
  const near: [number, number][] = [];
  const out: [number, number][] = [];
  for (let a = -BACK_M; a <= OUT_M + 1e-9; a += STEP_M) {
    for (let c = -SIDE_M; c <= SIDE_M + 1e-9; c += STEP_M) (a <= AHEAD_M + 1e-9 ? near : out).push([a, c]);
  }
  const by = (p: [number, number], q: [number, number]) => Math.abs(p[0]) + 2 * Math.abs(p[1]) - (Math.abs(q[0]) + 2 * Math.abs(q[1]));
  return [...near.sort(by), ...out.sort(by)];
})();

const DEG = 180 / Math.PI;

/** How near the map's boundary an end support stands for the map's edge to cut the lift there, m. */
export const EDGE_M = 1;

/**
 * By end, where the map's edge cuts the lift: its end support on the map's boundary (within EDGE_M), and the edge's
 * outward normal there; null where it does not.
 */
export function clippedEnds(lift: Lift, meta: Pick<MapMeta, 'W' | 'H' | 'mPerPx'> | undefined): [Edge | null, Edge | null] {
  if (!meta) return [null, null];
  const hx = (meta.W * meta.mPerPx) / 2;
  const hz = (meta.H * meta.mPerPx) / 2;
  const on = (i: number): Edge | null => {
    const s = lift.supports[i];
    if (Math.abs(s.x) - hx >= Math.abs(s.z) - hz) return Math.abs(s.x) >= hx - EDGE_M ? { x: Math.sign(s.x), z: 0 } : null;
    return Math.abs(s.z) >= hz - EDGE_M ? { x: 0, z: Math.sign(s.z) } : null;
  };
  return [on(0), on(lift.supports.length - 1)];
}

/** The map's edge where it cuts a lift: its outward normal (along x or z). */
export interface Edge { x: number; z: number }

/** The fit of an end the map's edge cuts (clippedEnds): its point as the map has it, no station. */
export function clippedFit(lift: Lift, end: 0 | 1, edge: Edge): StationFit {
  return { ...finish(fitSteps(lift, end, null, 0)), clipped: true, edgeX: edge.x, edgeZ: edge.z, beside: false };
}

/**
 * How station end `end` of the lift meets its building (house; null: it has none). minCable: the lowest its cable may
 * come in over the station's ground (minCableHeight); ground: the ground (the app gives the terrain's logic grid);
 * clearance: how much too near the ground its carriers come, hanging at a point (profile.ts; else CLEAR_M under their
 * reach); others: the other buildings near it (neighboursOf), which its terminal beside its building keeps out of.
 */
export function fitStation(lift: Lift, end: 0 | 1, house: HouseShape | null, minCable: number,
  ground: (x: number, z: number) => number = groundUnder(lift), clearance?: Clearance, others: readonly HouseShape[] = []): StationFit {
  return finish(fitSteps(lift, end, house, minCable, ground, clearance, others));
}

/** A generator run to its end at once: its result. */
export function finish<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/** Carrier positions checked against the ground between two steps of a station's fit. */
const POINTS_PER_STEP = 128;

/** fitStation in steps: it yields after every place tried and every POINTS_PER_STEP carrier positions checked. */
export function* fitSteps(lift: Lift, end: 0 | 1, house: HouseShape | null, minCable: number,
  ground: (x: number, z: number) => number = groundUnder(lift), clearance?: Clearance, others: readonly HouseShape[] = []): Generator<void, StationFit, void> {
  // How far its carriers reach below the cable; and how much too near the ground they come, hanging at a point.
  const reach = Math.max(0, minCable - CLEAR_M);
  const short = clearance ?? ((x: number, y: number, z: number) => ground(x, z) + CLEAR_M - (y - reach));
  const i = stationIndex(lift, end);
  const s = lift.supports[i];
  const { dx, dz } = supportAxis(lift, i);
  const into = end === 0 ? 1 : -1;
  const g = TRACK_HALF_GAUGE[lift.type];
  const lines = g > 0 ? [-g, 0, g] : [0];
  const fit: StationFit = {
    end, clipped: false, edgeX: 0, edgeZ: 0, inside: false, beside: house !== null, x: s.x, z: s.z, ux: into * dx, uz: into * dz, moved: { along: 0, across: 0 },
    turn: 0, lines, house, housed: false, topY: s.topY, groundY: s.groundY, entryX: NaN, entryZ: NaN, entryY: NaN, houseTopY: NaN,
  };
  if (!house || lift.supports.length < 2) return fit;
  // Near it: within NEAR_M of it, or within its bounds (a courtyard, the inside of an L).
  const b = house.box;
  let near = s.x >= b[0] && s.x <= b[2] && s.z >= b[1] && s.z <= b[3] ? 0 : Infinity;
  for (let k = 0; k < house.tris.length && near > NEAR_M; k += 9) near = Math.min(near, distanceToTriangle(s.x, s.z, house.tris, k));
  if (near > NEAR_M) return fit;
  // The support before, and the rope's slope at the station run on beyond it (rise per metre away from the line).
  const o = lift.supports[end === 0 ? 1 : lift.supports.length - 2];
  const span = spanOf(o, s);
  const yo = lineY(lift.type, o);
  const ys = lineY(lift.type, s);
  const slope = span > 0 ? (ys - yo + 4 * CABLE_SAG[lift.type] * span) / span : 0;
  const old = [s.x - o.x, ys - yo, s.z - o.z];
  const oldLen = Math.hypot(old[0], old[1], old[2]);
  const ux = fit.ux;
  const uz = fit.uz;
  // A funicular's track is laid where the map has it: its station stays put.
  const candidates: [number, number][] = lift.type === 'funicular' ? [[0, 0]] : CANDIDATES;
  const circulating = g > 0 && !shuttles(lift);
  /**
   * In it: the first candidate place (nearest first) where its terminal fits in the building and its carriers come in,
   * with their floor `entryRoom` over the ground (or the underside) where they come in. Sets the fit; false where none.
   */
  const inside = function* (entryRoom: number): Generator<void, boolean, void> {
    for (const [a, c] of candidates) {
      yield;
      const qx = s.x + a * ux - c * uz;
      const qz = s.z + a * uz + c * ux;
      // The drawn last span's heading, into the line.
      const hx = o.x - qx;
      const hz = o.z - qz;
      const len = Math.hypot(hx, hz);
      if (len < 1) continue;
      const nx = hx / len;
      const nz = hz / len;
      if (Math.acos(Math.min(1, nx * ux + nz * uz)) * DEG > MAX_TURN_DEG) continue;
      // The terminal's points: the cables' ends (and IN_M on into the line from them) and the back of the wheel, all over
      // the building's footprint.
      const pts = lines.flatMap((l) => [[qx - l * nz, qz + l * nx], [qx - l * nz + IN_M * nx, qz + l * nx + IN_M * nz]]);
      if (circulating) pts.push([qx - g * nx, qz - g * nz]);
      // The room at the terminal: under the roof over every one of its points; over the ground under every one, and
      // where the building has an underside clear of the ground (open air under it), high enough over that for the
      // carriers turning there to stay in it whole.
      let roomTop = Infinity;
      let roomBottom = -Infinity;
      for (const [px, pz] of pts) {
        const col = columnAt(house, px, pz);
        if (col.length === 0) {
          roomTop = -Infinity;
          break;
        }
        roomTop = Math.min(roomTop, col[0]);
        const gy = ground(px, pz);
        roomBottom = Math.max(roomBottom, gy + CLEAR_M, col[1] > gy + UNDERSIDE_M ? col[1] + reach + END_CLEAR_M : -Infinity);
      }
      if (roomTop === -Infinity) continue;
      // Carriers face into the line. Each cable's line leaves the building's bounds at reachOf (by line), m from here.
      const yaw = Math.atan2(nx, nz);
      const reachOf = lines.map((l) => {
        const x0 = qx - l * nz;
        const z0 = qz + l * nx;
        let d1 = Infinity;
        for (const [o0, dir, lo, hi] of [[x0, nx, b[0] - 1, b[2] + 1], [z0, nz, b[1] - 1, b[3] + 1]]) {
          if (Math.abs(dir) > 1e-9) d1 = Math.min(d1, Math.max((lo - o0) / dir, (hi - o0) / dir));
          else if (o0 < lo || o0 > hi) d1 = -Infinity;
        }
        return Math.max(0, Math.min(len - Y_STEP_M, d1));
      });
      const ropeAt = (y: number) => {
        const q = { ...s, x: qx, z: qz, topY: y };
        return (d: number) => (end === 0 ? cableY(lift.type, q, o, d / len) : cableY(lift.type, o, q, 1 - d / len));
      };
      /**
       * With the cable at height y at the terminal: each cable, on its way from the support before, comes into the
       * building before it would meet the ground, through a wall where the carriers fit under it (between the building's
       * underside, or the ground, and its roof there: they go in whole, none vanishing under it or over it), and the
       * carriers clear the ground for 8 m out from there.
       */
      const share = (d: number) => (lift.type === 'funicular' ? 0 : 1 - d / len);
      const at0 = ropeAt(0);
      // Along each cable's line, in Y_STEP_M steps back from the building's reach (k: the step), as they are needed: the
      // building's column there, the ground, and how much too near the ground the carriers come with the cable at 0 there.
      interface Spot { col: number[]; ground: number; over0: number; rope0: number; share: number }
      const spots = lines.map(() => new Map<number, Spot>());
      const spotAt = (li: number, k: number): Spot => {
        let p = spots[li].get(k);
        if (!p) {
          const d = reachOf[li] - k * Y_STEP_M;
          const px = qx - lines[li] * nz + d * nx;
          const pz = qz + lines[li] * nx + d * nz;
          const rope0 = at0(d);
          const gy = ground(px, pz);
          p = { col: columnAt(house, px, pz), ground: gy, over0: rope0 - reach - gy, rope0, share: share(d) };
          spots[li].set(k, p);
        }
        return p;
      };
      // Where each cable last came into the building, m from here (comesIn's).
      const entered = lines.map(() => 0);
      const comesIn = (y: number) => {
        const near = lines.every((_, li) => {
          // Within the building's reach: where the rope enters it, over the ground till then.
          let entry = -1;
          let floor = -Infinity;
          for (let k = 0, d = reachOf[li]; d >= 0 && entry < 0; k++, d = reachOf[li] - k * Y_STEP_M) {
            const p = spotAt(li, k);
            const yd = p.rope0 + y * p.share;
            for (let j = 0; j + 1 < p.col.length && entry < 0; j += 2) {
              if (yd < p.col[j] && yd > p.col[j + 1]) {
                entry = k;
                floor = p.col[j + 1];
              }
            }
            if (entry < 0 && yd < p.ground) return false;
          }
          if (entry < 0) return false;
          if (lift.type === 'funicular') return true;
          const de = reachOf[li] - entry * Y_STEP_M;
          entered[li] = de;
          const pe = spotAt(li, entry);
          if (pe.rope0 + y * pe.share - reach < Math.max(floor, pe.ground) + entryRoom) return false;
          // Its carriers clear the ground by CLEAR_M as they come in, APPROACH_M out from there.
          for (let k = entry - 2; reachOf[li] - k * Y_STEP_M <= Math.min(len, de + APPROACH_M); k -= 2) {
            const p = spotAt(li, k);
            if (p.over0 + y * p.share < CLEAR_M + entryRoom - END_CLEAR_M - 1e-3) return false;
          }
          return true;
        });
        // Out of its reach the rope only has to stay over the ground.
        return near && (lift.type === 'funicular' || y >= farLowest());
      };
      // The rope's height at a point of the span is linear in the terminal's cable height y (the support before's weight
      // stays): its height there with the cable at 0, and the terminal's share of it (by line, then every 2 m back).
      /** The lowest cable height at the terminal at which the rope stays over the ground out of the building's reach. */
      let far = NaN;
      const farLowest = () => {
        if (Number.isNaN(far)) {
          far = -Infinity;
          for (let li = 0; li < lines.length; li++) {
            const l = lines[li];
            for (let d = len - Y_STEP_M; d > reachOf[li]; d -= 2) {
              far = Math.max(far, (ground(qx - l * nz + d * nx, qz + l * nx + d * nz) - at0(d)) / share(d));
            }
          }
        }
        return far;
      };
      /** With the cable at height y at the terminal: how much too near the ground its carriers come on the last span. */
      let shortAt0: number[] | null = null;
      const fillShort = function* (): Generator<void, void, void> {
        const out: number[] = [];
        for (const l of lines) {
          for (let d = 0; d <= len; d += 2) {
            out.push(short(qx - l * nz + d * nx, at0(d), qz + l * nx + d * nz, yaw));
            if (out.length % POINTS_PER_STEP === 0) yield;
          }
        }
        shortAt0 = out;
      };
      const worst = (y: number) => {
        if (!shortAt0) throw new Error('fillShort first');
        // Beyond APPROACH_M out from where each cable comes into the building (comesIn(y) just said it does).
        let w = -Infinity;
        const n = Math.floor(len / 2) + 1;
        for (let li = 0; li < lines.length; li++) {
          for (let k = Math.ceil((entered[li] + APPROACH_M) / 2); k < n; k++) w = Math.max(w, shortAt0[li * n + k] - y * share(2 * k));
        }
        return w;
      };
      // The rope's line run on to there, if that lets it in; else as near to that as does, from where its carriers stand
      // clear of the underside (or the ground) at the terminal up to just under the roof.
      const run = ys + slope * (len - span);
      let y = NaN;
      if (lift.type === 'funicular') {
        if (comesIn(ys)) y = ys;
      } else {
        const lo = roomBottom;
        const hi = Math.min(roomTop - END_CLEAR_M, house.topY - CLEAR_M);
        if (lo > hi + 1e-9) continue;
        const first = Math.min(hi, Math.max(lo, run));
        const tries = [first];
        for (let k = 1; k * Y_STEP_M <= hi - lo + Y_STEP_M; k++) {
          if (first + k * Y_STEP_M <= hi + 1e-9) tries.push(first + k * Y_STEP_M);
          if (first - k * Y_STEP_M >= lo - 1e-9) tries.push(first - k * Y_STEP_M);
        }
        // Of the heights that let it in, the nearest to the line run on whose carriers clear the ground the whole span;
        // where none does, the one whose come nearest to it.
        tries.sort((p, q) => Math.abs(p - run) - Math.abs(q - run));
        let best = Infinity;
        for (const t of tries) {
          if (!comesIn(t)) continue;
          if (clearance && !shortAt0) yield* fillShort();
          const w = clearance ? worst(t) : 0;
          if (w < best - 1e-3) {
            best = w;
            y = t;
          }
          if (w <= 1e-3) break;
        }
      }
      if (Number.isNaN(y)) continue;
      const rope = ropeAt(y);
      const now = [qx - o.x, y - yo, qz - o.z];
      const cos = (old[0] * now[0] + old[1] * now[1] + old[2] * now[2]) / (oldLen * Math.hypot(now[0], now[1], now[2]));
      const turn = Math.acos(Math.min(1, cos)) * DEG;
      if (turn > MAX_TURN_DEG) continue;
      fit.inside = true;
      fit.beside = false;
      fit.x = qx;
      fit.z = qz;
      fit.ux = nx;
      fit.uz = nz;
      fit.moved = { along: a, across: c };
      fit.turn = turn;
      fit.groundY = s.groundY + ground(qx, qz) - ground(s.x, s.z);
      fit.houseTopY = house.topY;
      if (lift.type !== 'funicular') fit.topY = y;
      // Where the centre line comes into the building, from the support before.
      fit.entryX = qx;
      fit.entryZ = qz;
      fit.entryY = lineY(lift.type, { ...s, topY: y });
      for (let d = len; d >= 0; d -= 0.25) {
        if (inBuilding(house, qx + d * nx, rope(d), qz + d * nz)) {
          fit.entryX = qx + d * nx;
          fit.entryZ = qz + d * nz;
          fit.entryY = rope(d);
          break;
        }
      }
      return true;
    }
    return false;
  };
  if (yield* inside(END_CLEAR_M)) return fit;
  // Beside it: its bare terminal at its point, where that clears the building; where the building stands over the
  // point and holds the ends of its cables (the whole of its wheel's arc), it houses them; else as near its point,
  // behind it, to its side or forward in front of the building, as the terminal clears it, its ropes and its wheel's
  // arc clear of the building on their way.
  const yawOf = (nx: number, nz: number) => Math.atan2(nx, nz);
  const terminal = (qx: number, qz: number, nx: number, nz: number, y: number) => {
    const gy = s.groundY + ground(qx, qz) - ground(s.x, s.z);
    const box = modelBounds(stationModel(lift.type, Math.max(1, y - gy), true));
    return [house, ...others].every((h) => !boxInBuilding(h, qx, gy, qz, yawOf(nx, nz), box));
  };
  // The cables (a circulating lift's two; a shuttle's or a drag lift's as they run).
  const cables = circulating ? [-g, g] : lines;
  const held: [number, number][] = circulating
    ? Array.from({ length: WHEEL_SEGMENTS + 1 }, (_, k) => {
      const t = (Math.PI * k) / WHEEL_SEGMENTS;
      return [s.x - g * Math.cos(t) * uz - g * Math.sin(t) * ux, s.z + g * Math.cos(t) * ux - g * Math.sin(t) * uz];
    })
    : cables.map((l) => [s.x - l * uz, s.z + l * ux]);
  fit.housed = roofAt(house, s.x, s.z) > -Infinity && held.every(([x, z]) => inBuilding(house, x, s.topY, z));
  if (lift.type === 'funicular' || fit.housed || terminal(s.x, s.z, ux, uz, s.topY)) return fit;
  for (const [a, c] of CANDIDATES) {
    if (a > OUT_M || a < -BESIDE_BACK_M || Math.abs(c) > BESIDE_SIDE_M) continue;
    yield;
    const qx = s.x + a * ux - c * uz;
    const qz = s.z + a * uz + c * ux;
    const hx = o.x - qx;
    const hz = o.z - qz;
    const len = Math.hypot(hx, hz);
    if (len < 1) continue;
    const nx = hx / len;
    const nz = hz / len;
    const y = ys + slope * (len - span);
    const now = [qx - o.x, y - yo, qz - o.z];
    const turn = Math.acos(Math.min(1, (old[0] * now[0] + old[1] * now[1] + old[2] * now[2]) / (oldLen * Math.hypot(now[0], now[1], now[2])))) * DEG;
    if (turn > MAX_TURN_DEG || !terminal(qx, qz, nx, nz, y)) continue;
    const q = { ...s, x: qx, z: qz, topY: y };
    const rope = (d: number) => (end === 0 ? cableY(lift.type, q, o, d / len) : cableY(lift.type, o, q, 1 - d / len));
    let clear = true;
    for (let d = 0; d < Math.min(len, BESIDE_ROPE_M) && clear; d += 0.5) {
      for (const l of cables) {
        const px = qx - l * nz + d * nx;
        const pz = qz + l * nx + d * nz;
        if (inBuilding(house, px, rope(d), pz) || rope(d) < ground(px, pz)) clear = false;
      }
    }
    for (let k = 1; k < WHEEL_SEGMENTS && clear; k++) {
      const t = (Math.PI * k) / WHEEL_SEGMENTS;
      if (inBuilding(house, qx - g * Math.cos(t) * nz - g * Math.sin(t) * nx, y, qz + g * Math.cos(t) * nx - g * Math.sin(t) * nz)) clear = false;
    }
    if (!clear) continue;
    fit.x = qx;
    fit.z = qz;
    fit.ux = nx;
    fit.uz = nz;
    fit.moved = { along: a, across: c };
    fit.turn = turn;
    fit.topY = y;
    fit.groundY = s.groundY + ground(qx, qz) - ground(s.x, s.z);
    return fit;
  }
  // Nowhere beside it either (its building, or one next to it, stands where a terminal would): in it after all, where
  // its carriers come in nearest whole, their floor no more than LAST_DIP_M under the ground where they come in.
  yield* inside(-LAST_DIP_M);
  return fit;
}

/** The lift as drawn: its stations where fitted, and their cable heights (the lift itself where nothing changes). */
export function fittedLift(lift: Lift, fits: readonly StationFit[]): Lift {
  const changed = fits.filter((f) => {
    const s = lift.supports[stationIndex(lift, f.end)];
    return f.topY !== s.topY || f.x !== s.x || f.z !== s.z || f.groundY !== s.groundY;
  });
  if (changed.length === 0) return lift;
  const supports = lift.supports.slice();
  for (const f of changed) {
    const i = stationIndex(lift, f.end);
    supports[i] = { ...supports[i], x: f.x, z: f.z, topY: f.topY, groundY: f.groundY };
  }
  return { ...lift, supports };
}

/**
 * Whether a carrier at (x, y, z) (its model's origin), turned by yaw, is not drawn (box: its model's bounds,
 * models.ts modelBounds): while its box overlaps the building of one of the lift's stations, and while its middle is
 * past an end the map's edge cuts.
 */
export function hiddenBy(fits: readonly StationFit[], x: number, y: number, z: number, yaw: number, box: ArrayLike<number>): boolean {
  for (const f of fits) {
    // Past the map's edge (its middle on it or beyond it).
    if (f.clipped && (x - f.x) * f.edgeX + (z - f.z) * f.edgeZ >= 0) return true;
    if (f.house && boxInBuilding(f.house, x, y, z, yaw, box)) return true;
  }
  return false;
}

/** A station model fits the terrain as drawn under it (modelOnTerrain) where that rises over its ground by no more than
 *  half its height and MODEL_SUNK_M, and falls under it by no more than its height and (a hall's walls) MODEL_HANG_M;
 *  a bare terminal's legs reach down as far as its height. */
export const MODEL_SUNK_M = 3;
export const MODEL_HANG_M = 4;

/**
 * How far the terrain as drawn (terrain; NaN where unknown) rises over the ground of station end `end`'s model (bare:
 * its terminal) and falls under it, at worst over the model's footprint on a 1 m grid, m (NaN: unknown).
 */
export function modelOnTerrain(lift: Lift, end: 0 | 1, bare: boolean, terrain: (x: number, z: number) => number): { sunk: number; hang: number } {
  const i = stationIndex(lift, end);
  const s = lift.supports[i];
  const h = Math.max(1, s.topY - s.groundY);
  const b = modelBounds(stationModel(lift.type, h, bare));
  const { dx, dz } = supportAxis(lift, i);
  const into = end === 0 ? 1 : -1;
  const yaw = Math.atan2(into * dx, into * dz);
  const c = Math.cos(yaw);
  const sn = Math.sin(yaw);
  let lo = Infinity;
  let hi = -Infinity;
  const nx = Math.max(1, Math.ceil(b[3] - b[0]));
  const nz = Math.max(1, Math.ceil(b[5] - b[2]));
  for (let a = 0; a <= nx; a++) {
    for (let k = 0; k <= nz; k++) {
      const lx = b[0] + ((b[3] - b[0]) * a) / nx;
      const lz = b[2] + ((b[5] - b[2]) * k) / nz;
      const t = terrain(s.x + lx * c + lz * sn, s.z - lx * sn + lz * c);
      if (Number.isNaN(t)) return { sunk: NaN, hang: NaN };
      lo = Math.min(lo, t);
      hi = Math.max(hi, t);
    }
  }
  return { sunk: hi - s.groundY, hang: s.groundY - lo };
}

/** Whether station end `end`'s model (bare: its terminal) fits the terrain as drawn (see MODEL_SUNK_M); unknown: it does. */
export function fitsTerrain(lift: Lift, end: 0 | 1, bare: boolean, terrain?: (x: number, z: number) => number): boolean {
  if (!terrain) return true;
  const s = lift.supports[stationIndex(lift, end)];
  const h = Math.max(1, s.topY - s.groundY);
  const { sunk, hang } = modelOnTerrain(lift, end, bare, terrain);
  if (Number.isNaN(sunk)) return true;
  return sunk <= Math.min(h / 2, MODEL_SUNK_M) + 1e-6 && hang <= (bare ? h : Math.min(h, MODEL_HANG_M)) + 1e-6;
}

/**
 * Which station model is drawn at station end `end` of the lift as drawn (fit: its fitStation; matched: it has a
 * building of the map; crowded: a building of the map stands near, crowded's; terrain: the terrain as drawn there,
 * drawnGround.ts): none in its building; beside it, a hall where its box clears the building and fits the terrain,
 * else the bare terminal where that clears it, else none (the building stands where the terminal would: it houses the
 * wheel); without a building of its own, the full model where it fits the terrain, else the bare terminal; bare where
 * crowded (but a hall: its cars would turn in the air). None at an end the map's edge cuts.
 */
export function stationDrawn(lift: Lift, end: 0 | 1, fit: StationFit, matched: boolean, crowdedNear: boolean,
  terrain?: (x: number, z: number) => number): 'full' | 'bare' | null {
  if (fit.inside || fit.clipped) return null;
  const hall = lift.type === 'cable_car' || lift.type === 'gondola' || lift.type === 'mixed_lift' || lift.type === 'funicular';
  const house = fit.house;
  if (house) {
    const i = stationIndex(lift, end);
    const s = lift.supports[i];
    const h = Math.max(1, s.topY - s.groundY);
    const { dx, dz } = supportAxis(lift, i);
    const into = end === 0 ? 1 : -1;
    const yaw = Math.atan2(into * dx, into * dz);
    const clear = (bare: boolean) => !boxInBuilding(house, s.x, s.groundY, s.z, yaw, modelBounds(stationModel(lift.type, h, bare)));
    if (hall && clear(false) && fitsTerrain(lift, end, false, terrain)) return 'full';
    return clear(true) ? 'bare' : null;
  }
  void matched;
  if (!hall && crowdedNear) return 'bare';
  return fitsTerrain(lift, end, false, terrain) ? 'full' : 'bare';
}

/**
 * The lift's cables as drawn (lift: fittedLift's): polylines of x, y, z, closed where a loop is drawn whole. Circulating
 * lifts' loop round the bull wheels; at a station in its building the loop is open: the up and down cables each end
 * where their line enters the building (INTO_M in); at an end the map's edge cuts, it is open too: the cables end at
 * the edge. None for magic carpets and funiculars (their track is a model).
 */
export function cableRuns(lift: Lift, fits: readonly StationFit[]): { points: number[]; closed: boolean }[] {
  if (lift.type === 'magic_carpet' || lift.type === 'funicular' || lift.supports.length < 2) return [];
  const open = (end: 0 | 1) => fits.find((f) => f.end === end && ((f.inside && f.house) || f.clipped)) ?? null;
  const f0 = open(0);
  const f1 = open(1);
  const up = cableLine(lift, 1);
  const last = lift.supports.length - 1;
  let lines: number[][];
  if (TRACK_HALF_GAUGE[lift.type] === 0) lines = [up];
  else if (shuttles(lift)) lines = [up, cableLine(lift, -1)];
  else {
    const down = cableLine(lift, -1);
    const back: number[] = [];
    for (let i = down.length - 3; i >= 0; i -= 3) back.push(down[i], down[i + 1], down[i + 2]);
    if (!f0 && !f1) {
      const loop = [...up, ...wheelPoints(lift, last, 1, WHEEL_SEGMENTS), ...back, ...wheelPoints(lift, 0, -1, WHEEL_SEGMENTS)];
      loop.push(up[0], up[1], up[2]);
      return [{ points: loop, closed: true }];
    }
    // Open at the station(s) in a building or at the edge: round the other's wheel, or the two cables apart.
    if (f0 && f1) lines = [up, down];
    else if (f0) lines = [[...up, ...wheelPoints(lift, last, 1, WHEEL_SEGMENTS), ...back]];
    else lines = [[...back, ...wheelPoints(lift, 0, -1, WHEEL_SEGMENTS), ...up]];
  }
  const out: { points: number[]; closed: boolean }[] = [];
  for (const line of lines) {
    let pts = line;
    for (const f of [f0, f1]) {
      if (!f) continue;
      if (f.clipped) {
        if (endsAt(pts, 0, f)) pts = toEdge(pts, f);
        if (pts.length >= 6 && endsAt(pts, pts.length - 3, f)) pts = reversed(toEdge(reversed(pts), f));
        continue;
      }
      if (endsAt(pts, 0, f)) pts = intoBuilding(pts, f);
      if (pts.length >= 6 && endsAt(pts, pts.length - 3, f)) pts = reversed(intoBuilding(reversed(pts), f));
    }
    if (pts.length >= 6) out.push({ points: pts, closed: false });
  }
  return out;
}

/** Whether the polyline's point at k is one of station `f`'s cable ends (by its drawn point, the gauge across). */
function endsAt(pts: number[], k: number, f: StationFit): boolean {
  const rx = pts[k] - f.x;
  const rz = pts[k + 2] - f.z;
  const across = -rx * f.uz + rz * f.ux;
  return Math.abs(rx * f.ux + rz * f.uz) < 1 && Math.abs(across) <= Math.max(0, ...f.lines.map(Math.abs)) + 1;
}

/**
 * A polyline leaving the end the map's edge cuts (f) from its first point: from where it crosses the edge (run on, or
 * cut back, along its first piece to the edge).
 */
function toEdge(pts: number[], f: StationFit): number[] {
  const past = (k: number) => (pts[k] - f.x) * f.edgeX + (pts[k + 2] - f.z) * f.edgeZ;
  let k = 0;
  while (k + 6 < pts.length && past(k + 3) >= 0) k += 3;
  const a = past(k);
  const b = past(k + 3);
  if (Math.abs(a - b) < 1e-9) return pts.slice(k);
  // Where the piece from k to k + 3 (or its line) crosses the edge.
  const t = a / (a - b);
  const p = [0, 1, 2].map((c) => pts[k + c] + t * (pts[k + 3 + c] - pts[k + c]));
  return [...p, ...pts.slice(k + 3)];
}

const reversed = (pts: number[]) => {
  const out: number[] = [];
  for (let i = pts.length - 3; i >= 0; i -= 3) out.push(pts[i], pts[i + 1], pts[i + 2]);
  return out;
};

/**
 * A polyline leaving station `f` (in its building) from its first point: from where it first enters the building
 * coming from the line, INTO_M on along it; the rest of it as it is (the whole of it where it does not).
 */
function intoBuilding(pts: number[], f: StationFit): number[] {
  const h = f.house!;
  const inB = (x: number, y: number, z: number) => inBuilding(h, x, y, z);
  // The stretch that may meet the building: from the station out to past its farthest corner.
  const b = h.box;
  const reach = Math.max(Math.hypot(b[0] - f.x, b[1] - f.z), Math.hypot(b[2] - f.x, b[1] - f.z), Math.hypot(b[0] - f.x, b[3] - f.z), Math.hypot(b[2] - f.x, b[3] - f.z)) + 1;
  let k = 3;
  while (k + 3 < pts.length && Math.hypot(pts[k] - f.x, pts[k + 2] - f.z) <= reach) k += 3;
  // Coming in from there, the first point in the building.
  if (inB(pts[k], pts[k + 1], pts[k + 2])) return pts;
  for (; k >= 3; k -= 3) {
    const ax = pts[k], ay = pts[k + 1], az = pts[k + 2];
    const bx = pts[k - 3], by = pts[k - 2], bz = pts[k - 1];
    const l = Math.hypot(bx - ax, by - ay, bz - az);
    const n = Math.max(1, Math.ceil(l / 0.25));
    let out = 0;
    for (let m = 1; m <= n; m++) {
      const t = m / n;
      if (!inB(ax + t * (bx - ax), ay + t * (by - ay), az + t * (bz - az))) {
        out = t;
        continue;
      }
      // Between out and t: the wall (or roof), to a centimetre.
      let lo = out;
      let hi = t;
      while ((hi - lo) * l > 0.01) {
        const mid = (lo + hi) / 2;
        if (inB(ax + mid * (bx - ax), ay + mid * (by - ay), az + mid * (bz - az))) hi = mid;
        else lo = mid;
      }
      const e = Math.min(1, hi + INTO_M / l);
      return [ax + e * (bx - ax), ay + e * (by - ay), az + e * (bz - az), ...pts.slice(k)];
    }
  }
  return pts;
}
