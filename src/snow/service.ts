/**
 * The snow service: runs the snow engine for the app (in the snow worker, worker.ts). It starts from the state the app
 * saved last, or from the baked one; in rounds it fetches the weather and the stations' readings politely, updates the
 * engine, saves it, and runs the forecast into display frames. Pure: the network, the store, the clock and the
 * outlet for its messages are given (SnowDeps).
 *
 * The clock. Every answer whose server time can be read (HttpAnswer.serverMs) tells the true time; where none can, the
 * first forecast row of the weather answer does (Bright Sky's forecast starts at the present hour). A device clock more
 * than 6 h from it is taken as wrong (SnowView.clockDiffers): the engine, the fetch window and the frames then run on
 * the true time, the device clock plus clockOffsetMs. All times in a SnowView are true times.
 *
 * Saving. The store gets the engine's current part and only the snapshots it does not hold yet (SnowEngine.save), and
 * nothing when the state did not change. Rows are written before the state they were computed with, so a stored state
 * never runs ahead of the stored rows that hold its observations for long: a lost write is made up by the next fetch.
 */
import { DataError, loadSnowStartState, type Fetcher, type SnowStartMeta } from '../data/load';
import type { Http, HttpAnswer, HttpFailure } from '../net/http';
import { crc32 } from './checksum';
import { ForcingRangeError, SnowEngine, type SnowStatus } from './engine';
import { encodeFrame, frameTimes, type SnowFrame } from './frames';
import { cellAt, type SnowGrid } from './grid';
import { dailyUrl, mergeReadings, parseDailyZip, parsePoiCsv, poiUrl, type Reading } from './observations';
import { SUMMIT, VALLEY, seasonStart } from './params';
import type { ServiceMessage } from './protocol';
import { fetchWindow, firstForecastOf, forecastStart, mergeRows, type StationRows } from './rows';
import type { SnowStore, WeatherRows } from './store';
import { brightSkyUrl, buildForcing, trimRows, type BrightSkyRow, type Forcing } from './weather';

const HOUR = 3_600_000;
/** A device clock further than this from the true time is taken as wrong. */
const CLOCK_TOLERANCE_MS = 6 * HOUR;
/** Observations ending at most this long before now count as current. */
const CURRENT_LAG_MS = 3 * HOUR;
/** The daily station files are fetched again after this long. */
const DAILY_EVERY_MS = 6 * HOUR;
/** The engine keeps one hourly copy: a late hourly reading re-runs from a snapshot otherwise (memory on the phone). */
const ENGINE = { hourlyCopies: 1 } as const;
/** The hourly report stations (POI files): all three correct the model. */
const POI = ['10963', 'Z917_', 'Z914_'] as const;
/**
 * The daily stations whose readings the engine keeps: Garmisch-Partenkirchen corrects the model, Grainau-Eibsee is
 * shown on the snow card. The other daily stations are only for validating the model offline.
 */
const DAILY = ['01550', '01734'] as const;
const STATIONS_OF_WEATHER = { valley: VALLEY.dwd, summit: SUMMIT.dwd } as const;
type Side = keyof typeof STATIONS_OF_WEATHER;
const SIDES: Side[] = ['valley', 'summit'];

/**
 * baked/restored: started from the baked or the saved state, no round yet. updating: a round is running. current: the
 * last round brought weather and the observations reach to within 3 h of now. waiting: the last round reached the
 * servers but the observations lag, readings are waiting for them, or an answer could not be used. offline: the last
 * round could not fetch the weather. In every phase the frames and the state are the newest there are.
 */
export type SnowPhase = 'baked' | 'restored' | 'updating' | 'current' | 'waiting' | 'offline';

