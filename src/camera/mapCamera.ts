/**
 * Map camera state and the maths of touch gestures. Pure maths, no rendering or DOM imports:
 * input handling feeds gestures in, the renderer reads camera and target positions out.
 *
 * Geometry: the camera orbits a ground target. With azimuth a (direction the camera looks,
 * 0 = north, clockwise) and tilt t (elevation of the camera above the horizon, seen from the
 * target), the camera sits at target + distance * (-sin a * cos t, sin t, cos a * cos t) in world
 * axes (x east, y up, z south).
 */
import type { Heightfield } from '../geo/heightfield';

export interface CameraState { tx: number; tz: number; distance: number; azimuth: number; tilt: number }

export const LIMITS = { minDistance: 250, maxDistance: 32000, minTilt: 12 * Math.PI / 180, maxTilt: 88 * Math.PI / 180, minClearance: 40 };

/** Vertical field of view of the camera, degrees. */
export const FOV_DEG = 32;

export type PresetName = 'overview' | 'classic' | 'zugspitze' | 'farchant';

export const PRESETS: Record<PresetName, { lat: number; lon: number; distance: number; azimuthDeg: number; tiltDeg: number }> = {
  overview:  { lat: 47.470, lon: 11.060, distance: 16000, azimuthDeg: 190, tiltDeg: 35 },
  classic:   { lat: 47.456, lon: 11.064, distance: 4500,  azimuthDeg: 200, tiltDeg: 28 },
  zugspitze: { lat: 47.418, lon: 10.985, distance: 5500,  azimuthDeg: 150, tiltDeg: 30 },
  farchant:  { lat: 47.528, lon: 11.110, distance: 3500,  azimuthDeg: 215, tiltDeg: 32 } };

const DEG = Math.PI / 180;
const TWO_PI = 2 * Math.PI;
const TAN_HALF_FOV = Math.tan(FOV_DEG * DEG / 2);
/** Clearance search steps: tilt rises by this much at a time, then distance grows by this factor. */
const TILT_STEP = 0.5 * DEG;
const DISTANCE_STEP = 1.02;

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Wraps an angle into [0, 2π); leaves angles already in range bit-for-bit unchanged. */
function wrapAngle(a: number): number {
  let r = a % TWO_PI;
  if (r < 0) r += TWO_PI;
  return r >= TWO_PI ? 0 : r;
}

/** The camera state for a named preset, exactly as defined (not clamped). */
export function presetState(name: PresetName, hf: Heightfield): CameraState {
  const p = PRESETS[name];
  const t = hf.proj.toWorld(p.lat, p.lon);
  return { tx: t.x, tz: t.z, distance: p.distance, azimuth: p.azimuthDeg * DEG, tilt: p.tiltDeg * DEG };
}

/** World position of the target: the ground point the camera looks at. */
export function targetPosition(s: CameraState, hf: Heightfield): { x: number; y: number; z: number } {
  return { x: s.tx, y: hf.heightAt(s.tx, s.tz), z: s.tz };
}

/** World position of the camera, behind and above the target along the azimuth. */
export function cameraPosition(s: CameraState, hf: Heightfield): { x: number; y: number; z: number } {
  const t = targetPosition(s, hf);
  const horiz = s.distance * Math.cos(s.tilt);
  return {
    x: t.x - horiz * Math.sin(s.azimuth),
    y: t.y + s.distance * Math.sin(s.tilt),
    z: t.z + horiz * Math.cos(s.azimuth),
  };
}

function clearance(s: CameraState, hf: Heightfield): number {
  const c = cameraPosition(s, hf);
  return c.y - hf.heightAt(c.x, c.z);
}

/**
 * Brings any state into the valid range: non-finite fields take the overview preset's values,
 * the target stays inside the map, distance and tilt inside LIMITS, azimuth in [0, 2π). Then,
 * while the camera is less than minClearance above the terrain under it, tilt is raised and,
 * once tilt is at its maximum, distance. Idempotent.
 */
export function clampState(s: CameraState, hf: Heightfield): CameraState {
  const o = presetState('overview', hf);
  const pick = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);
  const hx = hf.proj.sizeX / 2;
  const hz = hf.proj.sizeZ / 2;
  const r: CameraState = {
    tx: clamp(pick(s.tx, o.tx), -hx, hx),
    tz: clamp(pick(s.tz, o.tz), -hz, hz),
    distance: clamp(pick(s.distance, o.distance), LIMITS.minDistance, LIMITS.maxDistance),
    azimuth: wrapAngle(pick(s.azimuth, o.azimuth)),
    tilt: clamp(pick(s.tilt, o.tilt), LIMITS.minTilt, LIMITS.maxTilt),
  };
  // Each step strictly raises tilt or distance towards its maximum, so the loop ends.
  while (clearance(r, hf) < LIMITS.minClearance) {
    if (r.tilt < LIMITS.maxTilt) r.tilt = Math.min(r.tilt + TILT_STEP, LIMITS.maxTilt);
    else if (r.distance < LIMITS.maxDistance) r.distance = Math.min(r.distance * DISTANCE_STEP, LIMITS.maxDistance);
    else break;
  }
  return r;
}

