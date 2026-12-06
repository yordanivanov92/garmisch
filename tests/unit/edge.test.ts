import { describe, expect, test } from 'vitest';
import type { Lift } from '../../src/data/formats';
import { forEachCarrier, HANGER, SPACING, SPEED } from '../../src/lifts/carriers';
import { carrierModel, carrierVariant, modelBounds } from '../../src/lifts/models';
import { DEFAULT_HEIGHT, drawnLift, MAX_BARE_M, MAX_STRETCH, stationOverLimits, type CarrierShape } from '../../src/lifts/profile';
import { cableRuns, clippedEnds, hiddenBy, stationDrawn } from '../../src/lifts/stations';
import { lift } from './lifts';

// A lift the map's edge cuts (stations.ts clippedEnds): no station at that end, its ropes end on the edge and its
// carriers vanish there; and the limits a station model keeps (profile.ts stationOverLimits), past which a lift is not
// drawn at all.

/** A map 2 km by 2 km: its edges at x, z = ±1000. */
const META = { W: 200, H: 200, mPerPx: 10 };
const CHAIRS: CarrierShape[] = [{ kind: 'chair', hanger: HANGER.chair, box: modelBounds(carrierModel(carrierVariant('chair', null, 'chair_lift'), HANGER.chair)) }];
const flat = (_x: number, z: number) => 1000 - 0.2 * z;

/** A chair lift from the map's west edge up to the east, slanting across the edge (its line 20° off square to it). */
const CUT: Lift = lift('chair_lift', [[-1000, 0, 1000, 6], [-906, -34, 1007, 11], [-812, -68, 1014, 11], [-718, -102, 1020, 6]]);

describe('a lift the map\'s edge cuts', () => {
  const edges = clippedEnds(CUT, META);
  const { lift: drawn, fits } = drawnLift(CUT, [null, null], flat, CHAIRS, [], edges);

  test('it is found from the data: an end support on the map\'s boundary, whatever the lift', () => {
    expect(edges).toEqual([{ x: -1, z: 0 }, null]);
    expect(clippedEnds(lift('chair_lift', [[0, -999.5, 1000, 6], [0, -800, 1050, 6]]), META)).toEqual([{ x: 0, z: -1 }, null]);
    expect(clippedEnds(lift('chair_lift', [[-990, 0, 1000, 6], [-800, 0, 1050, 6]]), META)).toEqual([null, null]);
    expect(fits[0].clipped).toBe(true);
    expect(fits[1].clipped).toBe(false);
  });

  test('no station model is drawn at the cut end; the other end has its own', () => {
    expect(stationDrawn(drawn, 0, fits[0], false, false)).toBeNull();
    expect(stationDrawn(drawn, 1, fits[1], false, false)).not.toBeNull();
  });

  test('its ropes are open at the edge, end on it and go round no wheel there', () => {
    const runs = cableRuns(drawn, fits);
    expect(runs.length).toBeGreaterThan(0);
    for (const r of runs) {
      expect(r.closed).toBe(false);
      // Both ends of the one run on the edge (x = −1000), on the up and the down cable.
      for (const k of [0, r.points.length - 3]) expect(r.points[k]).toBeCloseTo(-1000, 6);
      for (let k = 0; k < r.points.length; k += 3) expect(r.points[k]).toBeGreaterThanOrEqual(-1000 - 1e-6);
    }
  });

  test('its carriers are drawn on the map and vanish where their middle crosses the edge', () => {
    let past = 0;
    let shown = 0;
    const period = SPACING.chair_lift / SPEED.chair_lift;
    for (let t = 0; t < period; t += 0.05) {
      forEachCarrier(drawn, t, (_i, x, y, z, yaw) => {
        const hidden = hiddenBy(fits, x, y, z, yaw, CHAIRS[0].box);
        if (x <= -1000) {
          past++;
          expect(hidden).toBe(true);
        } else if (x > -1000 + 1e-6 && x < -800) {
          shown++;
          expect(hidden).toBe(false);
        }
      });
    }
    expect(past).toBeGreaterThan(0);
    expect(shown).toBeGreaterThan(0);
  });
});

describe('a station model\'s limits', () => {
  test('a model of its type\'s default height is within them, as is one stretched to MAX_STRETCH', () => {
    expect(stationOverLimits('chair_lift', 6, 'full')).toBeNull();
    expect(stationOverLimits('chair_lift', 6, 'bare')).toBeNull();
    expect(stationOverLimits('t-bar', MAX_STRETCH * DEFAULT_HEIGHT.station['t-bar'], 'bare')).toBeNull();
    // A cable car's bare terminal at its default 12 m (the type's own height, over MAX_BARE_M).
    expect(stationOverLimits('cable_car', 12, 'bare')).toBeNull();
  });
  test('stretched beyond MAX_STRETCH times its default height, or a bare terminal over MAX_BARE_M, it is not', () => {
    expect(MAX_STRETCH).toBe(1.75);
    expect(MAX_BARE_M).toBe(8);
    expect(stationOverLimits('chair_lift', 6 * 1.8, 'full')).toMatch(/1\.80 times/);
    expect(stationOverLimits('gondola', 8.5, 'bare')).toMatch(/bare terminal 8\.5 m/);
    expect(stationOverLimits('cable_car', 27.9, 'bare')).toMatch(/2\.32 times/);
  });
});
