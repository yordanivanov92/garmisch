import { test } from '@playwright/test';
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
};

for (const [name, v] of Object.entries(CLOSE)) {
  test(`review screenshot ${name}`, async ({ page }, info) => {
    await open(page, { still: '1', quality: 'medium', time: TIME });
    const t = hf.proj.toWorld(v.lat, v.lon);
    const s = { tx: t.x, tz: t.z, distance: v.distance, azimuth: v.azimuthDeg * DEG, tilt: v.tiltDeg * DEG };
    await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.frame(); }, s);
    await page.screenshot({ path: `${dir}/${name}-${info.project.name}.png` });
  });
}