export interface SnowView {
  phase: SnowPhase;
  /** Epoch ms (true time): the hour the state is at, and the end of the observed weather it was given. */
  computedUntil: number; observedUntil: number;
  /** True time of the last round that brought weather rows; null if none since start. */
  lastSuccessMs: number | null;
  /** The device clock is more than 6 h off the true time; clockOffsetMs is true time minus device time then, else 0. */
  clockDiffers: boolean; clockOffsetMs: number;
  /** What the baked start had to do without, in plain words. */
  provisional: string[];
  stations: SnowStatus['stations']; lastReadingAt: number | null;
  /** The times of the frames now on the main thread (the last complete set). */
  frames: { at: number }[];
}

/** Depth at a point: natural snow, the piste's (null where the cell has no piste), and the snow cell's mean height. */
export interface SnowDepth { naturalCm: number; pisteCm: number | null; elev: number }

export interface SnowDeps {
  http: Http; store: SnowStore;
  /** The device clock (epoch ms). */
  now: () => number;
  /** The map's data directory (absolute in a worker): the baked start's state is read from it with `get`. */
  base: string;
  /** Reads the baked files: plain fetch in the app, never `http` (its native route would send them off the phone). */
  get: Fetcher;
  /** The snow grid and the baked start's description, as the page loaded them. */
  grid: SnowGrid; meta: SnowStartMeta;
  /** Sends a message to the page; a frame's buffer is in `transfer`. */
  post: (msg: ServiceMessage, transfer?: Transferable[]) => void;
}

/** A Bright Sky answer as the rows merge takes it; null for an answer without rows. */
interface Fetched { rows: BrightSkyRow[]; first: number | null; firstForecastAt: number }
type Window = { from: Date; to: Date };

const noRows = (): WeatherRows => ({ valley: { rows: [], firstForecastAt: null }, summit: { rows: [], firstForecastAt: null } });

/** The end of a station's stored observations: its first forecast hour, or the hour after its last row. */
function observedEnd(s: StationRows): number {
  if (s.firstForecastAt !== null) return s.firstForecastAt;
  let last = -Infinity;
  for (const r of s.rows) last = Math.max(last, Math.floor(Date.parse(r.timestamp) / HOUR) * HOUR);
  return last + HOUR;
}

/** `stored` with each station's `baked` rows merged in where they observe further (an app update with a newer bake). */
function withNewer(stored: WeatherRows, baked: WeatherRows): WeatherRows {
  const pick = (a: StationRows, b: StationRows) => (observedEnd(b) > observedEnd(a) ? mergeRows(a, b.rows, observedEnd(b)) : a);
  return { valley: pick(stored.valley, baked.valley), summit: pick(stored.summit, baked.summit) };
}

/** The rows and forecast start of an answer; null when it has no rows. Throws DataError for an answer of another shape. */
function readAnswer(json: unknown, url: string): Fetched | null {
  const rows = trimRows(json);
  if (rows.length === 0) return null;
  const { first, last } = forecastStart(json, url);
  return { rows, first, firstForecastAt: first ?? last + HOUR };
}

export class SnowService {
  private readonly deps: SnowDeps;
  private engine: SnowEngine | null = null;
  private rows: WeatherRows = noRows();
  private phase: SnowPhase = 'baked';
  private lastSuccessMs: number | null = null;
  private clockDiffers = false;
  private clockOffsetMs = 0;
  /** The next save writes every snapshot: the store does not hold them (a baked start, a failed write). */
  private saveAll = false;
  /** CRC-32 of the current part the store holds, null when unknown: an unchanged state is not written again. */
  private storedCurrent: number | null = null;
  /** Device time of the last fetch of the daily files. */
  private dailyAt: number | null = null;
  private set = 0;
  private shown: { at: number }[] = [];
  private started: Promise<void> | null = null;
  private round: Promise<void> | null = null;

  constructor(deps: SnowDeps) {
    this.deps = deps;
  }

  /** Restore the saved state, or the baked one; post its frames; never needs the network. */
  start(): Promise<void> {
    this.started ??= this.begin();
    return this.started;
  }

