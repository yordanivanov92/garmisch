import { describe, expect, test } from 'vitest';
import {
  B, BUSYNESS_LABEL, LIFT_STATUS, NO_LEVEL_LABEL, estimate, liftCapacityPerHour, queueMinutes, skiersPerPiste,
  type BusyEstimate, type BusyInputs, type LiftInfo,
} from '../../../src/live/busyness';
import { berlinParts, dayKind } from '../../../src/live/calendar';
import type { Area } from '../../../src/live/resort';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Small seeded generator (mulberry32) so the random checks are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** UTC time of a local winter (CET, UTC+1) clock time in Berlin. Only for dates outside summer time. */
const cet = (y: number, m: number, d: number, h: number, min = 0): number => Date.UTC(y, m - 1, d, h - 1, min);
/** Day kind of a local winter date, at noon. */
const kindOn = (y: number, m: number, d: number): string => dayKind(cet(y, m, d, 12));

/** An open, dry, overcast weekday morning in January at Garmisch-Classic, everything known. */
function inputs(o: Partial<BusyInputs> = {}): BusyInputs {
  return {
    tMs: cet(2027, 1, 12, 11), area: 'garmisch-classic',
    liftsOpen: 18, liftsTotal: 18, parkingFull: 0, parkingTotal: 2,
    cloud: 1, rainMmH: 0, snowMmH: 0, windSummitMs: 3, tempC: -4, freshSnowCm: 0, sunnyHoursAhead: 0, ...o,
  };
}

const REASONS = new Set(['Christmas holidays', 'school holidays', 'weekend', 'weekday', 'public holiday', 'sunny',
  'fresh snow', 'rain', 'strong wind at the top', 'very cold', 'few lifts open', 'car parks full', 'early',
  'late in the day', 'lunch time', 'lifts closed', 'no pistes open', 'outside the usual season']);
const LABELS = ['closed', 'quiet', 'moderate', 'busy', 'very busy'];

/** Checks every estimate must pass, whatever went in. */
function wellFormed(e: BusyEstimate): void {
  expect(Number.isFinite(e.load)).toBe(true);
  expect(e.load).toBeGreaterThanOrEqual(0);
  expect(e.load).toBeLessThanOrEqual(B.loadMax);
  expect(Number.isFinite(e.skiers)).toBe(true);
  expect(e.skiers).toBeGreaterThanOrEqual(0);
  expect(e.label).toBe(e.level === null ? NO_LEVEL_LABEL : LABELS[e.level]);
  expect(e.uncertain).toBe(e.liftSource !== 'page');
  expect(e.uncertainWhy === '').toBe(!e.uncertain);
  expect(e.basis).toBe('estimate');
  expect(e.reasons.length).toBeLessThanOrEqual(3);
  for (const r of e.reasons) expect(REASONS.has(r)).toBe(true);
  expect(new Set(e.reasons).size).toBe(e.reasons.length);
  // Nothing meant to be read by a person carries a number: no text may read as a count.
  for (const s of [e.label, ...e.reasons, ...(e.missing ?? [])]) expect(s).not.toMatch(/\d/);
  if (e.missing) expect(e.missing.length).toBeGreaterThan(0);
  if (e.flows) for (const v of [e.flows.upPerHour, e.flows.downPerHour]) expect(Number.isFinite(v) && v >= 0).toBe(true);
  if (e.level === null || e.level === 0) {
    expect(e.load).toBe(0);
    expect(e.skiers).toBe(0);
  } else if (e.load > 0) {
    const [q, m, b] = B.levels;
    expect(e.level).toBe(e.load < q ? 1 : e.load < m ? 2 : e.load < b ? 3 : 4);
  } else {
    expect(e.level).toBe(1);                                  // status says open, but outside the usual hours
  }
}

/** The resort page's lift types; lengths are rough (m). The Hochalmbahn is a cable car inside the area. */
const GC_LIFTS: LiftInfo[] = ([
  ['Alpspitzbahn', 'Pendelbahn', 2100], ['Hochalmbahn', 'Pendelbahn', 1300, 'area'], ['Kreuzeckbahn', 'ZUB (Zweiseil-Umlaufbahn)', 2800],
  ['Adamswiesenlift', 'Schlepplift', 600], ['Übungslift', 'Schlepplift', 200], ['Rimmlermoos-Lift I', 'Schlepplift', 500],
  ['Rimmlermoos-Lift II', 'Schlepplift', 500], ['Zauberteppich Kinderland', 'Förderband', 80], ['Trögllift', 'Schlepplift', 900],
  ['Kreuzwankl', '8er Sesselbahn', 1600], ['Hausbergbahn', 'Einseil-Umlauf-Bahn', 1900], ['Kandahar-Express', '4er Sesselbahn', 1500],
  ['Hexenkesselbahn', '2er Sesselbahn', 1100], ['Kreuzeckzubringer', 'Förderband', 60], ['Bernadeinlift', 'Schlepplift', 800],
  ['Längenfelderbahn', '2er Sesselbahn', 900], ['Osterfelderkopflift', 'Schlepplift', 600],
] as [string, string, number, ('area' | 'access')?][]).map(([id, type, lengthM, role]) =>
  ({ id, type, lengthM, area: 'garmisch-classic', open: true, ...(role ? { role } : {}) }));
/** The Gletscherbahn (summit to Platt) is a cable car inside the area. */
const ZUG_LIFTS: LiftInfo[] = ([
  ['Seilbahn Zugspitze', 'Pendelbahn', 4500], ['Zahnradbahn', 'Zahnradbahn', 11000], ['Zahnradbahn-Talstrecke', 'Zahnradbahn', 8000],
  ['Gletscherbahn', 'Pendelbahn', 1000, 'area'], ['Sonnenkar', '6er Sesselbahn', 1100], ['Wetterwandeck', '6er Sesselbahn', 900],
  ['Skilift Weißes Tal', 'Schlepplift', 900], ['Brunntallift', 'Schlepplift', 700],
] as [string, string, number, ('area' | 'access')?][]).map(([id, type, lengthM, role]) =>
  ({ id, type, lengthM, area: 'zugspitze', open: true, ...(role ? { role } : {}) }));
