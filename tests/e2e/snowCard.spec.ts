import { mkdirSync, readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import type { MapFeatures } from '../../src/data/formats';
import { liftMidpoint } from '../../src/labels/labelModel';
import { LIVE_CREDITS, WEATHER_CREDIT } from '../../src/ui/attribution';
import { ABOUT_SNOW, MODELLED } from '../../src/ui/snowText';
import type { SnowPhase } from '../../src/snow/service';
import { FIXTURE_DIR } from '../fixtures/serve';
import { expect, open, test, testConsoleErrors, touchscreen, type Point } from './helpers';

// The snow card, the snow line on the other cards, the status chip and "About the snow", on the fixture map with its baked
// snow (no request leaves the page). With SNOWCARD_SHOTS=<dir>, pictures of the longest texts on the real map as well.

const NOON = '2026-12-21T12:30:00Z';
const DEG = Math.PI / 180;
const fixture = JSON.parse(readFileSync(`${FIXTURE_DIR}/features.json`, 'utf8')) as MapFeatures;
const DEPTH = String.raw`(about \d+ cm|a dusting|no snow)`;

/** Opens the fixture map with the chip shown: the same page for every test here. */
const openFixture = (page: Page) => open(page, { still: '1', quality: 'low', time: NOON }, { fixture: true, snowChip: true });

async function snowIn(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__garmisch.snow().view() !== null && window.__garmisch.snow().frames().length > 0);
}

/**
 * One finger down and up at p, 50 ms apart by the events' own times: straight after a frame the browser may deliver the
 * two further apart than a tap lasts (gestures.ts TAP), however quickly they are sent.
 */
async function tapPoint(page: Page, p: Point): Promise<void> {
  const touch = await touchscreen(page);
  const t0 = Date.now() / 1000;
  await touch.send({ 0: { x: p.x, y: p.y } }, t0);
  await touch.send({}, t0 + 0.05);
  await touch.detach();
}

/** A tap of one finger at the ground (or `rise` m over it) at world (x, z), the camera pointed at it. */
async function tapAt(page: Page, x: number, z: number, rise = 0, tiltDeg = 70, distance = 600, azimuthDeg = 0): Promise<void> {
  const p = await page.evaluate(async ([x, z, rise, tilt, distance, azimuth]) => {
    const g = window.__garmisch;
    g.setCamera({ tx: x, tz: z, distance, azimuth, tilt });
    await g.settle();
    return g.project(x, g.heightAt(x, z) + rise, z);
  }, [x, z, rise, tiltDeg * DEG, distance, azimuthDeg * DEG]);
  expect(p.visible).toBe(true);
  await tapPoint(page, p);
  await page.evaluate(() => window.__garmisch.frame());
}

/** Gives every cell of the frames these quantities' codes (frames.ts: R natural water, G piste water, B new snow, A depth). */
const fillFrames = (page: Page, codes: [number, number, number, number]) => page.evaluate((c) => {
  for (const f of window.__garmisch.snow().frames()) for (let i = 0; i < f.rgba.length; i++) f.rgba[i] = c[i & 3];
}, codes);

/** The states with the chip's longest texts: 47 h old, while it waits, updates, or has a wrong clock. */
const LONG_CHIPS: readonly { phase: SnowPhase; clockDiffers: boolean; text: string }[] = [
  { phase: 'waiting', clockDiffers: false, text: 'Waiting for weather data · snow as of 47 h ago' },
  { phase: 'updating', clockDiffers: false, text: 'Updating snow… · snow as of 47 h ago' },
  { phase: 'offline', clockDiffers: true, text: 'Snow as of 47 h ago · check the phone\'s clock' },
];

/** The app shows a snow state of this phase, 47 h old; returns the chip's text line by line, as the page breaks it. */
async function showState(page: Page, { phase, clockDiffers }: (typeof LONG_CHIPS)[number]): Promise<string[]> {
  return page.evaluate(([phase, clockDiffers]) => {
    const snow = window.__garmisch.snow();
    const view = { ...snow.view()!, phase, clockDiffers, clockOffsetMs: 0, computedUntil: Date.now() - 47.5 * 3_600_000 };
    snow.view = () => view;
    document.dispatchEvent(new Event('visibilitychange')); // the chip looks again
    const lines = new Map<number, string>();
    const walk = document.createTreeWalker(document.querySelector('#snow-chip')!, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      for (const m of n.textContent!.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const y = Math.round(range.getBoundingClientRect().top);
        lines.set(y, `${lines.get(y) ?? ''} ${m[0]}`.trim());
      }
    }
    return [...lines.values()];
  }, [phase, clockDiffers] as const);
}

