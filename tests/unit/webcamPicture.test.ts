import { describe, expect, test } from 'vitest';
import { WEBCAMS, type Webcam } from '../../src/live/webcams';
import { PICTURE_LIMIT_MS, createWebcamPictures } from '../../src/ui/webcamPicture';
import { pictureLoaded } from '../../src/ui/liveText';

// When a webcam's picture is asked for (src/ui/webcamPicture.ts), with a clock, a timer and answers of the test's own.

const MIN = 60_000;
/** 13:32 in Germany, 2 minutes into a half hour. */
const T = Date.UTC(2026, 11, 5, 12, 32);
const cam = (id: string) => WEBCAMS.find((w) => w.id === id)!;
const WANK = cam('wank'), KREUZECK = cam('kreuzeck');

function setup() {
  let now = T, hidden = false, nextId = 1, changes = 0;
  const timers = new Map<number, { at: number; cb: () => void }>();
  const asked: { cam: Webcam; url: string; cancelled: boolean; answer: (ok?: boolean) => void }[] = [];
  const p = createWebcamPictures<string>({
    request(c, url, done) {
      const r = { cam: c, url, cancelled: false, answer: (ok = true) => done(ok) };
      asked.push(r);
      return { picture: `${c.id} #${asked.length}`, cancel: () => { r.cancelled = true; } };
    },
    now: () => now,
    hidden: () => hidden,
    setTimer: (cb, ms) => { timers.set(nextId, { at: now + ms, cb }); return nextId++; },
    clearTimer: (id) => { timers.delete(id); },
    changed: () => { changes++; },
  });
  return {
    p, asked, timers,
    changes: () => changes,
    pass(ms: number) {
      now += ms;
      for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.cb(); }
    },
    /** Time passes with the timers held up. */
    sleep(ms: number) { now += ms; },
    hide(v: boolean) { hidden = v; p.visibilityChanged(); },
  };
}

