import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { makeResortHtml, type GroupSpec } from '../unit/live/makeResortHtml';
import { ASPECT_FREE, cheapRaster, consoleErrors, open, touchscreen } from './helpers';

// The live data's controls (src/ui/layersSheet.ts, livePanel.ts, webcamCard.ts) on the real map. No request leaves the
// machine: the live data is the fixture's or served by a route, and a webcam's picture is one made here.
test.describe.configure({ mode: 'parallel' });

const DEG = Math.PI / 180;
const NOON = '2026-12-05T10:00:00Z';
const LAYERS = ['clouds', 'precipitation', 'status', 'busyness', 'carParks', 'webcams'];
/** Kreuzeck's camera from the north, near enough for its marker. */
const KREUZECK = { tx: 126, tz: 2291, distance: 1500, azimuth: 180 * DEG, tilt: 38 * DEG };
/** The Zugspitze's summit: five cameras, one marker. */
const SUMMIT = { tx: -6520, tz: 5920, distance: 2600, azimuth: 180 * DEG, tilt: 38 * DEG };

/** A picture that is plainly no webcam's: bands of colour. */
function picture(w = 640, h = 360): Buffer {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const edge = x < 6 || y < 6 || x >= w - 6 || y >= h - 6;
    png.data.set(edge ? [220, 40, 40, 255] : [90 + Math.floor((8 * x) / w) * 18, 130, 220 - Math.floor((6 * y) / h) * 25, 255], (y * w + x) * 4);
  }
  return PNG.sync.write(png);
}

/** Answers foto-webcam.eu from here (while `up`; else it fails); `asked` are the addresses asked for. */
async function serveWebcams(page: Page): Promise<{ asked: string[]; up: boolean }> {
  const body = picture(), site = { asked: [] as string[], up: true };
  await page.route((u) => u.hostname.endsWith('foto-webcam.eu'), (route) => {
    site.asked.push(route.request().url());
    return site.up ? route.fulfill({ status: 200, contentType: 'image/png', body }) : route.abort();
  });
  return site;
}

const snapshotIn = (page: Page) => page.waitForFunction(() => window.__garmisch.live().snapshot()?.status != null);
const back = (page: Page) => page.evaluate(() => window.garmischBack!());
async function look(page: Page, cam: typeof KREUZECK): Promise<void> {
  await page.evaluate((c) => { window.__garmisch.setCamera(c); return window.__garmisch.settle(); }, cam);
}
/** Taps the marker with this id. */
async function tapMarker(page: Page, id: string): Promise<void> {
  const l = await page.evaluate((i) => window.__garmisch.labels().find((q) => q.id === i) ?? null, id);
  expect(l, `${id} shown`).not.toBeNull();
  const touch = await touchscreen(page);
  await touch.send({ 0: { x: l!.x + l!.w / 2, y: l!.y + l!.h / 2 } });
  await touch.send({});
  await touch.detach();
  await page.evaluate(() => window.__garmisch.frame());
}
/** The boxes of what is to be seen of these, by selector. */
async function boxes(page: Page, sel: string[]): Promise<{ name: string; x: number; y: number; w: number; h: number }[]> {
  return page.evaluate((s) => s.flatMap((q) => [...document.querySelectorAll<HTMLElement>(q)].filter((e) => e.getClientRects().length > 0)
    .map((e) => { const r = e.getBoundingClientRect(); return { name: q, x: r.left, y: r.top, w: r.width, h: r.height }; })), sel);
}
async function expectApart(page: Page, sel: string[]): Promise<void> {
  const v = page.viewportSize()!;
  const b = await boxes(page, sel);
  for (const [i, p] of b.entries()) {
    expect(p.x >= 0 && p.y >= 0 && p.x + p.w <= v.width && p.y + p.h <= v.height, `${p.name} on the page: ${JSON.stringify(p)}`).toBe(true);
    for (const q of b.slice(i + 1)) {
      expect(p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h, `${p.name} over ${q.name}: ${JSON.stringify([p, q])}`).toBe(false);
    }
  }
}

