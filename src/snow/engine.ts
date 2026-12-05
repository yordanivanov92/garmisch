/**
 * The snow engine: the one object the app talks to. It holds the snowpack of every cell of a SnowGrid and, beside it,
 * a flat open point at each station's height (as tools/snow/validate.ts), advances both hour by hour with the observed
 * weather, corrects them by the measured snow depths, answers for the present and for forecast hours, and saves and
 * restores itself in one buffer.
 *
 * Corrections. Every hour H with at least one usable reading of a correcting station in the hour ending at H, the
 * engine first advances to H, then corrects with exactly those readings (each reading once, at its own hour). An hourly
 * reading within HOURLY_DEADBAND of the station point's depth is not used (counted as quiet): hourly depths are noisy.
 * Daily readings are always used.
 *
 * Late readings. DWD publishes a daily reading about a day after the morning it describes, so a reading often arrives
 * for an hour the engine has already passed. The engine then re-runs forward from a saved state at or before that
 * hour. It keeps saved states ("snapshots", the whole engine state before that hour's correction) at 06 UTC each day,
 * back to the newest one at least SNAPSHOT_BEHIND before the computed hour: three, besides the current state (each
 * 28 bytes a cell: 9.2 MB on the 512 × 640 map, so a save is about 37 MB there). A reading further behind the computed hour than its replay horizon (calibrate.ts replayHorizonH: 30 h for a
 * daily station, 3 h for an hourly one), or older than every snapshot, is skipped and counted. The engine keeps every
 * reading of the season it has seen (so a re-run, and a restart, have them), and the snapshots are saved with it.
 *
 * All state is in typed arrays and plain fields of the engine: nothing in this module is shared between engines.
 */
import { DataError } from '../data/load';
import { applyCorrection, correctionFor, replayHorizonH } from './calibrate';
import { cellAt, flatPoint, type SnowGrid } from './grid';
import { advance, cloneState, newState, type SnowState } from './model';
import { STATIONS, type Reading } from './observations';
import { seasonStart } from './params';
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
  /** New-snow depth of the last 48 h (fresh SWE / 100 kg/m³ × 1000); 0 under FRESH_TRACE_MM. */
  freshMm: Uint16Array;
}

export interface SnowStatus {
  /** The hour the state is at: every observed hour before it is computed. */
  computedUntil: number;
  /** The forcing's end of observations, as last given. */
  observedUntil: number;
  /** The newest reading of a correcting station at or before computedUntil; null if none this season. */
  lastReadingAt: number | null;
  /** The hour of the last correction that changed the state; null if none. */
  correctedAt: number | null;
  /** Hours of the season computed with a filled forcing value. */
  filledHours: number;
  /** Readings that arrived too late to be applied (see the module comment). */
  skippedReadings: number;
  /** Hourly readings not used as they were within HOURLY_DEADBAND of the model. */
  quietReadings: number;
  /**
   * The stations of the snow card: Garmisch-Partenkirchen (its daily and hourly readings: the same place), Grainau-Eibsee
   * (a check station), Osterfelderkopf and Zugspitzplatt. measuredCm: the newest reading at or before computedUntil;
   * modelCm: the station point's depth at computedUntil.
   */
  stations: { station: string; elev: number; measuredCm: number | null; modelCm: number }[];
}

/** The engine's whole state (grid state, station points, snapshots, readings and status), one buffer. */
export interface Saved { version: 1; grid: { w: number; h: number }; bytes: Uint8Array }

/**
 * An hourly reading is used only when it differs from the station point's depth by more than max(minCm, share × the
 * reading): hourly depths are noisy (Zugspitzplatt read 38 → 33 → 39 cm over eight dry hours), and correcting each hour
 * by that noise makes the snow above 1800 m jitter. The band is wider than the noise of the recorded hourly series.
 */
export const HOURLY_DEADBAND = Object.freeze({ minCm: 2, share: 0.05 });

/**
 * New snow under this depth (mm) is reported as 0: a trace. DWD reports new snow in whole centimetres, so below half a
 * centimetre it reads 0; and the decaying `fresh` of the model keeps 0.7 % of a snowfall after ten days.
 */
export const FRESH_TRACE_MM = 5;
/** Density (kg/m³) new snow is shown at in SnowFields.freshMm. */
const FRESH_RHO = 100;
const CAP_MM = 65535;

