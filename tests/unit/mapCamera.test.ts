import { PerspectiveCamera, Plane, Raycaster, Vector2, Vector3 } from 'three';
import { expect, test } from 'vitest';
import {
  FOV_DEG, LIMITS, PRESETS, cameraPosition, clampState, pan, presetState, rotate, targetPosition, tiltBy, turnedPreset, zoom, zoomAt,
  type CameraState,
} from '../../src/camera/mapCamera';
import { Heightfield } from '../../src/geo/heightfield';
import type { MapMeta } from '../../src/data/formats';
import { hf } from './terrain';

const rad = (d: number) => d * Math.PI / 180;
const TWO_PI = 2 * Math.PI;
const PRESET_NAMES = ['overview', 'classic', 'zugspitze', 'farchant'] as const;

const s: CameraState = presetState('classic', hf);

/** Camera height above the terrain directly under it. */
const clearance = (c: CameraState, field: Heightfield = hf): number => {
  const p = cameraPosition(c, field);
  return p.y - field.heightAt(p.x, p.z);
};

/** Small deterministic PRNG (mulberry32) so the fuzz run is reproducible. */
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

const expectValid = (c: CameraState, field: Heightfield = hf) => {
  for (const v of Object.values(c)) expect(Number.isFinite(v)).toBe(true);
  expect(c.distance).toBeGreaterThanOrEqual(LIMITS.minDistance);
  expect(c.distance).toBeLessThanOrEqual(LIMITS.maxDistance);
  expect(c.tilt).toBeGreaterThanOrEqual(LIMITS.minTilt);
  expect(c.tilt).toBeLessThanOrEqual(LIMITS.maxTilt);
  expect(c.azimuth).toBeGreaterThanOrEqual(0);
  expect(c.azimuth).toBeLessThan(TWO_PI);
  expect(field.contains(c.tx, c.tz)).toBe(true);
  expect(clearance(c, field)).toBeGreaterThanOrEqual(39.9);
};

// --- From the brief ---

test('presets are valid and look at the right place', () => {
  for (const n of PRESET_NAMES) {
    const p = presetState(n, hf);
    expect(clampState(p, hf)).toEqual(p);
    const g = hf.proj.toLatLon(p.tx, p.tz);
    expect(g.lat).toBeCloseTo(PRESETS[n].lat, 4);
    expect(g.lon).toBeCloseTo(PRESETS[n].lon, 4);
    expect(p.distance).toBe(PRESETS[n].distance);
    expect(p.azimuth).toBeCloseTo(rad(PRESETS[n].azimuthDeg), 12);
    expect(p.tilt).toBeCloseTo(rad(PRESETS[n].tiltDeg), 12);
  }
});

test('camera sits behind the target along the azimuth', () => {
  const north = clampState({ ...s, azimuth: 0, tilt: rad(40) }, hf);
  const c = cameraPosition(north, hf);
  const t = targetPosition(north, hf);
  expect(c.z).toBeGreaterThan(t.z);
  expect(c.x).toBeCloseTo(t.x, 9);
});

test('zoom in halves the distance', () => { expect(zoom(s, 2, hf).distance).toBeCloseTo(s.distance / 2, 3); });

test('zoom respects limits', () => {
  expect(zoom(s, 1e9, hf).distance).toBeGreaterThanOrEqual(250);
  expect(zoom(s, 1e-9, hf).distance).toBeLessThanOrEqual(32000);
});

test('pan: the ground follows the finger', () => {
  const north = clampState({ ...s, azimuth: 0 }, hf);
  const r = pan(north, 0, 100, 900, hf);
  expect(r.tz).toBeLessThan(north.tz);
  expect(r.tx).toBe(north.tx);
});

test('pan cannot leave the map', () => { const r = pan(s, 1e7, 1e7, 900, hf); expect(hf.contains(r.tx, r.tz)).toBe(true); });

test('rotate wraps', () => {
  const r = rotate(s, 7 * Math.PI, hf);
  expect(r.azimuth).toBeGreaterThanOrEqual(0); expect(r.azimuth).toBeLessThan(2 * Math.PI);
});

