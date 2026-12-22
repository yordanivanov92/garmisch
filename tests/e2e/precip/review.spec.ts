import { test } from '@playwright/test';
import { open } from '../helpers';

/**
 * Review pictures of rain and snow (collected only with REVIEW_DIR set, as ../review.spec.ts): each test rain at the
 * overview, classic and Farchant presets by day, at dusk and at night, clear-skied and, for the showers, under a deck of
 * cloud; and low looks across the map, one across the showers and four at the headings between the axes. RAINS, VIEWS
 * and TIMES (comma lists) choose some. REVIEW_DIR=<dir> npx playwright test precip/review --project portrait --trace off
 */
const dir = process.env.REVIEW_DIR!;
const DAY = '2026-12-21T12:30:00Z', AT = { day: DAY, dusk: '2026-12-21T15:30:00Z', night: '2026-12-21T20:00:00Z' };
type Rain = Parameters<typeof window.__garmisch.setTestRain>[0];
const pick = <T extends string>(env: string | undefined, all: readonly T[]): readonly T[] => (env ? (env.split(',') as T[]) : all);
const RAINS = pick(process.env.RAINS, ['showers', 'rain-steady', 'snow-light', 'snow-all', 'snow-heavy', 'mixed-by-height'] as const);
const VIEWS = pick(process.env.VIEWS, ['overview', 'classic', 'farchant', 'low', 'd45', 'd135', 'd225', 'd315'] as const);
const TIMES = pick(process.env.TIMES, ['day', 'dusk', 'night'] as const);

for (const v of VIEWS) {
  test(`precipitation at ${v}`, async ({ page }, info) => {
    test.setTimeout(1_800_000);
    await open(page, { still: '1', sky: '1', quality: 'medium', time: DAY, view: v === 'overview' || v === 'classic' || v === 'farchant' ? v : 'overview' });
    if (v === 'low') {
      await page.evaluate(() => {
        window.__garmisch.setCamera({ tx: 0, tz: -500, distance: 13_000, azimuth: 3.56, tilt: (14 * Math.PI) / 180 });
        return window.__garmisch.settle();
      });
    }
    // low across the map at the headings between the axes
    if (v[0] === 'd') {
      await page.evaluate((deg) => {
        window.__garmisch.setCamera({ tx: 0, tz: 0, distance: 13_000, azimuth: (deg * Math.PI) / 180, tilt: (16 * Math.PI) / 180 });
        return window.__garmisch.settle();
      }, Number(v.slice(1)));
    }
    for (const time of TIMES) {
      await page.evaluate((t) => { window.__garmisch.setTime(t); return window.__garmisch.settle(); }, AT[time]);
      for (const kind of RAINS) {
        await page.evaluate((k) => window.__garmisch.setTestRain(k), kind as Rain);
        await page.screenshot({ path: `${dir}/${v}-${kind}-${time}-${info.project.name}.png` });
        if (kind === 'showers' && time === 'day') {
          await page.evaluate(() => window.__garmisch.setTestSky('summit-in-cloud'));
          await page.screenshot({ path: `${dir}/${v}-${kind}-${time}-cloud-${info.project.name}.png` });
          await page.evaluate(() => window.__garmisch.setTestSky(null));
        }
      }
    }
  });
}
