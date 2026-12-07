/**
 * The lifts' heights as drawn, corrected where the bake's default heights put a carrier into the ground or make a rope
 * break at a support next to a station: pure, from the lift, its stations' fits (stations.ts) and the ground (the app
 * gives the terrain's logic grid).
 *
 * The bake gives a support its height from the map where the map has one, else a default by the lift's type
 * (DEFAULT_HEIGHT, for pylons and for stations). Only those defaults are corrected here: never a height the map gives,
 * and never the cable height of a station in its building (its fit decides that, keeping its carriers clear of the
 * ground on their way in where its building leaves the room), nor of one beside its building that holds its cables'
 * ends (housed):
 * - Clearance: nowhere on the line does the lowest point of a drawn carrier (a cabin's floor, a chair's seat, a drag
 *   lift's bar) come closer to the ground than GROUND_CLEAR_M (the ground read under its box's corners and middle);
 *   within APPROACH_M of a station, where its carriers come down to be boarded, than CLEAR_M (stations.ts). Then, once
 *   the bends are corrected, away from the stations DRAWN_TERRAIN_M more, for the terrain as drawn, where raising for it
 *   makes the rope break no more than MAX_STATION_BEND_DEG next to a station and MAX_NEXT_BEND_DEG elsewhere (or no
 *   more than it did).
 *   Where the sagging cable would put a carrier lower, the span is raised: the default support at its end with more say
 *   over the low point goes up (then the other), by no more than MAX_RAISE of its default. The cable is never lowered
 *   for this, and a carrier never buried.
 * - Bends next to a station: where the rope breaks at the support next to a station by more than MAX_STATION_BEND_DEG
 *   (the angle between the rope coming in and the rope going on, at the support, sag included), the default heights
 *   there are corrected (that pylon's down or up, the open station's and the next support's up) by as little as brings
 *   the break within it while keeping the clearance (no worse, where the terrain allows none), and the next support's
 *   break within MAX_NEXT_BEND_DEG (or no worse than it was). Where no such correction exists, the heights stay: the
 *   break is the terrain's (and the audit reports it).
 * A bend the map's own heights or plan make (a corner in its line) stays as it is.
 *
 * An end the map's edge cuts (stations.ts clippedEnds) is no station: its carriers are not boarded there, and they keep
 * GROUND_CLEAR_M up to the edge.
 *
 * A station's model has its limits (stationOverLimits): no more than MAX_STRETCH times its type's default height, and a
 * bare terminal no taller than MAX_BARE_M (or its type's default height, where that is taller). A lift whose station
 * cannot be drawn within them is not drawn (the view lists it).
 */
import type { Lift, LiftType, Support } from '../data/formats';
import { cableTop, cableY, lineY, spanOf, supportAxis, TRACK_HALF_GAUGE } from './cable';
import { carrierKind, shuttles, type CarrierKind } from './carriers';
import {
  APPROACH_M, CLEAR_M, clippedFit, finish, fitSteps, fittedLift, hiddenBy, minCableHeight, stationDrawn, type Edge, type HouseShape, type StationFit,
} from './stations';

/**
 * The bake's default heights of supports over the ground, m (tools/bake/features/lifts.ts PYLON_HEIGHT and
 * STATION_HEIGHT): a support of exactly this height had none from the map.
 */
export const DEFAULT_HEIGHT: { pylon: Record<LiftType, number>; station: Record<LiftType, number> } = {
  pylon: { cable_car: 40, gondola: 18, mixed_lift: 15, chair_lift: 11, drag_lift: 6, 't-bar': 6, 'j-bar': 6, platter: 6,
    rope_tow: 2, magic_carpet: 0, funicular: 0 },
  station: { cable_car: 12, gondola: 8, mixed_lift: 8, chair_lift: 6, drag_lift: 3, 't-bar': 3, 'j-bar': 3, platter: 3,
    rope_tow: 3, magic_carpet: 3, funicular: 3 },
};
/** Room kept between a carrier's lowest point and the ground, m: cabins and chairs; a drag lift's bar rides just over it. */
export const GROUND_CLEAR_M: Record<CarrierKind, number> = { cabin_large: 1.5, cabin: 1.5, chair: 1.5, tbar: 0.3, car: 0 };
/**
 * Room kept on top of that away from the stations, m: the ground here is the terrain's logic grid (10 m cells), and the
 * terrain as drawn close up stands higher than it in places (under the lines where they come low, by half a metre or
 * less nine times in ten). The spans are raised for it where that makes no rope break more (see above).
 */
