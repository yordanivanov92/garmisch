import { test } from '@playwright/test';
import { open } from '../helpers';

/**
 * Review pictures of rain and snow (collected only with REVIEW_DIR set, as ../review.spec.ts): each test rain at the
 * overview, classic and Farchant presets by day and at dusk, clear-skied and, for the rains, under a deck of cloud; and a
 * low look across the showers. `4b-4` in ../review.spec.ts has the first version's. RAINS and VIEWS (comma lists)
 * choose some. REVIEW_DIR=<dir> npx playwright test precip/review --project portrait --trace off
 */
const dir = process.env.REVIEW_DIR!;
const DAY = '2026-12-21T12:30:00Z', DUSK = '2026-12-21T15:30:00Z';
type Rain = Parameters<typeof window.__garmisch.setTestRain>[0];
const pick = <T extends string>(env: string | undefined, all: readonly T[]): readonly T[] => (env ? (env.split(',') as T[]) : all);
const RAINS = pick(process.env.RAINS, ['showers', 'rain-steady', 'snow-light', 'snow-all', 'snow-heavy', 'mixed-by-height'] as const);
const VIEWS = pick(process.env.VIEWS, ['overview', 'classic', 'farchant', 'low'] as const);
const TIMES = pick(process.env.TIMES, ['day', 'dusk'] as const);

for (const v of VIEWS) {
  test(`precipitation at ${v}`, async ({ page }, info) => {
    test.setTimeout(1_800_000);
    await open(page, { still: '1', sky: '1', quality: 'medium', time: DAY, view: v === 'low' ? 'overview' : v });
    if (v === 'low') {
      await page.evaluate(() => {
        window.__garmisch.setCamera({ tx: 0, tz: -1500, distance: 14_000, azimuth: 1.9, tilt: (13 * Math.PI) / 180 });
        return window.__garmisch.settle();
      });
    }
    for (const time of TIMES) {
      await page.evaluate((t) => { window.__garmisch.setTime(t); return window.__garmisch.settle(); }, time === 'day' ? DAY : DUSK);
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
