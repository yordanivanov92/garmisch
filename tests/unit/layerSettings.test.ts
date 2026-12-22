import { expect, test } from 'vitest';
import { LIVE_DEFAULTS } from '../../src/live/client';
import { readLayers } from '../../src/ui/layerSettings';
import { createOneOpen, type Openable } from '../../src/ui/oneOpen';

test('stored switches: what was chosen over the defaults; anything malformed is left out', () => {
  expect(readLayers(null)).toEqual(LIVE_DEFAULTS);
  expect(readLayers('{"clouds":false,"keepAnimating":true}')).toEqual({ ...LIVE_DEFAULTS, clouds: false, keepAnimating: true });
  expect(readLayers('{"clouds":"no","status":0,"other":true}')).toEqual(LIVE_DEFAULTS);
  for (const text of ['', 'x', 'null', '3', '[]']) expect(readLayers(text), text).toEqual(LIVE_DEFAULTS);
});

test('one thing open at a time: opening one closes the others, and Back closes what is open', () => {
  const thing = (): Openable & { on: boolean } => ({ on: false, isOpen() { return this.on; }, close() { this.on = false; } });
  const [a, b, c] = [thing(), thing(), thing()];
  const one = createOneOpen();
  for (const o of [a, b, c]) one.add(o);
  expect(one.back()).toBe(false);
  a.on = true;
  one.opening(b);
  b.on = true;
  expect([a.on, b.on, c.on]).toEqual([false, true, false]);
  one.opening(b);
  expect(b.on).toBe(true);
  expect(one.back()).toBe(true);
  expect(b.on).toBe(false);
  expect(one.back()).toBe(false);
});
