import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { lonLatToRadar, lonLatToWorld, radarToLonLat } from '../../../src/live/geo';
import {
  MM_PER_H, RADAR_BOX, WORLD_TO_CELL_MAX_ERROR_M, decodeRadar, frameAt, isForecast, precipKind, rateAt, worldToCell,
  type RadarSeries,
} from '../../../src/live/radar';

const { rows: ROWS, cols: COLS } = RADAR_BOX;
const N = ROWS * COLS;
const STEP = 5 * 60_000;
const T0 = Date.UTC(2026, 11, 5, 10, 0);
const EMPTY = 'eF7twTEBAAAAwiD7p7bGDmAAABByCqAAAQ==';
const FIXTURES = join(__dirname, '../../fixtures/live');

/** Small seeded generator (mulberry32) so the random checks are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', '+00:00');

/** A frame as Bright Sky sends it: base64 of zlib of uint16 little-endian. */
function encode(values: ArrayLike<number>): string {
  const bytes = new Uint8Array(values.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < values.length; i++) view.setUint16(i * 2, values[i], true);
  return deflateSync(bytes).toString('base64');
}

/** A response like the real one: frames 5 minutes apart from T0, measured up to frame `analysisIndex`. */
function response(frames: (string | ArrayLike<number>)[], opts: { times?: number[]; analysisIndex?: number } = {}): unknown {
  const times = opts.times ?? frames.map((_, i) => T0 + i * STEP);
  const ai = Math.min(opts.analysisIndex ?? Math.floor(frames.length / 2), frames.length - 1);
  return {
    radar: frames.map((f, i) => ({
      timestamp: iso(times[i]),
      source: `RADARCOMP::RV::${iso(times[Math.min(i, ai)])}`,
      precipitation_5: typeof f === 'string' ? f : encode(f),
    })),
    geometry: { type: 'Polygon', coordinates: [] },
  };
}

async function decodeOk(json: unknown): Promise<RadarSeries> {
  const r = await decodeRadar(json);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.series;
}

/** A gaussian shower centred on box-local (col, row), peak value `peak` (0.01 mm per 5 min). */
function blob(col: number, row: number, peak: number, sigma = 3): Uint16Array {
  const f = new Uint16Array(N);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      f[r * COLS + c] = Math.round(peak * Math.exp(-((c - col) ** 2 + (r - row) ** 2) / (2 * sigma * sigma)));
    }
  }
  return f;
}

/** World position of the centre of box-local cell (col, row). */
function cellWorld(col: number, row: number): { x: number; z: number } {
  const ll = radarToLonLat(RADAR_BOX.left + col, RADAR_BOX.top + row);
  return lonLatToWorld(ll.lonDeg, ll.latDeg);
}

function centroid(field: ArrayLike<number>): { col: number; row: number; sum: number } {
  let sum = 0, sc = 0, sr = 0;
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const v = field[r * COLS + c];
      sum += v; sc += v * c; sr += v * r;
    }
  }
  return { col: sc / sum, row: sr / sum, sum };
}

/**
 * The response's `geometry` polygon is the outer edge of the requested cells: its corners (NW, SW, SE, NE as Bright
 * Sky lists them) must land on the cell-edge corners of the bbox through our projection, within 0.02 cell.
 */
function expectGeometryMatches(json: unknown, box: { top: number; left: number; bottom: number; right: number }): void {
  const corners = (json as { geometry: { coordinates: [number, number][] } }).geometry.coordinates;
  const want = [
    [box.left - 0.5, box.top - 0.5], [box.left - 0.5, box.bottom + 0.5],
    [box.right + 0.5, box.bottom + 0.5], [box.right + 0.5, box.top - 0.5],
  ];
  expect(corners).toHaveLength(4);
  corners.forEach(([lon, lat], i) => {
    const g = lonLatToRadar(lon, lat);
    expect(Math.abs(g.col - want[i][0]), `corner ${i} col`).toBeLessThan(0.02);
    expect(Math.abs(g.row - want[i][1]), `corner ${i} row`).toBeLessThan(0.02);
  });
}

