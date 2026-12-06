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
 */
import { CABLE_SAG, type Lift } from '../data/formats';
import { cableLine, cableY, lineY, spanOf, supportAxis, TRACK_HALF_GAUGE, wheelPoints } from './cable';
import { carrierKind, HANGER, shuttles } from './carriers';
import { modelBounds, stationModel } from './models';

/** A station point this close to its building's footprint may be in it, m. */
const NEAR_M = 6;
/** How far a station's drawn point may move: back beyond its point, forward into the line, across it, and the step, m. */
const BACK_M = 36;
const AHEAD_M = 3;
const SIDE_M = 6;
const STEP_M = 0.5;
/** How far into the building a station's cable ends are at least, from its front wall, m. */
const IN_M = 0.5;
/** How far a station beside its building may move, back and across, for its terminal to clear the building, m; and how
 * far out from it its ropes must clear the building. */
const BESIDE_BACK_M = 6;
const BESIDE_SIDE_M = 2;
const BESIDE_ROPE_M = 40;
/** The most a fitted station turns its last span at the support before it (heading and slope), degrees. */
export const MAX_TURN_DEG = 8;
/** Room left under a building's top, and between a carrier and the ground, m. */
const CLEAR_M = 0.5;
/** Room left under a building's roof over a station's cable ends, m. */
const END_CLEAR_M = 0.3;
/** How near a wall must be to a point for its foot to give the ground there, m. */
const BASE_M = 1.5;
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

/** A building's roof triangles (those with a footprint), each one's highest point, and its bounding circle in plan. */
interface Volume { roofs: Float32Array; high: Float32Array; cx: number; cz: number; r: number; top: number }

const VOLUMES = new WeakMap<HouseShape, Volume>();

function volumeOf(h: HouseShape): Volume {
  let v = VOLUMES.get(h);
  if (v) return v;
  const t = h.tris;
  const roofs: number[] = [];
  const high: number[] = [];
  for (let k = 0; k < t.length; k += 9) {
    const area = Math.abs((t[k + 3] - t[k]) * (t[k + 8] - t[k + 2]) - (t[k + 6] - t[k]) * (t[k + 5] - t[k + 2])) / 2;
    if (area <= 1e-4) continue;
    for (let c = 0; c < 9; c++) roofs.push(t[k + c]);
    high.push(Math.max(t[k + 1], t[k + 4], t[k + 7]));
  }
  const b = h.box;
  v = {
    roofs: Float32Array.from(roofs), high: Float32Array.from(high), cx: (b[0] + b[2]) / 2, cz: (b[1] + b[3]) / 2,
    r: Math.hypot(b[2] - b[0], b[3] - b[1]) / 2, top: h.topY,
  };
  VOLUMES.set(h, v);
  return v;
}

/** The building's roof over (x, z), m: −∞ off its footprint. */
export function roofAt(h: HouseShape, x: number, z: number): number {
  const b = h.box;
  if (x < b[0] - 1e-6 || x > b[2] + 1e-6 || z < b[1] - 1e-6 || z > b[3] + 1e-6) return -Infinity;
  const t = volumeOf(h).roofs;
  let best = -Infinity;
  for (let k = 0; k < t.length; k += 9) {
    const ax = t[k], az = t[k + 2], bx = t[k + 3], bz = t[k + 5], cx = t[k + 6], cz = t[k + 8];
    if ((x < ax && x < bx && x < cx) || (x > ax && x > bx && x > cx) || (z < az && z < bz && z < cz) || (z > az && z > bz && z > cz)) continue;
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (Math.abs(d) < 1e-12) continue;
    const l0 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
    const l1 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    const l2 = 1 - l0 - l1;
    if (l0 < -1e-9 || l1 < -1e-9 || l2 < -1e-9) continue;
    best = Math.max(best, l0 * t[k + 1] + l1 * t[k + 4] + l2 * t[k + 7]);
  }
  return best;
}

/**
 * The ground at the building's wall by (x, z): the lowest foot of its walls (triangles with no footprint) within BASE_M
 * of it in plan, but no higher than `or` (the station's ground); `or` where no wall is near.
 */
