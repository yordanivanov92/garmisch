import { PerspectiveCamera } from 'three';
import { describe, expect, test, vi } from 'vitest';
import type { LiveClient } from '../../../src/live/client';
import type { LiveSnapshot } from '../../../src/live/engine';
import { airAt, kindOf, snowShareAt, snowShareRaw, testRain, type PrecipAir } from '../../../src/live/precipCore';
import { FIELD_MARGIN, FIELD_SCALE, TEXELS_PER_POINT, fieldTables, fieldTexels, inIdleSlices, shaftPattern, upsampleStrength } from '../../../src/live/precipField';
import { NO_RADAR_TEXT, PrecipLayer, type PrecipHost } from '../../../src/live/precipLayer';
import { MM_PER_H, RADAR_BOX, worldToCell, type RadarSeries } from '../../../src/live/radar';
import { createSampler } from '../../../src/live/sampler';
import { encodeRate, particleDensity, PRECIP_DRAW, SHARE_HEIGHTS, shareFromTable, SKY_UNIFORMS, skyGlsl, veilSeen, veilStrength } from '../../../src/live/skyGlsl';
import type { SkyFrame } from '../../../src/live/skyLayer';
import { QUALITY } from '../../../src/quality';
import { lightingFor } from '../../../src/sky/sun';
import { glslFunctions } from '../glsl';

// The rain and snow layer (src/live/precipLayer.ts, precipCore.ts, the veil in skyGlsl.ts): rain or snow by height from
// the stations, nothing drawn without radar for the shown time (and the chip says so), the radar field smoothed between
// cell centres with no squares, and the particles' frames. The pictures are in tests/e2e/precip.spec.ts.

const { rows: ROWS, cols: COLS } = RADAR_BOX;
const T0 = Date.UTC(2026, 11, 20, 12, 0);
const MIN = 60_000;

describe('kind by height', () => {
  test('kind by height: with −2 °C at the summit station and +4 °C in the valley, 2000 m is snow and 750 m is rain', () => {
    const air: PrecipAir = { valley: { tempC: 4, rh: 0.75 }, summit: { tempC: -2, rh: 0.75 } };
    expect(kindOf(2, snowShareAt(air, 2000))).toBe('snow');
    expect(kindOf(2, snowShareAt(air, 750))).toBe('rain');
    // between them the share rises with height without a step: no fixed snow line
    let last = -1;
    for (let h = 750; h <= 2000; h += 25) {
      const s = snowShareAt(air, h);
      expect(s).toBeGreaterThanOrEqual(last);
      if (last >= 0) expect(s - last).toBeLessThan(0.08);
      last = s;
    }
    expect(kindOf(2, snowShareAt(air, 1400))).toBe('mixed');
    // dry, and unknown when the stations do not say
    expect(kindOf(0.01, 1)).toBe('none');
    expect(kindOf(2, NaN)).toBe('unknown');
  });

  test('the air comes from the stations’ rows at the time, interpolated; unknown beyond them', () => {
    const row = (iso: string, t: number, rh: number) => ({ timestamp: iso, temperature: t, relative_humidity: rh }) as never;
    const rows = {
      valley: [row('2026-12-20T12:00:00Z', 4, 80), row('2026-12-20T13:00:00Z', 6, 60)],
      summit: [row('2026-12-20T12:00:00Z', -2, 90), row('2026-12-20T13:00:00Z', -4, 70)],
    };
    const a = airAt(rows, T0 + 30 * MIN) as PrecipAir;
    expect(a.valley.tempC).toBeCloseTo(5, 6);
    expect(a.valley.rh).toBeCloseTo(0.7, 6);
    expect(a.summit.tempC).toBeCloseTo(-3, 6);
    expect(airAt(rows, T0 + 10 * 60 * MIN)).toBeNull();
    expect(airAt(null, T0)).toBeNull();
  });
});

