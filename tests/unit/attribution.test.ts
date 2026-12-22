import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { Attribution } from '../../src/data/formats';
import { BUILT_IN_CREDITS, creditLines, credits, TREE_MODEL_CREDIT, WEATHER_CREDIT } from '../../src/ui/attribution';
import { ATTRIBUTION } from '../../tools/bake/release';
import { FIXTURE_DIR } from '../fixtures/serve';

const fixture = JSON.parse(readFileSync(`${FIXTURE_DIR}/attribution.json`, 'utf8')) as Attribution;
const text = (id: string) => fixture.lines.find((l) => l.id === id)!.text;
const BUILT_IN = [BUILT_IN_CREDITS.bvv.text, BUILT_IN_CREDITS.osm.text, BUILT_IN_CREDITS.copernicus.text];
const released = (id: string) => { const { text: t, url } = ATTRIBUTION.lines.find((l) => l.id === id)!; return { text: t, url }; };

test('the built-in credits are the released file\'s, wording and address', () => {
  expect(BUILT_IN_CREDITS).toEqual({ bvv: released('bvv'), osm: released('osm'), copernicus: released('copernicus') });
  expect(BUILT_IN_CREDITS.bvv.text).toContain('Resampled, merged and simplified');
  expect(BUILT_IN_CREDITS.copernicus.text).toContain('do not incur any liability');
  expect(BUILT_IN_CREDITS.copernicus.text).toContain('produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence '
    + 'and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved');
  expect(WEATHER_CREDIT).toBe('Weather and snow measurements: Deutscher Wetterdienst (DWD), CC BY 4.0, via Bright Sky and opendata.dwd.de. '
    + 'Clouds, rain areas and snow cover are modelled from them.');
  expect(TREE_MODEL_CREDIT).toBe('Tree models: Quaternius (CC0)');
});

test('a complete file: its lines, then the weather credit', () => {
  expect(creditLines(fixture)).toEqual({ lines: [...fixture.lines.map((l) => l.text), TREE_MODEL_CREDIT, WEATHER_CREDIT], builtIn: [] });
  // In the fixed order bvv, osm, copernicus whatever the file's order.
  const reversed = { ...fixture, lines: [...fixture.lines].reverse() };
  expect(creditLines(reversed).lines).toEqual([text('bvv'), text('osm'), text('copernicus'), TREE_MODEL_CREDIT, WEATHER_CREDIT]);
});

test('no file, or a malformed one: the built-in lines, then the weather credit', () => {
  for (const file of [null, undefined, '<!doctype html>', 42, {}, { format: 'garmisch-attribution-1', lines: 'x' },
    { format: 'garmisch-attribution-1', lines: [] }, { format: 'garmisch-attribution-1', lines: [null, 3, 'bvv'] }]) {
    expect(creditLines(file)).toEqual({ lines: [...BUILT_IN, TREE_MODEL_CREDIT, WEATHER_CREDIT], builtIn: ['bvv', 'osm', 'copernicus'] });
  }
});

test('a required credit missing from the file keeps its built-in line', () => {
  const partial = { format: 'garmisch-attribution-1', lines: [
    { id: 'bvv', text: text('bvv'), url: 'https://www.geodaten.bayern.de' },
    { id: 'osm', text: '', url: 'https://www.openstreetmap.org/copyright' },     // empty: as good as missing
  ] };
  expect(creditLines(partial)).toEqual({
    lines: [text('bvv'), BUILT_IN_CREDITS.osm.text, BUILT_IN_CREDITS.copernicus.text, TREE_MODEL_CREDIT, WEATHER_CREDIT], builtIn: ['osm', 'copernicus'] });
});

test('the released file: its three map lines, and the weather service once, in the app\'s words', () => {
  const { lines, builtIn } = creditLines(ATTRIBUTION);
  expect(lines).toEqual([...BUILT_IN, TREE_MODEL_CREDIT, WEATHER_CREDIT]);
  expect(lines.filter((l) => l.includes('Deutscher Wetterdienst'))).toEqual([WEATHER_CREDIT]);
  expect(builtIn).toEqual([]);
});

test('a line leads to its source: the file\'s address, or the known one where the file gives none that will do', () => {
  const urls = (file: unknown) => credits(file).shown.map((c) => c.url);
  const known = [released('bvv').url, released('osm').url, released('copernicus').url, null, 'https://www.dwd.de'];
  expect(urls(null)).toEqual(known);
  expect(urls(ATTRIBUTION)).toEqual(known);
  const file = (url: unknown) => ({ lines: [{ id: 'bvv', text: 'BVV from the file', url }] });
  expect(credits(file('https://example.org/bvv')).shown[0]).toEqual({ text: 'BVV from the file', url: 'https://example.org/bvv' });
  for (const url of [undefined, 7, '', 'www.example.org', 'http://example.org/', 'javascript:alert(1)']) {
    expect(credits(file(url)).shown[0], `${url}`).toEqual({ text: 'BVV from the file', url: known[0] });
  }
});
