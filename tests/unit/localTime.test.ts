import { expect, test } from 'vitest';
import { berlinMinutes, berlinTimeAt, formatMinutes } from '../../src/ui/settings';

// The map's local time is Europe/Berlin whatever the device's zone: CET (UTC+1) in winter,
// CEST (UTC+2) in summer.

test('minutes of the day in Berlin', () => {
  expect(berlinMinutes(new Date('2026-12-21T12:30:00Z'))).toBe(13 * 60 + 30);
  expect(berlinMinutes(new Date('2026-07-01T12:00:00Z'))).toBe(14 * 60);
  expect(berlinMinutes(new Date('2026-12-21T23:30:00Z'))).toBe(30); // already the next day in Berlin
  expect(berlinMinutes(new Date('2026-12-21T22:59:59Z'))).toBe(23 * 60 + 59);
});

test('a Berlin time on the Berlin day of a given instant', () => {
  expect(berlinTimeAt(1320, new Date('2026-12-05T10:00:00Z')).toISOString()).toBe('2026-12-05T21:00:00.000Z');
  expect(berlinTimeAt(720, new Date('2026-07-01T09:00:00Z')).toISOString()).toBe('2026-07-01T10:00:00.000Z');
  // 23:30 UTC on 1 July is already 2 July in Berlin.
  expect(berlinTimeAt(600, new Date('2026-07-01T23:30:00Z')).toISOString()).toBe('2026-07-02T08:00:00.000Z');
  expect(berlinTimeAt(0, new Date('2026-12-05T10:00:00Z')).toISOString()).toBe('2026-12-04T23:00:00.000Z');
});

test('round trip on every quarter hour, across both clock changes', () => {
  for (const day of ['2026-03-29T12:00:00Z', '2026-10-25T12:00:00Z', '2026-01-15T12:00:00Z']) {
    for (let m = 0; m < 1440; m += 15) {
      // 02:00-03:00 does not exist on the spring change.
      if (day.startsWith('2026-03-29') && m >= 120 && m < 180) continue;
      expect(berlinMinutes(berlinTimeAt(m, new Date(day))), `${day} ${m}`).toBe(m);
    }
  }
});

test('HH:MM', () => {
  expect(formatMinutes(0)).toBe('00:00');
  expect(formatMinutes(605)).toBe('10:05');
  expect(formatMinutes(1320)).toBe('22:00');
  expect(formatMinutes(1439)).toBe('23:59');
});
