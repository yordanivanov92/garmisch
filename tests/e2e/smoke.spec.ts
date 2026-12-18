import { readFileSync } from 'node:fs';
import { clampState, presetState } from '../../src/camera/mapCamera';
import type { MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { FIXTURE_DIR } from '../fixtures/serve';
import { hf } from '../unit/terrain';
import { consoleErrors, distinctCanvasColours, expect, open, test } from './helpers';

test('boots, shows terrain, no console errors', async ({ map: page }) => {
  await open(page, { still: '1' });
  await expect(page.locator('#loading')).toBeHidden();
  await expect(page.locator('#error')).toBeHidden();
  const s = await page.evaluate(() => window.__garmisch.stats());
  expect(s.triangles).toBeGreaterThan(10_000);
  expect(s.gpu.length).toBeGreaterThan(0);
  expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(4);
  expect(consoleErrors(page)).toEqual([]);
});

test('boots on the fixture map: map.json and the logic grid come through the data loaders', async ({ page }) => {
  await open(page, { still: '1', view: 'classic' }, { fixture: true });
  await expect(page.locator('#error')).toBeHidden();
  // The fixture map is 5.12 km square around its own origin, with its own terrain: the preset's target
  // is clamped into it and the camera lifted clear of its ground exactly as on that heightfield.
  const meta = JSON.parse(readFileSync(`${FIXTURE_DIR}/map.json`, 'utf8')) as MapMeta;
  const logic = readFileSync(`${FIXTURE_DIR}/terrain/logic.bin`);
  const fixture = new Heightfield(meta, new Uint16Array(logic.buffer.slice(logic.byteOffset, logic.byteOffset + logic.length)));
  const cam = await page.evaluate(() => window.__garmisch.getCamera());
  // The preset as framed for the page's shape (upright, or on its side).
  const aspect = await page.evaluate(() => window.__garmisch.aspect());
  const want = clampState(presetState('classic', fixture, aspect), fixture);
  for (const k of ['tx', 'tz', 'distance', 'azimuth', 'tilt'] as const) expect(Math.abs(cam[k] - want[k])).toBeLessThan(1e-6);
  expect(fixture.contains(cam.tx, cam.tz)).toBe(true);
  const s = await page.evaluate(() => window.__garmisch.stats());
  expect(s.triangles).toBeGreaterThan(1_000);
  expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(4);
  expect(consoleErrors(page)).toEqual([]);
});

test('view parameter selects a preset', async ({ page }) => {
  await open(page, { still: '1', view: 'farchant' });
  const cam = await page.evaluate(() => window.__garmisch.getCamera());
  const want = presetState('farchant', hf);
  for (const k of ['tx', 'tz', 'distance', 'azimuth', 'tilt'] as const) expect(Math.abs(cam[k] - want[k])).toBeLessThan(1e-6);
});

// A page of its own: the jump must find farchant's forest not yet placed (on a shared page an earlier test may have).
test('in still mode a frame is complete when it resolves: the forest is all there, later frames add nothing', async ({ page }) => {
  await open(page, { still: '1', view: 'classic' });
  const stats = () => page.evaluate(() => window.__garmisch.stats());
  const settled = async () => { const s = await stats(); return [s.triangles, s.calls]; };
  const first = await settled();
  await page.evaluate(() => window.__garmisch.frame());
  expect(await settled()).toEqual(first);
  // A jump to another wooded view: the forest there has to be placed, and is, before flyTo resolves.
  await page.evaluate(() => window.__garmisch.flyTo('farchant'));
  const jumped = await settled();
  await page.evaluate(() => window.__garmisch.frame());
  expect(await settled()).toEqual(jumped);
  expect(consoleErrors(page)).toEqual([]);
});