  /** One round: fetch what is due, update, save, run the forecast, post frames. Safe to call any time; rounds do not overlap. */
  refresh(): Promise<void> {
    this.round ??= this.runRound()
      .catch((e: unknown) => {
        // a fault, not the data: the round ends, saying so, rather than leave 'updating' forever
        if (this.phase === 'updating') this.finish('waiting');
        throw e;
      })
      .finally(() => { this.round = null; });
    return this.round;
  }

  /** Depth at world point (x, z) at the engine's computed hour; null before start and outside the snow grid. */
  depthAt(x: number, z: number): SnowDepth | null {
    const { grid } = this.deps;
    const i = cellAt(grid, x, z);
    if (!this.engine || i < 0) return null;
    return {
      naturalCm: this.engine.depthAt(x, z, false) * 100,
      pisteCm: grid.piste[i] > 0 ? this.engine.depthAt(x, z, true) * 100 : null,
      elev: grid.elev[i],
    };
  }

  // -------------------------------------------------------------------------------------------- start

  /**
   * The saved state if it is for this grid, can be read and is not older than the baked one; else the baked state
   * (a saved state of another grid, or one that cannot be read, is cleared; the rows stay). Throws DataError when the
   * baked state is needed and broken.
   */
  private async begin(): Promise<void> {
    const { store, grid, meta } = this.deps;
    const [stored, storedRows] = await Promise.all([store.readState().catch(() => null), store.readRows().catch(() => null)]);
    let engine: SnowEngine | null = null;
    if (stored) {
      if (stored.parts.grid.fingerprint === meta.fingerprint) {
        try {
          engine = SnowEngine.restore(grid, stored.parts, ENGINE);
          this.storedCurrent = crc32(stored.parts.current);
        } catch {
          engine = null;
        }
      }
      if (!engine) await store.clearState().catch(() => {});
    }
    let rows = storedRows;
    if (engine && engine.status().computedUntil >= meta.computedUntil) {
      this.phase = 'restored';
    } else {
      const baked = await loadSnowStartState(this.deps.base, meta, this.deps.get);
      engine = SnowEngine.restore(grid, baked.parts, ENGINE);
      rows = rows ? withNewer(rows, baked.rows) : baked.rows;
      this.saveAll = true;
      this.storedCurrent = null;
      this.phase = 'baked';
    }
    this.engine = engine;
    this.rows = rows ?? noRows();
    this.postFrames(this.deps.now(), true);
  }

  // -------------------------------------------------------------------------------------------- a round

