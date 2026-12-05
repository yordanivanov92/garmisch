import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type { MapMeta, TerrainIndex } from '../../src/data/formats';
import { Projection } from '../../src/geo/projection';
import { FIXTURE_DIR } from '../fixtures/serve';
import { consoleErrors, open } from './helpers';

// The quadtree terrain, end to end: no cracks between levels, no pops while zooming, tiles kept within their layers,
// and the finest data where the camera looks. Still mode throughout: every picture is drawn settled.

const DEG = Math.PI / 180;
const realMeta = JSON.parse(readFileSync('public/data/map.json', 'utf8')) as MapMeta;
const realIndex = JSON.parse(readFileSync('public/data/terrain/index.json', 'utf8')) as TerrainIndex;
const fixtureMeta = JSON.parse(readFileSync(`${FIXTURE_DIR}/map.json`, 'utf8')) as MapMeta;
const fixtureIndex = JSON.parse(readFileSync(`${FIXTURE_DIR}/terrain/index.json`, 'utf8')) as TerrainIndex;

/** The detail area's north-west corner (where level-3 data starts) and a point well inside it, in world metres. */
function detailPoints(meta: MapMeta, index: TerrainIndex): { corner: { x: number; z: number }; inside: { x: number; z: number } } {
  const [tx0, tz0, tx1, tz1] = index.detailAreas[0].l2;
  const ox = -(meta.W * meta.mPerPx) / 2;
  const oz = -(meta.H * meta.mPerPx) / 2;
  const corner = { x: ox + tx0 * 1280, z: oz + tz0 * 1280 };
  const inside = { x: ox + ((tx0 + tx1 + 1) / 2) * 1280 + 210, z: oz + ((tz0 + tz1 + 1) / 2) * 1280 - 170 };
  return { corner, inside };
}

async function shot(page: Page): Promise<PNG> {
  return PNG.sync.read(await page.locator('canvas').screenshot());
}

/** Whether (x, y) lies inside the convex polygon (in order), at least `inset` pixels from its edges. */
function inside(poly: { x: number; y: number }[], x: number, y: number, inset: number): boolean {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const d = (ex * (y - a.y) - ey * (x - a.x)) / Math.hypot(ex, ey);
    if (Math.abs(d) < inset) return false;
    const s = Math.sign(d);
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/**
 * Magenta pixels (the debug clear colour showing through) in the lower 60% of the canvas, inside the projected outline
 * of the block's floor (on screen or not): every line of sight that reaches the floor's rectangle from above crosses
 * the block's surface or its walls first, so there the terrain must cover every pixel. With a floor corner behind the
 * camera the whole lower 60% counts.
 */
async function holes(page: Page, meta: MapMeta): Promise<number> {
  const hx = (meta.W * meta.mPerPx) / 2;
  const hz = (meta.H * meta.mPerPx) / 2;
  const floorY = meta.minElev - 1000;
  const corners = await page.evaluate(({ hx, hz, y }) => [[-hx, -hz], [hx, -hz], [hx, hz], [-hx, hz]]
    .map(([x, z]) => window.__garmisch.project(x, y, z)), { hx, hz, y: floorY });
  const png = await shot(page);
  const css = await page.locator('canvas').boundingBox();
  const sx = png.width / css!.width;
  const sy = png.height / css!.height;
  const poly = corners.every((c) => c.inFront) ? corners.map((c) => ({ x: c.x * sx, y: c.y * sy })) : null;
  let n = 0;
  for (let y = Math.floor(png.height * 0.4); y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      if (poly && !inside(poly, x + 0.5, y + 0.5, 3)) continue;
      const o = (y * png.width + x) * 4;
      if (png.data[o] > 200 && png.data[o + 1] < 60 && png.data[o + 2] > 200) n++;
    }
  }
  return n;
}

for (const data of ['fixture', 'real'] as const) {
  const meta = data === 'real' ? realMeta : fixtureMeta;
  const index = data === 'real' ? realIndex : fixtureIndex;
  for (const [where, p] of Object.entries(detailPoints(meta, index))) {
    test(`no cracks: ${data} data, detail-area ${where}`, async ({ page }) => {
      test.setTimeout(600_000);
      await open(page, { still: '1', debug: 'cracks', time: '2026-12-21T12:00:00Z' }, { fixture: data === 'fixture' });
      for (const tilt of [60, 88]) {
        for (const distance of [400, 1500, 5000]) {
          await page.evaluate((s) => window.__garmisch.setCamera(s), { tx: p.x, tz: p.z, distance, tilt: tilt * DEG, azimuth: 0.4 });
          await page.evaluate(() => window.__garmisch.settle());
          expect(await holes(page, meta), `tilt ${tilt}, distance ${distance}`).toBe(0);
        }
      }
      expect(consoleErrors(page)).toEqual([]);
    });
  }
}