/** Snapshots are taken at this hour of each day (UTC): the daily stations' morning reading, the one that arrives late. */
const SNAPSHOT_HOUR = 6 * HOUR;
/** The snapshots reach at least this far behind the computed hour. */
const SNAPSHOT_BEHIND = 48 * HOUR;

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

const floorHour = (ms: number): number => Math.floor(ms / HOUR) * HOUR;
/** The hour whose correction a reading at `ms` belongs to: the hour ending at or after it. */
const ceilHour = (ms: number): number => Math.ceil(ms / HOUR) * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();
const keyOf = (r: Reading): string => `${r.station}@${r.at}`;
const depthCm = (s: SnowState): number => (s.swe[0] > 0 ? (s.swe[0] / s.rho[0]) * 100 : 0);
const mm = (swe: number, rho: number): number => (swe > 0 ? Math.min(CAP_MM, Math.round((1000 * swe) / rho)) : 0);

/** The state that is advanced and corrected; snapshots are copies of it. */
interface Core {
  /** The grid's snowpack; its hour is the core's hour. */
  s: SnowState;
  /** One 1 × 1 state per POINT_STATIONS entry, at the same hour. */
  points: SnowState[];
  /** Corrections are done for every hour up to and including this one. */
  doneThrough: number;
  correctedAt: number | null;
  filledHours: number;
  quietReadings: number;
}

const ARRAYS = ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP', 'fresh'] as const;

function cloneCore(c: Core): Core {
  return { s: cloneState(c.s), points: c.points.map(cloneState), doneThrough: c.doneThrough, correctedAt: c.correctedAt,
    filledHours: c.filledHours, quietReadings: c.quietReadings };
}

function checkForcing(f: Forcing): void {
  if (!(Number.isFinite(f.t0) && floorHour(f.t0) === f.t0 && Number.isInteger(f.n) && f.n >= 0 && Number.isFinite(f.observedUntil))) {
    throw new DataError(`forcing: start ${f.t0}, ${f.n} hours, observed until ${f.observedUntil}: expected a whole hour, a count and a time`);
  }
  for (const key of ['tV', 'tS', 'rhV', 'rhS', 'precipV', 'cloudV', 'cloudS', 'solarS', 'windS', 'filled'] as const) {
    if (!(f[key].length >= f.n)) throw new DataError(`forcing: ${key} has ${f[key].length} hours, expected ${f.n}`);
  }
}

// Typed arrays are saved in the platform's byte order; every platform the app runs on is little-endian.
const LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
const MAGIC = 'GSNE';

export class SnowEngine {
  private readonly grid: SnowGrid;
  private readonly pointGrids: SnowGrid[];
  private seasonStart = 0;
  private core!: Core;
  /** Ascending by hour, each taken on arriving at its hour, before that hour's correction. */
  private snapshots: Core[] = [];
  /** Every kept reading of the season, by station and time; `readings` the same, sorted by time and station. */
  private byKey = new Map<string, Reading>();
  private readings: Reading[] = [];
  /** Keys of the readings that were skipped: never applied, not even in a later re-run. */
  private skipped = new Set<string>();
  private observedUntil = 0;

  /** An engine with no snow anywhere at `seasonStartMs` (a whole hour). */
  constructor(grid: SnowGrid, seasonStartMs: number) {
    if (!(Number.isFinite(seasonStartMs) && floorHour(seasonStartMs) === seasonStartMs)) {
      throw new RangeError(`snow engine: season start ${seasonStartMs} is not a whole hour`);
    }
    this.grid = grid;
    this.pointGrids = POINT_STATIONS.map((id) => flatPoint(STATIONS[id].elev));
    this.reset(seasonStartMs);
  }

  private reset(start: number): void {
    this.seasonStart = start;
    this.core = { s: newState(this.grid, start), points: this.pointGrids.map((g) => newState(g, start)),
      doneThrough: start - HOUR, correctedAt: null, filledHours: 0, quietReadings: 0 };
    this.snapshots = [];
    this.byKey = new Map();
    this.readings = [];
    this.skipped = new Set();
    this.observedUntil = start;
  }

