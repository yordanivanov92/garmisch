import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { clampState, presetState, type CameraState } from '../../src/camera/mapCamera';
import { hf } from '../unit/terrain';
import { cheapRaster, expect, FULL, open, test } from './helpers';
import { openView, REVIEW_VIEWS } from './views';

// The map on a phone whose graphics chip lacks WEBGL_multi_draw (src/mergedBatch.ts; this machine has it, so the page is
// told it is not there): the frame's draw calls within the budget, the trees drawn, and the same picture. The meshes'
// own draws, against the same meshes' with multi-draw, on whole flights: tests/unit/noMultiDraw.test.ts.

// Every test here has pages of its own.
test.describe.configure({ mode: 'parallel' });

/** Literal copy of the whole-frame budgets in the global constraints; shadow pass included. */
const BUDGET = { low: { triangles: 420_000, calls: 70 }, medium: { triangles: 1_050_000, calls: 105 }, high: { triangles: 2_100_000, calls: 150 } } as const;
type Quality = keyof typeof BUDGET;
/** Literal copy of the draw calls a quality plans for its trees (quality.ts treeCalls). */
const TREE_CALLS = { low: 24, medium: 44, high: 64 } as const;
const DEG = Math.PI / 180;
/** Where to put the pictures compared, to look at (none by default). */
const OUT = process.env.PICTURES_DIR;

/** From the next load on, the page's WebGL has no WEBGL_multi_draw. */
async function hideMultiDraw(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const P = WebGL2RenderingContext.prototype;
    const get = P.getExtension as (this: WebGL2RenderingContext, name: string) => unknown;
    const list = P.getSupportedExtensions;
    P.getExtension = function (this: WebGL2RenderingContext, name: string) {
      return name === 'WEBGL_multi_draw' ? null : get.call(this, name);
    } as typeof P.getExtension;
    P.getSupportedExtensions = function (this: WebGL2RenderingContext) {
      return (list.call(this) ?? []).filter((n) => n !== 'WEBGL_multi_draw');
    };
  });
}

const look = (page: Page, cam: CameraState) => page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, cam);
const stats = (page: Page) => page.evaluate(() => window.__garmisch.stats());

/** How two pictures of one size differ: the share of pixels where a channel differs by more than 12 of 255, and the most. */
function difference(a: PNG, b: PNG): { share: number; most: number } {
  expect([a.width, a.height]).toEqual([b.width, b.height]);
  let over = 0;
  let most = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const d = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
    if (d > 12) over++;
    most = Math.max(most, d);
  }
  return { share: over / (a.width * a.height), most };
}

async function picture(page: Page, name: string): Promise<PNG> {
  const bytes = await page.screenshot();
  if (OUT) {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(`${OUT}/${name}.png`, bytes);
  }
  return PNG.sync.read(bytes);
}

/**
 * Over the Kreuzeck slopes and the Hausberg's lifts from 1.5 km (the performance harness's flight): pylons, stations and
 * carriers of many lifts, and little of the towns.
 */
const SLOPES = (() => {
  const p = hf.proj.toWorld(47.4450, 11.0750);
  return clampState({ tx: p.x, tz: p.z, distance: 1500, azimuth: 200 * DEG, tilt: 25 * DEG }, hf);
})();
/** The Hausberg's valley station close up (budgets.spec's). */
const STATION = clampState({ tx: 1568.7, tz: -1032, distance: 450, azimuth: 3.4, tilt: 0.55 }, hf);