describe('the veil and particles by rate', () => {
  test('0.1 mm/h is just visible, 5 mm/h heavy; strength and particle share rise smoothly with the rate', () => {
    expect(veilStrength(0)).toBe(0);
    expect(veilStrength(0.02)).toBe(0);
    expect(veilStrength(0.1)).toBeCloseTo(PRECIP_DRAW.visibleStrength, 6);
    expect(veilStrength(5)).toBe(1);
    expect(veilStrength(20)).toBe(1);
    let last = 0, lastP = 0;
    for (let r = 0; r <= 8; r += 0.005) {
      const v = veilStrength(r), p = particleDensity(v);
      expect(v).toBeGreaterThanOrEqual(last - 1e-12);
      expect(p).toBeGreaterThanOrEqual(lastP - 1e-12);
      expect(v - last).toBeLessThan(0.02);
      expect(p - lastP).toBeLessThan(0.03);
      last = v; lastP = p;
    }
    // changes of a light rate are told in bytes
    expect(Math.round(encodeRate(0.1) * 255)).toBeGreaterThan(Math.round(encodeRate(0.05) * 255));
  });

  test('light, moderate and heavy stay apart however long the ray; a veil stays under its cap; the shader does the same', () => {
    // the opacity of even precipitation at rate r (mm/h) through m metres
    const op = (r: number, m: number) => veilSeen(veilStrength(r) * PRECIP_DRAW.sigma * m, veilStrength(r));
    for (const m of [3000, 4000, 8000, 20_000]) {
      const [trace, light, moderate, heavy] = [0.1, 0.4, 1.5, 6].map((r) => op(r, m));
      console.log(`veil through ${m} m: 0.1 mm/h ${trace.toFixed(3)}, 0.4 ${light.toFixed(3)}, 1.5 ${moderate.toFixed(3)}, 6 ${heavy.toFixed(3)}`);
      expect(trace).toBeGreaterThan(0.01);
      expect(trace).toBeLessThan(0.08);
      expect(light - trace).toBeGreaterThan(0.04);
      expect(moderate - light).toBeGreaterThan(0.08);
      expect(heavy - moderate).toBeGreaterThan(0.08);
      expect(heavy).toBeLessThanOrEqual(0.5);
    }
    // moderate snow leaves the map most of its contrast from the overview (rays about 4 km through the wet air)
    expect(op(1.5, 4000)).toBeLessThan(0.3);
    // even where the shafts are densest
    expect(veilSeen(10, PRECIP_DRAW.shaftPeak)).toBeLessThanOrEqual(PRECIP_DRAW.veilCap);
    // and there it reaches its most softly: more rain is always seen as more, not cut off at one grey
    for (const st of [1, 1.2, PRECIP_DRAW.shaftMost]) {
      expect(veilSeen(1.4, st) - veilSeen(0.9, st)).toBeGreaterThan(0.01);
      expect(veilSeen(2.2, st) - veilSeen(1.4, st)).toBeGreaterThan(0.004);
    }
    const glsl = glslFunctions(skyGlsl, ['precipDensity', 'precipSeen']);
    for (const st of [0, 0.02, 0.06, 0.3, 0.71, 1, 2.5]) {
      if (st <= 1) expect(glsl.precipDensity(st)).toBeCloseTo(particleDensity(st), 6);
      for (const tau of [0.01, 0.3, 2]) expect(glsl.precipSeen(tau, st)).toBeCloseTo(veilSeen(tau, st), 6);
    }
  });
});

describe('the rain and snow line', () => {
  test('the table of the snow share holds the line within 30 m, whatever the stations say', () => {
    let worst = 0;
    const crossing = (share: (h: number) => number): number => {
      for (let h = 700; h < 2950; h += 1) if (share(h) < 0.5 && share(h + 1) >= 0.5) return h;
      return NaN;
    };
    let n = 0, most = 0;
    for (let vt = 0; vt <= 9; vt += 0.75) for (let st = -12; st <= -1; st += 1) for (const [vrh, srh] of [[0.75, 0.75], [0.95, 0.95], [0.6, 0.95], [0.95, 0.5]]) {
      const air: PrecipAir = { valley: { tempC: vt, rh: vrh }, summit: { tempC: st, rh: srh } };
      const table = SHARE_HEIGHTS.map((h) => snowShareRaw(air, h));
      const a = crossing((h) => snowShareAt(air, h)), b = crossing((h) => shareFromTable(table, h));
      if (Number.isFinite(a) && Number.isFinite(b)) { worst = Math.max(worst, Math.abs(a - b)); n++; }
      for (let h = 700; h < 2950; h += 10) most = Math.max(most, Math.abs(snowShareAt(air, h) - shareFromTable(table, h)));
    }
    console.log(`the rain/snow line from the table: at most ${worst} m off over ${n} pairs of stations' air; the share at most ${most.toFixed(3)} off`);
    expect(n).toBeGreaterThan(300);
    expect(worst).toBeLessThanOrEqual(30);
    expect(most).toBeLessThan(0.05);
  });

  test('the raw share, clamped, is the share', () => {
    const air: PrecipAir = { valley: { tempC: 5, rh: 0.8 }, summit: { tempC: -4, rh: 0.7 } };
    for (let h = 500; h < 3200; h += 50) expect(Math.min(Math.max(snowShareRaw(air, h), 0), 1)).toBeCloseTo(snowShareAt(air, h), 9);
  });
});