/** Whether the boxes of the shown elements `a` and `b` lie apart, and `a` within the view less these insets. */
async function layout(page: Page, inset: { top: number; right: number; bottom: number; left: number }): Promise<string[]> {
  return page.evaluate((inset) => {
    const wrong: string[] = [];
    const box = (sel: string) => {
      const el = document.querySelector<HTMLElement>(sel);
      const r = el?.getBoundingClientRect();
      return r && r.width > 0 && r.height > 0 ? { sel, x: r.left, y: r.top, r: r.right, b: r.bottom, el: el! } : null;
    };
    const boxes = ['#time-chip', '#snow-chip', '#open-settings', '#compass', '#card', '.presets', '#diag'].map(box).filter((b) => b !== null);
    for (const b of boxes) {
      if (b.x < inset.left || b.y < inset.top || b.r > innerWidth - inset.right || b.b > innerHeight - inset.bottom) {
        wrong.push(`${b.sel} outside the safe area: ${b.x},${b.y} to ${b.r},${b.b}`);
      }
      if (b.el.scrollWidth > b.el.clientWidth + 1) wrong.push(`${b.sel} is wider inside than out`);
    }
    for (const a of boxes) for (const b of boxes) {
      if (a.sel < b.sel && a.x < b.r - 0.5 && b.x < a.r - 0.5 && a.y < b.b - 0.5 && b.y < a.b - 0.5) wrong.push(`${a.sel} over ${b.sel}`);
    }
    // texts within the card and the chip (a card taller than its room scrolls: every text can be brought into it)
    for (const [outer, inner] of [['#card', '#card h2, #card li, #card p, #card-close'], ['#snow-chip', '#snow-chip span']]) {
      const o = box(outer);
      if (!o) continue;
      for (const el of document.querySelectorAll<HTMLElement>(inner)) {
        if (el.closest('.card-text')) el.scrollIntoView({ block: 'nearest' });
        const r = el.getBoundingClientRect();
        if (r.width === 0) continue;
        if (r.left < o.x - 0.5 || r.right > o.r + 0.5 || r.top < o.y - 0.5 || r.bottom > o.b + 0.5) wrong.push(`"${el.textContent}" sticks out of ${outer}`);
        if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline') wrong.push(`"${el.textContent}" is cut`);
      }
    }
    return wrong;
  }, inset);
}

const INSET = { top: 40, right: 32, bottom: 24, left: 32 };
/** As on a phone with a cut-out and system bars. */
const setInsets = (page: Page) => page.addStyleTag({ content: `:root { --inset-top: ${INSET.top}px; --inset-right: ${INSET.right}px; `
  + `--inset-bottom: ${INSET.bottom}px; --inset-left: ${INSET.left}px; }` });

test.afterEach(() => { expect(testConsoleErrors()).toEqual([]); });

test('a tap on open ground opens the snow card, the next one moves it; a lake or a house claims no depth; the button and Back close it', async ({ map: page }) => {
  await openFixture(page);
  await snowIn(page);
  await tapAt(page, -600, -1200);
  await expect(page.locator('#card')).toBeVisible();
  await expect(page.locator('#card-title')).toHaveText(new RegExp(`^Snow here: ${DEPTH}$`));
  await expect(page.locator('#card-sub')).toHaveText(/^\d(,\d{3}|\d\d?) m$/);
  await expect(page.locator('#card-note')).toHaveText(MODELLED);
  await expect(page.locator('#card-snow')).toBeHidden();
  const first = await page.locator('#card-sub').textContent();
  // the next place tapped: the same card, moved
  await tapAt(page, 1200, 1500);
  await expect(page.locator('#card')).toBeVisible();
  await expect(page.locator('#card-title')).toHaveText(/^Snow here: /);
  expect(await page.locator('#card-sub').textContent()).not.toBe(first);
  // the lake: nothing is known of its snow
  await tapAt(page, -1500, 1500);
  await expect(page.locator('#card')).toBeHidden();
  // a village house's roof (the ground behind it is not what was tapped), then the garden 12 m beside it
  await tapAt(page, -1845, -1830, 7, 40, 300);
  await expect(page.locator('#card')).toBeHidden();
  await tapAt(page, -1830, -1815, 0, 75, 300);
  await expect(page.locator('#card-title')).toHaveText(/^Snow here: /);
  await page.locator('#card-close').click();
  await expect(page.locator('#card')).toBeHidden();
  await tapAt(page, -600, -1200);
  await expect(page.locator('#card')).toBeVisible();
  expect(await page.evaluate(() => window.garmischBack!())).toBe(true);
  await expect(page.locator('#card')).toBeHidden();
});

