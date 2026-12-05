import { expect, test } from 'vitest';
import { DataError } from '../../../src/data/load';
import type { SnowFields } from '../../../src/snow/engine';
import {
  FRAME_DAYS, FRAME_MAX, FRAME_STEP_H, bracket, decodeValue, encodeFrame, encodeValue, frameTimes, sampleFrame,
  type SnowFrame,
} from '../../../src/snow/frames';
import { cellAt, type SnowGrid } from '../../../src/snow/grid';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function fields(w: number, h: number, at = Date.UTC(2026, 11, 5, 10)): SnowFields {
  const n = w * h;
  const u = () => new Uint16Array(n);
  return { at, w, h, depthMm: u(), pisteDepthMm: u(), sweMm: u(), pisteSweMm: u(), freshMm: u() };
}

function frame(at: number): SnowFrame {
  return { at, w: 1, h: 1, rgba: new Uint8Array(4) };
}

/** The gap between the decoded values of the two codes around q. */
function stepAt(q: number, max: number): number {
  const c = Math.min(254, Math.floor(Math.sqrt(q / max) * 255));
  return decodeValue(c + 1, max) - decodeValue(c, max);
}

test('encode and decode agree within the step', () => {
  for (const max of Object.values(FRAME_MAX)) {
    for (const q of [0, 0.01, 1, 8, 40, 500, 1999, max - 1].filter((x) => x < max)) {
      const v = encodeValue(q, max);
      expect(Number.isInteger(v) && v >= 0 && v <= 255).toBe(true);
      const decoded = decodeValue(v, max);
      expect(Math.abs(decoded - q)).toBeLessThanOrEqual(stepAt(q, max));
      if (q > 0) {
        expect(decoded).toBeGreaterThan(0);
        expect(decoded).toBeGreaterThanOrEqual(q);   // rounds up: any snow never draws as bare
      } else {
        expect(v).toBe(0);
        expect(decoded).toBe(0);
      }
    }
  }
  expect(decodeValue(255, FRAME_MAX.sweMm)).toBe(FRAME_MAX.sweMm);
});

test('values above MAX clamp, never wrap', () => {
  for (const max of Object.values(FRAME_MAX)) {
    expect(encodeValue(max, max)).toBe(255);
    expect(encodeValue(max + 1, max)).toBe(255);
    expect(encodeValue(65535, max)).toBe(255);
  }
  const f = fields(2, 1);
  f.sweMm.set([65535, 2001]); f.pisteSweMm.set([65535, 2001]); f.freshMm.set([65535, 1001]); f.depthMm.set([65535, 8001]);
  expect([...encodeFrame(f).rgba]).toEqual(new Array(8).fill(255));
  const s = sampleFrame(encodeFrame(f), 0, 0);
  expect(s).toEqual({ sweMm: FRAME_MAX.sweMm, pisteSweMm: FRAME_MAX.sweMm, freshMm: FRAME_MAX.freshMm, depthMm: FRAME_MAX.depthMm });
});

test('row 0 is north, column 0 west', () => {
  const w = 5, h = 4;
  // The snow grid's own orientation: world x east, z south; the north-west corner is cell 0, the north-east cell w − 1.
  const g = { w, h, cell: 40 } as SnowGrid;
  expect(cellAt(g, -w * 20 + 1, -h * 20 + 1)).toBe(0);
  expect(cellAt(g, w * 20 - 1, -h * 20 + 1)).toBe(w - 1);
  expect(cellAt(g, -w * 20 + 1, h * 20 - 1)).toBe((h - 1) * w);

  for (const [ix, iz] of [[0, 0], [w - 1, 0], [0, h - 1], [3, 2]]) {
    const f = fields(w, h);
    const i = iz * w + ix;
    f.sweMm[i] = 300; f.pisteSweMm[i] = 450; f.freshMm[i] = 120; f.depthMm[i] = 1500;
    const fr = encodeFrame(f);
    expect(fr.at).toBe(f.at);
    expect([fr.w, fr.h, fr.rgba.length]).toEqual([w, h, w * h * 4]);
    for (let k = 0; k < w * h; k++) {
      const px = [...fr.rgba.subarray(k * 4, k * 4 + 4)];
      if (k === i) {
        expect(px).toEqual([encodeValue(300, FRAME_MAX.sweMm), encodeValue(450, FRAME_MAX.sweMm),
          encodeValue(120, FRAME_MAX.freshMm), encodeValue(1500, FRAME_MAX.depthMm)]);
      } else {
        expect(px).toEqual([0, 0, 0, 0]);
      }
    }
    const s = sampleFrame(fr, ix, iz);
    expect(s.sweMm).toBeGreaterThanOrEqual(300);
    expect(s.pisteSweMm).toBeGreaterThanOrEqual(450);
    expect(s.freshMm).toBeGreaterThanOrEqual(120);
    expect(s.depthMm).toBeGreaterThanOrEqual(1500);
    expect(s.sweMm - 300).toBeLessThanOrEqual(stepAt(300, FRAME_MAX.sweMm));
  }
});

