/**
 * The map's side of the resort status: one name entry per lift, piste and car park of the map's features (for
 * matchToMap), the area each lies in, and the lifts and pistes as the busyness needs them (queueMinutes,
 * skiersPerPiste).
 *
 * The areas are boxes in world metres (x east, z south; the world origin is UTM 32N E 656240, N 5259800, so x = E −
 * 656240 and z = 5259800 − N), drawn round where the baked features of each area lie (features.json of the bake of
 * 31 May 2026's extract). What lies in no box belongs to no area: the Ehrwalder Alm and the rest of the Tyrolean side,
 * the Eckbauer, Graseck and Gudiberg lifts, the valley's practice lifts, lifts outside the map's three areas.
 *
 * Pure: no clock, no network.
 */
import type { Lift, MapFeatures } from '../data/formats';
import type { LiftInfo } from './busyness';
import { AREA_BOXES } from './areas';
import { stationCarParks } from './carParks';
import { AREAS, normaliseName, type Area, type MapName } from './resort';

export { AREA_BOXES } from './areas';

/** A lower station below this height (m) makes a lift one that brings people up from the valley. */
const ACCESS_BELOW_M = 900;

/**
 * Lifts the resort's page lists that the map has no lift feature for (OpenStreetMap maps the rack railway as a railway,
 * not as a lift). Each gets a name entry with no map geometry (`sections` empty: matched, opened or closed from its
 * page item, never drawn), unless the map has a lift of that name in that area. `flows`: counted in queueMinutes as
 * an access lift.
 * - Zahnradbahn (Grainau / Eibsee to the Zugspitzplatt): an access lift parallel to the Seilbahn Zugspitze, so the
 *   arrivals at the Zugspitze share out over both and the cable car's queue is not overstated.
 * - Zahnradbahn-Talstrecke (the valley section from Garmisch): matched, but not counted. It feeds the Eibsee, where
 *   people go on by the cable car or the railway; counting it as a third way up would take arrivals from both.
 */
const NOT_ON_MAP: readonly { id: string; name: string; type: string; area: Area; flows: boolean }[] = Object.freeze([
  { id: 'nomap:zahnradbahn', name: 'Zahnradbahn', type: 'Zahnradbahn', area: 'zugspitze', flows: true },
  { id: 'nomap:zahnradbahn-talstrecke', name: 'Zahnradbahn-Talstrecke', type: 'Zahnradbahn', area: 'zugspitze', flows: false },
]);

/** The area whose boxes hold the point, or ''. */
function areaAt(x: number, z: number): Area | '' {
  for (const a of AREAS) {
    for (const b of AREA_BOXES[a]) if (x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1) return a;
  }
  return '';
}

export interface MapNames {
  /** One entry per lift (a lift mapped in sections: one, see mapNames), piste and car park, in the features' order
   *  (lifts, the lifts not on the map, pistes, car parks). A lift's `sections` are the map features to colour. */
  names: MapName[];
  /** The lifts that lie in an area, for queueMinutes, by the id of their name entry; `open` false until the caller
   *  sets it from the status. */
  lifts: LiftInfo[];
  /** Every piste, with its area or none (''), its length and difficulty as the map has them, for skiersPerPiste. */
  pistes: { id: string; area: Area | ''; lengthM: number; difficulty: string }[];
  /** The page's car parks that stand for the map's lots at a station (carParks.ts), by normalised page name: matched by
   *  it where no lot has the page's name. */
  stationCarParks?: Record<string, { ids: string[]; area: Area }>;
}

