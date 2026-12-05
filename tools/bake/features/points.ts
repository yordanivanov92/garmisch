/**
 * Points and labels: huts and mountain restaurants, peaks, places, car parks, lake and river labels.
 *
 * Each function returns its records and a verdict per OSM id: true (used) or why not. features.ts settles the
 * verdicts of a category into its account (paint.ts gives verdicts for the same elements; used by either is kept).
 */
import type { CarPark, Peak, Place, Poi, PisteSegment, Station, WaterLabel } from '../../../src/data/formats';
import { linesOf, osmId, pointOf, ringsOf, type OsmElement, type XZ } from '../lib/osm';
import { lakesFromWater } from '../pyramid';
import {
  clipLine, clipRing, cmpOsmId, dist, ground, insideRing, length2, longest, onMap, pointAt2, pointLineDistance, poleOfInaccessibility,
  r1, ringArea, ringCentroid, xzOf, type DropReason, type Terrain,
} from './common';

export type Verdict = true | { reason: DropReason; note?: string };
export type Verdicts = Map<string, Verdict>;

export const RESTAURANT_PISTE_M = 150;
export const RESTAURANT_STATION_M = 100;
export const PEAK_SEARCH_M = 30;
export const PEAK_GRID_M = 0.5;
export const CAR_PARK_STATION_M = 300;
export const CAR_PARK_CAPACITY = 30;
export const LAKE_LABEL_M2 = 20_000;

const HUTS = ['alpine_hut', 'wilderness_hut'] as const;
const EATERIES = ['restaurant', 'cafe', 'bar', 'biergarten', 'fast_food'] as const;
const KIND_NAME: Record<Poi['kind'], string> = { alpine_hut: 'Alpine hut', wilderness_hut: 'Shelter', restaurant: 'Restaurant', cafe: 'Café',
  bar: 'Bar', biergarten: 'Beer garden', fast_food: 'Snack bar' };

const num = (v: string | undefined): number | null => {
  const n = Number(v?.trim().replace(',', '.'));
  return v !== undefined && v.trim() !== '' && Number.isFinite(n) ? n : null;
};
const isPrivate = (e: OsmElement): boolean => e.tags.access === 'private';
const name = (e: OsmElement): string | null => e.tags.name?.trim() || null;
const firstOnly = (es: OsmElement[]): OsmElement[] => {
  const seen = new Set<string>();
  return [...es].sort((a, b) => cmpOsmId(osmId(a), osmId(b))).filter((e) => !seen.has(osmId(e)) && !!seen.add(osmId(e)));
};

/** Plan distance from p to a piste segment: its line, or its area (0 inside the outline). */
export function distanceToSegment(p: XZ, s: PisteSegment): number {
  if (s.outline) {
    const ring: XZ[] = [];
    for (let i = 0; i < s.outline.length; i += 2) ring.push({ x: s.outline[i], z: s.outline[i + 1] });
    return insideRing(p, ring) ? 0 : pointLineDistance(p, ring);
  }
  return pointLineDistance(p, xzOf(s.line));
}

/** Huts always; restaurants, cafés, bars, beer gardens and snack bars only near a piste or a station; never private ones. */
export function bakePois(huts: OsmElement[], segments: PisteSegment[], stations: Station[], terrain: Terrain): { pois: Poi[]; verdicts: Verdicts } {
  const verdicts: Verdicts = new Map();
  const pois: Poi[] = [];
  for (const e of firstOnly(huts)) {
    const id = osmId(e);
    const kind = (HUTS as readonly string[]).includes(e.tags.tourism) ? (e.tags.tourism as Poi['kind'])
      : (EATERIES as readonly string[]).includes(e.tags.amenity) ? (e.tags.amenity as Poi['kind']) : null;
    const p = pointOf(e);
    if (!kind) { verdicts.set(id, { reason: 'unsupported_type' }); continue; }
    if (!p) { verdicts.set(id, { reason: 'too_small', note: 'no position' }); continue; }
    if (!onMap(p)) { verdicts.set(id, { reason: 'outside_map' }); continue; }
    if (isPrivate(e)) { verdicts.set(id, { reason: 'private' }); continue; }
    if (kind !== 'alpine_hut' && kind !== 'wilderness_hut') {
      const near = segments.some((s) => distanceToSegment(p, s) <= RESTAURANT_PISTE_M)
        || stations.some((s) => dist(p, s) <= RESTAURANT_STATION_M);
      if (!near) { verdicts.set(id, { reason: 'not_on_mountain' }); continue; }
    }
    const g = ground(p, terrain);
    pois.push({ id: `poi:${id}`, name: name(e) ?? KIND_NAME[kind], x: g.x, y: g.y, z: g.z, ele: num(e.tags.ele), kind });
    verdicts.set(id, true);
  }
  return { pois, verdicts };
}

