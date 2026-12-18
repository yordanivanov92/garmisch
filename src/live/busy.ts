/**
 * The busyness estimate (busyness.ts) fed from the live engine's snapshot: the inputs for an area, and what is shown
 * (level, label and reasons together), held against flicker.
 */
import { wetBulbAt } from '../snow/point';
import { lapse, rhFromDewPoint } from '../snow/weather';
import { B, LEVEL_LABELS, estimate, type BusyEstimate, type BusyInputs, type LiftSource } from './busyness';
import { berlinParts } from './calendar';
import { LIVE, inLiveClock, isNight, isValidTime, snapshotAt, type LiveSnapshot, type LiveState, type ShowOptions } from './engine';
import { lonLatToWorld } from './geo';
import { precipKind } from './radar';
import { normaliseName, type Area, type StatusItem } from './resort';
import { createSampler } from './sampler';
import { skyAt, type SkyRow } from './sky';

const HOUR = 3_600_000;

// ---------------------------------------------------------------------------------------------------- busyness

/**
 * Where each area's weather is read for the estimate: a point (lon/lat, degrees) on its skiing and the middle height
 * of its pistes (m). Judgment, from the map: Zugspitzplatt; Kreuzeck–Hausberg; Wank.
 */
export const AREA_PLACES: Readonly<Record<Area, { lonDeg: number; latDeg: number; midHeightM: number }>> = Object.freeze({
  zugspitze: { lonDeg: 10.99, latDeg: 47.409, midHeightM: 2400 },
  'garmisch-classic': { lonDeg: 11.075, latDeg: 47.455, midHeightM: 1400 },
  wank: { lonDeg: 11.14, latDeg: 47.505, midHeightM: 1350 },
});

export interface AreaContext {
  area: Area;
  /** New snow in the last 24 h at the area's middle height, from the snow model (cm); NaN if unknown. */
  freshSnowCm: number;
  /** Which area a car park belongs to, by its normalised name (normaliseName), from the map's features. A car park
   *  the page lists under two areas counts once, for this area; without an entry, for the first area it is listed under. */
  carParkAreas?: Readonly<Record<string, Area>>;
}

/** Value of a numeric row field at tMs, linear between the nearest rows either side that have it (within 3 h); NaN
 *  when none is near. */
