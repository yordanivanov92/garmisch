import { describe, expect, test } from 'vitest';
import type { Lift } from '../../src/data/formats';
import { supportAxis, TRACK_HALF_GAUGE } from '../../src/lifts/cable';
import { forEachCarrier, HANGER, shuttlePeriod } from '../../src/lifts/carriers';
import { carrierModel, CARRIER_VARIANTS, stationModel } from '../../src/lifts/models';
import {
  boxesOf, cableRuns, CROWD_M, crowded, fitStation, fittedLift, hiddenBy, housesOf, minCableHeight, type StationFit,
} from '../../src/lifts/stations';
import { lift } from './lifts';

/** A gondola running straight north up a slope, 1 km long. */
const GONDOLA = lift('gondola', [[0, 0, 1000, 8], [0, -250, 1060, 18], [0, -500, 1120, 18], [0, -750, 1180, 18], [0, -1000, 1240, 8]]);
const CABLE_CAR = lift('cable_car', [[0, 0, 1000, 12], [0, -900, 1400, 40], [0, -1600, 1900, 12]]);

/**
 * A building as the chunks give it (non-indexed here): walls round [x0, x1] × [z0, z1] from the ground to the eave, and a
 * gable roof along z up to the ridge; part 0 walls, 1 roof.
 */
function house(x0: number, x1: number, z0: number, z1: number, ground: number, eave: number, ridge: number) {
  const pos: number[] = [];
  const part: number[] = [];
  const tri = (a: number[], b: number[], c: number[], p: number) => {
    pos.push(...a, ...b, ...c);
    part.push(p, p, p);
  };
  const quad = (a: number[], b: number[], c: number[], d: number[], p: number) => {
    tri(a, b, c, p);
    tri(a, c, d, p);
  };
  const g = ground;
  const e = ground + eave;
  const r = ground + ridge;
  const xm = (x0 + x1) / 2;
  quad([x0, g, z0], [x1, g, z0], [x1, e, z0], [x0, e, z0], 0);
  quad([x0, g, z1], [x1, g, z1], [x1, e, z1], [x0, e, z1], 0);
  quad([x0, g, z0], [x0, g, z1], [x0, e, z1], [x0, e, z0], 0);
  quad([x1, g, z0], [x1, g, z1], [x1, e, z1], [x1, e, z0], 0);
  tri([x0, e, z0], [x1, e, z0], [xm, r, z0], 0);
  tri([x0, e, z1], [x1, e, z1], [xm, r, z1], 0);
  quad([x0, e, z0], [xm, r, z0], [xm, r, z1], [x0, e, z1], 1);
  quad([x1, e, z0], [xm, r, z0], [xm, r, z1], [x1, e, z1], 1);
  const n = pos.length / 3;
  return {
    position: Float32Array.from(pos), part: Uint8Array.from(part), building: new Uint16Array(n).fill(3),
    index: Uint32Array.from({ length: n }, (_, i) => i),
  };
}

/** The real lifts' look at a point: along (into the line from the station) and across, for station end `end`. */
function frame(l: Lift, end: 0 | 1, x: number, z: number) {
  const i = end === 0 ? 0 : l.supports.length - 1;
  const s = l.supports[i];
  const { dx, dz } = supportAxis(l, i);
  const ux = end === 0 ? dx : -dx;
  const uz = end === 0 ? dz : -dz;
  return { along: (x - s.x) * ux + (z - s.z) * uz, across: -(x - s.x) * uz + (z - s.z) * ux };
}

const DEPTH = Math.max(...CARRIER_VARIANTS.filter((v) => v.startsWith('cabin-')).map((v) => -Math.min(...carrierModel(v, HANGER.cabin).position.filter((_, k) => k % 3 === 1))));

