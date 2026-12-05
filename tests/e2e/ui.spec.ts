import { expect, test, type Page } from '@playwright/test';
import { presetState } from '../../src/camera/mapCamera';
import { berlinMinutes } from '../../src/ui/settings';
import { hf } from '../unit/terrain';
import { activeIntervals, consoleErrors, meanBrightness, open, setHidden, watchTimers } from './helpers';

const TWO_PI = 2 * Math.PI;
/** Minutes between two times of day, the short way round midnight. */
const minutesApart = (a: number, b: number) => { const d = Math.abs(a - b) % 1440; return Math.min(d, 1440 - d); };
const camera = (page: Page) => page.evaluate(() => window.__garmisch.getCamera());
const stats = (page: Page) => page.evaluate(() => window.__garmisch.stats());
const frame = (page: Page) => page.evaluate(() => window.__garmisch.frame());

async function openSettings(page: Page) {
  await page.locator('#open-settings').click();
  await expect(page.locator('#settings')).toBeVisible();
}

async function closeSettings(page: Page) {
  await page.locator('#close-settings').click();
  await expect(page.locator('#settings')).toBeHidden();
}

test.afterEach(async ({ page }) => { expect(consoleErrors(page)).toEqual([]); });

test('HUD controls are there, with their copy', async ({ page }) => {
  await open(page, { still: '1' });
  await expect(page.locator('#go-classic')).toHaveText('Classic');
  await expect(page.locator('#go-zugspitze')).toHaveText('Zugspitze');
  await expect(page.locator('#go-farchant')).toHaveText('Farchant');
  await expect(page.locator('#compass')).toBeVisible();
  await expect(page.locator('#open-settings')).toBeVisible();
  await expect(page.locator('#settings')).toBeHidden();
  await expect(page.locator('#diag')).toBeHidden();
  for (const id of ['#go-classic', '#go-zugspitze', '#go-farchant', '#compass', '#open-settings']) {
    const box = (await page.locator(id).boundingBox())!;
    expect(box.width, id).toBeGreaterThanOrEqual(44);
    expect(box.height, id).toBeGreaterThanOrEqual(44);
  }
});

test('fly-to buttons', async ({ page }) => {
  await open(page, { still: '1' });
  await page.locator('#go-zugspitze').click();
  await frame(page);
  const cam = await camera(page);
  const want = presetState('zugspitze', hf);
  for (const k of ['tx', 'tz', 'distance', 'azimuth', 'tilt'] as const) expect(Math.abs(cam[k] - want[k]), k).toBeLessThan(1e-3);
  await expect(page.locator('#go-zugspitze')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#go-classic')).toHaveAttribute('aria-pressed', 'false');
  // Moving away from the preset clears its selected state.
  await page.evaluate(() => window.__garmisch.setCamera({ azimuth: 1 }));
  await frame(page);
  await expect(page.locator('#go-zugspitze')).toHaveAttribute('aria-pressed', 'false');
});

test('fly-to buttons fly in live mode', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 480 });
  await open(page, { time: '2026-12-21T12:30:00Z' });
  await page.locator('#go-farchant').click();
  expect(await page.evaluate(() => window.__garmisch.moving())).toBe(true);
  await expect.poll(() => page.evaluate(() => window.__garmisch.moving()), { timeout: 60_000 }).toBe(false);
  const cam = await camera(page);
  const want = presetState('farchant', hf);
  for (const k of ['tx', 'tz', 'distance', 'azimuth', 'tilt'] as const) expect(Math.abs(cam[k] - want[k]), k).toBeLessThan(1e-3);
});

test('compass resets north', async ({ page }) => {
  await open(page, { still: '1' });
  await page.evaluate(() => window.__garmisch.setCamera({ azimuth: 2 }));
  await frame(page);
  const before = await camera(page);
  // The needle points north: turned back by the azimuth.
  const needle = page.locator('#compass .needle');
  await expect(needle).toHaveAttribute('style', /rotate\(-2rad\)/);
  await page.locator('#compass').click();
  await frame(page);
  const after = await camera(page);
  expect(Math.min(after.azimuth, TWO_PI - after.azimuth)).toBeLessThan(1e-6);
  expect(after.tx).toBeCloseTo(before.tx, 6);
  expect(after.tz).toBeCloseTo(before.tz, 6);
  expect(after.distance).toBeCloseTo(before.distance, 6);
  expect(after.tilt).toBeCloseTo(before.tilt, 6);
});

