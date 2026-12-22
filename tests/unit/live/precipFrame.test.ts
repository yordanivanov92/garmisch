import { Session } from 'node:inspector/promises';
import { PerspectiveCamera, type ShaderMaterial } from 'three';
import { expect, test, vi } from 'vitest';
import { cameraPosition, clampState, FOV_DEG, presetState, targetPosition, type CameraState } from '../../../src/camera/mapCamera';
import type { LiveClient } from '../../../src/live/client';
import { testRain } from '../../../src/live/precipCore';
import { PrecipLayer, type PrecipHost } from '../../../src/live/precipLayer';
import { PRECIP_DRAW } from '../../../src/live/skyGlsl';
import type { SkyFrame } from '../../../src/live/skyLayer';
import { Skyline } from '../../../src/live/skyline';
import { QUALITY } from '../../../src/quality';
import { lapse } from '../../../src/snow/weather';
import { lightingFor } from '../../../src/sky/sun';
import { hf } from '../terrain';

// What the rain and snow layer does every frame while the particles fall and the camera moves, on the real map's heights:
// the wind that carries them, the heights it reads and the garbage it leaves.

const T0 = Date.UTC(2026, 11, 21, 12, 0);

function setup() {
  let heights = 0;
  const heightAt = (x: number, z: number): number => { heights++; return hf.heightAt(x, z); };
  const camera = new PerspectiveCamera(FOV_DEG, 412 / 915, 1, 100_000);
  const frame: SkyFrame = { camera, target: { x: 0, y: 0, z: 0 }, distance: 0, aspect: 412 / 915, fovDeg: FOV_DEG, maxDistance: 32_000,
    heightPx: 915, widthPx: 412, pixelRatio: 1, lighting: lightingFor(Math.PI, 0.3), wallMs: T0, motionMs: T0, moving: true, fixedTime: false, playing: false, dt: 1 / 60 };
  const host = { hf: { heightAt, proj: hf.proj, meta: hf.meta }, skyFrame: frame, requestFrame: vi.fn(), groundAt: (x: number, z: number) => hf.heightAt(x, z),
    liveSky: { light: { sunScale: 1 } } } as unknown as PrecipHost;
  const client = { snapshot: () => null, onTick: () => () => {} } as unknown as LiveClient;
  const layer = new PrecipLayer(host, client, () => QUALITY.medium);
  const look = (s: CameraState): void => {
    const c = clampState(s, hf), eye = cameraPosition(c, hf);
    Object.assign(frame.target, targetPosition(c, hf));
    camera.position.set(eye.x, eye.y, eye.z);
    frame.distance = c.distance;
  };
  return { layer, frame, look, uniforms: (layer.object.material as ShaderMaterial).uniforms, heights: () => { const n = heights; heights = 0; return n; } };
}

test('a particle is carried by the valley and summit wind blended at its height, and wraps without a jump', async () => {
  const { layer, frame, look, uniforms: u } = setup();
  look(presetState('farchant', hf));
  layer.setTestRain('mixed-by-height');
  await layer.loaded();
  layer.update();
  const { windValley: v, windSummit: s } = testRain('mixed-by-height');
  // where the shader puts a streak of seed 0 (box widths across, unwrapped) at height h, from the uniforms as they are
  const at = (h: number, kind: 0 | 2) => {
    const d = u.uDrift.value as Float32Array, c = u.uShear.value as Float32Array;
    return { x: d[kind] - c[kind] * (h - 0.5) ** 2, z: d[kind + 1] - c[kind + 1] * (h - 0.5) ** 2 };
  };
  const wrap = (v: number) => v - Math.round(v);
  const [, , W, H] = u.uBox.value as Float32Array;
  for (const [kind, fall, slot] of [[0, PRECIP_DRAW.fallRain, 0], [2, PRECIP_DRAW.fallSnow, 1]] as const) {
    for (const h of [0.15, 0.5, 0.85]) {
      const a = at(h, kind), f0 = (u.uFall.value as Float32Array)[slot];
      frame.motionMs += 20;
      layer.update();
      const fell = wrap((u.uFall.value as Float32Array)[slot] - f0), b = at(h - fell, kind);
      // metres across per metre fallen, against the wind's there over the fall speed; the streaks' and flakes' slant is
      // limited (flakes at 2 : 1), all heights alike
      const y = frame.target.y + (h - 0.5 * fell) * H, wx = lapse(v.x, s.x, y) / fall, wz = lapse(v.z, s.z, y) / fall;
      const mx = (0.5 * (lapse(v.x, s.x, frame.target.y) + lapse(v.x, s.x, frame.target.y + H))) / fall;
      const mz = (0.5 * (lapse(v.z, s.z, frame.target.y) + lapse(v.z, s.z, frame.target.y + H))) / fall;
      const k = Math.min(1, (kind === 0 ? 1 : 2) / Math.hypot(mx, mz));
      const across = { x: (wrap(b.x - a.x) * W) / (fell * H), z: (wrap(b.z - a.z) * W) / (fell * H) };
      expect(across.x).toBeCloseTo(k * wx, 1);
      expect(across.z).toBeCloseTo(k * wz, 1);
    }
    // the same place at the box's top as at its foot: falling out of one and in at the other is no jump
    expect(at(0, kind)).toEqual(at(1, kind));
  }
  // and the summit's wind is the stronger here: higher up they are carried faster
  expect((u.uShear.value as Float32Array)[0]).toBeGreaterThan(0);
});