  /**
   * Advances to the last observed hour at or before `nowMs` (never past the forcing's observed part), correcting at
   * each hour with usable readings. `readings` may hold any readings (the caller's whole store, or only new ones):
   * those of other stations or of an earlier season are ignored, those already seen change nothing, and a new or
   * changed one for an hour already computed re-runs from a snapshot (see the module comment). A state from before the
   * season of `nowMs` is reset to an empty one at that season's start. Throws DataError, and changes nothing, when the
   * forcing is malformed or does not reach back to the hour the run must start from (the stored hour, the snapshot of a
   * re-run, or the new season's start): the message names that hour, so the caller can fetch from it.
   */
  update(forcing: Forcing, readings: Reading[], nowMs: number): SnowStatus {
    if (!Number.isFinite(nowMs)) throw new RangeError(`snow engine: now is ${nowMs}`);
    checkForcing(forcing);
    const season = seasonStart(new Date(nowMs)).getTime();
    const reset = season > this.seasonStart;
    const start = reset ? season : this.seasonStart;
    const known = reset ? new Map<string, Reading>() : this.byKey;
    const doneThrough = reset ? start - HOUR : this.core.doneThrough;
    const curHour = reset ? start : this.core.s.hour;
    const snapshots = reset ? [] : this.snapshots;

    // New or changed readings (within the input the last one of a station and time wins).
    const incoming = new Map<string, Reading>();
    for (const r of readings) {
      if (!KEPT.has(r.station) || !(Number.isFinite(r.at) && r.at >= start) || !(Number.isFinite(r.depthCm) && r.depthCm >= 0)) continue;
      incoming.set(keyOf(r), { station: r.station, elev: STATIONS[r.station].elev, at: r.at, depthCm: r.depthCm });
    }
    const changed = [...incoming.values()].filter((r) => known.get(keyOf(r))?.depthCm !== r.depthCm);

    // Those for an hour already corrected: re-run from the newest snapshot at or before the earliest, or skip.
    let rewind: Core | null = null;
    const skip: string[] = [];
    for (const r of changed) {
      const hour = ceilHour(r.at);
      if (!CORRECTING.has(r.station) || hour > doneThrough) continue;
      let snap: Core | null = null;
      for (const c of snapshots) if (c.s.hour <= hour) snap = c;
      if (!snap || curHour - hour > horizon(r.station)) skip.push(keyOf(r));
      else if (!rewind || snap.s.hour < rewind.s.hour) rewind = snap;
    }

    const from = rewind ? rewind.s.hour : curHour;
    const observedEnd = Math.min(forcing.observedUntil, forcing.t0 + forcing.n * HOUR);
    let target = Math.max(from, Math.min(floorHour(nowMs), observedEnd));
    if (rewind) target = Math.max(target, Math.min(curHour, observedEnd));
    if (target > from && forcing.t0 > from) {
      throw new DataError(`forcing does not reach back to ${iso(from)}: it starts at ${iso(forcing.t0)}`);
    }

    // Nothing has changed so far; from here on the engine moves.
    if (reset) this.reset(season);
    for (const r of changed) this.byKey.set(keyOf(r), r);
    if (changed.length > 0) {
      this.readings = [...this.byKey.values()].sort((a, b) => a.at - b.at || (a.station < b.station ? -1 : a.station > b.station ? 1 : 0));
    }
    for (const k of skip) this.skipped.add(k);
    if (rewind) {
      const hour = rewind.s.hour;
      this.core = cloneCore(rewind);
      this.snapshots = this.snapshots.filter((c) => c.s.hour <= hour);
    }
    this.run(forcing, target);
    this.observedUntil = forcing.observedUntil;
    return this.status();
  }

  /** The snow at the computed hour. */
  fieldsNow(): SnowFields {
    return this.fields(this.core.s);
  }

