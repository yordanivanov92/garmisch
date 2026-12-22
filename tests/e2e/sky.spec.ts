import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { consoleErrors, open } from './helpers';

// Every test here has a page of its own: they run in parallel across the workers (playwright.config.ts). Not the shared
// map page: each sets a test sky and a test mode (setTestSky, skyDebug), which the shared page's reset does not undo.
// Tests that open the same page share it as steps of one test, each step starting from the clear sky and the test mode
// off (clearSky): the four cloud tests at low quality with sky=1, and "clear equals live=off" with the compile test.
// Every test reads pixels: no cheap raster.
test.describe.configure({ mode: 'parallel' });

// The live sky (src/live/skyLayer.ts, skyGlsl.ts) on the fixture map (tests/fixtures/makeFixtures.ts: a hill to 1800 m
// over a valley at about 1100 m), still mode, winter noon, with the sky layer's test skies (heights fit the fixture map
// and the real one alike): broken-low 1250-1650 m, overcast-mid 3300-3900 m, sea-of-fog to 1350 m; and summit-in-cloud
// (2300-3600 m) on the real map, whose ridges reach into it.
// Opacities are read in the sky's test mode 'opacity' at low quality (no post-processing): clouds and fog are drawn
// magenta at their opacity, without their shadows or light, so a pixel's green is (1 - opacity) times the clear one's.
// The pages that draw a test sky open with sky=1: the materials carry the sky's include from the start (as with live
// data on), so a test sky does not compile them again (src/live/skySwitch.ts; the last tests here are about that).

const NOON = '2026-12-21T11:15:00Z';
const DEG = Math.PI / 180;
/** The fixture's hill top, and the Kandahar piste's label point on its flank. */
const HILL = { x: 800, z: -600 };
const KANDAHAR = { x: 536.5, z: -184.2 };

type Cam = { tx: number; tz: number; distance: number; azimuth: number; tilt: number };

/** The canvas, with the controls over it masked (magenta: no green, so never read as cloud; see opacity) and the chips
 *  hidden: they lie over sky and ridges that are read. */
async function shot(page: Page): Promise<PNG> {
  return PNG.sync.read(await page.locator('canvas').screenshot({
    style: '#hud-chips { visibility: hidden; }', mask: [page.locator('.hud-corner'), page.locator('nav.presets')],
  }));
}

/** The masked controls, and MASK_MARGIN px round them (their shadows): unknown. */
const MASK_MARGIN = 12;
function masked(png: PNG): Uint8Array {
  const w = png.width, h = png.height;
  const m = new Uint8Array(w * h);
  for (let k = 0; k < m.length; k++) m[k] = png.data[k * 4] === 255 && png.data[k * 4 + 1] === 0 && png.data[k * 4 + 2] === 255 ? 1 : 0;
  // grown by the margin, across and then down
  const across = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!m[y * w + x]) continue;
    for (let d = Math.max(0, x - MASK_MARGIN); d <= Math.min(w - 1, x + MASK_MARGIN); d++) across[y * w + d] = 1;
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!across[y * w + x]) continue;
    for (let d = Math.max(0, y - MASK_MARGIN); d <= Math.min(h - 1, y + MASK_MARGIN); d++) out[d * w + x] = 1;
  }
  return out;
}

async function look(page: Page, cam: Cam): Promise<void> {
  await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, cam);
}

async function sky(page: Page, kind: 'clear' | 'broken-low' | 'overcast-mid' | 'sea-of-fog' | 'summit-in-cloud' | null): Promise<void> {
  await page.evaluate((k) => window.__garmisch.setTestSky(k), kind);
}

/** Where world (x, z), on the terrain as drawn, appears on screen. */
async function screenAt(page: Page, x: number, z: number): Promise<{ x: number; y: number; visible: boolean }> {
  return page.evaluate(([px, pz]) => {
    const g = window.__garmisch;
    return g.project(px, g.heightAt(px, pz), pz);
  }, [x, z]);
}

const lum = (png: PNG, k: number): number => 0.2126 * png.data[k * 4] + 0.7152 * png.data[k * 4 + 1] + 0.0722 * png.data[k * 4 + 2];

/** Per pixel, the opacity of the clouds and fog drawn magenta over `clear` (NaN where the clear picture is too dark to
 *  tell, and at the controls). */