test('the skyline is made again only when the eye has moved enough to matter, and stays true meanwhile', () => {
  let heights = 0;
  const counted = { heightAt: (x: number, z: number) => { heights++; return hf.heightAt(x, z); }, proj: hf.proj, meta: hf.meta };
  const start = presetState('classic', hf), half = 0.15, n = 48;
  const kept = new Skyline(n, 1.4, 0.004), fresh = new Skyline(n, 1.4, 0);
  let made = 0, worst = 0, sum = 0, count = 0;
  const frames = 120;
  // a slow pan (4 m a frame) that turns a little
  for (let k = 0; k < frames; k++) {
    const s = clampState({ ...start, tx: start.tx + 4 * k, azimuth: start.azimuth + 0.0004 * k }, hf);
    const eye = cameraPosition(s, hf), look = s.azimuth;
    if (kept.update(counted, eye, look, half)) made++;
    // against one made for this very eye, on the kept one's azimuths
    fresh.update(hf, eye, kept.first + (n - 1) / (2 * kept.perRad), half);
    for (let i = 0; i < n; i++) { const d = Math.abs(kept.bins[i] - fresh.bins[i]); worst = Math.max(worst, d); sum += d; count++; }
  }
  console.log(`skyline over ${frames} frames of a slow pan: made ${made} times, ${(heights / frames).toFixed(0)} heights read a frame; `
    + `off by ${(sum / count).toFixed(4)} rad on average, ${worst.toFixed(3)} at most`);
  expect(made).toBeGreaterThan(1);
  expect(made).toBeLessThan(frames / 4);
  expect(sum / count).toBeLessThan(0.002);
  // standing still reads nothing; a jump makes it at once; turning out of it too
  const eye = cameraPosition(start, hf);
  kept.update(counted, eye, start.azimuth, half);
  heights = 0;
  expect(kept.update(counted, eye, start.azimuth, half)).toBe(false);
  expect(kept.update(counted, eye, start.azimuth + 0.03, half)).toBe(false);
  expect(heights).toBe(0);
  expect(kept.update(counted, eye, start.azimuth + 0.5, half)).toBe(true);
  // (turning through south is a small turn)
  kept.update(counted, eye, Math.PI, half);
  expect(kept.update(counted, eye, -Math.PI + 0.01, half)).toBe(false);
});

/** Bytes allocated while `run` runs (as ../frameGarbage.test.ts). */
async function allocated(run: () => void): Promise<number> {
  const session = new Session();
  session.connect();
  await session.post('HeapProfiler.enable');
  await session.post('HeapProfiler.startSampling', { samplingInterval: 256, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  run();
  const { profile } = await session.post('HeapProfiler.stopSampling');
  session.disconnect();
  let bytes = 0;
  const walk = (n: typeof profile.head): void => { bytes += n.selfSize; for (const c of n.children) walk(c); };
  walk(profile.head);
  return bytes;
}

test('a frame of falling rain leaves next to no garbage', async () => {
  const { layer, frame, look, uniforms: u, heights } = setup();
  const start = presetState('classic', hf);
  look(start);
  layer.setTestRain('mixed-by-height');
  await layer.loaded();
  for (let k = 0; k < 6000; k++) { frame.motionMs += 16; layer.update(); }
  expect(layer.object.visible).toBe(true);
  const box = u.uBox.value, drift = u.uDrift.value, steps = 240;
  heights();
  const still = await allocated(() => { for (let k = 0; k < steps; k++) { frame.motionMs += 16; frame.wallMs += 16; layer.update(); } });
  console.log(`falling rain, the camera still: ${(still / steps).toFixed(0)} bytes a frame, ${heights()} heights read`);
  // (after a long warm-up, as the engine boxes numbers until it has compiled the code: 1400 to 1700 bytes; with objects
  // and arrays made anew every frame 3400 to 4000)
  expect(still / steps).toBeLessThan(2500);
  // a slow pan: heights are read only when the eye or the box has moved enough
  let read = 0;
  for (let k = 0; k < steps; k++) { frame.motionMs += 16; look({ ...start, tx: start.tx + 4 * k }); layer.update(); read += heights(); }
  console.log(`falling rain, a slow pan: ${(read / steps).toFixed(0)} heights read a frame`);
  expect(read / steps).toBeLessThan(1200);
  // the uniforms are written in place
  expect(u.uBox.value).toBe(box);
  expect(u.uDrift.value).toBe(drift);
});
