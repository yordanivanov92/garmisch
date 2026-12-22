/**
 * How the resort's status is said on the map: on a closed lift's or piste's label, and on the cards. Light: no live core
 * here (the labels and the cards are in the main bundle).
 */
import type { StatusItem } from './resort';
import { hoursKnown, type Shown, type StatusKind } from './shown';

export const STATUS_CREDIT = 'Lift, piste and parking status: zugspitze.de (Bayerische Zugspitzbahn)';
export const STATUS_UNKNOWN = 'Status unknown';
/** A car park the page calls "belegt": it does not say which of the two. */
export const CAR_PARK_FULL = 'Full or not available';

/** A piste without hours of its own while no lift of its area runs. */
export const NO_LIFTS = "Closed now · the area's lifts are not running";

/** Notes that only repeat the state the card already says. */
const PLAIN_NOTES: ReadonlySet<string> = new Set(['geschlossen', 'gesperrt', 'geöffnet', 'offen', 'eingeschränkt', 'unbekannt', 'verfügbar', 'belegt']);

/** A lift's or piste's label: "· closed" after a closed one's text. */
export function closedText(text: string, shown: Shown): string {
  return shown === 'closed' ? `${text} · closed` : text;
}

/** "Status 12 min old". */
export function statusAgeText(ageMs: number): string {
  const min = Math.floor(ageMs / 60_000);
  return min < 1 ? 'Status under 1 min old' : `Status ${min} min old`;
}

/**
 * The card's lines for what is shown: the state with the page's hours ("Closed now" where the hours alone, or the
 * area's lifts, close it), the page's note where it says more than the state, and the credit line with the page's age. Unknown says so, with
 * nothing of the page.
 */
export function statusCard(kind: StatusKind, shown: Shown, item: StatusItem | undefined, ageMs: number): { facts: string[]; credit: string | null } {
  if (shown === 'unknown' || !item) return { facts: [STATUS_UNKNOWN], credit: null };
  const word = kind === 'carPark' ? (shown === 'closed' ? CAR_PARK_FULL : 'Free')
    : shown === 'open' ? 'Open' : shown === 'limited' ? 'Limited' : item.state === 'closed' ? 'Closed' : 'Closed now';
  const byLifts = kind === 'piste' && shown === 'closed' && item.state !== 'closed' && !hoursKnown(item.hours);
  const facts = [byLifts ? NO_LIFTS : item.hours ? `${word} · ${item.hours}` : word];
  if (item.note && !PLAIN_NOTES.has(item.note.trim().toLowerCase())) facts.push(item.note);
  return { facts, credit: `${statusAgeText(ageMs)} · ${STATUS_CREDIT}` };
}