function opacity(clear: PNG, cloudy: PNG): Float64Array {
  const out = new Float64Array(clear.width * clear.height);
  const ui = masked(clear);
  for (let k = 0; k < out.length; k++) {
    const g0 = clear.data[k * 4 + 1];
    out[k] = g0 < 24 || ui[k] ? NaN : Math.min(Math.max(1 - cloudy.data[k * 4 + 1] / g0, 0), 1);
  }
  return out;
}

/** The largest change of a between neighbouring pixels, per pixel (NaN where unknown). */
function jumps(a: Float64Array, w: number, h: number): number[] {
  const out: number[] = [];
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const k = y * w + x;
      const j = Math.max(Math.abs(a[k + 1] - a[k]), Math.abs(a[k + w] - a[k]));
      if (Number.isFinite(j)) out.push(j);
    }
  }
  return out.sort((p, q) => p - q);
}

const quantile = (sorted: number[], q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];

/** Michelson contrast of the luminance in a (2r + 1)² window: (p95 − p5) / (p95 + p5). */
function contrast(png: PNG, cx: number, cy: number, r: number): number {
  const v: number[] = [];
  for (let y = Math.round(cy) - r; y <= Math.round(cy) + r; y++) for (let x = Math.round(cx) - r; x <= Math.round(cx) + r; x++) v.push(lum(png, y * png.width + x));
  v.sort((p, q) => p - q);
  const lo = quantile(v, 0.05), hi = quantile(v, 0.95);
  return (hi - lo) / (hi + lo);
}

/** Clear equals live=off (on a page that opened without sky=1, at medium, its camera set: the compile test's below). */
async function clearEqualsOff(page: Page): Promise<void> {
  const off = await shot(page);
  const stats0 = await page.evaluate(() => window.__garmisch.stats());
  await sky(page, 'clear');
  const clear = await shot(page);
  const stats1 = await page.evaluate(() => window.__garmisch.stats());
  let changed = 0, most = 0;
  for (let k = 0; k < off.data.length; k += 4) {
    const d = Math.max(Math.abs(off.data[k] - clear.data[k]), Math.abs(off.data[k + 1] - clear.data[k + 1]), Math.abs(off.data[k + 2] - clear.data[k + 2]));
    most = Math.max(most, d);
    if (d > 0.05 * 255) changed++;
  }
  console.log(`clear vs live=off: ${changed} pixels changed, largest change ${most}; calls ${stats0.calls} / ${stats1.calls}`);
  // the visual baselines' threshold (visual.spec.ts LOOK)
  expect(changed / (off.width * off.height)).toBeLessThanOrEqual(0.003);
  expect(stats1.calls).toBe(stats0.calls);
  expect(await page.evaluate(() => window.__garmisch.skyLight())).toEqual({ sunScale: 1, grey: 0, haze: 1 });
  expect(consoleErrors(page)).toEqual([]);
}

/** Overcast from above: piste and lift pixels at the target stay readable. */
async function overcastFromAbove(page: Page): Promise<void> {
  // far above the deck (3300-3900 m), looking down at the Kandahar piste
  await look(page, { tx: KANDAHAR.x, tz: KANDAHAR.z, distance: 9000, azimuth: 200 * DEG, tilt: 50 * DEG });
  const at = await screenAt(page, KANDAHAR.x, KANDAHAR.z);
  // the chair lift's lower station, away from the target
  const lift = await page.evaluate(() => { const g = window.__garmisch; return g.project(300, g.heightAt(300, 900) + 10, 900); });
  expect(at.visible && lift.visible).toBe(true);
  const clear = await shot(page);
  await sky(page, 'overcast-mid');
  const cloudy = await shot(page);
  const c0 = contrast(clear, at.x, at.y, 24), c1 = contrast(cloudy, at.x, at.y, 24);
  const l0 = contrast(clear, lift.x, lift.y, 24), l1 = contrast(cloudy, lift.x, lift.y, 24);
  console.log(`piste at the target: contrast ${c0.toFixed(3)} clear, ${c1.toFixed(3)} overcast; lift station: ${l0.toFixed(3)} / ${l1.toFixed(3)}; `
    + `light ${JSON.stringify(await page.evaluate(() => window.__garmisch.skyLight()))}`);
  expect(c1).toBeGreaterThanOrEqual(0.6 * c0);
  // away from the target the deck is there, at most at its cap: the lift keeps a good part of its contrast
  expect(l1).toBeGreaterThanOrEqual(0.3 * l0);
  // the deck seen from above: never more than the cap anywhere, clear at the target, and really there round it
  await page.evaluate(() => window.__garmisch.skyDebug('opacity'));
  const q = opacity(clear, await shot(page));
  const w = clear.width;
  const finite = [...q].filter(Number.isFinite).sort((p, r) => p - r);
  const atTarget = q[Math.round(at.y) * w + Math.round(at.x)];
  console.log(`deck opacity from above: at the target ${atTarget.toFixed(3)}, median ${quantile(finite, 0.5).toFixed(3)}, most ${finite[finite.length - 1].toFixed(3)}`);
  expect(finite[finite.length - 1]).toBeLessThanOrEqual(0.55 + 0.02);
  expect(atTarget).toBeLessThan(0.05);
  expect(quantile(finite, 0.9)).toBeGreaterThan(0.3);
  expect(consoleErrors(page)).toEqual([]);
}

