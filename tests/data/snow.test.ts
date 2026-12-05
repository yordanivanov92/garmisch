/**
 * The baked snow grid and start state (tools/bake/snow.ts). Every test runs on the fixture map's snow start, which
 * tests/fixtures/makeFixtures.ts bakes from the small frozen sources in tests/fixtures/snow/start, and on the real map's
 * (public/data/snow) once `npm run bake:snow` has written it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import type { MapFeatures } from '../../src/data/formats';
import { loadSnowStartState, type SnowStartMeta } from '../../src/data/load';
import { SnowEngine } from '../../src/snow/engine';
import { FRAME_MAX, decodeValue, encodeFrame } from '../../src/snow/frames';
import { cellAt, unpackSnowGrid } from '../../src/snow/grid';
import { gridFingerprint } from '../../src/snow/persist';
import { buildForcing } from '../../src/snow/weather';
import { bakeSnow, firstForecastOf } from '../../tools/bake/snow';
import { latLonToWorld } from '../../tools/bake/lib/world';
import { FIXTURE, FIXTURE_SNOW_SOURCES, ROOT, ensureFixtureMap } from '../fixtures/makeFixtures';
import { readFileFetcher } from '../fixtures/serve';

ensureFixtureMap();

interface Variant {
  name: string;
  mapDir: string; sourcesDir: string;
  /** Snow grid size and cell (m). */
  w: number; h: number; cell: number;
  /** A summit, its world point and its height (m): its cell's mean height is within 60 m of it. */
  peak: { x: number; z: number; ele: number };
  /** Mean water content above `highM` must be more than below `lowM`. */
  highM: number; lowM: number;
  maxBytes: number;
  /** Why the variant is skipped, or null to run it. */
  skip: string | null;
}

const fixtureDir = resolve(ROOT, FIXTURE.dir);
const fixturePeak = (JSON.parse(readFileSync(join(fixtureDir, 'features.json'), 'utf8')) as MapFeatures).peaks
  .find((p) => p.rank === 1)!;
const realDir = resolve(ROOT, 'public/data');

const VARIANTS: Variant[] = [
  {
    name: 'fixture map', mapDir: fixtureDir, sourcesDir: resolve(ROOT, FIXTURE_SNOW_SOURCES),
    w: FIXTURE.W / 4, h: FIXTURE.H / 4, cell: 4 * FIXTURE.mPerPx,
    peak: { x: fixturePeak.x, z: fixturePeak.z, ele: fixturePeak.ele! },
    // The fixture terrain spans 1048–1826 m: its top and bottom against each other.
    // Its 128 × 128 cells take about 1.2 MB with snow on every cell. (At the real map's 20 MB for 512 × 640 cells they would
    // be allowed 1 MB: the saved parts are about 70 bytes a cell, which puts the real bundle near or over 20 MB.)
    highM: 1600, lowM: 1200, maxBytes: 2 << 20, skip: null,
  },
  {
    name: 'real map', mapDir: realDir, sourcesDir: resolve(ROOT, 'tools/bake/sources/snow'),
    w: 512, h: 640, cell: 40,
    peak: { ...latLonToWorld(47.42111, 10.98528), ele: 2960.9 },   // Zugspitze
    highM: 2000, lowM: 900, maxBytes: 30 << 20,   // until measured (3b ruling)
    skip: existsSync(join(realDir, 'snow/start.json')) ? null
      : 'public/data/snow/start.json is not baked on this branch yet (needs the real map: npm run bake:snow)',
  },
];

/** Every file under `dir`, by path relative to it. */
function filesUnder(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.set(relative(dir, p), readFileSync(p));
    }
  };
  walk(dir);
  return out;
}

for (const v of VARIANTS) {
  const name = v.skip ? `${v.name} (skipped: ${v.skip})` : v.name;
  describe.skipIf(v.skip !== null)(name, () => {
    const snowDir = join(v.mapDir, 'snow');
    const read = (rel: string) => readFileSync(join(snowDir, rel));
    const meta = () => JSON.parse(read('start.json').toString('utf8')) as SnowStartMeta;
    const grid = () => unpackSnowGrid(new Uint8Array(inflateSync(read('grid.zl'))));

    test('the grid matches the map', () => {
      const g = grid();
      expect([g.w, g.h, g.cell]).toEqual([v.w, v.h, v.cell]);
      const i = cellAt(g, v.peak.x, v.peak.z);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(Math.abs(g.elev[i] - v.peak.ele)).toBeLessThanOrEqual(60);
      expect(gridFingerprint(g)).toBe(meta().fingerprint);
      expect([meta().w, meta().h]).toEqual([g.w, g.h]);
    });

    test('the start state restores and its frame matches', async () => {
      const g = grid();
      const m = meta();
      const { parts, rows } = await loadSnowStartState(`${v.mapDir}/`, m, readFileFetcher);
      const engine = SnowEngine.restore(g, parts);
      const forcing = buildForcing(rows.valley.rows, rows.summit.rows, new Date(firstForecastOf(rows)));
      expect(forcing.observedUntil).toBeGreaterThanOrEqual(m.computedUntil);
      const [fields] = engine.forecast(forcing, [m.computedUntil]);
      expect(fields.at).toBe(m.computedUntil);
      const frame = read('start/frame.bin');
      expect(frame.length).toBe(v.w * v.h * 4);
      expect(Buffer.from(encodeFrame(fields).rgba).equals(frame)).toBe(true);
    });

    test('snow increases with height in the start state', () => {
      const g = grid();
      const frame = read('start/frame.bin');
      let hi = 0, nHi = 0, lo = 0, nLo = 0;
      for (let i = 0; i < g.w * g.h; i++) {
        const swe = decodeValue(frame[i * 4], FRAME_MAX.sweMm);
        if (g.elev[i] > v.highM) { hi += swe; nHi++; }
        if (g.elev[i] < v.lowM) { lo += swe; nLo++; }
      }
      expect(nHi).toBeGreaterThan(0);
      expect(nLo).toBeGreaterThan(0);
      expect(hi / nHi).toBeGreaterThan(lo / nLo);
    });

    test('two bakes are identical', async () => {
      const again = await bakeSnow(v.mapDir, v.sourcesDir);
      const onDisk = filesUnder(snowDir);
      expect([...Object.keys(again.files)].sort()).toEqual([...onDisk.keys()].sort());
      for (const [rel, bytes] of Object.entries(again.files)) expect(Buffer.from(bytes).equals(onDisk.get(rel)!), rel).toBe(true);
    });

    test('the bundle stays small', () => {
      let total = 0;
      for (const bytes of filesUnder(snowDir).values()) total += bytes.length;
      expect(total).toBeLessThanOrEqual(v.maxBytes);
    });
  });
}
