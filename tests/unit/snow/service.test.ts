import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { loadSnowStart, loadSnowStartState, type Fetcher, type SnowStartMeta } from '../../../src/data/load';
import type { Http, HttpAnswer, HttpBody, HttpFailure } from '../../../src/net/http';
import { crc32 } from '../../../src/snow/checksum';
import { SnowEngine, type Saved } from '../../../src/snow/engine';
import type { SnowFrame } from '../../../src/snow/frames';
import { unpackSnowGrid, type SnowGrid } from '../../../src/snow/grid';
import { dailyUrl, poiUrl, STATIONS, type Reading } from '../../../src/snow/observations';
import { SUMMIT, VALLEY } from '../../../src/snow/params';
import { readingsOf } from '../../../src/snow/persist';
import type { ServiceMessage } from '../../../src/snow/protocol';
import { SnowService, type SnowView } from '../../../src/snow/service';
import { memoryStore, type SnowStore, type WeatherRows } from '../../../src/snow/store';
import { firstForecastOf } from '../../../src/snow/rows';
import { buildForcing, type BrightSkyRow } from '../../../src/snow/weather';
import { FIXTURE_BASE, readFileFetcher } from '../../fixtures/serve';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SOURCES = resolve(__dirname, '../../fixtures/snow/start');
const floorHour = (ms: number) => Math.floor(ms / HOUR) * HOUR;

let grid: SnowGrid;
let meta: SnowStartMeta;
/** The fixture's frozen weather rows (24 November to 7 December 2026, 05:00 UTC). */
const fixtureRows: Record<string, BrightSkyRow[]> = {};

beforeAll(async () => {
  const start = await loadSnowStart(FIXTURE_BASE, readFileFetcher);
  grid = unpackSnowGrid(start.grid);
  meta = start.meta;
  for (const dwd of [VALLEY.dwd, SUMMIT.dwd]) {
    fixtureRows[dwd] = (JSON.parse(readFileSync(resolve(SOURCES, `weather-${dwd}.json`), 'utf8')) as { rows: BrightSkyRow[] }).rows;
  }
});

/** The baked state's hour (5 December 2026, 05:00 UTC) and the hour of its first forecast row. */
const BAKED = Date.UTC(2026, 11, 5, 5);
const FORECAST_END = Date.UTC(2026, 11, 7, 5);

/**
 * The weather servers as the service sees them. `present` is the true time: Bright Sky labels the fixture's rows from
 * its hour on as forecast (from MOSMIX), the rows before it as observed, and serves only the rows of the asked window
 * (both ends included) up to `forecastHours` after the present. The DWD files are the frozen ones.
 */
interface World {
  present: number;
  /** The Date header of every answer (serverMs); false: none can be read. */
  dateHeader: boolean;
  forecastHours: number;
  /** URLs (or parts of them) that fail as if offline. */
  offline: string[];
  /** URLs (or parts of them) that fail with the given kind (a status answer, a host in back-off, a timeout). */
  fail?: Record<string, HttpFailure['kind']>;
  /** Rewrites a station's rows before they are served. */
  rows?: (dwd: string, rows: BrightSkyRow[]) => BrightSkyRow[];
  /** Answer bodies by URL part, served instead of the fixture's. */
  bodies: Record<string, unknown>;
}

