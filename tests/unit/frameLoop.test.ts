import { expect, test } from 'vitest';
import { treeRoom, wantsNextFrame } from '../../src/app';
import { QUALITY } from '../../src/quality';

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

test('the trees take what the frame leaves after the terrain, the buildings and the lifts: the whole frame holds at every quality', () => {
  for (const q of ['low', 'medium', 'high'] as const) {
    const b = QUALITY[q].budget;
    // The terrain from a tenth to a half of the budget; buildings (at most 20 %) and lifts (at most 8 %) from none to all
    // of their shares; the calls everything else drew last frame from 12 to half the budget's.
    for (const terrain of [0.1, 0.3, 0.5].map((k) => k * b.triangles)) {
      for (const others of [0, 0.1, 0.2, 0.28].map((k) => k * b.triangles)) {
        for (const otherCalls of [12, Math.floor(b.calls / 4), Math.floor(b.calls / 2)]) {
          const { room, callRoom } = treeRoom(b, terrain, others, otherCalls);
          const where = `${q}: terrain ${terrain}, buildings and lifts ${others}, other calls ${otherCalls}`;
          // The whole frame, and the terrain's and trees' share of it.
          expect(terrain + others + room, where).toBeLessThanOrEqual(b.triangles);
          expect(terrain + room, where).toBeLessThanOrEqual(0.75 * b.triangles);
          expect(otherCalls + callRoom, where).toBeLessThanOrEqual(b.calls);
          // And no less than that leaves: where the others are small, the share is what binds.
          expect(room, where).toBeCloseTo(Math.min(0.75 * b.triangles - terrain, b.triangles - terrain - others), 6);
        }
      }
    }
  }
});