function baseAt(h: HouseShape, x: number, z: number, or: number): number {
  const t = h.tris;
  let low = or;
  for (let k = 0; k < t.length; k += 9) {
    const area = Math.abs((t[k + 3] - t[k]) * (t[k + 8] - t[k + 2]) - (t[k + 6] - t[k]) * (t[k + 5] - t[k + 2]));
    if (area > 2e-4) continue;
    const foot = Math.min(t[k + 1], t[k + 4], t[k + 7]);
    if (foot >= low) continue;
    // The wall's line in plan: its two farthest-apart corners.
    let ax = t[k], az = t[k + 2], bx = t[k + 3], bz = t[k + 5];
    for (const [p, q] of [[0, 6], [3, 6]]) {
      if (Math.hypot(t[k + q] - t[k + p], t[k + q + 2] - t[k + p + 2]) > Math.hypot(bx - ax, bz - az)) {
        ax = t[k + p]; az = t[k + p + 2]; bx = t[k + q]; bz = t[k + q + 2];
      }
    }
    const dx = bx - ax;
    const dz = bz - az;
    const l = dx * dx + dz * dz;
    const f = l > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / l)) : 0;
    if (Math.hypot(x - ax - f * dx, z - az - f * dz) <= BASE_M) low = foot;
  }
  return low;
}

/** Whether a point is in the building's volume. */
export function inBuilding(h: HouseShape, x: number, y: number, z: number): boolean {
  return y < roofAt(h, x, z);
}

// Scratch polygons for boxInBuilding's clipping: up to 16 points of (x, z, y).
const _a = new Float64Array(48);
const _b = new Float64Array(48);

