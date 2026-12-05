import { test, type Page } from '@playwright/test';
import { hf } from '../unit/terrain';
import { open } from './helpers';

// Review screenshots at medium quality and a fixed winter noon: the four presets, plus close views
// of the forest. The config only collects this file when REVIEW_DIR is set, for example:
// REVIEW_DIR=.cache/review/task-7 npx playwright test review --trace off
const dir = process.env.REVIEW_DIR!;
const TIME = '2026-12-21T12:30:00Z';

for (const view of ['overview', 'classic', 'zugspitze', 'farchant']) {
  test(`review screenshot ${view}`, async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: TIME, view });
    await page.screenshot({ path: `${dir}/${view}-${info.project.name}.png` });
  });
}

test('review screenshot night-classic', async ({ page }, info) => {
  await open(page, { still: '1', quality: 'medium', time: '2026-12-21T21:00:00Z', view: 'classic' });
  await page.screenshot({ path: `${dir}/night-classic-${info.project.name}.png` });
});

const DEG = Math.PI / 180;
/**
 * Forest views: a wooded north-west slope above Garmisch (in shade at noon) seen uphill from 700 m
 * and 1500 m; a sunlit wooded south slope west of town from 900 m and from 6 km, where the trees
 * thin out into the canopy tint; and the tree line on the Kreuzeck flank.
 */
const CLOSE = {
  'forest-700m': { lat: 47.461, lon: 11.0534, distance: 700, azimuthDeg: 136, tiltDeg: 25 },
  'forest-1500m': { lat: 47.461, lon: 11.0534, distance: 1500, azimuthDeg: 136, tiltDeg: 30 },
  'forest-sun-900m': { lat: 47.4934, lon: 11.0295, distance: 900, azimuthDeg: 354, tiltDeg: 26 },
  'forest-sun-6km': { lat: 47.4934, lon: 11.0295, distance: 6000, azimuthDeg: 354, tiltDeg: 32 },
  'treeline': { lat: 47.4475, lon: 11.0623, distance: 1200, azimuthDeg: 215, tiltDeg: 22 },
  // Terrain close up: the Alpspitze summit from 600 m, the Zugspitze summit ridge, the Kreuzeck and Hausberg slopes.
  'alpspitze-600m': { lat: 47.42934, lon: 11.04764, distance: 600, azimuthDeg: 200, tiltDeg: 30 },
  'zugspitze-ridge': { lat: 47.42122, lon: 10.98632, distance: 1200, azimuthDeg: 75, tiltDeg: 22 },
  'kreuzeck-1500m': { lat: 47.455, lon: 11.07, distance: 1500, azimuthDeg: 200, tiltDeg: 25 },
};

for (const [name, v] of Object.entries(CLOSE)) {
  test(`review screenshot ${name}`, async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: TIME });
    const t = hf.proj.toWorld(v.lat, v.lon);
    const s = { tx: t.x, tz: t.z, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
    await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
    await page.screenshot({ path: `${dir}/${name}-${info.project.name}.png` });
  });
}

/**
 * The map's edge, where free navigation can take you: looking across the west edge and along the
 * south edge (through the mountains), each from inside the map and from outside it. In world
 * metres from the map's centre; x is east and z is south.
 */
const hx = hf.proj.sizeX / 2;
const hz = hf.proj.sizeZ / 2;
const EDGE = {
  'edge-across-inside': { tx: -hx + 300, tz: hz * 0.5, distance: 4000, azimuthDeg: 270, tiltDeg: 30 },
  'edge-across-outside': { tx: -hx + 200, tz: hz * 0.4, distance: 8000, azimuthDeg: 90, tiltDeg: 14 },
  'edge-along-inside': { tx: -hx * 0.3, tz: hz - 600, distance: 5000, azimuthDeg: 260, tiltDeg: 25 },
  'edge-along-outside': { tx: -hx + 2000, tz: hz - 300, distance: 9000, azimuthDeg: 80, tiltDeg: 20 },
};

for (const [name, v] of Object.entries(EDGE)) {
  test(`review screenshot ${name}`, async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: TIME });
    const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
    await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
    await page.screenshot({ path: `${dir}/${name}-${info.project.name}.png` });
  });
}

