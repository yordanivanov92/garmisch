/**
 * Where the app keeps the live state between runs: one text, saveLive's (persist.ts). Two stores with one shape:
 * memoryLiveStore (tests) and idbLiveStore (the app). A write replaces the text whole or not at all.
 */
export interface LiveStore {
  /** The last text written, or null when there is none. */
  read(): Promise<string | null>;
  /** Replaces the text; rejects, keeping the last one, when it cannot be written. */
  write(text: string): Promise<void>;
}

/** A store in memory. failNextWrite() makes the next write fail, as storage that is full. */
export function memoryLiveStore(): LiveStore & { failNextWrite(): void } {
  let text: string | null = null;
  let failNext = false;
  return {
    async read() {
      return text;
    },
    async write(t) {
      if (failNext) {
        failNext = false;
        throw new Error('live store: write failed (as asked)');
      }
      text = String(t);
    },
    failNextWrite() {
      failNext = true;
    },
  };
}

const STORE = 'live';
const KEY = 'state';

/**
 * A store in IndexedDB (database `name`, default 'garmisch-live'; object store 'live', the text under the key
 * 'state'). Each read and write is one transaction driven by request callbacks only: nothing else is awaited inside
 * it, so it cannot commit half-way. Writes commit in the order they were made.
 */
export function idbLiveStore(name = 'garmisch-live'): LiveStore {
  let db: Promise<IDBDatabase> | null = null;
  /** The open database; a failed open, or a connection the browser closed, is forgotten so the next call opens again. */
  const open = (): Promise<IDBDatabase> => {
    if (db) return db;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 1); // may throw (storage turned off): rejects this promise
      req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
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

  /** Runs one request in its own transaction and resolves with its result once the transaction has committed. */
  const run = async <T>(mode: IDBTransactionMode, request: (s: IDBObjectStore) => IDBRequest): Promise<T> => {
    const d = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = d.transaction(STORE, mode);
      let result: T;
      const req = request(tx.objectStore(STORE));
      req.onsuccess = () => { result = req.result as T; };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? new Error('live store: transaction aborted'));
    });
  };

  return {
    async read() {
      const v = await run<unknown>('readonly', (s) => s.get(KEY));
      return typeof v === 'string' ? v : null;
    },
    async write(text) {
      await run<IDBValidKey>('readwrite', (s) => s.put(String(text), KEY));
    },
  };
}
