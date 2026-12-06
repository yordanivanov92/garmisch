import { readFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { FIXTURE_VIEWS } from '../fixtures/makeFixtures';
import { FIXTURE_BASE, serveFixture } from '../fixtures/serve';
import { open } from './helpers';

// Ground paint on the fixture map (tests/fixtures/makeFixtures.ts), still mode, medium quality, winter noon at Garmisch.

const NOON = '2026-12-21T11:15:00Z';
const DEG = Math.PI / 180;
type Rgb = [number, number, number];
const luma = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

async function shot(page: Page): Promise<PNG> {
  return PNG.sync.read(await page.locator('canvas').screenshot());
}

/** Where world (x, z), on the terrain as drawn, appears on screen (CSS pixels = canvas pixels at device scale 1). */
async function screenAt(page: Page, x: number, z: number): Promise<{ x: number; y: number; visible: boolean }> {
  return page.evaluate(([px, pz]) => {
    const g = window.__garmisch;
    return g.project(px, g.heightAt(px, pz), pz);
  }, [x, z]);
}

/** Mean colour of the (2r + 1)² pixels around (x, y); with darkest, the colour of the darkest of them. */
function colourAt(png: PNG, x: number, y: number, r = 0, darkest = false): Rgb {
  const out: Rgb = [0, 0, 0];
  let n = 0;
  let min: Rgb = [255, 255, 255];
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const o = ((Math.round(y) + dy) * png.width + Math.round(x) + dx) * 4;
      const c: Rgb = [png.data[o], png.data[o + 1], png.data[o + 2]];
      for (let k = 0; k < 3; k++) out[k] += c[k];
      if (luma(c) < luma(min)) min = c;
      n++;
    }
  }
  return darkest ? min : (out.map((v) => v / n) as Rgb);
}

async function look(page: Page, s: { tx: number; tz: number; distance: number; azimuth: number; tilt: number }): Promise<void> {
  await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
}

/** Colours at world points; every point must be on screen. */
async function coloursAt(page: Page, points: [number, number][], r = 0, darkest = false): Promise<Rgb[]> {
  const png = await shot(page);
  const out: Rgb[] = [];
  for (const [x, z] of points) {
    const p = await screenAt(page, x, z);
    expect(p.visible, `(${x}, ${z}) on screen`).toBe(true);
    out.push(colourAt(png, p.x, p.y, r, darkest));
  }
  return out;
}

