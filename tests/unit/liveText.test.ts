import { describe, expect, test } from 'vitest';
import { LIVE_DEFAULTS } from '../../src/live/client';
import { NOTICES, SOURCES, applyAnswer, emptyLive, reject, snapshot, type LiveSnapshot, type PartAge, type SourceId } from '../../src/live/engine';
import type { StatusItem } from '../../src/live/resort';
import { STATUS_CREDIT } from '../../src/live/resort';
import { CLOUDS_LABEL } from '../../src/live/sky';
import { BUSYNESS_LABEL } from '../../src/live/busyWords';
import { WEBCAMS } from '../../src/live/webcams';
import {
  LAYER_KEYS, panelNotices, ageText, layerNote, liveChip, panelCredits, panelLines, partLine, shownNotices, shownParts, unmatchedLines, webcamPosition, webcamSub,
} from '../../src/ui/liveText';

const MIN = 60_000, HOUR = 60 * MIN;
const T = Date.UTC(2026, 11, 5, 10, 0);
const IDS: SourceId[] = ['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base', 'satellite'];
const age = (state: PartAge['state'], ageMs = 4 * MIN, credit = 'c'): PartAge => ({ state, ageMs, credit });
const snap = (o: { notices?: string[]; ages?: Partial<Record<SourceId, PartAge>>; statusEnabled?: boolean } = {}): LiveSnapshot => ({
  notices: o.notices ?? [], statusEnabled: o.statusEnabled ?? true,
  ages: { ...Object.fromEntries(IDS.map((id) => [id, age('fresh', 4 * MIN, SOURCES[id].credit)])), ...o.ages },
}) as unknown as LiveSnapshot;
const item = (o: Partial<StatusItem>): StatusItem => ({ area: 'wank', group: 'lifts', name: 'Hexenkessel', type: '', state: 'open', hours: '', note: '', ref: '', ...o });

describe('ages and parts', () => {
  test('ages are whole minutes, then hours, then days; none for a time that is not known', () => {
    expect([0, 59_000, MIN, 4.9 * MIN, 59 * MIN, HOUR, 5.9 * HOUR, 23 * HOUR, 24 * HOUR, 75 * HOUR].map(ageText))
      .toEqual(['under 1 min', 'under 1 min', '1 min', '4 min', '59 min', '1 h', '5 h', '23 h', '1 day', '3 days']);
    expect([NaN, Infinity, -1].map(ageText)).toEqual(['', '', 'under 1 min']);
  });

  test('a part: its age while fresh, "old" while stale, "unavailable" once gone, "no data yet" before the first answer', () => {
    expect(partLine('radar', age('fresh'))).toBe('Rain radar · 4 min');
    expect(partLine('radar', age('stale', 30 * MIN))).toBe('Rain radar · 30 min, old');
    expect(partLine('facilities', age('gone', 7 * HOUR))).toBe('Lift status · unavailable');
    expect(partLine('weather-valley', age('never', Infinity))).toBe('Weather report, Garmisch · no data yet');
    expect(partLine('weather-summit', age('fresh', 50 * MIN))).toBe('Weather report, Zugspitze · 50 min');
    expect(partLine('cloud-base', age('fresh', 40 * MIN))).toBe('Cloud base · 40 min');
    // an old status is not drawn as last known: the core shows its items as unknown
    expect(partLine('facilities', age('stale', 50 * MIN))).toBe('Lift status · 50 min, too old to show');
    expect(partLine('parking', age('stale', 50 * MIN))).toBe('Parking status · 50 min, too old to show');
  });

  test('a part the core calls unavailable is, whatever its age; an age the clock puts in doubt is not given', () => {
    // a page the parser refused: its last good answer is minutes old, and nothing of it is shown
    expect(panelLines(snap({ notices: [NOTICES.liftsUnavailable] }), LIVE_DEFAULTS).map((l) => l.text)).toContain('Lift status · unavailable');
    expect(panelLines(snap({ notices: [NOTICES.radarUnavailable], ages: { radar: age('never', Infinity) } }), LIVE_DEFAULTS)[0])
      .toEqual({ id: 'radar', text: 'Rain radar · unavailable', tone: 'warn' });
    const doubt = snap({ notices: [NOTICES.clockDiffers], ages: { radar: age('stale', 50 * MIN) } });
    expect(panelLines(doubt, LIVE_DEFAULTS)[0].text).toBe('Rain radar · age not known');
    expect(panelLines(snap(), LIVE_DEFAULTS)[0]).toEqual({ id: 'radar', text: 'Rain radar · 4 min', tone: 'ok' });
  });

  test('only the parts the switched-on layers show have a line; status off takes both of its lines away', () => {
    expect(shownParts(LIVE_DEFAULTS)).toEqual(['radar', 'weather-valley', 'weather-summit', 'cloud-base', 'facilities', 'parking']);
    expect(shownParts({ ...LIVE_DEFAULTS, status: false })).toEqual(['radar', 'weather-valley', 'weather-summit', 'cloud-base']);
    expect(shownParts({ ...LIVE_DEFAULTS, clouds: false })).not.toContain('cloud-base');
    expect(shownParts({ ...LIVE_DEFAULTS, clouds: false, precipitation: false, busyness: false, carParks: false })).toEqual(['facilities']);
    expect(shownParts({ ...LIVE_DEFAULTS, clouds: false, precipitation: false, busyness: false, status: false })).toEqual([]);
  });
});

