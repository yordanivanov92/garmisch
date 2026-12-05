/**
 * The snow engine: the one object the app talks to. It holds the snowpack of every cell of a SnowGrid and, beside it,
 * a flat open point at each station's height (as tools/snow/validate.ts), advances both hour by hour with the observed
 * weather, corrects them by the measured snow depths, answers for the present and for forecast hours, and saves and
 * restores itself.
 *
 * Corrections. Every hour H with a reading of a correcting station in the hour ending at H, the engine advances to H and
 * takes each station's newest reading of that hour. A daily reading is always applied; an hourly one only when it
 * differs from its station point's depth by more than HOURLY_DEADBAND, otherwise it is quiet: counted, never applied.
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
 * Snapshots and copies are kept compact: the piste layer only for the cells with piste (elsewhere it is always at its
 * defaults). `update` works on a copy of what it changes and replaces the engine's state only at the end, so a call that
 * throws leaves the engine as it was. All state is in typed arrays and fields of the engine.
 */
import { DataError } from '../data/load';
import { applyCorrection, correctionFor, replayHorizonH } from './calibrate';
import { cellAt, flatPoint, type SnowGrid } from './grid';
import { advance, cloneState, newState, type SnowState } from './model';
import { STATIONS, type Reading } from './observations';
import { P, seasonStart } from './params';
import type { Cell } from './point';
import type { Forcing } from './weather';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The snow of every cell at one hour, in millimetres. */
export interface SnowFields {
  /** Epoch ms of the hour. */
  at: number; w: number; h: number;
  /** Depth (mm), 65535 = 65.5 m cap; pisteDepthMm = depthMm where the cell has no piste. */
  depthMm: Uint16Array; pisteDepthMm: Uint16Array;
  /**
   * New-snow depth of the last 48 h (fresh SWE / 100 kg/m³ × 1000), faded out below P.freshTraceToMm and 0 below
   * P.freshTraceFromMm.
   */
  freshMm: Uint16Array;
}

export interface SnowStatus {
  /** The hour the state is at: every observed hour before it is computed. */
  computedUntil: number;
  /** The forcing's end of observations (to the whole hour), as last given. */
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
   * The stations of the snow card: Garmisch-Partenkirchen (its daily and hourly readings: the same place), Grainau-Eibsee
   * (a check station), Osterfelderkopf and Zugspitzplatt. measuredCm: the newest reading at or before computedUntil;
   * modelCm: the station point's depth at computedUntil.
   */
  stations: { station: string; elev: number; measuredCm: number | null; modelCm: number }[];
}

/** A snapshot part: its hour, its id, and its bytes. An id names the same bytes for good. */
export interface SavedSnapshot { at: number; id: string; bytes: Uint8Array }

/**
 * What save() returns: the changes to a caller's store of parts, which holds one current part and snapshot parts by id.
 * To bring the store up to date:
 * - replace its current part with `current`;
 * - store each of `newSnapshots` under its id;
 * - delete each stored snapshot whose id is not in `keep`.
 * The store then holds exactly what restore() takes (SavedParts): `current`, and the parts of `keep` in that order.
 * `newSnapshots` holds the snapshots of `keep` whose bytes this engine has not returned before (since it was made or
 * restored); the engine keeps only their ids, not their bytes. If a store failed to write them, save({ allSnapshots:
 * true }) returns the bytes of every snapshot in `keep`. Every part carries a magic, the format version, its length, a
 * CRC-32 and the grid's fingerprint.
 */
export interface Saved {
  version: 2;
  grid: { w: number; h: number; fingerprint: string };
  /** The present state, the readings and the status: changes with every update. */
  current: Uint8Array;
  /** The snapshots the state consists of, oldest first. */
  keep: { at: number; id: string }[];
  /** The bytes of the snapshots of `keep` not returned by an earlier save(), oldest first. */
  newSnapshots: SavedSnapshot[];
}

/** What restore() takes: the current part and every snapshot part of the save's `keep`, in that order. */
export interface SavedParts {
  version: 2;
  grid: { w: number; h: number; fingerprint: string };
  current: Uint8Array;
  snapshots: SavedSnapshot[];
}

