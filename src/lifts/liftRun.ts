/**
 * How one lift's motion follows its status (live/shown.ts): how fast it runs, how present its carriers are and how
 * strong its cable is drawn, so that a change never jumps and the picture comes to rest.
 *
 * - Its own time: the lifts' clock (carriers.ts liftClock, by the motion time) plus an offset, which falls back by the
 *   time it stands or loses to a lower speed, so its carriers stay on their path and go on from where they stood. A change
 *   of speed eases, RUN_RAMP_S from standing to full speed and in proportion for less (to half speed, limited: half of
 *   that). A lift of no known status runs exactly by the lifts' clock; one the page shows open runs whenever the motion
 *   does, also outside the usual hours.
 * - A change is taken from the frame that first shows it: the time since the frame before went by as it was then. So a
 *   lift that stood takes none of a rest (no frame is drawn while nothing moves, however long) and sets off from a stand.
 * - Closed, by what the lift is (clears):
 *     'line'     gondolas, combined lifts and chairlifts of four seats and more: their carriers come off the rope and
 *                are parked in the stations, so the line empties: they fade away over RUN_FADE_S while it slows.
 *     'stations' cable cars and funiculars: the two cars stand at the stations. Caught on the way, they fade away
 *                there and in again at the stations (the whole trip would take up to nine minutes, under a sign that
 *                says closed).
 *     'none'     lifts of two and three seats and drag lifts: what hangs on the rope is clamped to it, and stays
 *                hanging, still.
 *   Its cable is drawn at CLOSED_CABLE of its strength.
 * - The speed changes with the motion time, the fades with the frames' time: with the motion held (the app idle, a fixed
 *   time) a change is a fade of RUN_FADE_S and then rest (`changing` false). Out of sight, before its first frame and in
 *   still mode a change is taken at once.
 *
 * Pure: time is passed in.
 */
import type { Lift, LiftType } from '../data/formats';
import type { Shown } from '../live/shown';
import { DWELL_S, shuttlePeriod, shuttles } from './carriers';

/** Seconds from standing to full speed, and back. */
export const RUN_RAMP_S = 6;
/** Seconds the carriers take to fade away or in, and the cable to its other strength. */
export const RUN_FADE_S = 2.5;
/** A closed lift's cable is drawn at this share of its strength. */
export const CLOSED_CABLE = 0.5;
/** A limited lift's share of its speed. */
export const LIMITED_SPEED = 0.5;
/** Seats from which a chairlift's chairs come off the rope (the map does not say; the area's are so). */
const DETACHABLE_SEATS = 4;
/** More motion time than this in one frame is a jump of the clock (the time moved, the page back in view), s. */
const JUMP_S = 60;

export interface RunFrame {
  /** The lifts' clock (liftClock), and how far it and the motion time moved since the last frame, s. */
  clock: number; dClock: number; dMotion: number;
  /** Whether the motion runs (not held, not a fixed time). */
  runs: boolean;
  /** The frame's step for the fades, s; Infinity: at once (still mode). */
  dt: number;
  /** Whether it was on screen in the last frame: out of sight nothing needs to ease. */
  visible: boolean;
}

/** What becomes of a lift's carriers when it closes (see the module header). */
export function clears(lift: Lift): 'line' | 'stations' | 'none' {
  if (shuttles(lift)) return 'stations';
  const detachable = lift.type === 'gondola' || lift.type === 'mixed_lift'
    || (lift.type === 'chair_lift' && (lift.occupancy ?? 0) >= DETACHABLE_SEATS);
  return detachable ? 'line' : 'none';
}

const toward = (v: number, to: number, step: number): number => (v < to ? Math.min(to, v + step) : Math.max(to, v - step));

