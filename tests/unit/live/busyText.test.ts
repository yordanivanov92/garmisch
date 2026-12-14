import { describe, expect, test } from 'vitest';
import { areaCardText, areaLabelText, figureScaleText, levelText, liftLabelText, liftWaitMin, queueWaitText } from '../../../src/live/busyText';
import { BUSYNESS_LABEL, LEVEL_LABELS, NO_LEVEL_LABEL, liftStatusAge } from '../../../src/live/busyness';

const est = (level: 0 | 1 | 2 | 3 | 4 | null, uncertainWhy = '') => ({
  level, label: level === null ? NO_LEVEL_LABEL : LEVEL_LABELS[level], reasons: level ? ['weekend', 'sunny'] : [],
  uncertain: uncertainWhy !== '', uncertainWhy,
});

describe('the busyness in words, on the map', () => {
  test('an area label carries its level, "~" when uncertain, "unknown" without one, nothing without an estimate', () => {
    expect(areaLabelText('Garmisch-Classic', est(3))).toBe('Garmisch-Classic · busy');
    expect(areaLabelText('Zugspitze', est(1, liftStatusAge(50 * 60_000)))).toBe('Zugspitze · ~quiet');
    expect(areaLabelText('Wank', est(null, 'lift status unavailable'))).toBe('Wank · unknown');
    expect(areaLabelText('Wank', null)).toBe('Wank');
    expect(levelText(est(0))).toBe('closed');
  });

  test('the card: BUSYNESS_LABEL first, then the level, its reasons and why it is uncertain', () => {
    expect(areaCardText('Garmisch-Classic', est(4))).toEqual({ title: 'Garmisch-Classic', sub: BUSYNESS_LABEL, facts: ['very busy', 'weekend, sunny'] });
    expect(areaCardText('Zugspitze', est(2, 'lift status is 50 minutes old')).facts)
      .toEqual(['~moderate', 'weekend, sunny', 'lift status is 50 minutes old']);
    expect(areaCardText('Wank', null)).toEqual({ title: 'Wank', sub: BUSYNESS_LABEL, facts: [NO_LEVEL_LABEL] });
    // never a number of people
    for (const level of [0, 1, 2, 3, 4, null] as const) {
      const t = areaCardText('Zugspitze', est(level, 'lift status unavailable'));
      expect([t.sub, ...t.facts].join(' ')).not.toMatch(/\d/);
    }
  });

  test('the figures\' scale in words: people, skiers and those queueing alike', () => {
    expect([figureScaleText(1), figureScaleText(2), figureScaleText(3.6), figureScaleText(0.4)])
      .toEqual(['1 figure ≈ 1 person', '1 figure ≈ 2 people', '1 figure ≈ 4 people', '1 figure ≈ 1 person']);
  });

  test('a lift\'s estimated wait: from the hook\'s share of the longest queue, in 5-minute steps; nothing under 5', () => {
    expect([liftWaitMin(undefined), liftWaitMin(0), liftWaitMin(1 / 6), liftWaitMin(0.5), liftWaitMin(1)]).toEqual([null, 0, 5, 15, 30]);
    expect([queueWaitText(null), queueWaitText(0), queueWaitText(5), queueWaitText(30)]).toEqual([null, null, '~5 min queue', '~30 min queue']);
    expect([liftLabelText('Hausbergbahn', null), liftLabelText('Hausbergbahn', 0), liftLabelText('Hausbergbahn', 10)])
      .toEqual(['Hausbergbahn', 'Hausbergbahn', 'Hausbergbahn · ~10 min']);
  });
});