export interface SnowEngineOptions {
  /**
   * Hours back for which a copy of the state is kept in memory (not saved), so a late hourly reading re-runs at most
   * this many hours: copies of the hours computedUntil − hourlyCopies … computedUntil. 0: none. Default: the hourly
   * replay horizon, P.correctMaxAgeHourlyH.
   */
  hourlyCopies?: number;
}

/**
 * An hourly reading moves the snow only when it differs from the station point's depth by more than max(minCm, share ×
 * the reading): hourly depths are noisy (Zugspitzplatt read 38 → 33 → 39 cm over eight dry hours), and correcting each
 * hour by that noise makes the snow above 1800 m jitter. The band is wider than the noise of the recorded hourly series.
 */
export const HOURLY_DEADBAND = Object.freeze({ minCm: 2, share: 0.05 });

/** Density (kg/m³) new snow is shown at in SnowFields.freshMm. */
const FRESH_RHO = 100;
const CAP_MM = 65535;
/** Snapshots are taken at this hour of each day (UTC): the daily stations' morning reading, the one that arrives late. */
const SNAPSHOT_HOUR = 6 * HOUR;
/** The snapshots reach at least this far behind the computed hour: the daily replay horizon. */
const SNAPSHOT_REACH = P.correctMaxAgeDailyH * HOUR;
/** The station points' depths before correction are kept this far back: the hourly replay horizon. */
const RECORD_REACH = P.correctMaxAgeHourlyH * HOUR;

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
const band = (cm: number): number => Math.max(HOURLY_DEADBAND.minCm, HOURLY_DEADBAND.share * cm);

const floorHour = (ms: number): number => Math.floor(ms / HOUR) * HOUR;
/** The hour whose correction a reading at `ms` belongs to: the hour ending at or after it. */
const ceilHour = (ms: number): number => Math.ceil(ms / HOUR) * HOUR;
const isSnapshotHour = (ms: number): boolean => (((ms - SNAPSHOT_HOUR) % DAY) + DAY) % DAY === 0;
const iso = (ms: number): string => new Date(ms).toISOString();
const keyOf = (r: Reading): string => `${r.station}@${r.at}`;
const depthCm = (s: SnowState): number => (s.swe[0] > 0 ? (s.swe[0] / s.rho[0]) * 100 : 0);
const mm = (swe: number, rho: number): number => (swe > 0 ? Math.min(CAP_MM, Math.round((1000 * swe) / rho)) : 0);
const byTime = (a: Reading, b: Reading): number => a.at - b.at || (a.station < b.station ? -1 : a.station > b.station ? 1 : 0);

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

/** A saved state (snapshot or hourly copy), never changed: the piste layer only for the piste cells, the points packed. */
interface Frozen {
  hour: number; doneThrough: number; correctedAt: number | null; filledHours: number; quietReadings: number;
  swe: Float32Array; rho: Float32Array; albedo: Float32Array; fresh: Float32Array;
  sweP: Float32Array; rhoP: Float32Array; albedoP: Float32Array;
  /** Per station point, its seven values in POINT_ARRAYS order. */
  points: Float32Array;
}

/** A station point's depth (cm) at the start of an hour, before its correction, and whether the hour was applied. */
interface HourRecord { hour: number; depthCm: number[]; applied: boolean }

/** What update changes; it works on one of these and puts it in place at the end. */
interface Work { core: Core; snapshots: Frozen[]; copies: Frozen[]; records: HourRecord[] }

const POINT_ARRAYS = ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP', 'fresh'] as const;
const FORCING_VALUES = ['tV', 'tS', 'rhV', 'rhS', 'precipV', 'cloudV', 'cloudS', 'windS'] as const;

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

// ---------------------------------------------------------------------------------------------- checksums

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (IEEE 802.3). */
function crc32(bytes: Uint8Array, c = 0xffffffff): number {
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** FNV-1a, 32 bits. */
function fnv1a(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193);
  return h >>> 0;
}

