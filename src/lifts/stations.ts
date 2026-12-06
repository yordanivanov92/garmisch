/**
 * Lift stations that have a building of their own, and huts and stations crowded by one: pure, from the building
 * chunks' own triangles (data/load.ts parseBuildingChunk), which is all the map says of a building's shape and height.
 *
 * A station whose point lies in its matched building (within CONTAIN_M of it, or within its bounds) and whose building
 * meets the cables' lines is that building: of the lift, nothing is drawn inside it. On each cable's line (and the
 * centre line) the building's face is how far into the line, from the station's point, it reaches (`faces`; behind the
 * point it is negative). Each cable runs into its own line's face, INTO_M into the wall, and ends there: the bull
 * wheel's arc is not drawn, nor any piece joining the up and down cables. Carriers are not drawn in the lane before
 * the face (the gauge and LANE_M either side, back to BEHIND_M past the bull wheel: they go into the building and come
 * out of it), nor anywhere within their reach of the building's footprint. Where the cable would come in over the
 * building's top, the station's cable height is brought down (only as drawn: fittedLift) so that it enters at CLEAR_M
 * under the top, but no lower than lets the carriers clear the ground at the face by CLEAR_M (minCableHeight).
 *
 * A station whose building stands beside its point (the operator's hut by an open bull wheel) keeps its wheel, and is
 * drawn bare, without a hut of its own (models.ts stationModel); no carrier is drawn within its reach of that building
 * either.
 *
 * A chalet, or a station model, is not drawn where a building of the map stands within its radius plus CROWD_M of its
 * point (crowded): that building is most likely the hut or the station the match missed.
 */
import type { Lift, Support } from '../data/formats';
import { cableLine, cableY, lineY, spanOf, supportAxis, TRACK_HALF_GAUGE, wheelPoints } from './cable';
import { carrierKind, HANGER, shuttles } from './carriers';

/** A station point this close to its building's footprint is in it, m. */
const CONTAIN_M = 3;
/** Beyond the gauge, either side: the lane hidden inside a station's building, m. */
const LANE_M = 4;
/** Beyond the bull wheel's back: the lane's end behind the station's point, m. */
const BEHIND_M = 6;
/** Room left under a building's top, and between a carrier and the ground, m. */
const CLEAR_M = 0.5;
/** How far into its building's wall a cable runs, m. */
const INTO_M = 0.2;
/** Over how much of its length a cable whose own line misses its building turns into the building's wall, m. */
const BEND_M = 2;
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

