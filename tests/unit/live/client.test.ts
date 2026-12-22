import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  LIVE_DEFAULTS, SAVE_MAX_BYTES, WEATHER_SAME, createLiveClient, neededSources, sameWeather, saveText, type LiveSettings,
} from '../../../src/live/client';
import { LIVE, LIVE_VERSION, NOTICES, applyAnswer, emptyLive, parseAnswer, type LiveState, type SourceId } from '../../../src/live/engine';
import { restoreLive, saveLive } from '../../../src/live/persist';
import { shownIn } from '../../../src/live/shown';
import { LIFT_STATUS, liftStatusFrom } from '../../../src/live/busyness';
import { RADAR_BOX, type RadarSeries } from '../../../src/live/radar';
import { STATUS_CREDIT, type StatusItem } from '../../../src/live/resort';
import { memoryLiveStore, type LiveStore } from '../../../src/live/store';
import type { LiveResult } from '../../../src/live/worker';
import type { Busyness, CarParkStatus, Overlays, WeatherCell, WeatherState } from '../../../src/overlays/hooks';
import type { MapNames } from '../../../src/live/names';
import { HOUR, MIN, NAMES, cellWorld, radarBody, rainCell, squareAt, stationBody } from './answers';
import { areaLabelText } from '../../../src/live/busyText';
import { makeResortHtml, type GroupSpec } from './makeResortHtml';

/** Saturday 5 December 2026, 10:01 in Germany (CET): a ski day. */
const T = Date.UTC(2026, 11, 5, 9, 1);
const SECOND = 1000;
/** The radar's last measured frame before T. */
const ANALYSIS = Date.UTC(2026, 11, 5, 9, 0);
/** The rain cell: radar cell (17, 20), near the middle of the map. */
const RAIN = cellWorld(17, 20);
const WET = squareAt(RAIN.x, RAIN.z);
/** A square 12 km west of the rain cell, where it is dry. */
const DRY = squareAt(RAIN.x - 12_000, RAIN.z);
/** A square 40 km west of the rain cell: outside the radar's box. */
const OUTSIDE = squareAt(RAIN.x - 40_000, RAIN.z);
/** A square with no ground height (all its samples off the terrain). */
const NO_HEIGHT = { eKm: WET.eKm + 1, nKm: WET.nKm };

