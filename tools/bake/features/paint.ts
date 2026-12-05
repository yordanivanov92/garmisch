/**
 * The paint table (MapFeatures.paint): index = a mask's snowId. paint[0] is none; then one entry per piste segment
 * ("seg:{index}"), then one per nordic track (its id); at most 4095 snow entries (12 bits in the mask).
 *
 * Infrastructure has no entries (a mask stores its kind, formats.ts INFRA_KINDS); selectInfrastructure picks what is
 * painted, for the features report's verdicts and for the masks bake, which reads the geometry from the extract:
 * road_major (motorway, trunk, primary and their links), road_minor (secondary, tertiary and links), railway (rail,
 * narrow_gauge, light_rail, funicular), lake (water polygons of at least 500 m² except water=river), river (water=river
 * polygons, waterway=riverbank, and waterway=river lines, inside such polygons too), parking (polygons of at least 500 m²
 * whose every piece on level 2's grid is at least 500 m² too, so none paints as scattered dots; the others keep their
 * features.json marker but are not painted); each by OSM id ascending. Tunnels and covered ways are not painted;
 * neither is anything wholly off the map.
 */
import { levelSpacing, type PaintEntry, type PaintKind } from '../../../src/data/formats';
import { linesOf, osmId, ringsOf, type OsmElement, type XZ } from '../lib/osm';
import { MAP_BOX } from '../lib/world';
import { clipLine, clipRing, cmpOsmId, insideRing, length2, longest, pointAt2, ringArea } from './common';
import type { Verdicts } from './points';

export const LAKE_PAINT_M2 = 500;
export const PARKING_PAINT_M2 = 500;
/** Level 2's pixel (formats.ts levelSpacing(2)): each piece of a painted parking polygon on it is PARKING_PAINT_M2 or more. */
const FINE_PIXEL_M = levelSpacing(2);
/** The masks' grid: pixel (i, j) of a level has its centre at (−HALF_W + (i + ½) s, −HALF_H + (j + ½) s). */
const HALF_W = (MAP_BOX.east - MAP_BOX.west) / 2;
const HALF_H = (MAP_BOX.north - MAP_BOX.south) / 2;
const MAJOR = /^(motorway|trunk|primary)(_link)?$/;
const MINOR = /^(secondary|tertiary)(_link)?$/;
const RAILWAY = /^(rail|narrow_gauge|light_rail|funicular)$/;

export interface Infrastructure { roads: OsmElement[]; railways: OsmElement[]; water: OsmElement[]; waterways: OsmElement[]; parking: OsmElement[] }

const underground = (e: OsmElement): boolean => (e.tags.tunnel !== undefined && e.tags.tunnel !== 'no') || e.tags.covered === 'yes';
const onMapLine = (e: OsmElement): boolean => linesOf(e).some((l) => clipLine(l).length > 0);
const polygons = (e: OsmElement): { outer: XZ[][]; inner: XZ[][] } => ringsOf(e);
const onMapPolygon = (e: OsmElement): boolean => polygons(e).outer.some((r) => clipRing(r) !== null);
const polygonArea = (e: OsmElement): number => {
  const { outer, inner } = polygons(e);
  return outer.reduce((s, r) => s + ringArea(r), 0) - inner.reduce((s, r) => s + ringArea(r), 0);
};
/**
 * The pieces, in m², of the level-2 pixels whose centres lie inside the polygon (outer rings minus inner rings),
 * connected through edges and corners (8 neighbours), largest first. A narrow or diagonal polygon, or a narrow arm of
 * one, paints as separate dots there; a pixel touching the rest only at a corner does not (the app's bilinear draw
 * joins it).
 */
