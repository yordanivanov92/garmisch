import { describe, expect, test } from 'vitest';
import { TILE_SAMPLES } from '../../src/data/formats';
import { HANGER } from '../../src/lifts/carriers';
import { patchGround, STATION_PATCH_M, stationPatches, tileGround } from '../../src/lifts/drawnGround';
import { carrierModel, carrierVariant, modelBounds } from '../../src/lifts/models';
import { carriersNeedHeight, drawnLift, MAX_BARE_CARRIERS_M, stationModelFor, stationOverLimits, type CarrierShape } from '../../src/lifts/profile';
import { fitsTerrain, stationDrawn } from '../../src/lifts/stations';
import { lift } from './lifts';

// The terrain as drawn round the stations (drawnGround.ts): read from the finest baked tile, the lifts' fit keeps their
// carriers clear of it and a station model stands only where it fits it (stations.ts fitsTerrain), else its bare
// terminal, as tall as its carriers need there (profile.ts carriersNeedHeight) up to MAX_BARE_CARRIERS_M.

/** A map 2.56 km square: one level-3 tile (640 m) at its north-west corner holds the drawn terrain there. */
const META = { W: 256, H: 256, mPerPx: 10 };
const X0 = -1280;
const Z0 = -1280;

/** A level-3 tile whose heights come from f (x, z), m. */
function tile(f: (x: number, z: number) => number): Uint16Array {
  const t = new Uint16Array(TILE_SAMPLES * TILE_SAMPLES);
  for (let r = -1; r < TILE_SAMPLES - 1; r++) {
    for (let c = -1; c < TILE_SAMPLES - 1; c++) t[(r + 1) * TILE_SAMPLES + c + 1] = Math.round(f(X0 + c * 2.5, Z0 + r * 2.5) * 10);
  }
  return t;
}

describe('patches of the drawn terrain round the stations', () => {
  const bumpy = (x: number, z: number) => 1000 + 3 * Math.sin(x / 7) + 2 * Math.cos(z / 5) + 0.05 * x;
  const tiles = new Map([['3/0_0', tile(bumpy)]]);
  const at = tileGround(META, tiles);
  const patches = stationPatches(META, (k) => tiles.has(k), [{ x: -1000, z: -1100 }, { x: 500, z: 500 }], at);
  const ground = patchGround(patches);

  test('a patch holds the drawn terrain exactly, STATION_PATCH_M round its station; none where no tile is', () => {
    expect(patches).toHaveLength(1);
    for (let x = -1000 - STATION_PATCH_M; x <= -1000 + STATION_PATCH_M; x += 1.3) {
      for (let z = -1100 - STATION_PATCH_M; z <= -1100 + STATION_PATCH_M; z += 1.7) expect(ground(x, z)).toBeCloseTo(at(x, z), 4);
    }
    expect(ground(-1000 + STATION_PATCH_M + 10, -1100)).toBeNaN();
    expect(at(500, 500)).toBeNaN();
  });
});

/** A cable car up to a ridge at x = 0 (its top station on the crest), the line along x. */
const CAR = lift('cable_car', [[-600, 0, 2600, 12], [-300, 0, 2760, 30], [0, 0, 2928, 12]]);
const CABINS: CarrierShape[] = [{ kind: 'cabin_large', hanger: HANGER.cabin_large,
  box: modelBounds(carrierModel(carrierVariant('cabin_large', null, 'cable_car'), HANGER.cabin_large)) }];
/** The logic grid: smooth, metres under the crest. */
const logic = (x: number) => 2928 - 3 - 0.55 * Math.max(0, -x);
/** The drawn terrain: the crest, with a ring of rock 3.5 m high 5–7 m round the station's point (a hall's walls stand in
 *  it, the bare terminal inside it; the cabins coming in pass over it). */
const ridge = (x: number, z: number) => {
  const r = Math.hypot(x, z);
  return 2928 - 0.55 * Math.max(0, -x) + (r >= 5 && r <= 7 ? 3.5 : 0);
};

describe('a station on a ridge', () => {
  const flat = drawnLift(CAR, [null, null], (x) => logic(x), CABINS);
  const fitted = drawnLift(CAR, [null, null], (x) => logic(x), CABINS, [], [], ridge);

  test('the carriers keep clear of the drawn terrain: the station\'s cable goes up for them', () => {
    expect(flat.lift.supports[2].topY - 2928).toBeCloseTo(12, 6);
    expect(fitted.lift.supports[2].topY - 2928).toBeGreaterThan(12.5);
    expect(fitted.lift.supports[2].topY - 2928).toBeLessThanOrEqual(MAX_BARE_CARRIERS_M);
  });

  test('its hall does not fit the drawn terrain, its bare terminal does: it is drawn bare', () => {
    const l = fitted.lift;
    expect(fitsTerrain(l, 1, false, ridge)).toBe(false);
    expect(fitsTerrain(l, 1, true, ridge)).toBe(true);
    expect(stationDrawn(l, 1, fitted.fits[1], false, false, ridge)).toBe('bare');
    // Without the drawn terrain (unknown), the hall.
    expect(stationDrawn(l, 1, fitted.fits[1], false, false)).toBe('full');
  });

  test('its carriers need the terminal over the bare limit: allowed up to MAX_BARE_CARRIERS_M, and no further', () => {
    const l = fitted.lift;
    const h = l.supports[2].topY - l.supports[2].groundY;
    expect(carriersNeedHeight(l, 1, fitted.fits, CABINS, ridge)).toBe(true);
    expect(carriersNeedHeight(flat.lift, 1, flat.fits, CABINS, () => NaN)).toBe(false);
    expect(stationOverLimits('cable_car', h, 'bare', false)).toMatch(/over 12 m/);
    expect(stationOverLimits('cable_car', h, 'bare', true)).toBeNull();
    expect(stationOverLimits('cable_car', 16.5, 'bare', true)).toMatch(/over 16 m/);
  });
});

describe('a station whose bare terminal would be over its limits', () => {
  // A chair lift's top station 10.5 m high (the map's height) on a bank: its model's downhill half hangs 5 m over the
  // drawn terrain (a hall's walls: 4 m at most), and a bare terminal of 10.5 m is over a chair lift's 8 m.
  const CHAIRS: CarrierShape[] = [{ kind: 'chair', hanger: HANGER.chair, box: modelBounds(carrierModel(carrierVariant('chair', null, 'chair_lift'), HANGER.chair)) }];
  const l = lift('chair_lift', [[0, -400, 900, 6], [0, -200, 950, 11], [0, 0, 1000, 10.5]]);
  const ground = (x: number, z: number) => (z > -2 ? (x > 2 ? 995 : 1000) : 1000 + z / 4);
  const { lift: drawn, fits } = drawnLift(l, [null, null], ground, CHAIRS);

  test('the terrain makes it bare, and its bare terminal is over its limits: the lift is left out', () => {
    expect(drawn.supports[2].topY - drawn.supports[2].groundY).toBeCloseTo(10.5, 6);
    expect(stationDrawn(drawn, 1, fits[1], false, false, ground)).toBe('bare');
    expect(stationModelFor(drawn, 1, fits, false, false, CHAIRS, ground)).toEqual({ model: 'bare', need: false });
    expect(stationOverLimits('chair_lift', 10.5, 'bare', false)).toMatch(/over 8 m/);
  });
});
