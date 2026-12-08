import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { modelBounds, type ModelData } from '../../src/lifts/models';
import type { TerrainIndex } from '../../src/data/formats';
import { patchGround, stationPatches } from '../../src/lifts/drawnGround';
import { carriersNeedHeight, drawnLift, stationModelFor, stationOverLimits } from '../../src/lifts/profile';
import { clippedEnds, hiddenBy } from '../../src/lifts/stations';
import { drawnTerrain } from './drawnTerrain';
import { auditFailures, auditLifts, auditTable, bendTable, edgeTable, realMap, type AuditImpl, type AuditRow, type BendRow } from './liftAudit';

// The real map's every lift, audited as drawn (liftAudit.ts): how the ropes end, which station models are drawn,
// where carriers are hidden, how near the ground ropes and carriers come and how much the rope breaks at its supports.
// The lifts the map's edge cuts, and whether each is drawn; station models within their limits and on the drawn
// terrain. LIFT_AUDIT=<file> writes the tables and the failures to that file.

const map = realMap();
const boxes = new WeakMap<ModelData, Float32Array>();
// The terrain as drawn round the stations, as the view reads it (drawnGround.ts): patches from the baked tiles.
const near = (() => {
  if (!map) return () => NaN;
  const seen = drawnTerrain(map.meta, () => NaN);
  if (!seen) return () => NaN;
  const index = JSON.parse(readFileSync(new URL('../../public/data/terrain/index.json', import.meta.url), 'utf8')) as TerrainIndex;
  const keys = new Set(index.tiles.map(([level, tx, tz]) => `${level}/${tx}_${tz}`));
  const points = map.features.lifts.flatMap((l) => [l.supports[0], l.supports[l.supports.length - 1]]);
  return patchGround(stationPatches(map.meta, (k) => keys.has(k), points, seen));
})();
const impl: AuditImpl = {
  drawn: (lift, houses, ground, carriers, others, meta) => drawnLift(lift, houses, ground, carriers, others, clippedEnds(lift, meta), near),
  limits: stationOverLimits,
  need: (lift, end, fits, carriers) => carriersNeedHeight(lift, end, fits, carriers, near),
  hidden(fits, x, y, z, yaw, m) {
    let b = boxes.get(m);
    if (!b) boxes.set(m, (b = modelBounds(m)));
    return hiddenBy(fits, x, y, z, yaw, b);
  },
  model: (lift, end, fits, matched, crowded, carriers) => stationModelFor(lift, end, fits, matched, crowded, carriers, near).model,
};

