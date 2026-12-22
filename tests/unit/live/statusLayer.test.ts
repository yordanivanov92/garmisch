import { describe, expect, test, vi } from 'vitest';
import type { MapFeatures } from '../../../src/data/formats';
import type { LiveClient } from '../../../src/live/client';
import type { Area, State, StatusItem } from '../../../src/live/resort';
import { areaLifts, shownIn, shownState, type Shown, type StatusAt, type StatusKind } from '../../../src/live/shown';
import { StatusLayer, type StatusHost } from '../../../src/live/statusLayer';
import { STATUS_CREDIT, closedText } from '../../../src/live/statusText';
import { PISTE_CLOSED_STEPS } from '../../../src/terrain/paint';

// What the resort's status shows of each lift, piste and car park (src/live/shown.ts, the one rule), and what the
// status layer (src/live/statusLayer.ts) makes of it on the map.

const item = (state: State, more: Partial<StatusItem> = {}): StatusItem =>
  ({ area: 'garmisch-classic', group: 'lifts', name: 'x', type: '', state, hours: '', note: '', ref: '', ...more });
const NOON = 12 * 60;
const FRESH = { state: 'fresh', ageMs: 12 * 60_000 } as const;

/** A status of the time now, noon, both pages fresh, the Garmisch-Classic running. */
function status(over: Partial<StatusAt> = {}): StatusAt {
  return { minutes: NOON, present: true, night: false, facilities: FRESH, parking: FRESH, lifts: new Map(), pistes: new Map(),
    carParks: new Map(), carParksOn: true, running: new Set<Area>(['garmisch-classic']),
    pisteLifts: new Map<Area, 'running' | 'still'>([['garmisch-classic', 'running']]), ...over };
}

