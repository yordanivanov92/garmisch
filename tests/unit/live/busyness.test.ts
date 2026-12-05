import { describe, expect, test } from 'vitest';
import {
  B, berlinParts, dayKind, estimate, liftCapacityPerHour, queueMinutes, skiersPerPiste,
  type BusyEstimate, type BusyInputs, type LiftInfo,
} from '../../../src/live/busyness';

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
  'late in the day', 'lunch time', 'lifts closed']);
const LABELS = ['closed', 'quiet', 'moderate', 'busy', 'very busy'];

/** Checks every estimate must pass, whatever went in. */
function wellFormed(e: BusyEstimate): void {
  expect(Number.isFinite(e.load)).toBe(true);
  expect(e.load).toBeGreaterThanOrEqual(0);
  expect(e.load).toBeLessThanOrEqual(B.loadMax);
  expect(Number.isInteger(e.skiers / B.skiersStep)).toBe(true);
  expect(e.skiers).toBeGreaterThanOrEqual(0);
  expect(e.label).toBe(LABELS[e.level]);
  expect(e.basis).toBe('estimate');
  expect(e.reasons.length).toBeLessThanOrEqual(3);
  for (const r of e.reasons) expect(REASONS.has(r)).toBe(true);
  expect(new Set(e.reasons).size).toBe(e.reasons.length);
  // Nothing meant to be read by a person carries a number: no text may read as a count.
  for (const s of [e.label, ...e.reasons, ...(e.missing ?? [])]) expect(s).not.toMatch(/\d/);
  if (e.missing) expect(e.missing.length).toBeGreaterThan(0);
  if (e.level === 0) {
    expect(e.load).toBe(0);
    expect(e.skiers).toBe(0);
  } else {
    expect(e.load).toBeGreaterThan(0);
    const [q, m, b] = B.levels;
    expect(e.level).toBe(e.load < q ? 1 : e.load < m ? 2 : e.load < b ? 3 : 4);
  }
}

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
    for (const o of [
      { liftsOpen: 0, liftsTotal: 18 },
      { liftsOpen: 0, liftsTotal: 18, tMs: cet(2026, 12, 26, 11), cloud: 0, freshSnowCm: 40, parkingFull: 2 },
    ]) {
      const e = estimate(inputs(o));
      wellFormed(e);
      expect(e).toMatchObject({ level: 0, label: 'closed', load: 0, skiers: 0, reasons: ['lifts closed'] });
      expect(queueMinutes(lifts, e).get('a')).toBe(0);
      expect(skiersPerPiste([{ id: 'p', lengthM: 1000, difficulty: 'easy', open: true }], e).get('p')).toBe(0);
    }
    // No lift open but the total unknown: not "closed", and the estimate says the lift status is missing.
    const unknown = estimate(inputs({ liftsOpen: 0, liftsTotal: 0 }));
    wellFormed(unknown);
    expect(unknown.level).toBeGreaterThan(0);
    expect(unknown.missing).toContain('lift status');
  });

  test('night means zero', () => {
    const sunnyPeak = { tMs: 0, cloud: 0, freshSnowCm: 30, sunnyHoursAhead: 8, parkingFull: 2 };
    for (const area of ['garmisch-classic', 'zugspitze', 'wank'] as const) {
      for (const [h, min] of [[3, 0], [7, 0], [7, 59], [17, 30], [20, 0], [23, 59]]) {
        const e = estimate(inputs({ ...sunnyPeak, area, tMs: cet(2026, 12, 27, h, min) }));
        wellFormed(e);
        expect(e).toMatchObject({ level: 0, label: 'closed', load: 0, skiers: 0, reasons: ['lifts closed'] });
      }
    }
    // The same at 03:00 and 20:00 local in summer time (Zugspitze glacier, early May).
    for (const t of [Date.UTC(2027, 4, 8, 1), Date.UTC(2027, 4, 8, 18)]) {
      expect(estimate(inputs({ area: 'zugspitze', tMs: t })).load).toBe(0);
    }
    // The Zugspitze day runs half an hour later: open at 16:50 when Garmisch-Classic has closed.
    expect(estimate(inputs({ tMs: cet(2027, 1, 12, 16, 50) })).level).toBe(0);
    expect(estimate(inputs({ area: 'zugspitze', tMs: cet(2027, 1, 12, 16, 50) })).level).toBeGreaterThan(0);
    // No jumps in time: over a whole day, load changes by little from one minute to the next.
    let prev = 0;
    for (let t = cet(2027, 1, 16, 0); t < cet(2027, 1, 17, 0); t += MIN) {
      const e = estimate(inputs({ tMs: t, cloud: 0.2, freshSnowCm: 12, sunnyHoursAhead: 4, parkingFull: 1 }));
      expect(Math.abs(e.load - prev)).toBeLessThan(0.05);
      prev = e.load;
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

  test('bounded and rounded', () => {
    const r = rng(9);
    const odd = [NaN, Infinity, -Infinity, -1, -50, 0, 1e9, 0.5];
    const pick = (normal: number): number => (r() < 0.3 ? odd[Math.floor(r() * odd.length)] : normal);
    const areas = ['garmisch-classic', 'zugspitze', 'wank'] as const;
    for (let i = 0; i < 2000; i++) {
      const inp: BusyInputs = {
        tMs: r() < 0.02 ? NaN : Date.UTC(2026, 9, 1) + Math.floor(r() * 900 * 24 * 60) * MIN,
        area: areas[Math.floor(r() * 3)],
        liftsOpen: pick(Math.floor(r() * 20)), liftsTotal: pick(Math.floor(r() * 20)),
        parkingFull: pick(Math.floor(r() * 4)), parkingTotal: pick(Math.floor(r() * 4)),
        cloud: pick(r()), rainMmH: pick(r() * 5), snowMmH: pick(r() * 5), windSummitMs: pick(r() * 40),
        tempC: pick(-30 + r() * 40), freshSnowCm: pick(r() * 60), sunnyHoursAhead: pick(r() * 9),
      };
      const e = estimate(inp);
      wellFormed(e);
      if (!Number.isFinite(inp.tMs)) expect(e.missing).toContain('time');
      if (Number.isNaN(inp.cloud) || inp.rainMmH < 0 || inp.snowMmH < 0 || inp.windSummitMs < 0) {
        expect(e.missing).toContain('weather');
      }
      if (inp.freshSnowCm < 0 || Number.isNaN(inp.freshSnowCm)) expect(e.missing).toContain('fresh snow');
      if (inp.parkingFull > inp.parkingTotal) expect(e.missing).toContain('car parks');
    }
  });

  test('car parks full lift the estimate', () => {
    const rainy = inputs({ rainMmH: 2, parkingTotal: 3 });
    const none = estimate(rainy);
    const one = estimate({ ...rainy, parkingFull: 1 });
    const all = estimate({ ...rainy, parkingFull: 3 });
    expect(none.load).toBeLessThan(0.3);
    expect(one.load).toBeGreaterThanOrEqual(0.75);
    expect(all.load).toBeGreaterThanOrEqual(0.9);
    expect(one.reasons).toContain('car parks full');
    expect(none.reasons).not.toContain('car parks full');
    // Not before the morning has started (profile below 0.3 at 08:20) and not when the report contradicts itself.
    expect(estimate({ ...rainy, parkingFull: 3, tMs: cet(2027, 1, 12, 8, 20) }).load)
      .toBe(estimate({ ...rainy, tMs: cet(2027, 1, 12, 8, 20) }).load);
    const absurd = estimate({ ...rainy, parkingFull: 5 });
    expect(absurd.load).toBe(none.load);
    expect(absurd.missing).toContain('car parks');
  });

  test('queues', () => {
    const area = 'garmisch-classic';
    const lifts: LiftInfo[] = [
      { id: 'gondola', type: 'Einseil-Umlauf-Bahn', lengthM: 2000, area, open: true },
      { id: 'chair', type: '2er Sesselbahn', lengthM: 2000, area, open: true },
      { id: 'shut', type: 'Schlepplift', lengthM: 800, area, open: false },
      { id: 'elsewhere', type: 'Pendelbahn', lengthM: 4500, area: 'zugspitze', open: true },
    ];
    const base = estimate(inputs());
    let chairFirst = false;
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
      if (q.get('chair')! > 0 && q.get('gondola') === 0) chairFirst = true;
    }
    expect(chairFirst).toBe(true);
    expect(queueMinutes(lifts, { ...base, skiers: 100_000 }).get('chair')).toBe(30);
    // Few people for these two lifts: no queues.
    expect([...queueMinutes(lifts, { ...base, skiers: 500 }).values()].every((v) => v === 0)).toBe(true);

    // Capacities from the resort's own wording and from the map's lift types.
    const caps: [string, number][] = [
      ['Pendelbahn', 580], ['Zahnradbahn', 500], ['ZUB (Zweiseil-Umlaufbahn)', 2000], ['Einseil-Umlauf-Bahn', 2000],
      ['Gondelbahn', 2000], ['8er Sesselbahn', 3200], ['6er-Sesselbahn', 2600], ['4er Sesselbahn', 2000],
      ['2er Sesselbahn', 1200], ['Schlepplift', 900], ['Skilift', 900], ['Förderband', 600], ['Zauberteppich', 600],
      ['cable_car', 580], ['gondola', 2000], ['chair_lift', 2000], ['t-bar', 900], ['drag_lift', 900],
      ['magic_carpet', 600], ['funicular', 500], ['', 1000], ['Hubschrauber', 1000],
    ];
    for (const [type, cap] of caps) expect(liftCapacityPerHour(type), type).toBe(cap);
  });

  test('skiers per piste sum to the total and closed pistes get none', () => {
    const pistes = [
      { id: 'kandahar', lengthM: 3300, difficulty: 'advanced', open: true },
      { id: 'blue', lengthM: 1500, difficulty: 'easy', open: true },
      { id: 'red', lengthM: 1500, difficulty: 'intermediate', open: true },
      { id: 'nursery', lengthM: 200, difficulty: 'novice', open: true },
      { id: 'route', lengthM: 2000, difficulty: 'freeride', open: true },
      { id: 'closed', lengthM: 2500, difficulty: 'easy', open: false },
    ];
    const base = estimate(inputs());
    for (let skiers = 0; skiers <= 9000; skiers += 50) {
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
    expect(skiersPerPiste([], { ...base, skiers: 4000 }).size).toBe(0);
  });

  test('reasons are from the fixed list, at most three', () => {
    const cases: [Partial<BusyInputs>, string[]][] = [
      [{ tMs: cet(2026, 12, 26, 11), cloud: 0, freshSnowCm: 30, sunnyHoursAhead: 5 }, ['Christmas holidays', 'sunny', 'fresh snow']],
      [{ rainMmH: 2 }, ['rain', 'weekday']],
      [{ tMs: cet(2027, 1, 16, 11), windSummitMs: 25, liftsOpen: 4 }, ['strong wind at the top', 'few lifts open']],
      [{ tMs: cet(2027, 1, 12, 8, 30) }, ['early']],
      [{ tMs: cet(2027, 1, 12, 16, 15) }, ['late in the day']],
      [{ tMs: cet(2027, 1, 12, 12, 40) }, ['lunch time']],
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
