import { describe, expect, test } from 'vitest';
import type { Lift } from '../../src/data/formats';
import { cableLine, supportAxis, TRACK_HALF_GAUGE } from '../../src/lifts/cable';
import { forEachCarrier, HANGER, shuttlePeriod } from '../../src/lifts/carriers';
import { carrierModel, carrierVariant, CARRIER_VARIANTS, MODEL_CAPS, modelBounds, stationModel } from '../../src/lifts/models';
import {
  boxesOf, cableRuns, CROWD_M, crowded, fitStation, fittedLift, hiddenBy, housesOf, inBuilding, INTO_M, MAX_TURN_DEG,
  minCableHeight, roofAt, stationDrawn, type StationFit,
} from '../../src/lifts/stations';
import { lift } from './lifts';

/** A gondola running straight north up a slope, 1 km long. */
const GONDOLA = lift('gondola', [[0, 0, 1000, 8], [0, -250, 1060, 18], [0, -500, 1120, 18], [0, -750, 1180, 18], [0, -1000, 1240, 8]]);
const CABLE_CAR = lift('cable_car', [[0, 0, 1000, 12], [0, -900, 1400, 40], [0, -1600, 1900, 12]]);

/**
 * A building as the chunks give it (non-indexed here): walls round [x0, x1] × [z0, z1] from the ground to the eave, and a
 * gable roof along z up to the ridge; part 0 walls, 1 roof. Its triangles face out (counter-clockwise seen from outside),
 * as the bake writes them: open underneath, its walls standing on the ground.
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
  quad([x0, e, z1], [xm, r, z1], [xm, r, z0], [x0, e, z0], 1);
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

/**
 * A building's volume, as the test sees it: an axis-aligned footprint [x0, x1] × [z0, z1] standing from the ground up
 * to `roof(x, z)`.
 */
interface Block { x0: number; x1: number; z0: number; z1: number; roof: (x: number, z: number) => number; under?: number }

const gable = (x0: number, x1: number, z0: number, z1: number, ground: number, eave: number, ridge: number): Block => ({
  x0, x1, z0, z1, roof: (x) => ground + eave + ((ridge - eave) * (1 - Math.abs(x - (x0 + x1) / 2) / ((x1 - x0) / 2))),
});
const flat = (x0: number, x1: number, z0: number, z1: number, top: number): Block => ({ x0, x1, z0, z1, roof: () => top });

const inBlock = (b: Block, x: number, y: number, z: number) =>
  x > b.x0 && x < b.x1 && z > b.z0 && z < b.z1 && y < b.roof(x, z) && y > (b.under ?? -Infinity);

/** Whether a model (bounds) at (x, y, z) turned by yaw reaches into a block: its plan sampled every 0.1 m, shrunk by `in`. */
function boxInBlock(b: Block, box: ArrayLike<number>, x: number, y: number, z: number, yaw: number, shrink: number): boolean {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  for (let lx = box[0] + shrink; lx <= box[3] - shrink + 1e-9; lx += 0.1) {
    for (let lz = box[2] + shrink; lz <= box[5] - shrink + 1e-9; lz += 0.1) {
      // Its bottom and its top: a block with an underside can have a box under it, or reaching up into it.
      for (const h of [box[1] + 0.05, box[4] - 0.05]) if (inBlock(b, x + lx * c + lz * s, y + h, z - lx * s + lz * c)) return true;
    }
  }
  return false;
}

/** The runs' ends within `near` m of the lift's station end `end` (its map point). */
function endsNear(l: Lift, end: 0 | 1, runs: { points: number[] }[], near: number) {
  const s = l.supports[end === 0 ? 0 : l.supports.length - 1];
  const out: { x: number; y: number; z: number; prev: number[] }[] = [];
  for (const r of runs) {
    const p = r.points;
    for (const [k, j] of [[0, 3], [p.length - 3, p.length - 6]]) {
      if (Math.hypot(p[k] - s.x, p[k + 2] - s.z) < near) out.push({ x: p[k], y: p[k + 1], z: p[k + 2], prev: [p[j], p[j + 1], p[j + 2]] });
    }
  }
  return out;
}

