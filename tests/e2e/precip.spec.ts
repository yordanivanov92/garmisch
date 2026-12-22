import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { worldToCell } from '../../src/live/radar';
import { cheapRaster, consoleErrors, FULL, open } from './helpers';

// Every test here has a page of its own: they run in parallel across the workers (playwright.config.ts). Not the shared
// map page: each sets a test rain and a test mode (setTestRain, precipDebug), which the shared page's reset does not
// undo. All but "no radar for the shown time" read pixels: only that one draws with cheap raster.
test.describe.configure({ mode: 'parallel' });

// Rain and snow drawn from the radar (src/live/precipLayer.ts, the veil in skyGlsl.ts), still mode, winter noon, with the
// layer's test rains (src/live/precipCore.ts testRain): rain-east (3 mm/h in every radar cell east of a front near x = 0,
// a staircase of whole cells), snow-all and mixed-by-height. The veil's opacity is read in the test mode 'veil' at low
// quality (no post-processing): the veil is drawn magenta at its opacity and the particles not at all, so a pixel's
// green is (1 − opacity) times the green without rain. The particles are measured in the test mode 'particles' (drawn
// magenta at their own opacity, no veil) by their coverage: the sum over the picture of their opacity, in pixels.
// The pages open with sky=1 (or live data on): the materials carry the live sky's include from the start, so the test
// rain does not compile them again (src/live/skySwitch.ts).

const NOON = '2026-12-21T11:15:00Z';
const DEG = Math.PI / 180;

type Cam = { tx: number; tz: number; distance: number; azimuth: number; tilt: number };

async function look(page: Page, cam: Cam): Promise<void> {
  await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, cam);
}

async function rain(page: Page, kind: 'none' | 'rain-east' | 'snow-all' | 'mixed-by-height' | null): Promise<void> {
  await page.evaluate((k) => window.__garmisch.setTestRain(k), kind);
}

/** The canvas, with the controls over it masked (magenta) and the chips hidden. */
async function shot(page: Page): Promise<PNG> {
  return PNG.sync.read(await page.locator('canvas').screenshot({
    style: '#hud-chips { visibility: hidden; }', mask: [page.locator('.hud-corner'), page.locator('nav.presets')],
  }));
}

/** The particles' coverage in `wet` (test mode 'particles') over the same view without them (`dry`): the sum of their
 *  opacity over the pixels, in pixels (where the dry picture is bright enough to tell). */
function coverage(dry: PNG, wet: PNG): number {
  let sum = 0;
  const op = opacity(dry, wet);
  for (const v of op) if (Number.isFinite(v)) sum += v;
  return sum;
}

const isMagenta = (png: PNG, k: number): boolean => png.data[k * 4] > 200 && png.data[k * 4 + 1] < 90 && png.data[k * 4 + 2] > 200;

/** Per pixel, the veil's opacity drawn magenta over `dry` (NaN where the dry picture is too dark to tell, or masked):
 *  green under `minGreen` reads too coarsely (one step of 8 bits is 1 / green of opacity). */
function opacity(dry: PNG, wet: PNG, minGreen = 48): Float64Array {
  const out = new Float64Array(dry.width * dry.height);
  for (let k = 0; k < out.length; k++) {
    const g0 = dry.data[k * 4 + 1];
    out[k] = g0 < minGreen || isMagenta(dry, k) ? NaN : Math.min(Math.max(1 - wet.data[k * 4 + 1] / g0, 0), 1);
  }
  return out;
}

/** Where world (x, z) on the terrain appears on screen (CSS px = picture px at scale 1). */
async function screenAt(page: Page, x: number, z: number): Promise<{ x: number; y: number; visible: boolean }> {
  return page.evaluate(([px, pz]) => {
    const g = window.__garmisch;
    return g.project(px, g.heightAt(px, pz), pz);
  }, [x, z]);
}

/** The longest straight step in `a` (w × h) along the picture's columns (vertical) and rows (horizontal): the most
 *  neighbouring pixels in a line across all of which the value jumps by more than `jump` within 2 px. */
