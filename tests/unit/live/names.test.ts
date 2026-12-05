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
      const lifts = m.names.filter((n) => n.kind === 'lift');
      // every map lift is drawn by exactly one entry: its own, or (a section) the lift it is part of
      const drawnBy = lifts.flatMap((n) => n.sections ?? [n.id]);
      expect([...drawnBy].sort()).toEqual(features.lifts.map((l) => l.id).sort());
      for (const n of lifts.filter((q) => q.sections && q.sections.length > 0)) {
        const secs = (n.sections as string[]).map((id) => features.lifts.find((l) => l.id === id)!);
        expect([secs.length > 1, secs[0].id], n.id).toEqual([true, n.id]);
        // sections of one name, each starting at the station where the one below ends
        for (let i = 1; i < secs.length; i++) {
          expect([secs[i].name, secs[i].stationIds[0]], n.id).toEqual([n.name, secs[i - 1].stationIds[1]]);
        }
      }
      // the lifts the map lacks: no geometry, after the map's lifts
      const noMap = lifts.filter((n) => n.sections?.length === 0);
      expect(lifts.slice(lifts.length - noMap.length)).toEqual(noMap);
      const want = [
        ...features.lifts.filter((l) => lifts.some((n) => n.id === l.id)).map((l) => ['lift', l.id, l.name, l.ref ?? '']),
        ...noMap.map((n) => ['lift', n.id, n.name, '']),
        ...features.pistes.map((p) => ['piste', p.id, p.name, p.ref ?? '']),
        ...features.carParks.map((c) => ['parking', c.id, c.name ?? '', '']),
      ];
      expect(m.names.map((n) => [n.kind, n.id, n.name, n.ref])).toEqual(want);
      expect(new Set(m.names.map((n) => n.id)).size).toBe(m.names.length);
      for (const n of m.names) expect(n.area === '' || AREAS.includes(n.area), n.id).toBe(true);
      const areaOf = new Map(m.names.map((n) => [n.id, n.area]));
      // lifts: those in an area, each with its area and a role, not yet open (the caller sets that from the status);
      // a lift in sections as long as they are together
      expect(m.lifts.map((l) => l.id).filter((id) => !id.startsWith('nomap:')))
        .toEqual(lifts.filter((n) => n.area !== '' && n.sections?.length !== 0).map((n) => n.id));
      for (const l of m.lifts) {
        const n = lifts.find((q) => q.id === l.id)!;
        const len = n.sections?.length === 0 ? undefined
          : (n.sections ?? [n.id]).reduce((sum, id) => sum + features.lifts.find((q) => q.id === id)!.lengthM, 0);
        const type = n.sections?.length === 0 ? 'Zahnradbahn' : features.lifts.find((q) => q.id === l.id)?.type;
        expect([l.area, l.type, l.lengthM, l.open], l.id).toEqual([areaOf.get(l.id), type, len, false]);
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
      'Seilbahn Zugspitze': 'Seilbahn Zugspitze',
      Gletscherbahn: 'Zugspitz-Gletscherbahn', 'Sonnenkar (6er-Sesselbahn)': 'Sonnenkar', 'Wetterwandeck (6er-Sesselbahn)': 'Wetterwandeckbahn',
      'Skilift Weißes Tal': 'Weisses Tal', Brunntallift: 'Brunntal',
      Alpspitzbahn: 'Alpspitzbahn', Hochalmbahn: 'Hochalmbahn', Kreuzeckbahn: 'Kreuzeckbahn', Adamswiesenlift: 'Adamswiesenlift',
      'Kreuzwankl (8er-Sesselbahn)': 'Kreuzwankl Ski Express', Hausbergbahn: 'Hausbergbahn', Übungslift: null,
      'Rimmlermoos-Lift I': 'Rimmlermooslift 1', 'Rimmlermoos-Lift II': 'Rimmlermooslift 2', 'Zauberteppich Kinderland': 'Kinderland',
      Trögllift: 'Trögllift', 'Kandahar-Express (4er-Sesselbahn)': 'Kandahar-Express', 'Hexenkesselbahn (2er-Sesselbahn)': 'Hexenkesselbahn',
      Kreuzeckzubringer: 'Kreuzeck-Zubringer', 'Längenfelderbahn (2er-Sesselbahn)': 'Längenfelderbahn', Osterfelderkopflift: 'Osterfelderkopflift',
      // the rack railway is not a lift on this map: matched to its entry without geometry
      Zahnradbahn: 'Zahnradbahn', 'Zahnradbahn-Talstrecke': 'Zahnradbahn-Talstrecke',
      // the Wankbahn is mapped in two sections meeting at its middle station: one lift, drawn as both
      Wankbahn: 'Wankbahn',
      // two map lifts of that name that share no station (a t-bar and a short platter beside it): not matched
      Bernadeinlift: null,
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
    // what an item colours: the Wankbahn's item both of its sections; the railway's nothing
    const sections = (name: string): readonly string[] => {
      const f = found.find((q) => items[q.item].name === name)!;
      const n = byId.get(f.id as string)!;
      return n.sections ?? [n.id];
    };
    // (however many sections a bake draws the Wankbahn as, its one item colours all of them)
    const wank = FEATURES.lifts.filter((l) => l.name === 'Wankbahn');
    expect(wank.length).toBeGreaterThan(0);
    expect([...sections('Wankbahn')].sort()).toEqual(wank.map((l) => l.id).sort());
    expect([sections('Zahnradbahn'), sections('Zahnradbahn-Talstrecke')]).toEqual([[], []]);
    // the Bernadeinlift's features share no station: none is drawn as a section of another
    const bernadein = FEATURES.lifts.filter((l) => l.name === 'Bernadeinlift');
    expect(bernadein.length).toBeGreaterThan(0);
    expect(bernadein.every((l) => byId.get(l.id)?.sections === undefined)).toBe(true);
  });

  test('access and area roles', () => {
    // As sets: how many features (sections) a bake draws a lift or a run as changes from bake to bake; the area and the
    // role of each do not. A lift's feature counts by the name entry that draws it (its own, or the lift it is part of).
    const set = <V>(xs: V[]): V[] => [...new Map(xs.map((x) => [JSON.stringify(x), x])).values()]
      .sort((p, q) => JSON.stringify(p).localeCompare(JSON.stringify(q)));
    const entriesOf = (name: string) => {
      const ids = FEATURES.lifts.filter((q) => q.name === name).map((q) => q.id);
      expect(ids.length, name).toBeGreaterThan(0);
      return m.names.filter((n) => n.kind === 'lift' && (n.sections ?? [n.id]).some((id) => ids.includes(id)));
    };
    const roles = (name: string) => set(entriesOf(name).map((n) => {
      const l = m.lifts.find((x) => x.id === n.id);
      return [l?.area ?? '', l?.role ?? null];
    }));
    expect(roles('Seilbahn Zugspitze')).toEqual([['zugspitze', 'access']]);
    expect(roles('Tiroler Zugspitzbahn')).toEqual([['zugspitze', 'access']]);
    expect(roles('Zugspitz-Gletscherbahn')).toEqual([['zugspitze', 'area']]);
    expect(roles('Hochalmbahn')).toEqual([['garmisch-classic', 'area']]);
    for (const name of ['Kreuzeckbahn', 'Alpspitzbahn', 'Hausbergbahn']) expect(roles(name), name).toEqual([['garmisch-classic', 'access']]);
    // the Wankbahn: from the valley, and as long as all the sections it is drawn as
    expect(roles('Wankbahn')).toEqual([['wank', 'access']]);
    for (const n of entriesOf('Wankbahn')) {
      const length = (n.sections ?? [n.id]).reduce((sum, id) => sum + FEATURES.lifts.find((q) => q.id === id)!.lengthM, 0);
      expect(m.lifts.find((x) => x.id === n.id)!.lengthM).toBeCloseTo(length, 6);
    }
    // the rack railway is not a lift on this map (OpenStreetMap maps it as a railway): an access lift without geometry,
    // counted with the cable car; its valley section is matched but not counted (it feeds both)
    expect(FEATURES.lifts.filter((q) => /zahnradbahn/i.test(q.name))).toEqual([]);
    expect(m.lifts.filter((l) => l.id.startsWith('nomap:'))).toEqual([
      { id: 'nomap:zahnradbahn', type: 'Zahnradbahn', area: 'zugspitze', open: false, role: 'access' },
    ]);
    const zugAccess = m.lifts.filter((l) => l.area === 'zugspitze' && l.role === 'access').map((l) => m.names.find((n) => n.id === l.id)?.name);
    expect(set(zugAccess)).toEqual(['Seilbahn Zugspitze', 'Tiroler Zugspitzbahn', 'Zahnradbahn']);
    // lifts and pistes of the Ehrwalder Alm, the Tyrolean side and the valley around belong to no area
    for (const name of ['Ehrwalder Almbahn', 'Ganghofer Blitz', 'Eckbauerbahn', 'Graseckbahn', 'Hausberg']) {
      expect(roles(name), name).toEqual([['', null]]);
    }
    const areasOf = (name: string): (Area | '')[] => {
      const areas = FEATURES.pistes.filter((p) => p.name === name).map((p) => m.pistes.find((q) => q.id === p.id)!.area);
      expect(areas.length, name).toBeGreaterThan(0);
      return set(areas);
    };
    // a run's area is that of its label point: a bake that draws a long run in parts may label a lower part outside
    // every area, never in another one
    const inAreas = (name: string) => areasOf(name).filter((a) => a !== '');
    expect(inAreas('Riffelabfahrt')).toEqual(['zugspitze']);
    expect(inAreas('Kandahar-Abfahrt')).toEqual(['garmisch-classic']);
    expect(areasOf('Neue Welt Abfahrt')).toEqual(['']);                      // the Tyrolean side
    expect(areasOf('Panoramaabfahrt')).toEqual(['', 'zugspitze']);            // one on the Ehrwalder Alm, one on the Platt
    // every area has lifts
    for (const a of AREAS) expect(m.lifts.some((l) => l.area === a), a).toBe(true);
  });
});
