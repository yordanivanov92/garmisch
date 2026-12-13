/**
 * The busyness estimate's words (busyness.ts re-exports them): the level labels, the label for no level, the heading
 * over every level, and the sentences for why one is uncertain. Kept in a module of their own, with nothing else, so
 * that the map's labels and cards can show them without the live core in the main bundle (src/live/late.ts).
 */

/** The label of each level (index): the one mapping, for the estimate and for whatever shows a level. */
export const LEVEL_LABELS = Object.freeze(['closed', 'quiet', 'moderate', 'busy', 'very busy'] as const);
/** The label when no level can be given. */
export const NO_LEVEL_LABEL = 'unknown';
/** The heading the UI shows over every busyness level. */
export const BUSYNESS_LABEL = 'Busyness: estimate, not a count';
/** Why an estimate is uncertain, the fixed sentences (an old page's says its age: liftStatusAge). */
export const LIFT_STATUS = Object.freeze({ unavailable: 'lift status unavailable', switchedOff: 'lift status switched off' });
/** Why an estimate on an old page is uncertain. */
export const liftStatusAge = (ageMs: number): string => `lift status is ${Math.floor(ageMs / 60_000)} minutes old`;