// The controls at twice the pixel density, as on a phone: the HUD over a sunny valley, over snow
// at dusk and at night; the settings sheet open; diagnostics on.
test.describe('controls', () => {
  test.use({ deviceScaleFactor: 2 });
  const settle = (page: import('@playwright/test').Page) =>
    page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));

  const HUD: Record<string, Record<string, string>> = {
    'hud': { view: 'classic', time: TIME },
    'hud-snow': { view: 'zugspitze', time: TIME },
    'hud-night': { view: 'classic', time: '2026-12-21T21:00:00Z' },
    // Dusk either side of the sun-to-moon hand-over at -2 degrees: -1.3 and -2.7 degrees.
    'hud-dusk': { view: 'classic', time: '2026-12-21T15:30:00Z' },
    'hud-dusk-moon': { view: 'classic', time: '2026-12-21T15:40:00Z' },
  };
  for (const [name, params] of Object.entries(HUD)) {
    test(`review screenshot ${name}`, async ({ page }, info) => {
      await open(page, { still: '1', quality: 'medium', ...params });
      await page.screenshot({ path: `${dir}/${name}-${info.project.name}.png` });
    });
  }

  test('review screenshot settings', async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: TIME, view: 'classic' });
    await page.locator('#open-settings').click();
    await settle(page);
    await page.screenshot({ path: `${dir}/settings-${info.project.name}.png` });
  });

  test('review screenshot settings credits', async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: TIME, view: 'classic' });
    await page.locator('#open-settings').click();
    await settle(page);
    await page.locator('#settings .credits').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${dir}/settings-credits-${info.project.name}.png` });
  });

  test('review screenshot diagnostics', async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: TIME, view: 'classic', diag: '1' });
    await page.evaluate(() => window.__garmisch.frame());
    await page.waitForTimeout(600); // the overlay refreshes twice a second
    await page.screenshot({ path: `${dir}/diagnostics-${info.project.name}.png` });
  });
});

// The overview as a phone draws it: 2.625 device pixels per CSS pixel.
test.describe('phone density', () => {
  test.use({ deviceScaleFactor: 2.625 });
  test('review screenshot overview at device scale 2.625', async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: TIME, view: 'overview' });
    await page.screenshot({ path: `${dir}/overview-dsf2.625-${info.project.name}.png` });
  });
});

// Buildings (task 7) at twice the pixel density, as on a phone: Garmisch from 1500 m at noon, at a low sun and at
// night (portrait and landscape), Partenkirchen close by day and night, Farchant, the Zugspitze summit station, the
// Schneefernerhaus, the Hausberg and Kreuzeck valley stations and the Reintalangerhütte, the overview with the towns far
// away, and the hand-over between the levels from two camera positions 40 m apart. In world metres (x east, z south).
// Then, in the live loop on a paused clock: a turn towards Partenkirchen as five frames 0.2 s apart, a zoom into it from
// 3 km to 400 m as five frames 0.3 s apart, and the first three frames after a 10 s rest, as the view moves on and new
// cells arrive; and a slow pan across the hand-over ring as five frames 0.1 s apart, then settled.
test.describe('buildings', () => {
  test.use({ deviceScaleFactor: 2 });
  const NIGHT = '2026-12-21T21:00:00Z';
  const LOW_SUN = '2026-12-21T14:15:00Z';
  type View = { tx: number; tz: number; distance: number; azimuthDeg: number; tiltDeg: number; time?: string };
  const GARMISCH: View = { tx: 800, tz: -2100, distance: 1500, azimuthDeg: 200, tiltDeg: 35 };
  const PARTENKIRCHEN: View = { tx: 2800, tz: -2350, distance: 400, azimuthDeg: 160, tiltDeg: 30 };
  const VIEWS: Record<string, View> = {
    'buildings-garmisch-1500': GARMISCH,
    'buildings-garmisch-1500-low-sun': { ...GARMISCH, time: LOW_SUN },
    'buildings-garmisch-1500-night': { ...GARMISCH, time: NIGHT },
    'buildings-partenkirchen-400': PARTENKIRCHEN,
    'buildings-partenkirchen-400-night': { ...PARTENKIRCHEN, time: NIGHT },
    'buildings-farchant-800': { tx: 2720, tz: -6560, distance: 800, azimuthDeg: 200, tiltDeg: 30 },
    'buildings-zugspitze-station': { tx: -6497, tz: 5928, distance: 450, azimuthDeg: 30, tiltDeg: 25 },
    'buildings-schneefernerhaus': { tx: -6910, tz: 6550, distance: 500, azimuthDeg: 340, tiltDeg: 25 },
    'buildings-hausberg-station': { tx: 1568, tz: -1032, distance: 350, azimuthDeg: 160, tiltDeg: 30 },
    'buildings-kreuzeck-station': { tx: -736, tz: 171, distance: 350, azimuthDeg: 160, tiltDeg: 30 },
    'buildings-hut': { tx: -2652, tz: 7584, distance: 250, azimuthDeg: 160, tiltDeg: 30 },
    'buildings-handover-a': { tx: 800, tz: -2100, distance: 1100, azimuthDeg: 20, tiltDeg: 22 },
    'buildings-handover-b': { tx: 800, tz: -2140, distance: 1100, azimuthDeg: 20, tiltDeg: 22 },
  };
  const LANDSCAPE = ['buildings-garmisch-1500', 'buildings-garmisch-1500-low-sun', 'buildings-garmisch-1500-night'];
  const state = (v: View) => ({ tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG });
  for (const [name, v] of Object.entries(VIEWS)) {
    test(`review screenshot ${name}`, async ({ page }, info) => {
      test.skip(info.project.name === 'landscape' && !LANDSCAPE.includes(name), 'portrait, and Garmisch in landscape');
      await open(page, { still: '1', quality: 'medium', time: v.time ?? TIME });
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, state(v));
      await page.screenshot({ path: `${dir}/${name}-${info.project.name}.png` });
    });
  }
  test('review screenshot buildings-overview', async ({ page }, info) => {
    test.skip(info.project.name === 'landscape', 'portrait');
    await open(page, { still: '1', quality: 'medium', time: TIME, view: 'overview' });
    await page.screenshot({ path: `${dir}/buildings-overview-${info.project.name}.png` });
  });

  /** The live loop on the page's own clock, paused: it runs only as runFor steps it. */
  async function live(page: Page, v: View): Promise<void> {
    await page.clock.install();
    await open(page, { quality: 'medium', time: TIME });
    await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, state(v));
    // Settled: nothing on its way, no fade, no ease (20 frames without a render).
    for (let quiet = 0, k = 0; quiet < 20 && k < 2000; k++) {
      const before = await page.evaluate(() => window.__garmisch.stats().renders);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      quiet = (await page.evaluate(() => window.__garmisch.stats().renders)) === before ? quiet + 1 : 0;
    }
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  }

  test('review screenshot buildings-turn', async ({ page }, info) => {
    test.skip(info.project.name === 'landscape', 'portrait');
    test.setTimeout(300_000);
    // Partenkirchen from 400 m facing north-east (the full ranges), turned north towards the town at 45° a second:
    // five frames 0.2 s apart, each with the ranges drawn.
    const v: View = { tx: 2800, tz: -2350, distance: 400, azimuthDeg: 45, tiltDeg: 15 };
    await live(page, v);
    for (let k = 0; k <= 24; k++) {
      if (k > 0) {
        await page.evaluate((a) => window.__garmisch.setCamera({ azimuth: a }), (45 - 45 * Math.min(1, k / 30)) * DEG);
        await page.clock.runFor(1000 / 30);
      }
      if (k % 6 === 0) {
        const b = await page.evaluate(() => window.__garmisch.buildingStats());
        console.log(`TURN ${(k / 30).toFixed(1)} s: heading ${(45 - 45 * Math.min(1, k / 30)).toFixed(0)}°, near ${b.nowNear.toFixed(0)} → `
          + `${b.near.toFixed(0)} m, far ${b.nowFar.toFixed(0)} → ${b.far.toFixed(0)} m, move ${b.ease.toFixed(2)}, buildings fading ${b.fading}`);
        await page.screenshot({ path: `${dir}/buildings-turn-${k / 6}-${info.project.name}.png` });
      }
    }
  });

  test('review screenshot buildings-zoom', async ({ page }, info) => {
    test.skip(info.project.name === 'landscape', 'portrait');
    test.setTimeout(300_000);
    // Into Partenkirchen from 3 km to 400 m over 1.2 s: five frames 0.3 s apart, each with the ranges drawn.
    const v: View = { tx: 2800, tz: -2350, distance: 3000, azimuthDeg: 160, tiltDeg: 30 };
    await live(page, v);
    for (let k = 0; k <= 36; k++) {
      if (k > 0) {
        await page.evaluate((d) => window.__garmisch.setCamera({ distance: d }), 3000 * (400 / 3000) ** (k / 36));
        await page.clock.runFor(1000 / 30);
      }
      if (k % 9 === 0) {
        const b = await page.evaluate(() => window.__garmisch.buildingStats());
        console.log(`ZOOM ${(k / 30).toFixed(1)} s: ${(3000 * (400 / 3000) ** (k / 36)).toFixed(0)} m, near ${b.nowNear.toFixed(0)} → `
          + `${b.near.toFixed(0)} m, far ${b.nowFar.toFixed(0)} → ${b.far.toFixed(0)} m, move ${b.ease.toFixed(2)}, buildings fading ${b.fading}`);
        await page.screenshot({ path: `${dir}/buildings-zoom-${k / 9}-${info.project.name}.png` });
      }
    }
  });

  test('review screenshot buildings-pan', async ({ page }, info) => {
    test.skip(info.project.name === 'landscape', 'portrait');
    test.setTimeout(300_000);
    // A slow pan across the hand-over ring (the first hand-over view, moving 60 m a second towards the town): five frames
    // 0.1 s apart, as buildings cross their thresholds and fade over 0.4 s; then held until the loop sleeps.
    const v: View = { tx: 800, tz: -2100, distance: 1100, azimuthDeg: 20, tiltDeg: 22 };
    await live(page, v);
    const log = async (what: string) => {
      const b = await page.evaluate(() => window.__garmisch.buildingStats());
      console.log(`PAN ${what}: near ${b.nowNear.toFixed(0)} → ${b.near.toFixed(0)} m, move ${b.ease.toFixed(2)}, buildings fading ${b.fading}, `
        + `far cells casting ${b.castCells} of ${b.castCandidates}, shadow pass ${b.shadowTriangles} (${b.farShadowTriangles} far)`);
    };
    for (let k = 0; k <= 12; k++) {
      if (k > 0) {
        await page.evaluate((z) => window.__garmisch.setCamera({ tz: z }), v.tz - 60 * (k / 30));
        await page.clock.runFor(1000 / 30);
      }
      if (k % 3 === 0) {
        await log(`${(k / 30).toFixed(1)} s`);
        await page.screenshot({ path: `${dir}/buildings-pan-${k / 3}-${info.project.name}.png` });
      }
    }
    for (let quiet = 0, k = 0; quiet < 10 && k < 300; k++) {
      const before = await page.evaluate(() => window.__garmisch.stats().renders);
      await page.clock.runFor(1000 / 30);
      quiet = (await page.evaluate(() => window.__garmisch.stats().renders)) === before ? quiet + 1 : 0;
    }
    await log('settled');
    await page.screenshot({ path: `${dir}/buildings-pan-settled-${info.project.name}.png` });
  });

  test('review screenshot buildings-rest', async ({ page }, info) => {
    test.skip(info.project.name === 'landscape', 'portrait');
    test.setTimeout(300_000);
    await live(page, GARMISCH);
    await page.clock.runFor(10_000);
    await page.screenshot({ path: `${dir}/buildings-rest-0-${info.project.name}.png` });
    // The view moves on 1.5 km east, to cells not yet decoded: they arrive over the next frames. The first frame after
    // the rest steps nothing (dt 0), so what arrives in it starts invisible and fades in over the frames that follow.
    await page.evaluate((x) => window.__garmisch.setCamera({ tx: x }), GARMISCH.tx + 1500);
    for (let k = 1; k <= 3; k++) {
      await page.clock.runFor(1000 / 30);
      const b = await page.evaluate(() => window.__garmisch.buildingStats());
      const r = await page.evaluate(() => window.__garmisch.stats().renders);
      console.log(`REST frame ${k}: renders ${r}, held ${b.nearHeld} / ${b.farHeld}, part-faded ${b.partFaded}, buildings fading ${b.fading}, move ${b.ease.toFixed(2)}`);
      await page.screenshot({ path: `${dir}/buildings-rest-${k}-${info.project.name}.png` });
    }
  });
});
