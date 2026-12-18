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

/**
 * Preset views. overview looks south-west from far above the Loisach valley over the whole map: the
 * Loisach valley from Farchant, the Garmisch basin, the Eibsee, the Zugspitze and the Wetterstein,
 * with the sky over the cut edges of the map block. The others show no edge of the map in either
 * orientation: classic looks south-south-west from above the Hausberg over the Kreuzeck woods and
 * the slopes below the Osterfelderkopf (its target) up to the Alpspitze face and the Wetterstein
 * crest against the sky (framed so the Alpspitze's summit and its label stand clear of the top edge and the controls
 * in both orientations); zugspitze looks north-east from high south-west of the Zugspitzplatt, over
 * the Platt to the summit (its target) and the valleys beyond; farchant looks south-south-west from
 * low over the valley between Oberau and Farchant, past the wooded slopes west of the valley, along
 * it to Garmisch and the Wetterstein behind, with the sky over them.
 */
export const PRESETS: Record<PresetName, { lat: number; lon: number; distance: number; azimuthDeg: number; tiltDeg: number;
  /** Where the view on its side (aspect over 1) differs: its target and distance. */
  landscape?: { lat: number; lon: number; distance: number } }> = {
  overview:  { lat: 47.48673, lon: 11.05413, distance: 26000, azimuthDeg: 212, tiltDeg: 32 },
  classic:   { lat: 47.44277, lon: 11.05613, distance: 3800,  azimuthDeg: 194.5, tiltDeg: 12,
    // On its side the view is lower and the trees reach less far (TREE_MIN_PX of a lower picture): 300 m nearer and
    // 150 m back, so the Kreuzeck woods in front are within the trees' reach and the Alpspitze still under the top.
    landscape: { lat: 47.441477, lon: 11.055581, distance: 3500 } },
  zugspitze: { lat: 47.42122, lon: 10.98632, distance: 5000,  azimuthDeg: 32,  tiltDeg: 32 },
  farchant:  { lat: 47.510,   lon: 11.085,   distance: 5500,  azimuthDeg: 204, tiltDeg: 12 } };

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

/**
 * The camera state for a named preset, exactly as defined (not clamped): for a view of this aspect (width / height),
 * its landscape framing where it has one and the view is wider than high; by default upright.
 */
export function presetState(name: PresetName, hf: Heightfield, aspect = 0): CameraState {
  const p = PRESETS[name];
  const at = aspect > 1 && p.landscape ? p.landscape : p;
  const t = hf.proj.toWorld(at.lat, at.lon);
  return { tx: t.x, tz: t.z, distance: at.distance, azimuth: p.azimuthDeg * DEG, tilt: p.tiltDeg * DEG };
}

/** True when two views are the same to within a millimetre and a milliradian. */
export function sameView(a: CameraState, b: CameraState): boolean {
  const turn = Math.abs(a.azimuth - b.azimuth) % TWO_PI;
  return Math.abs(a.tx - b.tx) < 1e-3 && Math.abs(a.tz - b.tz) < 1e-3 && Math.abs(a.distance - b.distance) < 1e-3
    && Math.min(turn, TWO_PI - turn) < 1e-3 && Math.abs(a.tilt - b.tilt) < 1e-3;
}

/**
 * When the view turns between upright and on its side (aspect from, to) while the camera is at a preset framed for
 * the shape before, and the preset is framed differently for the new shape: that framing. Otherwise null.
 */
