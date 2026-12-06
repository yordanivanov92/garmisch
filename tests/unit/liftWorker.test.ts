import { describe, expect, test } from 'vitest';
import type { CarrierKind } from '../../src/lifts/carriers';
import { forEachCarrier, HANGER } from '../../src/lifts/carriers';
import { carrierModel, carrierVariant, modelBounds } from '../../src/lifts/models';
import { drawnLift } from '../../src/lifts/profile';
import { clippedEnds, housesOf } from '../../src/lifts/stations';
import { fitJob, groundWindows, windowedGround } from '../../src/lifts/liftWorker';
import { Heightfield } from '../../src/geo/heightfield';
import { realMap } from './liftAudit';
import { lift } from './lifts';

// The lifts' worker gets the ground as windows of the logic grid, one round each lift (liftWorker.ts groundWindows),
// handed over rather than copied: it reads in them exactly what the whole grid gives, and a lift never reads outside.

describe('the ground in windows', () => {
  const meta = { format: 'garmisch-map-2', W: 120, H: 90, mPerPx: 10, originE: 0, originN: 0, utmZone: 32, minElev: 0, maxElev: 0, source: '' } as const;
  const logic = new Uint16Array(meta.W * meta.H).map((_, k) => 10000 + ((k * 7919) % 3001));
  const hf = new Heightfield(meta, logic);
  // A lift near the map's north-west corner: its window is cut by the map's edges.
  const l = lift('chair_lift', [[-560, -420, 1000, 6], [-300, -200, 1100, 6]]);
  const [w] = groundWindows(meta, logic, [l]);
  const ground = windowedGround(meta, w);

  test('it holds a lift\'s surroundings, cut to the map, and reads there what the whole grid gives', () => {
    expect(w.i).toBe(0);
    expect(w.j).toBe(0);
    expect(w.w).toBeLessThan(meta.W);
    expect(w.h).toBeLessThan(meta.H);
    for (let x = -600; x <= -20; x += 7.3) for (let z = -450; z <= 90; z += 6.1) expect(ground(x, z)).toBe(hf.heightAt(x, z));
  });

  test('a read outside the window throws', () => {
    expect(() => ground(400, 0)).toThrow(/outside its lift's window/);
  });
});

describe.skipIf(realMap() === null)('the real map\'s lifts in their windows', () => {
  test('each is fitted as on the whole grid, and the windows hold a small part of it', () => {
    const map = realMap()!;
    const lifts = map.features.lifts;
    const windows = groundWindows(map.meta, map.logic, lifts);
    lifts.forEach((l, k) => {
      const houses = l.stationIds.map((id) => {
        const m = map.index.matches[id];
        return m ? housesOf(map.chunk(m.chunk).near, [m.index]).get(m.index) ?? null : null;
      });
      const kinds = new Set<CarrierKind>();
      forEachCarrier(l, 0, (_i, _x, _y, _z, _yaw, kind) => kinds.add(kind));
      const carriers = [...kinds].map((kind) => ({ kind, hanger: HANGER[kind], box: modelBounds(carrierModel(carrierVariant(kind, l.occupancy, l.type), HANGER[kind])) }));
      const edges = clippedEnds(l, map.meta);
      const sent = fitJob({ lift: l, houses, others: l.stationIds.map(() => []), carriers, edges }, windowedGround(map.meta, windows[k]));
      const whole = drawnLift(l, houses, map.ground, carriers, [], edges);
      expect(sent.lift.supports.map((s) => s.topY), l.id).toEqual(whole.lift.supports.map((s) => s.topY));
      expect(sent.fits, l.id).toEqual(whole.fits.map((f) => ({ ...f, house: f.house !== null })));
    });
    const cells = windows.reduce((n, w) => n + w.w * w.h, 0);
    console.log(`the lifts' windows: ${windows.length}, ${(cells * 2 / 1e6).toFixed(2)} MB in all, of the grid's ${(map.logic.byteLength / 1e6).toFixed(1)} MB`);
    expect(cells).toBeLessThan(map.logic.length / 4);
  }, 120_000);
});
