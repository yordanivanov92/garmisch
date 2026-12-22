import { describe, expect, test } from 'vitest';
import type { LiveClient } from '../../../src/live/client';
import type { LiveSnapshot } from '../../../src/live/engine';
import { FADE_MS, LayerFades } from '../../../src/live/layerFade';
import type { CloudsNow } from '../../../src/live/sampler';

const SNAP = { nowMs: 0 } as LiveSnapshot;
function client(): { client: LiveClient; clouds: CloudsNow } {
  const still = { x: 0, z: 0 };
  const clouds: CloudsNow = {
    available: true, timeMs: 0, count: 1, layers: [{ baseM: 1500, topM: 2000, cover: 0.8, fog: 0, low: 1, mid: 0, high: 0 }], valleyCover: 0.8,
    summitCover: 0, summitInCloud: 0.5, seaOfFog: 0, visibilityValleyM: 800, visibilitySummitM: 40_000, windValley: still, windSummit: still,
    driftValley: { x: 5, z: 6 }, driftSummit: { x: 7, z: 8 }, amountSource: 'observed',
  };
  const sampler = {
    precipAt: () => ({ available: true, rateMmH: 2, forecast: false }),
    precipFrame: (_s: LiveSnapshot, _t: number, out: Float32Array) => { out.fill(2); return true; },
    cloudsAt: () => clouds,
  };
  return { clouds, client: { snapshot: () => SNAP, sampler: () => sampler, time: () => 42, onTick: () => () => {} } as unknown as LiveClient };
}
/** The cover and rate the two layers would draw now (null: nothing to draw). */
function drawn(f: LayerFades): { cover: number | null; rate: number | null } {
  const out = new Float32Array(2);
  const c = f.clouds.snapshot(), p = f.precipitation.snapshot();
  if (p) f.precipitation.sampler().precipFrame(p, 0, out);
  return { cover: c ? f.clouds.sampler().cloudsAt(c, 0).layers[0].cover : null, rate: p ? out[0] * (1 - f.precipFaded()) : null };
}

describe('the clouds\' and the rain\'s switches', () => {
  test('on, the layers see the client\'s own data, untouched', () => {
    const { client: c, clouds } = client();
    const f = new LayerFades(c, { clouds: true, precipitation: true });
    expect(f.clouds.sampler().cloudsAt(SNAP, 0)).toBe(clouds);
    expect(drawn(f)).toEqual({ cover: 0.8, rate: 2 });
    expect(f.clouds.time()).toBe(42);
    expect(f.step(0, false)).toBe(false);
  });

  test('started off: nothing to draw, no fade', () => {
    const f = new LayerFades(client().client, { clouds: false, precipitation: false });
    expect(drawn(f)).toEqual({ cover: null, rate: null });
    expect(f.step(0, false)).toBe(false);
  });

  test('switched off, a layer thins out over FADE_MS, each frame less than the one before, and then has nothing; the other stays', () => {
    const { client: c, clouds } = client();
    const f = new LayerFades(c, { clouds: true, precipitation: true });
    f.set({ clouds: false, precipitation: true });
    // the first frame after a rest starts the fade where it stands (no jump by the time the map stood still)
    expect(f.step(5000, false)).toBe(true);
    let last = drawn(f).cover!;
    expect(last).toBe(0.8);
    for (let t = 50; t < FADE_MS; t += 50) {
      expect(f.step(5000 + t, false)).toBe(true);
      const now = drawn(f);
      expect(now.cover!).toBeLessThan(last);
      expect(now.rate).toBe(2);
      last = now.cover!;
    }
    expect(f.step(5000 + FADE_MS, false)).toBe(false);
    expect(drawn(f)).toEqual({ cover: null, rate: 2 });
    // the client's own object was not written to
    expect(clouds.layers[0].cover).toBe(0.8);
  });

  test('switched on again half way, it goes back from where it stands; fog thins with the clouds, their drift does not move', () => {
    const f = new LayerFades(client().client, { clouds: true, precipitation: true });
    f.set({ clouds: false, precipitation: false });
    f.step(0, false);
    f.step(FADE_MS / 2, false);
    const half = drawn(f);
    const c = f.clouds.sampler().cloudsAt(SNAP, 0);
    expect(c.visibilityValleyM).toBeGreaterThan(800);
    expect(c.driftValley).toEqual({ x: 5, z: 6 });
    f.set({ clouds: true, precipitation: true });
    expect(f.step(FADE_MS / 2, false)).toBe(true);
    expect(drawn(f)).toEqual(half);
    expect(f.step(1.1 * FADE_MS, false)).toBe(false);
    expect(drawn(f)).toEqual({ cover: 0.8, rate: 2 });
  });

  test('the rain is faded as a whole: the rates the layer reads do not change (its field is not made again)', () => {
    const { client: c } = client();
    const f = new LayerFades(c, { clouds: true, precipitation: true });
    expect(f.precipFaded()).toBe(0);
    f.set({ clouds: true, precipitation: false });
    f.step(0, false);
    f.step(FADE_MS / 2, false);
    expect(f.precipFaded()).toBeCloseTo(0.5, 6);
    expect(f.precipitation.sampler()).toBe(c.sampler());
    expect(f.step(FADE_MS, false)).toBe(false);
    expect([f.precipFaded(), f.precipitation.snapshot()]).toEqual([1, null]);
  });

  test('at once where frames do not run (still mode)', () => {
    const f = new LayerFades(client().client, { clouds: true, precipitation: true });
    f.set({ clouds: false, precipitation: false });
    expect(f.step(0, true)).toBe(false);
    expect(drawn(f)).toEqual({ cover: null, rate: null });
  });
});
