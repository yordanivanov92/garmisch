import { readFileSync } from 'node:fs';
import { test, type Page } from '@playwright/test';
import type { BuildingIndex, MapFeatures } from '../../src/data/formats';
import { supportAxis } from '../../src/lifts/cable';
import { liftMidpoint } from '../../src/labels/labelModel';
import { hf } from '../unit/terrain';
import { open } from './helpers';
import { KANDAHAR, openView, PRESET_NAMES, REVIEW_VIEWS } from './views';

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

/**
 * Ground paint (world metres; x east, z south): pistes close up at the Olympia and the Kreuzeck, the Zugspitzplatt,
 * the Eibsee's ice, Garmisch's roads, railway and the car parks at the Hausberg, Farchant's roads and the Loisach, a
 * railway from 120 m, and the whole map; at noon and with a low sun.
 */
const PAINT = {
  'paint-olympia-300m': { tx: 194, tz: 930, distance: 300, azimuthDeg: 200, tiltDeg: 35 },
  'paint-kreuzeck-450m': { tx: -736, tz: 171, distance: 450, azimuthDeg: 180, tiltDeg: 45 },
  'paint-platt': { tx: -6600, tz: 6400, distance: 2500, azimuthDeg: 215, tiltDeg: 30 },
  'paint-eibsee': { tx: -7500, tz: 1900, distance: 1800, azimuthDeg: 180, tiltDeg: 35 },
  'paint-town': { tx: 1300, tz: -1500, distance: 1600, azimuthDeg: 170, tiltDeg: 40 },
  'paint-hausberg': { tx: 1530, tz: -1060, distance: 450, azimuthDeg: 180, tiltDeg: 45 },
  'paint-farchant': { tx: 2800, tz: -6650, distance: 1300, azimuthDeg: 200, tiltDeg: 35 },
  'paint-railway-120m': { tx: 2005, tz: -1580, distance: 120, azimuthDeg: 180, tiltDeg: 20 },
  'paint-overview': { tx: 0, tz: 0, distance: 26000, azimuthDeg: 212, tiltDeg: 32 },
};
const PAINT_TIMES = { noon: '2026-12-21T11:15:00Z', 'low-sun': '2026-12-21T14:30:00Z' };

for (const [name, v] of Object.entries(PAINT)) {
  for (const [when, time] of Object.entries(PAINT_TIMES)) {
    test(`review screenshot ${name} ${when}`, async ({ page }, info) => {
      await open(page, { still: '1', quality: 'medium', time });
      const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
      await page.screenshot({ path: `${dir}/${name}-${when}-${info.project.name}.png` });
    });
  }
}

// Paint either side of a terrain level change: the town, Farchant and Zugspitzplatt views with the terrain's level ranges
// doubled, so the ground under them is drawn one level finer, to compare with the views above. Their masks stay at the
// finest level (2) either way: the mask level changes only 6 km or more away (the fix1-rail views).
for (const name of ['paint-town', 'paint-farchant', 'paint-platt'] as const) {
  test(`review screenshot ${name} a level finer`, async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon });
    const v = PAINT[name];
    const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
    await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
    await page.evaluate(() => window.__garmisch.setTerrainLodScale(2));
    await page.evaluate(() => window.__garmisch.settle());
    await page.screenshot({ path: `${dir}/${name}-finer-${info.project.name}.png` });
  });
}

test('review screenshot paint-town night', async ({ page }, info) => {
  await open(page, { still: '1', quality: 'medium', time: '2026-12-21T21:00:00Z' });
  const v = PAINT['paint-town'];
  const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
  await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
  await page.screenshot({ path: `${dir}/paint-town-night-${info.project.name}.png` });
});

/**
 * Paint at a phone's density (2.625 device pixels per CSS pixel), named fix1-: the Olympia's pistes from 250 m (the
 * camera's closest, where the corduroy shows), 600 m, 2 km and 8 km (where pistes are drawn filled), and from 250 m
 * straight down; a freeride edge on a curve; and the railway north of Farchant either side of each mask level change
 * (level 2 to 1 between about 6.3 and 9 km from the camera, 1 to 0 between about 12.5 and 18 km).
 */
const FIX1 = {
  'fix1-olympia-250m': { tx: 194, tz: 930, distance: 250, azimuthDeg: 200, tiltDeg: 35 },
  'fix1-olympia-600m': { tx: 194, tz: 930, distance: 600, azimuthDeg: 200, tiltDeg: 35 },
  'fix1-olympia-2km': { tx: 194, tz: 930, distance: 2000, azimuthDeg: 200, tiltDeg: 35 },
  'fix1-olympia-8km': { tx: 194, tz: 930, distance: 8000, azimuthDeg: 200, tiltDeg: 35 },
  'fix1-olympia-250m-top': { tx: 190, tz: 913, distance: 250, azimuthDeg: 200, tiltDeg: 89 },
  'fix1-freeride-curve-250m': { tx: -9890, tz: 9440, distance: 250, azimuthDeg: 200, tiltDeg: 50 },
  'fix1-freeride-curve-600m': { tx: -9890, tz: 9440, distance: 600, azimuthDeg: 200, tiltDeg: 50 },
  'fix1-rail-level2-6000m': { tx: 2957, tz: -6652, distance: 6000, azimuthDeg: 270, tiltDeg: 30 },
  'fix1-rail-level1-9500m': { tx: 2957, tz: -6652, distance: 9500, azimuthDeg: 270, tiltDeg: 30 },
  'fix1-rail-level1-12000m': { tx: 2957, tz: -6652, distance: 12000, azimuthDeg: 270, tiltDeg: 30 },
  'fix1-rail-level0-18500m': { tx: 2957, tz: -6652, distance: 18500, azimuthDeg: 270, tiltDeg: 30 },
};
test.describe('paint at phone density', () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const [name, v] of Object.entries(FIX1)) {
    test(`review screenshot ${name}`, async ({ page }, info) => {
      await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon });
      const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
      await page.screenshot({ path: `${dir}/${name}-dsf2.625-${info.project.name}.png` });
    });
  }
});

/**
 * Fix round 1, part 2 (fix1b-), on the masks whose infrastructure gaps under 1.5 pixels are closed: the first review's
 * Hausberg, Kreuzeck, town and overview views again at noon; at phone density, the 12.5 m stripe between the two lower
 * Kreuzeck car parks (open at the finest mask level, closed at the coarser) either side of the 2-to-1 level change; and
 * cross-country junctions and parallel tracks east of Farchant from the camera's closest (250 m; 150 m asked), 400 m and
 * 1500 m; and the Olympia piste's edge bands, 1.6 m wide as drawn, close up (250 m also with the terrain drawn at its
 * finest level everywhere in view: lodScale 4) and at 2 km.
 */
for (const name of ['paint-hausberg', 'paint-kreuzeck-450m', 'paint-town', 'paint-overview'] as const) {
  test(`review screenshot fix1b ${name}`, async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon });
    const v = PAINT[name];
    const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
    await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
    await page.screenshot({ path: `${dir}/fix1b-${name}-noon-${info.project.name}.png` });
  });
}
const NORDIC = {
  'junction-a': { tx: 3690, tz: -6870 },
  'junction-b': { tx: 2600, tz: -7090 },
  'junction-c': { tx: 4740, tz: -8150 },
  'parallel': { tx: 3450, tz: -6670 },
};
const FIX1B: Record<string, { tx: number; tz: number; distance: number; azimuthDeg: number; tiltDeg: number; lodScale?: number }> = {
  ...Object.fromEntries([6000, 7000, 7500, 8000, 8500, 9500].map((distance) =>
    [`fix1b-kreuzeck-stripe-${distance}m`, { tx: -850, tz: 115, distance, azimuthDeg: 180, tiltDeg: 35 }])),
  'fix1b-olympia-250m': { tx: 194, tz: 930, distance: 250, azimuthDeg: 200, tiltDeg: 35 },
  'fix1b-olympia-250m-finest': { tx: 194, tz: 930, distance: 250, azimuthDeg: 200, tiltDeg: 35, lodScale: 4 },
  'fix1b-olympia-400m': { tx: 194, tz: 930, distance: 400, azimuthDeg: 200, tiltDeg: 35 },
  'fix1b-olympia-600m': { tx: 194, tz: 930, distance: 600, azimuthDeg: 200, tiltDeg: 35 },
  'fix1b-olympia-2km': { tx: 194, tz: 930, distance: 2000, azimuthDeg: 200, tiltDeg: 35 },
  ...Object.fromEntries(Object.entries(NORDIC).flatMap(([n, p]) => [250, 400, 1500].map((distance) =>
    [`fix1b-nordic-${n}-${distance}m`, { ...p, distance, azimuthDeg: 200, tiltDeg: 45 }]))),
};
test.describe('paint at phone density, part 2', () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const [name, v] of Object.entries(FIX1B)) {
    test(`review screenshot ${name}`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright');
      await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon });
      const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
      if (v.lodScale) {
        await page.evaluate((k) => window.__garmisch.setTerrainLodScale(k), v.lodScale);
        await page.evaluate(() => window.__garmisch.settle());
      }
      await page.screenshot({ path: `${dir}/${name}-dsf2.625-${info.project.name}.png` });
    });
  }
});

/**
 * Fix round 2 (fix2-): the Classic preset; a zoom from 1 to 12 km over the Hausberg and Kreuzeck pistes (the Classic
 * target, looking down more steeply) in eight steps; and the views of the round's other findings, each at phone density.
 */