test('never under the ground', () => {
  // Target in the Höllental gorge, camera as low and close as the limits allow, from every direction.
  const g = hf.proj.toWorld(47.445, 11.03);
  let raised = 0;
  for (let a = 0; a < 360; a += 15) {
    const r = clampState({ tx: g.x, tz: g.z, distance: 250, azimuth: rad(a), tilt: rad(12) }, hf);
    const c = cameraPosition(r, hf);
    expect(c.y).toBeGreaterThanOrEqual(hf.heightAt(c.x, c.z) + 40);
    if (r.tilt > LIMITS.minTilt) raised++;
    // Tilt is raised first; distance only grows once tilt is at its maximum.
    if (r.tilt < LIMITS.maxTilt) expect(r.distance).toBe(250);
  }
  expect(raised).toBeGreaterThan(0); // the gorge walls really do force the camera up
});

test('fuzz: 5000 random gestures incl. 0, ±Infinity, NaN', () => {
  const rand = rng(20261204);
  const specials = [0, -0, Infinity, -Infinity, NaN, 1e308, -1e308, 5e-324, 1e-9, 1e9];
  const arg = (scale: number) => (rand() < 0.15 ? specials[Math.floor(rand() * specials.length)] : (rand() * 2 - 1) * scale);
  let c = presetState('overview', hf);
  for (let k = 0; k < 5000; k++) {
    const h = rand() < 0.1 ? arg(2000) : 300 + rand() * 1500;
    switch (Math.floor(rand() * 4)) {
      case 0: c = pan(c, arg(2000), arg(2000), h, hf); break;
      case 1: { const sc = rand() < 0.15 ? arg(1) : Math.exp((rand() * 2 - 1) * 3); c = zoom(c, sc, hf); break; }
      case 2: c = rotate(c, arg(10), hf); break;
      default: c = tiltBy(c, arg(2000), h, hf); break;
    }
    expectValid(c);
  }
});

// --- Additional behaviour ---

test('camera position: distance from the target, height from the tilt, side from the azimuth', () => {
  const east = clampState({ ...s, azimuth: Math.PI / 2, tilt: rad(30) }, hf);
  const c = cameraPosition(east, hf);
  const t = targetPosition(east, hf);
  expect(Math.hypot(c.x - t.x, c.y - t.y, c.z - t.z)).toBeCloseTo(east.distance, 6);
  expect(c.y - t.y).toBeCloseTo(east.distance * Math.sin(east.tilt), 6);
  expect(c.x).toBeLessThan(t.x); // looking east, the camera is west of the target
  expect(c.z).toBeCloseTo(t.z, 6);
});

test('target position sits on the terrain', () => {
  const t = targetPosition(s, hf);
  expect(t.x).toBe(s.tx); expect(t.z).toBe(s.tz); expect(t.y).toBe(hf.heightAt(s.tx, s.tz));
});

test('zoom below 1 zooms out', () => { expect(zoom(s, 0.5, hf).distance).toBeCloseTo(s.distance * 2, 3); });

test('pan: finger moving right moves the target west when looking north', () => {
  const north = clampState({ ...s, azimuth: 0 }, hf);
  const r = pan(north, 100, 0, 900, hf);
  expect(r.tx).toBeLessThan(north.tx);
  expect(r.tz).toBe(north.tz);
});

test('pan directions rotate with the azimuth', () => {
  const east = clampState({ ...s, azimuth: Math.PI / 2 }, hf);
  const down = pan(east, 0, 100, 900, hf); // looking east, finger down: target moves east
  expect(down.tx).toBeGreaterThan(east.tx); expect(down.tz).toBeCloseTo(east.tz, 6);
  const right = pan(east, 100, 0, 900, hf); // looking east, finger right: target moves north
  expect(right.tz).toBeLessThan(east.tz); expect(right.tx).toBeCloseTo(east.tx, 6);
});

