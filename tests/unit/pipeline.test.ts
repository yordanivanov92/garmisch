import type { Camera, Scene, WebGLRenderer } from 'three';
import { expect, test } from 'vitest';
import { PostPipeline, tiltShiftAmount } from '../../src/post/pipeline';

// --- From the brief, verbatim ---

test('tilt-shift eases off when zoomed out', () => { expect(tiltShiftAmount(500)).toBe(1); expect(tiltShiftAmount(2000)).toBe(1);
  expect(tiltShiftAmount(12000)).toBe(0); expect(tiltShiftAmount(50000)).toBe(0); const m = tiltShiftAmount(7000); expect(m).toBeGreaterThan(0); expect(m).toBeLessThan(1); });

// --- Additional behaviour ---

test('tilt-shift falls steadily and smoothly between 2 km and 12 km', () => {
  let prev = tiltShiftAmount(2000);
  for (let d = 2100; d <= 12000; d += 100) {
    const m = tiltShiftAmount(d);
    expect(m).toBeLessThanOrEqual(prev);
    expect(prev - m).toBeLessThan(0.02);
    prev = m;
  }
});

// Sizing needs no graphics context: textures are only created on the GPU when first drawn.
const pipeline = () => new PostPipeline({} as WebGLRenderer, {} as Scene, {} as Camera);

test('textures follow the drawing buffer: full resolution for the copy, half for the blur', () => {
  const p = pipeline();
  p.setSize(412, 915, 1);
  expect(p.size).toEqual({ width: 412, height: 915, blurWidth: 206, blurHeight: 458 });
  // A turn of the phone swaps them.
  p.setSize(915, 412, 1);
  expect(p.size).toEqual({ width: 915, height: 412, blurWidth: 458, blurHeight: 206 });
  // Sized as the renderer sizes its drawing buffer: CSS pixels times the ratio, rounded down.
  p.setSize(412, 915, 1.7);
  expect(p.size).toEqual({ width: 700, height: 1555, blurWidth: 350, blurHeight: 778 });
  p.dispose();
});

test('setting the same size again allocates nothing', () => {
  const p = pipeline();
  const copy = () => (p as unknown as { sceneCopy: object }).sceneCopy;
  p.setSize(412, 915, 2);
  const before = copy();
  p.setSize(412, 915, 2);
  expect(copy()).toBe(before);
  p.setSize(915, 412, 2);
  expect(copy()).not.toBe(before);
  p.dispose();
});