function straightSteps(a: Float64Array, w: number, h: number, jump: number): { vertical: number; horizontal: number } {
  const step = (k0: number, k1: number): boolean => Number.isFinite(a[k0]) && Number.isFinite(a[k1]) && Math.abs(a[k1] - a[k0]) > jump;
  let vertical = 0, horizontal = 0;
  for (let x = 1; x < w - 1; x++) {
    let run = 0;
    for (let y = 0; y < h; y++) {
      run = step(y * w + x - 1, y * w + x + 1) ? run + 1 : 0;
      vertical = Math.max(vertical, run);
    }
  }
  for (let y = 1; y < h - 1; y++) {
    let run = 0;
    for (let x = 0; x < w; x++) {
      run = step((y - 1) * w + x, (y + 1) * w + x) ? run + 1 : 0;
      horizontal = Math.max(horizontal, run);
    }
  }
  return { vertical, horizontal };
}

/** The azimuth that puts the radar's columns upright on screen (north up). */
function gridAzimuth(): number {
  const o = worldToCell(0, 0), ex = worldToCell(1, 0), ez = worldToCell(0, 1);
  // along a column (col fixed) towards the north (row falling): v ⟂ grad(col), with dRow < 0
  let vx = -(ez.col - o.col), vz = ex.col - o.col;
  if (vx * (ex.row - o.row) + vz * (ez.row - o.row) > 0) { vx = -vx; vz = -vz; }
  // the camera looks along (sin a, −cos a): up on screen
  return Math.atan2(vx, -vz);
}

// A wide view across the front: the landscape project's viewport, set here so that the test runs in the portrait
// project (in the gate as well, which runs portrait only) and once in the full run; the same page as the landscape
// project's (915 × 412, scale 1).
test('rain in the east: veil and particles only there, smooth edge, no cell squares', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'run once, at the landscape viewport set below');
  test.setTimeout(900_000);
  await page.setViewportSize({ width: 915, height: 412 });
  await open(page, { still: '1', sky: '1', quality: 'low', time: NOON, view: 'overview' });
  // straight down on the front, the radar's cells upright on screen: 10 km across, 1 km about 90 px
  const az = gridAzimuth();
  await look(page, { tx: 0, tz: -1000, distance: 8000, azimuth: az, tilt: 88 * DEG });
  await rain(page, 'none');
  await page.evaluate(() => window.__garmisch.precipDebug('veil'));
  const dry = await shot(page);
  await rain(page, 'rain-east');
  const wet = await shot(page);
  const op = opacity(dry, wet);
  const w = dry.width, h = dry.height;
  // one km on screen, from the projection
  const a = await screenAt(page, -500, -1000), b = await screenAt(page, 500, -1000);
  const km = Math.hypot(b.x - a.x, b.y - a.y);
  // west of the front (2.5 km and more) no veil; east of it a veil
  const west = await screenAt(page, -2500, -1000), east = await screenAt(page, 2500, -1000);
  let wSum = 0, wN = 0, eSum = 0, eN = 0, most = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = op[y * w + x];
    if (!Number.isFinite(v)) continue;
    if (x < west.x) { wSum += v; wN++; most = Math.max(most, v); }
    if (x > east.x) { eSum += v; eN++; }
  }
  // the edge is smooth: no jump between neighbouring pixels anywhere
  let jump = 0;
  for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
    const k = y * w + x;
    for (const n of [k + 1, k + w]) if (Number.isFinite(op[k]) && Number.isFinite(op[n])) jump = Math.max(jump, Math.abs(op[n] - op[k]));
  }
  const steps = straightSteps(op, w, h, 0.05);
  console.log(`rain-east veil (${w}x${h}, 1 km = ${km.toFixed(0)} px): west mean ${(wSum / wN).toFixed(4)} most ${most.toFixed(3)}, `
    + `east mean ${(eSum / eN).toFixed(3)}; largest neighbour jump ${jump.toFixed(4)}; straight steps vertical ${steps.vertical} px, `
    + `horizontal ${steps.horizontal} px`);
  expect(wN).toBeGreaterThan(5000);
  expect(eN).toBeGreaterThan(5000);
  expect(wSum / wN).toBeLessThan(0.01);
  expect(eSum / eN).toBeGreaterThan(0.1);
  expect(jump).toBeLessThan(0.05);
  expect(steps.vertical).toBeLessThan(km);
  expect(steps.horizontal).toBeLessThan(km);

  // particles: in a view of the rain east of the front, none west of it
  await page.evaluate(() => window.__garmisch.precipDebug('particles'));
  const cover = async (tx: number): Promise<{ px: number; stats: ReturnType<typeof window.__garmisch.precipStats> }> => {
    await rain(page, 'none');
    await look(page, { tx, tz: -1000, distance: 2000, azimuth: 0, tilt: 40 * DEG });
    const before = await shot(page);
    await rain(page, 'rain-east');
    return { px: coverage(before, await shot(page)), stats: await page.evaluate(() => window.__garmisch.precipStats()) };
  };
  const inRain = await cover(4000), dryWest = await cover(-4000);
  console.log(`particles: east ${inRain.px.toFixed(0)} px covered (${JSON.stringify(inRain.stats)}), west ${dryWest.px.toFixed(1)} px `
    + `(${JSON.stringify(dryWest.stats)})`);
  expect(inRain.stats.particles).toBeGreaterThan(0);
  expect(inRain.px).toBeGreaterThan(300);
  expect(dryWest.stats.particles).toBe(0);
  expect(dryWest.px).toBeLessThan(1);
  expect(consoleErrors(page)).toEqual([]);
});