const FIX2: Record<string, { tx: number; tz: number; distance: number; azimuthDeg: number; tiltDeg: number }> = {
  'fix2-kreuzeck-450m': PAINT['paint-kreuzeck-450m'],
  'fix2-kreuzeck-250m': { tx: -850, tz: 140, distance: 250, azimuthDeg: 180, tiltDeg: 50 },
  'fix2-hausberg-450m': PAINT['paint-hausberg'],
  'fix2-station-yard-300m': { tx: 1747, tz: -2012, distance: 300, azimuthDeg: 170, tiltDeg: 45 },
  'fix2-road-parking-250m': { tx: 1850, tz: -2150, distance: 250, azimuthDeg: 170, tiltDeg: 45 },
  'fix2-freeride-curve-250m': { tx: -9890, tz: 9440, distance: 250, azimuthDeg: 200, tiltDeg: 50 },
  'fix2-freeride-curve-600m': { tx: -9890, tz: 9440, distance: 600, azimuthDeg: 200, tiltDeg: 50 },
  'fix2-overview': { tx: 0, tz: 0, distance: 26000, azimuthDeg: 212, tiltDeg: 32 },
  ...Object.fromEntries([150, 250, 400, 600].map((distance) =>
    [`fix2-olympia-${distance}m`, { tx: 194, tz: 930, distance, azimuthDeg: 200, tiltDeg: 35 }])),
  ...Object.fromEntries([6000, 9500, 12000, 14000, 18500].map((distance) =>
    [`fix2-rail-${distance}m`, { tx: 2957, tz: -6652, distance, azimuthDeg: 270, tiltDeg: 30 }])),
  ...Object.fromEntries([12000, 14000, 18500].map((distance) =>
    [`fix2-loisach-${distance}m`, { tx: 2300, tz: -4200, distance, azimuthDeg: 200, tiltDeg: 30 }])),
  // On the masks closed as drawn in both channels: the parallel tracks and the junctions east of Farchant, the thin car
  // park north of it (dropped from the coarser levels), the Kreuzeck car parks, and the Farchant tracks at level 0.
  ...Object.fromEntries([250, 400, 1500].map((distance) =>
    [`fix2-nordic-parallel-${distance}m`, { ...NORDIC.parallel, distance, azimuthDeg: 200, tiltDeg: 45 }])),
  ...Object.fromEntries((['junction-a', 'junction-b', 'junction-c'] as const).flatMap((n) => [250, 1500].map((distance) =>
    [`fix2-nordic-${n}-${distance}m`, { ...NORDIC[n], distance, azimuthDeg: 200, tiltDeg: 45 }]))),
  ...Object.fromEntries([300, 1500, 4000].map((distance) =>
    [`fix2-thin-parking-${distance}m`, { tx: 3375, tz: -6680, distance, azimuthDeg: 180, tiltDeg: 45 }])),
  'fix2-kreuzeck-parking-600m': { tx: -850, tz: 115, distance: 600, azimuthDeg: 180, tiltDeg: 45 },
  // A gap between two pistes closed by the bake at the finest level (a pixel 8 m inside the union, 20 m from its own
  // piste's middle): the edge bands along the closed edge.
  'fix2-piste-gap-250m': { tx: 512, tz: 1957, distance: 250, azimuthDeg: 180, tiltDeg: 50 },
  ...Object.fromEntries([14000, 20000].map((distance) =>
    [`fix2-farchant-tracks-${distance}m`, { tx: 3600, tz: -7300, distance, azimuthDeg: 200, tiltDeg: 35 }])),
};
for (const name of ['paint-kreuzeck-450m', 'paint-town', 'paint-hausberg', 'paint-overview'] as const) {
  test(`review screenshot fix2 ${name}`, async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon });
    const v = PAINT[name];
    const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
    await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
    await page.screenshot({ path: `${dir}/fix2-${name}-noon-${info.project.name}.png` });
  });
}
test('review screenshot fix2-classic at scale 1', async ({ page }, info) => {
  await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon, view: 'classic' });
  await page.screenshot({ path: `${dir}/fix2-classic-${info.project.name}.png` });
});
const ZOOM_M = [1000, 1430, 2030, 2900, 4140, 5900, 8410, 12000];
for (const distance of ZOOM_M) {
  test(`review screenshot fix2-classic-zoom-${distance}m at scale 1`, async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'the phone held upright');
    await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon, view: 'classic' });
    await page.evaluate((d) => {
      const c = window.__garmisch.getCamera();
      window.__garmisch.setCamera({ ...c, distance: d, tilt: 35 * Math.PI / 180 });
      return window.__garmisch.settle();
    }, distance);
    await page.screenshot({ path: `${dir}/fix2-classic-zoom-${distance}m-${info.project.name}.png` });
  });
}
test.describe('paint at phone density, round 2', () => {
  test.use({ deviceScaleFactor: 2.625 });
  test('review screenshot fix2-classic', async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon, view: 'classic' });
    await page.screenshot({ path: `${dir}/fix2-classic-dsf2.625-${info.project.name}.png` });
  });
  for (const distance of ZOOM_M) {
    test(`review screenshot fix2-classic-zoom-${distance}m`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright');
      await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon, view: 'classic' });
      await page.evaluate((d) => {
        const c = window.__garmisch.getCamera();
        window.__garmisch.setCamera({ ...c, distance: d, tilt: 35 * Math.PI / 180 });
        return window.__garmisch.settle();
      }, distance);
      await page.screenshot({ path: `${dir}/fix2-classic-zoom-${distance}m-dsf2.625-${info.project.name}.png` });
    });
  }
  for (const [name, v] of Object.entries(FIX2)) {
    test(`review screenshot ${name}`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright');
      await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon });
      const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
      await page.screenshot({ path: `${dir}/${name}-dsf2.625-${info.project.name}.png` });
    });
  }
});

/**
 * Fix round 3 (fix3-), at phone density, held upright: piste paint on steep ground (fading only from 65° to 75°): the
 * Classic preset (the gorge on the Hochalmweg) and its 1 km zoom (a piste crossing a rock edge), the gorge close up, the
 * Kandahar's steepest pitch, and real cliffs beside the Osterfelder-Abfahrt (Alpspitze side) and the Neue Welt
 * (Zugspitzplatt rim); and the car parks at the Kreuzeck, the Hausberg and in town, cleared without bays, at 250 and
 * 600 m, at noon and with a low sun.
 */
const FIX3: Record<string, { tx: number; tz: number; distance: number; azimuthDeg: number; tiltDeg: number }> = {
  'fix3-gorge-400m': { tx: -751, tz: 3261, distance: 400, azimuthDeg: 180, tiltDeg: 45 },
  'fix3-kandahar-steep-400m': { tx: 488, tz: 2030, distance: 400, azimuthDeg: 180, tiltDeg: 45 },
  'fix3-cliff-osterfelder-500m': { tx: -1650, tz: 3800, distance: 500, azimuthDeg: 180, tiltDeg: 40 },
  'fix3-cliff-neuewelt-600m': { tx: -7717, tz: 7000, distance: 600, azimuthDeg: 180, tiltDeg: 40 },
  ...Object.fromEntries((['250', '600'] as const).flatMap((m) => [
    [`fix3-parking-kreuzeck-${m}m`, { tx: -850, tz: 115, distance: +m, azimuthDeg: 180, tiltDeg: 45 }],
    [`fix3-parking-hausberg-${m}m`, { tx: 1530, tz: -1060, distance: +m, azimuthDeg: 180, tiltDeg: 45 }],
    [`fix3-parking-town-${m}m`, { tx: 1850, tz: -2150, distance: +m, azimuthDeg: 170, tiltDeg: 45 }],
  ])),
};
test.describe('paint at phone density, round 3', () => {
  test.use({ deviceScaleFactor: 2.625 });
  test('review screenshot fix3-classic', async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'the phone held upright');
    await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon, view: 'classic' });
    await page.screenshot({ path: `${dir}/fix3-classic-dsf2.625-${info.project.name}.png` });
    await page.evaluate(() => {
      const c = window.__garmisch.getCamera();
      window.__garmisch.setCamera({ ...c, distance: 1000, tilt: 35 * Math.PI / 180 });
      return window.__garmisch.settle();
    });
    await page.screenshot({ path: `${dir}/fix3-classic-zoom-1000m-dsf2.625-${info.project.name}.png` });
  });
  for (const [name, v] of Object.entries(FIX3)) {
    const times = name.includes('parking') ? Object.entries(PAINT_TIMES) : [['noon', PAINT_TIMES.noon]];
    for (const [when, time] of times) {
      test(`review screenshot ${name} ${when}`, async ({ page }, info) => {
        test.skip(info.project.name !== 'portrait', 'the phone held upright');
        await open(page, { still: '1', quality: 'medium', time });
        const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
        await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
        await page.screenshot({ path: `${dir}/${name}-${when}-dsf2.625-${info.project.name}.png` });
      });
    }
  }
});

/**
 * Fix round 4 (fix4-), at phone density, held upright: the cut where a piste ends at a cliff's lip (the Osterfelder
 * cliff at 300, 500 and 900 m, the Neue Welt), the gorge and the Kandahar's steepest pitch, where it must not cut; the
 * Classic preset and its zoom at 1, 2 and 5.9 km (the outline at the rock edge), and Olympia close up (the soft band).
 */
