import { expect, test } from 'vitest';
import { TILE_SAMPLES, levelSpacing, tileSize } from '../../src/data/formats';
import type { UtmRaster } from '../../tools/bake/terrain/decode';
import {
  BIAS_REACH_M, BLEND_M, biasField, bicubicAt, blendWeight, distanceInside, flattenLakes, fromUtmRaster, fuse, smoothAt,
  tentResample,
  type Grid, type Lake,
} from '../../tools/bake/terrain/fusion';
import { cutTile } from '../../tools/bake/terrain/tiles';

/** mulberry32: small seeded generator, uniform in [0, 1). */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gridOf(x0: number, z0: number, step: number, w: number, h: number, f: (x: number, z: number) => number): Grid {
  const data = new Float32Array(w * h);
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) data[r * w + c] = f(x0 + c * step, z0 + r * step);
  return { x0, z0, step, w, h, data };
}

const mean = (a: number[]): number => a.reduce((s, v) => s + v, 0) / a.length;

/** Per-sample checks without one expect each: counts failures, keeps the first one's description. */
function mismatches(): { check: (ok: boolean, what: () => string) => void; expectNone: () => void } {
  let count = 0;
  let first = '';
  return {
    check: (ok, what) => {
      if (!ok && count++ === 0) first = what();
    },
    expectNone: () => expect(count, `${count} mismatches, first: ${first}`).toBe(0),
  };
}

test('tent of a plane is the plane', () => {
  const plane = (x: number, z: number): number => 3 * x - 2 * z + 100;
  const src = gridOf(0, 0, 1, 101, 101, plane);
  const out = tentResample(src, 0, 0, 2.5, 41, 41);
  expect([out.x0, out.z0, out.step, out.w, out.h]).toEqual([0, 0, 2.5, 41, 41]);
  let worst = 0;
  for (let r = 1; r < 40; r++) {
    for (let c = 1; c < 40; c++) worst = Math.max(worst, Math.abs(out.data[r * 41 + c] - plane(c * 2.5, r * 2.5)));
  }
  expect(worst).toBeLessThan(1e-4);
  // Beyond the source: no data.
  expect(Number.isNaN(tentResample(src, 200, 0, 2.5, 1, 1).data[0])).toBe(true);
  // A sample with under half its kernel on valid sources is NaN; with more it is a value.
  const half = gridOf(0, 0, 1, 101, 101, (x, z) => (x > 50 ? NaN : plane(x, z)));
  const edge = tentResample(half, 50, 50, 2.5, 2, 1).data;   // x = 50: 1.8 of 2.6; x = 52.5: 0.2 of 2.6
  expect(Number.isFinite(edge[0])).toBe(true);
  expect(Number.isNaN(edge[1])).toBe(true);
});

test('tent upsamples bilinearly', () => {
  // 5 m cell centres at 2.5 m offsets (2.5 .. 497.5) -> 2.5 m over the same span: a tent of the target step alone would
  // leave every other sample with no weight; the kernel widens to the source step.
  const plane = (x: number, z: number): number => 0.3 * x - 0.2 * z + 100;
  const src = gridOf(2.5, 2.5, 5, 100, 100, plane);
  const n = 199;
  const out = tentResample(src, 2.5, 2.5, 2.5, n, n);
  let nan = 0;
  let worst = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const v = out.data[r * n + c];
      if (Number.isNaN(v)) nan++;
      else worst = Math.max(worst, Math.abs(v - plane(2.5 + c * 2.5, 2.5 + r * 2.5)));
    }
  }
  expect(nan).toBe(0);
  expect(worst).toBeLessThan(1e-4);
});

