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
  const at: { t: number; snap: LiveSnapshot | null } = { t: T0, snap };
  const sampler = createSampler();
  const ticks: (() => void)[] = [];
  const client = { snapshot: () => at.snap, sampler: () => sampler, time: () => at.t,
    onTick: (cb: () => void) => { ticks.push(cb); return () => {}; } } as unknown as LiveClient;
  const camera = new PerspectiveCamera(32, 412 / 915, 1, 100_000);
  camera.position.set(0, 2000, 3000);
  camera.lookAt(0, 800, 0);
  camera.updateMatrixWorld();
  const frame: SkyFrame = { camera, target: { x: 0, y: 800, z: 0 }, distance: 3200, aspect: 412 / 915, fovDeg: 32, maxDistance: 32_000,
    heightPx: 915, widthPx: 412, pixelRatio: 1, lighting: lightingFor(0, 0.3), wallMs: T0, motionMs: T0, moving: true, fixedTime: true, dt: 1 / 60 };
  const host = {
    hf: { heightAt: () => 800, cell: () => 800, meta: { W: 16, H: 16 }, proj: { sizeX: 20_000, sizeZ: 25_000 } }, skyFrame: frame,
    requestFrame: vi.fn(), groundAt: () => 800, liveSky: { light: { sunScale: 1 } }, floorY: 500,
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

test('without rows the sky is not known: its grey light comes and goes over some frames, never in one', async () => {
  const { client, host, frame, at } = setup();
  const CLEAR = { sunScale: 1, grey: 0, haze: 1 };
  const part = (state: 'never' | 'gone') => { const a = { ageMs: Infinity, state, credit: '' }; return { 'weather-valley': a, 'weather-summit': a } as LiveSnapshot['ages']; };
  const bare = { ...snap, skyInputs: null, ages: part('gone') };
  const layer = new SkyLayer(host, client, () => QUALITY.medium);
  // the live data off: nothing is claimed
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

test('at any time picked, playing or not, the nowcast\'s rain fades out before its last frame', async () => {
  const { client, host, frame, show, tick } = setup();
  const layer = new PrecipLayer(host, client, () => QUALITY.medium);
  layer.update();
  await layer.loaded();
  const peak = () => Math.max(...((SKY_UNIFORMS.uPrecipField.value as DataTexture).image.data as Uint8Array));
  show(T0, 0);
  layer.update();
  const whole = peak();
  expect(whole).toBeGreaterThan(50);
  let last = whole;
  for (let t = T0; t <= T0 + 2 * HOUR; t += 6 * MIN) {
    show(t, (t - T0) / (21_600_000));
    layer.update();
    expect(last - peak()).toBeLessThan(0.45 * whole);
    last = peak();
  }
  expect(last).toBe(0);
  show(T0 + 2 * HOUR + 6 * MIN, 1);
  layer.update();
  expect(SKY_UNIFORMS.uPrecipOn.value.x).toBe(0);
  // the same at a time picked, so that a play starts and stops with the rain it finds
  show(T0 + 1.75 * HOUR, 0);
  layer.update();
  const playing = peak();
  expect(playing).toBeGreaterThan(0);
  expect(playing).toBeLessThan(whole);
  frame.moving = false;
  layer.update();
  expect(peak()).toBe(playing);
  // and at rest a tick with the same radar asks for no frame
  vi.mocked(host.requestFrame).mockClear();
  tick();
  expect(host.requestFrame).not.toHaveBeenCalled();
  // following the clock it is the nowcast's own
  frame.fixedTime = false;
  layer.update();
  expect(peak()).toBe(whole);
});