test('without multi-draw: the town looks as with it; there and on the wooded slopes the calls are within the budget and the forest has its trees', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'the phone held upright');
  await hideMultiDraw(page);
  // As visual.spec's "look town", whose baseline (drawn with multi-draw) it is held to.
  await openView(page, open, 'town', { quality: 'medium', time: '2026-12-21T12:30:00Z', diag: '1' });
  await page.evaluate(() => window.__garmisch.frame());
  // The diagnostics say it is not there.
  await expect(page.locator('#diag')).toContainText(/Multi-draw\s*no/);
  await picture(page, 'gate-diagnostics');
  await page.evaluate(() => { document.getElementById('diag')!.hidden = true; });
  const d = difference(await picture(page, 'gate-town-merged'), PNG.sync.read(readFileSync('tests/e2e/visual.spec.ts-snapshots/town-portrait-linux.png')));
  console.log(`town against its baseline: ${(100 * d.share).toFixed(3)} % of the pixels differ, by ${d.most} at most`);
  expect(d.share).toBeLessThanOrEqual(0.003);
  const town = await stats(page);
  await look(page, SLOPES);
  const slopes = await stats(page);
  // (The town's picture shows hardly a tree: its trees, as the slopes', are those the forest hands the graphics chip.)
  for (const [name, s] of Object.entries({ town, slopes })) {
    console.log(`no multi-draw, medium ${name}: ${s.triangles} triangles, ${s.calls} calls (trees ${s.treeCalls}), ${s.trees} trees`);
    expect(s.calls, `${name}: draw calls`).toBeLessThanOrEqual(BUDGET.medium.calls);
    expect(s.triangles, `${name}: triangles`).toBeLessThanOrEqual(BUDGET.medium.triangles);
    expect(s.trees, `${name}: trees`).toBeGreaterThan(1000);
  }
});

test.describe('pictures with and without multi-draw', { tag: FULL }, () => {
  for (const q of ['low', 'medium', 'high'] as const) {
    test(`${q}: the town, the slopes and a valley station look the same, and cost the same calls`, async ({ page, context }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright');
      test.setTimeout(600_000);
      const other = await context.newPage();
      await hideMultiDraw(other);
      const views = { town: REVIEW_VIEWS.town.state, slopes: SLOPES, station: STATION };
      for (const p of [page, other]) await open(p, { still: '1', quality: q, view: 'classic', time: '2026-12-21T12:30:00Z' });
      for (const [name, cam] of Object.entries(views)) {
        const seen = [];
        for (const [p, how] of [[page, 'multi'], [other, 'merged']] as const) {
          await look(p, cam);
          await p.evaluate(() => window.__garmisch.frame());
          seen.push({ png: await picture(p, `${q}-${name}-${how}`), s: await stats(p) });
        }
        const [a, b] = seen;
        const d = difference(a.png, b.png);
        console.log(`${q} ${name}: ${(100 * d.share).toFixed(4)} % of the pixels differ, by ${d.most} at most; with multi-draw ${a.s.triangles} triangles, `
          + `${a.s.calls} calls, ${a.s.trees} trees; without ${b.s.triangles}, ${b.s.calls}, ${b.s.trees}`);
        expect.soft(d.share, `${q} ${name}: pixels that differ`).toBeLessThanOrEqual(0.001);
        expect.soft(b.s.calls, `${q} ${name}: draw calls`).toBe(a.s.calls);
        expect.soft(b.s.trees, `${q} ${name}: trees`).toBeGreaterThanOrEqual(0.98 * a.s.trees);
      }
    });
  }
});

