import { PerspectiveCamera, type DataTexture } from 'three';
import { expect, test, vi } from 'vitest';
import type { LiveClient } from '../../../src/live/client';
import { NOTICES, type LiveSnapshot } from '../../../src/live/engine';
import { PrecipLayer, type PrecipHost } from '../../../src/live/precipLayer';
import { MM_PER_H, RADAR_BOX, type RadarSeries } from '../../../src/live/radar';
import { createSampler, skyKnown } from '../../../src/live/sampler';
import { SKY_DRAW, SKY_UNIFORMS } from '../../../src/live/skyGlsl';
import { SkyLayer, type SkyFrame, type SkyHost } from '../../../src/live/skyLayer';
import { QUALITY } from '../../../src/quality';
import { lightingFor } from '../../../src/sky/sun';

// The live sky and the rain while the time shown runs over the forecast days (ui/timeBar.ts, App.playTo): the drift stays
// on the live motion's clock, nothing known ends in one frame, and no day beyond the stations' rows keeps their last sky.

const HOUR = 3_600_000;
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 20, 12, 0);
/** Rows from 14 h before T0 to 6 h after it (the last hour ends at T0 + 7 h), overcast. */
const rows = (tempC: number) => Array.from({ length: 21 }, (_, k) => ({
  timestamp: new Date(T0 + (k - 14) * HOUR).toISOString(), temperature: tempC, dew_point: null, relative_humidity: 85,
  precipitation: 0, cloud_cover: 95, solar: 0, sunshine: 0, wind_speed: 36, wind_direction: 270, visibility: 20_000,
}));
const END = T0 + 7 * HOUR;

function radar(rate: number): RadarSeries {
  const n = 37; // from an hour before T0 to two hours after
  const f = new Uint16Array(RADAR_BOX.rows * RADAR_BOX.cols).fill(Math.round(rate / MM_PER_H));
  return { timesMs: Float64Array.from({ length: n }, (_, k) => T0 - HOUR + k * 5 * MIN), frames: Array.from({ length: n }, () => f),
    analysisMs: T0, motion: new Float32Array(2 * (n - 1)), maxRate: rate };
}
const snap = {
  nowMs: T0, radar: radar(3), radarPrevious: null, radarWeight: 1, sky: null, satellite: null, status: null, parking: null, statusEnabled: false,
  lastStatus: null, ages: { radar: { ageMs: 0, state: 'fresh', credit: '' } } as LiveSnapshot['ages'], notices: [], credits: [],
  skyInputs: { valley: rows(4), summit: rows(-2), observedUntilMs: T0 } as LiveSnapshot['skyInputs'],
  driftOffset: { valley: { x: 0, z: 0 }, summit: { x: 0, z: 0 } }, skyFading: [], skyWeight: 1,
  diagnostics: { radarStationMismatch: null, radarStationNote: '' },
} as LiveSnapshot;

/** The app and the live client as the layers see them, the time shown in `at.t`. */
function setup() {
  const at: { t: number; snap: LiveSnapshot | null; noSky: ReturnType<SkyHost['noSky']> } = { t: T0, snap, noSky: null };
  const sampler = createSampler();
  const ticks: (() => void)[] = [];
  const client = { snapshot: () => at.snap, sampler: () => sampler, time: () => at.t,
    onTick: (cb: () => void) => { ticks.push(cb); return () => {}; } } as unknown as LiveClient;
  const camera = new PerspectiveCamera(32, 412 / 915, 1, 100_000);
  camera.position.set(0, 2000, 3000);
  camera.lookAt(0, 800, 0);
  camera.updateMatrixWorld();
  const frame: SkyFrame = { camera, target: { x: 0, y: 800, z: 0 }, distance: 3200, aspect: 412 / 915, fovDeg: 32, maxDistance: 32_000,
    heightPx: 915, widthPx: 412, pixelRatio: 1, lighting: lightingFor(0, 0.3), wallMs: T0, motionMs: T0, moving: true, fixedTime: true, playing: false, dt: 1 / 60 };
  const host = {
    hf: { heightAt: () => 800, cell: () => 800, meta: { W: 16, H: 16 }, proj: { sizeX: 20_000, sizeZ: 25_000 } }, skyFrame: frame,
    requestFrame: vi.fn(), groundAt: () => 800, liveSky: { light: { sunScale: 1 } }, floorY: 500, noSky: () => at.noSky,
  } as unknown as SkyHost & PrecipHost;
  /** The next frame of a play: the time shown at t, the motion `s` seconds on. */
  const show = (t: number, s: number) => { at.t = t; frame.wallMs = t; frame.motionMs = T0 + s * 1000; };
  return { client, host, frame, show, at, tick: () => { for (const cb of ticks) cb(); } };
}