/** Distance from a point to the polyline. */
function toLine(p: number[], line: number[]): number {
  let best = Infinity;
  for (let k = 0; k + 5 < line.length; k += 3) {
    const a = [line[k], line[k + 1], line[k + 2]];
    const d = [line[k + 3] - a[0], line[k + 4] - a[1], line[k + 5] - a[2]];
    const l = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
    const t = l > 0 ? Math.min(1, Math.max(0, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1] + (p[2] - a[2]) * d[2]) / l)) : 0;
    best = Math.min(best, Math.hypot(p[0] - a[0] - t * d[0], p[1] - a[1] - t * d[1], p[2] - a[2] - t * d[2]));
  }
  return best;
}

/**
 * The rule at one station end in its building: each rope ends in the building, on its own line (the drawn lift's whole
 * rope, uncut), having just come in (the rope INTO_M + 5 cm back from its end is outside); no piece of rope near it
 * crosses the track; its last span turns by no more than MAX_TURN_DEG.
 */
function expectRopesIntoBuilding(l: Lift, end: 0 | 1, fits: StationFit[], b: Block, ropes = 2) {
  const fit = fits[end];
  expect(fit.inside).toBe(true);
  expect(fit.turn).toBeLessThanOrEqual(MAX_TURN_DEG);
  const drawn = fittedLift(l, fits);
  const runs = cableRuns(drawn, fits);
  const ends = endsNear(l, end, runs, 60);
  expect(ends).toHaveLength(ropes);
  const whole = [cableLine(drawn, 1), cableLine(drawn, -1)];
  for (const e of ends) {
    expect(inBlock(b, e.x, e.y, e.z), `end at ${e.x.toFixed(2)}, ${e.y.toFixed(2)}, ${e.z.toFixed(2)}`).toBe(true);
    expect(Math.min(...whole.map((w) => toLine([e.x, e.y, e.z], w)))).toBeLessThan(1e-3);
    const d = [e.prev[0] - e.x, e.prev[1] - e.y, e.prev[2] - e.z];
    const n = Math.hypot(d[0], d[1], d[2]);
    const back = INTO_M + 0.05;
    expect(inBlock(b, e.x + (d[0] * back) / n, e.y + (d[1] * back) / n, e.z + (d[2] * back) / n)).toBe(false);
  }
  // Within 12 m of the station's drawn point no piece of rope goes from one side of the line to the other.
  const across = (x: number, z: number) => -(x - fit.x) * fit.uz + (z - fit.z) * fit.ux;
  for (const r of runs) {
    for (let k = 0; k + 5 < r.points.length; k += 3) {
      const p = r.points;
      if (Math.hypot(p[k] - fit.x, p[k + 2] - fit.z) > 12 || Math.hypot(p[k + 3] - fit.x, p[k + 5] - fit.z) > 12) continue;
      const c0 = across(p[k], p[k + 2]);
      const c1 = across(p[k + 3], p[k + 5]);
      expect(c0 * c1 < 0 && Math.abs(c0 - c1) > 0.5, `${c0} → ${c1}`).toBe(false);
    }
  }
}

/** Over the lift's carriers at many times: none drawn while in the block, none hidden while clear of it. */
function expectCarriersHiddenOnlyInBlock(l: Lift, fits: StationFit[], b: Block, until: number, dt: number) {
  const drawn = fittedLift(l, fits);
  const box = new Map<string, Float32Array>();
  let hidden = 0;
  let shown = 0;
  for (let t = 0; t < until; t += dt) {
    forEachCarrier(drawn, t, (_i, x, y, z, yaw, kind) => {
      const v = carrierVariant(kind, l.occupancy, l.type);
      if (!box.has(v)) box.set(v, modelBounds(carrierModel(v, HANGER[kind])));
      const bb = box.get(v)!;
      if (hiddenBy(fits, x, y, z, yaw, bb)) {
        hidden++;
        expect(boxInBlock(b, bb, x, y, z, yaw, -0.15), `hidden at ${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)}`).toBe(true);
      } else {
        shown++;
        expect(boxInBlock(b, bb, x, y, z, yaw, 0.15), `drawn in the building at ${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)}`).toBe(false);
      }
    });
  }
  return { hidden, shown };
}