test('pan: a full-height drag moves the target by the ground span of the view at the target', () => {
  const north = clampState({ ...s, azimuth: 0 }, hf);
  const H = 900;
  const halfFov = rad(FOV_DEG) / 2;
  const spanAcross = 2 * north.distance * Math.tan(halfFov); // view height across the line of sight
  const spanGround = spanAcross / Math.sin(north.tilt); // the same, measured along the ground
  expect(north.tz - pan(north, 0, H / 10, H, hf).tz).toBeCloseTo(spanGround / 10, 6);
  expect(north.tx - pan(north, H / 10, 0, H, hf).tx).toBeCloseTo(spanAcross / 10, 6);
});

test('rotate adds the angle', () => {
  expect(rotate(s, 0.3, hf).azimuth).toBeCloseTo((s.azimuth + 0.3) % TWO_PI, 12);
  expect(rotate(s, -0.3, hf).azimuth).toBeCloseTo(s.azimuth - 0.3, 12);
});

test('tiltBy: finger up lowers the camera; a full-height drag sweeps the whole tilt range', () => {
  const o = clampState({ ...presetState('overview', hf), tilt: rad(50) }, hf);
  const range = LIMITS.maxTilt - LIMITS.minTilt;
  expect(tiltBy(o, -90, 900, hf).tilt).toBeCloseTo(o.tilt - range / 10, 9);
  expect(tiltBy(o, 90, 900, hf).tilt).toBeCloseTo(o.tilt + range / 10, 9);
  expect(tiltBy(o, -900, 900, hf).tilt).toBe(LIMITS.minTilt);
  expect(tiltBy(o, 900, 900, hf).tilt).toBe(LIMITS.maxTilt);
});

test('non-finite gesture arguments leave the state unchanged', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    expect(pan(s, bad, 10, 900, hf)).toEqual(s);
    expect(pan(s, 10, bad, 900, hf)).toEqual(s);
    expect(pan(s, 10, 10, bad, hf)).toEqual(s);
    expect(zoom(s, bad, hf)).toEqual(s);
    expect(rotate(s, bad, hf)).toEqual(s);
    expect(tiltBy(s, bad, 900, hf)).toEqual(s);
    expect(tiltBy(s, 10, bad, hf)).toEqual(s);
  }
  for (const scale of [0, -0, -2]) expect(zoom(s, scale, hf)).toEqual(s);
  for (const h of [0, -900]) { expect(pan(s, 10, 10, h, hf)).toEqual(s); expect(tiltBy(s, 10, h, hf)).toEqual(s); }
});

test('gestures clamp an invalid input state', () => {
  const bad = { tx: NaN, tz: 1e9, distance: 1, azimuth: -1, tilt: 5 };
  for (const r of [pan(bad, 0, 0, 900, hf), zoom(bad, 1, hf), rotate(bad, 0, hf), tiltBy(bad, 0, 900, hf)]) {
    expect(r).toEqual(clampState(bad, hf));
  }
});

test('non-finite fields fall back to the overview preset', () => {
  const o = presetState('overview', hf);
  const r = clampState({ tx: NaN, tz: Infinity, distance: -Infinity, azimuth: NaN, tilt: NaN }, hf);
  expect(r).toEqual(o);
  const partial = clampState({ ...s, distance: NaN }, hf);
  expect(partial.distance).toBe(o.distance); expect(partial.tx).toBe(s.tx); expect(partial.tilt).toBe(s.tilt);
});

test('finite fields out of range are clamped to the limits and the map', () => {
  const r = clampState({ tx: 1e9, tz: -1e9, distance: 1e9, azimuth: -Math.PI / 2, tilt: rad(120) }, hf);
  expect(r.tx).toBe(hf.proj.sizeX / 2); expect(r.tz).toBe(-hf.proj.sizeZ / 2);
  expect(r.distance).toBe(LIMITS.maxDistance); expect(r.tilt).toBe(LIMITS.maxTilt);
  expect(r.azimuth).toBeCloseTo(1.5 * Math.PI, 12);
  const low = clampState({ ...s, distance: 1, tilt: -1 }, hf);
  expect(low.distance).toBeGreaterThanOrEqual(LIMITS.minDistance); expect(low.tilt).toBeGreaterThanOrEqual(LIMITS.minTilt);
});

