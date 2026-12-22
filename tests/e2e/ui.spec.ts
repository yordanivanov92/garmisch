import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { presetState } from '../../src/camera/mapCamera';
import type { Attribution, MapFeatures } from '../../src/data/formats';
import { creditLines } from '../../src/ui/attribution';
import { berlinMinutes } from '../../src/ui/settings';
import { FIXTURE_DIR } from '../fixtures/serve';
import { hf } from '../unit/terrain';
import { activeIntervals, cheapRaster, expect, meanBrightness, open, setHidden, test, testConsoleErrors, watchTimers } from './helpers';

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

test.afterEach(() => { expect(testConsoleErrors()).toEqual([]); });

test('HUD controls are there, with their copy', async ({ map: page }) => {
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

test('fly-to buttons', async ({ map: page }) => {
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

test.describe(() => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('fly-to buttons fly in live mode', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 480 });
    // The camera only: no pixel is read.
    await cheapRaster(page);
    await open(page, { still: 'open', time: '2026-12-21T12:30:00Z' });
    await page.locator('#go-farchant').click();
    expect(await page.evaluate(() => window.__garmisch.moving())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__garmisch.moving()), { timeout: 60_000 }).toBe(false);
    const cam = await camera(page);
    const want = presetState('farchant', hf);
    for (const k of ['tx', 'tz', 'distance', 'azimuth', 'tilt'] as const) expect(Math.abs(cam[k] - want[k]), k).toBeLessThan(1e-3);
  });
});

