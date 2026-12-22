import { describe, expect, test, vi } from 'vitest';
import { QUALITY } from '../../../src/quality';
import type { CloudSlot } from '../../../src/live/sampler';
import { aboveCap, capped, SKY_DRAW, skyGlsl, windowFade, windowOpen, windowRadius } from '../../../src/live/skyGlsl';
import { makeNoise, noiseQuantiles, planSky, skyLight, testClouds, thresholdFor, type SkyClouds } from '../../../src/live/skyLayer';

// The live sky's drawing rules (src/live/skyLayer.ts, skyGlsl.ts): which layers get shells, the cap and the clear window
// seen from above, the light under a deck, and the noise field the covers threshold. The pictures are in sky.spec.ts.

const slot = (baseM: number, topM: number, cover: number, kind: Partial<CloudSlot>): CloudSlot =>
  ({ baseM, topM, cover, fog: 0, low: 0, mid: 0, high: 0, ...kind });
const sky = (layers: CloudSlot[], more: Partial<SkyClouds> = {}): SkyClouds => ({
  count: layers.length, layers, seaOfFog: 0, summitInCloud: 0, visibilityValleyM: 30_000, visibilitySummitM: 30_000,
  driftValley: { x: 0, z: 0 }, driftSummit: { x: 0, z: 0 }, ...more,
});

test('layer choice: thickest covers are drawn, the rest only shade; shells per quality', () => {
  // five layers (ordered by base, as the sampler gives them), the thickest covers not first
  const five = sky([slot(900, 1500, 0.2, { low: 1 }), slot(1800, 2400, 0.9, { low: 1 }), slot(3300, 3900, 0.5, { mid: 1 }),
    slot(4200, 4800, 0.7, { mid: 1 }), slot(6000, 6800, 0.1, { high: 1 })]);
  for (const q of ['low', 'medium', 'high'] as const) {
    const plan = planSky(five, QUALITY[q]);
    // at most SKY_LAYERS rows, the thickest covers: 0.9, 0.7, 0.5, 0.2 (the cirrus at 0.1 is left out)
    expect(plan.layers.map((l) => l.cover)).toEqual([0.9, 0.7, 0.5, 0.2]);
    const drawn = plan.layers.filter((l) => l.shells > 0);
    expect(drawn.map((l) => l.cover)).toEqual(q === 'low' ? [0.9, 0.7] : [0.9, 0.7, 0.5]);
    expect(drawn.every((l) => l.shells === QUALITY[q].cloudShells)).toBe(true);
    expect(plan.shells.length).toBe(QUALITY[q].cloudLayers * QUALITY[q].cloudShells);
    // the rest only shade
    for (const l of plan.layers.filter((m) => m.shells === 0)) {
      expect(l.shellW).toBe(0);
      expect(l.shadeW).toBeGreaterThan(0);
    }
  }
  expect([QUALITY.low.cloudShells, QUALITY.medium.cloudShells, QUALITY.high.cloudShells]).toEqual([2, 3, 4]);
  expect([QUALITY.low.cloudLayers, QUALITY.medium.cloudLayers, QUALITY.high.cloudLayers]).toEqual([2, 3, 3]);
  // shells spread through the layer's height
  const one = planSky(sky([slot(1800, 2400, 0.9, { low: 1 })]), QUALITY.high);
  expect(one.shells.map((s) => s.f)).toEqual([0.125, 0.375, 0.625, 0.875]);

  // fog, a sea of fog and the summit's cloud are slabs, not shells
  const fog = planSky(sky([slot(719, 1100, 1, { fog: 1 })]), QUALITY.high).layers[0];
  expect([fog.shells, fog.shellW, fog.slabW]).toEqual([0, 0, 1]);
  const sea = planSky(sky([slot(800, 1300, 1, { low: 1 })], { seaOfFog: 1 }), QUALITY.high).layers[0];
  expect([sea.shells, sea.slabW]).toEqual([0, 1]);
  const summit = planSky(sky([slot(2300, 3600, 1, { low: 1 })], { summitInCloud: 1, visibilitySummitM: 80 }), QUALITY.high).layers[0];
  expect([summit.shells, summit.slabW]).toEqual([0, 1]);
  expect(summit.slabDensity).toBeCloseTo(3.912 / 80, 6);
  // half way into a sea of fog: half shells, half slab
  const half = planSky(sky([slot(800, 1300, 1, { low: 1 })], { seaOfFog: 0.5 }), QUALITY.high).layers[0];
  expect([half.shellW, half.slabW]).toEqual([0.5, 0.5]);

  // two layers whose covers cross hand the last shells over without a step (low quality: two layers get shells)
  let last: number[] | null = null;
  for (let c = 0.3; c <= 0.7001; c += 0.01) {
    const p = planSky(sky([slot(1800, 2400, 0.9, { low: 1 }), slot(3300, 3900, c, { mid: 1 }), slot(4200, 4800, 0.5, { mid: 1 })]), QUALITY.low);
    const w = [0.9, c, 0.5].map((cov) => p.layers.find((l) => l.cover === cov)?.shellW ?? 0);
    if (last) for (let k = 0; k < 3; k++) expect(Math.abs(w[k] - last[k])).toBeLessThan(0.2);
    last = w;
  }
});