export function rowValueAt(rows: SkyRow[], key: 'temperature' | 'dew_point' | 'relative_humidity', tMs: number): number {
  let lo: { t: number; v: number } | null = null, hi: { t: number; v: number } | null = null;
  for (const r of rows) {
    const v = r[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const t = Date.parse(r.timestamp);
    if (t <= tMs && (!lo || t > lo.t)) lo = { t, v };
    if (t >= tMs && (!hi || t < hi.t)) hi = { t, v };
  }
  if (lo && hi) return hi.t === lo.t ? lo.v : lo.v + ((hi.v - lo.v) * (tMs - lo.t)) / (hi.t - lo.t);
  const one = lo ?? hi;
  return one && Math.abs(one.t - tMs) <= 3 * HOUR ? one.v : NaN;
}

/** Whether a lift's hours ("HH:MM–HH:MM", or '' for none given) hold the local minute. */
export function withinHours(hours: string, minutes: number): boolean {
  const m = /^(\d{2}):(\d{2})–(\d{2}):(\d{2})$/.exec(hours);
  if (!m) return true;
  return minutes >= Number(m[1]) * 60 + Number(m[2]) && minutes < Number(m[3]) * 60 + Number(m[4]);
}

const isOpen = (s: StatusItem['state']): boolean => s === 'open' || s === 'limited';

/**
 * The estimate's inputs for one area at the snapshot's time. Unknown things are passed as unknown (NaN, or total 0),
 * never guessed (all of them at a time that is not valid). Lift and piste counts only over items whose state is
 * known (open: shown open and within their hours, openCounts): from a fresh page ('page'), else from the last page accepted with its age ('old': stale, refused, or the
 * device clock moved), 'none' when the status is on and no page with a known lift of the area is held, 'off' when the
 * user switched it off. Car parks only while the area is running (some lift open, within its hours), because the
 * page reports car parks "belegt" at night as well, where it means "not available" rather than "full"; each car park
 * once (AreaContext.carParkAreas).
 */
export function busyInputs(snap: LiveSnapshot, ctx: AreaContext): BusyInputs & { pistesOpen?: number; pistesTotal?: number } {
  const { area } = ctx;
  const t = snap.nowMs;
  const minutes = isValidTime(t) ? berlinParts(t).minutes : NaN;
  const last = snap.lastStatus;
  let liftSource: Exclude<LiftSource, 'clock'> = !snap.statusEnabled ? 'off' : !last ? 'none'
    : snap.ages.facilities.state === 'fresh' && !last.unavailable ? 'page' : 'old';
  const items = liftSource === 'page' || liftSource === 'old' ? (last as NonNullable<typeof last>).items : [];
  const known = (group: StatusItem['group']): StatusItem[] =>
    items.filter((it) => it.area === area && it.group === group && it.state !== 'unknown');
  const lifts = known('lifts');
  const pistes = known('slopes');
  if (lifts.length === 0 && liftSource !== 'off') liftSource = 'none';
  const running = lifts.some((l) => isOpen(l.state) && withinHours(l.hours, minutes));

  // car parks: one per name, for the area it belongs to
  let parkingFull = 0, parkingTotal = 0;
  if (snap.parking && running) {
    const seen = new Set<string>();
    for (const it of snap.parking) {
      const key = normaliseName(it.name);
      if (seen.has(key)) continue;
      seen.add(key);
      const owner = ctx.carParkAreas?.[key] ?? it.area;
      const mine = snap.parking.find((p) => normaliseName(p.name) === key && p.area === owner) ?? it;
      if (owner !== area || mine.state === 'unknown') continue;
      parkingTotal++;
      if (mine.state === 'closed') parkingFull++;
    }
  }

  // weather at the area's middle height, now: between the stations as the snow model has it (lapse)
  const place = AREA_PLACES[area];
  const h = place.midHeightM;
  const sky = snap.sky;
  const valleyRows = snap.skyInputs?.valley ?? [], summitRows = snap.skyInputs?.summit ?? [];
  const tempAt = (rows: SkyRow[]): number => rowValueAt(rows, 'temperature', t);
  const rhAt = (rows: SkyRow[]): number => {
    const rh = rowValueAt(rows, 'relative_humidity', t);
    if (Number.isFinite(rh)) return Math.min(1, Math.max(0, rh / 100));
    return rhFromDewPoint(tempAt(rows), rowValueAt(rows, 'dew_point', t));
  };
  const tempC = sky ? lapse(tempAt(valleyRows), tempAt(summitRows), h) : NaN;
  const rh = sky ? lapse(rhAt(valleyRows), rhAt(summitRows), h) : NaN;
  const w = lonLatToWorld(place.lonDeg, place.latDeg);
  const precip = createSampler().precipAt(snap, w.x, w.z, t);
  let rainMmH = NaN, snowMmH = NaN;
  if (precip.available && Number.isFinite(tempC) && Number.isFinite(rh)) {
    const split = precipKind(precip.rateMmH, wetBulbAt(tempC, rh, h));
    rainMmH = split.rain; snowMmH = split.snow;
  }
  const cloud = sky ? lapse(sky.valleyCover, sky.summitCover, h) : NaN;
  const windSummitMs = sky ? Math.hypot(sky.windSummit.x, sky.windSummit.z) : NaN;

  // forecast hours with cover under B.sunnyCover from now to B.forecastUntilMin (16:00) local
  let sunnyHoursAhead = NaN;
  if (snap.skyInputs && sky && Number.isFinite(minutes)) {
    sunnyHoursAhead = 0;
    for (let k = 0; minutes + k * 60 < B.forecastUntilMin; k++) {
      const s = skyAt(snap.skyInputs, t + k * HOUR);
      if (lapse(s.valleyCover, s.summitCover, h) < B.sunnyCover) sunnyHoursAhead++;
    }
  }

  const counts = openCounts(items, area, minutes);
  const out: BusyInputs & { pistesOpen?: number; pistesTotal?: number } = {
    tMs: t, area,
    liftsOpen: counts.liftsOpen, liftsTotal: counts.liftsTotal,
    liftSource, liftsAgeMs: last ? last.ageMs : NaN, liftsUnavailable: last ? last.unavailable : false,
    parkingFull, parkingTotal,
    cloud, rainMmH, snowMmH, windSummitMs, tempC,
    freshSnowCm: ctx.freshSnowCm, sunnyHoursAhead,
  };
  if (pistes.length > 0) { out.pistesOpen = counts.pistesOpen; out.pistesTotal = counts.pistesTotal; }
  return out;
}

/** Whether a page item's hours ("HH:MM–HH:MM") can be read. */
export function hoursKnown(hours: string): boolean {
  return /^(\d{2}):(\d{2})–(\d{2}):(\d{2})$/.test(hours);
}

/**
 * An area's lifts and pistes on a status page, as the estimate counts them at a local minute: those whose state is
 * known; open those the page shows open (or limited) whose hours hold the minute (withinHours). Outside its hours a lift
 * the page lists as open does not run. At the page's own present (`present`, default) every item is as the page shows
 * it. At another minute (a picked time) the hours tell, so an item shown open (or limited) without readable hours is
 * unknown then, not open at any minute: the page says nothing of then. A closed item is counted closed then too: the
 * page gives a closed row a note, not hours, and closed today stays closed (the carry rule). But where a group shows
 * some open and none of its open ones has readable hours, the whole group is unknown then (total 0): its closed ones
 * alone would read as all closed.
 */
export function openCounts(items: readonly StatusItem[], area: Area, minutes: number, present = true):
  { liftsOpen: number; liftsTotal: number; pistesOpen: number; pistesTotal: number } {
  const count = (group: StatusItem['group']): { open: number; total: number } => {
    const listed = items.filter((it) => it.area === area && it.group === group && it.state !== 'unknown');
    const shownOpen = listed.filter((it) => isOpen(it.state));
    if (!present && shownOpen.length > 0 && !shownOpen.some((it) => hoursKnown(it.hours))) return { open: 0, total: 0 };
    const known = present ? listed : listed.filter((it) => !isOpen(it.state) || hoursKnown(it.hours));
    return { open: known.filter((it) => isOpen(it.state) && withinHours(it.hours, minutes)).length, total: known.length };
  };
  const lifts = count('lifts'), pistes = count('slopes');
  return { liftsOpen: lifts.open, liftsTotal: lifts.total, pistesOpen: pistes.open, pistesTotal: pistes.total };
}

/**
 * The busyness estimate of one area at the snapshot's time (busyness.ts's `estimate` on busyInputs). At night (Germany,
 * LIVE.nightFromMin to LIVE.nightToMin) the lifts do not run: the level is 0 'closed' from the clock, certain, whatever
 * the lift page says, how old it is, or whether there is one (`liftSource` 'clock').
 */
export function busyness(snap: LiveSnapshot, ctx: AreaContext): BusyEstimate {
  if (isNight(snap.nowMs)) {
    return {
      area: ctx.area, level: 0, label: LEVEL_LABELS[0], load: 0, skiers: 0, basis: 'estimate', reasons: ['lifts closed'],
      uncertain: false, uncertainWhy: '', liftSource: 'clock',
    };
  }
  return estimate(busyInputs(snap, ctx));
}

// ---------------------------------------------------------------------------------------------------- level shown

const MIN = 60_000;
const HOLD_MINUTES = LIVE.levelHoldMs / MIN;
/**
 * Longest gap between two calls (whole minutes) that is caught up minute by minute. The estimate of a past minute
 * comes from the state as it is now; a state that has moved on by more than LIVE.clockAheadMs since that minute (a
 * phone locked on a lift while the fetches went on) would read as a device clock set back, and every part as old. So
 * a longer gap starts again, as one longer than the hold time does.
 */
const CATCH_UP_MINUTES = Math.min(HOLD_MINUTES, LIVE.clockAheadMs / MIN - 1);

/**
 * What to show for an area's busyness: level, label and reasons together, all from `estimate`, the newest estimate of
 * the level shown; the uncertainty from the newest estimate of all. Keep it and pass it back (holdBusyness,
 * shownBusyness); never change it.
 */
export interface BusyHold {
  level: BusyEstimate['level'];
  label: BusyEstimate['label'];
  reasons: BusyEstimate['reasons'];
  /** The newest estimate's, also while a different level waits out its hold (a level held from a fresh page is then
   *  marked as soon as the page goes stale): show `uncertainWhy` with the level when `uncertain` is set (see
   *  BusyEstimate). */
  uncertain: boolean; uncertainWhy: string;
  estimate: BusyEstimate;
  /** The whole minute (nowMs / 60 000, rounded down) last sampled, or null when none was valid. */
  minute: number | null;
  /** A different level seen since `pendingSinceMinute` at every minute sampled, waiting to last LIVE.levelHoldMs. */
  pendingLevel: BusyEstimate['level']; pendingSinceMinute: number;
}

const showing = (est: BusyEstimate, minute: number | null): BusyHold => ({
  level: est.level, label: est.label, reasons: est.reasons, uncertain: est.uncertain, uncertainWhy: est.uncertainWhy, estimate: est, minute,
  pendingLevel: est.level, pendingSinceMinute: minute ?? 0,
});

/**
 * The busyness to show, held so that a load hovering at a threshold does not flicker. Sampled on the whole-minute
 * grid: `estimateAt(m)` is asked for the estimate as of the whole minute m (ms), once for every minute since the last
 * call, and later calls in a minute return `prev` unchanged. So for the same data the level does not depend on how
 * often or at which second it is asked for. Data that arrives between a minute's mark and the call counts for that
 * minute: callers can then differ by a minute in when a change begins to be held, and so for up to the hold time in
 * what they show. Call it about once a second.
 *
 * Shown at once: the first value, a change into or out of no level (null), a change to 0 (closed), a change from 0 to
 * a level that does not rest on an old lift page (`liftSource` 'old'), the first value after the clock moved back,
 * and the first after a gap of more than CATCH_UP_MINUTES (4) minutes. Any other change once the new level has been
 * the estimate at every minute for LIVE.levelHoldMs. The reasons are those of the estimate whose level is shown;
 * `uncertain` and `uncertainWhy` those of the newest estimate (the hold is for the level only, never for the mark).
 * A time that is not valid changes nothing.
 */
export function holdBusyness(prev: BusyHold | null, estimateAt: (minuteMs: number) => BusyEstimate, nowMs: number): BusyHold {
  if (!isValidTime(nowMs)) return prev ?? showing(estimateAt(nowMs), null);
  const m = Math.floor(nowMs / MIN);
  if (!prev || prev.minute === null || m < prev.minute || m - prev.minute > CATCH_UP_MINUTES) return showing(estimateAt(m * MIN), m);
  let h = prev;
  for (let k = prev.minute + 1; k <= m; k++) h = step(h, estimateAt(k * MIN), k);
  return h;
}

/** One minute of holdBusyness. */
function step(prev: BusyHold, est: BusyEstimate, m: number): BusyHold {
  if (est.level === prev.level || est.level === null || prev.level === null || est.level === 0) return showing(est, m);
  if (prev.level === 0 && est.liftSource !== 'old') return showing(est, m);
  const flag = { uncertain: est.uncertain, uncertainWhy: est.uncertainWhy };
  if (est.level !== prev.pendingLevel) return { ...prev, ...flag, minute: m, pendingLevel: est.level, pendingSinceMinute: m };
  if (m - prev.pendingSinceMinute >= HOLD_MINUTES) return showing(est, m);
  return { ...prev, ...flag, minute: m };
}

/**
 * holdBusyness of the area's estimate, each worked out from the snapshot of `state` at the whole minute (as `show`
 * shows the parts), only when a new minute begins. Call it about once a second with the state and the device clock's
 * time: the level then follows the data as holdBusyness says, whatever the second of the call. The minutes are those
 * of the engine's clock (liveNow).
 */
export function shownBusyness(prev: BusyHold | null, state: LiveState, deviceNowMs: number, ctx: AreaContext,
  show: ShowOptions): BusyHold {
  if (!isValidTime(deviceNowMs)) return prev ?? holdBusyness(null, busynessAt(state, ctx, show), deviceNowMs);
  const c = inLiveClock(state, deviceNowMs);
  if (prev && prev.minute !== null && Math.floor(c.nowMs / MIN) === prev.minute) return prev;
  return holdBusyness(prev, busynessAt(c.state, ctx, show), c.nowMs);
}

/** The area's estimate as of a whole minute (ms of the engine's clock), from the snapshot of `state` then, as
 *  shownBusyness works it out (with the state inLiveClock gives). */
export function busynessAt(state: LiveState, ctx: AreaContext, show: ShowOptions): (minuteMs: number) => BusyEstimate {
  return (minuteMs) => busyness(snapshotAt(state, minuteMs, show), ctx);
}
