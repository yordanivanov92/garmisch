import { describe, expect, test } from 'vitest';
import { chipText, clampPick, dayOf, daysOffered, instantOf, noteText, playEnd, playStart, PLAY_HOURS_PER_S } from '../../src/ui/timeBar';

const at = (iso: string) => Date.parse(iso);
const HOUR = 3_600_000;

describe('days offered', () => {
  test('days offered follow the frames', () => {
    const now = at('2026-12-05T10:20:00Z'); // Saturday
    // Frames to +2 days 06:00.
    expect(daysOffered(now, at('2026-12-07T06:00:00Z'))).toEqual([
      { label: 'Today', day: 0 }, { label: 'Sun 6 Dec', day: 1 }, { label: 'Mon 7 Dec', day: 2 }]);
    // No frames, or none after now: today alone.
    expect(daysOffered(now, null)).toEqual([{ label: 'Today', day: 0 }]);
    expect(daysOffered(now, now - HOUR)).toEqual([{ label: 'Today', day: 0 }]);
    expect(daysOffered(now, at('2026-12-05T18:00:00Z'))).toEqual([{ label: 'Today', day: 0 }]);
    // Seven days ahead at most.
    expect(daysOffered(now, at('2026-12-30T00:00:00Z')).map((d) => d.day)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  test('labels are Berlin dates across midnight UTC', () => {
    // 23:30 UTC on Saturday is already Sunday in Berlin: today is Sunday, tomorrow Monday.
    const now = at('2026-12-05T23:30:00Z');
    expect(daysOffered(now, at('2026-12-07T06:00:00Z'))).toEqual([{ label: 'Today', day: 0 }, { label: 'Mon 7 Dec', day: 1 }]);
    // A last frame at 00:00 UTC is 01:00 in Berlin: that day is reached; midnight in Berlin itself does not reach it.
    expect(daysOffered(at('2026-12-05T10:00:00Z'), at('2026-12-07T00:00:00Z')).map((d) => d.day)).toEqual([0, 1, 2]);
    expect(daysOffered(at('2026-12-05T10:00:00Z'), at('2026-12-06T23:00:00Z')).map((d) => d.day)).toEqual([0, 1]);
    // Over the end of the year and a clock change (28 March 2027 has 23 hours).
    expect(daysOffered(at('2026-12-31T12:00:00Z'), at('2027-01-01T12:00:00Z'))[1]).toEqual({ label: 'Fri 1 Jan', day: 1 });
    expect(daysOffered(at('2027-03-27T12:00:00Z'), at('2027-03-29T12:00:00Z')).map((d) => d.label)).toEqual(['Today', 'Sun 28 Mar', 'Mon 29 Mar']);
  });
});

test('a day and minutes give the instant on the clocks in Berlin, and back', () => {
  const now = at('2026-12-05T23:30:00Z'); // Sunday 6 December, 00:30
  expect(new Date(instantOf(now, 1, 14 * 60)).toISOString()).toBe('2026-12-07T13:00:00.000Z');
  expect(dayOf(now, at('2026-12-07T13:00:00Z'))).toBe(1);
  expect(dayOf(now, at('2026-12-05T22:00:00Z'))).toBe(-1);
  const spring = at('2027-03-27T12:00:00Z');
  expect(new Date(instantOf(spring, 1, 720)).toISOString()).toBe('2027-03-28T10:00:00.000Z');
  for (let d = 0; d <= 7; d++) expect(dayOf(spring, instantOf(spring, d, 720))).toBe(d);
});

test('a pick never goes past the last frame; with none after now it is free', () => {
  const now = at('2026-12-05T10:00:00Z');
  const last = at('2026-12-07T06:00:00Z');
  expect(clampPick(at('2026-12-07T19:00:00Z'), now, last)).toBe(last);
  expect(clampPick(at('2026-12-06T19:00:00Z'), now, last)).toBe(at('2026-12-06T19:00:00Z'));
  expect(clampPick(at('2026-12-05T19:00:00Z'), now, null)).toBe(at('2026-12-05T19:00:00Z'));
  expect(clampPick(at('2026-12-05T19:00:00Z'), now, now - HOUR)).toBe(at('2026-12-05T19:00:00Z'));
});

test('the chip says what is shown', () => {
  const now = at('2026-12-05T10:00:00Z');
  const last = at('2026-12-12T06:00:00Z');
  const frames = { firstMs: now - 600_000, lastMs: last };
  expect(chipText(null, now, frames)).toBe('Now');
  expect(chipText(at('2026-12-07T13:00:00Z'), now, frames)).toBe('Mon 7 Dec 14:00 · forecast');
  expect(chipText(at('2026-12-05T17:30:00Z'), now, frames)).toBe('Today 18:30 · forecast');
  expect(chipText(at('2026-12-05T06:30:00Z'), now, frames)).toBe('Today 07:30 · snow as of now');
  // Later today with no forecast: the snow stays as it is now.
  expect(chipText(at('2026-12-05T17:30:00Z'), now, { firstMs: now, lastMs: now })).toBe('Today 18:30 · snow as of now');
  // The snow off, or its only frame days old (the snow's own chip says how old): only the time.
  expect(chipText(at('2026-12-05T06:30:00Z'), now, null)).toBe('Today 07:30');
  expect(chipText(at('2026-12-05T06:30:00Z'), now, { firstMs: now - 48 * HOUR, lastMs: now - 48 * HOUR })).toBe('Today 07:30');
  // Beyond the last frame (a time given in the address): no forecast is claimed.
  expect(chipText(at('2026-12-21T12:30:00Z'), now, frames)).toBe('Mon 21 Dec 13:30');
});

test('where the sky is not known, chip and note say so and the chip calls only the snow a forecast', () => {
  const now = at('2026-12-05T10:00:00Z');
  const frames = { firstMs: now - 600_000, lastMs: at('2026-12-12T06:00:00Z') };
  expect(chipText(at('2026-12-07T11:00:00Z'), now, frames, false)).toBe('Mon 7 Dec 12:00 · snow forecast · sky not known');
  expect(chipText(at('2026-12-05T06:30:00Z'), now, frames, false)).toBe('Today 07:30 · snow as of now · sky not known');
  expect(chipText(at('2026-12-21T12:30:00Z'), now, frames, false)).toBe('Mon 21 Dec 13:30 · sky not known');
  expect(chipText(null, now, frames, false)).toBe('Now');
  expect(noteText('', true)).toBe('');
  expect(noteText('no radar for this time', true)).toBe('no radar for this time');
  expect(noteText('', false)).toBe('cloud cover not known for this time');
  expect(noteText('no radar for this time', false)).toBe('no radar, cloud cover not known for this time');
});

test('play runs from now, or on from a forecast time shown, to the last frame', () => {
  const now = at('2026-12-05T10:00:00Z');
  const last = at('2026-12-07T06:00:00Z');
  expect(PLAY_HOURS_PER_S).toBe(6);
  expect(playEnd(now, last)).toBe(last);
  expect(playEnd(now, now)).toBeNull();
  expect(playEnd(now, null)).toBeNull();
  expect(playStart(null, now, last)).toBe(now);
  expect(playStart(at('2026-12-06T13:00:00Z'), now, last)).toBe(at('2026-12-06T13:00:00Z'));
  expect(playStart(now - HOUR, now, last)).toBe(now);
  expect(playStart(last, now, last)).toBe(now);
});
