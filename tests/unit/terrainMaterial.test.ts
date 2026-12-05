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