function scriptedHttp(world: World, now: () => number): Http & { urls: string[] } {
  const urls: string[] = [];
  const failure = (): HttpFailure => ({ ok: false, kind: 'offline', retryAtMs: now() + MINUTE });
  const ok = <T>(body: T): HttpAnswer<T> => ({ ok: true, body, receivedMs: now(), serverMs: world.dateHeader ? world.present : null });
  return {
    urls,
    async get<T>(url: string, as: HttpBody): Promise<HttpAnswer<T> | HttpFailure> {
      urls.push(url);
      await Promise.resolve();
      if (world.offline.some((part) => url.includes(part))) return failure();
      const kind = Object.entries(world.fail ?? {}).find(([part]) => url.includes(part))?.[1];
      if (kind) return { ok: false, kind, status: kind === 'status' ? 503 : undefined, retryAtMs: now() + MINUTE };
      const own = Object.keys(world.bodies).find((part) => url.includes(part));
      if (own !== undefined) return ok(world.bodies[own] as T);
      const u = new URL(url);
      if (u.hostname === 'api.brightsky.dev') {
        expect(as).toBe('json');
        const dwd = u.searchParams.get('dwd_station_id')!;
        const from = Date.parse(u.searchParams.get('date')!);
        const to = Date.parse(u.searchParams.get('last_date')!);
        const firstForecast = floorHour(world.present);
        let rows = fixtureRows[dwd].filter((r) => {
          const t = Date.parse(r.timestamp);
          return t >= from && t <= to && t < firstForecast + world.forecastHours * HOUR;
        });
        if (world.rows) rows = world.rows(dwd, rows);
        const weather = rows.map((r) => ({ ...r, source_id: Date.parse(r.timestamp) >= firstForecast ? 2 : 1 }));
        return ok({ weather, sources: [{ id: 1, observation_type: 'historical' }, { id: 2, observation_type: 'forecast' }] } as T);
      }
      const file = resolve(SOURCES, u.pathname.split('/').pop()!);
      if (as === 'text') return ok(readFileSync(file, 'latin1') as T);
      return ok(new Uint8Array(readFileSync(file)) as T);
    },
  };
}

/** A memory store that counts what is written and can fail its next state write. */
function countingStore(inner = memoryStore()) {
  const writes: { kind: 'state' | 'rows'; bytes: number; snapshots: number; allSnapshots: boolean }[] = [];
  let failState = false;
  const store: SnowStore & { failNextWrite(): void; failNextStateWrite(): void } = {
    readState: () => inner.readState(),
    readRows: () => inner.readRows(),
    clearState: () => inner.clearState(),
    async writeState(saved: Saved) {
      if (failState) {
        failState = false;
        throw new Error('snow store: write failed (as asked)');
      }
      await inner.writeState(saved);
      writes.push({ kind: 'state', bytes: saved.current.length + saved.newSnapshots.reduce((n, s) => n + s.bytes.length, 0),
        snapshots: saved.newSnapshots.length, allSnapshots: saved.newSnapshots.length === saved.keep.length });
    },
    async writeRows(rows: WeatherRows) {
      await inner.writeRows(rows);
      writes.push({ kind: 'rows', bytes: JSON.stringify(rows).length, snapshots: 0, allSnapshots: false });
    },
    failNextWrite: () => inner.failNextWrite(),
    failNextStateWrite: () => { failState = true; },
  };
  return { store, writes };
}

/** A service on the fixture with a device clock, the scripted servers and a log of what it posts. */
function harness(opts: { store?: SnowStore; world?: Partial<World>; device?: number; meta?: SnowStartMeta } = {}) {
  const world: World = { present: Date.UTC(2026, 11, 6, 0, 30), dateHeader: true, forecastHours: 1000, offline: [], bodies: {}, ...opts.world };
  const clock = { device: opts.device ?? world.present };
  const http = scriptedHttp(world, () => clock.device);
  const store = opts.store ?? memoryStore();
  const posted: { msg: ServiceMessage; transfer: Transferable[] }[] = [];
  const bakedReads: string[] = [];
  const get: Fetcher = (path) => { bakedReads.push(path); return readFileFetcher(path); };
  const service = new SnowService({ http, store, now: () => clock.device, base: FIXTURE_BASE, grid, meta: opts.meta ?? meta, get,
    post: (msg, transfer = []) => posted.push({ msg, transfer }) });
  /** The frame sets completed so far, in order, and the views posted. */
  const sets = (): SnowFrame[][] => {
    const out: SnowFrame[][] = [];
    const open = new Map<number, SnowFrame[]>();
    for (const { msg } of posted) {
      if (msg.type === 'frame') open.set(msg.set, [...(open.get(msg.set) ?? []), msg.frame]);
      if (msg.type === 'frames') out.push(open.get(msg.set) ?? []);
    }
    return out;
  };
  const views = (): SnowView[] => posted.flatMap(({ msg }) => (msg.type === 'view' || msg.type === 'frames' ? [msg.view] : []));
  const view = (): SnowView => views()[views().length - 1];
  return { service, world, clock, http, store, posted, sets, views, view, bakedReads };
}