/** No hard line where a ridge meets a cloud. */
async function noHardLine(page: Page): Promise<void> {
  // the classic preset's distance (3.8 km), looking down on the hill, which rises through the broken deck (1250-1650 m)
  // to 1800 m; steep enough that no ridge stands in front of a cloud behind it (that edge is the ridge's own)
  await look(page, { tx: HILL.x, tz: HILL.z, distance: 3800, azimuth: 200 * DEG, tilt: 45 * DEG });
  const plain = await shot(page);
  await page.evaluate(() => window.__garmisch.skyDebug('opacity'));
  await sky(page, 'broken-low');
  const a = opacity(plain, await shot(page));
  const w = plain.width, h = plain.height;
  const top = await screenAt(page, HILL.x, HILL.z);
  const finite = [...a].filter(Number.isFinite).sort((p, q) => p - q);
  const j = jumps(a, w, h);
  console.log(`broken deck round the hill: opacity at the hill top ${a[Math.round(top.y) * w + Math.round(top.x)].toFixed(3)}, `
    + `90 % ${quantile(finite, 0.9).toFixed(3)}; neighbour jumps 99.9 % ${quantile(j, 0.999).toFixed(4)}, most ${j[j.length - 1].toFixed(4)}`);
  // the hill stands clear of the deck, which is there round it
  expect(a[Math.round(top.y) * w + Math.round(top.x)]).toBeLessThan(0.02);
  expect(quantile(finite, 0.9)).toBeGreaterThan(0.3);
  // every change of opacity, where the terrain meets a shell as at a cloud's edge, spans at least 8 px: no step between
  // any two neighbouring pixels is more than an eighth of the most a deck seen from above can show
  expect(j[j.length - 1]).toBeLessThanOrEqual(0.55 / 8);
  expect(consoleErrors(page)).toEqual([]);
}

/** Sea of fog: valley floor fogged, summits clear, soft top. */
async function seaOfFog(page: Page): Promise<void> {
  // under 3 km from the target: no clear window, the fog at its cap seen from above
  // looking along the line from the hill top down to the valley floor north-west of it
  const cam = { tx: 250, tz: -150, distance: 2800, azimuth: 218 * DEG, tilt: 45 * DEG };
  await look(page, cam);
  const plain = await shot(page);
  await page.evaluate(() => window.__garmisch.skyDebug('opacity'));
  await sky(page, 'sea-of-fog');
  const a = opacity(plain, await shot(page));
  const w = plain.width;
  const valley = await screenAt(page, -300, 300);
  const summit = await screenAt(page, HILL.x, HILL.z);
  expect(valley.visible && summit.visible).toBe(true);
  const at = (p: { x: number; y: number }): number => a[Math.round(p.y) * w + Math.round(p.x)];
  // along the line from the valley floor to the summit: from fogged to clear, softly
  const n = Math.ceil(Math.hypot(summit.x - valley.x, summit.y - valley.y));
  const line: number[] = [];
  for (let s = 0; s <= n; s++) line.push(at({ x: valley.x + ((summit.x - valley.x) * s) / n, y: valley.y + ((summit.y - valley.y) * s) / n }));
  const between = line.filter((v) => v > 0.05 && v < 0.35).length;
  let step = 0;
  for (let s = 1; s < line.length; s++) if (Number.isFinite(line[s]) && Number.isFinite(line[s - 1])) step = Math.max(step, Math.abs(line[s] - line[s - 1]));
  console.log(`sea of fog: valley floor ${at(valley).toFixed(3)}, summit ${at(summit).toFixed(3)}; the top spans ${between} px, `
    + `largest step ${step.toFixed(4)}`);
  expect(at(valley)).toBeGreaterThan(0.4);
  expect(at(valley)).toBeLessThanOrEqual(0.57);
  expect(at(summit)).toBeLessThan(0.02);
  expect(between).toBeGreaterThanOrEqual(8);
  expect(step).toBeLessThanOrEqual(0.55 / 8);
  expect(consoleErrors(page)).toEqual([]);
}

