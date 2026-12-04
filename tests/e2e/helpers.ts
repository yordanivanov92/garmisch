import { expect, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type {} from '../../src/testApi';
import { serveFixture } from '../fixtures/serve';

const errorsByPage = new WeakMap<Page, string[]>();

/** Console errors and uncaught exceptions the page has reported since open(). */
export function consoleErrors(page: Page): string[] {
  return errorsByPage.get(page) ?? [];
}

/**
 * Opens the app with these URL parameters, waits until it is ready and fails on console errors.
 * With fixture: true the app's data requests are answered from the fixture map (tests/fixtures/makeFixtures.ts).
 */
export async function open(page: Page, params: Record<string, string> = {}, opts: { fixture?: boolean } = {}): Promise<void> {
  const errors: string[] = [];
  errorsByPage.set(page, errors);
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  if (opts.fixture) await serveFixture(page);
  const query = new URLSearchParams(params).toString();
  await page.goto(query ? `/?${query}` : '/');
  await page.waitForFunction(() => window.__garmisch !== undefined);
  await page.evaluate(() => window.__garmisch.ready);
  expect(errors).toEqual([]);
}

/** Number of distinct colours among a 5 x 5 grid of pixels sampled from a screenshot of the map canvas. */
export async function distinctCanvasColours(page: Page): Promise<number> {
  const png = PNG.sync.read(await page.locator('canvas').screenshot());
  const colours = new Set<number>();
  for (let gy = 0; gy < 5; gy++) {
    for (let gx = 0; gx < 5; gx++) {
      const x = Math.floor(((gx + 0.5) / 5) * png.width);
      const y = Math.floor(((gy + 0.5) / 5) * png.height);
      const o = (y * png.width + x) * 4;
      colours.add((png.data[o] << 16) | (png.data[o + 1] << 8) | png.data[o + 2]);
    }
  }
  return colours.size;
}
