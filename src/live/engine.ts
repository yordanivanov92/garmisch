/**
 * The live engine: the one object the app talks to about live data. It says which source is due to be fetched (it
 * never fetches: the caller does), reads the answers (`parseAnswer`) and records them (`applyAnswer`) or the error
 * (`reject`), keeps the newest good data of each source with its age, and answers "what is the weather, the status,
 * the busyness at time t" in a form the renderer can draw without jumps.
 *
 * Pure and deterministic: no clock, no network, no randomness. Every function takes `nowMs`; the same inputs give the
 * same outputs. A LiveState is treated as immutable: `started`, `applyAnswer` and `reject` return a new one. They are
 * synchronous, so answers that arrive together are never lost: always pass the state the last of them returned.
 * Reading an answer (`parseAnswer`, asynchronous: the radar's frames are inflated) touches no state. A time that is
 * not valid (NaN, infinite, beyond a Date's range) makes nothing due, records nothing and shows nothing; nothing
 * throws.
 *
 * The module family: engine.ts (sources, state, schedule, answers, snapshot), sampler.ts (the per-frame questions),
 * busy.ts (the busyness estimate's inputs and the shown level), persist.ts (save and restore), calendar.ts (local
 * time).
 *
 * Call order:
 *   - When something may be due (about once a second, in the foreground): for each id of `due(state, now, opts)`,
 *     `state = started(state, id, now)`, then fetch `sourceUrl(state, id, now)`. When the fetch fails:
 *     `state = reject(state, id, error, now, server)`. When it answers: `p = await parseAnswer(id, body, now)`, then
 *     `state = applyAnswer(state, p, now, server)` with the state as it is at that moment and the time then. `server`
 *     (optional): the server's time, as ms: the response's HTTP `Date` plus its `Age` (seconds, 0 when absent), and
 *     only from a response that was not served from a cache (the app fetches with `cache: 'no-store'`). Pass it to
 *     `reject` only when the error is an HTTP response from the source's own host, never for a network failure.
 *     One server time changes nothing, nor do two from one host (`SOURCES[id].host`); see `withServerTime`.
 *   - `now` is always the device clock (Date.now()). The engine moves it into its own clock (`liveNow`: the servers'
 *     time once two answers have shown that the device clock differs), and every reading of the time (night, the
 *     calendar and busyness, the sky, the satellite and the radar frames, the dates the addresses ask for, ages and
 *     fades) uses that.
 *   - About once a second while the map is shown: `snapshot(state, now, show)`, and `shownBusyness` per area. Always
 *     pass `show`. The cross-fades after a new radar series and after new weather (LIVE.fadeMs) advance with the
 *     snapshot's `nowMs`, which is in the engine's clock.
 *   - Every frame: one `LiveSampler` (createSampler): `precipAt`, `precipFrame`, `cloudsAt`, `driftAtHeight`, with
 *     times in the engine's clock (the snapshot's `nowMs` plus the time since it was taken). They do
 *     not allocate in steady state. `precipAt` and `cloudsAt` return objects OWNED BY THE SAMPLER and overwritten by
 *     the next call: read them at once, never keep them. `cloudsAt` works out the two whole hours around `tMs` once per
 *     hour and sky (that allocates, once).
 *   - `due`, `started`, `parseAnswer`, `applyAnswer`, `reject`, `snapshot` and `shownBusyness` allocate.
 *
 * Honest by construction: a part that is too old is null ("gone"); an old part is kept with a notice ("stale"); lift
 * and parking states older than their stale limit are shown as `unknown`, never as the last known `open`; radar rain
 * outside the measured and forecast frames is "not available", never "dry".
 */
import { VALLEY, SUMMIT } from '../snow/params';
import { sunAt } from '../snow/solar';
import { brightSkyUrl } from '../snow/weather';
import { berlinParts, isValidTime } from './calendar';
import { lonLatToWorld } from './geo';
import { NOTICES } from './layerWords';
import { RADAR_URL, base64ToBytes, decodeRadar, rateAt, type RadarSeries } from './radar';
import { FACILITIES_URL, PARKING_URL, STATUS_CREDIT, parseFacilities, parseParking, type StatusItem } from './resort';
import {
  CLOUD_BASE_CREDIT, CLOUD_BASE_URL, SATELLITE_CREDIT, SKY, WEATHER_CREDIT, driftAt, parseCloudBaseCsv, satelliteHint,
  satelliteUrl, skyAt, trimSkyRows, type SatHint, type SkyInputs, type SkyRow, type SkyState,
} from './sky';

const MIN = 60_000;
const HOUR = 3_600_000;
const RADAR_STEP_MS = 5 * MIN;

/** Every number of the engine. "Brief" marks a value the task brief gives; the others say why. */
export const LIVE = Object.freeze({
  /** Waits after 1, 2, 3 and 4 or more failures in a row (ms). Brief. */
  backoffMs: Object.freeze([1 * MIN, 2 * MIN, 5 * MIN, 15 * MIN]),
  /** Radar tries fall this long after each 5-minute mark, when the analysis has appeared. Brief. */
  radarOffsetMs: 4 * MIN,
  /** Night, local time in Germany: from 20:00 to 06:00 (minutes since midnight). Brief. */
  nightFromMin: 20 * 60, nightToMin: 6 * 60,
  /** Radar asked for: from this long before now to this long after (the whole 2-hour nowcast when there is one). */
  radarBeforeMs: 60 * MIN, radarAfterMs: 120 * MIN,
  /** Weather rows asked for, per station: hours before and after now. At least SKY.hysteresisHours + 1 before, so that
   *  the sky now does not depend on where the rows start; 24 leaves room for a fetch that is half a day old. After now
   *  as far as the snow's frames reach (snow/frames.ts FRAME_DAYS), so that every day the time bar offers has its sky. */
  weatherBeforeH: 24, weatherAfterH: 168,
  /** A new radar series, and a new sky after new weather, is cross-faded in from what it replaces over this long (ms
   *  of `nowMs`), so a refetch never makes rain cells or cloud layers pop in or out. */
  fadeMs: 90_000,
  /** Skies being faded out at once, at most (weather of both stations and the cloud base arrive within seconds of
   *  each other). A sky arriving when this many are fading waits until the fade in progress is complete. */
  maxFadingSkies: 2,
  /** A satellite picture older than this is not used (ms). The brief's stale limit for the satellite. */
  satelliteMaxAgeMs: 45 * MIN,
  /** Station vs radar check: a station hour of at least this (mm) against a radar hour under `mismatchDryMm`, or the
   *  reverse, is a mismatch. */
  mismatchWetMm: 0.5, mismatchDryMm: 0.05,
  /** ...when the radar has at least this many of the hour's twelve 5-minute frames. */
  mismatchMinFrames: 9,
  /** At most this many notices. Brief. */
  maxNotices: 3,
  /** A busyness level is shown only after it has lasted this long (ms of `nowMs`, whole minutes); see holdBusyness. */
  levelHoldMs: 10 * MIN,
  /** A request marked `started` and not settled after this long counts as lost: the source may be due again. Longer
   *  than any timeout the caller sets for one request. */
  requestTimeoutMs: 60_000,
  /** A time further ahead of `nowMs` than this means that the device clock moved back or differs from the servers'
   *  (a server's time may run a little ahead of the device's): data then counts as stale, and see `settleClock`.
   *  Only the device clock's own stamps are compared, so a set-back while the app is closed or in the background, by
   *  D, is never seen when the app comes back after D minus this: every age then reads D too short. Server times
   *  passed to applyAnswer or reject that differ from the device clock by more than this catch it: the engine's
   *  clock is then the servers' time (LiveState.serverOffsetMs, see withServerTime). */
  clockAheadMs: 5 * MIN,
  /** Two server times that each differ from the device clock by more than `clockAheadMs` set the servers' offset only
   *  when their offsets agree within this (ms); a server time within half of `clockAheadMs` of the device clears it. */
  serverAgreeMs: 2 * MIN,
});

export { NOTICES };

