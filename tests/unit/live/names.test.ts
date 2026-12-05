import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { MapFeatures } from '../../../src/data/formats';
import { AREA_BOXES, mapNames } from '../../../src/live/names';
import { AREAS, matchToMap, parseFacilities, type Area, type StatusItem } from '../../../src/live/resort';
import { makeResortHtml, type GroupSpec } from './makeResortHtml';

// The map's features: the real bake when it is there (it is not committed), else the fixture map Vitest's global
// setup writes. The tests that name real lifts and pistes need the real bake and are skipped without it.
const REAL = join(__dirname, '../../../public/data/features.json');
const FIXTURE = join(__dirname, '../../../.cache/fixtures/map/features.json');
const real = existsSync(REAL);
const FEATURES = JSON.parse(readFileSync(real ? REAL : FIXTURE, 'utf8')) as MapFeatures;

describe('the map name table', () => {
  test('every lift and piste has one name entry and an area or none', () => {
    for (const features of [FEATURES, { ...FEATURES, carParks: [] }]) {
      const m = mapNames(features);
      const want = [
        ...features.lifts.map((l) => ['lift', l.id, l.name, l.ref ?? '']),
        ...features.pistes.map((p) => ['piste', p.id, p.name, p.ref ?? '']),
        ...features.carParks.map((c) => ['parking', c.id, c.name ?? '', '']),
      ];
      expect(m.names.map((n) => [n.kind, n.id, n.name, n.ref])).toEqual(want);
      expect(new Set(m.names.map((n) => n.id)).size).toBe(m.names.length);
      for (const n of m.names) expect(n.area === '' || AREAS.includes(n.area), n.id).toBe(true);
      const areaOf = new Map(m.names.map((n) => [n.id, n.area]));
      // lifts: those in an area, each with its area and a role, not yet open (the caller sets that from the status)
      expect(m.lifts.map((l) => l.id)).toEqual(features.lifts.filter((l) => areaOf.get(l.id) !== '').map((l) => l.id));
      for (const l of m.lifts) {
        const f = features.lifts.find((q) => q.id === l.id);
        expect([l.area, l.type, l.lengthM, l.open], l.id).toEqual([areaOf.get(l.id), f?.type, f?.lengthM, false]);
        expect(['access', 'area']).toContain(l.role);
      }
      // pistes: every one, with its area or none, its length and difficulty from the map
      expect(m.pistes).toEqual(features.pistes.map((p) => ({ id: p.id, area: areaOf.get(p.id), lengthM: p.lengthM, difficulty: p.difficulty })));
    }
    // the boxes: world metres, well formed, and no two areas overlapping
    expect(Object.isFrozen(AREA_BOXES)).toBe(true);
    expect(Object.keys(AREA_BOXES).sort()).toEqual([...AREAS].sort());
    const all = AREAS.flatMap((a) => AREA_BOXES[a].map((b) => ({ a, ...b })));
    for (const b of all) expect(b.x0 < b.x1 && b.z0 < b.z1, b.a).toBe(true);
    for (const p of all) {
      for (const q of all) {
        if (p.a !== q.a) expect(p.x1 <= q.x0 || q.x1 <= p.x0 || p.z1 <= q.z0 || q.z1 <= p.z0, `${p.a} and ${q.a}`).toBe(true);
      }
    }
  });
});

/** The resort's lift and piste names as plain strings (the names only: nothing of the page itself). */
const PAGE_LIFTS: Record<Area, string[]> = {
  zugspitze: ['Seilbahn Zugspitze', 'Zahnradbahn', 'Zahnradbahn-Talstrecke', 'Gletscherbahn', 'Sonnenkar (6er-Sesselbahn)',
    'Wetterwandeck (6er-Sesselbahn)', 'Skilift Weißes Tal', 'Brunntallift'],
  'garmisch-classic': ['Alpspitzbahn', 'Hochalmbahn', 'Kreuzeckbahn', 'Adamswiesenlift', 'Kreuzwankl (8er-Sesselbahn)', 'Hausbergbahn',
    'Übungslift', 'Rimmlermoos-Lift I', 'Rimmlermoos-Lift II', 'Zauberteppich Kinderland', 'Trögllift', 'Kandahar-Express (4er-Sesselbahn)',
    'Hexenkesselbahn (2er-Sesselbahn)', 'Kreuzeckzubringer', 'Bernadeinlift', 'Längenfelderbahn (2er-Sesselbahn)', 'Osterfelderkopflift'],
  wank: ['Wankbahn'],
};
const PAGE_PISTES: Partial<Record<Area, string[]>> = {
  zugspitze: ['Aspen Run (1)', 'Sonnenkar (2)', 'Weißes Tal (3)', 'Oberes Weißes Tal (4)', 'Weißes Tal Süd (5)', 'Zufahrt Sonnalpin (6)',
    'Wetterwandeck West (7)', 'Wetterwandeck (8)', 'Panoramaabfahrt (9)', 'Super-G (10)', 'Brunntal (11)', 'Abfahrt Riffelriß (30)'],
  'garmisch-classic': ['Kochelberg-Abfahrt Oben', 'Kochelberg-Abfahrt Unten', 'Horn-Abfahrt', 'Skiroute Standard-Tonihütte',
    'Olympia Oben', 'Olympia Unten', 'Kandahar 5a Oben', 'Kandahar 5a Unten', 'Kandahar 5b Oben', 'Kandahar 5b Unten',
    'Bayernhaus-Abfahrt', 'Kreuzwankl-Abfahrten', 'Trögllifthang', 'Kreuzwankl-Umfahrung', 'Kreuzjoch-Hexenkessel Skiweg',
    'Hexenkessel', 'Oberer Skiweg', 'Rimmlermoos', 'Mittlerer Skiweg', 'Osterfelder-Abfahrt', 'Bernadein-Abfahrt',
    'Längenfelder-Abfahrt I', 'Längenfelder-Abfahrt II', 'Hochalmweg'],
};