test('quality persists', async ({ page }) => {
  await open(page, { still: '1' });
  await openSettings(page);
  await expect(page.locator('#q-medium')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#q-low').click();
  await expect(page.locator('#q-low')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#q-medium')).toHaveAttribute('aria-pressed', 'false');
  expect((await stats(page)).quality).toBe('low');
  await page.reload();
  await page.evaluate(() => window.__garmisch.ready);
  const s = await stats(page);
  expect(s.quality).toBe('low');
  expect(s.pixels).toBeLessThanOrEqual(1_200_000);
  await openSettings(page);
  await expect(page.locator('#q-low')).toHaveAttribute('aria-pressed', 'true');
});

test('Back (from the Android shell) closes the settings sheet; with nothing open it is left to the system', async ({ page }) => {
  await open(page, { still: '1' });
  const back = () => page.evaluate(() => window.garmischBack!());
  expect(await back()).toBe(false);
  await openSettings(page);
  expect(await back()).toBe(true);
  await expect(page.locator('#settings')).toBeHidden();
  expect(await back()).toBe(false);
});

/** The data credits the terrain's sources require (Tilezen's attribution list, the sources covering this area). */
const DATA_CREDITS = [
  'Mapzen',
  '© offene Daten Österreichs – Digitales Geländemodell (DGM) Österreich',
  'produced using Copernicus data and information funded by the European Union - EU-DEM layers',
  'ETOPO1 terrain data U.S. National Oceanic and Atmospheric Administration',
  'GMTED2010 and SRTM terrain data courtesy of the U.S. Geological Survey',
];

test('the settings credit the terrain data in full and the software by name and licence', async ({ page }) => {
  await open(page, { still: '1' });
  await openSettings(page);
  const credits = page.locator('#settings .credits');
  await credits.scrollIntoViewIfNeeded();
  await expect(credits).toBeVisible();
  for (const c of DATA_CREDITS) await expect(credits).toContainText(c);
  await expect(credits).toContainText('three.js');
  await expect(credits).toContainText('Capacitor');
  await expect(credits).toContainText('MIT');
});

test('the data notice ships next to the heights, and the bundle carries the software licences', async ({ page }) => {
  await open(page, { still: '1' });
  const fetchText = (url: string) => page.evaluate(async (u) => {
    const r = await fetch(u);
    return { ok: r.ok, text: await r.text() };
  }, url);
  const notice = await fetchText('data/NOTICE.md');
  expect(notice.ok).toBe(true);
  for (const c of DATA_CREDITS) expect(notice.text).toContain(c);
  const licences = await fetchText('LICENSES.txt');
  expect(licences.ok).toBe(true);
  expect(licences.text).toContain('Copyright © 2010-2026 three.js authors');
  expect(licences.text).toContain('Copyright (c) 2017-present Drifty Co.');
  expect(licences.text).toContain('Permission is hereby granted, free of charge');
});

test('diagnostics shows speed and chip', async ({ page }) => {
  await open(page, { still: '1' });
  await expect(page.locator('#diag')).toBeHidden();
  await openSettings(page);
  await expect(page.locator('#diag-toggle')).not.toBeChecked();
  await page.locator('#diag-toggle').check();
  await closeSettings(page);
  await expect(page.locator('#diag')).toBeVisible();
  const s = await stats(page);
  await expect(page.locator('#diag')).toHaveText(/fps/i);
  await expect(page.locator('#diag')).toContainText(s.gpu);
  await expect(page.locator('#diag')).toContainText('Medium');
  await openSettings(page);
  await page.locator('#diag-toggle').uncheck();
  await expect(page.locator('#diag')).toBeHidden();
});

test('diag=1 shows diagnostics from the start', async ({ page }) => {
  await open(page, { still: '1', diag: '1' });
  await expect(page.locator('#diag')).toBeVisible();
  await expect(page.locator('#diag')).toHaveText(/fps/i);
  await openSettings(page);
  await expect(page.locator('#diag-toggle')).toBeChecked();
});

test('time of day starts on Now, or on the time asked for', async ({ page }) => {
  await open(page, { still: '1' });
  await openSettings(page);
  await expect(page.locator('#time-now')).toBeChecked();
  const now = berlinMinutes(new Date());
  expect(minutesApart(Number(await page.locator('#time-slider').inputValue()), now)).toBeLessThanOrEqual(2);
  await open(page, { still: '1', time: '2026-12-21T12:30:00Z' });
  await openSettings(page);
  await expect(page.locator('#time-now')).not.toBeChecked();
  await expect(page.locator('#time-slider')).toHaveValue(String(13 * 60 + 30));
  await expect(page.locator('#time-label')).toHaveText('13:30');
});

test('time slider moves the sun and turns Now off', async ({ page }) => {
  await open(page, { still: '1' });
  await openSettings(page);
  await page.locator('#time-slider').fill('720');
  await expect(page.locator('#time-now')).not.toBeChecked();
  await expect(page.locator('#time-label')).toHaveText('12:00');
  await closeSettings(page);
  await frame(page);
  const noon = await meanBrightness(page);
  await openSettings(page);
  await page.locator('#time-slider').fill('1320');
  await expect(page.locator('#time-label')).toHaveText('22:00');
  await closeSettings(page);
  await frame(page);
  const night = await meanBrightness(page);
  expect(night).toBeLessThan(noon);
  expect(night).toBeGreaterThan(40);
  // Now on again: back to the clock.
  await openSettings(page);
  await page.locator('#time-now').check();
  const now = berlinMinutes(new Date());
  expect(minutesApart(Number(await page.locator('#time-slider').inputValue()), now)).toBeLessThanOrEqual(2);
});

test('rotation keeps the picture right', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await open(page, { still: '1', quality: 'high' });
  const before = await camera(page);
  await page.setViewportSize({ width: 915, height: 412 });
  await expect.poll(() => page.evaluate(() => window.__garmisch.aspect())).toBeCloseTo(915 / 412, 2);
  await frame(page);
  const box = (await page.locator('canvas').boundingBox())!;
  expect(box).toEqual({ x: 0, y: 0, width: 915, height: 412 });
  expect(await camera(page)).toEqual(before);
  expect((await stats(page)).pixels).toBeLessThanOrEqual(4_000_000);
});

test('settings sheet opens and closes, and the scrim closes it too', async ({ page }) => {
  await open(page, { still: '1' });
  await openSettings(page);
  await expect(page.locator('#settings')).toContainText('Quality');
  await expect(page.locator('#settings')).toContainText('Time of day');
  await closeSettings(page);
  await openSettings(page);
  await page.mouse.click(8, 8 + 200); // on the scrim, away from the sheet
  await expect(page.locator('#settings')).toBeHidden();
});

test('the clock and the diagnostics pause while the app is hidden, and catch up at once when it is back', async ({ page }) => {
  await watchTimers(page);
  await open(page, { still: '1', diag: '1' });
  // "Now" is on (10 s clock) and diagnostics are shown (refreshed every 500 ms).
  expect(await activeIntervals(page)).toEqual([500, 10_000]);
  await setHidden(page, true);
  expect(await activeIntervals(page)).toEqual([]);
  const fps = page.locator('#diag [data-k="fps"]');
  await fps.evaluate((el) => { el.textContent = 'stale'; });
  await page.waitForTimeout(1200);
  await expect(fps).toHaveText('stale');
  await setHidden(page, false);
  expect(await activeIntervals(page)).toEqual([500, 10_000]);
  expect(await fps.textContent()).toMatch(/fps/); // refreshed on the spot, not half a second later
  // With "Now" off there is no clock to run, hidden or not.
  await openSettings(page);
  await page.locator('#time-slider').fill('600');
  expect(await activeIntervals(page)).toEqual([500]);
});