test('opacity from above is capped and opens around the target', () => {
  const D = SKY_DRAW;
  // a deck from 1500 to 2100 m: from above at most 0.55, while passing through it more (never all), from below all
  expect(aboveCap(5000, 1500, 2100)).toBe(0.55);
  expect(aboveCap(2100, 1500, 2100)).toBe(0.55);
  expect(aboveCap(1800, 1500, 2100)).toBeGreaterThan(0.55);
  expect(aboveCap(1500, 1500, 2100)).toBe(D.insideCap);
  expect(D.insideCap).toBeLessThan(1);
  expect(aboveCap(1000, 1500, 2100)).toBe(1);
  // inside, looking down at a target under the layer (a camera in the summit cloud): the cap from above, and it comes
  // in smoothly as the target goes down
  expect(aboveCap(1800, 1500, 2100, 1000)).toBeCloseTo(0.55, 12);
  expect(aboveCap(1500, 1500, 2100, 1000)).toBeCloseTo(0.55, 12);
  expect(aboveCap(1800, 1500, 2100, 1900)).toBeGreaterThan(0.55);
  for (let ty = 900; ty < 1500; ty += 5) expect(Math.abs(aboveCap(1500, 1500, 2100, ty + 5) - aboveCap(1500, 1500, 2100, ty))).toBeLessThan(0.02);
  // heights near each other give caps near each other: nothing steps as the camera moves through
  for (let y = 900; y < 2500; y += 5) expect(Math.abs(aboveCap(y + 5, 1500, 2100) - aboveCap(y, 1500, 2100))).toBeLessThan(0.02);
  // capped: a closed deck at the cap, thin cloud as it is
  expect(capped(1, 0.55)).toBeCloseTo(0.55, 12);
  expect(capped(0.05, 0.55)).toBeCloseTo(0.05, 2);
  expect(capped(0.3, 1)).toBeCloseTo(0.3, 12);
  for (let op = 0; op <= 1; op += 0.05) expect(capped(op, 0.55)).toBeLessThanOrEqual(0.55 + 1e-12);

  // the clear window: none below 3 km, 1.5 times the view's ground width at full zoom-out, growing in between
  const fov = 32, max = 32_000;
  expect(windowRadius(2500, 0.45, fov, max)).toBe(0);
  expect(windowRadius(3000, 0.45, fov, max)).toBe(0);
  const groundWidth = 2 * max * Math.tan((fov * Math.PI) / 360);
  expect(2 * windowRadius(max, 0.45, fov, max)).toBeCloseTo(1.5 * groundWidth, 6);
  let r0 = 0;
  for (let d = 3500; d <= max; d += 500) {
    const r = windowRadius(d, 0.45, fov, max);
    expect(r).toBeGreaterThan(r0);
    r0 = r;
  }
  // it opens from not at all at 3 km to fully a little further out, smoothly
  expect(windowOpen(3000, max)).toBe(0);
  expect(windowOpen(9000, max)).toBe(1);
  expect(windowOpen(5000, max)).toBeLessThan(0.5);
  expect(windowOpen(max, max)).toBe(1);
  for (let d = 3000; d < 9000; d += 50) expect(Math.abs(windowOpen(d + 50, max) - windowOpen(d, max))).toBeLessThan(0.03);
  // just past 3 km the window is barely open
  expect(windowFade(0, windowRadius(3200, 0.45, fov, max), 1, windowOpen(3200, max))).toBeGreaterThan(0.9);
  // landscape: its wider side
  expect(windowRadius(max, 2.2, fov, max)).toBeCloseTo(2.2 * windowRadius(max, 0.45, fov, max) / 1, 6);
  // seen from above: clear at the target, the whole opacity at the window's edge (wherever the noise moves it);
  // seen from below no window at all
  const r = windowRadius(26_000, 0.45, fov, max);
  for (const n of [0, 0.5, 1]) {
    expect(windowFade(0, r, 1, 1, n)).toBe(0);
    expect(windowFade(D.windowCore * r / (1 + D.windowRough), r, 1, 1, n)).toBe(0);
    expect(windowFade(r / (1 - D.windowRough), r, 1, 1, n)).toBe(1);
  }
  expect(windowFade(0.6 * r, r, 1)).toBeGreaterThan(0);
  expect(windowFade(0.6 * r, r, 1)).toBeLessThan(1);
  // the noise moves the edge in and out: ragged
  expect(windowFade(0.6 * r, r, 1, 1, 0)).toBeLessThan(windowFade(0.6 * r, r, 1, 1, 1));
  expect(windowFade(0, r, 0)).toBe(1);
  expect(windowFade(0, 0, 1)).toBe(1);
  // so at the target a closed deck seen from far above hides nothing, and anywhere at most the cap
  expect(capped(1, aboveCap(14_000, 3300, 3900)) * windowFade(0, r, 1)).toBe(0);
  // the shader says the same
  expect(skyGlsl).toContain(`return ${D.aboveCap};`);
  expect(skyGlsl).toContain(`${D.windowCore} * r`);
});

