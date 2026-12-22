/**
 * The snow engine: the one object the app talks to. It holds the snowpack of every cell of a SnowGrid and, beside it,
 * a flat open point at each station's height (as tools/snow/validate.ts), advances both hour by hour with the observed
 * weather, corrects them by the measured snow depths, answers for the present and for forecast hours, and saves and
 * restores itself.
 *
 * Corrections. Every hour H with a reading of a correcting station in the hour ending at H, the engine advances to H and
 * takes each station's newest reading of that hour. A daily reading is always applied; an hourly one only when it
 * differs from its station point's depth by more than its deadband (P.deadbandMinCm, or P.deadbandShare of the depth if
 * more), otherwise it is quiet: counted, never applied.
 * Hourly depths are noisy, and correcting by that noise makes the snow jitter. When a station moves the snow in an hour
 * with quiet stations, each quiet station anchors its height at the model's own depth (factor 1, nothing added or
 * removed), so the correction between the stations is interpolated towards no change there, not towards the noise.
 *
 * Late readings. DWD publishes a daily reading about a day after the morning it describes, and an hourly reading can
 * come after its hour was computed. Such a reading is applied by re-running from a saved state before its hour, as long
 * as it is within its replay horizon (calibrate.ts replayHorizonH: P.correctMaxAgeDailyH for a daily station,
 * P.correctMaxAgeHourlyH for an hourly one) behind the computed hour; older ones are skipped and counted. Saved states:
 * - snapshots, at the season start and at 06 UTC each day, reaching back at least the daily horizon (4 or 5 of them);
 *   saved with the engine;
 * - hourly copies of the last `hourlyCopies` hours (default: the hourly horizon), in memory only, so a late hourly reading
 *   re-runs at most that many hours;
 * - for the hours of the hourly horizon, each station point's depth before that hour's correction, so a late quiet
 *   hourly reading for an hour in which nothing was applied is only counted, without any re-run. (In an hour that was
 *   applied, it adds an anchor, and the hour is re-run.)
 * Every state is the engine before its hour's correction. A re-run gives the same as having had every reading on time.
 *
 * The forcing. The engine computes only observed hours (Forcing.observedUntil), and keys the season on the forcing's
 * observed end, not on the device clock. A forcing whose observations end before the computed hour is nothing new: the
 * status says so (observedUntil before computedUntil) and its new readings wait, saved with the engine, for a forcing
 * that reaches the state. One that does not reach back to where a run must start throws ForcingRangeError (needFromMs).
 *
 * Snapshots and copies are kept compact: the piste layer only for the cells with piste (elsewhere it is always at its
 * defaults). `update` works on a copy of what it changes and replaces the engine's state only at the end, so a call that
 * throws leaves the engine as it was. All state is in typed arrays and fields of the engine.
 */
import { DataError } from '../data/load';
import { applyCorrection, correctionFor, newSnowRhoFrom, replayHorizonH } from './calibrate';
import { cellAt, flatPoint, type SnowGrid } from './grid';
import { advance, cloneState, newState, type SnowState } from './model';
import { STATIONS, type Reading } from './observations';
import { P, seasonStart } from './params';
import type { Cell } from './point';
import { POINT_ARRAYS, byTime, decodeParts, encodeCurrent, encodeSnapshot, FORMAT, gridFingerprint, type Frozen, type FrozenMeta,
  type HourRecord, type Saved, type SavedParts, type SavedSnapshot } from './persist';
import type { Forcing } from './weather';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The snow of every cell at one hour, in millimetres. */
export interface SnowFields {
  /** Epoch ms of the hour. */
  at: number; w: number; h: number;
  /**
   * Depth (mm), capped at 65535 (65.5 m); pisteDepthMm = depthMm where the cell has no piste. A groomed piste is denser
   * than the snow beside it, so its depth can read lower with as much snow: compare pistes by water content.
   */
  depthMm: Uint16Array; pisteDepthMm: Uint16Array;
  /**
   * Water content, snow water equivalent (mm of water = kg/m²), rounded, capped at 65535; pisteSweMm = sweMm where the
   * cell has no piste. The measure of how much snow there is: a piste never has less than the natural snow of its cell.
   */
  sweMm: Uint16Array; pisteSweMm: Uint16Array;
  /**
   * New-snow depth of the last 48 h (fresh SWE / P.freshShowRho × 1000), faded out below P.freshTraceToMm and 0 below
   * P.freshTraceFromMm.
   */
  freshMm: Uint16Array;
}

/**
 * The forcing does not reach back to the hour a run must start from (the computed hour, the saved state of a re-run, or
 * a new season's start): fetch it from `needFromMs` and update again. Nothing was changed.
 */
export class ForcingRangeError extends DataError {
  constructor(readonly needFromMs: number, startsAt: number) {
    super(`forcing does not reach back to ${new Date(needFromMs).toISOString()}: it starts at ${new Date(startsAt).toISOString()}`);
    this.name = 'ForcingRangeError';
  }
}