  private async runRound(): Promise<void> {
    await this.start();
    const engine = this.engine!;
    this.phase = 'updating';
    this.postView();
    const { http } = this.deps;
    let serverSeen = false;
    const learn = (r: HttpAnswer<unknown> | HttpFailure): void => {
      if (!r.ok || r.serverMs === null) return;
      serverSeen = true;
      this.setClock(r.serverMs - r.receivedMs);
    };

    // Readings first: small files, and their answers tell the server's time before the weather window is chosen.
    const readings: Reading[] = [];
    for (const id of POI) {
      const r = await http.get<string>(poiUrl(id), 'text');
      learn(r);
      if (r.ok) readings.push(...attempt(() => parsePoiCsv(r.body, id)));
    }
    const device = this.deps.now();
    if (this.dailyAt === null || device - this.dailyAt >= DAILY_EVERY_MS) {
      let answered = true;
      for (const id of DAILY) {
        const r = await http.get<Uint8Array>(dailyUrl(id), 'bytes');
        learn(r);
        if (r.ok) readings.push(...await attemptAsync(() => parseDailyZip(r.body, id)));
        else if (r.kind !== 'status') answered = false;
      }
      if (answered) this.dailyAt = device;
    }

    // The weather of both stations for the window the stored rows and the (true) time ask for.
    const trueNow = () => this.deps.now() + this.clockOffsetMs;
    const windows = (rows: WeatherRows) => ({ valley: this.windowOf(rows.valley, trueNow()), summit: this.windowOf(rows.summit, trueNow()) });
    let asked = windows(this.rows);
    let got = await this.fetchWeather(asked);
    if (got === 'offline') return this.finish('offline');
    if (got === 'unreadable') return this.finish('waiting');
    let rows = this.merge(this.rows, got);
    // Without a server time, the first forecast row tells the time; a window it moves is fetched once more.
    const firsts = SIDES.map((s) => (got as Record<Side, Fetched | null>)[s]?.first).filter((t): t is number => t !== null && t !== undefined);
    if (!serverSeen && firsts.length > 0) {
      const before = this.clockOffsetMs;
      this.setClock(Math.min(...firsts) - this.deps.now());
      const again = windows(rows);
      if (this.clockOffsetMs !== before && SIDES.some((s) => again[s].to.getTime() > asked[s].to.getTime())) {
        asked = again;
        got = await this.fetchWeather(asked);
        if (got === 'offline') return this.finish('offline');
        if (got === 'unreadable') return this.finish('waiting');
        rows = this.merge(rows, got);
      }
    }
    const arrived = SIDES.some((s) => (got as Record<Side, Fetched | null>)[s] !== null);

    // Update; a forcing that does not reach back to where the run must start is fetched once more from there.
    const merged = mergeReadings([], readings);
    let status: SnowStatus;
    try {
      try {
        status = engine.update(this.forcingOf(rows), merged, trueNow());
      } catch (e) {
        if (!(e instanceof ForcingRangeError)) throw e;
        const from = new Date(e.needFromMs);
        const back = await this.fetchWeather({ valley: { from, to: asked.valley.to }, summit: { from, to: asked.summit.to } });
        if (back === 'offline') return this.finish('offline');
        if (back === 'unreadable') return this.finish('waiting');
        rows = this.merge(rows, back);
        status = engine.update(this.forcingOf(rows), merged, trueNow());
      }
    } catch (e) {
      if (e instanceof DataError) return this.finish('waiting');
      throw e;
    }

    const rowsChanged = rows !== this.rows;
    this.rows = rows;
    if (rowsChanged) await this.deps.store.writeRows(rows).catch(() => {});
    await this.save();
    if (arrived) this.lastSuccessMs = trueNow();
    const lagging = status.observedUntil < trueNow() - CURRENT_LAG_MS || status.pendingReadings > 0;
    this.phase = arrived && !lagging ? 'current' : 'waiting';
    this.postFrames(trueNow(), false);
  }

  /** Ends a round that leaves state and frames as they are. */
  private finish(phase: SnowPhase): void {
    this.phase = phase;
    this.postView();
  }

  /** Takes `offsetMs` (true time minus device time) as the clock's error if it is beyond the tolerance. */
  private setClock(offsetMs: number): void {
    this.clockDiffers = Math.abs(offsetMs) > CLOCK_TOLERANCE_MS;
    this.clockOffsetMs = this.clockDiffers ? offsetMs : 0;
  }

  private windowOf(rows: StationRows, nowMs: number): Window {
    return fetchWindow(rows, nowMs, seasonStart(new Date(nowMs)).getTime());
  }

  /**
   * Both stations' answers for their windows: 'offline' if either could not be fetched, 'unreadable' if either is not a
   * Bright Sky answer.
   */
  private async fetchWeather(w: Record<Side, Window>): Promise<Record<Side, Fetched | null> | 'offline' | 'unreadable'> {
    const urls = { valley: brightSkyUrl(STATIONS_OF_WEATHER.valley, w.valley.from, w.valley.to),
      summit: brightSkyUrl(STATIONS_OF_WEATHER.summit, w.summit.from, w.summit.to) };
    const [valley, summit] = await Promise.all(SIDES.map((s) => this.deps.http.get<unknown>(urls[s], 'json')));
    if (!valley.ok || !summit.ok) return 'offline';
    try {
      return { valley: readAnswer(valley.body, urls.valley), summit: readAnswer(summit.body, urls.summit) };
    } catch (e) {
      if (e instanceof DataError) return 'unreadable';
      throw e;
    }
  }