// A 64 x 64 field, 10 m per pixel: flat at 0 m with a 6000 m wall from column 33 eastwards.
// Even at maximum tilt a close camera east of a target at the wall's foot is inside the wall,
// so clamping has to raise the distance.
const wallMeta: MapMeta = { format: 'garmisch-map-2', W: 64, H: 64, mPerPx: 10, originE: 656240, originN: 5259800, utmZone: 32,
  minElev: 0, maxElev: 6000, source: 'synthetic' };
const wallData = new Uint16Array(64 * 64);
for (let j = 0; j < 64; j++) for (let i = 33; i < 64; i++) wallData[j * 64 + i] = 60000;
const wall = new Heightfield(wallMeta, wallData);

test('once tilt is at its maximum, distance is raised to clear the terrain', () => {
  // Sample (32, 32) is at world (5, 5), at the foot of the wall. Looking west puts the camera east.
  const r = clampState({ tx: 5, tz: 5, distance: 250, azimuth: rad(270), tilt: rad(20) }, wall);
  expect(r.tilt).toBe(LIMITS.maxTilt);
  expect(r.distance).toBeGreaterThan(6000);
  expect(r.distance).toBeLessThan(LIMITS.maxDistance);
  expectValid(r, wall);
  expect(clampState(r, wall)).toEqual(r);
});

const pathological: CameraState[] = [
  { tx: NaN, tz: NaN, distance: NaN, azimuth: NaN, tilt: NaN },
  { tx: Infinity, tz: -Infinity, distance: Infinity, azimuth: -Infinity, tilt: Infinity },
  { tx: 1e308, tz: -1e308, distance: 1e308, azimuth: 1e308, tilt: -1e308 },
  { tx: -0, tz: 5e-324, distance: 5e-324, azimuth: -5e-324, tilt: 0 },
  { tx: 5, tz: 5, distance: 250, azimuth: rad(270), tilt: LIMITS.minTilt },
  { tx: 0, tz: 0, distance: LIMITS.maxDistance, azimuth: TWO_PI, tilt: LIMITS.maxTilt },
];

test('clampState terminates for any input and always returns a valid state', () => {
  for (const field of [hf, wall]) for (const p of pathological) expectValid(clampState(p, field), field);
});

test('clampState is idempotent', () => {
  const rand = rng(42);
  const states = [...pathological];
  for (let k = 0; k < 500; k++) {
    states.push({ tx: (rand() * 2 - 1) * 15000, tz: (rand() * 2 - 1) * 15000, distance: rand() * 40000,
      azimuth: (rand() * 2 - 1) * 20, tilt: (rand() * 2 - 1) * 2 });
  }
  for (const field of [hf, wall]) for (const p of states) {
    const once = clampState(p, field);
    expect(clampState(once, field)).toEqual(once);
  }
});

// --- zoomAt: zoom about a point on the screen ---

// A flat field at 0 m, 256 x 256 samples at 50 m: the ground is exactly the plane y = 0.
const flatMeta: MapMeta = { format: 'garmisch-map-2', W: 256, H: 256, mPerPx: 50, originE: 656240, originN: 5259800, utmZone: 32,
  minElev: 0, maxElev: 0, source: 'synthetic' };
const flat = new Heightfield(flatMeta, new Uint16Array(256 * 256));

const VIEW_W = 412;
const VIEW_H = 915;

/** A three.js camera placed as the app places it, for a view of VIEW_W x VIEW_H pixels. */
function viewCamera(c: CameraState, field: Heightfield): PerspectiveCamera {
  const cam = new PerspectiveCamera(FOV_DEG, VIEW_W / VIEW_H, 1, 1e6);
  const e = cameraPosition(c, field);
  const t = targetPosition(c, field);
  cam.position.set(e.x, e.y, e.z);
  cam.lookAt(t.x, t.y, t.z);
  cam.updateMatrixWorld();
  return cam;
}

