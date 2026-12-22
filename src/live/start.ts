/**
 * The live client as the app runs it: mode, worker, store, the page's visibility and the map's names around
 * createLiveClient (client.ts).
 *
 * - createLive returns at once and does nothing until start(): the first map frame never waits for live data (main.ts
 *   starts it after that frame). start() loads the map's names, makes the worker, and starts the client.
 * - 'off' makes no worker, no timer and no listener; nothing is asked for. A worker that cannot be made gives the same,
 *   with one console.warn; names that cannot be loaded give live data without lifts, pistes and car parks matched, with
 *   one console.info.
 * - 'on': the worker fetches (src/live/worker.ts; on the phone through the page's native route, the shared relay), the
 *   state is kept in IndexedDB. 'fixture': no worker and no network; fixture.ts answers every source at its fixed clock,
 *   and the state is kept in memory only.
 * - The page's visibilitychange goes to client.visibilityChanged(): hidden, the client runs no timer at all; shown, it
 *   ticks and asks `due` at once. `due` measures every interval on the wall clock (Date.now, the engine's clock), which
 *   goes on while a phone sleeps; nothing here measures time away on the monotonic clock.
 */
import type { MapMeta } from '../data/formats';
import { capacitorNative, type HttpDeps } from '../net/http';
import type { Overlays } from '../overlays/hooks';
import {
  LIVE_DEFAULTS, createLiveClient, workerFetchParsed, type LiveClient, type LiveDeps, type LiveMatches, type LiveSettings,
  type WorkerPort,
} from './client';
import { isValidTime, liveNow, emptyLive } from './engine';
import { utmToWorld } from './geo';
import type { MapNames } from './names';
import { createSampler } from './sampler';
import { idbLiveStore, memoryLiveStore, type LiveStore } from './store';

export type LiveMode = 'off' | 'fixture' | 'on';

/** What the app gives the live client. */
export interface LiveContext {
  overlays: Overlays;
  /** The map: its frame (originE, originN) and extent. */
  meta: MapMeta;
  /** Height (m) of the map's logic grid at the app's world (x, z), the one the camera uses. */
  heightAt(x: number, z: number): number;
}

