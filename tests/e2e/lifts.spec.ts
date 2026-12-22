import type { Page } from '@playwright/test';
import { PNG } from 'pngjs';
import type { CameraState } from '../../src/camera/mapCamera';
import { FADE_S } from '../../src/buildings/buildingView';
import { SLICE, WORKER_SILENCE_MS } from '../../src/lifts/liftView';
import { STEP_READS } from '../../src/lifts/profile';
import { PATCH_TILES_IN_FLIGHT } from '../../src/lifts/drawnGround';
import { advanceClock, cheapRaster, consoleErrors, expect, FULL, handClockBack, open, takeClock, test, virtualClock } from './helpers';

// The lifts (src/lifts): cables, pylons, moving carriers, stations and chalets; within their share of the frame budget.

const DEG = Math.PI / 180;
// Garmisch is an hour ahead of UTC in December.
const TEN = '2026-12-21T09:00:00Z';         // 10:00:00 in Garmisch
const TEN_10S = '2026-12-21T09:00:10Z';     // 10:00:10
const NIGHT = '2026-12-21T21:00:00Z';

/** The fixture gondola from (−200, 1200) to (760, −540), its middle seen across the line from 450 m. */
const FIXTURE_GONDOLA: CameraState = { tx: 280, tz: 330, distance: 450, azimuth: 299 * DEG, tilt: 18 * DEG };

async function look(page: Page, view: CameraState, time?: string): Promise<void> {
  await page.evaluate(({ v, t }) => {
    if (t) window.__garmisch.setTime(t);
    window.__garmisch.setCamera(v);
    return window.__garmisch.settle();
  }, { v: view, t: time });
}

const canvasShot = async (page: Page) => PNG.sync.read(await page.locator('canvas').screenshot());

/** Share of pixels that differ at all between two screenshots of the same size. */
function changed(a: PNG, b: PNG): number {
  expect([a.width, a.height]).toEqual([b.width, b.height]);
  let n = 0;
  for (let o = 0; o < a.data.length; o += 4) {
    if (a.data[o] !== b.data[o] || a.data[o + 1] !== b.data[o + 1] || a.data[o + 2] !== b.data[o + 2]) n++;
  }
  return n / (a.width * a.height);
}

/** What the lifts add to the renderer's own count of the frame (shadow pass included): shown minus hidden. */
async function added(page: Page): Promise<{ triangles: number; calls: number; parts: number }> {
  const shown = await page.evaluate(() => window.__garmisch.stats());
  await page.evaluate(() => window.__garmisch.showLifts(false));
  const hidden = await page.evaluate(() => window.__garmisch.stats());
  await page.evaluate(() => window.__garmisch.showLifts(true));
  return { triangles: shown.triangles - hidden.triangles, calls: shown.calls - hidden.calls, parts: shown.parts.lifts };
}

test('lifts are drawn and move', async ({ map: page }) => {
  await open(page, { still: '1', quality: 'medium', time: TEN }, { fixture: true });
  await look(page, FIXTURE_GONDOLA);
  if (process.env.LIFT_SHOTS) await page.screenshot({ path: `${process.env.LIFT_SHOTS}/fixture-gondola.png` });
  const s = await page.evaluate(() => window.__garmisch.liftStats());
  expect(s.carriersInView).toBeGreaterThanOrEqual(3);
  expect(s.modelsDrawn).toBeGreaterThan(5);
  const ten = await canvasShot(page);
  await look(page, FIXTURE_GONDOLA, TEN_10S);
  const later = await canvasShot(page);
  // The cabins have moved on 50 m along the line (and the sun a little): the pictures differ.
  expect(changed(ten, later)).toBeGreaterThan(0.0005);
  // Same time again: the same picture.
  await look(page, FIXTURE_GONDOLA, TEN);
  expect(changed(ten, await canvasShot(page))).toBe(0);
  expect(consoleErrors(page)).toEqual([]);
});

test('unmatched huts get a chalet, matched ones do not', async ({ map: page }) => {
  await open(page, { still: '1', quality: 'medium', time: TEN }, { fixture: true });
  const s = await page.evaluate(() => window.__garmisch.liftStats());
  // The Fixture Hut stands in a building (buildings/index.json matches it); the Fixture Restaurant has none.
  expect(s.chalets).toContain('poi:fixture-restaurant');
  expect(s.chalets).not.toContain('poi:fixture-hut');
  // The fixture's stations have no buildings: each gets a station.
  expect([...s.stations].sort()).toEqual(['station:fixture-chair-bottom', 'station:fixture-chair-top',
    'station:fixture-gondola-bottom', 'station:fixture-gondola-top']);
});

