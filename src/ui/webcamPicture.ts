/**
 * When a webcam's picture is asked for, and what is known of its age. No DOM here: the card (webcamCard.ts) makes the
 * pictures and shows what this holds.
 *
 * A picture is asked for when its camera is shown, again once the camera's interval has passed while it stays shown, and
 * when the page is seen again after that; never while the page is hidden, and one at a time. The picture shown stays
 * until the next one is in. One that has not come after PICTURE_LIMIT_MS is given up, or it would stand in the way of
 * every later one. An address holds the time step it was asked in (webcams.ts webcamImageUrl), so a copy the
 * phone still has is used again within a step, never after it; the time told is then the time that copy was loaded.
 */
import { webcamImageUrl, webcamStep, type Webcam } from '../live/webcams';

/** A request without an answer for this long is ended, as one that failed, ms. */
export const PICTURE_LIMIT_MS = 20_000;

export interface PictureDeps<P> {
  /** Asks for a picture; `done` once with whether it came (never after `cancel`). */
  request(cam: Webcam, url: string, done: (ok: boolean) => void): { picture: P; cancel: () => void };
  now(): number;
  /** Whether the page is hidden. */
  hidden(): boolean;
  setTimer(cb: () => void, ms: number): number;
  clearTimer(id: number): void;
  /** Something of what is shown changed. */
  changed(): void;
}

export interface WebcamPictures<P> {
  /** Shows this camera's picture from now on. */
  show(cam: Webcam): void;
  /** Asks again after a failure (the user's tap). */
  retry(): void;
  /** The page was hidden or is seen again. */
  visibilityChanged(): void;
  /** Lets go of the picture and of any request. */
  close(): void;
  /** The picture to show (null: none yet), when it was loaded, whether one is asked for now, and whether the last one did not come. */
  state(): { picture: P | null; loadedMs: number; loading: boolean; failed: boolean };
}

export function createWebcamPictures<P>(d: PictureDeps<P>): WebcamPictures<P> {
  let cam: Webcam | null = null;
  let picture: P | null = null;
  let loadedMs = NaN;
  let failed = false;
  /** The request on its way: since when, the timer of its limit, and how to end it (answered or not). */
  let asked: { atMs: number; limit: number; cancel: () => void; end: (ok: boolean) => void } | null = null;
  /** The last try's step, the time the next one's interval counts from (the picture's, or a failed try's), its timer. */
  let step = NaN;
  let sinceMs = NaN;
  let timer: number | null = null;
  /** When each camera's picture of a step was first loaded: a copy of it may be used again within the step. */
  const loads = new Map<string, { step: number; atMs: number }>();

  const stop = () => {
    if (asked) {
      asked.cancel();
      d.clearTimer(asked.limit);
    }
    asked = null;
    if (timer !== null) d.clearTimer(timer);
    timer = null;
  };
  /** Asks once more when the interval has passed. A hidden page has no timer: visibilityChanged asks. */
  const later = () => {
    if (timer !== null) d.clearTimer(timer);
    timer = d.hidden() ? null : d.setTimer(() => { timer = null; if (!d.hidden()) ask(); }, Math.max(0, sinceMs + cam!.intervalMin * 60_000 - d.now()));
  };
  const giveUp = () => {
    const a = asked;
    a?.cancel();
    a?.end(false);
  };
  const ask = () => {
    if (asked || !cam) return;
    const of = cam;
    const at = (step = webcamStep(of, d.now()));
    const end = (ok: boolean) => {
      if (asked !== mine) return;   // another camera's, or closed, or given up
      d.clearTimer(mine.limit);
      asked = null;
      failed = !ok;
      if (ok) {
        const had = loads.get(of.id);
        if (had?.step !== at) loads.set(of.id, { step: at, atMs: d.now() });
        picture = r.picture;
        loadedMs = loads.get(of.id)!.atMs;
      }
      sinceMs = ok ? loadedMs : d.now();
      later();
      d.changed();
    };
    const r = d.request(of, webcamImageUrl(of.id, 640, at), end);
    const mine = { atMs: d.now(), limit: d.setTimer(() => giveUp(), PICTURE_LIMIT_MS), cancel: r.cancel, end };
    asked = mine;
    d.changed();
  };
  const close = () => {
    stop();
    cam = picture = null;
    failed = false;
    loadedMs = step = sinceMs = NaN;
  };
  return {
    show(c) {
      close();
      cam = c;
      ask();
    },
    retry: ask,
    visibilityChanged() {
      if (!cam) return;
      if (d.hidden()) {
        if (timer !== null) d.clearTimer(timer);
        timer = null;
        return;
      }
      // (the phone may have slept, and its timers with it)
      if (asked && d.now() - asked.atMs >= PICTURE_LIMIT_MS) giveUp();
      if (!asked) {
        if (failed || webcamStep(cam, d.now()) !== step) ask();
        else later();
      }
    },
    close,
    state: () => ({ picture, loadedMs, loading: asked !== null, failed }),
  };
}