const LIFTS: GroupSpec[] = [
  {
    area: 'garmisch-classic', group: 'lifts', rows: [
      { name: 'Kreuzeckbahn', type: 'Kabinenbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
      { name: 'Hausbergbahn', type: 'Kabinenbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
      { name: 'Alpspitzbahn', type: 'Pendelbahn', state: 'closed' },
      { name: 'Längenfelder', type: '6er Sesselbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
    ],
  },
  {
    area: 'garmisch-classic', group: 'slopes', rows: [
      { name: 'Kandahar (1)', type: 'Piste', state: 'open', time: '08:30 – 16:00 Uhr' },
      { name: 'Horn (2)', type: 'Piste', state: 'open', time: '08:30 – 16:00 Uhr' },
    ],
  },
  { area: 'zugspitze', group: 'lifts', rows: [{ name: 'Seilbahn Zugspitze', type: 'Pendelbahn', state: 'open', time: '08:30 – 16:45 Uhr' }] },
];
const PARKING: GroupSpec[] = [
  { area: 'garmisch-classic', group: 'parking', rows: [{ name: 'Parkplatz Kreuzeck', state: 'closed' }, { name: 'Parkplatz Hausberg', state: 'open' }] },
  { area: 'zugspitze', group: 'parking', rows: [{ name: 'Parkplatz Kreuzeck', state: 'closed' }, { name: 'Parkplatz Eibsee', state: 'open' }] },
];
/** DWD's recorded observation file for Garmisch: accepted, though too old for its cloud base to be used at T. */
const CLOUD_BASE_CSV = readFileSync(join(__dirname, '../../fixtures/live/cloudbase-20261205T0140.csv'), 'latin1');

/** 37 frames (an hour measured, two of nowcast) with a steady rain cell. */
const rainFrames = (): Uint16Array[] => Array.from({ length: 37 }, () => rainCell(17, 20, 30));

/** What each source answers at device time `t` when all is well. */
function goodBody(id: SourceId, t: number): unknown {
  switch (id) {
    case 'radar': return radarBody(rainFrames(), Math.floor((t - 4 * MIN) / (5 * MIN)) * 5 * MIN);
    case 'weather-valley': return stationBody(t, 'valley');
    case 'weather-summit': return stationBody(t, 'summit');
    case 'cloud-base': return CLOUD_BASE_CSV;
    case 'satellite': return null;
    case 'facilities': return makeResortHtml(LIFTS);
    case 'parking': return makeResortHtml(PARKING);
  }
}

// ---------------------------------------------------------------- the harness: a clock, timers, sources, hooks

type Reply = { body: unknown; serverMs?: number } | { fail: 'offline' | 'timeout' | 'wait' | 'status' } | 'hold';

interface Request { id: SourceId; url: string; at: number; resolve: ((r: LiveResult) => void) | null }

const isFraction = (v: number): boolean => Number.isFinite(v) && v >= 0 && v <= 1;
function checkWeather(s: WeatherState | null): void {
  if (s === null) return;
  if (!(s.validAt instanceof Date) || Number.isNaN(s.validAt.getTime())) throw new TypeError('validAt');
  for (const c of s.cells) {
    if (c.precipMmH !== null && !(Number.isFinite(c.precipMmH) && c.precipMmH >= 0)) throw new TypeError(`precipMmH ${c.precipMmH}`);
    for (const f of [c.snowFraction, c.cloudCover]) if (f !== null && !isFraction(f)) throw new TypeError('fraction');
    if (c.cloudBaseM !== null && !Number.isFinite(c.cloudBaseM)) throw new TypeError('cloudBaseM');
    if (c.precipMmH === null && c.snowFraction === null && c.cloudCover === null && c.cloudBaseM === null) throw new TypeError('a cell with nothing known');
  }
  if (!isFraction(s.haze) || !isFraction(s.sunScale)) throw new TypeError('haze or sunScale');
}
function checkBusyness(b: Busyness | null): void {
  if (b === null) return;
  if (Number.isNaN(b.at.getTime())) throw new TypeError('at');
  for (const v of [...Object.values(b.pistes), ...Object.values(b.lifts)]) if (!isFraction(v)) throw new TypeError(`share ${v}`);
  for (const v of Object.values(b.queues)) if (!(Number.isFinite(v) && v >= 0)) throw new TypeError(`queue ${v}`);
}

function harness(opts: {
  t?: number; store?: LiveStore; reply?: (id: SourceId, t: number) => Reply; settings?: Partial<LiveSettings>;
  names?: MapNames;
  /** Run before a hook records a call (to make one throw, as a hook does on a value it refuses). */
  before?: { weather?: (s: WeatherState | null) => void; busyness?: (b: Busyness | null) => void; carParks?: (s: Record<string, CarParkStatus> | null) => void };
} = {}) {
  const clock = { t: opts.t ?? T };
  const timers = new Map<number, { at: number; cb: () => void }>();
  let nextTimer = 1;
  const pending = new Set<Promise<unknown>>();
  const requests: Request[] = [];
  const calls = { weather: [] as (WeatherState | null)[], busyness: [] as (Busyness | null)[], carParks: [] as (Record<string, CarParkStatus> | null)[] };
  const cells = [WET, DRY, { eKm: WET.eKm, nKm: WET.nKm + 3 }, OUTSIDE, NO_HEIGHT];
  const hooks: Overlays = {
    weather: { set: (s) => { opts.before?.weather?.(s); checkWeather(s); calls.weather.push(s); }, get: () => lastOf(calls.weather) ?? null },
    busyness: { set: (b) => { opts.before?.busyness?.(b); checkBusyness(b); calls.busyness.push(b); }, get: () => lastOf(calls.busyness) ?? null },
    carParks: { set: (s) => { opts.before?.carParks?.(s); calls.carParks.push(s); }, get: () => lastOf(calls.carParks) ?? null },
    weatherCells: () => cells,
  };
  const settings: LiveSettings = { ...LIVE_DEFAULTS, ...opts.settings };
  const env = { visible: true };
  const store = opts.store ?? memoryLiveStore();
  const writes: { at: number; bytes: number }[] = [];
  const reply = opts.reply ?? ((id: SourceId, t: number): Reply => ({ body: goodBody(id, t) }));

  const toResult = async (id: SourceId, r: Exclude<Reply, 'hold'>): Promise<LiveResult> => {
    if ('fail' in r) return { error: `failed: ${r.fail}`, kind: r.fail, retryAtMs: clock.t + MIN };
    const parsed = await parseAnswer(id, r.body, clock.t);
    return r.serverMs === undefined ? { parsed } : { parsed, serverMs: r.serverMs };
  };
  const track = <V>(p: Promise<V>): Promise<V> => {
    pending.add(p);
    void p.finally(() => pending.delete(p));
    return p;
  };

  const client = createLiveClient({
    fetchParsed: (id, url) => {
      const req: Request = { id, url, at: clock.t, resolve: null };
      requests.push(req);
      const r = reply(id, clock.t);
      if (r === 'hold') return new Promise<LiveResult>((resolve) => { req.resolve = resolve; });
      return track(toResult(id, r));
    },
    store: {
      read: () => store.read(),
      write: (text) => { writes.push({ at: clock.t, bytes: new TextEncoder().encode(text).length }); return store.write(text); },
    },
    now: () => clock.t,
    names: opts.names ?? NAMES,
    overlays: hooks,
    settings: () => settings,
    visible: () => env.visible,
    heightAt: (x, z) => {
      const sq = squareAt(x, z);
      if (sq.eKm === NO_HEIGHT.eKm && sq.nKm === NO_HEIGHT.nKm) return NaN;
      return x < RAIN.x - 6000 ? 2400 : 800;
    },
    timers: {
      set: (cb, ms) => { const h = nextTimer++; timers.set(h, { at: clock.t + Math.max(0, ms), cb }); return h; },
      clear: (h) => { timers.delete(h as number); },
    },
  });

  /** Lets every answer in flight arrive and be applied. */
  async function settle(): Promise<void> {
    while (pending.size > 0) await Promise.allSettled([...pending]);
    await new Promise((r) => setTimeout(r, 0));
  }
  /** Moves the clock on by `ms`, firing the client's timers on the way. */
  async function advance(ms: number): Promise<void> {
    const end = clock.t + ms;
    for (;;) {
      let first: [number, { at: number; cb: () => void }] | null = null;
      for (const e of timers) if (e[1].at <= end && (!first || e[1].at < first[1].at)) first = e;
      if (!first) break;
      timers.delete(first[0]);
      clock.t = Math.max(clock.t, first[1].at);
      first[1].cb();
      if (pending.size > 0) await settle();
    }
    clock.t = end;
  }
  /** Answers the `nth` held request for `id` (default: the last) with `body`, read at the time now. */
  async function answer(id: SourceId, body: unknown, nth = -1): Promise<void> {
    const mine = requests.filter((r) => r.id === id);
    const req = mine.at(nth);
    if (!req?.resolve) throw new Error(`no held request for ${id}`);
    const resolve = req.resolve;
    req.resolve = null;
    resolve(await toResult(id, { body }));
    await settle();
  }
  const ids = (from = 0): SourceId[] => requests.slice(from).map((r) => r.id);
  return { clock, client, requests, ids, calls, settings, env, store, writes, timers, settle, advance, answer, start: async () => { await client.start(); await settle(); } };
}

const lastOf = <V>(xs: V[]): V | undefined => xs[xs.length - 1];
const cellOf = (s: WeatherState, sq: { eKm: number; nKm: number }) => s.cells.find((c) => c.eKm === sq.eKm && c.nKm === sq.nKm)!;

// ---------------------------------------------------------------- the brief's tests

describe('live client', () => {
  test('answers are applied one at a time in arrival order', async () => {
    const h = harness({ reply: () => 'hold' });
    await h.start();
    expect(h.ids()).toEqual(['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base']);
    expect(h.client.snapshot()?.status).toBeNull();

    // the lift page arrives first, 2 s after it was asked for: it is applied with the time it arrived
    await h.advance(2 * SECOND);
    await h.answer('facilities', makeResortHtml(LIFTS));
    await h.advance(SECOND);
    let snap = h.client.snapshot()!;
    expect(snap.status).not.toBeNull();
    expect(snap.ages.facilities.ageMs).toBe(SECOND);
    expect(snap.sky).toBeNull();

    // the two stations arrive in the other order than asked, one after the other: both are kept
    await h.answer('weather-summit', stationBody(h.clock.t, 'summit'));
    await h.answer('weather-valley', stationBody(h.clock.t, 'valley'));
    await h.advance(SECOND);
    snap = h.client.snapshot()!;
    expect(snap.sky).not.toBeNull();
    expect(snap.ages['weather-valley'].state).toBe('fresh');
    expect(snap.ages['weather-summit'].state).toBe('fresh');

    // the radar's request goes unanswered until it counts as lost: it is asked again; the answer to the first request,
    // arriving after the second's, is dropped (it is made newer here, so that applying it would show)
    await h.advance(LIVE.requestTimeoutMs);
    expect(h.requests.filter((r) => r.id === 'radar')).toHaveLength(2);
    await h.answer('radar', radarBody(rainFrames(), ANALYSIS), 1);
    await h.answer('radar', radarBody(rainFrames(), ANALYSIS + 5 * MIN), 0);
    await h.advance(SECOND);
    expect(h.client.snapshot()!.radar!.analysisMs).toBe(ANALYSIS);
    h.client.dispose();
  });

  test('status off: zugspitze.de is never requested and nothing of it is shown', async () => {
    const h = harness();
    await h.start();
    await h.advance(SECOND);
    expect(h.client.snapshot()!.status).not.toBeNull();
    expect(h.client.matches().lifts.size).toBeGreaterThan(0);
    expect(lastOf(h.calls.carParks)).not.toBeNull();

    h.settings.status = false;
    const from = h.requests.length;
    const hooksFrom = { carParks: h.calls.carParks.length, busyness: h.calls.busyness.length };
    await h.advance(HOUR);
    expect(h.requests.length).toBeGreaterThan(from);                 // radar and weather go on
    expect(h.requests.slice(from).filter((r) => new URL(r.url).host === 'zugspitze.de')).toEqual([]);
    expect(h.ids(from)).not.toContain('facilities');
    expect(h.ids(from)).not.toContain('parking');

    const snap = h.client.snapshot()!;
    expect(snap.statusEnabled).toBe(false);
    expect(snap.status).toBeNull();
    expect(snap.parking).toBeNull();
    expect(snap.lastStatus).toBeNull();
    expect(snap.credits).not.toContain(STATUS_CREDIT);
    expect(snap.notices.filter((n) => /Lift|Parking/.test(n))).toEqual([]);
    const m = h.client.matches();
    expect([m.lifts.size, m.pistes.size, m.carParks.size, m.unmatched.length]).toEqual([0, 0, 0, 0]);
    // the car parks, drawn from the status alone, are cleared once and stay so
    expect(h.calls.carParks.slice(hooksFrom.carParks)).toEqual([null]);
    // the estimate itself goes on, marked as made without the status ...
    expect(h.client.busyness()!['garmisch-classic'].liftSource).toBe('off');
    // ... and so does the busyness hook drawn from it (5 December is before Garmisch-Classic's usual season: closed,
    // no figures)
    const b = lastOf(h.calls.busyness)!;
    expect(h.calls.busyness.slice(hooksFrom.busyness)).not.toContain(null);
    expect(h.client.busyness()!['garmisch-classic'].reasons).toEqual(['outside the usual season']);
    expect(Object.values(b.pistes)).toEqual([0, 0]);
    h.client.dispose();
  });

  test('status off: the figures go on, every piste and lift counted open', async () => {
    // a Saturday in the season, the status switched off from the start
    const h = harness({ t: Date.UTC(2026, 11, 19, 10, 1), settings: { status: false } });
    await h.start();
    await h.advance(SECOND);
    expect(h.client.busyness()!['garmisch-classic'].level).toBeGreaterThan(0);
    const b = lastOf(h.calls.busyness)!;
    expect(b.pistes['piste:horn']).toBeGreaterThan(0);
    expect(b.pistes['piste:kandahar']).toBeGreaterThan(0);
    // the Alpspitzbahn, closed on the page, is not known closed with the status off
    expect(Object.keys(b.queues)).toContain('lift:alpspitz');
    h.client.dispose();
  });

  test('busyness follows the time shown: the estimate for that minute, tomorrow too', async () => {
    const h = harness();
    await h.start();
    await h.advance(SECOND);
    const now = h.client.busyness()!['garmisch-classic'];
    expect(now.uncertain).toBe(false);
    // at night: closed, no figures, and the hook says when it is for
    const night = Date.UTC(2026, 11, 5, 21, 0);
    h.client.setTime(night);
    expect(h.client.busyness()!['garmisch-classic'].level).toBe(0);
    let b = lastOf(h.calls.busyness)!;
    expect(b.at.getTime()).toBe(night);
    expect(Object.values(b.pistes).every((v) => v === 0)).toBe(true);
    // tomorrow at 11:00 (a Sunday, in Germany): no lift page speaks for another day, so the estimate made without it,
    // uncertain, saying so
    const tomorrow = Date.UTC(2026, 11, 6, 10, 0);
    h.client.setTime(tomorrow);
    const est = h.client.busyness()!.zugspitze;
    expect(est.level).toBeGreaterThan(0);
    expect([est.uncertain, est.uncertainWhy]).toEqual([true, LIFT_STATUS.otherDay]);
    b = lastOf(h.calls.busyness)!;
    expect(b.at.getTime()).toBe(tomorrow);
    // back to the clock: the held estimate of now again
    h.client.setTime(null);
    expect(h.client.busyness()!['garmisch-classic']).toEqual(now);
    h.client.dispose();
    // another day needs no page: before any has come, tomorrow is estimated all the same
    const early = harness({ reply: () => 'hold' });
    await early.start();
    early.client.setTime(tomorrow);
    await early.advance(SECOND);
    expect(early.client.busyness()!.zugspitze.uncertainWhy).toBe(LIFT_STATUS.otherDay);
    expect(early.client.busyness()!.zugspitze.level).not.toBeNull();
    early.client.dispose();
  });

  test('on another day the calendar does not close an area that today\'s page shows open: no level instead', async () => {
    // Sunday 6 December, 11:00 in Germany: a week before Garmisch-Classic's usual season
    const tomorrow = Date.UTC(2026, 11, 6, 10, 0);
    const h = harness();
    await h.start();
    await h.advance(SECOND);
    h.client.setTime(tomorrow);
    const est = h.client.busyness()!['garmisch-classic'];
    expect([est.level, est.skiers, est.uncertain, est.uncertainWhy]).toEqual([null, 0, true, LIFT_STATUS.otherDay]);
    expect(areaLabelText('Garmisch-Classic', est)).toBe('Garmisch-Classic');
    // at night it is closed all the same
    h.client.setTime(Date.UTC(2026, 11, 6, 21, 0));
    expect(h.client.busyness()!['garmisch-classic'].level).toBe(0);
    h.client.dispose();
    // a page that shows it closed, or none at all, leaves it to the calendar
    const shut = LIFTS.map((g) => ({ ...g, rows: g.rows.map((r) => ({ ...r, state: 'closed' })) }));
    for (const reply of [(id: SourceId, t: number): Reply => ({ body: id === 'facilities' ? makeResortHtml(shut) : goodBody(id, t) }),
      (id: SourceId, t: number): Reply => (id === 'facilities' ? { fail: 'offline' } : { body: goodBody(id, t) })]) {
      const c = harness({ reply });
      await c.start();
      await c.advance(SECOND);
      c.client.setTime(tomorrow);
      expect(c.client.busyness()!['garmisch-classic'].reasons).toEqual(['outside the usual season']);
      c.client.dispose();
    }
  });

  test('during a play the ticks leave the busyness as it is; the time it ends at brings it up to date', async () => {
    const h = harness();
    await h.start();
    await h.advance(SECOND);
    const before = h.client.busyness()!;
    const hooks = h.calls.busyness.length;
    const night = Date.UTC(2026, 11, 5, 21, 0);
    for (let k = 0; k < 6; k++) {
      h.client.setTime(night + k * 6 * 60 * MIN, false);
      await h.advance(SECOND);
      expect(h.client.busyness()).toBe(before);
    }
    expect(h.calls.busyness).toHaveLength(hooks);
    h.client.setTime(night);
    expect(h.client.busyness()!['garmisch-classic'].level).toBe(0);
    expect(lastOf(h.calls.busyness)!.at.getTime()).toBe(night);
    // and with the clock again the ticks do too
    h.client.setTime(null);
    await h.advance(61 * SECOND);
    expect(lastOf(h.calls.busyness)!.at.getTime()).toBeGreaterThan(T);
    h.client.dispose();
  });

  test('later today carries the page of now: open stays open, and the page\'s own time is said, never an age it has not', async () => {
    // 5 December, 10:01 in Germany: the page is fresh and says Garmisch-Classic is open (before its usual season)
    const h = harness();
    await h.start();
    await h.advance(SECOND);
    expect(h.client.busyness()!['garmisch-classic'].level).toBeGreaterThan(0);
    // 15:00 the same day: still open, from the page of 10:01 (the season calendar does not close it)
    h.client.setTime(Date.UTC(2026, 11, 5, 14, 0));
    let est = h.client.busyness()!['garmisch-classic'];
    expect(est.level).toBeGreaterThan(0);
    expect(est.reasons).not.toContain('outside the usual season');
    expect([est.uncertain, est.uncertainWhy]).toEqual([true, liftStatusFrom('10:01')]);
    expect(Object.values(lastOf(h.calls.busyness)!.pistes).some((v) => v > 0)).toBe(true);
    // 90 minutes on: the page fetched a minute ago is never said to be 90 minutes old
    h.client.setTime(T + 90 * MIN);
    est = h.client.busyness()!['garmisch-classic'];
    expect(est.uncertainWhy).toBe(liftStatusFrom('10:01'));
    expect(est.uncertainWhy).not.toMatch(/minutes old/);
    h.client.dispose();
  });

  test('the same calendar day at any hour: at 20:30, 14:00 carries the evening page; after the lifts\' hours, closed', async () => {
    // 5 December, 20:30 in Germany: night, the page fresh (it lists the lifts open, 08:30 – 16:30)
    const h = harness({ t: Date.UTC(2026, 11, 5, 19, 30) });
    await h.start();
    await h.advance(SECOND);
    h.client.setTime(Date.UTC(2026, 11, 5, 13, 0));                 // 14:00 the same day
    const est = h.client.busyness()!['garmisch-classic'];
    expect(est.level).toBeGreaterThan(0);
    expect(est.uncertainWhy).toBe(liftStatusFrom('20:30'));
    h.client.setTime(Date.UTC(2026, 11, 5, 16, 30));                // 17:30: the lifts' hours are over
    expect(h.client.busyness()!['garmisch-classic']).toMatchObject({ level: 0, label: 'closed' });
    h.client.dispose();
  });

  test('later today, an area the page shows all closed reads closed, with its reason, as it does now', async () => {
    // 10:01: the Wankbahn closed; on the Classic the lifts open but every piste closed (rows with a note, no hours)
    const pages: GroupSpec[] = [
      ...LIFTS.filter((g) => g.group === 'lifts'),
      {
        area: 'garmisch-classic', group: 'slopes', rows: [
          { name: 'Kandahar (1)', type: 'Piste', state: 'closed' },
          { name: 'Horn (2)', type: 'Piste', state: 'closed' },
        ],
      },
      { area: 'wank', group: 'lifts', rows: [{ name: 'Wankbahn', type: 'Einseil-Umlauf-Bahn', state: 'closed' }] },
    ];
    const h = harness({ reply: (id, t) => ({ body: id === 'facilities' ? makeResortHtml(pages) : goodBody(id, t) }) });
    await h.start();
    await h.advance(SECOND);
    const closed = (why: string) => ({ level: 0, label: 'closed', reasons: [why] });
    expect(h.client.busyness()!.wank).toMatchObject(closed('lifts closed'));
    expect(h.client.busyness()!['garmisch-classic']).toMatchObject(closed('no pistes open'));
    // 13:00 the same day: the page of 10:01 carried; the same reasons, not "unknown"
    h.client.setTime(Date.UTC(2026, 11, 5, 12, 0));
    expect(h.client.busyness()!.wank).toMatchObject(closed('lifts closed'));
    expect(h.client.busyness()!['garmisch-classic']).toMatchObject(closed('no pistes open'));
    h.client.dispose();
  });

  test('a page 3.5 hours old: no level now, and none later today either', async () => {
    let failing = false;
    const h = harness({ reply: (id, t) => (failing && id === 'facilities' ? { fail: 'offline' } : { body: goodBody(id, t) }) });
    await h.start();
    await h.advance(SECOND);
    failing = true;
    await h.advance(3.5 * HOUR);
    const nowMs = h.client.time();
    expect(h.client.busyness()!['garmisch-classic'].level).toBeNull();
    h.client.setTime(nowMs + HOUR);
    expect(h.client.busyness()!['garmisch-classic'].level).toBeNull();
    expect(h.client.busyness()!['garmisch-classic'].label).toBe('unknown');
    h.client.dispose();
  }, 30_000);

  test('a restart restores the state and asks only for what is due', async () => {
    const store = memoryLiveStore();
    const first = harness({ store });
    await first.start();
    first.client.dispose();                                         // saves what it holds
    expect(first.ids()).toEqual(['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base']);

    const second = harness({ store, t: T + 6 * MIN, reply: () => 'hold' });
    await second.start();
    const snap = second.client.snapshot()!;                        // before any answer: what was saved
    expect(snap.radar).not.toBeNull();
    expect(snap.sky).not.toBeNull();
    expect(snap.status).not.toBeNull();
    expect(second.ids()).toEqual(['radar']);                        // the 5-minute radar only
    second.client.dispose();

    // a save of another version restores empty: everything is asked for
    const old = memoryLiveStore();
    await old.write(JSON.stringify({ ...JSON.parse((await store.read())!), version: LIVE_VERSION - 1 }));
    const third = harness({ store: old, t: T + 6 * MIN, reply: () => 'hold' });
    await third.start();
    expect(third.client.snapshot()!.radar).toBeNull();
    expect(third.ids()).toEqual(['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base']);
    third.client.dispose();
  });

  test('everything stale after a day offline: no radar, no sky, notices say so, hooks are cleared', async () => {
    let offline = false;
    const h = harness({ reply: (id, t) => (offline ? { fail: 'offline' } : { body: goodBody(id, t) }) });
    await h.start();
    await h.advance(SECOND);
    expect(lastOf(h.calls.weather)).not.toBeNull();
    expect(lastOf(h.calls.busyness)).not.toBeNull();
    expect(lastOf(h.calls.carParks)).not.toBeNull();

    // the phone goes into a pocket for a day without network
    offline = true;
    h.env.visible = false;
    h.client.visibilityChanged();
    await h.advance(24 * HOUR);
    const from = h.requests.length;
    h.env.visible = true;
    h.client.visibilityChanged();
    await h.settle();
    await h.advance(SECOND);
    expect(h.requests.length).toBeGreaterThan(from);               // asked at once, and failed

    const snap = h.client.snapshot()!;
    expect(snap.radar).toBeNull();
    expect(snap.sky).toBeNull();
    expect(snap.skyInputs).toBeNull();
    expect(snap.status).toBeNull();
    expect(snap.parking).toBeNull();
    expect(snap.notices).toEqual([NOTICES.radarUnavailable, NOTICES.weatherUnavailable, NOTICES.liftsUnavailable]);
    expect(h.client.sampler().precipAt(snap, RAIN.x, RAIN.z, h.client.time()).available).toBe(false);
    expect(h.client.sampler().cloudsAt(snap, h.client.time()).available).toBe(false);
    expect(lastOf(h.calls.weather)).toBeNull();
    expect(lastOf(h.calls.busyness)).toBeNull();
    expect(lastOf(h.calls.carParks)).toBeNull();
    // cleared once, not every second
    const n = h.calls.weather.length;
    await h.advance(30 * SECOND);
    expect(h.calls.weather.length).toBe(n);
    h.client.dispose();
  });

  test('the hooks follow the shown time', async () => {
    const h = harness();
    await h.start();
    await h.advance(SECOND);
    const now = h.client.time();
    expect(now).toBe(T + SECOND);
    let w = lastOf(h.calls.weather)!;
    expect(w.validAt.getTime()).toBe(now);
    expect(w.approximate).toBe(true);
    expect(w.clouds).toEqual([]);
    expect(cellOf(w, WET).precipMmH).toBeGreaterThan(1);
    expect(cellOf(w, DRY).precipMmH).toBe(0);                      // the radar covers it and saw nothing: dry
    expect(cellOf(w, WET).snowFraction).not.toBeNull();
    expect(cellOf(w, WET).cloudCover).toBe(0);                     // clear until 3 hours on
    expect(cellOf(w, WET).cloudBaseM).toBeNull();

    // an hour ahead: the radar's nowcast, which the sampler flags as forecast
    h.client.setTime(now + HOUR);
    expect(h.client.time()).toBe(now + HOUR);
    w = lastOf(h.calls.weather)!;
    expect(w.validAt.getTime()).toBe(now + HOUR);
    expect(cellOf(w, WET).precipMmH).toBeGreaterThan(1);
    expect(cellOf(w, DRY).precipMmH).toBe(0);
    const snap = h.client.snapshot()!;
    expect(h.client.sampler().precipAt(snap, RAIN.x, RAIN.z, now + HOUR)).toMatchObject({ available: true, forecast: true });

    // five hours ahead: beyond the radar, so precipitation is unknown (null, not dry); the cloud comes from the
    // stations' forecast rows
    h.client.setTime(now + 5 * HOUR);
    await h.advance(SECOND);                                        // the time stays where it was put
    w = lastOf(h.calls.weather)!;
    expect(w.validAt.getTime()).toBe(now + 5 * HOUR);
    expect(h.client.sampler().precipAt(h.client.snapshot()!, RAIN.x, RAIN.z, now + 5 * HOUR).available).toBe(false);
    expect(h.client.sampler().cloudsAt(h.client.snapshot()!, now + 5 * HOUR).amountSource).toBe('forecast');
    for (const sq of [WET, DRY]) {
      expect(cellOf(w, sq)).toMatchObject({ precipMmH: null, snowFraction: null });
      expect(cellOf(w, sq).cloudCover).toBeGreaterThan(0.5);
      expect(cellOf(w, sq).cloudBaseM).not.toBeNull();
    }

    // back to the clock
    h.client.setTime(null);
    expect(h.client.time()).toBe(h.clock.t);
    expect(lastOf(h.calls.weather)!.validAt.getTime()).toBe(h.clock.t);
    h.client.dispose();
  });

  test('unknown parts are null, never 0: outside the radar, no mean height, beyond the stations\' rows', async () => {
    const h = harness();
    await h.start();
    await h.advance(SECOND);
    const now = h.client.time();
    const at = (sq: { eKm: number; nKm: number }) => cellOf(lastOf(h.calls.weather)!, sq);
    const squares = () => lastOf(h.calls.weather)!.cells.map((c) => [c.eKm, c.nKm]);
    // every part known somewhere: all five squares are sent
    expect(squares()).toEqual([[WET.eKm, WET.nKm], [DRY.eKm, DRY.nKm], [WET.eKm, WET.nKm + 3], [OUTSIDE.eKm, OUTSIDE.nKm], [NO_HEIGHT.eKm, NO_HEIGHT.nKm]]);

    // 1. outside the radar's answer: no precipitation known, the cloud still is
    expect(at(OUTSIDE)).toEqual({ eKm: OUTSIDE.eKm, nKm: OUTSIDE.nKm, precipMmH: null, snowFraction: null, cloudCover: 0, cloudBaseM: null });
    // ... and beyond its frames, nowhere
    h.client.setTime(now + 5 * HOUR);
    for (const c of lastOf(h.calls.weather)!.cells) expect([c.precipMmH, c.snowFraction]).toEqual([null, null]);

    // 2. no mean height: the rate is known, rain or snow and the layers above it are not
    h.client.setTime(null);
    expect(at(NO_HEIGHT).precipMmH).toBeGreaterThanOrEqual(0);
    expect(at(NO_HEIGHT)).toMatchObject({ snowFraction: null, cloudCover: null, cloudBaseM: null });
    // ... and with nothing else known there (beyond the radar), the square is left out
    h.client.setTime(now + 5 * HOUR);
    expect(squares()).toEqual([[WET.eKm, WET.nKm], [DRY.eKm, DRY.nKm], [WET.eKm, WET.nKm + 3], [OUTSIDE.eKm, OUTSIDE.nKm]]);

    // 3. beyond the stations' rows (28 hours on): the sampler holds the last hour, the hook says unknown; with the
    //    radar's frames long past too, nothing is known in any square
    h.client.setTime(now + 30 * HOUR);
    expect(h.client.sampler().cloudsAt(h.client.snapshot()!, now + 30 * HOUR).available).toBe(true);
    const far = lastOf(h.calls.weather)!;
    expect(far).not.toBeNull();
    expect(far.cells).toEqual([]);
    h.client.dispose();
  });

  test('a switched-off part is null, not 0', async () => {
    const h = harness();
    await h.start();
    await h.advance(SECOND);
    h.settings.precipitation = false;
    await h.advance(SECOND);
    let w = lastOf(h.calls.weather)!;
    for (const c of w.cells) {
      expect([c.precipMmH, c.snowFraction]).toEqual([null, null]);
      expect(c.cloudCover).not.toBeNull();
    }
    // the square whose only known part was its rate: left out
    expect(w.cells.map((c) => [c.eKm, c.nKm])).toEqual([[WET.eKm, WET.nKm], [DRY.eKm, DRY.nKm], [WET.eKm, WET.nKm + 3], [OUTSIDE.eKm, OUTSIDE.nKm]]);

    h.settings.precipitation = true;
    h.settings.clouds = false;
    await h.advance(SECOND);
    w = lastOf(h.calls.weather)!;
    for (const c of w.cells) expect([c.cloudCover, c.cloudBaseM]).toEqual([null, null]);
    expect(cellOf(w, WET).precipMmH).toBeGreaterThan(1);
    expect(cellOf(w, DRY).precipMmH).toBe(0);
    // the square whose only known part was its cloud: left out
    expect(w.cells.map((c) => [c.eKm, c.nKm])).toEqual([[WET.eKm, WET.nKm], [DRY.eKm, DRY.nKm], [WET.eKm, WET.nKm + 3], [NO_HEIGHT.eKm, NO_HEIGHT.nKm]]);
    h.client.dispose();
  });

  test('save is at most 200 KB and at most once in 10 s', async () => {
    const h = harness();
    await h.start();
    await h.advance(HOUR);
    expect(h.writes.length).toBeGreaterThan(5);
    for (const w of h.writes) expect(w.bytes).toBeLessThanOrEqual(SAVE_MAX_BYTES);
    for (let i = 1; i < h.writes.length; i++) expect(h.writes[i].at - h.writes[i - 1].at).toBeGreaterThanOrEqual(10 * SECOND);
    // the answers that arrived together at the start: the first written at once, the rest 10 s later
    expect(h.writes[0].at).toBe(T);
    expect(h.writes[1].at).toBe(T + 10 * SECOND);
    // what is written is the core's format, and holds the last answers
    const saved = restoreLive((await h.store.read())!);
    expect(saved.radar).not.toBeNull();
    expect(saved.facilities).not.toBeNull();
    h.client.dispose();
  });
});

// ---------------------------------------------------------------- the rulings' tests

describe('live client rulings', () => {
  test('hidden: nothing is asked; shown again: a tick and what is due at once; hiding saves', async () => {
    const h = harness();
    await h.start();
    await h.advance(5 * SECOND);                                    // answers arrived; the second save waits
    const writes = h.writes.length;

    h.env.visible = false;
    h.client.visibilityChanged();
    expect(h.writes.length).toBe(writes + 1);                       // the answers since the last save, saved at once
    expect(h.timers.size).toBe(0);                                  // no timer at all while hidden
    const from = h.requests.length;
    const ticks: number[] = [];
    h.client.onTick(() => ticks.push(h.clock.t));
    await h.advance(HOUR);
    expect(h.requests.length).toBe(from);
    expect(ticks).toEqual([]);

    h.env.visible = true;
    h.client.visibilityChanged();
    expect(ticks).toEqual([h.clock.t]);
    expect(h.ids(from)).toEqual(['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base']);
    expect(h.timers.size).toBe(1);                                  // the tick's
    await h.settle();

    // an answer that arrives after hiding is applied and saved at once, without a timer
    const held = harness({ reply: (id, t) => (id === 'radar' ? 'hold' : { body: goodBody(id, t) }) });
    await held.start();
    await held.advance(2 * SECOND);
    held.env.visible = false;
    held.client.visibilityChanged();
    const w0 = held.writes.length;
    await held.answer('radar', radarBody(rainFrames(), ANALYSIS));
    expect(held.writes.length).toBe(w0 + 1);
    expect(restoreLive((await held.store.read())!).radar).not.toBeNull();
    expect(held.timers.size).toBe(0);
    held.client.dispose();

    // without the event, the next tick finds the page hidden and stops; only the event starts it again
    h.env.visible = false;
    await h.advance(SECOND);
    expect(h.timers.size).toBe(0);
    const n = h.requests.length;
    await h.advance(30 * MIN);
    expect(h.requests.length).toBe(n);
    h.env.visible = true;
    h.client.visibilityChanged();
    expect(h.requests.length).toBeGreaterThan(n);
    h.client.dispose();
  });

  test('a layer switched off clears its hook once and its sources are not asked for', async () => {
    const h = harness({ settings: { clouds: false, precipitation: false, busyness: false } });
    await h.start();
    await h.advance(HOUR);
    expect([...new Set(h.ids())].sort()).toEqual(['facilities', 'parking']);
    expect(h.calls.weather).toEqual([null]);
    expect(h.calls.busyness).toEqual([null]);
    expect(lastOf(h.calls.carParks)).toEqual({ 'carpark:kreuzeck': 'occupied', 'carpark:hausberg': 'free' });
    expect(h.client.busyness()).toBeNull();

    // switched on again: its sources are asked for at the next check, and the hook is filled
    h.settings.clouds = true;
    const from = h.requests.length;
    await h.advance(10 * SECOND);
    expect(h.ids(from).sort()).toEqual(['cloud-base', 'weather-summit', 'weather-valley']);
    await h.advance(SECOND);
    expect(lastOf(h.calls.weather)).not.toBeNull();
    expect(lastOf(h.calls.weather)!.cells.every((c) => c.precipMmH === null && c.cloudCover !== null)).toBe(true);   // precipitation still off
    h.client.dispose();

    expect([...neededSources(LIVE_DEFAULTS)].sort()).toEqual(['cloud-base', 'facilities', 'parking', 'radar', 'weather-summit', 'weather-valley']);
    expect([...neededSources({ ...LIVE_DEFAULTS, status: false })].sort()).toEqual(['cloud-base', 'radar', 'weather-summit', 'weather-valley']);
    expect([...neededSources({ ...LIVE_DEFAULTS, carParks: false, busyness: false })]).not.toContain('parking');
    const none = { clouds: false, precipitation: false, status: false, busyness: false, carParks: false, webcams: true, keepAnimating: true };
    expect([...neededSources(none)]).toEqual([]);
  });

  test('the hooks are filled from the status and the estimate', async () => {
    const h = harness();
    await h.start();
    await h.advance(SECOND);
    const m = h.client.matches();
    expect(Object.fromEntries(m.lifts)).toEqual({
      'lift:kreuzeck': 'open', 'lift:hausberg': 'open', 'lift:hausberg-top': 'open', 'lift:alpspitz': 'closed', 'lift:seilbahn': 'open',
    });
    expect(Object.fromEntries(m.pistes)).toEqual({ 'piste:kandahar': 'open', 'piste:horn': 'open' });
    expect(Object.fromEntries(m.carParks)).toEqual({ 'carpark:kreuzeck': 'closed', 'carpark:hausberg': 'open' });
    // a lift the map does not have, and the car park of another area: listed, never put on a map feature
    expect(m.unmatched.map((it) => it.name).sort()).toEqual(['Längenfelder', 'Parkplatz Eibsee']);
    // inside lift hours a closed car park is full
    expect(lastOf(h.calls.carParks)).toEqual({ 'carpark:kreuzeck': 'occupied', 'carpark:hausberg': 'free' });

    const b = lastOf(h.calls.busyness)!;
    const est = h.client.busyness()!;
    expect(est['garmisch-classic'].level).toBeGreaterThan(0);
    expect(b.estimate).toBe(true);
    expect(b.at.getTime()).toBe(Math.floor(h.client.time() / MIN) * MIN);
    expect(Object.keys(b.pistes).sort()).toEqual(['piste:horn', 'piste:kandahar']);
    expect(b.pistes['piste:horn']).toBeGreaterThan(0);
    expect(Object.keys(b.lifts).sort()).toEqual(['lift:alpspitz', 'lift:hausberg', 'lift:hausberg-top', 'lift:kreuzeck', 'lift:seilbahn']);
    expect(b.lifts['lift:alpspitz']).toBe(0);                     // closed: no queue
    expect(Object.keys(b.queues)).not.toContain('lift:hausberg-top');
    expect(Object.keys(b.queues)).not.toContain('nomap:zahnradbahn');
    // unchanged within the minute: not set again
    const n = h.calls.busyness.length;
    await h.advance(5 * SECOND);
    expect(h.calls.busyness.length).toBe(n);

    h.client.dispose();

    // after the lifts' hours (16:45 in Germany), a closed car park is not taken for a full one, and a free one says nothing
    const late = harness({ t: Date.UTC(2026, 11, 5, 15, 45) });
    await late.start();
    await late.advance(SECOND);
    expect(lastOf(late.calls.carParks)).toEqual({ 'carpark:kreuzeck': 'unknown', 'carpark:hausberg': 'unknown' });
    late.client.dispose();
  });

  test('a hook or listener that throws stops neither the others nor the fetching', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const h = harness({ before: { weather: () => { throw new TypeError('weather refused'); } } });
      let served = 0;
      h.client.onTick(() => { throw new Error('panel broke'); });
      h.client.onTick(() => { served++; });
      await h.start();                                               // the first tick, inside start, throws twice
      expect(h.ids()).toEqual(['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base']);
      expect(served).toBe(1);
      await h.advance(SECOND);
      expect(lastOf(h.calls.busyness)).not.toBeNull();               // the other hooks are still served
      expect(lastOf(h.calls.carParks)).not.toBeNull();
      expect(h.calls.weather).toEqual([]);
      const from = h.requests.length;
      await h.advance(10 * MIN);
      expect(h.ids(from)).toContain('radar');                        // fetching goes on
      expect(served).toBe(1 + 1 + 10 * 60);
      // reported once per distinct message, not every second
      expect(warn.mock.calls.map((c) => String(c[0])).sort()).toEqual([
        'live: an onTick listener failed: panel broke', 'live: the weather hook failed: weather refused',
      ]);
      h.client.dispose();
    } finally {
      warn.mockRestore();
    }
  });

  test('stale lift status clears the car parks: they carry no time of their own', async () => {
    let facilitiesDown = false;
    const h = harness({ reply: (id, t) => (id === 'facilities' && facilitiesDown ? { fail: 'offline' } : { body: goodBody(id, t) }) });
    await h.start();
    await h.advance(SECOND);
    expect(lastOf(h.calls.carParks)).toEqual({ 'carpark:kreuzeck': 'occupied', 'carpark:hausberg': 'free' });
    // the lift status stops answering; the parking page goes on answering
    facilitiesDown = true;
    await h.advance(40 * MIN);
    expect(h.client.snapshot()!.ages.facilities.state).toBe('fresh');
    expect(lastOf(h.calls.carParks)).not.toBeNull();
    await h.advance(10 * MIN);                                       // 50 min since the last lift status: stale
    expect(h.client.snapshot()!.ages.facilities.state).toBe('stale');
    expect(h.client.snapshot()!.ages.parking.state).toBe('fresh');
    expect(lastOf(h.calls.carParks)).toBeNull();
    // answering again: filled again
    facilitiesDown = false;
    await h.advance(20 * MIN);
    expect(lastOf(h.calls.carParks)).toEqual({ 'carpark:kreuzeck': 'occupied', 'carpark:hausberg': 'free' });
    h.client.dispose();
  });

  test('a hook that refuses a value is set to null: the value before it is not left standing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // 16:29 in Germany: the Kreuzeck car park is full while the lifts run until 16:30, then 'unknown'
      let refuse = true;
      const h = harness({ t: Date.UTC(2026, 11, 5, 15, 29), before: { carParks: (s) => {
        if (refuse && s !== null && Object.values(s).includes('unknown')) throw new RangeError('far out of range');
      } } });
      await h.start();
      await h.advance(SECOND);
      expect(lastOf(h.calls.carParks)).toEqual({ 'carpark:kreuzeck': 'occupied', 'carpark:hausberg': 'free' });
      // the next value is refused: the hook is cleared, not left at 'occupied'
      await h.advance(2 * MIN);
      expect(h.calls.carParks.filter((c) => c !== null).length).toBe(1);
      expect(lastOf(h.calls.carParks)).toBeNull();
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(['live: the car-park hook failed: far out of range']);
      // tried again each second; accepted once the hook takes it
      refuse = false;
      await h.advance(SECOND);
      expect(lastOf(h.calls.carParks)).toEqual({ 'carpark:kreuzeck': 'unknown', 'carpark:hausberg': 'unknown' });
      h.client.dispose();
    } finally {
      warn.mockRestore();
    }
  });

  test('a changed hook value is announced; an unchanged one is not', async () => {
    const h = harness({ settings: { clouds: false, precipitation: false } });
    let announced = 0;
    h.client.onHooksChanged(() => { announced++; });
    await h.start();
    await h.advance(SECOND);
    expect(announced).toBeGreaterThan(0);
    const n = announced;
    await h.advance(20 * SECOND);                                   // busyness and car parks unchanged within the minute
    expect(announced).toBe(n);
    h.client.dispose();
  });

  test('the weather hook is set again only when a layer could see the difference', async () => {
    const h = harness();
    let announced = 0;
    h.client.onHooksChanged(() => { announced++; });
    await h.start();
    await h.advance(SECOND);
    expect(lastOf(h.calls.weather)).not.toBeNull();

    // a fixed time (as fixture mode's clock, or the time control): nothing is set or announced after the first tick
    h.client.setTime(h.client.time() + 30 * MIN);
    const sets = h.calls.weather.length, heard = announced;
    await h.advance(40 * SECOND);                                    // within the minute: busyness and car parks hold too
    expect(h.calls.weather.length).toBe(sets);
    expect(announced).toBe(heard);

    // the time following the clock: set about once a minute (validAt), not once a second
    h.client.setTime(null);
    await h.advance(SECOND);
    const from = h.calls.weather.length;
    await h.advance(10 * MIN);
    const weatherSets = h.calls.weather.length - from;
    expect(weatherSets).toBeGreaterThanOrEqual(9);
    expect(weatherSets).toBeLessThanOrEqual(12);
    h.client.dispose();
  });

  test('sameWeather: what a layer cannot show is the same', () => {
    const cell: WeatherCell = { eKm: 650, nKm: 5260, precipMmH: 1, snowFraction: 0.5, cloudCover: 0.4, cloudBaseM: 1500 };
    const state = (o: Partial<typeof cell> = {}, validAt = T): WeatherState => ({
      validAt: new Date(validAt), cells: [{ ...cell, ...o }], clouds: [], haze: 0, sunScale: 1, approximate: true,
    });
    const a = state();
    expect(sameWeather(a, state({ cloudCover: 0.4 + WEATHER_SAME.cover / 2 }, T + 59 * SECOND))).toBe(true);
    expect(sameWeather(a, state({}, T + MIN))).toBe(false);
    expect(sameWeather(a, state({ cloudCover: 0.42 }))).toBe(false);
    expect(sameWeather(a, state({ precipMmH: 1.04 }))).toBe(true);           // 5 % of 1 mm/h
    expect(sameWeather(a, state({ precipMmH: 1.12 }))).toBe(false);          // one radar step
    expect(sameWeather(state({ precipMmH: 0 }), state({ precipMmH: null }))).toBe(false);   // dry is not unknown
    expect(sameWeather(a, state({ cloudBaseM: 1508 }))).toBe(true);
    expect(sameWeather(a, state({ cloudBaseM: 1520 }))).toBe(false);
    expect(sameWeather(a, state({ snowFraction: 0.6 }))).toBe(false);
    expect(sameWeather(a, { ...a, cells: [] })).toBe(false);
  });

  test('a host in back-off is no error; a failure is, and the core decides when to ask again', async () => {
    let mode: 'wait' | 'offline' | 'ok' = 'wait';
    const h = harness({ reply: (id, t) => (id !== 'radar' ? { body: goodBody(id, t) } : mode === 'ok' ? { body: goodBody(id, t) } : { fail: mode }) });
    await h.start();
    await h.advance(SECOND);
    const radarAt = () => h.requests.filter((r) => r.id === 'radar').map((r) => r.at - T);
    expect(h.client.snapshot()!.notices).not.toContain(NOTICES.radarUnavailable);
    // asked again once the request counts as lost, and not before
    await h.advance(LIVE.requestTimeoutMs);
    expect(radarAt()).toEqual([0, LIVE.requestTimeoutMs]);

    mode = 'offline';
    await h.advance(LIVE.requestTimeoutMs);
    expect(radarAt()).toEqual([0, LIVE.requestTimeoutMs, 2 * LIVE.requestTimeoutMs]);
    expect(h.client.snapshot()!.notices).toContain(NOTICES.radarUnavailable);
    // the core's back-off after one failure (1 minute), checked every 10 s
    mode = 'ok';
    await h.advance(LIVE.backoffMs[0] + 10 * SECOND);
    expect(radarAt()).toEqual([0, LIVE.requestTimeoutMs, 2 * LIVE.requestTimeoutMs, 2 * LIVE.requestTimeoutMs + LIVE.backoffMs[0]]);
    expect(h.client.snapshot()!.radar).not.toBeNull();
    h.client.dispose();
  });

  test('dispose stops the timers, ignores later answers and leaves the store whole', async () => {
    const h = harness({ reply: (id, t) => (id === 'radar' ? 'hold' : { body: goodBody(id, t) }) });
    await h.start();
    await h.advance(30 * SECOND);
    const writes = h.writes.length;
    expect(lastOf(h.calls.carParks)).not.toBeNull();
    h.client.dispose();
    expect(h.timers.size).toBe(0);
    // nothing would age what the hooks hold: cleared
    expect([lastOf(h.calls.weather), lastOf(h.calls.busyness), lastOf(h.calls.carParks)]).toEqual([null, null, null]);
    const savedAtDispose = await h.store.read();
    expect(restoreLive(savedAtDispose!).facilities).not.toBeNull();
    await h.answer('radar', radarBody(rainFrames(), ANALYSIS));
    await h.advance(HOUR);
    expect(h.timers.size).toBe(0);
    expect(await h.store.read()).toBe(savedAtDispose);
    expect(h.writes.length).toBeLessThanOrEqual(writes + 1);
    expect(h.client.snapshot()!.radar).toBeNull();
  });
});