afterEach(() => { vi.restoreAllMocks(); });

/** A Z917_ reading the bake does not have (its readings are on the hour). */
const EXTRA: Reading = { station: 'Z917_', elev: STATIONS.Z917_.elev, at: Date.UTC(2026, 11, 5, 3, 20), depthCm: 87 };

/** The baked state with `extra` taken in, saved whole, and the baked rows: a state the app saved before a new bake. */
async function bakedWith(extra: Reading): Promise<{ saved: Saved; rows: WeatherRows }> {
  const { parts, rows } = await loadSnowStartState(FIXTURE_BASE, meta, readFileFetcher);
  const engine = SnowEngine.restore(grid, parts, { hourlyCopies: 1 });
  engine.update(buildForcing(rows.valley.rows, rows.summit.rows, new Date(firstForecastOf(rows))), [extra], BAKED + 30 * MINUTE);
  return { saved: engine.save({ allSnapshots: true }), rows };
}

/** Whether the store's saved state holds `r`. */
async function holds(store: SnowStore, r: Reading): Promise<boolean> {
  const saved = await store.readState();
  return saved !== null && readingsOf(saved.parts.current).some((s) => s.station === r.station && s.at === r.at && s.depthCm === r.depthCm);
}

/** The current part `current` as if saved for the grid of `fingerprint` (16 hex digits): its CRC still right. */
function reprint(current: Uint8Array, fingerprint: string): Uint8Array {
  const out = current.slice();
  for (let k = 0; k < 8; k++) out[16 + k] = parseInt(fingerprint.slice(2 * k, 2 * k + 2), 16);
  new DataView(out.buffer).setUint32(12, crc32(out.subarray(16)), true);
  return out;
}

/** The weather requests among `urls`. */
const weatherUrls = (urls: string[]) => urls.filter((u) => u.includes('api.brightsky.dev'));

test('service starts offline from the baked state', async () => {
  const h = harness({ world: { offline: ['https://'] }, device: Date.UTC(2026, 11, 5, 6, 30) });
  await h.service.start();
  expect(h.view().phase).toBe('baked');
  expect(h.view().computedUntil).toBe(BAKED);
  // the "now" frame first, alone, then the whole set
  const sets = h.sets();
  expect(sets).toHaveLength(2);
  expect(sets[0].map((f) => f.at)).toEqual([Date.UTC(2026, 11, 5, 6, 30)]);
  expect(sets[1].map((f) => f.at)).toEqual([Date.UTC(2026, 11, 5, 6, 30), ...[12, 18, 24, 30, 36, 42, 48].map((k) => Date.UTC(2026, 11, 5) + k * HOUR)]);
  expect(h.view().frames).toEqual(sets[1].map((f) => ({ at: f.at })));
  const before = h.posted.length;

  await h.service.refresh();
  expect(h.view().phase).toBe('offline');
  expect(h.view().lastSuccessMs).toBeNull();
  expect(h.view().computedUntil).toBe(BAKED);
  // frames stay: nothing new was posted but views
  expect(h.posted.slice(before).every(({ msg }) => msg.type === 'view')).toBe(true);
  expect(h.view().frames).toEqual(sets[1].map((f) => ({ at: f.at })));
  expect(await h.store.readState()).toBeNull();
});