describe('stations with a building of their own', () => {
  // The valley station's hall: 16 m across the line, from 10 m behind the station point to 6 m into the line, eaves at
  // 7 m and its ridge at 9.5 m: the gondola's cable (8 m at the point, rising into the line) comes in through its roof.
  const shape = housesOf(house(-8, 8, -6, 10, 1000, 7, 9.5), [3]).get(3)!;
  const block = gable(-8, 8, -6, 10, 1000, 7, 9.5);
  const fits: [StationFit, StationFit] = [fitStation(GONDOLA, 0, shape, minCableHeight(GONDOLA, DEPTH)), fitStation(GONDOLA, 1, null, 0)];
  const drawn = fittedLift(GONDOLA, fits);

  test('its building is read from the chunk: footprint, eaves, top', () => {
    expect(shape.topY).toBeCloseTo(1009.5, 4);
    expect(shape.eaveY).toBeCloseTo(1007, 4);
    expect([...shape.box]).toEqual([-8, -6, 8, 10]);
    expect(roofAt(shape, 0, 0)).toBeCloseTo(1009.5, 4);
    expect(roofAt(shape, -4, 0)).toBeCloseTo(1008.25, 4);
    expect(roofAt(shape, 9, 0)).toBe(-Infinity);
    expect(inBuilding(shape, 0, 1009.4, 0)).toBe(true);
    expect(inBuilding(shape, 0, 1009.6, 0)).toBe(false);
  });

  test('a station in its building: the loop opens, each rope runs into the building on its own line and ends there', () => {
    expect(fits[1].inside).toBe(false);
    const runs = cableRuns(drawn, fits);
    expect(runs.every((r) => !r.closed)).toBe(true);
    expectRopesIntoBuilding(GONDOLA, 0, fits, block);
    // The open top station keeps its wheel: points beyond its support.
    let beyond = 0;
    for (const r of runs) for (let k = 0; k < r.points.length; k += 3) beyond = Math.min(beyond, frame(GONDOLA, 1, r.points[k], r.points[k + 2]).along);
    expect(beyond).toBeLessThan(-TRACK_HALF_GAUGE.gondola + 0.1);
  });

  test('a carrier is hidden exactly while its box overlaps the building', () => {
    const { hidden, shown } = expectCarriersHiddenOnlyInBlock(GONDOLA, fits, block, 600, 1.7);
    expect(hidden).toBeGreaterThan(0);
    expect(shown).toBeGreaterThan(20 * hidden);
  });

  test('a cable that comes in through the roof is left on its line; one that would pass over it is brought under it', () => {
    expect(fits[0].entryY).toBeLessThanOrEqual(shape.topY);
    expect(drawn.supports).toEqual(GONDOLA.supports);
    // A flat-roofed hall 7.5 m high, lower than the cable at the point: the station's cable height comes down under its
    // roof, the rope turning little at the pylon before, its carriers still off the ground outside.
    const low = housesOf(prism([[[-8, -6], [8, -6], [8, 10], [-8, 10]]], 1000, 7.5), [3]).get(3)!;
    const fit = fitStation(GONDOLA, 0, low, minCableHeight(GONDOLA, DEPTH));
    const f: StationFit[] = [fit, fits[1]];
    expect(fit.inside).toBe(true);
    expect(fit.topY).toBeLessThan(GONDOLA.supports[0].topY);
    expect(fit.entryY).toBeLessThanOrEqual(1007.5);
    expect(fit.turn).toBeLessThanOrEqual(MAX_TURN_DEG);
    expectRopesIntoBuilding(GONDOLA, 0, f, flat(-8, 8, -6, 10, 1007.5));
    expectCarriersHiddenOnlyInBlock(GONDOLA, f, flat(-8, 8, -6, 10, 1007.5), 600, 1.7);
  });

  test('shuttling cars are hidden while they wait inside their station, and drawn at the open one', () => {
    const cc = housesOf(house(-12, 12, -10, 15, 1000, 10, 16), [3]).get(3)!;
    const f: [StationFit, StationFit] = [fitStation(CABLE_CAR, 0, cc, 0), fitStation(CABLE_CAR, 1, null, 0)];
    const at = (t: number) => {
      let first: boolean | null = null;
      forEachCarrier(fittedLift(CABLE_CAR, f), t, (i, x, y, z, yaw, kind) => {
        if (i === 0) first = hiddenBy(f, x, y, z, yaw, modelBounds(carrierModel(carrierVariant(kind, null, 'cable_car'), HANGER[kind])));
      });
      return first;
    };
    expect(at(10)).toBe(true);
    expect(at(shuttlePeriod(CABLE_CAR) / 2 + 10)).toBe(false);
    expectCarriersHiddenOnlyInBlock(CABLE_CAR, f, gable(-12, 12, -10, 15, 1000, 10, 16), shuttlePeriod(CABLE_CAR), 0.5);
  });

  test('a station whose building stands beside it keeps its wheel and gets its bare terminal, clear of the building', () => {
    // The lift's operator hut, 6 m off to the side.
    const hut = housesOf(house(6, 10, -2, 2, 1000, 2.5, 3.5), [3]).get(3)!;
    const fit = fitStation(GONDOLA, 0, hut, 0);
    expect(fit.inside).toBe(false);
    expect(fit.beside).toBe(true);
    const runs = cableRuns(GONDOLA, [fit, fitStation(GONDOLA, 1, null, 0)]);
    expect(runs).toHaveLength(1);
    expect(runs[0].closed).toBe(true);
    // The gondola's hall would reach into the hut: its bare terminal is drawn.
    expect(stationDrawn(GONDOLA, 0, fit, true, false)).toBe('bare');
    const far = fitStation(GONDOLA, 0, housesOf(house(9, 13, -2, 2, 1000, 2.5, 3.5), [3]).get(3)!, 0);
    expect(stationDrawn(GONDOLA, 0, far, true, false)).toBe('full');
    for (const type of ['chair_lift', 't-bar', 'drag_lift', 'gondola', 'cable_car'] as const) {
      const full = stationModel(type, 6);
      const bare = stationModel(type, 6, true);
      // Fewer triangles than the full model; but the cable car's terminal, which has a concrete foot under its frame.
      if (type === 'cable_car') expect(bare.triangles, type).toBeLessThanOrEqual(MODEL_CAPS.station);
      else expect(bare.triangles, type).toBeLessThan(full.triangles);
      // Nothing of a hut or hall beside the wheel is left: nothing reaches 2 m past the gauge.
      const reach = (m: typeof bare) => Math.max(...m.position.filter((_, k) => k % 3 === 0));
      expect(reach(full), type).toBeGreaterThan(TRACK_HALF_GAUGE[type] + 2);
      expect(reach(bare), type).toBeLessThanOrEqual(TRACK_HALF_GAUGE[type] + 2);
    }
  });
});