  /**
   * The snow at each of `timesMs` (ascending), run on from a copy of the state with `forcing` (observed and forecast
   * hours alike, without corrections); the engine does not change. Each SnowFields is at the whole hour at or before its
   * time. Times before the computed hour, and times beyond the end of the forcing, are dropped: the result is then
   * shorter than `timesMs`. Throws RangeError for times not ascending and DataError when the forcing does not reach back
   * to the computed hour.
   */
  forecast(forcing: Forcing, timesMs: number[]): SnowFields[] {
    checkForcing(forcing);
    for (let k = 0; k < timesMs.length; k++) {
      if (!Number.isFinite(timesMs[k]) || (k > 0 && timesMs[k] < timesMs[k - 1])) {
        throw new RangeError(`snow forecast: times must be ascending numbers (${k}: ${timesMs[k]})`);
      }
    }
    const end = forcing.t0 + forcing.n * HOUR;
    const out: SnowFields[] = [];
    let s: SnowState | null = null;
    for (const t of timesMs) {
      const hour = floorHour(t);
      if (hour < this.core.s.hour) continue;
      if (hour > end) break;
      s ??= cloneState(this.core.s);
      if (hour > s.hour) {
        if (forcing.t0 > s.hour) throw new DataError(`forcing does not reach back to ${iso(s.hour)}: it starts at ${iso(forcing.t0)}`);
        advance(this.grid, forcing, s, hour);
      }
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

  /**
   * The whole engine in one buffer: 'GSNE', a little-endian u32 length, a JSON header (season, status, station keys,
   * readings, and per state its hour and counters), zero padding to 4 bytes, then per state (the current one, then the
   * snapshots by hour) the grid's swe, rho, albedo, sweP, rhoP, albedoP, fresh (float32, w·h each) followed by the same
   * seven of each station point.
   */
  save(): Saved {
    if (!LITTLE_ENDIAN) throw new RangeError('snow engine: saving needs a little-endian platform');
    const cores = [this.core, ...this.snapshots];
    const head = {
      w: this.grid.w, h: this.grid.h, seasonStart: this.seasonStart, observedUntil: this.observedUntil,
      stations: POINT_STATIONS,
      readings: this.readings.map((r) => [r.station, r.at, r.depthCm, this.skipped.has(keyOf(r)) ? 1 : 0]),
      cores: cores.map((c) => ({ hour: c.s.hour, doneThrough: c.doneThrough, correctedAt: c.correctedAt, filledHours: c.filledHours,
        quietReadings: c.quietReadings })),
    };
    const json = new TextEncoder().encode(JSON.stringify(head));
    const dataAt = align4(8 + json.length);
    const perCore = this.perCore();
    const out = new Uint8Array(dataAt + cores.length * perCore * 4);
    for (let k = 0; k < 4; k++) out[k] = MAGIC.charCodeAt(k);
    new DataView(out.buffer).setUint32(4, json.length, true);
    out.set(json, 8);
    const data = new Float32Array(out.buffer, dataAt);
    let o = 0;
    for (const c of cores) {
      for (const s of [c.s, ...c.points]) {
        for (const key of ARRAYS) {
          data.set(s[key], o);
          o += s[key].length;
        }
      }
    }
    return { version: 1, grid: { w: this.grid.w, h: this.grid.h }, bytes: out };
  }

  /** The engine saved by save(), on `grid`. Throws DataError on a wrong version, grid size, length or content. */
  static restore(grid: SnowGrid, saved: Saved): SnowEngine {
    const fail = (why: string): never => { throw new DataError(`saved snow state: ${why}`); };
    if (!LITTLE_ENDIAN) throw new RangeError('snow engine: restoring needs a little-endian platform');
    if (saved?.version !== 1) fail(`version ${String(saved?.version)}, expected 1`);
    if (saved.grid?.w !== grid.w || saved.grid?.h !== grid.h) {
      fail(`for a ${saved.grid?.w} × ${saved.grid?.h} grid, not ${grid.w} × ${grid.h}`);
    }
    const bytes = saved.bytes;
    if (!(bytes instanceof Uint8Array) || bytes.length < 8) fail(`${bytes?.length ?? 0} bytes, shorter than its header`);
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (magic !== MAGIC) fail(`magic is ${JSON.stringify(magic)}, expected "${MAGIC}"`);
    const jsonLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
    if (8 + jsonLength > bytes.length) fail(`header of ${jsonLength} bytes runs past the end (${bytes.length} bytes)`);
    let head: Record<string, unknown>;
    try {
      head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + jsonLength)));
    } catch (e) {
      return fail(`header cannot be read (${(e as Error).message})`);
    }
    const num = (v: unknown, what: string): number => (typeof v === 'number' && Number.isFinite(v) ? v : fail(`${what} is ${JSON.stringify(v)}`));
    const hour = (v: unknown, what: string): number => {
      const h = num(v, what);
      return floorHour(h) === h ? h : fail(`${what} ${h} is not a whole hour`);
    };
    const count = (v: unknown, what: string): number => {
      const n = num(v, what);
      return Number.isInteger(n) && n >= 0 ? n : fail(`${what} ${n} is not a count`);
    };
    if (head?.w !== grid.w || head?.h !== grid.h) fail(`header is for a ${head?.w} × ${head?.h} grid, not ${grid.w} × ${grid.h}`);
    const start = hour(head.seasonStart, 'season start');
    if (JSON.stringify(head.stations) !== JSON.stringify(POINT_STATIONS)) fail(`stations ${JSON.stringify(head.stations)} are not ${JSON.stringify(POINT_STATIONS)}`);
    if (!Array.isArray(head.readings)) fail('readings are not a list');
    if (!Array.isArray(head.cores) || head.cores.length === 0) fail('no state');

