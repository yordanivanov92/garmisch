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
import { AREAS, type Area, type MapName } from './resort';

type Box = { x0: number; z0: number; x1: number; z1: number };

/**
 * The areas as boxes in world metres, from the baked lifts and pistes (see the module header for the axes).
 * - zugspitze: the Zugspitzplatt and the glacier, from the summit stations (Seilbahn Zugspitze, Tiroler Zugspitzbahn,
 *   Gletscherbahn, z ≈ 5900) over the Platt's lifts and runs (Sonnenkar, Wetterwandeck, Weisses Tal, Brunntal; x −7320
 *   to −4940, z 6650 to 8280, 2030 m to 2650 m) to the Brunntal lift's lower station; and the Riffelriß run (piste 30,
 *   which the resort lists under the Zugspitze), without the Eibsee station below it.
 * - garmisch-classic: Hausberg, Kreuzeck, Alpspitze and Osterfelder: the lifts and runs from the Hausberg and
 *   Kochelberg runs in the east (x 2500) to the Osterfelderkopf in the south-west (x −1680, z 4410); north to z −400,
 *   so that the lower ends of the valley runs are in and the Hausberg's practice lift by the valley station is not.
 * - wank: the Wank's top, round the Wankbahn's upper station (its middle station, at x 4070, is outside).
 */
export const AREA_BOXES: Readonly<Record<Area, readonly Readonly<Box>[]>> = Object.freeze({
  zugspitze: Object.freeze([
    Object.freeze({ x0: -7400, z0: 5800, x1: -4800, z1: 8400 }),
    Object.freeze({ x0: -7300, z0: 2400, x1: -6500, z1: 4800 }),
  ]),
  'garmisch-classic': Object.freeze([Object.freeze({ x0: -1800, z0: -400, x1: 2700, z1: 4500 })]),
  wank: Object.freeze([Object.freeze({ x0: 4400, z0: -4800, x1: 6200, z1: -3000 })]),
});

/** A lower station below this height (m) makes a lift one that brings people up from the valley. */
const ACCESS_BELOW_M = 900;

/** The area whose boxes hold the point, or ''. */
function areaAt(x: number, z: number): Area | '' {
  for (const a of AREAS) {
    for (const b of AREA_BOXES[a]) if (x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1) return a;
  }
  return '';
}

export interface MapNames {
  /** One entry per lift, piste and car park, in the features' order (lifts, pistes, car parks). */
  names: MapName[];
  /** The lifts that lie in an area, for queueMinutes; `open` false until the caller sets it from the status. */
  lifts: LiftInfo[];
  /** Every piste, with its area or none (''), its length and difficulty as the map has them, for skiersPerPiste. */
  pistes: { id: string; area: Area | ''; lengthM: number; difficulty: string }[];
}

/**
 * One entry per lift, piste and car park of the map; area by position (AREA_BOXES); lift roles as busyness needs them.
 * - A lift's area is that of its upper station; a lift section whose upper station is in no box takes the area of the
 *   section of the same name that continues from it (the Wankbahn's lower section).
 * - A lift's role: 'access' when its lower station lies outside every box or below 900 m (it brings people up from the
 *   valley), else 'area' (the Hochalmbahn and the Gletscherbahn: cable cars inside the skiing).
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
  const liftArea = new Map<string, Area | ''>();
  for (const l of features.lifts) {
    const top = end(l, 1);
    liftArea.set(l.id, areaAt(top.x, top.z));
  }
  // sections of one lift: follow the same name up through shared stations (a few steps at most)
  for (const l of features.lifts) {
    let at = l;
    for (let step = 0; step < 4 && liftArea.get(l.id) === ''; step++) {
      const next = features.lifts.find((q) => q !== at && q.name === l.name && q.stationIds[0] === at.stationIds[1]);
      if (!next) break;
      liftArea.set(l.id, liftArea.get(next.id) ?? '');
      at = next;
    }
  }

  const names: MapName[] = [];
  const lifts: LiftInfo[] = [];
  for (const l of features.lifts) {
    const area = liftArea.get(l.id) ?? '';
    names.push({ id: l.id, kind: 'lift', name: l.name, ref: l.ref ?? '', area });
    if (area === '') continue;
    const bottom = end(l, 0);
    const role = areaAt(bottom.x, bottom.z) === '' || bottom.y < ACCESS_BELOW_M ? 'access' : 'area';
    lifts.push({ id: l.id, type: l.type, lengthM: l.lengthM, area, open: false, role });
  }
  const pistes: MapNames['pistes'] = [];
  for (const p of features.pistes) {
    const area = areaAt(p.label[0], p.label[2]);
    names.push({ id: p.id, kind: 'piste', name: p.name, ref: p.ref ?? '', area });
    pistes.push({ id: p.id, area, lengthM: p.lengthM, difficulty: p.difficulty });
  }
  for (const c of features.carParks) names.push({ id: c.id, kind: 'parking', name: c.name ?? '', ref: '', area: areaAt(c.x, c.z) });
  return { names, lifts, pistes };
}