test('the light: a closed deck leaves 35 % of the direct sun, the sky greys, low visibility raises the haze; clear changes nothing', () => {
  const D = SKY_DRAW;
  const deck = skyLight(sky([slot(3300, 3900, 1, { mid: 1 })]), 1500);
  expect(deck.cover).toBeCloseTo(1, 12);
  // the sun's scale, times the most the cloud shadow takes, is the brief's 35 %
  expect(deck.sunScale * (1 - D.shadowMax)).toBeCloseTo(0.35, 12);
  expect(deck.grey).toBeCloseTo(D.greyUnderDeck, 12);
  // seen from above the deck, the sky above is clear: not grey, though the target is under it
  expect(skyLight(sky([slot(3300, 3900, 1, { mid: 1 })]), 1500, 9000).grey).toBe(0);
  // a point above the deck: the deck is not over it
  expect(skyLight(sky([slot(800, 1300, 1, { low: 1 })], { seaOfFog: 1 }), 2000)).toEqual({ cover: 0, sunScale: 1, grey: 0, haze: 1 });
  // a cover moving on moves the light on smoothly
  let prev = skyLight(sky([slot(3300, 3900, 0, { mid: 1 })]), 1500).sunScale;
  for (let c = 0.01; c <= 1; c += 0.01) {
    const s = skyLight(sky([slot(3300, 3900, c, { mid: 1 })]), 1500).sunScale;
    expect(Math.abs(s - prev)).toBeLessThan(0.01);
    prev = s;
  }
  // haze: from 5 km of visibility down
  expect(skyLight(sky([], { visibilityValleyM: 6000, visibilitySummitM: 6000 }), 1500).haze).toBe(1);
  expect(skyLight(sky([], { visibilityValleyM: 2000, visibilitySummitM: 2000 }), 1500).haze).toBeGreaterThan(1);
  expect(skyLight(sky([], { visibilityValleyM: 100, visibilitySummitM: 100 }), 1500).haze).toBe(D.hazeMax);
  // the clear test sky is no sky at all
  const clear = testClouds('clear', Date.UTC(2026, 11, 21, 12));
  expect(clear.count).toBe(0);
  expect(skyLight(clear, 1500)).toEqual({ cover: 0, sunScale: 1, grey: 0, haze: 1 });
});

