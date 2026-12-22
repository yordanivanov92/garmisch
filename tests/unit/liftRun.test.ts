import { describe, expect, test } from 'vitest';
import type { Lift, LiftType } from '../../src/data/formats';
import { carriersAt, shuttlePeriod, SPEED } from '../../src/lifts/carriers';
import { CLOSED_CABLE, LiftRun, RUN_FADE_S, RUN_RAMP_S, type RunFrame } from '../../src/lifts/liftRun';
import { lift } from './lifts';

// How a lift's motion follows its status (src/lifts/liftRun.ts): on its path, with no jump, by the motion time.

const make = (type: LiftType, occupancy: number | null = null): Lift =>
  ({ ...lift(type, [[0, 0, 1000, 10], [0, 500, 1100, 15], [0, 1000, 1200, 10]]), occupancy });
const DT = 1 / 30;

/** Runs a lift from clock `at.t` for `s` seconds of motion time; f after each frame. */
function drive(run: LiftRun, at: { t: number }, s: number, f: () => void = () => {}, over: Partial<RunFrame> = {}): void {
  for (let k = 0; k < Math.round(s / DT); k++) {
    at.t += DT;
    run.step({ clock: at.t, dClock: DT, dMotion: DT, runs: true, dt: DT, visible: true, ...over });
    f();
  }
}
/** Farthest any carrier (that is drawn) moves between two frames, m a second. */
function speedWatch(l: Lift, run: LiftRun, at: { t: number }): { max: number; last: number; see: () => void } {
  let before = run.presence > 0 ? carriersAt(l, run.time(at.t)) : null;
  const w = { max: 0, last: 0, see: () => {
    const now = run.presence > 0 ? carriersAt(l, run.time(at.t)) : null;
    if (now && before) {
      w.last = Math.max(...now.map((c, i) => Math.hypot(c.x - before![i].x, c.y - before![i].y, c.z - before![i].z))) / DT;
      w.max = Math.max(w.max, w.last);
    }
    before = now;
  } };
  return w;
}

describe('a lift that changes state', () => {
  test('with no status it runs exactly by the lifts\' clock, whatever the frames', () => {
    const run = new LiftRun(make('gondola'));
    const at = { t: 1_234_567.25 };
    run.step({ clock: at.t, dClock: 0, dMotion: 0, runs: true, dt: 0, visible: true });
    drive(run, at, 5, () => { expect(run.time(at.t)).toBe(at.t); });
    expect([run.presence, run.cable, run.changing, run.moving(true), run.moving(false)]).toEqual([1, 1, false, true, false]);
  });

  test.each([['t-bar', null], ['chair_lift', 2]] as const)('a %s (fixed to its rope) eases to a stop where it is, stands, and eases back to speed', (type, seats) => {
    const l = make(type, seats);
    const run = new LiftRun(l);
    const at = { t: 5000 };
    drive(run, at, 1);
    const w = speedWatch(l, run, at);
    run.set('closed');
    const speeds: number[] = [];
    drive(run, at, RUN_RAMP_S + 1, () => { w.see(); speeds.push(w.last); });
    // never faster than its rope (a corner of its path is a little shorter), slowing all the way
    expect(w.max).toBeLessThanOrEqual(SPEED[type] * 1.001);
    for (let k = 1; k < speeds.length; k++) expect(speeds[k]).toBeLessThanOrEqual(speeds[k - 1] + 0.12);
    expect(speeds.at(-1)).toBeCloseTo(0, 6);
    expect([run.presence, run.cable, run.changing, run.moving(true)]).toEqual([1, CLOSED_CABLE, false, false]);
    const stands = run.time(at.t);
    drive(run, at, 100);
    expect(run.time(at.t)).toBeCloseTo(stands, 6);
    run.set('open');
    const w2 = speedWatch(l, run, at);
    drive(run, at, RUN_RAMP_S + 1, w2.see);
    expect(w2.max).toBeLessThanOrEqual(SPEED[type] * 1.001);
    expect(w2.last).toBeGreaterThan(SPEED[type] * 0.99);
  });

  test('limited runs at half speed', () => {
    const l = make('gondola', 8);
    const run = new LiftRun(l);
    const at = { t: 100 };
    run.set('limited');
    drive(run, at, RUN_RAMP_S);
    const a = run.time(at.t);
    drive(run, at, 10);
    expect(run.time(at.t) - a).toBeCloseTo(5, 6);
    expect([run.presence, run.cable]).toEqual([1, 1]);
  });

  test.each([['gondola', 8], ['chair_lift', 6], ['mixed_lift', 8]] as const)('a detachable %s clears its line: its carriers fade away over RUN_FADE_S, and fade in when it opens', (type, seats) => {
    const run = new LiftRun(make(type, seats));
    const at = { t: 100 };
    drive(run, at, 1);
    run.set('closed');
    const p: number[] = [];
    drive(run, at, RUN_FADE_S + 0.2, () => p.push(run.presence));
    expect(p[0]).toBeGreaterThan(0.9);
    for (let k = 1; k < p.length; k++) { expect(p[k]).toBeLessThanOrEqual(p[k - 1]); expect(p[k - 1] - p[k]).toBeLessThan(0.05); }
    expect(p.at(-1)).toBe(0);
    drive(run, at, RUN_RAMP_S);
    expect(run.changing).toBe(false);
    run.set('open');
    drive(run, at, DT);
    expect(run.presence).toBeLessThan(0.05);
    expect(run.changing).toBe(true);
    drive(run, at, RUN_FADE_S + 0.2);
    expect(run.presence).toBe(1);
  });

  test('a cable car half way goes to its stations: it fades out where it is, in again at the stations; it sets off from there', () => {
    const l = make('cable_car', 80);
    const period = shuttlePeriod(l);
    const run = new LiftRun(l);
    const at = { t: 10 * period + period / 4 };                    // half way
    drive(run, at, DT);
    const mid = carriersAt(l, run.time(at.t));
    run.set('closed');
    const w = speedWatch(l, run, at);
    let gone = false;
    drive(run, at, 3 * RUN_FADE_S, () => { if (run.presence === 0) gone = true; w.see(); });
    expect(gone).toBe(true);
    expect(w.max).toBeLessThanOrEqual(SPEED.cable_car * 1.3);       // never seen to jump
    const there = carriersAt(l, run.time(at.t));
    const ends = [l.supports[0], l.supports[2]];
    for (const c of there) expect(Math.min(...ends.map((s) => Math.hypot(c.x - s.x, c.z - s.z)))).toBeLessThan(4);
    expect(Math.hypot(there[0].z - mid[0].z)).toBeGreaterThan(100);
    expect([run.presence, run.changing, run.moving(true)]).toEqual([1, false, false]);
    run.set('open');
    const w2 = speedWatch(l, run, at);
    drive(run, at, 60, w2.see);
    expect(w2.max).toBeGreaterThan(1);
    expect(w2.max).toBeLessThanOrEqual(SPEED.cable_car * 1.3);
  });

  test('a cable car at its stations stays there: no fade', () => {
    const l = make('cable_car', 80);
    const run = new LiftRun(l);
    const at = { t: 10 * shuttlePeriod(l) + 5 };
    drive(run, at, DT);
    run.set('closed');
    const w = speedWatch(l, run, at);
    drive(run, at, 100, () => { w.see(); expect(run.presence).toBe(1); });
    expect(w.max).toBe(0);
  });
});

