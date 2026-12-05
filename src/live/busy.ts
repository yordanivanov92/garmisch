/**
 * The busyness estimate (busyness.ts) fed from the live engine's snapshot: the inputs for an area, and the level
 * shown, held against flicker.
 */
import { wetBulbAt } from '../snow/point';
import { rhFromDewPoint } from '../snow/weather';
import { berlinParts, estimate, type BusyEstimate, type BusyInputs } from './busyness';
import { LIVE, isValidTime, type LiveSnapshot } from './engine';
import { lonLatToWorld } from './geo';
import { precipKind } from './radar';
import { normaliseName, type Area, type StatusItem } from './resort';
import { createSampler, heightShare } from './sampler';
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

/** Value of a numeric row field at tMs, linear between the nearest rows either side that have it (within 3 h). */
function rowValueAt(rows: SkyRow[], key: 'temperature' | 'dew_point' | 'relative_humidity', tMs: number): number {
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
function withinHours(hours: string, minutes: number): boolean {
  const m = /^(\d{2}):(\d{2})–(\d{2}):(\d{2})$/.exec(hours);
  if (!m) return true;
  return minutes >= Number(m[1]) * 60 + Number(m[2]) && minutes < Number(m[3]) * 60 + Number(m[4]);
}

const isOpen = (s: StatusItem['state']): boolean => s === 'open' || s === 'limited';

/**
 * The estimate's inputs for one area at the snapshot's time. Unknown things are passed as unknown (NaN, or total 0),
 * never guessed (all of them at a time that is not valid): lift and piste counts only from a fresh page and only over items whose state is known; car parks
 * only while the area is running (some lift open now, within its hours), because the page reports car parks "belegt"
 * at night as well, where it means "not available" rather than "full"; each car park once (AreaContext.carParkAreas).
 */
export function busyInputs(snap: LiveSnapshot, ctx: AreaContext): BusyInputs & { pistesOpen?: number; pistesTotal?: number } {
  const { area } = ctx;
  const t = snap.nowMs;
  const minutes = isValidTime(t) ? berlinParts(t).minutes : NaN;
  const known = (group: StatusItem['group']): StatusItem[] =>
    (snap.status ?? []).filter((it) => it.area === area && it.group === group && it.state !== 'unknown');
  const lifts = known('lifts');
  const pistes = known('slopes');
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

  // weather at the area's middle height, now
  const place = AREA_PLACES[area];
  const h = place.midHeightM;
  const share = heightShare(h);
  const sky = snap.sky;
  const valleyRows = snap.skyInputs?.valley ?? [], summitRows = snap.skyInputs?.summit ?? [];
  const tempAt = (rows: SkyRow[]): number => rowValueAt(rows, 'temperature', t);
  const rhAt = (rows: SkyRow[]): number => {
    const rh = rowValueAt(rows, 'relative_humidity', t);
    if (Number.isFinite(rh)) return Math.min(1, Math.max(0, rh / 100));
    return rhFromDewPoint(tempAt(rows), rowValueAt(rows, 'dew_point', t));
  };
  const tempC = sky ? tempAt(valleyRows) + (tempAt(summitRows) - tempAt(valleyRows)) * share : NaN;
  const rh = sky ? rhAt(valleyRows) + (rhAt(summitRows) - rhAt(valleyRows)) * share : NaN;
  const w = lonLatToWorld(place.lonDeg, place.latDeg);
  const precip = createSampler().precipAt(snap, w.x, w.z, t);
  let rainMmH = NaN, snowMmH = NaN;
  if (precip.available && Number.isFinite(tempC) && Number.isFinite(rh)) {
    const split = precipKind(precip.rateMmH, wetBulbAt(tempC, rh, h));
    rainMmH = split.rain; snowMmH = split.snow;
  }
  const cloud = sky ? sky.valleyCover + (sky.summitCover - sky.valleyCover) * share : NaN;
  const windSummitMs = sky ? Math.hypot(sky.windSummit.x, sky.windSummit.z) : NaN;

  // forecast hours with cover < 0.3 from now to 16:00 local
  let sunnyHoursAhead = NaN;
  if (snap.skyInputs && sky && Number.isFinite(minutes)) {
    sunnyHoursAhead = 0;
    for (let k = 0; minutes + k * 60 < 16 * 60; k++) {
      const s = skyAt(snap.skyInputs, t + k * HOUR);
      if (s.valleyCover + (s.summitCover - s.valleyCover) * share < 0.3) sunnyHoursAhead++;
    }
  }

  const out: BusyInputs & { pistesOpen?: number; pistesTotal?: number } = {
    tMs: t, area,
    liftsOpen: lifts.filter((l) => isOpen(l.state)).length, liftsTotal: lifts.length,
    parkingFull, parkingTotal,
    cloud, rainMmH, snowMmH, windSummitMs, tempC,
    freshSnowCm: ctx.freshSnowCm, sunnyHoursAhead,
  };
  if (pistes.length > 0) { out.pistesOpen = pistes.filter((p) => isOpen(p.state)).length; out.pistesTotal = pistes.length; }
  return out;
}

/** The busyness estimate of one area at the snapshot's time (busyness.ts's `estimate` on busyInputs). */
export function busyness(snap: LiveSnapshot, ctx: AreaContext): BusyEstimate {
  return estimate(busyInputs(snap, ctx));
}

/** The level shown for an area, held so that a load hovering at a threshold does not flicker. */
export interface LevelHold { level: BusyEstimate['level']; pendingLevel: BusyEstimate['level']; pendingSinceMs: number }

/**
 * The level to show: the first value, and any change to or from 0 (closed), at once; any other change only once the
 * new level has lasted LIVE.levelHoldMs of `nowMs`. Pure: keep the returned hold and pass it back next time.
 */
export function holdLevel(prev: LevelHold | null, level: BusyEstimate['level'], nowMs: number): LevelHold {
  if (!prev || level === prev.level || level === 0 || prev.level === 0) return { level, pendingLevel: level, pendingSinceMs: nowMs };
  if (level !== prev.pendingLevel || !(nowMs >= prev.pendingSinceMs)) return { level: prev.level, pendingLevel: level, pendingSinceMs: nowMs };
  if (nowMs - prev.pendingSinceMs >= LIVE.levelHoldMs) return { level, pendingLevel: level, pendingSinceMs: nowMs };
  return prev;
}

