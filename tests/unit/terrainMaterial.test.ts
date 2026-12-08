import { describe, expect, it } from 'vitest';
import type { MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { buildMapTextures, builtUpRows, classificationSteepness, snowPaintSlope, SNOW_SLOPE_FULL_DEG } from '../../src/terrain/terrainMaterial';

const meta: MapMeta = {
  format: 'garmisch-map-2', W: 9, H: 4, mPerPx: 10, originE: 0, originN: 0, utmZone: 32, minElev: 1000, maxElev: 1040,
  source: 'test',
};

/** The up component of the classification normal stored for cell (i, j). */
function up(hf: Heightfield, i: number, j: number): number {
  const data = buildMapTextures(hf).normal.image.data as Uint8Array;
  const k = (j * meta.W + i) * 2;
  const x = data[k] / 255 * 2 - 1;
  return Math.sqrt(Math.max(1 - x * x, 0));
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
        const slope = Math.acos(Math.min(Math.sqrt(Math.max(1 - x * x, 0)), 1)) * 180 / Math.PI;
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

describe('the slope snow paint ends by: the steepest within 10 m, smoothed', () => {
  const deg = (tan: number) => Math.atan(tan) * 180 / Math.PI;
  /** A rough field: a slope with seeded random bumps, steep enough in places for cliffs. */
  function rough(W: number, H: number): Heightfield {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const samples = new Uint16Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) samples[j * W + i] = Math.round((2000 + 3 * i + 40 * rnd()) * 10);
    return new Heightfield({ ...meta, W, H }, samples);
  }

  it('is never less than the slope here, nor more than the steepest within two cells; where the steepest within one cell is the same all round, it is that', () => {
    const W = 40;
    const H = 30;
    const hf = rough(W, H);
    const steep = classificationSteepness(hf);
    const field = snowPaintSlope(steep, W, H);
    const at = (a: Float32Array, i: number, j: number) => a[Math.min(Math.max(j, 0), H - 1) * W + Math.min(Math.max(i, 0), W - 1)];
    const maxWithin = (i: number, j: number, r: number) => {
      let m = 0;
      for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) m = Math.max(m, deg(at(steep, i + di, j + dj)));
      return m;
    };
    let plateaus = 0;
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const v = field[j * W + i];
      expect(v).toBeGreaterThanOrEqual(deg(steep[j * W + i]) - 1e-4);
      expect(v).toBeLessThanOrEqual(maxWithin(i, j, 2) + 1e-4);
      const around = maxWithin(i, j, 1);
      let same = true;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) same &&= maxWithin(i + di, j + dj, 1) === around;
      if (same) { plateaus++; expect(v).toBeCloseTo(around, 4); }
    }
    expect(plateaus).toBeGreaterThan(10);
  });

  it('is stored in the slope texture\'s second channel, so the paint reads it with the fetch the slope makes already', () => {
    const W = 40;
    const H = 30;
    const hf = rough(W, H);
    const field = snowPaintSlope(classificationSteepness(hf), W, H);
    const data = buildMapTextures(hf).normal.image.data as Uint8Array;
    for (let k = 0; k < W * H; k++) expect(data[k * 2 + 1]).toBe(Math.round((field[k] / SNOW_SLOPE_FULL_DEG) * 255));
  });

  it('across an oblique cliff lip, read as the GPU filters it, its 68 degree line is a smooth line: no stair, no corners', () => {
    // Lips 10, 27 and 45 degrees off the grid: 15 degree ground above, a 78 degree face below. The least of the slope here
    // and one cell to each side (the rule before) put this line up to 1.4 m off the lip's line, with corners bending it
    // by up to 0.40 m between points 0.5 m apart.
    const W = 48;
    const H = 48;
    const c = [240, 240];
    for (const angle of [10, 27, 45]) {
      const a = (angle * Math.PI) / 180;
      const n = [Math.cos(a), Math.sin(a)];
      const samples = new Uint16Array(W * H);
      for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
        const u = ((i + 0.5) * 10 - c[0]) * n[0] + ((j + 0.5) * 10 - c[1]) * n[1];
        samples[j * W + i] = Math.round((3000 - u * Math.tan(((u < 0 ? 15 : 78) * Math.PI) / 180)) * 10);
      }
      const data = buildMapTextures(new Heightfield({ ...meta, W, H }, samples)).normal.image.data as Uint8Array;
      // Bilinear between texel centres, of the stored byte, as the texture is sampled close up.
      const g = (i: number, j: number) => data[(j * W + i) * 2 + 1] / 255 * SNOW_SLOPE_FULL_DEG;
      const field = (x: number, z: number) => {
        const fx = x / 10 - 0.5;
        const fz = z / 10 - 0.5;
        const i0 = Math.floor(fx);
        const j0 = Math.floor(fz);
        const tx = fx - i0;
        const tz = fz - j0;
        return (g(i0, j0) * (1 - tx) + g(i0 + 1, j0) * tx) * (1 - tz) + (g(i0, j0 + 1) * (1 - tx) + g(i0 + 1, j0 + 1) * tx) * tz;
      };
      // Where the line lies, every 0.5 m along the lip over 160 m: the first point, walking down, where it reaches 68.
      const cut: number[] = [];
      for (let t = -80; t <= 80; t += 0.5) {
        const at = (u: number) => field(c[0] - n[1] * t + n[0] * u, c[1] + n[0] * t + n[1] * u);
        let u = -60;
        while (u < 40 && at(u) < 68) u += 0.05;
        let lo = u - 0.05;
        let hi = u;
        for (let k = 0; k < 30; k++) { const m = (lo + hi) / 2; if (at(m) < 68) lo = m; else hi = m; }
        cut.push(hi);
      }
      const mean = cut.reduce((sum, u) => sum + u, 0) / cut.length;
      // Under 0.9 m off a straight line anywhere, and bent by under 0.2 m between points 0.5 m apart.
      for (const u of cut) expect(Math.abs(u - mean), `${angle} degrees`).toBeLessThan(0.9);
      for (let k = 1; k + 1 < cut.length; k++) expect(Math.abs(cut[k + 1] - 2 * cut[k] + cut[k - 1]), `${angle} degrees`).toBeLessThan(0.2);
      // It lies above the face, inside 20 m of the lip.
      expect(mean).toBeLessThan(0);
      expect(mean).toBeGreaterThan(-20);
    }
  });
});