describe('what is shown: one rule for the map, the cards and the busyness', () => {
  test('every state, from a page of every age', () => {
    const states: State[] = ['open', 'limited', 'closed', 'unknown'];
    for (const kind of ['lift', 'piste'] as StatusKind[]) {
      for (const s of states) expect(shownState(kind, item(s), 'fresh', status()), `${kind} ${s}`).toBe(s);
      // an old page, a page gone or none at all says nothing: never closed (nor open) from it
      for (const age of ['stale', 'gone', 'never'] as const) {
        for (const s of states) expect(shownState(kind, item(s), age, status()), `${kind} ${s} ${age}`).toBe('unknown');
      }
      expect(shownState(kind, undefined, 'fresh', status())).toBe('unknown');
    }
  });

  test('open or limited holds within its hours only; outside them it is closed; a closed one stays closed', () => {
    const hours = '08:30–16:30';
    const at = (minutes: number) => (['open', 'limited', 'closed', 'unknown'] as State[]).map((s) => shownState('lift', item(s, { hours }), 'fresh', status({ minutes })));
    expect(at(8 * 60 + 30)).toEqual(['open', 'limited', 'closed', 'unknown']);
    expect(at(16 * 60 + 29)).toEqual(['open', 'limited', 'closed', 'unknown']);
    expect(at(16 * 60 + 30)).toEqual(['closed', 'closed', 'closed', 'unknown']);
    expect(at(8 * 60 + 29)).toEqual(['closed', 'closed', 'closed', 'unknown']);
  });

  test('at night a lift without hours does not run, whatever the page says', () => {
    const night = status({ minutes: 23 * 60, night: true, running: new Set() });
    expect(shownState('lift', item('open'), 'fresh', night)).toBe('closed');
    expect(shownState('lift', item('unknown'), 'fresh', night)).toBe('unknown');
  });

  test('a piste without hours is as the page has it while its area\'s lifts run, closed while they do not; not known, the page\'s word holds for now', () => {
    const piste = (state: State, over: Partial<StatusAt>, more: Partial<StatusItem> = {}) =>
      shownState('piste', item(state, { group: 'slopes', ...more }), 'fresh', status(over));
    const all = (over: Partial<StatusAt>) => (['open', 'limited', 'closed', 'unknown'] as State[]).map((s) => piste(s, over));
    const [running, still, unknown] = [new Map([['garmisch-classic', 'running']]), new Map([['garmisch-classic', 'still'], ['wank', 'running']]), new Map([['wank', 'still']])] as StatusAt['pisteLifts'][];
    const later = { minutes: 15 * 60, present: false };
    // the same picked and live, wherever the lifts tell
    for (const at of [{}, later]) {
      expect(all({ ...at, pisteLifts: running })).toEqual(['open', 'limited', 'closed', 'unknown']);
      expect(all({ ...at, pisteLifts: still })).toEqual(['closed', 'closed', 'closed', 'unknown']);
    }
    expect(all({ pisteLifts: unknown })).toEqual(['open', 'limited', 'closed', 'unknown']);
    expect(all({ ...later, pisteLifts: unknown })).toEqual(['unknown', 'unknown', 'closed', 'unknown']);
    // at night no lift runs, but one whose hours say so
    const night = { minutes: 23 * 60, night: true };
    expect(all({ ...night, pisteLifts: unknown })).toEqual(['closed', 'closed', 'closed', 'unknown']);
    expect(all({ ...night, pisteLifts: running })).toEqual(['open', 'limited', 'closed', 'unknown']);
    // hours of its own hold, whatever the lifts do (a floodlit run)
    expect(piste('open', { ...night, pisteLifts: still }, { hours: '18:00–23:30' })).toBe('open');
  });

  test('whether an area\'s lifts run, for its pistes: by the closed ones and those with hours, if they outnumber the others', () => {
    const open = item('open'), hours = item('open', { hours: '08:30–16:30' }), closed = item('closed'), unknown = item('unknown');
    const at = (items: StatusItem[], minutes = NOON, present = true, age: 'fresh' | 'stale' = 'fresh') =>
      areaLifts(items, age, { minutes, present, night: false }).pisteLifts.get('garmisch-classic') ?? 'unknown';
    // one with hours that runs is enough; one without is never evidence that the area runs
    expect(at([hours, open, open, open, closed])).toBe('running');
    expect(at([open])).toBe('unknown');
    expect(at([item('limited', { hours: '08:30–16:30' })])).toBe('running');
    // none runs: only if more tell than do not
    expect(at([closed, hours, open], 18 * 60)).toBe('still');
    expect(at([closed, open], 18 * 60)).toBe('unknown');
    expect(at([closed, unknown])).toBe('unknown');
    expect(at([closed, closed, unknown])).toBe('still');
    // two open without hours and one closed, picked at noon for 14:00, and live
    for (const present of [false, true]) expect(at([open, open, closed], 14 * 60, present)).toBe('unknown');
    // pistes are not lifts, other areas not this one, an old page nothing
    expect(at([item('closed', { group: 'slopes' }), item('closed', { area: 'wank' })])).toBe('unknown');
    expect(at([hours, closed], NOON, true, 'stale')).toBe('unknown');
  });

  test('which areas\' lifts run, for the car parks: one without hours counts, now', () => {
    const items = [item('open', { hours: '08:30–16:30' }), item('closed', { area: 'wank' }), item('open', { area: 'zugspitze' })];
    const at = (minutes: number, age: 'fresh' | 'stale' = 'fresh') => [...areaLifts(items, age, { minutes, present: true, night: false }).running];
    expect(at(NOON)).toEqual(['garmisch-classic', 'zugspitze']);
    expect(at(18 * 60)).toEqual(['zugspitze']);
    expect(at(NOON, 'stale')).toEqual([]);
  });

  test('at another minute than the present, an open item without hours is unknown', () => {
    const later = status({ minutes: 15 * 60, present: false });
    expect(shownState('lift', item('open'), 'fresh', later)).toBe('unknown');
    expect(shownState('lift', item('open', { hours: '08:30–16:30' }), 'fresh', later)).toBe('open');
    expect(shownState('lift', item('closed'), 'fresh', later)).toBe('closed');
  });

  test('car parks: free, or full, only now, from two fresh pages, while a lift of the area runs', () => {
    const parks = new Map([['a', item('open', { group: 'parking' })], ['b', item('closed', { group: 'parking' })], ['c', item('unknown', { group: 'parking' })]]);
    const all = (s: StatusAt | null) => ['a', 'b', 'c', 'nowhere'].map((id) => shownIn(s, 'carPark', id));
    expect(all(status({ carParks: parks }))).toEqual(['open', 'closed', 'unknown', 'unknown']);
    const none: Shown[] = ['unknown', 'unknown', 'unknown', 'unknown'];
    expect(all(status({ carParks: parks, running: new Set<Area>(['zugspitze']) })), 'outside its lifts\' hours').toEqual(none);
    expect(all(status({ carParks: parks, present: false }))).toEqual(none);
    expect(all(status({ carParks: parks, parking: { state: 'stale', ageMs: 1 } }))).toEqual(none);
    expect(all(status({ carParks: parks, facilities: { state: 'stale', ageMs: 1 } }))).toEqual(none);
    expect(all(null)).toEqual(none);
  });

  test('switched off (no status), everything is unknown', () => {
    for (const kind of ['lift', 'piste', 'carPark'] as StatusKind[]) expect(shownIn(null, kind, 'a')).toBe('unknown');
    const s = status({ lifts: new Map([['l', item('closed')]]), pistes: new Map([['p', item('limited')]]) });
    expect([shownIn(s, 'lift', 'l'), shownIn(s, 'piste', 'p'), shownIn(s, 'lift', 'p')]).toEqual(['closed', 'limited', 'unknown']);
  });
});

