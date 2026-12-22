/**
 * Touch and mouse navigation on the map canvas, with Pointer Events. One finger pans; two fingers
 * zoom by their change in spacing (about their midpoint), turn by their change in angle and tilt
 * by the vertical movement of their midpoint, all at once. A mouse drag pans, the wheel zooms
 * about the pointer, a right-button drag turns and tilts.
 *
 * Input is applied once per frame: pointer moves only record where the fingers are, and the
 * gesture is worked out from the last applied positions on the next frame (or at once when a
 * finger lands or lifts, so every change in the number of fingers starts from where they are
 * and nothing jumps). A pan or pinch that ends while moving glides on briefly (not in still mode).
 *
 * With two fingers down, the moves of one touch event (the same event time) are applied together. A busy browser can
 * hand them to the page with a frame between them (Chrome does, under load); applied half-moved, a tilt would pinch and
 * turn about a moved midpoint, and the halves would not cancel. So a frame holds back the moves of the latest touch
 * event if they came since the last frame, and the next frame (or a later event, a finger landing or lifting) applies
 * them: one frame late at most. A finger held still sends no moves, so nothing waits for it. The event's touchmove
 * cannot tell when its moves are all in: where Chrome splits them, each half comes with a touchmove of its own.
 *
 * A flight started while fingers are on the map (a preset tapped with another finger) wins: from
 * then on that gesture's movement is ignored, during the flight and after it has landed, until
 * every finger has lifted, and lifting them does not glide (which would stop the flight). On a
 * slow device the flight can land before the last move of the gesture is applied; that move
 * must not pan the camera off the place it flew to. The next touch starts afresh.
 *
 * A tap is one finger (or the mouse's main button) down and up again within TAP.px of where it landed and within
 * TAP.ms, with no other finger down meanwhile and nothing moving the map when it landed (a tap that stops a glide or a
 * flight only stops it). It is reported where the finger lifted (what it moved panned the map with it), and it never
 * glides.
 */
import type { App } from '../app';
import { animate, flightsStarted, isMoving, stopMotion } from './flyTo';
import { pan, rotate, tiltBy, zoomAt, type CameraState } from './mapCamera';

/** Below this spacing, in pixels, two fingers are too close to measure a zoom or a turn from. */
const MIN_SPACING = 16;
/** Glide: speed falls by e every GLIDE_TAU seconds, and the glide ends after GLIDE_END seconds. */
const GLIDE_TAU = 0.1;
const GLIDE_END = 0.4;
/** Release speed is measured over the last VELOCITY_WINDOW milliseconds of movement. */
const VELOCITY_WINDOW = 100;
/** Slowest release that glides, and the fastest a glide starts at: pixels per second for a pan, e-folds per second for a zoom. */
const MIN_PAN_SPEED = 60;
const MAX_PAN_SPEED = 4000;
const MIN_ZOOM_RATE = 0.25;
const MAX_ZOOM_RATE = 3;
/** Mouse wheel: e-folds of zoom per pixel of wheel travel. */
const WHEEL_ZOOM = 0.002;
/** A tap: down and up within this many pixels and milliseconds. */
export const TAP = { px: 8, ms: 400 } as const;

/** Where a finger is (x, y), where it was last applied (ax, ay), its latest move's event time (t), where it was before that move (px, py). */
interface Finger { x: number; y: number; ax: number; ay: number; t: number; px: number; py: number }
/** Movement applied in one go, from time t0 to t1 (event times, ms): pan pixels and zoom e-folds. */
interface Sample { t0: number; t1: number; dx: number; dy: number; dz: number }

/** Spacing, angle and midpoint of a pair of points. */
function pair(ax: number, ay: number, bx: number, by: number) {
  return { spacing: Math.hypot(bx - ax, by - ay), angle: Math.atan2(by - ay, bx - ax), mx: (ax + bx) / 2, my: (ay + by) / 2 };
}

