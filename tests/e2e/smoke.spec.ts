import { expect, test } from '@playwright/test';
import { presetState } from '../../src/camera/mapCamera';
import { hf } from '../unit/terrain';
import { consoleErrors, distinctCanvasColours, open } from './helpers';

test('boots, shows terrain, no console errors', async ({ page }) => {
  await open(page, { still: '1' });
  await expect(page.locator('#loading')).toBeHidden();
  await expect(page.locator('#error')).toBeHidden();
  const s = await page.evaluate(() => window.__garmisch.stats());
  expect(s.triangles).toBeGreaterThan(10_000);
  expect(s.gpu.length).toBeGreaterThan(0);
  expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(4);
  expect(consoleErrors(page)).toEqual([]);
});

test('view parameter selects a preset', async ({ page }) => {
  await open(page, { still: '1', view: 'farchant' });
  const cam = await page.evaluate(() => window.__garmisch.getCamera());
  const want = presetState('farchant', hf);
  for (const k of ['tx', 'tz', 'distance', 'azimuth', 'tilt'] as const) expect(Math.abs(cam[k] - want[k])).toBeLessThan(1e-6);
});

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
