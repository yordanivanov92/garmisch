import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { Heightfield } from '../../src/geo/heightfield';
import type { MapMeta } from '../../src/geo/projection';

// Reads the committed bake output in public/data/.
const meta: MapMeta = JSON.parse(readFileSync(new URL('../../public/data/meta.json', import.meta.url), 'utf8'));
const bytes = readFileSync(new URL('../../public/data/height.bin', import.meta.url));
const samples = new Uint16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
const hf = new Heightfield(meta, samples);
const proj = hf.proj;

/** Highest interpolated height over a 10 m grid within r metres of a lat/lon. */
const peakNear = (lat: number, lon: number, r = 150): number => {
  const c = proj.toWorld(lat, lon);
  let best = -Infinity;
  for (let dz = -r; dz <= r; dz += 10) {
    for (let dx = -r; dx <= r; dx += 10) {
      if (dx * dx + dz * dz > r * r) continue;
      best = Math.max(best, hf.heightAt(c.x + dx, c.z + dz));
    }
  }
  return best;
};

test('file size matches meta', () => {
  expect(bytes.length).toBe(meta.W * meta.H * 2); expect(meta.W).toBe(1536); expect(meta.H).toBe(1792);
});

test('elevation range is plausible', () => {
  expect(meta.minElev).toBeGreaterThan(600); expect(meta.minElev).toBeLessThan(700);
  expect(meta.maxElev).toBeGreaterThan(2900); expect(meta.maxElev).toBeLessThan(2970);
});

test('Zugspitze', () => { expect(Math.abs(peakNear(47.4212, 10.9863) - 2962)).toBeLessThan(30); });

// Known limit of this roughly 30 m source: it flattens narrow summits. The Alpspitze summit
// measures 2563.4 m against the real 2628 m (Hochblassen is about 64 m low too), and zoom 14
// and 15 tiles give the same value. Set this back to 30 m when the finer terrain source
// replaces this one.
test('Alpspitze', () => { expect(Math.abs(peakNear(47.4294, 11.0481) - 2628)).toBeLessThan(70); });

test('Farchant village', () => {
  const w = proj.toWorld(47.5297, 11.1117); expect(Math.abs(hf.heightAt(w.x, w.z) - 671)).toBeLessThan(25);
});

test('no holes', () => {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of samples) { if (s < lo) lo = s; if (s > hi) hi = s; }
  expect(lo / 10).toBeGreaterThanOrEqual(500); expect(hi / 10).toBeLessThanOrEqual(3000);
});

test('row 0 is the northern edge: the south half is higher on average', () => {
  // The Wetterstein range lies in the south of the block, the Loisach valley in the north.
  const half = meta.H / 2;
  let north = 0;
  let south = 0;
  for (let j = 0; j < meta.H; j++) {
    for (let i = 0; i < meta.W; i++) {
      if (j < half) north += hf.cell(i, j); else south += hf.cell(i, j);
    }
  }
  expect(south).toBeGreaterThan(north);
});
