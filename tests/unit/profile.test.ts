import { describe, expect, test } from 'vitest';
import type { Lift } from '../../src/data/formats';
import { cableY } from '../../src/lifts/cable';
import { forEachCarrier, HANGER, type CarrierKind } from '../../src/lifts/carriers';
import { carrierModel, carrierVariant, CARRIER_VARIANTS, modelBounds } from '../../src/lifts/models';
import { bendAt, carrierDeficit, drawnLift, drawnSteps, MAX_STATION_BEND_DEG, STEP_READS, type CarrierShape } from '../../src/lifts/profile';
import { clippedEnds, housesOf } from '../../src/lifts/stations';
import { realMap } from './liftAudit';
import { lift } from './lifts';

// The heights the view draws (profile.ts): a span whose default pylons hang its cabins into the ground is raised; a
// rope breaking sharply at the support next to a station (default heights) is corrected; heights the map gives stay.

const CABINS: CarrierShape[] = CARRIER_VARIANTS.filter((v) => v.startsWith('cabin-'))
  .map((v) => ({ kind: 'cabin' as const, hanger: HANGER.cabin, box: modelBounds(carrierModel(v, HANGER.cabin)) }));

/** The ground along a lift's supports, straight between them, plus a bump (centre z, half width, height). */
function groundOf(l: Lift, bump?: [number, number, number]) {
  const s = l.supports;
  return (_x: number, z: number): number => {
    let g = s[0].groundY;
    for (let i = 1; i < s.length; i++) {
      const lo = Math.min(s[i - 1].z, s[i].z);
      const hi = Math.max(s[i - 1].z, s[i].z);
      if (z >= lo && z <= hi) g = s[i - 1].groundY + ((s[i].groundY - s[i - 1].groundY) * (z - s[i - 1].z)) / (s[i].z - s[i - 1].z);
    }
    if (z < s[s.length - 1].z) g = s[s.length - 1].groundY;
    if (bump) g += bump[2] * Math.max(0, 1 - Math.abs(z - bump[0]) / bump[1]);
    return g;
  };
}

/** The worst a cabin comes too near the ground anywhere on the line but the last 10 m at a station, m (≤ 0: clear). */
function worstDeficit(l: Lift, ground: (x: number, z: number) => number): number {
  const deficit = carrierDeficit(CABINS, ground);
  const s = l.supports;
  let worst = -Infinity;
  for (let i = 1; i < s.length; i++) {
    const a = s[i - 1];
    const b = s[i];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    const yaw = Math.atan2(b.x - a.x, b.z - a.z);
    for (let d = 0; d <= len; d += 1) {
      if ((i === 1 && d < 10) || (i === s.length - 1 && d > len - 10)) continue;
      const t = d / len;
      worst = Math.max(worst, deficit(a.x + (b.x - a.x) * t, cableY(l.type, a, b, t), a.z + (b.z - a.z) * t, yaw));
    }
  }
  return worst;
}

describe('the heights as drawn', () => {
  // A gondola over a knoll between its default pylons: its cabins would scrape it.
  const DIP = lift('gondola', [[0, 0, 1000, 8], [0, -250, 1050, 18], [0, -500, 1100, 18], [0, -750, 1150, 8]]);
  const knoll = groundOf(DIP, [-375, 60, 14]);

  test('a span whose cabins come too near the ground is raised until they clear it', () => {
    expect(worstDeficit(DIP, knoll)).toBeGreaterThan(0);
    const { lift: drawn } = drawnLift(DIP, [null, null], knoll, CABINS);
    expect(worstDeficit(drawn, knoll)).toBeLessThanOrEqual(1e-6);
    // Raised, never lowered or buried: the knoll's pylons go up.
    for (let i = 0; i < DIP.supports.length; i++) expect(drawn.supports[i].topY).toBeGreaterThanOrEqual(DIP.supports[i].topY - 1e-6);
    expect(Math.max(drawn.supports[2].topY - DIP.supports[2].topY, drawn.supports[3].topY - DIP.supports[3].topY)).toBeGreaterThan(0);
  });

  // A gondola whose first default pylon stands on a steep slope near its bottom station: the rope breaks there.
  const STEEP = lift('gondola', [[0, 0, 1000, 8], [0, -80, 1030, 18], [0, -400, 1060, 18], [0, -800, 1100, 8]]);
  const slope = groundOf(STEEP);

  test('a rope breaking by more than 20° at the support next to a station is corrected on default heights', () => {
    expect(bendAt(STEEP, 1)).toBeGreaterThan(25);
    const { lift: drawn } = drawnLift(STEEP, [null, null], slope, CABINS);
    expect(bendAt(drawn, 1)).toBeLessThanOrEqual(MAX_STATION_BEND_DEG + 1e-6);
    expect(bendAt(drawn, 2)).toBeLessThanOrEqual(Math.max(25, bendAt(STEEP, 2)) + 1e-6);
    expect(worstDeficit(drawn, slope)).toBeLessThanOrEqual(1e-6);
  });

  test('heights the map gives are kept, bend and all', () => {
    const given = lift('gondola', [[0, 0, 1000, 8.5], [0, -60, 1030, 17], [0, -400, 1060, 19], [0, -800, 1100, 9]]);
    const { lift: drawn } = drawnLift(given, [null, null], groundOf(given), CABINS);
    expect(drawn.supports.map((s) => s.topY)).toEqual(given.supports.map((s) => s.topY));
  });
});

// The fit runs in steps (drawnSteps), each a bounded piece of work, so that the view can run it in slices that never
// hold the main thread long (liftView.ts SLICE): every lift on the real map, with its stations' buildings.
describe.skipIf(realMap() === null)('the fit in steps', () => {
  test('no step reads the ground more than STEP_READS times, and every lift comes out as drawnLift makes it', () => {
    const map = realMap()!;
    let reads = 0;
    const ground = (x: number, z: number) => {
      reads++;
      return map.ground(x, z);
    };
    let most = 0;
    let mostMs = 0;
    let steps = 0;
    const t0 = performance.now();
    for (const l of map.features.lifts) {
      const houses = l.stationIds.map((id) => {
        const m = map.index.matches[id];
        return m ? housesOf(map.chunk(m.chunk).near, [m.index]).get(m.index) ?? null : null;
      });
      const kinds = new Set<CarrierKind>();
      forEachCarrier(l, 0, (_i, _x, _y, _z, _yaw, k) => kinds.add(k));
      const shapes = [...kinds].map((k) => ({ kind: k, hanger: HANGER[k], box: modelBounds(carrierModel(carrierVariant(k, l.occupancy, l.type), HANGER[k])) }));
      const edges = clippedEnds(l, map.meta);
      const gen = drawnSteps(l, houses, ground, shapes, [], edges);
      let r: IteratorResult<void, { lift: Lift }>;
      do {
        reads = 0;
        const s = performance.now();
        r = gen.next();
        mostMs = Math.max(mostMs, performance.now() - s);
        most = Math.max(most, reads);
        steps++;
      } while (!r.done);
      expect(r.value.lift.supports.map((s) => s.topY)).toEqual(drawnLift(l, houses, map.ground, shapes, [], edges).lift.supports.map((s) => s.topY));
    }
    console.log(`the fit in steps: ${steps} steps over ${map.features.lifts.length} lifts in ${(performance.now() - t0).toFixed(0)} ms; `
      + `at most ${most} reads of the ground in one, the longest ${mostMs.toFixed(1)} ms`);
    expect(most).toBeLessThanOrEqual(STEP_READS);
  }, 120_000);
});