describe('the noise field', () => {
  const size = 64;
  const noise = makeNoise(size);
  test('tiles, and is spread evenly so a threshold gives its share', () => {
    // across the wrap the noise goes on as it does between neighbours
    let across = 0, within = 0;
    for (let y = 0; y < size; y++) {
      across += Math.abs(noise[y * size] - noise[y * size + size - 1]);
      within += Math.abs(noise[y * size + 1] - noise[y * size]);
    }
    expect(across).toBeLessThan(1.5 * within);
    const counts = new Array(4).fill(0);
    for (const v of noise) counts[Math.min(3, Math.floor(v / 64))]++;
    for (const c of counts) expect(c / noise.length).toBeCloseTo(0.25, 1);
  });
  test('a cover thresholds the field to that share: none at 0, all at 1', () => {
    const q = noiseQuantiles();
    // (the field's values lie in 0..1: its lookups and waves each do)
    expect(thresholdFor(0, q) - SKY_DRAW.edgeSoft).toBeGreaterThanOrEqual(1);
    expect(thresholdFor(1, q) + SKY_DRAW.edgeSoft).toBeLessThanOrEqual(0);
    // share of the field's values above the threshold of a cover is that cover
    const samples = noiseQuantiles(1000, 60_000, 3);
    for (const cover of [0.3, 0.5, 0.8]) {
      const t = thresholdFor(cover, q);
      const above = samples.filter((v) => v > t).length / samples.length;
      expect(above).toBeCloseTo(cover, 1);
    }
  });
});