/** The smooth field (the veil's strength) of a coarse frame of rates. */
function fine(rates: Float32Array): { data: Float32Array; w: number; h: number } {
  const w = (COLS + 2 * FIELD_MARGIN) * FIELD_SCALE, h = (ROWS + 2 * FIELD_MARGIN) * FIELD_SCALE;
  const data = new Float32Array(w * h);
  upsampleStrength(rates, ROWS, COLS, data);
  return { data, w, h };
}
/** The strength at a cell's centre. */
const atCell = (f: { data: Float32Array; w: number }, col: number, row: number): number =>
  f.data[Math.round((row + 0.5 + FIELD_MARGIN) * FIELD_SCALE - 0.5) * f.w + Math.round((col + 0.5 + FIELD_MARGIN) * FIELD_SCALE - 0.5)];

describe('the radar field drawn', () => {
  test('a field even across the cells stays even: no cell pattern', () => {
    const { data, w, h } = fine(new Float32Array(ROWS * COLS).fill(2));
    const want = veilStrength(2);
    // away from the box's edge (where it fades out), every texel the same
    const m = (FIELD_MARGIN + 3) * FIELD_SCALE;
    for (let i = m; i < h - m; i++) for (let j = m; j < w - m; j++) expect(data[i * w + j]).toBeCloseTo(want, 3);
  });

  test('a staircase of whole wet cells has no straight cell edge: its outline wanders off every cell line', () => {
    // wet where col > row / 2 + 10: a staircase two cells per step, the worst case for straight edges
    const rates = new Float32Array(ROWS * COLS);
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) rates[r * COLS + c] = c > r / 2 + 10 ? 3 : 0;
    const { data, w, h } = fine(rates);
    const half = veilStrength(1.5);
    // each fine row: where the outline crosses it (between the texels either side of half), in cell columns
    const S = FIELD_SCALE, M = FIELD_MARGIN;
    const cross: number[] = [];
    for (let i = (M + 4) * S; i < h - (M + 4) * S; i++) {
      let j = 1;
      while (j < w && data[i * w + j] < half) j++;
      const a = data[i * w + j - 1], b = data[i * w + j];
      cross.push((j - 1 + (half - a) / Math.max(b - a, 1e-3) + 0.5) / S - 0.5 - M);
    }
    // a straight edge along a cell line (nearest or bilinear sampling of the staircase draws one) holds its column
    // for a whole cell (S fine rows) or more: none here
    let longest = 0;
    for (let k = 0; k < cross.length; k++) {
      let n = 0;
      while (k + n + 1 < cross.length && Math.abs(cross[k + n + 1] - cross[k]) < 0.02) n++;
      longest = Math.max(longest, n);
    }
    console.log(`staircase: smooth field holds a column for ${longest + 1} fine rows`);
    expect(longest + 1).toBeLessThan(S);
    // (the measure catches what it is for: the same staircase sampled bilinearly holds a cell line for a whole cell)
    const bilinear: number[] = [];
    for (let i = (M + 4) * S; i < h - (M + 4) * S; i++) {
      const row = (i + 0.5) / S - 0.5 - M, r0 = Math.floor(row), fr = row - r0;
      const v = (c: number) => { const c0 = Math.floor(c), fc = c - c0; const g = (cc: number, rr: number) => (cc > rr / 2 + 10 ? 3 : 0);
        return (1 - fr) * ((1 - fc) * g(c0, r0) + fc * g(c0 + 1, r0)) + fr * ((1 - fc) * g(c0, r0 + 1) + fc * g(c0 + 1, r0 + 1)); };
      let c = 0;
      while (v(c) < 1.5) c += 0.01;
      bilinear.push(c);
    }
    let held = 0;
    for (let k = 0; k < bilinear.length; k++) {
      let n = 0;
      while (k + n + 1 < bilinear.length && Math.abs(bilinear[k + n + 1] - bilinear[k]) < 0.02) n++;
      held = Math.max(held, n);
    }
    console.log(`staircase: bilinear holds a column for ${held + 1} fine rows`);
    expect(held + 1).toBeGreaterThanOrEqual(S);
    // and it follows the staircase's mean line within about a cell (the rain is where the radar has it)
    for (let k = 0; k < cross.length; k++) {
      const row = (k + (M + 4) * S + 0.5) / S - 0.5 - M;
      expect(Math.abs(cross[k] - (row / 2 + 10.75))).toBeLessThan(1.2);
    }
  });

  test('a lone wet cell gives a round patch, not a square', () => {
    const rates = new Float32Array(ROWS * COLS);
    rates[20 * COLS + 17] = 4;
    const f = fine(rates);
    const S = FIELD_SCALE;
    // the strength at (col, row), between the field's points
    const at = (col: number, row: number) => {
      const u = (col + 0.5 + FIELD_MARGIN) * S - 0.5, v = (row + 0.5 + FIELD_MARGIN) * S - 0.5, u0 = Math.floor(u), v0 = Math.floor(v);
      const g = (i: number, j: number) => f.data[i * f.w + j], mix = (a: number, b: number, t: number) => a + (b - a) * t;
      return mix(mix(g(v0, u0), g(v0, u0 + 1), u - u0), mix(g(v0 + 1, u0), g(v0 + 1, u0 + 1), u - u0), v - v0);
    };
    // how far the patch reaches along a cell line and along the diagonal, to the same level (over both ways: the field's
    // points are moved a little, so the patch is not quite round about the cell's centre)
    const level = veilStrength(0.3);
    const one = (dc: number, dr: number) => { let t = 0; while (at(17 + t * dc, 20 + t * dr) >= level) t += 0.02; return t; };
    const reach = (dc: number, dr: number) => (one(dc, dr) + one(-dc, -dr) + one(dr, -dc) + one(-dr, dc)) / 4;
    const axis = reach(1, 0), diag = reach(Math.SQRT1_2, Math.SQRT1_2);
    expect(axis).toBeGreaterThan(0.5);
    expect(Math.abs(diag - axis) / axis).toBeLessThan(0.25);
  });

  test('separate showers stay apart, each as strong as measured: a dry cell between two is dry', () => {
    // two showers of 2 by 2 cells at 5 mm/h with two dry columns between
    const rates = new Float32Array(ROWS * COLS);
    for (const c of [12, 13, 16, 17]) for (const r of [20, 21]) rates[r * COLS + c] = 5;
    const f = fine(rates);
    const between = Math.max(atCell(f, 14.5, 20.5), atCell(f, 14.5, 20), atCell(f, 14.5, 21));
    console.log(`two showers: strength ${atCell(f, 12.5, 20.5).toFixed(2)} and ${atCell(f, 16.5, 20.5).toFixed(2)}, between them ${between.toFixed(2)}`);
    expect(atCell(f, 12.5, 20.5)).toBeGreaterThan(0.9);
    expect(atCell(f, 16.5, 20.5)).toBeGreaterThan(0.9);
    expect(between).toBeLessThan(0.2);
    // over the test showers, the strength at the cells' centres is the radar's own, on average
    const view = testRain('showers').view.radar as RadarSeries;
    const cells = Float32Array.from(view.frames[0], (v) => v * MM_PER_H), g = fine(cells);
    let err = 0, wet = 0;
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) if (cells[r * COLS + c] > 0) { err += atCell(g, c, r) - veilStrength(cells[r * COLS + c]); wet++; }
    console.log(`showers: mean strength at ${wet} wet cells off by ${(err / wet).toFixed(3)}`);
    expect(Math.abs(err / wet)).toBeLessThan(0.08);
  });

  test('the shafts are the rain of the cell: their mean is its strength, none where it is dry, no seam in the pattern', () => {
    const shafts = shaftPattern();
    const size = Math.sqrt(shafts.length);
    let mean = 0, most = 0, inside = 0, seam = 0;
    for (let k = 0; k < shafts.length; k++) {
      mean += shafts[k] / shafts.length; most = Math.max(most, shafts[k]);
      const x = k % size, y = (k - x) / size;
      const right = Math.abs(shafts[k] - shafts[y * size + ((x + 1) % size)]), down = Math.abs(shafts[k] - shafts[((y + 1) % size) * size + x]);
      if (x === size - 1) seam += right / (2 * size); else inside += right / (2 * size * (size - 1));
      if (y === size - 1) seam += down / (2 * size); else inside += down / (2 * size * (size - 1));
    }
    expect(mean).toBeCloseTo(1, 3);
    expect(most).toBeLessThanOrEqual(PRECIP_DRAW.shaftPeak);
    // neighbouring texels are alike, across the tile's edges as well: soft shafts
    expect(inside).toBeLessThan(0.6);
    expect(seam).toBeLessThan(1.2 * inside);
    // the texels: the even strength, and the shafts whose mean over a few cells is the same
    const rates = new Float32Array(ROWS * COLS);
    for (let r = 10; r < 30; r++) for (let c = 8; c < 26; c++) rates[r * COLS + c] = 2;
    const f = fine(rates), T = TEXELS_PER_POINT, W = f.w * T, out = new Uint8Array(2 * W * f.h * T);
    fieldTexels(f.data, f.w, f.h, shafts, out);
    let shaft = 0, even = 0, dry = 0, n = 0;
    for (let i = 0; i < f.h * T; i++) for (let j = 0; j < W; j++) {
      const a = (out[2 * (i * W + j)] / 255) * PRECIP_DRAW.shaftPeak, b = out[2 * (i * W + j) + 1] / 255;
      if (b === 0) dry = Math.max(dry, a);
      const col = (j + 0.5) / (T * FIELD_SCALE) - 0.5 - FIELD_MARGIN, row = (i + 0.5) / (T * FIELD_SCALE) - 0.5 - FIELD_MARGIN;
      if (col > 10 && col < 24 && row > 12 && row < 28) { shaft += a; even += b; n++; }
    }
    expect(dry).toBeLessThan(0.01);
    expect(even / n).toBeCloseTo(veilStrength(2), 2);
    expect(shaft / even).toBeGreaterThan(0.95);
    expect(shaft / even).toBeLessThan(1.05);
  });
});