const FIX4: Record<string, { tx: number; tz: number; distance: number; azimuthDeg: number; tiltDeg: number }> = {
  'fix4-cliff-osterfelder-300m': { ...FIX3['fix3-cliff-osterfelder-500m'], distance: 300 },
  'fix4-cliff-osterfelder-500m': FIX3['fix3-cliff-osterfelder-500m'],
  'fix4-cliff-osterfelder-900m': { ...FIX3['fix3-cliff-osterfelder-500m'], distance: 900 },
  'fix4-cliff-neuewelt-600m': FIX3['fix3-cliff-neuewelt-600m'],
  'fix4-gorge-400m': FIX3['fix3-gorge-400m'],
  'fix4-kandahar-steep-400m': FIX3['fix3-kandahar-steep-400m'],
  'fix4-olympia-250m': { tx: 194, tz: 930, distance: 250, azimuthDeg: 200, tiltDeg: 35 },
};
test.describe('paint at phone density, round 4', () => {
  test.use({ deviceScaleFactor: 2.625 });
  test('review screenshot fix4-classic', async ({ page }, info) => {
    test.skip(info.project.name !== 'portrait', 'the phone held upright');
    await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon, view: 'classic' });
    await page.screenshot({ path: `${dir}/fix4-classic-dsf2.625-${info.project.name}.png` });
    for (const distance of [1000, 2000, 5900]) {
      await page.evaluate((d) => {
        const c = window.__garmisch.getCamera();
        window.__garmisch.setCamera({ ...c, distance: d, tilt: 35 * Math.PI / 180 });
        return window.__garmisch.settle();
      }, distance);
      await page.screenshot({ path: `${dir}/fix4-classic-zoom-${distance}m-dsf2.625-${info.project.name}.png` });
    }
  });
  for (const [name, v] of Object.entries(FIX4)) {
    test(`review screenshot ${name}`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright');
      await open(page, { still: '1', quality: 'medium', time: PAINT_TIMES.noon });
      const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
      await page.screenshot({ path: `${dir}/${name}-noon-dsf2.625-${info.project.name}.png` });
    });
  }
});

/**
 * Task 5b (5b-), at phone density: the Farchant preset at noon, with a low sun and at night, upright and on its side;
 * the Farchant cross-country tracks from 2 km, 1 km, 500 m and 250 m, three junctions, a track beside a road and one
 * along the Loisach north of Oberau; Garmisch from 1500 m and 600 m and the valley from 5 km at night (with noon twins);
 * the Garmisch station yard from 300 m, 600 m and 1500 m; one track from 400 m to 5 km (sweep-). REVIEW_PREFIX names the set (5b by default; "before-5b"
 * for the pictures of the code before the change).
 */
const P5B = process.env.REVIEW_PREFIX ?? '5b';
const T5B = { noon: PAINT_TIMES.noon, 'low-sun': PAINT_TIMES['low-sun'], night: '2026-12-21T21:00:00Z' };
type View5b = { tx: number; tz: number; distance: number; azimuthDeg: number; tiltDeg: number };
const TRACKS_5B: View5b = { tx: 3690, tz: -6870, distance: 0, azimuthDeg: 200, tiltDeg: 40 };
const GARMISCH_5B: View5b = { tx: 800, tz: -2100, distance: 1500, azimuthDeg: 200, tiltDeg: 35 };
const YARD_5B: View5b = { tx: 1747, tz: -2012, distance: 0, azimuthDeg: 170, tiltDeg: 45 };
const VIEWS_5B: Record<string, [View5b, (keyof typeof T5B)[]]> = {
  ...Object.fromEntries([2000, 1000, 500, 250].map((d) => [`tracks-${d}m`,
    [{ ...TRACKS_5B, distance: d }, d === 1000 ? ['noon', 'low-sun', 'night'] : ['noon']]])),
  'junction-a-600m': [{ ...NORDIC['junction-a'], distance: 600, azimuthDeg: 200, tiltDeg: 45 }, ['noon']],
  'junction-b-600m': [{ ...NORDIC['junction-b'], distance: 600, azimuthDeg: 200, tiltDeg: 45 }, ['noon']],
  'junction-c-600m': [{ ...NORDIC['junction-c'], distance: 600, azimuthDeg: 200, tiltDeg: 45 }, ['noon']],
  'parallel-1500m': [{ ...NORDIC.parallel, distance: 1500, azimuthDeg: 200, tiltDeg: 45 }, ['noon']],
  'track-road-400m': [{ tx: 2837, tz: -6987, distance: 400, azimuthDeg: 200, tiltDeg: 45 }, ['noon']],
  'track-loisach-600m': [{ tx: 6750, tz: -11800, distance: 600, azimuthDeg: 200, tiltDeg: 45 }, ['noon']],
  'garmisch-1500m': [GARMISCH_5B, ['night', 'noon']],
  'garmisch-600m': [{ ...GARMISCH_5B, tx: 1500, tz: -1900, distance: 600 }, ['night', 'noon']],
  'valley-5km': [{ tx: 2000, tz: -4500, distance: 5000, azimuthDeg: 200, tiltDeg: 30 }, ['night', 'noon']],
  ...Object.fromEntries([300, 600, 1500].map((d) => [`yard-${d}m`, [{ ...YARD_5B, distance: d }, ['noon']]])),
  // One track from far to close, the same straight stretch west of the Farchant tracks centred (task 5b fix round 1).
  ...Object.fromEntries([400, 600, 900, 1300, 1900, 2700, 3800, 5000].map((d) => [`sweep-${d}m`,
    [{ tx: 2525, tz: -6973, distance: d, azimuthDeg: 200, tiltDeg: 40 }, ['noon']]])),
};
test.describe('task 5b at phone density', () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const when of Object.keys(T5B) as (keyof typeof T5B)[]) {
    test(`review screenshot 5b farchant ${when}`, async ({ page }, info) => {
      await open(page, { still: '1', quality: 'medium', time: T5B[when], view: 'farchant' });
      await page.screenshot({ path: `${dir}/${P5B}-farchant-${when}-${info.project.name}.png` });
    });
  }
  for (const [name, [v, times]] of Object.entries(VIEWS_5B)) {
    for (const when of times) {
      test(`review screenshot 5b ${name} ${when}`, async ({ page }, info) => {
        test.skip(info.project.name !== 'portrait', 'the phone held upright');
        await open(page, { still: '1', quality: 'medium', time: T5B[when] });
        const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
        await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
        await page.screenshot({ path: `${dir}/${P5B}-${name}-${when}-${info.project.name}.png` });
      });
    }
  }
});