test('the layers sheet, the live chip and panel and a webcam\'s card: their words, one open at a time, Back closes each, the switches are remembered', async ({ page }) => {
  await cheapRaster(page);
  const site = await serveWebcams(page), asked = site.asked;
  await open(page, { still: '1', quality: 'low', live: 'fixture', labels: 'on', time: NOON });
  await snapshotIn(page);

  await test.step('the chip says what is missing (the fixture\'s radar is hours old), and opens the panel', async () => {
    await expect(page.locator('#live-chip')).toHaveText('Rain radar unavailable');
    await expectApart(page, ['#live-chip', '#hud .round', '#hud .presets']);
    for (const b of await boxes(page, ['#live-chip', '#hud .round'])) expect(Math.min(b.w, b.h), b.name).toBeGreaterThanOrEqual(44);
    await page.locator('#live-chip').click();
    const panel = page.locator('#live-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.sheet-close')).toBeFocused();
    await expect(panel.locator('#live-parts li')).toHaveCount(6);
    await expect(panel.locator('#live-parts')).toContainText('Rain radar · unavailable');
    await expect(panel.locator('#live-parts')).toContainText('Lift status · under 1 min');
    await expect(panel.locator('#live-notices')).toContainText('Rain radar unavailable');
    await expect(panel.locator('#live-credits')).toContainText('zugspitze.de (Bayerische Zugspitzbahn)');
    await expect(panel.locator('#live-credits')).toContainText('Webcams: www.foto-webcam.eu');
    expect(await back(page)).toBe(true);
    await expect(panel).toBeHidden();
    await expect(page.locator('#live-chip')).toBeFocused();
  });

  await test.step('the layers sheet: six switches, each with its line; from it to the panel', async () => {
    await page.locator('#open-layers').click();
    const sheet = page.locator('#layers');
    await expect(sheet.locator('input[role="switch"]')).toHaveCount(6);
    for (const k of LAYERS) await expect(sheet.locator(`#layer-${k}`)).toBeChecked();
    await expect(sheet.locator('.layer-text')).toHaveText(['Clouds: reconstructed from station reports', 'Rain and snow: where the rain radar sees them',
      'Lifts and pistes: read from zugspitze.de', 'Busyness: estimate, not a count', 'Car parks: read from zugspitze.de', 'Webcams: pictures from foto-webcam.eu']);
    await page.locator('#open-live-panel').click();
    await expect(sheet).toBeHidden();
    await expect(page.locator('#live-panel')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#live-panel')).toBeHidden();
    expect(await back(page)).toBe(false);
  });

  await test.step('a webcam: no picture is asked for before a tap; the card has it, its links and its credit; Back closes it', async () => {
    await look(page, KREUZECK);
    const marker = page.locator('#labels .label-webcam.on').first();
    await expect(marker).toBeVisible();
    expect(asked).toEqual([]);
    site.up = false;
    await tapMarker(page, 'webcam:kreuzeck');
    const card = page.locator('#webcam-card');
    await expect(card).toBeVisible();
    // one that does not come is asked for again by a tap in its place
    const retry = card.locator('#webcam-retry');
    await expect(retry).toHaveText('The picture cannot be loaded now. Tap to try again.');
    expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expectApart(page, ['#webcam-card', '#live-chip', '#hud .round', '#hud .presets']);
    site.up = true;
    await retry.click();
    await expect(card.locator('#webcam-title')).toHaveText('Kreuzeck');
    await expect(card.locator('#webcam-sub')).toHaveText('Webcam · 1,630 m · looks west');
    const img = card.locator('img');
    await expect(img).toBeVisible();
    await expect(retry).toBeHidden();
    await expect(img).toHaveAttribute('alt', 'Picture of the webcam Kreuzeck');
    await expect(card.locator('#webcam-loaded')).toHaveText(/^Loaded (\d+ \w+, )?\d\d:\d\d · time of the picture: see the camera's page$/);
    // (the time step, and nothing else, in the address)
    expect(asked).toHaveLength(2);
    for (const u of asked) expect(u).toMatch(/^https:\/\/www\.foto-webcam\.eu\/webcam\/kreuzeck\/current\/640\.jpg\?t=\d+$/);
    // whole and in its own shape
    const shape = await img.evaluate((e: HTMLImageElement) => ({ natural: e.naturalWidth / e.naturalHeight, shown: e.clientWidth / e.clientHeight }));
    expect(shape.shown).toBeCloseTo(shape.natural, 1);
    for (const id of ['#webcam-picture', '#webcam-open', '#webcam-credit a']) {
      await expect(card.locator(id)).toHaveAttribute('href', 'https://www.foto-webcam.eu/webcam/kreuzeck/');
      await expect(card.locator(id)).toHaveAttribute('target', '_blank');
    }
    await expect(card.locator('#webcam-open')).toHaveText('Open on foto-webcam.eu');
    await expect(card.locator('#webcam-credit')).toHaveText('Picture: www.foto-webcam.eu');
    await expect(card.locator('#webcam-steps')).toBeHidden();
    // one line under the name: the picture's room counts on it
    expect((await card.locator('#webcam-sub').boundingBox())!.height).toBeLessThan(25);
    await expectApart(page, ['#webcam-card', '#live-chip', '#hud .round', '#hud .presets']);
    expect(await back(page)).toBe(true);
    await expect(card).toBeHidden();
    await expect(card.locator('img')).toHaveCount(0);
  });

  await test.step('a marker of several cameras steps through them; opening a sheet closes the card', async () => {
    await look(page, SUMMIT);
    await tapMarker(page, 'webcam:zugspitze-sued');
    await expect(page.locator('#webcam-place')).toHaveText('1 of 5');
    await expect(page.locator('#webcam-card img')).toBeVisible();
    await expectApart(page, ['#webcam-card', '#live-chip', '#hud .round', '#hud .presets']);
    const phone = page.viewportSize()!;
    if (phone.width > phone.height) {
      // on a small phone's side too: the picture large enough to see something, one line on its age, nothing over anything
      for (const size of [phone, { width: 800, height: 360 }]) {
        await page.setViewportSize(size);
        const at = `${size.width}x${size.height}`, img = page.locator('#webcam-card img');
        await expect.poll(async () => (await img.boundingBox())!.height, at).toBeGreaterThanOrEqual(90);
        expect((await page.locator('#webcam-loaded').boundingBox())!.height, at).toBeLessThan(20);
        expect(await page.locator('#webcam-loaded').textContent()).toContain('time of the picture');
        for (const b of await boxes(page, ['#webcam-card button', '#webcam-open', '#hud .presets button'])) expect(Math.min(b.w, b.h), `${b.name} ${at}`).toBeGreaterThanOrEqual(44);
        await expectApart(page, ['#webcam-card', '#live-chip', '#hud .round', '#hud .presets']);
        await expectApart(page, ['#webcam-card .webcam-head', '#webcam-picture', '#webcam-loaded', '#webcam-prev', '#webcam-place', '#webcam-next', '#webcam-open', '#webcam-credit']);
      }
      await page.setViewportSize(phone);
    }
    await page.locator('#webcam-prev').click();
    await expect(page.locator('#webcam-title')).toHaveText('Zugspitze Nord');
    await expect(page.locator('#webcam-place')).toHaveText('5 of 5');
    expect(asked.at(-1)).toContain('/zugspitze-nord/');
    await page.locator('#open-settings').click();
    await expect(page.locator('#webcam-card')).toBeHidden();
    await expect(page.locator('#animate-toggle')).not.toBeChecked();
    await page.locator('label[for="animate-toggle"]').click();
    expect(await back(page)).toBe(true);
    expect(await back(page)).toBe(false);
  });

  await test.step('with the time bar open: nothing lies over anything beside a webcam\'s card, and its picture has room', async () => {
    const phone = page.viewportSize()!;
    await page.locator('#time-chip').click();
    // the longest the chips may say
    await page.evaluate(() => {
      document.querySelector('#time-chip')!.classList.add('long');
      document.querySelector('#time-chip-text')!.innerHTML = '<span>Wed 23 Dec 12:00 ·</span> <span>snow forecast ·</span> <span>sky not known</span>';
    });
    // the tap that opens the card ends in a click under the finger, where on its side the bar now stands: not for the bar
    await page.evaluate(() => {
      const w = window as unknown as { barClicks: number };
      w.barClicks = 0;
      document.querySelector('#time-bar')!.addEventListener('click', () => { w.barClicks++; });
    });
    for (const size of phone.width > phone.height ? [phone, { width: 800, height: 360 }] : [phone, { width: 360, height: 640 }]) {
      await page.setViewportSize(size);
      const at = `${size.width}x${size.height}`;
      await expect(page.locator('#time-bar')).toBeVisible();
      await look(page, SUMMIT);
      await tapMarker(page, 'webcam:zugspitze-sued');
      const img = page.locator('#webcam-card img');
      await expect(img).toBeVisible();
      await expect.poll(async () => (await img.boundingBox())!.height, at).toBeGreaterThanOrEqual(90);
      await expectApart(page, ['#webcam-card', '#hud-chips > *', '#hud .round', '#hud .presets', '#time-bar']);
      // (on a low page the bar makes way for the card)
      await expect(page.locator('#time-bar')).toBeVisible({ visible: size.width !== 360 });
      expect(await page.evaluate(() => (window as unknown as { barClicks: number }).barClicks), at).toBe(0);
      expect(await back(page)).toBe(true);
      await expect(page.locator('#webcam-card')).toBeHidden();
      await expect(page.locator('#time-bar')).toBeVisible();
    }
    await page.setViewportSize(phone);
    expect(await back(page)).toBe(true);
    await expect(page.locator('#time-bar')).toBeHidden();
  });

  await test.step('switched off: the lines of the lift status go, its car parks wait for it, the webcams\' markers go', async () => {
    await page.locator('#open-layers').click();
    await page.locator('label[for="layer-status"]').click();
    await page.locator('label[for="layer-webcams"]').click();
    await expect(page.locator('#layer-carParks')).toBeDisabled();
    await expect(page.locator('#layers .layer-text').nth(4)).toHaveText('Car parks: need lifts and pistes switched on');
    await expect(page.locator('#labels .label-webcam.on')).toHaveCount(0);
    await page.locator('#open-live-panel').click();
    await expect(page.locator('#live-parts li')).toHaveCount(4);
    await expect(page.locator('#live-parts')).not.toContainText('status');
    await expect(page.locator('#live-credits')).not.toContainText('zugspitze.de');
    await expect(page.locator('#live-credits')).not.toContainText('foto-webcam');
  });

  await test.step('loaded again, the switches are as they were left', async () => {
    await page.reload();
    await page.evaluate(() => window.__garmisch.ready);
    await page.locator('#open-layers').click();
    for (const k of LAYERS) await expect(page.locator(`#layer-${k}`)).toBeChecked({ checked: !['status', 'carParks', 'webcams'].includes(k) });
  });
  // (the browser's own line for the one picture that was made to fail)
  expect(consoleErrors(page)).toEqual(['Failed to load resource: net::ERR_FAILED']);
});

const RESORT: GroupSpec[] = [
  { area: 'garmisch-classic', group: 'lifts', rows: [
    { name: 'Kreuzeckbahn', type: 'Kabinenbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
    { name: 'Testlift ohne Karte', type: 'Schlepplift', state: 'closed' }] },
];

test('the lift status off: nothing is asked of zugspitze.de; on, it is asked at once and what the map does not have is listed; off again, all of it goes', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  const seen: string[] = [];
  await page.route((u) => u.hostname.endsWith('zugspitze.de'), (route) => {
    seen.push(route.request().url());
    return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': 'text/html; charset=utf-8', date: new Date().toUTCString() },
      body: makeResortHtml(RESORT) });
  });
  // the lift status is the only layer that will ask for anything
  await page.addInitScript(() => { localStorage.setItem('garmisch.layers', JSON.stringify({ clouds: false, precipitation: false, busyness: false, carParks: false, webcams: false, status: false })); });
  await open(page, { still: '1', quality: 'low', live: 'on' });
  await page.waitForFunction(() => window.__garmisch.live().snapshot() !== null);
  await page.locator('#open-layers').click();
  await page.locator('#open-live-panel').click();
  await expect(page.locator('#live-none')).toHaveText('Every layer with live data is switched off.');
  await expect(page.locator('#live-credits')).toBeHidden();
  expect(await back(page)).toBe(true);
  expect(seen).toEqual([]);

  await page.locator('#open-layers').click();
  await page.locator('label[for="layer-status"]').click();
  await expect.poll(() => seen.length, { timeout: 5000 }).toBe(1);
  await page.locator('#open-live-panel').click();
  await expect(page.locator('#live-parts li')).toHaveText(['Lift status · under 1 min']);
  await expect(page.locator('#live-unmatched li')).toHaveCount(1);
  await expect(page.locator('#live-unmatched')).toContainText('Testlift ohne Karte');
  await expect(page.locator('#live-unmatched')).toContainText('Garmisch-Classic · closed');
  expect(await back(page)).toBe(true);

  await page.locator('#open-layers').click();
  await page.locator('label[for="layer-status"]').click();
  expect(await page.evaluate(() => window.__garmisch.live().snapshot()!.status)).toBeNull();
  await page.locator('#open-live-panel').click();
  await expect(page.locator('#live-unmatched')).toBeHidden();
  expect(seen).toHaveLength(1);
  expect(consoleErrors(page)).toEqual([]);
});