test('half-pixel registration', () => {
  // Cell-centred 1 m raster whose pixel (c, r) centre is at world (c + 0.5, r + 0.5); height = world x.
  const w = 100;
  const raster: UtmRaster = { E0: 656240 + 0.5, N0: 5259800 - 0.5, step: 1, w, h: w, data: new Float32Array(w * w) };
  for (let r = 0; r < w; r++) for (let c = 0; c < w; c++) raster.data[r * w + c] = c + 0.5;
  const g = fromUtmRaster(raster);
  expect([g.x0, g.z0, g.step, g.w, g.h]).toEqual([0.5, 0.5, 1, w, w]);
  const out = tentResample(g, 2.5, 2.5, 2.5, 38, 38);
  let worst = 0;
  for (let r = 0; r < 38; r++) for (let c = 0; c < 38; c++) worst = Math.max(worst, Math.abs(out.data[r * 38 + c] - (2.5 + c * 2.5)));
  expect(worst).toBeLessThan(1e-4);
});

test('tent keeps the mean', () => {
  const rand = seeded(4);
  const n = 600;
  const src = gridOf(0, 0, 1, n, n, () => rand());
  for (const step of [2.5, 5]) {
    const w = Math.floor((n - 1) / step) + 1;
    const out = tentResample(src, 0, 0, step, w, w);
    // Interior samples (two from each edge) and the source area their kernels' centre cells cover.
    const lo = 2;
    const hi = w - 3;
    const outVals: number[] = [];
    for (let r = lo; r <= hi; r++) for (let c = lo; c <= hi; c++) outVals.push(out.data[r * w + c]);
    const k0 = Math.ceil(lo * step - step / 2);
    const k1 = Math.ceil(hi * step + step / 2) - 1;
    const srcVals: number[] = [];
    for (let r = k0; r <= k1; r++) for (let c = k0; c <= k1; c++) srcVals.push(src.data[r * n + c]);
    expect(Math.abs(mean(outVals) - mean(srcVals))).toBeLessThan(1e-3);
  }
});

test('bicubic reproduces a quadratic and needs all 16 samples', () => {
  const quad = (x: number, z: number): number => 0.01 * x * x - 0.02 * x * z + 0.03 * z * z + 2 * x - z + 50;
  const g = gridOf(-60, -60, 30, 5, 5, quad);   // samples -60 .. 60
  for (const [x, z] of [[0, 0], [-7.5, 12.25], [29.9, -29.9], [-30, -30]]) expect(bicubicAt(g, x, z)).toBeCloseTo(quad(x, z), 3);
  expect(Number.isNaN(bicubicAt(g, -45, 0))).toBe(true);   // needs a sample west of the grid
  g.data[1 * 5 + 1] = NaN;                                 // (-30, -30): in the 4 x 4 of (1, 1)
  expect(Number.isNaN(bicubicAt(g, 1, 1))).toBe(true);
});

test('distanceInside matches brute force', () => {
  const n = 40;
  const step = 2.5;
  const rand = seeded(11);
  const cases: number[] = [0, 1, 0.002, 0.01, 0.05, 0.2, 0.5, 0.9];
  for (let k = 0; k < 24; k++) cases.push(rand());
  for (const p of cases) {
    const g = gridOf(0, 0, step, n, n, () => (rand() < p ? NaN : 1));
    const d = distanceInside(g);
    const holes: number[] = [];
    for (let i = 0; i < n * n; i++) if (Number.isNaN(g.data[i])) holes.push(i);
    let wrong = 0;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        let best = Infinity;
        for (const i of holes) best = Math.min(best, (i % n - c) ** 2 + (Math.floor(i / n) - r) ** 2);
        const expected = Math.fround(Math.sqrt(best) * step);
        if (d[r * n + c] !== expected) wrong++;
      }
    }
    expect(wrong, `NaN share ${p}`).toBe(0);
  }
});

// The border blend: Bavaria (bav) covers x < 0, Copernicus (cop) the whole grid with a bias against Bavaria.
const BLEND_GRID = { x0: -2500, z0: 0, step: 5, w: 900, h: 500 };   // x -2500 .. 1995, z 0 .. 2495
const SLOPE_X = 0.4;
const plane = (x: number, z: number): number => 1200 + SLOPE_X * x - 0.25 * z;
function blendCase(copOffset: (x: number, z: number) => number): { bav: Grid; cop: Grid } {
  const { x0, z0, step, w, h } = BLEND_GRID;
  return {
    bav: gridOf(x0, z0, step, w, h, (x, z) => (x < 0 ? plane(x, z) : NaN)),
    cop: gridOf(x0, z0, step, w, h, (x, z) => plane(x, z) + copOffset(x, z)),
  };
}