/** The shapes of the wanted buildings (by their index in the chunk). */
export function housesOf(lod: HouseLod, wanted: Iterable<number>): Map<number, HouseShape> {
  const want = new Set(wanted);
  const tris = new Map<number, number[]>();
  const eave = new Map<number, number>();
  for (let t = 0; t + 2 < lod.index.length; t += 3) {
    const b = lod.building[lod.index[t]];
    if (!want.has(b)) continue;
    let list = tris.get(b);
    if (!list) tris.set(b, (list = []));
    for (let k = 0; k < 3; k++) {
      const v = lod.index[t + k];
      list.push(lod.position[3 * v], lod.position[3 * v + 1], lod.position[3 * v + 2]);
      if (lod.part[v] === 1) eave.set(b, Math.min(eave.get(b) ?? Infinity, lod.position[3 * v + 1]));
    }
  }
  const out = new Map<number, HouseShape>();
  for (const [b, list] of tris) {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity, top = -Infinity;
    for (let k = 0; k < list.length; k += 3) {
      x0 = Math.min(x0, list[k]); x1 = Math.max(x1, list[k]);
      z0 = Math.min(z0, list[k + 2]); z1 = Math.max(z1, list[k + 2]);
      top = Math.max(top, list[k + 1]);
    }
    out.set(b, { tris: Float32Array.from(list), eaveY: eave.get(b) ?? top, topY: top, box: Float32Array.from([x0, z0, x1, z1]) });
  }
  return out;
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

/** How a lift's station end meets its building. */
export interface StationFit {
  end: 0 | 1;
  /** The station is in its building: the lane behind `face` is not drawn. */
  inside: boolean;
  /** It has a building, beside its point: it is drawn bare. */
  beside: boolean;
  /** The station's point, and the unit vector into the line from it. */
  x: number; z: number; ux: number; uz: number;
  /** How far into the line its building reaches where the cables run, m (inside; negative: behind the point). */
  face: number;
  /** The lines it was measured on (across the line, m: the cables' and the centre's) and the face on each (−∞: none). */
  lines: number[]; faces: number[];
  /**
   * Where a cable on each line ends, INTO_M in the building's wall: along and across. On a line the building does not
   * meet, the nearest wall across the line from it, at the face of the nearest line it meets; null: none found.
   */
  ends: ({ along: number; across: number } | null)[];
  /** Its building, if it has one (inside or beside). */
  house: HouseShape | null;
  /** Half the hidden lane's width, and how far it reaches behind the station's point, m. */
  lane: number; back: number;
  /** The cable's height at the station as drawn, m. */
  topY: number;
  /** Where it enters the building, the cable's height as drawn, and the building's top, m (NaN unless inside). */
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

/** The line's height as drawn at `along` m into the line from station end `end`, on its first span (cable side +1). */
function heightInto(lift: Lift, end: 0 | 1, along: number, stationY: number): { y: number; weight: number } {
  const s = lift.supports;
  const i = stationIndex(lift, end);
  const j = end === 0 ? 1 : s.length - 2;
  const span = spanOf(s[i], s[j]);
  const f = span > 0 ? Math.min(1, Math.max(0, along / span)) : 0;
  const at: Support = { ...s[i], topY: stationY };
  // cableY runs from a to b; the station's own height weighs 1 − f where the station is a, f where it is b.
  const y = end === 0 ? cableY(lift.type, at, s[j], f) : cableY(lift.type, s[j], at, 1 - f);
  return { y, weight: 1 - f };
}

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
  const fit: StationFit = {
    end, inside: false, beside: house !== null, x: s.x, z: s.z, ux: into * dx, uz: into * dz, face: 0, lines: [], faces: [], ends: [],
    house, lane: g + LANE_M, back: g + BEHIND_M, topY: s.topY, entryY: NaN, houseTopY: NaN,
  };
  if (!house || lift.supports.length < 2) return fit;
  // In it: within CONTAIN_M of it, or within its bounds (a courtyard, the inside of an L).
  const b = house.box;
  let near = s.x >= b[0] && s.x <= b[2] && s.z >= b[1] && s.z <= b[3] ? 0 : Infinity;
  for (let k = 0; k < house.tris.length && near > CONTAIN_M; k += 9) near = Math.min(near, distanceToTriangle(s.x, s.z, house.tris, k));
  if (near > CONTAIN_M) return fit;
  // The faces: the farthest into the line the building reaches on each cable's line and the centre line (from BEHIND_M
  // behind the point on).
  const lines = g > 0 ? [-g, 0, g] : [0];
  const faces = lines.map(() => -Infinity);
  const t = house.tris;
  for (let k = 0; k < t.length; k += 9) {
    const a: number[] = [];
    const c: number[] = [];
    for (let v = 0; v < 3; v++) {
      const x = t[k + 3 * v] - s.x;
      const z = t[k + 3 * v + 2] - s.z;
      a.push(x * fit.ux + z * fit.uz);
      c.push(-x * fit.uz + z * fit.ux);
    }
    lines.forEach((line, n) => {
      for (let e = 0; e < 3; e++) {
        const c0 = c[e] - line;
        const c1 = c[(e + 1) % 3] - line;
        if ((c0 < 0 && c1 < 0) || (c0 > 0 && c1 > 0)) continue;
        const f = c0 === c1 ? 0 : c0 / (c0 - c1);
        const along = a[e] + f * (a[(e + 1) % 3] - a[e]);
        if (along >= -fit.back) faces[n] = Math.max(faces[n], along);
      }
    });
  }
  // A building that meets none of the lines stands beside them.
  const face = Math.max(...faces);
  if (face === -Infinity) return fit;
  fit.inside = true;
  fit.beside = false;
  fit.houseTopY = house.topY;
  fit.face = face;
  fit.lines = lines;
  fit.faces = faces;
  fit.ends = lines.map((line, n) => {
    if (faces[n] > -Infinity) return { along: faces[n] - INTO_M, across: line };
    // The nearest line the building meets, and on the cross line just inside its face there, the building's nearest
    // wall to this line.
    let m = -1;
    lines.forEach((l, k) => {
      if (faces[k] > -Infinity && (m < 0 || Math.abs(l - line) < Math.abs(lines[m] - line))) m = k;
    });
    const along = faces[m] - INTO_M;
    let best = NaN;
    for (let k = 0; k < t.length; k += 9) {
      for (let e = 0; e < 3; e++) {
        const p = k + 3 * e;
        const q = k + 3 * ((e + 1) % 3);
        const a0 = (t[p] - s.x) * fit.ux + (t[p + 2] - s.z) * fit.uz - along;
        const a1 = (t[q] - s.x) * fit.ux + (t[q + 2] - s.z) * fit.uz - along;
        if ((a0 < 0 && a1 < 0) || (a0 > 0 && a1 > 0) || a0 === a1) continue;
        const f = a0 / (a0 - a1);
        const c0 = -(t[p] - s.x) * fit.uz + (t[p + 2] - s.z) * fit.ux;
        const c1 = -(t[q] - s.x) * fit.uz + (t[q + 2] - s.z) * fit.ux;
        const c = c0 + f * (c1 - c0);
        if (Number.isNaN(best) || Math.abs(c - line) < Math.abs(best - line)) best = c;
      }
    }
    return Number.isNaN(best) ? null : { along, across: best + Math.sign(lines[m] - line) * INTO_M };
  });
  // Where each cable comes in (the centre line's face where there is one cable): brought under the building's top
  // where the carriers allow.
  const entries = (g > 0 ? [faces[0], faces[2]] : faces).map((a) => (a === -Infinity ? face : a));
  const entryAt = (topY: number) => Math.max(...entries.map((a) => heightInto(lift, end, Math.max(a, 0), topY).y));
  const wanted = Math.max(house.topY - CLEAR_M, s.groundY + minCable);
  const stationY = lineY(lift.type, s);
  fit.entryY = entryAt(stationY);
  if (lift.type !== 'funicular' && fit.entryY > wanted) {
    let topY = s.topY;
    for (const a of entries) {
      const e = heightInto(lift, end, Math.max(a, 0), stationY);
      if (e.y > wanted && e.weight > 0.2) topY = Math.min(topY, s.topY - (e.y - wanted) / e.weight);
    }
    fit.topY = topY;
    fit.entryY = entryAt(topY);
  }
  return fit;
}

/** The lift as drawn: its stations' cable heights as fitted (the lift itself where nothing changes). */
export function fittedLift(lift: Lift, fits: readonly StationFit[]): Lift {
  const changed = fits.filter((f) => f.topY !== lift.supports[stationIndex(lift, f.end)].topY);
  if (changed.length === 0) return lift;
  const supports = lift.supports.slice();
  for (const f of changed) {
    const i = stationIndex(lift, f.end);
    supports[i] = { ...supports[i], topY: f.topY };
  }
  return { ...lift, supports };
}

/** The face of a station in its building on the line nearest `across` (its largest where that line has none). */
function faceAt(f: StationFit, across: number): number {
  let best = -1;
  for (let n = 0; n < f.lines.length; n++) {
    if (best < 0 || Math.abs(across - f.lines[n]) < Math.abs(across - f.lines[best])) best = n;
  }
  return best >= 0 && f.faces[best] > -Infinity ? f.faces[best] : f.face;
}

/**
 * Whether a carrier at (x, z) is not drawn (`reach`: how far it reaches from there, models.ts planRadius): in the lane
 * before its station's building's face (it is going in or coming out, or waits inside), or within its reach of a
 * station's building, inside or beside. A carrier drawn is wholly outside the buildings.
 */
export function hiddenBy(fits: readonly StationFit[], x: number, z: number, reach = 0): boolean {
  for (const f of fits) {
    const rx = x - f.x;
    const rz = z - f.z;
    if (f.inside) {
      const along = rx * f.ux + rz * f.uz;
      const across = -rx * f.uz + rz * f.ux;
      if (along < faceAt(f, across) + reach && along >= -f.back && Math.abs(across) <= f.lane) return true;
    }
    const h = f.house;
    if (!h) continue;
    const b = h.box;
    if (x < b[0] - reach || x > b[2] + reach || z < b[1] - reach || z > b[3] + reach) continue;
    for (let k = 0; k < h.tris.length; k += 9) if (distanceToTriangle(x, z, h.tris, k) <= reach) return true;
  }
  return false;
}

/**
 * The lift's cables as drawn (lift: fittedLift's): polylines of x, y, z, closed where a loop is drawn whole. Circulating
 * lifts' loop round the bull wheels; at a station in its building the loop is open: the up and down cables each end
 * INTO_M into the building's wall on their own line (faceAt), cut short where the wall is before the station's point,
 * carried on straight where it is behind it. None for magic carpets and funiculars (their track is a model).
 */
export function cableRuns(lift: Lift, fits: readonly StationFit[]): { points: number[]; closed: boolean }[] {
  if (lift.type === 'magic_carpet' || lift.type === 'funicular' || lift.supports.length < 2) return [];
  const inside = (end: 0 | 1) => fits.find((f) => f.end === end && f.inside) ?? null;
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
      if (endsAt(pts, 0, f)) pts = intoWall(pts, f);
      if (pts.length >= 6 && endsAt(pts, pts.length - 3, f)) pts = reversed(intoWall(reversed(pts), f));
    }
    if (pts.length >= 6) out.push({ points: pts, closed: false });
  }
  return out;
}