const hex8 = (v: number): string => v.toString(16).padStart(8, '0');

/** 16 hex digits naming a grid: its size, its cells' heights and which cells hold piste. */
function gridFingerprint(g: SnowGrid): string {
  const n = g.w * g.h;
  const bytes = new Uint8Array(8 + 4 * n + Math.ceil(n / 8));
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, g.w, true);
  dv.setUint32(4, g.h, true);
  for (let i = 0; i < n; i++) dv.setFloat32(8 + 4 * i, g.elev[i], true);
  for (let i = 0; i < n; i++) if (g.piste[i] > 0) bytes[8 + 4 * n + (i >> 3)] |= 1 << (i & 7);
  return hex8(crc32(bytes)) + hex8(fnv1a(bytes));
}

// Float data is stored in the platform's byte order; every platform the app runs on is little-endian.
const LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
const FORMAT = 2;
const MAGIC_CURRENT = 'GSNC';
const MAGIC_SNAPSHOT = 'GSNS';
/** Part header: magic (4), format (u16), 0 (u16), length (u32), CRC-32 of what follows it (u32), fingerprint (8), JSON length (u32). */
const PART_HEAD = 28;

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
   * changed one for an hour already computed is applied as the module comment says. A state from before the season of
   * `nowMs` is reset to an empty one at that season's start. Throws DataError when the forcing is malformed, holds a
   * value that is not a number in the hours to run, ends its observations before the hour computed already, or does
   * not reach back to the hour the run must start from (the
   * stored hour, the saved state of a re-run, or the new season's start; the message names it, so the caller can fetch
   * from it). Whatever it throws, the engine is left as it was.
   */
  update(forcing: Forcing, readings: Reading[], nowMs: number): SnowStatus {
    if (!Number.isFinite(nowMs)) throw new RangeError(`snow engine: now is ${nowMs}`);
    checkForcing(forcing);
    const season = seasonStart(new Date(nowMs)).getTime();
    const reset = season > this.seasonStart;
    const start = reset ? season : this.seasonStart;
    const base: Work = reset ? this.emptyWork(start)
      : { core: this.core, snapshots: this.snapshots, copies: this.copies, records: this.records };
    const known = reset ? new Map<string, Reading>() : this.byKey;
    const skipped = new Set(reset ? [] : this.skipped);
    const curHour = base.core.s.hour;
    const doneThrough = base.core.doneThrough;
    const observedEnd = Math.min(floorHour(forcing.observedUntil), forcing.t0 + forcing.n * HOUR);
    if (observedEnd < curHour) {
      throw new DataError(`forcing: observed until ${iso(observedEnd)}, before the hour computed already, ${iso(curHour)}`);
    }

    // New or changed readings (within the input the last one of a station and time wins).
    const incoming = new Map<string, Reading>();
    for (const r of readings) {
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
      if (forcing.t0 > from) throw new DataError(`forcing does not reach back to ${iso(from)}: it starts at ${iso(forcing.t0)}`);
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
    this.observedUntil = floorHour(forcing.observedUntil);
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
   * shorter than `timesMs`. Throws RangeError for times not ascending, and DataError when the forcing does not reach back
   * to the computed hour or holds a value that is not a number in the hours to run.
   */
  forecast(forcing: Forcing, timesMs: number[]): SnowFields[] {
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
      if (forcing.t0 > cu) throw new DataError(`forcing does not reach back to ${iso(cu)}: it starts at ${iso(forcing.t0)}`);
      checkForcingValues(forcing, cu, last);
    }
    const out: SnowFields[] = [];
    let s: SnowState | null = null;
    for (const t of timesMs) {
      const hour = floorHour(t);
      if (hour < cu) continue;
      if (hour > end) break;
      s ??= cloneState(this.core.s);
      if (hour > s.hour) advance(this.grid, forcing, s, hour);
      out.push(this.fields(s));
    }
    return out;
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

  /**
   * The engine's state (see Saved). A part: 'GSNC' (current) or 'GSNS' (snapshot), u16 format 2, u16 0, u32 length,
   * u32 CRC-32 of the bytes after it, the grid's fingerprint (8 bytes), u32 JSON length, the JSON header, zero padding to
   * 4 bytes, then float32 data: the grid's swe, rho, albedo, fresh (w·h each), sweP, rhoP, albedoP (piste cells only, in
   * cell order), then each station point's seven values. All little-endian. Hourly copies are not saved.
   */
  save(options: { allSnapshots?: boolean } = {}): Saved {
    if (!LITTLE_ENDIAN) throw new RangeError('snow engine: saving needs a little-endian platform');
    const head = {
      seasonStart: this.seasonStart, observedUntil: this.observedUntil, stations: POINT_STATIONS,
      readings: this.readings.map((r) => [r.station, r.at, r.depthCm, this.skipped.has(keyOf(r)) ? 1 : 0]),
      records: this.records.map((r) => [r.hour, r.applied ? 1 : 0, r.depthCm]),
      core: this.meta(this.core),
    };
    const current = this.encodePart(MAGIC_CURRENT, head, this.freeze(this.core));
    const keep: Saved['keep'] = [];
    const newSnapshots: SavedSnapshot[] = [];
    for (const f of this.snapshots) {
      let id = options.allSnapshots ? undefined : this.savedIds.get(f);
      if (id === undefined) {
        const bytes = this.encodePart(MAGIC_SNAPSHOT, { core: this.meta(f) }, f);
        id = `${f.hour}-${hex8(new DataView(bytes.buffer).getUint32(12, true))}`;
        this.savedIds.set(f, id);
        newSnapshots.push({ at: f.hour, id, bytes });
      }
      keep.push({ at: f.hour, id });
    }
    return { version: FORMAT, grid: { w: this.grid.w, h: this.grid.h, fingerprint: this.fingerprint }, current, keep, newSnapshots };
  }

  /**
   * The engine saved by save() (the parts a store holds, see Saved), on `grid`. Throws DataError on a wrong version or grid (size or fingerprint), and on any
   * part whose magic, format, length, checksum, fingerprint, header or values are not right; every length is checked
   * before anything is allocated from it.
   */
  static restore(grid: SnowGrid, saved: SavedParts, options: SnowEngineOptions = {}): SnowEngine {
    const fail = (why: string): never => { throw new DataError(`saved snow state: ${why}`); };
    if (!LITTLE_ENDIAN) throw new RangeError('snow engine: restoring needs a little-endian platform');
    if (saved?.version !== FORMAT) fail(`version ${String(saved?.version)}, expected ${FORMAT}`);
    if (saved.grid?.w !== grid.w || saved.grid?.h !== grid.h) fail(`for a ${saved.grid?.w} × ${saved.grid?.h} grid, not ${grid.w} × ${grid.h}`);
    const fingerprint = gridFingerprint(grid);
    if (saved.grid.fingerprint !== fingerprint) fail(`for another grid (fingerprint ${saved.grid.fingerprint}, this grid ${fingerprint})`);
    if (!Array.isArray(saved.snapshots)) fail('snapshots are not a list');
    let pisteCells = 0;
    for (let i = 0; i < grid.w * grid.h; i++) if (grid.piste[i] > 0) pisteCells++;
    const floats = 4 * grid.w * grid.h + 3 * pisteCells + POINT_ARRAYS.length * POINT_STATIONS.length;

    const current = readPart(saved.current, MAGIC_CURRENT, fingerprint, floats, 'current state');
    const head = current.head;
    const num = (v: unknown, what: string): number => (typeof v === 'number' && Number.isFinite(v) ? v : fail(`${what} is ${JSON.stringify(v)}`));
    const hour = (v: unknown, what: string): number => {
      const h = num(v, what);
      return floorHour(h) === h ? h : fail(`${what} ${h} is not a whole hour`);
    };
    const start = hour(head.seasonStart, 'season start');
    const observedUntil = hour(head.observedUntil, 'observed until');
    if (JSON.stringify(head.stations) !== JSON.stringify(POINT_STATIONS)) fail(`stations ${JSON.stringify(head.stations)} are not ${JSON.stringify(POINT_STATIONS)}`);
    if (!Array.isArray(head.readings) || !Array.isArray(head.records)) fail('readings or records are not lists');
    const readings: Reading[] = [];
    const skipped = new Set<string>();
    for (const [k, item] of (head.readings as unknown[]).entries()) {
      const v = Array.isArray(item) ? item : [];
      const station = typeof v[0] === 'string' ? v[0] : '';
      if (v.length !== 4 || !KEPT.has(station)) fail(`reading ${k} is ${JSON.stringify(item)}`);
      const r: Reading = { station, elev: STATIONS[station].elev, at: num(v[1], `reading ${k} time`), depthCm: num(v[2], `reading ${k} depth`) };
      if (!(r.depthCm >= 0) || r.at < start || (v[3] !== 0 && v[3] !== 1)) fail(`reading ${k} is ${JSON.stringify(item)}`);
      if (k > 0 && byTime(readings[k - 1], r) >= 0) fail(`reading ${k} is out of order or listed twice`);
      readings.push(r);
      if (v[3] === 1) skipped.add(keyOf(r));
    }
    const records: HourRecord[] = (head.records as unknown[]).map((item, k) => {
      const v = Array.isArray(item) ? item : [];
      const depths = Array.isArray(v[2]) ? (v[2] as unknown[]) : [];
      if (v.length !== 3 || (v[1] !== 0 && v[1] !== 1) || depths.length !== POINT_STATIONS.length) fail(`record ${k} is ${JSON.stringify(item)}`);
      const depthCm = depths.map((d, j) => num(d, `record ${k} depth ${j}`));
      if (depthCm.some((d) => d < 0)) fail(`record ${k} has a negative depth`);
      return { hour: hour(v[0], `record ${k} hour`), applied: v[1] === 1, depthCm };
    });
    for (let k = 1; k < records.length; k++) if (!(records[k].hour > records[k - 1].hour)) fail('records are not in time order');

    const frozenOf = (part: ReturnType<typeof readPart>, what: string): Frozen => {
      const m = part.head.core as Record<string, unknown> | undefined;
      if (!m || typeof m !== 'object') fail(`${what} has no state`);
      const at = hour(m?.hour, `${what} hour`);
      const doneThrough = hour(m?.doneThrough, `${what} corrected-through hour`);
      if (at < start || doneThrough < at - HOUR || doneThrough > at) fail(`${what} at ${iso(at)} is out of order`);
      const count = (v: unknown, name: string): number => {
        const n = num(v, `${what} ${name}`);
        return Number.isInteger(n) && n >= 0 ? n : fail(`${what} ${name} ${n} is not a count`);
      };
      const correctedAt = m?.correctedAt === null ? null : hour(m?.correctedAt, `${what} correction hour`);
      const data = part.data;
      for (let i = 0; i < data.length; i++) {
        if (!(data[i] >= 0 && data[i] < Infinity)) fail(`${what}: value ${i} is ${data[i]}`);
      }
      const n = grid.w * grid.h;
      let o = 0;
      const take = (len: number) => data.slice(o, (o += len));
      const f: Frozen = { hour: at, doneThrough, correctedAt, filledHours: count(m?.filledHours, 'filled hours'),
        quietReadings: count(m?.quietReadings, 'quiet readings'), swe: take(n), rho: take(n), albedo: take(n), fresh: take(n),
        sweP: take(pisteCells), rhoP: take(pisteCells), albedoP: take(pisteCells), points: take(data.length - o) };
      if (f.rho.some((v) => v === 0) || f.rhoP.some((v) => v === 0)) fail(`${what}: a density is 0`);
      return f;
    };
    const now = frozenOf(current, 'current state');
    const snapshots: Frozen[] = [];
    const ids: string[] = [];
    for (const [k, s] of saved.snapshots.entries()) {
      const what = `snapshot ${k}`;
      const part = readPart(s?.bytes, MAGIC_SNAPSHOT, fingerprint, floats, what);
      const f = frozenOf(part, what);
      if (s.at !== f.hour) fail(`${what} is listed at ${s.at} but holds ${iso(f.hour)}`);
      if (s.id !== `${f.hour}-${hex8(part.crc)}`) fail(`${what} has id ${JSON.stringify(s.id)}`);
      if (f.doneThrough !== f.hour - HOUR) fail(`${what} is not before its hour's correction`);
      if (k > 0 && !(f.hour > snapshots[k - 1].hour)) fail('snapshots are not in time order');
      if (f.hour > now.hour) fail(`${what} is newer than the state`);
      snapshots.push(f);
      ids.push(s.id);
    }
    if (snapshots.length === 0) fail('no snapshot');
    if (records.length > 0 && records[records.length - 1].hour > now.hour) fail('a record is newer than the state');

    const e = new SnowEngine(grid, start, options);
    e.core = e.thaw(now);
    e.snapshots = snapshots;
    snapshots.forEach((f, k) => e.savedIds.set(f, ids[k]));
    e.records = records;
    e.readings = readings;
    e.byKey = new Map(readings.map((r) => [keyOf(r), r]));
    e.skipped = skipped;
    e.observedUntil = observedUntil;
    return e;
  }

  /** A part's bytes (see save). */
  private encodePart(magic: string, head: object, f: Frozen): Uint8Array {
    const json = new TextEncoder().encode(JSON.stringify(head));
    const dataAt = align4(PART_HEAD + json.length);
    const arrays = [f.swe, f.rho, f.albedo, f.fresh, f.sweP, f.rhoP, f.albedoP, f.points];
    const floats = arrays.reduce((s, a) => s + a.length, 0);
    const out = new Uint8Array(dataAt + 4 * floats);
    const dv = new DataView(out.buffer);
    for (let k = 0; k < 4; k++) out[k] = magic.charCodeAt(k);
    dv.setUint16(4, FORMAT, true);
    dv.setUint32(8, out.length, true);
    for (let k = 0; k < 8; k++) out[16 + k] = parseInt(this.fingerprint.slice(2 * k, 2 * k + 2), 16);
    dv.setUint32(24, json.length, true);
    out.set(json, PART_HEAD);
    const data = new Float32Array(out.buffer, dataAt);
    let o = 0;
    for (const a of arrays) {
      data.set(a, o);
      o += a.length;
    }
    dv.setUint32(12, crc32(out.subarray(16)), true);
    return out;
  }

  // -------------------------------------------------------------------------------------------- inside

  private meta(c: Core | Frozen) {
    return { hour: 's' in c ? c.s.hour : c.hour, doneThrough: c.doneThrough, correctedAt: c.correctedAt, filledHours: c.filledHours,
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
      this.correctAt(w, hour, readings, skipped);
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
  private correctAt(w: Work, hour: number, readings: Reading[], skipped: Set<string>): void {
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
    // A quiet station anchors its height at the model's depth: its point is made factor 1, nothing added. Where a moving
    // station stands at the same height (Garmisch's daily and hourly readings), the moving one holds that height.
    const anchors = new Set(quiet.filter((q) => !moving.some((m) => Math.abs(m.elev - q.elev) < 1)).map((q) => q.station));
    const cellOf = (station: string): Cell | null => {
      const p = c.points[POINT_STATIONS.indexOf(station)];
      return p ? { swe: p.swe[0], rho: p.rho[0], albedo: p.albedo[0] } : null;
    };
    const anchored = quiet.filter((q) => anchors.has(q.station)).map((q) => ({ ...q, depthCm: pointCm(q.station) }));
    const found = correctionFor([...moving, ...anchored], cellOf, hour);
    if (!found) return;
    const corr = { at: found.at, points: found.points.map((p) => (anchors.has(p.station) ? { ...p, factor: 1, addMm: 0 } : p)) };
    if (corr.points.every((p) => p.factor === 1 && p.addMm === 0)) return;
    applyCorrection(this.grid, c.s, corr);
    for (const [k, p] of c.points.entries()) applyCorrection(this.pointGrids[k], p, corr);
    c.correctedAt = hour;
  }

  private status(): SnowStatus {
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
      stations: SHOWN.map(({ station, from }) => ({
        station, elev: STATIONS[station].elev,
        measuredCm: newest((r) => from.includes(r.station))?.depthCm ?? null,
        modelCm: depthCm(c.points[POINT_STATIONS.indexOf(station)]),
      })),
    };
  }

  private fields(s: SnowState): SnowFields {
    const g = this.grid;
    const n = g.w * g.h;
    const depthMm = new Uint16Array(n);
    const pisteDepthMm = new Uint16Array(n);
    const freshMm = new Uint16Array(n);
    const lo = P.freshTraceFromMm;
    const span = P.freshTraceToMm - P.freshTraceFromMm;
    for (let i = 0; i < n; i++) {
      depthMm[i] = mm(s.swe[i], s.rho[i]);
      pisteDepthMm[i] = g.piste[i] > 0 ? mm(s.sweP[i], s.rhoP[i]) : depthMm[i];
      const fresh = (s.fresh[i] * 1000) / FRESH_RHO;
      if (fresh > lo) {
        const t = Math.min(1, (fresh - lo) / span);
        freshMm[i] = Math.min(CAP_MM, Math.round(fresh * t * t * (3 - 2 * t)));
      }
    }
    return { at: s.hour, w: g.w, h: g.h, depthMm, pisteDepthMm, freshMm };
  }
}

const align4 = (n: number): number => Math.ceil(n / 4) * 4;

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

/**
 * A part's JSON header and its float data (a view where aligned), after checking magic, format, length, CRC-32 and
 * fingerprint, and that the data holds exactly `floats` values. Throws DataError naming `what`.
 */
function readPart(bytes: Uint8Array | undefined, magic: string, fingerprint: string, floats: number, what: string):
  { head: Record<string, unknown>; data: Float32Array; crc: number } {
  const fail = (why: string): never => { throw new DataError(`saved snow state, ${what}: ${why}`); };
  if (!(bytes instanceof Uint8Array) || bytes.length < PART_HEAD) fail(`${bytes?.length ?? 0} bytes, shorter than its header`);
  const b = bytes as Uint8Array;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const m = String.fromCharCode(b[0], b[1], b[2], b[3]);
  if (m !== magic) fail(`magic is ${JSON.stringify(m)}, expected "${magic}"`);
  if (dv.getUint16(4, true) !== FORMAT) fail(`format ${dv.getUint16(4, true)}, expected ${FORMAT}`);
  if (dv.getUint16(6, true) !== 0) fail(`reserved field is ${dv.getUint16(6, true)}, expected 0`);
  if (dv.getUint32(8, true) !== b.length) fail(`${b.length} bytes, its header says ${dv.getUint32(8, true)}`);
  const crc = dv.getUint32(12, true);
  if (crc32(b.subarray(16)) !== crc) fail('checksum does not match');
  let fp = '';
  for (let k = 0; k < 8; k++) fp += b[16 + k].toString(16).padStart(2, '0');
  if (fp !== fingerprint) fail(`for another grid (fingerprint ${fp})`);
  const jsonLength = dv.getUint32(24, true);
  if (PART_HEAD + jsonLength > b.length) fail(`header of ${jsonLength} bytes runs past the end`);
  const dataAt = align4(PART_HEAD + jsonLength);
  if (b.length - dataAt !== 4 * floats) fail(`${b.length - dataAt} bytes of data, expected ${4 * floats}`);
  let head: Record<string, unknown> = {};
  try {
    head = JSON.parse(new TextDecoder().decode(b.subarray(PART_HEAD, PART_HEAD + jsonLength)));
  } catch (e) {
    fail(`header cannot be read (${(e as Error).message})`);
  }
  if (head === null || typeof head !== 'object') fail('header is not an object');
  const data = (b.byteOffset + dataAt) % 4 === 0
    ? new Float32Array(b.buffer, b.byteOffset + dataAt, floats)
    : new Float32Array(b.slice(dataAt).buffer);
  return { head, data, crc };
}
