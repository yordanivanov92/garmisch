import { describe, expect, it } from 'vitest';
import {
  FRAME_BLEND_SPAN, FRAME_COUNT, FRAME_ROWS, frameBasis, frameSlot, frameWeights, ATLAS_FRAMES_PER_SIDE, type FrameWeights,
} from '../../src/forest/trees/frames';

const DEG = Math.PI / 180;
/** Direction towards the viewer in the tree's frame, from azimuth and elevation in degrees. */
const dir = (azDeg: number, elDeg: number): [number, number, number] => [
  Math.cos(elDeg * DEG) * Math.sin(azDeg * DEG), Math.sin(elDeg * DEG), Math.cos(elDeg * DEG) * Math.cos(azDeg * DEG)];

/** Weights as a map from frame to weight, merging repeats. */
function asMap(w: FrameWeights): Map<number, number> {
  const m = new Map<number, number>();
  for (let i = 0; i < 4; i++) if (w.weights[i] > 0) m.set(w.frames[i], (m.get(w.frames[i]) ?? 0) + w.weights[i]);
  return m;
}
/** Half the L1 distance between two weightings: the share of the picture that changes. */
function change(a: FrameWeights, b: FrameWeights): number {
  const ma = asMap(a);
  const mb = asMap(b);
  let s = 0;
  for (const k of new Set([...ma.keys(), ...mb.keys()])) s += Math.abs((ma.get(k) ?? 0) - (mb.get(k) ?? 0));
  return s / 2;
}

let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

describe('impostor frame layout', () => {
  it('fills the atlas grid exactly, rows from the horizon to straight down', () => {
    expect(FRAME_COUNT).toBe(ATLAS_FRAMES_PER_SIDE * ATLAS_FRAMES_PER_SIDE);
    expect(FRAME_ROWS.reduce((s, r) => s + r.azimuths, 0)).toBe(FRAME_COUNT);
    expect(FRAME_ROWS[0].elevationDeg).toBe(0);
    expect(FRAME_ROWS[FRAME_ROWS.length - 1]).toEqual({ elevationDeg: 90, azimuths: 1 });
    const slots = new Set<string>();
    for (let f = 0; f < FRAME_COUNT; f++) slots.add(frameSlot(f).join(','));
    expect(slots.size).toBe(FRAME_COUNT);
  });

  it('gives each frame an orthonormal, right-handed basis facing its direction', () => {
    for (let f = 0; f < FRAME_COUNT; f++) {
      const { dir: d, right: r, up: u } = frameBasis(f);
      const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      expect(dot(d, d)).toBeCloseTo(1, 6);
      expect(dot(r, r)).toBeCloseTo(1, 6);
      expect(dot(u, u)).toBeCloseTo(1, 6);
      expect(Math.abs(dot(d, r)) + Math.abs(dot(d, u)) + Math.abs(dot(r, u))).toBeLessThan(1e-6);
      // right x up = towards the viewer, and up never points down.
      const c = [r[1] * u[2] - r[2] * u[1], r[2] * u[0] - r[0] * u[2], r[0] * u[1] - r[1] * u[0]];
      expect(dot(c, d)).toBeCloseTo(1, 6);
      expect(u[1]).toBeGreaterThanOrEqual(0);
    }
  });

  it('weights at most four frames, non-negative, summing to one', () => {
    for (let i = 0; i < 2000; i++) {
      const w = frameWeights(...dir(rnd() * 360, rnd() * 120 - 20));
      let s = 0;
      for (let k = 0; k < 4; k++) {
        expect(w.weights[k]).toBeGreaterThanOrEqual(0);
        expect(w.frames[k]).toBeGreaterThanOrEqual(0);
        expect(w.frames[k]).toBeLessThan(FRAME_COUNT);
        s += w.weights[k];
      }
      expect(s).toBeCloseTo(1, 9);
    }
  });

  it('shows the frame itself when looking exactly along a frame direction', () => {
    for (let f = 0; f < FRAME_COUNT; f++) {
      const m = asMap(frameWeights(...frameBasis(f).dir));
      expect(m.get(f)).toBeCloseTo(1, 9);
    }
  });

  it('defines the straight-down view: the top frame alone, whatever the azimuth', () => {
    const top = FRAME_COUNT - 1;
    expect(frameBasis(top).dir[1]).toBeCloseTo(1, 9);
    expect(asMap(frameWeights(0, 1, 0)).get(top)).toBe(1);
    for (const az of [0, 37, 180, 359.9]) expect(asMap(frameWeights(...dir(az, 89.999))).get(top)).toBeGreaterThan(0.999);
  });

  it('treats views from below the horizon as from the horizon', () => {
    for (const az of [0, 50, 200]) expect(change(frameWeights(...dir(az, -15)), frameWeights(...dir(az, 0)))).toBeLessThan(1e-9);
  });

  it('wraps the azimuth: a full turn of yaw changes nothing, and crossing north is smooth', () => {
    for (let i = 0; i < 200; i++) {
      const el = rnd() * 90;
      const az = rnd() * 360;
      expect(change(frameWeights(...dir(az, el)), frameWeights(...dir(az + 360, el)))).toBeLessThan(1e-9);
      expect(change(frameWeights(...dir(359.95, el)), frameWeights(...dir(0.05, el)))).toBeLessThan(0.03);
    }
  });

  // The eased crossings are steepest at their middle: 1.5 / FRAME_BLEND_SPAN per step, and the smallest step is the 12°
  // between rows; so at most about 25 % of the picture changes per degree, never all of it at once (no pop).
  it('never changes the blended picture by more than 30 % for a 1° change of view direction', () => {
    let worst = 0;
    for (let i = 0; i < 20000; i++) {
      const az = rnd() * 360;
      const el = rnd() * 92 - 1;
      // A 1° step in a random direction on the sphere.
      const a = dir(az, el);
      const t = rnd() * 2 * Math.PI;
      const e1 = [Math.cos(az * DEG), 0, -Math.sin(az * DEG)];
      const e2 = [a[1] * e1[2] - a[2] * e1[1], a[2] * e1[0] - a[0] * e1[2], a[0] * e1[1] - a[1] * e1[0]];
      const s = Math.sin(DEG);
      const b = [0, 1, 2].map((k) => a[k] * Math.cos(DEG) + s * (Math.cos(t) * e1[k] + Math.sin(t) * e2[k])) as [number, number, number];
      worst = Math.max(worst, change(frameWeights(...a), frameWeights(...b)));
    }
    const steepest = 1.5 / FRAME_BLEND_SPAN / 12;
    expect(worst).toBeLessThan(Math.min(0.3, steepest * 1.05));
  });
});