describe('the picture comes to rest', () => {
  const held = { dClock: 0, dMotion: 0, runs: false, visible: true };

  test('motion held: the change is a fade by the frames\' time, then nothing changes; it does not move when the motion goes on', () => {
    const run = new LiftRun(make('t-bar'));
    const at = { t: 100 };
    drive(run, at, 1);
    const stood = run.time(at.t);
    run.set('closed');
    let frames = 0;
    do run.step({ clock: at.t, ...held, dt: DT }); while (run.changing && ++frames < 1000);
    expect(frames).toBeGreaterThan(10);
    expect(frames).toBeLessThan((RUN_FADE_S + 1) / DT);
    expect([run.time(at.t), run.cable]).toEqual([stood, CLOSED_CABLE]);
    // touched: the clock runs again; the lift was closed all the while and stands
    drive(run, at, 10);
    expect(run.time(at.t)).toBeCloseTo(stood, 9);
  });

  test('out of sight, before its first frame, or in still mode (dt Infinity): at once', () => {
    for (const over of [{ visible: false, dt: DT }, { visible: true, dt: Infinity }]) {
      const run = new LiftRun(make('gondola', 8));
      run.set('closed');
      run.step({ clock: 100, ...held, ...over });
      expect([run.presence, run.cable, run.changing]).toEqual([0, CLOSED_CABLE, false]);
    }
  });

  test('a jump of the clock (the time moved, the app back in view) does not move a lift that stands', () => {
    const l = make('t-bar');
    const run = new LiftRun(l);
    run.set('closed');
    run.step({ clock: 100, ...held, dt: Infinity });
    const a = carriersAt(l, run.time(100));
    run.step({ clock: 5000, dClock: 4900, dMotion: 4900, runs: true, dt: DT, visible: true });
    expect(run.time(5000)).toBeCloseTo(100, 6);
    expect(carriersAt(l, run.time(5000))[0].z).toBeCloseTo(a[0].z, 4);
    // an open one goes with the clock, back as well
    const open = new LiftRun(l);
    open.set('open');
    open.step({ clock: 5000, dClock: -300, dMotion: -300, runs: true, dt: DT, visible: true });
    expect(open.time(5000)).toBeCloseTo(5000, 6);
  });

  test('an open lift runs outside the usual hours; one of no known status does not', () => {
    const night = { dClock: 0, runs: false };
    const open = new LiftRun(make('gondola', 8));
    open.set('open');
    expect(open.moving(false)).toBe(true);
    // the frame that first shows it open goes by the state before; the next ones run
    open.step({ clock: 100, ...night, dMotion: 0.5, dt: 0.5, visible: true });
    expect(open.time(100)).toBe(100);
    open.step({ clock: 100, ...night, dMotion: 0.5, dt: 0.5, visible: true });
    expect(open.time(100)).toBeCloseTo(100.5, 9);
    const unknown = new LiftRun(make('gondola', 8));
    unknown.step({ clock: 100, ...night, dMotion: 0.5, dt: 0.5, visible: true });
    expect(unknown.time(100)).toBe(100);
    expect(unknown.moving(false)).toBe(false);
  });
});

