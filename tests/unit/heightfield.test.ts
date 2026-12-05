import { expect, test } from 'vitest';
import { Heightfield } from '../../src/geo/heightfield';
import type { MapMeta } from '../../src/data/formats';

// Synthetic 5x5 field, 10 m per pixel, height = 10 m per column: a 45° ramp rising to the east.
const W = 5;
const H = 5;
const meta: MapMeta = { format: 'garmisch-map-2', W, H, mPerPx: 10, originE: 656240, originN: 5259800, utmZone: 32,
  minElev: 0, maxElev: 40, source: 'synthetic' };

function ramp(): Uint16Array {
  const data = new Uint16Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) data[j * W + i] = i * 100; // decimetres
  return data;
}

const hf = new Heightfield(meta, ramp());

test('bilinear height on a ramp', () => { expect(hf.heightAt(-15, 0)).toBeCloseTo(5, 6); });

test('slope of a 45° ramp', () => { expect(hf.slopeDegAt(0, 0)).toBeCloseTo(45, 1); });

test('clamps outside the map', () => {
  expect(hf.heightAt(1e6, 0)).toBe(40); expect(hf.contains(1e6, 0)).toBe(false);
  expect(hf.heightAt(-1e6, 0)).toBe(0); expect(hf.contains(0, 0)).toBe(true);
});

test('decimetres to metres', () => {
  const data = ramp();
  data[2 * W + 3] = 12345;
  const f = new Heightfield(meta, data);
  expect(f.cell(3, 2)).toBe(1234.5);
});

test('cell indices are clamped', () => {
  expect(hf.cell(-3, 2)).toBe(0); expect(hf.cell(99, -7)).toBe(40);
});

test('rejects data of the wrong size', () => {
  expect(() => new Heightfield(meta, new Uint16Array(W * H - 1))).toThrow();
});
