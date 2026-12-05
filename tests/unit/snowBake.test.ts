/**
 * The snow bake's own rules (tools/bake/snow.ts): which painted pixels make a cell's groomed (piste) share and its
 * snowmaking share, read from a mask in the two-code layout of src/data/formats.ts; and which directories the tool may
 * clear.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import {
  MASK_SAMPLES, SDF_UNIT, SDF_ZERO, type MapFeatures, type MapMeta, type PaintEntry, type PisteSegment,
} from '../../src/data/formats';
import { DataError } from '../../src/data/load';
import { cutSources, groomedShares, writeSnowDir } from '../../tools/bake/snow';
import { FIXTURE_SNOW_SOURCES, ROOT } from '../fixtures/makeFixtures';

// ---------------------------------------------------------------------------------------------- groomed shares

/** A 1280 m square map: one level-2 mask tile, a 32 × 32 snow grid, 8 × 8 mask pixels per snow cell. */
const META: MapMeta = { format: 'garmisch-map-2', W: 128, H: 128, mPerPx: 10, originE: 650000, originN: 5250000, utmZone: 32,
  minElev: 700, maxElev: 800, source: 'test' };

const segment = (pisteId: string, over: Partial<PisteSegment>): PisteSegment => ({ pisteId, osmId: 'w1', difficulty: 'easy', area: false,
  widthM: 30, line: [], outline: null, paintId: 0, grooming: null, snowmaking: false, ...over });

/**
 * Paint ids: 1 a groomed piste segment with snowmaking, 2 a groomed one without, 3 a freeride route (not groomed),
 * 4 a cross-country track; then cross-country tracks up to id 299, so ids above 255 use b1's low nibble.
 */
function features(): MapFeatures {
  const paint: PaintEntry[] = [{ kind: 'none', ref: null }, { kind: 'piste', ref: 'seg:0' }, { kind: 'piste', ref: 'seg:1' },
    { kind: 'piste', ref: 'seg:2' }];
  while (paint.length < 300) paint.push({ kind: 'nordic', ref: `nordic:w${paint.length}` });
  const pistes = ['a', 'b', 'c'].map((id) => ({ id, name: id, ref: null, difficulty: 'easy' as const, segments: [], lengthM: 0, dropM: 0,
    topY: 0, bottomY: 0, label: [0, 0, 0] as [number, number, number], groomed: true, snowmaking: false }));
  return { format: 'garmisch-features-1', osmTimestamp: '', pistes, nordic: [], lifts: [], stations: [], pois: [], peaks: [],
    places: [], carParks: [], waters: [], paint,
    segments: [segment('a', { snowmaking: true }), segment('b', {}), segment('c', { difficulty: 'freeride' })] };
}

/** A mask tile whose core pixel (c, r) holds snow id `id`, infrastructure kind `infra` and signed distance `d` (m) to the snow edge. */
function mask(set: (c: number, r: number) => { id: number; infra: number; d: number } | null): Uint8Array {
  const m = new Uint8Array(MASK_SAMPLES * MASK_SAMPLES * 4);
  for (let r = 0; r < 256; r++) {
    for (let c = 0; c < 256; c++) {
      const p = set(c, r);
      if (!p) continue;
      const k = ((r + 1) * MASK_SAMPLES + c + 1) * 4;
      m[k] = p.id & 0xff;
      m[k + 1] = (p.id >> 8) | (p.infra << 4);
      m[k + 2] = Math.max(0, Math.min(255, Math.round(p.d / SDF_UNIT) + SDF_ZERO));
    }
  }
  return m;
}

test('groomed and snowmaking shares come from the snow code, the true edge and the paint kind', () => {
  // Snow cell (cx, 0) holds mask pixels 8cx … 8cx + 7 of rows 0 … 7.
  const tile = mask((c, r) => {
    if (r >= 8) return null;
    const cx = Math.floor(c / 8);
    const half = r < 4;                                       // the top half of the cell's pixels
    switch (cx) {
      case 0: return { id: 1, infra: 2, d: 3 };              // piste with guns, a road code beside it
      case 1: return { id: 4, infra: 0, d: half ? 1 : -1 };  // half of the cell inside a cross-country track
      case 2: return { id: 3, infra: 0, d: 5 };              // freeride: not groomed
      case 3: return { id: 2, infra: 6, d: 0 };              // groomed piste, its centre on the edge
      case 4: return { id: 257, infra: 5, d: 2 };            // cross-country track, id above 255
      case 5: return { id: 1, infra: 0, d: half ? 0.5 : -0.4 }; // guns, but the lower half lies outside the true edge
      default: return null;
    }
  });
  const { pisteShare, snowmakingShare } = groomedShares(META, features(), (tx, tz) => (tx === 0 && tz === 0 ? tile : null));
  expect([...pisteShare.subarray(0, 7)]).toEqual([1, 0.5, 0, 1, 1, 0.5, 0]);
  expect([...snowmakingShare.subarray(0, 7)]).toEqual([1, 0, 0, 0, 0, 0.5, 0]);
  expect(pisteShare[32]).toBe(0);
});