export interface SnowStatus {
  /** The hour the state is at: every observed hour before it is computed. */
  computedUntil: number;
  /**
   * The end of observations of the forcing last given (Forcing.observedUntil, to the whole hour). Before computedUntil
   * when that forcing was behind the state: nothing was computed from it, and its new readings wait (pendingReadings).
   */
  observedUntil: number;
  /** The newest reading of a correcting station at or before computedUntil; null if none this season. */
  lastReadingAt: number | null;
  /** The hour of the last correction that changed the state; null if none. */
  correctedAt: number | null;
  /** Hours of the season computed with a filled forcing value. */
  filledHours: number;
  /** Readings that arrived too late to be applied (see the module comment). */
  skippedReadings: number;
  /** Hourly readings within the deadband, not applied (see the module comment); older readings of a station in its hour are not counted. */
  quietReadings: number;
  /**
   * New readings given with a forcing that was behind the state, kept to be taken in (applied, counted or skipped) by
   * the next update whose forcing reaches computedUntil.
   */
  pendingReadings: number;
  /**
   * The stations of the snow card: Garmisch-Partenkirchen (its daily and hourly readings: the same place), Grainau-Eibsee
   * (a check station), Osterfelderkopf and Zugspitzplatt. measuredCm: the newest reading at or before computedUntil,
   * measuredAt: when it was read (epoch ms); modelCm: the station point's depth at computedUntil.
   */
  stations: { station: string; elev: number; measuredCm: number | null; measuredAt: number | null; modelCm: number }[];
}

export type { Saved, SavedParts, SavedSnapshot } from './persist';

export interface SnowEngineOptions {
  /**
   * Hours back for which a copy of the state is kept in memory (not saved), so a late hourly reading re-runs at most
   * this many hours: copies of the hours computedUntil − hourlyCopies … computedUntil. 0: none. Default: the hourly
   * replay horizon, P.correctMaxAgeHourlyH.
   */
  hourlyCopies?: number;
}

const CAP_MM = 65535;
/** The arrays of a SnowFields. */
const FIELD_ARRAYS = ['depthMm', 'pisteDepthMm', 'sweMm', 'pisteSweMm', 'freshMm'] as const;
/** Snapshots are taken at this hour of each day (UTC): the daily stations' morning reading, the one that arrives late. */
const SNAPSHOT_HOUR = 6 * HOUR;
/** The snapshots reach at least this far behind the computed hour: the daily replay horizon. */
const SNAPSHOT_REACH = P.correctMaxAgeDailyH * HOUR;
/** The station points' depths before correction are kept this far back: the hourly replay horizon. */
const RECORD_REACH = P.correctMaxAgeHourlyH * HOUR;
/** How far before a reading its station's earlier readings may be and still give the rise (calibrate.ts correctionFor). */
const RISE_REACH = Math.max(P.correctRiseGapDailyH, P.correctRiseGapHourlyH) * HOUR;

/** One point per station, in STATIONS order. */
const POINT_STATIONS = Object.keys(STATIONS);
const CORRECTING = new Set(POINT_STATIONS.filter((id) => STATIONS[id].use === 'correct'));
/** The snow card's stations and the stations whose readings count as theirs. */
const SHOWN: readonly { station: string; from: readonly string[] }[] = [
  { station: '01550', from: ['01550', '10963'] }, { station: '01734', from: ['01734'] },
  { station: 'Z917_', from: ['Z917_'] }, { station: 'Z914_', from: ['Z914_'] },
];
/** Readings of these stations are kept. */
const KEPT = new Set([...CORRECTING, ...SHOWN.flatMap((s) => s.from)]);

/** How far (ms) behind the computed hour a late reading of correcting station `station` is still applied. */
const horizon = (station: string): number => (replayHorizonH(station) ?? 0) * HOUR;
const isDaily = (station: string): boolean => STATIONS[station].kind === 'daily';
/** The deadband of an hourly reading of `cm` (P.deadbandMinCm). */
const band = (cm: number): number => Math.max(P.deadbandMinCm, P.deadbandShare * cm);

const floorHour = (ms: number): number => Math.floor(ms / HOUR) * HOUR;
/** The hour whose correction a reading at `ms` belongs to: the hour ending at or after it. */
const ceilHour = (ms: number): number => Math.ceil(ms / HOUR) * HOUR;
const isSnapshotHour = (ms: number): boolean => (((ms - SNAPSHOT_HOUR) % DAY) + DAY) % DAY === 0;
const iso = (ms: number): string => new Date(ms).toISOString();
const keyOf = (r: Reading): string => `${r.station}@${r.at}`;
const depthCm = (s: SnowState): number => (s.swe[0] > 0 ? (s.swe[0] / s.rho[0]) * 100 : 0);
const mm = (swe: number, rho: number): number => (swe > 0 ? Math.min(CAP_MM, Math.round((1000 * swe) / rho)) : 0);
const waterMm = (swe: number): number => (swe > 0 ? Math.min(CAP_MM, Math.round(swe)) : 0);

/** The state that is advanced and corrected. */
interface Core {
  /** The grid's snowpack; its hour is the core's hour. */
  s: SnowState;
  /** One 1 × 1 state per POINT_STATIONS entry, at the same hour. */
  points: SnowState[];
  /** Corrections are done for every hour up to and including this one (the core's hour, or the hour before it). */
  doneThrough: number;
  correctedAt: number | null;
  filledHours: number;
  quietReadings: number;
}

