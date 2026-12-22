/**
 * The live client as the app holds it from the start: a light shell that loads the live runtime (start.ts with the live
 * core, a chunk of its own) by a dynamic import in start(), which main.ts calls after the first frame. Nothing here
 * imports the core, so the main bundle does not carry it; with 'off' the chunk is never fetched.
 *
 * Until the runtime is loaded and started, the client has nothing: no snapshot, no estimates, no matches, and a sampler
 * that has nothing available (a renderer asks it only with a snapshot, which there is none of yet). A runtime that
 * cannot be loaded leaves it so, with one console.warn, and failed() says it; start() never fails.
 */
import type { MapFeatures } from '../data/formats';
import type { LiveClient, LiveMatches } from './client';
import type { CloudsNow, LiveSampler } from './sampler';
import type { LiveContext, LiveMode, LiveStartOptions } from './start';

export type { LiveContext, LiveMode } from './start';

export interface LateLiveOptions extends Omit<LiveStartOptions, 'names'> {
  /** The map's features, for the names the resort's items are matched to (mapNames). A failure: nothing is matched. */
  features?: () => Promise<MapFeatures>;
}

const NO_MATCHES: LiveMatches = Object.freeze({ lifts: new Map(), pistes: new Map(), carParks: new Map(), unmatched: [] });

/** A sampler with nothing available. */
function emptySampler(): LiveSampler {
  const precip = { available: false, rateMmH: 0, forecast: false };
  const still = { x: 0, z: 0 };
  const clouds: CloudsNow = {
    available: false, timeMs: 0, count: 0, layers: [], valleyCover: 0, summitCover: 0, summitInCloud: 0, seaOfFog: 0,
    visibilityValleyM: 0, visibilitySummitM: 0, windValley: still, windSummit: still, driftValley: still, driftSummit: still,
    amountSource: 'observed',
  };
  return {
    precipAt: () => precip,
    precipFrame: (_snap, _t, out) => { out.fill(0); return false; },
    cloudsAt: (_snap, tMs) => { clouds.timeMs = tMs; return clouds; },
  };
}

/** The live client of `mode`, at once; the runtime is loaded in start(), never before. */
export function lateLive(mode: LiveMode, ctx: LiveContext, opts: LateLiveOptions = {}): LiveClient {
  let inner: LiveClient | null = null;
  let disposed = false;
  let failed = false;
  let starting: Promise<void> | null = null;
  let shownTime: number | null = null;
  let idle: LiveSampler | null = null;
  const ticks = new Set<() => void>();
  const hookChanges = new Set<() => void>();

  const load = async (): Promise<void> => {
    if (mode === 'off') return;
    let client: LiveClient;
    try {
      const [{ createLive }, { mapNames }] = await Promise.all([import('./start'), import('./names')]);
      const { features, ...rest } = opts;
      client = createLive(mode, ctx, { ...rest, ...(features ? { names: () => features().then(mapNames) } : {}) });
    } catch (e) {
      console.warn(`live: the live data cannot be loaded (${(e as Error)?.message || String(e)}); no live data`);
      failed = true;
      for (const cb of [...ticks]) cb();
      return;
    }
    if (disposed) return;
    inner = client;
    client.onTick(() => { for (const cb of [...ticks]) cb(); });
    client.onHooksChanged(() => { for (const cb of [...hookChanges]) cb(); });
    if (shownTime !== null) client.setTime(shownTime);
    await client.start();
  };

  return {
    snapshot: () => inner?.snapshot() ?? null,
    sampler: () => inner?.sampler() ?? (idle ??= emptySampler()),
    busyness: () => inner?.busyness() ?? null,
    matches: () => inner?.matches() ?? NO_MATCHES,
    status: () => inner?.status() ?? null,
    setTime(tMs, update) {
      shownTime = tMs === null || !Number.isFinite(tMs) ? null : tMs;
      inner?.setTime(shownTime, update);
    },
    time: () => inner?.time() ?? shownTime ?? Date.now(),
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
    failed: () => failed || (inner?.failed?.() ?? false),
    start() {
      starting ??= load();
      return starting;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      inner?.dispose();
      inner = null;
      ticks.clear();
      hookChanges.clear();
    },
  };
}