describe('the whole-map cover texture', () => {
  it('carries the land cover\'s forest share in green and its built-up share in blue, for the far town', () => {
    const hf = new Heightfield(meta, new Uint16Array(meta.W * meta.H).fill(10000));
    const landcover = new Uint8Array(meta.W * meta.H * 2);
    for (let k = 0; k < meta.W * meta.H; k++) { landcover[k * 2] = k; landcover[k * 2 + 1] = k % meta.W === 4 ? 250 : 0; }
    const data = buildMapTextures(hf, landcover).cover.image.data as Uint8Array;
    // The built-up share blurred (a tent of 2 * TOWN_BLUR_CELLS + 1 cells across): a line of it along column 4 spreads
    // to its neighbours, less with distance, and holds its sum.
    for (let k = 0; k < meta.W * meta.H; k++) expect(data[k * 4 + 1]).toBe(k);
    const row = Array.from({ length: meta.W }, (_, i) => data[(1 * meta.W + i) * 4 + 2]);
    expect(row[4]).toBeGreaterThan(row[3]);
    expect(row[3]).toBeGreaterThan(row[2]);
    expect(row[3]).toBe(row[5]);
    expect(row.reduce((a, b) => a + b, 0)).toBeGreaterThan(230);
    expect(row.reduce((a, b) => a + b, 0)).toBeLessThan(270);
    // Without land cover: neither.
    const none = buildMapTextures(hf).cover.image.data as Uint8Array;
    for (let k = 0; k < meta.W * meta.H; k++) expect([none[k * 4 + 1], none[k * 4 + 2]]).toEqual([0, 0]);
  });
});

describe('the built-up share\'s missing rows', () => {
  it('are filled between the rows that hold it, linearly, and faded out past the last; rows with a value keep it', () => {
    const W = 3, H = 12;
    const lc = new Uint8Array(W * H * 2);
    const set = (i: number, j: number, v: number) => { lc[(j * W + i) * 2 + 1] = v; };
    // Column 0: the bake's one row in four (rows 3, 7), then nothing.
    set(0, 3, 200); set(0, 7, 100);
    // Column 1: every row given.
    for (let j = 0; j < H; j++) set(1, j, 10 + j);
    const out = builtUpRows(lc, W, H);
    const col = (i: number) => Array.from({ length: H }, (_, j) => out[j * W + i]);
    expect(col(0)).toEqual([50, 100, 150, 200, 175, 150, 125, 100, 75, 50, 25, 0]);
    expect(col(1)).toEqual(Array.from({ length: H }, (_, j) => 10 + j));
    expect(col(2)).toEqual(new Array(H).fill(0));
  });
});