describe('the tables made ahead of the first rain', () => {
  test('come in small steps, the same as made at once', () => {
    // (a box of another size: the radar's own tables are made and kept by now)
    const steps = fieldTables(ROWS + 1, COLS);
    const times: number[] = [];
    let last = performance.now(), r = steps.next();
    for (; !r.done; r = steps.next()) { const now = performance.now(); times.push(now - last); last = now; }
    console.log(`the field's tables: ${times.length} steps, ${times.reduce((a, b) => a + b, 0).toFixed(0)} ms in all, the longest ${Math.max(...times).toFixed(1)} ms`);
    expect(times.length).toBeGreaterThan(50);
    expect(r.value).toEqual(shaftPattern());
  });

  test('in idle slices: other work gets its turn between them', async () => {
    let turns = 0, made = 0;
    const timer = setInterval(() => { turns++; }, 1);
    const out = await inIdleSlices((function* () { for (let k = 0; k < 12; k++) { const t = performance.now(); while (performance.now() - t < 4) made++; yield; } return 'done'; })(), 5);
    clearInterval(timer);
    expect(out).toBe('done');
    expect(made).toBeGreaterThan(0);
    expect(turns).toBeGreaterThan(3);
    await expect(inIdleSlices((function* () { yield; throw new Error('broken'); })())).rejects.toThrow('broken');
  });
});

