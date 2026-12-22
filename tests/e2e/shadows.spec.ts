import { PNG } from 'pngjs';
import { ASPECT_FREE, consoleErrors, expect, open, test } from './helpers';

/**
 * How streaky a part of a picture is (CSS px): the spread of its brightness along each row about the row's own slow
 * course (its mean over 31 px).
 */
function streaks(png: PNG, x0: number, y0: number, x1: number, y1: number): number {
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    const row: number[] = [];
    for (let x = x0; x < x1; x++) {
      const o = (y * png.width + x) * 4;
      row.push(0.299 * png.data[o] + 0.587 * png.data[o + 1] + 0.114 * png.data[o + 2]);
    }
    for (let i = 15; i < row.length - 15; i++) {
      const mean = row.slice(i - 15, i + 16).reduce((a, v) => a + v, 0) / 31;
      sum += (row[i] - mean) ** 2;
      n++;
    }
  }
  return Math.sqrt(sum / n);
}

// The shade a wooded ridge 1 km off casts on the snow by the Hausberg's valley station (sky/shadowFilter.ts): with the
// same sharp edge as a house's shadow it was a row of long pale feathers. Aspect-free: one view of the ground, looked at in one place.
test('the shade of a far forest has a soft edge, not a row of feathers', { tag: ASPECT_FREE }, async ({ map: page }) => {
  await open(page, { still: '1', quality: 'medium', time: '2026-12-21T12:30:00Z' });
  await page.evaluate(() => {
    window.__garmisch.setCamera({ tx: 1568.7, tz: -1032, distance: 450, azimuth: 3.4, tilt: 0.55 });
    return window.__garmisch.settle();
  });
  const png = PNG.sync.read(await page.locator('canvas').screenshot());
  expect([png.width, png.height]).toEqual([412, 915]);
  // The shade's edge, clear of the huts: 3.1 with the lookup as three makes it, 1.4 with the filter.
  expect(streaks(png, 20, 625, 150, 755)).toBeLessThan(2.1);
  expect(consoleErrors(page)).toEqual([]);
});