export const DRAWN_TERRAIN_M = 0.5;
/**
 * Room kept between a carrier's lowest point and the terrain as drawn where that is known (round the stations,
 * drawnGround.ts) and the carriers are not boarded, m (a drag bar: its own GROUND_CLEAR_M); where they are boarded, none:
 * not into it.
 */
export const DRAWN_CLEAR_M = 0.5;
/** The most a rope may break at a support next to a station, degrees; and at the next one, for a correction of that. */
export const MAX_STATION_BEND_DEG = 20;
export const MAX_NEXT_BEND_DEG = 25;
/** The most a default height may be raised (a station's, a pylon's), and a pylon's lowered, as a share of the default. */
export const MAX_RAISE = { station: 0.75, pylon: 1.5 };
export const MAX_LOWER = 0.5;
/** A station model's limits: its height over its type's default height, at most; a bare terminal's height, m. */
export const MAX_STRETCH = 1 + MAX_RAISE.station;
export const MAX_BARE_M = 8;
/** A bare terminal may be taller than MAX_BARE_M (and its type's default) where its carriers need it to clear the drawn
 *  terrain by it (carriersNeedHeight); never taller than this, m. */
export const MAX_BARE_CARRIERS_M = 16;

/**
 * Why a station model of the lift's type, h m high (its cable height over its ground), cannot be drawn: stretched over
 * MAX_STRETCH times its type's default height, or a bare terminal over MAX_BARE_M (or the type's default, where that
 * is taller; where its carriers need it taller to clear the drawn terrain, carriersNeed, MAX_BARE_CARRIERS_M); null
 * where it can.
 */
export function stationOverLimits(type: LiftType, h: number, model: 'full' | 'bare', carriersNeed = false): string | null {
  const d = DEFAULT_HEIGHT.station[type];
  if (h > MAX_STRETCH * d + 1e-6) return `its ${model === 'bare' ? 'bare terminal' : 'station'} ${h.toFixed(1)} m high, ${(h / d).toFixed(2)} times its default ${d} m (over ${MAX_STRETCH})`;
  const bare = carriersNeed ? MAX_BARE_CARRIERS_M : Math.max(MAX_BARE_M, d);
  if (model === 'bare' && h > bare + 1e-6) return `its bare terminal ${h.toFixed(1)} m high (over ${bare} m)`;
  return null;
}

/**
 * The station model drawn at end `end` of the lift as drawn (stations.ts stationDrawn, with the terrain as drawn there),
 * and whether its bare terminal may be as tall as its carriers need (carriersNeedHeight). Where only the drawn terrain
 * makes the model bare and the bare terminal would be over its limits, the full model stays (the lift is not left out
 * for the terrain's sake; the audit reports such a station).
 */
export function stationModelFor(lift: Lift, end: 0 | 1, fits: readonly StationFit[], matched: boolean, crowdedNear: boolean,
  carriers: readonly CarrierShape[], drawn: Ground): { model: 'full' | 'bare' | null; need: boolean } {
  const model = stationDrawn(lift, end, fits[end], matched, crowdedNear, drawn);
  if (model !== 'bare') return { model, need: false };
  const need = carriersNeedHeight(lift, end, fits, carriers, drawn);
  const s = lift.supports[end === 0 ? 0 : lift.supports.length - 1];
  if (stationOverLimits(lift.type, s.topY - s.groundY, 'bare', need) && stationDrawn(lift, end, fits[end], matched, crowdedNear) === 'full') {
    return { model: 'full', need: false };
  }
  return { model, need };
}