describe('test rains', () => {
  test('rain in the east, snow everywhere, and mixed by height', () => {
    const sampler = createSampler();
    const snapOf = (k: Parameters<typeof testRain>[0]) => testRain(k).view as LiveSnapshot;
    const east = snapOf('rain-east');
    expect(sampler.precipAt(east, 4000, 0, T0).rateMmH).toBeGreaterThan(2);
    expect(sampler.precipAt(east, -4000, 0, T0).rateMmH).toBe(0);
    expect(sampler.precipAt(east, -4000, 0, T0).available).toBe(true);
    expect(sampler.precipAt(east, 4000, 0, T0).forecast).toBe(false);
    const rainAir = testRain('rain-east').air;
    for (const h of [700, 1500, 2960]) expect(kindOf(3, snowShareAt(rainAir, h))).toBe('rain');
    const snowAir = testRain('snow-all').air;
    for (const h of [700, 1500, 2960]) expect(kindOf(1.5, snowShareAt(snowAir, h))).toBe('snow');
    const mixed = testRain('mixed-by-height').air;
    expect(kindOf(2, snowShareAt(mixed, 750))).toBe('rain');
    expect(kindOf(2, snowShareAt(mixed, 2500))).toBe('snow');
    expect(sampler.precipAt(snapOf('none'), 0, 0, T0)).toMatchObject({ available: true, rateMmH: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------- the layer

/** A radar series of every frame `rate` mm/h, 5-minute frames from t0 for `minutes`, measured until analysisMs. */
function series(rate: number, t0: number, minutes: number, analysisMs: number): RadarSeries {
  const n = minutes / 5 + 1;
  const f = new Uint16Array(ROWS * COLS).fill(Math.round(rate / MM_PER_H));
  return { timesMs: Float64Array.from({ length: n }, (_, k) => t0 + k * 5 * MIN), frames: Array.from({ length: n }, () => f),
    analysisMs, motion: new Float32Array(2 * (n - 1)), maxRate: rate };
}

function snapshot(radar: RadarSeries | null, nowMs: number, state: 'fresh' | 'gone' | 'never' = 'fresh'): LiveSnapshot {
  return {
    nowMs, radar, radarPrevious: null, radarWeight: 1, sky: null, satellite: null, status: null, parking: null, statusEnabled: false,
    lastStatus: null, ages: { radar: { ageMs: 0, state, credit: '' } } as LiveSnapshot['ages'], notices: [], credits: [],
    skyInputs: null, driftOffset: { valley: { x: 0, z: 0 }, summit: { x: 0, z: 0 } }, skyFading: [], skyWeight: 1,
    diagnostics: { radarStationMismatch: null, radarStationNote: '' },
  };
}

/** Station rows every hour round T0 (cold enough for snow at the summit, rain in the valley), for snapshots' skyInputs. */
function stationRows(tempC: number, rh: number) {
  return Array.from({ length: 18 }, (_, k) => ({
    timestamp: new Date(T0 + (k - 14) * 60 * MIN).toISOString(), temperature: tempC, dew_point: null, relative_humidity: rh,
    precipitation: 1, cloud_cover: 90, solar: 0, sunshine: 0, wind_speed: 10, wind_direction: 250, visibility: 20_000,
  }));
}
const SKY_INPUTS = { valley: stationRows(4, 75), summit: stationRows(-2, 75), observedUntilMs: T0 } as LiveSnapshot['skyInputs'];

function frame(over: Partial<SkyFrame> = {}): SkyFrame {
  const camera = new PerspectiveCamera(32, 412 / 915, 1, 100_000);
  camera.position.set(0, 2000, 3000);
  camera.lookAt(0, 800, 0);
  camera.updateMatrixWorld();
  return { camera, target: { x: 0, y: 800, z: 0 }, distance: 3200, aspect: 412 / 915, fovDeg: 32, maxDistance: 32000,
    heightPx: 915, widthPx: 412, pixelRatio: 1, lighting: lightingFor(0, 0.3), wallMs: T0, motionMs: T0, moving: false,
    fixedTime: true, playing: false, dt: Infinity, ...over };
}

function setup(snap: LiveSnapshot | null, timeMs: number) {
  const ticks: (() => void)[] = [];
  const sampler = createSampler();
  const client = {
    snapshot: () => snap, sampler: () => sampler, time: () => timeMs,
    onTick: (cb: () => void) => { ticks.push(cb); return () => {}; },
  } as unknown as LiveClient;
  const host = {
    hf: { heightAt: () => 800, proj: { sizeX: 20_000, sizeZ: 25_000 }, meta: { maxElev: 2961 } }, skyFrame: frame(), requestFrame: vi.fn(),
    groundAt: () => 800, liveSky: { light: { sunScale: 1 } },
  } as unknown as PrecipHost & { skyFrame: SkyFrame; requestFrame: ReturnType<typeof vi.fn> };
  let faded = 0;
  const layer = new PrecipLayer(host, client, () => QUALITY.medium, () => faded);
  return {
    layer, host, ticks,
    setSnap: (s: LiveSnapshot | null) => { snap = s; },
    setTime: (t: number) => { timeMs = t; },
    setFaded: (v: number) => { faded = v; },
  };
}

describe('the layer', () => {
  test('nothing beyond the nowcast; the chip says so', async () => {
    // measured until T0, the nowcast two hours beyond
    const s = snapshot(series(2, T0 - 60 * MIN, 180, T0), T0);
    const { layer, setTime } = setup(s, T0 + 30 * MIN);
    layer.update();
    await layer.loaded();
    layer.update();
    expect(SKY_UNIFORMS.uPrecipOn.value.x).toBe(1);
    expect(layer.note()).toBe('');
    expect(layer.at(0, 0)).toMatchObject({ available: true, kind: 'unknown', forecast: true });
    expect(layer.at(0, 0).rateMmH).toBeCloseTo(Math.round(2 / MM_PER_H) * MM_PER_H, 6);
    // the time moved five hours ahead: beyond the nowcast, nothing is drawn and nothing extrapolated
    setTime(T0 + 5 * 60 * MIN);
    layer.update();
    expect(SKY_UNIFORMS.uPrecipOn.value.x).toBe(0);
    expect(layer.object.visible).toBe(false);
    expect(layer.at(0, 0)).toMatchObject({ available: false, rateMmH: 0, kind: 'none' });
    expect(layer.note()).toBe(NO_RADAR_TEXT);
    expect(NO_RADAR_TEXT).toBe('no radar for this time');
    // a radar gone (too old to show) likewise
    const gone = setup(snapshot(null, T0, 'gone'), T0);
    gone.layer.update();
    await gone.layer.loaded();
    gone.layer.update();
    expect(SKY_UNIFORMS.uPrecipOn.value.x).toBe(0);
    expect(gone.layer.note()).toBe(NO_RADAR_TEXT);
    // still on its way: nothing drawn, and nothing said yet
    const waiting = setup(snapshot(null, T0, 'never'), T0);
    waiting.layer.update();
    await waiting.layer.loaded();
    waiting.layer.update();
    expect(waiting.layer.note()).toBe('');
    // no live data at all (live off): nothing said
    const off = setup(null, T0);
    off.layer.update();
    expect(off.layer.note()).toBe('');
    expect(SKY_UNIFORMS.uPrecipOn.value.x).toBe(0);
  });

  test('rain and snow are neutral by day and at dusk, and take the night\'s blue as the last light goes, without a jump', async () => {
    const { layer, host } = setup(null, T0);
    layer.setTestRain('mixed-by-height');
    await layer.loaded();
    // how much bluer than red each colour is, of its brightness, with the sun at `deg`
    const blue = (deg: number) => {
      host.skyFrame.lighting = lightingFor(Math.PI, (deg * Math.PI) / 180);
      layer.update();
      const m = layer.object.material.uniforms;
      return [m.uPrecipSnow, m.uSnowColour, m.uPrecipRain, m.uRainColour].map(({ value: c }) => (c.b - c.r) / (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b));
    };
    for (const deg of [40, 10, 3, 0, -2]) for (const v of blue(deg).slice(0, 2)) expect(Math.abs(v)).toBeLessThan(0.12);
    const night = blue(-8);
    console.log(`blue over red at night: snow veil, flakes, rain veil, streaks ${night.map((v) => v.toFixed(2)).join(', ')}`);
    for (const v of night) expect(v).toBeGreaterThan(0.6);
    let last = blue(1);
    for (let deg = 1; deg >= -8; deg -= 0.05) {
      const now = blue(deg);
      now.forEach((v, i) => expect(Math.abs(v - last[i])).toBeLessThan(0.06));
      last = now;
    }
  });

  test('the first rain after the app opened comes in over half a second, once, and then the layer rests', async () => {
    const wet = { ...snapshot(series(2, T0 - 60 * MIN, 180, T0), T0), skyInputs: SKY_INPUTS };
    const { layer, host, setSnap } = setup({ ...wet, radar: series(0, T0 - 60 * MIN, 180, T0) }, T0);
    host.skyFrame.dt = 1 / 60;
    layer.update();
    await layer.loaded();
    // dry: nothing to bring in, no frame asked for
    layer.update();
    expect(layer.stats()).toMatchObject({ on: true, wet: false });
    expect(layer.animating).toBe(false);
    const drawn = () => { layer.update(); return [layer.stats().share, layer.object.visible ? layer.object.material.uniforms.uCentre.value[2] as number : 0]; };
    setSnap(wet);
    expect(drawn()).toEqual([0, 0]);
    let [share, streaks] = [0, 0], frames = 0;
    while (layer.animating) {
      const [s, k] = drawn();
      for (const [now, was] of [[s, share], [k, streaks]]) {
        expect(now).toBeGreaterThanOrEqual(was);
        expect(now - was).toBeLessThan(0.1);
      }
      [share, streaks] = [s, k];
      expect(++frames).toBeLessThan(40);
    }
    expect(frames).toBeGreaterThan(20);
    expect([share, streaks]).toEqual([1, 1]);
    // the next rain is the radar's own coming and going
    setSnap({ ...wet, radar: null });
    layer.update();
    setSnap(wet);
    expect(drawn()).toEqual([1, 1]);
    expect(layer.animating).toBe(false);
    // still mode: whole at once
    const still = setup(wet, T0);
    still.layer.update();
    await still.layer.loaded();
    still.layer.update();
    expect(still.layer.stats().share).toBe(1);
  });

  test('switched off, veil and particles fade by a uniform: the field is not made again', async () => {
    const s = { ...snapshot(series(2, T0 - 60 * MIN, 180, T0), T0), skyInputs: SKY_INPUTS };
    const { layer, setFaded } = setup(s, T0);
    layer.update();
    await layer.loaded();
    layer.update();
    const field = SKY_UNIFORMS.uPrecipField.value, made = field.version;
    const drawn = () => [SKY_UNIFORMS.uPrecipOn.value.w, layer.object.material.uniforms.uCentre.value[2] as number];
    const [w0, full] = drawn();
    expect(w0).toBe(0);
    expect(full).toBeGreaterThan(0);
    for (const v of [0.1, 0.5, 0.9]) {
      setFaded(v);
      layer.update();
      expect(drawn()[0]).toBeCloseTo(v, 6);
      expect(drawn()[1]).toBeCloseTo((1 - v) * full, 6);
    }
    setFaded(1);
    layer.update();
    expect(layer.object.visible).toBe(false);
    expect(field.version).toBe(made);
    setFaded(0);
  });

  test('a test rain draws without live data; its card says the rate and kind at a place', async () => {
    const { layer, host } = setup(null, T0);
    layer.setTestRain('rain-east');
    await layer.loaded();
    layer.update();
    expect(SKY_UNIFORMS.uPrecipOn.value.x).toBe(1);
    expect(layer.at(4000, 0)).toMatchObject({ available: true, kind: 'rain', forecast: false });
    expect(layer.at(-4000, 0)).toMatchObject({ available: true, kind: 'none', rateMmH: 0 });
    expect(layer.note()).toBe('');
    // the field's coordinates: a world point lands on its own cell
    const c = worldToCell(4000, 0);
    const u = SKY_UNIFORMS.uPrecipU.value, v = SKY_UNIFORMS.uPrecipV.value;
    // (in points of the smooth field)
    const w = (COLS + 2 * FIELD_MARGIN) * FIELD_SCALE, h = (ROWS + 2 * FIELD_MARGIN) * FIELD_SCALE;
    expect((u.x * 4000 + u.z) * w).toBeCloseTo((c.col + 0.5 + FIELD_MARGIN) * FIELD_SCALE, 3);
    expect((v.x * 4000 + v.z) * h).toBeCloseTo((c.row + 0.5 + FIELD_MARGIN) * FIELD_SCALE, 3);
    // the particles: one instanced draw that casts no shadow, rain at the target (east of the front)
    host.skyFrame.target.x = 4000;
    layer.update();
    expect(layer.object.visible).toBe(true);
    expect(layer.object.castShadow).toBe(false);
    expect(layer.object.geometry.instanceCount).toBe(QUALITY.medium.precipParticles);
    expect(layer.triangles).toBe(4 * QUALITY.medium.precipParticles);
    // none west of it
    host.skyFrame.target.x = -6000;
    layer.update();
    expect(layer.object.visible).toBe(false);
    layer.setTestRain(null);
    layer.update();
    expect(SKY_UNIFORMS.uPrecipOn.value.x).toBe(0);
  });

  test('frames: asked for when the field changes, the particles move only while the map is in use', async () => {
    const withAir = (r: RadarSeries): LiveSnapshot => ({ ...snapshot(r, T0), skyInputs: SKY_INPUTS });
    const { layer, host, ticks, setSnap } = setup(withAir(series(2, T0 - 60 * MIN, 180, T0)), T0);
    layer.update();
    await layer.loaded();
    layer.update();
    host.requestFrame.mockClear();
    // ticks with the same field ask for nothing
    for (const t of ticks) t();
    expect(host.requestFrame).not.toHaveBeenCalled();
    // a new radar with more rain asks for one
    setSnap(withAir(series(4, T0 - 60 * MIN, 180, T0)));
    for (const t of ticks) t();
    expect(host.requestFrame).toHaveBeenCalled();
    // fixed time (a picked time, still mode): the particles hold still
    layer.update();
    expect(layer.object.visible).toBe(true);
    // at 800 m with +4 °C in the valley and −2 °C at the summit: rain, and the card says so
    expect(layer.stats().snowAtTarget).toBeLessThan(0.05);
    expect(layer.at(0, 0)).toMatchObject({ available: true, kind: 'rain', forecast: false });
    expect(layer.animating).toBe(false);
    // the map in use, the clock running: they fall
    host.skyFrame.moving = true;
    host.skyFrame.fixedTime = false;
    layer.update();
    expect(layer.animating).toBe(true);
    // idle again: they hold where they are
    host.skyFrame.moving = false;
    layer.update();
    expect(layer.animating).toBe(false);
  });
});