/** The point on the ground plane y = 0 seen at (ox, oy) pixels from the view centre (y down). */
function groundUnder(c: CameraState, ox: number, oy: number): Vector3 {
  const ray = new Raycaster();
  ray.setFromCamera(new Vector2(ox / (VIEW_W / 2), -oy / (VIEW_H / 2)), viewCamera(c, flat));
  const hit = ray.ray.intersectPlane(new Plane(new Vector3(0, 1, 0), 0), new Vector3());
  if (!hit) throw new Error('that pixel shows sky');
  return hit;
}

/** Where a world point appears, in pixels from the view centre (y down). */
function screenOf(c: CameraState, p: Vector3): { x: number; y: number } {
  const n = p.clone().project(viewCamera(c, flat));
  return { x: n.x * VIEW_W / 2, y: -n.y * VIEW_H / 2 };
}

const flatState = clampState({ tx: 300, tz: -500, distance: 3000, azimuth: rad(30), tilt: rad(30) }, flat);

test('zoomAt keeps the ground under the point where it is', () => {
  for (const [ox, oy] of [[120, 200], [-150, -100], [0, 300], [180, 0]]) {
    for (const scale of [2, 0.5, 1.07]) {
      const p = groundUnder(flatState, ox, oy);
      const r = zoomAt(flatState, scale, ox, oy, VIEW_H, flat);
      expect(r.distance).toBeCloseTo(flatState.distance / scale, 6);
      const seen = screenOf(r, p);
      expect(seen.x).toBeCloseTo(ox, 4);
      expect(seen.y).toBeCloseTo(oy, 4);
    }
  }
});

test('zoomAt about the view centre is a plain zoom', () => {
  expect(zoomAt(s, 2, 0, 0, 900, hf)).toEqual(zoom(s, 2, hf));
  expect(zoomAt(s, 0.7, 0, 0, 900, hf)).toEqual(zoom(s, 0.7, hf));
});

test('zoomAt at a distance limit leaves the target alone', () => {
  const near = clampState({ ...flatState, distance: LIMITS.minDistance }, flat);
  expect(zoomAt(near, 2, 150, 200, VIEW_H, flat)).toEqual(near);
  const far = clampState({ ...flatState, distance: LIMITS.maxDistance, tilt: rad(80) }, flat);
  expect(zoomAt(far, 0.5, 150, 200, VIEW_H, flat)).toEqual(far);
});

test('zoomAt on a point in the sky zooms about the centre', () => {
  // Low tilt: the top of the view is above the horizon.
  const low = clampState({ ...flatState, tilt: LIMITS.minTilt }, flat);
  expect(zoomAt(low, 2, 0, -VIEW_H / 2, VIEW_H, flat)).toEqual(zoom(low, 2, flat));
});

test('zoomAt with bad arguments is safe', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    expect(zoomAt(s, bad, 10, 10, 900, hf)).toEqual(s);
    expect(zoomAt(s, 2, bad, 10, 900, hf)).toEqual(zoom(s, 2, hf));
    expect(zoomAt(s, 2, 10, bad, 900, hf)).toEqual(zoom(s, 2, hf));
    expect(zoomAt(s, 2, 10, 10, bad, hf)).toEqual(zoom(s, 2, hf));
  }
  expect(zoomAt(s, 0, 10, 10, 900, hf)).toEqual(s);
  expect(zoomAt(s, 2, 10, 10, 0, hf)).toEqual(zoom(s, 2, hf));
  const rand = rng(7);
  for (let k = 0; k < 2000; k++) {
    const r = zoomAt(s, Math.exp((rand() * 2 - 1) * 4), (rand() * 2 - 1) * 2000, (rand() * 2 - 1) * 2000, 900, hf);
    expectValid(r);
  }
});

