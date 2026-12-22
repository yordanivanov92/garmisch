import { expect, test, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { STATUS_CREDIT } from '../../src/live/statusText';
import type { CameraState } from '../../src/camera/mapCamera';
import { makeResortHtml, type GroupSpec } from '../unit/live/makeResortHtml';
import { ASPECT_FREE, consoleErrors, FULL, open } from './helpers';

// The resort's status on the map (src/live/statusLayer.ts), on the fixture map with the resort's pages made up
// (makeResortHtml) and routed: a closed lift stands and an open one runs, a closed piste is grey, a car park's badge says
// whether it has room; a refused page takes all of it back at once; and the map rests when the motion is held.

/** Monday 21 December 2026, 11:00 in Germany. */
const START = Date.UTC(2026, 11, 21, 10, 0);
const GONDOLA = 'lift:fixture-gondola';
const CHAIR = 'lift:fixture-chair';
/** Over both lifts and the car park: their labels. */
const OVER: CameraState = { tx: 175, tz: 700, distance: 3000, azimuth: (51 * Math.PI) / 180, tilt: (42 * Math.PI) / 180 };
/** Over the Fixture Blue, near enough for its label and its full colour. */
const BLUE: CameraState = { tx: 1136, tz: 171, distance: 1000, azimuth: (51 * Math.PI) / 180, tilt: (42 * Math.PI) / 180 };
/** Along the gondola, near enough for its cabins. */
const NEAR: CameraState = { tx: 280, tz: 330, distance: 450, azimuth: (299 * Math.PI) / 180, tilt: (18 * Math.PI) / 180 };

const HOURS = '08:30 – 16:30 Uhr';
const FACILITIES: GroupSpec[] = [
  { area: 'garmisch-classic', group: 'lifts', rows: [
    { name: 'Fixture Gondola', type: 'Kabinenbahn', state: 'open', time: HOURS },
    { name: 'Fixture Chair', type: '4er Sesselbahn', state: 'closed' },
    { name: 'Lift ohne Karte', type: 'Schlepplift', state: 'closed' }] },
  { area: 'garmisch-classic', group: 'slopes', rows: [
    { name: 'Fixture Kandahar', type: 'Piste', state: 'open', note: 'geöffnet' },
    { name: 'Fixture Blue', type: 'Piste', state: 'closed' }] },
];
const PARKING: GroupSpec[] = [{ area: 'garmisch-classic', group: 'parking', rows: [{ name: 'Fixture Parking', state: 'closed' }] }];

const lift = (page: Page, id: string) => page.evaluate((i) => {
  const s = window.__garmisch.liftStats();
  return { run: s.runs[i] ?? null, clock: s.clock, inView: s.carriersInView };
}, id);
const shown = (page: Page) => page.evaluate((ids) => {
  const st = window.__garmisch.live().status();
  return { page: st?.facilities.state ?? null, lifts: ids.map((id) => st?.lifts.get(id)?.state ?? null) };
}, [GONDOLA, CHAIR]);
const labelTexts = (page: Page) => page.evaluate(() => window.__garmisch.labels().map((l) => l.text));
const badge = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#labels .label-parking')].map((e) => e.dataset.status ?? 'none'));
const renders = (page: Page) => page.evaluate(() => window.__garmisch.stats().renders);
/** The page's clock on by ms, a frame drawn every 100 ms of it (each takes about that long here), its timers run. */
async function run(page: Page, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 100) await page.clock.fastForward(100);
}
/** Another view, drawn (the page's clock runs a second on for it, more while its tiles come in). */
async function look(page: Page, view: CameraState): Promise<void> {
  await page.evaluate((v) => {
    window.__garmisch.setCamera(v);
    (window as unknown as { settled: boolean }).settled = false;
    void window.__garmisch.settle().then(() => { (window as unknown as { settled: boolean }).settled = true; });
  }, view);
  for (let k = 0; k < 60; k++) {
    await run(page, 1_000);
    if (await page.evaluate(() => (window as unknown as { settled: boolean }).settled)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the view did not settle');
}

/**
 * Playwright's clock is the page's alone: the live worker stamps its answers by the machine's, a day apart from the
 * page's, and such a page counts as stale. The workers' scripts get the page's time as of when they are fetched.
 */
async function workersOnPageClock(page: Page): Promise<void> {
  await page.route(/\/assets\/worker-[^/]*\.js$/, async (route) => {
    const answer = await route.fetch();
    const ahead = await page.evaluate(() => Date.now()) - Date.now();
    await route.fulfill({ status: 200, contentType: 'text/javascript', body: `Date.now = ((now) => () => now() + ${ahead})(Date.now);\n${await answer.text()}` });
  });
}

/** Pixels of the easy pistes' blue in the picture. */
async function bluePixels(page: Page, file: string): Promise<number> {
  const dir = process.env.REVIEW_DIR;
  const png = PNG.sync.read(await page.screenshot(dir ? { path: `${dir}/status-${file}.png` } : {}));
  let n = 0;
  for (let o = 0; o < png.data.length; o += 4) if (png.data[o + 2] - png.data[o] > 90 && png.data[o + 2] - png.data[o + 1] > 40) n++;
  return n;
}

// Aspect-free: the status, the lifts' runs, the paint table and the label texts take no viewport input; which labels find
// room depends on the view, so only their texts are looked for.
// FULL: about four minutes of drawn frames; the rule, the lifts' runs and the paint have their unit tests in the gate.
test('a closed lift stands and an open one runs, a closed piste is grey, the car park is red; refused, all of it goes at once; held, the map rests', { tag: [ASPECT_FREE, FULL] }, async ({ page }) => {
  test.setTimeout(600_000);
  await page.clock.install({ time: new Date(START) });
  await page.clock.resume();
  await workersOnPageClock(page);
  let broken = false;
  const pageNow = (): Promise<number> => page.evaluate(() => Date.now());
  await page.route((u) => u.hostname === 'zugspitze.de', async (route) => {
    const parking = new URL(route.request().url()).pathname.startsWith('/parken');
    const body = broken ? '<!DOCTYPE html><html><body><p>Neue Seite</p></body></html>' : makeResortHtml(parking ? PARKING : FACILITIES);
    return route.fulfill({ status: 200, body, headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'date',
      'content-type': 'text/html; charset=utf-8', date: new Date(await pageNow()).toUTCString() } });
  });
  await page.route((u) => u.hostname === 'api.brightsky.dev' || u.pathname.startsWith('/dwd/'), (route) => route.fulfill({ status: 503, body: '' }));
  await open(page, { still: 'open', live: 'on', labels: 'on', quality: 'low' }, { fixture: true });
  await page.evaluate((v) => { window.__garmisch.setCamera(v); return window.__garmisch.settle(); }, NEAR);
  await expect.poll(() => shown(page), { timeout: 60_000 }).toEqual({ page: 'fresh', lifts: ['open', 'closed'] });
  // the clock in the test's hands from here on
  await page.clock.pauseAt(await pageNow() + 10_000);
  await run(page, 8_000);

  const chair = await lift(page, CHAIR);
  const gondola = await lift(page, GONDOLA);
  expect(chair.run).toMatchObject({ shown: 'closed', speed: 0, presence: 0, cable: 0.5 });
  expect(gondola.run).toMatchObject({ shown: 'open', speed: 1, presence: 1, cable: 1 });
  expect(gondola.inView).toBeGreaterThan(3);
  await run(page, 2_000);
  expect((await lift(page, CHAIR)).run!.time).toBeCloseTo(chair.run!.time, 3);
  expect((await lift(page, GONDOLA)).run!.time).toBeGreaterThan(gondola.run!.time + 1);

  await look(page, OVER);
  const texts = await labelTexts(page);
  console.log(`labels: ${texts.join(' | ')}`);
  expect(texts).toContain('Fixture Chair · closed');
  expect(texts).toContain('Fixture Gondola');
  expect(await badge(page)).toEqual(['full']);
  await look(page, BLUE);
  expect(await labelTexts(page)).toContain('Fixture Blue · closed');
  const closedBlue = await bluePixels(page, 'closed');
  // an item the map does not have: on the client's list for the panel, nowhere on the map
  expect(await page.evaluate(() => window.__garmisch.live().matches().unmatched.map((i) => i.name))).toEqual(['Lift ohne Karte']);

  // the card
  await look(page, OVER);
  const at = await page.evaluate(() => window.__garmisch.labels().find((l) => l.text === 'Fixture Chair · closed')!);
  await page.mouse.click(at.x + at.w / 2, at.y + at.h / 2);
  await run(page, 100);
  const card = await page.evaluate(() => window.__garmisch.card());
  expect(card!.title).toBe('Fixture Chair');
  expect(card!.facts[0]).toBe('Closed');
  expect(card!.credit).toMatch(/^Status (under 1|\d+) min old · /);
  expect(card!.credit!.endsWith(STATUS_CREDIT)).toBe(true);
  if (process.env.REVIEW_DIR) await page.screenshot({ path: `${process.env.REVIEW_DIR}/status-card.png` });
  // a tap on its station says so too
  const station = await page.evaluate(() => { const g = window.__garmisch; return g.project(850, g.heightAt(850, 350) + 5, 350); });
  await page.mouse.click(station.x, station.y);
  await run(page, 100);
  expect(await page.evaluate(() => window.__garmisch.card())).toMatchObject({ title: 'Fixture Chair top station', facts: ['Fixture Chair: Closed'],
    credit: card!.credit });
  await page.evaluate(() => window.garmischBack!());

  // the next page is one the parser refuses: everything unknown at once, drawn as with no status
  broken = true;
  await page.clock.fastForward(15 * 60_000);
  for (let k = 0; k < 40 && (await shown(page)).lifts[1] !== 'unknown'; k++) { await run(page, 1_000); await new Promise((r) => setTimeout(r, 200)); }
  expect((await shown(page)).lifts).toEqual(['unknown', 'unknown']);
  await run(page, 4_000);
  expect(await page.evaluate(() => window.__garmisch.liftStats().runs)).toEqual({});
  expect((await labelTexts(page)).filter((t) => t.includes('closed'))).toEqual([]);
  expect(await badge(page)).toEqual(['unknown']);
  await look(page, BLUE);
  expect(await labelTexts(page)).toContain('Fixture Blue');
  const openBlue = await bluePixels(page, 'refused');
  console.log(`blue pixels: ${closedBlue} with the Fixture Blue closed, ${openBlue} with it as ever`);
  expect(openBlue - closedBlue).toBeGreaterThan(200);

  // untouched for sixteen minutes, with cabins in view, the motion is held; a page that closes the lift again fades it
  // there, and the map rests: no frame within the minute
  broken = false;
  await look(page, NEAR);
  await page.clock.fastForward(16 * 60_000);
  for (let k = 0; k < 40 && (await shown(page)).lifts[1] !== 'closed'; k++) { await run(page, 1_000); await new Promise((r) => setTimeout(r, 200)); }
  expect((await shown(page)).lifts).toEqual(['open', 'closed']);
  const now = await pageNow();
  await page.clock.fastForward(Math.ceil(now / 60_000) * 60_000 + 15_000 - now);
  await run(page, 5_000);
  expect((await lift(page, CHAIR)).run).toMatchObject({ shown: 'closed', speed: 0, presence: 0, cable: 0.5 });
  expect((await lift(page, GONDOLA)).inView).toBeGreaterThan(3);
  const rest = await renders(page);
  await page.clock.runFor(30_000);
  expect(await renders(page)).toBe(rest);
  expect(consoleErrors(page).filter((e) => !e.includes('503'))).toEqual([]);
});
