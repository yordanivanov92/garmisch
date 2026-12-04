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