test('the sky is known over the stations\' hours, and fades out over three hours outside them; without rows it is not', () => {
  expect(skyKnown(snap, T0)).toBe(1);
  expect(skyKnown(snap, END)).toBe(1);
  expect(skyKnown(snap, END + 1.5 * HOUR)).toBeCloseTo(0.5, 9);
  expect(skyKnown(snap, END + 3 * HOUR)).toBe(0);
  expect(skyKnown(snap, END + 100 * HOUR)).toBe(0);
  expect(skyKnown(snap, T0 - 14 * HOUR)).toBe(1);
  expect(skyKnown(snap, T0 - 15.5 * HOUR)).toBeCloseTo(0.5, 9);
  expect(skyKnown(snap, T0 - 48 * HOUR)).toBe(0);
  expect(skyKnown({ skyInputs: null }, T0)).toBe(0);
});

test('a play: the clouds drift by the motion\'s clock, not the hours passing, and give way to a neutral grey beyond the forecast', async () => {
  const { client, host, frame, show } = setup();
  const layer = new SkyLayer(host, client, () => QUALITY.medium);
  layer.update();
  await vi.dynamicImportSettled();
  layer.update();
  expect(layer.object.visible).toBe(true);
  const drift = () => SKY_UNIFORMS.uSkyL2.value[0].x;
  const step = (a: number, b: number) => Math.min(Math.abs(a - b), 1 - Math.abs(a - b));
  // six map hours a second at 60 frames a second, over the hours known: 10 m/s of wind is a sixth of a metre a frame
  // (at the time shown's own drift it would be 3600 m), whatever the clouds themselves do
  let last = drift(), lastCover = -1, k = 0;
  for (let t = T0; t <= END + 4 * HOUR; t += 6 * MIN, k++) {
    show(t, k / 60);
    layer.update();
    if (SKY_UNIFORMS.uSkyCount.value === 0) break;
    if (k > 0 && t < END) expect(step(drift(), last)).toBeLessThan(1 / SKY_DRAW.periodA);
    last = drift();
    const cover = 1 - layer.light.sunScale;
    // no step in the light from frame to frame, up to the grey of an unknown sky at the end
    if (lastCover >= 0) expect(Math.abs(cover - lastCover)).toBeLessThan(0.06);
    lastCover = cover;
  }
  expect(layer.skyUnknown).toBe(true);
  show(END + 48 * HOUR, 20);
  frame.dt = Infinity;
  layer.update();
  expect(layer.object.visible).toBe(false);
  // neither a sunny sky nor a closed deck's gloom
  expect(layer.light.sunScale).toBeGreaterThan(0.4);
  expect(layer.light.sunScale).toBeLessThan(0.8);
  expect(layer.light.grey).toBeGreaterThan(0.3);
  expect(layer.light.haze).toBe(1);
  show(T0 + HOUR, 21);
  expect(layer.skyUnknown).toBe(false);
  layer.dispose();
});