/** What update changes; it works on one of these and puts it in place at the end. */
interface Work { core: Core; snapshots: Frozen[]; copies: Frozen[]; records: HourRecord[] }

/** The forcing's values the model reads (not wind, solarS may be NaN). */
const FORCING_VALUES = ['tV', 'tS', 'rhV', 'rhS', 'precipV', 'cloudV', 'cloudS'] as const;

function cloneCore(c: Core): Core {
  return { s: cloneState(c.s), points: c.points.map(cloneState), doneThrough: c.doneThrough, correctedAt: c.correctedAt,
    filledHours: c.filledHours, quietReadings: c.quietReadings };
}

/** Throws DataError unless `f` is shaped as a Forcing: a whole-hour start, a count, an end of observations, full arrays. */
function checkForcing(f: Forcing): void {
  if (!(Number.isFinite(f.t0) && floorHour(f.t0) === f.t0 && Number.isInteger(f.n) && f.n >= 0 && Number.isFinite(f.observedUntil))) {
    throw new DataError(`forcing: start ${f.t0}, ${f.n} hours, observed until ${f.observedUntil}: expected a whole hour, a count and a time`);
  }
  for (const key of [...FORCING_VALUES, 'solarS', 'filled'] as const) {
    if (!(f[key].length >= f.n)) throw new DataError(`forcing: ${key} has ${f[key].length} hours, expected ${f.n}`);
  }
}

/** Throws DataError unless every value the model reads in the hours [from, to) of `f` is a number (precipitation ≥ 0). */
function checkForcingValues(f: Forcing, from: number, to: number): void {
  const a = Math.max(0, (from - f.t0) / HOUR);
  const b = Math.min(f.n, (to - f.t0) / HOUR);
  for (const key of FORCING_VALUES) {
    const x = f[key];
    for (let k = a; k < b; k++) {
      if (!Number.isFinite(x[k]) || (key === 'precipV' && x[k] < 0)) {
        throw new DataError(`forcing: ${key} is ${x[k]} in the hour ${iso(f.t0 + k * HOUR)}`);
      }
    }
  }
}

export class SnowEngine {
  private readonly grid: SnowGrid;
  private readonly pointGrids: SnowGrid[];
  /** The cells with piste, where the piste layer is kept in snapshots and saved. */
  private readonly pisteIdx: Uint32Array;
  private readonly fingerprint: string;
  private readonly hourlyCopies: number;
  private seasonStart = 0;
  private core!: Core;
  /** Ascending by hour; each the engine on arriving at its hour, before that hour's correction. */
  private snapshots: Frozen[] = [];
  /** Hourly copies, as snapshots; in memory only. */
  private copies: Frozen[] = [];
  /** Ascending by hour, for the hours of the hourly horizon. */
  private records: HourRecord[] = [];
  /** Every kept reading of the season, by station and time; `readings` the same, sorted by time and station. */
  private byKey = new Map<string, Reading>();
  private readings: Reading[] = [];
  /** Keys of the readings that were skipped: never applied, not even in a later re-run. */
  private skipped = new Set<string>();
  private observedUntil = 0;
  /** New readings given with a forcing that was behind the state (see SnowStatus.pendingReadings), by key. */
  private pending = new Map<string, Reading>();
  private fieldsCache: { core: Core; fields: SnowFields } | null = null;
  /** The id of each snapshot whose bytes save() has returned (or restore() was given). */
  private readonly savedIds = new WeakMap<Frozen, string>();

  /** An engine with no snow anywhere at `seasonStartMs` (a whole hour). */
  constructor(grid: SnowGrid, seasonStartMs: number, options: SnowEngineOptions = {}) {
    if (!(Number.isFinite(seasonStartMs) && floorHour(seasonStartMs) === seasonStartMs)) {
      throw new RangeError(`snow engine: season start ${seasonStartMs} is not a whole hour`);
    }
    const copies = options.hourlyCopies ?? P.correctMaxAgeHourlyH;
    if (!(Number.isInteger(copies) && copies >= 0)) throw new RangeError(`snow engine: hourlyCopies ${copies} is not a count`);
    this.grid = grid;
    this.hourlyCopies = copies;
    this.pointGrids = POINT_STATIONS.map((id) => flatPoint(STATIONS[id].elev));
    const idx: number[] = [];
    for (let i = 0; i < grid.w * grid.h; i++) if (grid.piste[i] > 0) idx.push(i);
    this.pisteIdx = Uint32Array.from(idx);
    this.fingerprint = gridFingerprint(grid);
    this.seasonStart = seasonStartMs;
    const work = this.emptyWork(seasonStartMs);
    this.core = work.core;
    this.snapshots = work.snapshots;
    this.observedUntil = seasonStartMs;
  }

  /** No snow at `start`; its state is the season's first snapshot. */
  private emptyWork(start: number): Work {
    const core: Core = { s: newState(this.grid, start), points: this.pointGrids.map((g) => newState(g, start)),
      doneThrough: start - HOUR, correctedAt: null, filledHours: 0, quietReadings: 0 };
    return { core, snapshots: [this.freeze(core)], copies: [], records: [] };
  }

