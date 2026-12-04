import { expect, test } from 'vitest';
import { fromUtm, toUtm } from '../../tools/bake/lib/utm';
import { MAP_BOX, detailAreaAt, insideMap, latLonToWorld, utmToWorld, worldToUtm } from '../../tools/bake/lib/world';

// Reference values cross-checked against an independent series to 0.5 mm.
test('central meridian', () => {
  const p = toUtm(0, 9);
  expect(p.E).toBeCloseTo(500000, 3);
  expect(p.N).toBeCloseTo(0, 3);
});

test('Zugspitze', () => {
  const p = toUtm(47.42112, 10.98526);
  expect(p.E).toBeCloseTo(649738.053, 2);
  expect(p.N).toBeCloseTo(5253873.946, 2);
});

test('Alpspitze', () => {
  const p = toUtm(47.4294, 11.0481);
  expect(p.E).toBeCloseTo(654453.357, 2);
  expect(p.N).toBeCloseTo(5254916.981, 2);
});

test('Farchant', () => {
  const p = toUtm(47.5297, 11.1117);
  expect(p.E).toBeCloseTo(658946.526, 2);
  expect(p.N).toBeCloseTo(5266191.521, 2);
});

test('inverse of the DGM1 Alpspitze summit', () => {
  const g = fromUtm(654418.5, 5254909.5);
  expect(g.lat).toBeCloseTo(47.42934, 5);
  expect(g.lon).toBeCloseTo(11.04764, 5);
});

/** mulberry32: small seeded generator, uniform in [0, 1). */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('round trip', () => {
  const rand = seeded(20261205);
  let worstDeg = 0;
  let worstM = 0;
  for (let i = 0; i < 10_000; i++) {
    const E = MAP_BOX.west + rand() * (MAP_BOX.east - MAP_BOX.west);
    const N = MAP_BOX.south + rand() * (MAP_BOX.north - MAP_BOX.south);
    const g = fromUtm(E, N);
    const u = toUtm(g.lat, g.lon);
    worstM = Math.max(worstM, Math.abs(u.E - E), Math.abs(u.N - N));
    const back = fromUtm(u.E, u.N);
    worstDeg = Math.max(worstDeg, Math.abs(back.lat - g.lat), Math.abs(back.lon - g.lon));
  }
  expect(worstDeg).toBeLessThan(1e-9);
  expect(worstM).toBeLessThan(1e-6);
});

test('world frame', () => {
  expect(utmToWorld(646000, 5272600)).toEqual({ x: -10240, z: -12800 });
  expect(utmToWorld(666480, 5247000)).toEqual({ x: 10240, z: 12800 });
  expect(worldToUtm(-10240, -12800)).toEqual({ E: 646000, N: 5272600 });
  expect(insideMap(10240, -12800)).toBe(true);
  expect(insideMap(10240.1, 0)).toBe(false);
  expect(insideMap(0, -12800.1)).toBe(false);
  const alpspitze = utmToWorld(654453, 5254917);
  expect(detailAreaAt(alpspitze.x, alpspitze.z)).toBe('classic');
  const zugspitze = latLonToWorld(47.42112, 10.98526);
  expect(detailAreaAt(zugspitze.x, zugspitze.z)).toBe('zugspitze');
  const farchant = latLonToWorld(47.5297, 11.1117);
  expect(detailAreaAt(farchant.x, farchant.z)).toBe('farchant');
  const kramer = latLonToWorld(47.5005, 11.039);
  expect(detailAreaAt(kramer.x, kramer.z)).toBeNull();
  expect(detailAreaAt(20000, 0)).toBeNull();
});