/** A lift and piste page built by the test helper from the names above, as the parser reads it. */
function pageItems(): StatusItem[] {
  const spec: GroupSpec[] = AREAS.flatMap((area) => [
    { area, group: 'lifts' as const, rows: PAGE_LIFTS[area].map((name) => ({ name, type: 'Lift', state: 'open' })) },
    ...(PAGE_PISTES[area] ? [{ area, group: 'slopes' as const, rows: PAGE_PISTES[area].map((name) => ({ name, type: 'Piste', state: 'open' })) }] : []),
  ]);
  const r = parseFacilities(makeResortHtml(spec));
  if (!r.ok) throw new Error(r.reason);
  return r.items;
}

describe.skipIf(!real)('on the real map', () => {
  const m = mapNames(FEATURES);
  const lift = (name: string) => {
    const l = FEATURES.lifts.filter((q) => q.name === name);
    expect(l.length, name).toBeGreaterThan(0);
    return l.map((q) => m.lifts.find((x) => x.id === q.id) ?? { id: q.id, area: '', role: undefined });
  };

  test('the resort page items match the map', () => {
    const items = pageItems();
    const found = matchToMap(items, m.names);
    const byId = new Map(m.names.map((n) => [n.id, n]));
    // each item matches one map feature of its kind and area (or of no area), or none; no feature is matched twice
    const ids = found.flatMap((f) => (f.id === null ? [] : [f.id]));
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of found) {
      if (f.id === null) continue;
      const it = items[f.item], n = byId.get(f.id);
      expect(n?.kind).toBe(it.group === 'lifts' ? 'lift' : 'piste');
      expect([it.area, ''], it.name).toContain(n?.area);
    }
    const matched = (group: StatusItem['group']): Record<string, string | null> =>
      Object.fromEntries(found.filter((f) => items[f.item].group === group).map((f) => [items[f.item].name, f.id && byId.get(f.id)!.name]));
    expect(matched('lifts')).toEqual({
      'Seilbahn Zugspitze': 'Seilbahn Zugspitze', Zahnradbahn: null, 'Zahnradbahn-Talstrecke': null,
      Gletscherbahn: 'Zugspitz-Gletscherbahn', 'Sonnenkar (6er-Sesselbahn)': 'Sonnenkar', 'Wetterwandeck (6er-Sesselbahn)': 'Wetterwandeckbahn',
      'Skilift Weißes Tal': 'Weisses Tal', Brunntallift: 'Brunntal',
      Alpspitzbahn: 'Alpspitzbahn', Hochalmbahn: 'Hochalmbahn', Kreuzeckbahn: 'Kreuzeckbahn', Adamswiesenlift: 'Adamswiesenlift',
      'Kreuzwankl (8er-Sesselbahn)': 'Kreuzwankl Ski Express', Hausbergbahn: 'Hausbergbahn', Übungslift: null,
      'Rimmlermoos-Lift I': 'Rimmlermooslift 1', 'Rimmlermoos-Lift II': 'Rimmlermooslift 2', 'Zauberteppich Kinderland': 'Kinderland',
      Trögllift: 'Trögllift', 'Kandahar-Express (4er-Sesselbahn)': 'Kandahar-Express', 'Hexenkesselbahn (2er-Sesselbahn)': 'Hexenkesselbahn',
      Kreuzeckzubringer: 'Kreuzeck-Zubringer', 'Längenfelderbahn (2er-Sesselbahn)': 'Längenfelderbahn', Osterfelderkopflift: 'Osterfelderkopflift',
      // two map lifts of that name each (a lift mapped in two sections): not matched rather than half coloured
      Bernadeinlift: null, Wankbahn: null,
    });
    expect(matched('slopes')).toEqual({
      'Aspen Run': 'Aspen Run', Sonnenkar: 'Sonnenkar', 'Weißes Tal': 'Weißes Tal', 'Oberes Weißes Tal': 'Oberes weißes Tal',
      'Weißes Tal Süd': 'Weißes Tal Süd', 'Zufahrt Sonnalpin': 'Zufahrt Sonnalpin', 'Wetterwandeck West': 'Wetterwandeck West',
      Wetterwandeck: 'Wetterwandeck', Panoramaabfahrt: 'Panoramaabfahrt', 'Super-G': 'Super-G', Brunntal: 'Brunntal',
      'Abfahrt Riffelriß': 'Riffelabfahrt',
      // the page splits these runs where the map has one (or two overlapping) features: no guess
      'Kochelberg-Abfahrt Oben': null, 'Kochelberg-Abfahrt Unten': null, 'Olympia Oben': null, 'Olympia Unten': null,
      'Kandahar 5a Oben': null, 'Kandahar 5a Unten': null, 'Kandahar 5b Oben': null, 'Kandahar 5b Unten': null,
      'Horn-Abfahrt': 'Horn-Abfahrt', 'Skiroute Standard-Tonihütte': 'Standard-Tonihütten Abfahrt', 'Bayernhaus-Abfahrt': 'Bayernhaus-Abfahrt',
      'Kreuzwankl-Abfahrten': 'Kreuzwankl-Abfahrt', Trögllifthang: 'Trögllifthang', 'Kreuzwankl-Umfahrung': 'Kreuzwankl-Umfahrung',
      'Kreuzjoch-Hexenkessel Skiweg': 'Kreuzjoch-Hexenkessel', Hexenkessel: 'Hexenkessel', 'Oberer Skiweg': 'Oberer Skiweg',
      Rimmlermoos: 'Rimmlermoos-Abfahrt', 'Mittlerer Skiweg': 'Mittlerer Skiweg', 'Osterfelder-Abfahrt': 'Osterfelder-Abfahrt',
      'Bernadein-Abfahrt': 'Bernadein-Abfahrt', 'Längenfelder-Abfahrt I': 'Längenfelder Abfahrt I',
      'Längenfelder-Abfahrt II': 'Längenfelder Abfahrt II', Hochalmweg: 'Hochalmweg',
    });
    for (const name of ['Kreuzeckbahn', 'Hausbergbahn', 'Alpspitzbahn', 'Gletscherbahn', 'Sonnenkar (6er-Sesselbahn)']) {
      expect(matched('lifts')[name], name).not.toBeNull();
    }
  });

  test('access and area roles', () => {
    const roles = (name: string) => lift(name).map((l) => [l.area, l.role]);
    expect(roles('Seilbahn Zugspitze')).toEqual([['zugspitze', 'access']]);
    expect(roles('Tiroler Zugspitzbahn')).toEqual([['zugspitze', 'access']]);
    expect(roles('Zugspitz-Gletscherbahn')).toEqual([['zugspitze', 'area']]);
    expect(roles('Hochalmbahn')).toEqual([['garmisch-classic', 'area']]);
    for (const name of ['Kreuzeckbahn', 'Alpspitzbahn', 'Hausbergbahn']) expect(roles(name), name).toEqual([['garmisch-classic', 'access']]);
    // the Wankbahn is mapped in two sections; both bring people up from the valley
    expect(roles('Wankbahn')).toEqual([['wank', 'access'], ['wank', 'access']]);
    // the rack railway is not a lift on this map (OSM maps it as a railway); were it one, it would be an access lift
    for (const l of FEATURES.lifts.filter((q) => /zahnradbahn/i.test(q.name))) expect(m.lifts.find((x) => x.id === l.id)?.role).toBe('access');
    // lifts and pistes of the Ehrwalder Alm, the Tyrolean side and the valley around belong to no area
    for (const name of ['Ehrwalder Almbahn', 'Ganghofer Blitz', 'Eckbauerbahn', 'Graseckbahn', 'Hausberg']) {
      expect(roles(name), name).toEqual([['', undefined]]);
    }
    const pisteArea = (name: string): (Area | '')[] =>
      FEATURES.pistes.filter((p) => p.name === name).map((p) => m.pistes.find((q) => q.id === p.id)!.area);
    expect(pisteArea('Riffelabfahrt')).toEqual(['zugspitze']);
    expect(pisteArea('Kandahar-Abfahrt')).toEqual(['garmisch-classic']);
    expect(pisteArea('Neue Welt Abfahrt')).toEqual(['', '']);
    expect(pisteArea('Panoramaabfahrt').sort()).toEqual(['', 'zugspitze']);    // one on the Ehrwalder Alm, one on the Platt
    // every area has lifts
    for (const a of AREAS) expect(m.lifts.some((l) => l.area === a), a).toBe(true);
  });
});