  /**
   * Advances to the last observed hour at or before `nowMs` (never past the forcing's observed part, taken to the whole
   * hour), correcting at each hour with readings. `readings` may hold any readings (the caller's whole store, or only new
   * ones): those of other stations or of an earlier season are ignored, those already seen change nothing, and a new or
   * changed one for an hour already computed is applied as the module comment says.
   *
   * A new season starts (the state is reset to an empty one at its start) when the hour to compute to, the earlier of
   * `nowMs` and the forcing's observed end, is in a later season than the state: a device clock set ahead alone does not
   * reset anything.
   *
   * A forcing whose observations end before the hour computed already holds nothing new: nothing is computed, nothing is
   * thrown, the new readings wait for the next update (SnowStatus.pendingReadings), and the status shows the forcing's
   * end before computedUntil. Throws ForcingRangeError (a DataError, with `needFromMs`) when the forcing does not reach
   * back to the hour the run must start from (the stored hour, the saved state of a re-run, or the new season's start),
   * and DataError when the forcing is malformed or holds a value that is not a number in the hours to run. Whatever it
   * throws, the engine is left as it was.
   */
  update(forcing: Forcing, readings: Reading[], nowMs: number): SnowStatus {
    if (!Number.isFinite(nowMs)) throw new RangeError(`snow engine: now is ${nowMs}`);
    checkForcing(forcing);
    const observedEnd = Math.min(floorHour(forcing.observedUntil), forcing.t0 + forcing.n * HOUR);
    const season = seasonStart(new Date(Math.min(floorHour(nowMs), observedEnd))).getTime();
    const reset = season > this.seasonStart;
    const start = reset ? season : this.seasonStart;
    const base: Work = reset ? this.emptyWork(start)
      : { core: this.core, snapshots: this.snapshots, copies: this.copies, records: this.records };
    const known = reset ? new Map<string, Reading>() : this.byKey;
    const skipped = new Set(reset ? [] : this.skipped);
    const curHour = base.core.s.hour;
    const doneThrough = base.core.doneThrough;
    const given = this.pending.size > 0 ? [...this.pending.values(), ...readings] : readings;

    if (observedEnd < curHour) {
      // Nothing new: keep the new readings for an update with a forcing that reaches the state.
      const pending = new Map(this.pending);
      for (const r of readings) {
        if (!KEPT.has(r?.station) || !(Number.isFinite(r.at) && r.at >= start) || !(Number.isFinite(r.depthCm) && r.depthCm >= 0)) continue;
        if (known.get(keyOf(r))?.depthCm === r.depthCm) pending.delete(keyOf(r));
        else pending.set(keyOf(r), { station: r.station, elev: STATIONS[r.station].elev, at: r.at, depthCm: r.depthCm });
      }
      this.pending = pending;
      this.observedUntil = observedEnd;
      return this.status();
    }

    // New or changed readings (within the input the last one of a station and time wins).
    const incoming = new Map<string, Reading>();
    for (const r of given) {
      if (!KEPT.has(r?.station) || !(Number.isFinite(r.at) && r.at >= start) || !(Number.isFinite(r.depthCm) && r.depthCm >= 0)) continue;
      incoming.set(keyOf(r), { station: r.station, elev: STATIONS[r.station].elev, at: r.at, depthCm: r.depthCm });
    }
    const changed = [...incoming.values()].filter((r) => known.get(keyOf(r))?.depthCm !== r.depthCm).sort(byTime);
    const byKey = new Map(known);
    for (const r of changed) byKey.set(keyOf(r), r);
    const sorted = changed.length > 0 ? [...byKey.values()].sort(byTime) : (reset ? [] : this.readings);

    // Readings for an hour already corrected: skipped beyond their horizon, counted when they leave a quiet hour quiet,
    // otherwise applied by a re-run from the newest saved state at or before their hour.
    const quietAt: number[] = [];
    const quietKeys = new Set<string>();
    let rewindHour = Infinity;
    for (const r of changed) {
      const hour = ceilHour(r.at);
      if (!CORRECTING.has(r.station) || hour > doneThrough) continue;
      if (curHour - hour > horizon(r.station)) { skipped.add(keyOf(r)); continue; }
      if (this.staysQuiet(r, hour, base.records, known, byKey, skipped)) { quietAt.push(hour); quietKeys.add(keyOf(r)); continue; }
      rewindHour = Math.min(rewindHour, hour);
    }
    // A quiet reading counts in every state after its hour; a state at or before it counts it when re-run.
    let { core } = base;
    let { snapshots, copies } = base;
    if (quietAt.length > 0) {
      const bump = (f: Frozen): Frozen => {
        const k = quietAt.filter((h) => h < f.hour).length;
        return k === 0 ? f : { ...f, quietReadings: f.quietReadings + k };
      };
      const swap = new Map<Frozen, Frozen>();
      for (const f of [...snapshots, ...copies]) swap.set(f, bump(f));
      snapshots = snapshots.map((f) => swap.get(f) as Frozen);
      copies = copies.map((f) => swap.get(f) as Frozen);
      core = { ...core, quietReadings: core.quietReadings + quietAt.length };
    }
    let from = curHour;
    let source: Frozen | null = null;
    if (rewindHour < Infinity) {
      for (const f of [...snapshots, ...copies]) if (f.hour <= rewindHour && (!source || f.hour > source.hour)) source = f;
      if (!source) {
        // Nothing saved reaches back so far (at the season's start every hour is covered): skip what needed it.
        for (const r of changed) {
          const hour = ceilHour(r.at);
          if (CORRECTING.has(r.station) && hour <= doneThrough && !quietKeys.has(keyOf(r))) skipped.add(keyOf(r));
        }
      } else {
        from = source.hour;
      }
    }

    let target = Math.max(from, Math.min(floorHour(nowMs), observedEnd));
    if (source) target = Math.max(target, curHour);
    const run = source !== null || target > doneThrough;
    if (run && target > from) {
      if (forcing.t0 > from) throw new ForcingRangeError(from, forcing.t0);
      checkForcingValues(forcing, from, target);
    }

    // Everything is checked; the engine's state is replaced only once the run is done.
    if (run) {
      const keep = (f: Frozen) => !source || f.hour <= source.hour;
      const work: Work = {
        core: source ? this.thaw(source) : cloneCore(core),
        snapshots: snapshots.filter(keep), copies: copies.filter(keep),
        records: base.records.filter((r) => !source || r.hour < source.hour).map((r) => ({ ...r, depthCm: r.depthCm.slice() })),
      };
      this.run(work, forcing, target, sorted, skipped);
      ({ core, snapshots, copies } = work);
      this.records = work.records;
    } else {
      this.records = base.records;
    }
    if (reset) this.seasonStart = season;
    this.core = core;
    this.snapshots = snapshots;
    this.copies = copies;
    this.byKey = byKey;
    this.readings = sorted;
    this.skipped = skipped;
    this.pending = new Map();
    this.observedUntil = observedEnd;
    return this.status();
  }