/**
 * Whether the carriers coming in to the lift's station at `end` (lift: as drawn) would come too near the drawn terrain
 * (drawn: NaN where unknown) with the station's cable at the bare limit (MAX_BARE_M or its type's default): then its bare
 * terminal may be as tall as they need (stationOverLimits).
 */
export function carriersNeedHeight(lift: Lift, end: 0 | 1, fits: readonly StationFit[], carriers: readonly CarrierShape[],
  drawn: Ground): boolean {
  const last = lift.supports.length - 1;
  const i = end === 0 ? 0 : last;
  const s = lift.supports[i];
  const limit = s.groundY + Math.max(MAX_BARE_M, DEFAULT_HEIGHT.station[lift.type]);
  if (s.topY <= limit + 1e-6 || carriers.length === 0) return false;
  const low: Lift = { ...lift, supports: lift.supports.map((p, k) => (k === i ? { ...p, topY: limit } : p)) };
  const anchors = [[s.x, s.z]];
  const boarding = (x: number, z: number) => anchors.some(([ax, az]) => Math.hypot(x - ax, z - az) < APPROACH_M);
  const hidden = (x: number, y: number, z: number, yaw: number, b: ArrayLike<number>) => hiddenBy(fits, x, y, z, yaw, b);
  // The drawn terrain alone (the logic grid's rule is the fit's own).
  const deficit = carrierDeficit(carriers, () => -Infinity, hidden, boarding, 0, drawn);
  const span = end === 0 ? 0 : last - 1;
  const a = low.supports[span];
  const b = low.supports[span + 1];
  const len = spanOf(a, b);
  const g = TRACK_HALF_GAUGE[lift.type];
  for (let d = 0; d <= Math.min(len, 2 * APPROACH_M + 40); d += 1) {
    const t = end === 0 ? d / len : 1 - d / len;
    const x = a.x + (b.x - a.x) * t;
    const z = a.z + (b.z - a.z) * t;
    const y = cableY(low.type, a, b, t);
    const ux = (b.x - a.x) / len;
    const uz = (b.z - a.z) / len;
    for (const side of g > 0 ? [1, -1] : [0]) {
      const yaw = Math.atan2(ux, uz) + (side < 0 ? Math.PI : 0);
      if (deficit(x - uz * g * side, y, z + ux * g * side, yaw) > 1e-6) return true;
    }
  }
  return false;
}
/** Steps along the line at which the clearance is checked, m; and of the corrections of a bend, m. */
const STEP_M = 2;
const NUDGE_M = 0.5;
/**
 * The least say a support has over a span's low point for raising it to help (its share of the cable's height there):
 * nearer the other end, that end's height (a station's in its building: its fit) is what helps.
 */
const MIN_SAY = 0.1;
/** The most corrections of a bend whose clearance is checked before the bend is left as the terrain makes it. */
const MAX_BEND_CHECKS = 400;
/**
 * The work done between two steps of the fit (drawnSteps), so that no step holds the main thread long: carrier
 * positions checked against the ground, and corrections of a bend tried.
 */
export const SAMPLES_PER_STEP = 128;
export const BEND_TRIALS_PER_STEP = 512;
/**
 * The most reads of the ground one step makes: SAMPLES_PER_STEP carrier positions read it under each kind of carrier's
 * box (its middle and four corners) and a station's fit a little more (tests/unit/profile.test.ts measures it).
 */
export const STEP_READS = 6000;

/** A carrier as the clearance needs it: its kind, its hanger and its model's bounds (models.ts modelBounds). */
export interface CarrierShape { kind: CarrierKind; hanger: number; box: ArrayLike<number> }

type Ground = (x: number, z: number) => number;

/** Whether support i of the lift (as the map has it) stands at its default height. */
export function isDefaultHeight(lift: Lift, i: number): boolean {
  const s = lift.supports[i];
  const station = i === 0 || i === lift.supports.length - 1;
  const d = (station ? DEFAULT_HEIGHT.station : DEFAULT_HEIGHT.pylon)[lift.type];
  return d > 0 && Math.abs(s.topY - s.groundY - d) < 0.05;
}

