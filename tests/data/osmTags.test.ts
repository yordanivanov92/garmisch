// The frozen OpenStreetMap extract keeps only the tag keys the bake reads (tools/bake/lib/osm.ts OSM_TAG_KEYS): the
// freezing step drops the rest, and no frozen file under tools/bake/sources/ carries any other key, contact details and
// addresses above all (the repository is public).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { expect, test } from 'vitest';
import { OSM_TAG_KEYS, freezeTags, type OverpassAnswer } from '../../tools/bake/lib/osm';
import { frozenAnswer } from '../../tools/bake/probe';

const SOURCES = resolve(import.meta.dirname, '../../tools/bake/sources');
const PERSONAL = /phone|email|fax|contact:|operator:tenant|addr:/;

const hut = {
  type: 'node' as const, id: 7, lat: 47.4, lon: 11.0,
  tags: { name: 'Kreuzeckhaus', ele: '1652', tourism: 'alpine_hut', phone: '+49 1', email: 'a@b.c', 'contact:phone': '+49 2',
    'operator:tenant': 'A. Person', 'addr:street': 'Weg', website: 'https://example.org', operator: 'Verein' },
};

test('freezing keeps the tags the bake reads and drops contact details, addresses and tenants', () => {
  const answer: OverpassAnswer = { osm3s: { timestamp_osm_base: '2026-05-31T00:00:00Z' }, elements: [hut, { type: 'way', id: 8, tags: { highway: 'primary' } }] };
  const trimmed = freezeTags(answer);
  expect(trimmed.elements[0]).toEqual({ type: 'node', id: 7, lat: 47.4, lon: 11.0, tags: { name: 'Kreuzeckhaus', ele: '1652', tourism: 'alpine_hut' } });
  expect(trimmed.elements[1].tags).toEqual({ highway: 'primary' });
  expect(trimmed.osm3s).toEqual(answer.osm3s);
  expect(answer.elements[0].tags.phone).toBe('+49 1');   // the input is not changed
  // The freezing step itself (probe.ts frozenAnswer, used by the real and the provisional freeze) applies it.
  const { gz } = frozenAnswer('huts', answer, 'q');
  const frozen = JSON.parse(gunzipSync(gz).toString('utf8')) as OverpassAnswer;
  expect(frozen.elements[0].tags).toEqual({ ele: '1652', name: 'Kreuzeckhaus', tourism: 'alpine_hut' });
  expect([...OSM_TAG_KEYS].sort()).toEqual(OSM_TAG_KEYS);
  expect(OSM_TAG_KEYS.filter((k) => PERSONAL.test(k))).toEqual([]);
});

/** Every .json.gz file under a folder, recursively. */
function frozenFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    const path = join(dir, f);
    return statSync(path).isDirectory() ? frozenFiles(path) : f.endsWith('.json.gz') ? [path] : [];
  });
}

test('no frozen file carries a tag key the bake does not read', () => {
  const files = frozenFiles(SOURCES);
  expect(files.length).toBeGreaterThan(0);
  const keep = new Set(OSM_TAG_KEYS);
  const extra: string[] = [];
  const personal: string[] = [];
  for (const path of files) {
    const answer = JSON.parse(gunzipSync(readFileSync(path)).toString('utf8')) as OverpassAnswer;
    const keys = new Set(answer.elements.flatMap((e) => Object.keys(e.tags ?? {})));
    for (const k of keys) {
      if (!keep.has(k)) extra.push(`${path.slice(SOURCES.length + 1)}: ${k}`);
      if (PERSONAL.test(k)) personal.push(`${path.slice(SOURCES.length + 1)}: ${k}`);
    }
  }
  expect(personal).toEqual([]);
  expect(extra).toEqual([]);
});
