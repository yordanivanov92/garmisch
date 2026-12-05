/**
 * Where the app keeps its snow state between runs: the engine's saved parts (persist.ts) and the stations' weather rows.
 * Two stores with one shape: memoryStore (tests) and idbStore (the app).
 *
 * Both hold three things: the state record (format, grid, current part and the keep list), the snapshot parts by id, and
 * the rows (each station's with its first forecast hour). A state write checks, stages and commits all of its changes at once (one IndexedDB transaction): it is seen
 * whole or not at all. Bytes are stored as bytes (structured clone), never as text.
 */
import type { Saved, SavedParts, SavedSnapshot } from './persist';
import type { StationRows } from './rows';

/** Both stations' rows, each with its first forecast hour: what tells stored observations from stored forecast. */
export interface WeatherRows { valley: StationRows; summit: StationRows }

export interface SnowStore {
  /** The last state written, or null when there is none (never written, cleared, or a snapshot of it is missing). */
  readState(): Promise<{ parts: SavedParts } | null>;
  /**
   * Writes current and new snapshots and deletes what is not in keep, all or nothing. Rejects, changing nothing, when a
   * snapshot of `keep` is neither stored nor among `newSnapshots` (a store that lost a write): the caller then saves again
   * with every snapshot's bytes (save({ allSnapshots: true })).
   */
  writeState(saved: Saved): Promise<void>;
  readRows(): Promise<WeatherRows | null>;
  writeRows(rows: WeatherRows): Promise<void>;
  /** Removes the state and every snapshot; the rows stay. */
  clearState(): Promise<void>;
}

/** The state record: what readState needs besides the snapshots. */
interface StateRecord { version: 2; grid: Saved['grid']; current: Uint8Array; keep: { at: number; id: string }[] }

/** The changes a state write makes to a store holding the snapshots `storedIds`; throws if a kept snapshot is missing. */
function planWrite(saved: Saved, storedIds: Iterable<IDBValidKey>): { state: StateRecord; put: SavedSnapshot[]; remove: string[] } {
  const keepIds = new Set(saved.keep.map((k) => k.id));
  const fresh = new Map(saved.newSnapshots.filter((s) => keepIds.has(s.id)).map((s) => [s.id, s]));
  const stored = new Set([...storedIds].map(String));
  for (const id of keepIds) {
    if (!fresh.has(id) && !stored.has(id)) throw new Error(`snow store: snapshot ${id} is not stored; save all snapshots again`);
  }
  return {
    state: { version: saved.version, grid: { ...saved.grid }, current: tight(saved.current), keep: saved.keep.map(({ at, id }) => ({ at, id })) },
    put: [...fresh.values()].map((s) => ({ at: s.at, id: s.id, bytes: tight(s.bytes) })),
    remove: [...stored].filter((id) => !keepIds.has(id)),
  };
}

/** The parts of a state record with its snapshots, or null if one is missing. */
function partsOf(state: StateRecord | undefined, snapshots: (SavedSnapshot | undefined)[]): { parts: SavedParts } | null {
  if (!state || snapshots.some((s) => s === undefined)) return null;
  return { parts: { version: state.version, grid: state.grid, current: state.current, snapshots: snapshots as SavedSnapshot[] } };
}

/** Bytes that are their whole buffer: a structured clone of a view copies all of the buffer behind it. */
function tight(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
}

/** A store in memory. failNextWrite() makes the next write (of state or rows) fail half-way, as storage that fills up. */
export function memoryStore(): SnowStore & { failNextWrite(): void } {
  let state: StateRecord | undefined;
  let snapshots = new Map<string, SavedSnapshot>();
  let rows: WeatherRows | null = null;
  let failNext = false;
  const failHere = () => {
    if (!failNext) return;
    failNext = false;
    throw new Error('snow store: write failed (as asked)');
  };
  const copy = structuredClone;

  return {
    async readState() {
      return partsOf(state && copy(state), state?.keep.map((k) => snapshots.get(k.id)).map((s) => s && copy(s)) ?? []);
    },
    async writeState(saved) {
      // the transaction: changes go to copies, which replace the store's only at the end
      const plan = planWrite(saved, snapshots.keys());
      const next = new Map(snapshots);
      for (const s of plan.put) next.set(s.id, copy(s));
      failHere();
      for (const id of plan.remove) next.delete(id);
      const nextState = copy(plan.state);
      snapshots = next;
      state = nextState;
    },
    async readRows() {
      return rows && copy(rows);
    },
    async writeRows(r) {
      const next = copy(r);
      failHere();
      rows = next;
    },
    async clearState() {
      state = undefined;
      snapshots = new Map();
    },
    failNextWrite() {
      failNext = true;
    },
  };
}