test('the cards of a piste, a lift and a hut gain a snow line; a track\'s does not; the open card follows the snow', async ({ map: page }) => {
  await openFixture(page);
  await snowIn(page);
  await tapAt(page, 150, 500);
  await expect(page.locator('#card-title')).toHaveText('Fixture Kandahar');
  await expect(page.locator('#card-snow')).toHaveText(/^On the piste: (about \d+ cm, packed|a dusting|no snow)$/);
  await expect(page.locator('#card-note')).toHaveText(MODELLED);
  const gondola = fixture.lifts.find((l) => l.id === 'lift:fixture-gondola')!;
  const [mx, , mz] = liftMidpoint(gondola);
  const rise = await page.evaluate(([x, y, z]) => y - window.__garmisch.heightAt(x, z), liftMidpoint(gondola));
  await tapAt(page, mx, mz, rise, 45);
  await expect(page.locator('#card-title')).toHaveText('Fixture Gondola');
  await expect(page.locator('#card-snow')).toHaveText(new RegExp(`^Snow here: ${DEPTH}$`));
  const hut = fixture.pois.find((p) => p.id === 'poi:fixture-hut')!;
  await tapAt(page, hut.x, hut.z, 3, 45);
  await expect(page.locator('#card-title')).toHaveText('Fixture Hut');
  await expect(page.locator('#card-snow')).toHaveText(new RegExp(`^Snow here: ${DEPTH}$`));
  // deeper snow, and the time moved on: the open card says so
  await fillFrames(page, [150, 170, 200, 120]);
  await page.evaluate(() => window.__garmisch.setTime('2026-12-21T13:30:00Z'));
  await expect(page.locator('#card-snow')).toHaveText('Snow here: about 175 cm');
  // seen from the other side: the fixture's cliff stands in front of the track
  await tapAt(page, -1200, -2000, 0, 70, 600, 200);
  await expect(page.locator('#card-title')).toHaveText('Fixture Loipe');
  await expect(page.locator('#card-snow')).toBeHidden();
  await expect(page.locator('#card-note')).toBeHidden();
});

test('opening and closing the snow card draw one frame each, and the map rests', async ({ map: page }) => {
  await openFixture(page);
  await snowIn(page);
  await tapAt(page, -600, -1200);
  await page.locator('#card-close').click();
  const settled = () => page.evaluate(async () => {
    for (let k = 0; k < 20; k++) await new Promise((r) => requestAnimationFrame(r));
    return window.__garmisch.stats().renders;
  });
  const before = await settled();
  const v = page.viewportSize()!;
  await tapPoint(page, { x: v.width / 2, y: v.height / 2 });
  await expect(page.locator('#card-title')).toHaveText(/^Snow here: /);
  expect(await settled()).toBe(before + 1);
  await page.locator('#card-close').click();
  await expect(page.locator('#card')).toBeHidden();
  expect(await settled()).toBe(before + 2);
});

test('the chip says how old the baked snow is and opens "About the snow": the four claims, the stations, the credit once', async ({ map: page }) => {
  await openFixture(page);
  await snowIn(page);
  const chip = page.locator('#hud-chips > #snow-chip');
  await expect(chip).toHaveText(/^Snow as of \d+ (min|h|days) ago$/);
  const box = (await chip.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);
  await chip.click();
  await expect(page.locator('#settings')).toBeVisible();
  await expect(page.locator('#about-snow')).toHaveAttribute('open', '');
  await expect(page.locator('#about-snow .snow-claims li')).toHaveText([...ABOUT_SNOW]);
  const stations = page.locator('#about-snow .snow-stations li');
  await expect(stations).toHaveCount(4);
  for (const [i, name] of ['Garmisch 719 m', 'Grainau-Eibsee 1,008 m', 'Osterfelderkopf 1,800 m', 'Zugspitzplatt 2,420 m'].entries()) {
    await expect(stations.nth(i)).toHaveText(new RegExp(`^${name}: (\\d+ cm measured \\d+ (min|h|days) ago|no reading yet) · model \\d+ cm${i === 1 ? ' · for comparison only, not used by the model' : ''}$`));
  }
  await expect(page.locator('#attribution p', { hasText: 'Deutscher Wetterdienst' })).toHaveText([LIVE_CREDITS[0], WEATHER_CREDIT]);
  await page.locator('#close-settings').click();
  await expect(page.locator('#settings')).toBeHidden();
  // opened from its own button the sheet has it folded away or not, as it was left
  await page.evaluate(() => { document.querySelector<HTMLDetailsElement>('#about-snow')!.open = false; });
});

