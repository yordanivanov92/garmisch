import { expect, test } from 'vitest';
import type { FrameSample } from '../../src/snow/frames';
import { STATIONS } from '../../src/snow/observations';
import type { SnowPhase, SnowView } from '../../src/snow/service';
import {
  ABOUT_SNOW, ageText, cardLines, MODELLED, placeLine, provisionalLine, statusChip, stationLines,
} from '../../src/ui/snowText';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-21T12:30:00Z');

function view(over: Partial<SnowView> = {}): SnowView {
  return {
    phase: 'current', computedUntil: NOW - 25 * MIN, observedUntil: NOW, lastSuccessMs: NOW, clockDiffers: false, clockOffsetMs: 0,
    provisional: [], stations: [], lastReadingAt: null, frames: [{ at: NOW }], ...over,
  };
}
const sample = (depthCm: number, over: Partial<FrameSample> = {}): FrameSample =>
  ({ depthMm: depthCm * 10, sweMm: depthCm * 2, pisteSweMm: depthCm * 2, freshMm: 0, ...over });

test('ages: minutes, then hours up to two days, then days; never 0, never "1 days"', () => {
  expect([0, 30_000, MIN, 25 * MIN, 59.9 * MIN].map(ageText)).toEqual(['1 min', '1 min', '1 min', '25 min', '59 min']);
  expect([HOUR, 5.9 * HOUR, 25 * HOUR, 2 * DAY - 1].map(ageText)).toEqual(['1 h', '5 h', '25 h', '47 h']);
  expect([2 * DAY, 3.9 * DAY, 15 * DAY].map(ageText)).toEqual(['2 days', '3 days', '15 days']);
});

test('the chip: a text for every phase, none when the snow is up to date or off', () => {
  const text = (phase: SnowPhase) => statusChip(view({ phase }), NOW)?.text ?? null;
  expect(statusChip(null, NOW)).toBeNull();
  expect(text('current')).toBeNull();
  expect(text('updating')).toBe('Updating snow…');
  expect(text('waiting')).toBe('Waiting for weather data');
  for (const p of ['offline', 'baked', 'restored'] as const) expect(text(p)).toBe('Snow as of 25 min ago');
  expect(statusChip(view({ phase: 'offline', computedUntil: NOW - 5 * HOUR }), NOW)).toEqual({ text: 'Snow as of 5 h ago', tone: 'info' });
  expect(statusChip(view({ phase: 'baked', computedUntil: NOW - 3 * DAY }), NOW)).toEqual({ text: 'Snow as of 3 days ago', tone: 'warn' });
  // what the baked start had to do without is not the chip's to say
  expect(statusChip(view({ phase: 'offline', provisional: ['no pistes'] }), NOW)!.text).toBe('Snow as of 25 min ago');
  expect(statusChip(view({ provisional: ['no pistes'] }), NOW)).toBeNull();
});

test('the chip with a wrong phone clock: the age by the true time, and a word about the clock', () => {
  // the phone runs two days late; the view's times are true ones
  const v = view({ phase: 'offline', computedUntil: NOW - 5 * HOUR, clockDiffers: true, clockOffsetMs: 2 * DAY });
  expect(statusChip(v, NOW - 2 * DAY)).toEqual({ text: 'Snow as of 5 h ago · check the phone\'s clock', tone: 'warn' });
  // no server has told the time yet, and the phone's lies far before the snow's own: no age can be given
  expect(statusChip(view({ phase: 'baked', computedUntil: NOW }), NOW - 3 * DAY))
    .toEqual({ text: 'Waiting for weather data · check the phone\'s clock', tone: 'warn' });
});

test('the chip while it waits or updates: nothing more for snow of the last 6 h, its age once it is older', () => {
  const chip = (phase: SnowPhase, ageMs: number) => statusChip(view({ phase, computedUntil: NOW - ageMs }), NOW);
  expect(chip('waiting', 6 * HOUR)).toEqual({ text: 'Waiting for weather data', tone: 'info' });
  expect(chip('updating', 6 * HOUR)).toEqual({ text: 'Updating snow…', tone: 'info' });
  expect(chip('waiting', 7 * HOUR)).toEqual({ text: 'Waiting for weather data · snow as of 7 h ago', tone: 'info' });
  expect(chip('updating', 7 * HOUR)).toEqual({ text: 'Updating snow… · snow as of 7 h ago', tone: 'info' });
  expect(chip('waiting', 17 * DAY)).toEqual({ text: 'Waiting for weather data · snow as of 17 days ago', tone: 'warn' });
  expect(chip('updating', 17 * DAY)).toEqual({ text: 'Updating snow… · snow as of 17 days ago', tone: 'warn' });
  // by the true time, not the phone's
  const late = view({ phase: 'waiting', computedUntil: NOW - 7 * HOUR, clockDiffers: true, clockOffsetMs: 2 * DAY });
  expect(statusChip(late, NOW - 2 * DAY)!.text).toBe('Waiting for weather data · snow as of 7 h ago');
});

/** The card's lines, of snow computed an hour ago unless `over` says otherwise. */
const card = (s: FrameSample, over: Partial<Parameters<typeof cardLines>[0]> = {}) =>
  cardLines({ sample: s, elev: 719, forecast: false, stateAgeMs: HOUR, ...over });