test('compass resets north', async ({ map: page }) => {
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

test.describe(() => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('quality persists', async ({ page }) => {
    await cheapRaster(page);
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
});

test('Back (from the Android shell) closes the settings sheet; with nothing open it is left to the system', async ({ map: page }) => {
  await open(page, { still: '1' });
  const back = () => page.evaluate(() => window.garmischBack!());
  expect(await back()).toBe(false);
  await openSettings(page);
  expect(await back()).toBe(true);
  await expect(page.locator('#settings')).toBeHidden();
  expect(await back()).toBe(false);
});

test('the settings credit the map data and the software by name and licence, and nothing of the first version\'s terrain', async ({ map: page }) => {
  await open(page, { still: '1' });
  await openSettings(page);
  const credits = page.locator('#settings .credits');
  await credits.scrollIntoViewIfNeeded();
  await expect(credits).toBeVisible();
  // The map data's lines as the app makes them from what is served: attribution.json once the bake ships it, the
  // built-in lines until then.
  const served = await page.evaluate(async () => {
    const r = await fetch('data/attribution.json');
    try { return r.ok ? await r.json() : null; } catch { return null; }
  });
  await expect(page.locator('#attribution p')).toHaveText(creditLines(served).lines);
  await expect(credits).toContainText('three.js');
  await expect(credits).toContainText('Capacitor');
  await expect(credits).toContainText('MIT');
  // The first version's heights (Mapzen's terrain tiles) are no longer shipped, nor credited.
  await expect(credits).not.toContainText('Mapzen');
});

test('the data notice ships with the map data, and the bundle carries the software licences', async ({ map: page }) => {
  await open(page, { still: '1' });
  const fetchText = (url: string) => page.evaluate(async (u) => {
    const r = await fetch(u);
    return { ok: r.ok, text: await r.text() };
  }, url);
  const notice = await fetchText('data/NOTICE.md');
  expect(notice.ok).toBe(true);
  expect(notice.text).toContain('Quaternius (CC0)');
  expect(notice.text).not.toContain('Mapzen');
  const licences = await fetchText('LICENSES.txt');
  expect(licences.ok).toBe(true);
  expect(licences.text).toContain('Copyright © 2010-2026 three.js authors');
  expect(licences.text).toContain('Copyright (c) 2017-present Drifty Co.');
  expect(licences.text).toContain('Permission is hereby granted, free of charge');
});

test('diagnostics shows speed and chip', async ({ map: page }) => {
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

test.describe(() => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('time of day starts on Now, or on the time asked for', async ({ page }) => {
    await cheapRaster(page);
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
});

test('time slider moves the sun and turns Now off', async ({ map: page }) => {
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

test.describe(() => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  test('rotation keeps the picture right', async ({ page }) => {
    await cheapRaster(page);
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
});

test('settings sheet opens and closes, and the scrim closes it too', async ({ map: page }) => {
  await open(page, { still: '1' });
  await openSettings(page);
  await expect(page.locator('#settings')).toContainText('Quality');
  await expect(page.locator('#settings')).toContainText('Time of day');
  await closeSettings(page);
  await openSettings(page);
  await page.mouse.click(8, 8 + 200); // on the scrim, away from the sheet
  await expect(page.locator('#settings')).toBeHidden();
});

test.describe(() => {
  // A page of its own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  // "diag=1 shows diagnostics from the start" opens the same page (still, diag=1): it runs first on this one, and the
  // settings sheet it opens is closed again before the clock and diagnostics are watched.
  test('diag=1 shows diagnostics from the start; the clock and the diagnostics pause while the app is hidden, and catch up at once when it is back', async ({ page }) => {
    await cheapRaster(page);
    await watchTimers(page);
    await open(page, { still: '1', diag: '1' });
    await test.step('diag=1 shows diagnostics from the start', async () => {
      await expect(page.locator('#diag')).toBeVisible();
      await expect(page.locator('#diag')).toHaveText(/fps/i);
      await openSettings(page);
      await expect(page.locator('#diag-toggle')).toBeChecked();
    });
    await closeSettings(page);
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
});

test('hooks draw nothing yet', async ({ map: page }) => {
  const features = JSON.parse(readFileSync(`${FIXTURE_DIR}/features.json`, 'utf8')) as MapFeatures;
  const ids = { pistes: features.pistes.map((p) => p.id), lifts: features.lifts.map((l) => l.id), carParks: features.carParks.map((c) => c.id) };
  await open(page, { still: '1', time: '2026-12-21T12:30:00Z' }, { fixture: true });
  await frame(page);
  const triangles = (await stats(page)).triangles;
  const picture = await page.locator('canvas').screenshot();
  const stored = await page.evaluate((ids) => {
    const o = window.__garmisch.overlays;
    // The worst weather there is, everything full and every car park taken.
    o.weather.set({
      validAt: new Date(), haze: 1, sunScale: 0, approximate: true,
      cells: o.weatherCells().map((c) => ({ ...c, precipMmH: 8, snowFraction: 1, cloudCover: 1, cloudBaseM: 900 })),
      clouds: [{ x: 0, z: 0, baseY: 900, topY: 3000, radiusM: 2000, density: 1 }],
    });
    o.busyness.set({
      at: new Date(), estimate: false, pistes: Object.fromEntries(ids.pistes.map((id) => [id, 1])),
      lifts: Object.fromEntries(ids.lifts.map((id) => [id, 1])), queues: Object.fromEntries(ids.lifts.map((id) => [id, 300])),
    });
    o.carParks.set(Object.fromEntries(ids.carParks.map((id) => [id, 'occupied' as const])));
    return { cells: o.weather.get()?.cells.length, lifts: Object.keys(o.busyness.get()?.lifts ?? {}).length,
      carParks: Object.keys(o.carParks.get() ?? {}).length };
  }, ids);
  expect(stored).toEqual({ cells: 36, lifts: ids.lifts.length, carParks: ids.carParks.length });
  await frame(page);
  expect((await stats(page)).triangles).toBe(triangles);
  expect((await page.locator('canvas').screenshot()).equals(picture)).toBe(true);
});

const TREE_MODEL_CREDIT = 'Tree models: Quaternius (CC0)';
const WEATHER_CREDIT = 'Weather and snow measurements: Deutscher Wetterdienst (DWD), CC BY 4.0, via Bright Sky and opendata.dwd.de. '
  + 'Clouds, rain areas and snow cover are modelled from them.';
const BUILT_IN_CREDITS = {
  bvv: 'Terrain and 3D buildings: Bayerische Vermessungsverwaltung – www.geodaten.bayern.de, licence CC BY 4.0. '
    + 'Resampled, merged and simplified for this map.',
  osm: 'Pistes, lifts, huts, forest, water and roads: © OpenStreetMap contributors, ODbL.',
  copernicus: 'Terrain outside Bavaria produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space '
    + 'GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved. The organisations in charge of '
    + 'the Copernicus programme by law or by delegation do not incur any liability for any use of the Copernicus WorldDEM-30.',
};

test('attribution', async ({ map: page }) => {
  const attribution = JSON.parse(readFileSync(`${FIXTURE_DIR}/attribution.json`, 'utf8')) as Attribution;
  await open(page, { still: '1' }, { fixture: true });
  await openSettings(page);
  // The file's lines, then the tree models' and the weather service's credits, which the app always adds.
  await expect(page.locator('#attribution p')).toHaveText([...attribution.lines.map((l) => l.text), TREE_MODEL_CREDIT, WEATHER_CREDIT]);
  // One Credits block: software, the map data, and the weather credit last.
  await expect(page.locator('#settings h3', { hasText: 'Credits' })).toHaveCount(1);
  await expect(page.locator('#settings .credits p').last()).toHaveText(WEATHER_CREDIT);
  // The first version's Mapzen credits are gone.
  await expect(page.locator('#settings')).not.toContainText('Mapzen');
  // Each source's line is a link that opens outside the app, as large as a finger; the tree models' has no address.
  const links = page.locator('#attribution a');
  expect(await links.evaluateAll((as) => (as as HTMLAnchorElement[]).map((a) => [a.textContent, a.getAttribute('href'), a.target, a.rel])))
    .toEqual([...attribution.lines.map((l) => [l.text, l.url, '_blank', 'noopener']), [WEATHER_CREDIT, 'https://www.dwd.de', '_blank', 'noopener']]);
  for (const box of await links.evaluateAll((as) => as.map((a) => a.getBoundingClientRect().toJSON() as DOMRect))) {
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
  }
  // A tap opens the source in a window of its own; the map stays.
  await page.context().route('https://www.openstreetmap.org/**', (r) => r.fulfill({ contentType: 'text/html', body: 'source' }));
  const here = page.url();
  const opened = page.context().waitForEvent('page');
  await links.nth(1).click();
  const other = await opened;
  await other.waitForURL('https://www.openstreetmap.org/copyright');
  await other.close();
  expect(page.url()).toBe(here);
  await page.context().unroute('https://www.openstreetmap.org/**');
});

const brokenFiles: { name: string; body: string; contentType: string; want: string[] }[] = [
  // What the preview server answers for a file it does not have: the app's page, not JSON.
  { name: 'cannot be loaded', contentType: 'text/html', body: '<!doctype html><html></html>',
    want: [BUILT_IN_CREDITS.bvv, BUILT_IN_CREDITS.osm, BUILT_IN_CREDITS.copernicus, TREE_MODEL_CREDIT, WEATHER_CREDIT] },
  { name: 'is malformed', contentType: 'application/json', body: JSON.stringify({ format: 'garmisch-attribution-1', lines: 'none' }),
    want: [BUILT_IN_CREDITS.bvv, BUILT_IN_CREDITS.osm, BUILT_IN_CREDITS.copernicus, TREE_MODEL_CREDIT, WEATHER_CREDIT] },
  { name: 'lacks required credits', contentType: 'application/json',
    body: JSON.stringify({ format: 'garmisch-attribution-1', lines: [{ id: 'bvv', text: 'BVV from the file', url: 'https://www.geodaten.bayern.de' }] }),
    want: ['BVV from the file', BUILT_IN_CREDITS.osm, BUILT_IN_CREDITS.copernicus, TREE_MODEL_CREDIT, WEATHER_CREDIT] },
];

test.describe(() => {
  // Pages of their own: in parallel with the shared map page's tests (playwright.config.ts).
  test.describe.configure({ mode: 'parallel' });
  for (const file of brokenFiles) {
    test(`attribution: every required credit is shown when attribution.json ${file.name}`, async ({ page }) => {
      await cheapRaster(page);
      await page.route('**/data/attribution.json', (r) => r.fulfill({ status: 200, contentType: file.contentType, body: file.body }));
      const info: string[] = [];
      // Only the credits' own messages: other parts of the app (the snow service) say things too.
      page.on('console', (m) => { if (m.type() === 'info' && /attribution|credit/.test(m.text())) info.push(m.text()); });
      await open(page, { still: '1' });
      // Once the file has been read (said once, as information, not as an error) the lines stay as they are.
      await expect.poll(() => info.length).toBe(1);
      await openSettings(page);
      await expect(page.locator('#attribution p')).toHaveText(file.want);
      await expect(page.locator('#settings')).not.toContainText('Mapzen');
      expect(info).toHaveLength(1);
    });
  }
});