test('cloud drift follows the live motion clock: held while the map is idle, on from there without a jump; the weather follows the client\'s time', async () => {
  const { MotionClock } = await import('../../../src/live/motionClock');
  const { SkyLayer } = await import('../../../src/live/skyLayer');
  const { SKY_UNIFORMS } = await import('../../../src/live/skyGlsl');
  const { lightingFor } = await import('../../../src/sky/sun');
  const { PerspectiveCamera } = await import('three');
  type Host = ConstructorParameters<typeof SkyLayer>[0];
  type Client = ConstructorParameters<typeof SkyLayer>[1];
  // one deck, its air moving east at 10 m/s at every height (the sampler's drift: wind × time in the engine's clock)
  // (rows for the hours round it: the sky is known)
  const valley = Array.from({ length: 6 }, (_, k) => ({ timestamp: new Date(Date.UTC(2026, 11, 5, 8 + k)).toISOString() }));
  let snap = { nowMs: Date.UTC(2026, 11, 5, 10), skyInputs: { valley, summit: [] } };
  /** The times the sky asked the sampler for, this frame. */
  let asked: number[] = [];
  const clouds = (t: number) => ({
    available: true, timeMs: t, count: 1, layers: [slot(1800, 2400, 0.8, { low: 1 })], valleyCover: 0.8, summitCover: 0.8,
    summitInCloud: 0, seaOfFog: 0, visibilityValleyM: 30_000, visibilitySummitM: 30_000, windValley: { x: 10, z: 0 },
    windSummit: { x: 10, z: 0 }, driftValley: { x: (10 * t) / 1000, z: 0 }, driftSummit: { x: (10 * t) / 1000, z: 0 }, amountSource: 'observed',
  });
  const client = {
    snapshot: () => snap, sampler: () => ({ cloudsAt: (_s: unknown, t: number) => { asked.push(t); return clouds(t); } }), time: () => snap.nowMs,
    onTick: () => () => {},
  } as unknown as Client;
  let perf = 1_000_000;
  const spy = vi.spyOn(performance, 'now').mockImplementation(() => perf);
  const camera = new PerspectiveCamera();
  camera.position.set(0, 9000, 5000);
  const lighting = lightingFor(Math.PI, 0.3);
  let frame: Host['skyFrame'] = null;
  const host = {
    hf: { proj: { sizeX: 5120, sizeZ: 5120 }, meta: { W: 16, H: 16 }, cell: () => 1000 },
    get skyFrame() { return frame; }, requestFrame: () => {}, floorY: 500, noSky: () => null,
  } as unknown as Host;
  const layer = new SkyLayer(host, client, () => QUALITY.medium);
  const motion = new MotionClock();
  const wall0 = snap.nowMs;
  // near enough that the drift is well over a pixel a frame (the clouds want every frame)
  let dist = 1000;
  const at = (ms: number, moving: boolean): number => {
    perf = 1_000_000 + ms;
    const motionMs = motion.at(wall0 + ms, moving);
    frame = { camera, target: { x: 0, y: 1000, z: 0 }, distance: dist, aspect: 0.45, fovDeg: 32, maxDistance: 32_000, heightPx: 2400, widthPx: 1080, pixelRatio: 2.625, lighting,
      wallMs: wall0 + ms, motionMs, moving, fixedTime: false, playing: false, dt: 1 / 60 };
    asked = [];
    layer.update();
    return SKY_UNIFORMS.uSkyL2.value[0].x;
  };
  at(0, true);
  await vi.dynamicImportSettled();
  // (fract'ed texture coordinates: a step is the shortest way round)
  const step = (a: number, b: number): number => Math.min(Math.abs(a - b), 1 - Math.abs(a - b));
  let last = at(0, true);
  const moved = (ms: number, moving: boolean): number => { const v = at(ms, moving); const d = step(v, last); last = v; return d; };
  // in use: the pattern moves 10 m/s, 1 m a tenth of a second
  for (let ms = 100; ms <= 60_000; ms += 100) expect(moved(ms, true)).toBeCloseTo(1 / SKY_DRAW.periodA, 6);
  expect(layer.animating).toBe(true);
  // idle (no touch for two minutes): held, and no frame wanted for it
  // (the frame that finds the map idle shows the moment it went idle)
  expect(moved(60_100, false)).toBeCloseTo(1 / SKY_DRAW.periodA, 6);
  for (let ms = 60_200; ms <= 150_000; ms += 100) expect(moved(ms, false)).toBe(0);
  expect(layer.animating).toBe(false);
  // while the drift holds, the covers, fog and light are still read at the client's time (the weather goes on)
  expect(Math.max(...asked)).toBe(wall0 + 150_000);
  expect(Math.min(...asked)).toBeLessThan(wall0 + 100_000);
  // touched again: on from where it stood
  // (the first frame after the touch shows where it stood)
  expect(moved(150_100, true)).toBe(0);
  for (let ms = 150_200; ms <= 160_000; ms += 100) expect(moved(ms, true)).toBeCloseTo(1 / SKY_DRAW.periodA, 6);
  // a new snapshot (the next tick, its time a little off the frames' clock) moves nothing by more than a frame's drift
  snap = { ...snap, nowMs: snap.nowMs + 160_150 };
  const snapped = moved(160_100, true);
  expect(snapped).toBeLessThan(10 / SKY_DRAW.periodA);
  // zoomed far out, 10 m/s is a fraction of a pixel a frame: no frame wanted every frame (one now and then instead)
  dist = 26_000;
  moved(160_200, true);
  moved(160_300, true);
  expect(layer.animating).toBe(false);
  spy.mockRestore();
  layer.dispose();
});