test('the card: natural depth to 1 cm below 20 cm, to 5 cm above; no snow; a dusting', () => {
  const first = (cm: number) => card(sample(cm))[0];
  expect(first(0)).toBe('Snow here: no snow');
  expect(first(0.02)).toBe('Snow here: a dusting');
  expect(first(0.99)).toBe('Snow here: a dusting');
  expect(first(1)).toBe('Snow here: about 1 cm');
  expect(first(7.4)).toBe('Snow here: about 7 cm');
  expect(first(19.6)).toBe('Snow here: about 20 cm');
  expect(first(22.4)).toBe('Snow here: about 20 cm');
  expect(first(22.6)).toBe('Snow here: about 25 cm');
  expect(first(152.4)).toBe('Snow here: about 150 cm');
});

test('the card: all its lines, in order', () => {
  expect(card(sample(34), { elev: 1239.6 })).toEqual(['Snow here: about 35 cm', '1,240 m', 'Modelled, not measured']);
  expect(card(sample(34, { freshMm: 124 })))
    .toEqual(['Snow here: about 35 cm', 'New snow, last 48 h: 12 cm', '719 m', 'Modelled, not measured']);
  // new snow from 1 cm on
  expect(card(sample(34, { freshMm: 9.9 }))).toHaveLength(3);
  expect(card(sample(34, { freshMm: 10 }))[1]).toBe('New snow, last 48 h: 1 cm');
  expect(MODELLED).toBe('Modelled, not measured');
});

test('the card: no new snow is told of from a state more than 6 h old, but at a forecast time it is', () => {
  const s = sample(34, { freshMm: 124 });
  const NEW = 'New snow, last 48 h: 12 cm';
  expect(card(s, { stateAgeMs: 6 * HOUR })).toContain(NEW);
  expect(card(s, { stateAgeMs: 6 * HOUR + MIN })).toEqual(['Snow here: about 35 cm', '719 m', 'Modelled, not measured']);
  expect(card(s, { stateAgeMs: 17 * DAY })).not.toContain(NEW);
  expect(card(s, { stateAgeMs: 17 * DAY, forecast: true })).toContain(NEW);
});

test('the card at a forecast time', () => {
  const first = (cm: number) => card(sample(cm), { forecast: true })[0];
  expect(first(34)).toBe('Forecast: about 35 cm');
  expect(first(0)).toBe('Forecast: no snow');
  expect(first(0.5)).toBe('Forecast: a dusting');
});

test('the one line on the card of a piste, a lift or a hut', () => {
  const s = sample(34, { pisteSweMm: 235 });
  expect(placeLine({ sample: s, onPiste: false, forecast: false })).toBe('Snow here: about 35 cm');
  expect(placeLine({ sample: s, onPiste: true, forecast: false })).toBe('On the piste: about 45 cm, packed');
  expect(placeLine({ sample: s, onPiste: true, forecast: true })).toBe('Forecast: about 45 cm, packed');
  expect(placeLine({ sample: sample(0), onPiste: true, forecast: false })).toBe('On the piste: no snow');
  expect(placeLine({ sample: sample(0, { pisteSweMm: 3 }), onPiste: true, forecast: false })).toBe('On the piste: a dusting');
});

test('the stations: each one\'s own reading and its own age beside the model\'s depth, or none yet; a check station is marked', () => {
  const v = view({ clockOffsetMs: HOUR, clockDiffers: true, stations: [
    { station: '01550', elev: 719, measuredCm: 12, measuredAt: NOW - 2 * HOUR, modelCm: 11.4 },
    { station: '01734', elev: 1008, measuredCm: 27, measuredAt: NOW - 3 * DAY, modelCm: 10.4 },
    { station: 'Z917_', elev: 1800, measuredCm: 0, measuredAt: NOW - 40 * MIN, modelCm: 0 },
    { station: 'Z914_', elev: 2420, measuredCm: null, measuredAt: null, modelCm: 151.5 },
  ] });
  expect(stationLines(v, NOW - HOUR)).toEqual([
    'Garmisch 719 m: 12 cm measured 2 h ago · model 11 cm',
    'Grainau-Eibsee 1,008 m: 27 cm measured 3 days ago · model 10 cm · for comparison only, not used by the model',
    'Osterfelderkopf 1,800 m: 0 cm measured 40 min ago · model 0 cm',
    'Zugspitzplatt 2,420 m: no reading yet · model 152 cm',
  ]);
  // marked by what the model does with it, not by its name
  stationLines(v, NOW).forEach((line, i) => {
    expect(line.endsWith(' · for comparison only, not used by the model'), line).toBe(STATIONS[v.stations[i].station].use === 'check');
  });
});

test('about the snow: the four claims, word for word, and no other; what the baked start did without', () => {
  expect(ABOUT_SNOW).toEqual([
    'At Garmisch, Osterfelderkopf and Zugspitzplatt the depth follows the readings',
    'Between stations it is modelled; typically ±5–10 cm in the valley, more in places',
    'Above 1800 m it rests on two sensors',
    'Sun and shade are modelled, not measured',
  ]);
  expect(provisionalLine(view())).toBeNull();
  expect(provisionalLine(null)).toBeNull();
  expect(provisionalLine(view({ provisional: ['no pistes', 'no forest'] }))).toBe('Provisional in this version: no pistes; no forest');
});
