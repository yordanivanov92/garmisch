/**
 * What the resort's status shows of a lift, a piste or a car park: the one rule (shownState) from the page's state, its
 * hours and the page's age, for the map's drawing, the labels, the cards (statusLayer.ts) and the busyness figures and
 * car-park hook (client.ts), so that no two of them can disagree: a piste drawn closed never has skiers.
 *
 * Pure: the time and the data are arguments. Light: no live core here (the status layer is in the main bundle).
 */
import type { Area, StatusItem } from './resort';

/** As drawn. A car park is 'open' when it has room and 'closed' when the page calls it full ("belegt"). */
export type Shown = 'open' | 'limited' | 'closed' | 'unknown';
export type StatusKind = 'lift' | 'piste' | 'carPark';
/** The age of a page (engine.ts PartAge): only a fresh one says anything. */
export interface PageAge { state: 'fresh' | 'stale' | 'gone' | 'never'; ageMs: number }

/**
 * The status for the time shown, as the client gives it (LiveClient.status): the page items matched to the map's
 * features, by feature id, and what is needed to read them. At a time on another day than today no item is there (a
 * page says nothing of another day).
 */
export interface StatusAt {
  /** The minute of the day (Germany) shown; whether it is the present one; whether the lifts' night holds it. */
  minutes: number; present: boolean; night: boolean;
  /** The two pages' ages, as of now. */
  facilities: PageAge; parking: PageAge;
  lifts: ReadonlyMap<string, StatusItem>; pistes: ReadonlyMap<string, StatusItem>; carParks: ReadonlyMap<string, StatusItem>;
  /** The car-park layer is switched on. */
  carParksOn: boolean;
  /** The areas with a lift running at that minute: car parks say something only then (runningAreas). */
  running: ReadonlySet<Area>;
}

const HOURS = /^(\d{2}):(\d{2})–(\d{2}):(\d{2})$/;

/** Whether a page item's hours ("HH:MM–HH:MM") can be read. */
export function hoursKnown(hours: string): boolean {
  return HOURS.test(hours);
}

/** Whether a lift's hours ("HH:MM–HH:MM", or '' for none given) hold the local minute. */
export function withinHours(hours: string, minutes: number): boolean {
  const m = HOURS.exec(hours);
  if (!m) return true;
  return minutes >= Number(m[1]) * 60 + Number(m[2]) && minutes < Number(m[3]) * 60 + Number(m[4]);
}

/**
 * What a lift or a piste is shown as, from its page item (none: the page does not name it) and the page's age:
 * - no item, or a page that is not fresh: unknown (never closed on old news);
 * - closed and unknown as the page has them (closed today stays closed at any minute of today);
 * - open or limited only within its hours, outside them closed: it does not run then, whatever its dot says (as the
 *   busyness counts it, busy.ts openCounts);
 * - open or limited without hours: at the present as the page has it, but a lift at night closed (lifts do not run at
 *   night); at another minute unknown (the page says nothing of then).
 */
export function shownState(kind: StatusKind, item: StatusItem | undefined, page: PageAge['state'],
  at: Pick<StatusAt, 'minutes' | 'present' | 'night'>): Shown {
  if (!item || page !== 'fresh') return 'unknown';
  if (item.state !== 'open' && item.state !== 'limited') return item.state;
  if (hoursKnown(item.hours)) return withinHours(item.hours, at.minutes) ? item.state : 'closed';
  if (kind === 'lift' && at.night) return 'closed';
  return at.present ? item.state : 'unknown';
}

/**
 * What a feature (its map id) is shown as. No status (switched off, or nothing in yet): unknown. A car park: only at
 * the present, from two fresh pages, while a lift of its area runs (outside the lifts' hours the page's "full" means
 * "not available", and its "free" is of no use: unknown).
 */
export function shownIn(status: StatusAt | null, kind: StatusKind, id: string): Shown {
  if (!status) return 'unknown';
  if (kind !== 'carPark') return shownState(kind, (kind === 'lift' ? status.lifts : status.pistes).get(id), status.facilities.state, status);
  const item = status.carParks.get(id);
  if (!item || !status.present || status.facilities.state !== 'fresh' || !status.running.has(item.area)) return 'unknown';
  return shownState(kind, item, status.parking.state, status);
}

/** The areas with a lift on the page that runs (open or limited, shownState) at the time given. */
export function runningAreas(items: readonly StatusItem[], page: PageAge['state'], at: Pick<StatusAt, 'minutes' | 'present' | 'night'>): Set<Area> {
  const out = new Set<Area>();
  for (const it of items) {
    if (it.group !== 'lifts' || out.has(it.area)) continue;
    const s = shownState('lift', it, page, at);
    if (s === 'open' || s === 'limited') out.add(it.area);
  }
  return out;
}
