import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { MapFeatures } from '../../src/data/formats';
import { PAINT_COLOURS, PAINT_FLAG, PISTE_CLOSED_STEPS, paintInfo, withClosedStep } from '../../src/terrain/paint';
import { FIXTURE_BASE } from '../fixtures/serve';

// A closed piste's paint (src/terrain/paint.ts withClosedStep): a step beside the flags of the paint-info table.

test('the closed step lies over the flags and changes none of them, whatever they are; step 0 is the table as baked', () => {
  const all = Object.values(PAINT_FLAG).reduce((s, f) => s | f, 0);
  for (let flags = 0; flags <= all; flags++) {
    for (let step = 0; step <= PISTE_CLOSED_STEPS; step++) {
      const b = withClosedStep(withClosedStep(flags, 3), step);
      expect(b).toBeLessThan(256);
      expect(b & all).toBe(flags);
      expect(b >> 5).toBe(step);
    }
    expect(withClosedStep(flags, 0)).toBe(flags);
  }
  const f = JSON.parse(readFileSync(`${FIXTURE_BASE}features.json`, 'utf8')) as MapFeatures;
  const { data } = paintInfo(f);
  for (let o = 2; o < data.length; o += 4) expect(data[o] >> 5).toBe(0);
});

test('its grey has no hue, stands out from groomed snow, and is no difficulty\'s colour', () => {
  const rgb = (h: string) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16));
  const lum = (h: string) => rgb(h).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const grey = rgb(PAINT_COLOURS.closed);
  expect(Math.max(...grey) - Math.min(...grey)).toBeLessThanOrEqual(6);
  expect((lum(PAINT_COLOURS.groomed) + 0.05) / (lum(PAINT_COLOURS.closed) + 0.05)).toBeGreaterThan(3.5);
  for (const [name, edge] of Object.entries(PAINT_COLOURS.edge)) {
    expect(Math.hypot(...rgb(edge).map((v, i) => v - grey[i])), name).toBeGreaterThan(20);
  }
});