  /**
   * Whether late hourly reading `r` (new, the only one of its station in its hour) leaves its hour `hour` quiet: the hour
   * was not applied, and `r` is within the band of its station point's depth before that hour's correction.
   */
  private staysQuiet(r: Reading, hour: number, records: HourRecord[], known: Map<string, Reading>, all: Map<string, Reading>,
    skipped: Set<string>): boolean {
    if (isDaily(r.station) || known.has(keyOf(r))) return false;
    const rec = records.find((x) => x.hour === hour);
    if (!rec || rec.applied) return false;
    for (const o of all.values()) {
      if (o.station === r.station && o.at !== r.at && ceilHour(o.at) === hour && !skipped.has(keyOf(o))) return false;
    }
    return Math.abs(r.depthCm - rec.depthCm[POINT_STATIONS.indexOf(r.station)]) <= band(r.depthCm);
  }

  /** The snow at the computed hour. The same object until the state changes: do not modify it. */
  fieldsNow(): SnowFields {
    if (this.fieldsCache?.core !== this.core) this.fieldsCache = { core: this.core, fields: this.fields(this.core.s) };
    return this.fieldsCache.fields;
  }

  /**
   * The snow at each of `timesMs` (ascending), run on from a copy of the state with `forcing` (observed and forecast
   * hours alike, without corrections); the engine does not change. Each SnowFields is at the whole hour at or before its
   * time. Times before the computed hour, and times beyond the end of the forcing, are dropped: the result is then
   * shorter than `timesMs`. Throws RangeError for times not ascending, ForcingRangeError (a DataError) when the forcing
   * does not reach back to the computed hour, and DataError when it is malformed or holds a value that is not a number
   * in the hours to run. Each SnowFields has arrays of its own (about 2 MB on the 512 × 640 grid): for many times, use
   * forecastEach.
   */
  forecast(forcing: Forcing, timesMs: number[]): SnowFields[] {
    const out: SnowFields[] = [];
    this.forecastEach(forcing, timesMs, (f) => {
      out.push({ ...f, depthMm: f.depthMm.slice(), pisteDepthMm: f.pisteDepthMm.slice(), sweMm: f.sweMm.slice(),
        pisteSweMm: f.pisteSweMm.slice(), freshMm: f.freshMm.slice() });
    });
    return out;
  }

  /**
   * Like forecast(), but hands each time's fields to `each` and reuses one SnowFields object: copy what you keep. `index`
   * is the time's place in `timesMs`; the times forecast() drops are not handed over. The checks (and what they throw)
   * are forecast()'s, all made before the first call of `each`; the engine does not change. `each` may transfer the
   * arrays (postMessage with a transfer list): an array found detached is made anew before the next fill.
   */
  forecastEach(forcing: Forcing, timesMs: number[], each: (fields: SnowFields, index: number) => void): void {
    checkForcing(forcing);
    for (let k = 0; k < timesMs.length; k++) {
      if (!Number.isFinite(timesMs[k]) || (k > 0 && timesMs[k] < timesMs[k - 1])) {
        throw new RangeError(`snow forecast: times must be ascending numbers (${k}: ${timesMs[k]})`);
      }
    }
    const cu = this.core.s.hour;
    const end = forcing.t0 + forcing.n * HOUR;
    const last = Math.min(end, floorHour(timesMs[timesMs.length - 1] ?? cu));
    if (last > cu) {
      if (forcing.t0 > cu) throw new ForcingRangeError(cu, forcing.t0);
      checkForcingValues(forcing, cu, last);
    }
    let s: SnowState | null = null;
    let fields: SnowFields | null = null;
    for (let k = 0; k < timesMs.length; k++) {
      const hour = floorHour(timesMs[k]);
      if (hour < cu) continue;
      if (hour > end) break;
      s ??= cloneState(this.core.s);
      if (hour > s.hour) advance(this.grid, forcing, s, hour);
      fields = this.fields(s, fields ?? undefined);
      each(fields, k);
    }
  }

