import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { readExtract, type OsmElement, type OsmQueryName } from '../../tools/bake/lib/osm';
import { QUERIES } from '../../tools/bake/osmQueries';

const SOURCES = resolve(import.meta.dirname, '../../tools/bake/sources');
const REPORTS = resolve(import.meta.dirname, '../../tools/bake/reports');
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

const NAMES: OsmQueryName[] = ['pistes', 'nordic', 'aerialways', 'aerialwayNodes', 'railways', 'roads', 'huts',
  'forest', 'water', 'waterways', 'parking', 'peaks', 'places', 'buildingCount'];

// The freeze needs the Overpass mirror, which was down when this task was done (see task-2-report.md). Until
// `npm run bake:probe` has frozen the extract, these tests are reported as skipped; afterwards they always run.
const FROZEN = existsSync(join(SOURCES, 'osm/manifest.json'));

describe.skipIf(!FROZEN)('frozen OpenStreetMap extract', () => {
  interface ManifestEntry { file: string; query: string; timestamp: string; bytes: number; sha256: string }

  test('extract is frozen', () => {
    const manifest = readJson<{ server: string; queries: Record<string, ManifestEntry> }>(join(SOURCES, 'osm/manifest.json'));
    expect(Object.keys(manifest.queries).sort()).toEqual([...NAMES].sort());
    for (const name of NAMES) {
      const entry = manifest.queries[name];
      expect(entry.query).toBe(QUERIES[name]);
      expect(entry.query.startsWith('[out:json][timeout:300][bbox:47.353,10.931,47.593,11.217];')).toBe(true);
      expect(entry.timestamp.startsWith('2026-')).toBe(true);
      expect(entry.file).toBe(`${name}.json.gz`);
      const path = join(SOURCES, 'osm', entry.file);
      expect(statSync(path).size).toBe(entry.bytes);
      expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(entry.sha256);
      expect(readExtract(name).timestamp).toBe(entry.timestamp);
    }
  });

  const ways = (es: OsmElement[]): number => es.filter((e) => e.type === 'way').length;

  test('extract has what a ski map cannot lack', () => {
    expect(ways(readExtract('pistes').elements)).toBeGreaterThanOrEqual(40);
    expect(ways(readExtract('aerialways').elements)).toBeGreaterThanOrEqual(15);
    expect(ways(readExtract('roads').elements)).toBeGreaterThanOrEqual(50);
    expect(ways(readExtract('forest').elements)).toBeGreaterThanOrEqual(100);
    expect(readExtract('aerialwayNodes').elements.length).toBeGreaterThanOrEqual(50);
    expect(readExtract('peaks').elements.length).toBeGreaterThanOrEqual(20);
    expect(readExtract('places').elements.length).toBeGreaterThanOrEqual(5);
    expect(readExtract('huts').elements.length).toBeGreaterThanOrEqual(10);
    expect(readExtract('water').elements.length).toBeGreaterThanOrEqual(5);
  });

  test('known places are in it', () => {
    const named = (name: OsmQueryName, re: RegExp, keys = ['name']): OsmElement[] =>
      readExtract(name).elements.filter((e) => keys.some((k) => re.test(e.tags[k] ?? '')));
    expect(named('aerialways', /Zugspitz/i).some((e) => e.tags.aerialway === 'cable_car')).toBe(true);
    expect(named('pistes', /Kandahar/i, ['name', 'piste:name']).length).toBeGreaterThan(0);
    expect(named('water', /^Eibsee$/).length).toBeGreaterThan(0);
    expect(named('places', /^Farchant$/).length).toBeGreaterThan(0);
    expect(named('peaks', /^Alpspitze$/).length).toBeGreaterThan(0);
  });

  const VALUE_KEYS = ['piste:difficulty', 'piste:grooming', 'piste:type', 'aerialway', 'area', 'snowmaking', 'piste:snowmaking',
    'aerialway:occupancy', 'height'];

  interface QueryReport {
    timestamp: string;
    counts: { node: number; way: number; relation: number };
    topKeys: [string, number][];
    values: Record<string, [string, number][]>;
  }

  test('probe report lists tag keys', () => {
    const report = readJson<{ queries: Record<string, QueryReport> }>(join(REPORTS, 'osm-probe.json'));
    expect(Object.keys(report.queries).sort()).toEqual([...NAMES].sort());
    for (const name of NAMES) {
      const q = report.queries[name];
      if (name === 'buildingCount') continue;
      const es = readExtract(name).elements;
      expect(q.counts).toEqual({
        node: es.filter((e) => e.type === 'node').length,
        way: es.filter((e) => e.type === 'way').length,
        relation: es.filter((e) => e.type === 'relation').length,
      });
      expect(q.topKeys.length).toBeGreaterThan(0);
      expect(q.topKeys.length).toBeLessThanOrEqual(60);
      for (let i = 1; i < q.topKeys.length; i++) expect(q.topKeys[i][1]).toBeLessThanOrEqual(q.topKeys[i - 1][1]);
      expect(Object.keys(q.values).sort()).toEqual([...VALUE_KEYS].sort());
    }
    // The difficulty and lift-type value counts add up to what the extract holds.
    const pistes = readExtract('pistes').elements;
    const total = (pairs: [string, number][]): number => pairs.reduce((s, [, n]) => s + n, 0);
    expect(total(report.queries.pistes.values['piste:difficulty'])).toBe(pistes.filter((e) => 'piste:difficulty' in e.tags).length);
    expect(total(report.queries.aerialways.values.aerialway)).toBe(readExtract('aerialways').elements.length);
    // The building count is the one number its query returns.
    expect(report.queries.buildingCount.counts.way).toBeGreaterThan(1000);
  });
});