describe('cables into a building', () => {
  // The gondola runs north (−z) from its valley station at the origin: along the line is −z, across it is +x.
  test('where the building stands behind the station\'s point, the station moves back into it along its line', () => {
    const behind = housesOf(house(-8, 8, 1, 12, 1000, 7, 9.5), [3]).get(3)!;
    const fits: [StationFit, StationFit] = [fitStation(GONDOLA, 0, behind, minCableHeight(GONDOLA, DEPTH)), fitStation(GONDOLA, 1, null, 0)];
    expect(fits[0].moved.along).toBeLessThan(0);
    expect(fits[0].moved.across).toBe(0);
    expectRopesIntoBuilding(GONDOLA, 0, fits, gable(-8, 8, 1, 12, 1000, 7, 9.5));
    expectCarriersHiddenOnlyInBlock(GONDOLA, fits, gable(-8, 8, 1, 12, 1000, 7, 9.5), 600, 1.7);
  });

  test('a slanted front: each rope ends where its own line meets the wall', () => {
    const slanted = housesOf(prism([[[-8, -4], [8, 2], [8, 12], [-8, 12]]], 1000, 9), [3]).get(3)!;
    const fits: [StationFit, StationFit] = [fitStation(GONDOLA, 0, slanted, minCableHeight(GONDOLA, DEPTH)), fitStation(GONDOLA, 1, null, 0)];
    const runs = cableRuns(fittedLift(GONDOLA, fits), fits);
    // The wall: z = −1 + 0.375 x. Each end just behind it.
    const ends = endsNear(GONDOLA, 0, runs, 30);
    expect(ends).toHaveLength(2);
    for (const e of ends) {
      const wall = -1 + 0.375 * e.x;
      expect(e.z, `end at ${e.x.toFixed(2)}, ${e.z.toFixed(2)}`).toBeGreaterThan(wall);
      expect(e.z).toBeLessThan(wall + 0.5);
    }
    expect(fits[0].inside).toBe(true);
    expect(fits[0].turn).toBeLessThanOrEqual(MAX_TURN_DEG);
  });

  test('a building narrower than the gauge on the line\'s one side: the station moves across into it, turning little', () => {
    // A narrow station house behind the point, over the centre line and the east cable's (x −1..8) but not the west
    // one's (x −3).
    const narrow = housesOf(house(-1, 8, 1, 6, 1000, 9, 11), [3]).get(3)!;
    const fits: [StationFit, StationFit] = [fitStation(GONDOLA, 0, narrow, minCableHeight(GONDOLA, DEPTH)), fitStation(GONDOLA, 1, null, 0)];
    expect(Math.abs(fits[0].moved.across)).toBeGreaterThan(1.5);
    expectRopesIntoBuilding(GONDOLA, 0, fits, gable(-1, 8, 1, 6, 1000, 9, 11));
  });

  test('a shuttle lift\'s cables, too, run on into a building standing behind its point', () => {
    const cc = housesOf(house(-12, 12, 2, 25, 1000, 10, 16), [3]).get(3)!;
    const fits: [StationFit, StationFit] = [fitStation(CABLE_CAR, 0, cc, 0), fitStation(CABLE_CAR, 1, null, 0)];
    expectRopesIntoBuilding(CABLE_CAR, 0, fits, gable(-12, 12, 2, 25, 1000, 10, 16));
  });

  test('a station hall set back far behind its point and to the side: the station moves into it, and no hall is drawn', () => {
    // As at the Schneefernerhaus: a building 5.4 m and more to the side of the line, reaching across it only 20 to 34
    // m behind the station's point.
    const parts: [number, number][][] = [[[5.4, -5], [30, -5], [30, 34], [5.4, 34]], [[-10, 20], [5.4, 20], [5.4, 34], [-10, 34]]];
    const big = housesOf(prism(parts, 990, 30), [3]).get(3)!;
    const fits: [StationFit, StationFit] = [fitStation(CABLE_CAR, 0, big, 0), fitStation(CABLE_CAR, 1, null, 0)];
    expect(fits[0].inside).toBe(true);
    expect(fits[0].moved.along).toBeLessThanOrEqual(-20);
    expect(stationDrawn(fittedLift(CABLE_CAR, fits), 0, fits[0], true, false)).toBeNull();
    const ends = endsNear(CABLE_CAR, 0, cableRuns(fittedLift(CABLE_CAR, fits), fits), 60);
    expect(ends).toHaveLength(2);
    for (const e of ends) expect(inBuilding(big, e.x, e.y, e.z)).toBe(true);
  });

  test('a station whose terminal would stand into a small hut by it moves back just clear of it, and gets the bare one', () => {
    // A T-bar's drive hut, 2 by 2 m (narrower than its cables are apart), just into the line in front of the wheel.
    const TBAR = lift('t-bar', [[0, 0, 1000, 3], [0, -150, 1040, 6], [0, -300, 1080, 3]]);
    const hut = housesOf(house(-1, 1, -3, -1, 1000, 2.6, 3.4), [3]).get(3)!;
    const fit = fitStation(TBAR, 0, hut, minCableHeight(TBAR, 0.3));
    expect(fit.inside).toBe(false);
    expect(fit.moved.along).toBeLessThan(0);
    const fits = [fit, fitStation(TBAR, 1, null, 0)];
    const drawn = fittedLift(TBAR, fits);
    expect(stationDrawn(drawn, 0, fit, true, false)).toBe('bare');
    const s = drawn.supports[0];
    const m = modelBounds(stationModel('t-bar', s.topY - s.groundY, true));
    expect(boxInBlock(gable(-1, 1, -3, -1, 1000, 2.6, 3.4), m, s.x, s.groundY, s.z, Math.atan2(fit.ux, fit.uz), 0)).toBe(false);
    const runs = cableRuns(drawn, fits);
    expect(runs).toHaveLength(1);
    expect(runs[0].closed).toBe(true);
  });
});

