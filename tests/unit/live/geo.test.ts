import { describe, expect, test } from 'vitest';
import { lonLatToRadar, lonLatToWorld, radarToLonLat, worldToLonLat } from '../../../src/live/geo';

/** Small seeded generator (mulberry32) so the random checks are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('live geo', () => {
  test('radar grid matches the published pairs', () => {
    const pairs = [
      { lon: 10.87217, lat: 47.64553, col: 613.5, row: 995.5 },
      { lon: 11.075, lat: 47.475, col: 630.23, row: 1015.57 },
    ];
    for (const p of pairs) {
      const g = lonLatToRadar(p.lon, p.lat);
      expect(Math.abs(g.col - p.col)).toBeLessThan(0.02);
      expect(Math.abs(g.row - p.row)).toBeLessThan(0.02);
      const back = radarToLonLat(g.col, g.row);
      expect(Math.abs(back.lonDeg - p.lon)).toBeLessThan(1e-5);
      expect(Math.abs(back.latDeg - p.lat)).toBeLessThan(1e-5);
    }
  });

  test('UTM round trip and reference points', () => {
    // Produced once with the data track's independent converter, toUtm() in tools/bake/lib/utm.ts of the
    // /home/user/garmisch-data worktree (Krüger series to sixth order, GRS80), printed to 0.1 mm.
    const refs = [
      { lon: 10.93, lat: 47.36, E: 645738.6586, N: 5246976.8549 },
      { lon: 11.2, lat: 47.59, E: 665402.5596, N: 5273077.2074 },
      { lon: 10.95, lat: 47.55, E: 646719.2147, N: 5268129.1475 },
      { lon: 11.18, lat: 47.38, E: 664553.7781, N: 5249697.6764 },
      { lon: 11.075, lat: 47.475, E: 656346.6299, N: 5260038.2402 },
    ];
    for (const r of refs) {
      const w = lonLatToWorld(r.lon, r.lat);
      expect(Math.abs(w.x + 656240 - r.E)).toBeLessThan(0.01);
      expect(Math.abs(5259800 - w.z - r.N)).toBeLessThan(0.01);
    }
    const rand = rng(1);
    for (let i = 0; i < 200; i++) {
      const lon = 10.8 + 0.5 * rand();
      const lat = 47.3 + 0.4 * rand();
      const w = lonLatToWorld(lon, lat);
      const back = worldToLonLat(w.x, w.z);
      const again = lonLatToWorld(back.lonDeg, back.latDeg);
      expect(Math.hypot(again.x - w.x, again.z - w.z)).toBeLessThan(0.001);
      // 1 mm is about 1e-8 degrees here.
      expect(Math.abs(back.lonDeg - lon)).toBeLessThan(2e-8);
      expect(Math.abs(back.latDeg - lat)).toBeLessThan(2e-8);
    }
  });
});
