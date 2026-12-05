import type { Camera, Scene, WebGLRenderer } from 'three';
import { expect, test } from 'vitest';
import { blurRadiusTexels, choosePostPath, PostPipeline, tiltShiftAmount, tiltShiftEdges } from '../../src/post/pipeline';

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

test('setting the same size again allocates nothing; a new size replaces the copy texture', () => {
  const p = pipeline();
  const inside = p as unknown as { sceneCopy: { dispose(): void } | null };
  p.setSize(412, 915, 2);
  // The copy texture is made on the first frame; stand one in.
  inside.sceneCopy = { dispose() {} };
  const before = inside.sceneCopy;
  p.setSize(412, 915, 2);
  expect(inside.sceneCopy).toBe(before);
  p.setSize(915, 412, 2);
  expect(inside.sceneCopy).not.toBe(before);
  p.dispose();
});

const DEG = Math.PI / 180;

test('the top of the screen stays sharp in low views and blurs only looking steeply down', () => {
  // Low views, like the presets: the horizon and the main ridges at the top stay sharp.
  for (const tilt of [12, 16, 25, 30]) expect(tiltShiftEdges(1000, tilt * DEG).top).toBe(0);
  expect(tiltShiftEdges(1000, 40 * DEG).top).toBeGreaterThan(0);
  expect(tiltShiftEdges(1000, 65 * DEG).top).toBe(1);
  expect(tiltShiftEdges(1000, 88 * DEG)).toEqual({ top: 1, bottom: 1 });
  // The near foreground at the bottom keeps half its blur in low views.
  expect(tiltShiftEdges(1000, 16 * DEG).bottom).toBe(0.5);
  // Both follow tiltShiftAmount with distance, and steepen smoothly.
  expect(tiltShiftEdges(7000, 88 * DEG)).toEqual({ top: tiltShiftAmount(7000), bottom: tiltShiftAmount(7000) });
  expect(tiltShiftEdges(20000, 88 * DEG)).toEqual({ top: 0, bottom: 0 });
  let prev = tiltShiftEdges(1000, 12 * DEG);
  for (let t = 12.5; t <= 88; t += 0.5) {
    const e = tiltShiftEdges(1000, t * DEG);
    expect(e.top).toBeGreaterThanOrEqual(prev.top);
    expect(e.top - prev.top).toBeLessThan(0.03);
    expect(e.bottom).toBeGreaterThanOrEqual(prev.bottom);
    prev = e;
  }
});

test('the blur radius is 3 CSS pixels whatever the pixel ratio, in half-resolution texels', () => {
  expect(blurRadiusTexels(1)).toBe(1.5);
  expect(blurRadiusTexels(2)).toBe(3);
  expect(blurRadiusTexels(2.625)).toBeCloseTo(3.9375, 9); // a 1080 x 2340 phone at medium
  expect(blurRadiusTexels(4)).toBe(6);
  expect(blurRadiusTexels(8)).toBe(6); // capped: nine taps no more than 1.5 texels apart
});

test('post path: the screen copy unless it is not antialiased or the copy failed; a forced path is kept', () => {
  expect(choosePostPath('auto', { antialias: true, copyFailed: false })).toBe('copy');
  expect(choosePostPath('auto', { antialias: false, copyFailed: false })).toBe('target');
  expect(choosePostPath('auto', { antialias: true, copyFailed: true })).toBe('target');
  expect(choosePostPath('target', { antialias: true, copyFailed: false })).toBe('target');
  expect(choosePostPath('copy', { antialias: false, copyFailed: true })).toBe('copy');
});

test('no path is chosen before the first frame', () => {
  expect(pipeline().path).toBeNull();
});
