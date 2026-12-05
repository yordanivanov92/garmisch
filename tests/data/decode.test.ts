// Decoder checks against facts published with the sources (research notes, data-sources.md). These are the only data
// tests that read .cache/sources/: run `npm run bake:sources` first.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { cachedDgm1, readCopernicus, readDgm1, readDgm5, type UtmRaster } from '../../tools/bake/terrain/decode';

const ROOT = resolve(import.meta.dirname, '../..');
const CACHE = join(ROOT, '.cache/sources');
const MANIFESTS = join(ROOT, 'tools/bake/sources');

/** Path of a downloaded source file; fails with what to do when it is not there. */
function cache(rel: string): string {
  const path = join(CACHE, rel);
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run bake:sources first`);
  return path;
}

/** Index, value and pixel-centre UTM of the highest pixel among those for which `keep(E, N)` holds. */
function highest(r: UtmRaster, keep: (E: number, N: number) => boolean = () => true): { v: number; E: number; N: number } {
  let best = { v: -Infinity, E: NaN, N: NaN };
  for (let row = 0; row < r.h; row++) {
    for (let col = 0; col < r.w; col++) {
      const E = r.E0 + col * r.step;
      const N = r.N0 - row * r.step;
      const v = r.data[row * r.w + col];
      if (v > best.v && keep(E, N)) best = { v, E, N };
    }
  }
  return best;
}

test('DGM1 tile reads as published', async () => {
  const r = await readDgm1(cache('dgm1/654_5254.tif'));
  expect([r.w, r.h, r.step, r.E0, r.N0]).toEqual([1000, 1000, 1, 654000.5, 5254999.5]);
  expect(r.data.length).toBe(1000 * 1000);
  let min = Infinity;
  let nan = 0;
  for (const v of r.data) {
    if (Number.isNaN(v)) nan++;
    else if (v < min) min = v;
  }
  expect(nan).toBe(0);
  expect(Math.abs(min - 2050.48)).toBeLessThanOrEqual(0.01);
  const top = highest(r);
  expect(Math.abs(top.v - 2703.97)).toBeLessThanOrEqual(0.01);
  expect([top.E, top.N]).toEqual([654109.5, 5254155.5]);
  // Alpspitze: the highest pixel within 30 m of the published summit pixel.
  const alpspitze = highest(r, (E, N) => Math.hypot(E - 654418.5, N - 5254909.5) <= 30);
  expect(Math.abs(alpspitze.v - 2627.99)).toBeLessThanOrEqual(0.01);
});

test('a DGM1 border tile is padded to the full tile with NaN', async () => {
  // 650_5250.tif stops at the Austrian border: the file holds only the northern 915 rows.
  const r = await readDgm1(cache('dgm1/650_5250.tif'));
  expect([r.w, r.h, r.step, r.E0, r.N0]).toEqual([1000, 1000, 1, 650000.5, 5250999.5]);
  expect(r.data.subarray(0, 915 * 1000).some((v) => !Number.isNaN(v))).toBe(true);
  expect(r.data.subarray(915 * 1000).every(Number.isNaN)).toBe(true);
});

describe('DGM1 cache', () => {
  // A private copy of the source tile and a private work directory, so every run exercises both the write and the
  // read path, and the shared cache under .cache/work/ is left alone.
  const TMP = join(ROOT, '.cache/test/decode-cache');
  const dirs = { src: join(TMP, 'src'), work: join(TMP, 'work') };
  const src = join(dirs.src, '654_5254.tif');
  const f32 = join(dirs.work, '654_5254.f32');
  const bytesOf = (a: Float32Array): Buffer => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
  let decoded: UtmRaster;

  beforeAll(async () => {
    decoded = await readDgm1(cache('dgm1/654_5254.tif'));
  });
  beforeEach(() => {
    rmSync(TMP, { recursive: true, force: true });
    mkdirSync(dirs.src, { recursive: true });
    copyFileSync(cache('dgm1/654_5254.tif'), src);
  });
  afterAll(() => rmSync(TMP, { recursive: true, force: true }));

  /** Overwrites the cached heights with 1.0, so a later read shows whether the cache or the source was used. */
  const markCache = (): void => writeFileSync(f32, new Float32Array(1000 * 1000).fill(1));

  test('decodes once, then reads the cache', async () => {
    const first = await cachedDgm1('654_5254', dirs);
    expect([first.E0, first.N0, first.step, first.w, first.h]).toEqual([decoded.E0, decoded.N0, 1, 1000, 1000]);
    expect(bytesOf(first.data).equals(bytesOf(decoded.data))).toBe(true);
    expect(statSync(f32).size).toBe(4_000_000);
    expect(bytesOf(new Float32Array(new Uint8Array(readFileSync(f32)).buffer)).equals(bytesOf(decoded.data))).toBe(true);
    // Only the cache and its source key are left behind: no temporary files.
    expect(readdirSync(dirs.work).sort()).toEqual(['654_5254.f32', '654_5254.f32.json']);

    markCache();
    const again = await cachedDgm1('654_5254.tif', dirs);
    expect([again.E0, again.N0, again.step, again.w, again.h]).toEqual([decoded.E0, decoded.N0, 1, 1000, 1000]);
    expect(again.data.every((v) => v === 1)).toBe(true);
  });

  test('decodes again when the source changed', async () => {
    await cachedDgm1('654_5254', dirs);
    markCache();
    const later = new Date(statSync(src).mtimeMs + 60_000);
    utimesSync(src, later, later);
    const r = await cachedDgm1('654_5254', dirs);
    expect(bytesOf(r.data).equals(bytesOf(decoded.data))).toBe(true);
    // The fresh decode replaced the stale cache.
    expect(bytesOf((await cachedDgm1('654_5254', dirs)).data).equals(bytesOf(decoded.data))).toBe(true);
  });

  test('decodes again when the cache file is cut short', async () => {
    await cachedDgm1('654_5254', dirs);
    truncateSync(f32, 4_000_000 - 4);
    const r = await cachedDgm1('654_5254', dirs);
    expect(bytesOf(r.data).equals(bytesOf(decoded.data))).toBe(true);
    expect(statSync(f32).size).toBe(4_000_000);
  });
});

test('DGM5 tile reads as published', () => {
  const r = readDgm5(cache('dgm5/654_5254.zip'));
  expect([r.w, r.h, r.step, r.E0, r.N0]).toEqual([200, 200, 5, 654002.5, 5254997.5]);
  expect(r.data.length).toBe(200 * 200);
  expect(Math.abs(r.data[0] - 2130.39)).toBeLessThanOrEqual(0.005);
  expect(Math.abs(highest(r).v - 2702.85)).toBeLessThanOrEqual(0.01);
});

test('DGM5 sits on the DGM1 grid', async () => {
  const d1 = await readDgm1(cache('dgm1/654_5254.tif'));
  const d5 = readDgm5(cache('dgm5/654_5254.zip'));
  // DGM5 cell (c, r) is centred on the 5 x 5 block of DGM1 pixels starting at (5c, 5r).
  expect(d5.E0).toBe(d1.E0 + 2);
  expect(d5.N0).toBe(d1.N0 - 2);
  const deltas: number[] = [];
  for (let r = 0; r < d5.h; r++) {
    for (let c = 0; c < d5.w; c++) {
      let sum = 0;
      for (let dr = 0; dr < 5; dr++) for (let dc = 0; dc < 5; dc++) sum += d1.data[(5 * r + dr) * d1.w + 5 * c + dc];
      deltas.push(Math.abs(d5.data[r * d5.w + c] - sum / 25));
    }
  }
  expect(deltas.some(Number.isNaN)).toBe(false);
  deltas.sort((a, b) => a - b);
  expect(deltas[deltas.length >> 1]).toBeLessThanOrEqual(0.2);
});

test('Copernicus reads the Zugspitze', async () => {
  const lat = 47.42112;
  const lon = 10.98526;
  const mPerDegLat = 111_200;
  const mPerDegLon = mPerDegLat * Math.cos(lat * Math.PI / 180);
  const dLat = 400 / mPerDegLat;
  const dLon = 400 / mPerDegLon;
  const g = await readCopernicus(cache('copernicus/Copernicus_DSM_COG_10_N47_00_E010_00_DEM.tif'),
    { latS: lat - dLat, latN: lat + dLat, lonW: lon - dLon, lonE: lon + dLon });
  expect(g.dLat).toBeCloseTo(1 / 3600, 12);
  expect(g.dLon).toBeCloseTo(1 / 3600, 12);
  expect(g.data.length).toBe(g.w * g.h);
  // The window covers the box: its outer pixel centres lie on or outside it.
  expect(g.lat0).toBeGreaterThanOrEqual(lat + dLat);
  expect(g.lat0 - (g.h - 1) * g.dLat).toBeLessThanOrEqual(lat - dLat);
  expect(g.lon0).toBeLessThanOrEqual(lon - dLon);
  expect(g.lon0 + (g.w - 1) * g.dLon).toBeGreaterThanOrEqual(lon + dLon);
  let max = -Infinity;
  let within = 0;
  for (let r = 0; r < g.h; r++) {
    for (let c = 0; c < g.w; c++) {
      const north = (g.lat0 - r * g.dLat - lat) * mPerDegLat;
      const east = (g.lon0 + c * g.dLon - lon) * mPerDegLon;
      if (Math.hypot(north, east) > 300) continue;
      within++;
      max = Math.max(max, g.data[r * g.w + c]);
    }
  }
  expect(within).toBeGreaterThan(200);
  expect(Math.abs(max - 2949.4)).toBeLessThanOrEqual(1.0);
});

test('every manifest entry is on disk', () => {
  for (const kind of ['dgm1', 'dgm5', 'lod2', 'copernicus']) {
    const manifest = JSON.parse(readFileSync(join(MANIFESTS, `${kind}.json`), 'utf8')) as { files: { name: string; size: number }[] };
    expect(manifest.files.length).toBeGreaterThan(0);
    const wrong = manifest.files
      .filter((f) => !existsSync(join(CACHE, kind, f.name)) || statSync(join(CACHE, kind, f.name)).size !== f.size)
      .map((f) => f.name);
    expect(wrong, `${kind}: missing or wrong size (run npm run bake:sources first)`).toEqual([]);
  }
});