describe('a webcam\'s picture', () => {
  test('is asked for when shown, and again once its interval has passed; the old one stays until the new one is in', () => {
    const s = setup();
    s.p.show(WANK);
    expect(s.asked).toHaveLength(1);
    expect(s.p.state()).toMatchObject({ picture: null, loading: true, failed: false });
    s.asked[0].answer();
    expect(s.p.state()).toMatchObject({ picture: 'wank #1', loadedMs: T, loading: false });
    // one timer, for the interval's end: nothing that runs by the second
    expect(s.timers.size).toBe(1);
    s.pass(WANK.intervalMin * MIN - 1);
    expect(s.asked).toHaveLength(1);
    s.pass(1);
    expect(s.asked).toHaveLength(2);
    expect(s.p.state()).toMatchObject({ picture: 'wank #1', loading: true });
    // still on its way: no second request beside it
    s.p.retry();
    s.hide(true);
    s.hide(false);
    expect(s.asked).toHaveLength(2);
    s.asked[1].answer();
    expect(s.p.state()).toMatchObject({ picture: 'wank #2', loadedMs: T + WANK.intervalMin * MIN, loading: false });
  });

  test('is never asked for by a hidden page; seen again, at once if a new one is due, else when it is', () => {
    const s = setup();
    s.p.show(WANK);
    s.asked[0].answer();
    s.hide(true);
    expect(s.timers.size).toBe(0);
    s.pass(5 * 60 * MIN);
    expect(s.asked).toHaveLength(1);
    s.hide(false);
    expect(s.asked).toHaveLength(2);
    s.asked[1].answer();
    // away for a moment within the interval: nothing to ask, and the interval is not begun again
    s.pass(10 * MIN);
    s.hide(true);
    s.pass(5 * MIN);
    s.hide(false);
    expect(s.asked).toHaveLength(2);
    expect([...s.timers.values()][0].at).toBe(T + 5 * 60 * MIN + WANK.intervalMin * MIN);
  });

  test('an answer that comes while the page is hidden leaves no timer behind', () => {
    const s = setup();
    s.p.show(WANK);
    s.hide(true);
    s.asked[0].answer();
    expect(s.timers.size).toBe(0);
    expect(s.p.state().picture).toBe('wank #1');
  });

  test('opened again within the interval it may be the phone\'s copy, and says when that was loaded; later never', () => {
    const s = setup();
    s.p.show(WANK);
    s.asked[0].answer();
    s.p.close();
    s.pass(10 * MIN);
    s.p.show(WANK);
    expect(s.asked[1].url).toBe(s.asked[0].url);
    s.asked[1].answer();
    expect(s.p.state().loadedMs).toBe(T);
    // its interval counts from then too
    expect([...s.timers.values()][0].at).toBe(T + WANK.intervalMin * MIN);
    s.p.close();
    s.pass(WANK.intervalMin * MIN);
    s.p.show(WANK);
    expect(s.asked[2].url).not.toBe(s.asked[0].url);
    // the time step and nothing else is added to the address
    expect(s.asked[2].url).toMatch(/^https:\/\/www\.foto-webcam\.eu\/webcam\/wank\/current\/640\.jpg\?t=\d{6}$/);
    s.asked[2].answer();
    expect(s.p.state().loadedMs).toBe(T + (10 + WANK.intervalMin) * MIN);
  });

  test('a late answer after stepping to another camera, or after closing, changes nothing', () => {
    const s = setup();
    s.p.show(WANK);
    s.p.show(KREUZECK);
    expect(s.asked[0].cancelled).toBe(true);
    s.asked[0].answer();
    expect(s.p.state()).toMatchObject({ picture: null, loading: true });
    s.asked[1].answer();
    expect(s.p.state()).toMatchObject({ picture: 'kreuzeck #2', loading: false });
    s.asked[0].answer(false);
    expect(s.p.state()).toMatchObject({ picture: 'kreuzeck #2', failed: false });
    s.p.show(WANK);
    s.p.close();
    const before = s.changes();
    s.asked[2].answer();
    expect(s.p.state()).toMatchObject({ picture: null, loading: false });
    expect(s.changes()).toBe(before);
    expect(s.timers.size).toBe(0);
    s.p.retry();
    s.hide(false);
    expect(s.asked).toHaveLength(3);
  });

  test('a request that hangs is ended after a while as one that failed: the retry on a first one, the old picture on a later one', () => {
    const s = setup();
    s.p.show(WANK);
    s.pass(PICTURE_LIMIT_MS - 1);
    expect(s.p.state()).toMatchObject({ picture: null, loading: true });
    s.pass(1);
    expect(s.p.state()).toMatchObject({ picture: null, loading: false, failed: true });
    expect(s.asked[0].cancelled).toBe(true);
    s.p.retry();
    expect(s.asked).toHaveLength(2);
    // the first one's late answer is no longer wanted
    s.asked[0].answer();
    expect(s.p.state()).toMatchObject({ picture: null, loading: true });
    s.asked[1].answer();
    // the limit went with the answer: only the interval's timer is left
    expect(s.timers.size).toBe(1);
    const loadedMs = s.p.state().loadedMs;
    s.pass(WANK.intervalMin * MIN);
    expect(s.asked).toHaveLength(3);
    s.pass(PICTURE_LIMIT_MS);
    expect(s.p.state()).toMatchObject({ picture: 'wank #2', loadedMs, loading: false, failed: true });
    // and the next interval asks again
    s.pass(WANK.intervalMin * MIN);
    expect(s.asked).toHaveLength(4);
    s.p.close();
    expect(s.timers.size).toBe(0);
  });

  test('a request that hung while the page slept (its timers too) is given up when the page is seen again', () => {
    const s = setup();
    s.p.show(WANK);
    s.hide(true);
    s.sleep(5 * MIN);
    s.hide(false);
    expect(s.asked[0].cancelled).toBe(true);
    expect(s.asked).toHaveLength(2);
    expect(s.p.state()).toMatchObject({ loading: true });
  });

  test('one that does not come is asked for again by a tap; a newer one that does not come leaves the old one and its time', () => {
    const s = setup();
    s.p.show(WANK);
    s.asked[0].answer(false);
    expect(s.p.state()).toMatchObject({ picture: null, failed: true, loading: false });
    s.p.retry();
    expect(s.p.state()).toMatchObject({ failed: true, loading: true });
    s.asked[1].answer();
    expect(s.p.state()).toMatchObject({ picture: 'wank #2', failed: false });
    s.pass(WANK.intervalMin * MIN);
    s.asked[2].answer(false);
    expect(s.p.state()).toMatchObject({ picture: 'wank #2', loadedMs: T, failed: true });
    // and tried again when the page is next seen
    s.hide(true);
    s.hide(false);
    expect(s.asked).toHaveLength(4);
  });
});

test('the line under the picture says when it was loaded, not when it was taken', () => {
  expect(pictureLoaded(T, T + MIN, false).join('')).toBe("Loaded 13:32 · time of the picture: see the camera's page");
  expect(pictureLoaded(T, T + MIN, true).join('')).toBe("Loaded 13:32, no newer one came · time of the picture: see the camera's page");
  expect(pictureLoaded(T, T + 24 * 60 * MIN, false).join('')).toBe("Loaded 5 Dec, 13:32 · time of the picture: see the camera's page");
  // alone, on the narrow card
  expect(pictureLoaded(T, T + MIN, true)[0]).toBe('Loaded 13:32');
});
