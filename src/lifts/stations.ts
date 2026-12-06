/**
 * Lift stations that have a building of their own, and huts and stations crowded by one: pure, from the building
 * chunks' own triangles (data/load.ts parseBuildingChunk), which is all the map says of a building's shape and height.
 *
 * A station whose point lies in its matched building (within CONTAIN_M of it, or within its bounds) is that building: of the lift, nothing
 * is drawn inside it. The building's face on the line (`face`: how far into the line, from the station's point, the
 * building reaches where the cables run) bounds a lane (the gauge and LANE_M either side, back to BEHIND_M past the
 * bull wheel): no cable is drawn in it (the bull wheel's arc not at all), and carriers in it are not drawn: they go into
 * the building and come out of it. Where the cable would come in over the building's top, the station's cable height
 * is brought down (only as drawn: fittedLift) so that it enters at CLEAR_M under the top, but no lower than lets the
 * carriers clear the ground at the face by CLEAR_M (minCableHeight).
 *
 * A station whose building stands beside its point (the operator's hut by an open bull wheel) keeps its wheel, and is
 * drawn bare, without a hut of its own (models.ts stationModel).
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
  /** How far into the line its building reaches where the cables run, m (inside). */
  face: number;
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
    end, inside: false, beside: house !== null, x: s.x, z: s.z, ux: into * dx, uz: into * dz, face: 0, lane: g + LANE_M,
    back: g + BEHIND_M, topY: s.topY, entryY: NaN, houseTopY: NaN,
  };
  if (!house || lift.supports.length < 2) return fit;
  // In it: within CONTAIN_M of it, or within its bounds (a courtyard, the inside of an L).
  const b = house.box;
  let near = s.x >= b[0] && s.x <= b[2] && s.z >= b[1] && s.z <= b[3] ? 0 : Infinity;
  for (let k = 0; k < house.tris.length && near > CONTAIN_M; k += 9) near = Math.min(near, distanceToTriangle(s.x, s.z, house.tris, k));
  if (near > CONTAIN_M) return fit;
  fit.inside = true;
  fit.beside = false;
  fit.houseTopY = house.topY;
  // The face: the farthest into the line the building reaches on each cable's line and the centre line.
  let face = 0;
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
    for (const line of g > 0 ? [-g, 0, g] : [0]) {
      for (let e = 0; e < 3; e++) {
        const c0 = c[e] - line;
        const c1 = c[(e + 1) % 3] - line;
        if ((c0 < 0 && c1 < 0) || (c0 > 0 && c1 > 0)) continue;
        const f = c0 === c1 ? 0 : c0 / (c0 - c1);
        face = Math.max(face, a[e] + f * (a[(e + 1) % 3] - a[e]));
      }
    }
  }
  fit.face = face;
  // Where the cable comes in: brought under the building's top where the carriers allow.
  const entry = heightInto(lift, end, face, lineY(lift.type, s));
  fit.entryY = entry.y;
  const wanted = Math.max(house.topY - CLEAR_M, s.groundY + minCable);
  if (lift.type !== 'funicular' && entry.y > wanted && entry.weight > 0.2) {
    fit.topY = s.topY - (entry.y - wanted) / entry.weight;
    fit.entryY = heightInto(lift, end, face, fit.topY).y;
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

/**
 * Whether (x, z) lies in the hidden lane of a station inside its building; `reach`: so far out of the lane still (a
 * carrier's half-length: it is not drawn once its front touches the building, nor while it waits at a station whose
 * building stands right behind its point).
 */
export function hiddenBy(fits: readonly StationFit[], x: number, z: number, reach = 0): boolean {
  for (const f of fits) {
    if (!f.inside) continue;
    const rx = x - f.x;
    const rz = z - f.z;
    const along = rx * f.ux + rz * f.uz;
    if (along >= f.face + reach || along < -f.back) continue;
    if (Math.abs(-rx * f.uz + rz * f.ux) <= f.lane) return true;
  }
  return false;
}

/**
 * The lift's cables as drawn (lift: fittedLift's): polylines of x, y, z, closed where a loop is drawn whole. Circulating
 * lifts' loop round the bull wheels, but for the wheel of a station in its building; then each line is cut where it
 * enters a hidden lane (hiddenBy). None for magic carpets and funiculars (their track is a model).
 */
export function cableRuns(lift: Lift, fits: readonly StationFit[]): { points: number[]; closed: boolean }[] {
  if (lift.type === 'magic_carpet' || lift.type === 'funicular' || lift.supports.length < 2) return [];
  const lines: { points: number[]; closed: boolean }[] = [];
  const up = cableLine(lift, 1);
  if (TRACK_HALF_GAUGE[lift.type] === 0) lines.push({ points: up, closed: false });
  else if (shuttles(lift)) lines.push({ points: up, closed: false }, { points: cableLine(lift, -1), closed: false });
  else {
    const down = cableLine(lift, -1);
    const last = lift.supports.length - 1;
    const inside = (end: 0 | 1) => fits.some((f) => f.end === end && f.inside);
    const loop = [...up, ...(inside(1) ? [] : wheelPoints(lift, last, 1, WHEEL_SEGMENTS))];
    for (let i = down.length - 3; i >= 0; i -= 3) loop.push(down[i], down[i + 1], down[i + 2]);
    if (!inside(0)) loop.push(...wheelPoints(lift, 0, -1, WHEEL_SEGMENTS));
    loop.push(up[0], up[1], up[2]);
    lines.push({ points: loop, closed: true });
  }
  if (!fits.some((f) => f.inside)) return lines;
  const out: { points: number[]; closed: boolean }[] = [];
  for (const line of lines) out.push(...clip(line.points, line.closed, fits));
  return out;
}

/** A polyline cut where it enters a hidden lane: its runs outside them, each ending on a lane's edge. */
function clip(pts: number[], closed: boolean, fits: readonly StationFit[]): { points: number[]; closed: boolean }[] {
  const n = pts.length / 3;
  const hidden: boolean[] = [];
  for (let i = 0; i < n; i++) hidden.push(hiddenBy(fits, pts[3 * i], pts[3 * i + 2]));
  if (!hidden.includes(true)) return [{ points: pts, closed }];
  // A closed line is walked from a hidden point round to it, so that no run wraps round its start.
  const start = closed ? hidden.indexOf(true) : 0;
  const count = closed ? n - 1 : n;
  const at = (k: number) => (closed ? (start + k) % (n - 1) : k);
  const runs: { points: number[]; closed: boolean }[] = [];
  let run: number[] = [];
  const edge = (a: number, b: number) => {
    // Bisect a → b (a shown, b hidden, or the other way) for the last shown point.
    let lo = 0;
    let hi = 1;
    const shownAt0 = !hidden[a];
    for (let k = 0; k < 30; k++) {
      const m = (lo + hi) / 2;
      const h = hiddenBy(fits, pts[3 * a] + m * (pts[3 * b] - pts[3 * a]), pts[3 * a + 2] + m * (pts[3 * b + 2] - pts[3 * a + 2]));
      if (h === shownAt0) hi = m; else lo = m;
    }
    const m = shownAt0 ? lo : hi;
    return [0, 1, 2].map((c) => pts[3 * a + c] + m * (pts[3 * b + c] - pts[3 * a + c]));
  };
  for (let k = 0; k <= count; k++) {
    if (!closed && k === count) break;
    const i = at(k);
    if (k > 0) {
      const p = at(k - 1);
      if (hidden[p] !== hidden[i]) run.push(...edge(p, i));
      if (hidden[i] && run.length >= 6) {
        runs.push({ points: run, closed: false });
        run = [];
      } else if (hidden[i]) run = [];
    }
    if (!hidden[i]) run.push(pts[3 * i], pts[3 * i + 1], pts[3 * i + 2]);
  }
  if (run.length >= 6) runs.push({ points: run, closed: false });
  return runs;
}
