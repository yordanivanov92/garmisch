/**
 * The live engine: the one object the app talks to about live data. It says which source is due to be fetched (it
 * never fetches: the caller does, and hands the answer to `accept` or the error to `reject`), keeps the newest good
 * data of each source with its age, and answers "what is the weather, the status, the busyness at time t" in a form
 * the renderer can draw without jumps.
 *
 * Pure and deterministic: no clock, no network, no randomness. Every function takes `nowMs`; the same inputs give the
 * same outputs. A LiveState is treated as immutable: `accept` and `reject` return a new one.
 *
 * Calls and their cost:
 *   - `due`, `accept`, `reject`, `snapshot`, `busyness`: when something arrives, or about once a second. They
 *     allocate. Call `snapshot` at least once a second while the map is shown: the radar's cross-fade after a new
 *     series (LIVE.radarFadeMs) advances with the snapshot's `nowMs`.
 *   - A `LiveSampler` (createSampler) for every frame: `precipAt`, `precipFrame`, `cloudsAt`, `driftAtHeight`. They do
 *     not allocate in steady state. `precipAt` and `cloudsAt` return objects OWNED BY THE SAMPLER and overwritten by
 *     the next call: read them at once, never keep them. `cloudsAt` works out the two whole hours around `tMs` once per
 *     hour (that allocates, once).
 *
 * Honest by construction: a part that is too old is null ("gone"); an old part is kept with a notice ("stale"); lift
 * and parking states older than their stale limit are shown as `unknown`, never as the last known `open`; radar rain
 * outside the measured and forecast frames is "not available", never "dry".
 */
import { VALLEY, SUMMIT } from '../snow/params';
import { wetBulbAt } from '../snow/point';
import { sunAt } from '../snow/solar';
import { brightSkyUrl, rhFromDewPoint } from '../snow/weather';
import { berlinParts, estimate, type BusyEstimate, type BusyInputs } from './busyness';
import { lonLatToWorld } from './geo';
import { RADAR_BOX, RADAR_URL, decodeRadar, frameAt, isForecast, precipKind, rateAt, worldToCell, type RadarSeries } from './radar';
import { FACILITIES_URL, PARKING_URL, STATUS_CREDIT, normaliseName, parseFacilities, parseParking, type Area, type StatusItem } from './resort';
import {
  CLOUD_BASE_CREDIT, CLOUD_BASE_URL, SATELLITE_CREDIT, SKY, WEATHER_CREDIT, driftAt, parseCloudBaseCsv, satelliteHint,
  satelliteUrl, skyAt, trimSkyRows, type CloudLayer, type SatHint, type SkyInputs, type SkyRow, type SkyState,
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
   *  the sky now does not depend on where the rows start; 24 leaves room for a fetch that is half a day old. */
  weatherBeforeH: 24, weatherAfterH: 48,
  /** A new radar series is cross-faded in from the one it replaces over this long (ms of `nowMs`), so a refetch every
   *  5 minutes never makes rain cells pop in or out. */
  radarFadeMs: 90_000,
  /** A satellite picture older than this is not used (ms). The brief's stale limit for the satellite. */
  satelliteMaxAgeMs: 45 * MIN,
  /** Station vs radar check: a station hour of at least this (mm) against a radar hour under `mismatchDryMm`, or the
   *  reverse, is a mismatch. */
  mismatchWetMm: 0.5, mismatchDryMm: 0.05,
  /** ...when the radar has at least this many of the hour's twelve 5-minute frames. */
  mismatchMinFrames: 9,
  /** At most this many notices. Brief. */
  maxNotices: 3,
  /** A busyness level is shown only after it has lasted this long (ms of `nowMs`); see holdLevel. */
  levelHoldMs: 10 * MIN,
});

// ---------------------------------------------------------------------------------------------------- sources

export type SourceId = 'radar' | 'weather-valley' | 'weather-summit' | 'cloud-base' | 'satellite' | 'facilities' | 'parking';

/** Fetch order when several are due: rain first, then the weather the sky is built from, the resort, the hints. */
export const SOURCE_ORDER: readonly SourceId[] = Object.freeze(
  ['radar', 'weather-valley', 'weather-summit', 'facilities', 'parking', 'cloud-base', 'satellite'] as SourceId[]);

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const floorTo = (ms: number, step: number): number => Math.floor(ms / step) * step;
const weatherUrl = (dwd: string) => (nowMs: number): string => {
  const hour = floorTo(nowMs, HOUR);
  return brightSkyUrl(dwd, new Date(hour - LIVE.weatherBeforeH * HOUR), new Date(hour + LIVE.weatherAfterH * HOUR));
};

/**
 * What to fetch, how often (`everyMs` by day, `nightEveryMs` from 20:00 to 06:00 Berlin time; Infinity: never), when
 * the data counts as stale and as gone, whether the host needs a native request (no CORS header), and the credit.
 */
export const SOURCES: Readonly<Record<SourceId, { url: (nowMs: number) => string; everyMs: number; nightEveryMs: number;
  staleMs: number; goneMs: number; needsNative: boolean; credit: string }>> = Object.freeze({
  radar: {
    url: (nowMs: number) => {
      const t = floorTo(nowMs, RADAR_STEP_MS);
      return `${RADAR_URL}&date=${iso(t - LIVE.radarBeforeMs)}&last_date=${iso(t + LIVE.radarAfterMs)}`;
    },
    everyMs: 5 * MIN, nightEveryMs: 15 * MIN, staleMs: 20 * MIN, goneMs: 45 * MIN, needsNative: false, credit: WEATHER_CREDIT,
  },
  'weather-valley': { url: weatherUrl(VALLEY.dwd), everyMs: 20 * MIN, nightEveryMs: 60 * MIN, staleMs: 3 * HOUR, goneMs: 12 * HOUR,
    needsNative: false, credit: WEATHER_CREDIT },
  'weather-summit': { url: weatherUrl(SUMMIT.dwd), everyMs: 20 * MIN, nightEveryMs: 60 * MIN, staleMs: 3 * HOUR, goneMs: 12 * HOUR,
    needsNative: false, credit: WEATHER_CREDIT },
  'cloud-base': { url: () => CLOUD_BASE_URL, everyMs: 30 * MIN, nightEveryMs: 60 * MIN, staleMs: 90 * MIN, goneMs: 3 * HOUR,
    needsNative: true, credit: CLOUD_BASE_CREDIT },
  satellite: { url: () => satelliteUrl(), everyMs: 15 * MIN, nightEveryMs: Infinity, staleMs: 45 * MIN, goneMs: 2 * HOUR,
    needsNative: false, credit: SATELLITE_CREDIT },
  facilities: { url: () => FACILITIES_URL, everyMs: 5 * MIN, nightEveryMs: 60 * MIN, staleMs: 30 * MIN, goneMs: 6 * HOUR,
    needsNative: true, credit: STATUS_CREDIT },
  parking: { url: () => PARKING_URL, everyMs: 5 * MIN, nightEveryMs: 60 * MIN, staleMs: 30 * MIN, goneMs: 6 * HOUR,
    needsNative: true, credit: STATUS_CREDIT },
});

