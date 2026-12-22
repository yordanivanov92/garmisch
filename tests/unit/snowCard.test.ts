import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { App } from '../../src/app';
import type { FrameSample } from '../../src/snow/frames';
import { followSnow, groundCard, withSnowLine } from '../../src/ui/snowCard';

// The snow card's texts and what it follows, on a stand-in for the app: a sample, a view, the frames and the time shown.

const NOW = Date.parse('2026-12-21T12:30:00Z');
const HOUR = 3_600_000;
const SAMPLE: FrameSample = { depthMm: 340, sweMm: 80, pisteSweMm: 235, freshMm: 120 };

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

function stub() {
  const snowListeners = new Set<() => void>();
  const frameListeners = new Set<() => void>();
  const on = (set: Set<() => void>) => (cb: () => void) => { set.add(cb); return () => { set.delete(cb); }; };
  const s = { sample: SAMPLE as FrameSample | null, shownTime: null as Date | null, frames: [{ at: NOW }, { at: NOW + 48 * HOUR }], offset: 0,
    computedUntil: NOW - HOUR, playing: false,
    snowListeners, frameListeners };
  const app = {
    get shownTime() { return s.shownTime; },
    get playing() { return s.playing; },
    hf: { heightAt: () => 1239.6 },
    snowLayer: { sampleAt: () => s.sample },
    snow: { view: () => ({ clockOffsetMs: s.offset, computedUntil: s.computedUntil }), frames: () => s.frames, onChange: on(snowListeners) },
    onFrame: on(frameListeners),
  } as unknown as App;
  return { s, app };
}

test('the snow card of a place; none where the snow is off or does not reach', () => {
  const { s, app } = stub();
  expect(groundCard(app, { x: 1, z: 2 })).toEqual({ title: 'Snow here: about 35 cm', sub: '1,240 m', facts: ['New snow, last 48 h: 12 cm'],
    note: 'Modelled, not measured' });
  s.sample = null;
  expect(groundCard(app, { x: 1, z: 2 })).toBeNull();
});

test('a forecast only for a time after the present that the frames reach past', () => {
  const { s, app } = stub();
  const title = () => groundCard(app, { x: 1, z: 2 })!.title;
  s.shownTime = new Date(NOW + 5 * HOUR);
  expect(title()).toBe('Forecast: about 35 cm');
  // a time gone by shows the snow of now
  s.shownTime = new Date(NOW - 5 * HOUR);
  expect(title()).toBe('Snow here: about 35 cm');
  // tonight, with no frame but now's: what is shown is not a forecast
  s.shownTime = new Date(NOW + 5 * HOUR);
  s.frames = [{ at: NOW }];
  expect(title()).toBe('Snow here: about 35 cm');
  // the phone runs a day behind: its "in five hours" is long gone
  s.frames = [{ at: NOW }, { at: NOW + 48 * HOUR }];
  s.offset = 24 * HOUR;
  expect(title()).toBe('Snow here: about 35 cm');
});

test('new snow is told of from a state up to 6 h old, by the true time, and at a forecast time', () => {
  const { s, app } = stub();
  const facts = () => groundCard(app, { x: 1, z: 2 })!.facts;
  const NEW = ['New snow, last 48 h: 12 cm'];
  s.computedUntil = NOW - 6 * HOUR;
  expect(facts()).toEqual(NEW);
  s.computedUntil = NOW - 7 * HOUR;
  expect(facts()).toEqual([]);
  s.shownTime = new Date(NOW + 5 * HOUR);
  expect(facts()).toEqual(NEW);
  s.shownTime = null;
  // the phone runs a day behind: what looks an hour old to it is 25 h old
  s.computedUntil = NOW - HOUR;
  s.offset = 24 * HOUR;
  expect(facts()).toEqual([]);
});

test('the snow line on another card, with its note; the card as it was where there is no snow to tell of', () => {
  const { s, app } = stub();
  const card = { title: 'Kandahar', sub: 'Black piste · groomed', facts: ['3.1 km'] };
  expect(withSnowLine(app, card, { x: 1, z: 2, onPiste: true })).toEqual({ ...card, snow: 'On the piste: about 45 cm, packed', note: 'Modelled, not measured' });
  expect(withSnowLine(app, card, { x: 1, z: 2, onPiste: false }).snow).toBe('Snow here: about 35 cm');
  s.sample = null;
  expect(withSnowLine(app, card, { x: 1, z: 2, onPiste: true })).toEqual(card);
});

test('a card follows the snow and the time shown, by the minute, until it is closed', () => {
  const { s, app } = stub();
  let calls = 0;
  const stop = followSnow(app, () => { calls++; });
  const frame = () => { for (const cb of s.frameListeners) cb(); };
  frame();
  expect(calls).toBe(0);
  for (const cb of s.snowListeners) cb();
  expect(calls).toBe(1);
  s.shownTime = new Date(NOW + 30_000);
  frame();
  expect(calls).toBe(1);
  s.shownTime = new Date(NOW + 6 * HOUR);
  frame();
  frame();
  expect(calls).toBe(2);
  stop();
  expect(s.snowListeners.size + s.frameListeners.size).toBe(0);
});

test('during a play a card is written again by the map hour, not with every frame, and for the time it ends at', () => {
  const { s, app } = stub();
  let calls = 0;
  const stop = followSnow(app, () => { calls++; });
  const frame = () => { for (const cb of s.frameListeners) cb(); };
  // a second of it: six hours in sixty frames
  s.playing = true;
  s.shownTime = new Date(NOW);
  for (let k = 1; k <= 60; k++) {
    s.shownTime.setTime(NOW + k * 0.1 * HOUR);
    frame();
  }
  expect(calls).toBeGreaterThanOrEqual(5);
  expect(calls).toBeLessThanOrEqual(6);
  const before = calls;
  s.shownTime = new Date(NOW + 6.3 * HOUR);
  s.playing = false;
  frame();
  expect(calls).toBe(before + 1);
  stop();
});