// ---------------------------------------------------------------- the layer

const features = {
  lifts: [{ id: 'lift:a', name: 'A', supports: [], type: 'gondola' }, { id: 'lift:b', name: 'B', supports: [], type: 'chair_lift' },
    { id: 'lift:a2', name: 'A', supports: [], type: 'gondola' }],
  pistes: [{ id: 'piste:a', name: 'Run A', segments: [0, 1] }, { id: 'piste:b', name: 'Run B', segments: [2] }],
  stations: [{ id: 'station:a', name: 'A bottom', x: 0, y: 0, z: 0, liftIds: ['lift:a'] }, { id: 'station:ab', name: 'A top', x: 0, y: 0, z: 0, liftIds: ['lift:a', 'lift:a2', 'lift:b'] }],
  segments: [{ paintId: 1 }, { paintId: 2 }, { paintId: 3 }], nordic: [],
  carParks: [{ id: 'park:1', name: 'Parkplatz Tal', x: 0, y: 0, z: 0, nearLiftIds: [] }, { id: 'park:2', name: 'Parkplatz Tal', x: 50, y: 0, z: 0, nearLiftIds: [] },
    { id: 'park:3', name: 'Parkplatz Weit', x: 5000, y: 0, z: 0, nearLiftIds: [] }],
} as unknown as MapFeatures;

function harness(first: StatusAt | null) {
  let now = first;
  const lifts = new Map<string, Shown>();
  const paint = new Map<number, number>();
  let marks: ReadonlyMap<string, string> = new Map();
  const host: StatusHost = {
    features,
    liftView: { setShown: (id, s) => { lifts.set(id, s); } },
    terrainView: { setClosed: (ids, step) => { for (const id of ids) paint.set(id, step); } },
    setParkingMarks: (m) => { marks = m; },
    requestFrame: vi.fn(),
  };
  const layer = new StatusLayer(host, { status: () => now } as unknown as LiveClient);
  return { layer, lifts, paint, host, marks: () => Object.fromEntries(marks), set: (s: StatusAt | null) => { now = s; layer.update(); } };
}