/** The rope's direction (not of unit length) at t (0 or 1) of the span from a to b. */
function tangent(type: LiftType, a: Support, b: Support, t: 0 | 1): [number, number, number] {
  const span = spanOf(a, b);
  const e = Math.min(0.25, span / 4) / Math.max(span, 1e-9);
  const t0 = t === 0 ? 0 : 1 - e;
  const rise = (cableY(type, a, b, t0 + e) - cableY(type, a, b, t0)) / e;
  return [b.x - a.x, rise, b.z - a.z];
}

/** The angle the rope breaks by at support i (0 < i < last): its direction coming in against going on, degrees. */
export function bendAt(lift: Lift, i: number): number {
  const s = lift.supports;
  const tin = tangent(lift.type, s[i - 1], s[i], 1);
  const tout = tangent(lift.type, s[i], s[i + 1], 0);
  const dot = tin[0] * tout[0] + tin[1] * tout[1] + tin[2] * tout[2];
  return (Math.acos(Math.max(-1, Math.min(1, dot / (Math.hypot(...tin) * Math.hypot(...tout))))) * 180) / Math.PI;
}

/** The angle the line turns by in plan at support i (0 < i < last), degrees: the map's own corner. */
export function planBendAt(lift: Lift, i: number): number {
  const s = lift.supports;
  const ax = s[i].x - s[i - 1].x;
  const az = s[i].z - s[i - 1].z;
  const bx = s[i + 1].x - s[i].x;
  const bz = s[i + 1].z - s[i].z;
  return (Math.acos(Math.max(-1, Math.min(1, (ax * bx + az * bz) / (Math.hypot(ax, az) * Math.hypot(bx, bz))))) * 180) / Math.PI;
}

/**
 * How much too near the ground the carriers hanging from a cable at (x, y, z), facing yaw, would be at their lowest
 * point, m (≤ 0: they clear it by GROUND_CLEAR_M and `margin`, or at a station, `boarding` there, by CLEAR_M): the
 * ground read under their box's corners (facing either way) and middle. hidden: those not drawn there.
 */
export function carrierDeficit(carriers: readonly CarrierShape[], ground: Ground,
  hidden?: (x: number, y: number, z: number, yaw: number, box: ArrayLike<number>) => boolean, boarding?: (x: number, z: number) => boolean,
  margin = DRAWN_TERRAIN_M, drawn?: Ground) {
  return (x: number, y: number, z: number, yaw: number): number => {
    const near = boarding?.(x, z) ?? false;
    const c = Math.cos(yaw);
    const sn = Math.sin(yaw);
    let worst = -Infinity;
    for (const cs of carriers) {
      const b = cs.box;
      const fy = y - cs.hanger;
      if (hidden?.(x, fy, z, yaw, b)) continue;
      // Its box's footprint either way round (a carrier faces the way it goes, up or down the line).
      const ax = Math.max(b[3], -b[0]);
      const az = Math.max(b[5], -b[2]);
      let top = ground(x, z);
      for (const [lx, lz] of [[-ax, -az], [ax, -az], [-ax, az], [ax, az]]) {
        top = Math.max(top, ground(x + lx * c + lz * sn, z - lx * sn + lz * c));
      }
      const room = GROUND_CLEAR_M[cs.kind] + (cs.kind === 'car' ? 0 : margin);
      worst = Math.max(worst, top + (near ? Math.min(CLEAR_M, room) : room) - (fy + b[1]));
      // The terrain as drawn, where it is known (round the stations): never into it, and DRAWN_CLEAR_M over it where
      // the carriers are not boarded.
      if (drawn && cs.kind !== 'car') {
        let seen = drawn(x, z);
        for (const [lx, lz] of [[-ax, -az], [ax, -az], [-ax, az], [ax, az]]) {
          const y = drawn(x + lx * c + lz * sn, z - lx * sn + lz * c);
          if (!(y <= seen)) seen = Number.isNaN(seen) ? y : Math.max(seen, y);
        }
        if (Number.isFinite(seen)) worst = Math.max(worst, seen + (near ? 0 : Math.min(DRAWN_CLEAR_M, GROUND_CLEAR_M[cs.kind])) - (fy + b[1]));
      }
    }
    return worst;
  };
}