export function footprintPieces(outer: XZ[][], inner: XZ[][]): number[] {
  const s = FINE_PIXEL_M;
  const xs = outer.flat().map((p) => p.x), zs = outer.flat().map((p) => p.z);
  const i0 = Math.floor((Math.min(...xs) + HALF_W) / s), i1 = Math.floor((Math.max(...xs) + HALF_W) / s);
  const j0 = Math.floor((Math.min(...zs) + HALF_H) / s), j1 = Math.floor((Math.max(...zs) + HALF_H) / s);
  const w = i1 - i0 + 1;
  const inside = new Set<number>();
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const c = { x: -HALF_W + (i + 0.5) * s, z: -HALF_H + (j + 0.5) * s };
      if (outer.some((r) => insideRing(c, r)) && !inner.some((r) => insideRing(c, r))) inside.add((j - j0) * w + (i - i0));
    }
  }
  const pieces: number[] = [];
  const seen = new Set<number>();
  for (const k0 of inside) {
    if (seen.has(k0)) continue;
    let n = 0;
    const stack = [k0];
    seen.add(k0);
    while (stack.length) {
      const k = stack.pop()!;
      n++;
      const i = k % w;
      for (const di of [-1, 0, 1]) {
        if (i + di < 0 || i + di >= w) continue;
        for (const dj of [-1, 0, 1]) {
          const nk = k + di + dj * w;
          if ((di || dj) && nk >= 0 && inside.has(nk) && !seen.has(nk)) { seen.add(nk); stack.push(nk); }
        }
      }
    }
    pieces.push(n * s * s);
  }
  return pieces.sort((a, b) => b - a);
}
const firstOnly = (es: OsmElement[]): OsmElement[] => {
  const seen = new Set<string>();
  return [...es].sort((a, b) => cmpOsmId(osmId(a), osmId(b))).filter((e) => !seen.has(osmId(e)) && !!seen.add(osmId(e)));
};

/** The most snow entries a mask can address (snowId has 12 bits; 0 is none). */
export const MAX_SNOW_ID = 4095;

export type InfraVerdicts = { roads: Verdicts; railways: Verdicts; water: Verdicts; waterways: Verdicts; parking: Verdicts };
/** A painted infrastructure element: lines (ribbons) or a polygon. */
/** `rivers`, on river polygons only: the names of the river centre lines whose middle lies inside it, sorted. */
export interface InfraElement { kind: PaintKind; element: OsmElement; polygon: boolean; rivers?: string[] }

export interface PaintBake {
  paint: PaintEntry[];
  /** Paint id of segment i is segmentBase + i; of nordic track k, nordicBase + k. */
  segmentBase: number;
  nordicBase: number;
  verdicts: InfraVerdicts;
}

export function bakePaint(segmentCount: number, nordicIds: string[], infra: Infrastructure): PaintBake {
  const paint: PaintEntry[] = [{ kind: 'none', ref: null }];
  const segmentBase = paint.length;
  for (let i = 0; i < segmentCount; i++) paint.push({ kind: 'piste', ref: `seg:${i}` });
  const nordicBase = paint.length;
  for (const id of nordicIds) paint.push({ kind: 'nordic', ref: id });
  if (paint.length - 1 > MAX_SNOW_ID) throw new Error(`${paint.length - 1} snow paint entries; a mask addresses at most ${MAX_SNOW_ID}`);
  return { paint, segmentBase, nordicBase, verdicts: selectInfrastructure(infra).verdicts };
}

