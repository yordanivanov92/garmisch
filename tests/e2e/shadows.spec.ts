import { PNG } from 'pngjs';
import { ASPECT_FREE, consoleErrors, expect, open, test } from './helpers';

/**
 * How streaky a part of a picture is (CSS px, sides a multiple of 4): the spread of its brightness along each row about
 * the row's own slow course (its mean over 28 px), in blocks of 4 x 4 px, which even out the filter's grain.
 */
function streaks(png: PNG, x0: number, y0: number, x1: number, y1: number): number {
  let sum = 0;
  let n = 0;
  for (let y = y0; y < y1; y += 4) {
    const row: number[] = [];
    for (let x = x0; x < x1; x += 4) {
      let v = 0;
      for (let k = 0; k < 16; k++) {
        const o = ((y + (k >> 2)) * png.width + x + (k & 3)) * 4;
        v += 0.299 * png.data[o] + 0.587 * png.data[o + 1] + 0.114 * png.data[o + 2];
      }
      row.push(v / 16);
    }
    for (let i = 3; i < row.length - 3; i++) {
      const mean = row.slice(i - 3, i + 4).reduce((a, v) => a + v, 0) / 7;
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
  // The shade's edge, clear of the huts: 2.6 with the lookup as three makes it, 0.8 with the filter.
  expect(streaks(png, 20, 624, 152, 756)).toBeLessThan(1.6);
  expect(consoleErrors(page)).toEqual([]);
});
