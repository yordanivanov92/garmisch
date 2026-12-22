import type { DataTexture } from 'three';
import { expect, test, vi } from 'vitest';
import type { SnowClient } from '../../../src/snow/client';
import { decodeValue, encodeValue, FRAME_MAX, type SnowFrame } from '../../../src/snow/frames';
import { holdableSnow } from '../../../src/snow/heldSnow';
import { FADE_S, SnowLayer } from '../../../src/snow/snowLayer';

// A round of the snow model arriving while the time plays (App.playTo): the play's set is held, the newest set fades in
// once the play has ended.

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 5, 9);
const W = 4, H = 5;

/** A set of frames every six hours, `swe` mm of water at T0 and 2 mm more in each. */
const set = (swe: number): SnowFrame[] => Array.from({ length: 12 }, (_, k) =>
  ({ at: T0 + 6 * k * HOUR, w: W, h: H, rgba: new Uint8Array(W * H * 4).fill(encodeValue(swe + 2 * k, FRAME_MAX.sweMm)) }));

function setup() {
  let frames = set(4);
  const listeners = new Set<() => void>();
  const raw: SnowClient = {
    view: () => null, frames: () => frames, refresh: () => {}, depthAt: () => Promise.resolve(null), dispose: () => {},
    onChange: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  const snow = holdableSnow(raw);
  const layer = new SnowLayer(snow, { x0: -80, z0: -100, width: 160, depth: 200 }, () => {});
  layer.update(Infinity, T0);
  const u = layer.uniforms;
  const data = (t: unknown) => (t as DataTexture).image.data as Uint8Array;
  const versions = new Map<unknown, number>();
  return {
    snow, layer, arrives: (f: SnowFrame[]) => { frames = f; for (const cb of [...listeners]) cb(); },
    /** The water content drawn (mm). */
    drawn: () => {
      const [a, b] = [u.uSnowA.value, u.uSnowB.value].map((t) => decodeValue(data(t)[0], FRAME_MAX.sweMm));
      return a + (b - a) * u.uSnowMix.value;
    },
    /** Pictures sent to the graphics chip so far. */
    uploads: () => {
      for (const t of [u.uSnowA.value, u.uSnowB.value]) versions.set(t, (t as DataTexture).source.version);
      return [...versions.values()].reduce((a, b) => a + b, 0);
    },
  };
}

test('a round arriving in mid-play waits: nothing jumps, and the newest set fades in once after the play', () => {
  const { snow, layer, arrives, drawn, uploads } = setup();
  const told = vi.fn();
  snow.onChange(told);
  const DT = 1 / 60, HOURS = 6 * DT;
  snow.hold(true);
  const playing = snow.frames();
  let t = T0, last = drawn(), up = uploads();
  const play = (until: number) => {
    let sent = 0;
    while (t < until) {
      t += HOURS * HOUR;
      layer.update(DT, t);
      // 2 mm in six hours; the codes' steps are coarser than a frame's part of it
      expect(Math.abs(drawn() - last), new Date(t).toISOString()).toBeLessThan(0.2);
      last = drawn();
      const now = uploads();
      expect(now - up).toBeLessThanOrEqual(1);
      sent += now - up;
      up = now;
    }
    return sent;
  };
  play(T0 + 9 * HOUR);
  arrives(set(20));
  play(T0 + 12 * HOUR);
  arrives(set(30));
  // a frame each six hours (the one of 24 h, at 18 h), as without the rounds
  expect(play(T0 + 23 * HOUR)).toBe(1);
  // the play and the map read the same set
  expect(snow.frames()).toBe(playing);
  expect(layer.sampleAt(0, 0)!.sweMm).toBeCloseTo(last, 1);

  // the play ends: the time is final, then the set is let go
  told.mockClear();
  layer.setTime(t);
  snow.hold(false);
  expect(told).toHaveBeenCalledTimes(1);
  // (the fade's first picture is what was shown, to the nearest code: a third of a millimetre here)
  expect(Math.abs(drawn() - last)).toBeLessThan(0.3);
  // the newest of the two rounds, eased in over the fade
  let frames = 0;
  while (layer.update(DT, t)) {
    frames++;
    expect(Math.abs(drawn() - last)).toBeLessThan(1.5);
    last = drawn();
    if (frames > 1000) throw new Error('never');
  }
  expect(frames * DT).toBeGreaterThan(FADE_S - 0.1);
  expect(drawn()).toBeCloseTo(layer.sampleAt(0, 0)!.sweMm, 6);
  expect(drawn()).toBeGreaterThan(35);
  // one fade's pictures (from and to), then the two frames of the time shown
  expect(uploads() - up).toBeLessThanOrEqual(4);
  layer.update(DT, t);
  expect(uploads() - up).toBeLessThanOrEqual(4);
});

test('let go without a new round, or with the snow off, nobody is told; the last hold counts', () => {
  const { snow, arrives } = setup();
  const told = vi.fn();
  const stop = snow.onChange(told);
  snow.hold(true);
  snow.hold(false);
  snow.hold(false);
  expect(told).not.toHaveBeenCalled();
  // held twice: still the first set
  snow.hold(true);
  const first = snow.frames();
  const next = set(9);
  arrives(next);
  snow.hold(true);
  expect(snow.frames()).toBe(first);
  snow.hold(false);
  expect(snow.frames()).toBe(next);
  stop();
  told.mockClear();
  arrives(set(3));
  expect(told).not.toHaveBeenCalled();
  const off = holdableSnow({ view: () => null, frames: () => [], refresh: () => {}, depthAt: () => Promise.resolve(null), dispose: () => {}, onChange: () => () => {} });
  off.onChange(told);
  off.hold(true);
  off.hold(false);
  expect(told).not.toHaveBeenCalled();
});