test('a refresh updates, saves, and posts a full frame set', async () => {
  const { store, writes } = countingStore();
  const h = harness({ store });
  await h.service.start();
  const setsBefore = h.sets().length;
  await h.service.refresh();
  const v = h.view();
  expect(v.phase).toBe('current');
  expect(v.clockDiffers).toBe(false);
  // observed to the hour before the first forecast row (00:00), so computed to 5 December 23:00
  expect(v.observedUntil).toBe(Date.UTC(2026, 11, 5, 23));
  expect(v.computedUntil).toBe(Date.UTC(2026, 11, 5, 23));
  expect(v.lastSuccessMs).toBe(h.world.present);
  expect(v.stations.map((s) => s.station)).toEqual(['01550', '01734', 'Z917_', 'Z914_']);
  expect(v.provisional).toEqual(meta.provisional);

  const sets = h.sets();
  expect(sets).toHaveLength(setsBefore + 1);
  const frames = sets[sets.length - 1];
  expect(frames[0].at).toBe(Math.floor(h.clock.device / MINUTE) * MINUTE);
  expect(frames.length).toBeLessThanOrEqual(29);
  expect(frames.map((f) => f.at).slice(1)).toEqual([6, 12, 18, 24].map((k) => Date.UTC(2026, 11, 6) + k * HOUR));
  for (const f of frames.slice(1)) expect(f.at <= FORECAST_END).toBe(true);
  expect(v.frames).toEqual(frames.map((f) => ({ at: f.at })));
  // every frame in its own buffer, transferred
  for (const { msg, transfer } of h.posted) {
    if (msg.type !== 'frame') continue;
    expect(msg.frame.rgba.length).toBe(grid.w * grid.h * 4);
    expect(msg.frame.rgba.byteOffset).toBe(0);
    expect(msg.frame.rgba.buffer.byteLength).toBe(grid.w * grid.h * 4);
    expect(transfer).toEqual([msg.frame.rgba.buffer]);
  }

  // the store holds the round's state: restored, it is at the same hour
  const saved = await store.readState();
  expect(saved).not.toBeNull();
  expect(SnowEngine.restore(grid, saved!.parts).status().computedUntil).toBe(v.computedUntil);
  // the first save after the baked start writes every snapshot (the store had none), then rows before state
  expect(writes.map((w) => w.kind)).toEqual(['rows', 'state']);
  expect(writes[1].allSnapshots).toBe(true);

  // depth at a world point, from the engine; none outside the snow grid
  const cell = grid.w * Math.floor(grid.h / 2) + Math.floor(grid.w / 2);
  // world (0, 0) is the grid's centre
  const x = (Math.floor(grid.w / 2) + 0.5 - grid.w / 2) * grid.cell;
  const z = (Math.floor(grid.h / 2) + 0.5 - grid.h / 2) * grid.cell;
  const d = h.service.depthAt(x, z)!;
  expect(d.elev).toBeCloseTo(grid.elev[cell], 3);
  expect(d.naturalCm).toBeGreaterThanOrEqual(0);
  expect(d.pisteCm === null).toBe(!(grid.piste[cell] > 0));
  expect(h.service.depthAt(-grid.w * grid.cell, 0)).toBeNull();
});

test('a restart restores what the last round saved and fetches only the window', async () => {
  const { store, writes } = countingStore();
  const first = harness({ store });
  await first.service.start();
  await first.service.refresh();
  const computed = first.view().computedUntil;

  const next = harness({ store, world: { present: first.world.present + HOUR } });
  await next.service.start();
  expect(next.view().phase).toBe('restored');
  expect(next.view().computedUntil).toBe(computed);
  // the baked state is not read again
  expect(next.bakedReads).toEqual([]);
  expect(next.sets().length).toBeGreaterThanOrEqual(1);

  const written = writes.length;
  await next.service.refresh();
  // the window: from 48 h before the last observed stored hour (not the season start) to 7 days ahead
  const weather = weatherUrls(next.http.urls);
  expect(weather).toHaveLength(2);
  for (const url of weather) {
    const u = new URL(url);
    expect(Date.parse(u.searchParams.get('date')!)).toBe(Date.UTC(2026, 11, 5, 23) - 48 * HOUR);
    expect(Date.parse(u.searchParams.get('last_date')!)).toBe(next.clock.device + 7 * DAY);
  }
  expect(next.view().phase).toBe('current');
  expect(next.view().computedUntil).toBe(Date.UTC(2026, 11, 6, 0));
  // no snapshot is new within the hour: the round writes the rows and the current part only
  const state = writes.slice(written).filter((w) => w.kind === 'state');
  expect(state).toHaveLength(1);
  expect(state[0].snapshots).toBe(0);
});