test('summit in cloud: its base meets the ridges softly, never in a line', async ({ page }) => {
  // the real map's farchant view (both orientations): from low over the valley, the summit layer (2300-3600 m, the
  // summit's 80 m visibility) lies on the Wetterstein ridges behind; seen from below its base, at 15-20 km
  test.setTimeout(300_000);
  await open(page, { still: '1', sky: '1', quality: 'low', time: NOON, view: 'farchant' });
  const plain = await shot(page);
  await page.evaluate(() => window.__garmisch.skyDebug('opacity'));
  await sky(page, 'summit-in-cloud');
  const a = opacity(plain, await shot(page));
  const w = plain.width, h = plain.height;
  // Up each column from the bottom, through the cloud's base: from the last pixel clear of it (opacity 0.05 at most)
  // to where it is well there (0.2; above that the ridges' own outlines inside the cloud begin). Every step between
  // neighbouring pixels, the first one into the cloud included (a hard base jumps from clear to full in it), is at most
  // an eighth of the most the cloud can show from below (1): no line.
  let columns = 0, most = 0;
  for (let x = 0; x < w; x += 4) {
    const at = (yy: number): number => a[yy * w + x];
    let y = h - 1;
    while (y > 0 && !(at(y) > 0.05)) y--;
    if (y <= 0) continue;
    // the step into the cloud, from the clear pixel below
    let step = y + 1 < h && Number.isFinite(at(y + 1)) ? Math.abs(at(y) - at(y + 1)) : 0;
    while (y > 0 && Number.isFinite(at(y - 1)) && at(y) < 0.2) {
      step = Math.max(step, Math.abs(at(y - 1) - at(y)));
      y--;
    }
    if (!(at(y) >= 0.2)) continue;
    columns++;
    most = Math.max(most, step);
  }
  console.log(`summit in cloud (${page.viewportSize()?.width}x${page.viewportSize()?.height}): ${columns} columns reach the cloud; `
    + `largest step in its base ${most.toFixed(4)}`);
  expect(columns).toBeGreaterThan(20);
  expect(most).toBeLessThanOrEqual(1 / 8);
  expect(consoleErrors(page)).toEqual([]);
});

/** Cloud shadows move with the drift and never exceed 60 %. */
async function cloudShadows(page: Page): Promise<void> {
  await look(page, { tx: HILL.x, tz: HILL.z, distance: 3800, azimuth: 200 * DEG, tilt: 45 * DEG });
  await page.evaluate(() => window.__garmisch.skyDebug('shadow'));
  await sky(page, 'broken-low');
  /** The share of direct light left, per pixel of the terrain (grey pixels), NaN elsewhere. */
  const left = async (): Promise<{ v: Float64Array; w: number; h: number }> => {
    const png = await shot(page);
    const v = new Float64Array(png.width * png.height);
    for (let k = 0; k < v.length; k++) {
      const r = png.data[k * 4], g = png.data[k * 4 + 1], b = png.data[k * 4 + 2];
      v[k] = Math.max(Math.abs(r - g), Math.abs(g - b)) <= 2 ? g / 255 : NaN;
    }
    return { v, w: png.width, h: png.height };
  };
  const t0 = await left();
  const known = [...t0.v].filter(Number.isFinite);
  const least = known.reduce((m, v) => Math.min(m, v), 1);
  const shaded = known.filter((v) => v < 0.85).length / known.length;
  // 20 s later the drift (about 4 m/s at the deck's height) has moved the shadows on
  await page.evaluate(() => window.__garmisch.setTime('2026-12-21T11:15:20Z'));
  await page.evaluate(() => window.__garmisch.frame());
  const t1 = await left();
  const diff = (dx: number, dy: number): number => {
    let s = 0, n = 0;
    for (let y = 60; y < t0.h - 60; y += 2) {
      for (let x = 60; x < t0.w - 60; x += 2) {
        const p = t0.v[y * t0.w + x], q = t1.v[(y + dy) * t0.w + x + dx];
        if (Number.isFinite(p) && Number.isFinite(q)) { s += Math.abs(p - q); n++; }
      }
    }
    return s / n;
  };
  let best = { dx: 0, dy: 0, d: diff(0, 0) };
  const still = best.d;
  for (let dy = -40; dy <= 40; dy++) for (let dx = -40; dx <= 40; dx++) {
    const d = diff(dx, dy);
    if (d < best.d) best = { dx, dy, d };
  }
  console.log(`cloud shadow: least light left ${least.toFixed(3)}, ${(100 * shaded).toFixed(1)} % of the ground shaded; `
    + `20 s later: unmoved ${still.toFixed(4)}, best match moved (${best.dx}, ${best.dy}) px at ${best.d.toFixed(4)}`);
  expect(least).toBeGreaterThanOrEqual(0.4 - 1.5 / 255);
  expect(shaded).toBeGreaterThan(0.05);
  expect(still).toBeGreaterThan(0.005);
  expect(Math.hypot(best.dx, best.dy)).toBeGreaterThan(2);
  // one shift for the whole picture: nearer ground moves more pixels than farther, so the match is not exact
  expect(best.d).toBeLessThan(0.6 * still);
  expect(consoleErrors(page)).toEqual([]);
}