test('encodeFrame reuses out and checks its size', () => {
  const f = fields(3, 2);
  f.sweMm[4] = 10;
  const out = new Uint8Array(3 * 2 * 4).fill(7);
  const fr = encodeFrame(f, out);
  expect(fr.rgba).toBe(out);
  expect(out[16]).toBe(encodeValue(10, FRAME_MAX.sweMm));
  expect(out[0]).toBe(0);
  expect(() => encodeFrame(f, new Uint8Array(23))).toThrow(DataError);
  expect(() => encodeFrame(f, new Uint8Array(25))).toThrow(DataError);
});

test('sampleFrame clamps to the grid', () => {
  const f = fields(3, 2);
  f.sweMm[0] = 100;             // north-west
  f.sweMm[5] = 200;             // south-east
  const fr = encodeFrame(f);
  expect(sampleFrame(fr, -4, -9).sweMm).toBe(sampleFrame(fr, 0, 0).sweMm);
  expect(sampleFrame(fr, 99, 99).sweMm).toBe(sampleFrame(fr, 2, 1).sweMm);
  expect(sampleFrame(fr, 2.7, 1.2).sweMm).toBe(sampleFrame(fr, 2, 1).sweMm);
  expect(sampleFrame(fr, 0, 0).sweMm).toBeGreaterThanOrEqual(100);
  expect(sampleFrame(fr, 2, 1).sweMm).toBeGreaterThanOrEqual(200);
  expect(sampleFrame(fr, 1, 0)).toEqual({ sweMm: 0, pisteSweMm: 0, freshMm: 0, depthMm: 0 });
});

test('frame times', () => {
  expect(FRAME_STEP_H).toBe(6);
  expect(FRAME_DAYS).toBe(7);
  const now = Date.parse('2026-12-05T10:17:42.500Z');
  const iso = (ts: number[]) => ts.map((t) => new Date(t).toISOString().slice(0, 16));
  expect(iso(frameTimes(now, Date.parse('2026-12-07T09:00:00Z')))).toEqual([
    '2026-12-05T10:17', '2026-12-05T12:00', '2026-12-05T18:00', '2026-12-06T00:00', '2026-12-06T06:00',
    '2026-12-06T12:00', '2026-12-06T18:00', '2026-12-07T00:00', '2026-12-07T06:00',
  ]);
  const long = frameTimes(now, now + 30 * DAY);
  expect(long.length).toBe(29);
  expect(long[0]).toBe(Date.parse('2026-12-05T10:17:00Z'));
  expect(long.at(-1)).toBeLessThanOrEqual(now + FRAME_DAYS * DAY);
  for (let k = 2; k < long.length; k++) expect(long[k] - long[k - 1]).toBe(FRAME_STEP_H * HOUR);
  expect(frameTimes(now, now - HOUR)).toEqual([Date.parse('2026-12-05T10:17:00Z')]);

  // "now" on a whole six hours: the next frame is the following one, not "now" again; the end is inclusive.
  const six = Date.parse('2026-12-05T12:00:00Z');
  expect(frameTimes(six, six + 6 * HOUR)).toEqual([six, six + 6 * HOUR]);
  expect(frameTimes(six + 30 * 1000, six + 6 * HOUR - MINUTE)).toEqual([six]);
  expect(frameTimes(six, six + 30 * DAY).length).toBe(29);
});

test('bracket clamps and mixes linearly', () => {
  const t0 = Date.parse('2026-12-05T10:17:00Z');
  const frames = [frame(t0), frame(t0 + 103 * MINUTE), frame(t0 + 463 * MINUTE)];
  expect(bracket(frames, t0 - DAY)).toEqual({ a: 0, b: 0, mix: 0 });
  expect(bracket(frames, t0)).toEqual({ a: 0, b: 1, mix: 0 });
  expect(bracket(frames, t0 + 103 * MINUTE / 4)).toEqual({ a: 0, b: 1, mix: 0.25 });
  expect(bracket(frames, t0 + 103 * MINUTE)).toEqual({ a: 1, b: 2, mix: 0 });
  expect(bracket(frames, t0 + 283 * MINUTE)).toEqual({ a: 1, b: 2, mix: 0.5 });
  expect(bracket(frames, t0 + 463 * MINUTE)).toEqual({ a: 2, b: 2, mix: 0 });
  expect(bracket(frames, t0 + 30 * DAY)).toEqual({ a: 2, b: 2, mix: 0 });
  // mix rises linearly and continuously across a frame boundary
  let last = -1;
  for (let m = 0; m <= 463; m++) {
    const { a, b, mix } = bracket(frames, t0 + m * MINUTE);
    const pos = a + (b - a) * mix;
    expect(pos).toBeGreaterThanOrEqual(last);
    last = pos;
  }
  expect(bracket([frame(t0)], t0 + HOUR)).toEqual({ a: 0, b: 0, mix: 0 });
  expect(() => bracket([], t0)).toThrow();
});