test('a snow code that is not a paint entry, a piste entry without its segment, or a paint entry that is not snow, is a DataError', () => {
  const tooFar = mask((c, r) => (c === 0 && r === 0 ? { id: 300, infra: 0, d: 1 } : null));
  expect(() => groomedShares(META, features(), () => tooFar)).toThrow(DataError);
  const f = features();
  f.paint[2] = { kind: 'piste', ref: 'seg:9' };
  expect(() => groomedShares(META, f, () => null)).toThrow(/seg:9/);
  for (const ref of ['seg:-1', 'seg:1x', 'w104', null]) {
    const g = features();
    g.paint[2] = { kind: 'piste', ref };
    expect(() => groomedShares(META, g, () => null), String(ref)).toThrow(DataError);
  }
  // paint holds entry 0 and snow entries only: infrastructure entries (the older one-code layout) are refused.
  const old = features();
  old.paint.push({ kind: 'road_major', ref: 'w901' });
  expect(() => groomedShares(META, old, () => null)).toThrow(/road_major/);
  const noNone = features();
  noNone.paint[0] = { kind: 'piste', ref: 'seg:0' };
  expect(() => groomedShares(META, noNone, () => null)).toThrow(DataError);
});

// ---------------------------------------------------------------------------------------------- clearing directories

const SCRATCH = resolve(ROOT, `.cache/test-snowbake-${process.pid}`);
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

test('the tool clears only its own directories', () => {
  const files = { 'start.json': new TextEncoder().encode('{}\n') };
  const fixtureSources = resolve(ROOT, FIXTURE_SNOW_SOURCES);
  const make = (rel: string, contents: Record<string, string>) => {
    const dir = join(SCRATCH, rel);
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(contents)) writeFileSync(join(dir, name), text);
    return dir;
  };
  const untouched = (dir: string, name: string, text: string) => expect(readFileSync(join(dir, name), 'utf8')).toBe(text);
  /** A start.json as the bake writes it (src/data/load.ts checks it the same way). */
  const startJson = JSON.stringify({ version: 1, fingerprint: '0123456789abcdef', w: 2, h: 2, builtAt: 0, computedUntil: 3_600_000,
    provisional: [], keep: [{ at: 0, id: '0-0123abcd' }], rows: { valley: 0, summit: 0 } });

  // Snow output (--out): only a directory named snow, and only if it is empty or already holds the bake's start.json.
  const map = make('map', { 'map.json': '{}' });                       // e.g. --out public/data
  expect(() => writeSnowDir(map, files)).toThrow(/refus.*named "snow"/);
  untouched(map, 'map.json', '{}');
  const code = make('src/snow', { 'grid.ts': 'code' });                // e.g. --out src/snow: named snow, not the bake's
  expect(() => writeSnowDir(code, files)).toThrow(/refus.*start\.json/);
  untouched(code, 'grid.ts', 'code');
  const own = make('own', { 'start.json': 'old' });                    // the bake's own file, but not named snow
  expect(() => writeSnowDir(own, files)).toThrow(/refus.*named "snow"/);
  untouched(own, 'start.json', 'old');
  // A start.json counts as the bake's own only by its content: someone else's, or one that is not JSON, refuses.
  for (const [rel, text] of [['other/snow', '{"version":2,"note":"not the snow bake"}'], ['broken/snow', 'not json']]) {
    const dir = make(rel, { 'start.json': text, 'data.bin': 'keep' });
    expect(() => writeSnowDir(dir, files), rel).toThrow(/refus.*start\.json/);
    untouched(dir, 'start.json', text);
    untouched(dir, 'data.bin', 'keep');
  }
  for (const dir of [join(SCRATCH, 'new', 'snow'), make('empty/snow', {}), make('baked/snow', { 'start.json': startJson, 'old.bin': 'old' })]) {
    writeSnowDir(dir, files);
    expect(readFileSync(join(dir, 'start.json'), 'utf8')).toBe('{}\n');
    expect(existsSync(join(dir, 'old.bin'))).toBe(false);
  }

  // Frozen sources (--sources of freeze, --to of cut): only if missing, empty or holding a sources manifest.
  for (const dir of [map, code]) {
    expect(() => cutSources(fixtureSources, dir, '2026-12-04T00:00:00Z', 1)).toThrow(/refus.*manifest\.json/);
  }
  untouched(code, 'grid.ts', 'code');
  // A manifest.json counts as the tool's own only with format garmisch-snow-sources-1: another tool's (the OSM freeze
  // keeps one in tools/bake/sources/osm), or one that is not JSON, refuses and keeps every file.
  for (const [rel, text] of [['osm', '{"format":"garmisch-osm-sources-1","files":[]}'], ['broken-sources', '{"format":'],
    ['null-sources', 'null']]) {
    const dir = make(rel, { 'manifest.json': text, 'extract.osm.pbf': 'keep' });
    expect(() => cutSources(fixtureSources, dir, '2026-12-04T00:00:00Z', 1), rel).toThrow(/refus.*manifest\.json/);
    untouched(dir, 'manifest.json', text);
    untouched(dir, 'extract.osm.pbf', 'keep');
  }
  const cut = join(SCRATCH, 'cut');
  cutSources(fixtureSources, cut, '2026-12-04T00:00:00Z', 1);
  writeFileSync(join(cut, 'stale.csv'), 'x');
  cutSources(fixtureSources, cut, '2026-12-04T00:00:00Z', 1);
  expect(existsSync(join(cut, 'stale.csv'))).toBe(false);
  cutSources(fixtureSources, make('empty-cut', {}), '2026-12-04T00:00:00Z', 1);
});