/** The camera at 60 frames a second along each flight, in every fourth frame. */
function flights(): Record<string, CameraState[]> {
  const spot = (lat: number, lon: number, distance: number, az: number, tilt: number): CameraState => {
    const w = hf.proj.toWorld(lat, lon);
    return { tx: w.x, tz: w.z, distance, azimuth: az * DEG, tilt: tilt * DEG };
  };
  const between = (a: CameraState, b: CameraState, n: number) => Array.from({ length: n }, (_, k) => {
    const t = (k + 1) / n;
    const e = t * t * (3 - 2 * t);
    const mix = (x: number, y: number) => x + (y - x) * e;
    return clampState({ tx: mix(a.tx, b.tx), tz: mix(a.tz, b.tz), distance: a.distance * (b.distance / a.distance) ** e,
      azimuth: mix(a.azimuth, b.azimuth), tilt: mix(a.tilt, b.tilt) }, hf);
  });
  const panZoom = (from: [number, number], to: [number, number], az: number, az2: number) => {
    const a = spot(...from, 1500, az, 25);
    const b = spot(...to, 1500, az, 25);
    const c = { ...b, distance: 600 };
    return [a, ...between(a, b, 45), ...between(b, c, 15), ...between(c, { ...b, distance: 3000, azimuth: az2 * DEG, tilt: 30 * DEG }, 30)];
  };
  const overview = presetState('overview', hf);
  return {
    'the fly-in': between(overview, spot(47.4925, 11.0957, 1200, 180, 25), 24),
    Garmisch: panZoom([47.4890, 11.0800], [47.4960, 11.1080], 180, 120),
    Farchant: panZoom([47.5420, 11.1190], [47.5220, 11.1060], 200, 260),
    'Kreuzeck and Hausberg': panZoom([47.4450, 11.0750], [47.4370, 11.0200], 200, 250),
  };
}

test.describe('flights without multi-draw, on a phone (2.625)', { tag: FULL }, () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const q of ['low', 'medium', 'high'] as Quality[]) {
    test(`${q}: every frame within the budget, the trees left their draw calls, no program linked in a frame`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright');
      test.setTimeout(1_200_000);
      await hideMultiDraw(page);
      // Figures only: no pixel is read.
      await cheapRaster(page);
      await open(page, { still: 'open', quality: q, view: 'overview', time: '2026-12-21T11:15:00Z' });
      await page.evaluate(() => window.__garmisch.warmed());
      const links = (await stats(page)).frameLinks;
      for (const [name, states] of Object.entries(flights())) {
        // Its tiles loaded first, so that the frames flown are full ones.
        for (const s of [states[states.length - 1], states[states.length >> 1], states[0]]) await look(page, s);
        const frames = await page.evaluate(async (path) => {
          const g = window.__garmisch;
          const out = [];
          for (const s of path) {
            g.setCamera(s);
            await new Promise((r) => requestAnimationFrame(r));
            const { calls, triangles, trees, treeCalls } = g.stats();
            out.push({ calls, triangles, trees, treeCalls });
          }
          await g.settle();
          const { calls, triangles, trees, treeCalls } = g.stats();
          out.push({ calls, triangles, trees, treeCalls });
          return out;
        }, states);
        const most = { calls: Math.max(...frames.map((f) => f.calls)), triangles: Math.max(...frames.map((f) => f.triangles)),
          others: Math.max(...frames.map((f) => f.calls - f.treeCalls)) };
        const end = frames[frames.length - 1];
        console.log(`no multi-draw, ${q}, ${name}: ${frames.length} frames, at most ${most.calls} calls (${most.others} but for the trees) and ${most.triangles} triangles; `
          + `up to ${Math.max(...frames.map((f) => f.trees))} trees, ${end.trees} at the end`);
        expect.soft(most.calls, `${q}, ${name}: draw calls`).toBeLessThanOrEqual(BUDGET[q].calls);
        expect.soft(most.triangles, `${q}, ${name}: triangles`).toBeLessThanOrEqual(BUDGET[q].triangles);
        // The trees may take three quarters of the calls less what all else took (app.ts treeRoom). That leaves them their
        // whole plan in every frame, so the calls never cost a tree. (A frame may have no tree with multi-draw too, while
        // the forest's tiles or levels are on their way: hence the room, and the trees of the settled frame.)
        expect.soft(Math.floor(0.75 * BUDGET[q].calls) - most.others, `${q}, ${name}: draw calls left to the trees`).toBeGreaterThanOrEqual(TREE_CALLS[q]);
        expect.soft(end.trees, `${q}, ${name}: trees at the end`).toBeGreaterThan(1000);
      }
      expect((await stats(page)).frameLinks, 'programs linked in frames').toBe(links);
    });
  }
});
