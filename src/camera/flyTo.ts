/**
 * Camera motion over frames: the eased fly-to between two views, and the one motion at a time an
 * app runs (a flight, or the glide after a gesture). Starting a motion stops the one before it.
 */
import type { App } from '../app';
import { clampState, LIMITS, type CameraState } from './mapCamera';

/** Duration of a long flight, milliseconds. */
export const FLY_MS = 1200;
/** Shortest flight, as a share of FLY_MS, for moves that hardly change the view. */
const MIN_SHARE = 0.4;
/** At the middle of a flight the camera is at least this many times the distance travelled away from the ground. */
const ARC = 1;

const TWO_PI = 2 * Math.PI;

/** Signed turn from angle a to angle b the short way round, in [-π, π). */
function shortTurn(a: number, b: number): number {
  const d = (((b - a) % TWO_PI) + TWO_PI) % TWO_PI;
  return d >= Math.PI ? d - TWO_PI : d;
}

/** Wraps an angle into [0, 2π). */
function wrap(a: number): number {
  const r = ((a % TWO_PI) + TWO_PI) % TWO_PI;
  return r >= TWO_PI ? 0 : r;
}

/** Smooth start and end (cubic ease in and out). */
function ease(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

/**
 * The view a share t of the way from a to b, eased: slow at both ends. The target moves in a
 * straight line, distance changes by a constant ratio, azimuth turns the short way round. A long
 * flight also rises in the middle (zoom out, travel, zoom in) so that it passes over the mountains
 * between the two views rather than through them. t = 0 gives a, t = 1 gives b, exactly.
 */
export function interpolate(a: CameraState, b: CameraState, t: number): CameraState {
  if (!(t > 0)) return { ...a };
  if (t >= 1) return { ...b };
  const e = ease(t);
  const lerp = (x: number, y: number) => x + (y - x) * e;
  const straight = (d: number) => a.distance * (b.distance / a.distance) ** d;
  const travel = Math.hypot(b.tx - a.tx, b.tz - a.tz);
  const rise = Math.max(0, ARC * travel - straight(0.5));
  return {
    tx: lerp(a.tx, b.tx),
    tz: lerp(a.tz, b.tz),
    distance: straight(e) + rise * 4 * e * (1 - e),
    azimuth: wrap(a.azimuth + shortTurn(a.azimuth, b.azimuth) * e),
    tilt: lerp(a.tilt, b.tilt),
  };
}

/** How long a flight from a to b takes: FLY_MS for a big change of view, down to 40% of it for a small one. */
export function flightDuration(a: CameraState, b: CameraState): number {
  const size = Math.max(
    Math.hypot(b.tx - a.tx, b.tz - a.tz) / Math.max(a.distance, b.distance),
    Math.abs(shortTurn(a.azimuth, b.azimuth)) / Math.PI,
    Math.abs(Math.log(b.distance / a.distance)) / Math.log(4),
    Math.abs(b.tilt - a.tilt) / ((LIMITS.maxTilt - LIMITS.minTilt) / 2),
  );
  const share = Number.isFinite(size) ? Math.min(1, MIN_SHARE + (1 - MIN_SHARE) * size) : 1;
  return FLY_MS * share;
}

interface Motion { finish(): void; owner: unknown }
const motions = new WeakMap<App, Motion>();
const flights = new WeakMap<App, number>();

/** How many flights (jumps in still mode included) have been started on the app. */
export function flightsStarted(app: App): number {
  return flights.get(app) ?? 0;
}

/**
 * Runs step before every frame with the seconds since the previous step (0 on the first) until it
 * returns false or the motion is stopped. Stops the app's motion before it. Resolves when it ends.
 * owner, if given, lets stopMotion stop this motion only for whoever started it.
 */
export function animate(app: App, step: (dtSeconds: number) => boolean, owner?: unknown): Promise<void> {
  stopMotion(app);
  return new Promise((resolve) => {
    let first = true;
    let unsubscribe = () => {};
    const motion: Motion = {
      owner,
      finish: () => {
        unsubscribe();
        if (motions.get(app) === motion) motions.delete(app);
        resolve();
      },
    };
    motions.set(app, motion);
    unsubscribe = app.onFrame((dt) => {
      const more = step(first ? 0 : dt);
      first = false;
      if (!more) motion.finish();
    });
  });
}

/** Stops the app's current motion where it is, if there is one (and, with owner, only if it is that owner's). */
export function stopMotion(app: App, owner?: unknown): void {
  const m = motions.get(app);
  if (m && (owner === undefined || m.owner === owner)) m.finish();
}

/** True while a flight or a glide is moving the camera. */
export function isMoving(app: App): boolean {
  return motions.has(app);
}

/**
 * Flies the camera to a view over ms milliseconds (by default FLY_MS, shorter for small moves) and
 * resolves on arrival, or when something else stops it: a new gesture or another flight. The goal
 * is clamped into the valid range, and so is every step on the way. In still mode it jumps.
 */
export function flyTo(app: App, to: CameraState, ms?: number): Promise<void> {
  flights.set(app, flightsStarted(app) + 1);
  const goal = clampState(to, app.hf);
  const from = app.camera;
  const duration = (ms ?? flightDuration(from, goal)) / 1000;
  if (app.still || !(duration > 0)) {
    stopMotion(app);
    app.setCamera(goal);
    return Promise.resolve();
  }
  let elapsed = 0;
  return animate(app, (dt) => {
    elapsed += dt;
    // A hair under 1 counts as there, so frame times that add up to the duration end it.
    const arrived = elapsed >= duration * (1 - 1e-9);
    app.setCamera(arrived ? goal : interpolate(from, goal, elapsed / duration));
    return !arrived;
  });
}