// Lifts (task 8) at twice the pixel density, as on a phone, portrait and landscape: the Seilbahn Zugspitze (its 127 m
// pylon from 800 m, the whole span from the Eibsee's north shore, the top station from the summit), the Alpspitzbahn, the
// Hausberg and Kreuzeck gondolas at their valley stations and over the pistes, the Kandahar-Express chairlift from 400 m
// and 150 m, a T-bar on the Zugspitzplatt from 300 m, a magic carpet, a hut without a building by day and at night and
// one with a building, the presets, a low sun and the night, the three qualities, a running gondola 10 s apart, a cable
// car's cable from 1, 3 and 8 km, and a slow orbit round a chairlift pylon (four frames 1.5° apart).
test.describe('lifts', () => {
  test.use({ deviceScaleFactor: 2 });
  const NOON = '2026-12-21T11:00:00Z';
  const LOW_SUN = '2026-12-21T14:15:00Z';
  const NIGHT = '2026-12-21T21:00:00Z';
  type View = { tx: number; tz: number; distance: number; azimuthDeg: number; tiltDeg: number; time?: string;
    quality?: 'low' | 'medium' | 'high' };
  const CHAIR: View = { tx: 246, tz: 1455, distance: 400, azimuthDeg: 73, tiltDeg: 20 };
  const KREUZECK_MID: View = { tx: -600, tz: 1100, distance: 600, azimuthDeg: 95, tiltDeg: 22 };
  const ALPSPITZ: View = { tx: -1250, tz: 2000, distance: 1000, azimuthDeg: 280, tiltDeg: 20 };
  const HUT: View = { tx: 533, tz: 9928, distance: 250, azimuthDeg: 160, tiltDeg: 25 };   // the Rotmoosalm
  const GRASECK: View = { tx: 3366, tz: 203, distance: 150, azimuthDeg: 228.5, tiltDeg: 35 };
  // A cabin coming in at the top station, about 60, 30 and 10 m out (carriers.ts timing on the line as drawn).
  const ZUGSPITZE_IN = ['2026-12-21T11:03:44Z', '2026-12-21T11:03:52Z', '2026-12-21T11:04:02Z'];
  const FORSCHUNG_IN = ['2026-12-21T11:00:47Z', '2026-12-21T11:00:50Z', '2026-12-21T11:00:53Z'];
  const frames = (name: string, v: View, times: string[]) =>
    Object.fromEntries(times.map((time, k) => [`${name}-${k + 1}`, { ...v, time }]));
  const VIEWS: Record<string, View> = {
    'lifts-zugspitze-pylon-800m': { tx: -6202, tz: 3124, distance: 800, azimuthDeg: 290, tiltDeg: 14 },
    'lifts-zugspitze-span-eibsee': { tx: -6350, tz: 4000, distance: 3200, azimuthDeg: 160, tiltDeg: 12 },
    'lifts-zugspitze-top-station': { tx: -6487, tz: 5903, distance: 350, azimuthDeg: 30, tiltDeg: 20 },
    'lifts-alpspitzbahn': ALPSPITZ,
    'lifts-hausberg-valley': { tx: 1569, tz: -1032, distance: 350, azimuthDeg: 160, tiltDeg: 25 },
    'lifts-kreuzeck-valley': { tx: -736, tz: 171, distance: 350, azimuthDeg: 160, tiltDeg: 25 },
    'lifts-hausberg-mid': { tx: 1600, tz: -100, distance: 600, azimuthDeg: 270, tiltDeg: 22 },
    'lifts-kreuzeck-mid': KREUZECK_MID,
    'lifts-kreuzeck-mid-10s': { ...KREUZECK_MID, time: '2026-12-21T11:00:10Z' },
    'lifts-chair-400m': CHAIR,
    'lifts-chair-400m-low-sun': { ...CHAIR, time: LOW_SUN },
    'lifts-chair-400m-night': { ...CHAIR, time: NIGHT },
    'lifts-chair-400m-low': { ...CHAIR, quality: 'low' },
    'lifts-chair-400m-high': { ...CHAIR, quality: 'high' },
    // 150 m from the line: the target 100 m beyond it.
    'lifts-chair-150m': { tx: 342, tz: 1426, distance: 250, azimuthDeg: 73, tiltDeg: 15 },
    'lifts-tbar-platt-300m': { tx: -5400, tz: 7380, distance: 300, azimuthDeg: 17, tiltDeg: 20 },
    // Fix round 2: the T-bar at the closest the camera comes (its hangers' tops on the rope).
    'lifts-tbar-platt-250m': { tx: -5400, tz: 7380, distance: 250, azimuthDeg: 17, tiltDeg: 20 },
    'lifts-magic-carpet': { tx: 1474, tz: 1012, distance: 250, azimuthDeg: 270, tiltDeg: 25 },
    'lifts-hut-unmatched': HUT,
    'lifts-hut-unmatched-night': { ...HUT, time: NIGHT },
    'lifts-hut-matched': { tx: -51, tz: 2290, distance: 250, azimuthDeg: 160, tiltDeg: 25 },
    'lifts-cable-1km': ALPSPITZ,
    'lifts-cable-3km': { ...ALPSPITZ, distance: 3000 },
    'lifts-cable-8km': { ...ALPSPITZ, distance: 8000 },
    'lifts-orbit-0': { tx: 202, tz: 1313, distance: 300, azimuthDeg: 73, tiltDeg: 18 },
    'lifts-orbit-1': { tx: 202, tz: 1313, distance: 300, azimuthDeg: 74.5, tiltDeg: 18 },
    'lifts-orbit-2': { tx: 202, tz: 1313, distance: 300, azimuthDeg: 76, tiltDeg: 18 },
    'lifts-orbit-3': { tx: 202, tz: 1313, distance: 300, azimuthDeg: 77.5, tiltDeg: 18 },
    // Fix round 1: the 127 m tower against the snow of the Eibsee valley (from the south, looking down it: no view within
    // the camera's limits puts it against the sky) and at 300 m, by day and
    // at a low sun; the Eibsee view at a low sun; a platter (the Bernadeinlift) and a J-bar (Skilift Eschenlohe) close up
    'lifts-zugspitze-pylon-800m-low-sun': { tx: -6202, tz: 3124, distance: 800, azimuthDeg: 290, tiltDeg: 14, time: LOW_SUN },
    'lifts-zugspitze-pylon-800m-valley': { tx: -6202, tz: 3124, distance: 800, azimuthDeg: 0, tiltDeg: 12 },
    'lifts-zugspitze-pylon-800m-valley-low-sun': { tx: -6202, tz: 3124, distance: 800, azimuthDeg: 0, tiltDeg: 12, time: LOW_SUN },
    'lifts-zugspitze-pylon-300m': { tx: -6202, tz: 3124, distance: 300, azimuthDeg: 290, tiltDeg: 14 },
    'lifts-zugspitze-pylon-300m-low-sun': { tx: -6202, tz: 3124, distance: 300, azimuthDeg: 290, tiltDeg: 14, time: LOW_SUN },
    'lifts-zugspitze-span-eibsee-low-sun': { tx: -6350, tz: 4000, distance: 3200, azimuthDeg: 160, tiltDeg: 12, time: LOW_SUN },
    // (the J-bar obliquely across its line, looking north; the platter, in a steep gully, obliquely from 250 m).
    'lifts-platter-250m': { tx: -828, tz: 4122, distance: 250, azimuthDeg: 165, tiltDeg: 20 },
    'lifts-jbar-150m': { tx: 8247, tz: -12662, distance: 250, azimuthDeg: 0, tiltDeg: 15 },
    // Fix round 3: the 127 m tower from 1.0 and 1.2 km; the Graseckbahn's valley car passing over the outbuilding by its
    // station (16, 24 and 32 m out), side-on.
    'lifts-tower-1000m': { tx: -6202, tz: 3124, distance: 1000, azimuthDeg: 290, tiltDeg: 14 },
    'lifts-tower-1200m': { tx: -6202, tz: 3124, distance: 1200, azimuthDeg: 290, tiltDeg: 14 },
    'lifts-graseck-pass-1': { ...GRASECK, time: '2026-12-21T11:00:23Z' },
    'lifts-graseck-pass-2': { ...GRASECK, time: '2026-12-21T11:00:24Z' },
    'lifts-graseck-pass-3': { ...GRASECK, time: '2026-12-21T11:00:25Z' },
    // Fix round 4: the Seilbahn Zugspitze's top station from the south and from the east, and the Forschungsbahn's from
    // either side of its line, each at three moments of a cabin coming in (about 60, 30 and 10 m out); the Wankbahn's
    // dips either side of its middle station, the Laber-Bergbahn's below its top station, the Hausbergbahn's top
    // station, the Ehrwalder Almbahn's stations (their first and last pylons), all side-on; the Adamswiesenlift's
    // corner at its pylon 7, from above.
    ...frames('lifts-f4-zugspitze-top-south', { tx: -6486, tz: 5900, distance: 400, azimuthDeg: 10, tiltDeg: 25 }, ZUGSPITZE_IN),
    ...frames('lifts-f4-zugspitze-top-east', { tx: -6486, tz: 5900, distance: 400, azimuthDeg: 270, tiltDeg: 12 }, ZUGSPITZE_IN),
    ...frames('lifts-f4-forschungsbahn-top-west', { tx: -6955, tz: 6480, distance: 200, azimuthDeg: 78, tiltDeg: 10 }, FORSCHUNG_IN),
    ...frames('lifts-f4-forschungsbahn-top-east', { tx: -6955, tz: 6480, distance: 200, azimuthDeg: 258, tiltDeg: 10 }, FORSCHUNG_IN),
    'lifts-f4-wankbahn-dips': { tx: 4065, tz: -3320, distance: 260, azimuthDeg: 0, tiltDeg: 12 },
    'lifts-f4-laber-dip': { tx: 1860, tz: -12655, distance: 250, azimuthDeg: 43, tiltDeg: 6 },
    'lifts-f4-hausbergbahn-top': { tx: 1642, tz: 900, distance: 220, azimuthDeg: 268, tiltDeg: 28 },
    'lifts-f4-ehrwalder-bottom': { tx: -9935, tz: 9770, distance: 150, azimuthDeg: 0, tiltDeg: 10 },
    'lifts-f4-ehrwalder-top': { tx: -7735, tz: 9942, distance: 150, azimuthDeg: 0, tiltDeg: 10 },
    'lifts-f4-adamswiesen-corner': { tx: 2022, tz: 889, distance: 120, azimuthDeg: 0, tiltDeg: 40 },
    // Fix round 5: the Laber summit from either side of the line (the lift is not drawn: its building alone); the
    // Hausbergbahn's top station as in round 4 and closer, side-on; the ends of the two lifts by Ehrwald the map's edge
    // cuts (from inside the map, obliquely); station models on steep ground: the Tiroler Zugspitzbahn's top from either
    // side, the Längenfelderbahn's two, the Hexenkesselbahn's top and the drag lift's (w208146099) top, side-on.
    'lifts-f5-laber-top-a': { tx: 1879, tz: -12637, distance: 220, azimuthDeg: 43, tiltDeg: 14 },
    'lifts-f5-laber-top-b': { tx: 1879, tz: -12637, distance: 220, azimuthDeg: 223, tiltDeg: 14 },
    'lifts-f5-hausbergbahn-top': { tx: 1642, tz: 900, distance: 220, azimuthDeg: 268, tiltDeg: 28 },
    'lifts-f5-hausbergbahn-top-near': { tx: 1643, tz: 915, distance: 90, azimuthDeg: 268, tiltDeg: 8 },
    'lifts-f5-sunracer-edge': { tx: -10205, tz: 8240, distance: 160, azimuthDeg: 300, tiltDeg: 35 },
    'lifts-f5-wettersteinbahn-edge': { tx: -10205, tz: 7586, distance: 160, azimuthDeg: 300, tiltDeg: 35 },
    'lifts-f5-tiroler-top-a': { tx: -6592, tz: 5895, distance: 150, azimuthDeg: 189, tiltDeg: 12 },
    'lifts-f5-tiroler-top-b': { tx: -6592, tz: 5895, distance: 150, azimuthDeg: 9, tiltDeg: 12 },
    'lifts-f5-laengenfelder-bot': { tx: -649, tz: 2691, distance: 120, azimuthDeg: 131, tiltDeg: 12 },
    'lifts-f5-laengenfelder-top': { tx: -1151, tz: 3272, distance: 120, azimuthDeg: 311, tiltDeg: 12 },
    'lifts-f5-hexenkessel-top': { tx: -457, tz: 2399, distance: 120, azimuthDeg: 324, tiltDeg: 12 },
    'lifts-f5-draglift-top': { tx: 3530, tz: -5337, distance: 80, azimuthDeg: 237, tiltDeg: 12 },
    // Task 8b: the station models the drawn terrain turned bare: the Tiroler Zugspitzbahn's top from either side and from
    // the line, the Längenfelderbahn's bottom, the Hexenkesselbahn's top and the drag lift's top, each from both sides.
    'lifts-8b-tiroler-top-s': { tx: -6592, tz: 5895, distance: 150, azimuthDeg: 189, tiltDeg: 12, time: '2026-12-21T10:10:44Z' },
    'lifts-8b-tiroler-top-n': { tx: -6592, tz: 5895, distance: 150, azimuthDeg: 9, tiltDeg: 12, time: '2026-12-21T10:10:44Z' },
    'lifts-8b-tiroler-top-line': { tx: -6592, tz: 5895, distance: 120, azimuthDeg: 99, tiltDeg: 10, time: '2026-12-21T10:10:44Z' },
    'lifts-8b-laengenfelder-bot-a': { tx: -649, tz: 2691, distance: 120, azimuthDeg: 131, tiltDeg: 12 },
    'lifts-8b-laengenfelder-bot-b': { tx: -649, tz: 2691, distance: 120, azimuthDeg: 311, tiltDeg: 12 },
    'lifts-8b-hexenkessel-top-a': { tx: -457, tz: 2399, distance: 120, azimuthDeg: 324, tiltDeg: 12 },
    'lifts-8b-hexenkessel-top-b': { tx: -457, tz: 2399, distance: 120, azimuthDeg: 144, tiltDeg: 12 },
    'lifts-8b-draglift-top-a': { tx: 3530, tz: -5337, distance: 80, azimuthDeg: 237, tiltDeg: 12 },
    'lifts-8b-draglift-top-b': { tx: 3530, tz: -5337, distance: 80, azimuthDeg: 57, tiltDeg: 12 },
    // Task 8b, the lifts and the paint together: the Hausberg and Kreuzeck valley stations with their car parks, access
    // streets and buildings (and the Hausberg's at night); a T-bar's track across a piste (the Trögllift); a lift over a
    // street (the Wankbahn) and over the railway (the Seilbahn Zugspitze); the Kandahar-Express's shadows on the piste.
    'lifts-8b-hausberg-valley': { tx: 1500, tz: -1060, distance: 350, azimuthDeg: 150, tiltDeg: 40 },
    'lifts-8b-hausberg-valley-night': { tx: 1500, tz: -1060, distance: 350, azimuthDeg: 150, tiltDeg: 40, time: '2026-12-21T18:00:00Z' },
    'lifts-8b-kreuzeck-valley': { tx: -780, tz: 100, distance: 450, azimuthDeg: 180, tiltDeg: 35 },
    'lifts-8b-tbar-piste': { tx: 1010, tz: 1400, distance: 300, azimuthDeg: 270, tiltDeg: 30 },
    'lifts-8b-wank-street': { tx: 2600, tz: -3490, distance: 350, azimuthDeg: 0, tiltDeg: 30 },
    'lifts-8b-zugspitze-railway': { tx: -6236, tz: 3456, distance: 1200, azimuthDeg: 90, tiltDeg: 12 },
    'lifts-8b-kandahar-shadows': { tx: 175, tz: 1125, distance: 160, azimuthDeg: 270, tiltDeg: 75, time: '2026-12-21T13:00:00Z' },
  };
  const ONLY = process.env.LIFT_VIEWS?.split(',') ?? null;
  const state = (v: View) => ({ tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG });
  for (const [name, v] of Object.entries(VIEWS)) {
    test(`review screenshot ${name}`, async ({ page }, info) => {
      test.skip(ONLY !== null && !ONLY.includes(name), 'not asked for');
      test.skip(info.project.name === 'landscape' && /-(10s|low|high|night|low-sun|[123])$|cable-[38]km|-f[45]-|-8b-/.test(name), 'portrait only');
      await open(page, { still: '1', quality: v.quality ?? 'medium', time: v.time ?? NOON });
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, state(v));
      await page.screenshot({ path: `${dir}/${name}-${info.project.name}.png` });
      const s = await page.evaluate(() => ({ f: window.__garmisch.stats(), l: window.__garmisch.liftStats() }));
      console.log(`${name}-${info.project.name}: frame ${s.f.triangles} triangles ${s.f.calls} calls; lifts ${s.f.parts.lifts} triangles, `
        + `${s.l.modelsDrawn} models, ${s.l.carriersInView} carriers in view (${s.l.carriers} drawn)`);
    });
  }
  // Task 8b: live mode (not still), the lifts arriving over several frames: three lifts ten seconds after the map is
  // ready, their ropes there.
  const LIVE: Record<string, View> = {
    'seilbahn-zugspitze': { tx: -6250, tz: 3000, distance: 900, azimuthDeg: 90, tiltDeg: 20 },
    'gletscherbahn': { tx: -6672, tz: 6350, distance: 500, azimuthDeg: 296, tiltDeg: 20 },
    'kandahar-express': { tx: 300, tz: 1600, distance: 500, azimuthDeg: 253, tiltDeg: 25 },
  };
  for (const [name, v] of Object.entries(LIVE)) {
    test(`review screenshot lifts-8b-live-${name}`, async ({ page }, info) => {
      test.skip(ONLY !== null && !ONLY.includes(`lifts-8b-live-${name}`), 'not asked for');
      test.skip(info.project.name !== 'portrait', 'portrait only');
      test.setTimeout(600_000);
      await page.goto(`/?${new URLSearchParams({ snow: 'baked', live: 'off', quality: 'medium', time: NOON })}`);
      await page.waitForFunction(() => window.__garmisch !== undefined);
      await page.evaluate(() => window.__garmisch.ready);
      const t0 = Date.now();
      await page.evaluate((cam) => window.__garmisch.setCamera(cam), state(v));
      await page.waitForTimeout(Math.max(0, t0 + 10_000 - Date.now()));
      const s = await page.evaluate(() => window.__garmisch.liftStats());
      await page.screenshot({ path: `${dir}/lifts-8b-live-${name}-${info.project.name}.png` });
      console.log(`live ${name}, ${((Date.now() - t0) / 1000).toFixed(1)} s after ready: lifts ${s.pending ? 'pending' : 'in'} (${s.build.lifts} of ${s.build.of})`);
    });
  }
  // Fix round 5: the Classic preset as it comes up, not in still mode: when the map is ready (its first frame), and 1 s
  // and 3 s after, with how far the lifts are.
  test('review screenshots lifts-f5-classic-load', async ({ page }, info) => {
    test.skip(ONLY !== null && !ONLY.includes('lifts-f5-classic-load'), 'not asked for');
    test.skip(info.project.name !== 'portrait', 'portrait only');
    test.setTimeout(900_000);
    await page.goto(`/?${new URLSearchParams({ snow: 'baked', live: 'off', quality: 'medium', time: NOON, view: 'classic' })}`);
    await page.waitForFunction(() => window.__garmisch !== undefined);
    const tGo = Date.now();
    await page.evaluate(() => window.__garmisch.ready);
    const t0 = Date.now();
    console.log(`classic: ready ${((t0 - tGo) / 1000).toFixed(1)} s after the page was asked for`);
    for (const at of [0, 1, 3]) {
      await page.waitForTimeout(Math.max(0, t0 + at * 1000 - Date.now()));
      const s = await page.evaluate(() => ({ f: window.__garmisch.stats(), l: window.__garmisch.liftStats() }));
      await page.screenshot({ path: `${dir}/lifts-f5-classic-${at}s-${info.project.name}.png` });
      console.log(`classic ${at} s (taken at ${((Date.now() - t0) / 1000).toFixed(1)} s): ${s.f.renders} frames drawn, lifts `
        + `${s.l.pending ? 'pending' : 'in'} (${s.l.build.lifts} of ${s.l.build.of} placed), ${s.f.parts.lifts} lift triangles`);
    }
  });
  // Fix round 1: every station with a building of its own, from the side the line comes in (one picture each, portrait);
  // a slow orbit round a gondola pylon (12 frames over 30°) and a dolly back along the Kreuzeckbahn from 300 m to 3 km
  // (12 frames), for the cables' crawl. Fix round 2: stations hidden by trees from there are taken from another side
  // (STATION_VIEW: degrees off the line, tilt); LIFT_STATIONS=id,id takes only those; the tower's 800 m orbit, 12
  // frames 0.15° apart, for the far lattice's pixels.
  const STATION_VIEW: Record<string, [number, number]> = {
    'station:n281223528': [60, 40], 'station:n281223529': [35, 45],
  };
  const STATIONS = process.env.LIFT_STATIONS?.split(',') ?? null;
  test('review screenshots lifts-station (every matched station)', async ({ page }, info) => {
    test.skip(ONLY !== null && !ONLY.includes('lifts-station'), 'not asked for');
    test.skip(info.project.name !== 'portrait', 'portrait only');
    test.setTimeout(3_600_000);
    const features = JSON.parse(readFileSync('public/data/features.json', 'utf8')) as MapFeatures;
    const matches = (JSON.parse(readFileSync('public/data/buildings/index.json', 'utf8')) as BuildingIndex).matches;
    await open(page, { still: '1', quality: 'medium', time: NOON });
    for (const lift of features.lifts) {
      for (const end of [0, 1] as const) {
        const id = lift.stationIds[end];
        if (!matches[id] || (STATIONS !== null && !STATIONS.includes(id))) continue;
        const [off, tilt] = process.env.STATION_CAM?.split(',').map(Number) ?? STATION_VIEW[id] ?? [35, 22];
        const i = end === 0 ? 0 : lift.supports.length - 1;
        const p = lift.supports[i];
        const { dx, dz } = supportAxis(lift, i);
        // Looking back at the station from its line, `off` degrees off it; fix round 4: and from the opposite side
        // (-far), so that what its building hides from the one side shows from the other.
        const ux = (end === 0 ? -dx : dx);
        const uz = (end === 0 ? -dz : dz);
        for (const [side, turn] of [['', 0], ['-far', 180]] as const) {
          if (side && process.env.LIFTS_HIDDEN) continue;
          const c = Math.cos((off + turn) * DEG);
          const sn = Math.sin((off + turn) * DEG);
          const vx = ux * c - uz * sn;
          const vz = ux * sn + uz * c;
          const cam = { tx: p.x, tz: p.z, distance: 250, azimuth: (Math.atan2(vx, -vz) + 2 * Math.PI) % (2 * Math.PI), tilt: tilt * DEG };
          await page.evaluate((v) => { window.__garmisch.setCamera(v); return window.__garmisch.settle(); }, cam);
          // LIFTS_HIDDEN=1: the same picture without the lifts, to tell their pixels from the buildings'.
          if (process.env.LIFTS_HIDDEN) await page.evaluate(() => window.__garmisch.showLifts(false).then(() => window.__garmisch.settle()));
          await page.screenshot({ path: `${dir}/lifts-station-${id.replace(/[^a-z0-9]/gi, '_')}${side}-${info.project.name}.png` });
        }
      }
    }
  });
  const series: Record<string, View[]> = {
    'lifts-orbit30': Array.from({ length: 12 }, (_, k) => ({ tx: -638, tz: 836, distance: 400, azimuthDeg: 60 + (30 * k) / 11, tiltDeg: 18 })),
    'lifts-dolly': Array.from({ length: 12 }, (_, k) => ({ tx: -551, tz: 1453, distance: 300 * 10 ** (k / 11), azimuthDeg: 171.6, tiltDeg: 14 })),
    'lifts-orbit800': Array.from({ length: 12 }, (_, k) => ({ tx: -6202, tz: 3124, distance: 800, azimuthDeg: 290 + 0.15 * k, tiltDeg: 14 })),
  };
  for (const [name, frames] of Object.entries(series)) {
    test(`review screenshots ${name}`, async ({ page }, info) => {
      test.skip(ONLY !== null && !ONLY.includes(name), 'not asked for');
      test.skip(info.project.name !== 'portrait', 'portrait only');
      test.setTimeout(1_800_000);
      await open(page, { still: '1', quality: 'medium', time: NOON });
      for (const [k, v] of frames.entries()) {
        await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, state(v));
        await page.screenshot({ path: `${dir}/${name}-${String(k).padStart(2, '0')}-${info.project.name}.png` });
      }
    });
  }
  for (const view of ['overview', 'classic', 'zugspitze', 'farchant']) {
    test(`review screenshot lifts-preset-${view}`, async ({ page }, info) => {
      test.skip(ONLY !== null && !ONLY.includes(`lifts-preset-${view}`), 'not asked for');
      await open(page, { still: '1', quality: 'medium', time: NOON, view });
      await page.screenshot({ path: `${dir}/lifts-preset-${view}-${info.project.name}.png` });
    });
  }
});