test('a wrong clock does not reset the season', async () => {
  const present = Date.UTC(2026, 11, 6, 0, 30);
  const season = [Date.UTC(2026, 9, 1), Date.UTC(2027, 9, 1)];
  // set ahead into next October; the servers' Date tells the true time
  const ahead = harness({ device: Date.UTC(2027, 9, 20, 12), world: { present } });
  await ahead.service.start();
  await ahead.service.refresh();
  let v = ahead.view();
  expect(v.clockDiffers).toBe(true);
  expect(v.clockOffsetMs).toBe(present - Date.UTC(2027, 9, 20, 12));
  expect(v.computedUntil).toBe(Date.UTC(2026, 11, 5, 23));
  expect(v.computedUntil >= season[0] && v.computedUntil < season[1]).toBe(true);
  expect(v.phase).toBe('current');
  expect(ahead.sets().at(-1)![0].at).toBe(present);

  // a day behind, and no answer tells the server's time: the first forecast row does
  const behind = harness({ device: present - DAY, world: { present, dateHeader: false } });
  await behind.service.start();
  await behind.service.refresh();
  v = behind.view();
  expect(v.clockDiffers).toBe(true);
  expect(v.computedUntil).toBe(Date.UTC(2026, 11, 5, 23));
  expect(v.phase).toBe('current');
  // the window asked first ended a day early: one more fetch per station in the same round, to the true week ahead
  const weather = weatherUrls(behind.http.urls);
  expect(weather).toHaveLength(4);
  expect(Date.parse(new URL(weather[3]).searchParams.get('last_date')!)).toBe(floorHour(present) + 7 * DAY);

  // set ahead with nothing to tell the true time: the window lies in the future and brings nothing; nothing resets
  const blind = harness({ device: Date.UTC(2027, 9, 20, 12), world: { present, dateHeader: false } });
  await blind.service.start();
  await blind.service.refresh();
  v = blind.view();
  expect(v.computedUntil).toBe(BAKED);
  expect(v.phase).toBe('waiting');
  expect(v.lastSuccessMs).toBeNull();
});

test('a failed write is repaired by the next round', async () => {
  const { store, writes } = countingStore();
  const day = Date.UTC(2026, 11, 6, 0, 30);
  const h = harness({ store, world: { present: day } });
  await h.service.start();
  await h.service.refresh();
  const first = h.view().computedUntil;

  // the next round crosses 06 UTC (a new snapshot); its state write fails
  h.world.present = h.clock.device = day + 12 * HOUR;
  store.failNextStateWrite();
  await h.service.refresh();
  expect(h.view().phase).toBe('current');
  expect(h.view().computedUntil).toBe(day + 12 * HOUR - 30 * MINUTE - HOUR);
  const restart = harness({ store, world: { present: h.world.present } });
  await restart.service.start();
  expect(restart.view().phase).toBe('restored');
  expect(restart.view().computedUntil).toBe(first);

  // the round after writes every snapshot again, and a restart restores it
  h.world.present = h.clock.device = day + 18 * HOUR;
  const written = writes.length;
  await h.service.refresh();
  const state = writes.slice(written).filter((w) => w.kind === 'state');
  expect(state).toHaveLength(1);
  expect(state[0].allSnapshots).toBe(true);
  const again = harness({ store, world: { present: h.world.present } });
  await again.service.start();
  expect(again.view().phase).toBe('restored');
  expect(again.view().computedUntil).toBe(h.view().computedUntil);

  // a failed rows write: the round still ends as usual
  h.world.present = h.clock.device = day + 19 * HOUR;
  store.failNextWrite();
  await h.service.refresh();
  expect(h.view().phase).toBe('current');
  expect(h.view().computedUntil).toBe(Date.UTC(2026, 11, 6, 18));
});