    const e = new SnowEngine(grid, start);
    e.observedUntil = num(head.observedUntil, 'observed until');
    for (const [k, item] of (head.readings as unknown[]).entries()) {
      const v = Array.isArray(item) ? item : [];
      const station = typeof v[0] === 'string' ? v[0] : '';
      if (v.length !== 4 || !KEPT.has(station)) fail(`reading ${k} is ${JSON.stringify(item)}`);
      const r: Reading = { station, elev: STATIONS[station].elev, at: num(v[1], `reading ${k} time`), depthCm: num(v[2], `reading ${k} depth`) };
      if (!(r.depthCm >= 0) || r.at < start || (v[3] !== 0 && v[3] !== 1)) fail(`reading ${k} is ${JSON.stringify(item)}`);
      e.byKey.set(keyOf(r), r);
      e.readings.push(r);
      if (v[3] === 1) e.skipped.add(keyOf(r));
    }
    if (e.byKey.size !== e.readings.length) fail('a reading is listed twice');
    for (let k = 1; k < e.readings.length; k++) if (e.readings[k].at < e.readings[k - 1].at) fail('readings are not in time order');

    const metas = head.cores as Record<string, unknown>[];
    const perCore = e.perCore();
    const dataAt = align4(8 + jsonLength);
    const expected = dataAt + metas.length * perCore * 4;
    if (bytes.length !== expected) fail(`expected ${expected} bytes, got ${bytes.length}`);
    const data = new Float32Array(bytes.slice(dataAt).buffer);
    let o = 0;
    const cores = metas.map((m, k): Core => {
      const what = `state ${k}`;
      const at = hour(m?.hour, `${what} hour`);
      const correctedAt = m.correctedAt === null ? null : hour(m.correctedAt, `${what} correction hour`);
      const c: Core = { s: newState(grid, at), points: e.pointGrids.map((g) => newState(g, at)),
        doneThrough: hour(m.doneThrough, `${what} corrected-through hour`), correctedAt,
        filledHours: count(m.filledHours, `${what} filled hours`), quietReadings: count(m.quietReadings, `${what} quiet readings`) };
      if (at < start || c.doneThrough < at - HOUR || c.doneThrough > at) fail(`${what} at ${iso(at)} is out of order`);
      for (const [p, s] of [c.s, ...c.points].entries()) {
        for (const key of ARRAYS) {
          const a = data.subarray(o, o + s[key].length);
          o += s[key].length;
          for (let i = 0; i < a.length; i++) {
            const v = a[i];
            if (!(v >= 0 && v < Infinity) || (key === 'rho' || key === 'rhoP' ? v === 0 : false)) {
              fail(`${what}, ${p === 0 ? 'grid' : `point ${POINT_STATIONS[p - 1]}`}: ${key}[${i}] is ${v}`);
            }
          }
          s[key].set(a);
        }
      }
      return c;
    });
    for (let k = 2; k < cores.length; k++) if (!(cores[k].s.hour > cores[k - 1].s.hour)) fail('snapshots are not in time order');
    if (cores.length > 1 && cores[cores.length - 1].s.hour > cores[0].s.hour) fail('a snapshot is newer than the state');
    e.core = cores[0];
    e.snapshots = cores.slice(1);
    return e;
  }

  // -------------------------------------------------------------------------------------------- inside

  /** Floats per saved state: seven arrays of the grid and of each station point. */
  private perCore(): number {
    return ARRAYS.length * (this.grid.w * this.grid.h + this.pointGrids.length);
  }

  /** Advances to `target`, correcting at every hour with readings that has not been corrected yet. */
  private run(forcing: Forcing, target: number): void {
    const c = this.core;
    const takeFrom = target - SNAPSHOT_BEHIND - DAY;        // older snapshots would be dropped at once
    const hours: number[] = [];                              // ascending, as the readings are
    for (let k = this.firstAfter(c.doneThrough); k < this.readings.length; k++) {
      const r = this.readings[k];
      const hour = ceilHour(r.at);
      if (hour > target) break;
      if (!CORRECTING.has(r.station) || this.skipped.has(keyOf(r))) continue;
      if (hours[hours.length - 1] !== hour) hours.push(hour);
    }
    for (const hour of hours) {
      this.advanceTo(forcing, hour, takeFrom);
      this.correctAt(hour);
      c.doneThrough = hour;
    }
    this.advanceTo(forcing, target, takeFrom);
    c.doneThrough = Math.max(c.doneThrough, c.s.hour);
    this.prune();
  }

  /** Advances the grid and the station points to `hour`, taking a snapshot at each snapshot hour after `takeFrom`. */
  private advanceTo(forcing: Forcing, hour: number, takeFrom: number): void {
    const c = this.core;
    while (c.s.hour < hour) {
      const next = Math.floor((c.s.hour - SNAPSHOT_HOUR) / DAY) * DAY + DAY + SNAPSHOT_HOUR;
      const stop = Math.min(hour, next);
      const { filledHours } = advance(this.grid, forcing, c.s, stop);
      for (const [k, p] of c.points.entries()) advance(this.pointGrids[k], forcing, p, stop);
      c.filledHours += filledHours;
      // update() checked that the forcing holds every hour up to its target.
      if (c.s.hour !== stop) throw new Error(`snow engine: the forcing stopped at ${iso(c.s.hour)}`);
      c.doneThrough = stop - HOUR;
      if (stop === next && next > takeFrom) {
        this.snapshots.push(cloneCore(c));
        this.prune();
      }
    }
  }

  /** Drops the snapshots not needed to reach SNAPSHOT_BEHIND behind the current hour. */
  private prune(): void {
    const limit = this.core.s.hour - SNAPSHOT_BEHIND;
    let base = 0;
    for (let k = 0; k < this.snapshots.length; k++) if (this.snapshots[k].s.hour <= limit) base = k;
    if (base > 0) this.snapshots.splice(0, base);
  }

  /** Index of the first reading later than `ms`. */
  private firstAfter(ms: number): number {
    let lo = 0;
    let hi = this.readings.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.readings[mid].at <= ms) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** The correction at `hour` (the state is there) by the readings of the hour ending then. */
  private correctAt(hour: number): void {
    const c = this.core;
    const use: Reading[] = [];
    for (let k = this.firstAfter(hour - HOUR); k < this.readings.length; k++) {
      const r = this.readings[k];
      if (r.at > hour) break;
      if (!CORRECTING.has(r.station) || this.skipped.has(keyOf(r))) continue;
      if (STATIONS[r.station].kind !== 'daily') {
        const model = depthCm(c.points[POINT_STATIONS.indexOf(r.station)]);
        if (Math.abs(r.depthCm - model) <= Math.max(HOURLY_DEADBAND.minCm, HOURLY_DEADBAND.share * r.depthCm)) {
          c.quietReadings++;
          continue;
        }
      }
      use.push(r);
    }
    if (use.length === 0) return;
    const cellOf = (station: string): Cell | null => {
      const p = c.points[POINT_STATIONS.indexOf(station)];
      return p ? { swe: p.swe[0], rho: p.rho[0], albedo: p.albedo[0] } : null;
    };
    const corr = correctionFor(use, cellOf, hour);
    if (!corr) return;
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
    for (let i = 0; i < n; i++) {
      depthMm[i] = mm(s.swe[i], s.rho[i]);
      pisteDepthMm[i] = g.piste[i] > 0 ? mm(s.sweP[i], s.rhoP[i]) : depthMm[i];
      const fresh = (s.fresh[i] * 1000) / FRESH_RHO;
      freshMm[i] = fresh < FRESH_TRACE_MM ? 0 : Math.min(CAP_MM, Math.round(fresh));
    }
    return { at: s.hour, w: g.w, h: g.h, depthMm, pisteDepthMm, freshMm };
  }
}

const align4 = (n: number): number => Math.ceil(n / 4) * 4;