/** Signed difference between two angles, in (-π, π]. */
function turn(from: number, to: number): number {
  let d = to - from;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d <= -Math.PI) d += 2 * Math.PI;
  return d;
}

const clampAbs = (v: number, max: number) => Math.max(-max, Math.min(max, v));

/**
 * Starts touch and mouse navigation on el, the element that shows the map; onTap is told of taps (client coordinates).
 * Returns a function that ends it.
 */
export function attachGestures(el: HTMLElement, app: App, opts: { onTap?: (clientX: number, clientY: number) => void } = {}): () => void {
  const fingers = new Map<number, Finger>();
  let orbit = false; // mouse right-button drag: turn and tilt
  let pending = false; // fingers moved since the gesture was last applied
  let raf = 0;
  let appliedTime = 0; // event time of the last movement applied
  let eventTime = 0; // event time of the latest movement
  let groupTime = -Infinity; // event time of the latest touch event's moves (one event moves several fingers)
  let groupHeldIn: number | null = null; // the frame that held that event's moves back (null: none yet)
  let beforeGroup = 0; // event time of the movement before that event
  let frameCount = 0; // frames counted where the browser has no document.timeline
  let samples: Sample[] = [];
  let pinchCentre = { ox: 0, oy: 0 };
  let flightsSeen = 0; // flights started on the app, as of the last time the fingers were applied
  let flewDuringGesture = false;
  const glideOwner = {}; // marks this gesture's glides, so detaching stops them and nothing else
  // The finger that may be tapping: where and when it landed (null: this gesture is no tap).
  let tap: { id: number; x: number; y: number; t: number } | null = null;

  const reanchor = () => { for (const f of fingers.values()) { f.ax = f.x; f.ay = f.y; } };

  /**
   * True, after dropping the fingers' movement so far, if a flight has started or is flying, or
   * has flown since this gesture began.
   */
  function yieldToFlight(): boolean {
    const started = flightsStarted(app);
    if (!flewDuringGesture && started === flightsSeen && !isMoving(app)) return false;
    flightsSeen = started;
    flewDuringGesture = true;
    pending = false;
    samples = [];
    reanchor();
    return true;
  }

  const local = (e: { clientX: number; clientY: number }) => {
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  /** The frame being drawn: every callback of one frame sees the same document.timeline time. */
  const frameNow = (): number => {
    const t = typeof document === 'undefined' ? null : document.timeline?.currentTime;
    return typeof t === 'number' ? t : ++frameCount;
  };

  /**
   * Applies the movement since the last call to the camera. In a frame (`frame`: the frame's time), with two fingers
   * down, the latest touch event's moves wait for the next frame if they came since the last one (see the note above);
   * called on a finger landing or lifting (no frame), everything so far is applied.
   */
  function apply(frame?: number): void {
    if (raf !== 0) { cancelAnimationFrame(raf); raf = 0; }
    if (fingers.size > 0 && yieldToFlight()) return;
    if (!pending) return;
    // The latest touch event's moves wait if they came since the last frame (held in no frame yet, or in this one).
    const unapplied = (f: Finger) => f.t === groupTime && (f.x !== f.ax || f.y !== f.ay);
    const hold = frame !== undefined && fingers.size > 1 && (groupHeldIn === null || groupHeldIn === frame)
      && [...fingers.values()].some(unapplied);
    // Where each finger is applied to: before the held event's move, if held and not yet applied.
    const at = (f: Finger) => (hold && unapplied(f) ? { x: f.px, y: f.py } : { x: f.x, y: f.y });
    if (hold) {
      groupHeldIn = frame;
      // The next frame applies them, and draws them: the app is asked for that frame now. A map at rest draws only when
      // asked, and a frame that applied nothing (all held) would ask for none, so the held moves would be applied
      // outside its tick and drawn a frame later still, every other frame.
      app.requestFrame();
      raf = requestAnimationFrame((t) => { raf = 0; apply(t); });
      if ([...fingers.values()].every((f) => at(f).x === f.ax && at(f).y === f.ay)) return;
    }
    pending = hold;
    const w = el.clientWidth;
    const h = el.clientHeight;
    const hf = app.hf;
    const [fa, fb] = fingers.values();
    const a = fa && { ...at(fa), ax: fa.ax, ay: fa.ay };
    const b = fb && { ...at(fb), ax: fb.ax, ay: fb.ay };
    let s: CameraState = app.camera;
    const until = hold ? beforeGroup : eventTime;
    const sample: Sample = { t0: appliedTime, t1: until, dx: 0, dy: 0, dz: 0 };
    if (a && !b) {
      const dx = a.x - a.ax;
      const dy = a.y - a.ay;
      if (orbit) {
        s = tiltBy(rotate(s, (-dx / w) * Math.PI, hf), dy, h, hf);
      } else {
        s = pan(s, dx, dy, h, hf);
        sample.dx = dx;
        sample.dy = dy;
      }
    } else if (a && b) {
      const before = pair(a.ax, a.ay, b.ax, b.ay);
      const after = pair(a.x, a.y, b.x, b.y);
      if (before.spacing >= MIN_SPACING && after.spacing >= MIN_SPACING) {
        const scale = after.spacing / before.spacing;
        pinchCentre = { ox: after.mx - w / 2, oy: after.my - h / 2 };
        s = zoomAt(s, scale, pinchCentre.ox, pinchCentre.oy, h, hf);
        // The map turns with the fingers: a clockwise twist turns the view anticlockwise.
        s = rotate(s, -turn(before.angle, after.angle), hf);
        sample.dz = Math.log(scale);
      }
      s = tiltBy(s, after.my - before.my, h, hf);
    }
    for (const f of fingers.values()) {
      const p = at(f);
      f.ax = p.x;
      f.ay = p.y;
    }
    appliedTime = until;
    samples = samples.filter((x) => x.t1 > eventTime - VELOCITY_WINDOW);
    samples.push(sample);
    app.setCamera(s);
  }

  /** Starts a glide at the speed the fingers had when they lifted at time t (event time, ms). */
  function glide(t: number): void {
    const start = t - VELOCITY_WINDOW;
    let dx = 0, dy = 0, dz = 0, from = t;
    for (const x of samples) {
      if (x.t1 <= start) continue;
      // Only the part of a sample inside the window counts, as if it moved evenly.
      const share = x.t0 >= start || x.t1 <= x.t0 ? 1 : (x.t1 - start) / (x.t1 - x.t0);
      dx += x.dx * share; dy += x.dy * share; dz += x.dz * share;
      from = Math.min(from, Math.max(x.t0, start));
    }
    samples = [];
    const span = Math.max(t - from, 8) / 1000;
    const speed = Math.hypot(dx, dy) / span;
    // Capped in size, keeping its direction.
    const panShare = speed < MIN_PAN_SPEED ? 0 : Math.min(speed, MAX_PAN_SPEED) / speed;
    const vx = (dx / span) * panShare;
    const vy = (dy / span) * panShare;
    let vz = clampAbs(dz / span, MAX_ZOOM_RATE);
    if (Math.abs(vz) < MIN_ZOOM_RATE) vz = 0;
    if (app.still || (vx === 0 && vy === 0 && vz === 0)) return;
    const { ox, oy } = pinchCentre;
    let elapsed = 0;
    void animate(app, (dt) => {
      const next = Math.min(elapsed + dt, GLIDE_END);
      // Distance covered between elapsed and next at a speed decaying as exp(-time / GLIDE_TAU).
      const k = GLIDE_TAU * (Math.exp(-elapsed / GLIDE_TAU) - Math.exp(-next / GLIDE_TAU));
      elapsed = next;
      const h = el.clientHeight;
      let s = app.camera;
      if (vx !== 0 || vy !== 0) s = pan(s, vx * k, vy * k, h, app.hf);
      if (vz !== 0) s = zoomAt(s, Math.exp(vz * k), ox, oy, h, app.hf);
      app.setCamera(s);
      return elapsed < GLIDE_END;
    }, glideOwner);
  }

  function onDown(e: PointerEvent): void {
    const mouse = e.pointerType === 'mouse';
    if (mouse && (fingers.size > 0 || (e.button !== 0 && e.button !== 2))) return;
    e.preventDefault();
    const moving = isMoving(app);
    stopMotion(app);
    apply();
    if (fingers.size === 0) {
      samples = [];
      flightsSeen = flightsStarted(app);
      flewDuringGesture = false;
    }
    tap = fingers.size === 0 && !moving && (!mouse || e.button === 0) ? { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp } : null;
    orbit = mouse && e.button === 2;
    const p = local(e);
    fingers.set(e.pointerId, { x: p.x, y: p.y, ax: p.x, ay: p.y, t: e.timeStamp, px: p.x, py: p.y });
    appliedTime = eventTime = e.timeStamp;
    try { el.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ }
  }

  function onMove(e: PointerEvent): void {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    const p = local(e);
    if (p.x === f.x && p.y === f.y) return;
    // A later touch event: the one before it has handed over all its moves.
    if (e.timeStamp !== groupTime) {
      beforeGroup = eventTime;
      groupTime = e.timeStamp;
      groupHeldIn = null;
    }
    f.px = f.x;
    f.py = f.y;
    f.x = p.x;
    f.y = p.y;
    f.t = e.timeStamp;
    if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > TAP.px) tap = null;
    eventTime = e.timeStamp;
    pending = true;
    if (raf === 0) raf = requestAnimationFrame((t) => { raf = 0; apply(t); });
  }

  /**
   * A finger lifts, or is cancelled (which never glides). Movement comes from pointer moves only:
   * the position a lifting finger reports is not always where it last was.
   */
  function onEnd(e: PointerEvent, cancelled: boolean): void {
    const f = fingers.get(e.pointerId);
    if (!f) return;
    apply();
    fingers.delete(e.pointerId);
    const tapped = !cancelled && tap !== null && tap.id === e.pointerId && fingers.size === 0 && e.timeStamp - tap.t <= TAP.ms;
    tap = null;
    if (tapped) {
      // A tap moves the map by what it moved, and no more: it never glides.
      samples = [];
      if (opts.onTap) {
        const r = el.getBoundingClientRect();
        opts.onTap(f.x + r.left, f.y + r.top);
      }
    }
    if (fingers.size > 0) return;
    orbit = false;
    if (cancelled || flewDuringGesture) samples = [];
    else glide(e.timeStamp);
  }

  function onWheel(e: WheelEvent): void {
    e.preventDefault();
    stopMotion(app);
    const px = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1);
    const p = local(e);
    const h = el.clientHeight;
    app.setCamera(zoomAt(app.camera, Math.exp(-px * WHEEL_ZOOM), p.x - el.clientWidth / 2, p.y - h / 2, h, app.hf));
  }

  const onUp = (e: PointerEvent) => onEnd(e, false);
  const onCancel = (e: PointerEvent) => onEnd(e, true);
  const noMenu = (e: Event) => e.preventDefault();
  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', onUp);
  el.addEventListener('pointercancel', onCancel);
  // Capture lost without a pointerup (taken by the system, or the element went away): end cleanly.
  el.addEventListener('lostpointercapture', onCancel);
  el.addEventListener('wheel', onWheel, { passive: false });
  el.addEventListener('contextmenu', noMenu);
  const stopFrames = app.onFrame(() => apply(frameNow()));

  return () => {
    el.removeEventListener('pointerdown', onDown);
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', onUp);
    el.removeEventListener('pointercancel', onCancel);
    el.removeEventListener('lostpointercapture', onCancel);
    el.removeEventListener('wheel', onWheel);
    el.removeEventListener('contextmenu', noMenu);
    stopFrames();
    if (raf !== 0) cancelAnimationFrame(raf);
    fingers.clear();
    stopMotion(app, glideOwner);
  };
}