/** Clips the polygon src (n points of x, z, y) to the side of `axis` (0: x, 1: z) where sign × value ≤ sign × bound. */
function clip(src: Float64Array, n: number, dst: Float64Array, axis: 0 | 1, sign: 1 | -1, bound: number): number {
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
 * three.js turns it (Matrix4.makeRotationY) overlaps the building's volume: some roof triangle over its plan stands
 * higher there than its bottom.
 */
export function boxInBuilding(h: HouseShape, x: number, y: number, z: number, yaw: number, b: ArrayLike<number>): boolean {
  const v = volumeOf(h);
  const bottom = y + b[1];
  if (bottom >= v.top) return false;
  const reach = Math.hypot(Math.max(-b[0], b[3]), Math.max(-b[2], b[5]));
  if (Math.hypot(x - v.cx, z - v.cz) > v.r + reach) return false;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const t = v.roofs;
  for (let k = 0, n = 0; k < t.length; k += 9, n++) {
    if (v.high[n] <= bottom) continue;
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
    for (let p = 0; p < m; p++) if (_a[3 * p + 2] > bottom) return true;
  }
  return false;
}

// ---------------------------------------------------------------- stations

/** How a lift's station end meets its building. */
export interface StationFit {
  end: 0 | 1;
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
  /** Its building, if it has one (inside or beside). */
  house: HouseShape | null;
  /** The cable's height at the station as drawn, m. */
  topY: number;
  /** Where the centre line enters the building, its height as drawn, and the building's top, m (NaN unless inside). */
  entryY: number; houseTopY: number;
}

/** Lowest a lift's cable may come in at its station's ground and still let its carriers clear it, m (depth: theirs). */
export function minCableHeight(lift: Lift, depth: number): number {
  const kind = carrierKind(lift.type);
  return kind ? HANGER[kind] + depth + CLEAR_M : 0;
}

const stationIndex = (lift: Lift, end: 0 | 1) => (end === 0 ? 0 : lift.supports.length - 1);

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

/** Where a station's drawn point may go, along and across (m), nearest first (across counts double). */
const CANDIDATES: [number, number][] = (() => {
  const out: [number, number][] = [];
  for (let a = -BACK_M; a <= AHEAD_M + 1e-9; a += STEP_M) for (let c = -SIDE_M; c <= SIDE_M + 1e-9; c += STEP_M) out.push([a, c]);
  return out.sort((p, q) => Math.abs(p[0]) + 2 * Math.abs(p[1]) - (Math.abs(q[0]) + 2 * Math.abs(q[1])));
})();

const DEG = 180 / Math.PI;

/**
 * How station end `end` of the lift meets its building (house; null: it has none). minCable: the lowest its cable may
 * come in over the station's ground (minCableHeight).
 */
export function fitStation(lift: Lift, end: 0 | 1, house: HouseShape | null, minCable: number): StationFit {
  const i = stationIndex(lift, end);
  const s = lift.supports[i];
  const { dx, dz } = supportAxis(lift, i);
  const into = end === 0 ? 1 : -1;
  const g = TRACK_HALF_GAUGE[lift.type];
  const lines = g > 0 ? [-g, 0, g] : [0];
  const fit: StationFit = {
    end, inside: false, beside: house !== null, x: s.x, z: s.z, ux: into * dx, uz: into * dz, moved: { along: 0, across: 0 },
    turn: 0, lines, house, topY: s.topY, entryY: NaN, houseTopY: NaN,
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
  for (const [a, c] of candidates) {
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
    const roofs = pts.map(([px, pz]) => roofAt(house, px, pz));
    if (roofs.some((r) => r === -Infinity)) continue;
    const low = Math.min(...roofs);
    // The rope's line run on to there; or, where that does not come into the building, brought under its roof.
    const run = ys + slope * (len - span);
    const lowered = Math.min(run, low - END_CLEAR_M, house.topY - CLEAR_M);
    const ropeAt = (y: number) => {
      const q = { ...s, x: qx, z: qz, topY: y };
      return (d: number) => (end === 0 ? cableY(lift.type, q, o, d / len) : cableY(lift.type, o, q, 1 - d / len));
    };
    // Each cable comes into the building on its way from the support before; the carriers at the terminal are in it
    // (their bottoms under its roof).
    const fits = (y: number) => {
      const rope = ropeAt(y);
      const bottom = y - Math.max(0, minCable - CLEAR_M);
      if (roofs.some((r) => bottom >= r)) return false;
      return lines.every((l) => {
        for (let d = 0; d < len; d += 0.25) if (inBuilding(house, qx - l * nz + d * nx, rope(d), qz + l * nx + d * nz)) return true;
        return false;
      });
    };
    // Brought down, its carriers still do not touch the ground where they come out of the building: from 2 to 8 m out
    // from where each cable leaves it, over the ground from the walls' foot there down (or up) to the support before's.
    const clears = (y: number) => {
      const rope = ropeAt(y);
      return lines.every((l) => {
        let d = 0;
        while (d + 0.25 < len && inBuilding(house, qx - l * nz + (d + 0.25) * nx, rope(d + 0.25), qz + l * nx + (d + 0.25) * nz)) d += 0.25;
        const foot = baseAt(house, qx - l * nz + d * nx, qz + l * nx + d * nz, s.groundY);
        for (let e = d + 2; e <= Math.min(len, d + 8); e += 0.5) {
          if (rope(e) < foot + ((o.groundY - foot) * (e - d)) / (len - d) + minCable - CLEAR_M) return false;
        }
        return true;
      });
    };
    let y: number;
    if (lift.type === 'funicular') {
      if (!fits(ys)) continue;
      y = ys;
    } else if (fits(run)) y = run;
    else if (lowered < run - 1e-6 && fits(lowered) && clears(lowered)) y = lowered;
    else continue;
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
    fit.houseTopY = house.topY;
    if (lift.type !== 'funicular') fit.topY = y;
    // Where the centre line comes into the building, from the support before.
    fit.entryY = lineY(lift.type, { ...s, topY: y });
    for (let d = len; d >= 0; d -= 0.25) {
      if (inBuilding(house, qx + d * nx, rope(d), qz + d * nz)) {
        fit.entryY = rope(d);
        break;
      }
    }
    return fit;
  }
  // Beside it: its bare terminal at its point, where that clears the building; where the building stands over the
  // point, it houses the wheel; else as near behind the point (or to its side) as the terminal clears it, its ropes
  // and its wheel's arc clear of the building on their way.
  const yawOf = (nx: number, nz: number) => Math.atan2(nx, nz);
  const terminal = (qx: number, qz: number, nx: number, nz: number, y: number) =>
    !boxInBuilding(house, qx, s.groundY, qz, yawOf(nx, nz), modelBounds(stationModel(lift.type, Math.max(1, y - s.groundY), true)));
  const over = roofAt(house, s.x, s.z) > -Infinity;
  // The cables (a circulating lift's two; a shuttle's or a drag lift's as they run).
  const cables = circulating ? [-g, g] : lines;
  if (lift.type === 'funicular' || over || terminal(s.x, s.z, ux, uz, s.topY)) return fit;
  for (const [a, c] of CANDIDATES) {
    if (a > 0 || a < -BESIDE_BACK_M || Math.abs(c) > BESIDE_SIDE_M) continue;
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
      for (const l of cables) if (inBuilding(house, qx - l * nz + d * nx, rope(d), qz + l * nx + d * nz)) clear = false;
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
    return fit;
  }
  return fit;
}

/** The lift as drawn: its stations where fitted, and their cable heights (the lift itself where nothing changes). */
export function fittedLift(lift: Lift, fits: readonly StationFit[]): Lift {
  const changed = fits.filter((f) => {
    const s = lift.supports[stationIndex(lift, f.end)];
    return f.topY !== s.topY || f.x !== s.x || f.z !== s.z;
  });
  if (changed.length === 0) return lift;
  const supports = lift.supports.slice();
  for (const f of changed) {
    const i = stationIndex(lift, f.end);
    supports[i] = { ...supports[i], x: f.x, z: f.z, topY: f.topY };
  }
  return { ...lift, supports };
}

/**
 * Whether a carrier at (x, y, z) (its model's origin), turned by yaw, is not drawn (box: its model's bounds,
 * models.ts modelBounds): while its box overlaps the building of one of the lift's stations.
 */
export function hiddenBy(fits: readonly StationFit[], x: number, y: number, z: number, yaw: number, box: ArrayLike<number>): boolean {
  for (const f of fits) if (f.house && boxInBuilding(f.house, x, y, z, yaw, box)) return true;
  return false;
}

/**
 * Which station model is drawn at station end `end` of the lift as drawn (fit: its fitStation; matched: it has a
 * building of the map; crowded: a building of the map stands near, crowded's): none in its building; beside it, a
 * hall where its box clears the building, else the bare terminal where that clears it, else none (the building stands
 * where the terminal would: it houses the wheel); without a building of its own, the full model, bare where crowded
 * (but a hall: its cars would turn in the air).
 */
export function stationDrawn(lift: Lift, end: 0 | 1, fit: StationFit, matched: boolean, crowdedNear: boolean): 'full' | 'bare' | null {
  if (fit.inside) return null;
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
    if (hall && clear(false)) return 'full';
    return clear(true) ? 'bare' : null;
  }
  void matched;
  return !hall && crowdedNear ? 'bare' : 'full';
}

/**
 * The lift's cables as drawn (lift: fittedLift's): polylines of x, y, z, closed where a loop is drawn whole. Circulating
 * lifts' loop round the bull wheels; at a station in its building the loop is open: the up and down cables each end
 * where their line enters the building (INTO_M in). None for magic carpets and funiculars (their track is a model).
 */
export function cableRuns(lift: Lift, fits: readonly StationFit[]): { points: number[]; closed: boolean }[] {
  if (lift.type === 'magic_carpet' || lift.type === 'funicular' || lift.supports.length < 2) return [];
  const inside = (end: 0 | 1) => fits.find((f) => f.end === end && f.inside && f.house) ?? null;
  const f0 = inside(0);
  const f1 = inside(1);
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
    // Open at the station(s) in a building: round the other's wheel, or the two cables apart.
    if (f0 && f1) lines = [up, down];
    else if (f0) lines = [[...up, ...wheelPoints(lift, last, 1, WHEEL_SEGMENTS), ...back]];
    else lines = [[...back, ...wheelPoints(lift, 0, -1, WHEEL_SEGMENTS), ...up]];
  }
  const out: { points: number[]; closed: boolean }[] = [];
  for (const line of lines) {
    let pts = line;
    for (const f of [f0, f1]) {
      if (!f) continue;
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
