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
 * features.json marker but are not painted), road_street (residential, living_street, unclassified and pedestrian
 * streets, and service roads that are access roads or alleys, STREET_SERVICE, unless private; not pedestrian areas;
 * and a painted car park's access roads, outside the car park only); each by OSM id ascending. Tunnels and covered ways are not painted; neither is anything wholly off the map.
 */
import { levelSpacing, type PaintEntry, type PaintKind } from '../../../src/data/formats';
import { linesOf, osmId, ringsOf, type OsmElement, type XZ } from '../lib/osm';
import { MAP_BOX, latLonToWorld } from '../lib/world';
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
const STREET = /^(residential|living_street|unclassified|pedestrian|service)$/;
/**
 * The service=* values of the service roads painted as streets: none (an access road: to a car park, a lift station, a
 * farm, a yard) and alley (a lane between houses). Not painted: driveway (to one house), parking_aisle (inside a car
 * park, which is painted whole), drive-through, emergency_access and the rest.
 */
const STREET_SERVICE: readonly (string | undefined)[] = [undefined, 'alley'];
/** access=* values of a service road that make it a private one, not painted (a public street keeps its access tag's say). */
const PRIVATE_ACCESS = /^(private|no)$/;

export interface Infrastructure { roads: OsmElement[]; railways: OsmElement[]; water: OsmElement[]; waterways: OsmElement[]; parking: OsmElement[];
  streets: OsmElement[] }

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

export type InfraVerdicts = { roads: Verdicts; railways: Verdicts; water: Verdicts; waterways: Verdicts; parking: Verdicts; streets: Verdicts };
/** A painted infrastructure element: lines (ribbons) or a polygon. */
/** `rivers`, on river polygons only: the names of the river centre lines whose middle lies inside it, sorted.
 *  `lines`, on a car park's access road only: the pieces of it that are painted (outside car parks). */
export interface InfraElement { kind: PaintKind; element: OsmElement; polygon: boolean; rivers?: string[]; lines?: XZ[][] }

/** A service road touches a car park when a vertex lies inside it or this close (m) to its outline. */
const ACCESS_TOUCH_M = 3;
/** Pieces of an access road outside car parks shorter than this (m) are not painted: a sliver along an edge. */
const ACCESS_MIN_M = 3;
/** An access road is painted where its centreline lies farther than this (m) outside every car park: half the painted
 *  width of a service road (masks.ts STREET_WIDTH_M.service, 3.5 m). An aisle mapped along a car park's edge, just
 *  outside it, would otherwise show beside the car park as a row of grey slivers. */
export const ACCESS_CLEAR_M = 1.75;
/** A group of streets joining no painted road or car park is painted only if it is at least this long (m): 10 pixels
 *  at level 2, 5 at level 1. */
export const ISOLATED_STREET_M = 50;
const distToSegment = (p: XZ, a: XZ, b: XZ): number => {
  const dx = b.x - a.x, dz = b.z - a.z, l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / l2)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.z - a.z - t * dz);
};
const nearRings = (p: XZ, rings: XZ[][], m: number): boolean =>
  rings.some((r) => insideRing(p, r) || r.slice(1).some((q, i) => distToSegment(p, r[i], q) <= m));
/**
 * The pieces of a line outside every ring (closed rings): each segment is cut where it crosses a ring's edge. With a
 * margin, only the parts farther than it from every ring's outline (sampled every 0.25 m, the cuts found to 1 mm).
 */
export function outsideRings(line: XZ[], rings: XZ[][], margin = 0): XZ[][] {
  const outside = outsideRingsExact(line, rings);
  if (margin <= 0) return outside;
  const clear = (p: XZ) => !rings.some((r) => r.slice(1).some((q, i) => distToSegment(p, r[i], q) <= margin));
  const pieces: XZ[][] = [];
  for (const piece of outside) {
    let cur: XZ[] = [];
    const flush = () => { if (cur.length >= 2) pieces.push(cur); cur = []; };
    for (let i = 1; i < piece.length; i++) {
      const a = piece[i - 1], b = piece[i];
      const at = (t: number): XZ => ({ x: a.x + t * (b.x - a.x), z: a.z + t * (b.z - a.z) });
      const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 0.25));
      // The cut between parameters t0 (clear: c0) and t1, found by bisection.
      const cut = (t0: number, t1: number, c0: boolean): number => {
        for (let k = 0; k < 40 && (t1 - t0) * Math.hypot(b.x - a.x, b.z - a.z) > 1e-3; k++) {
          const m = (t0 + t1) / 2;
          if (clear(at(m)) === c0) t0 = m; else t1 = m;
        }
        return (t0 + t1) / 2;
      };
      let prev = clear(a);
      if (prev && cur.length === 0) cur.push(a);
      for (let k = 1; k <= n; k++) {
        const t = k / n, now = clear(at(t));
        if (now !== prev) {
          const p = at(cut((k - 1) / n, t, prev));
          if (prev) { cur.push(p); flush(); } else cur.push(p);
        }
        prev = now;
      }
      if (prev) cur.push(b);
    }
    flush();
  }
  return pieces;
}