// ---------------------------------------------------------------- the switches

describe('settingsChanged', () => {
  test('a layer switched on is asked for and shown at once; switched off, its items go at once and nothing is asked again', async () => {
    const h = harness({ settings: { status: false } });
    await h.start();
    expect(h.ids()).not.toContain('facilities');
    expect(h.client.snapshot()!.status).toBeNull();
    h.settings.status = true;
    h.client.settingsChanged();
    expect(h.ids()).toEqual(expect.arrayContaining(['facilities', 'parking']));
    await h.settle();
    await h.advance(1000);
    expect(h.client.snapshot()!.status).not.toBeNull();
    const asked = h.requests.length;
    h.settings.status = false;
    h.client.settingsChanged();
    expect(h.client.snapshot()!.status).toBeNull();
    expect(h.client.snapshot()!.statusEnabled).toBe(false);
    expect(h.client.matches().lifts.size).toBe(0);
    await h.advance(2 * HOUR);
    expect(h.requests.slice(asked).map((r) => r.id).filter((id) => id === 'facilities' || id === 'parking')).toEqual([]);
  });

  test('hidden, or before the start, it does nothing', async () => {
    const h = harness();
    h.client.settingsChanged();
    expect(h.requests).toEqual([]);
    await h.start();
    h.env.visible = false;
    h.client.visibilityChanged();
    const asked = h.requests.length, snap = h.client.snapshot();
    h.client.settingsChanged();
    expect(h.requests.length).toBe(asked);
    expect(h.client.snapshot()).toBe(snap);
  });
});