  /** Snow depth (m) at world point (x, z) at the computed hour, of its cell's piste layer if `onPiste` and the cell has piste; 0 outside the grid. */
  depthAt(x: number, z: number, onPiste: boolean): number {
    const i = cellAt(this.grid, x, z);
    if (i < 0) return 0;
    const s = this.core.s;
    if (onPiste && this.grid.piste[i] > 0) return s.sweP[i] > 0 ? s.sweP[i] / s.rhoP[i] : 0;
    return s.swe[i] > 0 ? s.swe[i] / s.rho[i] : 0;
  }

  // -------------------------------------------------------------------------------------------- save and restore

  /** The engine's state, as the changes to a caller's store of parts (see Saved). Hourly copies are not saved. */
  save(options: { allSnapshots?: boolean } = {}): Saved {
    const current = encodeCurrent(this.fingerprint, { seasonStart: this.seasonStart, observedUntil: this.observedUntil,
      stations: POINT_STATIONS, readings: this.readings, isSkipped: (r) => this.skipped.has(keyOf(r)), records: this.records,
      pending: [...this.pending.values()], state: this.freeze(this.core) });
    const keep: Saved['keep'] = [];
    const newSnapshots: SavedSnapshot[] = [];
    for (const f of this.snapshots) {
      let id = options.allSnapshots ? undefined : this.savedIds.get(f);
      if (id === undefined) {
        const part = encodeSnapshot(this.fingerprint, f);
        id = part.id;
        this.savedIds.set(f, id);
        newSnapshots.push(part);
      }
      keep.push({ at: f.hour, id });
    }
    return { version: FORMAT, grid: { w: this.grid.w, h: this.grid.h, fingerprint: this.fingerprint }, current, keep, newSnapshots };
  }

  /**
   * The engine saved by save() (the parts a store holds, see Saved), on `grid`. Throws DataError on a wrong version or
   * grid (size or fingerprint), and on any part whose magic, format, length, checksum, fingerprint, header or values are
   * not right; every length is checked before anything is allocated from it (persist.ts).
   */
  static restore(grid: SnowGrid, saved: SavedParts, options: SnowEngineOptions = {}): SnowEngine {
    const d = decodeParts(grid, saved, { stations: POINT_STATIONS, kept: KEPT });
    const e = new SnowEngine(grid, d.seasonStart, options);
    e.core = e.thaw(d.current);
    e.snapshots = d.snapshots;
    d.snapshots.forEach((f, k) => e.savedIds.set(f, d.ids[k]));
    e.records = d.records;
    e.readings = d.readings;
    e.byKey = new Map(d.readings.map((r) => [keyOf(r), r]));
    e.skipped = new Set(d.readings.filter((_, k) => d.skipped[k]).map(keyOf));
    e.observedUntil = d.observedUntil;
    e.pending = new Map(d.pending.map((r) => [keyOf(r), r]));
    return e;
  }

  // -------------------------------------------------------------------------------------------- inside

  private meta(c: Core): FrozenMeta {
    return { hour: c.s.hour, doneThrough: c.doneThrough, correctedAt: c.correctedAt, filledHours: c.filledHours,
      quietReadings: c.quietReadings };
  }

  /** A compact copy of `c`. Throws if a cell without piste holds a piste layer (the model never writes one there). */
  private freeze(c: Core): Frozen {
    const { s } = c;
    const idx = this.pisteIdx;
    const pick = (a: Float32Array) => {
      const out = new Float32Array(idx.length);
      for (let k = 0; k < idx.length; k++) out[k] = a[idx[k]];
      return out;
    };
    const rhoEmpty = Math.fround(P.rhoEmpty);
    const albedoFresh = Math.fround(P.albedoFresh);
    let k = 0;
    for (let i = 0; i < s.swe.length; i++) {
      if (k < idx.length && idx[k] === i) { k++; continue; }
      if (s.sweP[i] !== 0 || s.rhoP[i] !== rhoEmpty || s.albedoP[i] !== albedoFresh) {
        throw new Error(`snow engine: cell ${i} has no piste but a piste layer`);
      }
    }
    const points = new Float32Array(POINT_ARRAYS.length * c.points.length);
    c.points.forEach((p, j) => POINT_ARRAYS.forEach((key, a) => { points[j * POINT_ARRAYS.length + a] = p[key][0]; }));
    return { ...this.meta(c), swe: s.swe.slice(), rho: s.rho.slice(), albedo: s.albedo.slice(), fresh: s.fresh.slice(),
      sweP: pick(s.sweP), rhoP: pick(s.rhoP), albedoP: pick(s.albedoP), points };
  }