test('snow everywhere: flakes, white veil, budget holds', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(600_000);
  await open(page, { still: '1', sky: '1', quality: 'medium', time: NOON }, { fixture: true });
  await look(page, { tx: 300, tz: -200, distance: 2500, azimuth: 200 * DEG, tilt: 30 * DEG });
  await rain(page, 'none');
  const dry = await shot(page);
  const s0 = await page.evaluate(() => window.__garmisch.stats());
  await rain(page, 'snow-all');
  const snowy = await shot(page);
  const s1 = await page.evaluate(() => window.__garmisch.stats());
  const st = await page.evaluate(() => window.__garmisch.precipStats());
  // flakes: snow at every height, particles drawn
  expect(st.on).toBe(true);
  expect(st.snowAtTarget).toBeGreaterThan(0.99);
  expect(st.particles).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__garmisch.precipAt(300, -200).kind)).toBe('snow');
  // a white veil: the ground lighter and greyer (less coloured) under the snow
  let lum0 = 0, lum1 = 0, sat0 = 0, sat1 = 0, n = 0;
  for (let k = 0; k < dry.width * dry.height; k++) {
    if (isMagenta(dry, k)) continue;
    const c0 = [dry.data[4 * k], dry.data[4 * k + 1], dry.data[4 * k + 2]], c1 = [snowy.data[4 * k], snowy.data[4 * k + 1], snowy.data[4 * k + 2]];
    lum0 += c0[0] + c0[1] + c0[2]; lum1 += c1[0] + c1[1] + c1[2];
    sat0 += Math.max(...c0) - Math.min(...c0); sat1 += Math.max(...c1) - Math.min(...c1);
    n++;
  }
  console.log(`snow-all: mean brightness ${(lum0 / n / 3).toFixed(1)} -> ${(lum1 / n / 3).toFixed(1)}, colour ${(sat0 / n).toFixed(1)} -> ${(sat1 / n).toFixed(1)}; `
    + `calls ${s0.calls} -> ${s1.calls}, triangles ${s0.triangles} -> ${s1.triangles}; ${JSON.stringify(st)}`);
  expect(lum1).toBeGreaterThan(lum0);
  // (a little: moderate snow keeps the map's colours readable, and leaves room for heavy snow)
  expect(sat1).toBeLessThan(0.92 * sat0);
  expect(sat1).toBeGreaterThan(0.6 * sat0);
  // at most 2 draw calls more, and the medium budget holds
  expect(s1.calls - s0.calls).toBeGreaterThan(0);
  expect(s1.calls - s0.calls).toBeLessThanOrEqual(2);
  expect(s1.triangles).toBeLessThanOrEqual(1_050_000);
  expect(s1.calls).toBeLessThanOrEqual(105);
  expect(consoleErrors(page)).toEqual([]);
});

