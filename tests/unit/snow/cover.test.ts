import { expect, test } from 'vitest';
import { COVER, coverShare, roofSnow, smoothstep, treeSnow } from '../../../src/snow/cover';

const NOISES = [0, 0.25, 0.5, 0.75, 1];

test('smoothstep matches GLSL', () => {
  expect(smoothstep(2, 4, 1)).toBe(0);
  expect(smoothstep(2, 4, 2)).toBe(0);
  expect(smoothstep(2, 4, 3)).toBe(0.5);
  expect(smoothstep(2, 4, 4)).toBe(1);
  expect(smoothstep(2, 4, 9)).toBe(1);
  expect(smoothstep(0, 1, 0.25)).toBeCloseTo(0.25 * 0.25 * (3 - 0.5), 12);
});

test('cover: nothing at 0, full from 40 mm, patchy between', () => {
  for (const n of [0, 0.5, 1]) {
    expect(coverShare(0, n)).toBe(0);
    expect(coverShare(COVER.deepMm, n)).toBe(1);
    expect(coverShare(40, n)).toBe(1);
    expect(coverShare(500, n)).toBe(1);
  }
  expect(coverShare(8, 1)).toBeLessThan(0.3);
  expect(coverShare(8, 0)).toBeGreaterThan(0.9);
  expect(coverShare(8, 0.5)).toBeGreaterThan(coverShare(8, 1));
  expect(coverShare(8, 0.5)).toBeLessThan(coverShare(8, 0));
  // patchy, not uniform: a thin layer covers some ground and leaves some bare, depending on the noise
  expect(coverShare(4, 1)).toBe(0);
  expect(coverShare(4, 0)).toBeGreaterThan(0.4);

  for (const n of NOISES) {
    let last = 0;
    for (let swe = 0; swe <= 60; swe += 0.125) {
      const c = coverShare(swe, n);
      expect(c).toBeGreaterThanOrEqual(last);
      expect(c).toBeLessThanOrEqual(1);
      last = c;
    }
  }
});

test('cover follows its formula', () => {
  for (const n of NOISES) {
    const T = COVER.thresholdMm * (0.5 + n);
    for (const swe of [0.5, 3, 7, 12, 20, 27, 33]) {
      const expected = Math.max(smoothstep(COVER.lo * T, COVER.hi * T, swe), smoothstep(0.6 * COVER.deepMm, COVER.deepMm, swe));
      expect(coverShare(swe, n)).toBeCloseTo(expected, 12);
    }
  }
});

test('snow on trees and roofs', () => {
  expect(treeSnow(0)).toBe(0);
  expect(treeSnow(COVER.freshOnTreesFromMm)).toBe(0);
  expect(treeSnow(50)).toBeCloseTo(0.5, 12);
  expect(treeSnow(COVER.freshOnTreesFullMm)).toBe(1);
  expect(treeSnow(400)).toBe(1);
  expect(roofSnow(0)).toBe(0);
  expect(roofSnow(COVER.roofFromMm)).toBe(0);
  expect(roofSnow(9.5)).toBeCloseTo(0.5, 12);
  expect(roofSnow(COVER.roofFullMm)).toBe(1);
  expect(roofSnow(2000)).toBe(1);
  for (const fn of [treeSnow, roofSnow]) {
    let last = 0;
    for (let x = 0; x <= 100; x += 0.5) {
      expect(fn(x)).toBeGreaterThanOrEqual(last);
      last = fn(x);
    }
  }
});