describe('a building over the line, and the ground before it', () => {
  // The cable car's top station (z −1600, ground 1900, cable 12 m up) under a hall cantilevered out over the slope it
  // comes up, as at the Zugspitze: x −12..12, from 25 m behind the point to 16 m in front of it, closed underneath 10.3
  // m over the station's ground, its roof 26.5 m up. The cable comes in 0.67 m up for each metre.
  const block: Block = { ...flat(-12, 12, -1625, -1584, 1926.5), under: 1910.3 };
  const hall = housesOf(prism([[[-12, -1625], [12, -1625], [12, -1584], [-12, -1584]]], 1900, 26.5, 10.3), [3]).get(3)!;
  const depth = -modelBounds(carrierModel(carrierVariant('cabin_large', null, 'cable_car'), HANGER.cabin_large))[1];

  test('its underside is part of its volume: under it is open air', () => {
    expect(inBuilding(hall, 0, 1915, -1600)).toBe(true);
    expect(inBuilding(hall, 0, 1905, -1600)).toBe(false);
    expect(inBuilding(hall, 0, 1905, -1590)).toBe(false);
  });

  test('the ropes end where their line comes into the hall over its underside; no car is hidden under it', () => {
    const fits: [StationFit, StationFit] = [fitStation(CABLE_CAR, 0, null, 0), fitStation(CABLE_CAR, 1, hall, minCableHeight(CABLE_CAR, depth))];
    const drawn = fittedLift(CABLE_CAR, fits);
    const ends = endsNear(CABLE_CAR, 1, cableRuns(drawn, fits), 60);
    expect(ends.length).toBeGreaterThan(0);
    if (fits[1].inside) {
      for (const e of ends) expect(inBlock(block, e.x, e.y, e.z), `end at ${e.x.toFixed(1)}, ${e.y.toFixed(1)}, ${e.z.toFixed(1)}`).toBe(true);
    } else {
      // Else at a terminal of its own, drawn clear of the hall.
      expect(stationDrawn(drawn, 1, fits[1], true, false)).not.toBeNull();
    }
    expectCarriersHiddenOnlyInBlock(CABLE_CAR, fits, block, shuttlePeriod(CABLE_CAR), 0.5);
  });

  test('a station is not moved back to where its line runs into the slope before it reaches the building', () => {
    // As at the Forschungsbahn's top station: a cable car's line coming up at 0.2 m a metre to its top station (z −320,
    // ground 2645.7), the slope behind the station's point rising at 0.85 m a metre; the Schneefernerhaus from 21.5 to
    // 35 m behind it, buried in the slope (its roof 2666.5, the ground 2664 at its face).
    const FORSCH = lift('cable_car', [[0, 0, 2580.9, 12], [0, -320, 2645.7, 12]]);
    const slope = (_x: number, z: number) => (z < -320 ? 2645.7 + 0.85 * (-320 - z) : 2580.9 + (-z / 320) * 64.8);
    const buried = housesOf(prism([[[-15, -355], [15, -355], [15, -341.5], [-15, -341.5]]], 2663, 3.5), [3]).get(3)!;
    const fits: [StationFit, StationFit] = [fitStation(FORSCH, 0, null, 0), fitStation(FORSCH, 1, buried, minCableHeight(FORSCH, depth), slope)];
    const drawn = fittedLift(FORSCH, fits);
    // Every drawn rope over the ground, every metre near the station.
    for (const r of cableRuns(drawn, fits)) {
      const p = r.points;
      for (let k = 0; k + 5 < p.length; k += 3) {
        const n = Math.max(1, Math.ceil(Math.hypot(p[k + 3] - p[k], p[k + 5] - p[k + 2])));
        for (let u = 0; u <= n; u++) {
          const x = p[k] + ((p[k + 3] - p[k]) * u) / n;
          const z = p[k + 2] + ((p[k + 5] - p[k + 2]) * u) / n;
          if (z > -280) continue;
          expect(p[k + 1] + ((p[k + 4] - p[k + 1]) * u) / n, `rope at z ${z.toFixed(1)}`).toBeGreaterThanOrEqual(slope(x, z));
        }
      }
    }
    // And no car drawn into it at the station, nor behind its point (farther out the lift's heights are the profile's
    // business: profile.test.ts).
    const box = modelBounds(carrierModel(carrierVariant('cabin_large', null, 'cable_car'), HANGER.cabin_large));
    for (let t = 0; t < shuttlePeriod(FORSCH); t += 0.5) {
      forEachCarrier(drawn, t, (_i, x, y, z, yaw) => {
        if (z > -310 || hiddenBy(fits, x, y, z, yaw, box)) return;
        expect(y + box[1], `car at z ${z.toFixed(1)}`).toBeGreaterThanOrEqual(slope(x, z));
      });
    }
  });
});

