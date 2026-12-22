/**
 * The live client: the main thread's side of the live data. It owns the LiveState (engine.ts), asks the worker
 * (worker.ts) for what is due, applies the answers, saves the state (store.ts), and once a second takes a snapshot,
 * the shown busyness and fills the map's overlay hooks.
 *
 * The core's call order, kept here and only here:
 *   - Every 10 s while the page is visible: `due` (only the sources a switched-on layer needs, see neededSources),
 *     then for each `started` and a request for `sourceUrl`. `due` is the one place that decides when a source is
 *     asked again: its interval, the core's back-off after failures, and a request that counts as lost after
 *     LIVE.requestTimeoutMs. There is no timer per source here.
 *   - Each answer is applied when it arrives, to the state as it is then, with the device time then: `applyAnswer`, or
 *     `reject` for a failure of the transport. Applying is synchronous, so answers are applied one at a time, in the
 *     order they arrive. An answer to a request that was asked again since (it counted as lost) is dropped. A `wait`
 *     (the host is in back-off, nothing was sent) is not a failure of the source: nothing is recorded, and `due` names
 *     the source again once its request counts as lost; the Http answers `wait` again, without the network, until
 *     the host's back-off is over.
 *   - Once a second while visible: `snapshot` and `shownBusyness` with ShowOptions, then the hooks. Every time given to
 *     the sampler and the hooks is in the engine's clock (snapshot.nowMs, or the time the user picked on it).
 *   - Saved after an applied answer, at most once in 10 s; at once when the page is hidden, while it is hidden (no
 *     timer then) and at dispose.
 *   - Hidden: no timer at all, no `due`, no tick. A throw in a hook's `set` or an `onTick` listener is caught and
 *     reported once (console.warn per distinct message): it stops neither the other hooks and listeners nor the
 *     fetching.
 */
import { lapse, rhFromDewPoint } from '../snow/weather';
import { wetBulbAt } from '../snow/point';
import type { HttpDeps } from '../net/http';
import { serveNativeRelay, type RelayPort } from '../net/nativeRelay';
import type { Busyness, CarParkStatus, Overlays, WeatherCell, WeatherState } from '../overlays/hooks';
import { busyInputs, busyness, openCounts, rowValueAt, shownBusyness, type AreaContext, type BusyHold } from './busy';
import { B, LIFT_STATUS, estimate, liftCapacityPerHour, liftStatusFrom, queueMinutes, skiersPerPiste, type BusyEstimate } from './busyness';
import { berlinParts } from './calendar';
import {
  applyAnswer, due, emptyLive, inLiveClock, isNight, isValidTime, liveNow, reject, snapshot, snapshotAt, sourceUrl, started,
  type LiveSnapshot, type LiveState, type ShowOptions, type SourceId,
} from './engine';
import { FULL_PISTE_PER_KM } from './figures';
import { utmToWorld } from './geo';
import type { MapNames } from './names';
import { restoreLive, saveLive } from './persist';
import { precipKind } from './radar';
import { AREAS, matchToMap, normaliseName, type Area, type MapName, type State, type StatusItem } from './resort';
import { createSampler, type LiveSampler } from './sampler';
import { areaLifts, shownIn, type StatusAt } from './shown';
import type { SkyInputs, SkyRow } from './sky';
import type { LiveSettings } from './settings';
import type { LiveStore } from './store';
import type { FromWorker, LiveResult, ToWorker } from './worker';

export { LIVE_DEFAULTS, type LiveSettings } from './settings';

/**
 * The sources the switched-on layers need; the others are not asked for.
 * - radar: precipitation, busyness (rain at each area).
 * - weather-valley, weather-summit: clouds, precipitation (rain or snow by the wet-bulb temperature), busyness.
 * - cloud-base: clouds.
 * - facilities: status (lifts and pistes; also what the busyness counts).
 * - parking: status, when car parks or busyness are on.
 * - satellite: never (its hint is off in this version).
 * Status off: neither resort page, whatever else is on (and `due` itself never names them then).
 */
export function neededSources(s: LiveSettings): Set<SourceId> {
  const out = new Set<SourceId>();
  if (s.precipitation || s.busyness) out.add('radar');
  if (s.clouds || s.precipitation || s.busyness) { out.add('weather-valley'); out.add('weather-summit'); }
  if (s.clouds) out.add('cloud-base');
  if (s.status) out.add('facilities');
  if (s.status && (s.carParks || s.busyness)) out.add('parking');
  return out;
}

export interface LiveDeps {
  /** Fetches `url` and reads the answer for `id` (the worker: workerFetchParsed). */
  fetchParsed: (id: SourceId, url: string) => Promise<LiveResult>;
  store: LiveStore;
  /** The device clock (Date.now()). */
  now: () => number;
  names: MapNames;
  /** The map's overlay hooks (src/overlays/hooks.ts). A weather part that is unknown is passed as null; a square with
   *  no part known is left out. A hook that refuses a value is set to null (the value before it is not left standing). */
  overlays: Overlays;
  settings: () => LiveSettings;
  /** Whether the page is shown (document.visibilityState === 'visible'). */
  visible: () => boolean;
  /** Ground height (m) at world (x, z) of the live frame (geo.ts: UTM 32N moved to the map's origin): the weather
   *  cells' mean heights, for rain or snow. */
  heightAt: (x: number, z: number) => number;
  /** New snow in the last 24 h at an area's middle height (cm), from the snow model; absent or NaN: unknown. */
  freshSnowCm?: (area: Area) => number;
  /** Timers; default setTimeout and clearTimeout. */
  timers?: { set(cb: () => void, ms: number): unknown; clear(h: unknown): void };
}