export { isValidTime };


// ---------------------------------------------------------------------------------------------------- sources

export type SourceId = 'radar' | 'weather-valley' | 'weather-summit' | 'cloud-base' | 'satellite' | 'facilities' | 'parking';

/** Fetch order when several are due: rain first, then the weather the sky is built from, the resort, the hints. */
export const SOURCE_ORDER: readonly SourceId[] = Object.freeze(
  ['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base', 'satellite'] as SourceId[]);

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const floorTo = (ms: number, step: number): number => Math.floor(ms / step) * step;
const weatherUrl = (dwd: string) => (nowMs: number): string => {
  if (!isValidTime(nowMs)) return brightSkyUrl(dwd, new Date(0), new Date(0)).split('&date=')[0];
  const hour = floorTo(nowMs, HOUR);
  return brightSkyUrl(dwd, new Date(hour - LIVE.weatherBeforeH * HOUR), new Date(hour + LIVE.weatherAfterH * HOUR));
};

/** What to ask each source for at `nowMs` of the engine's clock (liveNow); see sourceUrl, the one way to get it. Never
 *  throws: for a time that is not valid it gives the address without dates. */
const URL_AT: Readonly<Record<SourceId, (nowMs: number) => string>> = Object.freeze({
  radar: (nowMs: number) => {
    if (!isValidTime(nowMs)) return RADAR_URL;
    const t = floorTo(nowMs, RADAR_STEP_MS);
    return `${RADAR_URL}&date=${iso(t - LIVE.radarBeforeMs)}&last_date=${iso(t + LIVE.radarAfterMs)}`;
  },
  'weather-valley': weatherUrl(VALLEY.dwd),
  'weather-summit': weatherUrl(SUMMIT.dwd),
  'cloud-base': () => CLOUD_BASE_URL,
  satellite: () => satelliteUrl(),
  facilities: () => FACILITIES_URL,
  parking: () => PARKING_URL,
});

/**
 * The address to fetch for the source at `deviceNowMs` of the device clock (the radar's and the stations' asks name
 * dates): worked out in the engine's clock (liveNow), so a device clock the servers have shown to be off asks for the
 * right day. The only way to get a source's address. Never throws.
 */
export function sourceUrl(state: LiveState, id: SourceId, deviceNowMs: number): string {
  return URL_AT[id](isValidTime(deviceNowMs) ? inLiveClock(state, deviceNowMs).nowMs : deviceNowMs);
}

const hostOf = (id: SourceId): string => new URL(URL_AT[id](NaN)).host;

/**
 * The one table of the schedule: how often to fetch (`everyMs` by day, `nightEveryMs` from 20:00 to 06:00 Berlin
 * time; Infinity: never), when the data counts as stale and as gone, whether the host needs a native request (no CORS
 * header), the credit, and the host the address is on (sourceUrl gives the address).
 *
 * Every stale limit is longer than the night interval plus the time the data is already old when it arrives, so a
 * source fetched on schedule never turns stale: the radar's analysis is about 4 minutes old when fetched (night: 15 +
 * 4 < 25), the stations' newest observation up to an hour (60 + 60 < 180). The resort pages are read without the
 * operator's permission and are edited by hand a few times a day: every 15 minutes by day and 30 at night, at most 8
 * requests an hour to zugspitze.de. Requests an hour by day and at night: api.brightsky.dev 18 and 6, zugspitze.de 8
 * and 4, opendata.dwd.de 2 and 1, view.eumetsat.int 4 and 0.
 */
export const SOURCES: Readonly<Record<SourceId, { host: string; everyMs: number; nightEveryMs: number;
  staleMs: number; goneMs: number; needsNative: boolean; credit: string }>> = Object.freeze({
  radar: { host: hostOf('radar'), everyMs: 5 * MIN, nightEveryMs: 15 * MIN, staleMs: 25 * MIN, goneMs: 45 * MIN, needsNative: false,
    credit: WEATHER_CREDIT },
  'weather-valley': { host: hostOf('weather-valley'), everyMs: 20 * MIN, nightEveryMs: 60 * MIN, staleMs: 3 * HOUR, goneMs: 12 * HOUR,
    needsNative: false, credit: WEATHER_CREDIT },
  'weather-summit': { host: hostOf('weather-summit'), everyMs: 20 * MIN, nightEveryMs: 60 * MIN, staleMs: 3 * HOUR, goneMs: 12 * HOUR,
    needsNative: false, credit: WEATHER_CREDIT },
  'cloud-base': { host: hostOf('cloud-base'), everyMs: 30 * MIN, nightEveryMs: 60 * MIN, staleMs: 90 * MIN, goneMs: 3 * HOUR,
    needsNative: true, credit: CLOUD_BASE_CREDIT },
  satellite: { host: hostOf('satellite'), everyMs: 15 * MIN, nightEveryMs: Infinity, staleMs: 45 * MIN, goneMs: 2 * HOUR,
    needsNative: false, credit: SATELLITE_CREDIT },
  facilities: { host: hostOf('facilities'), everyMs: 15 * MIN, nightEveryMs: 30 * MIN, staleMs: 45 * MIN, goneMs: 6 * HOUR,
    needsNative: true, credit: STATUS_CREDIT },
  parking: { host: hostOf('parking'), everyMs: 15 * MIN, nightEveryMs: 30 * MIN, staleMs: 45 * MIN, goneMs: 6 * HOUR,
    needsNative: true, credit: STATUS_CREDIT },
});

// ---------------------------------------------------------------------------------------------------- state

/** Version of LiveState and of saveLive's text; restoreLive refuses any other. 4: the servers' time
 *  (`serverOffsetMs`, `serverCandidateMs`, SourceStatus `stamped`) and stations with forecast rows only
 *  (`lastObservedMs` -Infinity, saved as null). */
export const LIVE_VERSION = 4;

export interface SourceStatus {
  /** Last answer that was accepted, last answer or error of any kind (null: none yet). */
  lastOkMs: number | null; lastTryMs: number | null;
  /** Failures since the last success. */
  failures: number;
  /** Why the last try failed ('' after a success), and what the last good answer held. */
  lastError: string; summary: string;
  /** Time of the data held (radar analysis, newest station observation, picture, page fetched, forecast fetched), or
   *  null. In the engine's clock (liveNow), as every time the state holds. */
  dataMs: number | null;
  /** `dataMs` is a time the engine's clock gave (the answer's arrival, or the cap after the clock moved back), not one
   *  the data carries: it moves with the servers' offset when that changes, as `lastOkMs` and the other stamps do. */
  stamped: boolean;
  /** The last answer was refused by the parser (a page whose layout changed): what the source says now is not known,
   *  so a resort page's items are shown as unknown until an answer is accepted. A network failure leaves this as it is. */
  refused: boolean;
  /** When the request now in flight was started (`started`), or null. Not saved. */
  inFlightSinceMs: number | null;
  /** The data held was there when the device clock moved back: how old it is cannot be known, so it counts as stale
   *  (its `dataMs` is moved to just past the stale limit) until an answer is accepted. */
  clockMoved: boolean;
}

/** One station's rows as held: the time of the first forecast row (Infinity: none), the newest observation
 *  (-Infinity: none, the answer held forecast rows only). */
export interface StationRows { rows: SkyRow[]; forecastFromMs: number; lastObservedMs: number }

/** Whether a station's rows are all forecast (no observation in the answer). */
const forecastOnly = (s: StationRows): boolean => !Number.isFinite(s.lastObservedMs);

export interface XZ { x: number; z: number }

