import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { MapFeatures } from '../../src/data/formats';
import { AREA_ANCHOR_M, AREA_LABELS, AREA_RISE_M, areaOf, LABEL_RULES, labelCandidates } from '../../src/labels/labelModel';
import { AREA_BOXES } from '../../src/live/names';

const REAL = join(__dirname, '../../public/data/features.json');

describe('area labels', () => {
  test.skipIf(!existsSync(REAL))('each ski area of the map has its label, over its pistes or its lift station', () => {
    const f = JSON.parse(readFileSync(REAL, 'utf8')) as MapFeatures;
    const areas = labelCandidates(f).filter((c) => c.kind === 'area');
    // the first of each area has the area's own id; the others are the same label at other points of the area
    expect(areas.filter((c) => !c.id.includes('#')).map((c) => [c.id, c.text])).toEqual(AREA_LABELS.map((a) => [a.id, a.name]));
    for (const c of areas) {
      const a = AREA_LABELS.find((l) => l.id === areaOf(c.id))!;
      expect(c.text).toBe(a.name);
      expect(AREA_BOXES[a.area].some((b) => c.x >= b.x0 && c.x <= b.x1 && c.z >= b.z0 && c.z <= b.z1), c.id).toBe(true);
      const under = [...f.pistes.map((p) => p.label), ...f.stations.map((s) => [s.x, s.y, s.z])]
        .find(([x, , z]) => x === c.x && z === c.z)!;
      expect(c.y).toBeCloseTo(under[1] + AREA_RISE_M, 6);
      // over the pistes and huts it stands among, under the lifts (whose labels carry their waits)
      expect(c.priority).toBeGreaterThan(Math.max(LABEL_RULES.piste.priority, LABEL_RULES.hut.priority));
      expect(c.priority).toBeLessThan(LABEL_RULES.lift.priority);
    }
    // the points of one area lie close enough together that only one of its labels is shown (one per name, 5 km)
    for (const a of AREA_LABELS) {
      const mine = areas.filter((c) => areaOf(c.id) === a.id);
      for (const p of mine) for (const q of mine) expect(Math.hypot(p.x - q.x, p.z - q.z)).toBeLessThanOrEqual(2 * AREA_ANCHOR_M);
    }
  });

  test('a map without pistes or stations in an area has no label for it', () => {
    const empty = { peaks: [], places: [], lifts: [], waters: [], pois: [], pistes: [], stations: [], carParks: [] } as unknown as MapFeatures;
    expect(labelCandidates(empty).filter((c) => c.kind === 'area')).toEqual([]);
  });
});