/** Mean |ΔRGB| over the lower 60% of two screenshots, 0..1. */
function meanDiff(a: PNG, b: PNG): number {
  let sum = 0;
  let count = 0;
  for (let y = Math.floor(a.height * 0.4); y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      const o = (y * a.width + x) * 4;
      sum += Math.abs(a.data[o] - b.data[o]) + Math.abs(a.data[o + 1] - b.data[o + 1]) + Math.abs(a.data[o + 2] - b.data[o + 2]);
      count += 3;
    }
  }
  return sum / count / 255;
}

test('no pops on a zoom path', async ({ page }) => {
  test.setTimeout(900_000);
  await open(page, { still: '1', view: 'classic', time: '2026-12-21T12:00:00Z' });
  const start = await page.evaluate(() => window.__garmisch.getCamera());
  const at = async (distance: number) => {
    await page.evaluate((s) => window.__garmisch.setCamera(s), { ...start, distance });
    await page.evaluate(() => window.__garmisch.settle());
    return shot(page);
  };
  // Consecutive steps 9% apart: no step changes the picture much more than the others.
  const diffs: number[] = [];
  // Each step against a twin 0.5% closer: the zoom alone barely changes the picture there, so a level of detail
  // switching between the two would stand out. (Between the 9% steps the zoom itself moves every edge of the
  // snow, rock and forest mosaic: about 30/255 per step, as much with the earlier terrain as with this one.)
  const twins: number[] = [];
  let last: PNG | null = null;
  for (let k = 0; k < 30; k++) {
    const distance = 6000 * (400 / 6000) ** (k / 29);
    const png = await at(distance);
    if (last) diffs.push(meanDiff(png, last));
    twins.push(meanDiff(png, await at(distance * 0.995)));
    last = png;
  }
  const sorted = [...diffs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const max = sorted[sorted.length - 1];
  const show = (d: number[]) => d.map((v) => (v * 255).toFixed(1)).join(' ');
  expect(max, `steps ${show(diffs)}`).toBeLessThanOrEqual(2.5 * median);
  expect(Math.max(...twins), `twins ${show(twins)}`).toBeLessThanOrEqual(12 / 255);
  expect(consoleErrors(page)).toEqual([]);
});

test('stays within its layers', async ({ page }) => {
  test.setTimeout(600_000);
  await open(page, { still: '1', quality: 'low', time: '2026-12-21T12:00:00Z' });
  const stats = () => page.evaluate(() => window.__garmisch.terrainStats());
  // Fresh at the overview: nothing finer than level 2 was ever loaded.
  let s = await stats();
  expect(s.layersUsed).toBeLessThanOrEqual(s.layersCap);
  expect(s.inUsePerLevel[3]).toBe(0);
  expect(s.residentPerLevel[3]).toBe(0);
  for (let round = 0; round < 2; round++) {
    for (const v of ['classic', 'zugspitze', 'farchant', 'overview'] as const) {
      await page.evaluate((name) => window.__garmisch.flyTo(name, false), v);
      await page.evaluate(() => window.__garmisch.settle());
      s = await stats();
      expect(s.layersUsed, v).toBeLessThanOrEqual(s.layersCap);
      expect(s.failed, v).toBe(0);
      // Back at the overview the view uses no level-3 tile (tiles loaded for the other views stay cached until their
      // layers are needed).
      if (v === 'overview') expect(s.inUsePerLevel[3]).toBe(0);
      else expect(s.nodes).toBeGreaterThan(0);
    }
  }
  expect(consoleErrors(page)).toEqual([]);
});

test('detail where it matters', async ({ page }) => {
  test.setTimeout(300_000);
  await open(page, { still: '1', time: '2026-12-21T12:00:00Z' });
  const summit = new Projection(realMeta).toWorld(47.42934, 11.04764);
  await page.evaluate((s) => window.__garmisch.setCamera(s), { tx: summit.x, tz: summit.z, distance: 600, tilt: 40 * DEG, azimuth: 0.5 });
  await page.evaluate(() => window.__garmisch.settle());
  const s = await page.evaluate(() => window.__garmisch.terrainStats());
  // The finest data level (2.5 m) is drawn: render levels 5 and finer read it.
  expect(s.inUsePerLevel[3]).toBeGreaterThan(0);
  expect(s.perLevel.slice(5).reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  const top = await page.evaluate(({ x, z }) => {
    let best = -Infinity;
    for (let dz = -20; dz <= 20; dz++) {
      for (let dx = -20; dx <= 20; dx++) {
        if (dx * dx + dz * dz <= 400) best = Math.max(best, window.__garmisch.heightAt(x + dx, z + dz));
      }
    }
    return best;
  }, summit);
  expect(Math.abs(top - 2628)).toBeLessThanOrEqual(3);
  expect(consoleErrors(page)).toEqual([]);
});