/** The highest finest-terrain point within PEAK_SEARCH_M of p, on the world PEAK_GRID_M grid (exact at 0.1 m rounding). */
export function summitNear(p: XZ, terrain: Terrain): { x: number; y: number; z: number } {
  const g = PEAK_GRID_M;
  let best = ground(p, terrain);
  let bestH = terrain.heightAt(best.x, best.z);
  for (let x = Math.ceil((p.x - PEAK_SEARCH_M) / g) * g; x <= p.x + PEAK_SEARCH_M; x += g) {
    for (let z = Math.ceil((p.z - PEAK_SEARCH_M) / g) * g; z <= p.z + PEAK_SEARCH_M; z += g) {
      if (Math.hypot(x - p.x, z - p.z) > PEAK_SEARCH_M) continue;
      const h = terrain.heightAt(r1(x), r1(z));
      if (h > bestH) { bestH = h; best = { x: r1(x), y: 0, z: r1(z) }; }
    }
  }
  return { x: best.x, y: r1(bestH), z: best.z };
}

/** Peaks moved to the highest point within 30 m, ranked by elevation (ele tag, else the terrain), 1 = highest. */
export function bakePeaks(peaks: OsmElement[], terrain: Terrain): { peaks: Peak[]; verdicts: Verdicts } {
  const verdicts: Verdicts = new Map();
  const out: Peak[] = [];
  for (const e of firstOnly(peaks)) {
    const id = osmId(e);
    const p = pointOf(e);
    if (e.tags.natural !== 'peak' || !name(e)) { verdicts.set(id, { reason: 'unsupported_type' }); continue; }
    if (!p) { verdicts.set(id, { reason: 'too_small', note: 'no position' }); continue; }
    if (!onMap(p)) { verdicts.set(id, { reason: 'outside_map' }); continue; }
    const s = summitNear(p, terrain);
    out.push({ id: `peak:${id}`, name: name(e)!, x: s.x, y: s.y, z: s.z, ele: num(e.tags.ele), rank: 0 });
    verdicts.set(id, true);
  }
  const elevation = (k: Peak) => k.ele ?? k.y;
  [...out].sort((a, b) => elevation(b) - elevation(a) || cmpOsmId(a.id.slice(5), b.id.slice(5))).forEach((k, i) => { k.rank = i + 1; });
  return { peaks: out, verdicts };
}

export function bakePlaces(places: OsmElement[], terrain: Terrain): { places: Place[]; verdicts: Verdicts } {
  const verdicts: Verdicts = new Map();
  const out: Place[] = [];
  for (const e of firstOnly(places)) {
    const id = osmId(e);
    const p = pointOf(e);
    const kind = e.tags.place;
    if (!['town', 'village', 'hamlet'].includes(kind) || !name(e)) { verdicts.set(id, { reason: 'unsupported_type' }); continue; }
    if (!p) { verdicts.set(id, { reason: 'too_small', note: 'no position' }); continue; }
    if (!onMap(p)) { verdicts.set(id, { reason: 'outside_map' }); continue; }
    const g = ground(p, terrain);
    out.push({ id: `place:${id}`, name: name(e)!, kind: kind as Place['kind'], x: g.x, y: g.y, z: g.z });
    verdicts.set(id, true);
  }
  return { places: out, verdicts };
}

/** A point for an element with geometry: a node's position, a polygon's centroid (largest outer ring), a line's middle. */
export function placeOf(e: OsmElement): XZ | null {
  if (e.type === 'node') return pointOf(e);
  const rings = ringsOf(e).outer;
  if (rings.length > 0) return ringCentroid(rings.reduce((a, b) => (ringArea(b) > ringArea(a) ? b : a)));
  const line = longest(linesOf(e));
  return line ? pointAt2(line, length2(line) / 2) : pointOf(e);
}

/** Car parks: not private, and named, or capacity ≥ 30, or within 300 m of a station. */
export function bakeCarParks(parking: OsmElement[], stations: Station[], terrain: Terrain): { carParks: CarPark[]; verdicts: Verdicts } {
  const verdicts: Verdicts = new Map();
  const out: CarPark[] = [];
  for (const e of firstOnly(parking)) {
    const id = osmId(e);
    const p = placeOf(e);
    if (e.tags.amenity !== 'parking') { verdicts.set(id, { reason: 'unsupported_type' }); continue; }
    if (!p) { verdicts.set(id, { reason: 'too_small', note: 'no position' }); continue; }
    if (!onMap(p)) { verdicts.set(id, { reason: 'outside_map' }); continue; }
    if (isPrivate(e)) { verdicts.set(id, { reason: 'private' }); continue; }
    const near = stations.filter((s) => dist(p, s) <= CAR_PARK_STATION_M);
    const capacity = num(e.tags.capacity);
    if (!name(e) && !(capacity !== null && capacity >= CAR_PARK_CAPACITY) && near.length === 0) {
      verdicts.set(id, { reason: 'too_small', note: 'unnamed, capacity under 30 and no station within 300 m' });
      continue;
    }
    const g = ground(p, terrain);
    const lifts = [...new Set(near.flatMap((s) => s.liftIds))].sort((a, b) => cmpOsmId(a.slice(5), b.slice(5)));
    out.push({ id: `parking:${id}`, name: name(e), x: g.x, y: g.y, z: g.z, capacity: capacity === null ? null : Math.round(capacity), nearLiftIds: lifts });
    verdicts.set(id, true);
  }
  return { carParks: out, verdicts };
}

