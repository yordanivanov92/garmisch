// The ground between the ends of a yard's tracks (tools/bake/features/yard.ts) on synthetic tracks.
import { expect, test } from 'vitest';
import { yardEnds } from '../../tools/bake/features/yard';
import type { OsmElement } from '../../tools/bake/lib/osm';
import { polygonDistance } from '../../tools/bake/lib/sdf';
import { latLonToWorld } from '../../tools/bake/lib/world';

const BASE = { lat: 47.49, lon: 11.09 };
const B = latLonToWorld(BASE.lat, BASE.lon);
let node = 1;
/** A track from (x, z0) to (x, z1), metres from the base; `join`: the node it starts at. */
const track = (id: number, x: number, z0: number, z1: number, join = node++): OsmElement => ({ type: 'way', id, tags: { railway: 'rail' },
  nodes: [join, node++], geometry: [z0, z1].map((z) => ({ lat: BASE.lat - z / 111_200, lon: BASE.lon + x / (111_200 * Math.cos((BASE.lat * Math.PI) / 180)) })) });
/** Is (x, z), metres from the base, inside the ring? */
const holds = (ring: { x: number; z: number }[], x: number, z: number): boolean => polygonDistance({ x: B.x + x, z: B.z + z }, ring, []) > 0;

test('three tracks ending side by side: the ground between the ends, the short one\'s slot included', () => {
  // Joined at one switch 300 m north; the middle one ends 10 m short of the others.
  const [a, b, c] = [track(1, 0, -300, 0, 900), track(2, 9, -300, -10, 900), track(3, 18, -300, 0, 900)];
  const ends = yardEnds([a, b, c]);
  expect(ends).toHaveLength(1);
  expect(ends[0].element).toBe(a);
  const { ring } = ends[0];
  expect(ring[0]).toEqual(ring[ring.length - 1]);
  for (const x of [2, 9, 16]) for (const z of [-1, -5, -13]) expect(holds(ring, x, z), `(${x}, ${z})`).toBe(true);
  for (const [x, z] of [[9, 1.5], [-2, -5], [20, -5], [9, -40]]) expect(holds(ring, x, z), `(${x}, ${z})`).toBe(false);
});

test('it reaches across to a track running on beside the ends, not to one farther off', () => {
  const tracks = [track(1, 0, -300, 0, 901), track(2, 9, -300, -3, 901), track(3, 18, -300, 0, 901), track(4, 30, -300, 400, 902), track(5, 60, -300, 400, 903)];
  // The far ends of tracks 4 and 5 are ends of their own, one each: no yard.
  const ends = yardEnds(tracks);
  expect(ends).toHaveLength(1);
  expect(holds(ends[0].ring, 25, -2)).toBe(true);
  expect(holds(ends[0].ring, 35, -2)).toBe(false);
});

test('two buffer stops, or ends far apart, are no yard; a track that runs on in another way has no end there', () => {
  expect(yardEnds([track(1, 0, -300, 0, 904), track(2, 9, -300, 0, 904)])).toEqual([]);
  expect(yardEnds([track(1, 0, -300, 0, 905), track(2, 40, -300, 0, 905), track(3, 80, -300, 0, 905)])).toEqual([]);
  const a = track(1, 0, -300, 0, 906);
  expect(yardEnds([a, track(4, 0, 0, 400, a.nodes![1]), track(2, 9, -300, 0, 906), track(3, 18, -300, 0, 906)])).toEqual([]);
});