// ---------------------------------------------------------------- saving

describe('saveText', () => {
  test('a state over 200 KB is saved without its radar, and not at all when that is still too much', async () => {
    let s: LiveState = applyAnswer(emptyLive(), await parseAnswer('radar', radarBody(noisyFrames(37), ANALYSIS), T), T);
    expect((s.radar as RadarSeries).frames).toHaveLength(37);
    const item = (k: number): StatusItem => ({
      area: 'garmisch-classic', group: 'lifts', name: `Lift number ${k} with a rather long name`, type: '6er Sesselbahn', state: 'open',
      hours: '08:30–16:30', note: '', ref: '',
    });
    s = { ...s, facilities: Array.from({ length: 700 }, (_, k) => item(k)) };
    const full = saveLive(s);
    expect(full.length).toBeGreaterThan(SAVE_MAX_BYTES);
    const lean = saveText(s)!;
    expect(new TextEncoder().encode(lean).length).toBeLessThanOrEqual(SAVE_MAX_BYTES);
    const back = restoreLive(lean);
    expect(back.radar).toBeNull();
    expect(back.facilities).toHaveLength(700);
    expect(saveText({ ...s, facilities: Array.from({ length: 2000 }, (_, k) => item(k)) })).toBeNull();
    expect(saveText(emptyLive())).toBe(saveLive(emptyLive()));
  });
});

