import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { busyness, holdBusyness, openCounts, shownBusyness, type BusyHold } from '../../../src/live/busy';
import { LEVEL_LABELS, LIFT_STATUS, NO_LEVEL_LABEL, liftStatusAge, queueMinutes, type BusyEstimate, type LiftInfo } from '../../../src/live/busyness';
import { LIVE, applyAnswer, emptyLive, parseAnswer, snapshot, type LiveState } from '../../../src/live/engine';
import type { MapFeatures } from '../../../src/data/formats';
import { mapNames } from '../../../src/live/names';
import { matchToMap, parseFacilities, type StatusItem } from '../../../src/live/resort';
import { makeResortHtml, type GroupSpec } from './makeResortHtml';

const MIN = 60_000;
const HOUR = 60 * MIN;
const ALL = { statusEnabled: true, satelliteEnabled: false };
/** UTC time of a local clock time in Germany on 5 December 2026 (CET, UTC+1). */
const local = (h: number, m = 0): number => Date.UTC(2026, 11, 5, h - 1, m);

/** A made-up estimate of a level: on a fresh page, or on a page `ageMin` minutes old. */
function est(level: BusyEstimate['level'], ageMin?: number): BusyEstimate {
  const old = ageMin !== undefined;
  return {
    area: 'garmisch-classic', level, label: level === null ? NO_LEVEL_LABEL : LEVEL_LABELS[level], load: (level ?? 0) / 4, skiers: 0,
    basis: 'estimate', reasons: level === null ? [] : ['weekday'], uncertain: old, uncertainWhy: old ? liftStatusAge(ageMin * MIN) : '',
    liftSource: old ? 'old' : 'page',
  };
}