test('pistes are painted', async ({ page }) => {
  await open(page, { still: '1', quality: 'medium', time: NOON }, { fixture: true });
  // The Kandahar's first segment, (700, −450) to (300, 200), 25 m wide, from 250 m, the camera's closest.
  // The edge band, 1.6 m wide as drawn, starts at the drawn edge, 0.5 m outside the true one: its middle is 0.3 m inside.
  const a = [700, -450];
  const b = [300, 200];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const along = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
  const across = [-along[1], along[0]];
  const at = (t: number) => [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  await look(page, { tx: at(0.25)[0], tz: at(0.25)[1], distance: 250, azimuth: 180 * DEG, tilt: 70 * DEG });
  const centre: [number, number][] = [];
  const edge: [number, number][] = [];
  for (const t of [0.24, 0.25, 0.26]) {
    const c = at(t);
    centre.push([c[0], c[1]]);
    for (const side of [-1, 1]) edge.push([c[0] + side * (12.5 - 0.3) * across[0], c[1] + side * (12.5 - 0.3) * across[1]]);
  }
  for (const c of await coloursAt(page, centre, 1)) expect(luma(c)).toBeGreaterThan(215);
  // The band as drawn here: 1.6 m across is about 10 pixels upright (915 px tall) and 4.5 on its side (412 px). From 6
  // pixels the band turns soft (at most 0.8 of the black: about 95 to 110 measured), under it hard (about 20 to 50).
  const [b0, b1] = [await screenAt(page, edge[0][0], edge[0][1]),
    await screenAt(page, edge[0][0] - 1.6 * across[0], edge[0][1] - 1.6 * across[1])];
  const bandPx = Math.hypot(b1.x - b0.x, b1.y - b0.y);
  const soft = bandPx >= 6;
  for (const c of await coloursAt(page, edge, 1)) expect(luma(c)).toBeLessThan(soft ? 130 : 70);

  // The Red Area, seen from the north: its north edge (z = 125), 0.3 m inside, clear of the Fixture Blue.
  await look(page, { tx: 1250, tz: 180, distance: 450, azimuth: 180 * DEG, tilt: 40 * DEG });
  for (const [r, g] of await coloursAt(page, [[1230, 125.3], [1250, 125.3], [1270, 125.3]], 1, true)) expect(r - g).toBeGreaterThan(60);
});

test('ice, road and railway', async ({ page }) => {
  await open(page, { still: '1', quality: 'medium', time: NOON }, { fixture: true });
  const at = (tx: number, tz: number, distance: number) => look(page, { tx, tz, distance, azimuth: 200 * DEG, tilt: 45 * DEG });

  await at(-1500, 1500, 600);
  const [lake] = await coloursAt(page, [[-1500, 1500]], 2);
  expect(lake[2]).toBeGreaterThan(lake[0] + 8);

  await at(-2300, 0, 300);
  const [road] = await coloursAt(page, [[-2300, 0]], 1);
  expect(luma(road)).toBeGreaterThan(110);
  expect(luma(road)).toBeLessThan(180);
  expect(Math.abs(road[0] - road[2])).toBeLessThan(25);

  await at(2300, 0, 300);
  // The railway's 4 m ribbon across: the darkest pixel along a line across it is darker than the road.
  const rail = await coloursAt(page, [-1.5, -1, -0.5, 0, 0.5, 1, 1.5].map((dx) => [2300 + dx, 0] as [number, number]));
  expect(Math.min(...rail.map(luma))).toBeLessThan(luma(road));

  // The river leaving the lake: a dark ribbon.
  await at(-1500, 2100, 400);
  const [river] = await coloursAt(page, [[-1500, 2100]], 1);
  expect(luma(river)).toBeLessThan(luma(road) - 30);
});

test('snow lies over infrastructure: the piste hides the road it crosses', async ({ page }) => {
  await open(page, { still: '1', quality: 'medium', time: NOON }, { fixture: true });
  // The minor road (z = 1150) crosses the Kandahar's last segment, (0, 800) to (−250, 1300), at x = −175.
  await look(page, { tx: -150, tz: 1150, distance: 350, azimuth: 180 * DEG, tilt: 45 * DEG });
  // The fixture gondola's bottom station stands at (−200, 1200), its shadow by the crossing: the lifts hidden.
  await page.evaluate(() => window.__garmisch.showLifts(false));
  // The crossing is as bright as the piste 20 m up it; the road beside the piste is darker.
  const [crossing, piste, road] = await coloursAt(page, [[-175, 1150], [-165, 1130], [-110, 1150]], 1);
  expect(Math.abs(luma(crossing) - luma(piste))).toBeLessThan(8);
  expect(luma(road)).toBeLessThan(luma(piste) - 30);
});

test('no shimmer far away', async ({ page }) => {
  await open(page, { still: '1', quality: 'medium', time: NOON }, { fixture: true });
  // The Red Area (x 1050..1350, z 125..275) from 900 m: a pixel covers 0.5 to 1.3 m, more than the corduroy's period.
  // The fixture's stand-in forest stands trees on the area: the patch, 32 pixels square around (1250, 150), is where
  // they are fewest, and their pixels and shadows (far darker than any shimmer of the snow) are left out.
  await look(page, { tx: 1290, tz: 200, distance: 900, azimuth: 180 * DEG, tilt: 60 * DEG });
  const p = await screenAt(page, 1250, 150);
  const png = await shot(page);
  const all: number[] = [];
  for (let y = Math.round(p.y) - 16; y < Math.round(p.y) + 16; y++) {
    for (let x = Math.round(p.x) - 16; x < Math.round(p.x) + 16; x++) all.push(luma(colourAt(png, x, y)));
  }
  const median = [...all].sort((u, v) => u - v)[all.length >> 1];
  const values = all.filter((v) => Math.abs(v - median) < 20);
  expect(values.length).toBeGreaterThan(0.75 * all.length);
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const sd = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length);
  expect(mean).toBeGreaterThan(200);
  expect(sd).toBeLessThan(6);
});