  /** A full, working copy of `f`. */
  private thaw(f: Frozen): Core {
    const s = newState(this.grid, f.hour);
    s.swe.set(f.swe);
    s.rho.set(f.rho);
    s.albedo.set(f.albedo);
    s.fresh.set(f.fresh);
    const idx = this.pisteIdx;
    for (let k = 0; k < idx.length; k++) {
      s.sweP[idx[k]] = f.sweP[k];
      s.rhoP[idx[k]] = f.rhoP[k];
      s.albedoP[idx[k]] = f.albedoP[k];
    }
    const points = this.pointGrids.map((g, j) => {
      const p = newState(g, f.hour);
      POINT_ARRAYS.forEach((key, a) => { p[key][0] = f.points[j * POINT_ARRAYS.length + a]; });
      return p;
    });
    return { s, points, doneThrough: f.doneThrough, correctedAt: f.correctedAt, filledHours: f.filledHours, quietReadings: f.quietReadings };
  }

  /** Advances `w` to `target`, correcting at every hour with readings that has not been corrected yet. */
  private run(w: Work, forcing: Forcing, target: number, readings: Reading[], skipped: Set<string>): void {
    const c = w.core;
    if (c.doneThrough < c.s.hour) this.arrive(w, c.s.hour, target, false);
    const hours: number[] = [];                              // ascending, as the readings are
    for (let k = firstAfter(readings, c.doneThrough); k < readings.length; k++) {
      const r = readings[k];
      const hour = ceilHour(r.at);
      if (hour > target) break;
      if (!CORRECTING.has(r.station) || skipped.has(keyOf(r))) continue;
      if (hours[hours.length - 1] !== hour) hours.push(hour);
    }
    for (const hour of hours) {
      this.advanceTo(w, forcing, hour, target);
      this.correctAt(w, forcing, hour, readings, skipped);
      c.doneThrough = hour;
    }
    this.advanceTo(w, forcing, target, target);
    c.doneThrough = Math.max(c.doneThrough, c.s.hour);
    this.prune(w);
  }

  /** Advances `w` to `hour`, arriving at every hour that keeps a saved state or a record for a run to `target`. */
  private advanceTo(w: Work, forcing: Forcing, hour: number, target: number): void {
    const c = w.core;
    const everyHourFrom = target - Math.max(RECORD_REACH, this.hourlyCopies * HOUR);
    while (c.s.hour < hour) {
      const now = c.s.hour;
      const nextSnapshot = Math.floor((now - SNAPSHOT_HOUR) / DAY) * DAY + DAY + SNAPSHOT_HOUR;
      const stop = Math.min(hour, nextSnapshot, Math.max(now + HOUR, everyHourFrom));
      const { filledHours } = advance(this.grid, forcing, c.s, stop);
      for (const [k, p] of c.points.entries()) advance(this.pointGrids[k], forcing, p, stop);
      c.filledHours += filledHours;
      // update() checked that the forcing holds every hour to its target; were it not so, update throws and discards `w`.
      if (c.s.hour !== stop) throw new Error(`snow engine: the forcing stopped at ${iso(c.s.hour)}`);
      c.doneThrough = stop - HOUR;
      this.arrive(w, stop, target, true);
    }
  }

  /** On arriving at `hour` (before its correction): the snapshot, the hourly copy and the record a run to `target` keeps. */
  private arrive(w: Work, hour: number, target: number, take: boolean): void {
    let frozen: Frozen | null = null;
    if (take && isSnapshotHour(hour) && hour > target - SNAPSHOT_REACH - DAY) w.snapshots.push(frozen = this.freeze(w.core));
    if (take && this.hourlyCopies > 0 && hour >= target - this.hourlyCopies * HOUR) w.copies.push(frozen ?? this.freeze(w.core));
    if (hour >= target - RECORD_REACH) w.records.push({ hour, applied: false, depthCm: w.core.points.map(depthCm) });
    this.prune(w);
  }

  /** Drops what is not needed for the reach of the snapshots, the hourly copies and the records behind the current hour. */
  private prune(w: Work): void {
    const cu = w.core.s.hour;
    let base = 0;
    for (let k = 0; k < w.snapshots.length; k++) if (w.snapshots[k].hour <= cu - SNAPSHOT_REACH) base = k;
    if (base > 0) w.snapshots.splice(0, base);
    w.copies = w.copies.filter((f) => f.hour >= cu - this.hourlyCopies * HOUR);
    w.records = w.records.filter((r) => r.hour >= cu - RECORD_REACH);
  }