test('without any live data the sky is not known where the snow of a later time is shown', async () => {
  const { client, host, frame, at } = setup();
  const layer = new SkyLayer(host, client, () => QUALITY.medium);
  at.snap = null;
  // the live data may still come: said, but the light waits
  at.noSky = 'awaited';
  for (let k = 0; k < 60; k++) layer.update();
  expect([layer.light, layer.skyUnknown, layer.animating]).toEqual([{ sunScale: 1, grey: 0, haze: 1 }, true, false]);
  // it cannot: the grey light, eased in
  at.noSky = 'none';
  for (let k = 0; k < 60; k++) {
    const last = layer.light.sunScale;
    layer.update();
    expect(Math.abs(layer.light.sunScale - last)).toBeLessThan(0.03);
  }
  expect(layer.light.sunScale).toBeLessThan(0.8);
  expect([layer.skyUnknown, layer.animating]).toEqual([true, false]);
  // the present again
  at.noSky = null;
  frame.dt = Infinity;
  layer.update();
  expect([layer.light, layer.skyUnknown]).toEqual([{ sunScale: 1, grey: 0, haze: 1 }, false]);
  // a test sky is known
  at.noSky = 'none';
  await layer.setTestSky('clear');
  layer.update();
  expect([layer.light, layer.skyUnknown]).toEqual([{ sunScale: 1, grey: 0, haze: 1 }, false]);
  layer.dispose();
});

test('without rows the sky is not known: its grey light comes and goes over some frames, never in one', async () => {
  const { client, host, frame, at } = setup();
  const CLEAR = { sunScale: 1, grey: 0, haze: 1 };
  const part = (state: 'never' | 'gone') => { const a = { ageMs: Infinity, state, credit: '' }; return { 'weather-valley': a, 'weather-summit': a } as LiveSnapshot['ages']; };
  const bare = { ...snap, skyInputs: null, ages: part('gone') };
  const layer = new SkyLayer(host, client, () => QUALITY.medium);
  // the live data off, at the present: nothing is claimed
  at.snap = null;
  layer.update();
  expect([layer.light, layer.skyUnknown]).toEqual([CLEAR, false]);
  // the first report on its way: not known, but the light waits for it
  at.snap = { ...bare, ages: part('never') };
  layer.update();
  await vi.dynamicImportSettled();
  for (let k = 0; k < 60; k++) layer.update();
  expect([layer.light, layer.skyUnknown, layer.animating]).toEqual([CLEAR, true, false]);
  // none came: grey, eased in, with the frames it needs asked for
  at.snap = { ...at.snap, notices: [NOTICES.weatherUnavailable] };
  /** Frames until the light rests. */
  const rest = () => {
    for (let k = 1; k < 200; k++) {
      const last = layer.light.sunScale;
      layer.update();
      expect(Math.abs(layer.light.sunScale - last)).toBeLessThan(0.03);
      if (!layer.animating) return k;
    }
    throw new Error('never');
  };
  frame.moving = false;
  expect(rest()).toBeGreaterThan(20);
  const grey = { ...layer.light };
  expect(grey.sunScale).toBeLessThan(0.8);
  // held for a program, the rain's and clouds' own light goes, this one stays
  expect(layer.heldLight).toEqual(grey);
  // the report comes, with a clear sky
  const clear = (tempC: number) => rows(tempC).map((r) => ({ ...r, cloud_cover: 0 }));
  at.snap = { ...snap, skyInputs: { valley: clear(4), summit: clear(-2), observedUntilMs: T0 } as LiveSnapshot['skyInputs'] };
  expect(rest()).toBeGreaterThan(20);
  expect(layer.light.sunScale).toBeCloseTo(1, 2);
  expect(layer.skyUnknown).toBe(false);
  // still mode: at once
  at.snap = bare;
  frame.dt = Infinity;
  layer.update();
  expect(layer.light).toEqual(grey);
  // a test sky is known
  await layer.setTestSky('clear');
  layer.update();
  expect(layer.light).toEqual(CLEAR);
  layer.dispose();
});

