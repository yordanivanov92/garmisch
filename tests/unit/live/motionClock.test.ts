import { describe, expect, test } from 'vitest';
import { liftClock, liftsRunning } from '../../../src/lifts/carriers';
import { MotionClock } from '../../../src/live/motionClock';

describe('MotionClock', () => {
  test('pauses where it stands and goes on from there: no jump at either end', () => {
    const c = new MotionClock();
    expect(c.at(1000, true)).toBe(1000);
    expect(c.at(5000, true)).toBe(5000);
    // paused for a minute and a half (shorter than a long pause): the motion holds
    expect(c.at(5016, false)).toBe(5016);
    expect(c.paused).toBe(true);
    expect(c.at(60_000, false)).toBe(5016);
    expect(c.at(95_000, false)).toBe(5016);
    // running again: from where it stood, one frame on
    expect(c.at(95_016, true)).toBe(5016);
    expect(c.at(95_032, true)).toBe(5032);
    expect(c.paused).toBe(false);
    // a second pause adds up
    c.at(100_000, false);
    expect(c.at(200_000, true)).toBe(10_000);
    // reset: the wall time again
    c.reset();
    expect(c.at(200_016, true)).toBe(200_016);
  });

  test('a wall clock set back while paused: the motion goes on from where it stood', () => {
    const c = new MotionClock();
    c.at(10_000, true);
    c.at(10_000, false);
    expect(c.at(4000, true)).toBe(10_000);
    expect(c.at(4016, true)).toBe(10_016);
  });

  test('after a long pause it takes up the wall time again: 16 h idle overnight, at 10:00 the lifts run', () => {
    const c = new MotionClock();
    const day = (h: number, d = 5) => Date.UTC(2026, 11, d, h - 1);     // local time in Germany (CET)
    c.at(day(17.5), true);
    c.at(day(18), false);                                              // idle from 18:00
    expect(c.at(day(10, 6), false)).toBe(day(18));                     // held all night
    const resumed = c.at(day(10, 6), true);                            // a touch at 10:00
    expect(resumed).toBe(day(10, 6));
    expect(liftsRunning(resumed)).toBe(true);
    expect(liftClock(resumed + 60_000)).toBeGreaterThan(liftClock(resumed));
    // short pauses still go on without a jump
    c.at(day(10.5, 6), false);
    expect(c.at(day(10.5, 6) + 4 * 60_000, true)).toBe(day(10.5, 6));
  });
});
