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
  /** The areas with a lift running at that minute: car parks say something only then (areaLifts). */
  running: ReadonlySet<Area>;
  /** Whether an area's lifts run at that minute, for its pistes without hours (areaLifts); left out where not known. */
  pisteLifts: ReadonlyMap<Area, 'running' | 'still'>;
}
type At = Pick<StatusAt, 'minutes' | 'present' | 'night'>;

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
 * - open or limited without hours: a piste goes by its area's lifts (areaLifts), as the page leaves its dot open all
 *   night: as the page has it while they run, closed while they do not. Where they do not tell, and for a lift: closed at
 *   night (lifts do not run at night), else at the present as the page has it, at another minute unknown (the page says
 *   nothing of then).
 */
export function shownState(kind: StatusKind, item: StatusItem | undefined, page: PageAge['state'],
  at: At & Partial<Pick<StatusAt, 'pisteLifts'>>): Shown {
  if (!item || page !== 'fresh') return 'unknown';
  if (item.state !== 'open' && item.state !== 'limited') return item.state;
  if (hoursKnown(item.hours)) return withinHours(item.hours, at.minutes) ? item.state : 'closed';
  const lifts = kind === 'piste' ? at.pisteLifts?.get(item.area) : undefined;
  if (lifts) return lifts === 'running' ? item.state : 'closed';
  if (kind !== 'carPark' && at.night) return 'closed';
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

/**
 * What the page's lifts say of their areas at the time given.
 * - running: the areas with a lift shown open or limited then (shownState): one without hours counts, at the present.
 * - pisteLifts: whether an area's lifts run, for its pistes. Only lifts that can be judged count: closed ones, and open or
 *   limited ones with hours. One without hours is no evidence that the area runs: the Zugspitze's railway has a route
 *   where the hours would be, and reads open all evening. Running if a judged lift runs; still if none does and the judged
 *   ones outnumber the others; else not known (left out). The present or another minute makes no difference.
 */
export function areaLifts(items: readonly StatusItem[], page: PageAge['state'], at: At): Pick<StatusAt, 'running' | 'pisteLifts'> {
  const running = new Set<Area>();
  const pisteLifts = new Map<Area, 'running' | 'still'>();
  /** Per area: the judged lifts less the others. */
  const more = new Map<Area, number>();
  for (const it of page === 'fresh' ? items : []) {
    if (it.group !== 'lifts') continue;
    const s = shownState('lift', it, page, at);
    const runs = s === 'open' || s === 'limited';
    if (runs) running.add(it.area);
    const judged = it.state === 'closed' || (it.state !== 'unknown' && hoursKnown(it.hours));
    if (judged && runs) pisteLifts.set(it.area, 'running');
    more.set(it.area, (more.get(it.area) ?? 0) + (judged ? 1 : -1));
  }
  for (const [area, n] of more) if (n > 0 && !pisteLifts.has(area)) pisteLifts.set(area, 'still');
  return { running, pisteLifts };
}
