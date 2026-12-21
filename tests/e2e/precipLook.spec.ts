import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { worldToCell } from '../../src/live/radar';
import { consoleErrors, open } from './helpers';

// How rain and snow read from afar (src/live/precipLayer.ts, the veil in skyGlsl.ts), on one page at low quality, still
// mode, winter noon: showers where the radar has them with dry air between them, streaks in the overview's rain, and
// light, moderate and heavy snow told apart. The veil's opacity is read as in precip.spec.ts: drawn magenta at its
// opacity, a pixel's green is (1 − opacity) times the green without it.

const NOON = '2026-12-21T11:15:00Z';
const DEG = Math.PI / 180;
type Rain = Parameters<typeof window.__garmisch.setTestRain>[0];

const shot = async (page: Page): Promise<PNG> =>
  PNG.sync.read(await page.locator('canvas').screenshot({ mask: [page.locator('.hud-corner'), page.locator('nav.presets')] }));
const rain = (page: Page, kind: Rain) => page.evaluate((k) => window.__garmisch.setTestRain(k), kind);
const debug = (page: Page, mode: 'veil' | 'particles' | null) => page.evaluate((m) => window.__garmisch.precipDebug(m), mode);

/** The mean opacity of what is drawn magenta over `dry`, over the pixels of the box given (whole picture without one)
 *  where the dry picture is bright enough to tell. */
function opacity(dry: PNG, wet: PNG, box?: { x: number; y: number; r: number }): number {
  let sum = 0, n = 0;
  for (let y = 0; y < dry.height; y++) for (let x = 0; x < dry.width; x++) {
    if (box && (Math.abs(x - box.x) > box.r || Math.abs(y - box.y) > box.r)) continue;
    const k = 4 * (y * dry.width + x), g = dry.data[k + 1];
    if (g < 40 || (dry.data[k] > 200 && g < 90 && dry.data[k + 2] > 200)) continue;
    sum += Math.min(Math.max(1 - wet.data[k + 1] / g, 0), 1);
    n++;
  }
  return n > 0 ? sum / n : NaN;
}

/** World (x, z) of a radar cell (worldToCell the other way: it is affine). */
function cellWorld(col: number, row: number): { x: number; z: number } {
  const o = worldToCell(0, 0), ex = worldToCell(1, 0), ez = worldToCell(0, 1);
  const a = ex.col - o.col, b = ez.col - o.col, c = ex.row - o.row, d = ez.row - o.row, det = a * d - b * c;
  return { x: (d * (col - o.col) - b * (row - o.row)) / det, z: (a * (row - o.row) - c * (col - o.col)) / det };
}

test('from afar: showers where the radar has them with dry air between, streaks in the rain, and light, moderate and heavy snow apart', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(600_000);
  await open(page, { still: '1', sky: '1', quality: 'low', time: NOON, view: 'overview' });
  await rain(page, 'none');
  await debug(page, 'veil');
  const over = await shot(page);
  const snow: number[] = [];
  for (const kind of ['snow-light', 'snow-all', 'snow-heavy'] as const) { await rain(page, kind); snow.push(opacity(over, await shot(page))); }
  console.log(`overview veil: snow at 0.4, 1.5 and 6 mm/h ${snow.map((v) => v.toFixed(3)).join(', ')}`);
  expect(snow[0]).toBeGreaterThan(0.03);
  expect(snow[1]).toBeGreaterThan(1.5 * snow[0]);
  expect(snow[2]).toBeGreaterThan(1.3 * snow[1]);
  expect(snow[1]).toBeLessThan(0.3);
  // the overview's rain falls: streaks, and none of the snow's flakes (specks from so far)
  await debug(page, 'particles');
  await rain(page, 'showers');
  const streaks = opacity(over, await shot(page));
  const st = await page.evaluate(() => window.__garmisch.precipStats());
  await rain(page, 'snow-all');
  const flakes = await page.evaluate(() => window.__garmisch.precipStats().particles);
  console.log(`overview: streaks cover ${(100 * streaks).toFixed(2)} % of the picture under showers (${st.particles} particles); under snow ${flakes} particles`);
  expect(st.particles).toBeGreaterThan(0);
  expect(streaks).toBeGreaterThan(0.0005);
  expect(flakes).toBe(0);
  // straight down on the showers (the test rain 'showers', src/live/precipCore.ts): the veil lies over their centres and
  // not between them
  await debug(page, 'veil');
  await rain(page, 'none');
  await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, { tx: 0, tz: 0, distance: 30_000, azimuth: 0, tilt: 88 * DEG });
  const dry = await shot(page);
  await rain(page, 'showers');
  const wet = await shot(page);
  const at = async (col: number, row: number): Promise<number> => {
    const w = cellWorld(col, row);
    const p = await page.evaluate(([x, z]) => window.__garmisch.project(x, window.__garmisch.heightAt(x, z), z), [w.x, w.z]);
    return opacity(dry, wet, { x: p.x, y: p.y, r: 8 });
  };
  const centres = [await at(14.6, 24.4), await at(15.6, 18.2)], between = [await at(18.8, 20.6), await at(12.2, 16.9)];
  console.log(`showers from above: veil ${centres.map((v) => v.toFixed(3)).join(', ')} over their centres, ${between.map((v) => v.toFixed(3)).join(', ')} between`);
  for (const v of centres) expect(v).toBeGreaterThan(0.12);
  for (const v of between) expect(v).toBeLessThan(0.04);
  expect(consoleErrors(page)).toEqual([]);
});