describe('stations with a building of their own', () => {
  // The valley station's hall: 16 m across the line, from 10 m behind the station point to 6 m into the line, eaves at
  // 4.5 m and its ridge at 7 m: lower than the gondola's cable comes in (8 m).
  const shape = housesOf(house(-8, 8, -6, 10, 1000, 4.5, 7), [3]).get(3)!;
  const fits: [StationFit, StationFit] = [fitStation(GONDOLA, 0, shape, minCableHeight(GONDOLA, DEPTH)), fitStation(GONDOLA, 1, null, 0)];
  const drawn = fittedLift(GONDOLA, fits);
  const inHouse = (x: number, z: number) => x > -8 + 1e-6 && x < 8 - 1e-6 && z > -6 + 1e-6 && z < 10 - 1e-6;

  test('its building is read from the chunk: footprint, eaves, top', () => {
    expect(shape.topY).toBeCloseTo(1007, 4);
    expect(shape.eaveY).toBeCloseTo(1004.5, 4);
    expect([...shape.box]).toEqual([-8, -6, 8, 10]);
  });

  test('a station inside its building: no wheel arc there, and no cable or carrier drawn inside the building', () => {
    expect(fits[0].inside).toBe(true);
    expect(fits[1].inside).toBe(false);
    const runs = cableRuns(drawn, fits);
    // The loop is open at the valley station: two runs or one open one, and no point of it inside the building.
    expect(runs.every((r) => !r.closed)).toBe(true);
    for (const r of runs) {
      for (let k = 0; k < r.points.length; k += 3) expect(inHouse(r.points[k], r.points[k + 2])).toBe(false);
    }
    // No point of any run lies behind the station (where the bull wheel's arc ran) ...
    let behind = 0;
    for (const r of runs) for (let k = 0; k < r.points.length; k += 3) behind = Math.min(behind, frame(GONDOLA, 0, r.points[k], r.points[k + 2]).along);
    expect(behind).toBeGreaterThanOrEqual(0);
    // ... while the open top station keeps its arc: points beyond the top station's support.
    let beyond = 0;
    for (const r of runs) for (let k = 0; k < r.points.length; k += 3) beyond = Math.min(beyond, frame(GONDOLA, 1, r.points[k], r.points[k + 2]).along);
    expect(beyond).toBeLessThan(-TRACK_HALF_GAUGE.gondola + 0.1);
    // Carriers drawn (not hidden) are never inside the building, over a whole turn of the loop.
    let shown = 0;
    let hidden = 0;
    for (let t = 0; t < 600; t += 1.7) {
      forEachCarrier(drawn, t, (_i, x, _y, z) => {
        if (hiddenBy(fits, x, z)) hidden++;
        else {
          shown++;
          expect(inHouse(x, z)).toBe(false);
        }
      });
    }
    expect(hidden).toBeGreaterThan(0);
    expect(shown).toBeGreaterThan(20 * hidden);
  });

  test('where it comes in, the cable is no higher than the building, unless the carriers would touch the ground', () => {
    // 8 m station height over a 7 m ridge: brought down to where it enters the building.
    expect(fits[0].entryY).toBeLessThanOrEqual(shape.topY);
    // The carriers still clear the ground there.
    expect(fits[0].entryY - HANGER.cabin - DEPTH).toBeGreaterThanOrEqual(GONDOLA.supports[0].groundY);
    // The drawn lift's other supports are the real ones.
    expect(drawn.supports.slice(1)).toEqual(GONDOLA.supports.slice(1));
    // A building taller than the cable leaves it where it is.
    const tall = housesOf(house(-8, 8, -6, 10, 1000, 9, 12), [3]).get(3)!;
    const fit = fitStation(GONDOLA, 0, tall, minCableHeight(GONDOLA, DEPTH));
    expect(fit.inside).toBe(true);
    expect(fittedLift(GONDOLA, [fit, fits[1]]).supports[0].topY).toBe(GONDOLA.supports[0].topY);
  });

  test('shuttling cars are hidden while they wait inside their station', () => {
    const cc = housesOf(house(-12, 12, -10, 15, 1000, 10, 16), [3]).get(3)!;
    const f: [StationFit, StationFit] = [fitStation(CABLE_CAR, 0, cc, 0), fitStation(CABLE_CAR, 1, null, 0)];
    let first: boolean | null = null;
    forEachCarrier(fittedLift(CABLE_CAR, f), 10, (i, x, _y, z) => {
      if (i === 0) first = hiddenBy(f, x, z);
    });
    expect(first).toBe(true);
    // Half a period on, the first car waits at the top, in the open.
    forEachCarrier(fittedLift(CABLE_CAR, f), shuttlePeriod(CABLE_CAR) / 2 + 10, (i, x, _y, z) => {
      if (i === 0) first = hiddenBy(f, x, z);
    });
    expect(first).toBe(false);
    // A station whose building stands right behind its point (its face at the point): a car waiting there, half out
    // of it, is not drawn either when its half-length is given.
    const behind = housesOf(house(-12, 12, 1, 25, 1000, 10, 16), [3]).get(3)!;
    const b: [StationFit, StationFit] = [fitStation(CABLE_CAR, 0, behind, 0), fitStation(CABLE_CAR, 1, null, 0)];
    expect(b[0].inside).toBe(true);
    expect(b[0].face).toBe(0);
    forEachCarrier(fittedLift(CABLE_CAR, b), 10, (i, x, _y, z) => {
      if (i === 0) first = hiddenBy(b, x, z, 3.6);
    });
    expect(first).toBe(true);
  });

  test('a station whose building stands beside it keeps its wheel, and gets a station model without a hut', () => {
    // The lift's operator hut, 6 m off to the side.
    const hut = housesOf(house(6, 10, -2, 2, 1000, 2.5, 3.5), [3]).get(3)!;
    const fit = fitStation(GONDOLA, 0, hut, 0);
    expect(fit.inside).toBe(false);
    const runs = cableRuns(GONDOLA, [fit, fitStation(GONDOLA, 1, null, 0)]);
    expect(runs).toHaveLength(1);
    expect(runs[0].closed).toBe(true);
    for (const type of ['chair_lift', 't-bar', 'drag_lift'] as const) {
      const full = stationModel(type, 6);
      const bare = stationModel(type, 6, true);
      expect(bare.triangles).toBeLessThan(full.triangles);
      // Nothing of the hut (beside the wheel, on its +x side) is left: nothing reaches 2 m past the gauge.
      const reach = (m: typeof bare) => Math.max(...m.position.filter((_, k) => k % 3 === 0));
      expect(reach(full)).toBeGreaterThan(TRACK_HALF_GAUGE[type] + 2);
      expect(reach(bare)).toBeLessThanOrEqual(TRACK_HALF_GAUGE[type] + 2);
    }
  });
});

describe('chalets and stations crowded by a building', () => {
  test('a model is not drawn where a building of the map stands within its radius and CROWD_M of it', () => {
    const boxes = boxesOf(house(30, 50, -10, 10, 1000, 6, 9));
    expect([...boxes]).toEqual([3, 30, -10, 50, 10]);
    // 24 m from the building's side, a chalet of radius 8: within 8 + 20.
    expect(crowded(6, 0, 8, boxes, CROWD_M.chalet)).toBe(true);
    // 40 m away it stands.
    expect(crowded(-10, 0, 8, boxes, CROWD_M.chalet)).toBe(false);
    // A station of radius 5, 24 m away: beyond 5 + 15.
    expect(crowded(6, 0, 5, boxes, CROWD_M.station)).toBe(false);
    expect(crowded(20, 0, 5, boxes, CROWD_M.station)).toBe(true);
  });
});