export interface LiveState {
  version: typeof LIVE_VERSION;
  /** Goes up by one with every applyAnswer and reject (and started), so the app can tell that something changed. */
  revision: number;
  sources: Record<SourceId, SourceStatus>;
  radar: RadarSeries | null;
  /** The series `radar` replaced, faded out over LIVE.fadeMs from `radarAcceptedMs`. Not saved. */
  radarPrevious: RadarSeries | null;
  radarAcceptedMs: number | null;
  valley: StationRows | null; summit: StationRows | null;
  cloudBase: { timeMs: number; aboveStationM: number }[] | null;
  satellite: SatHint | null;
  facilities: StatusItem[] | null; parking: StatusItem[] | null;
  /** Added to `driftAt` so that drift is continuous across refetches of the weather (see cloudsAt). */
  driftOffset: { valley: XZ; summit: XZ };
  /** Built from valley, summit and cloudBase whenever one of them changes; never saved. */
  skyInputs: SkyInputs | null;
  /** The skies `skyInputs` replaced, faded out over LIVE.fadeMs from `skyAcceptedMs`; their shares add up to 1. Not
   *  saved. */
  skyFading: FadingSky[];
  skyAcceptedMs: number | null;
  /** A sky that arrived while LIVE.maxFadingSkies were already fading: it waits, and takes over from `skyInputs` at
   *  `startMs`, when that one's fade is complete (at most LIVE.fadeMs after it arrived). Its offsets continue the
   *  drift of `skyInputs` at `startMs`. The rows held are already its rows. Not saved (its offsets are). */
  skyPending: { inputs: SkyInputs; offset: { valley: XZ; summit: XZ }; startMs: number } | null;
  /** The servers' time minus the device's, once server times have shown that the two differ (withServerTime); null
   *  while they agree or none was given. While it is set the engine's clock is the servers' time (liveNow) and the
   *  snapshot says that the device clock differs. Saved. */
  serverOffsetMs: number | null;
  /** The offset of the last server time, when it came with an accepted answer and differed from the engine's clock
   *  by more than LIVE.clockAheadMs, and the host it came from: it waits for a second one, from another host, to agree
   *  (withServerTime). Saved. */
  serverCandidateMs: number | null; serverCandidateHost: string | null;
}

/** A sky being faded out: its inputs, its own drift offsets, and its share of what is faded out. */
export interface FadingSky { inputs: SkyInputs; offset: { valley: XZ; summit: XZ }; share: number }

const newStatus = (): SourceStatus => ({
  lastOkMs: null, lastTryMs: null, failures: 0, lastError: '', summary: '', dataMs: null, stamped: false, refused: false,
  inFlightSinceMs: null, clockMoved: false,
});

export function emptyLive(): LiveState {
  const sources = {} as Record<SourceId, SourceStatus>;
  for (const id of SOURCE_ORDER) sources[id] = newStatus();
  return {
    version: LIVE_VERSION, revision: 0, sources, radar: null, radarPrevious: null, radarAcceptedMs: null,
    valley: null, summit: null, cloudBase: null, satellite: null, facilities: null, parking: null,
    driftOffset: { valley: { x: 0, z: 0 }, summit: { x: 0, z: 0 } }, skyInputs: null, skyFading: [], skyAcceptedMs: null,
    skyPending: null, serverOffsetMs: null, serverCandidateMs: null, serverCandidateHost: null,
  };
}

// ---------------------------------------------------------------------------------------------------- clock

/**
 * Whether a device clock that ran ahead of the servers' (`serverOffsetMs` below 0) has been put right: the state's
 * stamps lie ahead of the device time moved by the offset (it would read as the clock moved back), but not ahead of
 * the device time itself. The offset then no longer applies. A clock that ran behind and is put right cannot be told
 * from time that passed: ages read too long until the next server time clears the offset.
 */
function putRight(state: LiveState, nowMs: number): boolean {
  const off = state.serverOffsetMs;
  return off !== null && off < 0 && clockMovedBack(state, nowMs + off) && !clockMovedBack(state, nowMs);
}

/**
 * The engine's clock at `nowMs` of the device clock: the device time moved by the servers' offset while one is in
 * force (see withServerTime), else the device time. The one place where the offset is added: every time the state
 * holds is in this clock, and every reading of the time (night, calendar, busyness, sky, satellite, radar frames,
 * ages, fades) takes it.
 */
export function liveNow(state: LiveState, nowMs: number): number {
  return state.serverOffsetMs === null || putRight(state, nowMs) ? nowMs : nowMs + state.serverOffsetMs;
}

/** The state with a device clock that was put right (putRight) taken in: the offset ends, the stamps stay. */
function takePutRight(state: LiveState, nowMs: number): LiveState {
  return putRight(state, nowMs) ? { ...state, serverOffsetMs: null, serverCandidateMs: null, serverCandidateHost: null } : state;
}

/** The state as of `deviceNowMs` (a device clock that was put right taken in) and the time then in its clock (liveNow):
 *  what snapshotAt takes. */
export function inLiveClock(state: LiveState, deviceNowMs: number): { state: LiveState; nowMs: number } {
  const s = takePutRight(state, deviceNowMs);
  return { state: s, nowMs: liveNow(s, deviceNowMs) };
}

// ---------------------------------------------------------------------------------------------------- schedule

/** True from 20:00 to 06:00 in Germany (Europe/Berlin, summer time included); false for a time that is not valid. */
export function isNight(nowMs: number): boolean {
  if (!isValidTime(nowMs)) return false;
  const m = berlinParts(nowMs).minutes;
  return m >= LIVE.nightFromMin || m < LIVE.nightToMin;
}

const backoff = (failures: number): number => LIVE.backoffMs[Math.min(failures, LIVE.backoffMs.length) - 1];
/** Number of the radar slot (5 minutes starting 4 minutes after each 5-minute mark) holding tMs. */
const radarSlot = (tMs: number): number => Math.floor((tMs - LIVE.radarOffsetMs) / RADAR_STEP_MS);

/**
 * Whether the sun at the map centre is at least SKY.satMinSunRad high now and was so LIVE.satelliteMaxAgeMs ago. Any
 * picture that is still used was taken in that time, and the elevation within one day's light has no dip between two
 * times, so no picture asked for then is refused for a low sun (and retried).
 */
const sunHighForSatellite = (nowMs: number): boolean =>
  [nowMs, nowMs - LIVE.satelliteMaxAgeMs].every((t) => sunAt(t - HOUR / 2).elevation >= SKY.satMinSunRad);

/**
 * The sources to fetch now, in SOURCE_ORDER. A source is due when it has never been tried, or when its interval
 * (night or day) has passed since its last success (for the radar: when a new slot 4 minutes past a 5-minute mark
 * has begun), and in either case its back-off after failures has passed since its last try. Nothing is due in the
 * background or at a time that is not valid, the resort pages only with `statusEnabled`, the satellite only with
 * `satelliteEnabled`, never at night and only while the sun is high enough (sunHighForSatellite). A source whose
 * request is in flight (`started`) is not due until that request settles or LIVE.requestTimeoutMs has passed. A last
 * try more than LIVE.clockAheadMs later than now means that the clock moved back: the source is due at once,
 * back-off or not; that try (`reject` sets the last try to now) brings the back-off back. A last success later than
 * now counts as an interval passed, after the back-off. `deviceNowMs`: the device clock; all of this is in the
 * engine's clock (liveNow).
 */
