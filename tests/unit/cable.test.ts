import { DoubleSide } from 'three';
import { describe, expect, test } from 'vitest';
import { CABLE_SAG, type Lift, type LiftType } from '../../src/data/formats';
import { cablePoints, supportAxis, TRACK_HALF_GAUGE } from '../../src/lifts/cable';
import { createCableMaterial } from '../../src/lifts/liftMaterial';
import { lift, realLifts } from './lifts';

/** A gondola climbing north-east with a bend at its second pylon. */
const GONDOLA = lift('gondola', [[0, 0, 1000, 8], [200, -150, 1060, 18], [420, -330, 1130, 18], [700, -400, 1240, 8]]);

const real = realLifts();

/** The points of one side of the cable as [x, y, z] triples. */
function triples(p: Float32Array): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let i = 0; i < p.length; i += 3) out.push([p[i], p[i + 1], p[i + 2]]);
  return out;
}

/** Where support i's cable on this side lies: its top, offset side × gauge across the line. */
function offsetTop(l: Lift, i: number, side: 1 | -1): [number, number, number] {
  const s = l.supports[i];
  const { dx, dz } = supportAxis(l, i);
  const g = side * TRACK_HALF_GAUGE[l.type];
  return [s.x - dz * g, s.topY, s.z + dx * g];
}

describe('cable', () => {
  test('cable passes through every support top', () => {
    for (const l of [GONDOLA, ...real]) {
      for (const side of [1, -1] as const) {
        const pts = triples(cablePoints(l, side));
        for (let i = 0; i < l.supports.length; i++) {
          const want = offsetTop(l, i, side);
          const best = Math.min(...pts.map((p) => Math.hypot(p[0] - want[0], p[1] - want[1], p[2] - want[2])));
          expect(best, `${l.name} support ${i} side ${side}`).toBeLessThan(0.01);
        }
        // From the bottom station to the top one, in order.
        expect(Math.hypot(pts[0][0] - offsetTop(l, 0, side)[0], pts[0][2] - offsetTop(l, 0, side)[2])).toBeLessThan(0.01);
        const last = l.supports.length - 1;
        const end = pts[pts.length - 1];
        expect(Math.hypot(end[0] - offsetTop(l, last, side)[0], end[2] - offsetTop(l, last, side)[2])).toBeLessThan(0.01);
      }
    }
  });

  test('the two cables run side by side, a gauge apart, across the line', () => {
    const a = offsetTop(GONDOLA, 1, 1);
    const b = offsetTop(GONDOLA, 1, -1);
    expect(Math.hypot(a[0] - b[0], a[2] - b[2])).toBeCloseTo(2 * TRACK_HALF_GAUGE.gondola, 5);
    // Across: at right angles to the bisector of the two spans that meet at the pylon.
    const { dx, dz } = supportAxis(GONDOLA, 1);
    expect((a[0] - b[0]) * dx + (a[2] - b[2]) * dz).toBeCloseTo(0, 5);
  });

  test('sag is CABLE_SAG × span at mid-span and never upwards', () => {
    for (const l of [GONDOLA, ...real]) {
      const sag = CABLE_SAG[l.type];
      // An odd step count is fine: sample finely enough that a point falls at every mid-span.
      const pts = triples(cablePoints(l, 1, 0.5));
      for (let i = 0; i + 1 < l.supports.length; i++) {
        const a = offsetTop(l, i, 1);
        const b = offsetTop(l, i + 1, 1);
        const span = Math.hypot(l.supports[i + 1].x - l.supports[i].x, l.supports[i + 1].z - l.supports[i].z);
        const along = (p: [number, number, number]) =>
          ((p[0] - a[0]) * (b[0] - a[0]) + (p[2] - a[2]) * (b[2] - a[2])) / ((b[0] - a[0]) ** 2 + (b[2] - a[2]) ** 2);
        const inSpan = pts.filter((p) => { const t = along(p); return t >= -1e-6 && t <= 1 + 1e-6; });
        for (const p of inSpan) {
          const t = along(p);
          const chord = a[1] + t * (b[1] - a[1]);
          // Never above the straight line between the supports (float32 points: a millimetre).
          expect(p[1], `${l.name} span ${i}`).toBeLessThanOrEqual(chord + 2e-3 * Math.max(1, Math.abs(chord) / 1000));
        }
        // The point nearest mid-span (within half a step of it) sags 4 × CABLE_SAG × span × t(1 − t) there: at mid-span,
        // CABLE_SAG × span.
        const mid = inSpan.reduce((m, p) => (Math.abs(along(p) - 0.5) < Math.abs(along(m) - 0.5) ? p : m));
        const t = along(mid);
        expect(Math.abs(t - 0.5)).toBeLessThan(0.5 / span + 1e-6);
        expect(a[1] + t * (b[1] - a[1]) - mid[1], `${l.name} span ${i} mid-span sag`).toBeCloseTo(4 * sag * span * t * (1 - t), 2);
      }
    }
  });

  test('every lift type has a gauge; cable lifts run their two cables apart', () => {
    for (const t of ['cable_car', 'gondola', 'mixed_lift', 'chair_lift', 'drag_lift', 't-bar', 'j-bar', 'platter'] as LiftType[]) {
      expect(TRACK_HALF_GAUGE[t]).toBeGreaterThan(0);
    }
    for (const t of ['rope_tow', 'magic_carpet', 'funicular'] as LiftType[]) expect(TRACK_HALF_GAUGE[t]).toBe(0);
  });
});

test('cables are drawn whichever way they run across the view', () => {
  // A ribbon pushed out to the cable's left on screen winds clockwise or anticlockwise as the cable runs left or right.
  expect(createCableMaterial().side).toBe(DoubleSide);
});