test('blend has no step with a constant bias', () => {
  // Inside the blend band and for the first 100 m beyond the border; farther out the bias fades on purpose.
  const { bav, cop } = blendCase(() => -20);
  const { height } = fuse(bav, cop);
  let worst = 0;
  let checked = 0;
  for (let r = 0; r < height.h; r++) {
    for (let c = 0; c < height.w; c++) {
      const x = height.x0 + c * height.step;
      if (x < -BLEND_M || x > 100) continue;
      worst = Math.max(worst, Math.abs(height.data[r * height.w + c] - plane(x, height.z0 + r * height.step)));
      checked++;
    }
  }
  expect(checked).toBe(81 * height.h);   // x -300 .. 100
  expect(worst).toBeLessThan(0.5);
});

// Across the blend band, the fade zone and beyond it (the grid reaches 1995 m into Copernicus).
test('blend has no kink with a varying bias', () => {
  const { bav, cop } = blendCase((_x, z) => -10 - 0.002 * z);
  const { height } = fuse(bav, cop);
  const { w, h, step } = height;
  let worst = 0;
  for (let r = 0; r < h; r++) {
    for (let c = 1; c < w; c++) worst = Math.max(worst, Math.abs(height.data[r * w + c] - height.data[r * w + c - 1] - SLOPE_X * step));
  }
  expect(worst).toBeLessThan(0.2);
});

test('Copernicus only where Bavaria has none', () => {
  expect(BLEND_M).toBe(300);
  expect([blendWeight(0), blendWeight(150), blendWeight(300), blendWeight(Infinity)]).toEqual([0, 0.5, 1, 1]);
  const { bav, cop } = blendCase((x, z) => -10 - 0.002 * z + 3 * Math.sin(x / 40) * Math.cos(z / 55));
  const { height, weight } = fuse(bav, cop);
  const d = distanceInside(bav);
  const bias = biasField(bav, cop, d);
  const m = mismatches();
  let blended = 0;
  for (let r = 0; r < bav.h; r++) {
    for (let c = 0; c < bav.w; c++) {
      const i = r * bav.w + c;
      const x = bav.x0 + c * bav.step;
      const z = bav.z0 + r * bav.step;
      const at = (): string => `(${x}, ${z}): height ${height.data[i]}, weight ${weight[i]}, bav ${bav.data[i]}, d ${d[i]}`;
      if (Number.isNaN(bav.data[i])) {
        m.check(weight[i] === 0 && height.data[i] === Math.fround(cop.data[i] + bias(x, z)), at);
      } else if (d[i] >= BLEND_M) {
        m.check(weight[i] === 1 && height.data[i] === bav.data[i], at);
      } else {
        m.check(weight[i] === Math.fround(blendWeight(d[i])), at);
        blended++;
      }
    }
  }
  m.expectNone();
  expect(blended).toBe(59 * bav.h);   // x -295 .. -5
});

/** Second differences of f sampled at `step` along rows and columns over the points `keep` accepts; the largest. */
function worstSecondDifference(f: (x: number, z: number) => number, g: { x0: number; z0: number; step: number; w: number; h: number },
  keep: (x: number, z: number) => boolean): { worst: number; at: string } {
  const v = new Float64Array(g.w * g.h);
  for (let r = 0; r < g.h; r++) for (let c = 0; c < g.w; c++) v[r * g.w + c] = f(g.x0 + c * g.step, g.z0 + r * g.step);
  let worst = 0;
  let at = '';
  for (let r = 1; r + 1 < g.h; r++) {
    for (let c = 1; c + 1 < g.w; c++) {
      const x = g.x0 + c * g.step;
      const z = g.z0 + r * g.step;
      if (!keep(x, z)) continue;
      const i = r * g.w + c;
      const d2 = Math.max(Math.abs(v[i - 1] - 2 * v[i] + v[i + 1]), Math.abs(v[i - g.w] - 2 * v[i] + v[i + g.w]));
      if (d2 > worst) {
        worst = d2;
        at = `(${x}, ${z})`;
      }
    }
  }
  return { worst, at };
}

