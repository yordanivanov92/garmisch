/**
 * The map's world frame: metres, x = E − ORIGIN.E (east), z = ORIGIN.N − N (south), ETRS89 / UTM 32N.
 * OpenStreetMap WGS84 coordinates are treated as ETRS89 (the difference is under 1 m).
 */
import { tileSize, type DetailArea, type DetailAreaName } from '../../../src/data/formats';
import { toUtm } from './utm';

/** The map rectangle in UTM metres: 20 480 m x 25 600 m. */
export const MAP_BOX = { west: 646000, east: 666480, south: 5247000, north: 5272600 };
/** UTM of world (0, 0), the centre of MAP_BOX. */
export const ORIGIN = { E: 656240, N: 5259800 };
/** The logic grid: 10 m cells over the whole map. */
export const LOGIC = { W: 2048, H: 2560, mPerPx: 10 };
/** Level-3 terrain areas as inclusive level-2 tile ranges [tx0, tz0, tx1, tz1] (tx east from MAP_BOX.west, tz south from MAP_BOX.north). */
export const DETAIL_AREAS: DetailArea[] = [
  { name: 'classic', l2: [6, 8, 10, 13] },
  { name: 'zugspitze', l2: [1, 10, 3, 16] },
  { name: 'farchant', l2: [9, 2, 11, 7] },
];
/** Overpass bounding box, S,W,N,E in degrees: MAP_BOX plus about 200 m. */
export const OVERPASS_BBOX = '47.353,10.931,47.593,11.217';

const HALF_W = (MAP_BOX.east - MAP_BOX.west) / 2;    // 10 240
const HALF_H = (MAP_BOX.north - MAP_BOX.south) / 2;  // 12 800
const L2_TILE = tileSize(2);                         // 1 280

export function utmToWorld(E: number, N: number): { x: number; z: number } {
  return { x: E - ORIGIN.E, z: ORIGIN.N - N };
}

export function worldToUtm(x: number, z: number): { E: number; N: number } {
  return { E: x + ORIGIN.E, N: ORIGIN.N - z };
}

export function latLonToWorld(lat: number, lon: number): { x: number; z: number } {
  const p = toUtm(lat, lon);
  return utmToWorld(p.E, p.N);
}

/** True on the map rectangle, edges included. */
export function insideMap(x: number, z: number): boolean {
  return Math.abs(x) <= HALF_W && Math.abs(z) <= HALF_H;
}

/** The detail area whose level-2 tiles contain (x, z), or null. A point on a shared tile edge belongs to the tile east / south of it. */
export function detailAreaAt(x: number, z: number): DetailAreaName | null {
  if (!insideMap(x, z)) return null;
  const tx = Math.floor((x + HALF_W) / L2_TILE);
  const tz = Math.floor((z + HALF_H) / L2_TILE);
  for (const area of DETAIL_AREAS) {
    const [tx0, tz0, tx1, tz1] = area.l2;
    if (tx >= tx0 && tx <= tx1 && tz >= tz0 && tz <= tz1) return area.name;
  }
  return null;
}