const LIFTS: Record<Area, LiftInfo[]> = {
  'garmisch-classic': GC_LIFTS, zugspitze: ZUG_LIFTS,
  wank: [{ id: 'Wankbahn', type: 'Einseil-Umlauf-Bahn', lengthM: 2800, area: 'wank', open: true }],
};
const ACCESS = new Set(['Alpspitzbahn', 'Kreuzeckbahn', 'Hausbergbahn', 'Seilbahn Zugspitze', 'Zahnradbahn',
  'Zahnradbahn-Talstrecke', 'Wankbahn']);

/** Whether a series rises (or stays) to its highest value and then only falls (or stays). */
function unimodal(xs: number[], tol = 1e-12): boolean {
  let i = 1;
  while (i < xs.length && xs[i] >= xs[i - 1] - tol) i++;
  while (i < xs.length && xs[i] <= xs[i - 1] + tol) i++;
  return i === xs.length;
}

const DAYS: [string, number, number, number][] = [
  ['weekday', 2027, 1, 12], ['school-holiday-weekday', 2027, 2, 10], ['saturday', 2027, 1, 16], ['sunday', 2027, 1, 17],
  ['holiday', 2027, 3, 26], ['peak-holiday', 2026, 12, 29],
];
/** Weathers whose forecast share stays the same all day (0 of the steps, or all of them). */
const WEATHERS: Partial<BusyInputs>[] = [
  { cloud: 1, sunnyHoursAhead: 0 }, { cloud: 0, sunnyHoursAhead: 24 }, { cloud: 0.3, sunnyHoursAhead: 0 },
  { cloud: 0.5, sunnyHoursAhead: 24, freshSnowCm: 20 }, { cloud: 0, sunnyHoursAhead: 24, freshSnowCm: 30, parkingFull: 1 },
  { cloud: 1, rainMmH: 1.5, windSummitMs: 16, parkingFull: 2 },
];