// Bavaria west of a border, Copernicus with a residual that jumps by up to ±25 m from sample to sample.
const WIDE_GRID = { x0: -2000, z0: 0, step: 5, w: 1200, h: 800 };   // x -2000 .. 3995, z 0 .. 3995
function roughCase(border: (z: number) => number, residual: (x: number, z: number) => number): { bav: Grid; cop: Grid } {
  const { x0, z0, step, w, h } = WIDE_GRID;
  return {
    bav: gridOf(x0, z0, step, w, h, (x, z) => (x < border(z) ? plane(x, z) : NaN)),
    cop: gridOf(x0, z0, step, w, h, (x, z) => plane(x, z) - residual(x, z)),
  };
}

test('the bias is C2 smooth: no slope breaks on block lines', () => {
  const rnd = seeded(77);
  const noise = Array.from({ length: WIDE_GRID.w * WIDE_GRID.h }, () => 50 * (rnd() - 0.5));
  const at = (x: number, z: number): number =>
    noise[Math.round((z - WIDE_GRID.z0) / WIDE_GRID.step) * WIDE_GRID.w + Math.round((x - WIDE_GRID.x0) / WIDE_GRID.step)];
  for (const border of [(): number => 0, (z: number): number => 300 * Math.sin(z / 400)]) {
    const { bav, cop } = roughCase(border, (x, z) => 10 + 15 * Math.sign(Math.sin(z / 130)) + at(x, z));
    const bias = biasField(bav, cop, distanceInside(bav));
    const r = worstSecondDifference(bias, WIDE_GRID, (x, z) => x >= border(z));
    expect(r.worst, `largest second difference at ${r.at}`).toBeLessThan(0.01);
  }
});

test('beyond the reach the terrain is Copernicus as delivered', () => {
  expect(BIAS_REACH_M).toBe(2000);
  const { bav, cop } = roughCase(() => 0, (_x, z) => 20 + 10 * Math.sin(z / 300));
  const { height } = fuse(bav, cop);
  const bias = biasField(bav, cop, distanceInside(bav));
  const m = mismatches();
  let beyond = 0;
  for (let r = 0; r < bav.h; r++) {
    for (let c = 0; c < bav.w; c++) {
      const x = bav.x0 + c * bav.step;
      const i = r * bav.w + c;
      // The last Bavarian sample is at x = -5.
      if (x + 5 >= BIAS_REACH_M) {
        m.check(height.data[i] === cop.data[i], () => `(${x}, ${r * bav.step}): ${height.data[i]} vs Copernicus ${cop.data[i]}`);
        beyond++;
      }
    }
  }
  m.expectNone();
  expect(beyond).toBe(401 * bav.h);   // x 1995 .. 3995
  expect(bias(1000, 2000)).not.toBe(0);
  // At full strength on the Bavarian side of the border: a constant residual comes back whole.
  const flat = roughCase(() => 0, () => 20);
  const flatBias = biasField(flat.bav, flat.cop, distanceInside(flat.bav));
  for (const z of [0, 1000, 2500, 3995]) {
    expect(flatBias(-300, z)).toBeCloseTo(20, 6);
    expect(flatBias(-5, z)).toBeCloseTo(20, 6);
  }
});

/**
 * How fast a bias field varies along the border dx metres out, relative to at the border: the largest 5 m step of
 * bias(border(z) + dx, z) over z 800 .. 3200, divided by the same at dx = 0.
 */
function alongBorderRatio(bias: (x: number, z: number) => number, border: (z: number) => number, dx: number): number {
  const worst = (off: number): number => {
    let w = 0;
    for (let z = 800; z + 5 <= 3200; z += 5) w = Math.max(w, Math.abs(bias(border(z + 5) + off, z + 5) - bias(border(z) + off, z)));
    return w;
  };
  const atBorder = worst(0);
  expect(atBorder).toBeGreaterThan(0.01);
  return worst(dx) / atBorder;
}

