import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { MapFeatures } from '../../../src/data/formats';
import { labelCandidates } from '../../../src/labels/labelModel';
import { stationCarParks } from '../../../src/live/carParks';

const REAL = join(__dirname, '../../../public/data/features.json');

describe('the page\'s car parks on the map\'s lots', () => {
  const lift = (id: string, name: string) => ({ id, name });
  const lot = (id: string, name: string | null, ...nearLiftIds: string[]) => ({ id, name, nearLiftIds });

  test('a station\'s lots without a name of their own; none for a lift the map does not have', () => {
    const f = { lifts: [lift('l:h', 'Hausbergbahn'), lift('l:x', 'Andere Bahn')], carParks: [
      lot('a', null, 'l:h', 'l:x'), lot('b', 'P2', 'l:h'), lot('c', 'Parkplatz Sportheim', 'l:h'), lot('d', null, 'l:x'), lot('e', 'Parkplatz 3', 'l:h'), lot('f', null)] } as unknown as MapFeatures;
    expect(stationCarParks(f)).toEqual({ parkplatzhausberg: { ids: ['a', 'b', 'e'], area: 'garmisch-classic' } });
  });

  test.skipIf(!existsSync(REAL))('on the real map: each of the four stations has lots, no lot is in two, and each stands behind a label', () => {
    const f = JSON.parse(readFileSync(REAL, 'utf8')) as MapFeatures;
    const by = stationCarParks(f);
    expect(Object.keys(by).sort()).toEqual(['parkplatzeibsee', 'parkplatzhausberg', 'parkplatzkreuzeck', 'parkplatzwankbahn']);
    const ids = Object.values(by).flatMap((c) => c.ids);
    expect(new Set(ids).size).toBe(ids.length);
    const labels = labelCandidates(f).filter((c) => c.kind === 'parking');
    for (const [name, { ids: lots }] of Object.entries(by)) {
      const on = labels.filter((c) => c.lots!.some((id) => lots.includes(id)));
      expect(on.length, name).toBeGreaterThan(0);
      // and no label mixes them with lots of another station
      for (const c of on) expect(c.lots!.every((id) => lots.includes(id)), `${name}: ${c.text}`).toBe(true);
    }
  });
});
