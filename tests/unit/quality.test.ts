import { expect, test } from 'vitest';
import { pixelRatioFor, QUALITY } from '../../src/quality';

test('pixel cap', () => {
  expect(pixelRatioFor(412, 915, 3, 2_500_000)).toBeCloseTo(Math.sqrt(2_500_000 / (412 * 915)), 3);
  expect(pixelRatioFor(412, 915, 1, 2_500_000)).toBe(1);
});

test('pixel ratio never exceeds the device ratio and never drops below 0.5', () => {
  expect(pixelRatioFor(10_000, 10_000, 2, 1_200_000)).toBe(0.5);
  expect(pixelRatioFor(10, 10, 2, 1_200_000)).toBe(2);
  expect(pixelRatioFor(10_000, 10_000, 0.4, 1_200_000)).toBe(0.4);
});

test('budgets are 70% of the spec', () => {
  expect(QUALITY.medium.budget).toEqual({ triangles: 1_050_000, calls: 105 });
  expect(QUALITY.low.budget).toEqual({ triangles: 420_000, calls: 70 });
  expect(QUALITY.high.budget).toEqual({ triangles: 2_100_000, calls: 150 });
});

test('pixel caps, shadow maps and starting values', () => {
  expect([QUALITY.low.maxPixels, QUALITY.medium.maxPixels, QUALITY.high.maxPixels]).toEqual([1_200_000, 2_500_000, 4_000_000]);
  expect([QUALITY.low.shadowMap, QUALITY.medium.shadowMap, QUALITY.high.shadowMap]).toEqual([1024, 2048, 4096]);
  expect([QUALITY.low.lodD0, QUALITY.medium.lodD0, QUALITY.high.lodD0]).toEqual([1000, 1800, 2400]);
  expect([QUALITY.low.treeCap, QUALITY.medium.treeCap, QUALITY.high.treeCap]).toEqual([20_000, 60_000, 140_000]);
  expect([QUALITY.low.treeDistance, QUALITY.medium.treeDistance, QUALITY.high.treeDistance]).toEqual([2500, 4000, 7000]);
  expect([QUALITY.low.post, QUALITY.medium.post, QUALITY.high.post]).toEqual([false, true, true]);
});
