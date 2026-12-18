import { describe, expect, test } from 'vitest';
import { CABLE_SAG } from '../../src/data/formats';
import { supportAxis, TRACK_HALF_GAUGE } from '../../src/lifts/cable';
import {
  carrierKind, carriersAt, HANGER, liftClock, loopLength, OPERATING_HOURS, shuttlePeriod, SPACING, SPEED, type Carrier,
} from '../../src/lifts/carriers';
import { lift, realLifts } from './lifts';

/** A chairlift running straight up a slope to the north, 1 km long. */
const CHAIR = lift('chair_lift', [[0, 0, 1000, 6], [0, -250, 1060, 11], [0, -500, 1120, 11], [0, -750, 1180, 11], [0, -1000, 1240, 6]]);
const GONDOLA = lift('gondola', [[0, 0, 1000, 8], [200, -150, 1060, 18], [420, -330, 1130, 18], [700, -400, 1240, 8]]);
const CABLE_CAR = lift('cable_car', [[0, 0, 1000, 12], [900, -900, 1500, 40], [1600, -1500, 2200, 12]]);
const TBAR = lift('t-bar', [[0, 0, 2000, 3], [0, -70, 2030, 6], [0, -140, 2060, 6], [0, -200, 2085, 3]]);

const real = realLifts();
const dist = (a: Carrier, b: Carrier) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** The cable's height on the up (side +1) track at a point along a straight lift running north (x = gauge). */
function chairCableY(z: number): number {
  const s = CHAIR.supports;
  for (let i = 0; i + 1 < s.length; i++) {
    if (z <= s[i].z && z >= s[i + 1].z) {
      const span = s[i].z - s[i + 1].z;
      const t = (s[i].z - z) / span;
      return s[i].topY + t * (s[i + 1].topY - s[i].topY) - 4 * CABLE_SAG.chair_lift * span * t * (1 - t);
    }
  }
  return NaN;
}