/** The clear sky and the test modes off, as the page opened: where each of the cloud tests below starts. */
async function clearSky(page: Page): Promise<void> {
  await sky(page, null);
  await page.evaluate(() => window.__garmisch.skyDebug(null));
  expect(await page.evaluate(() => window.__garmisch.skyLight())).toEqual({ sunScale: 1, grey: 0, haze: 1 });
}

// The four cloud tests on the fixture map at low quality open the same page: one page for all four, a step each. The
// cloud shadows' step moves the time on, so it comes last; each step sets its own camera.
test('the clouds on the fixture map: overcast from above, a ridge in a cloud, the sea of fog, the cloud shadows', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  test.setTimeout(400_000);
  await open(page, { still: '1', sky: '1', quality: 'low', time: NOON }, { fixture: true });
  for (const [title, step] of [
    ['overcast from above: piste and lift pixels at the target stay readable', overcastFromAbove],
    ['no hard line where a ridge meets a cloud', noHardLine],
    ['sea of fog: valley floor fogged, summits clear, soft top', seaOfFog],
    ['cloud shadows move with the drift and never exceed 60 %', cloudShadows],
  ] as const) {
    await test.step(title, async () => {
      await clearSky(page);
      await step(page);
    });
  }
});

// The live sky's include is in the map's materials from the start where a sky is likely: live data on, or a page that
// asks for it (sky=1, as the tests above do, so that none compiles the map's programs twice). Elsewhere it comes in when
// a sky or rain first does (src/live/skySwitch.ts): its programs are compiled off the frames first, the switch is made
// in one frame once they are in, and it stays for the page's life.

test('with live data on, the first sky and rain make no second set of programs: those fbee24e made', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  // live=fixture: the live client on, from the recorded data; the test sky and rain stand in for the first weather. The
  // recorded data (the live runtime's fixture chunk) is held until they are counted, so that nothing it draws is made
  // first: it came in during the opening, and what it drew by the first count varied from run to run (the figures'
  // program in most runs, 24 at open; the live weather's too in about one run in three, at c331f33 as well: 25).
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  let routed = false;
  await page.route(/\/assets\/fixture-[\w-]+\.js$/, async (route) => { routed = true; await held; await route.fallback(); });
  await open(page, { still: '1', quality: 'medium', live: 'fixture', time: NOON }, { fixture: true });
  await look(page, { tx: 300, tz: -200, distance: 4500, azimuth: 200 * DEG, tilt: 35 * DEG });
  const stats = () => page.evaluate(() => window.__garmisch.stats());
  const s0 = await stats();
  await sky(page, 'overcast-mid');
  await page.evaluate(() => window.__garmisch.setTestRain('rain-east'));
  const s1 = await stats();
  release();
  console.log(`programs at open ${s0.programs}, with the sky and rain ${s1.programs}`);
  // fbee24e made 25 and then 27 on this page (.cache/perf/livecount.mjs), the live figures' program among them: one
  // fewer here, the lifts' caster that was made twice (phase-1 report, fix 10), and one fewer for the figures, whose data
  // is held; three fewer since the batched meshes have their instance colours from the start (livecount.mjs, 24 -> 21
  // with the figures: the buildings' colour and caster programs were each made once without them, and the carriers'
  // colour program now shares the static models'); the sky and rain add only their own two, as there
  // (The chunk was held: the route's pattern is the bundler's name for it, and matching nothing it would hold nothing.)
  expect(routed, 'the recorded data\'s chunk was asked for, and held').toBe(true);
  expect(s0.programs).toBe(20);
  expect(s1.programs).toBe(s0.programs + 2);
  expect(consoleErrors(page)).toEqual([]);
});