test('particles wrap without popping', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(600_000);
  // high quality (the most particles: a count of a few hundred alone would vary by several per cent as they drift
  // behind the hill and through the box's soft sides) and a steep view (less of them hidden by the hill)
  await open(page, { still: '1', sky: '1', quality: 'high', time: NOON }, { fixture: true });
  await look(page, { tx: 300, tz: -200, distance: 2500, azimuth: 200 * DEG, tilt: 55 * DEG });
  // (the lifts' carriers would move between the frames too)
  await page.evaluate(() => window.__garmisch.showLifts(false));
  await rain(page, 'none');
  const dry = await shot(page);
  await rain(page, 'mixed-by-height');
  await page.evaluate(() => window.__garmisch.precipDebug('particles'));
  // frames 0.5 s apart: as much of the picture covered each time (none pops in or out at the box's sides, top or bottom)
  const counts: number[] = [];
  const t0 = Date.parse(NOON);
  for (let k = 0; k <= 4; k++) {
    await page.evaluate((t) => { window.__garmisch.setTime(new Date(t).toISOString()); return window.__garmisch.frame(); }, t0 + 500 * k);
    counts.push(coverage(dry, await shot(page)));
  }
  const diffs = counts.slice(1).map((c, k) => Math.abs(c - counts[k]) / Math.max(counts[k], 1));
  console.log(`particle coverage every 0.5 s: ${counts.map((c) => c.toFixed(0)).join(', ')} px; changes ${diffs.map((d) => (100 * d).toFixed(1)).join(', ')} %`);
  expect(Math.min(...counts)).toBeGreaterThan(300);
  for (const d of diffs) expect(d).toBeLessThan(0.1);
  expect(consoleErrors(page)).toEqual([]);
});

test('no radar for the shown time: nothing drawn, and the time chip says so', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(600_000);
  // live=fixture: the recorded radar is hours old at the fixture's clock, gone; the clouds still follow the forecast.
  // The layer's state and the time chip only: no pixel is read.
  await cheapRaster(page);
  await open(page, { still: '1', quality: 'low', live: 'fixture', time: '2026-12-05T10:00:00Z' }, { fixture: true });
  await page.waitForFunction(() => window.__garmisch.live().snapshot() !== null);
  await page.evaluate(() => window.__garmisch.frame());
  // (the layer's part of the live core loads with the first snapshot)
  await page.waitForFunction(() => window.__garmisch.precipNote() !== '', undefined, { timeout: 60_000 });
  expect(await page.evaluate(() => window.__garmisch.precipNote())).toBe('no radar for this time');
  expect(await page.evaluate(() => window.__garmisch.precipStats().on)).toBe(false);
  expect(await page.evaluate(() => window.__garmisch.precipAt(0, 0).available)).toBe(false);
  // five hours ahead: still nothing, still said
  await page.evaluate(() => { window.__garmisch.setTime('2026-12-05T15:00:00Z'); return window.__garmisch.frame(); });
  expect(await page.evaluate(() => window.__garmisch.precipStats().on)).toBe(false);
  await page.locator('#time-chip').click();
  await expect(page.locator('#time-note')).toHaveText('no radar for this time');
  await expect(page.locator('#time-note')).toBeVisible();
  expect(consoleErrors(page)).toEqual([]);
});

test('mixed by height keeps its particles: rain below and snow above, as many as in pure rain or snow', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(900_000);
  await open(page, { still: '1', sky: '1', quality: 'medium', time: NOON, view: 'overview' });
  // east of the front, where every test rain is wet; the box (670 m to 1.9 km) spans the melting heights of
  // mixed-by-height (rain below about 1100 m, snow above about 1700 m)
  await look(page, { tx: 4000, tz: -1000, distance: 2000, azimuth: 0, tilt: 40 * DEG });
  await page.evaluate(() => window.__garmisch.showLifts(false));
  await page.evaluate(() => window.__garmisch.precipDebug('particles'));
  await rain(page, 'none');
  const dry = await shot(page);
  const cover: Record<string, number> = {};
  for (const kind of ['rain-east', 'snow-all', 'mixed-by-height'] as const) {
    await rain(page, kind);
    cover[kind] = coverage(dry, await shot(page));
  }
  const pure = (cover['rain-east'] + cover['snow-all']) / 2;
  console.log(`particle coverage: rain ${cover['rain-east'].toFixed(0)}, snow ${cover['snow-all'].toFixed(0)}, `
    + `mixed ${cover['mixed-by-height'].toFixed(0)} px (${(100 * cover['mixed-by-height'] / pure).toFixed(0)} % of the pure kinds' mean)`);
  expect(cover['mixed-by-height']).toBeGreaterThan(0.65 * pure);
  expect(consoleErrors(page)).toEqual([]);
});

