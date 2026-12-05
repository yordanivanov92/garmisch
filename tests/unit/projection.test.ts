import { expect, test } from 'vitest';
import { Projection } from '../../src/geo/projection';
import { fromUtm, toUtm } from '../../src/geo/utm';
import { meta } from './terrain';

const p = new Projection(meta);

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

test('UTM reference points', () => {
  const u = toUtm(47.42112, 10.98526);
  expect(Math.abs(u.E - 649738.053)).toBeLessThan(0.01);
  expect(Math.abs(u.N - 5253873.946)).toBeLessThan(0.01);
  const w = p.toWorld(47.42112, 10.98526);
  expect(Math.abs(w.x - -6501.947)).toBeLessThan(0.01);
  expect(Math.abs(w.z - 5926.054)).toBeLessThan(0.01);
});

test('corners', () => {
  const g = p.toLatLon(-10240, -12800);
  const u = toUtm(g.lat, g.lon);
  expect(Math.abs(u.E - 646000)).toBeLessThan(0.01);
  expect(Math.abs(u.N - 5272600)).toBeLessThan(0.01);
  expect(p.sizeX).toBe(20480);
  expect(p.sizeZ).toBe(25600);
});

test('round trip and axes', () => {
  const rand = seeded(20261205);
  let worst = 0;
  for (let i = 0; i < 10_000; i++) {
    const x = (rand() - 0.5) * p.sizeX;
    const z = (rand() - 0.5) * p.sizeZ;
    const g = p.toLatLon(x, z);
    const w = p.toWorld(g.lat, g.lon);
    worst = Math.max(worst, Math.abs(w.x - x), Math.abs(w.z - z));
  }
  expect(worst).toBeLessThan(1e-6);
  // North is -z, east is +x.
  expect(p.toWorld(47.55, 11.0).z).toBeLessThan(p.toWorld(47.40, 11.0).z);
  expect(p.toWorld(47.5, 11.15).x).toBeGreaterThan(p.toWorld(47.5, 11.0).x);
  // UTM easting moves x only, northing moves z only.
  const east = fromUtm(meta.originE + 1000, meta.originN);
  const north = fromUtm(meta.originE, meta.originN + 1000);
  expect(p.toWorld(east.lat, east.lon).x).toBeCloseTo(1000, 6);
  expect(p.toWorld(east.lat, east.lon).z).toBeCloseTo(0, 6);
  expect(p.toWorld(north.lat, north.lon).x).toBeCloseTo(0, 6);
  expect(p.toWorld(north.lat, north.lon).z).toBeCloseTo(-1000, 6);
});