const META = 'meta';
const SNAPSHOTS = 'snapshots';

/**
 * A store in IndexedDB (database `name`, default 'garmisch-snow'): object store 'meta' holds the state record under
 * 'state' and the rows under 'rows'; 'snapshots' holds the snapshot parts by id. Each read and write is one transaction,
 * driven by request callbacks only: nothing else is awaited inside it, so it cannot commit half-way.
 */
export function idbStore(name = 'garmisch-snow'): SnowStore {
  let db: Promise<IDBDatabase> | null = null;
  /** The open database; a failed open, or a connection the browser closed, is forgotten so the next call opens again. */
  const open = (): Promise<IDBDatabase> => {
    if (db) return db;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 1); // may throw (storage turned off): rejects this promise
      req.onupgradeneeded = () => {
        req.result.createObjectStore(META);
        req.result.createObjectStore(SNAPSHOTS, { keyPath: 'id' });
      };
      req.onsuccess = () => {
        const d = req.result;
        const forget = () => { if (db === opening) db = null; };
        d.onversionchange = () => { d.close(); forget(); };
        d.onclose = forget; // storage cleared or evicted
        resolve(d);
      };
      req.onerror = () => reject(req.error);
    });
    db = opening;
    opening.catch(() => { if (db === opening) db = null; });
    return opening;
  };

  /**
   * Runs `body` in one transaction over both object stores and resolves with what it set once the transaction has
   * committed. A throw in `body` or in a callback it set aborts the transaction.
   */
  const run = async <T>(mode: IDBTransactionMode, body: (tx: IDBTransaction, done: (v: T) => void, guard: (f: () => void) => () => void) => void): Promise<T> => {
    const d = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = d.transaction([META, SNAPSHOTS], mode);
      let result: T;
      let failure: unknown = null;
      const abort = (e: unknown) => {
        failure ??= e;
        try { tx.abort(); } catch { /* already finished */ }
      };
      const guard = (f: () => void) => () => {
        try { f(); } catch (e) { abort(e); }
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? tx.error ?? new Error('snow store: transaction aborted'));
      tx.onerror = () => { failure ??= tx.error; };
      guard(() => body(tx, (v) => { result = v; }, guard))();
    });
  };

  return {
    readState: () => run<{ parts: SavedParts } | null>('readonly', (tx, done, guard) => {
      const get = tx.objectStore(META).get('state');
      get.onsuccess = guard(() => {
        const state = get.result as StateRecord | undefined;
        if (!state) return done(null);
        const snaps: (SavedSnapshot | undefined)[] = state.keep.map(() => undefined);
        let left = state.keep.length;
        if (left === 0) done(partsOf(state, snaps));
        state.keep.forEach((k, i) => {
          const req = tx.objectStore(SNAPSHOTS).get(k.id);
          req.onsuccess = guard(() => {
            snaps[i] = req.result as SavedSnapshot | undefined;
            if (--left === 0) done(partsOf(state, snaps));
          });
        });
      });
    }),
    writeState: (saved) => run<void>('readwrite', (tx, done, guard) => {
      const snaps = tx.objectStore(SNAPSHOTS);
      const keys = snaps.getAllKeys();
      keys.onsuccess = guard(() => {
        const plan = planWrite(saved, keys.result);
        for (const s of plan.put) snaps.put(s);
        for (const id of plan.remove) snaps.delete(id);
        tx.objectStore(META).put(plan.state, 'state');
        done();
      });
    }),
    readRows: () => run<WeatherRows | null>('readonly', (tx, done, guard) => {
      const get = tx.objectStore(META).get('rows');
      get.onsuccess = guard(() => done((get.result as WeatherRows | undefined) ?? null));
    }),
    writeRows: (rows) => run<void>('readwrite', (tx, done) => {
      tx.objectStore(META).put(rows, 'rows');
      done();
    }),
    clearState: () => run<void>('readwrite', (tx, done) => {
      tx.objectStore(META).delete('state');
      tx.objectStore(SNAPSHOTS).clear();
      done();
    }),
  };
}