describe('carriers by a building', () => {
  // A chair lift running north (−z) out of its valley station's hall (x −6..6, its front 2 m into the line), and a wing
  // of the building beside the line on the east, from 1.3 m past the east cable (x 2.5) out to x 9 and 8 m into the
  // line: chairs pass right beside it.
  const CHAIR: Lift = { ...lift('chair_lift', [[0, 0, 1000, 6], [0, -200, 1050, 10], [0, -400, 1100, 10], [0, -600, 1150, 6]]), occupancy: 4 };
  const parts: [number, number][][] = [[[-6, -2], [6, -2], [6, 10], [-6, 10]], [[3.8, -8], [9, -8], [9, -2], [3.8, -2]]];
  const shape = housesOf(prism(parts, 1000, 6), [3]).get(3)!;
  const fits: [StationFit, StationFit] = [fitStation(CHAIR, 0, shape, minCableHeight(CHAIR, 2)), fitStation(CHAIR, 1, null, 0)];

  test('a chair is drawn wholly outside the building, or not at all, and never hidden in the open', () => {
    expect(fits[0].inside).toBe(true);
    // The two parts as one block test: in either.
    const hall = flat(-6, 6, -2, 10, 1006);
    const wing = flat(3.8, 9, -8, -2, 1006);
    const either: Block = { x0: -6, x1: 9, z0: -8, z1: 10, roof: (x, z) => (inBlock(hall, x, 0, z) || inBlock(wing, x, 0, z) ? 1006 : -Infinity) };
    const { shown } = expectCarriersHiddenOnlyInBlock(CHAIR, fits, either, 900, 0.9);
    expect(shown).toBeGreaterThan(100);
  });

  test('a carrier passing high over a low building under the line is drawn all the way', () => {
    // A 3 m shed under the cable car's line, 18 to 39 m up it from the valley station (which has no building of its own
    // nearer): matched to that station, as at the Graseckbahn.
    const shed = housesOf(house(-4, 4, -39, -18, 1000, 2.5, 3), [3]).get(3)!;
    const f: [StationFit, StationFit] = [fitStation(CABLE_CAR, 0, shed, minCableHeight(CABLE_CAR, DEPTH)), fitStation(CABLE_CAR, 1, null, 0)];
    expect(f[0].inside).toBe(false);
    const { hidden } = expectCarriersHiddenOnlyInBlock(CABLE_CAR, f, gable(-4, 4, -39, -18, 1000, 2.5, 3), shuttlePeriod(CABLE_CAR), 0.5);
    expect(hidden).toBe(0);
  });
});

