import { expect, test } from 'vitest';
import { Projection, type MapMeta } from '../../src/geo/projection';

const meta: MapMeta = { W: 1536, H: 1792, lonW: 10.9423828125, lonE: 11.2060546875,
  latN: 47.576525713746214, latS: 47.36859434521338, mPerPx: 12.916173131535267,
  minElev: 640, maxElev: 2954, source: 't' };

test('corners and centre', () => {
  const p = new Projection(meta);
  expect(p.sizeX).toBeCloseTo(1536 * meta.mPerPx, 6);
  expect(p.sizeZ).toBeCloseTo(1792 * meta.mPerPx, 6);
  const nw = p.toWorld(meta.latN, meta.lonW);
  expect(nw.x).toBeCloseTo(-p.sizeX / 2, 3); expect(nw.z).toBeCloseTo(-p.sizeZ / 2, 3);
  const se = p.toWorld(meta.latS, meta.lonE);
  expect(se.x).toBeCloseTo(p.sizeX / 2, 3); expect(se.z).toBeCloseTo(p.sizeZ / 2, 3);
  const c = p.toLatLon(0, 0);
  expect(c.lon).toBeCloseTo((meta.lonW + meta.lonE) / 2, 9);
  expect(c.lat).toBeLessThan(meta.latN); expect(c.lat).toBeGreaterThan(meta.latS);
});

test('round trip', () => {
  const p = new Projection(meta); const w = p.toWorld(47.4212, 10.9863); const g = p.toLatLon(w.x, w.z);
  expect(g.lat).toBeCloseTo(47.4212, 7); expect(g.lon).toBeCloseTo(10.9863, 7);
});

test('north is negative z, east is positive x', () => {
  const p = new Projection(meta);
  expect(p.toWorld(47.55, 11.0).z).toBeLessThan(p.toWorld(47.40, 11.0).z);
  expect(p.toWorld(47.5, 11.15).x).toBeGreaterThan(p.toWorld(47.5, 11.0).x);
});