  private merge(rows: WeatherRows, got: Record<Side, Fetched | null>): WeatherRows {
    const one = (s: Side) => (got[s] ? mergeRows(rows[s], got[s].rows, got[s].firstForecastAt) : rows[s]);
    return got.valley || got.summit ? { valley: one('valley'), summit: one('summit') } : rows;
  }

  /** The forcing of all the rows. Throws DataError (no rows, a value missing at every hour). */
  private forcingOf(rows: WeatherRows): Forcing {
    return buildForcing(rows.valley.rows, rows.summit.rows, new Date(firstForecastOf(rows)));
  }

  /** Saves what changed; a failed write makes the next save write every snapshot. */
  private async save(): Promise<void> {
    const saved = this.engine!.save({ allSnapshots: this.saveAll });
    const current = crc32(saved.current);
    if (saved.newSnapshots.length === 0 && current === this.storedCurrent) return;
    try {
      await this.deps.store.writeState(saved);
      this.saveAll = false;
      this.storedCurrent = current;
    } catch {
      this.saveAll = true;
      this.storedCurrent = null;
    }
  }

  // -------------------------------------------------------------------------------------------- frames and view

  private view(): SnowView {
    const s = this.engine!.status();
    return {
      phase: this.phase, computedUntil: s.computedUntil, observedUntil: s.observedUntil, lastSuccessMs: this.lastSuccessMs,
      clockDiffers: this.clockDiffers, clockOffsetMs: this.clockOffsetMs, provisional: [...this.deps.meta.provisional],
      stations: s.stations, lastReadingAt: s.lastReadingAt, frames: this.shown.map(({ at }) => ({ at })),
    };
  }

  private postView(): void {
    this.deps.post({ type: 'view', view: this.view() });
  }

  /**
   * The frames from now (never before the computed hour) to the end of the forecast rows: with `nowFirst`, the "now"
   * frame alone first, so something shows while the rest is run. Where the rows give no frame (no rows, or now is past
   * their end), the one frame is the computed hour's.
   */
  private postFrames(nowMs: number, nowFirst: boolean): void {
    const cu = this.engine!.status().computedUntil;
    let forcing: Forcing | null = null;
    try {
      forcing = this.forcingOf(this.rows);
    } catch (e) {
      if (!(e instanceof DataError)) throw e;
    }
    const times = forcing ? frameTimes(Math.max(nowMs, cu), forcing.t0 + (forcing.n - 1) * HOUR) : [];
    if (nowFirst && times.length > 1) this.postSet(forcing, times.slice(0, 1));
    this.postSet(forcing, times);
  }

  /** One set of frames, each encoded into its own buffer and transferred as it is made, then the set's close. */
  private postSet(forcing: Forcing | null, times: number[]): void {
    const engine = this.engine!;
    const set = ++this.set;
    const at: number[] = [];
    const send = (frame: SnowFrame) => {
      at.push(frame.at);
      this.deps.post({ type: 'frame', set, frame }, [frame.rgba.buffer]);
    };
    if (forcing && times.length > 0) {
      try {
        engine.forecastEach(forcing, times, (fields, k) => send({ ...encodeFrame(fields), at: times[k] }));
      } catch (e) {
        // the checks come before the first frame: nothing of this set was sent
        if (!(e instanceof DataError)) throw e;
      }
    }
    if (at.length === 0) send(encodeFrame(engine.fieldsNow()));
    this.shown = at.map((t) => ({ at: t }));
    this.deps.post({ type: 'frames', set, view: this.view() });
  }
}

/** The readings of a file, or none if it cannot be read (an empty or cut file): the other stations still count. */
function attempt(read: () => Reading[]): Reading[] {
  try {
    return read();
  } catch (e) {
    if (e instanceof DataError) return [];
    throw e;
  }
}

async function attemptAsync(read: () => Promise<Reading[]>): Promise<Reading[]> {
  try {
    return await read();
  } catch (e) {
    if (e instanceof DataError) return [];
    throw e;
  }
}
