import { expect, test } from 'vitest';
import {
  CHUNK_SIZE, MASK_SAMPLES, TILE_CELLS, TILE_SAMPLES, levelSpacing, tileKey, tileSize,
} from '../../src/data/formats';

test('levels', () => {
  expect([0, 1, 2, 3].map(levelSpacing)).toEqual([20, 10, 5, 2.5]);
  expect([0, 1, 2, 3].map(tileSize)).toEqual([5120, 2560, 1280, 640]);
  expect(TILE_SAMPLES).toBe(TILE_CELLS + 3);
  expect(MASK_SAMPLES).toBe(TILE_CELLS + 2);
  expect(CHUNK_SIZE).toBe(tileSize(2));
});

test('tile keys', () => {
  expect(tileKey(3, 12)).toBe('3_12');
});