/** The terrain seen at (ox, oy) pixels from the view centre, found by marching the ray in 2 m steps; null for sky or off the map. */
function terrainUnder(c: CameraState, ox: number, oy: number, field: Heightfield): Vector3 | null {
  const ray = new Raycaster();
  ray.setFromCamera(new Vector2(ox / (VIEW_W / 2), -oy / (VIEW_H / 2)), viewCamera(c, field));
  const { origin, direction } = ray.ray;
  const above = (t: number) => {
    const p = origin.clone().addScaledVector(direction, t);
    return p.y - field.heightAt(p.x, p.z);
  };
  // The camera may stand outside the map: the ray can enter it later. Off the map there is no ground.
  let prev = 0;
  let entered = false;
  for (let t = 2; t < 80000; t += 2) {
    const p = origin.clone().addScaledVector(direction, t);
    if (!field.contains(p.x, p.z)) {
      if (entered) return null;
      prev = t;
      continue;
    }
    if (!entered && above(t) <= 0) {
      // Entered through the side of the block: the anchor is the edge point, unless the ray is
      // already below the lowest ground there (then it has missed the map).
      let lo = prev, hi = t;
      for (let k = 0; k < 40; k++) {
        const mid = (lo + hi) / 2;
        const q = origin.clone().addScaledVector(direction, mid);
        if (field.contains(q.x, q.z)) hi = mid; else lo = mid;
      }
      const edge = origin.clone().addScaledVector(direction, hi);
      return edge.y < field.meta.minElev ? null : edge;
    }
    entered = true;
    if (above(t) <= 0) {
      let lo = prev, hi = t;
      for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; if (above(mid) > 0) lo = mid; else hi = mid; }
      return origin.clone().addScaledVector(direction, hi);
    }
    prev = t;
  }
  return null;
}

/** Where a world point appears in a view of the real terrain, in pixels from the view centre (y down). */
function screenOn(c: CameraState, p: Vector3, field: Heightfield): { x: number; y: number } {
  const n = p.clone().project(viewCamera(c, field));
  return { x: n.x * VIEW_W / 2, y: -n.y * VIEW_H / 2 };
}

// Pixels over slopes well above and below the target, near and far, in two mountain views.
const PINCH_PIXELS: [number, number][] = [[0, -300], [0, 350], [-120, 200], [150, -150], [0, -380], [-180, 0], [100, 300], [160, 420]];
/**
 * Most a ground point under the fingers may move on screen during a pinch, in pixels. Achieved:
 * below 3e-8 px on every pixel and scale here (the target is solved for exactly; a level plane
 * through the target drifted up to 154 px).
 */
const PINCH_DRIFT_PX = 0.01;

test('zoomAt on real terrain: the ground under the fingers stays under them', () => {
  let offTarget = 0;
  for (const name of ['classic', 'zugspitze'] as const) {
    const start = presetState(name, hf);
    const targetY = targetPosition(start, hf).y;
    for (const [ox, oy] of PINCH_PIXELS) {
      const p = terrainUnder(start, ox, oy, hf);
      if (!p) continue; // sky or off the map
      if (Math.abs(p.y - targetY) > 300) offTarget++;
      for (const scale of [1.5, 1 / 1.5, 1.1]) {
        const r = zoomAt(start, scale, ox, oy, VIEW_H, hf);
        expect(r.tilt, `${name} (${ox}, ${oy}) x${scale}: tilt untouched`).toBe(start.tilt);
        const seen = screenOn(r, p, hf);
        const drift = Math.hypot(seen.x - ox, seen.y - oy);
        expect(drift, `${name} (${ox}, ${oy}) x${scale}: drift ${drift.toFixed(2)} px`).toBeLessThanOrEqual(PINCH_DRIFT_PX);
      }
    }
  }
  // The pixels really are on ground far above or below the target, where a level plane is wrong.
  expect(offTarget).toBeGreaterThanOrEqual(4);
});

test('zoomAt on a pixel that shows sky over real terrain zooms about the centre', () => {
  const low = clampState({ ...presetState('zugspitze', hf), tilt: LIMITS.minTilt + rad(2) }, hf);
  expect(terrainUnder(low, 0, -VIEW_H / 2 + 2, hf)).toBeNull();
  expect(zoomAt(low, 1.5, 0, -VIEW_H / 2 + 2, VIEW_H, hf)).toEqual(zoom(low, 1.5, hf));
});