describe('the chip and the notices', () => {
  test('nothing while every shown part is fresh, and before the first snapshot', () => {
    expect(liveChip(snap())).toBeNull();
    expect(liveChip(null)).toBeNull();
  });

  test('else the first notice', () => {
    expect(liveChip(snap({ notices: ['Rain radar unavailable', 'Lift status as of 09:12'] }))).toBe('Rain radar unavailable');
  });

  test('a part that no switched-on layer shows is not mentioned', () => {
    const s = snap({ notices: [NOTICES.radarUnavailable, NOTICES.weatherUnavailable, NOTICES.liftsUnavailable] });
    const off = { ...LIVE_DEFAULTS, clouds: false, precipitation: false, busyness: false };
    expect(shownNotices(s, off)).toEqual([NOTICES.liftsUnavailable]);
    expect(liveChip(s, off)).toBe(NOTICES.liftsUnavailable);
    // the weather is still used by the clouds
    expect(shownNotices(s, { ...off, clouds: true })).toEqual([NOTICES.weatherUnavailable, NOTICES.liftsUnavailable]);
    expect(shownNotices(snap({ notices: [NOTICES.clockDiffers] }), off)).toEqual([NOTICES.clockDiffers]);
    expect(shownNotices(snap({ notices: ['Parking status as of 09:12'] }), { ...off, carParks: false })).toEqual([]);
  });

  test('a time without radar is said when nothing else is', () => {
    expect(liveChip(snap(), LIVE_DEFAULTS, 'no radar for this time')).toBe('No radar for this time');
    expect(liveChip(snap({ notices: [NOTICES.radarUnavailable] }), LIVE_DEFAULTS, 'no radar for this time')).toBe(NOTICES.radarUnavailable);
    // the panel says both, unless there is no radar at all
    expect(panelNotices(snap({ notices: ['Rain radar is 44 minutes old'] }), LIVE_DEFAULTS, 'no radar for this time')).toEqual(['Rain radar is 44 minutes old', 'No radar for this time']);
    expect(panelNotices(snap({ notices: [NOTICES.radarUnavailable] }), LIVE_DEFAULTS, 'no radar for this time')).toEqual([NOTICES.radarUnavailable]);
    expect(panelNotices(null, LIVE_DEFAULTS, '')).toEqual([]);
  });

  test('the core\'s own notices are the ones known here (offline from the start: everything unavailable)', () => {
    let st = emptyLive();
    for (const id of IDS) st = reject(st, id, 'offline', T);
    const s = snapshot(st, T + MIN, { statusEnabled: true, satelliteEnabled: false });
    expect(shownNotices(s, LIVE_DEFAULTS)).toEqual([NOTICES.radarUnavailable, NOTICES.weatherUnavailable, NOTICES.liftsUnavailable]);
    expect(panelLines(s, LIVE_DEFAULTS).filter((l) => l.text.endsWith('unavailable')).map((l) => l.id)).toEqual(['radar', 'facilities']);
  });
});