test('a partial answer keeps the old frames', async () => {
  // the summit's answer has no temperature in the window, the forecast is short (the fixture's reaches 29 hours past
  // the present; this one 24), an hourly file is empty
  const h = harness({ world: {
    forecastHours: 24,
    rows: (dwd, rows) => (dwd === SUMMIT.dwd ? rows.map((r) => ({ ...r, temperature: null })) : rows),
    bodies: { [poiUrl('Z917_')]: '' },
  } });
  await h.service.start();
  await h.service.refresh();
  let v = h.view();
  expect(v.phase).toBe('current');
  expect(v.computedUntil).toBe(Date.UTC(2026, 11, 5, 23));
  const frames = h.sets().at(-1)!;
  expect(frames.map((f) => f.at)).toEqual([h.world.present, ...[6, 12, 18].map((k) => Date.UTC(2026, 11, 6) + k * HOUR)]);

  // an answer that cannot be read: state and frames stay, the phase says waiting
  h.world.present = h.clock.device += HOUR;
  h.world.bodies[`dwd_station_id=${SUMMIT.dwd}`] = { weather: [{ temperature: 1 }], sources: [] };
  const posted = h.posted.length;
  await h.service.refresh();
  v = h.view();
  expect(v.phase).toBe('waiting');
  expect(v.computedUntil).toBe(Date.UTC(2026, 11, 5, 23));
  expect(h.posted.slice(posted).every(({ msg }) => msg.type === 'view')).toBe(true);
  expect(v.frames).toEqual(frames.map((f) => ({ at: f.at })));
});

test('a forcing that does not reach back to the state is fetched once more from where the run starts', async () => {
  // the store holds the baked state (5 December, 05:00) but rows only from 5 December, 20:00 (as if the rows were lost)
  const store = memoryStore();
  const { parts } = await loadSnowStartState(FIXTURE_BASE, meta, readFileFetcher);
  await store.writeState(parts);
  const from = Date.UTC(2026, 11, 5, 20);
  const late = (rows: BrightSkyRow[]) => rows.filter((r) => Date.parse(r.timestamp) >= from && Date.parse(r.timestamp) < Date.UTC(2026, 11, 6));
  await store.writeRows({ valley: { rows: late(fixtureRows[VALLEY.dwd]), firstForecastAt: Date.UTC(2026, 11, 6) },
    summit: { rows: late(fixtureRows[SUMMIT.dwd]), firstForecastAt: Date.UTC(2026, 11, 6) } });
  // the first answer is cut the same way; the one asked from the state's hour is whole
  let calls = 0;
  const h = harness({ store, world: { rows: (_dwd, rows) => (calls++ < 2 ? rows.filter((r) => Date.parse(r.timestamp) >= from) : rows) } });
  await h.service.start();
  expect(h.view().phase).toBe('restored');
  await h.service.refresh();
  const weather = weatherUrls(h.http.urls);
  expect(weather).toHaveLength(4);
  for (const url of weather.slice(2)) expect(Date.parse(new URL(url).searchParams.get('date')!)).toBe(BAKED);
  expect(h.view().phase).toBe('current');
  expect(h.view().computedUntil).toBe(Date.UTC(2026, 11, 5, 23));
});