describe('the status layer', () => {
  const CLOSED = status({ lifts: new Map([['lift:a', item('closed', { note: 'geschlossen' })], ['lift:a2', item('closed', { note: 'geschlossen' })], ['lift:b', item('open', { hours: '08:30–16:30' })]]),
    pistes: new Map([['piste:a', item('closed')], ['piste:b', item('open')]]) });

  test('a closed piste\'s paint goes grey in steps, in a second or so, then no frame is asked for; a refused page takes it back', () => {
    const h = harness(null);
    h.layer.update();
    expect(h.host.requestFrame).not.toHaveBeenCalled();
    expect(h.layer.step(0.1)).toBe(false);
    h.set(CLOSED);
    expect([...h.lifts]).toEqual([['lift:a', 'closed'], ['lift:b', 'open'], ['lift:a2', 'closed']]);
    expect(h.host.requestFrame).toHaveBeenCalledTimes(1);
    // the first frame after a rest steps nothing
    expect(h.layer.step(0)).toBe(true);
    const steps: number[] = [];
    let frames = 0;
    while (h.layer.step(1 / 30)) { frames++; steps.push(h.paint.get(1) ?? 0); expect(frames).toBeLessThan(90); }
    expect(new Set(steps).size, 'it passes through the steps between').toBeGreaterThan(3);
    expect([h.paint.get(1), h.paint.get(2), h.paint.get(3) ?? 0]).toEqual([PISTE_CLOSED_STEPS, PISTE_CLOSED_STEPS, 0]);
    // the same again: nothing asked for, nothing fades
    h.set({ ...CLOSED, minutes: NOON + 1 });
    expect(h.host.requestFrame).toHaveBeenCalledTimes(1);
    expect(h.layer.step(1 / 30)).toBe(false);
    // refused (the core gives every item unknown): all at once unknown
    h.set(status({ lifts: new Map([['lift:a', item('unknown')]]), pistes: new Map([['piste:a', item('unknown')]]) }));
    expect([...h.lifts.values()]).toEqual(['unknown', 'unknown', 'unknown']);
    expect(h.host.requestFrame).toHaveBeenCalledTimes(2);
    while (h.layer.step(1 / 30));
    expect([h.paint.get(1), h.paint.get(2)]).toEqual([0, 0]);
    // still mode (dt Infinity): at once
    h.set(CLOSED);
    expect(h.layer.step(Infinity)).toBe(false);
    expect(h.paint.get(2)).toBe(PISTE_CLOSED_STEPS);
  });

  test('car-park labels: green, red or grey while the car parks are on, one for the lots it stands for; as ever while off', () => {
    const h = harness(status({ carParks: new Map([['park:2', item('closed', { group: 'parking' })]]) }));
    h.layer.update();
    expect(h.marks()).toEqual({ 'park:1': 'full', 'park:3': 'unknown' });
    h.set(status({ carParks: new Map([['park:2', item('closed', { group: 'parking' })], ['park:1', item('open', { group: 'parking' })]]) }));
    expect(h.marks()).toEqual({ 'park:1': 'free', 'park:3': 'unknown' });
    h.set(status({ carParksOn: false }));
    expect(h.marks()).toEqual({});
    h.set(null);
    expect(h.marks()).toEqual({});
  });

  test('labels: only a closed one says so', () => {
    expect((['open', 'limited', 'closed', 'unknown'] as Shown[]).map((s) => closedText('Horn', s))).toEqual(['Horn', 'Horn', 'Horn · closed', 'Horn']);
  });

  test('cards: the state, the hours and the note, the age and the credit; unknown says so; nothing while switched off', () => {
    const h = harness(null);
    const card = (kind: StatusKind, id: string) => h.layer.card(kind, id);
    expect(card('lift', 'lift:a')).toBeNull();
    h.set(CLOSED);
    const credit = `Status 12 min old · ${STATUS_CREDIT}`;
    // a note that only repeats the state is left out
    expect(card('lift', 'lift:a')).toEqual({ facts: ['Closed'], credit });
    expect(card('lift', 'lift:b')).toEqual({ facts: ['Open · 08:30–16:30'], credit });
    h.set({ ...CLOSED, minutes: 18 * 60 });
    expect(card('lift', 'lift:b')!.facts).toEqual(['Closed now · 08:30–16:30']);
    h.set(status({ lifts: new Map([['lift:a', item('limited', { hours: '09:00–15:00', note: 'nur Talfahrt' })]]),
      carParks: new Map([['park:1', item('closed', { group: 'parking', note: 'belegt' })], ['park:3', item('open', { group: 'parking' })]]) }));
    expect(card('lift', 'lift:a')!.facts).toEqual(['Limited · 09:00–15:00', 'nur Talfahrt']);
    expect(card('piste', 'piste:a')).toEqual({ facts: ['Status unknown'], credit: null });
    expect(card('carPark', 'park:1')).toEqual({ facts: ['Full or not available'], credit });
    expect(card('carPark', 'park:3')).toEqual({ facts: ['Free'], credit });
    h.set(status({ carParksOn: false }));
    expect(card('carPark', 'park:1')).toBeNull();
    h.set(status({ pisteLifts: new Map([['garmisch-classic', 'still']]), pistes: new Map([['piste:a', item('open', { group: 'slopes', note: 'geöffnet' })], ['piste:b', item('closed', { group: 'slopes' })]]) }));
    expect(card('piste', 'piste:a')).toEqual({ facts: ["Closed now · the area's lifts are not running"], credit });
    expect(card('piste', 'piste:b')!.facts).toEqual(['Closed']);
  });

  test('a station\'s card: the status of each lift there, once by name', () => {
    const h = harness(null);
    expect(h.layer.card('station', 'station:ab')).toBeNull();
    h.set(CLOSED);
    const credit = `Status 12 min old · ${STATUS_CREDIT}`;
    expect(h.layer.card('station', 'station:a')).toEqual({ facts: ['A: Closed'], credit });
    expect(h.layer.card('station', 'station:ab')).toEqual({ facts: ['A: Closed', 'B: Open · 08:30–16:30'], credit });
    h.set(status());
    expect(h.layer.card('station', 'station:a')).toEqual({ facts: ['A: Status unknown'], credit: null });
  });
});