describe('the switches', () => {
  test('one line each, the estimates in the core\'s own words', () => {
    expect(LAYER_KEYS).toEqual(['clouds', 'precipitation', 'status', 'busyness', 'carParks', 'webcams']);
    expect(LAYER_KEYS.map((k) => layerNote(k))).toEqual([
      'Clouds: reconstructed from station reports',
      'Rain and snow: where the rain radar sees them',
      'Lifts and pistes: read from zugspitze.de',
      'Busyness: estimate, not a count',
      'Car parks: read from zugspitze.de',
      'Webcams: pictures from foto-webcam.eu',
    ]);
    expect(layerNote('clouds')).toBe(CLOUDS_LABEL);
    expect(layerNote('busyness')).toBe(BUSYNESS_LABEL);
  });

  test('the car parks come with the lift status: without it their line says so', () => {
    expect(layerNote('carParks', false)).toBe('Car parks: need lifts and pistes switched on');
    expect(layerNote('webcams', false)).toBe('Webcams: pictures from foto-webcam.eu');
  });
});

describe('the panel\'s lists', () => {
  test('items not on the map: name, area and state; a car park in its own words', () => {
    expect(unmatchedLines([
      item({}), item({ name: 'Rodelbahn', area: 'garmisch-classic', state: 'closed', group: 'infrastructure' }),
      item({ name: 'P3', group: 'parking', state: 'closed', area: 'zugspitze' }), item({ name: 'P4', group: 'parking' }),
      item({ name: 'P5', group: 'parking', state: 'unknown' }), item({ name: 'Lift', state: 'limited' }), item({ name: 'Lift 2', state: 'unknown' }),
      item({ name: 'Kandahar', group: 'slopes', ref: '1', area: 'garmisch-classic' }),
    ])).toEqual([
      { name: 'Hexenkessel', where: 'Wank', state: 'open' },
      { name: 'Rodelbahn', where: 'Garmisch-Classic', state: 'closed' },
      { name: 'P3', where: 'Zugspitze', state: 'full or not available' },
      { name: 'P4', where: 'Wank', state: 'free' },
      { name: 'P5', where: 'Wank', state: 'unknown' },
      { name: 'Lift', where: 'Wank', state: 'limited' },
      { name: 'Lift 2', where: 'Wank', state: 'unknown' },
      { name: 'Kandahar (1)', where: 'Garmisch-Classic', state: 'open' },
    ]);
  });

  test('credits: each once, of what is shown', () => {
    const weather = SOURCES.radar.credit, base = SOURCES['cloud-base'].credit;
    expect(panelCredits(snap(), LIVE_DEFAULTS)).toEqual([weather, base, STATUS_CREDIT, 'Webcams: www.foto-webcam.eu']);
    expect(panelCredits(snap(), { ...LIVE_DEFAULTS, status: false, webcams: false })).toEqual([weather, base]);
    expect(panelCredits(snap({ ages: { facilities: age('gone'), parking: age('never') } }), LIVE_DEFAULTS)).not.toContain(STATUS_CREDIT);
    expect(panelCredits(null, LIVE_DEFAULTS)).toEqual(['Webcams: www.foto-webcam.eu']);
  });

  test('a real snapshot reads through', () => {
    const st = applyAnswer(emptyLive(), { id: 'facilities', ok: true, dataMs: T, received: true, items: [item({})], summary: '' }, T);
    const s = snapshot(st, T + 12 * MIN, { statusEnabled: true, satelliteEnabled: false });
    expect(panelLines(s, LIVE_DEFAULTS).find((l) => l.id === 'facilities')).toEqual({ id: 'facilities', text: 'Lift status · 12 min', tone: 'ok' });
  });
});

test('a webcam\'s line: height and where it looks; its place among the cameras of one marker', () => {
  const cam = (id: string) => WEBCAMS.find((c) => c.id === id)!;
  expect(webcamSub(cam('kandahar-express'))).toBe('Webcam · 1,700 m · looks north-east');
  expect(webcamSub(cam('zugspitze-nord'))).toBe('Webcam · 2,962 m · looks north');
  expect(webcamSub({ ...cam('wank'), viewDeg: 180 })).toBe('Webcam · 1,780 m · looks south');
  expect(webcamPosition(1, 5)).toBe('2 of 5');
});
