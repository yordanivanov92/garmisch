import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { clampState, presetState } from '../../src/camera/mapCamera';
import type { MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { FIXTURE_DIR } from '../fixtures/serve';
import { hf } from '../unit/terrain';
import { cheapRaster, consoleErrors, distinctCanvasColours, expect, FULL, open, test } from './helpers';

test('boots, shows terrain, no console errors', async ({ map: page }) => {
  await open(page, { still: '1' });
  await expect(page.locator('#loading')).toBeHidden();
  await expect(page.locator('#error')).toBeHidden();
  const s = await page.evaluate(() => window.__garmisch.stats());
  expect(s.triangles).toBeGreaterThan(10_000);
  expect(s.gpu.length).toBeGreaterThan(0);
  expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(4);
  // The whole-map textures come from the bake (mapTextures.zl), not computed at start-up.
  expect((await page.evaluate(() => window.__garmisch.terrainStats())).mapTextures).toBe('baked');
  expect(consoleErrors(page)).toEqual([]);
});

test.describe(() => {
  // Pages of their own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('boots on the fixture map: map.json and the logic grid come through the data loaders', async ({ page }) => {
    await open(page, { still: '1', view: 'classic' }, { fixture: true });
    await expect(page.locator('#error')).toBeHidden();
    // The fixture map is 5.12 km square around its own origin, with its own terrain: the preset's target
    // is clamped into it and the camera lifted clear of its ground exactly as on that heightfield.
    const meta = JSON.parse(readFileSync(`${FIXTURE_DIR}/map.json`, 'utf8')) as MapMeta;
    const logic = readFileSync(`${FIXTURE_DIR}/terrain/logic.bin`);
    const fixture = new Heightfield(meta, new Uint16Array(logic.buffer.slice(logic.byteOffset, logic.byteOffset + logic.length)));
    const cam = await page.evaluate(() => window.__garmisch.getCamera());
    // The preset as framed for the page's shape (upright, or on its side).
    const aspect = await page.evaluate(() => window.__garmisch.aspect());
    const want = clampState(presetState('classic', fixture, aspect), fixture);
    for (const k of ['tx', 'tz', 'distance', 'azimuth', 'tilt'] as const) expect(Math.abs(cam[k] - want[k])).toBeLessThan(1e-6);
    expect(fixture.contains(cam.tx, cam.tz)).toBe(true);
    const s = await page.evaluate(() => window.__garmisch.stats());
    expect(s.triangles).toBeGreaterThan(1_000);
    expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(4);
    expect((await page.evaluate(() => window.__garmisch.terrainStats())).mapTextures).toBe('baked');
    expect(consoleErrors(page)).toEqual([]);
  });

  test('view parameter selects a preset', async ({ page }) => {
    await cheapRaster(page);
    await open(page, { still: '1', view: 'farchant' });
    const cam = await page.evaluate(() => window.__garmisch.getCamera());
    const want = presetState('farchant', hf);
    for (const k of ['tx', 'tz', 'distance', 'azimuth', 'tilt'] as const) expect(Math.abs(cam[k] - want[k])).toBeLessThan(1e-6);
  });

  // A page of its own: the jump must find farchant's forest not yet placed (on a shared page an earlier test may have).
  test('in still mode a frame is complete when it resolves: the forest is all there, later frames add nothing', async ({ page }) => {
    await cheapRaster(page);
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

  // The start-up compile (App.startCompile): where the browser has KHR_parallel_shader_compile, the scene's programs
  // compile in parallel, off the frame, while the loop goes on stepping, and the first frame is drawn once they are in.
  // Without the extension (some Android GPUs, and SwiftShader here) the first frame compiles them as it always did.
  //
  // SwiftShader here lacks the extension, so the page is given one (compileWaits): from the first completion query made
  // before any frame is drawn, it answers "not finished" for HOLD_MS, then answers by the link status. The page logs what
  // happened. The parallel path is taken only if the app asks before its first frame and then waits: nothing drawn while
  // the compile is "not finished", the loop stepping meanwhile, and the first frame after it. With the start-up compile
  // gone, the first frame comes before any completion query, and the test fails.
  //
  // The view is the overview, where no tree is drawn: tree counts on cold pages vary from run to run, so a view with trees
  // could differ between the two pages for reasons of its own.
  const HOLD_MS = 2000;
  type CompileLog = { holdStart: number; heldAnswers: number; drawsInHold: number; stepsInHold: number; firstDraw: number };

  /** Before the page loads: the extension, holding the start-up compile "not finished" for HOLD_MS (see above). */
  async function compileWaits(p: Page): Promise<void> {
    await p.addInitScript((holdMs) => {
      const COMPLETION_STATUS_KHR = 0x91b1;
      const log: CompileLog = { holdStart: -1, heldAnswers: 0, drawsInHold: 0, stepsInHold: 0, firstDraw: -1 };
      (window as unknown as { __compileLog: CompileLog }).__compileLog = log;
      const inHold = () => log.holdStart >= 0 && performance.now() < log.holdStart + holdMs;
      const P = WebGL2RenderingContext.prototype;
      const get = P.getExtension as (this: WebGL2RenderingContext, name: string) => unknown;
      const list = P.getSupportedExtensions;
      const param = P.getProgramParameter;
      const ext = { COMPLETION_STATUS_KHR };
      (P as unknown as { getExtension: typeof get }).getExtension = function (this: WebGL2RenderingContext, name: string) {
        const e = get.call(this, name);
        return e === null && name === 'KHR_parallel_shader_compile' ? ext : e;
      };
      P.getSupportedExtensions = function (this: WebGL2RenderingContext) {
        const l = list.call(this) ?? [];
        return l.includes('KHR_parallel_shader_compile') ? l : [...l, 'KHR_parallel_shader_compile'];
      };
      P.getProgramParameter = function (this: WebGL2RenderingContext, program: WebGLProgram, pname: number) {
        if (pname !== COMPLETION_STATUS_KHR) return param.call(this, program, pname);
        if (log.holdStart < 0 && log.firstDraw < 0) log.holdStart = performance.now();
        if (inHold()) {
          log.heldAnswers++;
          return false;
        }
        param.call(this, program, this.LINK_STATUS);
        return true;
      };
      for (const name of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced', 'drawRangeElements'] as const) {
        const draw = P[name] as (...a: unknown[]) => void;
        (P as unknown as Record<string, unknown>)[name] = function (this: WebGL2RenderingContext, ...a: unknown[]) {
          if (log.firstDraw < 0) log.firstDraw = performance.now();
          if (inHold()) log.drawsInHold++;
          return draw.apply(this, a);
        };
      }
      const raf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (cb) => raf((t) => {
        if (inHold()) log.stepsInHold++;
        cb(t);
      });
    }, HOLD_MS);
  }

  /** Before the page loads: no KHR_parallel_shader_compile, whatever the browser has. */
  async function noParallelCompile(p: Page): Promise<void> {
    await p.addInitScript(() => {
      const P = WebGL2RenderingContext.prototype;
      const get = P.getExtension as (this: WebGL2RenderingContext, name: string) => unknown;
      const list = P.getSupportedExtensions;
      (P as unknown as { getExtension: typeof get }).getExtension = function (this: WebGL2RenderingContext, name: string) {
        return name === 'KHR_parallel_shader_compile' ? null : get.call(this, name);
      };
      P.getSupportedExtensions = function (this: WebGL2RenderingContext) {
        return (list.call(this) ?? []).filter((n) => n !== 'KHR_parallel_shader_compile');
      };
    });
  }

  /** The first complete frame: whether the page sees the extension, the renderer's figures, and the canvas's pixels. */
  async function firstComplete(p: Page) {
    return {
      parallel: await p.evaluate(() => document.querySelector('canvas')!.getContext('webgl2')!.getExtension('KHR_parallel_shader_compile') !== null),
      stats: await p.evaluate(() => {
        const s = window.__garmisch.stats();
        return { triangles: s.triangles, calls: s.calls, parts: s.parts, trees: s.trees, treeCalls: s.treeCalls, quality: s.quality };
      }),
      png: PNG.sync.read(await p.locator('canvas').screenshot()),
    };
  }

  /** Mean and largest |dRGB| between two pictures of the same size. */
  function pixelDiff(a: PNG, b: PNG): { mean: number; most: number } {
    expect([a.width, a.height]).toEqual([b.width, b.height]);
    let sum = 0;
    let most = 0;
    for (let o = 0; o < a.data.length; o += 4) {
      const d = (Math.abs(a.data[o] - b.data[o]) + Math.abs(a.data[o + 1] - b.data[o + 1]) + Math.abs(a.data[o + 2] - b.data[o + 2])) / 3;
      sum += d;
      most = Math.max(most, d);
    }
    return { mean: sum / (a.data.length / 4), most };
  }

  /** Renders made while the page ran n animation frames. */
  function rendersOver(p: Page, n: number): Promise<number> {
    return p.evaluate(async (frames) => {
      const before = window.__garmisch.stats().renders;
      for (let k = 0; k < frames; k++) await new Promise((r) => requestAnimationFrame(r));
      return window.__garmisch.stats().renders - before;
    }, n);
  }

  // The gate runs the start-up compile test in still mode; in the live loop (two cold starts in the live loop, about 2.5
  // minutes in software) it is release only (FULL). App.startCompile is the same code in both: asked before the first
  // frame drawn, it holds the loop's frames (not its steps) until the compile is in. In the live loop that first frame
  // comes while the data still loads; the loop's cold start itself stays in the gate (ondemand.spec's first test, labels',
  // pick's and lifts' live-loop tests).
  for (const mode of ['still mode', 'the live loop'] as const) {
    test(`in ${mode}, the start-up compile waits for the parallel compile, and the first complete frame is the same with it and without it`, { tag: mode === 'the live loop' ? FULL : [] }, async ({ page, browser }) => {
      test.setTimeout(420_000);
      // A fixed time: in the live loop the sun and the carriers stand still too.
      const params = { ...(mode === 'still mode' ? { still: '1' } : {}), quality: 'medium', view: 'overview', time: '2026-12-21T12:30:00Z' };
      // Ready, then (in the live loop) at rest: 20 animation frames in a row with nothing drawn.
      const complete = async (p: Page) => {
        if (mode === 'the live loop') await expect.poll(() => rendersOver(p, 20), { timeout: 240_000, intervals: [0] }).toBe(0);
      };
      await compileWaits(page);
      await open(page, params);
      await complete(page);
      const log = await page.evaluate(() => (window as unknown as { __compileLog: CompileLog }).__compileLog);
      console.log(`${mode}, the parallel path: ${JSON.stringify(log)}`);
      // The app asked before its first frame, was told "not finished" and waited: nothing drawn meanwhile, the loop
      // stepping, the first frame after the compile was done.
      expect(log.holdStart, 'a completion query before the first frame').toBeGreaterThanOrEqual(0);
      expect(log.heldAnswers, 'answers "not finished"').toBeGreaterThan(0);
      expect(log.drawsInHold, 'draws while the compile was not finished').toBe(0);
      expect(log.stepsInHold, 'animation frames stepped while it was not finished').toBeGreaterThanOrEqual(5);
      expect(log.firstDraw - log.holdStart, 'the first frame after the compile').toBeGreaterThanOrEqual(HOLD_MS);
      const withIt = await firstComplete(page);
      // The same page without the extension, in a context of its own that is closed whatever happens.
      const context = await browser.newContext({ viewport: page.viewportSize()!, deviceScaleFactor: 1, baseURL: test.info().project.use.baseURL });
      let without: Awaited<ReturnType<typeof firstComplete>>;
      try {
        const other = await context.newPage();
        await noParallelCompile(other);
        await open(other, params);
        await complete(other);
        without = await firstComplete(other);
      } finally {
        await context.close();
      }
      expect(withIt.parallel).toBe(true);
      expect(without.parallel).toBe(false);
      expect(withIt.stats.trees, 'no tree in the overview').toBe(0);
      expect(without.stats).toEqual(withIt.stats);
      const d = pixelDiff(withIt.png, without.png);
      console.log(`${mode}, the first complete frame with and without the parallel compile: mean |dRGB| ${d.mean.toFixed(3)}, most ${d.most.toFixed(1)}`);
      expect(d.mean).toBe(0);
      expect(d.most).toBe(0);
    });
  }
});
