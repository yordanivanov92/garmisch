/**
 * The snow on the page: starts the snow worker (worker.ts) with the baked start, holds the frames and the view it
 * sends, and asks it for rounds. The page never runs the engine.
 *
 * Modes: 'live' refreshes at start, then every 30 min while the page is visible (no timer runs while it is hidden;
 * back in view, the schedule restarts from then, with a round at once if the last one is more than 10 min old: see
 * roundDue); 'baked' shows the baked state's frames and never refreshes; 'off' has no frames, and the map draws as
 * without snow. A build without a baked snow start is 'off' (one console.info); a start that cannot be used, or a
 * worker that cannot be made, too (one console.warn).
 *
 * Frames come in sets (protocol.ts): a new set replaces the frames only once it is complete, and the old buffers are
 * dropped then. Until the first set, the frames are the baked start's own frame.
 */
import { DataError, loadSnowStart, type Fetcher, type SnowStart } from '../data/load';
import { capacitorNative, type HttpDeps } from '../net/http';
import { serveNativeRelay } from '../net/nativeRelay';
import type { SnowFrame } from './frames';
import type { FromWorker, ToWorker } from './protocol';
import type { SnowDepth, SnowView } from './service';

export type SnowMode = 'off' | 'baked' | 'live';

export interface SnowClient {
  /** The worker's last view; null before the first one, and when the snow is off. */
  view(): SnowView | null;
  /** The frames to show, ascending in time; none when the snow is off. */
  frames(): readonly SnowFrame[];
  /** Resolves once the first whole set of frames is in, or there will be none (off, failed, disposed). For tests: pictures
   *  wait for it, the map does not. */
  readonly loaded?: Promise<void>;
  /** Calls cb on new frames or a new view; returns a function that stops the calls. */
  onChange(cb: () => void): () => void;
  /** A round now (live mode only); the 30 min schedule restarts from it. */
  refresh(): void;
  /** Depth at world point (x, z) at the computed hour; null when the snow is off or the point is outside the snow grid. */
  depthAt(x: number, z: number): Promise<SnowDepth | null>;
  /** Stops the timers and the worker. */
  dispose(): void;
}

const MINUTE = 60_000;
const ROUND_EVERY_MS = 30 * MINUTE;
const STALE_AFTER_MS = 10 * MINUTE;

export interface SnowClientOptions {
  /** The map's data directory (relative to the page). Default 'data/'. */
  base?: string;
  /** For tests: makes the worker. */
  worker?: () => Worker;
  /** The phone's native HTTP; default capacitorNative() (null in a browser: the worker then uses fetch). */
  native?: HttpDeps['native'];
}

/**
 * Whether a round is due on return to view, given the time since the last round by the monotonic clock
 * (performance.now) and by the wall clock (Date.now): more than 10 min by the larger of the two. The monotonic clock may
 * stand still while the phone sleeps; the wall clock goes on then, but can be set back: a wall time that went back (not
 * a number, or negative) counts for nothing, and the monotonic one decides. Each round takes both clocks anew, so a
 * wall clock set forward gives one round, not one at every return.
 */
export function roundDue(sinceMonotonicMs: number, sinceWallMs: number): boolean {
  const wall = sinceWallMs >= 0 ? sinceWallMs : 0;
  return Math.max(sinceMonotonicMs, wall) > STALE_AFTER_MS;
}

/** Calls every listener; one that throws does not keep the others from being called, and is logged at its first throw. */
function notifier(listeners: Set<() => void>): () => void {
  const reported = new WeakSet<() => void>();
  return () => {
    for (const cb of [...listeners]) {
      try {
        cb();
      } catch (e) {
        if (!reported.has(cb)) console.error('snow: a listener of the snow client failed', e);
        reported.add(cb);
      }
    }
  };
}

function offClient(): SnowClient {
  return {
    view: () => null, frames: () => [], onChange: () => () => {}, refresh: () => {},
    depthAt: () => Promise.resolve(null), dispose: () => {}, loaded: Promise.resolve(),
  };
}