test.describe(() => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('carriers are not drawn in the overview, and the lifts there cost little', async ({ page }) => {
    await cheapRaster(page);
    await open(page, { still: '1', quality: 'low', time: TEN }, { fixture: true });
    await page.evaluate(() => window.__garmisch.flyTo('overview', false));
    await page.evaluate(() => window.__garmisch.settle());
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    expect(s.carriers).toBe(0);
    expect(s.animating).toBe(false);
  });
});

// Literal copy of the whole-frame budgets in the global constraints; the lifts' share is 8 % of the triangles.
const BUDGET = { low: { triangles: 420_000, calls: 70 }, medium: { triangles: 1_050_000, calls: 105 }, high: { triangles: 2_100_000, calls: 150 } } as const;
const LIFT_SHARE = 0.08;
const LIFT_CALLS = 10;

/**
 * Before the page loads: keeps the three.js scenes (through the devtools hook) and, for each array three.js hands to
 * the graphics chip in full (bufferData), the chip's buffer, so a test can read back what the chip holds.
 */
async function watchBuffers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __THREE_DEVTOOLS__: EventTarget; __scenes: { traverse(f: (o: unknown) => void): void }[];
      __bufOf: WeakMap<ArrayBufferView, WebGLBuffer | null> };
    const hook = new EventTarget();
    w.__THREE_DEVTOOLS__ = hook;
    w.__scenes = [];
    hook.addEventListener('observe', (e) => {
      const d = (e as CustomEvent).detail as { isScene?: boolean };
      if (d?.isScene) w.__scenes.push(d as unknown as (typeof w.__scenes)[number]);
    });
    w.__bufOf = new WeakMap();
    const P = WebGL2RenderingContext.prototype;
    const bound = new Map<number, WebGLBuffer | null>();
    const bind = P.bindBuffer;
    P.bindBuffer = function (target: number, buffer: WebGLBuffer | null) {
      bound.set(target, buffer);
      return bind.call(this, target, buffer);
    };
    const data = P.bufferData as (this: WebGL2RenderingContext, target: number, src: unknown, ...rest: unknown[]) => void;
    P.bufferData = function (this: WebGL2RenderingContext, target: number, src: unknown, ...rest: unknown[]) {
      if (src && ArrayBuffer.isView(src)) w.__bufOf.set(src, bound.get(target) ?? null);
      return data.call(this, target, src, ...rest);
    } as typeof P.bufferData;
  });
}

/**
 * For each mesh of the lifts (cables, models, carriers), each of its vertex attributes and its index: how many of its
 * values on the graphics chip differ from the page's own array (read back from the chip).
 */
async function buffersOff(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => {
    type Attr = { array: ArrayLike<number> & ArrayBufferView & { length: number; constructor: new (n: number) => ArrayLike<number> & ArrayBufferView } };
    type Mesh = { name: string; geometry: { attributes: Record<string, Attr>; index: Attr | null } };
    const w = window as unknown as { __scenes: { traverse(f: (o: unknown) => void): void }[]; __bufOf: WeakMap<ArrayBufferView, WebGLBuffer | null> };
    const gl = document.querySelector('canvas')!.getContext('webgl2')!;
    const vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null;
    gl.bindVertexArray(null);
    const out: Record<string, number> = {};
    const meshes: Mesh[] = [];
    for (const scene of w.__scenes) scene.traverse((o) => { if (/^lift-(cables|models|carriers)$/.test((o as Mesh).name)) meshes.push(o as Mesh); });
    for (const m of meshes) {
      const parts: [string, Attr, number][] = Object.entries(m.geometry.attributes).map(([k, a]) => [k, a, gl.ARRAY_BUFFER]);
      if (m.geometry.index) parts.push(['index', m.geometry.index, gl.ELEMENT_ARRAY_BUFFER]);
      for (const [k, a, target] of parts) {
        const buf = w.__bufOf.get(a.array);
        if (!buf) {
          out[`${m.name}.${k}`] = -1;
          continue;
        }
        const chip = new a.array.constructor(a.array.length);
        gl.bindBuffer(target, buf);
        gl.getBufferSubData(target, 0, chip);
        gl.bindBuffer(target, null);
        let off = 0;
        for (let i = 0; i < a.array.length; i++) if (chip[i] !== a.array[i]) off++;
        out[`${m.name}.${k}`] = off;
      }
    }
    gl.bindVertexArray(vao);
    return out;
  });
}

/** Refuses the lifts' worker: the page fits the lifts itself. */
async function noLiftWorker(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Real = window.Worker;
    window.Worker = function (url: string | URL, options?: WorkerOptions) {
      if (String(url).includes('liftWorker')) throw new Error('no worker here');
      return new Real(url, options);
    } as unknown as typeof Worker;
  });
}

