/**
 * How an area's busyness is said on the map, in the core's words (busyWords.ts): on its label ("Garmisch-Classic ·
 * busy") and on its card (BUSYNESS_LABEL first). Never a number of people. Light: no live core here (the labels and the
 * card are in the main bundle).
 */
import { BUSYNESS_LABEL, NO_LEVEL_LABEL } from './busyWords';

/** What the texts need of an estimate (busyness.ts BusyEstimate). */
export interface ShownLevel { level: number | null; label: string; reasons: readonly string[]; uncertain: boolean; uncertainWhy: string }

/** The level as shown: its label, "~" before it when uncertain; NO_LEVEL_LABEL without a level. */
export function levelText(est: ShownLevel): string {
  return est.level === null ? NO_LEVEL_LABEL : `${est.uncertain ? '~' : ''}${est.label}`;
}

/** An area label's text: its name and level ("Zugspitze · ~quiet"); the name alone while there is no estimate (busyness
 *  switched off, or the live data not in yet). */
export function areaLabelText(name: string, est: ShownLevel | null): string {
  return est ? `${name} · ${levelText(est)}` : name;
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

/** The figures' scale on the card: "1 figure ≈ N skiers", N the people each figure stands for, whole. */
export function figureScaleText(peoplePerFigure: number): string {
  const n = Math.max(1, Math.round(peoplePerFigure));
  return `1 figure ≈ ${n} ${n === 1 ? 'skier' : 'skiers'}`;
}