/** The rain layer once its core is in, with the field's highest strength as drawn, without its shafts (0: no rain drawn). */
async function rain() {
  const all = setup();
  const layer = new PrecipLayer(all.host, all.client, () => QUALITY.medium);
  layer.update();
  await layer.loaded();
  const peak = () => {
    layer.update();
    if (SKY_UNIFORMS.uPrecipOn.value.x === 0) return 0;
    const field = (SKY_UNIFORMS.uPrecipField.value as DataTexture).image.data as Uint8Array;
    let most = 0;
    for (let k = 1; k < field.length; k += 2) most = Math.max(most, field[k]);
    return most;
  };
  all.show(T0, 0);
  const whole = peak();
  expect(whole).toBeGreaterThan(50);
  /** Plays from t at 60 frames a second until no rain is left, or for n frames; no step in it. Returns the time reached. */
  const play = (t: number, n = Infinity) => {
    let last = peak();
    all.frame.playing = true;
    // (the first frame at the time it starts from)
    for (let k = 0; k < n && last > 0; k++) {
      expect(k).toBeLessThan(60);
      if (k > 0) t += 6 * MIN;
      all.show(t, (t - T0) / (6 * HOUR));
      const now = peak();
      expect(last - now).toBeLessThan(0.25 * whole);
      last = now;
    }
    return t;
  };
  return { ...all, layer, peak, whole, play };
}

test('a time picked in the nowcast\'s last hour has all its rain, and asks for no frame', async () => {
  const { host, frame, show, tick, peak, whole } = await rain();
  frame.moving = false;
  for (const h of [1, 1.5, 1.9, 2]) {
    show(T0 + h * HOUR, 0);
    expect(peak()).toBe(whole);
    vi.mocked(host.requestFrame).mockClear();
    tick();
    expect(host.requestFrame).not.toHaveBeenCalled();
  }
  // and beyond it none, at once
  show(T0 + 2 * HOUR + MIN, 0);
  expect(peak()).toBe(0);
});

test('a play fades the rain out by the radar\'s last frame, and where it starts in the last hour, soon after it', async () => {
  const { frame, show, peak, whole, play } = await rain();
  expect(play(T0)).toBeLessThanOrEqual(T0 + 2 * HOUR);
  for (const min of [70, 90, 115]) {
    Object.assign(frame, { playing: false, dt: Infinity });
    show(T0 + min * MIN, 0);
    expect(peak()).toBe(whole);
    frame.dt = 1 / 60;
    expect(play(T0 + min * MIN)).toBeLessThanOrEqual(T0 + (min + 66) * MIN);
  }
});

test('a play stopped in the last hour lets the rain come back over some frames, then rests', async () => {
  const { host, frame, layer, show, tick, peak, whole, play } = await rain();
  show(T0 + 70 * MIN, 0);
  expect(peak()).toBe(whole);
  play(T0 + 70 * MIN, 5);
  let last = peak();
  expect(last).toBeLessThan(0.9 * whole);
  frame.playing = false;
  frame.moving = false;
  // (the first frame after the map's rest has no time in it)
  frame.dt = 0;
  peak();
  expect(layer.animating).toBe(true);
  frame.dt = 1 / 60;
  let n = 0;
  while (layer.animating) {
    expect(++n).toBeLessThan(60);
    const now = peak();
    expect(now - last).toBeLessThan(0.25 * whole);
    last = now;
  }
  expect(n).toBeGreaterThan(2);
  expect(last).toBe(whole);
  vi.mocked(host.requestFrame).mockClear();
  tick();
  expect(host.requestFrame).not.toHaveBeenCalled();
  // still mode: at once
  show(T0 + 90 * MIN, 0);
  play(T0 + 90 * MIN, 4);
  frame.playing = false;
  frame.dt = Infinity;
  expect(peak()).toBe(whole);
});