// ---------------------------------------------------------------------------------------------------- state

/** Version of LiveState and of saveLive's text; restoreLive refuses any other. */
export const LIVE_VERSION = 1;

export interface SourceStatus {
  /** Last answer that was accepted, last answer or error of any kind (null: none yet). */
  lastOkMs: number | null; lastTryMs: number | null;
  /** Failures since the last success. */
  failures: number;
  /** Why the last try failed ('' after a success), and what the last good answer held. */
  lastError: string; summary: string;
  /** Time of the data held (radar analysis, newest station observation, picture, page fetched), or null. */
  dataMs: number | null;
}

/** One station's rows as held: the time of the first forecast row (Infinity: none), the newest observation. */
export interface StationRows { rows: SkyRow[]; forecastFromMs: number; lastObservedMs: number }

export interface XZ { x: number; z: number }

export interface LiveState {
  version: typeof LIVE_VERSION;
  /** Goes up by one with every accept and reject, so the app can tell that something changed. */
  revision: number;
  sources: Record<SourceId, SourceStatus>;
  radar: RadarSeries | null;
  /** The series `radar` replaced, faded out over LIVE.radarFadeMs from `radarAcceptedMs`. Not saved. */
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
}

const newStatus = (): SourceStatus => ({ lastOkMs: null, lastTryMs: null, failures: 0, lastError: '', summary: '', dataMs: null });

export function emptyLive(): LiveState {
  const sources = {} as Record<SourceId, SourceStatus>;
  for (const id of SOURCE_ORDER) sources[id] = newStatus();
  return {
    version: LIVE_VERSION, revision: 0, sources, radar: null, radarPrevious: null, radarAcceptedMs: null,
    valley: null, summit: null, cloudBase: null, satellite: null, facilities: null, parking: null,
    driftOffset: { valley: { x: 0, z: 0 }, summit: { x: 0, z: 0 } }, skyInputs: null,
  };
}

// ---------------------------------------------------------------------------------------------------- schedule

/** True from 20:00 to 06:00 in Germany (Europe/Berlin, summer time included). */
export function isNight(nowMs: number): boolean {
  const m = berlinParts(nowMs).minutes;
  return m >= LIVE.nightFromMin || m < LIVE.nightToMin;
}

const backoff = (failures: number): number => LIVE.backoffMs[Math.min(failures, LIVE.backoffMs.length) - 1];
/** Number of the radar slot (5 minutes starting 4 minutes after each 5-minute mark) holding tMs. */
const radarSlot = (tMs: number): number => Math.floor((tMs - LIVE.radarOffsetMs) / RADAR_STEP_MS);

/**
 * The sources to fetch now, in SOURCE_ORDER. A source is due when it has never been tried, or when its interval
 * (night or day) has passed since its last success (for the radar: when a new slot 4 minutes past a 5-minute mark
 * has begun), and in either case its back-off after failures has passed since its last try. Nothing is due in the
 * background, the resort pages only with `statusEnabled`, the satellite only with `satelliteEnabled` and never at
 * night. The caller keeps at most one request per source in flight.
 */