/**
 * Moves the target so the ground follows the finger. A full-height drag moves the target by the
 * ground distance the view spans vertically at the target (the view height across the line of
 * sight, stretched by 1 / sin(tilt) along the ground); sideways drags use the unstretched span.
 */
export function pan(s: CameraState, dxPx: number, dyPx: number, viewportH: number, hf: Heightfield): CameraState {
  const c = clampState(s, hf);
  if (!Number.isFinite(dxPx) || !Number.isFinite(dyPx) || !Number.isFinite(viewportH) || viewportH <= 0) return c;
  const spanAcross = 2 * c.distance * TAN_HALF_FOV;
  // Limit the move to the map's size so huge drags reach the edge instead of overflowing.
  const maxMove = hf.proj.sizeX + hf.proj.sizeZ;
  const right = clamp((dxPx / viewportH) * spanAcross, -maxMove, maxMove);
  const forward = clamp((dyPx / viewportH) * spanAcross / Math.sin(c.tilt), -maxMove, maxMove);
  // Forward on the ground is the look direction (sin a, -cos a); right is (cos a, sin a).
  // Finger down moves the target forward; finger right moves it to the left.
  const sa = Math.sin(c.azimuth);
  const ca = Math.cos(c.azimuth);
  return clampState({ ...c, tx: c.tx + forward * sa - right * ca, tz: c.tz - forward * ca - right * sa }, hf);
}

/** Divides the distance by scale: scale > 1 zooms in, scale < 1 zooms out. */
export function zoom(s: CameraState, scale: number, hf: Heightfield): CameraState {
  const c = clampState(s, hf);
  if (!Number.isFinite(scale) || scale <= 0) return c;
  return clampState({ ...c, distance: clamp(c.distance / scale, LIMITS.minDistance, LIMITS.maxDistance) }, hf);
}

/** Turns the view by dAngle radians (positive turns the look direction clockwise). */
export function rotate(s: CameraState, dAngle: number, hf: Heightfield): CameraState {
  const c = clampState(s, hf);
  if (!Number.isFinite(dAngle)) return c;
  return clampState({ ...c, azimuth: c.azimuth + dAngle }, hf);
}

/**
 * Changes the tilt with a vertical drag: a finger moving up lowers the camera towards the horizon,
 * and a full-height drag sweeps the whole tilt range.
 */
export function tiltBy(s: CameraState, dyPx: number, viewportH: number, hf: Heightfield): CameraState {
  const c = clampState(s, hf);
  if (!Number.isFinite(dyPx) || !Number.isFinite(viewportH) || viewportH <= 0) return c;
  const dTilt = (dyPx / viewportH) * (LIMITS.maxTilt - LIMITS.minTilt);
  return clampState({ ...c, tilt: clamp(c.tilt + dTilt, LIMITS.minTilt, LIMITS.maxTilt) }, hf);
}

/**
 * Zooms by scale about a point on the screen, (ox, oy) pixels from the view centre (y down) in a
 * view viewportH pixels high: the ground seen at that point stays at that point. Zooming moves the
 * camera along its line of sight, which scales the view about the target; the target then moves
 * by the same share of the way from the target to the ground point under (ox, oy), found where the
 * line of sight through the point meets the level plane through the target. A point that shows
 * sky zooms about the centre.
 */
export function zoomAt(s: CameraState, scale: number, ox: number, oy: number, viewportH: number, hf: Heightfield): CameraState {
  const c = clampState(s, hf);
  const z = zoom(c, scale, hf);
  if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(viewportH) || viewportH <= 0) return z;
  if ((ox === 0 && oy === 0) || z.distance === c.distance) return z;
  // The ray through the point in camera axes: right u, up v, along the line of sight 1.
  const u = (2 * ox / viewportH) * TAN_HALF_FOV;
  const v = (-2 * oy / viewportH) * TAN_HALF_FOV;
  const st = Math.sin(c.tilt);
  const ct = Math.cos(c.tilt);
  // The ray falls by (st - v ct) per unit along it; the camera is distance * st above the plane.
  const fall = st - v * ct;
  if (fall <= 1e-6) return z;
  const along = (c.distance * st) / fall;
  // Ground point relative to the target, along the look direction on the ground and to its right.
  const forward = -c.distance * ct + along * (v * st + ct);
  const right = along * u;
  // Zooming by k moves the ground point's offset from the target to offset / k: move the target
  // by offset * (1 - 1 / k) to bring it back. k is the zoom actually made, after the limits.
  const share = 1 - z.distance / c.distance;
  const sa = Math.sin(c.azimuth);
  const ca = Math.cos(c.azimuth);
  const dx = (forward * sa + right * ca) * share;
  const dz = (-forward * ca + right * sa) * share;
  return clampState({ ...z, tx: z.tx + dx, tz: z.tz + dz }, hf);
}