test.describe('real map', () => {
  // Views of the real map: the camera presets, the Classic area close to its lifts, the Zugspitzplatt.
  const VIEWS: Record<string, CameraState | string> = {
    overview: 'overview', classic: 'classic', zugspitze: 'zugspitze', farchant: 'farchant',
    // Over the Kreuzeck: the Kandahar-Express, the Hexenkesselbahn, the Kreuzeckbahn and the Alpspitzbahn from 400 m.
    'kreuzeck-400m': { tx: 150, tz: 1700, distance: 400, azimuth: 300 * DEG, tilt: 25 * DEG },
    // The Zugspitzplatt's T-bars and chairlifts from 1200 m.
    'platt-1200m': { tx: -6000, tz: 7200, distance: 1200, azimuth: 250 * DEG, tilt: 25 * DEG },
  };
  for (const q of ['low', 'medium', 'high'] as const) {
    for (const [name, v] of Object.entries(VIEWS)) {
      test(`lifts within 8% of the budget: ${q} ${name}`, { tag: q === 'high' && (name === 'overview' || name === 'kreuzeck-400m') ? [] : FULL }, async ({ map: page }) => {
        await open(page, { still: '1', quality: q, time: TEN, ...(typeof v === 'string' ? { view: v } : {}) });
        if (typeof v !== 'string') await look(page, v);
        const a = await added(page);
        expect(a.triangles).toBeLessThanOrEqual(LIFT_SHARE * BUDGET[q].triangles);
        expect(a.calls).toBeLessThanOrEqual(LIFT_CALLS);
        // The view's own count follows the renderer's (its culling of models and carriers, in both passes, is an estimate
        // from bounding spheres: within 10 %).
        expect(Math.abs(a.parts - a.triangles)).toBeLessThanOrEqual(0.1 * Math.max(a.triangles, 1000));
        const s = await page.evaluate(() => window.__garmisch.stats());
        expect(s.triangles).toBeLessThanOrEqual(BUDGET[q].triangles);
        expect(s.calls).toBeLessThanOrEqual(BUDGET[q].calls);
        console.log(`lifts ${q} ${name}: ${a.triangles} triangles (${(100 * a.triangles / BUDGET[q].triangles).toFixed(1)} %), `
          + `${a.calls} calls; frame ${s.triangles} triangles, ${s.calls} calls`);
      });
    }
  }

  test('lifts are drawn and move on the real map; no chalet stands on a matched building', async ({ map: page }) => {
    await open(page, { still: '1', quality: 'medium', time: TEN });
    const v = VIEWS['kreuzeck-400m'] as CameraState;
    await look(page, v);
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    expect(s.carriersInView).toBeGreaterThan(5);
    // Kreuzalm and the Kreuzeckhaus have buildings of their own: no chalet; the Tillfussalm and the Gamsalmhütte have none.
    expect(s.chalets).not.toContain('poi:w36384372');
    expect(s.chalets).not.toContain('poi:w360293635');
    expect(s.chalets).toContain('poi:w26931930');
    expect(s.chalets).toContain('poi:w86112884');
    const ten = await canvasShot(page);
    await look(page, v, TEN_10S);
    expect(changed(ten, await canvasShot(page))).toBeGreaterThan(0.0005);
    expect(consoleErrors(page)).toEqual([]);
  });

  test('stations in their buildings: the cable comes in under the roof; a building near a hut takes its chalet', async ({ map: page }) => {
    await open(page, { still: '1', quality: 'medium', time: TEN });
    await look(page, VIEWS['kreuzeck-400m'] as CameraState);
    const s = await page.evaluate(() => window.__garmisch.liftStats());
    // Every matched station of a drawn lift is placed: in its building (most) or beside it (an operator's hut by an open
    // wheel). The Laber-Bergbahn's top station is the 44th: that lift is not drawn (its station over the limits).
    expect(s.fits.length).toBe(42);
    const inside = s.fits.filter((f) => f.inside);
    expect(inside.length).toBeGreaterThanOrEqual(30);
    // Where the station is in its building, the drawn cable enters it no higher than its top.
    for (const f of inside) expect(f.overTop, f.station).toBeLessThanOrEqual(0);
    // The Hausbergbahn's valley station and the Kreuzeckbahn's among them.
    expect(inside.map((f) => f.station)).toEqual(expect.arrayContaining(['station:n271150601', 'station:w36781976']));
    // The Panorama Gipfelrestaurant's point lies 30 m from the summit's buildings: no chalet; nor for a bar 18 m from a
    // building of 34 × 25 m.
    expect(s.crowded.sort()).toEqual(['poi:n357250496', 'poi:w726203690']);
    expect(s.chalets).not.toContain('poi:n357250496');
    expect(consoleErrors(page)).toEqual([]);
  });

  test.describe(() => {
    // Pages of their own: in parallel with the shared map page's tests (playwright.config.ts).
    test.describe.configure({ mode: 'parallel' });
    test('without the worker the page fits the lifts in slices, each of SLICE\'s steps and reads of the ground at most', async ({ page }) => {
      await cheapRaster(page);
      // The worker cannot be made: the page falls back to fitting the lifts itself.
      await page.addInitScript(() => {
        const Real = window.Worker;
        window.Worker = function (url: string | URL, options?: WorkerOptions) {
          if (String(url).includes('liftWorker')) throw new Error('no worker here');
          return new Real(url, options);
        } as unknown as typeof Worker;
      });
      await open(page, { still: '1', quality: 'medium', time: TEN });
      const s = await page.evaluate(() => window.__garmisch.liftStats());
      const b = s.build;
      console.log(`lifts fitted on the page in ${b.slices} slices (${b.steps} steps), all in ${b.ms.toFixed(0)} ms: at most ${b.maxSteps} steps `
        + `and ${b.maxReads} reads of the ground a slice, the longest ${b.maxSliceMs.toFixed(1)} ms; ${b.tasks} tasks, at most `
        + `${b.maxPieces} pieces in one, the longest ${b.maxTaskMs.toFixed(1)} ms (piece ${b.maxPieceMs.toFixed(1)} ms); its start ${b.startMs.toFixed(1)} ms`);
      expect(b.mode).toBe('slices');
      expect(b.fallback).toBe('refused');
      expect(b.slices).toBeGreaterThan(10);
      expect(b.maxSteps).toBeLessThanOrEqual(SLICE.steps);
      expect(b.maxReads).toBeLessThanOrEqual(SLICE.reads + STEP_READS);
      expect(b.maxPieces).toBeLessThanOrEqual(SLICE.pieces);
      expect(s.unfit.map((u) => u.lift)).toEqual(['lift:w176076149']);
      expect(b.lifts).toBe(b.of - 1);
    });

    // Three tests open the same page: the live loop at medium, the lifts' worker, live data off, the lifts' time TEN (the
    // first had no time: what it checks, the fit and its tasks, does not read the time of day). One page for the three,
    // each watching what it watched from the page's start (the animation frames, the terrain tiles fetched, the arrays
    // handed to the graphics chip: none touches what another watches), a step each.
    test('the lifts are fitted off the frame loop: the map draws meanwhile, and every lift is drawn in the end; the lifts ask for their terrain tiles only after the map\'s first complete frame, PATCH_TILES_IN_FLIGHT at a time, and no tile is fetched twice; in live mode every lift\'s ropes, models and carriers reach the graphics chip (worker)', async ({ page }) => {
      test.setTimeout(300_000);
      const errors: string[] = [];
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(e.message));
      // From the page's start, every animation frame: when the map drew its first frame and when the lifts were all in;
      // the frames it drew meanwhile, and the longest wait between two animation frames meanwhile (ms; wall-clock, for
      // the report only: this machine draws in software).
      await page.addInitScript(() => {
        const log = { first: -1, done: -1, rendersAtFirst: 0, rendersAtDone: 0, longest: 0 };
        (window as unknown as { __liftLog: typeof log }).__liftLog = log;
        let last = -1;
        const tick = () => {
          const now = performance.now();
          const g = (window as unknown as { __garmisch?: Window['__garmisch'] }).__garmisch;
          try {
            const renders = g ? g.stats().renders : 0;
            if (renders > 0 && log.first < 0) {
              log.first = now;
              log.rendersAtFirst = renders;
            }
            if (log.first >= 0 && log.done < 0) {
              if (last >= 0) log.longest = Math.max(log.longest, now - last);
              if (!g!.liftStats().pending) {
                log.done = now;
                log.rendersAtDone = renders;
              }
            }
          } catch {
            // Not ready yet.
          }
          last = now;
          if (log.done < 0) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      // From the page's start: every terrain tile fetched (when), and when the map was ready (its first complete frame).
      await page.addInitScript(() => {
        const log = { fetches: [] as { url: string; t: number }[], readyAt: -1 };
        (window as unknown as { __tileLog: typeof log }).__tileLog = log;
        const real = window.fetch.bind(window);
        window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input instanceof Request ? input.url : input);
          if (/\/terrain\/\d\/[-\d_]+\.bin$/.test(url)) log.fetches.push({ url, t: performance.now() });
          return real(input, init);
        }) as typeof window.fetch;
        const wait = () => {
          const g = (window as unknown as { __garmisch?: Window['__garmisch'] }).__garmisch;
          if (g) g.ready.then(() => { log.readyAt = performance.now(); }, () => {});
          else requestAnimationFrame(wait);
        };
        requestAnimationFrame(wait);
      });
      await watchBuffers(page);
      await page.goto(`/?${new URLSearchParams({ snow: 'baked', live: 'off', quality: 'medium', time: TEN })}`);
      await page.waitForFunction(() => window.__garmisch !== undefined);
      await page.evaluate(() => window.__garmisch.ready);
      await test.step('the lifts are fitted off the frame loop: the map draws meanwhile, and every lift is drawn in the end', async () => {
        await page.waitForFunction(() => (window as unknown as { __liftLog: { done: number } }).__liftLog.done >= 0, undefined, { timeout: 120_000 });
        const log = await page.evaluate(() => (window as unknown as { __liftLog: { first: number; done: number; rendersAtFirst: number; rendersAtDone: number; longest: number } }).__liftLog);
        const s = await page.evaluate(() => window.__garmisch.liftStats());
        const b = s.build;
        console.log(`lifts fitted in the ${b.mode} (${b.workerMs.toFixed(0)} ms there), all in ${b.ms.toFixed(0)} ms: its start ${b.startMs.toFixed(1)} ms, `
          + `${b.tasks} tasks on the page, at most ${b.maxPieces} pieces of work in one, the longest ${b.maxTaskMs.toFixed(1)} ms (piece `
          + `${b.maxPieceMs.toFixed(1)} ms); ${b.slices} slices of the fit on the page `
          + `(at most ${b.maxSteps} steps and ${b.maxReads} reads of the ground); the first frame at ${log.first.toFixed(0)} ms, the lifts all in at `
          + `${log.done.toFixed(0)} ms, ${log.rendersAtDone - log.rendersAtFirst} frames drawn between, the longest wait between animation frames `
          + `${log.longest.toFixed(0)} ms`);
        expect(log.first).toBeGreaterThanOrEqual(0);
        // Here the lifts come in after the map's first frame, a few between two frames (24 to 29 frames were drawn
        // meanwhile); that the first frame does not wait for them is the silent worker's test below.
        // The page's work for the lifts comes in bounded tasks: SLICE's pieces of work at most (a lift's models made, its
        // cables made, it added to the meshes), and none of the fit on the page (the worker does it).
        expect(b.mode).toBe('worker');
        expect(b.fallback).toBe('');
        expect(b.maxPieces).toBeLessThanOrEqual(SLICE.pieces);
        expect(b.slices).toBe(0);
        // Every lift drawn but the one over the limits: the Laber-Bergbahn (the map's edge cuts it, and its top station's
        // terminal would stand 28 m high).
        expect(s.unfit.map((u) => u.lift)).toEqual(['lift:w176076149']);
        expect(b.lifts).toBe(b.of - 1);
        expect(s.clipped.sort()).toEqual(['lift:w150432510', 'lift:w176076149', 'lift:w48479534']);
        expect(s.stations.length).toBeGreaterThan(30);
      });
      await test.step('the lifts ask for their terrain tiles only after the map\'s first complete frame, PATCH_TILES_IN_FLIGHT at a time, and no tile is fetched twice', async () => {
        await page.waitForFunction(() => !window.__garmisch.liftStats().pending, undefined, { timeout: 240_000, polling: 500 });
        const inAt = await page.evaluate(() => performance.now());
        const log = await page.evaluate(() => (window as unknown as { __tileLog: { fetches: { url: string; t: number }[]; readyAt: number } }).__tileLog);
        const counts = new Map<string, number>();
        for (const f of log.fetches) counts.set(f.url, (counts.get(f.url) ?? 0) + 1);
        const twice = [...counts].filter(([, n]) => n > 1).map(([u]) => u);
        const early = log.fetches.filter((f) => f.t < log.readyAt).length;
        console.log(`the map ready at ${log.readyAt.toFixed(0)} ms, the lifts all in by ${inAt.toFixed(0)} ms; ${log.fetches.length} terrain tiles `
          + `fetched, ${early} before the map was ready, ${twice.length} of them twice`);
        expect(log.readyAt).toBeGreaterThan(0);
        // No tile fetched twice: the lifts read the terrain's own (data/sharedTiles.ts).
        expect(twice).toEqual([]);
        const t = (await page.evaluate(() => window.__garmisch.liftStats())).build.tiles;
        console.log(`the lifts' tiles: ${t.tiles}, at most ${t.maxInFlight} at once, the first ${(t.firstAt - log.readyAt).toFixed(0)} ms after the map was ready`);
        expect(t.tiles).toBeGreaterThan(0);
        expect(t.firstAt).toBeGreaterThan(log.readyAt);
        expect(t.maxInFlight).toBeLessThanOrEqual(PATCH_TILES_IN_FLIGHT);
      });
      await test.step('in live mode every lift\'s ropes, models and carriers reach the graphics chip (worker)', async () => {
        await page.waitForFunction(() => !window.__garmisch.liftStats().pending, undefined, { timeout: 240_000, polling: 500 });
        await page.evaluate(() => window.__garmisch.frame());
        await page.evaluate(() => window.__garmisch.frame());
        const s = await page.evaluate(() => window.__garmisch.liftStats());
        expect(s.build.mode).toBe('worker');
        expect(s.build.lifts).toBe(s.build.of - 1);
        const off = await buffersOff(page);
        console.log(`live, worker: values on the chip that differ from the page's, by buffer: ${JSON.stringify(off)}`);
        expect(Object.keys(off).filter((k) => k.startsWith('lift-cables.')).sort()).toEqual(
          ['aCable', 'aNext', 'aPrev', 'aSide', 'index', 'position'].map((k) => `lift-cables.${k}`));
        expect(Object.keys(off).some((k) => k.startsWith('lift-models.'))).toBe(true);
        expect(Object.keys(off).some((k) => k.startsWith('lift-carriers.'))).toBe(true);
        expect(Object.entries(off).filter(([, n]) => n !== 0)).toEqual([]);
      });
      expect(errors).toEqual([]);
    });

    // In live mode the lifts arrive over many frames, several between two frames: every one of them must reach the
    // graphics chip (each lift's ropes are added to the uploaded buffers in place, appendCables). With the worker: above,
    // on the page the two tests before it share (its lifts come in after the first upload too, over some 25 frames, so
    // the appends in place are exercised there). Fitted on the page it is release only (FULL): the uploads are the same
    // code whoever fits the lifts (the page adds each fitted lift in tasks of SLICE's pieces either way), and the page's
    // fit stays in the gate in still mode (the slices test above) and in the live loop (the silent worker's test below).
    test('in live mode every lift\'s ropes, models and carriers reach the graphics chip (fitted on the page)', { tag: FULL }, async ({ page }) => {
      test.setTimeout(300_000);
      await watchBuffers(page);
      await noLiftWorker(page);
      await page.goto(`/?${new URLSearchParams({ snow: 'baked', live: 'off', quality: 'medium', time: TEN })}`);
      await page.waitForFunction(() => window.__garmisch !== undefined);
      await page.evaluate(() => window.__garmisch.ready);
      await page.waitForFunction(() => !window.__garmisch.liftStats().pending, undefined, { timeout: 240_000, polling: 500 });
      await page.evaluate(() => window.__garmisch.frame());
      await page.evaluate(() => window.__garmisch.frame());
      const s = await page.evaluate(() => window.__garmisch.liftStats());
      expect(s.build.mode).toBe('slices');
      expect(s.build.lifts).toBe(s.build.of - 1);
      const off = await buffersOff(page);
      console.log(`live, on the page: values on the chip that differ from the page's, by buffer: ${JSON.stringify(off)}`);
      expect(Object.keys(off).filter((k) => k.startsWith('lift-cables.')).sort()).toEqual(
        ['aCable', 'aNext', 'aPrev', 'aSide', 'index', 'position'].map((k) => `lift-cables.${k}`));
      expect(Object.keys(off).some((k) => k.startsWith('lift-models.'))).toBe(true);
      expect(Object.keys(off).some((k) => k.startsWith('lift-carriers.'))).toBe(true);
      expect(Object.entries(off).filter(([, n]) => n !== 0)).toEqual([]);
    });

    test('the map\'s frames do not wait for the lifts; a worker that never answers is given up on after WORKER_SILENCE_MS, and the page fits them', async ({ page }) => {
      await cheapRaster(page);
      test.setTimeout(360_000);
      await page.addInitScript(() => {
        const Real = window.Worker;
        window.Worker = function (url: string | URL, options?: WorkerOptions) {
          if (String(url).includes('liftWorker')) return { postMessage() {}, terminate() {}, onmessage: null, onerror: null } as unknown as Worker;
          return new Real(url, options);
        } as unknown as typeof Worker;
      });
      // Every animation frame: the frames the map has drawn while the lifts were not all in.
      await page.addInitScript(() => {
        const log = { early: 0 };
        (window as unknown as { __early: typeof log }).__early = log;
        const tick = () => {
          try {
            const g = window.__garmisch;
            if (g.liftStats().pending) log.early = g.stats().renders;
          } catch {
            // Not ready yet.
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await page.goto('/?snow=baked&live=off&quality=medium');
      await page.waitForFunction(() => window.__garmisch !== undefined);
      await page.evaluate(() => window.__garmisch.ready);
      // The page gives the worker up and fits the lifts itself: all in, and the loop goes to sleep.
      await page.waitForFunction(() => !window.__garmisch.liftStats().pending, undefined, { timeout: 300_000, polling: 1000 });
      const s = await page.evaluate(() => window.__garmisch.liftStats());
      const early = await page.evaluate(() => (window as unknown as { __early: { early: number } }).__early.early);
      console.log(`a silent worker: given up on after ${WORKER_SILENCE_MS} ms; the page fitted the lifts in ${s.build.slices} slices, all in `
        + `${s.build.ms.toFixed(0)} ms; ${early} frames drawn while the lifts were not all in`);
      // Frames came while the lifts did not.
      expect(early).toBeGreaterThan(0);
      expect(s.build.fallback).toBe('silent');
      expect(s.build.mode).toBe('slices');
      expect(s.build.lifts).toBe(s.build.of - 1);
      expect(s.build.ms).toBeGreaterThan(WORKER_SILENCE_MS);
    });
  });

});

test.describe(() => {
  // Pages of their own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('after 17:00 the lifts stand where 17:00 left them, until 08:00', async ({ page }) => {
    await open(page, { still: '1', quality: 'medium', time: '2026-12-21T16:00:00Z' }, { fixture: true });   // 17:00
    await look(page, FIXTURE_GONDOLA);
    const closing = (await page.evaluate(() => window.__garmisch.liftStats())).clock;
    const shot = await canvasShot(page);
    for (const t of [NIGHT, '2026-12-21T23:00:00Z', '2026-12-22T06:59:00Z']) {
      await look(page, FIXTURE_GONDOLA, t);
      expect((await page.evaluate(() => window.__garmisch.liftStats())).clock, t).toBe(closing);
    }
    // Back at 17:00: the same picture (the carriers are where they were).
    await look(page, FIXTURE_GONDOLA, '2026-12-21T16:00:00Z');
    expect(changed(shot, await canvasShot(page))).toBe(0);
    // From 08:00 the next day they move on.
    await look(page, FIXTURE_GONDOLA, '2026-12-22T07:00:10Z');
    expect((await page.evaluate(() => window.__garmisch.liftStats())).clock).toBe(closing + 10);
  });

  /** The Seilbahn Zugspitze: its summit station's building is in a chunk the overview does not load. */
  const SEILBAHN = 'lift:w547665876';
  /**
   * The Seilbahn's summit station and its upper cabin at 10:00 (450 m below it) seen from 2.5 km, as the zugspitze preset
   * looks: near enough that the cabin is drawn at device scale 1 (at the preset, 5 km off, it is drawn only at a phone's).
   */
  const SEILBAHN_TOP: CameraState = { tx: -6466, tz: 5717, distance: 2500, azimuth: 32 * DEG, tilt: 32 * DEG };

  /** The three cable cars that end at the Zugspitze's summit building: the Seilbahn, the Tiroler Zugspitzbahn, the Gletscherbahn. */
  const SUMMIT_LIFTS = [SEILBAHN, 'lift:w124074408', 'lift:w837978514'];

  /**
   * Per lift, points near its cables (on the chord of each span, near its ends, and at its pylons' tops), for taps: from
   * the page's own features.json.
   */
  async function cablePoints(page: Page, ids: string[]): Promise<Record<string, [number, number, number][]>> {
    return page.evaluate(async (ids) => {
      const f = await (await fetch('data/features.json')).json() as { lifts: { id: string; supports: { x: number; z: number; topY: number }[] }[] };
      const out: Record<string, [number, number, number][]> = {};
      for (const id of ids) {
        const s = f.lifts.find((l) => l.id === id)!.supports;
        const pts: [number, number, number][] = [];
        for (let i = 0; i + 1 < s.length; i++) {
          for (const t of [0.03, 0.06, 0.1, 0.9, 0.94, 0.97]) {
            pts.push([s[i].x + t * (s[i + 1].x - s[i].x), s[i].topY + t * (s[i + 1].topY - s[i].topY), s[i].z + t * (s[i + 1].z - s[i].z)]);
          }
        }
        for (const p of s.slice(1, -1)) pts.push([p.x, p.topY, p.z]);
        out[id] = pts;
      }
      return out;
    }, ids);
  }

  test('a cable waits for its station\'s building: after a jump to the Zugspitze its cables are held until the summit building is in', async ({ page }) => {
    await cheapRaster(page);
    test.setTimeout(600_000);
    // Far off first (the overview: the summit's building chunk is not in), then at once to the zugspitze preset.
    await open(page, { still: '1', quality: 'low', view: 'overview', time: TEN });
    const seilbahn = SEILBAHN;
    expect((await page.evaluate(() => window.__garmisch.liftStats())).unfit.map((u) => u.lift)).not.toContain(seilbahn);
    const seen = await page.evaluate(async (id) => {
      const g = window.__garmisch;
      const s = g.getCamera();
      void g.flyTo('zugspitze', false);
      let heldSeen = false;
      let heldFading = 0;
      // Every frame until it settles: the Seilbahn held while its summit building is not in, wholly (not drawn part way).
      for (let k = 0; k < 2000; k++) {
        await new Promise((r) => requestAnimationFrame(r));
        const l = g.liftStats();
        if (l.held.includes(id)) {
          heldSeen = true;
          if (l.fading.includes(id)) heldFading++;
        }
        if (k > 10 && !g.liftStats().held.includes(id) && !g.buildingStats().pending) break;
      }
      return { heldSeen, heldFading, moved: g.getCamera().tx !== s.tx };
    }, seilbahn);
    await page.evaluate(() => window.__garmisch.settle());
    expect(seen.moved).toBe(true);
    expect(seen.heldSeen, 'the Seilbahn\'s cables held while the summit building was on its way').toBe(true);
    expect(seen.heldFading, 'frames that drew the held Seilbahn\'s cables part way').toBe(0);
    // Settled: nothing held or fading, the cables and carriers drawn (still mode: at once).
    const st = await page.evaluate(() => window.__garmisch.liftStats());
    expect(st.held).toEqual([]);
    expect(st.fading).toEqual([]);
    expect(st.heldCarriers).toBe(0);
    expect(consoleErrors(page)).toEqual([]);
  });

  test('in the live loop a cable let go fades in over FADE_S, its carriers with it, as the buildings do', async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'one orientation is enough');
    // (Opening in the live loop waits for the map and the lifts: in software rendering, minutes.)
    test.setTimeout(1_200_000);
    // The app's clock in steps of STEP_MS whatever a frame of software rendering takes, so the fade is seen part way.
    const STEP_MS = 50;
    // Figures and picks only, unless pictures are asked for (LIFT_SHOTS): then every frame is drawn whole.
    if (!process.env.LIFT_SHOTS) await cheapRaster(page);
    await virtualClock(page);
    await open(page, { still: 'open', quality: 'low', view: 'overview', time: TEN });
    const points = await cablePoints(page, SUMMIT_LIFTS);
    /** Taps near the cables of the summit's lifts (all, or those held now) that pick the lift they are near. */
    const picks = (heldOnly: boolean) => page.evaluate(({ points, heldOnly }) => {
      const g = window.__garmisch;
      const held = g.liftStats().held;
      let n = 0;
      for (const [id, pts] of Object.entries(points)) {
        if (heldOnly && !held.includes(id)) continue;
        for (const [x, y, z] of pts) {
          const p = g.project(x, y, z);
          if (p.visible && g.pick(p.x, p.y)?.id === id) n++;
        }
      }
      return n;
    }, { points, heldOnly });
    await takeClock(page);
    await page.evaluate((c) => window.__garmisch.setCamera(c), SEILBAHN_TOP);
    const shots = process.env.LIFT_SHOTS;
    let pickedHeld = 0;
    let held = 0;
    let heldCarriers = 0;
    let heldFading = 0;
    const fadingFrames: number[] = [];
    for (let k = 0; ; k++) {
      await page.waitForTimeout(30);
      await advanceClock(page, STEP_MS);
      const l = await page.evaluate((id) => {
        const s = window.__garmisch.liftStats();
        return { held: s.held.includes(id), fading: s.fading.includes(id), heldCarriers: s.heldCarriers };
      }, SEILBAHN);
      if (l.held) {
        held++;
        heldCarriers = Math.max(heldCarriers, l.heldCarriers);
        if (l.fading) heldFading++;
        pickedHeld += await picks(true);
        if (shots && held === 1) await page.screenshot({ path: `${shots}/zugspitze-held.png` });
      }
      if (l.fading && !l.held) {
        fadingFrames.push(k);
        if (shots && (fadingFrames.length === 2 || fadingFrames.length === 5)) {
          await page.screenshot({ path: `${shots}/zugspitze-fade-${fadingFrames.length}.png` });
        }
      }
      if (held > 0 && !l.held && !l.fading) break;
      expect(k).toBeLessThan(3000);
    }
    if (shots) await page.screenshot({ path: `${shots}/zugspitze-fade-done.png` });
    console.log(`the Seilbahn held for ${held} frames (at most ${heldCarriers} carriers held with it), then fading in for ${fadingFrames.length} frames of ${STEP_MS} ms`);
    expect(held).toBeGreaterThan(0);
    // Held from the first frame, wholly: not drawn part way, its carriers in the view held back with it.
    expect(heldFading).toBe(0);
    expect(heldCarriers, 'carriers in the view held back with their cables').toBeGreaterThan(0);
    // A lift held is not picked; the same taps pick the summit's lifts once drawn.
    expect(pickedHeld, 'taps on a held lift\'s cables that picked it').toBe(0);
    expect(await picks(false), 'taps on the drawn summit lifts\' cables that pick them').toBeGreaterThan(0);
    // Released, it fades in frame by frame, over FADE_S: not in one frame.
    expect(fadingFrames.length).toBeGreaterThanOrEqual(Math.floor((FADE_S * 1000) / STEP_MS) - 2);
    expect(fadingFrames.length).toBeLessThanOrEqual(Math.ceil((FADE_S * 1000) / STEP_MS));
    expect(fadingFrames.every((f, i) => i === 0 || f === fadingFrames[i - 1] + 1), 'one fade, without a break').toBe(true);
    const st = await page.evaluate(() => window.__garmisch.liftStats());
    expect(st.heldCarriers).toBe(0);
    expect(st.carriersInView, 'the carriers drawn once their cables are').toBeGreaterThan(0);
    await handClockBack(page);
    expect(consoleErrors(page)).toEqual([]);
  });
});
