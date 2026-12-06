import { Matrix4, Vector3 } from 'three';
import { describe, expect, test } from 'vitest';
import type { Lift } from '../../src/data/formats';
import { supportAxis, TRACK_HALF_GAUGE } from '../../src/lifts/cable';
import { forEachCarrier, HANGER, shuttlePeriod } from '../../src/lifts/carriers';
import { carrierModel, carrierVariant, CARRIER_VARIANTS, planRadius, stationModel } from '../../src/lifts/models';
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
  // A cable runs into the wall, and no more than half a metre in.
  const deepInHouse = (x: number, z: number) => x > -7.5 && x < 7.5 && z > -5.5 && z < 9.5;

  test('its building is read from the chunk: footprint, eaves, top', () => {
    expect(shape.topY).toBeCloseTo(1007, 4);
    expect(shape.eaveY).toBeCloseTo(1004.5, 4);
    expect([...shape.box]).toEqual([-8, -6, 8, 10]);
  });

  test('a station inside its building: no wheel arc there, and no cable or carrier drawn inside the building', () => {
    expect(fits[0].inside).toBe(true);
    expect(fits[1].inside).toBe(false);
    const runs = cableRuns(drawn, fits);
    // The loop is open at the valley station: two runs or one open one, and no point of it deep inside the building.
    expect(runs.every((r) => !r.closed)).toBe(true);
    for (const r of runs) {
      for (let k = 0; k < r.points.length; k += 3) expect(deepInHouse(r.points[k], r.points[k + 2])).toBe(false);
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
    // A station whose building stands right behind its point (its face 1 m behind it): a car waiting there, half out
    // of it, is not drawn either when its reach is given.
    const behind = housesOf(house(-12, 12, 1, 25, 1000, 10, 16), [3]).get(3)!;
    const b: [StationFit, StationFit] = [fitStation(CABLE_CAR, 0, behind, 0), fitStation(CABLE_CAR, 1, null, 0)];
    expect(b[0].inside).toBe(true);
    expect(b[0].face).toBeCloseTo(-1, 5);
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

/**
 * A building of flat walls and a flat roof over a convex footprint (x, z corners in order), or several such parts (one
 * building): part 0 walls, 1 roof.
 */
function prism(parts: [number, number][][], ground: number, height: number) {
  const pos: number[] = [];
  const part: number[] = [];
  const tri = (a: number[], b: number[], c: number[], p: number) => {
    pos.push(...a, ...b, ...c);
    part.push(p, p, p);
  };
  for (const poly of parts) {
    for (let k = 0; k < poly.length; k++) {
      const [x0, z0] = poly[k];
      const [x1, z1] = poly[(k + 1) % poly.length];
      tri([x0, ground, z0], [x1, ground, z1], [x1, ground + height, z1], 0);
      tri([x0, ground, z0], [x1, ground + height, z1], [x0, ground + height, z0], 0);
    }
    for (let k = 1; k + 1 < poly.length; k++) {
      tri([poly[0][0], ground + height, poly[0][1]], [poly[k][0], ground + height, poly[k][1]], [poly[k + 1][0], ground + height, poly[k + 1][1]], 1);
    }
  }
  const n = pos.length / 3;
  return {
    position: Float32Array.from(pos), part: Uint8Array.from(part), building: new Uint16Array(n).fill(3),
    index: Uint32Array.from({ length: n }, (_, i) => i),
  };
}

/** Whether two convex polygons (x, z corners) overlap, by their separating axes. */
function overlaps(a: [number, number][], b: [number, number][]): boolean {
  for (const poly of [a, b]) {
    for (let k = 0; k < poly.length; k++) {
      const [x0, z0] = poly[k];
      const [x1, z1] = poly[(k + 1) % poly.length];
      const nx = z1 - z0;
      const nz = x0 - x1;
      const range = (p: [number, number][]) => p.map(([x, z]) => x * nx + z * nz);
      const ra = range(a);
      const rb = range(b);
      if (Math.max(...ra) <= Math.min(...rb) + 1e-9 || Math.max(...rb) <= Math.min(...ra) + 1e-9) return false;
    }
  }
  return true;
}

/** The cable runs' segments with both ends within `near` m of station end `end`: along, across of each end. */
function segmentsNear(l: Lift, end: 0 | 1, runs: { points: number[] }[], near: number) {
  const out: [number, number, number, number][] = [];
  for (const r of runs) {
    for (let k = 0; k + 5 < r.points.length; k += 3) {
      const p = frame(l, end, r.points[k], r.points[k + 2]);
      const q = frame(l, end, r.points[k + 3], r.points[k + 5]);
      if (Math.abs(p.along) < near && Math.abs(q.along) < near) out.push([p.along, p.across, q.along, q.across]);
    }
  }
  return out;
}

/** The runs' ends within `near` m of station end `end`, as along and across. */
function endsNear(l: Lift, end: 0 | 1, runs: { points: number[] }[], near: number) {
  const out: { along: number; across: number }[] = [];
  for (const r of runs) {
    for (const k of [0, r.points.length - 3]) {
      const p = frame(l, end, r.points[k], r.points[k + 2]);
      if (Math.abs(p.along) < near) out.push(p);
    }
  }
  return out;
}

describe('cables into a building', () => {
  const g = TRACK_HALF_GAUGE.gondola;
  // The gondola runs north (−z) from its valley station at the origin: along the line is −z, across it is +x.
  // A hall standing 1 m behind the station's point (its face is behind it), and a hall whose front is slanted: 2.1 m
  // into the line on the west cable's line, 0.1 m behind the point on the east one's.
  const behind = housesOf(house(-8, 8, 1, 12, 1000, 4.5, 7), [3]).get(3)!;
  const slanted = housesOf(prism([[[-8, -4], [8, 2], [8, 12], [-8, 12]]], 1000, 6), [3]).get(3)!;
  const wallAt = { behind: () => -1, slanted: (across: number) => 1 - 0.375 * across };

  for (const [name, shape] of [['behind', behind], ['slanted', slanted]] as const) {
    const fits: [StationFit, StationFit] = [fitStation(GONDOLA, 0, shape, minCableHeight(GONDOLA, DEPTH)), fitStation(GONDOLA, 1, null, 0)];
    const runs = cableRuns(fittedLift(GONDOLA, fits), fits);

    test(`no cable crosses the track at a station in its building (${name})`, () => {
      expect(fits[0].inside).toBe(true);
      // Within 8 m of the station no piece of cable goes from one side of the line to the other: the up and down
      // cables end in the building, apart.
      for (const [, c0, , c1] of segmentsNear(GONDOLA, 0, runs, 8)) expect(c0 * c1, `${c0} → ${c1}`).toBeGreaterThan(0);
      // The top station, open, keeps its wheel: there the loop goes round.
      expect(segmentsNear(GONDOLA, 1, runs, 8).some(([, c0, , c1]) => c0 * c1 < 0)).toBe(true);
    });

    test(`each cable runs into the building's wall, and no further than half a metre in (${name})`, () => {
      const ends = endsNear(GONDOLA, 0, runs, 20);
      // One end for each of the two cables, one on each side.
      expect(ends).toHaveLength(2);
      expect(ends.map((e) => Math.sign(e.across)).sort()).toEqual([-1, 1]);
      for (const e of ends) {
        expect(Math.abs(Math.abs(e.across) - g)).toBeLessThan(0.05);
        const wall = name === 'behind' ? wallAt.behind() : wallAt.slanted(e.across);
        expect(e.along, `across ${e.across.toFixed(2)}: wall at ${wall.toFixed(2)}`).toBeLessThanOrEqual(wall);
        expect(e.along).toBeGreaterThanOrEqual(wall - 0.5);
      }
    });
  }

  test('a shuttle lift\'s cables, too, run into the wall where its building stands behind its point', () => {
    const cc = housesOf(house(-12, 12, 2, 25, 1000, 10, 16), [3]).get(3)!;
    const fits: [StationFit, StationFit] = [fitStation(CABLE_CAR, 0, cc, 0), fitStation(CABLE_CAR, 1, null, 0)];
    const ends = endsNear(CABLE_CAR, 0, cableRuns(fittedLift(CABLE_CAR, fits), fits), 20);
    expect(ends).toHaveLength(2);
    for (const e of ends) {
      expect(e.along).toBeLessThanOrEqual(-2);
      expect(e.along).toBeGreaterThanOrEqual(-2.5);
    }
  });

  test('a cable whose own line misses the building still ends in its wall, turning into it, never across the track', () => {
    // A narrow station house behind the point, over the centre line and the east cable's (x −1..8) but not the west
    // one's (x −3).
    const narrow = housesOf(house(-1, 8, 1, 6, 1000, 9, 11), [3]).get(3)!;
    const fits: [StationFit, StationFit] = [fitStation(GONDOLA, 0, narrow, minCableHeight(GONDOLA, DEPTH)), fitStation(GONDOLA, 1, null, 0)];
    expect(fits[0].inside).toBe(true);
    const runs = cableRuns(fittedLift(GONDOLA, fits), fits);
    const ends = endsNear(GONDOLA, 0, runs, 20);
    expect(ends).toHaveLength(2);
    for (const e of ends) {
      // In the footprint (x −1..8, along −1..−6), and within half a metre of its wall.
      expect(e.across, `end at ${e.along.toFixed(2)}, ${e.across.toFixed(2)}`).toBeGreaterThanOrEqual(-1);
      expect(e.along).toBeLessThanOrEqual(-1);
      expect(Math.min(e.across + 1, -1 - e.along)).toBeLessThanOrEqual(0.5);
    }
    for (const [, c0, , c1] of segmentsNear(GONDOLA, 0, runs, 8)) expect(c0 * c1, `${c0} → ${c1}`).toBeGreaterThan(0);
  });
});

describe('carriers by a building', () => {
  // A chair lift running north (−z) out of its valley station's hall (x −6..6, its front 2 m into the line), and a wing
  // of the building beside the line on the east, from 1.3 m past the east cable (x 2.5) out to x 9 and 8 m into the
  // line: chairs pass right beside it.
  const CHAIR: Lift = { ...lift('chair_lift', [[0, 0, 1000, 6], [0, -200, 1050, 10], [0, -400, 1100, 10], [0, -600, 1150, 6]]), occupancy: 4 };
  const parts: [number, number][][] = [[[-6, -2], [6, -2], [6, 10], [-6, 10]], [[3.8, -8], [9, -8], [9, -2], [3.8, -2]]];
  const shape = housesOf(prism(parts, 1000, 6), [3]).get(3)!;
  const model = carrierModel(carrierVariant('chair', 4, 'chair_lift'), HANGER.chair);
  const fits: [StationFit, StationFit] = [fitStation(CHAIR, 0, shape, minCableHeight(CHAIR, 2)), fitStation(CHAIR, 1, null, 0)];
  const drawn = fittedLift(CHAIR, fits);

  test('a carrier is wholly outside a station\'s building, or not drawn', () => {
    expect(fits[0].inside).toBe(true);
    // The model's plan: its bounds in its own frame.
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < model.position.length; k += 3) {
      x0 = Math.min(x0, model.position[k]); x1 = Math.max(x1, model.position[k]);
      z0 = Math.min(z0, model.position[k + 2]); z1 = Math.max(z1, model.position[k + 2]);
    }
    const m = new Matrix4();
    const v = new Vector3();
    let shown = 0;
    let pastWing = 0;
    for (let t = 0; t < 900; t += 0.9) {
      forEachCarrier(drawn, t, (_i, x, _y, z, yaw) => {
        if (hiddenBy(fits, x, z, planRadius(model))) return;
        shown++;
        m.makeRotationY(yaw).setPosition(x, 0, z);
        const box = ([[x0, z0], [x1, z0], [x1, z1], [x0, z1]] as const).map(([px, pz]) => {
          v.set(px, 0, pz).applyMatrix4(m);
          return [v.x, v.z] as [number, number];
        });
        for (const p of parts) expect(overlaps(box, p), `a chair at (${x.toFixed(1)}, ${z.toFixed(1)}) in the building`).toBe(false);
        if (z < -8 && z > -14 && x > 0) pastWing++;
      });
    }
    expect(shown).toBeGreaterThan(100);
    // Chairs are drawn up the line once clear of the wing.
    expect(pastWing).toBeGreaterThan(0);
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