export class LiftRun {
  shown: Shown = 'unknown';
  /** As of the last frame. */
  private before: Shown = 'unknown';
  /** How much of its carriers is drawn, and its cable's strength, 0..1. */
  presence = 1;
  cable = 1;
  /** Its presence or its cable is on the way: the next frame differs, whether the motion runs or not. */
  changing = false;
  /** Its share of full speed. */
  speed = 1;
  /** Its time less the lifts' clock, s. */
  private offset = 0;
  /** Its carriers stood in the last frame. */
  private stood = false;
  private readonly clears: 'line' | 'stations' | 'none';

  readonly type: LiftType;

  constructor(private readonly lift: Lift) {
    this.type = lift.type;
    this.clears = clears(lift);
  }

  set(shown: Shown): void {
    if (shown === this.shown) return;
    this.shown = shown;
    // standing (closed, or outside the usual hours): it sets off from a stand, or has nothing to slow down from
    if (this.stood) this.speed = 0;
  }

  /** The time its carriers are placed at (carriers.ts forEachCarrier) at the lifts' clock. */
  time(clock: number): number {
    return clock + this.offset;
  }

  /** Whether its carriers move while the motion runs; byHours: the lifts run at this hour (liftsRunning). */
  moving(byHours: boolean): boolean {
    if (this.shown === 'open' || this.shown === 'limited') return true;
    return this.shown === 'closed' ? this.speed > 0 : byHours;
  }

  step(f: RunFrame): void {
    const closed = this.shown === 'closed';
    const target = closed ? 0 : this.shown === 'limited' ? LIMITED_SPEED : 1;
    const jump = f.dMotion < 0 || f.dMotion > JUMP_S;
    const atOnce = !f.visible || f.dt === Infinity;
    const by = this.before;
    this.before = this.shown;
    // Known open (or slowing down from it) it runs by the motion time where the lifts' clock stands (outside their hours).
    const d = f.dClock !== 0 || by === 'unknown' ? f.dClock : f.dMotion;
    let went: number;
    if (by !== this.shown) {
      // the change came after that time, which may be a long rest (0 for a lift that stood): it eases from the next frame on
      went = this.speed * d;
      if (atOnce || !f.runs) this.speed = target;
    } else {
      if (atOnce || jump || !f.runs) this.speed = target;
      const s0 = this.speed;
      const ramp = Math.min(d, Math.abs(target - s0) * RUN_RAMP_S);
      this.speed = s0 === target ? target : toward(s0, target, ramp / RUN_RAMP_S);
      went = s0 === target ? target * d : ((s0 + this.speed) / 2) * ramp + target * (d - ramp);
      // Two cars at their stations stand: they do not set off while the lift slows down.
      if (closed && this.clears === 'stations' && this.away(f.clock - f.dClock) === 0) {
        this.speed = 0;
        went = 0;
      }
    }
    this.offset += went - f.dClock;
    if (f.dMotion !== 0 || !f.runs) this.stood = went === 0;

    const step = atOnce ? 1 : Math.max(0, f.dt) / RUN_FADE_S;
    this.cable = toward(this.cable, closed ? CLOSED_CABLE : 1, step * (1 - CLOSED_CABLE));
    let away = closed && this.clears === 'stations' ? this.away(f.clock) : 0;
    this.presence = toward(this.presence, closed && (this.clears === 'line' || away !== 0) ? 0 : 1, step);
    if (away !== 0 && this.presence === 0) {
      // out of sight: to the stations, and in again there
      this.offset += away;
      this.speed = 0;
      away = 0;
      if (atOnce) this.presence = 1;
    }
    this.changing = this.cable !== (closed ? CLOSED_CABLE : 1) || this.presence !== (closed && (this.clears === 'line' || away !== 0) ? 0 : 1);
  }

  /** How far its two cars' time is from their nearest stand at the stations, s; 0 while they stand there. */
  private away(clock: number): number {
    const period = shuttlePeriod(this.lift);
    const half = period / 2;
    const phase = ((this.time(clock) % half) + half) % half;
    if (phase <= DWELL_S || half - phase <= DWELL_S) return 0;
    return phase < half / 2 ? -phase : half - phase;
  }
}