/**
 * A building of flat walls and a flat roof over a convex footprint (x, z corners in order), or several such parts (one
 * building): part 0 walls, 1 roof, facing out (its roof up). under: its underside's height over the ground (a building
 * cantilevered out over a slope, closed underneath; undefined: open underneath, standing on the ground).
 */
function prism(parts: [number, number][][], ground: number, height: number, under?: number) {
  const pos: number[] = [];
  const part: number[] = [];
  const tri = (a: number[], b: number[], c: number[], p: number) => {
    pos.push(...a, ...b, ...c);
    part.push(p, p, p);
  };
  const foot = ground + (under ?? 0);
  for (const poly of parts) {
    for (let k = 0; k < poly.length; k++) {
      const [x0, z0] = poly[k];
      const [x1, z1] = poly[(k + 1) % poly.length];
      tri([x0, foot, z0], [x1, foot, z1], [x1, ground + height, z1], 0);
      tri([x0, foot, z0], [x1, ground + height, z1], [x0, ground + height, z0], 0);
    }
    // Facing up: clockwise in (x, z) (twice the signed plan area negative).
    const a2 = (poly[1][0] - poly[0][0]) * (poly[2][1] - poly[0][1]) - (poly[2][0] - poly[0][0]) * (poly[1][1] - poly[0][1]);
    const up = a2 < 0 ? poly : [...poly].reverse();
    for (let k = 1; k + 1 < up.length; k++) {
      tri([up[0][0], ground + height, up[0][1]], [up[k][0], ground + height, up[k][1]], [up[k + 1][0], ground + height, up[k + 1][1]], 1);
    }
    if (under !== undefined) {
      for (let k = 1; k + 1 < up.length; k++) {
        tri([up[0][0], ground + under, up[0][1]], [up[k + 1][0], ground + under, up[k + 1][1]], [up[k][0], ground + under, up[k][1]], 0);
      }
    }
  }
  const n = pos.length / 3;
  return {
    position: Float32Array.from(pos), part: Uint8Array.from(part), building: new Uint16Array(n).fill(3),
    index: Uint32Array.from({ length: n }, (_, i) => i),
  };
}