// "Clear equals live=off" opens the same page as the compile test and comes first on it: the clear sky is no sky to
// draw, so the include has not come yet when the compile test's first sky does (no program was made for the clear sky).
test('clear equals live=off; a sky or rain that comes compiles no program in a frame, nor does one that goes and comes back', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  // medium: the post chain draws the scene into a target of its own, which the programs are compiled for
  await open(page, { still: '1', quality: 'medium', time: NOON }, { fixture: true });
  await look(page, { tx: 300, tz: -200, distance: 4500, azimuth: 200 * DEG, tilt: 35 * DEG });
  const stats = () => page.evaluate(() => window.__garmisch.stats());
  const opened = await stats();
  await test.step('clear equals live=off', () => clearEqualsOff(page));
  await sky(page, null);
  const s0 = await stats();
  expect(s0.programs, 'programs made for the clear sky').toBe(opened.programs);
  await sky(page, 'overcast-mid');
  const s1 = await stats();
  await page.evaluate(() => window.__garmisch.setTestRain('rain-east'));
  const s2 = await stats();
  await sky(page, null);
  await page.evaluate(() => window.__garmisch.setTestRain(null));
  await page.evaluate(() => window.__garmisch.frame());
  const s3 = await stats();
  await sky(page, 'broken-low');
  await page.evaluate(() => window.__garmisch.frame());
  const s4 = await stats();
  console.log(`programs ${[s0, s1, s2, s3, s4].map((s) => s.programs).join(' / ')}; made in a frame ${[s0, s1, s2, s3, s4].map((s) => s.frameLinks).join(' / ')}`);
  // the sky's programs were made when it came, none of them in a frame
  expect(s1.programs).toBeGreaterThan(s0.programs);
  for (const s of [s1, s2, s3, s4]) expect(s.frameLinks).toBe(s0.frameLinks);
  // going and coming back make none: the include stays once it has come
  expect(s3.programs).toBe(s2.programs);
  expect(s4.programs).toBe(s3.programs);
  expect(consoleErrors(page)).toEqual([]);
});

test('the first frame drawn once a sky comes shows it whole', async ({ page }, info) => {
  test.skip(info.project.name !== 'portrait', 'one orientation is enough');
  await open(page, { still: '1', quality: 'low', time: NOON }, { fixture: true });
  await look(page, { tx: HILL.x, tz: HILL.z, distance: 3800, azimuth: 200 * DEG, tilt: 45 * DEG });
  const renders = async () => (await page.evaluate(() => window.__garmisch.stats())).renders;
  const clear = await shot(page);
  const r0 = await renders();
  await sky(page, 'broken-low');
  const r1 = await renders();
  const first = await shot(page);
  await page.evaluate(() => window.__garmisch.frame());
  const later = await shot(page);
  const changed = (a: PNG, b: PNG, by: number): number => {
    let n = 0;
    for (let k = 0; k < a.data.length; k += 4) {
      const d = Math.max(Math.abs(a.data[k] - b.data[k]), Math.abs(a.data[k + 1] - b.data[k + 1]), Math.abs(a.data[k + 2] - b.data[k + 2]));
      if (d > by) n++;
    }
    return n / (a.width * a.height);
  };
  const shown = changed(clear, first, 0.05 * 255), after = changed(first, later, 0.05 * 255);
  console.log(`frames drawn for the sky ${r1 - r0}; changed by it ${(100 * shown).toFixed(1)} %; by the next frame ${(100 * after).toFixed(2)} %`);
  // one frame drawn: none without the sky while its programs compiled; it shows the clouds, and the next frame adds
  // nothing (the visual baselines' threshold, visual.spec.ts LOOK)
  expect(r1 - r0).toBe(1);
  expect(shown).toBeGreaterThan(0.05);
  expect(after).toBeLessThanOrEqual(0.003);
  expect(consoleErrors(page)).toEqual([]);
});
