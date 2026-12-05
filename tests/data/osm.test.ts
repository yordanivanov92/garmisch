import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { checkOverpassAnswer, lineOf, linesOf, memberLines, osmId, pointOf, ringsOf, type OsmElement } from '../../tools/bake/lib/osm';
import { latLonToWorld } from '../../tools/bake/lib/world';

type P = { lat: number; lon: number };
type XZ = { x: number; z: number };

/** Twice the signed area in east / north terms: positive when the ring runs counter-clockwise seen from above. */
const areaEN = (ring: XZ[]): number => {
  let s = 0;
  for (let i = 0; i + 1 < ring.length; i++) s += ring[i].x * -ring[i + 1].z - ring[i + 1].x * -ring[i].z;
  return s;
};
const closed = (ring: XZ[]): boolean => ring.length >= 4 && ring[0].x === ring.at(-1)!.x && ring[0].z === ring.at(-1)!.z;

// A 1 km square near Garmisch, its corners clockwise from the south-west: SW, NW, NE, SE.
const SW: P = { lat: 47.49, lon: 11.09 };
const NW: P = { lat: 47.499, lon: 11.09 };
const NE: P = { lat: 47.499, lon: 11.103 };
const SE: P = { lat: 47.49, lon: 11.103 };
// A small hole inside, also clockwise.
const H = [{ lat: 47.493, lon: 11.094 }, { lat: 47.496, lon: 11.094 }, { lat: 47.496, lon: 11.098 }, { lat: 47.493, lon: 11.098 }];

test('stitches a multipolygon from two member ways and keeps the hole', () => {
  const rel: OsmElement = {
    type: 'relation', id: 42, tags: { type: 'multipolygon', landuse: 'forest' },
    members: [
      { type: 'way', ref: 1, role: 'outer', geometry: [SW, NW, NE] },
      // The second half runs the wrong way round: SW <- SE <- NE, so it must be reversed to join.
      { type: 'way', ref: 2, role: 'outer', geometry: [SW, SE, NE] },
      { type: 'way', ref: 3, role: 'inner', geometry: [...H, H[0]] },
      { type: 'node', ref: 9, role: 'label' },
    ],
  };
  const { outer, inner } = ringsOf(rel);
  expect(outer).toHaveLength(1);
  expect(inner).toHaveLength(1);
  expect(outer[0]).toHaveLength(5);
  expect(closed(outer[0])).toBe(true);
  expect(areaEN(outer[0])).toBeGreaterThan(0);          // counter-clockwise seen from above
  expect(closed(inner[0])).toBe(true);
  expect(areaEN(inner[0])).toBeLessThan(0);             // holes run the other way
  // The ring is made of the corners in world metres.
  const corners = [SW, NW, NE, SE].map((p) => latLonToWorld(p.lat, p.lon));
  for (const c of corners) expect(outer[0]).toContainEqual(c);
  // About 1 km x 1 km.
  expect(Math.abs(areaEN(outer[0])) / 2).toBeGreaterThan(0.9e6);
  expect(Math.abs(areaEN(outer[0])) / 2).toBeLessThan(1.1e6);
});

test('a closed way is one outer ring, turned counter-clockwise; an open way has none', () => {
  const way: OsmElement = { type: 'way', id: 7, tags: { natural: 'water' }, nodes: [1, 2, 3, 4, 1], geometry: [SW, NW, NE, SE, SW] };
  const { outer, inner } = ringsOf(way);
  expect(outer).toHaveLength(1);
  expect(inner).toHaveLength(0);
  expect(closed(outer[0])).toBe(true);
  expect(areaEN(outer[0])).toBeGreaterThan(0);
  const open: OsmElement = { type: 'way', id: 8, tags: {}, nodes: [1, 2, 3], geometry: [SW, NW, NE] };
  expect(ringsOf(open)).toEqual({ outer: [], inner: [] });
});

test('a member ring that cannot be closed is left out', () => {
  const rel: OsmElement = {
    type: 'relation', id: 43, tags: { type: 'multipolygon' },
    members: [
      { type: 'way', ref: 1, role: 'outer', geometry: [SW, NW, NE] },
      { type: 'way', ref: 3, role: 'inner', geometry: [...H, H[0]] },
    ],
  };
  expect(ringsOf(rel).outer).toHaveLength(0);
  expect(ringsOf(rel).inner).toHaveLength(1);
});

test('ids and world coordinates', () => {
  expect(osmId({ type: 'relation', id: 42 })).toBe('r42');
  expect(osmId({ type: 'way', id: 123 })).toBe('w123');
  expect(osmId({ type: 'node', id: 5 })).toBe('n5');
  const way: OsmElement = { type: 'way', id: 9, tags: { aerialway: 'cable_car' }, nodes: [1, 2], geometry: [SW, NE] };
  expect(lineOf(way)).toEqual([latLonToWorld(SW.lat, SW.lon), latLonToWorld(NE.lat, NE.lon)]);
  const node: OsmElement = { type: 'node', id: 1, tags: {}, lat: SW.lat, lon: SW.lon };
  expect(() => lineOf(node)).toThrow(/n1/);
});

