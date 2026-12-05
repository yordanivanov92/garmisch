import { describe, expect, it } from 'vitest';
import type { MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { buildMapTextures } from '../../src/terrain/terrainMaterial';

const meta: MapMeta = {
  format: 'garmisch-map-2', W: 9, H: 4, mPerPx: 10, originE: 0, originN: 0, utmZone: 32, minElev: 1000, maxElev: 1040,
  source: 'test',
};

/** The up component of the classification normal stored for cell (i, j). */
function up(hf: Heightfield, i: number, j: number): number {
  const data = buildMapTextures(hf).normal.image.data as Uint8Array;
  const k = (j * meta.W + i) * 2;
  const x = data[k] / 255 * 2 - 1;
  const z = data[k + 1] / 255 * 2 - 1;
  return Math.sqrt(Math.max(1 - x * x - z * z, 0));
}

describe('the classification normal', () => {
  it('reads a knife ridge crest as steep as its flanks', () => {
    // A ridge along z, rising 10 m per 10 m cell to a crest at column 4.
    const samples = new Uint16Array(meta.W * meta.H);
    for (let j = 0; j < meta.H; j++) {
      for (let i = 0; i < meta.W; i++) samples[j * meta.W + i] = (1040 - 10 * Math.abs(i - 4)) * 10;
    }
    const hf = new Heightfield(meta, samples);
    const flank = up(hf, 2, 1);
    expect(flank).toBeCloseTo(Math.SQRT1_2, 1);
    expect(up(hf, 4, 1)).toBeCloseTo(flank, 2);
  });

  it('reads a plane as the plane', () => {
    const samples = new Uint16Array(meta.W * meta.H);
    for (let j = 0; j < meta.H; j++) {
      for (let i = 0; i < meta.W; i++) samples[j * meta.W + i] = (1000 + 5 * i) * 10;
    }
    expect(up(new Heightfield(meta, samples), 4, 1)).toBeCloseTo(1 / Math.hypot(0.5, 1), 2);
  });
});

describe('the classification normal on the real map', () => {
  it('keeps the rock share of the 10 m central difference, to within 1 point of the map', async () => {
    const { hf: real } = await import('./terrain');
    const { W, H, mPerPx } = real.meta;
    const data = buildMapTextures(real).normal.image.data as Uint8Array;
    const ONSET = 39.5;
    // The reference is the plain central difference over ±1 cell (a 20 m span). The classifier differs on purpose:
    // it uses ±SLOPE_SPAN cells (40 m), plus the crest rule. The bound below is on the rock share they give, not on
    // the two estimators agreeing cell by cell.
    let central = 0;
    let classified = 0;
    let bias = 0;
    for (let j = 0; j < H; j++) {
      const jn = Math.max(j - 1, 0);
      const js = Math.min(j + 1, H - 1);
      for (let i = 0; i < W; i++) {
        const iw = Math.max(i - 1, 0);
        const ie = Math.min(i + 1, W - 1);
        const dx = (real.cell(ie, j) - real.cell(iw, j)) / ((ie - iw) * mPerPx);
        const dz = (real.cell(i, js) - real.cell(i, jn)) / ((js - jn) * mPerPx);
        const reference = Math.atan(Math.hypot(dx, dz)) * 180 / Math.PI;
        const k = (j * W + i) * 2;
        const x = data[k] / 255 * 2 - 1;
        const z = data[k + 1] / 255 * 2 - 1;
        const slope = Math.acos(Math.min(Math.sqrt(Math.max(1 - x * x - z * z, 0)), 1)) * 180 / Math.PI;
        if (reference > ONSET) central++;
        if (slope > ONSET) classified++;
        bias += slope - reference;
      }
    }
    const n = W * H;
    // The bound: 1 point of the map, a twentieth of the 19 % over the onset. Only crests may read steeper than the
    // central difference (19.7 % measured); taking the steeper one-sided slope everywhere gave 24.4 % and spread rock
    // over moderate and forested slopes, which is what this guards against. Nor may the slope lose rock overall.
    expect(Math.abs(classified / n - central / n)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(bias / n)).toBeLessThanOrEqual(0.5);
  }, 60_000);
});