test('paint adds no draw calls', async ({ page }) => {
  const stats = async (features: boolean) => {
    const errors: string[] = [];
    const warnings: string[] = [];
    page.removeAllListeners('console');
    page.on('console', (m) => {
      if (m.type() === 'warning') warnings.push(m.text());
      // The browser reports the refused request itself; the app must not add errors of its own.
      if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(m.text());
    });
    await page.unrouteAll({ behavior: 'wait' });
    await serveFixture(page);
    if (!features) await page.route('**/data/features.json', (r) => r.fulfill({ status: 404, body: 'not found' }));
    await page.goto(`/?still=1&quality=medium&snow=baked&time=${NOON}`);
    await page.evaluate(() => window.__garmisch.ready);
    await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, FIXTURE_VIEWS.kandaharTop);
    // The lifts come from features.json too (they are not paint): hidden, and a frame drawn without them.
    await page.evaluate(() => window.__garmisch.showLifts(false));
    expect(errors).toEqual([]);
    return { ...(await page.evaluate(() => window.__garmisch.stats())), warnings };
  };
  const painted = await stats(true);
  const bare = await stats(false);
  expect(bare.warnings.some((w) => w.includes('features.json'))).toBe(true);
  expect(painted.calls).toBe(bare.calls);
  expect(painted.triangles).toBe(bare.triangles);
});

test('a paint table that cannot be read leaves the ground bare and the overlays their features', async ({ page }) => {
  const warnings: string[] = [];
  page.on('console', (m) => { if (m.type() === 'warning') warnings.push(m.text()); });
  await serveFixture(page);
  // The fixture's features with one piste paint entry that refers to no segment.
  const json = JSON.parse(readFileSync(`${FIXTURE_BASE}features.json`, 'utf8')) as { paint: { kind: string; ref: string | null }[] };
  json.paint.push({ kind: 'piste', ref: 'seg:99999' });
  await page.route('**/data/features.json', (route) => route.fulfill({ json }));
  await page.goto(`/?still=1&quality=medium&snow=baked&time=${NOON}`);
  await page.evaluate(() => window.__garmisch.ready);
  expect(warnings.some((w) => w.includes('paint table') && w.includes('seg:99999')), warnings.join('\n')).toBe(true);
  // The overlays still check ids against the features: a car park the map does not have is dropped.
  const kept = await page.evaluate(() => {
    const layer = window.__garmisch.overlays.carParks;
    layer.set({ 'parking:fixture-parking': 'free', 'parking:no-such': 'occupied' });
    return Object.keys(layer.get() ?? {});
  });
  expect(kept).toEqual(['parking:fixture-parking']);
  // The ground is not painted: the Kandahar's edge band is as bright as the snow beside it.
  await look(page, { tx: 600, tz: -287.5, distance: 250, azimuth: 180 * DEG, tilt: 70 * DEG });
  // 11.7 m from its line at a quarter of the way (as in 'pistes are painted'): inside the band when painted.
  const [edge] = await coloursAt(page, [[590.0, -293.6]], 1);
  expect(luma(edge)).toBeGreaterThan(150);
});

test('a mask pixel of an infrastructure kind this build does not know draws nothing and breaks nothing', async ({ page }) => {
  // The fixture's masks with the major road (x = -2300) recoded to kinds past the shader's table, pixel by pixel in turn:
  // 7 (the next kind a newer bake may add) and 15 (the largest code a pixel can hold).
  await serveFixture(page);
  let recoded = 0;
  await page.route('**/data/terrain/*/*.mask.zl', async (route) => {
    const { pathname } = new URL(route.request().url());
    const bytes = inflateSync(readFileSync(`${FIXTURE_BASE}${pathname.slice(pathname.indexOf('/data/') + 6)}`));
    for (let o = 0; o < bytes.length; o += 4) {
      if (bytes[o + 1] >> 4 !== 1) continue;   // INFRA_KINDS[1]: road_major
      bytes[o + 1] = ((o / 4) % 2 === 0 ? 7 << 4 : 15 << 4) | (bytes[o + 1] & 0x0f);
      recoded++;
    }
    await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: deflateSync(bytes) });
  });
  await open(page, { still: '1', quality: 'medium', time: NOON });
  expect(recoded).toBeGreaterThan(0);
  // Where the road is painted grey ("ice, road and railway": luma 110 to 180, |R - B| < 25, from this camera), snow.
  await look(page, { tx: -2300, tz: 0, distance: 300, azimuth: 200 * DEG, tilt: 45 * DEG });
  const [road] = await coloursAt(page, [[-2300, 0]], 1);
  expect(luma(road)).toBeGreaterThan(180);
  expect(road[2] - road[0]).toBeGreaterThan(25);
  // The railway, a kind it knows, is still drawn.
  await look(page, { tx: 2300, tz: 0, distance: 300, azimuth: 200 * DEG, tilt: 45 * DEG });
  const rail = await coloursAt(page, [-1.5, -1, -0.5, 0, 0.5, 1, 1.5].map((dx) => [2300 + dx, 0] as [number, number]));
  expect(Math.min(...rail.map(luma))).toBeLessThan(150);
});
