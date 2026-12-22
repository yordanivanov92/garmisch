import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { busyInputs, busyness, busynessAt, holdBusyness, shownBusyness, type BusyHold } from '../../../src/live/busy';
import { LEVEL_LABELS, LIFT_STATUS, NO_LEVEL_LABEL, type BusyEstimate, type BusyReason } from '../../../src/live/busyness';
import {
  LIVE, LIVE_VERSION, NOTICES, SOURCES, SOURCE_ORDER, applyAnswer, due, emptyLive, isNight, parseAnswer, reject, snapshot, sourceUrl, started, type LiveSnapshot,
  type LiveState, type ParsedAnswer, type SourceId, type XZ,
} from '../../../src/live/engine';
import { restoreLive, saveLive } from '../../../src/live/persist';
import { createSampler, driftAtHeight, sampleTime } from '../../../src/live/sampler';
import { lonLatToWorld, radarToLonLat } from '../../../src/live/geo';
import { RADAR_BOX, type RadarSeries } from '../../../src/live/radar';
import { STATUS_CREDIT } from '../../../src/live/resort';
import { CLOUD_BASE_CREDIT, SATELLITE_CREDIT, SKY, WEATHER_CREDIT, driftAt, skyAt, type SkyRow } from '../../../src/live/sky';
import { SUMMIT, VALLEY } from '../../../src/snow/params';
import { sunAt } from '../../../src/snow/solar';
import { makeResortHtml, type GroupSpec } from './makeResortHtml';

const MIN = 60_000;
const HOUR = 3_600_000;
const STEP = 5 * MIN;
const { rows: ROWS, cols: COLS } = RADAR_BOX;
const N = ROWS * COLS;
const FIXTURES = join(__dirname, '../../fixtures/live');
const ALL = { foreground: true, statusEnabled: true, satelliteEnabled: true };
/** Saturday 5 December 2026, 10:01 in Germany (CET, UTC+1). */
const DAY = Date.UTC(2026, 11, 5, 9, 1);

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

const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', '+00:00');

// ---------------------------------------------------------------- answers as the sources send them

function encode(values: ArrayLike<number>): string {
  const bytes = new Uint8Array(values.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < values.length; i++) view.setUint16(i * 2, values[i], true);
  return deflateSync(bytes).toString('base64');
}

/** A radar answer: frames 5 minutes apart ending `after` frames past the analysis at `analysisMs`. */
function radarBody(frames: ArrayLike<number>[], analysisMs: number, analysisIndex = Math.min(12, frames.length - 1)): unknown {
  const t0 = analysisMs - analysisIndex * STEP;
  return {
    radar: frames.map((f, i) => ({
      timestamp: iso(t0 + i * STEP),
      source: `RADARCOMP::RV::${iso(t0 + Math.min(i, analysisIndex) * STEP)}`,
      precipitation_5: encode(f),
    })),
  };
}
const dryFrames = (n = 25): Uint16Array[] => Array.from({ length: n }, () => new Uint16Array(N));

function blob(col: number, row: number, peak: number, sigma = 3): Uint16Array {
  const f = new Uint16Array(N);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) f[r * COLS + c] = Math.round(peak * Math.exp(-((c - col) ** 2 + (r - row) ** 2) / (2 * sigma * sigma)));
  }
  return f;
}
function cellWorld(col: number, row: number): { x: number; z: number } {
  const ll = radarToLonLat(RADAR_BOX.left + col, RADAR_BOX.top + row);
  return lonLatToWorld(ll.lonDeg, ll.latDeg);
}

/** A Bright Sky /weather answer: rows before `forecastFromMs` observed, the rest forecast. */
function weatherBody(rows: SkyRow[], forecastFromMs: number): unknown {
  return {
    weather: rows.map((r) => ({ ...r, source_id: Date.parse(r.timestamp) < forecastFromMs ? 1 : 2 })),
    sources: [{ id: 1, observation_type: 'historical' }, { id: 2, observation_type: 'forecast' }],
  };
}

interface WeatherFixture { recordedMs: number; observedUntilMs: number; valley: SkyRow[]; summit: SkyRow[] }
const WEATHER = JSON.parse(readFileSync(join(FIXTURES, 'weather-20261205T0140.json'), 'utf8')) as WeatherFixture;
const CLOUD_BASE = readFileSync(join(FIXTURES, 'cloudbase-20261205T0140.csv'), 'latin1');
const SAT_DAY = JSON.parse(readFileSync(join(FIXTURES, 'satellite-20261204T1100.json'), 'utf8')) as { timeMs: number; cols: number; rows: number; rgba: string };
const RADAR_REAL: unknown = JSON.parse(readFileSync(join(FIXTURES, 'radar-20261205T0120.json'), 'utf8'));
const NOW = WEATHER.recordedMs;

/** A quiet row with the given changes. */
function row(tMs: number, o: Partial<SkyRow> = {}): SkyRow {
  return {
    timestamp: iso(tMs), temperature: 0, dew_point: -10, relative_humidity: null, precipitation: 0, cloud_cover: 0,
    solar: null, sunshine: 0, wind_speed: 0, visibility: 50_000, wind_direction: 0, condition: 'dry', ...o,
  };
}