/** At dusk, flakes against the sky are never darker than the sky behind them (at the classic view). */
async function duskSky(page: Page): Promise<void> {
  // the flakes' pixels: where the test mode draws them (magenta at their opacity) over the picture without them
  await rain(page, 'none');
  const dry = await shot(page);
  await rain(page, 'snow-all');
  await page.evaluate(() => window.__garmisch.precipDebug('particles'));
  const mask = opacity(dry, await shot(page), 24);
  await page.evaluate(() => window.__garmisch.precipDebug(null));
  const snowy = await shot(page);
  // in the sky above the ridges (the top rows of the classic view): flakes against the sky around them, as drawn
  const w = snowy.width;
  const lum = (k: number) => 0.2126 * snowy.data[4 * k] + 0.7152 * snowy.data[4 * k + 1] + 0.0722 * snowy.data[4 * k + 2];
  let flake = 0, nf = 0, sky = 0, ns = 0;
  for (let y = 0; y < 90; y++) for (let x = 0; x < w; x++) {
    const k = y * w + x;
    if (!Number.isFinite(mask[k])) continue;
    if (mask[k] > 0.5) { flake += lum(k); nf++; } else if (mask[k] < 0.01) { sky += lum(k); ns++; }
  }
  console.log(`dusk sky: ${nf} flake pixels, mean luminance ${(flake / nf).toFixed(1)}; sky round them ${(sky / ns).toFixed(1)} (${ns} px)`);
  expect(nf).toBeGreaterThan(20);
  expect(flake / nf).toBeGreaterThanOrEqual(sky / ns);
  expect(consoleErrors(page)).toEqual([]);
}

/** Rows at and below where world (x, y, z) appears: a band of the picture under that height near the target. */
async function rowOf(page: Page, x: number, y: number, z: number): Promise<number> {
  return page.evaluate(([px, py, pz]) => window.__garmisch.project(px, py, pz).y, [x, y, z]);
}

/** Coverage of `op` in rows from `y0` down (finite pixels only). */
function coverBelow(op: Float64Array, w: number, y0: number): number {
  let sum = 0;
  for (let k = Math.max(0, Math.ceil(y0)) * w; k < op.length; k++) if (Number.isFinite(op[k])) sum += op[k];
  return sum;
}

// In the gate: the only guard of the mixed-weather fix (the valley's rain under a mixed sky). A sweep of 24 frames at high
// quality.
test('mixed weather: the valley rain\'s streaks under it are as strong as rain alone', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(1_200_000);
  // the Farchant preset: its box reaches from the valley floor (about 650 m) to about 2.15 km, so mixed-by-height
  // snows above and rains below; the rows under 950 m at the target hold the valley's rain. Summed over 12 frames
  // 1.1 s apart (13 s): what one frame shows can hold a moment's luck, and whatever cycles in the motion, the sum spans it
  await open(page, { still: '1', sky: '1', quality: 'high', time: NOON, view: 'farchant' });
  const cam = await page.evaluate(() => window.__garmisch.getCamera());
  await page.evaluate(() => window.__garmisch.showLifts(false));
  // the streaks alone (flakes nearer the camera fall in these rows too, and would stand in for missing rain)
  await page.evaluate(() => window.__garmisch.precipDebug('streaks'));
  const y0 = await rowOf(page, cam.tx, 950, cam.tz);
  await rain(page, 'none');
  const dry = await shot(page);
  const below: Record<string, number> = {}, at: Record<string, unknown> = {};
  for (const kind of ['rain-east', 'mixed-by-height'] as const) {
    await rain(page, kind);
    at[kind] = await page.evaluate((c) => window.__garmisch.precipAt(c.tx, c.tz), cam);
    below[kind] = 0;
    for (let k = 0; k < 12; k++) {
      await page.evaluate((t) => { window.__garmisch.setTime(new Date(t).toISOString()); return window.__garmisch.frame(); }, Date.parse(NOON) + 1100 * k);
      below[kind] += coverBelow(opacity(dry, await shot(page)), dry.width, y0);
    }
  }
  const ratio = below['mixed-by-height'] / below['rain-east'];
  console.log(`Farchant valley rows from ${y0.toFixed(0)}, streaks: rain alone ${below['rain-east'].toFixed(0)} px covered, under mixed `
    + `${below['mixed-by-height'].toFixed(0)} px (${(100 * ratio).toFixed(0)} %; the rates' own densities give about 90 %); at the target ${JSON.stringify(at)}`);
  expect(below['rain-east']).toBeGreaterThan(1000);
  expect(ratio).toBeGreaterThan(0.7);
  expect(consoleErrors(page)).toEqual([]);
});