describe('carriers', () => {
  test('carriers are deterministic and evenly spaced', () => {
    for (const l of [CHAIR, GONDOLA, TBAR]) {
      const a = carriersAt(l, 36_000);
      expect(a.length).toBe(Math.floor(loopLength(l) / SPACING[l.type]));
      expect(carriersAt(l, 36_000)).toEqual(a);
    }
    // On the straight up track of the chairlift, neighbours are one spacing apart along the cable.
    const loop = loopLength(CHAIR);
    const n = Math.floor(loop / SPACING.chair_lift);
    const up = carriersAt(CHAIR, 36_000).filter((c) => c.x > 0 && c.z < -40 && c.z > -960).sort((p, q) => q.z - p.z);
    expect(up.length).toBeGreaterThan(30);
    for (let i = 1; i < up.length; i++) expect(dist(up[i], up[i - 1])).toBeCloseTo(loop / n, 0);
  });

  test('they run at SPEED, up one side and down the other', () => {
    const a = carriersAt(CHAIR, 36_000);
    const b = carriersAt(CHAIR, 36_001);
    const up = a.findIndex((c) => c.x > 0 && c.z < -100 && c.z > -900);
    const down = a.findIndex((c) => c.x < 0 && c.z < -100 && c.z > -900);
    expect(b[up].z - a[up].z).toBeLessThan(0);    // northwards: up
    expect(b[down].z - a[down].z).toBeGreaterThan(0);
    expect(dist(a[up], b[up])).toBeCloseTo(SPEED.chair_lift, 1);
    // Up on side +1 (the right, looking uphill: east), down on side −1.
    expect(a[up].x).toBeCloseTo(TRACK_HALF_GAUGE.chair_lift, 3);
    expect(a[down].x).toBeCloseTo(-TRACK_HALF_GAUGE.chair_lift, 3);
  });

  test('they hang their hanger below the cable and stay on it, facing the way they go', () => {
    for (const t of [0, 13.7, 36_000, 50_000.25]) {
      for (const c of carriersAt(CHAIR, t)) {
        expect(c.kind).toBe('chair');
        if (c.z > -1 || c.z < -999) continue;   // on a bull wheel
        expect(c.y + HANGER.chair).toBeCloseTo(chairCableY(c.z), 1);
        // Up the east side facing north (yaw π), down the west side facing south (yaw 0).
        if (c.x > 0) expect(Math.abs(Math.abs(c.yaw) - Math.PI)).toBeLessThan(1e-6);
        else expect(Math.abs(c.yaw)).toBeLessThan(1e-6);
      }
    }
  });

  test('they move smoothly: no jumps anywhere on the loop, round the bull wheels included', () => {
    for (const l of [CHAIR, GONDOLA, TBAR, ...real]) {
      if (SPACING[l.type] === 0) continue;
      const v = SPEED[l.type];
      // The worst step and turn over a whole loop, checked once per lift (an expect per carrier step is slow).
      let step = 0;
      let turn = 0;
      for (let t = 1000; t < 1000 + loopLength(l) / v; t += 7.3) {
        const a = carriersAt(l, t);
        const b = carriersAt(l, t + 0.1);
        for (let i = 0; i < a.length; i++) {
          step = Math.max(step, dist(a[i], b[i]));
          turn = Math.max(turn, Math.abs(((b[i].yaw - a[i].yaw + 3 * Math.PI) % (2 * Math.PI)) - Math.PI));
        }
      }
      // A tenth of a second at SPEED, never more (the cable's kinks at pylons only bend the path).
      expect(step, l.name).toBeLessThanOrEqual(0.1 * v + 1e-3);
      // Round a bull wheel of radius g at speed v: v / g radians a second.
      expect(turn, l.name).toBeLessThanOrEqual((0.1 * v) / Math.max(TRACK_HALF_GAUGE[l.type], 0.5) + 0.02);
    }
  });

  test('cable cars shuttle', () => {
    for (const l of [CABLE_CAR, ...real.filter((r) => r.type === 'cable_car')]) {
      const P = shuttlePeriod(l);
      const s = l.supports;
      const last = s.length - 1;
      const top = (i: number, side: 1 | -1) => {
        const { dx, dz } = supportAxis(l, i);
        const g = side * TRACK_HALF_GAUGE.cable_car;
        return { x: s[i].x - dz * g, y: s[i].topY - HANGER.cabin_large, z: s[i].z + dx * g };
      };
      const near = (c: Carrier, p: { x: number; y: number; z: number }) => Math.hypot(c.x - p.x, c.y - p.y, c.z - p.z);
      const at0 = carriersAt(l, 0);
      expect(at0.map((c) => c.kind)).toEqual(['cabin_large', 'cabin_large']);
      // At t = 0 the cars are at the two stations, one on each track.
      expect(near(at0[0], top(0, 1))).toBeLessThan(0.01);
      expect(near(at0[1], top(last, -1))).toBeLessThan(0.01);
      // At half the period they have swapped.
      const half = carriersAt(l, P / 2);
      expect(near(half[0], top(last, 1))).toBeLessThan(0.01);
      expect(near(half[1], top(0, -1))).toBeLessThan(0.01);
      // And back after a whole one; meanwhile they pass each other at mid-way, at the same time.
      const whole = carriersAt(l, P);
      expect(near(whole[0], at0[0])).toBeLessThan(0.01);
      expect(P).toBeCloseTo(2 * (l.lengthM / SPEED.cable_car + 60), 6);
    }
    expect(shuttlePeriod(CABLE_CAR)).toBeGreaterThan(120);
  });

  test('cable cars keep facing along the line, and set off and stop smoothly', () => {
    const P = shuttlePeriod(CABLE_CAR);
    let fastest = 0;
    for (let t = 0; t < P; t += 0.5) {
      const a = carriersAt(CABLE_CAR, t);
      const b = carriersAt(CABLE_CAR, t + 0.5);
      for (let i = 0; i < 2; i++) {
        // Only the bend at the pylon turns it, a little.
        expect(Math.abs(a[i].yaw - b[i].yaw)).toBeLessThan(0.1);
        fastest = Math.max(fastest, dist(a[i], b[i]) / 0.5);
      }
    }
    // Mid-way up and mid-way down the first car is at the same place, facing the same way: it never turns round.
    const up = carriersAt(CABLE_CAR, P / 4)[0];
    const down = carriersAt(CABLE_CAR, (3 * P) / 4)[0];
    expect(dist(up, down)).toBeLessThan(0.01);
    expect(up.yaw).toBeCloseTo(down.yaw, 6);
    // The cars face opposite ways (the second downhill), so that both hangers bend out away from the line.
    const [first, second] = carriersAt(CABLE_CAR, P / 4);
    expect(Math.abs(Math.abs(first.yaw - second.yaw) - Math.PI)).toBeLessThan(1e-3);
    // A little over SPEED at most (it makes up for the time setting off and stopping).
    expect(fastest).toBeLessThan(SPEED.cable_car * 1.2);
    // Still for a while at each end.
    expect(dist(carriersAt(CABLE_CAR, 0)[0], carriersAt(CABLE_CAR, 20)[0])).toBe(0);
  });

  test('every lift type is handled: drag lifts tow T-bars, magic carpets and rope tows carry nothing in the air', () => {
    expect(carriersAt(TBAR, 100).every((c) => c.kind === 'tbar')).toBe(true);
    expect(carrierKind('platter')).toBe('tbar');
    expect(carrierKind('j-bar')).toBe('tbar');
    expect(carrierKind('drag_lift')).toBe('tbar');
    expect(carriersAt(lift('magic_carpet', [[0, 0, 1000, 3], [0, -80, 1010, 3]]), 100)).toEqual([]);
    expect(carriersAt(lift('rope_tow', [[0, 0, 1000, 2], [0, -80, 1010, 2]]), 100)).toEqual([]);
    const mixed = carriersAt(lift('mixed_lift', [[0, 0, 1000, 8], [0, -500, 1100, 18], [0, -900, 1200, 8]]), 100);
    expect(new Set(mixed.map((c) => c.kind))).toEqual(new Set(['cabin', 'chair']));
    expect(carriersAt(lift('funicular', [[0, 0, 1000, 3], [0, -800, 1300, 3]]), 0)).toHaveLength(2);
    for (const l of real) expect(() => carriersAt(l, 40_000)).not.toThrow();
  });

  test('a funicular\'s cars stand on the rail: the floor is never below the ground at a support', () => {
    // The bake's heights: stations 3 m, pylons (here: the line's bends) 0 m.
    const fun = lift('funicular', [[0, 0, 1000, 3], [0, -300, 1120, 0], [40, -600, 1260, 0], [60, -800, 1330, 3]]);
    const P = shuttlePeriod(fun);
    // Each car passes each support: compare its floor (its model's origin) there with the support's ground.
    let checked = 0;
    let closest = Infinity;
    for (let t = 0; t < P; t += 0.25) {
      const cars = carriersAt(fun, t);
      // They pass each other halfway, side by side: never closer than a car's width.
      closest = Math.min(closest, Math.hypot(cars[0].x - cars[1].x, cars[0].z - cars[1].z));
      for (const c of cars) {
        expect(c.kind).toBe('car');
        for (const s of fun.supports) {
          if (Math.hypot(c.x - s.x, c.z - s.z) < 1) {
            checked++;
            expect(c.y).toBeGreaterThanOrEqual(s.groundY);
            expect(c.y - s.groundY).toBeLessThan(1);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
    expect(closest).toBeGreaterThan(3);
  });
});

describe('the lifts\' clock', () => {
  const berlin = (iso: string) => liftClock(new Date(iso).getTime());

  test('the lifts run between the opening hours, local time, and stand still outside them', () => {
    expect(OPERATING_HOURS).toEqual({ open: 8, close: 17 });
    // Winter: Berlin is UTC+1. 10:00:10 is ten seconds after 10:00:00.
    expect(berlin('2026-12-21T09:00:10Z') - berlin('2026-12-21T09:00:00Z')).toBeCloseTo(10, 6);
    // Summer: UTC+2.
    expect(berlin('2026-07-01T08:00:10Z') - berlin('2026-07-01T08:00:00Z')).toBeCloseTo(10, 6);
    // Before 08:00 and after 17:00 nothing moves...
    expect(berlin('2026-12-21T06:59:00Z')).toBe(berlin('2026-12-21T05:00:00Z'));
    expect(berlin('2026-12-21T16:01:00Z')).toBe(berlin('2026-12-21T22:00:00Z'));
    // ... and the night does not move them either: 08:00 is where 17:00 the evening before left them.
    expect(berlin('2026-12-22T07:00:00Z')).toBe(berlin('2026-12-21T16:00:00Z'));
    expect(berlin('2026-12-21T23:30:00Z')).toBe(berlin('2026-12-21T16:00:00Z'));
    // A running day is nine hours of motion.
    expect(berlin('2026-12-21T16:00:00Z') - berlin('2026-12-21T07:00:00Z')).toBe(9 * 3600);
  });
});