export interface LiveMatches {
  /** Map feature -> state: every section of a matched lift that the map draws; matched pistes; matched car parks. */
  lifts: Map<string, State>; pistes: Map<string, State>; carParks: Map<string, State>;
  /** Items that match no map feature, or the same one as another item: for the panel's list only. */
  unmatched: StatusItem[];
}

export interface LiveClient {
  /** The snapshot of the last tick (once a second); null before the first. */
  snapshot(): LiveSnapshot | null;
  /** The renderers' sampler (one, reused per frame); times in the engine's clock (time(), sampleTime). */
  sampler(): LiveSampler;
  /** The shown estimates: following the clock, held (holdBusyness), uncertainty from the newest; at a time the user
   *  picked (setTime), the estimate for that minute (shownAt). Null while busyness is switched off or before the
   *  first tick. */
  busyness(): Record<Area, BusyEstimate> | null;
  matches(): LiveMatches;
  /** The lift, piste and car-park status for the time shown (shown.ts reads it), as of the last tick: today's page
   *  carried to another minute of today, no items on another day; null while the status is switched off or before the
   *  first tick. */
  status(): StatusAt | null;
  /** The time the layers are shown for, in the engine's clock: null follows the clock. `update` false (a play, every
   *  frame): only the time the renderers read (time()); the weather hook and the status follow with the next tick, the
   *  estimates and their hook with the next setTime without it. */
  setTime(tMs: number | null, update?: boolean): void;
  time(): number;
  onTick(cb: () => void): () => void;
  /** Calls cb after a tick that set a hook to a value a layer could tell from the one before (sameWeather,
   *  sameBusyness, sameRecord: a hook whose value has not changed so is not set again). With a fixed time, once; with
   *  the time following the clock, about once a minute (the weather's validAt) and when the weather moves by more than
   *  WEATHER_SAME. Returns a function that stops the calls. */
  onHooksChanged(cb: () => void): () => void;
  /** Call on the page's visibilitychange: hiding saves at once and stops every timer; showing asks what is due and
   *  ticks at once, and starts the timer again. (A tick that finds the page hidden stops as hiding does; only this
   *  call starts it again.) */
  visibilityChanged(): void;
  /** Call when a switch of LiveDeps.settings changed: what a layer switched on needs is asked for, and the snapshot and
   *  the hooks follow, at once rather than at the next tick. Nothing while hidden or before the start (then too they
   *  are read anew). */
  settingsChanged(): void;
  /** Whether the live runtime could not be loaded or started: there will be no snapshot. (Not there: it could.) */
  failed?(): boolean;
  start(): Promise<void>; dispose(): void;
}

const SECOND = 1000;
const MIN = 60_000;
const TICK_MS = SECOND;
const DUE_EVERY_MS = 10 * SECOND;
const SAVE_EVERY_MS = 10 * SECOND;
/** Largest save (UTF-8 bytes). saveLive's text is about 190 KB with every source held. */
export const SAVE_MAX_BYTES = 200_000;

const clamp01 = (v: number): number => (v > 1 ? 1 : v > 0 ? v : 0);
const isOpen = (s: State | undefined): boolean => s === 'open' || s === 'limited';
/** The same calendar day in Germany. */
const sameDay = (a: number, b: number): boolean => {
  if (!isValidTime(a) || !isValidTime(b)) return false;
  const p = berlinParts(a), q = berlinParts(b);
  return p.y === q.y && p.m === q.m && p.d === q.d;
};

/**
 * saveLive's text, if it is at most SAVE_MAX_BYTES; else the state without its radar (the largest part and the
 * quickest to fetch again), if that is; else null (not saved: the last save stays).
 */
export function saveText(state: LiveState): string | null {
  const bytes = (s: string): number => new TextEncoder().encode(s).length;
  const full = saveLive(state);
  if (bytes(full) <= SAVE_MAX_BYTES) return full;
  const lean = saveLive({ ...state, radar: null, radarPrevious: null });
  return bytes(lean) <= SAVE_MAX_BYTES ? lean : null;
}

/** The squares of the weather hook, with their centres and mean heights. */
interface Square { eKm: number; nKm: number; x: number; z: number; heightM: number }

