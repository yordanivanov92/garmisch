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

/** The picture's rows of sky from the top in a column of the dry picture: down to the ridge, where the colour jumps (the
 *  sky's own changes by a byte or so a row; a snowy summit is as bright as it, but not of its colour). */
function skyRows(dry: PNG, x: number): number {
  const at = (y: number, c: number) => dry.data[4 * (y * dry.width + x) + c];
  for (let y = 0; y < dry.height / 2; y++) {
    if (at(y, 1) < 190) return y;
    if (y > 0) for (let c = 0; c < 3; c++) if (Math.abs(at(y, c) - at(y - 1, c)) > 4) return y;
  }
  return Math.floor(dry.height / 2);
}

/** The veil against the sky (skyRows): its most
 *  opacity and its steepest step from one row to the next, over 9 pixels side by side. */
function steepest(dry: PNG, wet: PNG): { most: number; step: number } {
  let most = 0, step = 0;
  const at = (x: number, y: number) => 4 * (y * dry.width + x) + 1;
  for (let x0 = 0; x0 + 9 <= dry.width - 70; x0 += 9) {
    let last = 0, rows = Infinity;
    for (let x = x0; x < x0 + 9; x++) rows = Math.min(rows, skyRows(dry, x));
    for (let y = 0; y < rows; y++) {
      let o = 0;
      for (let x = x0; x < x0 + 9; x++) o += (1 - wet.data[at(x, y)] / dry.data[at(x, y)]) / 9;
      if (y > 0) step = Math.max(step, Math.abs(o - last));
      most = Math.max(most, o);
      last = o;
    }
  }
  return { most, step };
}

/** The sky seen through the veil: its pixels (more than a tenth veiled, the 9 × 9 px round them all sky) and the share of
 *  them in a plate (those 81 px all of one opacity, within a byte's step or two). */
function plates(dry: PNG, wet: PNG): { wet: number; flat: number } {
  const w = dry.width, opacityAt = new Float32Array(w * dry.height).fill(NaN);
  for (let x = 0; x < w - 70; x++) {
    const rows = skyRows(dry, x);
    for (let y = 0; y < rows; y++) opacityAt[y * w + x] = 1 - wet.data[4 * (y * w + x) + 1] / dry.data[4 * (y * w + x) + 1];
  }
  let n = 0, flat = 0;
  for (let y = 4; y < dry.height / 2; y++) {
    for (let x = 4; x < w - 4; x++) {
      const o = opacityAt[y * w + x];
      if (!(o > 0.1)) continue;
      let lo = 1, hi = 0, sky = true;
      for (let j = -4; j <= 4 && sky; j++) for (let i = -4; i <= 4; i++) {
        const v = opacityAt[(y + j) * w + x + i];
        if (Number.isNaN(v)) { sky = false; break; }
        lo = Math.min(lo, v); hi = Math.max(hi, v);
      }
      if (!sky) continue;
      n++;
      if (hi - lo < 0.008) flat++;
    }
  }
  return { wet: n, flat: flat / Math.max(n, 1) };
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
  // the overview's rain falls: streaks, in steady rain and in the showers, and none of the snow's flakes (specks from so far)
  await debug(page, 'particles');
  await rain(page, 'rain-steady');
  const streaks = opacity(over, await shot(page));
  await rain(page, 'showers');
  const inShowers = opacity(over, await shot(page));
  const st = await page.evaluate(() => window.__garmisch.precipStats());
  await rain(page, 'snow-all');
  const flakes = await page.evaluate(() => window.__garmisch.precipStats().particles);
  console.log(`overview: streaks cover ${(100 * streaks).toFixed(2)} % of the picture in steady rain, ${(100 * inShowers).toFixed(2)} % under showers (${st.particles} particles); under snow ${flakes} particles`);
  expect(st.particles).toBeGreaterThan(0);
  expect(streaks).toBeGreaterThan(0.0005);
  expect(inShowers).toBeGreaterThan(0.0002);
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
  // (the first over the valley; the second over ground at 1900 m, with little rain left between it and the cloud to look
  // down through)
  const valley = await at(15.6, 18.2), mountain = await at(14.6, 24.4), between = [await at(18.8, 20.6), await at(12.2, 16.9)];
  console.log(`showers from above: veil ${valley.toFixed(3)} over the valley's, ${mountain.toFixed(3)} over the mountain's, ${between.map((v) => v.toFixed(3)).join(', ')} between`);
  expect(valley).toBeGreaterThan(0.12);
  expect(mountain).toBeGreaterThan(0.02);
  for (const v of between) expect(v).toBeLessThan(0.015);
  // low across the valley, over the far rain's top: it thins out into the sky, with no hard edge along it (steps there
  // are where the veil's far steps jump from one ray to the next)
  await rain(page, 'none');
  await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, { tx: 0, tz: -500, distance: 13_000, azimuth: 3.56, tilt: 14 * DEG });
  const lowDry = await shot(page);
  await rain(page, 'rain-steady');
  const edge = steepest(lowDry, await shot(page));
  console.log(`low view, the far rain against the sky: opacity ${edge.most.toFixed(3)} at most, ${edge.step.toFixed(3)} the steepest step between rows`);
  expect(edge.most).toBeGreaterThan(0.1);
  // (0.018; 0.071 when they jumped)
  expect(edge.step).toBeLessThan(0.04);
  // and looking across the slabs' corners (the headings between the axes), where rays gather the most of the densest
  // shafts: no plates of one grey, cut off at the veil's most
  for (const azimuth of [45, 225]) {
    await rain(page, 'none');
    await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, { tx: 0, tz: 0, distance: 13_000, azimuth: azimuth * DEG, tilt: 16 * DEG });
    const skyDry = await shot(page);
    await rain(page, 'rain-steady');
    const wetSky = await shot(page), p = plates(skyDry, wetSky), e = steepest(skyDry, wetSky);
    console.log(`looking ${azimuth}°: ${p.wet} px of the sky behind rain, ${(100 * p.flat).toFixed(1)} % of them in one-colour plates; ${e.step.toFixed(3)} the steepest step between rows`);
    expect(p.wet).toBeGreaterThan(2000);
    // (0.008 and 0.001; 0.127 at 45° when they were)
    expect(p.flat).toBeLessThan(0.02);
    expect(e.step).toBeLessThan(0.04);
  }
  expect(consoleErrors(page)).toEqual([]);
});