test('a saved state for another grid gives way to the baked start; its readings and the rows are kept until a save', async () => {
  const OTHER = '0123456789abcdef';
  const { saved } = await bakedWith(EXTRA);
  const store = memoryStore();
  await store.writeState({ ...saved, grid: { ...saved.grid, fingerprint: OTHER }, current: reprint(saved.current, OTHER), keep: [], newSnapshots: [] });
  const old = await store.readState();
  expect(readingsOf(old!.parts.current)).toContainEqual(EXTRA);
  const rows: WeatherRows = {
    valley: { rows: fixtureRows[VALLEY.dwd].slice(0, 200), firstForecastAt: null },
    summit: { rows: fixtureRows[SUMMIT.dwd].slice(0, 200), firstForecastAt: null },
  };
  await store.writeRows(rows);
  const info = vi.spyOn(console, 'info');

  // the first session after the change is offline: no update succeeds, and the old state stays as the only copy
  const offline = harness({ store, world: { offline: ['https://'] } });
  await offline.service.start();
  expect(offline.view().phase).toBe('baked');
  expect(offline.view().computedUntil).toBe(BAKED);
  await offline.service.refresh();
  expect(offline.view().phase).toBe('offline');
  expect(await store.readState()).toEqual(old);
  expect(await store.readRows()).toEqual(rows);

  // the next session decodes the readings again; its first successful round saves them with its own state
  const online = harness({ store });
  await online.service.start();
  expect(online.view().phase).toBe('baked');
  expect(online.view().computedUntil).toBe(BAKED);
  await online.service.refresh();
  expect(online.view().phase).toBe('current');
  const now = await store.readState();
  expect(now!.parts.grid.fingerprint).toBe(meta.fingerprint);
  expect(await holds(store, EXTRA)).toBe(true);
  expect(SnowEngine.restore(grid, now!.parts).status().computedUntil).toBe(online.view().computedUntil);

  // a third start finds a state on the app's grid: restored, no grid change, no baked read
  const third = harness({ store, world: { present: online.world.present + HOUR } });
  await third.service.start();
  expect(third.view().phase).toBe('restored');
  expect(third.bakedReads).toEqual([]);
  await third.service.refresh();
  expect(await holds(store, EXTRA)).toBe(true);
  expect(info).not.toHaveBeenCalled();
});

test('an old state whose readings cannot be decoded is dropped with one console.info; the start goes on', async () => {
  for (const current of [new Uint8Array(16), reprint((await bakedWith(EXTRA)).saved.current, '0123456789abcdef').subarray(0, 40)]) {
    const store = memoryStore();
    await store.writeState({ version: 2, grid: { w: grid.w, h: grid.h, fingerprint: '0123456789abcdef' }, current, keep: [], newSnapshots: [] });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const h = harness({ store });
    await h.service.start();
    expect(h.view().phase).toBe('baked');
    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0][0])).toMatch(/^snow: /);
    await h.service.refresh();
    expect(h.view().phase).toBe('current');
    expect(await holds(store, EXTRA)).toBe(false);
    info.mockRestore();
  }
});

test('a saved state older than the bake, on the same grid, wins: the app goes on from it', async () => {
  const { saved, rows } = await bakedWith(EXTRA);
  const store = memoryStore();
  await store.writeState(saved);
  await store.writeRows(rows);
  // the app was updated with a newer bake of the same grid, a day further on
  const newer: SnowStartMeta = { ...meta, computedUntil: meta.computedUntil + DAY, builtAt: meta.builtAt + DAY };
  const h = harness({ store, meta: newer });
  await h.service.start();
  expect(h.view().phase).toBe('restored');
  expect(h.view().computedUntil).toBe(BAKED);
  expect(h.bakedReads).toEqual([]);
  expect(await store.readRows()).toEqual(rows);
  expect(await holds(store, EXTRA)).toBe(true);

  await h.service.refresh();
  // the weather from 48 h before the end of the saved rows' observations (the saved state's hour), not from the bake's
  const weather = weatherUrls(h.http.urls);
  expect(weather).toHaveLength(2);
  for (const url of weather) expect(Date.parse(new URL(url).searchParams.get('date')!)).toBe(BAKED - 48 * HOUR);
  expect(h.view().phase).toBe('current');
  expect(h.view().computedUntil).toBe(Date.UTC(2026, 11, 5, 23));
  expect(await holds(store, EXTRA)).toBe(true);
});

