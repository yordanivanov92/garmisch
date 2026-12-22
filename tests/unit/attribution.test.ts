import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { Attribution } from '../../src/data/formats';
import { BUILT_IN_CREDITS, creditLines, LIVE_CREDITS, TREE_MODEL_CREDIT, WEATHER_CREDIT } from '../../src/ui/attribution';
import { STATUS_CREDIT } from '../../src/live/resort';
import { CLOUD_BASE_CREDIT } from '../../src/live/sky';
import { WEBCAM_CREDIT } from '../../src/live/webcams';
import { FIXTURE_DIR } from '../fixtures/serve';

const fixture = JSON.parse(readFileSync(`${FIXTURE_DIR}/attribution.json`, 'utf8')) as Attribution;
const text = (id: string) => fixture.lines.find((l) => l.id === id)!.text;
const BUILT_IN = [BUILT_IN_CREDITS.bvv, BUILT_IN_CREDITS.osm, BUILT_IN_CREDITS.copernicus];

test('the built-in Copernicus credit is the licence wording, the same as the fixture map has', () => {
  expect(BUILT_IN_CREDITS.copernicus).toBe(text('copernicus'));
  expect(BUILT_IN_CREDITS.copernicus).toContain('produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence '
    + 'and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved');
  expect(WEATHER_CREDIT).toBe('Weather and snow measurements: Deutscher Wetterdienst (CC BY 4.0), via Bright Sky');
  expect(TREE_MODEL_CREDIT).toBe('Tree models: Quaternius (CC0)');
  // the live core's own lines
  expect(LIVE_CREDITS).toEqual([`Cloud base: ${CLOUD_BASE_CREDIT}`, STATUS_CREDIT, `Webcams: ${WEBCAM_CREDIT}`]);
});

test('a complete file: its lines, then the weather credit', () => {
  expect(creditLines(fixture)).toEqual({ lines: [...fixture.lines.map((l) => l.text), TREE_MODEL_CREDIT, ...LIVE_CREDITS, WEATHER_CREDIT], builtIn: [] });
  // In the fixed order bvv, osm, copernicus whatever the file's order.
  const reversed = { ...fixture, lines: [...fixture.lines].reverse() };
  expect(creditLines(reversed).lines).toEqual([text('bvv'), text('osm'), text('copernicus'), TREE_MODEL_CREDIT, ...LIVE_CREDITS, WEATHER_CREDIT]);
});

test('the weather credit is shown once, whether or not the file has a line for the weather service too', () => {
  const file = { ...fixture, lines: [...fixture.lines, { id: 'dwd', text: WEATHER_CREDIT, url: 'https://www.dwd.de' },
    { id: 'dwd', text: 'Deutscher Wetterdienst, another wording', url: 'https://www.dwd.de' }] };
  expect(creditLines(file)).toEqual(creditLines(fixture));
  expect(creditLines(file).lines.filter((l) => l.includes('Deutscher Wetterdienst'))).toEqual([LIVE_CREDITS[0], WEATHER_CREDIT]);
});

test('no file, or a malformed one: the built-in lines, then the weather credit', () => {
  for (const file of [null, undefined, '<!doctype html>', 42, {}, { format: 'garmisch-attribution-1', lines: 'x' },
    { format: 'garmisch-attribution-1', lines: [] }, { format: 'garmisch-attribution-1', lines: [null, 3, 'bvv'] }]) {
    expect(creditLines(file)).toEqual({ lines: [...BUILT_IN, TREE_MODEL_CREDIT, ...LIVE_CREDITS, WEATHER_CREDIT], builtIn: ['bvv', 'osm', 'copernicus'] });
  }
});

test('a required credit missing from the file keeps its built-in line', () => {
  const partial = { format: 'garmisch-attribution-1', lines: [
    { id: 'bvv', text: text('bvv'), url: 'https://www.geodaten.bayern.de' },
    { id: 'osm', text: '', url: 'https://www.openstreetmap.org/copyright' },     // empty: as good as missing
  ] };
  expect(creditLines(partial)).toEqual({
    lines: [text('bvv'), BUILT_IN_CREDITS.osm, BUILT_IN_CREDITS.copernicus, TREE_MODEL_CREDIT, ...LIVE_CREDITS, WEATHER_CREDIT], builtIn: ['osm', 'copernicus'] });
});