/**
 * Task 5b part 2 (town streets): the towns from 300 m to 1.5 km, the stations' car parks and access roads, the station
 * yard, the places where streets meet main roads, car parks and the railway, close; noon, low sun and night for
 * Garmisch and Farchant; fly-outs over Garmisch and Farchant through the streets' hand-over from mask level 2 to 1; the
 * presets. Portrait at the phone's density, and one landscape per place. REVIEW_PREFIX names the set (p2 by default).
 */
const P2 = process.env.REVIEW_PREFIX ?? 'p2';
const P2_LANDSCAPE = ['garmisch-600m', 'ludwig-600m', 'farchant-400m', 'grainau-600m', 'hausberg-450m', 'kreuzeck-450m', 'yard-600m'];
const at = (tx: number, tz: number, distance: number, tiltDeg = 40, azimuthDeg = 200): View5b => ({ tx, tz, distance, azimuthDeg, tiltDeg });
const GARMISCH_P2 = at(1000, -2000, 600, 35);
const FARCHANT_P2 = at(2786, -6502, 400, 40);
const VIEWS_P2: Record<string, [View5b, (keyof typeof T5B)[]]> = {
  'garmisch-300m': [{ ...GARMISCH_P2, distance: 300 }, ['noon']],
  'garmisch-600m': [GARMISCH_P2, ['noon', 'low-sun', 'night']],
  'garmisch-1500m': [{ ...GARMISCH_P2, distance: 1500 }, ['noon']],
  'ludwig-300m': [at(2230, -2250, 300), ['noon']],
  'ludwig-600m': [at(2230, -2250, 600), ['noon']],
  'farchant-400m': [FARCHANT_P2, ['noon', 'low-sun', 'night']],
  'farchant-1km': [{ ...FARCHANT_P2, distance: 1000, tiltDeg: 35 }, ['noon']],
  'grainau-600m': [at(-3300, -250, 600), ['noon']],
  'hausberg-450m': [at(1569, -1032, 450, 45), ['noon']],
  'kreuzeck-450m': [at(-736, 171, 450, 45), ['noon']],
  ...Object.fromEntries([300, 600, 1500].map((d) => [`yard-${d}m`, [{ ...YARD_5B, distance: d }, ['noon']]])),
  // The places where streets meet main roads, car parks and the railway, close.
  'c-farchant-line': [at(2911, -6329, 250, 50), ['noon']],
  'c-rail-south-farchant': [at(3069, -7320, 250, 50), ['noon']],
  'c-b23-ausserfernbahn': [at(-6400, -905, 250, 50), ['noon']],
  'c-b23-tooth': [at(-9252, -587, 250, 50), ['noon']],
  'c-hausberg-stop': [at(1588, -1313, 250, 50), ['noon']],
  'c-hammersbach': [at(-3728, 208, 250, 50), ['noon']],
  'c-junction-2203': [at(2203, -2343, 250, 50), ['noon']],
  'c-junction-1278': [at(1278, -2033, 250, 50), ['noon']],
  'c-ludwigstrasse': [at(2230, -2250, 250, 50), ['noon']],
  'c-rack-fork': [at(1690, -1930, 500, 50), ['noon']],
  // A railway crossing a mask tile's edge (z = -6400), 300 m.
  'c-tile-edge': [at(2905, -6400, 300, 50), ['noon']],
  // Fly-outs through the streets' hand-over (level 2 into level 1).
  ...Object.fromEntries([1500, 3000, 4500, 6000, 7500, 9000].flatMap((d) => [
    [`flyout-garmisch-${d}m`, [{ ...GARMISCH_P2, distance: d }, ['noon']]],
    [`flyout-farchant-${d}m`, [{ ...FARCHANT_P2, distance: d, tiltDeg: 35 }, ['noon']]]])),
};
test.describe('task 5b part 2 at phone density', () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const view of ['classic', 'farchant', 'zugspitze']) {
    test(`review screenshot p2 preset ${view}`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright');
      await open(page, { still: '1', quality: 'medium', time: T5B.noon, view });
      await page.screenshot({ path: `${dir}/${P2}-preset-${view}-${info.project.name}.png` });
    });
  }
  for (const [name, [v, times]] of Object.entries(VIEWS_P2)) {
    for (const when of times) {
      test(`review screenshot p2 ${name} ${when}`, async ({ page }, info) => {
        test.skip(info.project.name !== 'portrait' && !(when === 'noon' && P2_LANDSCAPE.includes(name)), 'portrait, and one landscape per place');
        await open(page, { still: '1', quality: process.env.REVIEW_QUALITY ?? 'medium', time: T5B[when] });
        const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
        await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
        await page.screenshot({ path: `${dir}/${P2}-${name}-${when}-${info.project.name}.png` });
      });
    }
  }
});