// The last test on the shared page: it writes over the app's texts.
test('the longest texts fit: no control, chip or card lies over another, nothing is cut, with a cut-out and system bars too', async ({ map: page }) => {
  await openFixture(page);
  await snowIn(page);
  await tapAt(page, -600, -1200);
  await expect(page.locator('#card')).toBeVisible();
  const problems = async (what: string) => {
    for (const inset of [{ top: 0, right: 0, bottom: 0, left: 0 }, INSET]) {
      const style = inset === INSET ? await setInsets(page) : null;
      expect(await layout(page, inset), `${what}, insets ${inset.top}`).toEqual([]);
      await style?.evaluate((el) => (el as unknown as HTMLElement).remove());
    }
  };
  await page.evaluate(() => {
    const text = (sel: string, t: string) => { const el = document.querySelector<HTMLElement>(sel)!; el.textContent = t; el.hidden = false; };
    document.getElementById('diag')!.hidden = true;
    text('#card-title', 'Snow here: about 800 cm');
    text('#card-sub', '2,962 m');
    document.getElementById('card-facts')!.innerHTML = '<li>New snow, last 48 h: 100 cm</li>';
  });
  const upright = page.viewportSize()!.height > page.viewportSize()!.width;
  for (const state of LONG_CHIPS) {
    // upright a line for each part, on its side one line
    expect(await showState(page, state)).toEqual(upright ? state.text.split(/(?<=·) /) : [state.text]);
    await expect(page.locator('#snow-chip')).toHaveText(state.text);
    await problems(`the snow card, the chip ${state.phase}`);
  }
  await page.evaluate(() => {
    const text = (sel: string, t: string) => { const el = document.querySelector<HTMLElement>(sel)!; el.textContent = t; el.hidden = false; };
    text('#card-title', 'Verbindungsweg Kreuzeck – Hausberg, untere Umfahrung');
    text('#card-sub', 'Black piste · ungroomed');
    document.getElementById('card-facts')!.innerHTML = '<li>Limited · 08:30–16:30</li><li>12.3 km</li><li>↓ 1,234 m</li>';
    text('#card-snow', 'On the piste: about 400 cm, packed');
    text('#card-credit', 'Status 59 min old · Lift, piste and parking status: zugspitze.de (Bayerische Zugspitzbahn)');
  });
  await problems('a piste\'s card');
  await page.evaluate(() => {
    document.getElementById('card-title')!.textContent = 'Hotel Restaurant Café Hausberg';
    document.getElementById('card-facts')!.innerHTML = '<li>Limited · 08:30–16:30</li><li>12.3 km</li><li>↑ 1,234 m</li><li>2,000 people/h</li><li>8.3 min</li><li>~45 min queue</li>';
  });
  await problems('a lift\'s card');
});

test.describe('pictures', () => {
  test.describe.configure({ mode: 'parallel' });
  const dir = process.env.SNOWCARD_SHOTS;
  for (const [when, time] of [['day', NOON], ['night', '2026-12-21T22:00:00Z']] as const) {
    test(`the longest texts on the real map by ${when}`, async ({ page }, info) => {
      test.skip(!dir, 'pictures are made on request: SNOWCARD_SHOTS=<dir>');
      test.setTimeout(900_000);
      mkdirSync(dir!, { recursive: true });
      const shot = (name: string) => page.screenshot({ path: `${dir}/${name}-${when}-${info.project.name}.png` });
      const features = JSON.parse(readFileSync('public/data/features.json', 'utf8')) as MapFeatures;
      await open(page, { still: '1', view: 'classic', time, labels: 'on' }, { snowChip: true });
      await snowIn(page);
      // open meadow between Garmisch and the Hausberg, the snow as baked
      await tapAt(page, 1250, 300, 0, 40, 1500);
      await shot('ground-as-baked');
      await fillFrames(page, [150, 170, 200, 120]);
      await tapAt(page, 1250, 300, 0, 40, 1500);
      await shot('ground-deep');
      const piste = features.pistes.find((p) => p.name === 'Kandahar-Abfahrt')!;
      const line = features.segments[piste.segments[0]].line;
      const k = 3 * Math.floor(line.length / 6);
      await tapAt(page, line[k], line[k + 2], 0, 45, 1500);
      await shot('piste');
      const hut = features.pois.find((p) => p.name === 'Hotel Restaurant Café Hausberg')!;
      await tapAt(page, hut.x, hut.z, 3, 45, 900);
      await shot('hut');
      for (const state of LONG_CHIPS) {
        await showState(page, state);
        await page.waitForTimeout(300);
        await shot(`chip-${state.phase}`);
      }
      await page.evaluate(() => document.getElementById('diag-toggle')!.click());
      await page.waitForTimeout(700);
      await shot('chip-longest-diagnostics');
      await page.locator('#snow-chip').click();
      await page.waitForTimeout(500);
      await shot('about-the-snow');
    });
  }
});