test('the bias has no rays: its structure along the border dies out with distance from the border', () => {
  // A ray is border structure carried outward undiminished (a nearest-block or inverse-distance fill does that, and
  // the old fill measured 0.40 at 1500 m and 0.31 at 1900 m on these cases). Here it must be gone by 1500 m.
  const rnd = seeded(78);
  const blocks = Array.from({ length: 64 }, () => 20 * (rnd() - 0.5));
  const residual = (_x: number, z: number): number => 15 * Math.sin(z / 250) + blocks[Math.floor(z / 100) % 64];
  for (const border of [(): number => 0, (z: number): number => 300 * Math.sin(z / 400)]) {
    const { bav, cop } = roughCase(border, residual);
    const bias = biasField(bav, cop, distanceInside(bav));
    expect(alongBorderRatio(bias, border, 1500)).toBeLessThan(0.25);
    expect(alongBorderRatio(bias, border, 1900)).toBeLessThan(0.05);
    // The check bites: the same field with its border values carried straight out (rays) fails it.
    const rays = (x: number, z: number): number => bias(Math.min(x, border(z)), z);
    expect(alongBorderRatio(rays, border, 1500)).toBeGreaterThan(0.9);
  }
});

test('smoothAt is a C2 cubic B-spline with the bicubic NaN rule', () => {
  const lin = (x: number, z: number): number => 3 * x - 2 * z + 100;
  const g = gridOf(0, 0, 10, 20, 20, lin);
  const m = mismatches();
  for (let z = 10; z < 170; z += 3.7) for (let x = 10; x < 170; x += 2.9) m.check(Math.abs(smoothAt(g, x, z) - lin(x, z)) < 1e-9, () => `(${x}, ${z})`);
  m.expectNone();
  // x² comes back as x² + step²/3 (the spline smooths); its second derivative is continuous across sample lines.
  const q = gridOf(0, 0, 10, 20, 20, (x) => x * x);
  expect(smoothAt(q, 55, 55)).toBeCloseTo(55 * 55 + 100 / 3, 6);
  const curv = (x: number): number => smoothAt(q, x - 0.01, 55) - 2 * smoothAt(q, x, 55) + smoothAt(q, x + 0.01, 55);
  expect(Math.abs(curv(60 - 1e-6) - curv(60 + 1e-6))).toBeLessThan(1e-6);
  expect(Number.isNaN(smoothAt(g, 5, 50))).toBe(true);
  const holed = gridOf(0, 0, 10, 20, 20, (x, z) => (x === 60 && z === 60 ? NaN : lin(x, z)));
  expect(Number.isNaN(smoothAt(holed, 65, 65))).toBe(true);
  expect(Number.isFinite(smoothAt(holed, 85, 85))).toBe(true);
});

test('a Copernicus gap in the blend band is a gap, not a step', () => {
  const { bav, cop } = blendCase(() => -20);
  const { x0, step, w } = bav;
  const col = (x: number): number => (x - x0) / step;
  const inBand = 100 * w + col(-100);    // w < 1
  const beyond = 100 * w + col(-1000);   // w = 1
  cop.data[inBand] = NaN;
  cop.data[beyond] = NaN;
  const { height, weight } = fuse(bav, cop);
  expect(Number.isNaN(height.data[inBand])).toBe(true);
  expect(weight[inBand]).toBe(Math.fround(blendWeight(100)));
  expect(height.data[beyond]).toBe(bav.data[beyond]);
  expect(weight[beyond]).toBe(1);
  expect(Number.isFinite(height.data[inBand - 1]) && Number.isFinite(height.data[inBand + 1])).toBe(true);
});

// A bowl with a lake (an island in it), a lake cut by the grid's east edge and a pond too small to flatten.
const bowl = (x: number, z: number): number => 900 + (x * x + z * z) / 200;
const ring = (cx: number, cz: number, radius: number, n: number): { x: number; z: number }[] =>
  Array.from({ length: n }, (_, k) => ({ x: cx + radius * Math.cos((2 * Math.PI * k) / n), z: cz + radius * Math.sin((2 * Math.PI * k) / n) }));