/** Buildings of one chunk together: each given its own building index. */
function chunkOf(...parts: [ReturnType<typeof house>, number][]) {
  const position = parts.flatMap(([b]) => [...b.position]);
  const part = parts.flatMap(([b]) => [...b.part]);
  const building = parts.flatMap(([b, id]) => Array.from(b.building, () => id));
  return {
    position: Float32Array.from(position), part: Uint8Array.from(part), building: Uint16Array.from(building),
    index: Uint32Array.from({ length: position.length / 3 }, (_, i) => i),
  };
}

describe('a station matched to a part of a building', () => {
  // The map's station building is a strip 1.5 m wide on the ridge of the hall (another building of the map), from 8 m
  // behind the point to 8 m into the line; a shed stands against the hall's side wall.
  const lod = chunkOf([prism([[[-0.75, -8], [0.75, -8], [0.75, 8], [-0.75, 8]]], 1000, 11), 3],
    [house(-8, 8, -8, 8, 1000, 8, 10.5), 4], [house(8, 14, -8, 0, 1000, 3, 4), 5]);
  const shape = housesOf(lod, [3]).get(3)!;

  test('it is read with the building it stands on, but not with one beside it', () => {
    expect(roofAt(shape, -6, 0)).toBeGreaterThan(1008);
    expect(roofAt(shape, 11, -4)).toBe(-Infinity);
    expect([...shape.box]).toEqual([-8, -8, 8, 8]);
  });

  test('the station is in the hall: its ropes end in it', () => {
    const fits: [StationFit, StationFit] = [fitStation(GONDOLA, 0, shape, minCableHeight(GONDOLA, DEPTH)), fitStation(GONDOLA, 1, null, 0)];
    expect(fits[0].inside).toBe(true);
    expectRopesIntoBuilding(GONDOLA, 0, fits, gable(-8, 8, -8, 8, 1000, 8, 10.5));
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