/** A store over `inner` whose readState fails `failures` times (Infinity: always), counting the calls of each kind. */
function failingReads(inner: SnowStore, failures: number) {
  const calls = { readState: 0, readRows: 0, writeState: 0, writeRows: 0, clearState: 0 };
  const store: SnowStore = {
    readState: () => (++calls.readState <= failures ? Promise.reject(new Error('snow store: read failed (as asked)')) : inner.readState()),
    readRows: () => { calls.readRows++; return inner.readRows(); },
    writeState: (s) => { calls.writeState++; return inner.writeState(s); },
    writeRows: (r) => { calls.writeRows++; return inner.writeRows(r); },
    clearState: () => { calls.clearState++; return inner.clearState(); },
  };
  return { store, calls };
}

test('a store read that fails twice: this session runs from the baked start and writes nothing, with one console.warn', async () => {
  const inner = memoryStore();
  const first = harness({ store: inner });
  await first.service.start();
  await first.service.refresh();
  const kept = await inner.readState();
  const keptRows = await inner.readRows();

  const { store, calls } = failingReads(inner, Infinity);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const h = harness({ store, world: { present: first.world.present + HOUR } });
  await h.service.start();
  expect(calls.readState).toBe(2);
  expect(h.view().phase).toBe('baked');
  expect(h.view().computedUntil).toBe(BAKED);
  expect(h.sets().length).toBeGreaterThanOrEqual(1);
  await h.service.refresh();
  expect(h.view().phase).toBe('current');
  // frames still show
  expect(h.sets().at(-1)!.length).toBeGreaterThan(1);
  expect(calls).toMatchObject({ writeState: 0, writeRows: 0, clearState: 0 });
  expect(await inner.readState()).toEqual(kept);
  expect(await inner.readRows()).toEqual(keptRows);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0][0])).toMatch(/^snow: /);
});

test('a store read that fails once is tried again and goes on as usual', async () => {
  const inner = memoryStore();
  const first = harness({ store: inner });
  await first.service.start();
  await first.service.refresh();
  const { store, calls } = failingReads(inner, 1);
  const warn = vi.spyOn(console, 'warn');
  const h = harness({ store, world: { present: first.world.present + HOUR } });
  await h.service.start();
  expect(calls.readState).toBe(2);
  expect(h.view().phase).toBe('restored');
  await h.service.refresh();
  expect(calls.writeState).toBe(1);
  expect(warn).not.toHaveBeenCalled();
});

test('a weather server that says no, or a host in back-off, is waiting; no answer at all is offline', async () => {
  const cases: [Record<string, HttpFailure['kind']>, string][] = [
    [{ 'api.brightsky.dev': 'status' }, 'waiting'],
    [{ 'api.brightsky.dev': 'wait' }, 'waiting'],
    [{ [`dwd_station_id=${SUMMIT.dwd}`]: 'status' }, 'waiting'],
    [{ 'api.brightsky.dev': 'offline' }, 'offline'],
    [{ 'api.brightsky.dev': 'timeout' }, 'offline'],
    [{ [`dwd_station_id=${VALLEY.dwd}`]: 'timeout', [`dwd_station_id=${SUMMIT.dwd}`]: 'wait' }, 'offline'],
  ];
  for (const [fail, phase] of cases) {
    const h = harness({ world: { fail } });
    await h.service.start();
    await h.service.refresh();
    expect([fail, h.view().phase]).toEqual([fail, phase]);
    expect(h.view().computedUntil).toBe(BAKED);
  }
});

test('rounds do not overlap', async () => {
  const h = harness();
  await h.service.start();
  await Promise.all([h.service.refresh(), h.service.refresh()]);
  const urls = h.http.urls;
  expect(new Set(urls).size).toBe(urls.length);
  expect(weatherUrls(urls)).toHaveLength(2);
  expect(urls).toContain(poiUrl('Z914_'));
  expect(urls).toContain(dailyUrl('01550'));
  // the daily files are due again only after 6 hours
  h.world.present = h.clock.device += HOUR;
  await h.service.refresh();
  expect(h.http.urls.slice(urls.length).filter((u) => u.includes('/daily/'))).toEqual([]);
});
