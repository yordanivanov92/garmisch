import { expect, test } from 'vitest';
import { fromUtm, toUtm } from '../../src/geo/utm';

// The app's UTM 32N conversion gives the bake's reference values (tests/data/utm.test.ts).
test('reference points', () => {
  const cases: [number, number, number, number][] = [
    [0, 9, 500000, 0],
    [47.42112, 10.98526, 649738.053, 5253873.946],
    [47.4294, 11.0481, 654453.357, 5254916.981],
    [47.5297, 11.1117, 658946.526, 5266191.521],
  ];
  for (const [lat, lon, E, N] of cases) {
    const u = toUtm(lat, lon);
    expect(u.E).toBeCloseTo(E, 2);
    expect(u.N).toBeCloseTo(N, 2);
  }
});

test('inverse of the DGM1 Alpspitze summit', () => {
  const g = fromUtm(654418.5, 5254909.5);
  expect(g.lat).toBeCloseTo(47.42934, 5);
  expect(g.lon).toBeCloseTo(11.04764, 5);
});