function outsideRingsExact(line: XZ[], rings: XZ[][]): XZ[][] {
  const pieces: XZ[][] = [];
  let piece: XZ[] = [];
  const flush = () => { if (piece.length >= 2) pieces.push(piece); piece = []; };
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const ts = [0, 1];
    for (const r of rings) for (let k = 1; k < r.length; k++) {
      const c = r[k - 1], d = r[k];
      const den = (b.x - a.x) * (d.z - c.z) - (b.z - a.z) * (d.x - c.x);
      if (den === 0) continue;
      const t = ((c.x - a.x) * (d.z - c.z) - (c.z - a.z) * (d.x - c.x)) / den;
      const u = ((c.x - a.x) * (b.z - a.z) - (c.z - a.z) * (b.x - a.x)) / den;
      if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
    }
    ts.sort((x, y) => x - y);
    const at = (t: number): XZ => (t === 0 ? a : t === 1 ? b : { x: a.x + t * (b.x - a.x), z: a.z + t * (b.z - a.z) });
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - ts[k - 1] <= 0) continue;
      const m = (ts[k - 1] + ts[k]) / 2;
      if (rings.some((r) => insideRing({ x: a.x + m * (b.x - a.x), z: a.z + m * (b.z - a.z) }, r))) { flush(); continue; }
      const p = at(ts[k - 1]), q = at(ts[k]);
      const last = piece[piece.length - 1];
      if (!last || last.x !== p.x || last.z !== p.z) { flush(); piece.push(p); }
      piece.push(q);
    }
  }
  flush();
  return pieces;
}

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
  const verdicts: InfraVerdicts = { roads: new Map(), railways: new Map(), water: new Map(), waterways: new Map(), parking: new Map(),
    streets: new Map() };
  const kinds = new Map<PaintKind, InfraElement[]>([['road_major', []], ['road_minor', []], ['railway', []], ['lake', []], ['river', []], ['parking', []],
    ['road_street', []]]);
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
  for (const e of firstOnly(infra.streets)) {
    const v = verdicts.streets;
    const service = e.tags.highway === 'service';
    if (!STREET.test(e.tags.highway)) v.set(osmId(e), { reason: 'unsupported_type', note: `highway=${e.tags.highway}` });
    else if (e.tags.area === 'yes') v.set(osmId(e), { reason: 'unsupported_type', note: 'area=yes' });
    else if (service && !STREET_SERVICE.includes(e.tags.service)) v.set(osmId(e), { reason: 'unsupported_type', note: `service=${e.tags.service}` });
    else if (service && PRIVATE_ACCESS.test(e.tags.access ?? '')) v.set(osmId(e), { reason: 'private', note: `access=${e.tags.access}` });
    else if (underground(e)) v.set(osmId(e), { reason: 'tunnel' });
    else if (!onMapLine(e)) v.set(osmId(e), { reason: 'outside_map' });
    else add('road_street', e, v);
  }
  // A painted car park's access road: a service road the filter above drops (a driveway, a parking aisle, a private one)
  // that touches a painted car park and joins a painted road or street, or another such access road, at a shared node.
  // It is painted outside car parks only, farther than ACCESS_CLEAR_M from them (the car park is painted whole), and only
  // its pieces that hold a node it joins by, so the car park is reached and its aisles draw no lines over it, slivers
  // along it or stubs round its corners.
  const parkRings = kinds.get('parking')!.flatMap((p) => polygons(p.element).outer);
  const joined = new Set([...kinds.get('road_major')!, ...kinds.get('road_minor')!, ...kinds.get('road_street')!]
    .flatMap((p) => p.element.nodes ?? []));
  const access = firstOnly(infra.streets).filter((e) => e.tags.highway === 'service' && verdicts.streets.get(osmId(e)) !== true
    && e.tags.area !== 'yes' && !underground(e) && onMapLine(e)
    && linesOf(e).some((l) => l.some((p) => nearRings(p, parkRings, ACCESS_TOUCH_M))));
  for (let grown = true; grown;) {
    grown = false;
    for (const e of access) {
      if (verdicts.streets.get(osmId(e)) === true || !(e.nodes ?? []).some((n) => joined.has(n))) continue;
      // Only pieces from a node it joins by (a piece elsewhere, round a corner of the car park, would be a stray stub).
      const joints = (e.geometry ?? []).flatMap((g, k) =>
        (g && Number.isFinite(g.lat) && Number.isFinite(g.lon) && joined.has(e.nodes?.[k] ?? -1) ? [latLonToWorld(g.lat, g.lon)] : []));
      const lines = linesOf(e).flatMap((l) => outsideRings(l, parkRings, ACCESS_CLEAR_M))
        .filter((l) => length2(l) >= ACCESS_MIN_M && l.some((p) => joints.some((q) => q.x === p.x && q.z === p.z)));
      if (lines.length === 0) continue;
      kinds.get('road_street')!.push({ kind: 'road_street', element: e, polygon: false, lines });
      verdicts.streets.set(osmId(e), true);
      for (const n of e.nodes ?? []) joined.add(n);
      grown = true;
    }
  }
  // Streets that join nothing painted: a group of painted streets linked by shared nodes, none of which shares a node with
  // a painted road or touches a painted car park, shorter in all than ISOLATED_STREET_M on the map, is not painted: it
  // would be a dash on its own (a lone yard road whose link is a track or a private drive). Nor is such a group of
  // access roads alone (highway=service without service=alley), whatever its length: a farm's or yard's road reached by
  // a track draws a stray hook in the snow. A group with a lane or street of a hamlet in it stays.
  const streets = kinds.get('road_street')!;
  const roadNodes = new Set([...kinds.get('road_major')!, ...kinds.get('road_minor')!].flatMap((p) => p.element.nodes ?? []));
  const group = streets.map((_, i) => i);
  const root = (i: number): number => (group[i] === i ? i : (group[i] = root(group[i])));
  const byNode = new Map<number, number>();
  streets.forEach((p, i) => { for (const n of p.element.nodes ?? []) { const j = byNode.get(n); if (j === undefined) byNode.set(n, i); else group[root(i)] = root(j); } });
  const groups = new Map<number, { length: number; joins: boolean; access: boolean }>();
  streets.forEach((p, i) => {
    const g = groups.get(root(i)) ?? { length: 0, joins: false, access: true };
    g.access &&= p.element.tags.highway === 'service' && p.element.tags.service !== 'alley';
    const lines = p.lines ?? linesOf(p.element);
    g.length += lines.flatMap((l) => clipLine(l)).reduce((s, l) => s + length2(l), 0);
    g.joins ||= (p.element.nodes ?? []).some((n) => roadNodes.has(n)) || lines.some((l) => l.some((q) => nearRings(q, parkRings, ACCESS_TOUCH_M)));
    groups.set(root(i), g);
  });
  const short = (i: number) => { const g = groups.get(root(i))!; return !g.joins && g.length < ISOLATED_STREET_M; };
  const stray = (i: number) => { const g = groups.get(root(i))!; return !g.joins && g.access; };
  const lone = (i: number) => short(i) || stray(i);
  streets.forEach((p, i) => {
    const m = Math.round(groups.get(root(i))!.length);
    if (short(i)) verdicts.streets.set(osmId(p.element), { reason: 'too_small', note: `a street joining nothing painted, ${m} m` });
    else if (stray(i)) verdicts.streets.set(osmId(p.element), { reason: 'unsupported_type', note: `access roads joining nothing painted, ${m} m` });
  });
  kinds.set('road_street', streets.filter((_, i) => !lone(i)));
  for (const p of kinds.get('river')!) if (p.polygon && riverNames.has(p.element)) p.rivers = [...riverNames.get(p.element)!].sort();
  const painted = [...kinds.values()].flatMap((list) => list.sort((a, b) => cmpOsmId(osmId(a.element), osmId(b.element))));
  return { painted, verdicts };
}