export function turnedPreset(s: CameraState, hf: Heightfield, from: number, to: number): CameraState | null {
  if ((from > 1) === (to > 1)) return null;
  for (const name of Object.keys(PRESETS) as PresetName[]) {
    if (!PRESETS[name].landscape || !sameView(s, presetState(name, hf, from))) continue;
    return presetState(name, hf, to);
  }
  return null;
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
 * view viewportH pixels high: the terrain seen at that point stays at that point. The ground point
 * is found by marching the line of sight through the pixel over the heightfield, about one cell
 * at a time, then bisecting. The new target is then chosen so that, at the new distance, the same
 * line of sight through the same pixel meets that ground point again; as the target's height
 * follows the terrain under it, the nearest such target is searched for outwards from where a
 * target at its old height would be, then bisected. A pixel that shows sky or lands off the map
 * zooms about the centre.
 */
export function zoomAt(s: CameraState, scale: number, ox: number, oy: number, viewportH: number, hf: Heightfield): CameraState {
  const c = clampState(s, hf);
  const z = zoom(c, scale, hf);
  if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(viewportH) || viewportH <= 0) return z;
  if ((ox === 0 && oy === 0) || z.distance === c.distance) return z;
  // The line of sight through the pixel, in world axes: right u, up v, ahead 1 in camera axes.
  const u = (2 * ox / viewportH) * TAN_HALF_FOV;
  const v = (-2 * oy / viewportH) * TAN_HALF_FOV;
  const sa = Math.sin(c.azimuth), ca = Math.cos(c.azimuth);
  const st = Math.sin(c.tilt), ct = Math.cos(c.tilt);
  const len = Math.hypot(1, u, v);
  const rx = (u * ca + v * st * sa + ct * sa) / len;
  const ry = (v * ct - st) / len;
  const rz = (u * sa - v * st * ca - ct * ca) / len;
  if (ry >= -1e-6) return z; // at or above the horizon
  const e = cameraPosition(c, hf);
  const t = hitDistance(e, rx, ry, rz, hf);
  if (t === null) return z;
  const px = e.x + t * rx, py = e.y + t * ry, pz = e.z + t * rz;
  // The camera sits at target + d * back, back = (-sa ct, st, ca ct) pointing from the target to
  // the camera. The new camera must see p at some distance lambda along the same line of sight:
  // target = p - lambda * r - d * back, and the target's height must be the terrain's under it.
  const d = z.distance;
  const bx = -sa * ct, by = st, bz = ca * ct;
  const tx = (lambda: number) => px - lambda * rx - d * bx;
  const tz = (lambda: number) => pz - lambda * rz - d * bz;
  const miss = (lambda: number) => hf.heightAt(tx(lambda), tz(lambda)) - (py - lambda * ry - d * by);
  // Start where a target at its old height would be (the view scaled about p), then look for
  // the nearest lambda either side at which the target lands on the terrain: step outwards, a
  // cell at a time at first and then in growing steps, until the miss changes sign; then bisect.
  const cell = hf.meta.mPerPx;
  const l0 = t * (z.distance / c.distance);
  const f0 = miss(l0);
  let best = l0;
  if (f0 !== 0) {
    // Miss at the far end of the last step on each side: ahead (larger lambda) and back.
    let near = 0, fAhead = f0, fBack = f0;
    for (let k = 0; k < ROOT_SEARCH_STEPS; k++) {
      const far = near + Math.max(cell, near * 0.15);
      const fa = miss(l0 + far);
      if (Math.sign(fa) !== Math.sign(fAhead)) { best = bisectRoot(miss, l0 + near, fAhead, l0 + far); break; }
      fAhead = fa;
      if (l0 - far > 0) {
        const fb = miss(l0 - far);
        if (Math.sign(fb) !== Math.sign(fBack)) { best = bisectRoot(miss, l0 - near, fBack, l0 - far); break; }
        fBack = fb;
      }
      near = far;
    }
  }
  return clampState({ ...z, tx: tx(best), tz: tz(best) }, hf);
}

/** In zoomAt, how many steps either side of the first guess to look for the new target. */
const ROOT_SEARCH_STEPS = 64;
/** Bisection steps for the new target: a step / 2^30. */
const ROOT_BISECT_STEPS = 30;

/** A root of f between a (where f is fa) and b, where f has the other sign or is 0. */
function bisectRoot(f: (x: number) => number, a: number, fa: number, b: number): number {
  let lo = a, hi = b, flo = fa;
  for (let i = 0; i < ROOT_BISECT_STEPS; i++) {
    const mid = (lo + hi) / 2;
    const fm = f(mid);
    if (Math.sign(fm) === Math.sign(flo)) { lo = mid; flo = fm; } else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Bisection steps once the march has crossed the terrain: a cell / 2^24. */
const BISECT_STEPS = 24;

/**
 * Distance along the unit ray from e with direction r to where it first meets the terrain, or null
 * if it never does. The ray is first clipped to the map's footprint (the camera may stand outside
 * it) and to the heights the terrain spans; within that stretch it steps about one cell at a time,
 * then bisects.
 */
function hitDistance(e: { x: number; y: number; z: number }, rx: number, ry: number, rz: number, hf: Heightfield): number | null {
  const hx = hf.proj.sizeX / 2;
  const hz = hf.proj.sizeZ / 2;
  // Where the ray is over the map: the overlap of its spans between the x edges and the z edges.
  let from = 0;
  let to = Infinity;
  for (let axis = 0; axis < 2; axis++) {
    const o = axis === 0 ? e.x : e.z;
    const r = axis === 0 ? rx : rz;
    const h = axis === 0 ? hx : hz;
    if (r === 0) {
      if (o < -h || o > h) return null;
      continue;
    }
    const t1 = (-h - o) / r;
    const t2 = (h - o) / r;
    from = Math.max(from, Math.min(t1, t2));
    to = Math.min(to, Math.max(t1, t2));
  }
  // Nothing to hit above the highest ground or below the lowest.
  if (e.y > hf.meta.maxElev) from = Math.max(from, (e.y - hf.meta.maxElev) / -ry);
  to = Math.min(to, (e.y - hf.meta.minElev) / -ry);
  if (!(from <= to)) return null;
  const above = (t: number) => e.y + t * ry - hf.heightAt(e.x + t * rx, e.z + t * rz);
  if (above(from) <= 0) return from; // enters the map below the ground: it meets the side of the block
  const step = hf.meta.mPerPx;
  for (let prev = from; prev < to; prev += step) {
    const t = Math.min(prev + step, to);
    if (above(t) <= 0) {
      let lo = prev, hi = t;
      for (let k = 0; k < BISECT_STEPS; k++) {
        const mid = (lo + hi) / 2;
        if (above(mid) > 0) lo = mid; else hi = mid;
      }
      return (lo + hi) / 2;
    }
  }
  return null;
}
