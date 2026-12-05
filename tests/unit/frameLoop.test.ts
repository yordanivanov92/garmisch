import { expect, test } from 'vitest';
import { wantsNextFrame } from '../../src/app';

const rest = { continuous: false, settled: true, busy: false, moving: false };

test('at rest the loop stops', () => {
  expect(wantsNextFrame(rest)).toBe(false);
});

test('it carries on while anything is on its way, or always while diagnostics are shown', () => {
  expect(wantsNextFrame({ ...rest, continuous: true })).toBe(true);
  expect(wantsNextFrame({ ...rest, settled: false })).toBe(true); // tile work pending
  expect(wantsNextFrame({ ...rest, busy: true })).toBe(true); // trees fading
  expect(wantsNextFrame({ ...rest, moving: true })).toBe(true); // a flight or a glide
});