const LAKES: Lake[] = [
  { id: 'bowl', outer: ring(0, 0, 120, 96), holes: [ring(40, 0, 25, 32)] },
  { id: 'cut', outer: ring(200, -150, 50, 48), holes: [] },
  { id: 'pond', outer: [{ x: -150, z: 150 }, { x: -130, z: 150 }, { x: -130, z: 170 }, { x: -150, z: 170 }], holes: [] },
];

function insideRing(ringPts: { x: number; z: number }[], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = ringPts.length - 1; i < ringPts.length; j = i++) {
    const a = ringPts[i];
    const b = ringPts[j];
    if ((a.z > z) !== (b.z > z) && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
  }
  return inside;
}
function shoreDistance(lake: Lake, x: number, z: number): number {
  let best = Infinity;
  for (const ringPts of [lake.outer, ...lake.holes]) {
    for (let i = 0, j = ringPts.length - 1; i < ringPts.length; j = i++) {
      const a = ringPts[j];
      const b = ringPts[i];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz)));
      best = Math.min(best, Math.hypot(x - a.x - t * dx, z - a.z - t * dz));
    }
  }
  return best;
}
const inLake = (lake: Lake, x: number, z: number): boolean => insideRing(lake.outer, x, z) && !lake.holes.some((h) => insideRing(h, x, z));
function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

test('lakes are flat', () => {
  const make = (): Grid => gridOf(-200, -200, 2.5, 161, 161, bowl);   // x, z -200 .. 200
  const original = make();
  const g = make();
  const levels = flattenLakes(g, LAKES);
  expect([...levels.keys()].sort()).toEqual(['bowl', 'cut']);
  for (const lake of LAKES.slice(0, 2)) {
    const deep: number[] = [];
    for (let i = 0; i < g.data.length; i++) {
      const x = g.x0 + (i % g.w) * g.step;
      const z = g.z0 + Math.floor(i / g.w) * g.step;
      if (inLake(lake, x, z) && shoreDistance(lake, x, z) >= 10) deep.push(original.data[i]);
    }
    expect(deep.length).toBeGreaterThan(100);
    expect(levels.get(lake.id)).toBe(median(deep));
  }
  let inside = 0;
  let shore = 0;
  for (let i = 0; i < g.data.length; i++) {
    const x = g.x0 + (i % g.w) * g.step;
    const z = g.z0 + Math.floor(i / g.w) * g.step;
    const lake = LAKES.slice(0, 2).find((l) => inLake(l, x, z) || shoreDistance(l, x, z) < 10);
    if (!lake) {
      expect(g.data[i]).toBe(original.data[i]);   // beyond 10 m outside (on the island too), and the pond
    } else if (inLake(lake, x, z)) {
      expect(g.data[i]).toBe(Math.fround(levels.get(lake.id)!));
      inside++;
    } else {
      const level = levels.get(lake.id)!;
      const t = shoreDistance(lake, x, z) / 10;
      expect(g.data[i]).toBeCloseTo(level + t * (original.data[i] - level), 3);
      shore++;
    }
  }
  expect(inside).toBeGreaterThan(5000);
  expect(shore).toBeGreaterThan(500);
  // A given level wins over the median.
  const g2 = make();
  expect(flattenLakes(g2, LAKES, new Map([['bowl', 950]])).get('bowl')).toBe(950);
  expect(g2.data[80 * 161 + 80]).toBe(950);   // (0, 0)
});