export function createLiveClient(deps: LiveDeps): LiveClient {
  const timers = deps.timers ?? {
    set: (cb: () => void, ms: number) => setTimeout(cb, ms), clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  const { names } = deps;
  const nameById = new Map(names.names.map((n) => [n.id, n]));
  /** A car park's area by its normalised name, from the map (one listed under two areas counts for its own). */
  const carParkAreas: Record<string, Area> = {};
  for (const n of names.names) if (n.kind === 'parking' && n.area) carParkAreas[normaliseName(n.name)] = n.area;
  for (const [name, c] of Object.entries(names.stationCarParks ?? {})) carParkAreas[name] ??= c.area;

  let state: LiveState = emptyLive();
  let snap: LiveSnapshot | null = null;
  let shownTime: number | null = null;
  const renderSampler = createSampler();
  const hookSampler = createSampler();
  let running = false, disposed = false;
  let starting: Promise<void> | null = null;
  let tickTimer: unknown = null, saveTimer: unknown = null;
  let lastDueAt = -Infinity, lastSaveAt = -Infinity;
  let dirty = false;
  let shown = true;
  let seq = 0;
  /** The request each source is waiting for. */
  const waiting = new Map<SourceId, number>();
  const holds: Record<Area, BusyHold | null> = { zugspitze: null, 'garmisch-classic': null, wank: null };
  /** The state's revision when each hold was last worked out. */
  const holdRevision: Record<Area, number> = { zugspitze: -1, 'garmisch-classic': -1, wank: -1 };
  let estimates: Record<Area, BusyEstimate> | null = null;
  const shownCache = new WeakMap<BusyHold, BusyEstimate>();
  /** At a picked time (setTime): its estimates (shownAt), and what they were worked out for. */
  let atTime: { key: string; minuteMs: number; estimates: Record<Area, BusyEstimate> } | null = null;
  /** The estimates are those of a picked time other than the present minute (atTime). */
  let showingAt = false;
  /** The time was last set without an update (a play): the ticks leave the estimates and their hook as they are. */
  let playing = false;
  let matched: Matched = noMatches();
  /** The status for the time shown (statusNow). */
  let status: StatusAt | null = null;
  /** What statusNow needs of the shown minute t and the present one (minutes since the epoch), worked out once each. */
  let statusMinute: { t: number; now: number; today: boolean; at: Pick<StatusAt, 'minutes' | 'present' | 'night'> } | null = null;
  let matchedFrom: { status: StatusItem[] | null; parking: StatusItem[] | null } = { status: null, parking: null };
  const liftsOf = Object.fromEntries(AREAS.map((a) => [a, names.lifts.filter((l) => l.area === a)])) as Record<Area, MapNames['lifts']>;
  const pistesOf = Object.fromEntries(AREAS.map((a) => [a, names.pistes.filter((p) => p.area === a)])) as Record<Area, MapNames['pistes']>;
  const listeners = new Set<() => void>();
  const hookListeners = new Set<() => void>();
  let squares: Square[] | null = null;
  /** What each hook was last set to ('never' before the first set). */
  const last: { weather: WeatherState | null | 'never'; busyness: Busyness | null | 'never'; carParks: Record<string, CarParkStatus> | null | 'never' } =
    { weather: 'never', busyness: 'never', carParks: 'never' };

  // ---------------------------------------------------------------- requests and answers

  const askDue = (): void => {
    const now = deps.now();
    lastDueAt = now;
    const settings = deps.settings();
    const need = neededSources(settings);
    for (const id of due(state, now, { foreground: true, statusEnabled: settings.status, satelliteEnabled: false })) {
      if (need.has(id)) request(id, now);
    }
  };

  const request = (id: SourceId, now: number): void => {
    state = started(state, id, now);
    const mine = ++seq;
    waiting.set(id, mine);
    let p: Promise<LiveResult>;
    try {
      p = deps.fetchParsed(id, sourceUrl(state, id, now));
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then((r) => arrived(id, mine, r), (e: unknown) => arrived(id, mine, {
      error: `request failed (${String((e as Error)?.message ?? e).slice(0, 100)})`, kind: 'offline', retryAtMs: deps.now(),
    }));
  };

  const arrived = (id: SourceId, mine: number, r: LiveResult): void => {
    if (disposed || waiting.get(id) !== mine) return;     // after dispose, or asked again since
    waiting.delete(id);
    if (!('parsed' in r) && r.kind === 'wait') return;    // not sent: due asks again (see the module header)
    const now = deps.now();
    state = 'parsed' in r ? applyAnswer(state, r.parsed, now, r.serverMs) : reject(state, id, r.error, now);
    requestSave();
  };

  // ---------------------------------------------------------------- saving

  const saveNow = (): void => {
    if (!dirty) return;
    dirty = false;
    lastSaveAt = deps.now();
    const text = saveText(state);
    if (text === null) return;
    deps.store.write(text).catch(() => { if (!disposed) dirty = true; });   // tried again with the next save
  };
  const requestSave = (): void => {
    dirty = true;
    if (!shown) { saveNow(); return; }                     // hidden: no timers; saved at once
    if (saveTimer !== null) return;
    const now = deps.now();
    const wait = lastSaveAt + SAVE_EVERY_MS - now;
    if (!(wait > 0) || now < lastSaveAt) { saveNow(); return; }   // (a clock set back does not hold saves up)
    saveTimer = timers.set(() => { saveTimer = null; saveNow(); }, wait);
  };
  const flushSave = (): void => {
    if (saveTimer !== null) { timers.clear(saveTimer); saveTimer = null; }
    saveNow();
  };

  // ---------------------------------------------------------------- the tick

  const time = (): number => shownTime ?? snap?.nowMs ?? liveNow(state, deps.now());

  const refresh = (): void => {
    const now = deps.now();
    const settings = deps.settings();
    const show: ShowOptions = { statusEnabled: settings.status, satelliteEnabled: false, uses: neededSources(settings) };
    snap = snapshot(state, now, show);
    if (snap.status !== matchedFrom.status || snap.parking !== matchedFrom.parking) {
      // matched again only when the items change (snapshot passes the items held on while they are fresh)
      matched = matchAll(snap, names, carParkAreas);
      matchedFrom = { status: snap.status, parking: snap.parking };
    }
    status = statusNow(snap, settings);
    if (settings.busyness && !playing) {
      for (const area of AREAS) {
        const ctx: AreaContext = { area, freshSnowCm: deps.freshSnowCm?.(area) ?? NaN, carParkAreas };
        // No level held (nothing known yet) and new data since: worked out again now rather than at the next minute.
        // holdBusyness shows a change out of no level at once anyway; this only keeps it from waiting for the minute.
        const prev = holds[area];
        const stale = prev !== null && prev.level === null && holdRevision[area] !== state.revision;
        holds[area] = shownBusyness(stale ? null : prev, state, now, ctx, show);
        holdRevision[area] = state.revision;
      }
      // a picked time in the present minute is the present
      showingAt = shownTime !== null && Math.floor(shownTime / MIN) !== Math.floor(snap.nowMs / MIN);
      estimates = showingAt ? shownAt(shownTime as number, now, show).estimates : shownEstimates(holds, shownCache);
    } else if (!settings.busyness) {
      for (const area of AREAS) holds[area] = null;
      estimates = null;
      atTime = null;
      showingAt = false;
    }
    fill(settings, snap);
    for (const cb of [...listeners]) guard('an onTick listener', cb);
  };

  /** The status for the time shown: the page as it is now, read at that minute of today; at a time on another day, no
   *  items (the page says nothing of then). Null while switched off. */
  const statusNow = (s: LiveSnapshot, settings: LiveSettings): StatusAt | null => {
    if (!settings.status) return null;
    const t = Math.floor((shownTime ?? s.nowMs) / MIN), now = Math.floor(s.nowMs / MIN);
    if (statusMinute?.t !== t || statusMinute.now !== now) {
      const present = t === now;
      statusMinute = { t, now, today: present || sameDay(t * MIN, now * MIN), at: { minutes: berlinParts(t * MIN).minutes, present, night: isNight(t * MIN) } };
    }
    const { today, at } = statusMinute;
    const m = today ? matched : NO_MATCHES;
    return { ...at, facilities: s.ages.facilities, parking: s.ages.parking, lifts: m.liftItems, pistes: m.pisteItems, carParks: m.carParkItems,
      carParksOn: settings.carParks, ...areaLifts(today ? s.status ?? [] : [], s.ages.facilities.state, at) };
  };

  /**
   * The estimates at a picked minute tMs (the engine's clock) other than the present one, worked
   * out again only when the minute, the state, the status switch, the present minute or a level shown now changes:
   * - status switched off: the core's estimate for that minute (made without the status, as now);
   * - at night (Germany): closed, from the clock, as the core has it;
   * - later or earlier the same day (the calendar day in Germany, at any hour): the core's rule for now carried to that
   *   minute: where the level now rests on a lift page (fresh, or held up to B.oldStatusMaxMs), that page's lifts and
   *   pistes, open where it shows them open and their hours hold that minute (openCounts: outside the lifts' hours,
   *   closed), with the minute's time of day and weather, uncertain, "lift status from HH:MM" (the page's own time; so
   *   the season never overrides a page that says open today, and no age is invented); where there is no level now,
   *   none then either (unknown);
   * - another day: the estimate without the lift status (calendar, forecast, usual season), uncertain, "lift status
   *   not known for that day"; but no level where it would be closed by the usual season alone and the page of now shows
   *   lifts of the area open (it opened early, or closes late, this year).
   * The figures are drawn with the status of the same minute (statusNow): today's page carried, otherwise none.
   */
  const shownAt = (tMs: number, deviceNowMs: number, show: ShowOptions): NonNullable<typeof atTime> => {
    const minuteMs = Math.floor(tMs / MIN) * MIN;
    const c = inLiveClock(state, deviceNowMs);
    const levelsNow = AREAS.map((a) => holds[a]?.level).join();
    const key = `${minuteMs} ${state.revision} ${show.statusEnabled} ${Math.floor(c.nowMs / MIN)} ${levelsNow}`;
    if (atTime?.key === key) return atTime;
    const today = sameDay(minuteMs, c.nowMs);
    const atSnap = snapshotAt(c.state, minuteMs, show);
    const nowSnap = snapshotAt(c.state, c.nowMs, show);
    const page = nowSnap.lastStatus;
    const pageClock = page ? berlinParts(c.nowMs - page.ageMs).minutes : 0;
    const from = liftStatusFrom(`${String(Math.floor(pageClock / 60)).padStart(2, '0')}:${String(pageClock % 60).padStart(2, '0')}`);
    const ests = {} as Record<Area, BusyEstimate>;
    for (const area of AREAS) {
      const ctx: AreaContext = { area, freshSnowCm: deps.freshSnowCm?.(area) ?? NaN, carParkAreas };
      let e: BusyEstimate;
      if (!show.statusEnabled || isNight(minuteMs)) e = busyness(atSnap, ctx);
      else if (!today) {
        e = { ...busyness(snapshotAt(c.state, minuteMs, { ...show, statusEnabled: false }), ctx), uncertain: true,
          uncertainWhy: LIFT_STATUS.otherDay };
        if (e.reasons.includes('outside the usual season') && busyInputs(nowSnap, ctx).liftSource !== 'none'
          && page?.items.some((it) => it.area === area && it.group === 'lifts' && isOpen(it.state))) {
          e = { ...estimate({ ...busyInputs(atSnap, ctx), liftSource: 'none' }), uncertain: true, uncertainWhy: LIFT_STATUS.otherDay };
        }
      } else {
        const now = busyInputs(nowSnap, ctx);
        const at = busyInputs(atSnap, ctx);
        // (an item shown open without readable hours says nothing of another minute: unknown there; closed stays closed)
        const counts = page ? openCounts(page.items, area, berlinParts(minuteMs).minutes, false) : null;
        if (holds[area]?.level === null || holds[area] === null || now.liftSource === 'none' || !counts || counts.liftsTotal === 0) {
          e = estimate({ ...at, liftSource: 'none' });
        } else {
          const pistes = counts.pistesTotal > 0 ? { pistesOpen: counts.pistesOpen, pistesTotal: counts.pistesTotal } : {};
          e = { ...estimate({ ...at, liftsOpen: counts.liftsOpen, liftsTotal: counts.liftsTotal, ...pistes, liftSource: 'page' }),
            uncertain: true, uncertainWhy: from };
        }
      }
      ests[area] = e;
    }
    atTime = { key, minuteMs, estimates: ests };
    return atTime;
  };

  /** Runs `f`; a throw is reported (once per distinct message) and goes no further: one part that fails must not stop
   *  the others, nor the fetching. */
  const warned = new Set<string>();
  const report = (what: string, e: unknown): void => {
    const msg = `live: ${what} failed: ${String((e as Error)?.message ?? e)}`;
    if (warned.has(msg)) return;
    warned.add(msg);
    console.warn(msg);
  };
  const guard = (what: string, f: () => void): void => {
    try {
      f();
    } catch (e) {
      report(what, e);
    }
  };

  /** Asks what is due (every 10 s) and ticks; the timer for the next second first, so nothing here can stop it. */
  const tick = (): void => {
    tickTimer = timers.set(timedTick, TICK_MS);
    const now = deps.now();
    if (!(now - lastDueAt < DUE_EVERY_MS) || now < lastDueAt) guard('asking what is due', askDue);
    guard('the tick', refresh);
  };
  /** Page hidden: saved at once, and no timer runs until it is shown again (visibilityChanged). */
  const goHidden = (): void => {
    shown = false;
    if (tickTimer !== null) { timers.clear(tickTimer); tickTimer = null; }
    flushSave();
  };
  /** Page shown: what is due asked at once, a tick at once, and the timer again. */
  const goShown = (): void => {
    shown = true;
    lastDueAt = -Infinity;
    if (tickTimer !== null) timers.clear(tickTimer);
    tick();
  };
  /** The once-a-second timer, when it finds the page hidden (the event missed): stops as goHidden does. */
  const timedTick = (): void => {
    tickTimer = null;
    if (!deps.visible()) { goHidden(); return; }
    tick();
  };

  // ---------------------------------------------------------------- the hooks

  /**
   * Sets a hook when its value changed. A set that throws stores nothing on the hook's side (the value before stays):
   * the hook is then set to null, so an old value is never left standing for a new one that was refused; the value is
   * offered again at the next tick. True when the hook now holds something else.
   */
  const put = <V>(what: string, hook: { set(v: V | null): void }, prev: V | null | 'never', next: V | null,
    same: (a: V, b: V) => boolean, keep: (v: V | null) => void): boolean => {
    if (!changed(prev, next, same)) return false;
    try {
      hook.set(next);
      keep(next);
      return true;
    } catch (e) {
      report(what, e);
      if (prev === null || prev === 'never') { keep(null); return false; }   // the hook holds nothing already
      guard(what, () => hook.set(null));
      keep(null);
      return true;
    }
  };

  const fill = (settings: LiveSettings, s: LiveSnapshot): void => {
    const o = deps.overlays;
    const w = settings.clouds || settings.precipitation ? weather(settings, s, time()) : null;
    let any = put('the weather hook', o.weather, last.weather, w, sameWeather, (v) => { last.weather = v; });
    const b = !settings.busyness ? null : playing ? last.busyness : busyHook(s);
    if (b !== 'never') any = put('the busyness hook', o.busyness, last.busyness, b, sameBusyness, (v) => { last.busyness = v; }) || any;
    const c = settings.carParks && settings.status ? carParkHook(s) : null;
    any = put('the car-park hook', o.carParks, last.carParks, c, sameRecord, (v) => { last.carParks = v; }) || any;
    // The one place where a hook's change is announced: the layers drawn from the hooks ask for a frame there (app.ts).
    if (any) for (const cb of [...hookListeners]) guard('an onHooksChanged listener', cb);
  };

  const getSquares = (): Square[] => {
    if (squares) return squares;
    squares = deps.overlays.weatherCells().map(({ eKm, nKm }) => {
      const c = utmToWorld(eKm * 1000 + 500, nKm * 1000 + 500);
      let sum = 0, n = 0;
      for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 4; j++) {
          const p = utmToWorld(eKm * 1000 + (i + 0.5) * 250, nKm * 1000 + (j + 0.5) * 250);
          const h = deps.heightAt(p.x, p.z);
          if (Number.isFinite(h)) { sum += h; n++; }
        }
      }
      return { eKm, nKm, x: c.x, z: c.z, heightM: n > 0 ? sum / n : NaN };
    });
    return squares;
  };

  /**
   * The weather at `t` (engine's clock) in each square, part by part. A part is a number only where the data says
   * something at `t`, else null (unknown: never dry, never clear); a switched-off part is null too ("off" is not
   * "clear"). A square with every part null is left out.
   *   - precipMmH: the radar's rate at the square's centre (0 where the radar covers it and saw nothing). Null outside
   *     the radar's box or beyond its frames (never extrapolated).
   *   - snowFraction: rain or snow by the wet-bulb temperature at the square's mean height (the stations' rows lapsed,
   *     as the snow model does). Null where precipMmH is null, or with no mean height or no temperature at `t`.
   *   - cloudCover, cloudBaseM: the cloud layers above the square's mean height (cover summed as the layers add in
   *     density, base the lowest; no base where the cover is 0). Null beyond the stations' rows (the sampler would hold
   *     the edge hour) and with no mean height (which layers are above it cannot be decided).
   * Null while no part of any square is known and the stations' report is gone.
   * Light and fog stay neutral (haze 0, sunScale 1), and there are no cloud volumes: the sky layer draws those from the
   * sampler.
   */
  const weather = (settings: LiveSettings, s: LiveSnapshot, t: number): WeatherState | null => {
    if (!isValidTime(t)) return null;
    const inp = s.skyInputs;
    const air = (rows: SkyRow[]): { tempC: number; rh: number } => {
      const tempC = rowValueAt(rows, 'temperature', t);
      const rh = rowValueAt(rows, 'relative_humidity', t);
      return { tempC, rh: Number.isFinite(rh) ? clamp01(rh / 100) : rhFromDewPoint(tempC, rowValueAt(rows, 'dew_point', t)) };
    };
    const v = inp ? air(inp.valley) : { tempC: NaN, rh: NaN }, u = inp ? air(inp.summit) : { tempC: NaN, rh: NaN };
    const span = inp ? rowsSpan(inp) : null;
    const sky = settings.clouds && span && t >= span.fromMs && t <= span.toMs ? hookSampler.cloudsAt(s, t) : null;
    const clouds = sky && sky.available ? sky : null;
    const cells: WeatherCell[] = [];
    for (const q of getSquares()) {
      const h = q.heightM;
      let precipMmH: number | null = null, snowFraction: number | null = null;
      if (settings.precipitation) {
        const p = hookSampler.precipAt(s, q.x, q.z, t);
        if (p.available && Number.isFinite(p.rateMmH)) {
          precipMmH = Math.max(0, p.rateMmH);
          const wb = Number.isFinite(h) ? wetBulbAt(lapse(v.tempC, u.tempC, h), lapse(v.rh, u.rh, h), h) : NaN;
          if (Number.isFinite(wb)) snowFraction = clamp01(precipKind(1, wb).snow);
        }
      }
      let cloudCover: number | null = null, cloudBaseM: number | null = null;
      if (clouds && Number.isFinite(h)) {
        let cover = 0;
        for (let k = 0; k < clouds.count; k++) {
          const l = clouds.layers[k];
          if (!(l.cover > 0) || !(l.topM > h)) continue;
          cover += l.cover;
          if (Number.isFinite(l.baseM)) cloudBaseM = cloudBaseM === null ? l.baseM : Math.min(cloudBaseM, l.baseM);
        }
        cloudCover = clamp01(cover);
      }
      if (precipMmH === null && snowFraction === null && cloudCover === null && cloudBaseM === null) continue;
      cells.push({ eKm: q.eKm, nKm: q.nKm, precipMmH, snowFraction, cloudCover, cloudBaseM });
    }
    if (!inp && cells.length === 0) return null;
    return { validAt: new Date(t), cells, clouds: [], haze: 0, sunScale: 1, approximate: true };
  };

  /**
   * The busyness drawn: for each area with a level, figures on its pistes (skiersPerPiste, as a share of a full piste,
   * FULL_PISTE_PER_KM), each lift's queue (queueMinutes, as a share of the longest queue shown, on every section the
   * map draws) and the people waiting at its lower station (minutes × the lift's capacity). The estimates shown
   * (`estimates`: held, following the clock; at a picked time, those for it), with the status of the same time: a
   * piste or lift shown closed (shown.ts, as the map draws it) has none; one the status does not name, or all while it
   * is switched off, count as open. Null while no area has a level.
   */
  const busyHook = (s: LiveSnapshot): Busyness | null => {
    if (!estimates) return null;
    const at = showingAt ? atTime : null;
    const pistes: Record<string, number> = {}, lifts: Record<string, number> = {}, queues: Record<string, number> = {};
    let any = false;
    for (const area of AREAS) {
      const est = estimates[area];
      if (est.level === null) continue;
      any = true;
      const infos = liftsOf[area].map((l) => ({ ...l, open: shownIn(status, 'lift', l.id) !== 'closed' }));
      const minutes = queueMinutes(infos, est);
      for (const l of infos) {
        const sections = nameById.get(l.id)?.sections ?? [l.id];
        if (sections.length === 0) continue;                 // a lift the map has no geometry for
        const m = minutes.get(l.id) ?? 0;
        for (const id of sections) lifts[id] = clamp01(m / B.queueMaxMin);
        queues[sections[0]] = (m * liftCapacityPerHour(l.type)) / 60;
      }
      const ps = pistesOf[area]
        .map((p) => ({ id: p.id, lengthM: p.lengthM, difficulty: p.difficulty, open: shownIn(status, 'piste', p.id) !== 'closed' }));
      const figures = skiersPerPiste(ps, est);
      for (const p of ps) {
        const km = p.lengthM / 1000;
        pistes[p.id] = km > 0 ? clamp01((figures.get(p.id) ?? 0) / (km * FULL_PISTE_PER_KM)) : 0;
      }
    }
    return any ? { at: new Date(at ? at.minuteMs : Math.floor(s.nowMs / MIN) * MIN), estimate: true, pistes, lifts, queues } : null;
  };

  /**
   * Each matched car park as it is shown (shown.ts): 'free' when the page says it has room, 'occupied' when it says
   * full, both only at the present and while a lift of its area runs (outside the lifts' hours "full" means "not
   * available"); else 'unknown'. Null unless both the parking page and the lift status are fresh: the car parks carry no
   * time of their own (hooks.ts), and "full" is read by the lifts.
   */
  const carParkHook = (s: LiveSnapshot): Record<string, CarParkStatus> | null => {
    if (!s.parking || !s.status || s.ages.parking.state !== 'fresh' || s.ages.facilities.state !== 'fresh') return null;
    const out: Record<string, CarParkStatus> = {};
    for (const id of matched.carParkItems.keys()) {
      const shown = shownIn(status, 'carPark', id);
      out[id] = shown === 'closed' ? 'occupied' : shown === 'unknown' ? 'unknown' : 'free';
    }
    return out;
  };

  // ---------------------------------------------------------------- the client

  return {
    snapshot: () => snap,
    sampler: () => renderSampler,
    busyness: () => estimates,
    matches: () => matched,
    status: () => status,
    setTime(tMs, update = true) {
      shownTime = tMs === null || !isValidTime(tMs) ? null : tMs;
      playing = !update;
      if (update && running && shown) guard('the tick', refresh);
    },
    time,
    onTick(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    onHooksChanged(cb) {
      hookListeners.add(cb);
      return () => { hookListeners.delete(cb); };
    },
    visibilityChanged() {
      if (!running) return;
      const vis = deps.visible();
      if (vis && !shown) goShown();
      else if (!vis && shown) goHidden();
    },
    settingsChanged() {
      if (!running || !shown) return;
      guard('asking what is due', askDue);
      guard('the tick', refresh);
    },
    start() {
      starting ??= (async () => {
        let text: string | null = null;
        try {
          text = await deps.store.read();
        } catch {
          // a store that cannot be read: start empty
        }
        if (disposed) return;
        state = text === null ? emptyLive() : restoreLive(text);
        running = true;
        if (deps.visible()) goShown();
        else { shown = false; guard('the tick', refresh); }
      })();
      return starting;
    },
    dispose() {
      if (disposed) return;
      if (running) flushSave();
      // nothing would age what the hooks hold any more
      if (last.weather !== null && last.weather !== 'never') guard('the weather hook', () => deps.overlays.weather.set(null));
      if (last.busyness !== null && last.busyness !== 'never') guard('the busyness hook', () => deps.overlays.busyness.set(null));
      if (last.carParks !== null && last.carParks !== 'never') guard('the car-park hook', () => deps.overlays.carParks.set(null));
      last.weather = last.busyness = last.carParks = null;
      disposed = true;
      running = false;
      if (tickTimer !== null) timers.clear(tickTimer);
      if (saveTimer !== null) timers.clear(saveTimer);
      tickTimer = saveTimer = null;
      waiting.clear();
      listeners.clear();
      hookListeners.clear();
    },
  };
}

// ---------------------------------------------------------------- the stations' rows

const HOUR = 3_600_000;
const SPANS = new WeakMap<SkyInputs, { fromMs: number; toMs: number }>();
/** The times both stations' rows cover: from the later first row to an hour after the earlier last row (each row is
 *  an hour). Beyond it the sky is held, not known. */
function rowsSpan(inp: SkyInputs): { fromMs: number; toMs: number } {
  let span = SPANS.get(inp);
  if (span) return span;
  const ends = (rows: SkyRow[]): [number, number] => {
    let lo = Infinity, hi = -Infinity;
    for (const r of rows) {
      const t = Date.parse(r.timestamp);
      if (Number.isFinite(t)) { lo = Math.min(lo, t); hi = Math.max(hi, t); }
    }
    return [lo, hi + HOUR];
  };
  const [v0, v1] = ends(inp.valley), [s0, s1] = ends(inp.summit);
  span = { fromMs: Math.max(v0, s0), toMs: Math.min(v1, s1) };
  SPANS.set(inp, span);
  return span;
}

// ---------------------------------------------------------------- matching

interface Matched extends LiveMatches {
  /** Map feature -> its item: every section of a lift, and a lift the map has no geometry for by its name entry. */
  liftItems: Map<string, StatusItem>; pisteItems: Map<string, StatusItem>; carParkItems: Map<string, StatusItem>;
}

const noMatches = (): Matched => ({
  lifts: new Map(), pistes: new Map(), carParks: new Map(), unmatched: [], liftItems: new Map(), pisteItems: new Map(), carParkItems: new Map(),
});
const NO_MATCHES: Readonly<Matched> = Object.freeze(noMatches());

/**
 * The snapshot's status and parking items on the map's features (matchToMap). A car park the page lists under two
 * areas is taken once, from the area the map puts it in (else from the first), as the busyness counts it.
 */
function matchAll(s: LiveSnapshot, names: MapNames, carParkAreas: Record<string, Area>): Matched {
  const map: MapName[] = names.names;
  const out = noMatches();
  if (!s.status && !s.parking) return out;
  const parking: StatusItem[] = [];
  const seen = new Set<string>();
  for (const it of s.parking ?? []) {
    const key = normaliseName(it.name);
    if (seen.has(key)) continue;
    seen.add(key);
    parking.push(s.parking!.find((p) => normaliseName(p.name) === key && p.area === carParkAreas[key]) ?? it);
  }
  const items = [...(s.status ?? []), ...parking];
  const byId = new Map(map.map((n) => [n.id, n]));
  for (const m of matchToMap(items, map)) {
    const it = items[m.item];
    const n = m.id === null ? undefined : byId.get(m.id);
    if (!n) {
      // a car park of the page that stands for the map's lots at a station (carParks.ts)
      const lots = it.group === 'parking' ? names.stationCarParks?.[normaliseName(it.name)] : undefined;
      if (!lots) { out.unmatched.push(it); continue; }
      for (const id of lots.ids) { out.carParks.set(id, it.state); out.carParkItems.set(id, { ...it, area: lots.area }); }
      continue;
    }
    if (n.kind === 'lift') {
      out.liftItems.set(n.id, it);
      for (const id of n.sections ?? [n.id]) { out.lifts.set(id, it.state); out.liftItems.set(id, it); }
    } else if (n.kind === 'piste') { out.pistes.set(n.id, it.state); out.pisteItems.set(n.id, it); }
    else { out.carParks.set(n.id, it.state); out.carParkItems.set(n.id, it); }
  }
  return out;
}

// ---------------------------------------------------------------- busyness

/** The shown estimates from the holds: level, label and reasons of the level shown (BusyHold.estimate), the
 *  uncertainty of the newest; one object per hold. */
function shownEstimates(holds: Record<Area, BusyHold | null>, cache: WeakMap<BusyHold, BusyEstimate>): Record<Area, BusyEstimate> {
  const out = {} as Record<Area, BusyEstimate>;
  for (const area of AREAS) {
    const h = holds[area] as BusyHold;
    let e = cache.get(h);
    if (!e) cache.set(h, (e = { ...h.estimate, uncertain: h.uncertain, uncertainWhy: h.uncertainWhy }));
    out[area] = e;
  }
  return out;
}

/** Whether a hook must be set: to null only from something else (once), to a value unless it is the same. */
function changed<V>(prev: V | null | 'never', next: V | null, same: (a: V, b: V) => boolean): boolean {
  if (next === null) return prev !== null;
  return prev === null || prev === 'never' || !same(prev, next);
}

/**
 * The least change in the weather hook that a layer could show, so the least that sets it again (compared with the
 * value it was last set to, so slow changes add up):
 * - timeMs: validAt, 1 min, as the busyness hook's `at`; the time control shows minutes.
 * - cover: cloud cover, 0.01: the stations report it in whole percent, so a smaller change is not in the data.
 * - snow: snow fraction, 0.02: a change of 2 % in the mix of rain and snow is not visible in the drawn precipitation.
 * - baseM: cloud base, 10 m: under half a percent of the height the clouds span over the map (about 640 to 2960 m).
 * - rate: precipitation, 0.05 mm/h or 5 % of the rate, whichever is larger: below half the radar's own step (0.01 mm in
 *   5 min, 0.12 mm/h), so every step the radar can make still shows.
 */
export const WEATHER_SAME = Object.freeze({ timeMs: MIN, cover: 0.01, snow: 0.02, baseM: 10, rateMmH: 0.05, rateShare: 0.05 });

function near(a: number | null, b: number | null, tolerance: number): boolean {
  return a === null || b === null ? a === b : Math.abs(a - b) <= tolerance;
}

/** Whether two weather states would look the same (WEATHER_SAME): no layer could tell them apart. */
export function sameWeather(a: WeatherState, b: WeatherState): boolean {
  if (!(Math.abs(a.validAt.getTime() - b.validAt.getTime()) < WEATHER_SAME.timeMs)) return false;
  if (a.haze !== b.haze || a.sunScale !== b.sunScale || a.approximate !== b.approximate) return false;
  if (a.clouds.length !== 0 || b.clouds.length !== 0 || a.cells.length !== b.cells.length) return false;
  for (let i = 0; i < a.cells.length; i++) {
    const p = a.cells[i], q = b.cells[i];
    if (p.eKm !== q.eKm || p.nKm !== q.nKm) return false;
    const rate = Math.max(WEATHER_SAME.rateMmH, WEATHER_SAME.rateShare * Math.max(p.precipMmH ?? 0, q.precipMmH ?? 0));
    if (!near(p.precipMmH, q.precipMmH, rate) || !near(p.snowFraction, q.snowFraction, WEATHER_SAME.snow)
      || !near(p.cloudCover, q.cloudCover, WEATHER_SAME.cover) || !near(p.cloudBaseM, q.cloudBaseM, WEATHER_SAME.baseM)) return false;
  }
  return true;
}

function sameRecord<V>(a: Record<string, V>, b: Record<string, V>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
}

function sameBusyness(a: Busyness, b: Busyness): boolean {
  return a.at.getTime() === b.at.getTime() && a.estimate === b.estimate && sameRecord(a.pistes, b.pistes)
    && sameRecord(a.lifts, b.lifts) && sameRecord(a.queues, b.queues);
}

// ---------------------------------------------------------------- the worker, from the page

/** What workerFetchParsed needs of a Worker. */
export interface WorkerPort extends RelayPort {
  addEventListener(type: 'message' | 'error', listener: (e: MessageEvent) => void): void;
  removeEventListener(type: 'message' | 'error', listener: (e: MessageEvent) => void): void;
}

/**
 * LiveDeps.fetchParsed by way of the worker (worker.ts): numbers each request and pairs the worker's answer with it.
 * The worker's calls for the native route are answered by the shared relay (serveNativeRelay with `native`,
 * capacitorNative(): null in a browser, then the worker fetches itself). A worker that fails answers every request in
 * flight, and every later one, as offline. `stop` ends the relay and the listening (the caller terminates the worker).
 */
export function workerFetchParsed(worker: WorkerPort, native: HttpDeps['native'], origin: string):
  { fetchParsed: LiveDeps['fetchParsed']; stop(): void } {
  let seq = 0;
  let failed = false;
  const waiting = new Map<number, (r: LiveResult) => void>();
  const offline = (error: string): LiveResult => ({ error, kind: 'offline', retryAtMs: 0 });
  const post = (m: ToWorker): void => worker.postMessage(m, []);
  const onMessage = (e: MessageEvent): void => {
    const m = e.data as FromWorker;
    if (m?.type !== 'answer') return;                       // nativeCall: the relay answers it
    const resolve = waiting.get(m.seq);
    if (!resolve) return;
    waiting.delete(m.seq);
    resolve(m.result);
  };
  const onError = (): void => {
    failed = true;
    for (const resolve of waiting.values()) resolve(offline('the live worker failed'));
    waiting.clear();
  };
  worker.addEventListener('message', onMessage);
  worker.addEventListener('error', onError);
  const stopRelay = native ? serveNativeRelay(worker, native) : () => {};
  post({ type: 'init', native: native !== null, origin });
  return {
    fetchParsed: (id, url) => new Promise<LiveResult>((resolve) => {
      if (failed) { resolve(offline('the live worker failed')); return; }
      const n = ++seq;
      waiting.set(n, resolve);
      post({ type: 'request', seq: n, id, url });
    }),
    stop() {
      stopRelay();
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      for (const resolve of waiting.values()) resolve(offline('the live client stopped'));
      waiting.clear();
    },
  };
}