/**
 * Task 5b part 2, fix round 1 (p2f1-, with REVIEW_PREFIX=p2f1 for the p2 set above): the street surfaces far wider than
 * a street, close; Garmisch at 6.8 and 8.2 km; a fly-out over Garmisch from 3 to 9 km in eight frames; and two slow
 * pans at quality high and the presets' 12° tilt, eight frames each, at 10 and 15 km. Portrait at the phone's density.
 */
const F1_VIEWS: Record<string, View5b & { quality?: string }> = {
  'w-rail-south-farchant': at(3097, -7363, 250, 50),
  'w-farchant-station': at(2917, -6496, 250, 50),
  'w-hausberg': at(1378, -1069, 250, 50),
  'w-kurpark': at(1939, -2164, 250, 50),
  'g-6800': { ...GARMISCH_P2, distance: 6800 },
  'g-8200': { ...GARMISCH_P2, distance: 8200 },
  ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7].map((i) => [`flyout8-garmisch-${i}`, { ...GARMISCH_P2, distance: Math.round(3000 + (6000 * i) / 7) }])),
  ...Object.fromEntries([7000, 10000, 15000].flatMap((d) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [
    `pan-high-${d / 1000}km-${i}`, { ...at(1000 + 4 * i, -2000, d, 12, 200), quality: 'high' }]))),
};
test.describe('task 5b part 2 fix 1 at phone density', () => {
  test.use({ deviceScaleFactor: 2.625 });
  for (const [name, v] of Object.entries(F1_VIEWS)) {
    test(`review screenshot p2f1 ${name}`, async ({ page }, info) => {
      test.skip(info.project.name !== 'portrait', 'the phone held upright');
      await open(page, { still: '1', quality: v.quality ?? process.env.REVIEW_QUALITY ?? 'medium', time: T5B.noon });
      const s = { tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
      await page.screenshot({ path: `${dir}/${P2}-${name}-noon-${info.project.name}.png` });
    });
  }
});

/**
 * Labels (task 9) at twice the pixel density, as on a phone; portrait, and landscape where named (-l): the four presets;
 * Garmisch from 1500 m; Farchant from 1 km; the Hausberg, Kreuzeck and Eibsee valley stations and their car parks from
 * 450 m, and the Hausberg's from 1.2 and 2.5 km; the Wankbahn's and Eckbauerbahn's car parks in Partenkirchen from 900 m; the Zugspitze summit; the Classic preset at night and with the labels off; and
 * a slow orbit at Classic, six frames 1° apart, logging the labels that come or go. Each picture logs the labels shown
 * and the placement's cost. Run with the name filter "labels".
 */
test.describe('labels', () => {
  test.use({ deviceScaleFactor: 2 });
  const NIGHT = '2026-12-21T21:00:00Z';
  type View = { tx: number; tz: number; distance: number; azimuthDeg: number; tiltDeg: number; time?: string };
  const state = (v: View) => ({ tx: v.tx, tz: v.tz, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG });
  const log = async (page: Page, name: string) => {
    const [labels, st] = await page.evaluate(() => [window.__garmisch.labels(), window.__garmisch.labelStats()] as const);
    console.log(`LABELS ${name}: ${labels.length} shown, placed in ${st!.lastMs.toFixed(2)} ms (worst ${st!.worstMs.toFixed(2)} ms, `
      + `${st!.placements} placements): ${labels.map((l) => l.text).join(' | ')}`);
  };
  for (const view of ['overview', 'classic', 'zugspitze', 'farchant']) {
    test(`review screenshot labels-preset-${view}`, async ({ page }, info) => {
      await open(page, { still: '1', quality: 'medium', time: TIME, view, labels: 'on' });
      await log(page, `${view}-${info.project.name}`);
      await page.screenshot({ path: `${dir}/labels-preset-${view}-${info.project.name}.png` });
    });
  }
  const VIEWS: Record<string, View> = {
    'labels-garmisch-1500': { tx: 800, tz: -2100, distance: 1500, azimuthDeg: 200, tiltDeg: 35 },
    'labels-farchant-1000': { tx: 2720, tz: -6560, distance: 1000, azimuthDeg: 200, tiltDeg: 30 },
    'labels-hausberg-450': { tx: 1470, tz: -1060, distance: 450, azimuthDeg: 160, tiltDeg: 40 },
    'labels-hausberg-1200': { tx: 1470, tz: -1060, distance: 1200, azimuthDeg: 160, tiltDeg: 35 },
    'labels-hausberg-2500': { tx: 1500, tz: -1060, distance: 2500, azimuthDeg: 180, tiltDeg: 30 },
    'labels-kreuzeck-450': { tx: -790, tz: 120, distance: 450, azimuthDeg: 180, tiltDeg: 40 },
    'labels-eibsee-450': { tx: -6050, tz: 1980, distance: 450, azimuthDeg: 180, tiltDeg: 40 },
    'labels-wankbahn-900': { tx: 2350, tz: -3550, distance: 900, azimuthDeg: 180, tiltDeg: 40 },
    'labels-eckbauerbahn-900': { tx: 3340, tz: -1240, distance: 900, azimuthDeg: 180, tiltDeg: 40 },
    'labels-zugspitze-summit': { tx: -6497, tz: 5928, distance: 800, azimuthDeg: 30, tiltDeg: 25 },
  };
  for (const [name, v] of Object.entries(VIEWS)) {
    test(`review screenshot ${name}`, async ({ page }, info) => {
      test.skip(info.project.name === 'landscape' && name !== 'labels-garmisch-1500', 'portrait, and Garmisch in landscape');
      await open(page, { still: '1', quality: 'medium', time: v.time ?? TIME, labels: 'on' });
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, state(v));
      await log(page, `${name}-${info.project.name}`);
      await page.screenshot({ path: `${dir}/${name}-${info.project.name}.png` });
    });
  }
  test('review screenshot labels-classic-night', async ({ page }, info) => {
    test.skip(info.project.name === 'landscape', 'portrait');
    await open(page, { still: '1', quality: 'medium', time: NIGHT, view: 'classic', labels: 'on' });
    await log(page, `classic-night-${info.project.name}`);
    await page.screenshot({ path: `${dir}/labels-classic-night-${info.project.name}.png` });
  });
  test('review screenshot labels-off', async ({ page }, info) => {
    test.skip(info.project.name === 'landscape', 'portrait');
    await open(page, { still: '1', quality: 'medium', time: TIME, view: 'classic', labels: 'on' });
    await page.evaluate(() => window.__garmisch.setLabels(false));
    await page.screenshot({ path: `${dir}/labels-off-${info.project.name}.png` });
  });
  test('review screenshots labels-orbit (six frames 1° apart at Classic)', async ({ page }, info) => {
    test.skip(info.project.name === 'landscape', 'portrait');
    test.setTimeout(400_000);
    await open(page, { still: '1', quality: 'medium', time: TIME, view: 'classic', labels: 'on' });
    const home = await page.evaluate(() => window.__garmisch.getCamera());
    let before: string[] = [];
    for (let k = 0; k < 6; k++) {
      await page.evaluate((a) => { window.__garmisch.setCamera({ azimuth: a }); return window.__garmisch.settle(); }, home.azimuth + k * DEG);
      const ids = (await page.evaluate(() => window.__garmisch.labels())).map((l) => l.text);
      if (k > 0) console.log(`ORBIT ${k}: gone ${before.filter((t) => !ids.includes(t)).join(', ') || '-'}; came ${ids.filter((t) => !before.includes(t)).join(', ') || '-'}`);
      before = ids;
      await log(page, `orbit-${k}`);
      await page.screenshot({ path: `${dir}/labels-orbit-${k}-${info.project.name}.png` });
    }
  });
});