// The page overpass.kumi.systems served (status 200 here, 500 elsewhere) while its database was missing.
const OVERPASS_ERROR_PAGE = readFileSync(resolve(import.meta.dirname, 'fixtures/overpass-error.html'), 'utf8');

test('an Overpass error page is refused with its reason', () => {
  expect(() => checkOverpassAnswer(OVERPASS_ERROR_PAGE))
    .toThrow('overpass: not a JSON answer: runtime error: open64: 2 No such file or directory /opt/osm/db//osm3s_osm_base Unix_Socket::7');
  expect(() => checkOverpassAnswer('<html><body><h1>504 Gateway Time-out</h1></body></html>')).toThrow(/not a JSON answer: 504 Gateway Time-out/);
  expect(() => checkOverpassAnswer('')).toThrow(/not a JSON answer: empty answer/);
});

test('an Overpass answer must be complete JSON with elements, a timestamp and no error remark', () => {
  const good = { version: 0.6, osm3s: { timestamp_osm_base: '2026-07-24T10:00:00Z' }, elements: [{ type: 'node', id: 1, lat: 47.5, lon: 11.1 }] };
  expect(checkOverpassAnswer(JSON.stringify(good)).elements).toHaveLength(1);
  expect(() => checkOverpassAnswer(JSON.stringify(good).slice(0, 60))).toThrow(/not complete JSON/);
  expect(() => checkOverpassAnswer(JSON.stringify({ ...good, elements: undefined }))).toThrow(/no elements array/);
  expect(() => checkOverpassAnswer(JSON.stringify({ ...good, remark: 'runtime error: Query timed out in "query" at line 1 after 301 seconds.' })))
    .toThrow(/Query timed out/);
  expect(() => checkOverpassAnswer(JSON.stringify({ ...good, osm3s: {} }))).toThrow(/no data timestamp/);
});

// Overpass answers can carry holes: a relation member without geometry (outside the query's reach), a null point in a
// way's geometry (a node it could not place), an element without coordinates. The helpers must not crash on them.
describe('incomplete geometry', () => {
  const NULL = null as unknown as P;

  test('a null point splits a line; pieces shorter than two points vanish', () => {
    const way: OsmElement = { type: 'way', id: 11, tags: {}, nodes: [1, 2, 3, 4, 5], geometry: [SW, NW, NULL, NE, SE] };
    const pieces = linesOf(way);
    expect(pieces).toEqual([[SW, NW].map((p) => latLonToWorld(p.lat, p.lon)), [NE, SE].map((p) => latLonToWorld(p.lat, p.lon))]);
    expect(linesOf({ ...way, geometry: [SW, NULL, NE] })).toEqual([]);
    expect(linesOf({ ...way, geometry: undefined })).toEqual([]);
    expect(() => lineOf(way)).toThrow(/w11.*null point/);
  });

  test('relation lines: members without geometry and non-way members are skipped', () => {
    const rel: OsmElement = {
      type: 'relation', id: 12, tags: { type: 'route' },
      members: [
        { type: 'way', ref: 1, role: '', geometry: [SW, NW] },
        { type: 'way', ref: 2, role: '' },
        { type: 'node', ref: 3, role: 'label' },
        { type: 'way', ref: 4, role: '', geometry: [NE, NULL, SE, SW] },
      ],
    };
    expect(linesOf(rel)).toHaveLength(2);
    expect(linesOf(rel)[1]).toEqual([SE, SW].map((p) => latLonToWorld(p.lat, p.lon)));
    expect(memberLines(rel).map((m) => m.ref)).toEqual([1, 4]);
  });

  test('a closed way with a null point gives no ring; a multipolygon member with one cannot close', () => {
    const way: OsmElement = { type: 'way', id: 13, tags: {}, nodes: [1, 2, 3, 4, 1], geometry: [SW, NW, NULL, SE, SW] };
    expect(ringsOf(way)).toEqual({ outer: [], inner: [] });
    const rel: OsmElement = {
      type: 'relation', id: 14, tags: { type: 'multipolygon' },
      members: [
        { type: 'way', ref: 1, role: 'outer', geometry: [SW, NW, NULL, NE] },
        { type: 'way', ref: 2, role: 'outer', geometry: [SW, SE, NE] },
        { type: 'way', ref: 3, role: 'outer' },
      ],
    };
    expect(ringsOf(rel)).toEqual({ outer: [], inner: [] });
  });

  test('the point of a node or a centre; null without coordinates', () => {
    expect(pointOf({ type: 'node', id: 1, tags: {}, lat: SW.lat, lon: SW.lon })).toEqual(latLonToWorld(SW.lat, SW.lon));
    expect(pointOf({ type: 'way', id: 2, tags: {}, center: NE })).toEqual(latLonToWorld(NE.lat, NE.lon));
    expect(pointOf({ type: 'node', id: 3, tags: {} })).toBeNull();
    expect(pointOf({ type: 'way', id: 4, tags: {}, center: NULL })).toBeNull();
  });
});