/**
 * One entry per lift, piste and car park of the map; area by position (AREA_BOXES); lift roles as busyness needs them.
 * - A lift mapped as sections of the same name, each starting at the station where the one below ends (the same
 *   station id; the Wankbahn's two sections meet at its middle station), is one lift: one name entry, its id the
 *   lowest section's, `sections` all of them bottom first, so the page's one item matches it and colours them all.
 *   Same-name lifts that share no station (the Bernadeinlift's t-bar and the platter beside it) stay apart, and so
 *   unmatched (matchToMap matches a name only when one feature has it).
 * - A lift's area is that of its upper station (the highest section's; a lower one's if that is in no box).
 * - A lift's role: 'access' when its lower station lies outside every box or below 900 m (it brings people up from the
 *   valley), else 'area' (the Hochalmbahn and the Gletscherbahn: cable cars inside the skiing).
 * - The lifts NOT_ON_MAP lists follow the map's lifts.
 * - A piste's area is that of its label point; a car park's, that of its position.
 */
export function mapNames(features: MapFeatures): MapNames {
  const stations = new Map(features.stations.map((s) => [s.id, s]));
  /** A lift's lower or upper station (its path's ends when the station is missing). */
  const end = (l: Lift, which: 0 | 1): { id: string; x: number; y: number; z: number } => {
    const s = stations.get(l.stationIds[which]);
    if (s) return s;
    const i = which === 0 ? 0 : l.path.length - 3;
    return { id: l.stationIds[which], x: l.path[i], y: l.path[i + 1], z: l.path[i + 2] };
  };
  // sections: a link from each section up to the one section of the same name that starts where it ends, kept only
  // where it is the one link into that section
  const up = new Map<string, Lift>();
  const into = new Map<string, number>();
  for (const l of features.lifts) {
    if (!l.name) continue;
    const next = features.lifts.filter((q) => q !== l && q.name === l.name && q.stationIds[0] === l.stationIds[1]);
    if (next.length !== 1) continue;
    up.set(l.id, next[0]);
    into.set(next[0].id, (into.get(next[0].id) ?? 0) + 1);
  }
  for (const [id, q] of [...up]) if ((into.get(q.id) ?? 0) > 1) up.delete(id);
  const lower = new Set([...up.values()].map((q) => q.id));

  const names: MapName[] = [];
  const lifts: LiftInfo[] = [];
  for (const l of features.lifts) {
    if (lower.has(l.id)) continue;                            // a section above another: part of that lift
    const chain: Lift[] = [l];
    for (let q = up.get(l.id); q && !chain.includes(q) && chain.length < 8; q = up.get(q.id)) chain.push(q);
    let area: Area | '' = '';
    for (let i = chain.length - 1; i >= 0 && area === ''; i--) {
      const top = end(chain[i], 1);
      area = areaAt(top.x, top.z);
    }
    names.push({
      id: l.id, kind: 'lift', name: l.name, ref: l.ref ?? '', area, ...(chain.length > 1 ? { sections: chain.map((q) => q.id) } : {}),
    });
    if (area === '') continue;
    const bottom = end(l, 0);
    const role = areaAt(bottom.x, bottom.z) === '' || bottom.y < ACCESS_BELOW_M ? 'access' : 'area';
    lifts.push({ id: l.id, type: l.type, lengthM: chain.reduce((sum, q) => sum + q.lengthM, 0), area, open: false, role });
  }
  for (const n of NOT_ON_MAP) {
    if (names.some((m) => m.kind === 'lift' && m.area === n.area && normaliseName(m.name) === normaliseName(n.name))) continue;
    names.push({ id: n.id, kind: 'lift', name: n.name, ref: '', area: n.area, sections: [] });
    if (n.flows) lifts.push({ id: n.id, type: n.type, area: n.area, open: false, role: 'access' });
  }
  const pistes: MapNames['pistes'] = [];
  for (const p of features.pistes) {
    const area = areaAt(p.label[0], p.label[2]);
    names.push({ id: p.id, kind: 'piste', name: p.name, ref: p.ref ?? '', area });
    pistes.push({ id: p.id, area, lengthM: p.lengthM, difficulty: p.difficulty });
  }
  for (const c of features.carParks) names.push({ id: c.id, kind: 'parking', name: c.name ?? '', ref: '', area: areaAt(c.x, c.z) });
  return { names, lifts, pistes, stationCarParks: stationCarParks(features) };
}
