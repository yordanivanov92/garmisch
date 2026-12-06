/**
 * Where a lift's cables run. Each lift has two: the up track on side +1 (the right, looking uphill) and the down track on
 * side −1, each TRACK_HALF_GAUGE of its type out from the line. Each runs through every support's top, offset across
 * the line at that support (across the bisector of the two spans that meet there, so both cables keep their gauge at a
 * bend), and between two supports sags as a parabola, CABLE_SAG × span at mid-span below the straight line between the
 * tops (span: the horizontal distance between the supports, as the bake checks the clearance with it).
 *
 * A funicular has no cable to speak of: its one line is the rail, RAIL_M over each support's ground (the bake's support
 * heights are for cables), and its cars stand on it.
 *
 * World frame: x east, y up, z south (formats.ts). Facing along (dx, dz), the right-hand side is (−dz, dx).
 */
import { CABLE_SAG, type Lift, type LiftType, type Support } from '../data/formats';

/**
 * Half the distance between a lift's two cables, metres. Cable cars run their two cars on two tracks; gondolas and
 * chairlifts run their loop round bull wheels of this radius. Drag lifts (T-bar, J-bar, platter, drag lift) are given
 * 1.2 m (their up and down ropes run about 2.5 m apart on the pylons' cross-bars) rather than none, so that the bars
 * coming down do not pass through those going up; rope tows, magic carpets and funiculars run on one line.
 */
export const TRACK_HALF_GAUGE: Record<LiftType, number> = {
  cable_car: 3, gondola: 3, mixed_lift: 3, chair_lift: 2.5,
  drag_lift: 1.2, 't-bar': 1.2, 'j-bar': 1.2, platter: 1.2,
  rope_tow: 0, magic_carpet: 0, funicular: 0,
};

/** Height of a funicular's rail over the ground, m: its cars' floor (liftView.ts draws the track to it). */
export const RAIL_M = 0.35;

/** Where the line passes over a support: its top, or for a funicular its rail. */
export function lineY(type: LiftType, s: Support): number {
  return type === 'funicular' ? s.groundY + RAIL_M : s.topY;
}

/** The horizontal distance between two supports: the span the sag is a share of. */
export function spanOf(a: Support, b: Support): number {
  return Math.hypot(b.x - a.x, b.z - a.z);
}

/** The cable's height at t ∈ [0, 1] of the way from support a to support b of a lift of this type. */
export function cableY(type: LiftType, a: Support, b: Support, t: number): number {
  const ya = lineY(type, a);
  return ya + t * (lineY(type, b) - ya) - 4 * CABLE_SAG[type] * spanOf(a, b) * t * (1 - t);
}

/**
 * The line's horizontal direction at support i, a unit vector (dx, dz) pointing uphill (towards the top station): at a
 * pylon the bisector of the spans either side, at a station the direction of its one span.
 */
export function supportAxis(lift: Lift, i: number): { dx: number; dz: number } {
  const s = lift.supports;
  let dx = 0;
  let dz = 0;
  for (const [a, b] of [[i - 1, i], [i, i + 1]]) {
    if (a < 0 || b >= s.length) continue;
    const len = spanOf(s[a], s[b]);
    if (len > 1e-6) {
      dx += (s[b].x - s[a].x) / len;
      dz += (s[b].z - s[a].z) / len;
    }
  }
  const len = Math.hypot(dx, dz);
  return len > 1e-9 ? { dx: dx / len, dz: dz / len } : { dx: 0, dz: -1 };
}

/** Where support i's cable on this side passes: its top, offset side × gauge across the line. */
export function cableTop(lift: Lift, i: number, side: 1 | -1): { x: number; y: number; z: number } {
  const s = lift.supports[i];
  const { dx, dz } = supportAxis(lift, i);
  const g = side * TRACK_HALF_GAUGE[lift.type];
  return { x: s.x - dz * g, y: lineY(lift.type, s), z: s.z + dx * g };
}

/**
 * One side's cable as xyz points from the bottom station to the top: through every support top, offset side × gauge
 * across the line; between supports a parabola sagging CABLE_SAG × span at mid-span, in steps of at most stepM metres.
 */
export function cablePoints(lift: Lift, side: 1 | -1, stepM = 5): Float32Array {
  const s = lift.supports;
  const tops = s.map((_, i) => cableTop(lift, i, side));
  const out: number[] = [];
  for (let i = 0; i + 1 < s.length; i++) {
    const a = tops[i];
    const b = tops[i + 1];
    const n = Math.max(1, Math.ceil(spanOf(s[i], s[i + 1]) / stepM));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      out.push(a.x + t * (b.x - a.x), cableY(lift.type, s[i], s[i + 1], t), a.z + t * (b.z - a.z));
    }
  }
  const end = tops[tops.length - 1];
  out.push(end.x, end.y, end.z);
  return new Float32Array(out);
}

/** The drawn cable keeps within this of the true parabola, m (carriers ride the true one). */
export const CABLE_CHORD_M = 0.03;

/** One side's cable, bottom to top, in as few straight pieces as keep within CABLE_CHORD_M of the parabola. */
export function cableLine(lift: Lift, side: 1 | -1): number[] {
  const s = lift.supports;
  const out: number[] = [];
  for (let i = 0; i + 1 < s.length; i++) {
    const a = cableTop(lift, i, side);
    const b = cableTop(lift, i + 1, side);
    const span = spanOf(s[i], s[i + 1]);
    const sag = CABLE_SAG[lift.type] * span;
    // A parabola of sag S drawn in n chords strays S / n² from it at most.
    const n = Math.max(1, Math.ceil(Math.sqrt(Math.max(sag, 0) / CABLE_CHORD_M)), Math.ceil(span / 200));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      out.push(a.x + t * (b.x - a.x), cableY(lift.type, s[i], s[i + 1], t), a.z + t * (b.z - a.z));
    }
  }
  const end = cableTop(lift, s.length - 1, side);
  out.push(end.x, end.y, end.z);
  return out;
}

/**
 * Half round the bull wheel at station support i (radius TRACK_HALF_GAUGE, at its top) from side `from` to the other,
 * through the far side of the wheel: the inner points of `segments` pieces.
 */
export function wheelPoints(lift: Lift, i: number, from: 1 | -1, segments: number): number[] {
  const s = lift.supports[i];
  const g = TRACK_HALF_GAUGE[lift.type];
  const { dx, dz } = supportAxis(lift, i);
  // Beyond the top station is uphill (+d), beyond the bottom one downhill (−d); across is (−dz, dx).
  const out = i === 0 ? -1 : 1;
  const y = lineY(lift.type, s);
  const pts: number[] = [];
  for (let k = 1; k < segments; k++) {
    const a = (Math.PI * k) / segments;
    const across = from * g * Math.cos(a);
    const along = out * g * Math.sin(a);
    pts.push(s.x - dz * across + dx * along, y, s.z + dx * across + dz * along);
  }
  return pts;
}