// Release only (FULL): a sign-off sweep of 120 frames. The gate keeps the particles' frame-to-frame check ("particles
// wrap without popping") and mixed-by-height's particles.
test('mixed weather at Farchant, frame by frame: the valley rain never pulses and no particle vanishes in a frame', { tag: FULL }, async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(1_500_000);
  await open(page, { still: '1', sky: '1', quality: 'medium', time: NOON, view: 'farchant' });
  const cam = await page.evaluate(() => window.__garmisch.getCamera());
  await page.evaluate(() => window.__garmisch.showLifts(false));
  // the valley's streaks (the rain), with nothing hiding them: a streak passing behind a ridge or a tree is not one gone
  await page.evaluate(() => window.__garmisch.precipDebug('streaks-unoccluded'));
  const y0 = await rowOf(page, cam.tx, 950, cam.tz);
  await rain(page, 'none');
  const dry = await shot(page);
  await rain(page, 'mixed-by-height');
  const w = dry.width, h = dry.height;
  // 4 s at 30 frames a second
  const t0 = Date.parse(NOON), frames = 120, R = 10, EDGE = 24;
  const series: number[] = [];
  let prev: Float64Array | null = null, orphans = 0, tracked = 0;
  for (let k = 0; k < frames; k++) {
    await page.evaluate((t) => { window.__garmisch.setTime(new Date(t).toISOString()); return window.__garmisch.frame(); }, t0 + Math.round((1000 * k) / 30));
    const op = opacity(dry, await shot(page));
    series.push(coverBelow(op, w, y0));
    if (prev) {
      // every clearly drawn particle of the last frame (a blob of at least 4 px over 0.5) must still be drawn clearly
      // near where it was (the fastest move a frame is under R px); blobs at the picture's edges may leave it
      const seen = new Uint8Array(w * h);
      for (let s = 0; s < w * h; s++) {
        if (seen[s] || !(prev[s] > 0.5)) continue;
        const stack = [s]; seen[s] = 1;
        let sx = 0, sy = 0, n = 0;
        while (stack.length) {
          const q = stack.pop() as number, qx = q % w, qy = (q - qx) / w;
          sx += qx; sy += qy; n++;
          for (const nb of [q - 1, q + 1, q - w, q + w]) {
            if (nb < 0 || nb >= w * h || seen[nb] || !(prev[nb] > 0.3) || Math.abs((nb % w) - qx) > 1) continue;
            seen[nb] = 1; stack.push(nb);
          }
        }
        const cx = Math.round(sx / n), cy = Math.round(sy / n);
        if (n < 4) continue;
        if (cx < EDGE || cy < EDGE || cx >= w - EDGE || cy >= h - EDGE) continue;
        tracked++;
        let found = false;
        for (let dy = -R; dy <= R && !found; dy++) for (let dx = -R; dx <= R; dx++) if (op[(cy + dy) * w + cx + dx] > 0.3) { found = true; break; }
        if (!found) orphans++;
      }
    }
    prev = op;
  }
  const lo = Math.min(...series), hi = Math.max(...series);
  console.log(`Farchant mixed, 4 s at 30 fps: valley streaks' coverage from row ${y0.toFixed(0)} between ${lo.toFixed(0)} and ${hi.toFixed(0)} px `
    + `(${(100 * lo / hi).toFixed(0)} %); ${orphans} of ${tracked} drawn streaks gone a frame later (${(orphans / 4).toFixed(1)} a second)`);
  console.log(`series: ${series.map((v) => v.toFixed(0)).join(' ')}`);
  expect(hi).toBeGreaterThan(200);
  // a few hundred particles in the band come and go by a quarter or so over seconds; a pulse empties it
  expect(lo / hi).toBeGreaterThan(0.4);
  expect(orphans / 4).toBeLessThan(2);
  expect(consoleErrors(page)).toEqual([]);
});

