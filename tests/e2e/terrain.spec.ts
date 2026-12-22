import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type { MapMeta, TerrainIndex } from '../../src/data/formats';
import { Projection } from '../../src/geo/projection';
import { FIXTURE_DIR } from '../fixtures/serve';
import { cheapRaster, consoleErrors, expect, FULL, open, test } from './helpers';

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

/**
 * The most buffer data (bufferData, bufferSubData) a frame may send across a quality change, bytes: the buildings' cells
 * (4.4 + 0.75 MB, buildingView.ts UPLOAD_VERTICES_PER_FRAME and MAX_LEVEL_BYTES) and some for the rest. Sent whole, the
 * new quality's meshes are 8 to 28 MB each.
 */
const SWITCH_BUFFER_BYTES = 6_000_000;

/** Records the bytes of buffer data each animation frame callback sends from now on: the most in one (mostBufferBytes). */
async function watchBufferBytes(page: Page): Promise<void> {
  await page.evaluate(() => {
    const u = { most: 0 };
    (window as unknown as { __bufferBytes: typeof u }).__bufferBytes = u;
    let inFrame = false;
    let sent = 0;
    const P = WebGL2RenderingContext.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of ['bufferData', 'bufferSubData']) {
      const f = P[name];
      P[name] = function (this: unknown, ...a: unknown[]) {
        // (A number: storage without data.)
        const d = (name === 'bufferData' ? a[1] : a[2]) as number | (ArrayBufferView & { BYTES_PER_ELEMENT: number });
        if (inFrame && typeof d !== 'number') sent += a[4] ? (a[4] as number) * d.BYTES_PER_ELEMENT : d.byteLength;
        return f.apply(this, a);
      };
    }
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => raf((t) => {
      inFrame = true;
      sent = 0;
      try {
        cb(t);
      } finally {
        inFrame = false;
        u.most = Math.max(u.most, sent);
      }
    });
  });
}