/**
 * Tap cards (task 10) at twice the pixel density, as on a phone, portrait and landscape: a tap (touch input) on the
 * Kandahar from 1.2 km (and then seen from 6 km), the Hausbergbahn mid-span, the Kreuzeckbahn's valley station, the
 * Kreuzalm (a building), the Trögelhütte (a chalet) and a cross-country track at Farchant: each card with its highlight
 * on the map; and the Hausbergbahn with the labels on.
 * Run with the name filter "cards".
 */
test.describe('cards', () => {
  test.use({ deviceScaleFactor: 2 });
  const f: MapFeatures = JSON.parse(readFileSync('public/data/features.json', 'utf8'));
  const kandahar = f.pistes.find((p) => p.name === 'Kandahar-Abfahrt')!;
  const seg = kandahar.segments.map((i) => f.segments[i]).filter((s) => !s.area).sort((a, b) => b.line.length - a.line.length)[0];
  const k = 3 * Math.floor(seg.line.length / 6);
  const hausberg = f.lifts.find((l) => l.name === 'Hausbergbahn')!;
  const mid = liftMidpoint(hausberg);
  const station = f.stations.find((s) => s.name === 'Kreuzeckbahn Talstation')!;
  const hut = f.pois.find((p) => p.name === 'Kreuzalm')!;
  const chalet = f.pois.find((p) => p.name === 'Trögelhütte')!;
  const track = f.nordic.find((t) => t.id === 'nordic:w1348482753')!;
  const j = 3 * Math.floor(track.line.length / 6);
  // Rings (fix round 2): six places, each from two headings.
  const gorge = f.pois.find((p) => p.name === 'Höllentaleingangshütte')!;
  const slopeModel = f.stations.find((s) => s.id === 'station:n294251655')!;
  const slopeBuilding = f.stations.find((s) => s.id === 'station:n259598756')!;
  const hausbergValley = f.stations.find((s) => s.id === 'station:n271150601')!;
  const RING_PLACES: Record<string, { p: { x: number; y: number; z: number }; distance: number; headings: [number, number] }> = {
    kreuzeck: { p: station, distance: 600, headings: [200, 40] },
    hausberg: { p: hausbergValley, distance: 500, headings: [180, 300] },
    gorge: { p: gorge, distance: 400, headings: [160, 330] },
    'slope-model': { p: slopeModel, distance: 500, headings: [200, 60] },
    'slope-building': { p: slopeBuilding, distance: 600, headings: [20, 230] },
    'hut-gentle': { p: hut, distance: 600, headings: [200, 20] },
  };
  type Shot = { at: [number, number, number] | [number, number]; distance: number; azimuthDeg: number; tiltDeg: number; labels?: boolean;
    /** After the tap, the camera moves this far out. */
    then?: number };
  const SHOTS: Record<string, Shot> = {
    'card-piste': { at: [seg.line[k], seg.line[k + 2]], distance: 1200, azimuthDeg: 200, tiltDeg: 40 },
    'card-piste-6km': { at: [seg.line[k], seg.line[k + 2]], distance: 1200, azimuthDeg: 200, tiltDeg: 40, then: 6000 },
    'card-lift': { at: mid, distance: 1500, azimuthDeg: 250, tiltDeg: 30 },
    'card-station': { at: [station.x, station.y + 5, station.z], distance: 600, azimuthDeg: 200, tiltDeg: 35 },
    'card-hut': { at: [hut.x, hut.y + 3, hut.z], distance: 700, azimuthDeg: 200, tiltDeg: 35 },
    'card-chalet': { at: [chalet.x, chalet.y + 3, chalet.z], distance: 500, azimuthDeg: 200, tiltDeg: 35 },
    'card-nordic': { at: [track.line[j], track.line[j + 2]], distance: 1200, azimuthDeg: 200, tiltDeg: 40 },
    'card-labels': { at: mid, distance: 1500, azimuthDeg: 250, tiltDeg: 30, labels: true },
  };
  for (const [place, v] of Object.entries(RING_PLACES)) {
    for (const h of v.headings) SHOTS[`ring-${place}-${h}`] = { at: [v.p.x, v.p.y + 3, v.p.z], distance: v.distance, azimuthDeg: h, tiltDeg: 35 };
  }
  for (const [name, v] of Object.entries(SHOTS)) {
    test(`review screenshot ${name}`, async ({ page }, info) => {
      await open(page, { still: '1', quality: 'medium', time: TIME, labels: v.labels ? 'on' : 'off' });
      const [x, z] = v.at.length === 2 ? v.at : [v.at[0], v.at[2]];
      const s = { tx: x, tz: z, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
      await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, s);
      const y = v.at.length === 3 ? v.at[1] : await page.evaluate(([a, b]) => window.__garmisch.heightAt(a, b), [x, z]);
      const p = await page.evaluate(([a, b, c]) => window.__garmisch.project(a, b, c), [x, y, z]);
      const cdp = await page.context().newCDPSession(page);
      for (const type of ['touchStart', 'touchEnd'] as const) {
        await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ id: 0, x: p.x, y: p.y }] });
      }
      await cdp.detach();
      if (v.then) await page.evaluate((d) => window.__garmisch.setCamera({ distance: d }), v.then);
      await page.evaluate(() => window.__garmisch.settle());
      console.log(`CARD ${name}-${info.project.name}: ${JSON.stringify(await page.evaluate(() => window.__garmisch.card()))}`);
      await page.screenshot({ path: `${dir}/${name}-${info.project.name}.png` });
    });
  }
});

/**
 * Task 12, the full map at twice the pixel density, portrait and landscape, medium quality: each preset and each review
 * view (views.ts), noon (classic-night at night); a tap card on the Kandahar where trees stand on it (classic-close);
 * and each preset with the labels on. Run with the name filter "task 12".
 */