test('clouds switched off and on in the live loop: they thin out and come back over frames, no frame links a program, and then the map rests', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  // started with the clouds off: what they are drawn with is made ready all the same
  await page.addInitScript(() => { localStorage.setItem('garmisch.layers', JSON.stringify({ clouds: false })); });
  await open(page, { still: 'open', quality: 'low', live: 'fixture', labels: 'on', view: 'classic' });
  await snapshotIn(page);
  await page.evaluate(() => window.__garmisch.warmed());
  await page.evaluate(() => window.__garmisch.holdStill());
  // the fixture's few clouds hardly dim the light: a deck in their place, well over the slopes
  await page.evaluate(() => {
    const live = window.__garmisch.live(), s = live.sampler();
    const decked: typeof s = { precipAt: (a, x, z, t) => s.precipAt(a, x, z, t), precipFrame: (a, t, out) => s.precipFrame(a, t, out),
      cloudsAt: (a, t) => { const c = s.cloudsAt(a, t); return { ...c, layers: c.layers.map((l) => ({ ...l, cover: 0.8, topM: l.topM + 2500 })) }; } };
    live.sampler = () => decked;
  });
  /** Taps the switch and follows the light under the clouds, frame by frame, until the map rests. */
  const flip = () => page.evaluate(async () => {
    const g = window.__garmisch;
    const links = g.stats().frameLinks, first = g.stats().renders;
    const light = [g.skyLight().sunScale];
    document.querySelector<HTMLInputElement>('#layer-clouds')!.click();
    let still = 0, renders = first;
    for (const end = performance.now() + 60_000; still < 20 && performance.now() < end;) {
      await new Promise((r) => requestAnimationFrame(r));
      const now = g.stats().renders;
      still = now === renders && light.length > 1 ? still + 1 : 0;
      if (now !== renders) light.push(g.skyLight().sunScale);
      renders = now;
    }
    return { light, links: g.stats().frameLinks - links, rested: still >= 20 };
  });
  const on = await flip();
  const off = await flip();
  for (const r of [on, off]) {
    expect(r.links).toBe(0);
    expect(r.rested).toBe(true);
    // more than one step between the two states
    expect(new Set(r.light.map((v) => v.toFixed(4))).size).toBeGreaterThanOrEqual(3);
  }
  expect(on.light[0]).toBe(1);
  expect(on.light.at(-1)!).toBeLessThan(0.99);
  for (let i = 1; i < on.light.length; i++) expect(on.light[i]).toBeLessThanOrEqual(on.light[i - 1] + 1e-3);
  for (let i = 1; i < off.light.length; i++) expect(off.light[i]).toBeGreaterThanOrEqual(off.light[i - 1] - 1e-3);
  expect(off.light.at(-1)).toBe(1);
  expect(consoleErrors(page)).toEqual([]);
});