/** The infrastructure the masks paint, by kind in the order of the module comment, each kind by OSM id; with verdicts. */
export function selectInfrastructure(infra: Infrastructure): { painted: InfraElement[]; verdicts: InfraVerdicts } {
  const verdicts: InfraVerdicts = { roads: new Map(), railways: new Map(), water: new Map(), waterways: new Map(), parking: new Map() };
  const kinds = new Map<PaintKind, InfraElement[]>([['road_major', []], ['road_minor', []], ['railway', []], ['lake', []], ['river', []], ['parking', []]]);
  const add = (kind: PaintKind, e: OsmElement, v: Verdicts, polygon = false) => {
    kinds.get(kind)!.push({ kind, element: e, polygon });
    v.set(osmId(e), true);
  };

  for (const e of firstOnly(infra.roads)) {
    const v = verdicts.roads;
    const kind = MAJOR.test(e.tags.highway) ? 'road_major' : MINOR.test(e.tags.highway) ? 'road_minor' : null;
    if (!kind) v.set(osmId(e), { reason: 'unsupported_type', note: `highway=${e.tags.highway}` });
    else if (underground(e)) v.set(osmId(e), { reason: 'tunnel' });
    else if (!onMapLine(e)) v.set(osmId(e), { reason: 'outside_map' });
    else add(kind, e, v);
  }
  for (const e of firstOnly(infra.railways)) {
    const v = verdicts.railways;
    if (!RAILWAY.test(e.tags.railway)) v.set(osmId(e), { reason: 'unsupported_type', note: `railway=${e.tags.railway}` });
    else if (underground(e)) v.set(osmId(e), { reason: 'tunnel' });
    else if (!onMapLine(e)) v.set(osmId(e), { reason: 'outside_map' });
    else add('railway', e, v);
  }
  // River polygons first: the river lines inside them name their river (InfraElement.rivers).
  const riverPolygonOf: { ring: XZ[]; element: OsmElement }[] = [];
  const riverNames = new Map<OsmElement, Set<string>>();
  for (const e of firstOnly(infra.water)) {
    const v = verdicts.water;
    const isRiver = e.tags.water === 'river' || e.tags.waterway === 'riverbank';
    if (polygons(e).outer.length === 0) v.set(osmId(e), { reason: 'unsupported_type', note: 'not a closed polygon' });
    else if (!onMapPolygon(e)) v.set(osmId(e), { reason: 'outside_map' });
    else if (isRiver) {
      add('river', e, v, true);
      for (const ring of polygons(e).outer) riverPolygonOf.push({ ring, element: e });
    }
    else if (polygonArea(e) < LAKE_PAINT_M2) v.set(osmId(e), { reason: 'too_small', note: `${Math.round(polygonArea(e))} m²` });
    else add('lake', e, v, true);
  }
  for (const e of firstOnly(infra.waterways)) {
    const v = verdicts.waterways;
    if (e.tags.waterway !== 'river') { v.set(osmId(e), { reason: 'unsupported_type', note: `waterway=${e.tags.waterway}` }); continue; }
    if (underground(e)) { v.set(osmId(e), { reason: 'tunnel' }); continue; }
    const line = longest(linesOf(e));
    if (!line || !onMapLine(e)) { v.set(osmId(e), { reason: 'outside_map' }); continue; }
    const mid = pointAt2(line, length2(line) / 2);
    // A line inside a river polygon is the polygon's river (its name names the polygon's river) and is painted too, at
    // its own width, so a polygon narrower than that never breaks the river.
    const host = riverPolygonOf.find((p) => insideRing(mid, p.ring));
    if (host && e.tags.name) riverNames.set(host.element, (riverNames.get(host.element) ?? new Set()).add(e.tags.name));
    add('river', e, v);
  }
  for (const e of firstOnly(infra.parking)) {
    const v = verdicts.parking;
    if (polygons(e).outer.length === 0) v.set(osmId(e), { reason: 'unsupported_type', note: 'not a polygon' });
    else if (!onMapPolygon(e)) v.set(osmId(e), { reason: 'outside_map' });
    else if (polygonArea(e) < PARKING_PAINT_M2) v.set(osmId(e), { reason: 'too_small', note: `${Math.round(polygonArea(e))} m²` });
    else {
      const pieces = footprintPieces(polygons(e).outer, polygons(e).inner);
      const smallest = pieces.length ? pieces[pieces.length - 1] : 0;
      if (smallest < PARKING_PAINT_M2) {
        v.set(osmId(e), { reason: 'too_small', note: `${Math.round(polygonArea(e))} m², but its ${FINE_PIXEL_M} m footprint has pieces of ${pieces.join(', ') || 'none'} m²` });
      } else add('parking', e, v, true);
    }
  }
  for (const p of kinds.get('river')!) if (p.polygon && riverNames.has(p.element)) p.rivers = [...riverNames.get(p.element)!].sort();
  const painted = [...kinds.values()].flatMap((list) => list.sort((a, b) => cmpOsmId(osmId(a.element), osmId(b.element))));
  return { painted, verdicts };
}