const LIFTS: GroupSpec[] = [
  {
    area: 'garmisch-classic', group: 'lifts', rows: [
      { name: 'Kreuzeckbahn', type: 'Kabinenbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
      { name: 'Hausbergbahn', type: 'Kabinenbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
    ],
  },
  { area: 'zugspitze', group: 'lifts', rows: [{ name: 'Seilbahn Zugspitze', type: 'Pendelbahn', state: 'open', time: '08:30 – 16:45 Uhr' }] },
  { area: 'wank', group: 'lifts', rows: [{ name: 'Wankbahn', type: 'Einseil-Umlauf-Bahn', state: 'open', time: '08:45 – 17:00 Uhr' }] },
];

async function withPage(state: LiveState, t: number): Promise<LiveState> {
  return applyAnswer(state, await parseAnswer('facilities', makeResortHtml(LIFTS), t), t);
}

describe('the level shown', () => {
  test('the hold shows the newest uncertainty', () => {
    const t = local(11);
    // level 2 on a fresh page; then the page goes stale while level 3 waits out its hold
    let h: BusyHold = holdBusyness(null, () => est(2), t);
    expect([h.level, h.uncertain, h.uncertainWhy]).toEqual([2, false, '']);
    for (let m = 1; m <= 10; m++) {
      h = holdBusyness(h, () => est(3, 45 + m), t + m * MIN);
      expect([h.level, h.label, h.uncertain, h.uncertainWhy], `minute ${m}`).toEqual([2, 'moderate', true, `lift status is ${45 + m} minutes old`]);
      // the level shown keeps the reasons and the estimate it came from; only the flag is the newest
      expect([h.reasons, h.estimate.level]).toEqual([['weekday'], 2]);
    }
    // the hold is not shortened: level 3 shows once it has lasted 10 minutes, with its own flag
    h = holdBusyness(h, () => est(3, 56), t + 11 * MIN);
    expect([h.level, h.uncertain, h.uncertainWhy]).toEqual([3, true, 'lift status is 56 minutes old']);
    // a fresh page again while a different level waits: the flag clears at once, the level still waits
    h = holdBusyness(h, () => est(2), t + 12 * MIN);
    expect([h.level, h.uncertain, h.uncertainWhy]).toEqual([3, false, '']);
    // a minute asked again changes nothing; a gap that starts again shows the newest at once
    expect(holdBusyness(h, () => est(4, 70), t + 12 * MIN + 30_000)).toBe(h);
    expect(holdBusyness(h, () => est(4, 70), t + 12 * MIN + LIVE.levelHoldMs + MIN)).toMatchObject({ level: 4, uncertain: true });
  });

  test('outside its hours a lift listed open does not run: after closing the level is closed, not quiet', async () => {
    const ctx = { area: 'garmisch-classic' as const, freshSnowCm: 0 };
    // the page lists the Kreuzeckbahn and Hausbergbahn open, 08:30 – 16:30; fetched fresh at 17:30 and at 11:00
    const evening = local(17, 30);
    const late = busyness(snapshot(await withPage(emptyLive(), evening), evening, ALL), ctx);
    expect([late.level, late.label, late.reasons]).toEqual([0, 'closed', ['lifts closed']]);
    const noon = local(11);
    expect(busyness(snapshot(await withPage(emptyLive(), noon), noon, ALL), ctx).level).toBeGreaterThan(0);
  });

  test('a lift listed open without readable hours: open now, as the page says; unknown at another minute', () => {
    const it = (name: string, hours: string, state: StatusItem['state'] = 'open'): StatusItem =>
      ({ area: 'garmisch-classic', group: 'lifts', name, type: '', state, hours, note: '', ref: '' });
    const items = [it('A', '08:30–16:30'), it('B', ''), it('C', 'bis auf Weiteres')];
    // the page's present: all three as shown
    expect(openCounts(items, 'garmisch-classic', 18 * 60 + 30)).toMatchObject({ liftsOpen: 2, liftsTotal: 3 });
    // another minute (18:30, a picked time): A is closed by its hours, B and C are not known then
    expect(openCounts(items, 'garmisch-classic', 18 * 60 + 30, false)).toMatchObject({ liftsOpen: 0, liftsTotal: 1 });
    expect(openCounts(items, 'garmisch-classic', 11 * 60, false)).toMatchObject({ liftsOpen: 1, liftsTotal: 1 });
    // none readable: nothing known then (the estimate has no level)
    expect(openCounts([it('B', '')], 'garmisch-classic', 11 * 60, false)).toMatchObject({ liftsOpen: 0, liftsTotal: 0 });
  });

  test('at another minute a closed lift or piste stays counted: the page gives a closed row a note, not hours', () => {
    const it = (group: StatusItem['group'], name: string, hours: string, state: StatusItem['state']): StatusItem =>
      ({ area: 'garmisch-classic', group, name, type: '', state, hours, note: state === 'closed' ? 'geschlossen' : '', ref: '' });
    const noon = 11 * 60;
    // one lift open in its hours, one closed without hours: 1 of 2 now, and 1 of 2 at a picked time too
    const lifts = [it('lifts', 'A', '08:30–16:30', 'open'), it('lifts', 'B', '', 'closed')];
    expect(openCounts(lifts, 'garmisch-classic', noon)).toMatchObject({ liftsOpen: 1, liftsTotal: 2 });
    expect(openCounts(lifts, 'garmisch-classic', noon, false)).toMatchObject({ liftsOpen: 1, liftsTotal: 2 });
    // every lift closed: 0 of 2 at a picked time (the estimate's "lifts closed"), not 0 of 0 (unknown)
    const shut = [it('lifts', 'A', '', 'closed'), it('lifts', 'B', '', 'closed')];
    expect(openCounts(shut, 'garmisch-classic', noon, false)).toMatchObject({ liftsOpen: 0, liftsTotal: 2 });
    // pistes the same: one open in its hours and one closed, 1 of 2; all closed, 0 of 2 ("no pistes open")
    const pistes = [it('slopes', 'P', '08:30–16:00', 'open'), it('slopes', 'Q', '', 'closed')];
    expect(openCounts(pistes, 'garmisch-classic', noon, false)).toMatchObject({ pistesOpen: 1, pistesTotal: 2 });
    const pistesShut = [it('slopes', 'P', '', 'closed'), it('slopes', 'Q', '', 'closed')];
    expect(openCounts(pistesShut, 'garmisch-classic', noon, false)).toMatchObject({ pistesOpen: 0, pistesTotal: 2 });
    // a lift shown open without readable hours is still unknown then (round 3); where the group's open ones have no
    // readable hours, its closed ones alone do not make it read all closed: the group is unknown then
    const unread = [it('lifts', 'A', '', 'open'), it('lifts', 'B', '', 'closed')];
    expect(openCounts(unread, 'garmisch-classic', noon)).toMatchObject({ liftsOpen: 1, liftsTotal: 2 });
    expect(openCounts(unread, 'garmisch-classic', noon, false)).toMatchObject({ liftsOpen: 0, liftsTotal: 0 });
    const unreadPistes = [it('slopes', 'P', 'bis auf Weiteres', 'open'), it('slopes', 'Q', '', 'closed')];
    expect(openCounts(unreadPistes, 'garmisch-classic', noon, false)).toMatchObject({ pistesOpen: 0, pistesTotal: 0 });
    // with one open lift whose hours are readable, the unread open one is left out and the closed one counted
    const mixed = [it('lifts', 'A', '08:30–16:30', 'open'), it('lifts', 'C', '', 'open'), it('lifts', 'B', '', 'closed')];
    expect(openCounts(mixed, 'garmisch-classic', noon, false)).toMatchObject({ liftsOpen: 1, liftsTotal: 2 });
  });

  test('night reads closed from the clock', async () => {
    const ctx = { area: 'garmisch-classic' as const, freshSnowCm: 0 };
    const night = local(2);
    const fresh = await withPage(emptyLive(), night - 5 * MIN);                       // lifts listed open, 5 minutes ago
    const stale = await withPage(emptyLive(), night - 2 * HOUR);                      // the same, two hours ago
    const cases: [string, LiveState, typeof ALL][] = [
      ['a fresh page listing open lifts', fresh, ALL], ['a stale page', stale, ALL], ['no page', emptyLive(), ALL],
      ['the status switched off', fresh, { statusEnabled: false, satelliteEnabled: false }],
    ];
    for (const [what, state, show] of cases) {
      for (const area of ['garmisch-classic', 'zugspitze', 'wank'] as const) {
        const e = busyness(snapshot(state, night, show), { ...ctx, area });
        expect([e.level, e.label, e.uncertain, e.uncertainWhy, e.liftSource], `${what}, ${area}`).toEqual([0, 'closed', false, '', 'clock']);
        expect([e.load, e.skiers, e.flows], `${what}, ${area}`).toEqual([0, 0, undefined]);
        expect(shownBusyness(null, state, night, { ...ctx, area }, show).level).toBe(0);
      }
    }
    // the night's bounds: closed from 20:00 to 06:00 local time
    for (const [t, isNight] of [[local(19, 59), false], [local(20), true], [local(5, 59), true], [local(6), false]] as const) {
      const e = busyness(snapshot(emptyLive(), t, ALL), ctx);
      // by day the earlier rule stands: no page, no level
      expect([e.level, e.label], new Date(t).toISOString()).toEqual(isNight ? [0, 'closed'] : [null, NO_LEVEL_LABEL]);
    }
    expect(LIVE.nightFromMin).toBe(20 * 60);
    expect(LIVE.nightToMin).toBe(6 * 60);
    // a time that is not valid is not night: an empty estimate, as before
    expect(busyness(snapshot(fresh, NaN, ALL), ctx).liftSource).not.toBe('clock');
    // the hold: from "unknown" (the page of 01:55 is too old by the evening) to closed at once at 20:00
    let h = shownBusyness(null, fresh, local(19, 58), ctx, ALL);
    expect([h.level, h.uncertainWhy]).toEqual([null, LIFT_STATUS.unavailable]);
    h = shownBusyness(h, fresh, local(20), ctx, ALL);
    expect([h.level, h.uncertain, h.uncertainWhy]).toEqual([0, false, '']);
  });
});

describe('lifts the map lacks', () => {
  test('the rack railway, opened from its page item, takes its share of the Zugspitze arrivals', () => {
    // the map's name table (the fixture map has no rack railway either) and a cable car beside it
    const FEATURES = JSON.parse(readFileSync(join(__dirname, '../../../.cache/fixtures/map/features.json'), 'utf8')) as MapFeatures;
    const m = mapNames(FEATURES);
    const rail = m.names.find((n) => n.name === 'Zahnradbahn');
    expect([rail?.id, rail?.area, rail?.sections]).toEqual(['nomap:zahnradbahn', 'zugspitze', []]);
    const cableCar: LiftInfo = { id: 'cable-car', type: 'Pendelbahn', lengthM: 4500, area: 'zugspitze', open: true, role: 'access' };
    // the page lists it open or closed; matchToMap finds its entry, and that opens it in the lifts queueMinutes takes
    const page = (state: string): LiftInfo[] => {
      const r = parseFacilities(makeResortHtml([{ area: 'zugspitze', group: 'lifts', rows: [{ name: 'Zahnradbahn', type: 'Zahnradbahn', state, time: '08:15 – 16:30 Uhr' }] }]));
      if (!r.ok) throw new Error(r.reason);
      const ids = new Set(matchToMap(r.items, m.names).filter((f) => r.items[f.item].state === 'open').map((f) => f.id));
      return [cableCar, ...m.lifts.filter((l) => l.area === 'zugspitze' && l.id.startsWith('nomap:')).map((l) => ({ ...l, open: ids.has(l.id) }))];
    };
    const e: BusyEstimate = { ...est(3), area: 'zugspitze', skiers: 1500, flows: { upPerHour: 1500, downPerHour: 0 } };
    const open = queueMinutes(page('open'), e), closed = queueMinutes(page('closed'), e);
    expect(closed.get('nomap:zahnradbahn')).toBe(0);
    expect(open.get('cable-car')).toBeLessThan(closed.get('cable-car') as number);
    expect(open.get('nomap:zahnradbahn')).toBeGreaterThan(0);
  });
});