const motionOf = (s: RadarSeries, i: number): [number, number] => [s.motion[2 * i], s.motion[2 * i + 1]];

describe('radar', () => {
  test('decodes the documented empty frame', async () => {
    const s = await decodeOk(response(Array(25).fill(EMPTY)));
    expect(s.frames).toHaveLength(25);
    expect(s.timesMs).toHaveLength(25);
    for (const f of s.frames) {
      expect(f).toHaveLength(1360);
      expect(f.every((v) => v === 0)).toBe(true);
    }
    expect(s.maxRate).toBe(0);
    expect(s.motion).toHaveLength(48);
    expect(s.motion.every((v) => v === 0)).toBe(true);
  });

  test('scale and orientation', async () => {
    const f = new Uint16Array(N);
    f[3 * COLS + 30] = 100;
    const s = await decodeOk(response([f, f]));
    expect(MM_PER_H).toBe(0.12);
    expect(s.maxRate).toBeCloseTo(12, 9);
    const w = cellWorld(30, 3);
    expect(Math.abs(rateAt(s, w.x, w.z, T0) - 12)).toBeLessThan(0.5);
    expect(Math.abs(rateAt(s, w.x, w.z, T0 + STEP / 2) - 12)).toBeLessThan(0.5);
    const centre = cellWorld((COLS - 1) / 2, (ROWS - 1) / 2);
    expect(w.x).toBeGreaterThan(centre.x + 10_000);   // east
    expect(w.z).toBeLessThan(centre.z - 10_000);      // north is -z
    const cell = worldToCell(w.x, w.z);
    expect(Math.abs(cell.col - 30)).toBeLessThan(0.03);
    expect(Math.abs(cell.row - 3)).toBeLessThan(0.03);
    // The texture view agrees with the point query.
    const out = new Float32Array(N);
    frameAt(s, T0, out);
    expect(out[3 * COLS + 30]).toBeCloseTo(12, 5);
    expect(out.reduce((a, b) => a + b, 0)).toBeCloseTo(12, 5);
  });

  test('affine fit is tight', () => {
    expect(WORLD_TO_CELL_MAX_ERROR_M).toBeGreaterThan(0);
    expect(WORLD_TO_CELL_MAX_ERROR_M).toBeLessThan(30);
  });

  test('a moving shower moves, not fades', async () => {
    const v = [2.4, 1.2];
    const start = [6, 8];
    const centre = (k: number): [number, number] => [start[0] + k * v[0], start[1] + k * v[1]];
    // σ = 2 cells: narrow enough that a cross-fade of two frames shows clearly as a lower, smeared peak.
    const frames = Array.from({ length: 8 }, (_, k) => blob(...centre(k), 200, 2));
    const s = await decodeOk(response(frames));
    for (let i = 0; i < 7; i++) {
      const [dc, dr] = motionOf(s, i);
      expect(Math.abs(dc - v[0])).toBeLessThan(0.25);
      expect(Math.abs(dr - v[1])).toBeLessThan(0.25);
    }
    const out = new Float32Array(N);
    const still: RadarSeries = { ...s, motion: new Float32Array(s.motion.length) };
    for (let k = 0; k < 7; k++) {
      const t = T0 + k * STEP + STEP / 2;
      const framesPeak = Math.max(...frames[k], ...frames[k + 1]) * MM_PER_H;
      frameAt(s, t, out);
      const c = centroid(out);
      const mid = centre(k + 0.5);
      expect(Math.abs(c.col - mid[0])).toBeLessThan(0.3);
      expect(Math.abs(c.row - mid[1])).toBeLessThan(0.3);
      expect(Math.max(...out)).toBeGreaterThanOrEqual(0.9 * framesPeak);
      // The same frames cross-faded (no motion) fail that bar: the test tells the two apart.
      frameAt(still, t, out);
      expect(Math.max(...out)).toBeLessThan(0.85 * framesPeak);
    }
  });

  test('widespread textured rain moves', async () => {
    // Frontal rain over most of the box: many overlapping cells of random size and strength, thresholded so that
    // about 85 % of the box is wet, translated as a whole. Over such a field the overlap at zero shift is already
    // large, so the gain of the true shift over it is small (best/zero 1.05–1.28 here).
    const rand = rng(21);
    const bumps = Array.from({ length: 400 }, () => ({
      x: -30 + 94 * rand(), y: -30 + 100 * rand(), a: 20 + 60 * rand(), s: 1.5 + 2.5 * rand(),
    }));
    const field = (x: number, y: number): number => {
      let v = 0;
      for (const b of bumps) {
        const d = (x - b.x) ** 2 + (y - b.y) ** 2;
        if (d < 50 * b.s * b.s) v += b.a * Math.exp(-d / (2 * b.s * b.s));
      }
      return Math.max(0, Math.round(v - 55));
    };
    const shifted = (ox: number, oy: number): Uint16Array => {
      const f = new Uint16Array(N);
      for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) f[r * COLS + c] = field(c - ox, r - oy);
      return f;
    };
    const wet = shifted(0, 0).filter((v) => v >= 5).length / N;
    expect(wet).toBeGreaterThan(0.8);
    expect(wet).toBeLessThan(0.9);
    /** Standard deviation over the interior (6 cells from the edges, where no rain enters from outside the box). */
    const contrast = (f: ArrayLike<number>): number => {
      let n = 0, s = 0, s2 = 0;
      for (let r = 6; r < ROWS - 6; r++) {
        for (let c = 6; c < COLS - 6; c++) {
          const v = f[r * COLS + c];
          n++; s += v; s2 += v * v;
        }
      }
      return Math.sqrt(s2 / n - (s / n) ** 2);
    };
    const out = new Float32Array(N);
    for (const v of [[1.5, 0.5], [3, 1], [4, 1], [5, 1], [4, -2]]) {
      const frames = Array.from({ length: 5 }, (_, k) => shifted(k * v[0], k * v[1]));
      const s = await decodeOk(response(frames));
      for (let i = 0; i < 4; i++) {
        const [dc, dr] = motionOf(s, i);
        expect(Math.abs(dc - v[0]), `v=${v} pair ${i}`).toBeLessThan(0.4);
        expect(Math.abs(dr - v[1]), `v=${v} pair ${i}`).toBeLessThan(0.4);
      }
      // Contrast half-way between frames against a radar frame of the same field at that time, over the same window
      // (the frames themselves show other parts of the texture in the window, so they are no fair reference).
      const still: RadarSeries = { ...s, motion: new Float32Array(s.motion.length) };
      let fadeSum = 0;
      for (let k = 0; k < 4; k++) {
        const t = T0 + k * STEP + STEP / 2;
        const midContrast = contrast(shifted((k + 0.5) * v[0], (k + 0.5) * v[1])) * MM_PER_H;
        frameAt(s, t, out);
        expect(contrast(out), `v=${v} frame ${k}`).toBeGreaterThanOrEqual(0.95 * midContrast);
        frameAt(still, t, out);
        fadeSum += contrast(out) / midContrast;
      }
      // From 3 cells per 5 min on, a cross-fade of the same frames visibly loses contrast (0.80–0.93).
      if (Math.hypot(v[0], v[1]) >= 3) expect(fadeSum / 4, `v=${v} cross-fade`).toBeLessThan(0.95);
    }
  });

  test('no flicker: the rate is continuous in time across frame times', async () => {
    const rand = rng(7);
    // A moving shower whose motion changes from pair to pair, plus an independent wet patch.
    const frames = Array.from({ length: 8 }, (_, k) => {
      const a = blob(5 + 2.5 * k, 6 + (k % 3), 300);
      const b = blob(25, 30 - k, 120, 2);
      return a.map((x, i) => x + b[i]);
    });
    const s = await decodeOk(response(frames));
    for (let k = 1; k < 7; k++) {
      const t = T0 + k * STEP;
      for (let q = 0; q < 200; q++) {
        const w = cellWorld(-1 + rand() * (COLS + 1), -1 + rand() * (ROWS + 1));
        const before = rateAt(s, w.x, w.z, t - 1);
        const at = rateAt(s, w.x, w.z, t);
        const after = rateAt(s, w.x, w.z, t + 1);
        expect(Math.abs(before - after)).toBeLessThan(1e-3);
        expect(Math.abs(at - after)).toBeLessThan(1e-3);
      }
    }
  });

  test('stationary rain and noise do not invent motion', async () => {
    const rand = rng(3);
    // Stationary rain whose intensity wobbles by ±20 % from frame to frame.
    const still = Array.from({ length: 8 }, () => blob(17, 20, 150, 5).map((x) => Math.round(x * (0.8 + 0.4 * rand()))));
    const s1 = await decodeOk(response(still));
    for (let i = 0; i < 7; i++) expect(Math.hypot(...motionOf(s1, i))).toBeLessThan(0.25);

    // Nearly dry: 15 isolated wet cells per frame, unrelated from frame to frame.
    const specks = (): Uint16Array => {
      const f = new Uint16Array(N);
      for (let n = 0; n < 15; n++) f[Math.floor(rand() * N)] = 5 + Math.floor(rand() * 60);
      return f;
    };
    const s2 = await decodeOk(response(Array.from({ length: 8 }, specks)));
    expect(s2.motion.every((x) => x === 0)).toBe(true);

    // A few wet cells only (below the 12 needed): no motion either.
    const few = Array.from({ length: 6 }, (_, k) => {
      const f = new Uint16Array(N);
      for (let n = 0; n < 8; n++) f[(5 + n) * COLS + 3 + 2 * k] = 50;
      return f;
    });
    const s3 = await decodeOk(response(few));
    expect(s3.motion.every((x) => x === 0)).toBe(true);

    // A shower moves, then dries out to specks: the specks keep the last good motion, never a wild vector.
    const moving = Array.from({ length: 4 }, (_, k) => blob(6 + 2.4 * k, 8 + 1.2 * k, 200));
    const s4 = await decodeOk(response([...moving, ...Array.from({ length: 5 }, specks)]));
    for (let i = 0; i < 8; i++) {
      const [dc, dr] = motionOf(s4, i);
      expect(Math.abs(dc - 2.4)).toBeLessThan(0.3);
      expect(Math.abs(dr - 1.2)).toBeLessThan(0.3);
    }
  });

  test('a noisy stationary shower on a corner of the box does not move', async () => {
    // A shower centred on a corner, its intensity wobbling by ±40 % per cell and frame. Cut by two edges, its best
    // shift away from zero gains a little by chance (up to 0.03, more than MIN_GAIN), but never the same way in two
    // pairs running, so no motion is confirmed.
    const corners = [[0, 0], [COLS - 1, 0], [0, ROWS - 1], [COLS - 1, ROWS - 1]];
    for (const [k, [c, r]] of corners.entries()) {
      for (let seed = 1; seed <= 20; seed++) {
        const rand = rng(100 * k + seed);
        const frames = Array.from({ length: 8 }, () => blob(c, r, 250, 5).map((x) => Math.round(x * (0.6 + 0.8 * rand()))));
        const s = await decodeOk(response(frames));
        expect(Array.from(s.motion), `corner (${c}, ${r}) seed ${seed}`).toEqual(Array(14).fill(0));
      }
    }
  });

  /**
   * Widespread rain of modest contrast: a wet base of 1.8 mm/h everywhere with smooth cells (sigma about 4 cells) on
   * top, every cell wobbling by up to ±`noise` per frame. Unmoved, such a field overlaps itself almost as well as
   * moved, so the true shift gains only a little over the zero shift.
   */
  function modestFrames(seed: number, vc: number, vr: number, noise: number): Uint16Array[] {
    const r = rng(seed);
    const bumps = Array.from({ length: 100 }, () => ({
      x: -40 + 114 * r(), y: -40 + 120 * r(), a: 25 * (0.5 + r()), s: 4 * (0.7 + 0.6 * r()),
    }));
    const field = (x: number, y: number): number => {
      let v = 15;
      for (const b of bumps) v += b.a * Math.exp(-((x - b.x) ** 2 + (y - b.y) ** 2) / (2 * b.s * b.s));
      return v;
    };
    const wobble = rng(seed + 99);
    return Array.from({ length: 6 }, (_, k) => {
      const f = new Uint16Array(N);
      for (let row = 0; row < ROWS; row++) {
        for (let c = 0; c < COLS; c++) {
          f[row * COLS + c] = Math.max(0, Math.round(field(c - vc * k, row - vr * k) * (1 + noise * (2 * wobble() - 1))));
        }
      }
      return f;
    });
  }

  test('widespread rain of modest contrast moving 2 cells per 5 minutes is found moving', async () => {
    for (const seed of [3, 7, 11, 19]) {
      const s = await decodeOk(response(modestFrames(seed, 2, 0.8, 0.05)));
      for (let i = 0; i < 5; i++) {
        const [dc, dr] = motionOf(s, i);
        expect(Math.abs(dc - 2), `seed ${seed} pair ${i}: ${dc}`).toBeLessThan(0.5);
        expect(Math.abs(dr - 0.8), `seed ${seed} pair ${i}: ${dr}`).toBeLessThan(0.5);
      }
    }
  });

  test('the same field standing still does not move at all', async () => {
    for (const seed of [3, 7, 11, 19]) {
      for (const noise of [0, 0.05, 0.1]) {
        const s = await decodeOk(response(modestFrames(seed, 0, 0, noise)));
        expect(Array.from(s.motion), `seed ${seed} noise ${noise}`).toEqual(Array(10).fill(0));
      }
    }
  });

  test('a shower that stops is reported still, not carried on', async () => {
    const rand = rng(5);
    const frames = Array.from({ length: 10 }, (_, k) => {
      const at = Math.min(k, 4);
      return blob(6 + 2.4 * at, 8 + 1.2 * at, 200).map((x) => Math.round(x * (0.8 + 0.4 * rand())));
    });
    const s = await decodeOk(response(frames));
    for (let i = 5; i < 9; i++) expect(motionOf(s, i)).toEqual([0, 0]);
  });

  test('a whole-cell shift is found exactly', async () => {
    // A shower and a widespread textured field, both moving (3, −1) cells per 5 minutes.
    const shower = Array.from({ length: 5 }, (_, k) => blob(8 + 3 * k, 25 - k, 200));
    const rand = rng(21);
    const bumps = Array.from({ length: 400 }, () => ({
      x: -30 + 94 * rand(), y: -30 + 100 * rand(), a: 20 + 60 * rand(), s: 1.5 + 2.5 * rand(),
    }));
    const field = (x: number, y: number): number => {
      let v = 0;
      for (const b of bumps) {
        const d = (x - b.x) ** 2 + (y - b.y) ** 2;
        if (d < 50 * b.s * b.s) v += b.a * Math.exp(-d / (2 * b.s * b.s));
      }
      return Math.max(0, Math.round(v - 55));
    };
    const wide = Array.from({ length: 5 }, (_, k) => {
      const f = new Uint16Array(N);
      for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) f[r * COLS + c] = field(c - 3 * k, r + k);
      return f;
    });
    for (const frames of [shower, wide]) {
      const s = await decodeOk(response(frames));
      for (let i = 0; i < 4; i++) {
        const [dc, dr] = motionOf(s, i);
        expect(Math.abs(dc - 3)).toBeLessThan(0.01);
        expect(Math.abs(dr + 1)).toBeLessThan(0.01);
      }
    }
  });

  test('the sub-cell refinement does not fit through a shift left out of the comparison', async () => {
    // Rain entering the box from the west, 6 columns wide, then 9 columns wide: a shift of 3 columns. The shift of 4
    // compares too little of the rain (11 of 15 columns) and is left out; a parabola through its score of 0 would pull
    // the estimate to 2.57.
    const front = (cols: number): Uint16Array => {
      const f = new Uint16Array(N);
      for (let r = 0; r < ROWS; r++) for (let c = 0; c < cols; c++) f[r * COLS + c] = 60;
      return f;
    };
    const s = await decodeOk(response([front(6), front(9)]));
    expect(motionOf(s, 0)).toEqual([3, 0]);
  });

  test('isolated clutter spikes are removed when decoding', async () => {
    const f = new Uint16Array(N);
    const at = (c: number, r: number): number => r * COLS + c;
    f[at(5, 5)] = 420;                                   // 50 mm/h, all 8 neighbours dry: clutter
    f[at(20, 0)] = 400;                                  // on the north edge, its 5 neighbours in the box dry: clutter
    f[at(12, 30)] = 420; f[at(13, 30)] = 30;             // 50 mm/h with a wet neighbour: kept
    f[at(25, 15)] = 300;                                 // 36 mm/h alone: below the clutter rate, kept
    f[at(30, 35)] = 420; f[at(31, 36)] = 3;              // a neighbour with a trace that is not wet: still clutter
    const s = await decodeOk(response([f, f]));
    const out = new Float32Array(N);
    frameAt(s, T0, out);
    expect(out[at(5, 5)]).toBe(0);
    expect(out[at(20, 0)]).toBe(0);
    expect(out[at(30, 35)]).toBe(0);
    expect(out[at(12, 30)]).toBeCloseTo(420 * MM_PER_H, 4);
    expect(out[at(13, 30)]).toBeCloseTo(30 * MM_PER_H, 4);
    expect(out[at(25, 15)]).toBeCloseTo(300 * MM_PER_H, 4);
    expect(s.maxRate).toBeCloseTo(420 * MM_PER_H, 9);
    const only = new Uint16Array(N);
    only[at(5, 5)] = 420;
    expect((await decodeOk(response([only, only]))).maxRate).toBe(0);
  });

  test('dry, short and out-of-range', async () => {
    const dry = await decodeOk(response(Array.from({ length: 5 }, () => new Uint16Array(N))));
    expect(dry.maxRate).toBe(0);
    const out = new Float32Array(N).fill(7);
    frameAt(dry, T0 + STEP, out);
    expect(out.every((v) => v === 0)).toBe(true);
    const w = cellWorld(10, 10);
    expect(rateAt(dry, w.x, w.z, T0 + STEP)).toBe(0);

    const refused = async (json: unknown): Promise<string> => {
      const r = await decodeRadar(json);
      expect(r.ok).toBe(false);
      return r.ok ? '' : r.reason;
    };
    expect(await refused(null)).toMatch(/object/);
    expect(await refused('rubbish')).toMatch(/object/);
    expect(await refused({ weather: [] })).toMatch(/radar/);
    expect(await refused(response([EMPTY]))).toMatch(/2 frames/);
    expect(await refused(response([EMPTY, encode(new Uint16Array(N - 1))]))).toMatch(/bytes/);
    expect(await refused(response([EMPTY, 'not base64 at all!']))).toMatch(/frame 1/);
    expect(await refused(response([EMPTY, deflateSync(new Uint8Array(4)).toString('base64').slice(0, 6)]))).toMatch(/frame 1/);
    expect(await refused(response([EMPTY, EMPTY], { times: [T0 + STEP, T0] }))).toMatch(/ascending/);
    expect(await refused(response([EMPTY, EMPTY], { times: [T0, T0] }))).toMatch(/ascending/);
    const noTime = response([EMPTY, EMPTY]) as { radar: { timestamp: unknown }[] };
    noTime.radar[1].timestamp = 'yesterday';
    expect(await refused(noTime)).toMatch(/timestamp/);

    // A gap in the 5-minute spacing is kept with the real times.
    const gap = await decodeOk(response([EMPTY, EMPTY, EMPTY], { times: [T0, T0 + STEP, T0 + 4 * STEP] }));
    expect(Array.from(gap.timesMs)).toEqual([T0, T0 + STEP, T0 + 4 * STEP]);

    // Wet series: zero outside the box and outside the time span, never NaN or negative.
    const frames = Array.from({ length: 6 }, (_, k) => blob(3 + 5 * k, 37 - 6 * k, 400, 4));
    const s = await decodeOk(response(frames));
    expect(s.maxRate).toBeCloseTo(400 * MM_PER_H, 9);
    const corner = cellWorld(3, 37);
    expect(rateAt(s, corner.x, corner.z, T0)).toBeGreaterThan(40);
    expect(rateAt(s, corner.x, corner.z, T0 - 1)).toBe(0);
    expect(rateAt(s, corner.x, corner.z, T0 + 5 * STEP + 1)).toBe(0);
    expect(rateAt(s, corner.x, corner.z, T0 + 5 * STEP)).toBeGreaterThanOrEqual(0);
    for (const [c, r] of [[-2, 20], [COLS + 1, 20], [17, -2], [17, ROWS + 1], [-50, -50]]) {
      const p = cellWorld(c, r);
      for (let k = 0; k <= 10; k++) expect(rateAt(s, p.x, p.z, T0 + k * STEP / 2)).toBe(0);
    }
    frameAt(s, T0 - 1, out);
    expect(out.every((v) => v === 0)).toBe(true);
    const rand = rng(11);
    const lo = cellWorld(-5, ROWS + 5), hi = cellWorld(COLS + 5, -5);
    for (let q = 0; q < 10_000; q++) {
      const x = lo.x + rand() * (hi.x - lo.x);
      const z = hi.z + rand() * (lo.z - hi.z);
      const t = T0 - STEP + rand() * 7 * STEP;
      const v = rateAt(s, x, z, t);
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
    }
    expect(rateAt(s, NaN, 0, T0)).toBe(0);
    expect(rateAt(s, 0, 0, NaN)).toBe(0);
  });

  test('forecast flag', async () => {
    const s = await decodeOk(response(Array(25).fill(EMPTY), { analysisIndex: 12 }));
    expect(s.analysisMs).toBe(T0 + 12 * STEP);
    expect(isForecast(s, T0)).toBe(false);
    expect(isForecast(s, T0 + 12 * STEP)).toBe(false);
    expect(isForecast(s, T0 + 12 * STEP + 1)).toBe(true);
    expect(isForecast(s, T0 + 24 * STEP)).toBe(true);
  });

  test('rain and snow split follows the snow model', () => {
    expect(precipKind(2, -3)).toEqual({ rain: 0, snow: 2 });
    expect(precipKind(2, 4)).toEqual({ rain: 2, snow: 0 });
    let lastSnow = 2;
    for (let tw = -3; tw <= 4; tw += 0.25) {
      const k = precipKind(2, tw);
      expect(k.rain + k.snow).toBeCloseTo(2, 12);
      expect(k.rain).toBeGreaterThanOrEqual(0);
      expect(k.snow).toBeGreaterThanOrEqual(0);
      expect(k.snow).toBeLessThanOrEqual(lastSnow);
      lastSnow = k.snow;
    }
    expect(precipKind(0, 0)).toEqual({ rain: 0, snow: 0 });
  });

  test('recorded real response decodes', async () => {
    const files = readdirSync(FIXTURES).filter((f) => /^radar-.*\.json$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const json: unknown = JSON.parse(readFileSync(join(FIXTURES, f), 'utf8'));
      expectGeometryMatches(json, RADAR_BOX);
      const s = await decodeOk(json);
      expect(s.frames.length).toBeGreaterThanOrEqual(20);
      expect(s.frames.length).toBeLessThanOrEqual(30);
      for (let i = 1; i < s.timesMs.length; i++) expect(s.timesMs[i] - s.timesMs[i - 1]).toBe(STEP);
      expect(s.analysisMs).toBeGreaterThan(s.timesMs[0]);
      expect(s.analysisMs).toBeLessThan(s.timesMs[s.timesMs.length - 1]);
      expect(Number.isFinite(s.maxRate)).toBe(true);
    }
  });
});
