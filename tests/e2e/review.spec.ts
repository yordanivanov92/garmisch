import { test } from '@playwright/test';
import { open } from './helpers';

// Review screenshots of the four presets, at medium quality and a fixed winter noon. Runs only when
// REVIEW_DIR is set, for example: REVIEW_DIR=.cache/review/task-6 npx playwright test review --trace off
const dir = process.env.REVIEW_DIR;

for (const view of ['overview', 'classic', 'zugspitze', 'farchant']) {
  test(`review screenshot ${view}`, async ({ page }, info) => {
    test.skip(!dir, 'REVIEW_DIR is not set');
    await open(page, { still: '1', quality: 'medium', time: '2026-12-21T12:30:00Z', view });
    await page.screenshot({ path: `${dir}/${view}-${info.project.name}.png` });
  });
}