const mostBufferBytes = (page: Page) => page.evaluate(() => (window as unknown as { __bufferBytes: { most: number } }).__bufferBytes.most);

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
    test(`no cracks: ${data} data, detail-area ${where}`, async ({ map: page }) => {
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

/** The largest mean |ΔRGB| of any 16 × 16 pixel block in the lower 60% of two screenshots, 0..1. */
function blockDiff(a: PNG, b: PNG): number {
  const B = 16;
  let worst = 0;
  for (let by = Math.floor(a.height * 0.4); by + B <= a.height; by += B) {
    for (let bx = 0; bx + B <= a.width; bx += B) {
      let sum = 0;
      for (let y = by; y < by + B; y++) {
        for (let x = bx; x < bx + B; x++) {
          const o = (y * a.width + x) * 4;
          sum += Math.abs(a.data[o] - b.data[o]) + Math.abs(a.data[o + 1] - b.data[o + 1]) + Math.abs(a.data[o + 2] - b.data[o + 2]);
        }
      }
      worst = Math.max(worst, sum / (B * B * 3));
    }
  }
  return worst / 255;
}

test('no pops on a zoom path', async ({ map: page }) => {
  test.setTimeout(900_000);
  await open(page, { still: '1', view: 'classic', time: '2026-12-21T12:00:00Z', shadows: 'off' });
  const start = await page.evaluate(() => window.__garmisch.getCamera());
  // Consecutive steps 9% apart: no step changes the picture much more than the others. (The zoom itself moves every
  // edge of the snow, rock and forest mosaic, about 30/255 per step on any terrain, so this only catches a step that
  // stands out.)
  const diffs: number[] = [];
  let last: PNG | null = null;
  for (let k = 0; k < 30; k++) {
    await page.evaluate((s) => window.__garmisch.setCamera(s), { ...start, distance: 6000 * (400 / 6000) ** (k / 29) });
    await page.evaluate(() => window.__garmisch.settle());
    const png = await shot(page);
    if (last) diffs.push(meanDiff(png, last));
    last = png;
  }
  const sorted = [...diffs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const max = sorted[sorted.length - 1];
  expect(max, `steps ${diffs.map((d) => (d * 255).toFixed(1)).join(' ')}`).toBeLessThanOrEqual(2.5 * median);
  expect(consoleErrors(page)).toEqual([]);
});

test('no pops as the levels change', { tag: FULL }, async ({ map: page }) => {
  test.setTimeout(900_000);
  // The camera stays put and only the level-of-detail ranges grow, 1% a step, so every change to the picture is the
  // levels' doing: with the morph, a node splits where its children already look like it and the picture changes a
  // little everywhere (measured: at most 1.2 to 6.8/255 in any 16-pixel block per step, by distance and orientation);
  // a level switching without it changes a node's whole patch at once (11.5 to 82.6/255 measured with the morph
  // forced to 0). Shadows are off: the shadow map's texels would move with the levels too.
  await open(page, { still: '1', view: 'classic', time: '2026-12-21T12:00:00Z', shadows: 'off' });
  const start = await page.evaluate(() => window.__garmisch.getCamera());
  for (const distance of [700, 2000, 5000]) {
    await page.evaluate((s) => window.__garmisch.setCamera(s), { ...start, distance });
    const steps: number[] = [];
    let last: PNG | null = null;
    for (let k = 0; k <= 50; k++) {
      await page.evaluate((x) => window.__garmisch.setTerrainLodScale(x), 1 + 0.01 * k);
      await page.evaluate(() => window.__garmisch.settle());
      const png = await shot(page);
      if (last) steps.push(blockDiff(png, last));
      last = png;
    }
    expect(Math.max(...steps), `${distance} m: ${steps.map((d) => (d * 255).toFixed(1)).join(' ')}`).toBeLessThanOrEqual(8 / 255);
  }
  expect(consoleErrors(page)).toEqual([]);
});

test.describe(() => {
  // Pages of their own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('stays within its layers', async ({ page }) => {
    await cheapRaster(page);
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
    await cheapRaster(page);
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

  test('changing quality while live keeps the terrain drawn', async ({ page }) => {
    // (Opening in the live loop waits for the trees, the buildings and the lifts, and each switch loads a quality's
    // tiles: in software rendering, minutes. The live-loop tests' allowance, as in ondemand.spec and forest.spec.)
    test.setTimeout(1_200_000);
    // Figures only (the selection, the drawn instances, the level-0 tiles): no pixel is read.
    await cheapRaster(page);
    // The live loop (no still mode): every frame drawn in between counts.
    await open(page, { still: 'open', view: 'classic', time: '2026-12-21T12:00:00Z' });
    await watchBufferBytes(page);
    const pinned = realIndex.tiles.filter((t) => t[0] === 0).length;
    for (const q of ['low', 'high', 'medium'] as const) {
      // Every frame after the switch until the new quality's tiles have loaded (at least 5, at most 60 s): what the
      // selection picked, what was drawn, and the level-0 tiles at hand.
      const { frames, between } = await page.evaluate(async (quality) => {
        const out: { nodes: number; instances: number; level0: number; pending: number }[] = [];
        // And between the frames, every task (the switch itself is applied off the frame's own task): nothing seen there
        // is half a switch either, a selection made again but not yet drawn.
        let between = 0;
        let polling = true;
        const poll = () => {
          if (!polling) return;
          if (window.__garmisch.terrainStats().nodes === 0) between++;
          setTimeout(poll, 0);
        };
        poll();
        window.__garmisch.setQuality(quality);
        const end = performance.now() + 60_000;
        while (performance.now() < end && (out.length < 5 || out[out.length - 1].pending > 0)) {
          await new Promise((r) => requestAnimationFrame(r));
          const s = window.__garmisch.terrainStats();
          out.push({ nodes: s.nodes, instances: s.instances, level0: s.residentPerLevel[0], pending: s.pending });
        }
        polling = false;
        return { frames: out, between };
      }, q);
      expect(frames.length, q).toBeGreaterThanOrEqual(5);
      expect(between, `${q}: looks between the frames at a terrain without nodes`).toBe(0);
      // The floor: every node the selection picks is drawn (it only picks nodes whose tiles, or their parents', are at
      // hand), there are nodes, and the level-0 tiles that cover the whole map never leave.
      const bad = frames.filter((f) => f.nodes === 0 || f.instances !== f.nodes || f.level0 !== pinned);
      expect(bad.slice(0, 3), `${q}: ${bad.length} of ${frames.length} frames`).toEqual([]);
      // The new quality's building meshes, made at their full size, go up between the frames, not in the one that first
      // draws a cell of them (at high the buildings at the foot of the mountain are drawn here).
      if (q === 'high') await page.waitForFunction(() => window.__garmisch.buildingStats().farDrawn > 0);
      const most = await mostBufferBytes(page);
      console.log(`${q}: ${frames.length} frames, at most ${(most / 1e6).toFixed(2)} MB of buffer data in one`);
      expect(most, `${q}: bytes of buffer data sent in one frame`).toBeLessThanOrEqual(SWITCH_BUFFER_BYTES);
    }
    expect(consoleErrors(page)).toEqual([]);
  });

  // Still mode draws nothing until the scene is complete, so the tiles a switch asks for load before the new layer
  // arrays are first uploaded. Three uploads only the layers it was told about once any are: the tiles carried over
  // from the old arrays must be among them, or they arrive on the graphics chip as zeros and the ground drawn from them
  // drops to 0 m. The camera moves with the first switch so that tiles must load (with a fixed view, as in visual.spec's
  // round trip, every tile wanted is carried over and the upload is whole); each picture is compared with the same
  // quality and camera on a page that never switched.
  test('after a quality round trip in still mode the ground is drawn as on a fresh page', { tag: FULL }, async ({ page }) => {
    test.setTimeout(240_000);
    const params = { still: '1', view: 'classic', time: '2026-12-21T12:30:00Z' };
    await open(page, { ...params, quality: 'medium' });
    await page.evaluate(() => window.__garmisch.frame());
    const home = await page.evaluate(() => window.__garmisch.getCamera());
    const away = { ...home, tx: home.tx + 8000, tz: home.tz - 3000 };
    const fresh = await page.context().newPage();
    for (const [q, cam] of [['low', away], ['medium', home]] as const) {
      await page.evaluate(([quality, c]) => {
        window.__garmisch.setQuality(quality);
        window.__garmisch.setCamera(c);
        return window.__garmisch.frame();
      }, [q, cam] as const);
      await page.evaluate(() => window.__garmisch.settle());
      await page.evaluate(() => window.__garmisch.frame());
      const switched = await shot(page);
      await open(fresh, { ...params, quality: q });
      await fresh.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.frame(); }, cam);
      await fresh.evaluate(() => window.__garmisch.settle());
      await fresh.evaluate(() => window.__garmisch.frame());
      const reference = await shot(fresh);
      const mean = meanDiff(switched, reference) * 255;
      const block = blockDiff(switched, reference) * 255;
      // The same state drawn on two pages: equal but for rounding (measured: mean 0.00, block max at most 0.16). With
      // the carried-over layers left out of the upload the ground drawn from them is missing (low: mean 7.6 and 15.3,
      // block max 111 and 162, portrait and landscape).
      expect.soft(mean, `${q}: mean ${mean.toFixed(2)}/255, block max ${block.toFixed(2)}/255`).toBeLessThanOrEqual(0.5);
      expect.soft(block, `${q}: block max ${block.toFixed(2)}/255`).toBeLessThanOrEqual(4);
    }
    expect(consoleErrors(page)).toEqual([]);
    expect(consoleErrors(fresh)).toEqual([]);
  });
});
