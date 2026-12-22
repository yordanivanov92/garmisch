/**
 * How an area's busyness is said on the map, in the core's words (busyWords.ts): on its label ("Garmisch-Classic ·
 * busy") and on its card (BUSYNESS_LABEL first). Never a number of people. Light: no live core here (the labels and the
 * card are in the main bundle).
 */
import { BUSYNESS_LABEL, LIFT_STATUS, NO_LEVEL_LABEL, QUEUE_SHOWN_MAX_MIN, QUEUE_STEP_MIN } from './busyWords';

/** What the texts need of an estimate (busyness.ts BusyEstimate). */
export interface ShownLevel { level: number | null; label: string; reasons: readonly string[]; uncertain: boolean; uncertainWhy: string }

/** The level as shown: its label, "~" before it when uncertain; NO_LEVEL_LABEL without a level. */
export function levelText(est: ShownLevel): string {
  return est.level === null ? NO_LEVEL_LABEL : `${est.uncertain ? '~' : ''}${est.label}`;
}

/** An area label's text: its name and level ("Zugspitze · ~quiet"); the name alone while there is no estimate (busyness
 *  switched off, or the live data not in yet), and for another day of which nothing can be said. */
export function areaLabelText(name: string, est: ShownLevel | null): string {
  return est && !(est.level === null && est.uncertainWhy === LIFT_STATUS.otherDay) ? `${name} · ${levelText(est)}` : name;
}

/**
 * An area's card: its name; BUSYNESS_LABEL as its first line; the level, the reasons, and why it is uncertain when it
 * is. Without an estimate, the level is NO_LEVEL_LABEL.
 */
export function areaCardText(name: string, est: ShownLevel | null): { title: string; sub: string; facts: string[] } {
  if (!est) return { title: name, sub: BUSYNESS_LABEL, facts: [NO_LEVEL_LABEL] };
  const facts = [levelText(est)];
  if (est.reasons.length > 0) facts.push(est.reasons.join(', '));
  if (est.uncertain && est.uncertainWhy) facts.push(est.uncertainWhy);
  return { title: name, sub: BUSYNESS_LABEL, facts };
}

/** The figures' scale on an area's card: "1 figure ≈ N people" (skiers and people queueing), N whole. */
export function figureScaleText(peoplePerFigure: number): string {
  const n = Math.max(1, Math.round(peoplePerFigure));
  return `1 figure ≈ ${n} ${n === 1 ? 'person' : 'people'}`;
}

/**
 * A lift's estimated wait, minutes, from the busyness hook's share of the longest queue (`lifts`, 0..1 of
 * QUEUE_SHOWN_MAX_MIN), in the estimate's steps of QUEUE_STEP_MIN; null without a value (busyness off, no level, the
 * lift not in an area).
 */
export function liftWaitMin(share: number | undefined): number | null {
  if (typeof share !== 'number' || !Number.isFinite(share)) return null;
  return Math.round((share * QUEUE_SHOWN_MAX_MIN) / QUEUE_STEP_MIN) * QUEUE_STEP_MIN;
}

/** A lift's card line for its estimated wait: "~N min queue"; nothing (null) under QUEUE_STEP_MIN or unknown. */
export function queueWaitText(min: number | null): string | null {
  return min !== null && min >= QUEUE_STEP_MIN ? `~${min} min queue` : null;
}

/** A lift's label: its name, and "· ~N min" when the estimated wait is QUEUE_STEP_MIN or more. */
export function liftLabelText(name: string, min: number | null): string {
  return min !== null && min >= QUEUE_STEP_MIN ? `${name} · ~${min} min` : name;
}
