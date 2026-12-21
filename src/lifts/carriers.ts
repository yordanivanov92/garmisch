/**
 * Where a lift's carriers are at a given time: pure and deterministic, the same time always gives the same places.
 *
 * Circulating lifts (gondolas, chairlifts, mixed lifts, drag lifts) carry their carriers evenly spaced round one loop:
 * up the up track (cable side +1), half round the top bull wheel (radius TRACK_HALF_GAUGE, at the station's top),
 * down the down track (side −1) and half round the bottom wheel, at SPEED. Cable cars and funiculars shuttle two cars,
 * one on each track: at t = 0 the first stands at the bottom station and the second at the top; each half period
 * (length / SPEED + 60 s) they wait 30 s, travel (setting off and stopping smoothly), and wait 30 s at the other end.
 * Magic carpets and rope tows carry nothing in the air. A funicular's cars run on its rail (funicularPath), passing
 * each other halfway.
 *
 * A carrier's (x, y, z) is the foot of its hanger: HANGER[kind] straight below the cable, wherever it is (round the
 * wheels too); a funicular car's is the middle of its floor, on the rail. It stays upright; its yaw turns its model's +z towards the way the cable runs there (the way it moves on
 * a loop; for shuttling cars, which never turn round, uphill on the up track and downhill on the down track), and the
 * yaw changes smoothly at bends.
 */
import { TRACK_HALF_GAUGE, cablePoints, wheelPoints } from './cable';
import type { Lift, LiftType } from '../data/formats';

/** Cable speed, m/s. */
export const SPEED: Record<LiftType, number> = {
  cable_car: 8, gondola: 5, mixed_lift: 5, chair_lift: 4, drag_lift: 3, 't-bar': 3, 'j-bar': 3, platter: 3,
  rope_tow: 2, magic_carpet: 1, funicular: 8,
};
/** Distance between carriers along the loop, m; 0 where the lift has two shuttling cars or none in the air. */
export const SPACING: Record<LiftType, number> = {
  cable_car: 0, gondola: 60, mixed_lift: 45, chair_lift: 22, drag_lift: 15, 't-bar': 15, 'j-bar': 15, platter: 15,
  rope_tow: 0, magic_carpet: 0, funicular: 0,
};

export type CarrierKind = 'cabin_large' | 'cabin' | 'chair' | 'tbar' | 'car';
export interface Carrier { x: number; y: number; z: number; yaw: number; kind: CarrierKind }
/** How far below the cable a carrier hangs, m; a funicular's car stands on its rail. */
export const HANGER: Record<CarrierKind, number> = { cabin_large: 6, cabin: 4, chair: 3, tbar: 1.5, car: 0 };

/** Local time (Europe/Berlin) the lifts run between, hours: they move from `open` to `close` and stand still otherwise. */
export const OPERATING_HOURS = { open: 8, close: 17 } as const;

/** Seconds of the shuttling cars' wait at each end of each trip, and of their loop. */
export const DWELL_S = 30;
/** Share of a trip spent setting off, and the same stopping (constant acceleration). */
const RAMP = 0.1;
/** Steps of the paths carriers follow, m (the cable is a smooth parabola: a polyline this fine is within a millimetre). */
const PATH_STEP_M = 2;
/** Segments of each half round a bull wheel. */
const WHEEL_SEGMENTS = 48;

/**
 * The carrier a lift type has: the first carrier's for mixed lifts (a cabin, then two chairs); drag lifts of every kind
 * tow 'tbar' carriers (models.ts draws a T-bar, a J-bar or a platter by the lift's type); null for none.
 */
export function carrierKind(type: LiftType): CarrierKind | null {
  switch (type) {
    case 'cable_car': return 'cabin_large';
    case 'funicular': return 'car';
    case 'gondola': case 'mixed_lift': return 'cabin';
    case 'chair_lift': return 'chair';
    case 'drag_lift': case 't-bar': case 'j-bar': case 'platter': return 'tbar';
    default: return null;
  }
}

/** Whether the lift's cars shuttle (two of them) rather than circulate. */
export function shuttles(lift: Lift): boolean {
  return lift.type === 'cable_car' || lift.type === 'funicular';
}

/** A polyline with its length so far at each point and a smooth horizontal heading at each point. */
interface Path {
  xyz: Float64Array;
  cum: Float64Array;
  /** Unit horizontal tangent at each point (the mean of the two segments' headings). */
  tx: Float64Array; tz: Float64Array;
  length: number;
  closed: boolean;
}

function pathOf(points: number[], closed: boolean): Path {
  const n = points.length / 3;
  const xyz = Float64Array.from(points);
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + Math.hypot(xyz[3 * i] - xyz[3 * i - 3], xyz[3 * i + 1] - xyz[3 * i - 2], xyz[3 * i + 2] - xyz[3 * i - 1]);
  }
  const tx = new Float64Array(n);
  const tz = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    // A closed path's last point is its first again: its neighbours wrap round.
    const prev = i > 0 ? i - 1 : closed ? n - 2 : 0;
    const next = i < n - 1 ? i + 1 : closed ? 1 : n - 1;
    const hx = xyz[3 * next] - xyz[3 * prev];
    const hz = xyz[3 * next + 2] - xyz[3 * prev + 2];
    const h = Math.hypot(hx, hz) || 1;
    tx[i] = hx / h;
    tz[i] = hz / h;
  }
  return { xyz, cum, tx, tz, length: cum[n - 1], closed };
}