test('tiles share edges and aprons', () => {
  const tLevel = 3;
  const s = levelSpacing(tLevel);
  const ts = tileSize(tLevel);
  const mapW = 2 * ts;
  const mapH = 2 * ts;
  const tilted = (x: number, z: number): number => 1500 + 0.3 * x - 0.2 * z;
  const g = gridOf(-mapW / 2, -mapH / 2, s, mapW / s + 1, mapH / s + 1, tilted);
  const tiles = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([tx, tz]) => ({ tx, tz, data: cutTile(g, tLevel, tx, tz, mapW, mapH) }));
  const at = (data: Uint16Array, c: number, r: number): number => data[(r + 1) * TILE_SAMPLES + (c + 1)];
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
  const m = mismatches();
  for (const { tx, tz, data } of tiles) {
    expect(data.length).toBe(TILE_SAMPLES * TILE_SAMPLES);
    for (let r = -1; r <= 257; r++) {
      for (let c = -1; c <= 257; c++) {
        // The documented position, clamped onto the map.
        const x = clamp(-mapW / 2 + tx * ts + c * s, -mapW / 2, mapW / 2);
        const z = clamp(-mapH / 2 + tz * ts + r * s, -mapH / 2, mapH / 2);
        const v = g.data[((z - g.z0) / s) * g.w + (x - g.x0) / s];
        const dm = at(data, c, r);
        m.check(dm === Math.floor(v * 10 + 0.5) && Math.abs(dm / 10 - tilted(x, z)) < 0.051,
          () => `tile ${tx}_${tz} sample (${c}, ${r}) at (${x}, ${z}): ${dm} dm, grid ${v} m, plane ${tilted(x, z)} m`);
      }
    }
  }
  m.expectNone();
  const [t00, t10, t01] = tiles.map((t) => t.data);
  for (let r = -1; r <= 257; r++) {
    expect(at(t00, 256, r)).toBe(at(t10, 0, r));
    expect(at(t00, 257, r)).toBe(at(t10, 1, r));
    expect(at(t10, -1, r)).toBe(at(t00, 255, r));
    expect(at(t00, -1, r)).toBe(at(t00, 0, r));     // west of the map
    expect(at(t10, 257, r)).toBe(at(t10, 256, r));  // east of the map
  }
  for (let c = -1; c <= 257; c++) {
    expect(at(t00, c, 256)).toBe(at(t01, c, 0));
    expect(at(t00, c, 257)).toBe(at(t01, c, 1));
    expect(at(t01, c, -1)).toBe(at(t00, c, 255));
    expect(at(t00, c, -1)).toBe(at(t00, c, 0));     // north of the map
    expect(at(t01, c, 257)).toBe(at(t01, c, 256));  // south of the map
  }
  // Decimetres rounded half up.
  const flat = (h: number): Grid => gridOf(-mapW / 2, -mapH / 2, s, mapW / s + 1, mapH / s + 1, () => h);
  expect(cutTile(flat(1000.25), tLevel, 0, 0, mapW, mapH)[0]).toBe(10003);
  expect(cutTile(flat(1000.75), tLevel, 1, 1, mapW, mapH)[500]).toBe(10008);
});

test('cutTile refuses what it cannot encode', () => {
  const tLevel = 3;
  const s = levelSpacing(tLevel);
  const map = 2 * tileSize(tLevel);
  const n = map / s + 1;
  const holed = gridOf(-map / 2, -map / 2, s, n, n, () => 1000);
  holed.data[10 * n + 10] = NaN;   // in tile (0, 0)
  expect(() => cutTile(holed, tLevel, 0, 0, map, map)).toThrow(/does not fit u16 decimetres/);
  // One column short of the map's east edge: tile (1, 0) needs it (its column 256 and the apron repeating it).
  const short = gridOf(-map / 2, -map / 2, s, n - 1, n, () => 1000);
  expect(() => cutTile(short, tLevel, 1, 0, map, map)).toThrow(/is not a sample of the grid/);
  expect(() => cutTile(gridOf(-map / 2, -map / 2, s, n, n, () => -0.1), tLevel, 0, 0, map, map)).toThrow(/does not fit u16/);
  expect(() => cutTile(gridOf(-map / 2, -map / 2, s, n, n, () => 6553.6), tLevel, 0, 0, map, map)).toThrow(/does not fit u16/);
  expect(cutTile(gridOf(-map / 2, -map / 2, s, n, n, () => 6553.5), tLevel, 0, 0, map, map)[0]).toBe(65535);
});