export function due(state: LiveState, nowMs: number, opts: { foreground: boolean; statusEnabled: boolean; satelliteEnabled: boolean }): SourceId[] {
  if (!opts.foreground || !Number.isFinite(nowMs)) return [];
  const night = isNight(nowMs);
  const out: SourceId[] = [];
  for (const id of SOURCE_ORDER) {
    if ((id === 'facilities' || id === 'parking') && !opts.statusEnabled) continue;
    if (id === 'satellite' && !opts.satelliteEnabled) continue;
    const src = SOURCES[id];
    const st = state.sources[id];
    const every = night ? src.nightEveryMs : src.everyMs;
    if (!Number.isFinite(every)) continue;
    if (st.lastTryMs === null) { out.push(id); continue; }
    if (st.failures > 0 && nowMs - st.lastTryMs < backoff(st.failures)) continue;
    if (st.lastOkMs === null) { out.push(id); continue; }
    const intervalPassed = id === 'radar'
      ? radarSlot(nowMs) - radarSlot(st.lastOkMs) >= every / RADAR_STEP_MS
      : nowMs - st.lastOkMs >= every;
    if (intervalPassed) out.push(id);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------- accept / reject

/** Records a failed try (network error, HTTP error, an answer the parser refused). The data held is kept. */
export function reject(state: LiveState, id: SourceId, error: string, nowMs: number): LiveState {
  const st = state.sources[id];
  const status: SourceStatus = { ...st, lastTryMs: nowMs, failures: st.failures + 1, lastError: String(error).slice(0, 200) };
  return { ...state, revision: state.revision + 1, sources: { ...state.sources, [id]: status } };
}

const isAnalysisFresh = (s: RadarSeries | null, nowMs: number): boolean =>
  s !== null && nowMs - s.analysisMs <= SOURCES.radar.goneMs;

/** The station's rows from a Bright Sky /weather answer, or the reason it is refused. */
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
  if (!Number.isFinite(lastObservedMs)) return 'no observed rows in the answer';
  return { rows: parsed.rows, forecastFromMs: parsed.forecastFromMs, lastObservedMs };
}

/** The sky's inputs from what is held, or null when no station is held. */
function buildSkyInputs(valley: StationRows | null, summit: StationRows | null, cloudBase: LiveState['cloudBase']): SkyInputs | null {
  if (!valley && !summit) return null;
  let observedUntilMs = Infinity, last = -Infinity;
  for (const s of [valley, summit]) {
    if (!s) continue;
    observedUntilMs = Math.min(observedUntilMs, s.forecastFromMs);
    for (const r of s.rows) last = Math.max(last, Date.parse(r.timestamp));
  }
  observedUntilMs = Math.min(observedUntilMs, last + HOUR);
  return { valley: valley?.rows ?? [], summit: summit?.rows ?? [], observedUntilMs, ...(cloudBase ? { cloudBase } : {}) };
}

/**
 * The offsets that keep drift(nowMs) where it was when the sky's inputs change from `before` to `after`. While
 * `before` lacked a station there was no sky to draw and nothing to keep: the offsets start again from 0.
 */
function carryDrift(offset: LiveState['driftOffset'], before: SkyInputs | null, after: SkyInputs | null, nowMs: number): LiveState['driftOffset'] {
  if (!before || before.valley.length === 0 || before.summit.length === 0) return { valley: { x: 0, z: 0 }, summit: { x: 0, z: 0 } };
  if (!after || !Number.isFinite(nowMs)) return offset;
  const keep = (o: XZ, h: number): XZ => {
    const a = driftAt(before, h, nowMs), b = driftAt(after, h, nowMs);
    return { x: o.x + a.x - b.x, z: o.z + a.z - b.z };
  };
  return { valley: keep(offset.valley, VALLEY.elev), summit: keep(offset.summit, SUMMIT.elev) };
}

function base64ToBytes(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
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

type Parsed = { ok: true; apply: (s: LiveState) => LiveState; summary: string; dataMs: number } | { ok: false; reason: string };

async function parse(id: SourceId, body: unknown, nowMs: number): Promise<Parsed> {
  switch (id) {
    case 'radar': {
      const r = await decodeRadar(body);
      if (!r.ok) return { ok: false, reason: r.reason };
      const s = r.series;
      return {
        ok: true, dataMs: s.analysisMs,
        summary: `${s.frames.length} frames, analysis ${iso(s.analysisMs)}, max ${s.maxRate.toFixed(1)} mm/h`,
        apply: (st) => ({ ...st, radar: s, radarPrevious: isAnalysisFresh(st.radar, nowMs) ? st.radar : null, radarAcceptedMs: nowMs }),
      };
    }
    case 'weather-valley': case 'weather-summit': {
      const rows = stationRows(body);
      if (typeof rows === 'string') return { ok: false, reason: rows };
      const which = id === 'weather-valley' ? 'valley' : 'summit';
      return {
        ok: true, dataMs: rows.lastObservedMs, summary: `${rows.rows.length} rows, observed until ${iso(rows.lastObservedMs)}`,
        apply: (st) => withSky({ ...st, [which]: rows }, st, nowMs),
      };
    }
    case 'cloud-base': {
      if (typeof body !== 'string' || !body.includes('height_of_base_of_lowest_cloud_above_station')) {
        return { ok: false, reason: 'not the DWD observation file (no cloud-base column)' };
      }
      const readings = parseCloudBaseCsv(body);
      return { ok: true, dataMs: nowMs, summary: `${readings.length} cloud-base readings`, apply: (st) => withSky({ ...st, cloudBase: readings }, st, nowMs) };
    }
    case 'satellite': {
      if (typeof body !== 'object' || body === null) return { ok: false, reason: 'not a picture' };
      const b = body as { rgba?: unknown; cols?: unknown; rows?: unknown; timeMs?: unknown };
      const px = satellitePixels(b.rgba);
      const timeMs = typeof b.timeMs === 'number' && Number.isFinite(b.timeMs) ? b.timeMs : nowMs;
      if (!px || typeof b.cols !== 'number' || typeof b.rows !== 'number') return { ok: false, reason: 'not a picture' };
      const hint = satelliteHint(px, b.cols, b.rows, timeMs, sunAt(timeMs - HOUR / 2).elevation);
      if (!hint) return { ok: false, reason: 'not a usable cloud mask (night, wrong size or not the mask colours)' };
      return { ok: true, dataMs: timeMs, summary: `cloud mask of ${iso(timeMs)}`, apply: (st) => ({ ...st, satellite: hint }) };
    }
    case 'facilities': case 'parking': {
      if (typeof body !== 'string') return { ok: false, reason: 'the page is not text' };
      const r = id === 'facilities' ? parseFacilities(body) : parseParking(body);
      if (!r.ok) return { ok: false, reason: r.reason };
      const items = r.items;
      return {
        ok: true, dataMs: nowMs, summary: r.counters.map((c) => `${c.area}/${c.group} ${c.open}/${c.total}`).join(', '),
        apply: (st) => ({ ...st, [id]: items }),
      };
    }
  }
}

function withSky(next: LiveState, before: LiveState, nowMs: number): LiveState {
  const skyInputs = buildSkyInputs(next.valley, next.summit, next.cloudBase);
  return { ...next, skyInputs, driftOffset: carryDrift(before.driftOffset, before.skyInputs, skyInputs, nowMs) };
}

/**
 * Runs the source's parser on an answer: parsed JSON for the radar and the weather, text for the cloud base and the
 * resort pages, `{ rgba, cols, rows, timeMs? }` for the satellite (`rgba` as base64 or bytes, `timeMs` the picture's
 * time when the server named it, else the time of the fetch is assumed). A refusal is a failure (`reject`) and
 * keeps the previous data. Never throws.
 */
export async function accept(state: LiveState, id: SourceId, body: unknown, nowMs: number): Promise<LiveState> {
  let p: Parsed;
  try {
    p = await parse(id, body, nowMs);
  } catch (e) {
    p = { ok: false, reason: `unreadable answer (${String((e as Error)?.message ?? e).slice(0, 100)})` };
  }
  if (!p.ok) return reject(state, id, p.reason, nowMs);
  const next = p.apply(state);
  const status: SourceStatus = { lastOkMs: nowMs, lastTryMs: nowMs, failures: 0, lastError: '', summary: p.summary, dataMs: p.dataMs };
  return { ...next, revision: state.revision + 1, sources: { ...next.sources, [id]: status } };
}

// ---------------------------------------------------------------------------------------------------- snapshot

export interface PartAge { ageMs: number; state: 'fresh' | 'stale' | 'gone' | 'never'; credit: string }

export interface LiveSnapshot {
  nowMs: number;
  radar: RadarSeries | null; sky: SkyState | null; satellite: SatHint | null;
  /** Lifts, pistes and the rest; every state `unknown` once the page is stale. */
  status: StatusItem[] | null;
  /** Car parks as the page lists them (one named under two areas is listed twice); `unknown` once stale. */
  parking: StatusItem[] | null;
  ages: Record<SourceId, PartAge>;
  notices: string[];              // plain sentences for the UI, most important first, at most 3
  credits: string[];              // credits of every part that is shown
  /** The radar series being faded out and the weight of `radar` (1: only `radar`), see LIVE.radarFadeMs. */
  radarPrevious: RadarSeries | null; radarWeight: number;
  /** For the sampler: the sky's inputs (null when the sky is not shown) and the drift offsets. */
  skyInputs: SkyInputs | null; driftOffset: { valley: XZ; summit: XZ };
  /** Diagnostics only, never used to change the picture. See radarStationCheck. */
  diagnostics: { radarStationMismatch: boolean | null; radarStationNote: string };
}

/** What the user has switched on; parts switched off are neither shown nor mentioned. Default: everything on. */
export interface ShowOptions { statusEnabled: boolean; satelliteEnabled: boolean }

function partAge(state: LiveState, id: SourceId, nowMs: number): PartAge {
  const src = SOURCES[id];
  const dataMs = state.sources[id].dataMs;
  const held = id === 'radar' ? state.radar : id === 'weather-valley' ? state.valley : id === 'weather-summit' ? state.summit
    : id === 'cloud-base' ? state.cloudBase : id === 'satellite' ? state.satellite : id === 'facilities' ? state.facilities : state.parking;
  if (held === null || dataMs === null || !Number.isFinite(nowMs)) return { ageMs: Infinity, state: 'never', credit: src.credit };
  const ageMs = Math.max(0, nowMs - dataMs);
  return { ageMs, state: ageMs <= src.staleMs ? 'fresh' : ageMs <= src.goneMs ? 'stale' : 'gone', credit: src.credit };
}

const shown = (a: PartAge): boolean => a.state === 'fresh' || a.state === 'stale';

/** "HH:MM" in Germany. */
function berlinClock(tMs: number): string {
  const m = berlinParts(tMs).minutes;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

const unknownStates = (items: StatusItem[]): StatusItem[] => items.map((it) => ({ ...it, state: 'unknown' }));

/** A part that is gone, or that was tried and never arrived. */
const unavailable = (state: LiveState, id: SourceId, a: PartAge): boolean =>
  a.state === 'gone' || (a.state === 'never' && state.sources[id].failures > 0);

/**
 * Everything the app shows at `nowMs`: each part with its age (null when gone or never arrived), notices and credits.
 * Never throws.
 */
export function snapshot(state: LiveState, nowMs: number, show: ShowOptions = { statusEnabled: true, satelliteEnabled: true }): LiveSnapshot {
  const ages = {} as Record<SourceId, PartAge>;
  for (const id of SOURCE_ORDER) ages[id] = partAge(state, id, nowMs);

  const radar = shown(ages.radar) ? state.radar : null;
  const fade = radar && state.radarPrevious && state.radarAcceptedMs !== null
    ? Math.min(1, Math.max(0, (nowMs - state.radarAcceptedMs) / LIVE.radarFadeMs)) : 1;
  const radarPrevious = fade < 1 ? state.radarPrevious : null;

  const skyShown = shown(ages['weather-valley']) && shown(ages['weather-summit']) && state.skyInputs !== null;
  const skyInputs = skyShown ? state.skyInputs : null;
  let sky: SkyState | null = null;
  if (skyInputs && Number.isFinite(nowMs)) sky = skyAt(skyInputs, nowMs);

  const satellite = show.satelliteEnabled && ages.satellite.state === 'fresh' && ages.satellite.ageMs <= LIVE.satelliteMaxAgeMs
    && Number.isFinite(nowMs) && sunAt(nowMs - HOUR / 2).elevation >= SKY.satMinSunRad ? state.satellite : null;

  const statusPart = (id: 'facilities' | 'parking'): StatusItem[] | null => {
    const items = state[id];
    if (!show.statusEnabled || !items || !shown(ages[id])) return null;
    return ages[id].state === 'fresh' ? items : unknownStates(items);
  };
  const status = statusPart('facilities');
  const parking = statusPart('parking');

  // notices: unavailable parts first, then old ones; within each, radar, weather, lifts, parking
  const gone: string[] = [], old: string[] = [];
  if (unavailable(state, 'radar', ages.radar)) gone.push('Rain radar unavailable');
  else if (ages.radar.state === 'stale') old.push(`Rain radar is ${Math.floor(ages.radar.ageMs / MIN)} minutes old`);
  const stations: SourceId[] = ['weather-valley', 'weather-summit'];
  if (stations.some((id) => unavailable(state, id, ages[id]))) gone.push('Weather report unavailable');
  else if (stations.some((id) => ages[id].state === 'stale')) {
    old.push(`Weather report is ${Math.floor(Math.max(ages['weather-valley'].ageMs, ages['weather-summit'].ageMs) / HOUR)} hours old`);
  }
  if (show.statusEnabled) {
    for (const [id, what] of [['facilities', 'Lift status'], ['parking', 'Parking status']] as const) {
      if (unavailable(state, id, ages[id])) gone.push(`${what} unavailable`);
      else if (ages[id].state === 'stale') old.push(`${what} as of ${berlinClock(state.sources[id].dataMs as number)}`);
    }
  }
  const notices = [...gone, ...old].slice(0, LIVE.maxNotices);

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
    nowMs, radar, sky, satellite, status, parking, ages, notices, credits,
    radarPrevious, radarWeight: fade, skyInputs, driftOffset: state.driftOffset,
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

// ---------------------------------------------------------------------------------------------------- per-frame sampler

/** Precipitation at a place and time. `available` false: no radar data there or then; the rate is then 0 but means
 *  "not known", never "dry". */
export interface PrecipSample { available: boolean; rateMmH: number; forecast: boolean }

/** One cloud layer now, with its kind as weights (they add up to 1): a deck turning from fog into stratus between two
 *  hours carries both, so the renderer can blend instead of switching at the half hour. */
export interface CloudSlot { baseM: number; topM: number; cover: number; fog: number; low: number; mid: number; high: number }

export interface CloudsNow {
  /** False when the sky is not shown (a station's report missing or gone): `count` is then 0. */
  available: boolean;
  timeMs: number;
  /** Layers in `layers[0..count)`, ordered by base. Overlapping layers (one fading out while another fades in)
   *  add in density: draw them additively. */
  count: number;
  layers: CloudSlot[];
  valleyCover: number; summitCover: number;
  /** 0..1, blended between the hours (where SkyState switches at the half hour). */
  summitInCloud: number; seaOfFog: number;
  visibilityValleyM: number; visibilitySummitM: number;
  windValley: XZ; windSummit: XZ;
  /** How far the air at the valley and at the summit station has moved (m, world axes), continuous in time and across
   *  refetches of the weather: offset cloud textures by it. Any height: driftAtHeight. */
  driftValley: XZ; driftSummit: XZ;
  amountSource: 'observed' | 'forecast';
}

export interface LiveSampler {
  /** Rate at world (x, z) at tMs, the newest radar cross-faded with the one it replaced. Reused object. */
  precipAt(snap: LiveSnapshot, x: number, z: number, tMs: number): PrecipSample;
  /** Rates at every radar cell centre (RADAR_BOX rows × cols, north row first) into `out`; false (and zeros) when not
   *  available at tMs. */
  precipFrame(snap: LiveSnapshot, tMs: number, out: Float32Array): boolean;
  /** The cloud layers, wind and drift at tMs. Reused object. Equal to skyAt's layers (kind aside). */
  cloudsAt(snap: LiveSnapshot, tMs: number): CloudsNow;
}

const KINDS: readonly CloudLayer['kind'][] = ['fog', 'low', 'mid', 'high'];
const MAX_SLOTS = SKY.maxLayersBetweenHours;
const heightShare = (h: number): number => Math.min(1, Math.max(0, (h - VALLEY.elev) / (SUMMIT.elev - VALLEY.elev)));

/** Drift at `heightM` from a CloudsNow, into `out` (returned). */
export function driftAtHeight(c: CloudsNow, heightM: number, out: XZ): XZ {
  const f = heightShare(heightM);
  out.x = c.driftValley.x + (c.driftSummit.x - c.driftValley.x) * f;
  out.z = c.driftValley.z + (c.driftSummit.z - c.driftValley.z) * f;
  return out;
}

/** The hour grid skyAt uses for a set of inputs: first whole hour and number of hours. */
const GRIDS = new WeakMap<SkyInputs, { t0: number; n: number }>();
function grid(inp: SkyInputs): { t0: number; n: number } {
  let g = GRIDS.get(inp);
  if (g) return g;
  let lo = Infinity, hi = -Infinity;
  for (const r of [...inp.valley, ...inp.summit]) {
    const t = Math.floor(Date.parse(r.timestamp) / HOUR) * HOUR;
    if (!Number.isFinite(t)) continue;
    lo = Math.min(lo, t); hi = Math.max(hi, t);
  }
  g = Number.isFinite(lo) ? { t0: lo, n: (hi - lo) / HOUR + 1 } : { t0: 0, n: 0 };
  GRIDS.set(inp, g);
  return g;
}

/** Matching of the layers of two whole hours, as sky.ts's blendLayers does it, kept as numbers per slot. */
interface Plan {
  inp: SkyInputs | null; i: number; held: boolean; tA: number;
  n: number;
  base0: Float64Array; base1: Float64Array; top0: Float64Array; top1: Float64Array; cov0: Float64Array; cov1: Float64Array;
  kind0: Int8Array; kind1: Int8Array;
  A: SkyState | null; B: SkyState | null;
  driftV: XZ; driftS: XZ;
}

const sameDeck = (a: CloudLayer['kind'], b: CloudLayer['kind']): boolean =>
  a === b || (a === 'fog' && b === 'low') || (a === 'low' && b === 'fog');

function makePlan(p: Plan, inp: SkyInputs, i: number, held: boolean): void {
  const g = grid(inp);
  const tA = g.t0 + i * HOUR;
  const A = skyAt(inp, tA);
  const B = held ? A : skyAt(inp, tA + HOUR);
  const la = A.layers, lb = held ? [] : B.layers;
  let n = 0;
  const put = (p0: CloudLayer, p1: CloudLayer, c0: number, c1: number): void => {
    if (n >= MAX_SLOTS) return;
    p.base0[n] = p0.baseM; p.base1[n] = p1.baseM; p.top0[n] = p0.topM; p.top1[n] = p1.topM;
    p.cov0[n] = c0; p.cov1[n] = c1; p.kind0[n] = KINDS.indexOf(p0.kind); p.kind1[n] = KINDS.indexOf(p1.kind);
    n++;
  };
  const used = new Set<number>();
  for (const a of la) {
    if (held) { put(a, a, a.cover, a.cover); continue; }
    const close = (q: CloudLayer): boolean =>
      Math.abs(q.baseM - a.baseM) <= SKY.crossfadeJumpM && Math.abs(q.topM - a.topM) <= SKY.crossfadeJumpM;
    let j = lb.findIndex((q, k) => !used.has(k) && q.kind === a.kind && close(q));
    if (j < 0) j = lb.findIndex((q, k) => !used.has(k) && sameDeck(a.kind, q.kind) && close(q));
    if (j < 0) { put(a, a, a.cover, 0); continue; }
    used.add(j);
    put(a, lb[j], a.cover, lb[j].cover);
  }
  lb.forEach((q, k) => { if (!used.has(k)) put(q, q, 0, q.cover); });
  p.inp = inp; p.i = i; p.held = held; p.tA = tA; p.n = n; p.A = A; p.B = B;
  p.driftV = driftAt(inp, VALLEY.elev, tA);
  p.driftS = driftAt(inp, SUMMIT.elev, tA);
}

const emptyClouds = (): CloudsNow => ({
  available: false, timeMs: 0, count: 0,
  layers: Array.from({ length: MAX_SLOTS }, () => ({ baseM: 0, topM: 0, cover: 0, fog: 0, low: 0, mid: 0, high: 0 })),
  valleyCover: 0, summitCover: 0, summitInCloud: 0, seaOfFog: 0, visibilityValleyM: 0, visibilitySummitM: 0,
  windValley: { x: 0, z: 0 }, windSummit: { x: 0, z: 0 }, driftValley: { x: 0, z: 0 }, driftSummit: { x: 0, z: 0 },
  amountSource: 'forecast',
});

/** A sampler for the per-frame questions. Keep one per renderer; its answers are reused objects. */
export function createSampler(): LiveSampler {
  const sample: PrecipSample = { available: false, rateMmH: 0, forecast: false };
  let scratch = new Float32Array(RADAR_BOX.rows * RADAR_BOX.cols);
  const clouds = emptyClouds();
  const plan: Plan = {
    inp: null, i: -1, held: false, tA: 0, n: 0,
    base0: new Float64Array(MAX_SLOTS), base1: new Float64Array(MAX_SLOTS), top0: new Float64Array(MAX_SLOTS),
    top1: new Float64Array(MAX_SLOTS), cov0: new Float64Array(MAX_SLOTS), cov1: new Float64Array(MAX_SLOTS),
    kind0: new Int8Array(MAX_SLOTS), kind1: new Int8Array(MAX_SLOTS), A: null, B: null,
    driftV: { x: 0, z: 0 }, driftS: { x: 0, z: 0 },
  };
  const vals = { base: new Float64Array(MAX_SLOTS), top: new Float64Array(MAX_SLOTS), cov: new Float64Array(MAX_SLOTS) };
  const taken = new Uint8Array(MAX_SLOTS);

  /** Whether series s has data at (col, row, tMs): inside the box and within its frames. */
  const covers = (s: RadarSeries, x: number, z: number, tMs: number): boolean => {
    if (!(tMs >= s.timesMs[0] && tMs <= s.timesMs[s.timesMs.length - 1])) return false;
    const c = worldToCell(x, z);
    return c.col >= -0.5 && c.col <= RADAR_BOX.cols - 0.5 && c.row >= -0.5 && c.row <= RADAR_BOX.rows - 0.5;
  };

  return {
    precipAt(snap, x, z, tMs) {
      const s = snap.radar, p = snap.radarPrevious;
      const hasNew = s !== null && covers(s, x, z, tMs);
      const hasOld = p !== null && covers(p, x, z, tMs);
      sample.available = hasNew || hasOld;
      if (!sample.available) { sample.rateMmH = 0; sample.forecast = false; return sample; }
      const w = hasNew && hasOld ? snap.radarWeight : hasNew ? 1 : 0;
      const a = hasNew ? rateAt(s as RadarSeries, x, z, tMs) : 0;
      const b = hasOld ? rateAt(p as RadarSeries, x, z, tMs) : 0;
      sample.rateMmH = w * a + (1 - w) * b;
      sample.forecast = isForecast((hasNew ? s : p) as RadarSeries, tMs);
      return sample;
    },
    precipFrame(snap, tMs, out) {
      const s = snap.radar, p = snap.radarPrevious;
      const inSpan = (q: RadarSeries | null): q is RadarSeries =>
        q !== null && tMs >= q.timesMs[0] && tMs <= q.timesMs[q.timesMs.length - 1];
      const hasNew = inSpan(s), hasOld = inSpan(p);
      if (!hasNew && !hasOld) { out.fill(0); return false; }
      if (hasNew) frameAt(s, tMs, out);
      if (!hasOld) return true;
      if (!hasNew) { frameAt(p, tMs, out); return true; }
      if (scratch.length !== out.length) scratch = new Float32Array(out.length);
      frameAt(p, tMs, scratch);
      const w = snap.radarWeight;
      for (let k = 0; k < out.length; k++) out[k] = w * out[k] + (1 - w) * scratch[k];
      return true;
    },
    cloudsAt(snap, tMs) {
      const inp = snap.skyInputs;
      clouds.timeMs = tMs;
      const g = inp ? grid(inp) : null;
      if (!inp || !g || g.n === 0 || !Number.isFinite(tMs)) {
        clouds.available = false; clouds.count = 0;
        return clouds;
      }
      clouds.available = true;
      const x = (tMs - g.t0) / HOUR;
      const i = !(x > 0) ? 0 : x >= g.n - 1 ? g.n - 1 : Math.floor(x);
      const held = !(x > 0) || x >= g.n - 1;
      if (plan.inp !== inp || plan.i !== i || plan.held !== held) makePlan(plan, inp, i, held);
      const A = plan.A as SkyState, B = plan.B as SkyState;
      const a = held ? 0 : (tMs - plan.tA) / HOUR;            // as skyAt: the fraction from the hour itself
      // layers, then ordered by base (then top) without allocating
      let n = 0;
      for (let k = 0; k < plan.n; k++) {
        const cov = lerpA(plan.cov0[k], plan.cov1[k], a);
        vals.base[k] = lerpA(plan.base0[k], plan.base1[k], a);
        vals.top[k] = lerpA(plan.top0[k], plan.top1[k], a);
        vals.cov[k] = cov;
        taken[k] = cov > 0 ? 0 : 1;
        if (cov > 0) n++;
      }
      for (let o = 0; o < n; o++) {
        let m = -1;
        for (let k = 0; k < plan.n; k++) {
          if (taken[k]) continue;
          if (m < 0 || vals.base[k] < vals.base[m] || (vals.base[k] === vals.base[m] && vals.top[k] < vals.top[m])) m = k;
        }
        taken[m] = 1;
        const l = clouds.layers[o];
        l.baseM = vals.base[m]; l.topM = vals.top[m]; l.cover = vals.cov[m];
        l.fog = 0; l.low = 0; l.mid = 0; l.high = 0;
        const k0 = plan.kind0[m], k1 = plan.kind1[m];
        // a fading layer is entirely its own kind; a matched pair moves from A's kind to B's
        const w1 = plan.cov0[m] === 0 ? 1 : plan.cov1[m] === 0 ? 0 : a;
        addKind(l, k0, 1 - w1);
        addKind(l, k1, w1);
      }
      clouds.count = n;
      clouds.valleyCover = lerpA(A.valleyCover, B.valleyCover, a);
      clouds.summitCover = lerpA(A.summitCover, B.summitCover, a);
      clouds.summitInCloud = lerpA(A.summitInCloud ? 1 : 0, B.summitInCloud ? 1 : 0, a);
      clouds.seaOfFog = lerpA(A.seaOfFog ? 1 : 0, B.seaOfFog ? 1 : 0, a);
      clouds.visibilityValleyM = lerpA(A.visibilityValleyM, B.visibilityValleyM, a);
      clouds.visibilitySummitM = lerpA(A.visibilitySummitM, B.visibilitySummitM, a);
      clouds.windValley.x = lerpA(A.windValley.x, B.windValley.x, a); clouds.windValley.z = lerpA(A.windValley.z, B.windValley.z, a);
      clouds.windSummit.x = lerpA(A.windSummit.x, B.windSummit.x, a); clouds.windSummit.z = lerpA(A.windSummit.z, B.windSummit.z, a);
      // drift: driftAt's integral of the piecewise-linear wind, from the plan's hour on (held: straight on), plus offset
      const f = held ? x - i : a;
      integrate(plan.driftV, A.windValley, B.windValley, snap.driftOffset.valley, f, clouds.driftValley);
      integrate(plan.driftS, A.windSummit, B.windSummit, snap.driftOffset.summit, f, clouds.driftSummit);
      clouds.amountSource = tMs < inp.observedUntilMs ? 'observed' : 'forecast';
      return clouds;
    },
  };
}

const lerpA = (u: number, v: number, a: number): number => u + (v - u) * a;

/** driftAt's integral of the piecewise-linear wind p → q over the fraction f of an hour from c, plus the offset. */
function integrate(c: XZ, p: XZ, q: XZ, off: XZ, f: number, out: XZ): void {
  const k = HOUR / 1000;
  out.x = c.x + k * (f * p.x + ((f * f) / 2) * (q.x - p.x)) + off.x;
  out.z = c.z + k * (f * p.z + ((f * f) / 2) * (q.z - p.z)) + off.z;
}

function addKind(l: CloudSlot, kind: number, w: number): void {
  if (kind === 0) l.fog += w; else if (kind === 1) l.low += w; else if (kind === 2) l.mid += w; else l.high += w;
}

// ---------------------------------------------------------------------------------------------------- busyness

/**
 * Where each area's weather is read for the estimate: a point (lon/lat, degrees) on its skiing and the middle height
 * of its pistes (m). Judgment, from the map: Zugspitzplatt; Kreuzeck–Hausberg; Wank.
 */
export const AREA_PLACES: Readonly<Record<Area, { lonDeg: number; latDeg: number; midHeightM: number }>> = Object.freeze({
  zugspitze: { lonDeg: 10.99, latDeg: 47.409, midHeightM: 2400 },
  'garmisch-classic': { lonDeg: 11.075, latDeg: 47.455, midHeightM: 1400 },
  wank: { lonDeg: 11.14, latDeg: 47.505, midHeightM: 1350 },
});

export interface AreaContext {
  area: Area;
  /** New snow in the last 24 h at the area's middle height, from the snow model (cm); NaN if unknown. */
  freshSnowCm: number;
  /** Which area a car park belongs to, by its normalised name (normaliseName), from the map's features. A car park
   *  the page lists under two areas counts once, for this area; without an entry, for the first area it is listed under. */
  carParkAreas?: Readonly<Record<string, Area>>;
}

/** Value of a numeric row field at tMs, linear between the nearest rows either side that have it (within 3 h). */
function rowValueAt(rows: SkyRow[], key: 'temperature' | 'dew_point' | 'relative_humidity', tMs: number): number {
  let lo: { t: number; v: number } | null = null, hi: { t: number; v: number } | null = null;
  for (const r of rows) {
    const v = r[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const t = Date.parse(r.timestamp);
    if (t <= tMs && (!lo || t > lo.t)) lo = { t, v };
    if (t >= tMs && (!hi || t < hi.t)) hi = { t, v };
  }
  if (lo && hi) return hi.t === lo.t ? lo.v : lo.v + ((hi.v - lo.v) * (tMs - lo.t)) / (hi.t - lo.t);
  const one = lo ?? hi;
  return one && Math.abs(one.t - tMs) <= 3 * HOUR ? one.v : NaN;
}

/** Whether a lift's hours ("HH:MM–HH:MM", or '' for none given) hold the local minute. */
function withinHours(hours: string, minutes: number): boolean {
  const m = /^(\d{2}):(\d{2})–(\d{2}):(\d{2})$/.exec(hours);
  if (!m) return true;
  return minutes >= Number(m[1]) * 60 + Number(m[2]) && minutes < Number(m[3]) * 60 + Number(m[4]);
}

const isOpen = (s: StatusItem['state']): boolean => s === 'open' || s === 'limited';

/**
 * The estimate's inputs for one area at the snapshot's time. Unknown things are passed as unknown (NaN, or total 0),
 * never guessed: lift and piste counts only from a fresh page and only over items whose state is known; car parks
 * only while the area is running (some lift open now, within its hours), because the page reports car parks "belegt"
 * at night as well, where it means "not available" rather than "full"; each car park once (AreaContext.carParkAreas).
 */
export function busyInputs(snap: LiveSnapshot, ctx: AreaContext): BusyInputs & { pistesOpen?: number; pistesTotal?: number } {
  const { area } = ctx;
  const t = snap.nowMs;
  const minutes = Number.isFinite(t) ? berlinParts(t).minutes : NaN;
  const known = (group: StatusItem['group']): StatusItem[] =>
    (snap.status ?? []).filter((it) => it.area === area && it.group === group && it.state !== 'unknown');
  const lifts = known('lifts');
  const pistes = known('slopes');
  const running = lifts.some((l) => isOpen(l.state) && withinHours(l.hours, minutes));

  // car parks: one per name, for the area it belongs to
  let parkingFull = 0, parkingTotal = 0;
  if (snap.parking && running) {
    const seen = new Set<string>();
    for (const it of snap.parking) {
      const key = normaliseName(it.name);
      if (seen.has(key)) continue;
      seen.add(key);
      const owner = ctx.carParkAreas?.[key] ?? it.area;
      const mine = snap.parking.find((p) => normaliseName(p.name) === key && p.area === owner) ?? it;
      if (owner !== area || mine.state === 'unknown') continue;
      parkingTotal++;
      if (mine.state === 'closed') parkingFull++;
    }
  }

  // weather at the area's middle height, now
  const place = AREA_PLACES[area];
  const h = place.midHeightM;
  const share = heightShare(h);
  const sky = snap.sky;
  const valleyRows = snap.skyInputs?.valley ?? [], summitRows = snap.skyInputs?.summit ?? [];
  const tempAt = (rows: SkyRow[]): number => rowValueAt(rows, 'temperature', t);
  const rhAt = (rows: SkyRow[]): number => {
    const rh = rowValueAt(rows, 'relative_humidity', t);
    if (Number.isFinite(rh)) return Math.min(1, Math.max(0, rh / 100));
    return rhFromDewPoint(tempAt(rows), rowValueAt(rows, 'dew_point', t));
  };
  const tempC = sky ? tempAt(valleyRows) + (tempAt(summitRows) - tempAt(valleyRows)) * share : NaN;
  const rh = sky ? rhAt(valleyRows) + (rhAt(summitRows) - rhAt(valleyRows)) * share : NaN;
  const w = lonLatToWorld(place.lonDeg, place.latDeg);
  const precip = createSampler().precipAt(snap, w.x, w.z, t);
  let rainMmH = NaN, snowMmH = NaN;
  if (precip.available && Number.isFinite(tempC) && Number.isFinite(rh)) {
    const split = precipKind(precip.rateMmH, wetBulbAt(tempC, rh, h));
    rainMmH = split.rain; snowMmH = split.snow;
  }
  const cloud = sky ? sky.valleyCover + (sky.summitCover - sky.valleyCover) * share : NaN;
  const windSummitMs = sky ? Math.hypot(sky.windSummit.x, sky.windSummit.z) : NaN;

  // forecast hours with cover < 0.3 from now to 16:00 local
  let sunnyHoursAhead = NaN;
  if (snap.skyInputs && sky && Number.isFinite(minutes)) {
    sunnyHoursAhead = 0;
    for (let k = 0; minutes + k * 60 < 16 * 60; k++) {
      const s = skyAt(snap.skyInputs, t + k * HOUR);
      if (s.valleyCover + (s.summitCover - s.valleyCover) * share < 0.3) sunnyHoursAhead++;
    }
  }

  const out: BusyInputs & { pistesOpen?: number; pistesTotal?: number } = {
    tMs: t, area,
    liftsOpen: lifts.filter((l) => isOpen(l.state)).length, liftsTotal: lifts.length,
    parkingFull, parkingTotal,
    cloud, rainMmH, snowMmH, windSummitMs, tempC,
    freshSnowCm: ctx.freshSnowCm, sunnyHoursAhead,
  };
  if (pistes.length > 0) { out.pistesOpen = pistes.filter((p) => isOpen(p.state)).length; out.pistesTotal = pistes.length; }
  return out;
}

/** The busyness estimate of one area at the snapshot's time (busyness.ts's `estimate` on busyInputs). */
export function busyness(snap: LiveSnapshot, ctx: AreaContext): BusyEstimate {
  return estimate(busyInputs(snap, ctx));
}

/** The level shown for an area, held so that a load hovering at a threshold does not flicker. */
export interface LevelHold { level: BusyEstimate['level']; pendingLevel: BusyEstimate['level']; pendingSinceMs: number }

/**
 * The level to show: the first value, and any change to or from 0 (closed), at once; any other change only once the
 * new level has lasted LIVE.levelHoldMs of `nowMs`. Pure: keep the returned hold and pass it back next time.
 */
export function holdLevel(prev: LevelHold | null, level: BusyEstimate['level'], nowMs: number): LevelHold {
  if (!prev || level === prev.level || level === 0 || prev.level === 0) return { level, pendingLevel: level, pendingSinceMs: nowMs };
  if (level !== prev.pendingLevel || !(nowMs >= prev.pendingSinceMs)) return { level: prev.level, pendingLevel: level, pendingSinceMs: nowMs };
  if (nowMs - prev.pendingSinceMs >= LIVE.levelHoldMs) return { level, pendingLevel: level, pendingSinceMs: nowMs };
  return prev;
}

// ---------------------------------------------------------------------------------------------------- save / restore

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function framesToBase64(f: Uint16Array): string {
  const b = new Uint8Array(f.length * 2);
  const v = new DataView(b.buffer);
  for (let i = 0; i < f.length; i++) v.setUint16(2 * i, f[i], true);
  return bytesToBase64(b);
}

const finiteOrNull = (x: number): number | null => (Number.isFinite(x) ? x : null);

/**
 * The state as JSON text (under 200 KB with every source held): radar frames as base64, rows, items and the hint as
 * they are held. Not kept: the radar series being faded out (a restored state starts with its fade complete), the raw
 * pages (never held), the sky's inputs (rebuilt).
 */
export function saveLive(state: LiveState): string {
  const r = state.radar;
  const station = (s: StationRows | null): unknown => s && { ...s, forecastFromMs: finiteOrNull(s.forecastFromMs) };
  return JSON.stringify({
    version: LIVE_VERSION, revision: state.revision, sources: state.sources,
    radar: r && {
      timesMs: Array.from(r.timesMs), analysisMs: r.analysisMs, maxRate: r.maxRate, motion: Array.from(r.motion),
      frames: r.frames.map(framesToBase64),
    },
    radarAcceptedMs: state.radarAcceptedMs,
    valley: station(state.valley), summit: station(state.summit), cloudBase: state.cloudBase,
    satellite: state.satellite && {
      cols: state.satellite.cols, rows: state.satellite.rows, timeMs: state.satellite.timeMs, cover: Array.from(state.satellite.cover),
    },
    facilities: state.facilities, parking: state.parking, driftOffset: state.driftOffset,
  });
}

class Unreadable extends Error {}
const need = (ok: boolean): void => { if (!ok) throw new Unreadable(); };
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const numOrNull = (x: unknown): number | null => { need(x === null || isNum(x)); return x as number | null; };
const xz = (x: unknown): XZ => { need(isObj(x) && isNum(x.x) && isNum(x.z)); const o = x as Record<string, number>; return { x: o.x, z: o.z }; };

const AREAS: readonly string[] = ['zugspitze', 'garmisch-classic', 'wank'];
const GROUPS: readonly string[] = ['lifts', 'slopes', 'infrastructure', 'parking'];
const STATES: readonly string[] = ['open', 'limited', 'closed', 'unknown'];

function restoreItems(x: unknown): StatusItem[] | null {
  if (x === null) return null;
  need(Array.isArray(x));
  return (x as unknown[]).map((it) => {
    need(isObj(it));
    const o = it as Record<string, unknown>;
    need(AREAS.includes(o.area as string) && GROUPS.includes(o.group as string) && STATES.includes(o.state as string));
    for (const k of ['name', 'type', 'hours', 'note', 'ref']) need(typeof o[k] === 'string');
    return { area: o.area, group: o.group, name: o.name, type: o.type, state: o.state, hours: o.hours, note: o.note, ref: o.ref } as StatusItem;
  });
}

function restoreStation(x: unknown): StationRows | null {
  if (x === null) return null;
  need(isObj(x));
  const o = x as Record<string, unknown>;
  const { rows } = trimSkyRows({ weather: o.rows });     // throws on a wrong shape
  const forecastFromMs = o.forecastFromMs === null ? Infinity : o.forecastFromMs;
  need((isNum(forecastFromMs) || forecastFromMs === Infinity) && isNum(o.lastObservedMs));
  return { rows, forecastFromMs: forecastFromMs as number, lastObservedMs: o.lastObservedMs as number };
}

function restoreRadar(x: unknown): RadarSeries | null {
  if (x === null) return null;
  need(isObj(x));
  const o = x as Record<string, unknown>;
  need(Array.isArray(o.timesMs) && Array.isArray(o.motion) && Array.isArray(o.frames) && isNum(o.analysisMs) && isNum(o.maxRate));
  const times = o.timesMs as unknown[], motion = o.motion as unknown[], frames = o.frames as unknown[];
  need(times.length >= 2 && frames.length === times.length && motion.length === 2 * (times.length - 1));
  need(times.every(isNum) && motion.every(isNum) && times.every((t, i) => i === 0 || (t as number) > (times[i - 1] as number)));
  const cells = RADAR_BOX.rows * RADAR_BOX.cols;
  return {
    timesMs: Float64Array.from(times as number[]),
    frames: frames.map((f) => {
      need(typeof f === 'string');
      const b = base64ToBytes(f as string);
      need(b.length === cells * 2);
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const out = new Uint16Array(cells);
      for (let i = 0; i < cells; i++) out[i] = v.getUint16(2 * i, true);
      return out;
    }),
    analysisMs: o.analysisMs as number, motion: Float32Array.from(motion as number[]), maxRate: o.maxRate as number,
  };
}

/** A state from saveLive's text; anything unreadable, or saved by another version, gives emptyLive(). */
export function restoreLive(text: string): LiveState {
  try {
    const j: unknown = JSON.parse(text);
    need(isObj(j));
    const o = j as Record<string, unknown>;
    need(o.version === LIVE_VERSION && isNum(o.revision) && isObj(o.sources));
    const sources = {} as Record<SourceId, SourceStatus>;
    for (const id of SOURCE_ORDER) {
      const s = (o.sources as Record<string, unknown>)[id];
      need(isObj(s));
      const q = s as Record<string, unknown>;
      need(isNum(q.failures) && q.failures >= 0 && typeof q.lastError === 'string' && typeof q.summary === 'string');
      sources[id] = {
        lastOkMs: numOrNull(q.lastOkMs), lastTryMs: numOrNull(q.lastTryMs), failures: q.failures as number,
        lastError: q.lastError as string, summary: q.summary as string, dataMs: numOrNull(q.dataMs),
      };
    }
    let satellite: SatHint | null = null;
    if (o.satellite !== null) {
      need(isObj(o.satellite));
      const s = o.satellite as Record<string, unknown>;
      need(isNum(s.cols) && isNum(s.rows) && isNum(s.timeMs) && Array.isArray(s.cover));
      const cover = s.cover as unknown[];
      need(cover.length === (s.cols as number) * (s.rows as number) && cover.every((v) => isNum(v) && v >= 0 && v <= 1));
      satellite = { cols: s.cols as number, rows: s.rows as number, cover: Float32Array.from(cover as number[]), timeMs: s.timeMs as number };
    }
    let cloudBase: LiveState['cloudBase'] = null;
    if (o.cloudBase !== null) {
      need(Array.isArray(o.cloudBase));
      cloudBase = (o.cloudBase as unknown[]).map((c) => {
        need(isObj(c) && isNum(c.timeMs) && isNum(c.aboveStationM));
        const q = c as Record<string, number>;
        return { timeMs: q.timeMs, aboveStationM: q.aboveStationM };
      });
    }
    need(isObj(o.driftOffset));
    const d = o.driftOffset as Record<string, unknown>;
    const valley = restoreStation(o.valley), summit = restoreStation(o.summit);
    const state: LiveState = {
      version: LIVE_VERSION, revision: o.revision as number, sources,
      radar: restoreRadar(o.radar), radarPrevious: null, radarAcceptedMs: numOrNull(o.radarAcceptedMs),
      valley, summit, cloudBase, satellite,
      facilities: restoreItems(o.facilities), parking: restoreItems(o.parking),
      driftOffset: { valley: xz(d.valley), summit: xz(d.summit) },
      skyInputs: buildSkyInputs(valley, summit, cloudBase),
    };
    return state;
  } catch {
    return emptyLive();
  }
}