interface Deficit { worst: number; at: number; t: number }

/**
 * The lift with its default heights corrected (see above). lift: as fitted to its stations' buildings (fittedLift);
 * raw: as the map has it (which heights are defaults); fits: its stations' fits; carriers: its carriers' shapes (every
 * kind it has). The lift itself where nothing changes.
 */
export function settledLift(lift: Lift, raw: Lift, fits: readonly StationFit[], ground: Ground,
  carriers: readonly CarrierShape[], drawn?: Ground): Lift {
  return finish(settledSteps(lift, raw, fits, ground, carriers, drawn));
}

/**
 * settledLift in steps: it yields after every SAMPLES_PER_STEP carrier positions or BEND_TRIALS_PER_STEP trials. drawn:
 * the terrain as drawn round the stations (drawnGround.ts; NaN elsewhere), which the carriers clear too.
 */
export function* settledSteps(lift: Lift, raw: Lift, fits: readonly StationFit[], ground: Ground,
  carriers: readonly CarrierShape[], drawn?: Ground): Generator<void, Lift, void> {
  const kind = carrierKind(lift.type);
  if (!kind || kind === 'car' || carriers.length === 0 || lift.supports.length < 2) return lift;
  const last = lift.supports.length - 1;
  const inside = (end: 0 | 1) => fits.some((f) => f.end === end && f.inside);
  // No wheel, and no boarding, at an end the map's edge cuts.
  const cut = (end: 0 | 1) => fits.some((f) => f.end === end && f.clipped);
  // A station whose building holds its cables' ends keeps its height too.
  const held = (end: 0 | 1) => fits.some((f) => f.end === end && (f.inside || f.housed));
  const free = lift.supports.map((_, i) => isDefaultHeight(raw, i) && !(i === 0 && held(0)) && !(i === last && held(1)));
  if (!free.some(Boolean)) return lift;
  const base = lift.supports.map((_, i) => (i === 0 || i === last ? DEFAULT_HEIGHT.station : DEFAULT_HEIGHT.pylon)[lift.type]);
  // Stations only ever go up; pylons may go down as well (for a break next to a station).
  const lo = lift.supports.map((s, i) => (free[i] && i > 0 && i < last ? s.groundY + base[i] * (1 - MAX_LOWER) : s.topY));
  const hi = lift.supports.map((s, i) => (free[i] ? s.groundY + base[i] * (1 + MAX_RAISE[i === 0 || i === last ? 'station' : 'pylon']) : s.topY));
  const tops = lift.supports.map((s) => s.topY);
  const withTops = (t: readonly number[]): Lift =>
    ({ ...lift, supports: lift.supports.map((s, i) => (t[i] === s.topY ? s : { ...s, topY: t[i] })) });
  const g = TRACK_HALF_GAUGE[lift.type];
  const sides: (1 | -1)[] = g > 0 ? [1, -1] : [1];
  const circulating = g > 0 && !shuttles(lift);
  // At a station (within APPROACH_M of its point, or of where its rope comes into its building) carriers are boarded.
  const anchors = fits.filter((f) => !f.clipped)
    .map((f) => (f.inside ? [f.entryX, f.entryZ] : [lift.supports[f.end === 0 ? 0 : last].x, lift.supports[f.end === 0 ? 0 : last].z]));
  const boarding = (x: number, z: number) => anchors.some(([ax, az]) => Math.hypot(x - ax, z - az) < APPROACH_M);
  const hidden = (x: number, y: number, z: number, yaw: number, b: ArrayLike<number>) => hiddenBy(fits, x, y, z, yaw, b);
  // With the room for the drawn terrain (raising spans), and without it (correcting a bend next to a station).
  const withMargin = carrierDeficit(carriers, ground, hidden, boarding, DRAWN_TERRAIN_M, drawn);
  const noMargin = carrierDeficit(carriers, ground, hidden, boarding, 0, drawn);

  // Carrier positions checked so far (a step every SAMPLES_PER_STEP).
  let sampled = 0;
  /** How far, at worst, the carriers on span i (and round an open station's wheel at its ends) come too near the ground. */
  const deficitOf = function* (l: Lift, i: number, deficitAt: typeof withMargin): Generator<void, Deficit, void> {
    const a = l.supports[i];
    const b = l.supports[i + 1];
    const n = Math.max(2, Math.ceil(spanOf(a, b) / STEP_M));
    const out: Deficit = { worst: 0, at: -1, t: 0 };
    for (const side of sides) {
      const pa = cableTop(l, i, side);
      const pb = cableTop(l, i + 1, side);
      // Carriers face the way they go: up the up track, down the down track.
      const yaw = Math.atan2(pb.x - pa.x, pb.z - pa.z) + (side === 1 ? 0 : Math.PI);
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const d = deficitAt(pa.x + t * (pb.x - pa.x), cableY(l.type, a, b, t), pa.z + t * (pb.z - pa.z), yaw);
        if (d > out.worst) Object.assign(out, { worst: d, at: -1, t });
        if (++sampled % SAMPLES_PER_STEP === 0) yield;
      }
    }
    if (circulating) {
      for (const [e, j] of [[0, 0], [1, last]] as const) {
        if ((j !== i && j !== i + 1) || inside(e) || cut(e)) continue;
        const s = l.supports[j];
        const { dx, dz } = supportAxis(l, j);
        const away = j === 0 ? -1 : 1;
        for (let k = 0; k <= 8; k++) {
          const ang = (Math.PI * k) / 8;
          const x = s.x - dz * g * Math.cos(ang) + dx * away * g * Math.sin(ang);
          const z = s.z + dx * g * Math.cos(ang) + dz * away * g * Math.sin(ang);
          const d = deficitAt(x, lineY(l.type, s), z, Math.atan2(dx, dz));
          if (d > out.worst) Object.assign(out, { worst: d, at: j, t: j === i ? 0 : 1 });
        }
      }
    }
    return out;
  };

  // Clearance: the worst span first, its default ends raised until its carriers clear the ground (deficit: by which
  // room). strict: no raise that makes the rope break by more than MAX_STATION_BEND_DEG next to a station, or by more
  // than MAX_NEXT_BEND_DEG elsewhere (or by more than it did).
  let l = withTops(tops);
  const spans = last;
  const clear = function* (deficit: typeof withMargin, strict: boolean): Generator<void, void, void> {
    const known: (Deficit | null)[] = new Array(spans).fill(null);
    const stuck = new Set<number>();
    for (let round = 0; round < 50 * spans; round++) {
      let w = -1;
      for (let i = 0; i < spans; i++) {
        if (stuck.has(i)) continue;
        if (!known[i]) known[i] = yield* deficitOf(l, i, deficit);
        if (known[i]!.worst > 1e-3 && (w < 0 || known[i]!.worst > known[w]!.worst)) w = i;
      }
      if (w < 0) break;
      const { worst, at, t } = known[w]!;
      const ends = at >= 0 ? [at] : t < 0.5 ? [w, w + 1] : [w + 1, w];
      // The end with more say, unless raising it makes the rope break by more than MAX_NEXT_BEND_DEG (on a crest, or
      // either side of it): then of the two the one that makes it break less.
      let moved = -1;
      let best = Infinity;
      let bestY = NaN;
      for (const j of ends) {
        const weight = at >= 0 ? 1 : j === w ? 1 - t : t;
        if (weight < MIN_SAY || tops[j] >= hi[j] - 1e-6) continue;
        const was = tops[j];
        tops[j] = Math.min(hi[j], was + Math.max(worst / weight, 0.05));
        // How far it makes the rope break there or at a support either side, where over the bound and more.
        const trial = withTops(tops);
        let over = 0;
        for (let k = Math.max(1, j - 1); k <= Math.min(last - 1, j + 1); k++) {
          const now = bendAt(trial, k);
          const bound = strict && (k === 1 || k === last - 1) ? MAX_STATION_BEND_DEG : MAX_NEXT_BEND_DEG;
          if (now > bound && now > bendAt(l, k) + 1e-6) over = Math.max(over, now);
        }
        const y = tops[j];
        tops[j] = was;
        if (strict && over > 0) continue;
        if (over < best) {
          best = over;
          moved = j;
          bestY = y;
        }
        if (over === 0) break;
      }
      if (moved >= 0) tops[moved] = bestY;
      if (moved < 0) {
        stuck.add(w);
        continue;
      }
      l = withTops(tops);
      if (moved > 0) known[moved - 1] = null;
      if (moved < spans) known[moved] = null;
    }
  };
  yield* clear(noMargin, false);

  // Bends next to the stations: the cheapest correction (of the support's height, its station's and the next support's)
  // that brings the break within bounds and keeps the carriers clear of the ground.
  for (const i of new Set([1, last - 1])) {
    if (i <= 0 || i >= last || bendAt(l, i) <= MAX_STATION_BEND_DEG) continue;
    const station = i === 1 ? 0 : last;
    const next = i === 1 ? 2 : last - 2;
    const vars = [i, station, next].filter((j, k, all) => j >= 0 && j <= last && free[j] && all.indexOf(j) === k);
    if (vars.length === 0) continue;
    const nextBend = next > 0 && next < last ? Math.max(bendAt(l, next), MAX_NEXT_BEND_DEG) + 1e-6 : Infinity;
    // A support's heights to try: a pylon next to the station down or up, the others only up (the next in whole metres).
    const range = (j: number) => {
      const out: number[] = [];
      const step = j === next && j !== station ? 1 : NUDGE_M;
      for (let y = j === i ? lo[j] : tops[j]; y <= hi[j] + 1e-9; y += step) out.push(y);
      return out;
    };
    // Every combination of their heights, cheapest first (by index: trial t's k-th height is ranges[k][digit k of t]).
    const ranges = vars.map(range);
    let count = 1;
    for (const r of ranges) count *= r.length;
    const costs = new Float64Array(count);
    const order = new Uint32Array(count);
    const pick = (t: number, k: number) => {
      let q = t;
      for (let m = ranges.length - 1; m > k; m--) q = Math.floor(q / ranges[m].length);
      return ranges[k][q % ranges[k].length];
    };
    for (let t = 0; t < count; t++) {
      let c = 0;
      for (let k = 0; k < vars.length; k++) c += Math.abs(pick(t, k) - tops[vars[k]]);
      costs[t] = c;
      order[t] = t;
      if ((t + 1) % BEND_TRIALS_PER_STEP === 0) yield;
    }
    yield* sortSteps(order, costs);
    // The spans the correction moves, and how near the ground their carriers come now (no nearer than that, or clear).
    const touched = new Map<number, number>();
    for (const j of vars) {
      for (const k of [j - 1, j]) if (k >= 0 && k < spans) touched.set(k, Math.max(1e-3, (yield* deficitOf(l, k, noMargin)).worst + 1e-3));
    }
    let checks = 0;
    for (let n = 0; n < count; n++) {
      if ((n + 1) % BEND_TRIALS_PER_STEP === 0) yield;
      const y = tops.slice();
      vars.forEach((j, k) => (y[j] = pick(order[n], k)));
      const trial = withTops(y);
      if (bendAt(trial, i) > MAX_STATION_BEND_DEG || (next > 0 && next < last && bendAt(trial, next) > nextBend)) continue;
      if (++checks > MAX_BEND_CHECKS) break;
      let worse = false;
      for (const [k, now] of touched) if (!worse && (yield* deficitOf(trial, k, noMargin)).worst > now) worse = true;
      if (worse) continue;
      tops.splice(0, tops.length, ...y);
      l = trial;
      break;
    }
  }
  // Then the room for the drawn terrain, where it costs no bend.
  yield* clear(withMargin, true);
  return tops.every((y, i) => y === lift.supports[i].topY) ? lift : l;
}