/** Frames of noise (that does not compress), as large as a radar save gets. */
function noisyFrames(n: number): Uint16Array[] {
  let a = 1;
  const next = () => { a = (a * 1103515245 + 12345) >>> 0; return a >>> 16; };
  return Array.from({ length: n }, () => Uint16Array.from({ length: RADAR_BOX.rows * RADAR_BOX.cols }, () => next() % 30));
}

describe('the status for the time shown', () => {
  const closedLater: GroupSpec[] = LIFTS.map((g) => (g.group !== 'slopes' ? g : { ...g, rows: [
    { name: 'Kandahar (1)', type: 'Piste', state: 'closed' }, { name: 'Horn (2)', type: 'Piste', state: 'open', time: '08:30 – 12:00 Uhr' }] }));

  test('now as the page has it, and the figures by the same: a piste shown closed has none', async () => {
    const h = harness({ reply: (id, t) => ({ body: id === 'facilities' ? makeResortHtml(closedLater) : goodBody(id, t) }) });
    expect(h.client.status()).toBeNull();
    await h.start();
    await h.advance(SECOND);
    const s = h.client.status()!;
    expect([s.present, s.night, s.minutes, s.facilities.state]).toEqual([true, false, 10 * 60 + 1, 'fresh']);
    // every section of a lift
    expect(['lift:hausberg', 'lift:hausberg-top', 'lift:alpspitz', 'nomap:zahnradbahn'].map((id) => shownIn(s, 'lift', id))).toEqual(['open', 'open', 'closed', 'unknown']);
    expect([shownIn(s, 'piste', 'piste:kandahar'), shownIn(s, 'piste', 'piste:horn')]).toEqual(['closed', 'open']);
    let b = lastOf(h.calls.busyness)!;
    expect(b.pistes['piste:kandahar']).toBe(0);
    expect(b.pistes['piste:horn']).toBeGreaterThan(0);

    // later today, past the Horn's hours: closed by them, on the map and in the figures alike
    h.client.setTime(Date.UTC(2026, 11, 5, 11, 30));
    const later = h.client.status()!;
    expect(later.present).toBe(false);
    expect([shownIn(later, 'piste', 'piste:kandahar'), shownIn(later, 'piste', 'piste:horn'), shownIn(later, 'lift', 'lift:kreuzeck')]).toEqual(['closed', 'closed', 'open']);
    b = lastOf(h.calls.busyness)!;
    expect([b.pistes['piste:kandahar'], b.pistes['piste:horn']]).toEqual([0, 0]);
    // the car parks are for now only
    expect(lastOf(h.calls.carParks)).toEqual({ 'carpark:kreuzeck': 'unknown', 'carpark:hausberg': 'unknown' });

    // tomorrow: the page says nothing of it
    h.client.setTime(T + 24 * HOUR);
    expect(['lift:kreuzeck', 'lift:alpspitz'].map((id) => shownIn(h.client.status(), 'lift', id))).toEqual(['unknown', 'unknown']);
    expect(shownIn(h.client.status(), 'piste', 'piste:kandahar')).toBe('unknown');
    h.client.setTime(null);
    expect(shownIn(h.client.status(), 'lift', 'lift:alpspitz')).toBe('closed');

    // switched off: nothing, at the next tick
    h.settings.status = false;
    await h.advance(SECOND);
    expect(h.client.status()).toBeNull();
    h.client.dispose();
  });

  test('during a play the status follows the time shown with the ticks, and is that of the last time where it ends', async () => {
    const h = harness({ reply: (id, t) => ({ body: id === 'facilities' ? makeResortHtml(closedLater) : goodBody(id, t) }) });
    await h.start();
    await h.advance(SECOND);
    const shown = () => ['lift:kreuzeck', 'lift:alpspitz'].map((id) => shownIn(h.client.status(), 'lift', id));
    expect(shown()).toEqual(['open', 'closed']);
    // a frame of the play alone works nothing out
    const before = h.client.status();
    const evening = Date.UTC(2026, 11, 5, 19, 0);
    h.client.setTime(evening, false);
    expect(h.client.status()).toBe(before);
    await h.advance(SECOND);
    expect(shown()).toEqual(['closed', 'closed']);
    h.client.setTime(T + 24 * HOUR, false);
    await h.advance(SECOND);
    expect(shown()).toEqual(['unknown', 'unknown']);
    // the end, at once
    h.client.setTime(evening, true);
    expect(shown()).toEqual(['closed', 'closed']);
    h.client.dispose();
  });

  test('at a picked time the switches of the status and the car parks take theirs away at once, and bring back that of the time', async () => {
    const h = harness({ reply: (id, t) => ({ body: id === 'facilities' ? makeResortHtml(closedLater) : goodBody(id, t) }) });
    await h.start();
    await h.advance(SECOND);
    const lift = () => shownIn(h.client.status(), 'lift', 'lift:kreuzeck');
    h.client.setTime(Date.UTC(2026, 11, 5, 19, 0));
    expect(lift()).toBe('closed');
    h.settings.carParks = false;
    h.client.settingsChanged();
    expect([h.client.status()!.carParksOn, lift()]).toEqual([false, 'closed']);
    h.settings.status = false;
    h.client.settingsChanged();
    expect(h.client.status()).toBeNull();
    h.settings.status = h.settings.carParks = true;
    h.client.settingsChanged();
    expect([h.client.status()!.carParksOn, lift()]).toEqual([true, 'closed']);
    h.client.setTime(null);
    expect(lift()).toBe('open');
    h.client.dispose();
  });

  test('a piste without hours is open while the area\'s lifts run, and closed after them, though the page leaves it open', async () => {
    const noHours: GroupSpec[] = LIFTS.map((g) => (g.group !== 'slopes' ? g : { ...g, rows: [{ name: 'Kandahar (1)', type: 'Piste', state: 'open' }] }));
    // 11:00, 16:29, 18:00 and 23:00 in Germany
    for (const [hour, min, want] of [[10, 0, 'open'], [15, 29, 'open'], [17, 0, 'closed'], [22, 0, 'closed']] as const) {
      const h = harness({ t: Date.UTC(2026, 11, 5, hour, min), settings: { clouds: false, precipitation: false },
        reply: (id, t) => ({ body: id === 'facilities' ? makeResortHtml(noHours) : goodBody(id, t) }) });
      await h.start();
      await h.advance(SECOND);
      expect([h.client.status()!.facilities.state, shownIn(h.client.status(), 'piste', 'piste:kandahar')], `${hour}:${min} UTC`).toEqual(['fresh', want]);
      if (want === 'open') {
        // moved to this evening
        h.client.setTime(Date.UTC(2026, 11, 5, 17, 0));
        expect(shownIn(h.client.status(), 'piste', 'piste:kandahar')).toBe('closed');
      }
      h.client.dispose();
    }
  });

  test('the Zugspitze\'s pistes without hours close with its lifts, though its railway (a route where the hours would be) reads open: the same live and picked', async () => {
    const zugspitze: GroupSpec[] = [
      { area: 'zugspitze', group: 'lifts', rows: [
        { name: 'Seilbahn Zugspitze', type: 'Pendelbahn', state: 'open', time: '08:30 – 16:45 Uhr' },
        { name: 'Zahnradbahn', type: 'Zahnradbahn', state: 'open', time: 'Tal – Berg' },
        { name: 'Zahnradbahn-Talstrecke', type: 'Zahnradbahn', state: 'open', time: 'Ort A – Ort B' },
        { name: 'Gletscherbahn', type: 'Pendelbahn', state: 'open', time: '08:40 – 16:20 Uhr' },
        { name: 'Sonnenkar (6er-Sesselbahn)', type: '6er Sesselbahn', state: 'open', time: '09:00 – 16:00 Uhr' },
        { name: 'Skilift Weißes Tal', type: 'Schlepplift', state: 'closed' }] },
      { area: 'zugspitze', group: 'slopes', rows: [{ name: 'Sonnenkar', type: 'Piste', state: 'open' }] },
    ];
    const names: MapNames = { ...NAMES, names: [...NAMES.names, { id: 'piste:sonnenkar', kind: 'piste', name: 'Sonnenkar', ref: '', area: 'zugspitze' }] };
    const start = async (hour: number, min: number) => {
      const h = harness({ t: Date.UTC(2026, 11, 5, hour - 1, min), names, settings: { clouds: false, precipitation: false },
        reply: (id, t) => ({ body: id === 'facilities' ? makeResortHtml(zugspitze) : goodBody(id, t) }) });
      await h.start();
      await h.advance(SECOND);
      expect(h.client.status()!.facilities.state).toBe('fresh');
      return h;
    };
    const shown = (h: Awaited<ReturnType<typeof start>>) => shownIn(h.client.status(), 'piste', 'piste:sonnenkar');
    // local time in Germany
    const times = [[12, 0, 'open'], [16, 44, 'open'], [16, 45, 'closed'], [18, 0, 'closed'], [19, 59, 'closed'], [20, 0, 'closed'], [7, 0, 'closed']] as const;
    const noon = await start(12, 0), evening = await start(18, 0);
    for (const [hour, min, want] of times) {
      const live = await start(hour, min);
      expect(shown(live), `live ${hour}:${min}`).toBe(want);
      live.client.dispose();
      for (const h of [noon, evening]) {
        h.client.setTime(Date.UTC(2026, 11, 5, hour - 1, min));
        expect(shown(h), `picked ${hour}:${min}`).toBe(want);
      }
    }
    noon.client.dispose();
    evening.client.dispose();
  });

  test('a refused page makes everything unknown at once; an old one too', async () => {
    let page: 'good' | 'broken' | 'down' = 'good';
    const h = harness({ settings: { clouds: false, precipitation: false, busyness: false }, reply: (id, t) => (id === 'facilities' && page === 'down' ? { fail: 'offline' }
      : { body: id === 'facilities' && page === 'broken' ? '<!DOCTYPE html><html><body>Neue Seite</body></html>' : goodBody(id, t) }) });
    await h.start();
    await h.advance(SECOND);
    const alp = () => shownIn(h.client.status(), 'lift', 'lift:alpspitz');
    expect([alp(), shownIn(h.client.status(), 'carPark', 'carpark:hausberg')]).toEqual(['closed', 'open']);
    page = 'broken';
    await h.advance(16 * MIN);
    expect([alp(), shownIn(h.client.status(), 'carPark', 'carpark:hausberg')]).toEqual(['unknown', 'unknown']);
    page = 'good';
    await h.advance(16 * MIN);
    expect(alp()).toBe('closed');
    page = 'down';
    await h.advance(28 * MIN);
    expect(alp()).toBe('closed');
    await h.advance(20 * MIN);
    expect(alp()).toBe('unknown');
    h.client.dispose();
  }, 30_000);
});