/**
 * Lake labels: named lakes (lakesFromWater, Task 5's definition) of at least 20 000 m² on the map, at the interior point
 * farthest from the shore of their largest ring; level from terrain.json's lakes (null while that is pending).
 * River labels: named waterway=river lines, joined end to end per name; at the middle of the longest stretch on the map.
 */
export function bakeWaters(water: OsmElement[], waterways: OsmElement[], levels: Map<string, number> | null, terrain: Terrain):
  { waters: WaterLabel[]; waterVerdicts: Verdicts; waterwayVerdicts: Verdicts } {
  const waterVerdicts: Verdicts = new Map();
  const waterwayVerdicts: Verdicts = new Map();
  const out: WaterLabel[] = [];
  const lakes = lakesFromWater(firstOnly(water));
  const byElement = new Map<string, typeof lakes>();
  for (const l of lakes) { const id = l.id.split('.')[0]; byElement.set(id, [...(byElement.get(id) ?? []), l]); }
  for (const [id, rings] of byElement) {
    const first = rings[0];
    if (!first.name) { waterVerdicts.set(id, { reason: 'too_small', note: 'unnamed' }); continue; }
    let best: { lake: (typeof lakes)[number]; outer: XZ[]; area: number } | null = null;
    for (const lake of rings) {
      const outer = clipRing(lake.outer);
      if (!outer) continue;
      const area = ringArea(outer) - lake.holes.reduce((s, h) => s + ringArea(h), 0);
      if (!best || area > best.area) best = { lake, outer, area };
    }
    if (!best) { waterVerdicts.set(id, { reason: 'outside_map' }); continue; }
    if (best.area < LAKE_LABEL_M2) { waterVerdicts.set(id, { reason: 'too_small', note: `${Math.round(best.area)} m²` }); continue; }
    const g = ground(poleOfInaccessibility(best.outer, best.lake.holes), terrain);
    const level = levels?.get(best.lake.id) ?? null;
    out.push({ id: `water:${id}`, name: first.name, kind: 'lake', x: g.x, y: g.y, z: g.z, level });
    waterVerdicts.set(id, true);
  }

  const rivers = firstOnly(waterways).filter((e) => e.tags.waterway === 'river' && name(e) && e.type === 'way');
  const byName = new Map<string, OsmElement[]>();
  for (const r of rivers) byName.set(name(r)!, [...(byName.get(name(r)!) ?? []), r]);
  for (const [riverName, ways] of [...byName].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const stretches = joinEnds(ways);
    let best: { line: XZ[]; ids: number[] } | null = null;
    for (const s of stretches) {
      const piece = longest(clipLine(s.line));
      if (piece && (!best || length2(piece) > length2(best.line))) best = { line: piece, ids: s.ids };
    }
    if (!best) continue;
    const g = ground(pointAt2(best.line, length2(best.line) / 2), terrain);
    const id = `w${Math.min(...best.ids)}`;
    out.push({ id: `water:${id}`, name: riverName, kind: 'river', x: g.x, y: g.y, z: g.z, level: null });
    for (const w of best.ids) waterwayVerdicts.set(`w${w}`, true);
  }
  out.sort((a, b) => cmpOsmId(a.id.slice(6), b.id.slice(6)));
  return { waters: out, waterVerdicts, waterwayVerdicts };
}

/** Lines joined where an end meets an end exactly (reversing as needed), with the way ids of each stretch. */
export function joinEnds(ways: OsmElement[]): { line: XZ[]; ids: number[] }[] {
  const pending = ways.flatMap((w) => linesOf(w).map((line) => ({ line, ids: [w.id] })));
  const same = (a: XZ, b: XZ) => dist(a, b) < 0.01;
  const out: { line: XZ[]; ids: number[] }[] = [];
  while (pending.length > 0) {
    const cur = pending.shift()!;
    for (let grown = true; grown;) {
      grown = false;
      for (let i = 0; i < pending.length; i++) {
        const o = pending[i];
        const [a0, a1, b0, b1] = [cur.line[0], cur.line[cur.line.length - 1], o.line[0], o.line[o.line.length - 1]];
        let joined: XZ[] | null = null;
        if (same(a1, b0)) joined = [...cur.line, ...o.line.slice(1)];
        else if (same(a1, b1)) joined = [...cur.line, ...[...o.line].reverse().slice(1)];
        else if (same(a0, b1)) joined = [...o.line, ...cur.line.slice(1)];
        else if (same(a0, b0)) joined = [...[...o.line].reverse(), ...cur.line.slice(1)];
        if (joined) { cur.line = joined; cur.ids.push(...o.ids); pending.splice(i, 1); grown = true; break; }
      }
    }
    out.push(cur);
  }
  return out;
}