test.describe('task 12', () => {
  test.use({ deviceScaleFactor: 2 });
  for (const v of [...PRESET_NAMES, ...Object.keys(REVIEW_VIEWS)]) {
    test(`review screenshot task 12 ${v}`, async ({ page }, info) => {
      await openView(page, open, v, { quality: 'medium' });
      await page.screenshot({ path: `${dir}/${v}-${info.project.name}.png` });
    });
  }
  for (const v of PRESET_NAMES) {
    test(`review screenshot task 12 labels ${v}`, async ({ page }, info) => {
      await openView(page, open, v, { quality: 'medium', labels: 'on' });
      console.log(`LABELS ${v}-${info.project.name}: ${(await page.evaluate(() => window.__garmisch.labels())).map((l) => l.text).join(' | ')}`);
      await page.screenshot({ path: `${dir}/labels-${v}-${info.project.name}.png` });
    });
  }
  test('review screenshot task 12 card over forest', async ({ page }, info) => {
    await openView(page, open, 'classic-close', { quality: 'medium' });
    // The Kandahar's centreline point nearest the middle of the screen: it runs through the forest there.
    const f: MapFeatures = JSON.parse(readFileSync('public/data/features.json', 'utf8'));
    const size = page.viewportSize()!;
    let best: { x: number; y: number; d: number } | null = null;
    for (const i of KANDAHAR.segments) {
      const seg = f.segments[i];
      if (seg.area) continue;
      for (let k = 0; k < seg.line.length; k += 3) {
        const [x, z] = [seg.line[k], seg.line[k + 2]];
        const y = await page.evaluate(([a, b]) => window.__garmisch.heightAt(a, b), [x, z]);
        const p = await page.evaluate(([a, b, c]) => window.__garmisch.project(a, b, c), [x, y, z]);
        if (!p.visible || p.y > size.height - 200 || p.y < 100) continue;
        const d = Math.hypot(p.x - size.width / 2, p.y - size.height / 2);
        if (!best || d < best.d) best = { x: p.x, y: p.y, d };
      }
    }
    const cdp = await page.context().newCDPSession(page);
    for (const type of ['touchStart', 'touchEnd'] as const) {
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ id: 0, x: best!.x, y: best!.y }] });
    }
    await cdp.detach();
    await page.evaluate(() => window.__garmisch.settle());
    console.log(`CARD card-over-forest-${info.project.name}: ${JSON.stringify(await page.evaluate(() => window.__garmisch.card()))}`);
    await page.screenshot({ path: `${dir}/card-over-forest-${info.project.name}.png` });
  });
});

/**
 * Stage 4B task 3, the live sky: each test sky over each preset (medium, noon), the fixture's own sky (live=fixture, its
 * clock on 5 December 2026) over each preset, and two frames 10 s apart of the broken deck at the classic preset for the
 * drift. Run with the name filter "4b-3".
 */
test.describe('4b-3', () => {
  for (const v of PRESET_NAMES) {
    test(`review screenshot 4b-3 test skies ${v}`, async ({ page }, info) => {
      test.setTimeout(900_000);
      await open(page, { still: '1', quality: 'medium', time: TIME, view: v });
      for (const kind of ['clear', 'broken-low', 'overcast-mid', 'sea-of-fog', 'summit-in-cloud'] as const) {
        await page.evaluate((k) => window.__garmisch.setTestSky(k), kind);
        await page.screenshot({ path: `${dir}/${kind}-${v}-${info.project.name}.png` });
      }
    });
    test(`review screenshot 4b-3 fixture sky ${v}`, async ({ page }, info) => {
      test.setTimeout(900_000);
      await open(page, { still: '1', quality: 'medium', view: v, live: 'fixture', time: '2026-12-05T10:00:00Z' });
      await page.waitForFunction(() => window.__garmisch.live().snapshot() !== null);
      await page.evaluate(() => window.__garmisch.frame());
      console.log(`SKY ${v}: ${JSON.stringify(await page.evaluate(() => window.__garmisch.skyLight()))}`);
      await page.screenshot({ path: `${dir}/fixture-sky-${v}-${info.project.name}.png` });
    });
  }
  test('review screenshot 4b-3 drift', async ({ page }, info) => {
    test.setTimeout(900_000);
    await open(page, { still: '1', quality: 'medium', time: TIME, view: 'classic' });
    await page.evaluate(() => window.__garmisch.setTestSky('broken-low'));
    await page.screenshot({ path: `${dir}/drift-0s-${info.project.name}.png` });
    await page.evaluate((t) => window.__garmisch.setTime(new Date(Date.parse(t) + 10_000).toISOString()), TIME);
    await page.evaluate(() => window.__garmisch.frame());
    await page.screenshot({ path: `${dir}/drift-10s-${info.project.name}.png` });
  });
});

/**
 * Stage 4B task 4, rain and snow: each test rain over each preset by day (medium, noon) and over the overview, classic
 * and farchant presets at dusk; the veil alone (its test mode) at the classic preset; the fixture's own weather over
 * each preset (live=fixture: its radar is too old to show, so nothing is drawn) and its settings sheet with the time
 * chip's note; two frames 0.5 s apart of the particles at the classic preset; and a far, low view across the rain in the
 * east for its shafts. Run with the name filter "4b-4".
 */
test.describe('4b-4', () => {
  const RAINS = ['rain-east', 'snow-all', 'mixed-by-height'] as const;
  const DUSK = '2026-12-21T15:30:00Z';
  for (const v of PRESET_NAMES) {
    test(`review screenshot 4b-4 test rains ${v}`, async ({ page }, info) => {
      test.setTimeout(1_200_000);
      await open(page, { still: '1', quality: 'medium', time: TIME, view: v });
      for (const kind of RAINS) {
        await page.evaluate((k) => window.__garmisch.setTestRain(k), kind);
        console.log(`PRECIP ${kind} ${v}: ${JSON.stringify(await page.evaluate(() => window.__garmisch.precipStats()))}`);
        await page.screenshot({ path: `${dir}/${kind}-${v}-day-${info.project.name}.png` });
        if (v === 'classic' || v === 'farchant') {
          await page.evaluate(() => window.__garmisch.precipDebug('veil'));
          await page.screenshot({ path: `${dir}/veil-${kind}-${v}-${info.project.name}.png` });
          await page.evaluate(() => window.__garmisch.precipDebug(null));
        }
      }
      if (v === 'zugspitze') return;
      await page.evaluate((t) => { window.__garmisch.setTime(t); return window.__garmisch.settle(); }, DUSK);
      for (const kind of RAINS) {
        await page.evaluate((k) => window.__garmisch.setTestRain(k), kind);
        await page.screenshot({ path: `${dir}/${kind}-${v}-dusk-${info.project.name}.png` });
      }
    });
    test(`review screenshot 4b-4 fixture weather ${v}`, async ({ page }, info) => {
      test.setTimeout(900_000);
      await open(page, { still: '1', quality: 'medium', view: v, live: 'fixture', time: '2026-12-05T10:00:00Z' });
      await page.waitForFunction(() => window.__garmisch.live().snapshot() !== null);
      await page.waitForFunction(() => window.__garmisch.precipNote() !== '', undefined, { timeout: 60_000 });
      await page.evaluate(() => window.__garmisch.frame());
      console.log(`PRECIP fixture ${v}: ${JSON.stringify(await page.evaluate(() => window.__garmisch.precipStats()))}, `
        + `note "${await page.evaluate(() => window.__garmisch.precipNote())}"`);
      await page.screenshot({ path: `${dir}/fixture-weather-${v}-${info.project.name}.png` });
      if (v !== 'classic') return;
      await page.locator('#open-settings').click();
      await page.waitForFunction(() => document.getElementById('time-note')?.textContent !== '');
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${dir}/fixture-weather-settings-${info.project.name}.png` });
    });
  }
  test('review screenshot 4b-4 particles', async ({ page }, info) => {
    test.setTimeout(900_000);
    await open(page, { still: '1', quality: 'medium', time: TIME, view: 'classic' });
    for (const kind of ['rain-east', 'snow-all'] as const) {
      await page.evaluate((k) => window.__garmisch.setTestRain(k), kind);
      // the classic view looks at the front's west: the rain on the far side of it
      if (kind === 'rain-east') {
        await page.evaluate(() => { window.__garmisch.setCamera({ tx: 1800, tz: -3200 }); return window.__garmisch.settle(); });
      }
      await page.evaluate((t) => { window.__garmisch.setTime(t); return window.__garmisch.frame(); }, TIME);
      await page.screenshot({ path: `${dir}/particles-${kind}-0s-${info.project.name}.png` });
      await page.evaluate((t) => { window.__garmisch.setTime(new Date(Date.parse(t) + 500).toISOString()); return window.__garmisch.frame(); }, TIME);
      await page.screenshot({ path: `${dir}/particles-${kind}-0.5s-${info.project.name}.png` });
    }
  });
  test('review screenshot 4b-4 shafts', async ({ page }, info) => {
    test.setTimeout(900_000);
    await open(page, { still: '1', quality: 'medium', time: TIME, view: 'classic' });
    await page.evaluate(() => window.__garmisch.setTestRain('rain-east'));
    // from the west, low, across the dry valley at the rain beyond the front
    await page.evaluate(() => { window.__garmisch.setCamera({ tx: 1500, tz: -2500, distance: 8000, azimuth: Math.PI / 2, tilt: 12 * Math.PI / 180 }); return window.__garmisch.settle(); });
    console.log(`PRECIP shafts: ${JSON.stringify(await page.evaluate(() => window.__garmisch.precipStats()))}`);
    await page.screenshot({ path: `${dir}/shafts-rain-east-${info.project.name}.png` });
    await page.evaluate(() => window.__garmisch.precipDebug('veil'));
    await page.screenshot({ path: `${dir}/shafts-veil-rain-east-${info.project.name}.png` });
  });
});