test('rain switched off and on in the live loop: it eases off and comes back over frames, no frame links a program, and then the map rests', { tag: ASPECT_FREE }, async ({ page }) => {
  await cheapRaster(page);
  await open(page, { still: 'open', quality: 'low', live: 'fixture', labels: 'off' });
  await snapshotIn(page);
  await page.evaluate(() => window.__garmisch.warmed());
  // rain everywhere, in the place of the fixture's (hours old, so none)
  await page.evaluate(() => {
    const live = window.__garmisch.live(), s = live.sampler();
    const wet: typeof s = { precipAt: () => ({ rateMmH: 6, forecast: false, available: true }), cloudsAt: (a, t) => s.cloudsAt(a, t), precipFrame: (_a, _t, out) => { out.fill(6); return true; } };
    live.sampler = () => wet;
  });
  // near enough for the particles, all motion held still
  await page.evaluate(() => window.__garmisch.holdStill());
  await look(page, KREUZECK);
  const flip = () => page.evaluate(async () => {
    const g = window.__garmisch;
    await g.holdStill();
    const links = g.stats().frameLinks;
    const share = [g.precipStats().share];
    const input = document.querySelector<HTMLInputElement>('#layer-precipitation')!;
    input.click();
    // off, until the map rests; on, until all of it is back (falling rain goes on asking for frames)
    let still = 0, renders = g.stats().renders;
    for (const end = performance.now() + 60_000; still < 20 && performance.now() < end && !(input.checked && share.at(-1) === 1);) {
      await new Promise((r) => requestAnimationFrame(r));
      const now = g.stats().renders;
      still = now === renders && share.length > 1 ? still + 1 : 0;
      if (now !== renders) share.push(g.precipStats().share);
      renders = now;
    }
    return { share, links: g.stats().frameLinks - links, rested: still >= 20 };
  });
  await page.waitForFunction(() => window.__garmisch.precipStats().share === 1 && window.__garmisch.precipStats().particles > 0);
  const off = await flip();
  const on = await flip();
  for (const r of [off, on]) {
    expect(r.links).toBe(0);
    // more than one step between the two states
    expect(new Set(r.share.map((v) => v.toFixed(3))).size, r.share.join(' ')).toBeGreaterThanOrEqual(3);
  }
  expect(off.rested).toBe(true);
  expect([off.share[0], off.share.at(-1), on.share[0], on.share.at(-1)]).toEqual([1, 0, 0, 1]);
  for (let i = 1; i < off.share.length; i++) expect(off.share[i]).toBeLessThanOrEqual(off.share[i - 1]);
  for (let i = 1; i < on.share.length; i++) expect(on.share[i]).toBeGreaterThanOrEqual(on.share[i - 1]);
  expect(consoleErrors(page)).toEqual([]);
});

