import { expect, test } from 'vitest';
import { pixelRatioFor, QUALITY } from '../../src/quality';
import { FINEST, MIN_LOD_D0, NODE0, RENDER_LEVELS } from '../../src/terrain/cdlod';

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
  expect([QUALITY.low.treeCap, QUALITY.medium.treeCap, QUALITY.high.treeCap]).toEqual([36_000, 90_000, 180_000]);
  expect([QUALITY.low.treeDistance, QUALITY.medium.treeDistance, QUALITY.high.treeDistance]).toEqual([8000, 8000, 8000]);
  expect([QUALITY.low.post, QUALITY.medium.post, QUALITY.high.post]).toEqual([false, true, true]);
});

test('terrain fields: grid, ranges of at least 5 finest nodes, layers', () => {
  for (const q of ['low', 'medium', 'high'] as const) {
    const p = QUALITY[q];
    expect([16, 32, 48]).toContain(p.terrainGrid);
    // lodD0 is the range of render level RENDER_LEVELS - 1 (MIN_LOD_D0 = 5 * FINEST at least); the finest level drawn,
    // terrainLevels - 1, reaches at least 5 of its nodes.
    expect(MIN_LOD_D0).toBe(5 * FINEST);
    expect(p.lodD0).toBeGreaterThanOrEqual(MIN_LOD_D0);
    expect([7, 8]).toContain(p.terrainLevels);
    expect(p.terrainLevels).toBeLessThanOrEqual(RENDER_LEVELS);
    const finest = p.terrainLevels - 1;
    expect(p.lodD0 * 2 ** (RENDER_LEVELS - 1 - finest)).toBeGreaterThanOrEqual(5 * (NODE0 / 2 ** finest));
    expect(p.terrainLayers).toBeGreaterThanOrEqual(60);
    expect(p.maskLayers).toBeGreaterThan(0);
  }
  expect([QUALITY.low.terrainLayers, QUALITY.medium.terrainLayers, QUALITY.high.terrainLayers]).toEqual([96, 160, 256]);
  expect([QUALITY.low.maskLayers, QUALITY.medium.maskLayers, QUALITY.high.maskLayers]).toEqual([64, 96, 128]);
});
