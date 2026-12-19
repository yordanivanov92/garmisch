import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { clampState, presetState } from '../../src/camera/mapCamera';
import type { MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { FIXTURE_DIR } from '../fixtures/serve';
import { hf } from '../unit/terrain';
import { consoleErrors, distinctCanvasColours, expect, open, test } from './helpers';

test('boots, shows terrain, no console errors', async ({ map: page }) => {
  await open(page, { still: '1' });
  await expect(page.locator('#loading')).toBeHidden();
  await expect(page.locator('#error')).toBeHidden();
  const s = await page.evaluate(() => window.__garmisch.stats());
  expect(s.triangles).toBeGreaterThan(10_000);
  expect(s.gpu.length).toBeGreaterThan(0);
  expect(await distinctCanvasColours(page)).toBeGreaterThanOrEqual(4);
  expect(consoleErrors(page)).toEqual([]);
});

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
  expect(consoleErrors(page)).toEqual([]);
});

test('view parameter selects a preset', async ({ page }) => {
  await open(page, { still: '1', view: 'farchant' });
  const cam = await page.evaluate(() => window.__garmisch.getCamera());
  const want = presetState('farchant', hf);
  for (const k of ['tx', 'tz', 'distance', 'azimuth', 'tilt'] as const) expect(Math.abs(cam[k] - want[k])).toBeLessThan(1e-6);
});

// A page of its own: the jump must find farchant's forest not yet placed (on a shared page an earlier test may have).
test('in still mode a frame is complete when it resolves: the forest is all there, later frames add nothing', async ({ page }) => {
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
// compile in parallel, off the frame, and the first frame is drawn once they are in. Without the extension (some Android
// GPUs, and SwiftShader here) the first frame compiles them as it always did. Either way the first complete frame is
// the same: the same figures and the same pixels. Where the browser lacks the extension, the first page is given one
// (its completion status answered by the link status) so that the parallel path is taken.
/** Before the page loads: KHR_parallel_shader_compile, where the browser lacks it, answered by the link status. */
async function parallelCompile(p: Page): Promise<void> {
  await p.addInitScript(() => {
    const COMPLETION_STATUS_KHR = 0x91b1;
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
      param.call(this, program, this.LINK_STATUS);
      return true;
    };
  });
}

test('the first complete frame is the same with the parallel start-up compile and without it', async ({ page, browser }) => {
  test.setTimeout(240_000);
  const params = { still: '1', quality: 'medium', view: 'classic', time: '2026-12-21T12:30:00Z' };
  const first = async (p: Page) => ({
    parallel: await p.evaluate(() => document.querySelector('canvas')!.getContext('webgl2')!.getExtension('KHR_parallel_shader_compile') !== null),
    stats: await p.evaluate(() => { const s = window.__garmisch.stats(); return { triangles: s.triangles, calls: s.calls, parts: s.parts, trees: s.trees }; }),
    png: PNG.sync.read(await p.locator('canvas').screenshot()),
  });
  await parallelCompile(page);
  await open(page, params);
  const withIt = await first(page);
  const other = await browser.newPage({ viewport: page.viewportSize()!, deviceScaleFactor: 1 });
  await other.addInitScript(() => {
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
  await open(other, params);
  const without = await first(other);
  await other.close();
  // Both paths were taken.
  expect(withIt.parallel).toBe(true);
  expect(without.parallel).toBe(false);
  expect(without.stats).toEqual(withIt.stats);
  const [a, b] = [withIt.png, without.png];
  expect([a.width, a.height]).toEqual([b.width, b.height]);
  let sum = 0;
  let most = 0;
  for (let o = 0; o < a.data.length; o += 4) {
    const d = (Math.abs(a.data[o] - b.data[o]) + Math.abs(a.data[o + 1] - b.data[o + 1]) + Math.abs(a.data[o + 2] - b.data[o + 2])) / 3;
    sum += d;
    most = Math.max(most, d);
  }
  const mean = sum / (a.data.length / 4);
  console.log(`first complete frame with and without the parallel compile: mean |dRGB| ${mean.toFixed(3)}, most ${most.toFixed(1)}`);
  expect(mean).toBe(0);
});