/**
 * Sorts the indices in `order` by their `costs` (equal costs by index), in steps: a bottom-up merge sort that yields
 * after every BEND_TRIALS_PER_STEP × 16 elements merged.
 */
function* sortSteps(order: Uint32Array<ArrayBuffer>, costs: Float64Array): Generator<void, void, void> {
  const n = order.length;
  let src: Uint32Array<ArrayBuffer> = order;
  let dst = new Uint32Array(n);
  const before = (p: number, q: number) => costs[p] < costs[q] || (costs[p] === costs[q] && p < q);
  let done = 0;
  for (let width = 1; width < n; width *= 2) {
    for (let lo = 0; lo < n; lo += 2 * width) {
      const mid = Math.min(lo + width, n);
      const hi = Math.min(lo + 2 * width, n);
      let i = lo;
      let j = mid;
      for (let k = lo; k < hi; k++) {
        dst[k] = i < mid && (j >= hi || !before(src[j], src[i])) ? src[i++] : src[j++];
        if (++done % (BEND_TRIALS_PER_STEP * 16) === 0) yield;
      }
    }
    [src, dst] = [dst, src];
  }
  if (src !== order) order.set(src);
}

/** How many times the stations are fitted again on the corrected line, at most (it settles in one or two). */
const ROUNDS = 3;