// Pictures of every screen, on request: LIVEUI_SHOTS=<dir> npx playwright test liveUi -g pictures --trace off
const SHOTS = process.env.LIVEUI_SHOTS;
if (SHOTS) {
  for (const [when, time] of [['day', NOON], ['night', '2026-12-05T21:00:00Z']] as const) {
    test(`pictures by ${when}`, async ({ page }, info) => {
      test.setTimeout(600_000);
      const shot = async (name: string) => {
        await page.evaluate(() => window.__garmisch.frame());
        await page.waitForTimeout(400);
        await page.screenshot({ path: `${SHOTS}/${info.project.name}-${when}-${name}.png` });
      };
      const site = await serveWebcams(page);
      await open(page, { still: '1', quality: 'medium', live: 'fixture', labels: 'on', time, view: 'classic' });
      await snapshotIn(page);
      await shot('classic');
      await page.locator('#open-layers').click();
      await shot('layers');
      await page.locator('label[for="layer-status"]').click();
      await shot('layers-status-off');
      await page.locator('label[for="layer-status"]').click();
      await page.locator('#open-live-panel').click();
      await shot('panel');
      // the longest texts the panel can have
      await page.evaluate(() => {
        const live = window.__garmisch.live(), snap = live.snapshot()!;
        const ages = Object.fromEntries(Object.entries(snap.ages).map(([k, a]) => [k, { ...a, ageMs: 59 * 60_000, now: (k === 'radar' ? 'clock' : k === 'cloud-base' ? 'old' : k === 'facilities' ? 'old' : k === 'parking' ? 'refused' : 'unavailable') as typeof a.now }])) as typeof snap.ages;
        live.snapshot = () => ({ ...snap, ages, notices: ["Device clock differs from the data's time", 'Rain radar is 44 minutes old', 'Weather report is 11 hours old'] });
        const names = ['Zahnradbahn-Talstrecke', 'Bodenlift Hausberg Kinderland Übungsgelände Nord', 'Winterwanderweg Kreuzeck – Hochalm – Osterfelderkopf', 'Parkplatz Kreuzeck-/Alpspitzbahn'];
        live.matches = () => ({ lifts: new Map(), pistes: new Map(), carParks: new Map(), unmatched: names.map((name, i) =>
          ({ area: 'garmisch-classic', group: i === 3 ? 'parking' : 'infrastructure', name, type: '', state: 'closed', hours: '', note: '', ref: '' })) as never });
      });
      await page.waitForTimeout(1200);
      await shot('panel-long');
      await page.locator('#live-panel').evaluate((e) => { e.scrollTop = e.scrollHeight; });
      await shot('panel-long-end');
      await back(page);
      await shot('chip-long');
      await look(page, SUMMIT);
      await shot('summit');
      await tapMarker(page, 'webcam:zugspitze-sued');
      await expect(page.locator('#webcam-card img')).toBeVisible();
      await shot('webcam-five');
      if (info.project.name === 'landscape') {
        await page.setViewportSize({ width: 800, height: 360 });
        await shot('webcam-five-800x360');
        await page.setViewportSize({ width: 915, height: 412 });
      }
      await back(page);
      await look(page, KREUZECK);
      await shot('kreuzeck');
      site.up = false;
      await tapMarker(page, 'webcam:kreuzeck');
      await expect(page.locator('#webcam-retry')).toBeVisible();
      await shot('webcam-failed');
      if (info.project.name === 'landscape') {
        await page.setViewportSize({ width: 800, height: 360 });
        await shot('webcam-failed-800x360');
        await page.setViewportSize({ width: 915, height: 412 });
      }
      site.up = true;
      await page.locator('#webcam-retry').click();
      await expect(page.locator('#webcam-card img')).toBeVisible();
      await shot('webcam');
      await back(page);
      await page.locator('#open-settings').click();
      await shot('settings');
      await page.locator('#settings').evaluate((e) => { e.scrollTop = e.scrollHeight; });
      await shot('settings-end');
      await back(page);
      await page.evaluate(() => { window.__garmisch.setCamera({ tx: -6200, tz: 4200, distance: 7000, azimuth: 200 * Math.PI / 180, tilt: 0.5 }); return window.__garmisch.settle(); });
      await shot('wide');
    });
  }
}
