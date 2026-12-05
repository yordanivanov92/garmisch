/**
 * The paint table (MapFeatures.paint): index = a mask's snowId. paint[0] is none; then one entry per piste segment
 * ("seg:{index}"), then one per nordic track (its id); at most 4095 snow entries (12 bits in the mask).
 *
 * Infrastructure has no entries (a mask stores its kind, formats.ts INFRA_KINDS); selectInfrastructure picks what is
 * painted, for the features report's verdicts and for the masks bake, which reads the geometry from the extract:
 * road_major (motorway, trunk, primary and their links), road_minor (secondary, tertiary and links), railway (rail,
 * narrow_gauge, light_rail, funicular), lake (water polygons of at least 500 m² except water=river), river (water=river
 * polygons, waterway=riverbank, waterway=river lines not inside such a polygon), parking (polygons); each by OSM id
 * ascending. Tunnels and covered ways are not painted; neither is anything wholly off the map.
 */
import type { PaintEntry, PaintKind } from '../../../src/data/formats';
import { linesOf, osmId, ringsOf, type OsmElement, type XZ } from '../lib/osm';
import { clipLine, clipRing, cmpOsmId, insideRing, length2, longest, pointAt2, ringArea } from './common';
import type { Verdicts } from './points';

export const LAKE_PAINT_M2 = 500;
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
const firstOnly = (es: OsmElement[]): OsmElement[] => {
  const seen = new Set<string>();
  return [...es].sort((a, b) => cmpOsmId(osmId(a), osmId(b))).filter((e) => !seen.has(osmId(e)) && !!seen.add(osmId(e)));
};

/** The most snow entries a mask can address (snowId has 12 bits; 0 is none). */
export const MAX_SNOW_ID = 4095;

export type InfraVerdicts = { roads: Verdicts; railways: Verdicts; water: Verdicts; waterways: Verdicts; parking: Verdicts };
/** A painted infrastructure element: lines (ribbons) or a polygon. */
export interface InfraElement { kind: PaintKind; element: OsmElement; polygon: boolean }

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
  // River polygons first: river lines inside them are not painted again.
  const riverPolygons: XZ[][] = [];
  for (const e of firstOnly(infra.water)) {
    const v = verdicts.water;
    const isRiver = e.tags.water === 'river' || e.tags.waterway === 'riverbank';
    if (polygons(e).outer.length === 0) v.set(osmId(e), { reason: 'unsupported_type', note: 'not a closed polygon' });
    else if (!onMapPolygon(e)) v.set(osmId(e), { reason: 'outside_map' });
    else if (isRiver) { add('river', e, v, true); riverPolygons.push(...polygons(e).outer); }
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
    if (riverPolygons.some((r) => insideRing(mid, r))) v.set(osmId(e), { reason: 'duplicate', note: 'inside a river polygon' });
    else add('river', e, v);
  }
  for (const e of firstOnly(infra.parking)) {
    const v = verdicts.parking;
    if (polygons(e).outer.length === 0) v.set(osmId(e), { reason: 'unsupported_type', note: 'not a polygon' });
    else if (!onMapPolygon(e)) v.set(osmId(e), { reason: 'outside_map' });
    else add('parking', e, v, true);
  }
  const painted = [...kinds.values()].flatMap((list) => list.sort((a, b) => cmpOsmId(osmId(a.element), osmId(b.element))));
  return { painted, verdicts };
}