/** The snow client of `mode` over the baked start; with no start (null), the snow is off whatever the mode. */
export function createSnowClient(mode: SnowMode, start: SnowStart | null, opts: SnowClientOptions = {}): SnowClient {
  if (mode === 'off' || start === null) return offClient();
  const worker = opts.worker ? opts.worker() : new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  const native = opts.native === undefined ? capacitorNative() : opts.native;
  const stopRelay = native ? serveNativeRelay(worker, native) : () => {};
  const send = (msg: ToWorker) => worker.postMessage(msg);

  let frames: readonly SnowFrame[] = [start.frame];
  let view: SnowView | null = null;
  let incoming: { set: number; frames: SnowFrame[] } | null = null;
  const listeners = new Set<() => void>();
  const depths = new Map<number, (d: SnowDepth | null) => void>();
  let depthSeq = 0;
  let disposed = false;
  const changed = notifier(listeners);
  let setLoaded = () => {};
  const loaded = new Promise<void>((resolve) => { setLoaded = resolve; });

  // live: rounds on a timer that runs only while the page is visible
  let timer = 0;
  let lastMonotonic = -Infinity;
  let lastWall = -Infinity;
  const round = () => {
    lastMonotonic = performance.now();
    lastWall = Date.now();
    send({ type: 'refresh' });
  };
  const schedule = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => { round(); schedule(); }, ROUND_EVERY_MS);
  };
  const onVisibility = () => {
    window.clearTimeout(timer);
    timer = 0;
    if (document.hidden) return;
    if (roundDue(performance.now() - lastMonotonic, Date.now() - lastWall)) round();
    schedule();
  };

  const stop = () => {
    if (disposed) return;
    disposed = true;
    setLoaded();
    if (mode === 'live') {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    }
    stopRelay();
    worker.terminate();
    for (const resolve of depths.values()) resolve(null);
    depths.clear();
  };
  const fail = (reason: string) => {
    console.warn(`snow: the snow cannot run (${reason}); snow is off`);
    stop();
    frames = [];
    view = null;
    incoming = null;
    changed();
  };

  worker.addEventListener('message', (e: MessageEvent) => {
    const msg = e.data as FromWorker;
    switch (msg.type) {
      case 'view':
        view = msg.view;
        changed();
        break;
      case 'frame':
        if (incoming?.set !== msg.set) incoming = { set: msg.set, frames: [] };
        incoming.frames.push(msg.frame);
        break;
      case 'frames':
        if (incoming?.set === msg.set) frames = incoming.frames;
        incoming = null;
        view = msg.view;
        changed();
        setLoaded();
        break;
      case 'depth':
        depths.get(msg.id)?.(msg.depth);
        depths.delete(msg.id);
        break;
      case 'failed':
        fail(msg.reason);
        break;
      default:
        break; // nativeCall: the relay answers it
    }
  });
  worker.addEventListener('error', (e: ErrorEvent) => { if (!disposed) fail(e.message || 'the worker did not start'); });

  // the grid is copied: the page's start keeps its own
  send({ type: 'init', mode, base: new URL(opts.base ?? 'data/', location.href).href, grid: start.grid, meta: start.meta, native: native !== null });
  if (mode === 'live') {
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) {
      round();
      schedule();
    }
  }

  return {
    view: () => view,
    frames: () => frames,
    loaded,
    onChange: (cb) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    refresh: () => {
      if (mode !== 'live' || disposed || document.hidden) return;
      round();
      schedule();
    },
    depthAt: (x, z) => {
      if (disposed) return Promise.resolve(null);
      const id = ++depthSeq;
      return new Promise((resolve) => {
        depths.set(id, resolve);
        send({ type: 'depth', id, x, z });
      });
    },
    dispose: () => {
      stop();
      listeners.clear();
    },
  };
}

/**
 * Plain fetch for the app's own files, where an HTML page in place of a data file (the dev and preview servers' fallback
 * for a path they do not have) answers 404: no data file is HTML.
 */
const ownFile: Fetcher = async (path) => {
  const res = await fetch(path);
  return res.ok && (res.headers.get('content-type') ?? '').includes('text/html') ? new Response('not found', { status: 404 }) : res;
};

/**
 * The snow client of `mode` over the baked start in `base`, at once: the map does not wait for the snow. Until the start
 * is loaded (plain fetch: the app's own files never go through the polite Http) it has no frames; then it is the client
 * createSnowClient makes, and its listeners hear of it. Never fails: a build without a baked start (404) is 'off' with
 * one console.info; a start that cannot be used, or a worker that cannot be made, is 'off' with one console.warn naming
 * why. `opts.get` reads the start (for tests; default: fetch).
 */
export function loadSnowClient(mode: SnowMode, base = 'data/', opts: SnowClientOptions & { get?: Fetcher } = {}): SnowClient {
  if (mode === 'off') return offClient();
  return lateClient(startClient(mode, base, opts));
}

async function startClient(mode: SnowMode, base: string, opts: SnowClientOptions & { get?: Fetcher }): Promise<SnowClient> {
  let start: SnowStart;
  try {
    start = await loadSnowStart(base, opts.get ?? ownFile);
  } catch (e) {
    const why = (e as Error)?.message || String(e);
    if (e instanceof DataError && /: HTTP 404$/.test(why)) console.info(`snow: this build has no baked snow (${why}); snow is off`);
    else console.warn(`snow: the baked snow cannot be used (${why}); snow is off`);
    return offClient();
  }
  try {
    return createSnowClient(mode, start, { ...opts, base });
  } catch (e) {
    console.warn(`snow: the snow worker cannot be started (${(e as Error)?.message || String(e)}); snow is off`);
    return offClient();
  }
}

/** A client that is 'off' until `ready` gives the real one, then passes everything on to it. */
function lateClient(ready: Promise<SnowClient>): SnowClient {
  let inner: SnowClient | null = null;
  let disposed = false;
  const listeners = new Set<() => void>();
  const changed = notifier(listeners);
  void ready.then((client) => {
    if (disposed) {
      client.dispose();
      return;
    }
    inner = client;
    client.onChange(changed);
    changed();
  });
  return {
    view: () => inner?.view() ?? null,
    frames: () => inner?.frames() ?? [],
    loaded: ready.then((client) => client.loaded),
    onChange: (cb) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    refresh: () => inner?.refresh(),
    depthAt: (x, z) => ready.then((client) => (disposed ? null : client.depthAt(x, z))),
    dispose: () => {
      disposed = true;
      inner?.dispose();
      listeners.clear();
    },
  };
}