interface SourceFile { name: string; size: number; sha256: string; url: string }

test('metalink selections', () => {
  const dgm1 = readJson<{ files: SourceFile[] }>(join(SOURCES, 'dgm1.json'));
  // Every tile touching a detail area grown by 1 km (226 in Dec 2026: 222 listed + 4 found by asking the server).
  expect(dgm1.files.length).toBeGreaterThanOrEqual(200);
  expect(dgm1.files.length).toBeLessThanOrEqual(260);
  for (const f of dgm1.files) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
  const dgm5 = readJson<{ files: SourceFile[] }>(join(SOURCES, 'dgm5.json'));
  expect(dgm5.files.length).toBeGreaterThanOrEqual(400);
  const lod2 = readJson<{ files: SourceFile[]; tileKm: number }>(join(SOURCES, 'lod2.json'));
  expect(lod2.files.length).toBeGreaterThanOrEqual(100);
  expect([1, 2]).toContain(lod2.tileKm);
  for (const src of [dgm1, dgm5, lod2]) {
    for (const f of src.files) {
      expect(f.size).toBeGreaterThan(0);
      expect(f.url).toMatch(/^https:\/\/download1\.bayernwolke\.de\//);
    }
  }
  const copernicus = readJson<{ files: { name: string; url: string; size: number; lastModified: string }[] }>(join(SOURCES, 'copernicus.json'));
  expect(copernicus.files.map((f) => f.size)).toEqual([41739228, 41548999]);
});

test('LoD2 probe found buildings with walls and roofs', () => {
  const p = readJson<{ counts: Record<string, number>; srsName: string[] }>(join(REPORTS, 'lod2-probe.json'));
  expect(p.counts.Building).toBeGreaterThan(0);
  expect(p.counts.RoofSurface).toBeGreaterThan(0);
  expect(p.counts.WallSurface).toBeGreaterThan(0);
  // The brief expected "25832" in the name. The Bavarian tiles carry the AdV URN instead,
  // "urn:adv:crs:ETRS89_UTM32*DE_DHHN2016_NH": ETRS89 / UTM 32N (EPSG:25832) with DHHN2016 heights. Either form passes.
  expect(p.srsName.some((s) => s.includes('25832') || s.includes('ETRS89_UTM32'))).toBe(true);
});