/** At dusk, flakes over the terrain are snow: near the snowfields' colour and brightness, never embers (at Farchant). */
async function duskTerrain(page: Page): Promise<void> {
  await page.evaluate(() => window.__garmisch.showLifts(false));
  await rain(page, 'none');
  const dry = await shot(page);
  await rain(page, 'snow-all');
  await page.evaluate(() => window.__garmisch.precipDebug('particles'));
  const mask = opacity(dry, await shot(page), 16);
  await page.evaluate(() => window.__garmisch.precipDebug(null));
  const snowy = await shot(page);
  const w = snowy.width, h = snowy.height;
  // the terrain: rows from 40 % of the picture down (the Farchant view's sky and far summits lie above)
  const lum = (k: number) => 0.2126 * snowy.data[4 * k] + 0.7152 * snowy.data[4 * k + 1] + 0.0722 * snowy.data[4 * k + 2];
  const flake = [0, 0, 0];
  let nf = 0;
  const ground: number[] = [];
  for (let y = Math.round(0.4 * h); y < h; y++) for (let x = 0; x < w; x++) {
    const k = y * w + x;
    if (!Number.isFinite(mask[k])) continue;
    if (mask[k] > 0.6) { for (let c = 0; c < 3; c++) flake[c] += snowy.data[4 * k + c]; nf++; } else if (mask[k] < 0.01) ground.push(lum(k));
  }
  for (let c = 0; c < 3; c++) flake[c] /= nf;
  ground.sort((p, q) => p - q);
  // the snowfields: the brightest of the ground (most of the Farchant view is forest and shaded slope)
  const snowfield = ground[Math.floor(0.98 * ground.length)];
  const flakeLum = 0.2126 * flake[0] + 0.7152 * flake[1] + 0.0722 * flake[2];
  console.log(`Farchant dusk: ${nf} flake pixels over the terrain, mean (${flake.map((v) => v.toFixed(0)).join(', ')}), luminance ${flakeLum.toFixed(1)}; `
    + `the snowfields (the ground's 98th percentile) ${snowfield.toFixed(1)}`);
  expect(nf).toBeGreaterThan(50);
  // not warm (the dusk light on snow is cool; a coral dot reads as an ember), and not much brighter than the snowfields
  expect(flake[0] - flake[2]).toBeLessThan(8);
  expect(flakeLum).toBeLessThan(1.35 * snowfield);
  expect(consoleErrors(page)).toEqual([]);
}

// The two dusk tests open the same page but for the view: one page, the classic view first, then Farchant (a jump, as the
// shared map page's reset makes it; the particles sit on a world-anchored lattice, so where they are does not depend on
// the page's history), the precipitation and its test mode off in between, as the page opened.
test('at dusk, flakes against the sky are never darker than the sky behind them; flakes over the terrain are snow: near the snowfields\' colour and brightness, never embers', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(900_000);
  await open(page, { still: '1', sky: '1', quality: 'medium', time: '2026-12-21T15:30:00Z', view: 'classic' });
  await test.step('at dusk, flakes against the sky are never darker than the sky behind them', () => duskSky(page));
  await rain(page, null);
  await page.evaluate(() => window.__garmisch.precipDebug(null));
  await page.evaluate(() => window.__garmisch.flyTo('farchant', false));
  await page.evaluate(() => window.__garmisch.settle());
  await test.step('at dusk, flakes over the terrain are snow: near the snowfields\' colour and brightness, never embers', () => duskTerrain(page));
});