const LIFTS: GroupSpec[] = [
  {
    area: 'garmisch-classic', group: 'lifts', rows: [
      { name: 'Kreuzeckbahn', type: 'Kabinenbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
      { name: 'Hausbergbahn', type: 'Kabinenbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
      { name: 'Alpspitzbahn', type: 'Pendelbahn', state: 'closed' },
    ],
  },
  { area: 'garmisch-classic', group: 'slopes', rows: [{ name: 'Kandahar (1)', type: 'Piste', state: 'open', time: '08:30 – 16:00 Uhr' }, { name: 'Horn (2)', type: 'Piste', state: 'closed' }] },
  { area: 'zugspitze', group: 'lifts', rows: [{ name: 'Seilbahn Zugspitze', type: 'Pendelbahn', state: 'open', time: '08:30 – 16:45 Uhr' }] },
];
const NIGHT_LIFTS: GroupSpec[] = LIFTS.map((g) => ({ ...g, rows: g.rows.map((r) => ({ name: r.name, type: r.type, state: 'closed' })) }));
const PARKING: GroupSpec[] = [
  { area: 'garmisch-classic', group: 'parking', rows: [{ name: 'Parkplatz Kreuzeck', state: 'closed' }, { name: 'Parkplatz Hausberg', state: 'open' }] },
  { area: 'zugspitze', group: 'parking', rows: [{ name: 'Parkplatz Kreuzeck', state: 'closed' }, { name: 'Parkplatz Eibsee', state: 'open' }] },
];

/** An answer read and recorded at once, as a caller that handles one answer at a time does. */
async function accept(state: LiveState, id: SourceId, body: unknown, nowMs: number): Promise<LiveState> {
  return applyAnswer(state, await parseAnswer(id, body, nowMs), nowMs);
}

async function must(state: LiveState, id: SourceId, body: unknown, nowMs: number): Promise<LiveState> {
  const next = await accept(state, id, body, nowMs);
  expect(next.sources[id].lastError, `${id} refused`).toBe('');
  expect(next.sources[id].lastOkMs).toBe(nowMs);
  return next;
}

/** Both stations from the recorded fixture, accepted at its recording time. */
async function withWeather(state: LiveState, nowMs = NOW, w: WeatherFixture = WEATHER): Promise<LiveState> {
  let s = await must(state, 'weather-valley', weatherBody(w.valley, w.observedUntilMs), nowMs);
  s = await must(s, 'weather-summit', weatherBody(w.summit, w.observedUntilMs), nowMs);
  return s;
}

/** Both stations quiet, observed up to `t` and forecast after it, accepted at `t`. */
async function withFreshWeather(state: LiveState, t: number): Promise<LiveState> {
  const hours = Array.from({ length: 40 }, (_, i) => floorHour(t) + (i - 20) * HOUR);
  const rows = hours.map((h) => row(h, { cloud_cover: 50, wind_speed: 10, wind_direction: 240 }));
  let s = await must(state, 'weather-valley', weatherBody(rows, floorHour(t) + HOUR), t);
  s = await must(s, 'weather-summit', weatherBody(rows, floorHour(t) + HOUR), t);
  return s;
}
const floorHour = (t: number): number => Math.floor(t / HOUR) * HOUR;

/** Every number in a snapshot's ages and sky, for NaN checks. */
function numbersOf(s: LiveSnapshot): number[] {
  const out = [s.nowMs, s.radarWeight, ...Object.values(s.ages).map((a) => a.ageMs)];
  if (s.sky) out.push(s.sky.valleyCover, s.sky.summitCover, ...s.sky.layers.flatMap((l) => [l.baseM, l.topM, l.cover]));
  return out;
}

describe('live engine', () => {
  test('everything is due at first start, in a sensible order', () => {
    const first = due(emptyLive(), DAY, ALL);
    expect(first).toEqual(['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base', 'satellite']);
    expect(first).toEqual([...SOURCE_ORDER]);
    // at night the satellite (a daylight hint) is never due
    expect(due(emptyLive(), Date.UTC(2026, 11, 5, 23, 0), ALL)).toEqual(SOURCE_ORDER.filter((id) => id !== 'satellite'));
    // the plan's sources and hosts
    expect(sourceUrl(emptyLive(), 'radar', DAY)).toBe('https://api.brightsky.dev/radar?bbox=996,614,1035,647&format=compressed'
      + '&date=2026-12-05T08:00:00Z&last_date=2026-12-05T11:00:00Z');
    expect(sourceUrl(emptyLive(), 'weather-valley', DAY)).toBe(`https://api.brightsky.dev/weather?dwd_station_id=${VALLEY.dwd}`
      + '&date=2026-12-04T09:00:00Z&last_date=2026-12-12T09:00:00Z');
    expect(sourceUrl(emptyLive(), 'weather-summit', DAY)).toContain(`dwd_station_id=${SUMMIT.dwd}`);
    expect(sourceUrl(emptyLive(), 'cloud-base', DAY)).toMatch(/^https:\/\/opendata\.dwd\.de\//);
    expect(sourceUrl(emptyLive(), 'satellite', DAY)).toMatch(/^https:\/\/view\.eumetsat\.int\//);
    expect(sourceUrl(emptyLive(), 'facilities', DAY)).toMatch(/^https:\/\/zugspitze\.de\//);
    for (const id of SOURCE_ORDER) expect(new URL(sourceUrl(emptyLive(), id, DAY)).host, id).toBe(SOURCES[id].host);
    expect([...new Set(SOURCE_ORDER.map((id) => SOURCES[id].host))]).toEqual(['api.brightsky.dev', 'zugspitze.de', 'opendata.dwd.de', 'view.eumetsat.int']);
    const native = SOURCE_ORDER.filter((id) => SOURCES[id].needsNative);
    expect(native).toEqual(['facilities', 'parking', 'cloud-base']);
  });

  test('nothing is due in the background or when switched off', async () => {
    expect(due(emptyLive(), DAY, { ...ALL, foreground: false })).toEqual([]);
    const off = due(emptyLive(), DAY, { foreground: true, statusEnabled: false, satelliteEnabled: false });
    expect(off).toEqual(['radar', 'weather-valley', 'weather-summit', 'cloud-base']);
    // once everything has arrived, nothing is due until its interval has passed
    let s = await must(emptyLive(), 'radar', radarBody(dryFrames(), DAY), DAY);
    s = await withWeather(s, DAY);
    s = await must(s, 'cloud-base', CLOUD_BASE, DAY);
    s = await must(s, 'facilities', makeResortHtml(LIFTS), DAY);
    s = await must(s, 'parking', makeResortHtml(PARKING), DAY);
    s = await must(s, 'satellite', { ...SAT_DAY, timeMs: DAY - 10 * MIN }, DAY);
    expect(due(s, DAY + MIN, ALL)).toEqual([]);
    expect(due(s, DAY + 5 * MIN, ALL)).toEqual(['radar']);
    expect(due(s, DAY + 15 * MIN, ALL)).toEqual(['radar', 'facilities', 'parking', 'satellite']);
    expect(due(s, DAY + 20 * MIN, { ...ALL, statusEnabled: false })).toEqual(['radar', 'weather-valley', 'weather-summit', 'satellite']);
  });

  test('radar is aligned to the analysis time', async () => {
    const at = (h: number, m: number, sec = 0): number => Date.UTC(2026, 11, 5, h, m, sec);
    let s = await must(emptyLive(), 'radar', radarBody(dryFrames(), at(9, 0)), at(9, 1));
    expect(due(s, at(9, 3, 59), ALL)).not.toContain('radar');
    expect(due(s, at(9, 4), ALL)).toContain('radar');
    s = await must(s, 'radar', radarBody(dryFrames(), at(9, 0)), at(9, 4, 10));
    expect(due(s, at(9, 8, 59), ALL)).not.toContain('radar');
    expect(due(s, at(9, 9), ALL)).toContain('radar');
    // at night every third slot: success at 22:04 Berlin, next at 22:19
    s = await must(s, 'radar', radarBody(dryFrames(), at(21, 0)), at(21, 4, 20));
    expect(due(s, at(21, 18, 59), ALL)).not.toContain('radar');
    expect(due(s, at(21, 19), ALL)).toContain('radar');
  });

  test('back-off after failures, reset after success', async () => {
    const id: SourceId = 'weather-valley';
    const isDue = (s: LiveState, t: number): boolean => due(s, t, ALL).includes(id);
    let s = emptyLive();
    let t = DAY;
    for (const wait of [1, 2, 5, 15, 15]) {
      s = reject(s, id, 'HTTP 503', t);
      expect(isDue(s, t + wait * MIN - 1), `after ${s.sources[id].failures} failures`).toBe(false);
      expect(isDue(s, t + wait * MIN)).toBe(true);
      t += wait * MIN;
    }
    expect(s.sources[id].failures).toBe(5);
    expect(s.sources[id].lastError).toBe('HTTP 503');
    s = await must(s, id, weatherBody(WEATHER.valley, WEATHER.observedUntilMs), t);
    expect(s.sources[id].failures).toBe(0);
    expect(isDue(s, t + 20 * MIN - 1)).toBe(false);
    expect(isDue(s, t + 20 * MIN)).toBe(true);
    s = reject(s, id, 'timeout', t + 20 * MIN);
    expect(isDue(s, t + 21 * MIN - 1)).toBe(false);
    expect(isDue(s, t + 21 * MIN)).toBe(true);
  });

  test('a failing source ages out', async () => {
    const t = DAY;
    let base = await withFreshWeather(emptyLive(), t);
    base = await must(base, 'facilities', makeResortHtml(LIFTS), t);
    let s = await must(base, 'radar', radarBody(dryFrames(), t), t);
    const snaps: LiveSnapshot[] = [];
    for (let m = 1; m <= 50; m++) {
      if (due(s, t + m * MIN, { ...ALL, statusEnabled: false }).includes('radar')) s = reject(s, 'radar', 'HTTP 500', t + m * MIN);
      // the other parts are kept up to date
      if (m % 20 === 0) s = await withFreshWeather(s, t + m * MIN), base = await withFreshWeather(base, t + m * MIN);
      if (m % 5 === 0) {
        s = await must(s, 'facilities', makeResortHtml(LIFTS), t + m * MIN);
        base = await must(base, 'facilities', makeResortHtml(LIFTS), t + m * MIN);
      }
      const snap = snapshot(s, t + m * MIN, ALL);
      snaps.push(snap);
      const without = snapshot(base, t + m * MIN, ALL);
      expect(snap.sky).toEqual(without.sky);
      expect(snap.status).toEqual(without.status);
      for (const id of SOURCE_ORDER) if (id !== 'radar') expect(snap.ages[id]).toEqual(without.ages[id]);
    }
    const at = (m: number): LiveSnapshot => snaps[m - 1];
    expect(at(25).ages.radar.state).toBe('fresh');
    expect(at(25).radar).not.toBeNull();
    expect(at(25).notices).toEqual([]);
    expect(at(26).ages.radar.state).toBe('stale');
    expect(at(26).radar).not.toBeNull();
    expect(at(26).notices).toEqual(['Rain radar is 26 minutes old']);
    expect(at(45).radar).not.toBeNull();
    expect(at(46).ages.radar.state).toBe('gone');
    expect(at(46).radar).toBeNull();
    expect(at(46).notices).toEqual(['Rain radar unavailable']);
    expect(at(46).credits).toEqual([WEATHER_CREDIT, STATUS_CREDIT]);

    // rubbish of every kind, in 1000 seeded sequences: snapshot never throws and never gives NaN
    const html = makeResortHtml(LIFTS);
    const rubbish: unknown[] = [
      null, undefined, '', '{', 'Internal Server Error', '<html><body>Wartung</body></html>', 42, [], {}, { radar: [] },
      { radar: [{ timestamp: 'x' }] }, { weather: [{}] }, { weather: [{ timestamp: iso(t), temperature: 'warm' }] },
      { rgba: 'AAAA', cols: 18, rows: 14 }, { rgba: [1, 2, 3], cols: 1, rows: 1 }, html.slice(0, html.length / 2),
      html.replace('1 von 2', '2 von 2'), radarBody([new Uint16Array(N)], t), CLOUD_BASE.slice(0, 100),
      weatherBody([row(t)], t + HOUR), radarBody(dryFrames(3), t), CLOUD_BASE, html, makeResortHtml(PARKING),
      { ...SAT_DAY, timeMs: t },
    ];
    const rand = rng(99);
    for (let q = 0; q < 1000; q++) {
      let st = q % 2 ? emptyLive() : base;
      let now = t + Math.floor(rand() * 10 * HOUR);
      for (let k = 0; k < 6; k++) {
        const id = SOURCE_ORDER[Math.floor(rand() * SOURCE_ORDER.length)];
        st = rand() < 0.3 ? reject(st, id, 'HTTP 502', now) : await accept(st, id, rubbish[Math.floor(rand() * rubbish.length)], now);
        now += Math.floor(rand() * 3 * HOUR) - 30 * MIN;
        const snap = snapshot(st, now, { statusEnabled: rand() < 0.5, satelliteEnabled: rand() < 0.5 });
        expect(numbersOf(snap).some(Number.isNaN)).toBe(false);
        expect(snap.notices.length).toBeLessThanOrEqual(3);
        due(st, now, ALL);
      }
    }
  });

  test('a refused page makes its items unknown at once, until a page is accepted', async () => {
    const t = DAY;
    const gc = { area: 'garmisch-classic' as const, freshSnowCm: 0 };
    let s = await must(emptyLive(), 'facilities', makeResortHtml(LIFTS), t);
    s = await must(s, 'parking', makeResortHtml(PARKING), t);
    const good = snapshot(s, t, ALL);
    expect(good.status?.filter((it) => it.state === 'open').length).toBe(4);
    expect(busyInputs(good, gc).liftsTotal).toBe(3);
    // the layout changed: the counter disagrees with the rows. What the page says now is not known.
    const changed = makeResortHtml([{ ...LIFTS[0], counter: '3 von 3 geöffnet' }, LIFTS[1], LIFTS[2]]);
    s = await accept(s, 'facilities', changed, t + 5 * MIN);
    expect(s.sources.facilities.failures).toBe(1);
    expect(s.sources.facilities.lastError).toMatch(/counter/);
    const refused = snapshot(s, t + 5 * MIN, ALL);
    expect(refused.status?.map((it) => it.name)).toEqual(good.status?.map((it) => it.name));
    expect(refused.status?.every((it) => it.state === 'unknown')).toBe(true);
    expect(refused.notices).toEqual(['Lift status unavailable']);
    expect([good.ages.facilities.now, refused.ages.facilities.now, refused.ages.parking.now]).toEqual(['ok', 'refused', 'ok']);
    expect(refused.parking).toEqual(good.parking);                 // the other page is not touched
    // for the busyness, the counts of the page last accepted, said to be unavailable now
    expect(busyInputs(refused, gc)).toMatchObject({ liftsOpen: 2, liftsTotal: 3, liftSource: 'old', liftsUnavailable: true });
    // a network failure after the refusal changes nothing, and neither does a save and restore
    s = reject(s, 'facilities', 'HTTP 503', t + 10 * MIN);
    expect(snapshot(s, t + 10 * MIN, ALL).status?.every((it) => it.state === 'unknown')).toBe(true);
    expect(snapshot(restoreLive(saveLive(s)), t + 10 * MIN, ALL)).toEqual(snapshot(s, t + 10 * MIN, ALL));
    // a page accepted again is shown at once
    s = await must(s, 'facilities', makeResortHtml(LIFTS), t + 15 * MIN);
    expect(snapshot(s, t + 15 * MIN, ALL).status).toEqual(good.status);
    expect(snapshot(s, t + 15 * MIN, ALL).notices).toEqual([]);
    // the parking page alike
    const p = await accept(s, 'parking', makeResortHtml([{ ...PARKING[0], counter: '5 von 2 frei' }, PARKING[1]]), t + 20 * MIN);
    expect(p.sources.parking.failures).toBe(1);
    expect(snapshot(p, t + 20 * MIN, ALL).parking?.every((it) => it.state === 'unknown')).toBe(true);
    expect(snapshot(p, t + 20 * MIN, ALL).notices).toEqual(['Parking status unavailable']);
    // older than its gone limit: nothing; a page that was never understood shows nothing
    expect(snapshot(p, t + 20 * MIN + 6 * HOUR + 1, ALL).parking).toBeNull();
    const never = await accept(emptyLive(), 'facilities', changed, t);
    expect(snapshot(never, t, ALL).status).toBeNull();
    expect(snapshot(never, t, ALL).notices).toEqual(['Lift status unavailable']);
  });

  test('a network failure keeps the last accepted status until it is stale', async () => {
    const t = DAY;
    let s = await must(emptyLive(), 'facilities', makeResortHtml(LIFTS), t);
    const good = snapshot(s, t, ALL).status;
    for (let m = 5; m <= 45; m += 5) {
      s = reject(s, 'facilities', m % 10 ? 'timeout' : 'HTTP 502', t + m * MIN);
      expect(snapshot(s, t + m * MIN, ALL).status, `minute ${m}`).toEqual(good);
      expect(snapshot(s, t + m * MIN, ALL).notices).toEqual([]);
    }
    expect(s.sources.facilities.failures).toBe(9);
    // older than its stale limit: every state unknown, never the last known "open"
    const old = snapshot(s, t + 46 * MIN, ALL);
    expect(old.status?.map((it) => it.name)).toEqual(good?.map((it) => it.name));
    expect(old.status?.every((it) => it.state === 'unknown')).toBe(true);
    expect(old.notices).toEqual(['Lift status as of 10:01']);
    expect([old.ages.facilities.now, snapshot(s, t + 6 * HOUR + 1, ALL).ages.facilities.now, old.ages.radar.now]).toEqual(['old', 'unavailable', 'waiting']);
    expect(snapshot(s, t + 6 * HOUR + 1, ALL).status).toBeNull();
    expect(snapshot(s, t + 6 * HOUR + 1, ALL).notices).toEqual(['Lift status unavailable']);
  });

  test('a clock set back: everything due at once, the data held counts as stale', async () => {
    const t = DAY;
    const some = { foreground: true, statusEnabled: true, satelliteEnabled: false };
    let s = await must(emptyLive(), 'radar', radarBody(dryFrames(), t), t);
    s = await withFreshWeather(s, t);
    s = await must(s, 'cloud-base', CLOUD_BASE, t);
    s = await must(s, 'facilities', makeResortHtml(LIFTS), t);
    s = await must(s, 'parking', makeResortHtml(PARKING), t);
    expect(due(s, t + MIN, some)).toEqual([]);
    const back = t - 2 * HOUR;
    expect(due(s, back, some)).toEqual(['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base']);
    const snap = snapshot(s, back, ALL);
    for (const id of ['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base'] as const) {
      expect(snap.ages[id].state, id).toBe('stale');
    }
    expect(snap.status?.every((it) => it.state === 'unknown')).toBe(true);
    expect(snap.parking?.every((it) => it.state === 'unknown')).toBe(true);
    expect(snap.notices).toEqual([NOTICES.clockDiffers]);          // one notice, not "Rain radar is 120 minutes old"
    expect(numbersOf(snap).some(Number.isNaN)).toBe(false);
    // a cross-fade begun after the clock's time is not waited for: the newest data is drawn alone
    const r2 = await must(s, 'radar', radarBody(dryFrames(), t + 5 * MIN), t + 5 * MIN);
    const w2 = await withFreshWeather(r2, t + 5 * MIN);
    expect(snapshot(w2, t + 5 * MIN, ALL).radarWeight).toBe(0);
    expect(snapshot(w2, t + 5 * MIN, ALL).skyWeight).toBe(0);
    expect(snapshot(w2, back, ALL).radarPrevious).toBeNull();
    expect(snapshot(w2, back, ALL).radarWeight).toBe(1);
    expect(snapshot(w2, back, ALL).skyFading).toEqual([]);
    // fetched again at the new time: fresh and on its normal schedule from there
    const f = await must(s, 'facilities', makeResortHtml(LIFTS), back);
    expect(snapshot(f, back, ALL).ages.facilities.state).toBe('fresh');
    expect(snapshot(f, back, ALL).status?.filter((it) => it.state === 'open').length).toBe(4);
    expect(due(f, back + MIN, some)).not.toContain('facilities');
    expect(due(f, back + 15 * MIN - 1, some)).not.toContain('facilities');
    expect(due(f, back + 15 * MIN, some)).toContain('facilities');
  });

  /** Every source accepted at `t` (the satellite too). */
  async function everything(t: number): Promise<LiveState> {
    let s = await must(emptyLive(), 'radar', radarBody(dryFrames(), t), t);
    s = await withFreshWeather(s, t);
    s = await must(s, 'cloud-base', CLOUD_BASE, t);
    s = await must(s, 'facilities', makeResortHtml(LIFTS), t);
    s = await must(s, 'parking', makeResortHtml(PARKING), t);
    return must(s, 'satellite', { ...SAT_DAY, timeMs: t - 10 * MIN }, t);
  }

  /**
   * Requests per source over `seconds` from `from`, every request failing 2 s after it was sent. `early`: the failure
   * is recorded at once, stamped 2 s ahead (a caller's clocks out of step by seconds).
   */
  function failingRequests(start: LiveState, from: number, seconds: number, mark: boolean, early = false): Record<string, number> {
    let st = start;
    const n: Record<string, number> = {};
    const answers: [number, SourceId][] = [];
    for (let sec = 0; sec < seconds; sec++) {
      const now = from + sec * 1000;
      for (const [at, id] of answers.filter(([at]) => at <= now)) st = reject(st, id, 'HTTP 503', at);
      answers.splice(0, answers.length, ...answers.filter(([at]) => at > now));
      for (const id of due(st, now, ALL)) {
        if (answers.some(([, q]) => q === id)) continue;        // the caller keeps one request per source
        n[id] = (n[id] ?? 0) + 1;
        if (mark) st = started(st, id, now);
        if (early) st = reject(st, id, 'HTTP 503', now + 2000);
        else answers.push([now + 2000, id]);
      }
    }
    return n;
  }

  test('a clock set back with every request failing: no more requests than the back-off allows', async () => {
    const t = DAY + 2 * HOUR;
    const s = await everything(t);
    // the normal back-off: tries at 0, 1, 3 and 8 minutes, so at most 4 in 10 minutes
    for (const [mark, early] of [[true, false], [false, false], [true, true]]) {
      const how = `started ${mark}, early ${early}`;
      const back = failingRequests(s, t - 2 * HOUR, 600, mark, early);
      expect(Object.keys(back).sort(), how).toEqual([...SOURCE_ORDER].sort());
      for (const id of SOURCE_ORDER) expect(back[id], `${id}, ${how}`).toBeLessThanOrEqual(4);
      const normal = failingRequests(s, t + 20 * MIN, 600, mark, early);
      for (const id of Object.keys(normal)) expect(normal[id], `${id}, ${how}`).toBeLessThanOrEqual(4);
      // set back by less than LIVE.clockAheadMs, just after every source succeeded: the success "ahead" makes each
      // due once, then the back-off holds
      const small = failingRequests(s, t - 3 * MIN, 600, mark, early);
      expect(Object.keys(small).sort(), how).toEqual([...SOURCE_ORDER].sort());
      for (const id of SOURCE_ORDER) expect(small[id], `${id}, 3 minutes back, ${how}`).toBeLessThanOrEqual(4);
    }
  });

  test('after a clock set back the data held stays stale until a fetch succeeds', async () => {
    const t = DAY + 2 * HOUR;
    let s = await everything(t);
    const back = t - 2 * HOUR;
    // the sites fail for three hours of the new clock; at no minute is the old status shown as known; with and
    // without `started` (which is optional), so `reject` alone must take the set-back into the state
    const before = s;
    for (const mark of [true, false]) {
      s = before;
      for (let m = 0; m <= 180; m++) {
        const now = back + m * MIN;
        for (const id of due(s, now, ALL)) s = reject(mark ? started(s, id, now) : s, id, 'HTTP 503', now);
        if (m === 60) s = restoreLive(saveLive(s));
        const snap = snapshot(s, now, ALL);
        expect(snap.ages.facilities.state, `minute ${m}`).not.toBe('fresh');
        expect(snap.status === null || snap.status.every((it) => it.state === 'unknown'), `minute ${m}`).toBe(true);
        expect(snap.parking === null || snap.parking.every((it) => it.state === 'unknown'), `minute ${m}`).toBe(true);
        expect(snap.satellite, `minute ${m}`).toBeNull();
        if (snap.status) expect(snap.notices, `minute ${m}`).toContain(NOTICES.clockDiffers);
        expect(snap.notices.some((n) => /minutes old|hours old|as of/.test(n)), `minute ${m}: ${snap.notices}`).toBe(false);
      }
    }
    // a fetch that succeeds brings the page back, and once everything has, the clock notice goes
    const now = back + 181 * MIN;
    s = await must(s, 'facilities', makeResortHtml(LIFTS), now);
    expect(snapshot(s, now, ALL).status?.filter((it) => it.state === 'open').length).toBe(4);
    s = await must(s, 'radar', radarBody(dryFrames(), now), now);
    s = await withFreshWeather(s, now);
    s = await must(s, 'cloud-base', CLOUD_BASE, now);
    s = await must(s, 'parking', makeResortHtml(PARKING), now);
    s = await must(s, 'satellite', { ...SAT_DAY, timeMs: now - 10 * MIN }, now);
    expect(snapshot(s, now, ALL).notices).toEqual([]);
    // a device clock behind the servers' time: new data from the future is stale, with the same one notice
    const ahead = await must(s, 'radar', radarBody(dryFrames(), now + HOUR), now + MIN);
    expect(snapshot(ahead, now + MIN, ALL).ages.radar.state).toBe('stale');
    expect(snapshot(ahead, now + MIN, ALL).notices).toEqual([NOTICES.clockDiffers]);
  });

  test('a request in flight is not issued again until it settles or times out', async () => {
    const t = DAY;
    let s = started(emptyLive(), 'radar', t);
    expect(due(s, t, ALL)).not.toContain('radar');
    expect(due(s, t + LIVE.requestTimeoutMs - 1, ALL)).not.toContain('radar');
    expect(due(s, t + LIVE.requestTimeoutMs, ALL)).toContain('radar');
    expect(due(s, t - HOUR, ALL)).toContain('radar');                 // the clock went back: not in flight any more
    s = reject(started(s, 'facilities', t), 'facilities', 'timeout', t + 30_000);
    expect(s.sources.facilities.inFlightSinceMs).toBeNull();
    s = await must(s, 'radar', radarBody(dryFrames(), t), t + 20_000);
    expect(s.sources.radar.inFlightSinceMs).toBeNull();
    expect(restoreLive(saveLive(started(s, 'parking', t))).sources.parking.inFlightSinceMs).toBeNull();
  });

  /** A state as text for comparing, the large arrays by length, ends and sum. */
  const fingerprint = (s: LiveState): string => JSON.stringify(s, (_k, v: unknown) => {
    if (ArrayBuffer.isView(v)) {
      const a = v as unknown as ArrayLike<number>;
      let sum = 0;
      for (let i = 0; i < a.length; i++) sum += a[i];
      return `${v.constructor.name}:${a.length}:${sum}`;
    }
    if (Array.isArray(v) && v.length > 8 && typeof v[0] === 'object' && v[0] !== null && 'timestamp' in v[0]) {
      return `rows:${v.length}:${(v[0] as SkyRow).timestamp}:${(v[v.length - 1] as SkyRow).timestamp}`;
    }
    return v;
  });

  test('answers read together and recorded in any arrival order: nothing is lost', async () => {
    const t = DAY;
    const hours = Array.from({ length: 40 }, (_, i) => floorHour(t) + (i - 20) * HOUR);
    const rows = hours.map((h) => row(h, { cloud_cover: 50, wind_speed: 10, wind_direction: 240 }));
    const bodies: Record<SourceId, unknown> = {
      radar: radarBody(dryFrames(3), t, 1), 'weather-valley': weatherBody(rows, floorHour(t) + HOUR),
      'weather-summit': weatherBody(rows.map((r) => ({ ...r, temperature: -8 })), floorHour(t) + HOUR), 'cloud-base': CLOUD_BASE,
      satellite: { ...SAT_DAY, timeMs: t - 10 * MIN }, facilities: makeResortHtml(LIFTS), parking: makeResortHtml(PARKING),
    };
    // first start: all seven requests go out at once, and each answer is recorded as soon as it has been read
    let first = emptyLive();
    for (const id of due(first, t, ALL)) first = started(first, id, t);
    let live = first;
    await Promise.all(SOURCE_ORDER.map(async (id) => {
      const p = await parseAnswer(id, bodies[id], t + 1000);
      live = applyAnswer(live, p, t + 1000);
    }));
    const complete = (s: LiveState, how: string): void => {
      for (const id of SOURCE_ORDER) {
        expect(s.sources[id].lastOkMs, `${id}, ${how}`).not.toBeNull();
        expect([s.sources[id].failures, s.sources[id].inFlightSinceMs], `${id}, ${how}`).toEqual([0, null]);
      }
      for (const part of [s.radar, s.valley, s.summit, s.cloudBase, s.satellite, s.facilities, s.parking]) expect(part, how).not.toBeNull();
      expect(s.revision, how).toBe(first.revision + 7);
    };
    complete(live, 'as read');
    expect(due(live, t + 2000, ALL)).toEqual([]);
    // in every one of the 5040 arrival orders: read together, recorded in that order, the same state as one by one
    const together = await Promise.all(SOURCE_ORDER.map((id) => parseAnswer(id, bodies[id], t + 1000)));
    const oneByOne: ParsedAnswer[] = [];
    for (const id of SOURCE_ORDER) oneByOne.push(await parseAnswer(id, bodies[id], t + 1000));
    let orders = 0;
    const walk = (a: LiveState, b: LiveState, left: number[], order: string): void => {
      if (left.length === 0) {
        orders++;
        complete(a, order);
        expect(fingerprint(a), order).toBe(fingerprint(b));
        return;
      }
      const at = t + (8 - left.length) * 1000;
      for (const k of left) {
        walk(applyAnswer(a, together[k], at), applyAnswer(b, oneByOne[k], at), left.filter((q) => q !== k), `${order} ${SOURCE_ORDER[k]}`);
      }
    };
    walk(first, first, SOURCE_ORDER.map((_, k) => k), '');
    expect(orders).toBe(5040);
  }, 30_000);

  test('a request started or failed while an answer is read is kept when the answer is recorded', async () => {
    const t = DAY;
    let s = await withFreshWeather(emptyLive(), t - 30 * MIN);
    s = started(s, 'radar', t);
    const reading = parseAnswer('radar', radarBody(dryFrames(), t), t + 1000);    // the radar's frames are inflated
    s = started(s, 'weather-valley', t + 1200);
    s = reject(s, 'facilities', 'HTTP 503', t + 1300);
    const sky = s.skyInputs;
    s = applyAnswer(s, await reading, t + 1500);
    expect(s.sources.radar).toMatchObject({ lastOkMs: t + 1500, failures: 0, inFlightSinceMs: null });
    expect(s.sources['weather-valley'].inFlightSinceMs).toBe(t + 1200);
    expect(s.sources.facilities).toMatchObject({ failures: 1, lastError: 'HTTP 503', lastTryMs: t + 1300 });
    expect(s.skyInputs).toBe(sky);
    expect(due(s, t + 2000, ALL)).toEqual(['weather-summit', 'parking', 'cloud-base', 'satellite']);
  });

  test('an answer with older data than the state holds does not replace it, and counts as a success', async () => {
    const t = DAY;
    let s = await must(emptyLive(), 'radar', radarBody(dryFrames(), t), t);
    s = await withFreshWeather(s, t);
    const radar = s.radar, valley = s.valley, sky = s.skyInputs;
    // a cached radar answer, ten minutes older, arriving late
    let late = await accept(s, 'radar', radarBody(Array.from({ length: 25 }, () => blob(17, 20, 400)), t - 10 * MIN), t + 5 * MIN);
    expect(late.radar).toBe(radar);
    expect(late.radarPrevious).toBeNull();
    expect(late.sources.radar).toMatchObject({ lastOkMs: t + 5 * MIN, failures: 0, lastError: '', dataMs: t });
    expect(snapshot(late, t + 5 * MIN, ALL).ages.radar.ageMs).toBe(5 * MIN);
    expect(due(late, t + 6 * MIN, ALL)).not.toContain('radar');
    // a weather answer observed two hours less far
    const oldRows = Array.from({ length: 40 }, (_, i) => row(floorHour(t) + (i - 22) * HOUR, { cloud_cover: 100 }));
    late = await accept(late, 'weather-valley', weatherBody(oldRows, floorHour(t) - HOUR), t + 6 * MIN);
    expect(late.valley).toBe(valley);
    expect(late.skyInputs).toBe(sky);
    expect(late.sources['weather-valley']).toMatchObject({ lastOkMs: t + 6 * MIN, failures: 0, dataMs: valley?.lastObservedMs });
    // the same time or newer replaces it
    const same = await accept(late, 'radar', radarBody(dryFrames(), t), t + 7 * MIN);
    expect(same.radar).not.toBe(radar);
    const newer = await accept(late, 'radar', radarBody(dryFrames(), t + 5 * MIN), t + 7 * MIN);
    expect(newer.sources.radar.dataMs).toBe(t + 5 * MIN);
  });

  test('absurd times: nothing throws, nothing is due, inputs unknown', async () => {
    let s = await withFreshWeather(emptyLive(), DAY);
    s = await must(s, 'facilities', makeResortHtml(LIFTS), DAY);
    s = await must(s, 'parking', makeResortHtml(PARKING), DAY);
    for (const bad of [NaN, Infinity, -Infinity, 1e300, -1e300, 8.64e15 + 1]) {
      expect(due(s, bad, ALL), String(bad)).toEqual([]);
      expect(isNight(bad)).toBe(false);
      for (const id of SOURCE_ORDER) expect(sourceUrl(s, id, bad), `${id} ${bad}`).toMatch(/^https:\/\//);
      const snap = snapshot(s, bad, ALL);
      expect(snap.status).toBeNull();
      const inputs = busyInputs(snap, { area: 'garmisch-classic', freshSnowCm: 0 });
      expect(inputs.liftsTotal).toBe(0);
      expect(inputs.cloud).toBeNaN();
      expect(inputs.sunnyHoursAhead).toBeNaN();
      expect(busyness(snap, { area: 'garmisch-classic', freshSnowCm: 0 }).level).toBe(0);
      expect(await accept(s, 'facilities', makeResortHtml(LIFTS), bad)).toBe(s);
      expect(reject(s, 'facilities', 'HTTP 500', bad)).toBe(s);
    }
  });

  test('a satellite picture without a time counts as stale, not fresh', async () => {
    const t = SAT_DAY.timeMs + 5 * MIN;
    const { timeMs: _drop, ...untimed } = SAT_DAY;
    const s = await accept(emptyLive(), 'satellite', untimed, t);
    expect(s.sources.satellite.failures).toBe(0);
    expect(snapshot(s, t, ALL).ages.satellite.state).toBe('stale');
    expect(snapshot(s, t, ALL).satellite).toBeNull();
  });

  test('night schedule uses Berlin time', async () => {
    // winter (UTC+1): 19:30 UTC is 20:30 in Germany; summer (UTC+2): 18:30 UTC is 20:30
    expect(isNight(Date.UTC(2026, 11, 5, 18, 59))).toBe(false);
    expect(isNight(Date.UTC(2026, 11, 5, 19, 0))).toBe(true);
    expect(isNight(Date.UTC(2026, 11, 6, 4, 59))).toBe(true);
    expect(isNight(Date.UTC(2026, 11, 6, 5, 0))).toBe(false);
    expect(isNight(Date.UTC(2026, 6, 1, 17, 59))).toBe(false);
    expect(isNight(Date.UTC(2026, 6, 1, 18, 0))).toBe(true);
    expect(isNight(Date.UTC(2026, 6, 2, 3, 59))).toBe(true);
    expect(isNight(Date.UTC(2026, 6, 2, 4, 0))).toBe(false);
    for (const [okAt, label] of [[Date.UTC(2026, 11, 5, 19, 10), 'winter'], [Date.UTC(2026, 6, 1, 18, 10), 'summer']] as const) {
      const s = await must(emptyLive(), 'facilities', makeResortHtml(LIFTS), okAt);
      expect(due(s, okAt + 30 * MIN - 1, ALL), label).not.toContain('facilities');
      expect(due(s, okAt + 30 * MIN, ALL), label).toContain('facilities');
      expect(due(s, okAt, ALL), label).not.toContain('satellite');
    }
    // by day every 15 minutes
    const s = await must(emptyLive(), 'facilities', makeResortHtml(LIFTS), Date.UTC(2026, 11, 5, 17, 0));
    expect(due(s, Date.UTC(2026, 11, 5, 17, 14, 59), ALL)).not.toContain('facilities');
    expect(due(s, Date.UTC(2026, 11, 5, 17, 15), ALL)).toContain('facilities');
  });

  test('the schedule: with every fetch succeeding, nothing is ever stale, by day or by night; requests per host', async () => {
    const start = Date.UTC(2026, 11, 4, 23, 0);                   // Saturday 5 December, 00:00 in Germany
    const hours = (t: number): number[] => Array.from({ length: 40 }, (_, i) => floorHour(t) + (i - 20) * HOUR);
    const body = (id: SourceId, t: number): unknown => {
      switch (id) {
        case 'radar': return radarBody(dryFrames(3), Math.floor((t - 4 * MIN) / STEP) * STEP);
        case 'weather-valley': case 'weather-summit': return weatherBody(hours(t).map((h) => row(h, { cloud_cover: 50 })), floorHour(t) + HOUR);
        case 'cloud-base': return CLOUD_BASE;
        case 'satellite': return { ...SAT_DAY, timeMs: t - 10 * MIN };
        case 'facilities': return makeResortHtml(LIFTS);
        case 'parking': return makeResortHtml(PARKING);
      }
    };
    const perHour = new Map<string, Record<string, number>>();
    let s = emptyLive();
    for (let t = start; t < start + 24 * HOUR; t += 10_000) {
      if (t % MIN === 0 && t >= start + 5 * MIN) {
        const snap = snapshot(s, t, ALL);
        const at = new Date(t + HOUR).toISOString().slice(11, 16);
        for (const id of ['radar', 'weather-valley', 'weather-summit', 'cloud-base', 'facilities', 'parking'] as const) {
          expect(snap.ages[id].state, `${id} at ${at}`).toBe('fresh');
        }
        expect([...snap.status ?? [], ...snap.parking ?? []].filter((it) => it.state === 'unknown'), at).toEqual([]);
        expect(snap.notices, at).toEqual([]);
      }
      for (const id of due(s, t, ALL)) {
        const host = new URL(sourceUrl(s, id, t)).host;
        const hour = `${new Date(t + HOUR).getUTCHours()}`;
        const n = perHour.get(hour) ?? {};
        n[host] = (n[host] ?? 0) + 1;
        perHour.set(hour, n);
        s = started(s, id, t);
        s = applyAnswer(s, await parseAnswer(id, body(id, t + 2000), t + 2000), t + 2000);
      }
    }
    // requests an hour to each host, in the hour from 11:00 and from 02:00 Germany time (the satellite only by day)
    expect(perHour.get('11')).toEqual({ 'api.brightsky.dev': 12 + 2 * 3, 'zugspitze.de': 2 * 4, 'opendata.dwd.de': 2, 'view.eumetsat.int': 4 });
    expect(perHour.get('2')).toEqual({ 'api.brightsky.dev': 4 + 2, 'zugspitze.de': 2 * 2, 'opendata.dwd.de': 1 });
  }, 60_000);

  test('notices: one station old, the other not there yet: the old one\'s age, and no part alone ever has an endless one', async () => {
    const t = DAY;
    for (const id of ['weather-valley', 'weather-summit'] as const) {
      const both = await withWeather(emptyLive(), t, { ...WEATHER, valley: WEATHER.valley, summit: WEATHER.summit });
      const one = { ...both, [id === 'weather-valley' ? 'valley' : 'summit']: null };
      expect(snapshot(one, t, ALL).ages[id].now).toBe('waiting');
      expect(snapshot(one, t, ALL).notices).toEqual(['Weather report is 8 hours old']);
    }
    // each other part alone, through every age it can have
    const bodies = { radar: radarBody(dryFrames(), t), facilities: makeResortHtml(LIFTS), parking: makeResortHtml(PARKING) } as const;
    for (const id of ['radar', 'facilities', 'parking'] as const) {
      const s = await must(emptyLive(), id, bodies[id], t);
      for (let m = 0; m <= 7 * 60; m += 5) expect(snapshot(s, t + m * MIN, ALL).notices.join(), `${id} at ${m} min`).not.toMatch(/Infinity|NaN/);
    }
  });

  test('notices: at most three, most important first, none for switched-off parts', async () => {
    const t = DAY;
    let s = await must(emptyLive(), 'radar', radarBody(dryFrames(), t), t);
    s = await withWeather(s, t, { ...WEATHER, valley: WEATHER.valley, summit: WEATHER.summit });
    s = await must(s, 'facilities', makeResortHtml(LIFTS), t);
    s = await must(s, 'parking', makeResortHtml(PARKING), t);
    // 40 minutes later: the radar stale; the weather's observations (to 01:00 UTC) 8 hours old; lifts and parking fresh
    const later = snapshot(s, t + 40 * MIN, ALL);
    expect(later.notices).toEqual(['Rain radar is 40 minutes old', 'Weather report is 8 hours old']);
    expect(snapshot(s, t + 44 * MIN, { statusEnabled: false, satelliteEnabled: true }).notices)
      .toEqual(['Rain radar is 44 minutes old', 'Weather report is 8 hours old']);
    // a part that is unavailable comes before old ones
    const gone = snapshot(s, t + 50 * MIN, ALL);
    expect(gone.notices).toEqual(['Rain radar unavailable', 'Weather report is 8 hours old', 'Lift status as of 10:01']);
    expect(snapshot(s, t + 50 * MIN, { statusEnabled: false, satelliteEnabled: false }).notices)
      .toEqual(['Rain radar unavailable', 'Weather report is 8 hours old']);
    // fresh: nothing to say; never tried: nothing either
    expect(snapshot(s, t, ALL).notices).toEqual(['Weather report is 8 hours old']);
    expect(snapshot(emptyLive(), t, ALL).notices).toEqual([]);
    // `show` must be given; a caller that forgets it anyway is shown nothing that can be switched off
    // @ts-expect-error a call without `show` does not compile
    const bare = snapshot(s, t);
    expect([bare.status, bare.parking, bare.satellite, bare.lastStatus, bare.statusEnabled]).toEqual([null, null, null, null, false]);
    expect(bare.notices).toEqual(['Weather report is 8 hours old']);
    // @ts-expect-error neither does shownBusyness without it
    expect(shownBusyness(null, s, t, { area: 'zugspitze', freshSnowCm: 0 }).estimate.liftSource).toBe('off');
  });

  test('credits list exactly the shown parts', async () => {
    const t = DAY;
    expect(snapshot(emptyLive(), t, ALL).credits).toEqual([]);
    let s = await must(emptyLive(), 'radar', radarBody(dryFrames(), t), t);
    expect(snapshot(s, t, ALL).credits).toEqual([WEATHER_CREDIT]);
    s = await must(s, 'cloud-base', CLOUD_BASE, t);
    expect(snapshot(s, t, ALL).credits).toEqual([WEATHER_CREDIT]);           // no sky without the stations
    s = await withWeather(s, t);
    expect(snapshot(s, t, ALL).credits).toEqual([WEATHER_CREDIT, CLOUD_BASE_CREDIT]);
    s = await must(s, 'satellite', { ...SAT_DAY, timeMs: t - 10 * MIN }, t);
    expect(snapshot(s, t, ALL).satellite).not.toBeNull();
    expect(snapshot(s, t, ALL).credits).toEqual([WEATHER_CREDIT, CLOUD_BASE_CREDIT, SATELLITE_CREDIT]);
    expect(snapshot(s, t, { statusEnabled: true, satelliteEnabled: false }).credits).toEqual([WEATHER_CREDIT, CLOUD_BASE_CREDIT]);
    s = await must(s, 'parking', makeResortHtml(PARKING), t);
    expect(snapshot(s, t, ALL).credits).toEqual([WEATHER_CREDIT, CLOUD_BASE_CREDIT, SATELLITE_CREDIT, STATUS_CREDIT]);
    expect(snapshot(s, t, { statusEnabled: false, satelliteEnabled: true }).credits).not.toContain(STATUS_CREDIT);
    // 46 minutes on: the radar and the picture are gone, the cloud base still shown with the sky
    const later = snapshot(s, t + 46 * MIN, ALL);
    expect(later.radar).toBeNull();
    expect(later.satellite).toBeNull();
    expect(later.credits).toEqual([WEATHER_CREDIT, CLOUD_BASE_CREDIT, STATUS_CREDIT]);
  });

  test('satellite: only a recent picture, only by day', async () => {
    let s = await must(emptyLive(), 'satellite', { ...SAT_DAY }, SAT_DAY.timeMs + 5 * MIN);
    expect(snapshot(s, SAT_DAY.timeMs + 44 * MIN, ALL).satellite).not.toBeNull();
    expect(snapshot(s, SAT_DAY.timeMs + 46 * MIN, ALL).satellite).toBeNull();
    // a day picture that is still recent after dark is not used
    s = await must(emptyLive(), 'satellite', { ...SAT_DAY, timeMs: Date.UTC(2026, 11, 4, 13, 30) }, Date.UTC(2026, 11, 4, 13, 35));
    expect(snapshot(s, Date.UTC(2026, 11, 4, 14, 0), ALL).satellite).not.toBeNull();
    expect(snapshot(s, Date.UTC(2026, 11, 4, 14, 15), ALL).satellite).toBeNull();     // 45 min old, but the sun is under 10°
    // a night picture is refused
    const night = JSON.parse(readFileSync(join(FIXTURES, 'satellite-20261205T0115.json'), 'utf8')) as typeof SAT_DAY;
    const n = await accept(emptyLive(), 'satellite', night, night.timeMs + MIN);
    expect(n.sources.satellite.failures).toBe(1);
  });

  test('no satellite request while the sun is low', async () => {
    const local = (h: number, m = 0): number => Date.UTC(2026, 11, 5, h - 1, m);       // 5 December, Germany (UTC+1)
    for (const t of [local(6, 30), local(15, 30)]) expect(due(emptyLive(), t, ALL), new Date(t).toISOString()).not.toContain('satellite');
    expect(due(emptyLive(), local(12), ALL)).toContain('satellite');
    expect(due(emptyLive(), local(12), { ...ALL, satelliteEnabled: false })).not.toContain('satellite');
    // a whole day, every picture answered 2 s later with one 10 minutes old: a request only while the sun is at least
    // SKY.satMinSunRad high now and was so LIVE.satelliteMaxAgeMs ago (any picture still usable was taken in that
    // time), so none is refused for a low sun and none is retried
    let s = emptyLive();
    const asked: number[] = [];
    for (let t = local(0); t < local(24); t += 30_000) {
      if (!due(s, t, ALL).includes('satellite')) continue;
      asked.push(t);
      for (const at of [t, t - LIVE.satelliteMaxAgeMs]) expect(sunAt(at - HOUR / 2).elevation, new Date(t).toISOString()).toBeGreaterThanOrEqual(SKY.satMinSunRad);
      s = applyAnswer(started(s, 'satellite', t), await parseAnswer('satellite', { ...SAT_DAY, timeMs: t - 10 * MIN }, t + 2000), t + 2000);
      expect(s.sources.satellite.failures, new Date(t).toISOString()).toBe(0);
    }
    expect(asked.length).toBeGreaterThan(10);
    expect(asked.every((t, i) => i === 0 || t - asked[i - 1] >= SOURCES.satellite.everyMs)).toBe(true);
  });

  test('a forecast-only answer is accepted into an empty state and replaced by observations', async () => {
    const t = DAY;
    // forecast rows from the next hour on, none observed (as when a station has stopped reporting)
    const hours = Array.from({ length: 48 }, (_, i) => floorHour(t) + (i + 1) * HOUR);
    const forecast = (cover: number): unknown => weatherBody(hours.map((h) => row(h, { cloud_cover: cover })), -Infinity);
    let s = emptyLive();
    for (const id of ['weather-valley', 'weather-summit'] as const) s = await accept(s, id, forecast(100), t);
    for (const id of ['weather-valley', 'weather-summit'] as const) {
      expect(s.sources[id], id).toMatchObject({ failures: 0, lastError: '', lastOkMs: t, dataMs: t });
      expect(s.sources[id].summary).toMatch(/forecast only/);
    }
    // its sky reads as forecast, even before the first forecast row's time; its age is the answer's
    const snap = snapshot(s, t + 10 * MIN, ALL);
    expect(snap.sky).not.toBeNull();
    expect(snap.sky?.amountSource).toBe('forecast');
    expect(snap.sky?.valleyCover).toBe(1);
    expect(createSampler().cloudsAt(snap, t + 10 * MIN).amountSource).toBe('forecast');
    expect(snap.ages['weather-valley']).toMatchObject({ state: 'fresh', ageMs: 10 * MIN });
    expect(snap.notices).toEqual([]);
    expect(snap.credits).toEqual([WEATHER_CREDIT]);
    expect(snap.diagnostics.radarStationMismatch).toBeNull();
    expect(snapshot(s, t + 3 * HOUR + MIN, ALL).notices).toEqual(['Weather report is 3 hours old']);
    expect(snapshot(s, t + 12 * HOUR + 1, ALL).sky).toBeNull();
    // saved and restored as it is (the saved format holds "no observation")
    const back = restoreLive(saveLive(s));
    expect(back.valley).toEqual(s.valley);
    expect(snapshot(back, t + 20 * MIN, ALL)).toEqual(snapshot(s, t + 20 * MIN, ALL));
    // a newer forecast-only answer replaces an older one; an older one (a late answer) does not
    const newer = await accept(s, 'weather-valley', forecast(0), t + 20 * MIN);
    expect(newer.sources['weather-valley'].dataMs).toBe(t + 20 * MIN);
    expect(snapshot(newer, t + 20 * MIN + LIVE.fadeMs, ALL).sky?.valleyCover).toBe(0);
    const late = applyAnswer(newer, await parseAnswer('weather-valley', forecast(50), t + 15 * MIN), t + 21 * MIN);
    expect(late.valley).toBe(newer.valley);
    expect(late.sources['weather-valley']).toMatchObject({ lastOkMs: t + 21 * MIN, failures: 0, dataMs: t + 20 * MIN });
    // observations replace it, and then a forecast-only answer does not replace them (it counts as a success)
    const observed = await withFreshWeather(newer, t + 30 * MIN);
    expect(observed.valley?.lastObservedMs).toBe(floorHour(t) + HOUR - HOUR);
    expect(snapshot(observed, t + 30 * MIN, ALL).sky?.amountSource).toBe('observed');
    const kept = await accept(observed, 'weather-valley', forecast(100), t + 40 * MIN);
    expect(kept.valley).toBe(observed.valley);
    expect(kept.skyInputs).toBe(observed.skyInputs);
    expect(kept.sources['weather-valley']).toMatchObject({ lastOkMs: t + 40 * MIN, failures: 0, dataMs: observed.valley?.lastObservedMs });
    // ...while the observations held are not gone; once they are (the station stopped reporting more than
    // SOURCES[id].goneMs ago), the forecast is taken, and the weather reads as forecast rather than unavailable
    const goneAt = (observed.valley?.lastObservedMs as number) + SOURCES['weather-valley'].goneMs;
    const notYet = await accept(observed, 'weather-valley', forecast(100), goneAt);
    expect(notYet.valley).toBe(observed.valley);
    let past = observed;
    for (const id of ['weather-valley', 'weather-summit'] as const) past = await accept(past, id, forecast(100), goneAt + MIN);
    expect([past.valley?.lastObservedMs, past.summit?.lastObservedMs]).toEqual([-Infinity, -Infinity]);
    expect(past.sources['weather-valley']).toMatchObject({ dataMs: goneAt + MIN, stamped: true, failures: 0 });
    const pastSnap = snapshot(past, goneAt + 2 * MIN, ALL);
    expect([pastSnap.sky?.amountSource, pastSnap.ages['weather-valley'].state, pastSnap.notices]).toEqual(['forecast', 'fresh', []]);
    expect(snapshot(observed, goneAt + 2 * MIN, ALL).notices).toEqual([NOTICES.weatherUnavailable]);
    // an answer without any row is still refused
    const none = await accept(emptyLive(), 'weather-valley', weatherBody([], -Infinity), t);
    expect(none.sources['weather-valley'].failures).toBe(1);
  });

  test('server time a day off the clock: two answers set the offset, the clock put right clears it', async () => {
    const t = DAY;                                                       // the servers' time: 10:01 in Germany
    const open = (s: LiveSnapshot): number => (s.status ?? []).filter((it) => it.state === 'open').length;
    for (const off of [-24 * HOUR, 24 * HOUR]) {                         // the device clock a day behind, a day ahead
      const dev = t + off;
      const how = `device ${off > 0 ? 'ahead' : 'behind'}`;
      const answers = async (serverMs?: number): Promise<LiveState> => {
        let s = started(emptyLive(), 'radar', dev);
        s = applyAnswer(s, await parseAnswer('radar', radarBody(dryFrames(), t - 4 * MIN), dev), dev, serverMs);
        return applyAnswer(s, await parseAnswer('facilities', makeResortHtml(LIFTS), dev), dev, serverMs);
      };
      // without a server time the radar's analysis reads a day old (gone) or a day ahead (stale): wrong either way
      const blind = snapshot(await answers(), dev + MIN, ALL);
      expect(blind.ages.radar.state, how).not.toBe('fresh');
      // one answer's time alone changes nothing: it waits for a second
      const one = applyAnswer(emptyLive(), await parseAnswer('radar', radarBody(dryFrames(), t - 4 * MIN), dev), dev, t);
      expect([one.serverOffsetMs, one.serverCandidateMs], how).toEqual([null, -off]);
      expect(snapshot(one, dev + MIN, ALL).ages.radar.state, how).not.toBe('fresh');
      // two in a row that agree: the notice, and every age as the servers count it, whatever clock the data's time came
      // from (the first answer's stamps move with the offset)
      const s = await answers(t);
      expect([s.serverOffsetMs, s.serverCandidateMs], how).toEqual([-off, null]);
      const snap = snapshot(s, dev + MIN, ALL);
      expect(snap.nowMs, how).toBe(t + MIN);
      expect(snap.ages.radar, how).toMatchObject({ state: 'fresh', ageMs: 5 * MIN });
      expect(snap.ages.facilities, how).toMatchObject({ state: 'fresh', ageMs: MIN });
      expect(snap.radar, how).not.toBeNull();
      expect(open(snap), how).toBe(4);
      expect(snap.notices, how).toEqual([NOTICES.clockDiffers]);
      expect(snap.lastStatus?.ageMs, how).toBe(MIN);
      expect(s.sources.radar, how).toMatchObject({ lastOkMs: t, lastTryMs: t, clockMoved: false });
      expect(due(s, dev + MIN, ALL), how).not.toContain('radar');
      // ages go on from there; a part's time is given in the servers' time
      const later = snapshot(s, dev + 46 * MIN, ALL);
      expect([later.ages.radar.state, later.ages.facilities.state], how).toEqual(['gone', 'stale']);
      expect(later.notices, how).toEqual([NOTICES.radarUnavailable, NOTICES.clockDiffers, 'Lift status as of 10:01']);
      // kept through a save, and through an answer or a failure that brings no server time
      expect(snapshot(restoreLive(saveLive(s)), dev + MIN, ALL), how).toEqual(snap);
      const failed = reject(s, 'parking', 'timeout', dev + 2 * MIN);
      expect(failed.serverOffsetMs, how).toBe(-off);
      // a failure's server time (an HTTP error answer has a date) never sets it alone, even twice; it counts as the
      // second of two after an accepted answer's
      const r1 = reject(emptyLive(), 'parking', 'HTTP 503', dev, t);
      expect([r1.serverOffsetMs, r1.serverCandidateMs], how).toEqual([null, null]);
      expect(reject(r1, 'parking', 'HTTP 503', dev + MIN, t + MIN).serverOffsetMs, how).toBeNull();
      expect(reject(one, 'parking', 'HTTP 503', dev + MIN, t + MIN).serverOffsetMs, how).toBe(-off);
      // the clock put right at t + 5 minutes
      const fixedAt = t + 5 * MIN;
      if (off > 0) {
        // it ran ahead: at once, before any answer, the stamps are read in the device clock again (no set-back), and
        // the next server time agrees
        const at = snapshot(s, fixedAt + MIN, ALL);
        expect([at.nowMs, at.ages.radar.ageMs, at.ages.facilities.ageMs, at.notices], how).toEqual([fixedAt + MIN, 10 * MIN, 6 * MIN, []]);
        expect(due(s, fixedAt + MIN, ALL), how).not.toContain('facilities');
        const fixed = applyAnswer(started(s, 'parking', fixedAt), await parseAnswer('parking', makeResortHtml(PARKING), fixedAt), fixedAt, fixedAt);
        expect(fixed.serverOffsetMs, how).toBeNull();
        expect(SOURCE_ORDER.map((id) => fixed.sources[id].clockMoved), how).not.toContain(true);
        const right = snapshot(fixed, fixedAt + MIN, ALL);
        expect([right.ages.radar.ageMs, right.ages.facilities.ageMs, right.ages.parking.ageMs], how).toEqual([10 * MIN, 6 * MIN, MIN]);
        expect([open(right), right.notices], how).toEqual([4, []]);
      } else {
        // it ran behind: that cannot be told from time passed until a server time agrees with the device. The
        // offset then ends; what was received while the clock was off reads as old as the offset (a day: gone), never
        // younger, and is due again at once; the data's own times (the radar's analysis) stay right
        const fixed = applyAnswer(s, await parseAnswer('parking', makeResortHtml(PARKING), fixedAt), fixedAt, fixedAt);
        expect(fixed.serverOffsetMs, how).toBeNull();
        const right = snapshot(fixed, fixedAt + MIN, ALL);
        expect([right.ages.radar.ageMs, right.ages.facilities.state, right.ages.parking.ageMs], how).toEqual([10 * MIN, 'gone', MIN]);
        expect(right.notices, how).toEqual([NOTICES.liftsUnavailable]);
        expect(due(fixed, fixedAt + MIN, ALL), how).toContain('facilities');
      }
    }
    // within LIVE.clockAheadMs the device clock is trusted: nothing recorded, no notice
    const near = applyAnswer(emptyLive(), await parseAnswer('facilities', makeResortHtml(LIFTS), t), t, t + LIVE.clockAheadMs);
    expect([near.serverOffsetMs, near.serverCandidateMs]).toEqual([null, null]);
    expect(snapshot(near, t, ALL).notices).toEqual([]);
    // a server time that is not valid is ignored
    expect(applyAnswer(emptyLive(), await parseAnswer('facilities', makeResortHtml(LIFTS), t), t, NaN).serverCandidateMs).toBeNull();
    expect([emptyLive().serverOffsetMs, emptyLive().serverCandidateMs]).toEqual([null, null]);
  });

  test('while the servers\' offset is in force every reading of the time uses it', async () => {
    // the servers say 11:30 in Germany; the device clock runs 12 hours ahead (23:30, night)
    const T = Date.UTC(2026, 11, 5, 10, 30);
    const dev = T + 12 * HOUR;
    const ctx = { area: 'garmisch-classic' as const, freshSnowCm: 0 };
    const hours = Array.from({ length: 60 }, (_, i) => floorHour(T) + (i - 24) * HOUR);
    const rows = hours.map((h, i) => row(h, { cloud_cover: (i * 37) % 100, wind_speed: 10, wind_direction: 240 }));
    const build = async (serverMs?: number): Promise<LiveState> => {
      let s = applyAnswer(emptyLive(), await parseAnswer('weather-valley', weatherBody(rows, floorHour(T) + HOUR), dev), dev, serverMs);
      s = applyAnswer(s, await parseAnswer('weather-summit', weatherBody(rows, floorHour(T) + HOUR), dev), dev, serverMs);
      return applyAnswer(s, await parseAnswer('facilities', makeResortHtml(LIFTS), dev), dev, serverMs);
    };
    const s = await build(T);
    expect(s.serverOffsetMs).toBe(-12 * HOUR);
    const snap = snapshot(s, dev, ALL);
    expect([snap.nowMs, isNight(snap.nowMs), isNight(dev)]).toEqual([T, false, true]);
    // the sky is the sky at the servers' time
    expect(snap.sky).toEqual(skyAt(snap.skyInputs as NonNullable<typeof snap.skyInputs>, T));
    expect(snap.sky).not.toEqual(skyAt(snap.skyInputs as NonNullable<typeof snap.skyInputs>, dev));
    // the schedule: daytime intervals, and the satellite (the sun is up at 11:30)
    expect(due(s, dev, ALL)).toContain('satellite');
    expect(due(s, dev + 16 * MIN, ALL)).toContain('facilities');
    // the addresses ask for the servers' day and hours: radar frames from an hour before 11:30 (10:30 UTC) to two after
    expect(sourceUrl(s, 'radar', dev)).toContain('&date=2026-12-05T09:30:00Z&last_date=2026-12-05T12:30:00Z');
    expect(sourceUrl(s, 'weather-valley', dev)).toContain('&date=2026-12-04T10:00:00Z&last_date=2026-12-12T10:00:00Z');
    expect(sourceUrl(emptyLive(), 'radar', dev)).toContain('&date=2026-12-05T21:30:00Z');
    // a picture of unknown time is checked for the sun at its arrival in the servers' time (11:30): taken; the device's
    // 23:30 would refuse it
    const untimed = { rgba: SAT_DAY.rgba, cols: SAT_DAY.cols, rows: SAT_DAY.rows };
    const sat = applyAnswer(s, await parseAnswer('satellite', untimed, dev), dev);
    expect([sat.sources.satellite.lastError, sat.sources.satellite.summary, sat.satellite?.timeMs]).toEqual(['', 'cloud mask of unknown time', T]);
    const satBlind = await accept(emptyLive(), 'satellite', untimed, dev);
    expect([satBlind.sources.satellite.failures, satBlind.sources.satellite.lastError]).toEqual([1, expect.stringMatching(/night/)]);
    // the sampler at "now" (the snapshot's time, sampleTime): the radar's frames and the sky of 11:30; the device's
    // time would fall outside the frames
    const at = cellWorld(20, 15);
    const rain = Array.from({ length: 25 }, () => blob(20, 15, 2000));
    const wet = applyAnswer(s, await parseAnswer('radar', radarBody(rain, T - 5 * MIN), dev), dev);
    const ws = snapshot(wet, dev, ALL);
    const sampler = createSampler();
    expect(sampleTime(ws)).toBe(T);
    expect(sampleTime(ws, 30_000)).toBe(T + 30_000);
    const p = sampler.precipAt(ws, at.x, at.z, sampleTime(ws));
    expect([p.available, p.rateMmH > 0]).toEqual([true, true]);
    expect(sampler.precipAt(ws, at.x, at.z, dev).available).toBe(false);
    const c = sampler.cloudsAt(ws, sampleTime(ws));
    expect([c.available, c.timeMs, c.valleyCover]).toEqual([true, T, ws.sky?.valleyCover]);
    // busyness: daytime, from the page; the minutes held are the servers'
    expect(busyness(snap, ctx).liftSource).toBe('page');
    expect(shownBusyness(null, s, dev + 20_000, ctx, ALL).minute).toBe(Math.floor(T / MIN));
    // the same answers without server times: the device's night
    const blind = await build();
    const b = snapshot(blind, dev, ALL);
    expect([b.nowMs, busyness(b, ctx).liftSource]).toEqual([dev, 'clock']);
    expect(due(blind, dev, ALL)).not.toContain('satellite');
    expect(due(blind, dev + 16 * MIN, ALL)).not.toContain('facilities');
  });

  test('one odd server time changes nothing shown', async () => {
    // the device clock is right. The lift page was fetched at 10:00; at 10:52 a parking answer comes with a `Date` 8
    // minutes old (a cached answer): the lift page stays stale and its lifts unknown, with no clock notice
    const t0 = DAY - MIN;
    const page = await accept(emptyLive(), 'facilities', makeResortHtml(LIFTS), t0);
    const now = t0 + 52 * MIN;
    const look = (s: LiveState): unknown => {
      const snap = snapshot(s, now, ALL);
      return [snap.nowMs, snap.ages.facilities.state, snap.ages.facilities.ageMs, [...new Set((snap.status ?? []).map((it) => it.state))], snap.notices];
    };
    const before = look(page);
    expect(before).toEqual([now, 'stale', 52 * MIN, ['unknown'], ['Lift status as of 10:00']]);
    const parking = await parseAnswer('parking', makeResortHtml(PARKING), now);
    const odd = applyAnswer(page, parking, now, now - 8 * MIN);
    expect([odd.serverOffsetMs, odd.serverCandidateMs]).toEqual([null, -8 * MIN]);
    expect(look(odd)).toEqual(before);
    // the next answer with a right `Date` ends the candidate; nothing has changed
    const next = applyAnswer(odd, parking, now, now + 1000);
    expect([next.serverOffsetMs, next.serverCandidateMs]).toEqual([null, null]);
    expect(look(next)).toEqual(before);
    // an error page with an odd date (a proxy, a captive portal) never starts a pair, nor keeps one going
    const portal = reject(page, 'parking', 'HTTP 511', now, now - 3 * HOUR);
    expect([portal.serverOffsetMs, portal.serverCandidateMs]).toEqual([null, null]);
    expect(reject(odd, 'parking', 'HTTP 511', now, now - 3 * HOUR).serverCandidateMs).toBeNull();
    // two odd answers that do not agree with each other (8 minutes and 3 hours old) set nothing either
    const two = applyAnswer(odd, parking, now, now - 3 * HOUR);
    expect([two.serverOffsetMs, two.serverCandidateMs]).toEqual([null, -3 * HOUR]);
    expect(look(two)).toEqual(before);
  });

  test('two server times from one host never set the offset; one each from two hosts do', async () => {
    // the resort's two pages answer back to back from one host; if it drops `Age` or runs a wrong clock, both are off
    const t = DAY;
    const off = -8 * MIN;
    const facilities = await parseAnswer('facilities', makeResortHtml(LIFTS), t);
    const parking = await parseAnswer('parking', makeResortHtml(PARKING), t);
    expect(SOURCES.facilities.host).toBe(SOURCES.parking.host);
    let s = applyAnswer(emptyLive(), facilities, t, t + off);
    expect([s.serverCandidateMs, s.serverCandidateHost]).toEqual([off, SOURCES.facilities.host]);
    s = applyAnswer(s, parking, t + 1000, t + 1000 + off);
    expect([s.serverOffsetMs, s.serverCandidateMs]).toEqual([null, off]);
    // ...nor a failure from that host after them
    expect(reject(s, 'facilities', 'HTTP 500', t + 2000, t + 2000 + off).serverOffsetMs).toBeNull();
    expect(snapshot(s, t + 2000, ALL).notices).toEqual([]);
    // a page every 15 minutes, both off: never set
    for (let k = 1; k <= 4; k++) {
      s = applyAnswer(s, facilities, t + k * 15 * MIN, t + k * 15 * MIN + off);
      s = applyAnswer(s, parking, t + k * 15 * MIN + 1000, t + k * 15 * MIN + 1000 + off);
      expect(s.serverOffsetMs, `cycle ${k}`).toBeNull();
    }
    // one from another host that agrees sets it (an answer or, as the second, a failure's)
    const radar = await parseAnswer('radar', radarBody(dryFrames(), t - 4 * MIN), t);
    expect(applyAnswer(s, radar, t + 61 * MIN, t + 61 * MIN + off).serverOffsetMs).toBe(off);
    expect(reject(s, 'radar', 'HTTP 503', t + 61 * MIN, t + 61 * MIN + off).serverOffsetMs).toBe(off);
    // the candidate's host is saved with it
    expect(restoreLive(saveLive(s)).serverCandidateHost).toBe(SOURCES.parking.host);
  });

  test('a device clock near the limit does not make the notice flap', async () => {
    // the device clock about 5 minutes behind the servers: each answer's time a little more or less than the limit
    const t = DAY;
    // answers from two hosts in turn (a pair must come from two hosts)
    const answers = [await parseAnswer('parking', makeResortHtml(PARKING), t), await parseAnswer('radar', radarBody(dryFrames(), t - 4 * MIN), t)];
    const notice = (s: LiveState, now: number): boolean => snapshot(s, now, ALL).notices.includes(NOTICES.clockDiffers);
    const run = (offsMin: number[]): boolean[] => {
      let s = emptyLive();
      return offsMin.map((d, i) => {
        const now = t + i * 15 * MIN;
        s = applyAnswer(s, answers[i % 2], now, now + d * MIN);
        return notice(s, now);
      });
    };
    const changes = (xs: boolean[]): number => xs.slice(1).filter((x, i) => x !== xs[i]).length;
    // alternating either side of the limit: never two disagreeing times in a row, so it never shows
    expect(run([5.5, 4.5, 5.5, 4.5, 5.5, 4.5, 5.5, 4.5])).toEqual(Array(8).fill(false));
    // once two in a row agree it shows, and stays while the times stay near the offset (above half the limit)
    const near = run([5.5, 5.8, 4.2, 3.0, 5.9, 4.0, 6.5, 2.6]);
    expect(near).toEqual([false, true, true, true, true, true, true, true]);
    expect(changes(near)).toBe(1);
    // it ends only on a time within half the limit
    expect(run([5.5, 5.8, 2.4])).toEqual([false, true, false]);
  });

  test('save and restore', async () => {
    const t = DAY;
    const rand = rng(5);
    // full data: the most frames the radar request gives (an hour before the analysis and the 2-hour nowcast: 37) of
    // wet noise, both stations with every field filled for all the hours asked for, cloud base, picture, both pages
    const frames = LIVE.radarBeforeMs / STEP + 1 + LIVE.radarAfterMs / STEP;
    expect(frames).toBe(37);
    const wet = Array.from({ length: frames }, () => Uint16Array.from({ length: N }, () => 1 + Math.floor(rand() * 4000)));
    let s = await must(emptyLive(), 'radar', radarBody(wet, t, 12), t);
    expect(s.radar?.frames.length).toBe(37);
    // (each number as long as Bright Sky writes it)
    const tenths = (v: number): number => Math.round(v * 10) / 10 || 0;
    const hours = LIVE.weatherBeforeH + LIVE.weatherAfterH + 1;
    expect(hours).toBe(193);
    const filled = (warmer: number): SkyRow[] => Array.from({ length: hours }, (_, i) => ({
      timestamp: iso(floorHour(t) + (i - LIVE.weatherBeforeH) * HOUR), temperature: tenths(-12.3 + warmer + i / 7),
      dew_point: tenths(-15.7 + warmer + i / 9), relative_humidity: 87, precipitation: 0.4, cloud_cover: 63,
      solar: 0.123, sunshine: 17, wind_speed: 23.4, visibility: 12_345, wind_direction: 247, condition: 'thunderstorm',
    }));
    s = await withWeather(s, t, { ...WEATHER, observedUntilMs: floorHour(t) + HOUR, valley: filled(0), summit: filled(-9) });
    s = await must(s, 'cloud-base', CLOUD_BASE, t);
    s = await must(s, 'satellite', { ...SAT_DAY, timeMs: t - 5 * MIN }, t);
    const many: GroupSpec[] = ['zugspitze', 'garmisch-classic', 'wank'].flatMap((area) => (['lifts', 'slopes', 'infrastructure'] as const).map((group) => ({
      area, group, rows: Array.from({ length: 12 }, (_, i) => ({ name: `${area} ${group} Nummer ${i}`, type: 'Sesselbahn', state: i % 3 ? 'open' : 'closed', time: '08:30 – 16:30 Uhr' })),
    })));
    s = await must(s, 'facilities', makeResortHtml(many), t);
    s = await must(s, 'parking', makeResortHtml(PARKING), t);
    s = reject(s, 'radar', 'HTTP 500', t + 6 * MIN);
    const text = saveLive(s);
    expect(new TextEncoder().encode(text).length).toBeLessThan(200_000);
    expect(text).not.toMatch(/<html|status-list/);
    const back = restoreLive(text);
    // a restored state starts with its cross-fades complete; once they are over the snapshots are the same
    expect(snapshot(s, t, ALL).skyFading.length).toBeGreaterThan(0);
    expect(snapshot(back, t, ALL).skyFading).toEqual([]);
    for (const at of [t + LIVE.fadeMs, t + 7 * MIN, t + 25 * MIN, t + 4 * HOUR]) expect(snapshot(back, at, ALL)).toEqual(snapshot(s, at, ALL));
    expect(due(back, t + 7 * MIN, ALL)).toEqual(due(s, t + 7 * MIN, ALL));
    expect(saveLive(back)).toBe(text);
    // the drift offset survives
    const sampler = createSampler();
    const d1 = { ...sampler.cloudsAt(snapshot(s, t, ALL), t).driftValley };
    const d2 = sampler.cloudsAt(snapshot(back, t, ALL), t).driftValley;
    expect(d2.x).toBeCloseTo(d1.x, 6);
    expect(d2.z).toBeCloseTo(d1.z, 6);

    const empty = saveLive(emptyLive());
    expect(restoreLive(empty)).toEqual(emptyLive());
    expect([LIVE_VERSION, empty.includes('"version":4')]).toEqual([4, true]);
    for (const bad of ['', 'null', '{', '[]', '{"version":1}', empty.replace('"version":4', '"version":3'),
      empty.replace('"version":4', '"version":5'), empty.replace(',"serverOffsetMs":null', ''), text.replace(/"rows":\[\["2026/, '"rows":[["x'),
      text.replace(/"rows":\[\[("[^"]*",)/, '"rows":[[$1"cold",'), text.replace(/"rows":\[\[/, '"rows":[[1,'), text.replace(/"refused":false/g, '"refused":"no"'),
      text.replace('"failures":0', '"failures":"none"'), text.replace(/"frames":\["[A-Za-z0-9+/]{8}/, '"frames":["!!!!!!!!'),
      text.slice(0, text.length / 2)]) {
      expect(restoreLive(bad), bad.slice(0, 40)).toEqual(emptyLive());
    }
  });

  test('forecast fills in for old observations', async () => {
    const t0 = Date.UTC(2026, 11, 5, 6, 0);
    // observed to 06:00 clear; the forecast from 07:00 says overcast
    const hours = Array.from({ length: 30 }, (_, i) => t0 + (i - 20) * HOUR);
    const rows = hours.map((t) => row(t, { cloud_cover: t <= t0 ? 0 : 100 }));
    let s = await must(emptyLive(), 'weather-valley', weatherBody(rows, t0 + HOUR), t0 + 20 * MIN);
    s = await must(s, 'weather-summit', weatherBody(rows, t0 + HOUR), t0 + 20 * MIN);
    const fresh = snapshot(s, t0 + 30 * MIN, ALL);
    expect(fresh.sky?.amountSource).toBe('observed');
    const later = snapshot(s, t0 + 4 * HOUR, ALL);
    expect(later.sky).not.toBeNull();
    expect(later.sky?.amountSource).toBe('forecast');
    expect(later.sky?.valleyCover).toBe(1);
    expect(later.notices).toEqual(['Weather report is 4 hours old']);
    expect(createSampler().cloudsAt(later, t0 + 4 * HOUR).amountSource).toBe('forecast');
    expect(snapshot(s, t0 + 12 * HOUR + 1, ALL).sky).toBeNull();
    // one station gone or missing: no sky at all, rather than one built on a station's fallbacks
    const one = await must(emptyLive(), 'weather-valley', weatherBody(rows, t0 + HOUR), t0);
    expect(snapshot(one, t0, ALL).sky).toBeNull();
    // a response without a single observation is taken as a forecast (see the forecast-only test), never as observed
    const none = await accept(emptyLive(), 'weather-valley', weatherBody(rows, -Infinity), t0);
    expect(none.sources['weather-valley'].summary).toMatch(/forecast only/);
  });

  test('precipitation: moved and cross-faded between frames, not available past the frames', async () => {
    const t = DAY;
    const frames = Array.from({ length: 25 }, (_, k) => blob(5 + k, 20, 300));
    const s = await must(emptyLive(), 'radar', radarBody(frames, t), t);
    const snap = snapshot(s, t, ALL);
    const radar = snap.radar as RadarSeries;
    const last = radar.timesMs[radar.timesMs.length - 1];
    const sampler = createSampler();
    const p = cellWorld(17, 20);
    const at = sampler.precipAt(snap, p.x, p.z, t);
    expect(at.available).toBe(true);
    expect(at.rateMmH).toBeGreaterThan(30);
    expect(at.forecast).toBe(false);
    expect(sampler.precipAt(snap, p.x, p.z, t + MIN).forecast).toBe(true);
    const end = cellWorld(29, 20);
    expect(sampler.precipAt(snap, end.x, end.z, last).available).toBe(true);
    const past = sampler.precipAt(snap, end.x, end.z, last + 1);
    expect(past.available).toBe(false);
    expect(past.rateMmH).toBe(0);
    expect(sampler.precipAt(snap, end.x, end.z, radar.timesMs[0] - 1).available).toBe(false);
    const far = cellWorld(-5, 20);
    expect(sampler.precipAt(snap, far.x, far.z, t).available).toBe(false);
    const out = new Float32Array(N).fill(7);
    expect(sampler.precipFrame(snap, last + 1, out)).toBe(false);
    expect(out.every((v) => v === 0)).toBe(true);
    expect(sampler.precipFrame(snap, t + 150_000, out)).toBe(true);
    // no step on a 5-minute beat: the rate is continuous across frame times
    for (let k = 1; k < 24; k++) {
      const ft = radar.timesMs[k];
      const a = sampler.precipAt(snap, p.x, p.z, ft - 1).rateMmH, b = sampler.precipAt(snap, p.x, p.z, ft + 1).rateMmH;
      expect(Math.abs(a - b)).toBeLessThan(1e-3);
    }
    // never NaN, never negative
    const rand = rng(4);
    for (let q = 0; q < 2000; q++) {
      const w = cellWorld(-3 + rand() * (COLS + 6), -3 + rand() * (ROWS + 6));
      const r = sampler.precipAt(snap, w.x, w.z, radar.timesMs[0] - HOUR + rand() * 4 * HOUR);
      expect(Number.isFinite(r.rateMmH) && r.rateMmH >= 0).toBe(true);
    }
  });

  test('a new radar series is cross-faded in, not switched', async () => {
    const t = DAY;
    // the first series has a shower where the second, five minutes later, has none
    const first = Array.from({ length: 25 }, () => blob(17, 20, 400));
    const second = dryFrames();
    let s = await must(emptyLive(), 'radar', radarBody(first, t), t);
    const sampler = createSampler();
    const p = cellWorld(17, 20);
    const before = sampler.precipAt(snapshot(s, t + 5 * MIN - 1, ALL), p.x, p.z, t + 5 * MIN - 1).rateMmH;
    s = await must(s, 'radar', radarBody(second, t + 5 * MIN), t + 5 * MIN);
    let prev = before;
    let maxStep = 0;
    for (let sec = 0; sec <= 120; sec++) {
      const now = t + 5 * MIN + sec * 1000;
      const r = sampler.precipAt(snapshot(s, now, ALL), p.x, p.z, now).rateMmH;
      maxStep = Math.max(maxStep, Math.abs(r - prev));
      prev = r;
    }
    expect(before).toBeGreaterThan(40);
    expect(maxStep).toBeLessThan(before / 60);          // over 90 s, about 1/90 of the rate a second
    expect(prev).toBe(0);
    expect(snapshot(s, t + 5 * MIN + LIVE.fadeMs, ALL).radarPrevious).toBeNull();
    const out = new Float32Array(N), mid = new Float32Array(N);
    sampler.precipFrame(snapshot(s, t + 5 * MIN + LIVE.fadeMs / 2, ALL), t + 5 * MIN + LIVE.fadeMs / 2, mid);
    sampler.precipFrame(snapshot(s, t + 5 * MIN, ALL), t + 5 * MIN, out);
    expect(mid[20 * COLS + 17]).toBeCloseTo(out[20 * COLS + 17] / 2, 3);
  });

  test('clouds per frame: as skyAt, kinds blended, drift continuous across refetches', async () => {
    let s = await withWeather(emptyLive());
    s = await must(s, 'cloud-base', CLOUD_BASE, NOW);
    const sampler = createSampler();
    const snap = snapshot(s, NOW + LIVE.fadeMs, ALL);          // the cloud base's cross-fade over
    expect(snap.skyFading).toEqual([]);
    const inp = snap.skyInputs!;
    const first = Date.parse(WEATHER.valley[0].timestamp), last = Date.parse(WEATHER.valley[WEATHER.valley.length - 1].timestamp);
    for (let t = first - 2 * HOUR; t <= last + 2 * HOUR; t += 7 * MIN) {
      const c = sampler.cloudsAt(snap, t);
      const want = skyAt(inp, t);
      expect(c.count, new Date(t).toISOString()).toBe(want.layers.length);
      for (let k = 0; k < c.count; k++) {
        const l = c.layers[k], w = want.layers[k];
        expect(l.baseM).toBeCloseTo(w.baseM, 6);
        expect(l.topM).toBeCloseTo(w.topM, 6);
        expect(l.cover).toBeCloseTo(w.cover, 9);
        expect(l.fog + l.low + l.mid + l.high).toBeCloseTo(1, 12);
        expect(l[w.kind]).toBeGreaterThanOrEqual(0.5);
      }
      expect(c.valleyCover).toBeCloseTo(want.valleyCover, 12);
      expect(c.windSummit.x).toBeCloseTo(want.windSummit.x, 12);
      const dv = driftAt(inp, VALLEY.elev, t), ds = driftAt(inp, SUMMIT.elev, t);
      expect(c.driftValley.x).toBeCloseTo(dv.x + snap.driftOffset.valley.x, 3);
      expect(c.driftSummit.z).toBeCloseTo(ds.z + snap.driftOffset.summit.z, 3);
      const mid = driftAtHeight(c, 1800, { x: 0, z: 0 });
      expect(mid.x).toBeCloseTo(driftAt(inp, 1800, t).x + snap.driftOffset.valley.x
        + (snap.driftOffset.summit.x - snap.driftOffset.valley.x) * ((1800 - VALLEY.elev) / (SUMMIT.elev - VALLEY.elev)), 3);
    }
    // a fog deck lifting into stratus: the kind changes by weight, not at the half hour
    const t0 = Date.UTC(2026, 11, 5, 6, 0);
    const fogRows = Array.from({ length: 20 }, (_, i) => {
      const t = t0 + (i - 14) * HOUR;
      return row(t, t <= t0 ? { cloud_cover: 100, visibility: 300, dew_point: -0.5 } : { cloud_cover: 100, visibility: 5000, dew_point: -0.5 });
    });
    const summitRows = fogRows.map((r) => ({ ...r, cloud_cover: 0, visibility: 50_000, dew_point: -20, sunshine: 60 }));
    let f = await must(emptyLive(), 'weather-valley', weatherBody(fogRows, t0 + 6 * HOUR), t0);
    f = await must(f, 'weather-summit', weatherBody(summitRows, t0 + 6 * HOUR), t0);
    const fs = snapshot(f, t0, ALL);
    const fogAt = (t: number): number => sampler.cloudsAt(fs, t).layers[0].fog;
    expect(skyAt(fs.skyInputs!, t0).layers[0].kind).toBe('fog');
    expect(skyAt(fs.skyInputs!, t0 + HOUR).layers[0].kind).toBe('low');
    expect(fogAt(t0)).toBe(1);
    expect(fogAt(t0 + HOUR / 4)).toBeCloseTo(0.75, 9);
    expect(Math.abs(fogAt(t0 + HOUR / 2 - 1) - fogAt(t0 + HOUR / 2 + 1))).toBeLessThan(1e-6);
    expect(fogAt(t0 + HOUR)).toBe(0);

    // new rows arrive (from a later fetch, with other wind): the drift does not jump at that moment
    const later: WeatherFixture = {
      ...WEATHER,
      valley: WEATHER.valley.slice(6).map((r) => ({ ...r, wind_speed: (r.wind_speed ?? 0) + 7, wind_direction: 270 })),
      summit: WEATHER.summit.slice(6).map((r) => ({ ...r, wind_speed: (r.wind_speed ?? 0) + 20 })),
    };
    const at = NOW + 25 * MIN;
    const before = { ...sampler.cloudsAt(snapshot(s, at, ALL), at).driftSummit };
    const beforeV = { ...sampler.cloudsAt(snapshot(s, at, ALL), at).driftValley };
    const s2 = await withWeather(s, at, later);
    const after = sampler.cloudsAt(snapshot(s2, at, ALL), at);
    expect(after.driftSummit.x).toBeCloseTo(before.x, 6);
    expect(after.driftSummit.z).toBeCloseTo(before.z, 6);
    expect(after.driftValley.x).toBeCloseTo(beforeV.x, 6);
    expect(driftAt(snapshot(s2, at, ALL).skyInputs!, SUMMIT.elev, at)).not.toEqual(driftAt(inp, SUMMIT.elev, at));
    // without a sky the sampler says so
    expect(sampler.cloudsAt(snapshot(emptyLive(), at, ALL), at).available).toBe(false);
    expect(sampler.cloudsAt(snapshot(emptyLive(), at, ALL), at).count).toBe(0);
  });

  test('a weather refetch is cross-faded in: no cloud value steps, drift continuous through the fade', async () => {
    const t0 = DAY, t1 = DAY + 20 * MIN;
    const rows = (o: Partial<SkyRow>): SkyRow[] => Array.from({ length: 40 }, (_, i) => row(floorHour(t0) + (i - 20) * HOUR, o));
    const clear = rows({ cloud_cover: 0, wind_speed: 10, wind_direction: 240 });
    const deckValley = rows({ cloud_cover: 100, dew_point: -0.5, visibility: 4000, wind_speed: 25, wind_direction: 300 });
    const deckSummit = rows({ cloud_cover: 100, dew_point: -0.5, visibility: 200, wind_speed: 60, wind_direction: 330 });
    const until = floorHour(t0) + HOUR;
    let s = await must(emptyLive(), 'weather-valley', weatherBody(clear, until), t0);
    s = await must(s, 'weather-summit', weatherBody(clear, until), t0);
    // the two stations of the next fetch arrive two seconds apart
    const s1 = await must(s, 'weather-valley', weatherBody(deckValley, until), t1);
    const s2 = await must(s1, 'weather-summit', weatherBody(deckSummit, until), t1 + 2000);
    const stateAt = (t: number): LiveState => (t < t1 ? s : t < t1 + 2000 ? s1 : s2);
    const sampler = createSampler();
    const profile = (t: number): number[] => {
      const c = sampler.cloudsAt(snapshot(stateAt(t), t, ALL), t);
      const out = [c.valleyCover, c.summitCover, c.summitInCloud, c.seaOfFog];
      for (let h = 500; h <= 4000; h += 50) {
        let d = 0;
        for (let k = 0; k < c.count; k++) if (c.layers[k].baseM <= h && h <= c.layers[k].topM) d += c.layers[k].cover;
        out.push(d);
      }
      return out;
    };
    const drift = (t: number): { v: XZ; s: XZ; wind: number } => {
      const c = sampler.cloudsAt(snapshot(stateAt(t), t, ALL), t);
      return { v: { ...c.driftValley }, s: { ...c.driftSummit }, wind: Math.hypot(c.windValley.x, c.windValley.z) + Math.hypot(c.windSummit.x, c.windSummit.z) };
    };
    expect(sampler.cloudsAt(snapshot(s, t1 - 1, ALL), t1 - 1).count).toBe(0);
    const end = t1 + 2000 + LIVE.fadeMs;
    expect(sampler.cloudsAt(snapshot(s2, end, ALL), end).count).toBeGreaterThan(0);
    expect(profile(end).slice(4).some((d) => d > 0.9)).toBe(true);        // a full deck at the end
    let biggest = 0;
    for (let t = t1 - 60_000; t <= end + 60_000; t += 10_000) {
      const a = profile(t), b = profile(t + 10_000);
      for (let k = 0; k < a.length; k++) biggest = Math.max(biggest, Math.abs(b[k] - a[k]));
      const p = drift(t), q = drift(t + 10_000);
      const bound = 2 * 10 * (p.wind + q.wind) + 1;
      expect(Math.hypot(q.v.x - p.v.x, q.v.z - p.v.z), `valley drift at ${t - t1}`).toBeLessThan(bound);
      expect(Math.hypot(q.s.x - p.s.x, q.s.z - p.s.z), `summit drift at ${t - t1}`).toBeLessThan(bound);
    }
    expect(biggest).toBeLessThan(0.15);
    // drift is continuous at the very moments of the refetch, not only from one 10-s step to the next
    for (const at of [t1, t1 + 2000]) {
      const p = drift(at - 1), q = drift(at);
      expect(Math.hypot(q.s.x - p.s.x, q.s.z - p.s.z)).toBeLessThan(0.1);
      expect(Math.hypot(q.v.x - p.v.x, q.v.z - p.v.z)).toBeLessThan(0.1);
    }
    // after the fade: the new inputs alone, as skyAt gives them
    const after = snapshot(s2, end, ALL);
    expect(after.skyFading).toEqual([]);
    expect(sampler.cloudsAt(after, end).count).toBe(skyAt(after.skyInputs!, end).layers.length);
  });

  test('three skies arriving within a fade: the newest waits for a free slot, no step', async () => {
    const t0 = DAY, t1 = DAY + 20 * MIN;
    const rows = (o: Partial<SkyRow>): SkyRow[] => Array.from({ length: 40 }, (_, i) => row(floorHour(t0) + (i - 20) * HOUR, o));
    const until = floorHour(t0) + HOUR;
    const sky = (cover: number, dew: number, vis: number, wind: number): unknown =>
      weatherBody(rows({ cloud_cover: cover, dew_point: dew, visibility: vis, wind_speed: wind, wind_direction: 200 + wind }), until);
    let s = await must(emptyLive(), 'weather-valley', sky(0, -10, 50_000, 10), t0);
    s = await must(s, 'weather-summit', sky(0, -10, 50_000, 10), t0);
    // three valley reports, 40 s and 30 s apart (retries after a back-off, or slow answers)
    const events: [number, unknown][] = [[t1, sky(100, -0.5, 300, 25)], [t1 + 40_000, sky(60, -3, 4000, 40)], [t1 + 70_000, sky(100, -0.2, 200, 5)]];
    const sampler = createSampler();
    const look = (st: LiveState, t: number): number[] => {
      const c = sampler.cloudsAt(snapshot(st, t, ALL), t);
      const out = [c.valleyCover, c.summitCover, c.summitInCloud, c.seaOfFog];
      let sum = 0;
      for (let k = 0; k < c.count; k++) sum += c.layers[k].cover;
      out.push(sum);
      for (let h = 500; h <= 4000; h += 50) {
        let d = 0;
        for (let k = 0; k < c.count; k++) if (c.layers[k].baseM <= h && h <= c.layers[k].topM) d += c.layers[k].cover;
        out.push(d);
      }
      return out;
    };
    // the valley's drift moves by the wind (the blend's own term aside: a few metres), never jumps
    const drift = (st: LiveState, t: number): { v: XZ; wind: number } => {
      const c = sampler.cloudsAt(snapshot(st, t, ALL), t);
      return { v: { ...c.driftValley }, wind: Math.hypot(c.windValley.x, c.windValley.z) };
    };
    let prev = look(s, t1 - 5000), biggest = 0;
    let prevDrift = drift(s, t1 - 5000), driftJump = 0;
    for (let t = t1 - 4500; t <= t1 + 300_000; t += 500) {
      for (const [at, body] of events) if (at === t) s = await must(s, 'weather-valley', body, t);
      expect(snapshot(s, t, ALL).skyFading.length).toBeLessThanOrEqual(LIVE.maxFadingSkies);
      const cur = look(s, t);
      for (let k = 0; k < cur.length; k++) biggest = Math.max(biggest, Math.abs(cur[k] - prev[k]));
      prev = cur;
      const d = drift(s, t);
      const moved = Math.hypot(d.v.x - prevDrift.v.x, d.v.z - prevDrift.v.z) - 0.5 * Math.max(d.wind, prevDrift.wind);
      driftJump = Math.max(driftJump, moved);
      prevDrift = d;
      // a save while the newest sky waits keeps the offsets it will take over with
      if (t === t1 + 80_000) {
        const restored = restoreLive(saveLive(s));
        expect(restored.driftOffset).toEqual(s.skyPending?.offset);
      }
    }
    expect(s.skyPending).not.toBeNull();                                  // the third sky did wait
    expect(biggest).toBeLessThan(0.03);
    expect(driftJump).toBeLessThan(10);
    // in the end the newest sky alone, and a save keeps its drift
    const end = t1 + 300_000;
    const snap = snapshot(s, end, ALL);
    expect(snap.skyFading).toEqual([]);
    expect(sampler.cloudsAt(snap, end).count).toBe(skyAt(snap.skyInputs!, end).layers.length);
    expect(skyAt(snap.skyInputs!, end)).toEqual(skyAt(snapshot(restoreLive(saveLive(s)), end, ALL).skyInputs!, end));
    const d1 = { ...sampler.cloudsAt(snap, end).driftSummit }, v1 = { ...sampler.cloudsAt(snap, end).driftValley };
    const restored = sampler.cloudsAt(snapshot(restoreLive(saveLive(s)), end, ALL), end);
    expect(Math.hypot(restored.driftSummit.x - d1.x, restored.driftSummit.z - d1.z)).toBeLessThan(1e-6);
    expect(Math.hypot(restored.driftValley.x - v1.x, restored.driftValley.z - v1.z)).toBeLessThan(1e-6);
  });

  test('radar and station gauge: a diagnostic of agreement', async () => {
    // the valley gauge's hour to 09:00 against the radar cell over the station
    const t = Date.UTC(2026, 11, 5, 9, 0);
    const station = lonLatToWorld(VALLEY.lon, VALLEY.lat);
    const cell = (() => {
      let best = { c: 0, r: 0, d: Infinity };
      for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
        const w = cellWorld(c, r), d = Math.hypot(w.x - station.x, w.z - station.z);
        if (d < best.d) best = { c, r, d };
      }
      return best;
    })();
    const rows = (mm: number): SkyRow[] => Array.from({ length: 30 }, (_, i) => row(t + (i - 20) * HOUR, { precipitation: i === 20 ? mm : 0 }));
    const radarWet = Array.from({ length: 25 }, () => blob(cell.c, cell.r, 100, 3));
    const check = async (gaugeMm: number, frames: Uint16Array[]): Promise<LiveSnapshot['diagnostics']> => {
      let s = await must(emptyLive(), 'weather-valley', weatherBody(rows(gaugeMm), t + HOUR), t + 10 * MIN);
      s = await must(s, 'radar', radarBody(frames, t + 10 * MIN), t + 10 * MIN);
      return snapshot(s, t + 10 * MIN, ALL).diagnostics;
    };
    expect((await check(2, dryFrames())).radarStationMismatch).toBe(true);
    expect((await check(0, radarWet)).radarStationMismatch).toBe(true);
    expect((await check(0, dryFrames())).radarStationMismatch).toBe(false);
    const both = await check(12, radarWet);
    expect(both.radarStationMismatch).toBe(false);
    expect(both.radarStationNote).toMatch(/^hour to 2026-12-05T09:00:00Z: valley gauge 12\.0 mm, radar 1\d\.\d mm \(11 frames\)$/);
    // the recorded real radar and weather: dry and dry
    let real = await withWeather(emptyLive());
    real = await must(real, 'radar', RADAR_REAL, NOW);
    expect(snapshot(real, NOW, ALL).diagnostics.radarStationMismatch).toBe(false);
    // nothing to compare
    expect(snapshot(await must(emptyLive(), 'radar', radarBody(dryFrames(), t), t), t, ALL).diagnostics.radarStationMismatch).toBeNull();
    // only a diagnostic: the picture does not change
    let s = await must(emptyLive(), 'weather-valley', weatherBody(rows(2), t + HOUR), t + 10 * MIN);
    s = await must(s, 'radar', radarBody(dryFrames(), t + 10 * MIN), t + 10 * MIN);
    expect(snapshot(s, t + 10 * MIN, ALL).radar?.maxRate).toBe(0);
  });

  test('busyness inputs: lifts, pistes, car parks once and only while running', async () => {
    const day = Date.UTC(2026, 11, 5, 10, 0);          // 11:00 in Germany
    let s = await withWeather(emptyLive(), NOW);
    s = await must(s, 'radar', radarBody(dryFrames(), day), day);
    s = await must(s, 'facilities', makeResortHtml(LIFTS), day);
    s = await must(s, 'parking', makeResortHtml(PARKING), day);
    const snap = snapshot(s, day, ALL);
    const gc = busyInputs(snap, { area: 'garmisch-classic', freshSnowCm: 0 });
    expect([gc.liftsOpen, gc.liftsTotal]).toEqual([2, 3]);
    expect([gc.pistesOpen, gc.pistesTotal]).toEqual([1, 2]);
    // "Parkplatz Kreuzeck" is listed under both areas: it counts once, by default for the first area listing it
    expect([gc.parkingFull, gc.parkingTotal]).toEqual([1, 2]);
    const zs = busyInputs(snap, { area: 'zugspitze', freshSnowCm: 0 });
    expect([zs.parkingFull, zs.parkingTotal]).toEqual([0, 1]);
    expect(zs.pistesTotal).toBeUndefined();
    const mapped = { [/* normalised */ 'parkplatzkreuzeck']: 'zugspitze' as const };
    expect(busyInputs(snap, { area: 'zugspitze', freshSnowCm: 0, carParkAreas: mapped }).parkingFull).toBe(1);
    expect(busyInputs(snap, { area: 'garmisch-classic', freshSnowCm: 0, carParkAreas: mapped }).parkingTotal).toBe(1);
    for (const v of [gc.cloud, gc.tempC, gc.windSummitMs, gc.rainMmH, gc.snowMmH, gc.sunnyHoursAhead]) expect(Number.isFinite(v)).toBe(true);
    expect(gc.rainMmH + gc.snowMmH).toBe(0);
    // full car parks make a day busier, never quieter
    const free = await must(s, 'parking', makeResortHtml(PARKING.map((g) => ({ ...g, rows: g.rows.map((r) => ({ ...r, state: 'open' })) }))), day);
    expect(busyness(snap, { area: 'garmisch-classic', freshSnowCm: 0 }).load)
      .toBeGreaterThanOrEqual(busyness(snapshot(free, day, ALL), { area: 'garmisch-classic', freshSnowCm: 0 }).load);

    // at night every lift is closed and the car parks say "belegt": not evidence of a full day
    const night = Date.UTC(2026, 11, 5, 22, 0);
    let n = await withWeather(emptyLive(), NOW);
    n = await must(n, 'facilities', makeResortHtml(NIGHT_LIFTS), night);
    n = await must(n, 'parking', makeResortHtml(PARKING), night);
    const ni = busyInputs(snapshot(n, night, ALL), { area: 'garmisch-classic', freshSnowCm: 0 });
    expect(ni.parkingTotal).toBe(0);
    expect(busyness(snapshot(n, night, ALL), { area: 'garmisch-classic', freshSnowCm: 0 }).label).toBe('closed');
    // a lift open by its dot but outside its hours does not make the area run
    const late = Date.UTC(2026, 11, 5, 16, 30);         // 17:30 in Germany
    const l = await must(await must(emptyLive(), 'facilities', makeResortHtml(LIFTS), late), 'parking', makeResortHtml(PARKING), late);
    expect(busyInputs(snapshot(l, late, ALL), { area: 'garmisch-classic', freshSnowCm: 0 }).parkingTotal).toBe(0);

    // stale status: unknown, never the old counts; no radar or weather: unknown weather
    // (the busyness has the old page's counts, said to be old: see the next test)
    const old = busyInputs(snapshot(s, day + 46 * MIN, ALL), { area: 'garmisch-classic', freshSnowCm: NaN });
    expect(old).toMatchObject({ liftsOpen: 2, liftsTotal: 3, liftSource: 'old', liftsAgeMs: 46 * MIN, liftsUnavailable: false });
    expect(old.parkingTotal).toBe(0);
    expect(snapshot(s, day + 46 * MIN, ALL).status?.every((it) => it.state === 'unknown')).toBe(true);
    expect(busyInputs(snap, { area: 'garmisch-classic', freshSnowCm: 0 }).liftSource).toBe('page');
    const bare = await must(emptyLive(), 'facilities', makeResortHtml(LIFTS), day);
    const est = busyness(snapshot(bare, day, ALL), { area: 'garmisch-classic', freshSnowCm: NaN });
    expect(est.missing).toEqual(expect.arrayContaining(['weather', 'car parks', 'fresh snow']));
    expect(Number.isFinite(est.load)).toBe(true);
  });

  test('a lift page that fails: the last counts, said to be old, for 3 hours; then no level; never "all open"', async () => {
    const t = DAY;                                          // Saturday 5 December, 10:01: a storm, every lift closed
    const zug = { area: 'zugspitze' as const, freshSnowCm: 0 };
    const s0 = await must(await withFreshWeather(emptyLive(), t), 'facilities', makeResortHtml(NIGHT_LIFTS), t);
    let s = s0;
    // with the status switched off, or with no lift status known, the same day would read busy: the danger
    const off = busyness(snapshot(s, t, { statusEnabled: false, satelliteEnabled: false }), zug);
    expect(off.level).toBeGreaterThanOrEqual(3);
    expect(off).toMatchObject({ uncertain: true, uncertainWhy: LIFT_STATUS.switchedOff });
    // the page fails from 10:16 on, for four hours
    let h: BusyHold | null = null;
    for (let sec = 0; sec <= 4 * 3600; sec += 20) {
      const now = t + sec * 1000;
      if (due(s, now, { ...ALL, satelliteEnabled: false }).includes('facilities')) s = reject(started(s, 'facilities', now), 'facilities', 'HTTP 503', now);
      h = shownBusyness(h, s, now, zug, ALL);
      const m = Math.floor(sec / 60);
      if (m <= 45) expect([h.level, h.uncertain], `minute ${m}`).toEqual([0, false]);
      else if (m <= 180) {
        expect([h.level, h.label, h.reasons, h.uncertain], `minute ${m}`).toEqual([0, 'closed', ['lifts closed'], true]);
        expect(h.uncertainWhy).toBe(`lift status is ${Math.floor((Math.floor(now / MIN) * MIN - t) / MIN)} minutes old`);
      } else expect([h.level, h.label, h.uncertainWhy], `minute ${m}`).toEqual([null, NO_LEVEL_LABEL, LIFT_STATUS.unavailable]);
    }
    // a page refused: the counts of the one before, said to be unavailable
    const refused = await accept(s0, 'facilities', makeResortHtml([{ ...NIGHT_LIFTS[0], counter: '9 von 3 geöffnet' }]), t + 20 * MIN);
    expect(busyness(snapshot(refused, t + 20 * MIN, ALL), zug)).toMatchObject({ level: 0, uncertain: true, uncertainWhy: LIFT_STATUS.unavailable });
    // never fetched, or tried and failed, in the season: no level, not a guessed one
    const never = await withFreshWeather(emptyLive(), t);
    for (const st of [never, reject(never, 'facilities', 'HTTP 503', t)]) {
      const e = busyness(snapshot(st, t, ALL), zug);
      expect(e).toMatchObject({ level: null, label: NO_LEVEL_LABEL, uncertain: true, uncertainWhy: LIFT_STATUS.unavailable });
      expect(shownBusyness(null, st, t, zug, ALL).level).toBeNull();
    }
    // a page saved and restored keeps its counts and their time
    const back = restoreLive(saveLive(s0));
    expect(busyness(snapshot(back, t + 2 * HOUR, ALL), zug)).toEqual(busyness(snapshot(s0, t + 2 * HOUR, ALL), zug));
    expect(busyness(snapshot(back, t + 2 * HOUR, ALL), zug).uncertainWhy).toBe('lift status is 120 minutes old');
  });

  test('the hold: "no level" comes and goes at once; a level on an old page does not skip the hold after "closed"', () => {
    const t = DAY;
    let h = holdBusyness(null, () => est(0, 'lifts closed'), t);
    h = holdBusyness(h, () => est(3, 'sunny', 'old'), t + MIN);
    expect([h.level, h.uncertain]).toEqual([0, true]);                   // the shown level, with the newest flag
    for (let m = 2; m <= 10; m++) {
      h = holdBusyness(h, () => est(3, 'sunny', 'old'), t + m * MIN);
      expect(h.level, `minute ${m}`).toBe(0);
    }
    h = holdBusyness(h, () => est(3, 'sunny', 'old'), t + 11 * MIN);
    expect([h.level, h.uncertain, h.uncertainWhy]).toEqual([3, true, LIFT_STATUS.unavailable]);
    h = holdBusyness(h, () => est(null), t + 12 * MIN);
    expect([h.level, h.label]).toEqual([null, NO_LEVEL_LABEL]);
    h = holdBusyness(h, () => est(2, 'weekday', 'old'), t + 13 * MIN);
    expect(h.level).toBe(2);
    h = holdBusyness(h, () => est(0), t + 14 * MIN);
    expect(h.level).toBe(0);
    h = holdBusyness(h, () => est(4, 'sunny'), t + 15 * MIN);           // a fresh page after "closed": at once
    expect([h.level, h.uncertain]).toEqual([4, false]);
  });

  /** A made-up estimate of a level, its reason telling which one it is. */
  const est = (level: BusyEstimate['level'], reason: BusyReason = 'weekday', liftSource: BusyEstimate['liftSource'] = 'page'): BusyEstimate => ({
    area: 'garmisch-classic', level, label: level === null ? NO_LEVEL_LABEL : LEVEL_LABELS[level], load: (level ?? 0) / 4, skiers: 0,
    basis: 'estimate', reasons: level === null ? [] : [reason], uncertain: liftSource !== 'page',
    uncertainWhy: liftSource === 'page' ? '' : liftSource === 'off' ? LIFT_STATUS.switchedOff : LIFT_STATUS.unavailable, liftSource,
  });

  test('a shown busyness level is held against flicker', () => {
    const t = DAY;
    let h: BusyHold | null = null;
    const shown: (number | null)[] = [];
    // a load hovering at a threshold: the estimate's level flips between 2 and 3 every 3 minutes for an hour
    for (let m = 0; m <= 60; m++) {
      h = holdBusyness(h, () => est(Math.floor(m / 3) % 2 ? 3 : 2), t + m * MIN);
      shown.push(h.level);
    }
    expect(new Set(shown)).toEqual(new Set([2]));
    // a level that lasts 10 minutes is taken then, not before
    for (let m = 61; m <= 75; m++) {
      h = holdBusyness(h, () => est(3), t + m * MIN);
      expect(h.level, `minute ${m}`).toBe(m - 61 >= 10 ? 3 : 2);
    }
    // closed applies at once, and so does the first level after it
    h = holdBusyness(h, () => est(0), t + 76 * MIN);
    expect(h.level).toBe(0);
    h = holdBusyness(h, () => est(4), t + 77 * MIN);
    expect(h.level).toBe(4);
    expect(holdBusyness(null, () => est(1), t).level).toBe(1);
  });

  test('the held level does not depend on how often it is asked for', () => {
    const t = DAY;
    // level 3 from minute 0 on, but for an 18-second dip back to 2 inside minute 5, and another across minute 20
    const at = (tMs: number): BusyEstimate => {
      const s = (tMs - t) / 1000;
      if (s < 0) return est(2, 'weekday');
      if ((s >= 5 * 60 + 20 && s < 5 * 60 + 38) || (s >= 20 * 60 - 9 && s < 20 * 60 + 9)) return est(2, 'lunch time');
      return est(3, 'weekend');
    };
    /** The level shown after a caller's last call in each minute it called in, calling at `times`. */
    const run = (times: number[]): Map<number, number | null> => {
      let h: BusyHold | null = null;
      const perMinute = new Map<number, number | null>();
      for (const now of times) {
        h = holdBusyness(h, at, now);
        perMinute.set(Math.floor((now - t) / MIN), h.level);
      }
      return perMinute;
    };
    const every = (stepMs: number, phaseMs = 0): number[] =>
      Array.from({ length: Math.floor((31 * MIN - phaseMs) / stepMs) }, (_, k) => t - MIN + phaseMs + k * stepMs);
    const often = run(every(20));
    expect(often.size).toBe(31);
    const callers: [string, number[]][] = [
      ['once a minute at second 0', every(MIN)], ['once a minute at second 30', every(MIN, 30_000)],
      ['every 47 s', every(47_000, 13_000)], ['every 4 minutes', every(4 * MIN, 7_000)],
      ['irregular', every(MIN).map((q, k) => q + ((k * 7919) % 59) * 1000)],
    ];
    for (const [name, times] of callers) {
      const got = run(times);
      for (const [minute, level] of got) expect(level, `${name}, minute ${minute}`).toBe(often.get(minute));
    }
    // 3 is shown from minute 10; minute 20's mark is in the second dip, a 2 for one minute, not shown
    for (const [minute, level] of often) expect(level, `minute ${minute}`).toBe(minute >= 10 ? 3 : 2);
  });

  test('after a gap longer than the hold time, or a clock jump, the new level shows at once', () => {
    const t = DAY;
    let h = holdBusyness(null, () => est(2), t);
    h = holdBusyness(h, () => est(3), t + 4 * MIN);
    expect(h.level).toBe(2);
    expect(holdBusyness(h, () => est(4, 'sunny'), t + 4 * MIN + 16 * HOUR).level).toBe(4);
    expect(holdBusyness(h, () => est(4), t + 4 * MIN + LIVE.levelHoldMs + MIN).level).toBe(4);
    // a gap the state may have moved on in by more than LIVE.clockAheadMs starts again too (see the next test)
    expect(holdBusyness(h, () => est(4), t + 4 * MIN + LIVE.clockAheadMs).level).toBe(4);
    expect(holdBusyness(h, () => est(4), t + 4 * MIN + LIVE.clockAheadMs - MIN).level).toBe(2);
    expect(holdBusyness(h, () => est(1), t - 2 * HOUR).level).toBe(1);
    // the same minute asked again changes nothing
    expect(holdBusyness(h, () => est(4), t + 4 * MIN + 59_000)).toBe(h);
  });

  test('a caller back after 7 or 40 minutes, with fetches in between: status known, the level a caller each second shows', async () => {
    const t = Date.UTC(2026, 11, 5, 10, 0);                // Saturday 5 December, 11:00 in Germany
    const zug = { area: 'zugspitze' as const, freshSnowCm: 0 };
    const some = { foreground: true, statusEnabled: true, satelliteEnabled: false };
    const hours = (q: number): number[] => Array.from({ length: 40 }, (_, i) => floorHour(q) + (i - 20) * HOUR);
    const body = (id: SourceId, q: number): unknown => id === 'radar' ? radarBody(dryFrames(3), Math.floor((q - 4 * MIN) / STEP) * STEP)
      : id === 'weather-valley' || id === 'weather-summit' ? weatherBody(hours(q).map((h) => row(h, { cloud_cover: 20 })), floorHour(q) + HOUR)
        : id === 'cloud-base' ? CLOUD_BASE : id === 'facilities' ? makeResortHtml(LIFTS) : makeResortHtml(PARKING);
    let s = emptyLive();
    let often: BusyHold | null = null, back: BusyHold | null = null;
    const calls = [t + 150_000, t + 150_000 + 7 * MIN, t + 150_000 + 47 * MIN];   // a phone locked on the lift
    let checked = 0;
    for (let q = t; q <= t + 60 * MIN; q += 1000) {
      for (const id of due(s, q, some)) s = applyAnswer(started(s, id, q), await parseAnswer(id, body(id, q), q), q);
      often = shownBusyness(often, s, q, zug, ALL);
      if (calls.includes(q)) {
        // the estimates the hold works out for the minutes since the last call: none reads the engine's own later
        // stamps as a clock set back (which makes the lift status old)
        const seen: BusyEstimate[] = [];
        const at = busynessAt(s, zug, ALL);
        const asked = holdBusyness(back, (m) => { const e = at(m); seen.push(e); return e; }, q);
        back = shownBusyness(back, s, q, zug, ALL);
        expect(asked).toEqual(back);
        for (const e of seen) expect(e.liftSource, `${(q - t) / 1000} s`).toBe('page');
        expect(back.level, `${(q - t) / 1000} s`).toBe(often.level);
        checked++;
      }
    }
    expect(checked).toBe(3);
    expect(often?.level).toBeGreaterThan(0);
  }, 30_000);

  test('the estimate is worked out at the minute mark, not at the time of the call', async () => {
    const t = DAY;                                              // a whole minute
    const zug = { area: 'zugspitze' as const, freshSnowCm: 0 };
    const s = await must(await withFreshWeather(emptyLive(), t), 'facilities', makeResortHtml(LIFTS), t);
    // the page turns stale 45 minutes and 1 ms after it arrived: at the mark it is fresh, at the call it is not
    const late = t + SOURCES.facilities.staleMs + 30_000;
    expect(busyness(snapshot(s, late, ALL), zug).liftSource).toBe('old');
    const b = shownBusyness(null, s, late, zug, ALL);
    expect([b.estimate.liftSource, b.uncertain]).toEqual(['page', false]);
    expect(b.estimate).toEqual(busyness(snapshot(s, t + SOURCES.facilities.staleMs, ALL), zug));
  });

  test('level, label and reasons are shown together, from the estimate whose level is shown', async () => {
    const t = DAY;
    let h = holdBusyness(null, () => est(2, 'weekday'), t);
    h = holdBusyness(h, () => est(3, 'sunny'), t + MIN);             // pending, not shown
    expect([h.level, h.label, h.reasons]).toEqual([2, 'moderate', ['weekday']]);
    h = holdBusyness(h, () => est(2, 'lunch time'), t + 2 * MIN);    // the shown level, with newer reasons
    expect([h.level, h.label, h.reasons]).toEqual([2, 'moderate', ['lunch time']]);
    for (let m = 3; m <= 13; m++) h = holdBusyness(h, () => est(3, 'fresh snow'), t + m * MIN);
    expect([h.level, h.label, h.reasons]).toEqual([3, 'busy', ['fresh snow']]);
    expect(h.estimate.level).toBe(h.level);
    expect(LEVEL_LABELS).toEqual(['closed', 'quiet', 'moderate', 'busy', 'very busy']);
    // from a snapshot: worked out once per minute
    let s = await withFreshWeather(emptyLive(), t);
    s = await must(s, 'facilities', makeResortHtml(LIFTS), t);
    const ctx = { area: 'garmisch-classic' as const, freshSnowCm: 0 };
    const b = shownBusyness(null, s, t + 25_000, ctx, ALL);
    const mark = Math.floor((t + 25_000) / MIN) * MIN;                 // worked out as of the whole minute
    expect(b.estimate).toEqual(busyness(snapshot(s, mark, ALL), ctx));
    expect(b.label).toBe(b.estimate.label);
    expect(b.reasons).toEqual(b.estimate.reasons);
    expect(shownBusyness(b, s, t + 50_000, ctx, ALL)).toBe(b);
    expect(shownBusyness(b, s, NaN, ctx, ALL)).toBe(b);
    // switched off, the status is not used
    const off = shownBusyness(null, s, t, ctx, { statusEnabled: false, satelliteEnabled: false });
    expect(off.estimate).toEqual(busyness(snapshot(s, Math.floor(t / MIN) * MIN, { statusEnabled: false, satelliteEnabled: false }), ctx));
  });
});
