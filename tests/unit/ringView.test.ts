import { describe, expect, test } from 'vitest';
import { ringCircle, ringHeights, ringPlane, RING_SEGMENTS, RingView } from '../../src/pick/ringView';

// The ring round a picked hut or station (src/pick/ringView.ts): a circle in a plane that leans as the ground does.

describe('ring shape', () => {
  test('on flat ground: a level circle of the radius round the centre', () => {
    const plane = ringPlane(100, -50, 20, () => 700);
    expect(plane).toEqual({ gx: 0, gz: 0, y: 700 });
    const c = ringCircle(100, -50, 20, plane);
    expect(c.length).toBe(3 * RING_SEGMENTS);
    for (let k = 0; k < RING_SEGMENTS; k++) {
      expect(Math.hypot(c[3 * k] - 100, c[3 * k + 2] + 50)).toBeCloseTo(20, 4);
      expect(c[3 * k + 1]).toBe(700);
    }
  });

  test('on a slope: a circle lying on the slope, through the centre ground point', () => {
    // A 20° slope rising eastwards.
    const t = Math.tan((20 * Math.PI) / 180);
    const ground = (x: number) => 1000 + t * x;
    const plane = ringPlane(0, 0, 30, ground);
    expect(plane.gx).toBeCloseTo(t, 6);
    expect(plane.gz).toBeCloseTo(0, 6);
    expect(plane.y).toBeCloseTo(1000, 6);
    const c = ringCircle(0, 0, 30, plane);
    for (let k = 0; k < RING_SEGMENTS; k++) {
      const [x, y, z] = [c[3 * k], c[3 * k + 1], c[3 * k + 2]];
      expect(Math.hypot(x, y - 1000, z)).toBeCloseTo(30, 3);
      expect(y).toBeCloseTo(ground(x), 3);
    }
  });

  test('a cliff leans the plane no more than 35°', () => {
    const plane = ringPlane(0, 0, 20, (x) => (x > 0 ? 2000 : 1000));
    expect(Math.atan(Math.hypot(plane.gx, plane.gz)) * (180 / Math.PI)).toBeLessThanOrEqual(35 + 1e-9);
  });

  test('heights follow the drawn ground by a metre at most, smoothly, half a metre over', () => {
    const n = RING_SEGMENTS;
    const planeY = new Float32Array(n).fill(500);
    // A wall rising 20 m over a quarter of the ring; a dip of 0.4 m elsewhere; unknown ground at one point.
    const ground = new Float32Array(n).map((_, k) => (k < n / 4 ? 520 : k === n / 2 ? NaN : 499.6));
    const y = ringHeights(planeY, ground);
    for (let k = 0; k < n; k++) {
      expect(y[k]).toBeGreaterThanOrEqual(500 - 1 + 0.5 - 1e-4);
      expect(y[k]).toBeLessThanOrEqual(500 + 1 + 0.5 + 1e-4);
      const next = y[(k + 1) % n];
      expect(Math.abs(next - y[k])).toBeLessThan(0.2);
    }
  });
});

describe('ring view', () => {
  test('drawn only while something is picked: two draw calls of 2 x 256 triangles', () => {
    const ring = new RingView();
    expect(ring.object.visible).toBe(false);
    expect(ring.triangles).toBe(0);
    ring.update({ x: 0, z: 0, r: 20 }, () => 700, () => 701, 800, 600, 2);
    expect(ring.object.visible).toBe(true);
    expect(ring.object.children).toHaveLength(2);
    expect(ring.triangles).toBe(4 * RING_SEGMENTS);
    ring.update(null, () => 700, () => 701, 800, 600, 2);
    expect(ring.object.visible).toBe(false);
    expect(ring.triangles).toBe(0);
  });
});