/** The point s metres along the path (clamped to it; wrapped on a closed one): x, y, z and yaw, into out. */
function pointAt(p: Path, s: number, out: { x: number; y: number; z: number; yaw: number }): void {
  if (p.closed) s = ((s % p.length) + p.length) % p.length;
  else s = Math.min(Math.max(s, 0), p.length);
  let lo = 0;
  let hi = p.cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (p.cum[mid] <= s) lo = mid; else hi = mid;
  }
  const seg = p.cum[hi] - p.cum[lo];
  const f = seg > 0 ? (s - p.cum[lo]) / seg : 0;
  out.x = p.xyz[3 * lo] + f * (p.xyz[3 * hi] - p.xyz[3 * lo]);
  out.y = p.xyz[3 * lo + 1] + f * (p.xyz[3 * hi + 1] - p.xyz[3 * lo + 1]);
  out.z = p.xyz[3 * lo + 2] + f * (p.xyz[3 * hi + 2] - p.xyz[3 * lo + 2]);
  out.yaw = Math.atan2(p.tx[lo] + f * (p.tx[hi] - p.tx[lo]), p.tz[lo] + f * (p.tz[hi] - p.tz[lo]));
}

/** A funicular's two cars pass each other halfway up: there each keeps this far to its own side of the line, m. */
const PASSING_M = 1.7;

/**
 * A funicular car's way, bottom to top, on its rail (the line through each support's rail, cable.ts lineY): one line,
 * but for the passing loop halfway up, where the car on side +1 keeps to the right and the other to the left, by
 * PASSING_M (fully between 38 % and 62 % of the way, easing in and out over 10 % either side).
 */
export function funicularPath(lift: Lift, side: 1 | -1): number[] {
  const pts = Array.from(cablePoints(lift, 1, PATH_STEP_M));
  const n = pts.length / 3;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(pts[3 * i] - pts[3 * i - 3], pts[3 * i + 2] - pts[3 * i - 1]);
  const total = cum[n - 1] || 1;
  const out = pts.slice();
  for (let i = 0; i < n; i++) {
    const d = Math.abs(cum[i] / total - 0.5);
    const t = Math.min(1, Math.max(0, (d - 0.12) / 0.1));
    const w = 1 - t * t * (3 - 2 * t);
    if (w <= 0) continue;
    const p = Math.max(i - 1, 0);
    const q = Math.min(i + 1, n - 1);
    const hx = pts[3 * q] - pts[3 * p];
    const hz = pts[3 * q + 2] - pts[3 * p + 2];
    const h = Math.hypot(hx, hz) || 1;
    // The right of (hx, hz) is (−hz, hx).
    out[3 * i] += (side * PASSING_M * w * -hz) / h;
    out[3 * i + 2] += (side * PASSING_M * w * hx) / h;
  }
  return out;
}

interface Tracks { loop: Path | null; up: Path; down: Path }
const tracks = new WeakMap<Lift, Tracks>();

/** The lift's paths, made once per lift: the loop of a circulating lift, and each side's cable bottom to top. */
function tracksOf(lift: Lift): Tracks {
  let t = tracks.get(lift);
  if (t) return t;
  const funicular = lift.type === 'funicular';
  const up = funicular ? funicularPath(lift, 1) : Array.from(cablePoints(lift, 1, PATH_STEP_M));
  const down = funicular ? funicularPath(lift, -1) : Array.from(cablePoints(lift, -1, PATH_STEP_M));
  let loop: Path | null = null;
  if (!shuttles(lift) && TRACK_HALF_GAUGE[lift.type] > 0) {
    const reversed: number[] = [];
    for (let i = down.length - 3; i >= 0; i -= 3) reversed.push(down[i], down[i + 1], down[i + 2]);
    const last = lift.supports.length - 1;
    const pts = [...up, ...wheelPoints(lift, last, 1, WHEEL_SEGMENTS), ...reversed, ...wheelPoints(lift, 0, -1, WHEEL_SEGMENTS), up[0], up[1], up[2]];
    loop = pathOf(pts, true);
  }
  t = { loop, up: pathOf(up, false), down: pathOf(down, false) };
  tracks.set(lift, t);
  return t;
}

/** Length of a circulating lift's loop, m: both cables and half round each bull wheel. */
export function loopLength(lift: Lift): number {
  return tracksOf(lift).loop?.length ?? 0;
}

/** A shuttling lift's period, s: there and back, with the waits. */
export function shuttlePeriod(lift: Lift): number {
  return 2 * (lift.lengthM / SPEED[lift.type] + 2 * DWELL_S);
}