describe('a change after the map was at rest', () => {
  // At rest no frame is drawn: the first frame after it carries the whole rest as motion time, and no time of its own.
  const rest = (run: LiftRun, at: { t: number }, s: number) => {
    at.t += s;
    run.step({ clock: at.t, dClock: s, dMotion: s, runs: true, dt: 0, visible: true });
  };
  const at0 = (l: Lift) => ({ t: shuttlePeriod(l) > 0 ? 10 * shuttlePeriod(l) + 5 : 5000 });
  const cases = [20, 45, 70].flatMap((s) => (['open', 'limited'] as const).flatMap((to) =>
    ([['chair_lift', 2], ['cable_car', 80]] as const).map(([type, seats]) => [type, seats, to, s] as const)));

  test.each(cases)('a closed %s (%i) %s after %i s: it stands in the first frame, then sets off from a stand', (type, seats, to, s) => {
    const l = make(type, seats);
    const run = new LiftRun(l);
    const at = at0(l);
    drive(run, at, 1);
    run.set('closed');
    drive(run, at, 2 * RUN_RAMP_S + RUN_FADE_S);
    expect([run.changing, run.moving(true)]).toEqual([false, false]);
    const place = run.time(at.t);
    run.set(to);
    rest(run, at, s);
    expect(run.time(at.t)).toBeCloseTo(place, 6);
    expect(run.speed).toBe(0);
    expect(run.moving(true)).toBe(true);
    // its own time goes on from there: never faster than the ramp lets it, to its speed at the end
    const full = to === 'open' ? 1 : 0.5;
    let before = run.time(at.t), share = 0;
    drive(run, at, RUN_RAMP_S, () => {
      const now = run.time(at.t);
      const speed = (now - before) / DT;
      expect(speed).toBeGreaterThanOrEqual(share - 1e-6);
      expect(speed - share).toBeLessThan(DT / RUN_RAMP_S + 1e-6);
      share = speed;
      before = now;
    });
    expect(share).toBeCloseTo(full, 2);
    expect(run.speed).toBeCloseTo(full, 9);
  });

  test.each([20, 45, 70])('one that stood outside the usual hours and is closed after %i s stays where it is; opened then, it sets off from there', (s) => {
    const run = new LiftRun(make('chair_lift', 2));
    const still = { clock: 100, dClock: 0, runs: true, visible: true };
    run.step({ ...still, dMotion: 0, dt: DT });
    run.step({ ...still, dMotion: DT, dt: DT });
    run.set('closed');
    run.step({ ...still, dMotion: s, dt: 0 });
    run.step({ ...still, dMotion: DT, dt: DT });
    expect([run.time(100), run.speed]).toEqual([100, 0]);
    run.set('open');
    run.step({ ...still, dMotion: s, dt: 0 });
    expect([run.time(100), run.speed]).toEqual([100, 0]);
    run.step({ ...still, dMotion: DT, dt: DT });
    expect(run.time(100) - 100).toBeLessThan(DT * DT);
  });

  test.each([20, 45, 70])('one that ran while no frame was drawn for %i s (the page hidden) goes that way with the clock, then eases to a stop', (s) => {
    const run = new LiftRun(make('chair_lift', 2));
    const at = { t: 5000 };
    run.set('open');
    drive(run, at, 1);
    run.set('closed');
    rest(run, at, s);
    expect(run.time(at.t)).toBeCloseTo(at.t, 6);
    expect(run.speed).toBe(1);
    const from = run.time(at.t);
    drive(run, at, RUN_RAMP_S + 1);
    expect(run.time(at.t) - from).toBeCloseTo(RUN_RAMP_S / 2, 1);
    expect(run.speed).toBe(0);
  });

  test('a cable car that stands at its stations is still there after a rest', () => {
    const l = make('cable_car', 80);
    const run = new LiftRun(l);
    const at = at0(l);
    drive(run, at, 1);
    run.set('closed');
    drive(run, at, 10);
    const place = run.time(at.t);
    for (const s of [20, 45, 70, 400]) {
      rest(run, at, s);
      expect(run.time(at.t)).toBeCloseTo(place, 6);
      expect(run.presence).toBe(1);
    }
  });
});
