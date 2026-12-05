// The provisional OpenStreetMap extract (npm run bake:osm-provisional): whatever Overpass answers the download cache
// holds, frozen with the probe's own code into tools/bake/sources/osm-provisional/, while the real freeze
// (all or nothing, tools/bake/sources/osm/) had not completed. Synthetic cache here; the committed folder at the end.
// Since the real freeze landed no bake reads the provisional folder: an incomplete real extract is an error.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { extractChoice, OSM_DIR, OSM_PROVISIONAL_DIR, readExtract, type OsmQueryName } from '../../tools/bake/lib/osm';
import { QUERIES, QUERY_NAMES } from '../../tools/bake/osmQueries';
import { freezeProvisional, type ProvisionalManifest } from '../../tools/bake/osmProvisional';
import { osmCachePath } from '../../tools/bake/probe';

const DIR = resolve(import.meta.dirname, '../../.cache/test/osmProvisional');
const CACHE = join(DIR, 'cache');
const OUT = join(DIR, 'out');
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

function cacheAnswer(name: OsmQueryName, timestamp: string, text?: string): void {
  mkdirSync(CACHE, { recursive: true });
  // Keys deliberately out of order: the frozen file sorts them.
  const answer = { version: 0.6, osm3s: { timestamp_osm_base: timestamp }, elements: [{ type: 'node', lat: 47.5, lon: 11.1, id: 1, tags: { name } }] };
  writeFileSync(osmCachePath(CACHE, name, QUERIES[name]), text ?? JSON.stringify(answer));
}

beforeEach(() => rmSync(DIR, { recursive: true, force: true }));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

test('freezes the cached answers, lists the missing ones, and is byte-identical for the same cache', () => {
  cacheAnswer('pistes', '2026-07-24T11:04:51Z');
  cacheAnswer('aerialways', '2026-06-01T08:52:28Z');
  cacheAnswer('roads', '2026-07-24T11:04:51Z', '<html>runtime error</html>');   // an unusable answer counts as missing
  const m = freezeProvisional({ cacheDir: CACHE, outDir: OUT });
  expect(m.provisional).toBe(true);
  expect(Object.keys(m.queries)).toEqual(['pistes', 'aerialways']);
  expect(m.missing).toEqual(QUERY_NAMES.filter((n) => n !== 'pistes' && n !== 'aerialways'));
  expect(m.queries.pistes.timestamp).toBe('2026-07-24T11:04:51Z');
  expect(m.queries.aerialways.timestamp).toBe('2026-06-01T08:52:28Z');
  expect(m.queries.pistes.query).toBe(QUERIES.pistes);
  expect(readdirSync(OUT).sort()).toEqual(['aerialways.json.gz', 'manifest.json', 'pistes.json.gz']);
  expect(JSON.parse(readFileSync(join(OUT, 'manifest.json'), 'utf8'))).toEqual(m);
  for (const [name, entry] of Object.entries(m.queries)) {
    const bytes = readFileSync(join(OUT, entry.file));
    expect(entry.bytes).toBe(bytes.length);
    expect(entry.sha256).toBe(sha256(bytes));
    expect(readExtract(name as OsmQueryName, OUT).elements[0].tags.name).toBe(name);
  }
  const before = Object.fromEntries(readdirSync(OUT).map((f) => [f, readFileSync(join(OUT, f))]));
  rmSync(OUT, { recursive: true, force: true });
  freezeProvisional({ cacheDir: CACHE, outDir: OUT });
  for (const [f, bytes] of Object.entries(before)) expect(readFileSync(join(OUT, f)).equals(bytes), f).toBe(true);
});

test('keeps an answer already frozen when the cache has lost it; a newer cached answer replaces it', () => {
  cacheAnswer('pistes', '2026-06-01T08:52:28Z');
  cacheAnswer('nordic', '2026-06-01T08:52:28Z');
  freezeProvisional({ cacheDir: CACHE, outDir: OUT });
  rmSync(CACHE, { recursive: true, force: true });
  cacheAnswer('nordic', '2026-07-24T11:04:51Z');
  const m = freezeProvisional({ cacheDir: CACHE, outDir: OUT });
  expect(m.queries.pistes.timestamp).toBe('2026-06-01T08:52:28Z');
  expect(m.queries.nordic.timestamp).toBe('2026-07-24T11:04:51Z');
});

test('never writes into the real extract folder', () => {
  expect(() => freezeProvisional({ cacheDir: CACHE, outDir: OSM_DIR })).toThrow(/real extract/);
  expect(() => freezeProvisional({ cacheDir: CACHE, outDir: join(OSM_DIR, '.') })).toThrow(/real extract/);
});

test('the committed provisional extract matches its manifest; no bake reads it now that the real one is frozen', () => {
  const m = JSON.parse(readFileSync(join(OSM_PROVISIONAL_DIR, 'manifest.json'), 'utf8')) as ProvisionalManifest;
  expect(m.provisional).toBe(true);
  expect([...Object.keys(m.queries), ...m.missing].sort()).toEqual([...QUERY_NAMES].sort());
  for (const [name, entry] of Object.entries(m.queries)) {
    expect(entry.query).toBe(QUERIES[name as OsmQueryName]);
    expect(sha256(readFileSync(join(OSM_PROVISIONAL_DIR, entry.file)))).toBe(entry.sha256);
    expect(readExtract(name as OsmQueryName, OSM_PROVISIONAL_DIR).timestamp).toBe(entry.timestamp);
  }
  expect(existsSync(join(OSM_PROVISIONAL_DIR, 'README.md'))).toBe(true);
  const real = JSON.parse(readFileSync(join(OSM_DIR, 'manifest.json'), 'utf8')) as { queries: Record<string, { timestamp: string }> };
  expect(extractChoice()).toEqual({ kind: 'frozen', dir: OSM_DIR, missing: [],
    timestamps: Object.fromEntries(QUERY_NAMES.map((n) => [n, real.queries[n].timestamp])) });
});

test('a bake refuses an incomplete or missing real extract instead of falling back to the provisional one', () => {
  const real = join(DIR, 'real');
  mkdirSync(real, { recursive: true });
  // No manifest at all: the provisional folder next to it is not a way out.
  expect(() => extractChoice(real)).toThrow(/no frozen OpenStreetMap extract.*npm run bake:probe/);
  // A manifest that lacks queries.
  const entry = (n: OsmQueryName) => ({ file: `${n}.json.gz`, query: QUERIES[n], timestamp: '2026-07-24T11:04:51Z', bytes: 1, sha256: '0' });
  writeFileSync(join(real, 'manifest.json'), JSON.stringify({ server: '', bbox: '', queries: { pistes: entry('pistes') } }));
  expect(() => extractChoice(real)).toThrow(/incomplete.*missing nordic, aerialways.*npm run bake:probe/);
  // A complete one is chosen as it is.
  writeFileSync(join(real, 'manifest.json'), JSON.stringify({ server: '', bbox: '', queries: Object.fromEntries(QUERY_NAMES.map((n) => [n, entry(n)])) }));
  expect(extractChoice(real)).toEqual({ kind: 'frozen', dir: real, missing: [],
    timestamps: Object.fromEntries(QUERY_NAMES.map((n) => [n, '2026-07-24T11:04:51Z'])) });
});