  /** The correction at `hour` (the state is there) by each station's newest reading of the hour ending then; see the module comment. */
  private correctAt(w: Work, forcing: Forcing, hour: number, readings: Reading[], skipped: Set<string>): void {
    const c = w.core;
    const newest = new Map<string, Reading>();
    for (let k = firstAfter(readings, hour - HOUR); k < readings.length && readings[k].at <= hour; k++) {
      const r = readings[k];
      if (CORRECTING.has(r.station) && !skipped.has(keyOf(r))) newest.set(r.station, r);   // ascending: the last is the newest
    }
    if (newest.size === 0) return;
    const pointCm = (station: string) => depthCm(c.points[POINT_STATIONS.indexOf(station)]);
    const moving: Reading[] = [];
    const quiet: Reading[] = [];
    for (const r of newest.values()) {
      (isDaily(r.station) || Math.abs(r.depthCm - pointCm(r.station)) > band(r.depthCm) ? moving : quiet).push(r);
    }
    c.quietReadings += quiet.length;
    if (moving.length === 0) return;
    const rec = w.records.find((x) => x.hour === hour);
    if (rec) rec.applied = true;
    // A quiet station anchors its height at the model's depth: its point is made factor 1, nothing added, and its water
    // content (the cap, applyCorrection) is the model's. Where a moving station stands at the same height (Garmisch's
    // daily and hourly readings), the moving one holds that height.
    const anchors = new Set(quiet.filter((q) => !moving.some((m) => Math.abs(m.elev - q.elev) < 1)).map((q) => q.station));
    const cellOf = (station: string): Cell | null => {
      const p = c.points[POINT_STATIONS.indexOf(station)];
      return p ? { swe: p.swe[0], rho: p.rho[0], albedo: p.albedo[0] } : null;
    };
    const anchored = quiet.filter((q) => anchors.has(q.station)).map((q) => ({ ...q, depthCm: pointCm(q.station) }));
    // The moving stations' readings (those not skipped) from the rise window up to this hour: their newest in the hour
    // is the one applied, the one before it gives the rise in measured depth, the new snow (correctionFor). Taken from
    // the season's readings alone, so a re-run splits the same way.
    const movingIds = new Set(moving.map((r) => r.station));
    const own: Reading[] = [];
    for (let k = firstAfter(readings, hour - HOUR - RISE_REACH - 1); k < readings.length && readings[k].at <= hour; k++) {
      const r = readings[k];
      if (movingIds.has(r.station) && !skipped.has(keyOf(r))) own.push(r);
    }
    const found = correctionFor([...own, ...anchored], cellOf, hour, newSnowRhoFrom(forcing, hour));
    if (!found) return;
    const corr = { at: found.at,
      points: found.points.map((p) => (anchors.has(p.station) ? { ...p, factor: 1, addMm: 0, newMm: 0 } : p)) };
    if (corr.points.every((p) => p.factor === 1 && p.addMm === 0)) return;
    applyCorrection(this.grid, c.s, corr);
    for (const [k, p] of c.points.entries()) applyCorrection(this.pointGrids[k], p, corr);
    c.correctedAt = hour;
  }

  /** The status as the last update gave it (after restore: as the saved engine's last update left it). */
  status(): SnowStatus {
    const c = this.core;
    const cu = c.s.hour;
    const newest = (accept: (r: Reading) => boolean): Reading | null => {
      for (let k = this.readings.length - 1; k >= 0; k--) {
        const r = this.readings[k];
        if (r.at <= cu && accept(r)) return r;
      }
      return null;
    };
    return {
      computedUntil: cu, observedUntil: this.observedUntil,
      lastReadingAt: newest((r) => CORRECTING.has(r.station))?.at ?? null,
      correctedAt: c.correctedAt, filledHours: c.filledHours, skippedReadings: this.skipped.size, quietReadings: c.quietReadings,
      pendingReadings: this.pending.size,
      stations: SHOWN.map(({ station, from }) => {
        const reading = newest((r) => from.includes(r.station));
        return {
          station, elev: STATIONS[station].elev, measuredCm: reading?.depthCm ?? null, measuredAt: reading?.at ?? null,
          modelCm: depthCm(c.points[POINT_STATIONS.indexOf(station)]),
        };
      }),
    };
  }

  /**
   * The fields of `s`: new, or written into `into` (every value of it) and returned. An array of `into` that is not of
   * the grid's length (transferred away, so detached) is replaced by a new one.
   */
  private fields(s: SnowState, into?: SnowFields): SnowFields {
    const g = this.grid;
    const n = g.w * g.h;
    const out = into ?? { at: 0, w: g.w, h: g.h, depthMm: new Uint16Array(n), pisteDepthMm: new Uint16Array(n),
      sweMm: new Uint16Array(n), pisteSweMm: new Uint16Array(n), freshMm: new Uint16Array(n) };
    for (const key of FIELD_ARRAYS) if (out[key].length !== n) out[key] = new Uint16Array(n);
    out.at = s.hour;
    const { depthMm, pisteDepthMm, sweMm, pisteSweMm, freshMm } = out;
    const lo = P.freshTraceFromMm;
    const span = P.freshTraceToMm - P.freshTraceFromMm;
    for (let i = 0; i < n; i++) {
      depthMm[i] = mm(s.swe[i], s.rho[i]);
      pisteDepthMm[i] = g.piste[i] > 0 ? mm(s.sweP[i], s.rhoP[i]) : depthMm[i];
      sweMm[i] = waterMm(s.swe[i]);
      pisteSweMm[i] = g.piste[i] > 0 ? waterMm(s.sweP[i]) : sweMm[i];
      const fresh = (s.fresh[i] * 1000) / P.freshShowRho;
      if (fresh > lo) {
        const t = Math.min(1, (fresh - lo) / span);
        freshMm[i] = Math.min(CAP_MM, Math.round(fresh * t * t * (3 - 2 * t)));
      } else {
        freshMm[i] = 0;
      }
    }
    return out;
  }
}

/** Index of the first reading later than `ms` in `readings` (sorted by time). */
function firstAfter(readings: Reading[], ms: number): number {
  let lo = 0;
  let hi = readings.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (readings[mid].at <= ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