/** Share of the way travelled at u ∈ [0, 1] of a trip: constant acceleration over RAMP of it, then steady, then braking. */
function trip(u: number): number {
  const v = 1 / (1 - RAMP);
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  if (u < RAMP) return (v * u * u) / (2 * RAMP);
  if (u > 1 - RAMP) return 1 - (v * (1 - u) * (1 - u)) / (2 * RAMP);
  return v * (u - RAMP / 2);
}

/** Share of the way up of a shuttling lift's first car at time t (the second car is at 1 minus it). */
function shuttleShare(lift: Lift, t: number): number {
  const period = shuttlePeriod(lift);
  const half = period / 2;
  const travel = half - 2 * DWELL_S;
  const phase = ((t % period) + period) % period;
  if (phase < half) return trip((phase - DWELL_S) / travel);
  return 1 - trip((phase - half - DWELL_S) / travel);
}

const _p = { x: 0, y: 0, z: 0, yaw: 0 };

/**
 * Calls fn for each of the lift's carriers at time t (seconds; any time, in the lifts' running seconds as liftClock
 * gives them or seconds of the day), in a fixed order: its index, hanger foot, yaw and kind.
 */
export function forEachCarrier(lift: Lift, t: number,
  fn: (index: number, x: number, y: number, z: number, yaw: number, kind: CarrierKind) => void): void {
  const kind = carrierKind(lift.type);
  if (!kind) return;
  const tr = tracksOf(lift);
  if (shuttles(lift)) {
    const f = shuttleShare(lift, t);
    const hang = HANGER[kind];
    pointAt(tr.up, f * tr.up.length, _p);
    fn(0, _p.x, _p.y - hang, _p.z, _p.yaw, kind);
    // The second car faces downhill, so that its hanger, too, bends out away from the line (models.ts HANG_OUT).
    pointAt(tr.down, (1 - f) * tr.down.length, _p);
    fn(1, _p.x, _p.y - hang, _p.z, _p.yaw + Math.PI, kind);
    return;
  }
  const loop = tr.loop;
  if (!loop || SPACING[lift.type] <= 0) return;
  const count = Math.floor(loop.length / SPACING[lift.type]);
  if (count < 1) return;
  const spacing = loop.length / count;
  // The loop's offset at t, kept small before adding the carriers' places (t × SPEED may be large).
  const offset = (t * SPEED[lift.type]) % loop.length;
  for (let i = 0; i < count; i++) {
    const k: CarrierKind = lift.type === 'mixed_lift' ? (i % 3 === 0 ? 'cabin' : 'chair') : kind;
    pointAt(loop, offset + i * spacing, _p);
    fn(i, _p.x, _p.y - HANGER[k], _p.z, _p.yaw, k);
  }
}

/** The lift's carriers at time t (seconds, as forEachCarrier). */
export function carriersAt(lift: Lift, secondsOfDay: number): Carrier[] {
  const out: Carrier[] = [];
  forEachCarrier(lift, secondsOfDay, (_i, x, y, z, yaw, kind) => out.push({ x, y, z, yaw, kind }));
  return out;
}

const BERLIN = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  second: 'numeric', hourCycle: 'h23',
});
/** Berlin's offset from UTC, ms, for the UTC hour it was last asked for (it changes only on the hour). */
const offsetCache = { hour: NaN, ms: 0 };

function berlinOffsetMs(tMs: number): number {
  const hour = Math.floor(tMs / 3_600_000);
  if (hour !== offsetCache.hour) {
    const p: Record<string, number> = {};
    for (const part of BERLIN.formatToParts(tMs)) if (part.type !== 'literal') p[part.type] = Number(part.value);
    const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
    offsetCache.hour = hour;
    offsetCache.ms = wall - Math.floor(tMs / 1000) * 1000;
  }
  return offsetCache.ms;
}

/**
 * The lifts' clock at an instant (ms since the epoch): seconds of running, counting only the operating hours of each
 * day, local time. It stands still from 17:00 to 08:00 the next morning, so the lifts stand where 17:00 left them and
 * set off from there; a running day is nine hours of it.
 */
export function liftClock(tMs: number): number {
  const local = tMs + berlinOffsetMs(tMs);
  const day = Math.floor(local / 86_400_000);
  const seconds = (local - day * 86_400_000) / 1000;
  const runDay = (OPERATING_HOURS.close - OPERATING_HOURS.open) * 3600;
  return day * runDay + Math.min(Math.max(seconds - OPERATING_HOURS.open * 3600, 0), runDay);
}

/** Whether the lifts are running at an instant (ms since the epoch): between the operating hours, local time. */
export function liftsRunning(tMs: number): boolean {
  const local = tMs + berlinOffsetMs(tMs);
  const hours = (((local % 86_400_000) + 86_400_000) % 86_400_000) / 3_600_000;
  return hours >= OPERATING_HOURS.open && hours < OPERATING_HOURS.close;
}