describe('busyness', () => {
  test('local time and calendar', () => {
    // New Year's Eve 23:30 UTC is 00:30 on 1 January in Berlin, a Friday and a public holiday (inside the peak span,
    // which ranks above it).
    expect(berlinParts(Date.UTC(2026, 11, 31, 23, 30))).toEqual({ y: 2027, m: 1, d: 1, weekday: 5, minutes: 30 });
    expect(dayKind(Date.UTC(2026, 11, 31, 23, 30))).toBe('peak-holiday');
    expect(berlinParts(Date.UTC(2026, 11, 31, 22, 30))).toEqual({ y: 2026, m: 12, d: 31, weekday: 4, minutes: 23 * 60 + 30 });
    expect(dayKind(Date.UTC(2028, 0, 1, 10))).toBe('holiday');                       // 1 Jan outside the table: still a holiday

    // Last Sunday of March 2027: clocks go forward at 01:00 UTC (02:00 -> 03:00 local).
    expect(berlinParts(Date.UTC(2027, 2, 28, 0, 30))).toMatchObject({ d: 28, weekday: 7, minutes: 90 });
    expect(berlinParts(Date.UTC(2027, 2, 28, 1, 30))).toMatchObject({ d: 28, minutes: 3 * 60 + 30 });
    expect(berlinParts(Date.UTC(2027, 2, 28, 6))).toMatchObject({ d: 28, minutes: 8 * 60 });   // 08:00 local = 06:00Z
    // Last Sunday of October 2026: clocks go back at 01:00 UTC (03:00 -> 02:00 local), so 02:30 happens twice.
    expect(berlinParts(Date.UTC(2026, 9, 25, 0, 30))).toMatchObject({ d: 25, weekday: 7, minutes: 150 });
    expect(berlinParts(Date.UTC(2026, 9, 25, 1, 30))).toMatchObject({ d: 25, weekday: 7, minutes: 150 });
    expect(berlinParts(Date.UTC(2026, 9, 25, 7))).toMatchObject({ d: 25, minutes: 8 * 60 });   // 08:00 local = 07:00Z
    // Local midnight in summer time is 22:00 UTC the day before.
    expect(berlinParts(Date.UTC(2027, 4, 15, 22, 1))).toMatchObject({ m: 5, d: 16, minutes: 1 });

    // The brief's cases.
    expect(kindOn(2027, 2, 10)).toBe('school-holiday-weekday');
    expect(kindOn(2027, 2, 13)).toBe('peak-holiday');
    expect(kindOn(2027, 1, 12)).toBe('weekday');
    // 29 Feb 2028 is a Tuesday in the 2028 carnival week, but the table does not cover 2027/28: plain weekday,
    // and the estimate says that school holidays are unknown.
    expect(kindOn(2028, 2, 29)).toBe('weekday');
    expect(estimate(inputs({ tMs: cet(2028, 2, 29, 11) })).missing).toContain('school holidays');
    expect(estimate(inputs()).missing).toBeUndefined();

    // Christmas: Christmas Eve is a school-holiday weekday, Christmas Day a public holiday, 26 Dec - 6 Jan peak,
    // 7 Jan still school holidays, Saturday 9 Jan an ordinary Saturday.
    expect(kindOn(2026, 12, 24)).toBe('school-holiday-weekday');
    expect(kindOn(2026, 12, 25)).toBe('holiday');
    expect(kindOn(2026, 12, 26)).toBe('peak-holiday');
    expect(kindOn(2027, 1, 6)).toBe('peak-holiday');
    expect(kindOn(2027, 1, 7)).toBe('school-holiday-weekday');
    expect(kindOn(2027, 1, 9)).toBe('saturday');
    expect(kindOn(2027, 1, 10)).toBe('sunday');
    // Carnival week: the weekends on either side are peak, the weekdays school holidays.
    expect(kindOn(2027, 2, 6)).toBe('peak-holiday');
    expect(kindOn(2027, 2, 14)).toBe('peak-holiday');
    expect(kindOn(2027, 2, 15)).toBe('weekday');
    expect(kindOn(2027, 2, 20)).toBe('saturday');
    // Easter 2027 is 28 March (computed): Good Friday 26 Mar, Easter Monday 29 Mar, Ascension 6 May; all public
    // holidays, inside or outside the school holidays. 2 Apr 2027 is an ordinary Friday of the Easter school holidays.
    expect(kindOn(2027, 3, 26)).toBe('holiday');
    expect(kindOn(2027, 3, 29)).toBe('holiday');
    expect(kindOn(2027, 4, 2)).toBe('school-holiday-weekday');
    expect(kindOn(2027, 5, 6)).toBe('holiday');
    expect(dayKind(Date.UTC(2027, 4, 27, 10))).toBe('holiday');                    // Corpus Christi 2027 (summer time)
    expect(dayKind(Date.UTC(2028, 3, 14, 10))).toBe('holiday');                    // Good Friday 2028 (Easter 16 Apr)
    expect(dayKind(Date.UTC(2028, 3, 13, 10))).toBe('weekday');
    expect(kindOn(2027, 5, 1)).toBe('holiday');                                   // a Saturday, still a holiday
    expect(kindOn(2026, 11, 4)).toBe('school-holiday-weekday');                   // autumn holidays
    expect(kindOn(2026, 11, 18)).toBe('school-holiday-weekday');                  // Buß- und Bettag, no school
  });

  test('closed means zero', () => {
    const lifts: LiftInfo[] = [{ id: 'a', type: '8er Sesselbahn', lengthM: 1500, area: 'garmisch-classic', open: false }];
    for (const [o, why] of [
      [{ liftsOpen: 0, liftsTotal: 18 }, 'lifts closed'],
      [{ liftsOpen: 0, liftsTotal: 18, tMs: cet(2026, 12, 26, 11), cloud: 0, freshSnowCm: 40, parkingFull: 2 }, 'lifts closed'],
      [{ pistesOpen: 0, pistesTotal: 25 }, 'no pistes open'],
    ] as [Partial<BusyInputs>, string][]) {
      const e = estimate(inputs(o));
      wellFormed(e);
      expect(e).toMatchObject({ level: 0, label: 'closed', load: 0, skiers: 0, reasons: [why] });
      expect(queueMinutes(lifts, e).get('a')).toBe(0);
      expect(skiersPerPiste([{ id: 'p', lengthM: 1000, difficulty: 'easy', open: true }], e).get('p')).toBe(0);
    }
    // No lift open but the total unknown, in the season: not "closed", and the estimate says the status is missing.
    const unknown = estimate(inputs({ liftsOpen: 0, liftsTotal: 0 }));
    wellFormed(unknown);
    expect(unknown.level).toBeGreaterThan(0);
    expect(unknown.missing).toContain('lift status');
  });

  test('lift status old, unavailable or switched off: the last counts for 3 hours and said so, then no level', () => {
    const sunnySat = { tMs: cet(2027, 1, 16, 11), cloud: 0, sunnyHoursAhead: 5 };
    const fresh = estimate(inputs({ ...sunnySat }));
    wellFormed(fresh);
    expect(fresh).toMatchObject({ uncertain: false, uncertainWhy: '', liftSource: 'page' });
    expect(fresh.level).toBeGreaterThanOrEqual(3);
    // the last page's counts, 50 minutes old: the same level, said to be uncertain
    const old = estimate(inputs({ ...sunnySat, liftSource: 'old', liftsAgeMs: 50 * MIN }));
    wellFormed(old);
    expect(old).toMatchObject({ level: fresh.level, load: fresh.load, uncertain: true, uncertainWhy: 'lift status is 50 minutes old' });
    expect(old.missing).toContain('lift status');
    // a closed page stays closed while it is old: never the "all open" of an unknown total
    const closed = estimate(inputs({ ...sunnySat, liftsOpen: 0, liftSource: 'old', liftsAgeMs: 170 * MIN }));
    wellFormed(closed);
    expect(closed).toMatchObject({ level: 0, label: 'closed', reasons: ['lifts closed'], uncertain: true, uncertainWhy: 'lift status is 170 minutes old' });
    const refused = estimate(inputs({ ...sunnySat, liftsOpen: 0, liftSource: 'old', liftsAgeMs: 2 * MIN, liftsUnavailable: true }));
    expect(refused).toMatchObject({ level: 0, uncertain: true, uncertainWhy: LIFT_STATUS.unavailable });
    // older than 3 hours, without any known lift, or with no page at all: no level, never a guess
    for (const o of [{ liftSource: 'old', liftsAgeMs: B.oldStatusMaxMs + 1 }, { liftSource: 'old', liftsAgeMs: NaN },
      { liftSource: 'old', liftsAgeMs: MIN, liftsOpen: 0, liftsTotal: 0 }, { liftSource: 'none' },
      { liftSource: 'none', tMs: cet(2026, 10, 1, 11) }, { liftSource: 'none', tMs: cet(2027, 1, 16, 23) }] as Partial<BusyInputs>[]) {
      const e = estimate(inputs({ ...sunnySat, ...o }));
      wellFormed(e);
      expect(e, JSON.stringify(o)).toMatchObject({ level: null, label: NO_LEVEL_LABEL, load: 0, skiers: 0, reasons: [], uncertain: true,
        uncertainWhy: LIFT_STATUS.unavailable, liftSource: 'none' });
      expect(e.flows).toBeUndefined();
      expect(queueMinutes(LIFTS['garmisch-classic'], e).get('Kreuzeckbahn')).toBe(0);
      expect([...skiersPerPiste([{ id: 'p', lengthM: 1000, difficulty: 'easy', open: true }], e).values()]).toEqual([0]);
    }
    expect(estimate(inputs({ ...sunnySat, liftSource: 'old', liftsAgeMs: B.oldStatusMaxMs })).level).toBe(fresh.level);
    // switched off by the user: the plan's rule (all open in the season), said to be uncertain
    const off = estimate(inputs({ ...sunnySat, liftsOpen: 0, liftsTotal: 0, liftSource: 'off' }));
    wellFormed(off);
    expect(off.level).toBeGreaterThanOrEqual(3);
    expect(off).toMatchObject({ uncertain: true, uncertainWhy: LIFT_STATUS.switchedOff });
    expect(B.oldStatusMaxMs).toBe(3 * HOUR);
    expect([BUSYNESS_LABEL, NO_LEVEL_LABEL, LIFT_STATUS.unavailable, LIFT_STATUS.switchedOff])
      .toEqual(['Busyness: estimate, not a count', 'unknown', 'lift status unavailable', 'lift status switched off']);
  });

  test('night means zero', () => {
    const sunnyPeak = { cloud: 0, freshSnowCm: 30, sunnyHoursAhead: 8, parkingFull: 2 };
    for (const area of ['garmisch-classic', 'zugspitze', 'wank'] as const) {
      for (const [h, min] of [[3, 0], [7, 0], [7, 59], [17, 30], [20, 0], [23, 59]]) {
        // No status: the clock says closed.
        const e = estimate(inputs({ ...sunnyPeak, area, tMs: cet(2026, 12, 27, h, min), liftsOpen: 0, liftsTotal: 0 }));
        wellFormed(e);
        expect(e).toMatchObject({ level: 0, label: 'closed', load: 0, skiers: 0, reasons: ['lifts closed'] });
        // The status says lifts are open: the clock alone does not claim "closed"; quiet, nobody drawn.
        const o = estimate(inputs({ ...sunnyPeak, area, tMs: cet(2026, 12, 27, h, min) }));
        wellFormed(o);
        expect(o).toMatchObject({ level: 1, label: 'quiet', load: 0, skiers: 0 });
        expect(o.reasons).toEqual([h < 12 ? 'early' : 'late in the day']);
        expect([...queueMinutes(LIFTS[area], o).values()].every((v) => v === 0)).toBe(true);
      }
    }
    // The same at 03:00 and 20:00 local in summer time (Zugspitze glacier, early May).
    for (const t of [Date.UTC(2027, 4, 1, 1), Date.UTC(2027, 4, 1, 18)]) {
      expect(estimate(inputs({ area: 'zugspitze', tMs: t })).load).toBe(0);
    }
    // The Zugspitze day starts half an hour later and ends a quarter of an hour earlier than Garmisch-Classic's.
    const noStatus = { liftsOpen: 0, liftsTotal: 0 };
    for (const [h, min] of [[8, 20], [16, 35]]) {
      expect(estimate(inputs({ ...noStatus, tMs: cet(2027, 1, 12, h, min) })).level).toBeGreaterThan(0);
      expect(estimate(inputs({ ...noStatus, area: 'zugspitze', tMs: cet(2027, 1, 12, h, min) })).level).toBe(0);
    }
  });

  /**
   * Sweeps one day minute by minute over the operating hours (07:45-17:15) with every input held constant and returns
   * what broke: load and level must rise once and fall once, load must move by less than 0.03 a minute, and each
   * lift's queue must follow the load (an access lift: each half of the day on its own, as it has a morning wave up
   * and may have an afternoon wave down).
   */
  function flicker(area: Area, [name, y, m, d]: (typeof DAYS)[number], wx: Partial<BusyInputs>): string[] {
    const from = 7 * 60 + 45, to = 17 * 60 + 15, noon = 12 * 60 - from;
    const base = inputs({ area, ...wx });
    const lifts = LIFTS[area];
    const loads: number[] = [], levels: number[] = [];
    const queues = new Map<string, number[]>(lifts.map((l) => [l.id, []]));
    for (let min = from; min <= to; min++) {
      const e = estimate({ ...base, tMs: cet(y, m, d, 0, min) });
      loads.push(e.load);
      if (levels.length === 0 || levels[levels.length - 1] !== e.level) levels.push(e.level ?? NaN);
      for (const [id, q] of queueMinutes(lifts, e)) queues.get(id)!.push(q);
    }
    const what = `${area} ${name} ${JSON.stringify(wx)}`;
    const broken: string[] = [];
    if (!unimodal(loads)) broken.push(`${what}: load`);
    // The level rises once and falls once: it never goes back to a level it has left on the same side of the day.
    if (!unimodal(levels, 0)) broken.push(`${what}: levels ${levels.join(' ')}`);
    for (let i = 1; i < loads.length; i++) {
      if (Math.abs(loads[i] - loads[i - 1]) >= 0.03) broken.push(`${what}: load step at minute ${from + i}`);
    }
    for (const [id, qs] of queues) {
      if (ACCESS.has(id) ? !unimodal(qs.slice(0, noon)) || !unimodal(qs.slice(noon)) : !unimodal(qs)) broken.push(`${what}: ${id}`);
    }
    return broken;
  }

  test('the day rises once and falls once: no flicker (the risky days)', () => {
    // The combinations where flicker was found or is most likely:
    // - a load that ends near a level threshold through the lunch dip: overcast Saturday (busy, 0.70) and
    //   sunny weekday with fresh snow (busy, about 0.46, just above 0.45);
    // - the car-park evidence ramping in with the profile, under weather that fights it (rain and wind);
    // - the load clamp at 1.3 on a sunny powder day in the Christmas week, with a car park occupied;
    // - the Zugspitze's own, later profile, and the Wank's damped load.
    const day = (k: string): (typeof DAYS)[number] => DAYS.find((x) => x[0] === k)!;
    const cases: [Area, string, Partial<BusyInputs>][] = [
      ['garmisch-classic', 'saturday', WEATHERS[0]],
      ['garmisch-classic', 'weekday', WEATHERS[3]],
      ['garmisch-classic', 'holiday', WEATHERS[5]],
      ['garmisch-classic', 'peak-holiday', WEATHERS[4]],
      ['zugspitze', 'saturday', WEATHERS[3]],
      ['zugspitze', 'sunday', WEATHERS[5]],
      ['wank', 'peak-holiday', WEATHERS[4]],
    ];
    expect(cases.flatMap(([area, k, wx]) => flicker(area, day(k), wx))).toEqual([]);
  });

  test('the day rises once and falls once: no flicker (every area, day kind and weather)', () => {
    const broken: string[] = [];
    for (const area of ['garmisch-classic', 'zugspitze', 'wank'] as const) {
      for (const day of DAYS) for (const wx of WEATHERS) broken.push(...flicker(area, day, wx));
    }
    expect(broken).toEqual([]);
  }, 20_000);

  test('the forecast makes no step on the full hour', () => {
    // The caller counts the sunny hourly forecast steps from now (now, now + 1 h, … before 16:00), either every
    // minute (as the engine does) or once at each full hour, held until the next.
    const count = (minutes: number, coverAt: (hour: number) => number): number => {
      let n = 0;
      for (let k = 0; minutes + k * 60 < 16 * 60; k++) if (coverAt(Math.floor((minutes + k * 60) / 60)) < 0.3) n++;
      return n;
    };
    const patterns: [string, (h: number) => number][] = [['all sunny', () => 0.1], ['all cloudy', () => 0.9]];
    for (const [name, coverAt] of patterns) {
      for (const cloud of [0, 0.5, 1]) {
        for (const hourly of [false, true]) {
          let prev = NaN;
          for (let min = 7 * 60 + 59; min <= 17 * 60; min++) {
            const sunnyHoursAhead = count(hourly ? min - (min % 60) : min, coverAt);
            const e = estimate(inputs({ tMs: cet(2027, 1, 16, 0, min), cloud, sunnyHoursAhead }));
            if (min % 60 === 0 && !Number.isNaN(prev)) {
              expect(Math.abs(e.load - prev), `${name} cloud ${cloud} hourly ${hourly} at ${min / 60}:00`).toBeLessThanOrEqual(0.01);
            }
            prev = e.load;
          }
        }
      }
    }
  });

  test('ordering makes sense', () => {
    const christmas = estimate(inputs({ tMs: cet(2026, 12, 26, 11), cloud: 0, freshSnowCm: 30, sunnyHoursAhead: 5 }));
    const january = estimate(inputs());
    wellFormed(christmas);
    wellFormed(january);
    expect(christmas.load).toBeGreaterThan(january.load);
    expect(christmas.level).toBe(4);
    expect(christmas.reasons).toContain('Christmas holidays');
    expect(estimate(inputs({ rainMmH: 2 })).load).toBeLessThan(january.load);
    expect(estimate(inputs({ windSummitMs: 25 })).load).toBeLessThan(january.load);
    expect(estimate(inputs({ liftsOpen: 6 })).load).toBeLessThan(estimate(inputs({ liftsOpen: 12 })).load);

    // Each single change moves load the expected way, over 500 seeded situations with everything known.
    const r = rng(4);
    const day0 = cet(2026, 12, 1, 0);
    type Field = 'cloud' | 'rainMmH' | 'snowMmH' | 'windSummitMs' | 'tempC' | 'freshSnowCm' | 'sunnyHoursAhead'
      | 'liftsOpen' | 'parkingFull';
    const up: Record<Field, 1 | -1> = { cloud: -1, rainMmH: -1, snowMmH: -1, windSummitMs: -1, tempC: 1,
      freshSnowCm: 1, sunnyHoursAhead: 1, liftsOpen: 1, parkingFull: 1 };
    for (let i = 0; i < 500; i++) {
      const liftsTotal = 1 + Math.floor(r() * 20);
      const parkingTotal = Math.floor(r() * 4);
      const base = inputs({
        tMs: day0 + Math.floor(r() * 150) * 24 * HOUR + Math.floor((8 + r() * 9.5) * 60) * MIN,
        area: (['garmisch-classic', 'zugspitze', 'wank'] as const)[Math.floor(r() * 3)],
        liftsTotal, liftsOpen: 1 + Math.floor(r() * liftsTotal),
        parkingTotal, parkingFull: Math.floor(r() * (parkingTotal + 1)),
        cloud: r(), rainMmH: r() * 3, snowMmH: r() * 5, windSummitMs: r() * 30, tempC: -25 + r() * 30,
        freshSnowCm: r() * 40, sunnyHoursAhead: r() * 8,
      });
      const before = estimate(base).load;
      for (const f of Object.keys(up) as Field[]) {
        const next = { ...base };
        if (f === 'cloud') next.cloud = Math.min(1, base.cloud + 0.3);
        else if (f === 'liftsOpen') next.liftsOpen = Math.min(base.liftsTotal, base.liftsOpen + 1);
        else if (f === 'parkingFull') next.parkingFull = Math.min(base.parkingTotal, base.parkingFull + 1);
        else next[f] = base[f] + (f === 'rainMmH' ? 0.3 : 4);
        const after = estimate(next).load;
        if (up[f] > 0) expect(after, `${f} up, case ${i}`).toBeGreaterThanOrEqual(before - 1e-12);
        else expect(after, `${f} up, case ${i}`).toBeLessThanOrEqual(before + 1e-12);
      }
    }
  });

  test('bounded, and absurd inputs are reported, not guessed', () => {
    const r = rng(9);
    const odd = [NaN, Infinity, -Infinity, -1, -50, 0, 1e9, 0.5];
    const pick = (normal: number): number => (r() < 0.3 ? odd[Math.floor(r() * odd.length)] : normal);
    const areas = ['garmisch-classic', 'zugspitze', 'wank'] as const;
    for (let i = 0; i < 2000; i++) {
      const inp: BusyInputs = {
        tMs: r() < 0.02 ? NaN : Date.UTC(2026, 9, 1) + Math.floor(r() * 900 * 24 * 60) * MIN,
        area: areas[Math.floor(r() * 3)],
        liftsOpen: pick(Math.floor(r() * 20)), liftsTotal: pick(Math.floor(r() * 20)),
        pistesOpen: pick(Math.floor(r() * 30)), pistesTotal: pick(Math.floor(r() * 30)),
        parkingFull: pick(Math.floor(r() * 4)), parkingTotal: pick(Math.floor(r() * 4)),
        cloud: pick(r()), rainMmH: pick(r() * 5), snowMmH: pick(r() * 5), windSummitMs: pick(r() * 40),
        tempC: pick(-30 + r() * 40), freshSnowCm: pick(r() * 60), sunnyHoursAhead: pick(r() * 9),
      };
      const e = estimate(inp);
      wellFormed(e);
      for (const q of queueMinutes(LIFTS[inp.area], e).values()) expect(q >= 0 && q <= 30 && q % 5 === 0).toBe(true);
      if (!Number.isFinite(inp.tMs)) expect(e.missing).toContain('time');
      if (Number.isNaN(inp.cloud) || inp.rainMmH < 0 || inp.snowMmH < 0 || inp.windSummitMs < 0) {
        expect(e.missing).toContain('weather');
      }
      if (inp.freshSnowCm < 0 || Number.isNaN(inp.freshSnowCm)) expect(e.missing).toContain('fresh snow');
      if (inp.parkingFull > inp.parkingTotal) expect(e.missing).toContain('car parks');
    }
    // Values a rounding error outside their range count as the edge, not as absurd.
    const sunny = { cloud: 0, sunnyHoursAhead: 5 };
    expect(estimate(inputs({ cloud: 1 + 1e-12, sunnyHoursAhead: 5 }))).toEqual(estimate(inputs({ cloud: 1, sunnyHoursAhead: 5 })));
    expect(estimate(inputs({ ...sunny, cloud: -1e-4 }))).toEqual(estimate(inputs(sunny)));
    expect(estimate(inputs({ ...sunny, rainMmH: -1e-9 }))).toEqual(estimate(inputs(sunny)));
    // Cloud unknown, forecast known: the forecast is still used.
    expect(estimate(inputs({ cloud: NaN, sunnyHoursAhead: 5 })).load).toBeGreaterThan(estimate(inputs({ cloud: NaN })).load);
    // An area or a difficulty that names an object property is not looked up on the prototype.
    for (const area of ['constructor', '__proto__', 'toString']) {
      const e = estimate(inputs({ area: area as Area }));
      wellFormed(e);
      expect(e.load).toBe(0);
    }
  });

  test('calibration: very busy is the exception', () => {
    const sun = { cloud: 0, sunnyHoursAhead: 5 };
    const storm = { windSummitMs: 24, liftsOpen: 9, snowMmH: 3 };
    const sat = cet(2027, 1, 16, 11);
    const zug = { area: 'zugspitze' as const, liftsOpen: 6, liftsTotal: 8, parkingTotal: 3 };
    const cases: [string, Partial<BusyInputs>, string, number][] = [
      ['overcast Saturday', { tMs: sat }, 'busy', 0.70],
      ['sunny Saturday', { tMs: sat, ...sun }, 'very busy', 0.98],
      ['overcast Christmas week', { tMs: cet(2026, 12, 29, 11) }, 'very busy', 0.82],
      ['sunny weekday', sun, 'moderate', 0.40],
      ['storm Saturday, one car park occupied', { tMs: sat, ...storm, parkingFull: 1 }, 'moderate', 0.31],
      ['Zugspitze overcast Tuesday, one car park occupied', { ...zug, parkingFull: 1 }, 'moderate', 0.43],
      ['sunny Saturday at -20 °C', { tMs: sat, ...sun, tempC: -20 }, 'busy', 0.69],
    ];
    for (const [name, o, label, load] of cases) {
      const e = estimate(inputs(o));
      expect(e.label, name).toBe(label);
      expect(Math.abs(e.load - load), name).toBeLessThanOrEqual(0.03);
    }
  });

  test('car parks full raise the estimate, weighed against the weather', () => {
    const rainy = inputs({ rainMmH: 2, parkingTotal: 3 });
    const none = estimate(rainy);
    const one = estimate({ ...rainy, parkingFull: 1 });
    const all = estimate({ ...rainy, parkingFull: 3 });
    expect(one.load).toBeGreaterThan(none.load);
    expect(all.load).toBeGreaterThan(one.load);
    expect(all.load).toBeLessThan(B.parkingAllFull);                       // the rain keeps its say
    expect(one.reasons).toContain('car parks full');
    expect(none.reasons).not.toContain('car parks full');
    // A sunny Saturday is already busier than the car parks suggest: no effect, no reason.
    const sunny = inputs({ tMs: cet(2027, 1, 16, 11), cloud: 0, sunnyHoursAhead: 5 });
    expect(estimate({ ...sunny, parkingFull: 2 }).load).toBe(estimate(sunny).load);
    expect(estimate({ ...sunny, parkingFull: 2 }).reasons).not.toContain('car parks full');
    // Not before the morning has started (profile below 0.3 at 08:20) and not when the report contradicts itself.
    expect(estimate({ ...rainy, parkingFull: 3, tMs: cet(2027, 1, 12, 8, 20) }).load)
      .toBe(estimate({ ...rainy, tMs: cet(2027, 1, 12, 8, 20) }).load);
    const absurd = estimate({ ...rainy, parkingFull: 5 });
    expect(absurd.load).toBe(none.load);
    expect(absurd.missing).toContain('car parks');
  });

  test('season, pistes and the non-ski area', () => {
    const sunnySat = { cloud: 0, sunnyHoursAhead: 5, tempC: 2 };
    // Summer: the cable cars run, no piste is open.
    const july = estimate(inputs({ ...sunnySat, tMs: Date.UTC(2027, 6, 10, 9), pistesOpen: 0, pistesTotal: 25 }));
    expect(july).toMatchObject({ level: 0, label: 'closed', reasons: ['no pistes open'] });
    // Today, before Garmisch-Classic opens, with no status: closed, outside the usual season, status named missing.
    const preSeason = estimate(inputs({ ...sunnySat, tMs: cet(2026, 12, 5, 11), liftsOpen: 0, liftsTotal: 0 }));
    expect(preSeason).toMatchObject({ level: 0, label: 'closed', reasons: ['outside the usual season'] });
    expect(preSeason.missing).toContain('lift status');
    // The status, when known, wins over the season window.
    expect(estimate(inputs({ ...sunnySat, tMs: cet(2026, 12, 5, 11) })).level).toBeGreaterThan(0);
    expect(estimate(inputs({ ...sunnySat, tMs: cet(2026, 12, 5, 11), liftsOpen: 0, liftsTotal: 0, pistesOpen: 4, pistesTotal: 25 })).level)
      .toBeGreaterThan(0);
    // The Zugspitze season has started: no status means "less certain", not "closed".
    const zug = estimate(inputs({ ...sunnySat, area: 'zugspitze', tMs: cet(2026, 12, 5, 11), liftsOpen: 0, liftsTotal: 0 }));
    expect(zug.level).toBeGreaterThan(0);
    expect(zug.missing).toContain('lift status');

    // The Wank has no skiing: no figures on pistes, damped levels, a queue only at its cable car.
    const peak = { tMs: cet(2026, 12, 29, 11), cloud: 0, sunnyHoursAhead: 5, freshSnowCm: 30 };
    const wank = estimate(inputs({ ...peak, area: 'wank', liftsOpen: 1, liftsTotal: 1, pistesOpen: 0, pistesTotal: 2 }));
    wellFormed(wank);
    expect(wank.skiers).toBe(0);
    expect(wank.level).toBeGreaterThan(0);
    expect(wank.load).toBeCloseTo(estimate(inputs(peak)).load * B.nonSkiShare, 12);
    expect(estimate(inputs({ area: 'wank', liftsOpen: 1, liftsTotal: 1 })).label).toBe('quiet');   // overcast weekday
    expect([...skiersPerPiste([{ id: 'p', lengthM: 1000, difficulty: 'easy', open: true }], wank).values()]).toEqual([0]);
    const wankQueues = queueMinutes([...LIFTS.wank, { id: 'tow', type: 'Schlepplift', lengthM: 300, area: 'wank', open: true }],
      { ...wank, flows: { upPerHour: 1e5, downPerHour: 0 } });
    expect(wankQueues.get('Wankbahn')).toBeGreaterThan(0);
    expect(wankQueues.get('tow')).toBe(0);
  });

  test('queues', () => {
    const area = 'garmisch-classic';
    const lifts: LiftInfo[] = [
      { id: 'gondola', type: 'Einseil-Umlauf-Bahn', lengthM: 2000, area, open: true, role: 'area' },
      { id: 'chair', type: '2er Sesselbahn', lengthM: 2000, area, open: true },
      { id: 'shut', type: 'Schlepplift', lengthM: 800, area, open: false },
      { id: 'elsewhere', type: 'Pendelbahn', lengthM: 4500, area: 'zugspitze', open: true },
    ];
    const base = estimate(inputs());
    let chairFirst = false;
    let prevChair = 0;
    for (let skiers = 0; skiers <= 20_000; skiers += 50) {
      const q = queueMinutes(lifts, { ...base, skiers });
      expect(q.has('elsewhere')).toBe(false);                     // another area's lift is not this estimate's
      expect(q.get('shut')).toBe(0);
      for (const v of q.values()) {
        expect(v % 5).toBe(0);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(30);
      }
      expect(q.get('chair')!).toBeGreaterThanOrEqual(q.get('gondola')!);
      expect(q.get('chair')!).toBeGreaterThanOrEqual(prevChair);    // more people never shorten a queue
      prevChair = q.get('chair')!;
      if (q.get('chair')! > 0 && q.get('gondola') === 0) chairFirst = true;
    }
    expect(chairFirst).toBe(true);
    expect(queueMinutes(lifts, { ...base, skiers: 100_000 }).get('chair')).toBe(30);
    expect([...queueMinutes(lifts, { ...base, skiers: 500 }).values()].every((v) => v === 0)).toBe(true);
    // The Trögllift (a T-bar) does not queue before the eight-seat Kreuzwankl; nor does a conveyor without a length.
    const mixed: LiftInfo[] = [
      { id: 't-bar', type: 'Schlepplift', lengthM: 900, area, open: true },
      { id: '8er', type: '8er Sesselbahn', lengthM: 1600, area, open: true },
      { id: 'carpet', type: 'Förderband', area, open: true },
    ];
    for (let skiers = 0; skiers <= 20_000; skiers += 250) {
      const q = queueMinutes(mixed, { ...base, skiers });
      expect(q.get('t-bar')!).toBeLessThanOrEqual(q.get('8er')!);
      expect(q.get('carpet')!).toBeLessThanOrEqual(q.get('8er')!);
    }

    // The real lift list on a sunny Christmas Saturday with fresh snow: the valley lifts queue in the morning wave
    // and not at midday; the chairs carry the midday queue; conveyors and nursery lifts stay clear; nothing sits at
    // the 30-minute display limit for more than an hour.
    const peak = (h: number, min = 0): Map<string, number> => queueMinutes(GC_LIFTS, estimate(inputs({
      tMs: cet(2026, 12, 26, h, min), cloud: 0, sunnyHoursAhead: 8, freshSnowCm: 30 })));
    expect(peak(9, 30).get('Alpspitzbahn')!).toBeGreaterThanOrEqual(10);
    expect(peak(13).get('Alpspitzbahn')).toBe(0);
    expect(peak(9, 30).get('Hexenkesselbahn')!).toBeLessThan(peak(13).get('Hexenkesselbahn')!);
    for (const id of ['Zauberteppich Kinderland', 'Kreuzeckzubringer', 'Übungslift']) {
      for (const h of [9, 11, 13, 15]) expect(peak(h).get(id), `${id} ${h}:00`).toBe(0);
    }
    const atLimit = new Map<string, number>();
    for (let min = 8 * 60; min < 17 * 60; min++) {
      for (const [id, q] of peak(0, min)) if (q >= 30) atLimit.set(id, (atLimit.get(id) ?? 0) + 1);
    }
    for (const [id, n] of atLimit) expect(n, id).toBeLessThanOrEqual(60);
    // An overcast Tuesday: no queues anywhere.
    for (const h of [9, 11, 13, 15]) {
      expect([...queueMinutes(GC_LIFTS, estimate(inputs({ tMs: cet(2027, 1, 12, h) }))).values()].every((v) => v === 0)).toBe(true);
    }

    // Capacities from the resort's own wording and from the map's lift types.
    const caps: [string, number][] = [
      ['Pendelbahn', 580], ['Zahnradbahn', 500], ['ZUB (Zweiseil-Umlaufbahn)', 2000], ['Einseil-Umlauf-Bahn', 2000],
      ['Gondelbahn', 2000], ['8er Sesselbahn', 3200], ['6er-Sesselbahn', 2600], ['4er Sesselbahn', 2000],
      ['2er Sesselbahn', 1200], ['Schlepplift', 900], ['Skilift', 900], ['Förderband', 600], ['Zauberteppich', 600],
      ['cable_car', 580], ['gondola', 2000], ['chair_lift', 2000], ['t-bar', 900], ['drag_lift', 900],
      ['magic_carpet', 600], ['funicular', 500], ['', 1000], ['Hubschrauber', 1000], ['3er Sesselbahn', 2000],
    ];
    for (const [type, cap] of caps) expect(liftCapacityPerHour(type), type).toBe(cap);
  });

  test('sightseers queue at the Zugspitze access lifts, and only there', () => {
    const at = (y: number, m: number, d: number, h: number, min: number, wx: Partial<BusyInputs>): BusyEstimate =>
      estimate(inputs({ area: 'zugspitze', liftsOpen: 8, liftsTotal: 8, parkingTotal: 3, tempC: -8, tMs: cet(y, m, d, h, min), ...wx }));
    const valley = (e: BusyEstimate): number[] => {
      const q = queueMinutes(ZUG_LIFTS, e);
      return ['Seilbahn Zugspitze', 'Zahnradbahn'].map((id) => q.get(id)!);
    };
    const sunny = { cloud: 0, sunnyHoursAhead: 8 }, overcast = { cloud: 1, sunnyHoursAhead: 0 };
    const peak = { ...sunny, freshSnowCm: 30 };
    // The reviewer's three cases, as ranges.
    const within = (vs: number[], lo: number, hi: number): void => {
      for (const v of vs) {
        expect(v).toBeGreaterThanOrEqual(lo);
        expect(v).toBeLessThanOrEqual(hi);
      }
    };
    const sunnySat = valley(at(2027, 1, 16, 9, 30, sunny));
    within(sunnySat, 10, 30);                                                          // reviewer: 20
    within(valley(at(2026, 12, 26, 9, 30, peak)), 20, 30);                             // reviewer: 30
    within(valley(at(2026, 12, 26, 15, 0, peak)), 5, 20);                              // reviewer: 10, going down
    const grey = valley(at(2027, 1, 16, 9, 30, overcast));
    within(grey, 0, 10);                                                               // reviewer: 5
    grey.forEach((v, i) => expect(v).toBeLessThan(sunnySat[i]));
    // A foggy Tuesday brings few: no queue.
    expect(valley(at(2027, 1, 12, 9, 30, overcast))).toEqual([0, 0]);
    // Midday has no access queue; nothing sits at the 30-minute display limit for more than an hour.
    expect(valley(at(2026, 12, 26, 12, 0, peak))).toEqual([0, 0]);
    let atLimit = 0;
    for (let min = 8 * 60; min < 17 * 60; min++) if (valley(at(2026, 12, 26, 0, min, peak)).some((v) => v >= 30)) atLimit++;
    expect(atLimit).toBeLessThanOrEqual(60);
    // Sightseers never enter the load, the level or the skiers: those match the skier model alone.
    const e = at(2026, 12, 26, 9, 30, peak);
    expect(e.skiers).toBeCloseTo(e.load * B.areas.zugspitze.fullDay, 9);
    // No sightseers at Garmisch-Classic or the Wank; and outside the season, without a status, nothing queues.
    expect(B.areas['garmisch-classic'].sightseers ?? 0).toBe(0);
    expect(B.areas.wank.sightseers ?? 0).toBe(0);
    const july = estimate(inputs({ area: 'zugspitze', liftsOpen: 0, liftsTotal: 0, tMs: Date.UTC(2027, 6, 10, 8), ...sunny }));
    expect(july.label).toBe('closed');
    expect([...queueMinutes(ZUG_LIFTS, july).values()].every((v) => v === 0)).toBe(true);
  });

  test('skiers per piste sum to the total and closed pistes get none', () => {
    const pistes = [
      { id: 'kandahar', lengthM: 3300, difficulty: 'advanced', open: true },
      { id: 'blue', lengthM: 1500, difficulty: 'easy', open: true },
      { id: 'red', lengthM: 1500, difficulty: 'intermediate', open: true },
      { id: 'nursery', lengthM: 200, difficulty: 'novice', open: true },
      { id: 'route', lengthM: 2000, difficulty: 'freeride', open: true },
      { id: 'closed', lengthM: 2500, difficulty: 'easy', open: false },
      { id: 'odd1', lengthM: 500, difficulty: 'constructor', open: true },
      { id: 'odd2', lengthM: 500, difficulty: '__proto__', open: true },
      { id: 'odd3', lengthM: 500, difficulty: 'toString', open: true },
    ];
    const base = estimate(inputs());
    for (let skiers = 0; skiers <= 9000; skiers += 37.3) {
      const m = skiersPerPiste(pistes, { ...base, skiers });
      let sum = 0;
      for (const v of m.values()) {
        expect(Number.isInteger(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
        sum += v;
      }
      expect(sum).toBe(Math.round(skiers * B.onPisteShare));
      expect(m.get('closed')).toBe(0);
      expect(m.get('blue')!).toBeGreaterThanOrEqual(m.get('red')!);
    }
    const m = skiersPerPiste(pistes, { ...base, skiers: 4000 });
    expect(m.get('blue')!).toBeGreaterThan(m.get('red')!);
    expect(m.get('red')!).toBeGreaterThan(m.get('route')!);
    expect(m.get('odd1')).toBe(m.get('odd3'));                     // unknown difficulties weigh as "other"
    expect(skiersPerPiste([], { ...base, skiers: 4000 }).size).toBe(0);
  });

  test('reasons are from the fixed list, at most three', () => {
    const cases: [Partial<BusyInputs>, string[]][] = [
      [{ tMs: cet(2026, 12, 26, 11), cloud: 0, freshSnowCm: 30, sunnyHoursAhead: 5 }, ['Christmas holidays', 'sunny', 'fresh snow']],
      [{ rainMmH: 2 }, ['rain', 'weekday']],
      [{ tMs: cet(2027, 1, 16, 11), windSummitMs: 25, liftsOpen: 4 }, ['strong wind at the top', 'few lifts open']],
      [{ tMs: cet(2027, 1, 12, 8, 30) }, ['early']],
      [{ tMs: cet(2027, 1, 12, 16, 15) }, ['late in the day']],
      [{ tMs: cet(2027, 1, 12, 12, 50) }, ['lunch time']],
      [{ tMs: cet(2027, 1, 16, 11), tempC: -20 }, ['weekend', 'very cold']],
      [{ tMs: cet(2027, 2, 10, 11) }, ['school holidays']],
      [{ tMs: cet(2026, 12, 25, 11) }, ['public holiday']],
    ];
    for (const [o, expected] of cases) {
      const e = estimate(inputs(o));
      wellFormed(e);
      for (const r of expected) expect(e.reasons, JSON.stringify(o)).toContain(r);
    }
  });
});