// Targets near a map edge, looking in across it from a camera that stands outside the map.
const OUTSIDE_VIEWS: CameraState[] = [
  { tx: 0, tz: -hf.proj.sizeZ / 2 + 1000, distance: 5000, azimuth: rad(180), tilt: rad(30) },
  { tx: 0, tz: -hf.proj.sizeZ / 2 + 2000, distance: 8000, azimuth: rad(180), tilt: rad(25) },
  { tx: 0, tz: hf.proj.sizeZ / 2 - 1500, distance: 4000, azimuth: 0, tilt: rad(35) },
];
const OUTSIDE_PIXELS: [number, number][] = [[0, 200], [0, -200], [100, 300], [-150, 100], [0, 400], [120, -100]];

test('zoomAt with the camera outside the map: the ground under the fingers still stays under them', () => {
  let hits = 0;
  for (const v of OUTSIDE_VIEWS) {
    const start = clampState(v, hf);
    expect(start).toEqual(v); // a valid view as it is
    const eye = cameraPosition(start, hf);
    expect(hf.contains(eye.x, eye.z)).toBe(false);
    for (const [ox, oy] of OUTSIDE_PIXELS) {
      const p = terrainUnder(start, ox, oy, hf);
      if (!p) continue;
      hits++;
      for (const scale of [1.5, 1 / 1.5, 1.1]) {
        const r = zoomAt(start, scale, ox, oy, VIEW_H, hf);
        expect(r.tilt).toBe(start.tilt);
        const seen = screenOn(r, p, hf);
        const drift = Math.hypot(seen.x - ox, seen.y - oy);
        expect(drift, `view ${OUTSIDE_VIEWS.indexOf(v)} (${ox}, ${oy}) x${scale}: drift ${drift.toFixed(2)} px`).toBeLessThanOrEqual(PINCH_DRIFT_PX);
      }
    }
  }
  expect(hits).toBeGreaterThanOrEqual(12);
});

test('zoomAt on a ray that never enters the map zooms about the centre', () => {
  // Near the north-west corner, looking south from outside the map: far to the right of the view
  // (west) the line of sight heads off past the corner without ever crossing the map.
  const s0 = clampState({ tx: -hf.proj.sizeX / 2 + 100, tz: -hf.proj.sizeZ / 2 + 300, distance: 6000, azimuth: rad(180), tilt: rad(30) }, hf);
  const eye = cameraPosition(s0, hf);
  expect(hf.contains(eye.x, eye.z)).toBe(false);
  expect(terrainUnder(s0, 3000, 0, hf)).toBeNull();
  expect(zoomAt(s0, 1.5, 3000, 0, VIEW_H, hf)).toEqual(zoom(s0, 1.5, hf));
});

test('turning the view at a preset frames that preset for the new shape; anywhere else, or without a turn, the camera stays', () => {
  const up = 412 / 915, side = 915 / 412;
  // Classic has its own framing on its side: a turn takes the camera from one to the other, and back.
  expect(turnedPreset(presetState('classic', hf, up), hf, up, side)).toEqual(presetState('classic', hf, side));
  expect(turnedPreset(presetState('classic', hf, side), hf, side, up)).toEqual(presetState('classic', hf, up));
  // No turn (still upright, or still on its side): nothing to do.
  expect(turnedPreset(presetState('classic', hf, up), hf, up, 0.6)).toBeNull();
  expect(turnedPreset(presetState('classic', hf, side), hf, side, 1.5)).toBeNull();
  // A preset framed alike either way, or a view moved off the preset, stays where it is.
  expect(turnedPreset(presetState('zugspitze', hf, up), hf, up, side)).toBeNull();
  const moved = { ...presetState('classic', hf, up), azimuth: presetState('classic', hf, up).azimuth + 0.01 };
  expect(turnedPreset(moved, hf, up, side)).toBeNull();
  // The framing on its side is the preset only on its side: turned upright from it, but not turned to it from upright.
  expect(turnedPreset(presetState('classic', hf, side), hf, up, side)).toBeNull();
});