export function due(state: LiveState, deviceNowMs: number, opts: { foreground: boolean; statusEnabled: boolean; satelliteEnabled: boolean }): SourceId[] {
  if (!opts.foreground || !isValidTime(deviceNowMs)) return [];
  const nowMs = liveNow(state, deviceNowMs);
  const night = isNight(nowMs);
  const out: SourceId[] = [];
  for (const id of SOURCE_ORDER) {
    if ((id === 'facilities' || id === 'parking') && !opts.statusEnabled) continue;
    if (id === 'satellite' && !(opts.satelliteEnabled && sunHighForSatellite(nowMs))) continue;
    const src = SOURCES[id];
    const st = state.sources[id];
    const every = night ? src.nightEveryMs : src.everyMs;
    if (!Number.isFinite(every)) continue;
    const flying = st.inFlightSinceMs;
    if (flying !== null && flying <= nowMs && nowMs - flying < LIVE.requestTimeoutMs) continue;
    if (st.lastTryMs === null || st.lastTryMs > nowMs + LIVE.clockAheadMs) { out.push(id); continue; }
    if (st.failures > 0 && nowMs - st.lastTryMs < backoff(st.failures)) continue;
    if (st.lastOkMs === null || st.lastOkMs > nowMs) { out.push(id); continue; }
    const intervalPassed = id === 'radar'
      ? radarSlot(nowMs) - radarSlot(st.lastOkMs) >= every / RADAR_STEP_MS
      : nowMs - st.lastOkMs >= every;
    if (intervalPassed) out.push(id);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------- answers

/**
 * Records that a request for the source was sent at `nowMs`, so that `due` does not name it again while it is in
 * flight. `applyAnswer` and `reject` end it. Optional: without it the caller keeps at most one request per source.
 */
export function started(state: LiveState, id: SourceId, deviceNowMs: number): LiveState {
  if (!isValidTime(deviceNowMs)) return state;
  state = takePutRight(state, deviceNowMs);
  const nowMs = liveNow(state, deviceNowMs);
  state = settleClock(state, nowMs);
  return { ...state, revision: state.revision + 1, sources: { ...state.sources, [id]: { ...state.sources[id], inFlightSinceMs: nowMs } } };
}

/**
 * Records a failed try: no answer, an HTTP error. The data held is kept (a resort page's items until they are stale).
 * `serverMs`, optional: the server's time of an HTTP error response from the source's own host (`Date` plus `Age`,
 * not from a cache; never for a network failure). It never sets the servers' offset on its own: it counts only as
 * the second of two (withServerTime). At a time that is not valid nothing is recorded: the state is returned as it is.
 */
export function reject(state: LiveState, id: SourceId, error: string, deviceNowMs: number, serverMs?: number): LiveState {
  if (!isValidTime(deviceNowMs)) return state;
  state = withServerTime(takePutRight(state, deviceNowMs), deviceNowMs, serverMs, SOURCES[id].host, false);
  const nowMs = liveNow(state, deviceNowMs);
  state = settleClock(state, nowMs);
  return failed(state, id, error, nowMs, state.sources[id].refused);
}

/**
 * The state with a server time taken in, with hysteresis, so that one odd `Date` (a cached answer, a proxy's error
 * page, a server with a wrong clock) changes nothing shown. `d` = `serverMs` minus the device's `nowMs`.
 *   - d within LIVE.clockAheadMs / 2 of 0: the device clock agrees; an offset in force is cleared.
 *   - d within LIVE.clockAheadMs of the offset in force (0 when none): nothing changes.
 *   - Otherwise d disagrees. When the last server time was an accepted answer's that disagreed too
 *     (`serverCandidateMs`), from another host than `host` (two pages of one site answer back to back: a site that
 *     drops `Age` or runs a wrong clock must not make a pair alone), and the two offsets agree within
 *     LIVE.serverAgreeMs, d becomes the offset (null when it is
 *     itself within LIVE.clockAheadMs of 0: two times that put an offset in force in doubt, and agree with the device
 *     within the limit, end it). Otherwise d waits as the candidate when `fromAnswer` (an accepted answer), and a
 *     server time with a failure (`reject`) clears the candidate: it never starts a pair.
 * When the offset changes, every stamp of the engine's clock (SourceStatus `stamped`) moves with it.
 */
function withServerTime(state: LiveState, nowMs: number, serverMs: number | undefined, host: string, fromAnswer: boolean): LiveState {
  if (serverMs === undefined || !isValidTime(serverMs)) return state;
  const d = serverMs - nowMs;
  const cur = state.serverOffsetMs;
  const set = (offset: number | null): LiveState =>
    ({ ...shiftStamps(state, (offset ?? 0) - (cur ?? 0)), serverOffsetMs: offset, serverCandidateMs: null, serverCandidateHost: null });
  const wait = (offset: number | null): LiveState => (offset === state.serverCandidateMs && (offset === null || host === state.serverCandidateHost)
    ? state : { ...state, serverCandidateMs: offset, serverCandidateHost: offset === null ? null : host });
  if (cur !== null && Math.abs(d) < LIVE.clockAheadMs / 2) return set(null);
  if (Math.abs(d - (cur ?? 0)) <= LIVE.clockAheadMs) return wait(null);
  const cand = state.serverCandidateMs;
  if (cand !== null && state.serverCandidateHost !== host && Math.abs(d - cand) <= LIVE.serverAgreeMs) {
    return set(Math.abs(d) > LIVE.clockAheadMs ? d : null);
  }
  return wait(fromAnswer ? d : null);
}

/** The state with every time it took from the engine's clock moved by `deltaMs` (the servers' offset changed). */
function shiftStamps(state: LiveState, deltaMs: number): LiveState {
  if (deltaMs === 0) return state;
  const move = (t: number | null): number | null => (t === null ? null : t + deltaMs);
  const sources = {} as Record<SourceId, SourceStatus>;
  for (const id of SOURCE_ORDER) {
    const st = state.sources[id];
    sources[id] = {
      ...st, lastOkMs: move(st.lastOkMs), lastTryMs: move(st.lastTryMs), inFlightSinceMs: move(st.inFlightSinceMs),
      dataMs: st.stamped ? move(st.dataMs) : st.dataMs,
    };
  }
  const p = state.skyPending;
  return {
    ...state, sources, radarAcceptedMs: move(state.radarAcceptedMs), skyAcceptedMs: move(state.skyAcceptedMs),
    skyPending: p && { ...p, startMs: p.startMs + deltaMs },
  };
}

/** Whether a time the engine took from its clock lies ahead of `nowMs` (in that clock): the clock moved back. */
function clockMovedBack(state: LiveState, nowMs: number): boolean {
  const ahead = (t: number | null): boolean => t !== null && t > nowMs + LIVE.clockAheadMs;
  return SOURCE_ORDER.some((id) => {
    const st = state.sources[id];
    return ahead(st.lastTryMs) || ahead(st.lastOkMs) || ahead(st.inFlightSinceMs);
  }) || ahead(state.radarAcceptedMs) || ahead(state.skyAcceptedMs);
}

/**
 * Takes a device clock that moved back (by more than LIVE.clockAheadMs) into the state, the first time `started`,
 * `applyAnswer` or `reject` sees it: times ahead of now are forgotten (every source is then due once at once, and
 * back-off applies again from its next failure), fades end, and the data held is marked `clockMoved` and moved to
 * just past its stale limit, where it stays stale, then gone, until an answer is accepted. Saved with the state.
 * It sees only a set-back while the state's newest stamp is still more than LIVE.clockAheadMs ahead: one while the
 * app was closed or in the background is missed once the clock has caught up that far; server times catch that
 * (see LIVE.clockAheadMs). `nowMs` is in the engine's clock; a device clock that ran ahead of the servers' and was put
 * right is not a set-back (putRight).
 */
function settleClock(state: LiveState, nowMs: number): LiveState {
  if (!clockMovedBack(state, nowMs)) return state;
  const past = (t: number | null): number | null => (t !== null && t > nowMs ? null : t);
  const sources = {} as Record<SourceId, SourceStatus>;
  for (const id of SOURCE_ORDER) {
    const st = state.sources[id];
    const held = st.dataMs !== null;
    const cap = nowMs - SOURCES[id].staleMs - 1;
    sources[id] = {
      ...st, lastTryMs: past(st.lastTryMs), lastOkMs: past(st.lastOkMs), inFlightSinceMs: past(st.inFlightSinceMs),
      dataMs: held ? Math.min(st.dataMs as number, cap) : null, stamped: st.stamped || (held && (st.dataMs as number) > cap),
      clockMoved: st.clockMoved || held,
    };
  }
  const pending = state.skyPending;
  return {
    ...state, sources, radarPrevious: null, radarAcceptedMs: past(state.radarAcceptedMs),
    skyFading: [], skyAcceptedMs: past(state.skyAcceptedMs), skyPending: null,
    ...(pending ? { skyInputs: pending.inputs, driftOffset: pending.offset } : {}),
  };
}

function failed(state: LiveState, id: SourceId, error: string, nowMs: number, refused: boolean): LiveState {
  const st = state.sources[id];
  const status: SourceStatus = {
    ...st, lastTryMs: nowMs, failures: st.failures + 1, lastError: String(error).slice(0, 200), refused, inFlightSinceMs: null,
  };
  return { ...state, revision: state.revision + 1, sources: { ...state.sources, [id]: status } };
}

const isAnalysisFresh = (s: RadarSeries | null, nowMs: number): boolean =>
  s !== null && nowMs - s.analysisMs <= SOURCES.radar.goneMs;

/** The station's rows from a Bright Sky /weather answer (forecast rows only: `lastObservedMs` -Infinity), or the
 *  reason it is refused. */
function stationRows(body: unknown): StationRows | string {
  let parsed: { rows: SkyRow[]; forecastFromMs: number };
  try {
    parsed = trimSkyRows(body);
  } catch (e) {
    return String((e as Error)?.message ?? e);
  }
  let lastObservedMs = -Infinity;
  for (const r of parsed.rows) {
    const t = Date.parse(r.timestamp);
    if (t < parsed.forecastFromMs && t > lastObservedMs) lastObservedMs = t;
  }
  if (parsed.rows.length === 0) return 'no rows in the answer';
  return { rows: parsed.rows, forecastFromMs: parsed.forecastFromMs, lastObservedMs };
}

/** The sky's inputs from what is held, or null when no station is held. */
export function buildSkyInputs(valley: StationRows | null, summit: StationRows | null, cloudBase: LiveState['cloudBase']): SkyInputs | null {
  if (!valley && !summit) return null;
  let observedUntilMs = Infinity, last = -Infinity;
  for (const s of [valley, summit]) {
    if (!s) continue;
    observedUntilMs = Math.min(observedUntilMs, forecastOnly(s) ? -Infinity : s.forecastFromMs);
    for (const r of s.rows) last = Math.max(last, Date.parse(r.timestamp));
  }
  observedUntilMs = Math.min(observedUntilMs, last + HOUR);
  return { valley: valley?.rows ?? [], summit: summit?.rows ?? [], observedUntilMs, ...(cloudBase ? { cloudBase } : {}) };
}

/** The pixels of a satellite answer: base64 text, or an array of bytes. */
function satellitePixels(rgba: unknown): Uint8Array | null {
  if (typeof rgba === 'string') {
    try { return base64ToBytes(rgba); } catch { return null; }
  }
  if (rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray) return new Uint8Array(rgba);
  if (Array.isArray(rgba) && rgba.every((v) => typeof v === 'number')) return Uint8Array.from(rgba as number[]);
  return null;
}

/** The data an accepted answer brings, by source. */
type AnswerData =
  | { id: 'radar'; series: RadarSeries }
  | { id: 'weather-valley' | 'weather-summit'; rows: StationRows }
  | { id: 'cloud-base'; readings: NonNullable<LiveState['cloudBase']> }
  | { id: 'satellite'; hint: SatHint }
  | { id: 'facilities' | 'parking'; items: StatusItem[] };

/**
 * What parseAnswer made of one answer: the data to hold with its time (`dataMs`) and a summary, or why it was not
 * used (`refused`: the parser refused it, so a resort page's items are unknown until one is accepted; false: the
 * answer could not be judged). `received`: `dataMs` is the time the answer arrived on the device clock (a resort page,
 * the cloud base, forecast rows only, a picture without a time), not a time the data carries. Holds no state;
 * applyAnswer records it.
 */
export type ParsedAnswer = (AnswerData & { ok: true; summary: string; dataMs: number; received?: true })
  | { id: SourceId; ok: false; reason: string; refused: boolean };

/**
 * Reads an answer, without the state: parsed JSON for the radar and the weather, text for the cloud base and the
 * resort pages, `{ rgba, cols, rows, timeMs? }` for the satellite (`rgba` as base64 or bytes, `timeMs` the picture's
 * time when the server named it; without it the picture counts as stale). `receivedMs` is when the answer arrived: the
 * time of a resort page and of the cloud base. Asynchronous (the radar's frames are inflated); never rejects. Hand
 * the result to applyAnswer with the state as it is then.
 */
export async function parseAnswer(id: SourceId, body: unknown, receivedMs: number): Promise<ParsedAnswer> {
  if (!isValidTime(receivedMs)) return { id, ok: false, reason: 'the time the answer arrived is not valid', refused: false };
  try {
    return await parse(id, body, receivedMs);
  } catch (e) {
    return { id, ok: false, reason: `unreadable answer (${String((e as Error)?.message ?? e).slice(0, 100)})`, refused: true };
  }
}

const NOT_A_MASK = 'not a usable cloud mask (night, wrong size or not the mask colours)';

async function parse(id: SourceId, body: unknown, nowMs: number): Promise<ParsedAnswer> {
  const no = (reason: string): ParsedAnswer => ({ id, ok: false, reason, refused: true });
  switch (id) {
    case 'radar': {
      const r = await decodeRadar(body);
      if (!r.ok) return no(r.reason);
      const s = r.series;
      return {
        id, ok: true, dataMs: s.analysisMs, series: s,
        summary: `${s.frames.length} frames, analysis ${iso(s.analysisMs)}, max ${s.maxRate.toFixed(1)} mm/h`,
      };
    }
    case 'weather-valley': case 'weather-summit': {
      const rows = stationRows(body);
      if (typeof rows === 'string') return no(rows);
      // Forecast rows only (the station has stopped reporting): as old as the answer, and taken only into a state
      // that holds no observations (see isOlder).
      if (forecastOnly(rows)) return { id, ok: true, dataMs: nowMs, received: true, summary: `${rows.rows.length} rows, forecast only`, rows };
      return { id, ok: true, dataMs: rows.lastObservedMs, summary: `${rows.rows.length} rows, observed until ${iso(rows.lastObservedMs)}`, rows };
    }
    case 'cloud-base': {
      if (typeof body !== 'string' || !body.includes('height_of_base_of_lowest_cloud_above_station')) {
        return no('not the DWD observation file (no cloud-base column)');
      }
      const readings = parseCloudBaseCsv(body);
      return { id, ok: true, dataMs: nowMs, received: true, summary: `${readings.length} cloud-base readings`, readings };
    }
    case 'satellite': {
      if (typeof body !== 'object' || body === null) return no('not a picture');
      const b = body as { rgba?: unknown; cols?: unknown; rows?: unknown; timeMs?: unknown };
      const px = satellitePixels(b.rgba);
      const timed = typeof b.timeMs === 'number' && isValidTime(b.timeMs);
      const timeMs = timed ? (b.timeMs as number) : nowMs;
      if (!px || typeof b.cols !== 'number' || typeof b.rows !== 'number') return no('not a picture');
      // a picture of unknown time is taken as of its arrival: applyAnswer checks the sun then, in the engine's clock
      const hint = satelliteHint(px, b.cols, b.rows, timeMs, timed ? sunAt(timeMs - HOUR / 2).elevation : Infinity);
      if (!hint) return no(NOT_A_MASK);
      // A picture of unknown time may be hours old: it is kept as stale, and a stale picture is not shown.
      return {
        id, ok: true, dataMs: timed ? timeMs : nowMs - SOURCES.satellite.staleMs - 1, ...(timed ? {} : { received: true as const }),
        summary: timed ? `cloud mask of ${iso(timeMs)}` : 'cloud mask of unknown time', hint,
      };
    }
    case 'facilities': case 'parking': {
      if (typeof body !== 'string') return no('the page is not text');
      const r = id === 'facilities' ? parseFacilities(body) : parseParking(body);
      if (!r.ok) return no(r.reason);
      return {
        id, ok: true, dataMs: nowMs, received: true, items: r.items,
        summary: r.counters.map((c) => `${c.area}/${c.group} ${c.open}/${c.total}`).join(', '),
      };
    }
  }
}

/**
 * Whether an accepted answer holds older data than the state holds (a cached or late radar or weather answer), at
 * `nowMs`, `dataMs` its time (both in the engine's clock). Forecast rows only are older than observations held while
 * those are not gone (past the source's goneMs: a station that stopped reporting does not leave the weather
 * unavailable for good), and than forecast rows only that arrived later.
 */
function isOlder(state: LiveState, p: AnswerData, dataMs: number, nowMs: number): boolean {
  if (p.id === 'radar') return state.radar !== null && p.series.analysisMs < state.radar.analysisMs;
  if (p.id === 'weather-valley' || p.id === 'weather-summit') {
    const held = p.id === 'weather-valley' ? state.valley : state.summit;
    if (held === null || !forecastOnly(p.rows)) return held !== null && p.rows.lastObservedMs < held.lastObservedMs;
    if (!forecastOnly(held)) return partAge(state, p.id, nowMs).state !== 'gone';
    const heldMs = state.sources[p.id].dataMs;
    return heldMs !== null && dataMs < heldMs;
  }
  return false;
}

/** The state with an accepted answer's data held. */
function hold(st: LiveState, p: AnswerData, nowMs: number): LiveState {
  switch (p.id) {
    case 'radar': return { ...st, radar: p.series, radarPrevious: isAnalysisFresh(st.radar, nowMs) ? st.radar : null, radarAcceptedMs: nowMs };
    case 'weather-valley': return withSky({ ...st, valley: p.rows }, st, nowMs);
    case 'weather-summit': return withSky({ ...st, summit: p.rows }, st, nowMs);
    case 'cloud-base': return withSky({ ...st, cloudBase: p.readings }, st, nowMs);
    case 'satellite': return { ...st, satellite: p.hint };
    case 'facilities': return { ...st, facilities: p.items };
    case 'parking': return { ...st, parking: p.items };
  }
}

/** Weight (0..1) of what is newest against what it replaced, `acceptedMs` ago; 1 when the clock moved back. */
function fadeWeight(acceptedMs: number | null, nowMs: number): number {
  if (acceptedMs === null || !(nowMs >= acceptedMs)) return 1;
  return Math.min(1, (nowMs - acceptedMs) / LIVE.fadeMs);
}

const drawable = (inp: SkyInputs | null): inp is SkyInputs => inp !== null && inp.valley.length > 0 && inp.summit.length > 0;

/** The sky drawn at `nowMs`: the state's, or its pending sky once that has started (faded in from the state's). */
function skyView(state: LiveState, nowMs: number): Pick<LiveState, 'skyInputs' | 'driftOffset' | 'skyFading' | 'skyAcceptedMs'> {
  const p = state.skyPending;
  if (p && state.skyInputs && nowMs >= p.startMs) {
    return {
      skyInputs: p.inputs, driftOffset: p.offset, skyAcceptedMs: p.startMs,
      skyFading: [{ inputs: state.skyInputs, offset: state.driftOffset, share: 1 }],
    };
  }
  return { skyInputs: state.skyInputs, driftOffset: state.driftOffset, skyFading: state.skyFading, skyAcceptedMs: state.skyAcceptedMs };
}

/** The offsets that make `inputs`' drift at `tMs` equal to the blend of `fading` (shares adding up to 1). */
function continueDrift(fading: readonly FadingSky[], inputs: SkyInputs, tMs: number): { valley: XZ; summit: XZ } {
  const keep = (which: 'valley' | 'summit', h: number): XZ => {
    let x = 0, z = 0;
    for (const f of fading) {
      const d = driftAt(f.inputs, h, tMs);
      x += f.share * (d.x + f.offset[which].x);
      z += f.share * (d.z + f.offset[which].z);
    }
    const d = driftAt(inputs, h, tMs);
    return { x: x - d.x, z: z - d.z };
  };
  return { valley: keep('valley', VALLEY.elev), summit: keep('summit', SUMMIT.elev) };
}

/**
 * New sky inputs from the stations and cloud base held. What was drawn is faded out: the sky it replaces (with what
 * was itself still fading out), each with its own drift offset; the new sky's offsets are set so that its drift at
 * `nowMs` is the drift that was drawn, so drift is continuous through the fade. When LIVE.maxFadingSkies are already
 * fading, the new sky waits as `skyPending` until the fade in progress is complete, replacing any sky already waiting
 * (which was never drawn). While the sky before lacked a station, or was not shown (a station's report gone), nothing
 * was drawn: nothing fades, and the offsets start again from 0.
 */
function withSky(next: LiveState, before: LiveState, nowMs: number): LiveState {
  const skyInputs = buildSkyInputs(next.valley, next.summit, next.cloudBase);
  const view = skyView(before, nowMs);
  const old = view.skyInputs;
  const wasShown = shown(partAge(before, 'weather-valley', nowMs)) && shown(partAge(before, 'weather-summit', nowMs));
  if (!drawable(old) || !wasShown || !skyInputs) {
    const zero = { valley: { x: 0, z: 0 }, summit: { x: 0, z: 0 } };
    return { ...next, skyInputs, skyFading: [], skyAcceptedMs: null, skyPending: null, driftOffset: drawable(old) && wasShown ? view.driftOffset : zero };
  }
  const w = view.skyFading.length > 0 ? fadeWeight(view.skyAcceptedMs, nowMs) : 1;
  let fading: FadingSky[] = [{ inputs: old, offset: view.driftOffset, share: w }];
  if (w < 1) for (const f of view.skyFading) fading.push({ ...f, share: f.share * (1 - w) });
  fading = fading.filter((f) => f.share > 0);
  if (fading.length > LIVE.maxFadingSkies && view.skyAcceptedMs !== null) {
    const startMs = view.skyAcceptedMs + LIVE.fadeMs;
    return {
      ...next, ...view, skyInputs: old,
      skyPending: { inputs: skyInputs, startMs, offset: continueDrift([{ inputs: old, offset: view.driftOffset, share: 1 }], skyInputs, startMs) },
    };
  }
  const total = fading.reduce((sum, f) => sum + f.share, 0);
  fading = fading.map((f) => ({ ...f, share: f.share / total }));
  return {
    ...next, skyInputs, skyFading: fading, skyAcceptedMs: nowMs, skyPending: null, driftOffset: continueDrift(fading, skyInputs, nowMs),
  };
}

/**
 * Records an answer parseAnswer has read, at `nowMs`, in the state as it is now: synchronous, so that answers, `started`
 * and `reject` arriving in any order are all kept (apply each to the state the one before returned). A refused
 * answer is a failure that keeps the previous data but marks the source `refused`: a resort page's items are then
 * unknown until a page is accepted. A radar or weather answer with older data than the state holds (a cached or late
 * answer, or forecast rows only while observations are held) leaves the data as it is and counts as a success for the
 * schedule. `serverMs`, optional: the server's time of the answer (`Date` plus `Age`, from a response not served from
 * a cache). Once two answers' times in a row differ from the device clock alike (withServerTime), the engine's clock
 * is the servers' time (liveNow) and the snapshot carries NOTICES.clockDiffers. A refused or older answer's time
 * counts only as the second of two. `deviceNowMs`: the device clock. At a time that is not valid nothing is recorded:
 * the state is returned as it is.
 */
export function applyAnswer(state: LiveState, parsed: ParsedAnswer, deviceNowMs: number, serverMs?: number): LiveState {
  if (!isValidTime(deviceNowMs)) return state;
  state = takePutRight(state, deviceNowMs);
  // now, and a received `dataMs` (of the device clock), in the engine's clock: before and after the server time
  const inClock = (s: LiveState): { nowMs: number; dataMs: number } | null => {
    if (!parsed.ok) return null;
    const nowMs = liveNow(s, deviceNowMs);
    return { nowMs, dataMs: parsed.received ? parsed.dataMs + nowMs - deviceNowMs : parsed.dataMs };
  };
  const before = inClock(state);
  const accepted = parsed.ok && before !== null && !isOlder(state, parsed, before.dataMs, before.nowMs);
  state = withServerTime(state, deviceNowMs, serverMs, SOURCES[parsed.id].host, accepted);
  const nowMs = liveNow(state, deviceNowMs);
  state = settleClock(state, nowMs);
  const id = parsed.id;
  if (!parsed.ok) return failed(state, id, parsed.reason, nowMs, parsed.refused || state.sources[id].refused);
  const st = state.sources[id];
  const dataMs = (inClock(state) as { dataMs: number }).dataMs;
  let p: AnswerData = parsed;
  if (p.id === 'satellite' && parsed.received) {
    // a picture of unknown time, as of its arrival in the engine's clock: refused when the sun was too low then
    const timeMs = p.hint.timeMs + nowMs - deviceNowMs;
    if (!(sunAt(timeMs - HOUR / 2).elevation >= SKY.satMinSunRad)) return failed(state, id, NOT_A_MASK, nowMs, true);
    p = { ...p, hint: { ...p.hint, timeMs } };
  }
  if (isOlder(state, parsed, dataMs, nowMs)) {
    const kept: SourceStatus = { ...st, lastOkMs: nowMs, lastTryMs: nowMs, failures: 0, lastError: '', inFlightSinceMs: null };
    return { ...state, revision: state.revision + 1, sources: { ...state.sources, [id]: kept } };
  }
  const next = hold(state, p, nowMs);
  const status: SourceStatus = {
    lastOkMs: nowMs, lastTryMs: nowMs, failures: 0, lastError: '', summary: parsed.summary, dataMs,
    stamped: parsed.received === true, refused: false, inFlightSinceMs: null, clockMoved: false,
  };
  return { ...next, revision: state.revision + 1, sources: { ...next.sources, [id]: status } };
}

// ---------------------------------------------------------------------------------------------------- snapshot

/**
 * How a part stands, for what the controls say of it:
 *   ok           shown, and fresh;
 *   old          past its stale limit, its age known (a resort page's items are then unknown);
 *   refused      a resort page whose last answer could not be read: its items are unknown, however young the last good one;
 *   unavailable  too old to show, or tried and never arrived;
 *   clock        held, but the device clock moved or differs so that its age is not known;
 *   waiting      not asked for yet, or the first answer still on its way.
 */
export type PartNow = 'ok' | 'old' | 'refused' | 'unavailable' | 'clock' | 'waiting';

export interface PartAge { ageMs: number; state: 'fresh' | 'stale' | 'gone' | 'never'; now: PartNow; credit: string }

export interface LiveSnapshot {
  /** The time of the snapshot in the engine's clock (liveNow): the servers' time while the device clock is known to
   *  differ. Pass times in this clock to the sampler. */
  nowMs: number;
  radar: RadarSeries | null; sky: SkyState | null; satellite: SatHint | null;
  /** Lifts, pistes and the rest; every state `unknown` once the page is stale, and at once when the last page was
   *  refused (until one is accepted). */
  status: StatusItem[] | null;
  /** Car parks as the page lists them (one named under two areas is listed twice); `unknown` as `status`. */
  parking: StatusItem[] | null;
  /** Whether the user has the resort status switched on (ShowOptions). */
  statusEnabled: boolean;
  /** For the busyness estimate only, never to be drawn (`status` is what may be shown): the items of the last lift
   *  page accepted, how old it is, and whether it is unavailable now (the last answer refused, or the device clock
   *  moved so that its age is not sure). null when the status is switched off or no page is held. */
  lastStatus: { items: StatusItem[]; ageMs: number; unavailable: boolean } | null;
  ages: Record<SourceId, PartAge>;
  notices: string[];              // plain sentences for the UI, most important first, at most 3
  credits: string[];              // credits of every part that is shown
  /** The radar series being faded out and the weight of `radar` (1: only `radar`), see LIVE.fadeMs. */
  radarPrevious: RadarSeries | null; radarWeight: number;
  /** For the sampler: the sky's inputs (null when the sky is not shown) and the drift offsets; the skies being faded
   *  out (empty when none) and the weight of `skyInputs` against them (1: only `skyInputs`), see LIVE.fadeMs. `sky`
   *  is `skyInputs`' alone. */
  skyInputs: SkyInputs | null; driftOffset: { valley: XZ; summit: XZ };
  skyFading: FadingSky[]; skyWeight: number;
  /** Diagnostics only, never used to change the picture. See radarStationCheck. */
  diagnostics: { radarStationMismatch: boolean | null; radarStationNote: string };
}

/** What the user has switched on; parts switched off are neither shown nor mentioned. Always passed: there is no
 *  default (a JavaScript caller that leaves it out is shown neither). */
export interface ShowOptions {
  statusEnabled: boolean; satelliteEnabled: boolean;
  /** The sources the switched-on layers use: only these have notices (the cloud base has one only when it is among
   *  them). Left out: every other source's. */
  uses?: ReadonlySet<SourceId>;
}
const SHOW_NOTHING: ShowOptions = Object.freeze({ statusEnabled: false, satelliteEnabled: false });

/**
 * Age of a part at `nowMs` of the engine's clock (liveNow). Data timed more than LIVE.clockAheadMs after that, and
 * all data while the clock is seen to have moved back (`clockBack`, before settleClock has run), is stale, its age the
 * time it is ahead by.
 */
function heldAge(state: LiveState, id: SourceId, nowMs: number, clockBack: boolean): Omit<PartAge, 'now'> {
  const src = SOURCES[id];
  const dataMs = state.sources[id].dataMs;
  const held = id === 'radar' ? state.radar : id === 'weather-valley' ? state.valley : id === 'weather-summit' ? state.summit
    : id === 'cloud-base' ? state.cloudBase : id === 'satellite' ? state.satellite : id === 'facilities' ? state.facilities : state.parking;
  if (held === null || dataMs === null || !isValidTime(nowMs)) return { ageMs: Infinity, state: 'never', credit: src.credit };
  // Data from the future: the clock moved back. How old it really is cannot be known; it is not fresh.
  if (clockBack || dataMs > nowMs + LIVE.clockAheadMs) return { ageMs: Math.abs(dataMs - nowMs), state: 'stale', credit: src.credit };
  const ageMs = Math.max(0, nowMs - dataMs);
  return { ageMs, state: ageMs <= src.staleMs ? 'fresh' : ageMs <= src.goneMs ? 'stale' : 'gone', credit: src.credit };
}

const shown = (a: Pick<PartAge, 'state'>): boolean => a.state === 'fresh' || a.state === 'stale';

/** "HH:MM" in Germany. */
function berlinClock(tMs: number): string {
  const m = berlinParts(tMs).minutes;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

const unknownStates = (items: StatusItem[]): StatusItem[] => items.map((it) => ({ ...it, state: 'unknown' }));

/** The age of a part (heldAge) and how it stands (PartNow). */
function partAge(state: LiveState, id: SourceId, nowMs: number, clockBack = false): PartAge {
  const a = heldAge(state, id, nowMs, clockBack), st = state.sources[id];
  const now: PartNow = a.state === 'gone' || (a.state === 'never' && st.failures > 0) ? 'unavailable'
    : a.state === 'never' ? 'waiting'
      : st.refused && (id === 'facilities' || id === 'parking') ? 'refused'
        : clockBack || st.clockMoved || (st.dataMs as number) > nowMs + LIVE.clockAheadMs ? 'clock'
          : a.state === 'fresh' ? 'ok' : 'old';
  return { ...a, now };
}

/**
 * Everything the app shows at `deviceNowMs` of the device clock: each part with its age (null when gone or never
 * arrived), notices and credits; its `nowMs` is the engine's clock then (liveNow). `options`: what the user has
 * switched on (required). Never throws.
 */
export function snapshot(state: LiveState, deviceNowMs: number, options: ShowOptions): LiveSnapshot {
  const c = inLiveClock(state, deviceNowMs);
  return snapshotAt(c.state, c.nowMs, options);
}

/** snapshot at `nowMs` of the engine's clock, of a state and time from inLiveClock. */
export function snapshotAt(state: LiveState, nowMs: number, options: ShowOptions): LiveSnapshot {
  const show = options ?? SHOW_NOTHING;
  const clockBack = isValidTime(nowMs) && clockMovedBack(state, nowMs);
  const ages = {} as Record<SourceId, PartAge>;
  for (const id of SOURCE_ORDER) ages[id] = partAge(state, id, nowMs, clockBack);

  const radar = shown(ages.radar) ? state.radar : null;
  const fade = radar && state.radarPrevious ? fadeWeight(state.radarAcceptedMs, nowMs) : 1;
  const radarPrevious = fade < 1 ? state.radarPrevious : null;

  const view = skyView(state, nowMs);
  const skyShown = shown(ages['weather-valley']) && shown(ages['weather-summit']) && view.skyInputs !== null;
  const skyInputs = skyShown ? view.skyInputs : null;
  let sky: SkyState | null = null;
  if (skyInputs && isValidTime(nowMs)) sky = skyAt(skyInputs, nowMs);
  const skyWeight = skyInputs && view.skyFading.length > 0 ? fadeWeight(view.skyAcceptedMs, nowMs) : 1;
  const skyFading = skyWeight < 1 ? view.skyFading : [];

  const satellite = show.satelliteEnabled && ages.satellite.state === 'fresh' && ages.satellite.ageMs <= LIVE.satelliteMaxAgeMs
    && isValidTime(nowMs) && sunAt(nowMs - HOUR / 2).elevation >= SKY.satMinSunRad ? state.satellite : null;

  const statusPart = (id: 'facilities' | 'parking'): StatusItem[] | null => {
    const items = state[id];
    if (!show.statusEnabled || !items || !shown(ages[id])) return null;
    return ages[id].state === 'fresh' && !state.sources[id].refused ? items : unknownStates(items);
  };
  const status = statusPart('facilities');
  const parking = statusPart('parking');

  // notices: unavailable parts first, then the clock, then old ones; within each, radar, weather, lifts, parking. A part
  // stale because of the device clock gets the one clock notice, not an age that would be wrong. Parts that no
  // switched-on layer uses are left out here, before the cut to LIVE.maxNotices.
  const uses = (id: SourceId): boolean => (show.uses ? show.uses.has(id) : id !== 'cloud-base') && (show.statusEnabled || (id !== 'facilities' && id !== 'parking'));
  const stands = (id: SourceId, now: PartNow): boolean => uses(id) && ages[id].now === now;
  // server times that differ from the device clock: the ages are right (counted in the servers' time), but the user
  // is told
  let clock = state.serverOffsetMs !== null && show.uses?.size !== 0;
  const gone: string[] = [], old: string[] = [];
  if (stands('radar', 'unavailable')) gone.push(NOTICES.radarUnavailable);
  else if (stands('radar', 'clock')) clock = true;
  else if (stands('radar', 'old')) old.push(`Rain radar is ${Math.floor(ages.radar.ageMs / MIN)} minutes old`);
  const stations: SourceId[] = ['weather-valley', 'weather-summit'];
  if (stations.some((id) => stands(id, 'unavailable'))) gone.push(NOTICES.weatherUnavailable);
  else if (stations.some((id) => stands(id, 'clock'))) clock = true;
  else if (stations.some((id) => stands(id, 'old'))) {
    // (of the old ones: a station that has not answered yet has no age)
    const ageMs = Math.max(...stations.filter((id) => stands(id, 'old')).map((id) => ages[id].ageMs));
    old.push(`Weather report is ${Math.floor(ageMs / HOUR)} hours old`);
  }
  for (const [id, what, none] of [['facilities', 'Lift status', NOTICES.liftsUnavailable], ['parking', 'Parking status', NOTICES.parkingUnavailable]] as const) {
    if (stands(id, 'unavailable') || stands(id, 'refused')) gone.push(none);
    else if (stands(id, 'clock')) clock = true;
    else if (stands(id, 'old')) old.push(`${what} as of ${berlinClock(state.sources[id].dataMs as number)}`);
  }
  if (stands('cloud-base', 'unavailable')) gone.push(NOTICES.cloudBaseUnavailable);
  else if (stands('cloud-base', 'clock')) clock = true;
  else if (stands('cloud-base', 'old')) old.push(`Cloud base is ${Math.floor(ages['cloud-base'].ageMs / MIN)} minutes old`);
  if (clock) gone.push(NOTICES.clockDiffers);
  const notices = [...gone, ...old].slice(0, LIVE.maxNotices);

  const fa = ages.facilities;
  const lastStatus = show.statusEnabled && state.facilities && fa.state !== 'never'
    ? { items: state.facilities, ageMs: fa.ageMs, unavailable: state.sources.facilities.refused || (shown(fa) && fa.now === 'clock') } : null;

  const credits: string[] = [];
  const credit = (c: string): void => { if (!credits.includes(c)) credits.push(c); };
  if (radar) credit(SOURCES.radar.credit);
  if (sky) {
    credit(SOURCES['weather-valley'].credit);
    if (shown(ages['cloud-base'])) credit(SOURCES['cloud-base'].credit);
  }
  if (satellite) credit(SOURCES.satellite.credit);
  if (status || parking) credit(SOURCES.facilities.credit);

  return {
    nowMs, radar, sky, satellite, status, parking, statusEnabled: show.statusEnabled, lastStatus, ages, notices, credits,
    radarPrevious, radarWeight: fade, skyInputs, driftOffset: view.driftOffset, skyFading, skyWeight,
    diagnostics: radarStationCheck(radar, shown(ages['weather-valley']) ? state.valley : null),
  };
}

// ---------------------------------------------------------------------------------------------------- radar vs station

const VALLEY_WORLD = lonLatToWorld(VALLEY.lon, VALLEY.lat);

/**
 * Self-check of the radar's scale and orientation against the valley station's rain gauge, for diagnostics only:
 * the newest observed station hour that the radar's measured frames cover (at least LIVE.mismatchMinFrames of its
 * twelve 5-minute frames) is compared with the radar cell over the station. A mismatch is the station reporting at
 * least LIVE.mismatchWetMm while the radar shows under LIVE.mismatchDryMm in the hour, or the reverse. null when there
 * is nothing to compare. Only the valley gauge is used: the summit's gauge catches little of wind-blown snow.
 */
export function radarStationCheck(radar: RadarSeries | null, valley: StationRows | null): LiveSnapshot['diagnostics'] {
  const none = { radarStationMismatch: null, radarStationNote: '' };
  if (!radar || !valley) return none;
  let best: { t: number; mm: number } | null = null;
  for (const r of valley.rows) {
    const t = Date.parse(r.timestamp);
    if (!(t < valley.forecastFromMs) || t > radar.analysisMs || typeof r.precipitation !== 'number') continue;
    if (!best || t > best.t) {
      let frames = 0;
      for (let i = 0; i < radar.timesMs.length; i++) if (radar.timesMs[i] > t - HOUR && radar.timesMs[i] <= t) frames++;
      if (frames >= LIVE.mismatchMinFrames) best = { t, mm: r.precipitation };
    }
  }
  if (!best) return none;
  let sum = 0, n = 0;
  for (let i = 0; i < radar.timesMs.length; i++) {
    const ft = radar.timesMs[i];
    if (ft > best.t - HOUR && ft <= best.t) { sum += rateAt(radar, VALLEY_WORLD.x, VALLEY_WORLD.z, ft); n++; }
  }
  const radarMm = sum / n;   // mean rate (mm/h) over the hour = mm in the hour
  const mismatch = (best.mm >= LIVE.mismatchWetMm && radarMm < LIVE.mismatchDryMm)
    || (radarMm >= LIVE.mismatchWetMm && best.mm < LIVE.mismatchDryMm);
  return {
    radarStationMismatch: mismatch,
    radarStationNote: `hour to ${iso(best.t)}: valley gauge ${best.mm.toFixed(1)} mm, radar ${radarMm.toFixed(1)} mm (${n} frames)`,
  };
}