describe.skipIf(map === null)('every lift on the real map', () => {
  let rows: AuditRow[] = [];
  let bends: BendRow[] = [];
  let fails: Record<string, string[]> = {};
  test('the audit covers both ends of every lift', () => {
    ({ rows, bends } = auditLifts(map!, impl));
    fails = auditFailures({ rows, bends });
    if (process.env.LIFT_AUDIT) {
      writeFileSync(process.env.LIFT_AUDIT, `${auditTable(rows)}\n\n${edgeTable(rows)}\n\n${bendTable(bends)}\n\n${JSON.stringify(fails, null, 1)}\n`);
    }
    expect(rows).toHaveLength(2 * map!.features.lifts.length);
    const ends = map!.features.lifts.flatMap((l) => l.stationIds).filter((id) => map!.index.matches[id] !== undefined);
    expect(rows.filter((r) => r.cls !== 'none')).toHaveLength(ends.length);
  }, 600_000);

  test('no rope bends by more than 10° from its last support to its end, nor turns more where the station is fitted', () => {
    expect(fails['a bend over 10°']).toEqual([]);
  });
  test('no rope changes slope at its end', () => {
    expect(fails['a slope change at an end']).toEqual([]);
  });
  test('no rope ends in open air, nor goes round a wheel, without a station model round it', () => {
    expect(fails['a rope end in open air without a terminal']).toEqual([]);
  });
  test('no station model is drawn into a building of the map', () => {
    expect(fails['a model volume intersecting a building volume']).toEqual([]);
  });
  test('no carrier is hidden while clear of every building (under a cantilever is clear)', () => {
    expect(fails['a carrier hidden while clear of every building']).toEqual([]);
  });
  test('no carrier is drawn in a building', () => {
    expect(fails['a carrier drawn in a building']).toEqual([]);
  });
  test('no straight piece of rope crosses the track at a station in its building', () => {
    expect(fails['a straight piece across the track']).toEqual([]);
  });
  test('no rope runs through a building but at its end', () => {
    expect(fails['rope through a building']).toEqual([]);
  });
  test('no rope passes through the ground anywhere on its line', () => {
    expect(fails['a rope in the ground']).toEqual([]);
  });
  test('no drawn carrier comes nearer the ground than the rule keeps (1 m; a drag bar down to it, not into it)', () => {
    expect(fails['a carrier too near the ground']).toEqual([]);
  });
  test('no rope breaks by more than 20° at a support next to a station (the terrain\'s own, bounded)', () => {
    expect(fails['a break over 20° next to a station']).toEqual([]);
  });
  test('no rope breaks by more than 30° at any support, map heights and corners included', () => {
    expect(fails['a break over 30° at a support']).toEqual([]);
  });
  test('where the line turns in plan, the rope turns on a support\'s top', () => {
    expect(fails['a corner not on a support']).toEqual([]);
  });
  test('the lifts the map\'s edge cuts are found from the data: the Laber-Bergbahn\'s and the two by Ehrwald', () => {
    const cut = [...new Set(rows.filter((r) => r.clipped).map((r) => r.lift))].sort();
    expect(cut).toEqual(['Laber-Bergbahn', 'Sonnenhangbahn Sunracer', 'Wettersteinbahn']);
  });
  test('no end the map\'s edge cuts is drawn as a station: no model there, its ropes end at the edge', () => {
    expect(fails['an end at the map\'s edge drawn as a station']).toEqual([]);
    for (const r of rows.filter((q) => q.clipped && q.shown)) expect(r.ends, r.lift).toEqual(['edge']);
  });
  test('no carrier is drawn, and no rope runs, past the map\'s edge', () => {
    expect(fails['a carrier drawn past the map\'s edge']).toEqual([]);
    expect(fails['rope past the map\'s edge']).toEqual([]);
  });
  test('no station model is drawn over its limits (1.75 times its default height; a bare terminal 8 m, or its default)', () => {
    expect(fails['a station model over its limits']).toEqual([]);
  });
  test('a lift is left out only where a station model would be over its limits: the Laber-Bergbahn alone', () => {
    expect(fails['a lift left out within the limits']).toEqual([]);
    expect([...new Set(rows.filter((r) => !r.shown).map((r) => r.lift))]).toEqual(['Laber-Bergbahn']);
  });
  test('a station model that does not fit the drawn terrain is its bare terminal: the Tiroler Zugspitzbahn\'s top as tall as its cabins need (16 m at most), the Längenfelderbahn\'s bottom, the Hexenkesselbahn\'s top, the drag lift\'s top', () => {
    const row = (id: string) => rows.find((r) => r.station === id)!;
    const tiroler = row('station:n4985695634');
    expect([tiroler.shown, tiroler.model, tiroler.carriersNeed]).toEqual([true, 'bare', true]);
    expect(tiroler.modelH).toBeGreaterThan(12);
    expect(tiroler.modelH).toBeLessThanOrEqual(16);
    expect(tiroler.drawnLow).toBeGreaterThanOrEqual(0.5);
    for (const id of ['station:n294251655', 'station:n2154998959', 'station:n7057824719']) expect([id, row(id).model]).toEqual([id, 'bare']);
  });
  test('no drawn carrier comes into the terrain as drawn, away from where they are boarded', () => {
    expect(fails['a carrier into the drawn terrain']).toEqual([]);
  });
  test('no station model is sunk into the drawn terrain by over half its height or 3 m, nor hangs over it by more than its height (a hall: or 4 m)', () => {
    expect(fails['a station model sunk into the ground or hanging over it']).toEqual([]);
  });
});