/**
 * The lift as the view draws it: its stations fitted to their buildings (houses: by end, null where none), its default
 * heights corrected (settledLift), and its stations fitted again from the map's points on the corrected line, until
 * the correction changes nothing more. carriers: its carriers' shapes; others: by end, the other buildings near the
 * station (stations.ts neighboursOf); clipped: by end, where the map's edge cuts the lift (clippedEnds; null: not);
 * drawn: the terrain as drawn round the stations (drawnGround.ts patchGround; NaN elsewhere).
 */
export function drawnLift(lift: Lift, houses: readonly (HouseShape | null)[], ground: Ground,
  carriers: readonly CarrierShape[], others: readonly (readonly HouseShape[])[] = [], clipped: readonly (Edge | null)[] = [],
  drawn?: Ground): { lift: Lift; fits: StationFit[] } {
  return finish(drawnSteps(lift, houses, ground, carriers, others, clipped, drawn));
}

/** drawnLift in steps, each a bounded piece of work (SAMPLES_PER_STEP, BEND_TRIALS_PER_STEP, stations.ts fitSteps). */
export function* drawnSteps(lift: Lift, houses: readonly (HouseShape | null)[], ground: Ground,
  carriers: readonly CarrierShape[], others: readonly (readonly HouseShape[])[] = [], clipped: readonly (Edge | null)[] = [],
  drawn?: Ground): Generator<void, { lift: Lift; fits: StationFit[] }, void> {
  let depth = 0;
  for (const c of carriers) depth = Math.max(depth, -c.box[1]);
  const minCable = minCableHeight(lift, depth);
  const clearance = carrierDeficit(carriers, ground);
  const fitAll = function* (l: Lift): Generator<void, StationFit[], void> {
    const out: StationFit[] = [];
    for (const end of [0, 1] as const) {
      const edge = clipped[end];
      out.push(edge ? clippedFit(l, end, edge) : yield* fitSteps(l, end, houses[end] ?? null, minCable, ground, clearance, others[end] ?? []));
    }
    return out;
  };
  const last = lift.supports.length - 1;
  let base = lift;
  let out = { lift, fits: [] as StationFit[] };
  for (let round = 0; round < ROUNDS; round++) {
    const fits = yield* fitAll(base);
    const fitted = fittedLift(base, fits);
    const settled = yield* settledSteps(fitted, lift, fits, ground, carriers, drawn);
    out = { lift: settled, fits };
    if (settled === fitted) break;
    // Again from the map's stations, on the corrected pylons (and the corrected heights of the stations not in a
    // building).
    base = {
      ...lift,
      supports: lift.supports.map((s, i) => {
        const end = i === 0 ? 0 : i === last ? 1 : -1;
        if (end >= 0 && (fits[end].inside || fits[end].housed)) return s;
        const y = settled.supports[i].topY;
        return y === s.topY ? s : { ...s, topY: y };
      }),
    };
  }
  return out;
}
