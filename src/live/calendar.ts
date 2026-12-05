/**
 * The calendar in Germany: local date and time (Europe/Berlin, summer time included), public holidays in Bavaria and
 * the Bavarian school holidays. Pure: local time is worked out through `Intl.DateTimeFormat`, whatever the device's
 * zone.
 */

/** Freezes an object and everything in it. */
export function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as object)) deepFreeze(v);
  }
  return o;
}

// ---------------------------------------------------------------- the school-holiday table

/**
 * SCHOOL HOLIDAYS IN BAVARIA, BY SEASON. Extend this each autumn with the coming winter.
 *
 * The dates were written from memory and HAVE NOT BEEN CHECKED against the Bavarian Ministry of Education's published
 * holiday dates (Staatsministerium für Unterricht und Kultus, "Ferientermine"). Check every range before relying on it.
 *
 * `covers` is the span the season's list is complete for. Outside every covered span, `dayKind` knows only weekdays,
 * weekends and public holidays, and `estimate` lists "school holidays" under `missing`.
 * `peaks` are the busiest spans; `weekendsOnly` makes only the Saturdays and Sundays of a span peak days.
 */
export const SCHOOL_HOLIDAYS = deepFreeze([
  {
    covers: ['2026-10-01', '2027-05-16'],                                  // winter 2026/27, up to Whitsun
    ranges: [
      { from: '2026-11-02', to: '2026-11-06', name: 'school holidays' },     // Herbstferien
      { from: '2026-11-18', to: '2026-11-18', name: 'school holidays' },     // Buß- und Bettag (no school)
      { from: '2026-12-24', to: '2027-01-08', name: 'Christmas holidays' },  // Weihnachtsferien
      { from: '2027-02-08', to: '2027-02-12', name: 'school holidays' },     // Frühjahrsferien (carnival week)
      { from: '2027-03-22', to: '2027-04-02', name: 'school holidays' },     // Osterferien
    ],
    peaks: [
      { from: '2026-12-26', to: '2027-01-06', name: 'Christmas holidays', weekendsOnly: false },
      { from: '2027-02-06', to: '2027-02-14', name: 'school holidays', weekendsOnly: true },
    ],
  },
] as const);

/** Fixed-date public holidays in Bavaria, [month, day]. 15 Aug holds where most people are Catholic, as here. */
const FIXED_HOLIDAYS: readonly (readonly [number, number])[] = [[1, 1], [1, 6], [5, 1], [8, 15], [10, 3], [11, 1], [12, 25], [12, 26]];
/** Movable public holidays in Bavaria, days from Easter Sunday: Good Friday, Easter Monday, Ascension, Whit Monday,
 *  Corpus Christi. */
const EASTER_HOLIDAYS: readonly number[] = [-2, 1, 39, 50, 60];

// ---------------------------------------------------------------- local time and calendar

const BERLIN = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin', year: 'numeric', month: 'numeric', day: 'numeric',
  hour: 'numeric', minute: 'numeric', weekday: 'short', hourCycle: 'h23',
});
const WEEKDAYS: Readonly<Record<string, number>> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** Largest time a Date can hold, ms. */
const MAX_TIME = 8.64e15;
/** A time the live code can work with: finite and within the range of a Date. Anything else gives "not due", unknown
 *  inputs and parts that are not shown, never an exception (berlinParts alone throws for it). */
export const isValidTime = (tMs: number): boolean => Number.isFinite(tMs) && Math.abs(tMs) <= MAX_TIME;

/**
 * Local date and time in Germany (Europe/Berlin, summer time included) at a UTC time. Weekday 1 = Monday … 7 = Sunday;
 * minutes since local midnight. Throws a RangeError for a time that is not a valid date (NaN, infinite).
 */
export function berlinParts(tMs: number): { y: number; m: number; d: number; weekday: number; minutes: number } {
  if (!isValidTime(tMs)) throw new RangeError(`not a valid time: ${tMs}`);
  const p: Record<string, string> = {};
  for (const part of BERLIN.formatToParts(tMs)) p[part.type] = part.value;
  return {
    y: Number(p.year), m: Number(p.month), d: Number(p.day), weekday: WEEKDAYS[p.weekday],
    minutes: (Number(p.hour) % 24) * 60 + Number(p.minute),
  };
}

export type DayKind = 'weekday' | 'saturday' | 'sunday' | 'holiday' | 'school-holiday-weekday' | 'peak-holiday';

const key = (y: number, m: number, d: number): number => y * 10000 + m * 100 + d;
const keyOf = (iso: string): number => Number(iso.replace(/-/g, ''));

/** Easter Sunday of a Gregorian year (Meeus/Jones/Butcher). */
function easter(y: number): { m: number; d: number } {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return { m: Math.floor(n / 31), d: (n % 31) + 1 };
}

function isPublicHoliday(y: number, m: number, d: number): boolean {
  if (FIXED_HOLIDAYS.some(([hm, hd]) => hm === m && hd === d)) return true;
  const e = easter(y);
  const days = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, e.m - 1, e.d)) / 86_400_000);
  return EASTER_HOLIDAYS.includes(days);
}

export type HolidayName = 'Christmas holidays' | 'school holidays';
export interface CalendarDay { kind: DayKind; holiday: HolidayName | null; schoolKnown: boolean }

export function calendarDay(p: { y: number; m: number; d: number; weekday: number }): CalendarDay {
  const k = key(p.y, p.m, p.d);
  const season = SCHOOL_HOLIDAYS.find((s) => keyOf(s.covers[0]) <= k && k <= keyOf(s.covers[1]));
  const weekend = p.weekday >= 6;
  const inSpan = (r: { from: string; to: string }): boolean => keyOf(r.from) <= k && k <= keyOf(r.to);
  const peak = season?.peaks.find((r) => inSpan(r) && (!r.weekendsOnly || weekend));
  if (peak) return { kind: 'peak-holiday', holiday: peak.name, schoolKnown: true };
  const schoolKnown = season !== undefined;
  if (isPublicHoliday(p.y, p.m, p.d)) return { kind: 'holiday', holiday: null, schoolKnown };
  if (p.weekday === 7) return { kind: 'sunday', holiday: null, schoolKnown };
  if (p.weekday === 6) return { kind: 'saturday', holiday: null, schoolKnown };
  const school = season?.ranges.find(inSpan);
  if (school) return { kind: 'school-holiday-weekday', holiday: school.name, schoolKnown };
  return { kind: 'weekday', holiday: null, schoolKnown };
}

/** Kind of day in Bavaria at a UTC time. Throws a RangeError for a time that is not a valid date. */
export function dayKind(tMs: number): DayKind {
  return calendarDay(berlinParts(tMs)).kind;
}

/** Whether a local date lies in a ["MM-DD", "MM-DD"] window, which may wrap the turn of the year. */
export function inWindow(m: number, d: number, w: readonly [string, string]): boolean {
  const md = m * 100 + d;
  const from = Number(w[0].replace('-', '')), to = Number(w[1].replace('-', ''));
  return from <= to ? from <= md && md <= to : md >= from || md <= to;
}