/** Whether the polyline's point at k is one of station `f`'s cable ends (by its point, the gauge across). */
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

/** A polyline leaving station `f` from its first point, begun INTO_M into the building's wall on its line. */
function intoWall(pts: number[], f: StationFit): number[] {
  const along = (k: number) => (pts[k] - f.x) * f.ux + (pts[k + 2] - f.z) * f.uz;
  const across = -(pts[0] - f.x) * f.uz + (pts[2] - f.z) * f.ux;
  let n = -1;
  f.lines.forEach((l, k) => {
    if (n < 0 || Math.abs(l - across) < Math.abs(f.lines[n] - across)) n = k;
  });
  const end = n >= 0 ? f.ends[n] : null;
  // Straight on its line to the wall; or, where its line misses the building, to BEND_M short of the face, and from
  // there turning into the nearest wall.
  const bend = end !== null && Math.abs(end.across - f.lines[n]) > 1e-6;
  const target = end === null ? f.face - INTO_M : bend ? end.along + BEND_M : end.along;
  const a0 = along(0);
  let out: number[] = [];
  if (a0 >= target) out = [pts[0] + (target - a0) * f.ux, pts[1], pts[2] + (target - a0) * f.uz, ...pts];
  else {
    for (let k = 3; k < pts.length; k += 3) {
      const a = along(k);
      if (a < target) continue;
      const p = along(k - 3);
      const t = a > p ? (target - p) / (a - p) : 0;
      out = [...[0, 1, 2].map((c) => pts[k - 3 + c] + t * (pts[k + c] - pts[k - 3 + c])), ...pts.slice(k)];
      break;
    }
  }
  if (!bend || out.length < 3) return out;
  return [f.x + end.along * f.ux - end.across * f.uz, out[1], f.z + end.along * f.uz + end.across * f.ux, ...out];
}