/** What start needs of the page (document). */
export interface PageLike {
  readonly hidden: boolean;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

/** What start needs of a Worker. */
export interface LiveWorkerPort extends WorkerPort { terminate(): void }

export interface LiveStartOptions {
  /** The map's names (mapNames of its features); a failure: nothing is matched, one console.info. Default: none. */
  names?: () => Promise<MapNames>;
  /** Makes the worker; default the module worker of worker.ts. */
  worker?: () => LiveWorkerPort;
  /** The phone's native HTTP; default capacitorNative() (null in a browser: the worker then fetches itself). */
  native?: HttpDeps['native'];
  /** Default document. */
  page?: PageLike;
  /** Default IndexedDB ('on') or memory ('fixture'). */
  store?: LiveStore;
  /** The layers sheet's switches (ui/layerSettings.ts); default LIVE_DEFAULTS. */
  settings?: () => LiveSettings;
}

const NO_NAMES: MapNames = { names: [], lifts: [], pistes: [] };
const NO_MATCHES: LiveMatches = Object.freeze({ lifts: new Map(), pistes: new Map(), carParks: new Map(), unmatched: [] });

/**
 * LiveDeps.heightAt from the app's logic grid: the live frame (geo.ts) and the app's are UTM 32N moved to an origin; a
 * point off the map has no height (NaN), so a square at the map's edge is averaged over its part on the map.
 */
function liveHeight(ctx: LiveContext): (x: number, z: number) => number {
  const o = utmToWorld(ctx.meta.originE, ctx.meta.originN);
  const halfX = (ctx.meta.W * ctx.meta.mPerPx) / 2, halfZ = (ctx.meta.H * ctx.meta.mPerPx) / 2;
  return (x, z) => {
    const ax = x - o.x, az = z - o.z;
    return Math.abs(ax) <= halfX && Math.abs(az) <= halfZ ? ctx.heightAt(ax, az) : NaN;
  };
}

/** The live client of `mode`, at once; nothing runs before start(). */
export function createLive(mode: LiveMode, ctx: LiveContext, opts: LiveStartOptions = {}): LiveClient {
  let inner: LiveClient | null = null;
  let disposed = false;
  let starting: Promise<void> | null = null;
  let shownTime: number | null = null;
  let stop = (): void => {};
  const idle = createSampler();
  const empty = emptyLive();
  const ticks = new Set<() => void>();
  const hookChanges = new Set<() => void>();
  let failed = false;
  /** No live data, for good: whoever follows the ticks is told once. */
  const fail = (): void => {
    if (disposed) return;
    failed = true;
    for (const cb of [...ticks]) cb();
  };

  const run = async (): Promise<void> => {
    if (mode === 'off') return;
    let names = NO_NAMES;
    try {
      if (opts.names) names = await opts.names();
    } catch (e) {
      console.info(`live: the map's features are not loaded (${(e as Error)?.message || String(e)}); lifts, pistes and car parks are not matched`);
    }
    if (disposed) return;
    const page = opts.page ?? document;
    let deps: Pick<LiveDeps, 'fetchParsed' | 'now' | 'store'>;
    if (mode === 'fixture') {
      const { FIXTURE_NOW, fixtureFetchParsed } = await import('./fixture');
      if (disposed) return;
      deps = { fetchParsed: fixtureFetchParsed(names), now: () => FIXTURE_NOW, store: opts.store ?? memoryLiveStore() };
    } else {
      let worker: LiveWorkerPort;
      try {
        worker = opts.worker ? opts.worker() : new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      } catch (e) {
        console.warn(`live: the live worker cannot be started (${(e as Error)?.message || String(e)}); no live data`);
        fail();
        return;
      }
      const relay = workerFetchParsed(worker, opts.native === undefined ? capacitorNative() : opts.native,
        typeof location === 'undefined' ? 'http://localhost' : location.origin);
      // a worker that fails later (its module does not load): every request is answered offline from then on
      const onError = (e: Event): void => {
        console.warn(`live: the live worker failed (${(e as ErrorEvent).message || 'it did not start'}); no live data`);
        worker.removeEventListener('error', onError as (e: MessageEvent) => void);
      };
      worker.addEventListener('error', onError as (e: MessageEvent) => void);
      stop = () => { relay.stop(); worker.removeEventListener('error', onError as (e: MessageEvent) => void); worker.terminate(); };
      deps = { fetchParsed: relay.fetchParsed, now: () => Date.now(), store: opts.store ?? idbLiveStore() };
    }
    const client = createLiveClient({
      ...deps, names, overlays: ctx.overlays, settings: opts.settings ?? (() => LIVE_DEFAULTS), visible: () => !page.hidden,
      heightAt: liveHeight(ctx),
    });
    inner = client;
    client.onTick(() => { for (const cb of [...ticks]) cb(); });
    client.onHooksChanged(() => { for (const cb of [...hookChanges]) cb(); });
    if (shownTime !== null) client.setTime(shownTime);
    const onVisibility = (): void => client.visibilityChanged();
    page.addEventListener('visibilitychange', onVisibility);
    const stopWorker = stop;
    stop = () => { page.removeEventListener('visibilitychange', onVisibility); client.dispose(); stopWorker(); };
    await client.start();
  };

  return {
    snapshot: () => inner?.snapshot() ?? null,
    sampler: () => inner?.sampler() ?? idle,
    busyness: () => inner?.busyness() ?? null,
    matches: () => inner?.matches() ?? NO_MATCHES,
    status: () => inner?.status() ?? null,
    setTime(tMs, update) {
      shownTime = tMs === null || !isValidTime(tMs) ? null : tMs;
      inner?.setTime(shownTime, update);
    },
    time: () => inner?.time() ?? shownTime ?? liveNow(empty, Date.now()),
    onTick(cb) {
      ticks.add(cb);
      return () => { ticks.delete(cb); };
    },
    onHooksChanged(cb) {
      hookChanges.add(cb);
      return () => { hookChanges.delete(cb); };
    },
    visibilityChanged: () => inner?.visibilityChanged(),
    settingsChanged: () => inner?.settingsChanged(),
    failed: () => failed,
    start() {
      // never fails the app: whatever goes wrong here leaves the map without live data, with one console.warn
      starting ??= run().catch((e: unknown) => {
        console.warn(`live: the live data cannot be started (${(e as Error)?.message || String(e)}); no live data`);
        stop();
        fail();
      });
      return starting;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      inner = null;
      ticks.clear();
      hookChanges.clear();
    },
  };
}
