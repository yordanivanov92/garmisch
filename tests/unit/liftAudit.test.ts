import { writeFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { modelBounds, type ModelData } from '../../src/lifts/models';
import { hiddenBy, stationDrawn } from '../../src/lifts/stations';
import { auditFailures, auditLifts, auditTable, realMap, type AuditImpl, type AuditRow } from './liftAudit';

// The real map's every lift station, audited (liftAudit.ts): how the ropes end, which station models are drawn and
// where carriers are hidden. LIFT_AUDIT=<file> writes the table and the failures to that file.

const map = realMap();
const boxes = new WeakMap<ModelData, Float32Array>();
const impl: AuditImpl = {
  hidden(fits, x, y, z, yaw, m) {
    let b = boxes.get(m);
    if (!b) boxes.set(m, (b = modelBounds(m)));
    return hiddenBy(fits, x, y, z, yaw, b);
  },
  model: stationDrawn,
};

describe.skipIf(map === null)('every lift station on the real map', () => {
  let rows: AuditRow[] = [];
  let fails: Record<string, string[]> = {};
  test('the audit covers both ends of every lift', () => {
    rows = auditLifts(map!, impl);
    fails = auditFailures(rows);
    if (process.env.LIFT_AUDIT) writeFileSync(process.env.LIFT_AUDIT, `${auditTable(rows)}\n\n${JSON.stringify(fails, null, 1)}\n`);
    expect(rows).toHaveLength(2 * map!.features.lifts.length);
    const ends = map!.features.lifts.flatMap((l) => l.stationIds).filter((id) => map!.index.matches[id] !== undefined);
    expect(rows.filter((r) => r.cls !== 'none')).toHaveLength(ends.length);
  }, 300_000);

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
  test('no carrier is hidden while clear of every building', () => {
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
});
