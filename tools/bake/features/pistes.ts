/**
 * Downhill pistes: segments (one per downhill way, area or multipolygon outer ring, and per member way of a piste
 * route relation that is not itself in the extract), oriented downhill, grouped into pistes.
 *
 * Grouping: (1) the members of one route relation (any piste:type=downhill relation that is not a multipolygon) form
 * one piste, id piste:r{id}; a way in several relations goes with the lowest relation id; (2) segments with the same
 * normalised name (piste:name, else name, else the relation's; trimmed, case-folded) whose lines come within 50 m of
 * each other (100 m when of the same difficulty), chained; (3) an unnamed segment joins segments with the same ref and
 * the same difficulty within 50 m, but never so that two differently named pistes become one; (4) an unnamed group
 * (no name, no route relation) joins the named piste of its difficulty that it comes within 50 m of; of several, the
 * one with the most line length inside the group's areas, else the one nearest an end of its lines, else the lowest
 * OSM id; never one with a different ref; (5) otherwise alone. Ids for groups (2)-(5): piste:w{smallest way id}
 * (piste:r{id} for a multipolygon alone), taken from the named members only where there are any, so a connector that
 * joins a named piste never changes its id.
 *
 * Members of a route relation take its difficulty, grooming, snowmaking and ref where they have none themselves.
 * An area's line is a path inside its outline from its highest to its lowest outline point (areaLine), not the
 * straight highest-centroid-lowest line, whose centroid can lie outside a concave outline. Lengths, heights and runM
 * are measured on the segments' lines; the length outside the detail areas along the piste's longest run.
 * Labels: 40 % along the piste's longest line segment; for a piste of areas only, the pole of its largest outline.
 */
import { PAINT_MIN_WIDTH_M, type Difficulty, type NordicTrack, type Piste, type PisteSegment } from '../../../src/data/formats';
import { linesOf, memberLines, osmId, ringsOf, type OsmElement, type XZ } from '../lib/osm';
import { detailAreaAt } from '../lib/world';
import type { BavariaAt } from './bavaria';
import {
  boxOf, clipLine, clipRing, cmp, cmpOsmId, crossesEdge, drop, ground, insideRing, interiorPath, keep, length3, linesWithin, longest, newAccount,
  pointAlong3, pointLineDistance, poleOfInaccessibility, r1, ringArea, toLine3, xzOf, type Account, type Box, type Terrain,
} from './common';

export const JOIN_M = 50;
/** Same-name pieces of one difficulty join over a gap up to this wide. */
export const SAME_NAME_JOIN_M = 100;
const DIFFICULTIES: Difficulty[] = ['novice', 'easy', 'intermediate', 'advanced', 'expert', 'freeride'];
const DEFAULT_WIDTH: Record<Difficulty, number> = { novice: 35, easy: 35, intermediate: 30, advanced: 25, expert: 25, freeride: 15, unknown: 25 };
const FALLBACK_NAME: Record<Difficulty, string> = { novice: 'Blue run', easy: 'Blue run', intermediate: 'Red run', advanced: 'Black run',
  expert: 'Black run', freeride: 'Ski route', unknown: 'Piste' };
/** Keys a route relation's members take from it when they lack them. */
const INHERITED = ['piste:difficulty', 'piste:grooming', 'snowmaking', 'piste:snowmaking', 'piste:ref', 'ref'];

export function difficultyOf(tag: string | undefined): Difficulty {
  if (tag === 'extreme') return 'expert';
  return DIFFICULTIES.includes(tag as Difficulty) ? (tag as Difficulty) : 'unknown';
}

const nameKey = (name: string | undefined): string | null => {
  const t = name?.trim();
  return t ? t.normalize('NFC').toLowerCase() : null;
};

export interface SegmentFlags { segments: number; groomed: number; snowmaking: number; snowmakingNo: number; snowmakingUntagged: number;
  groomingUntagged: number; neitherTag: number }

/** A piste with length outside the detail areas. */
export interface OutsideDetail {
  pisteId: string;
  /** Along the piste's longest run (longestRunChain): 3D length outside every detail area (edges cut into 10 m pieces). */
  lengthM: number;
  /** The same summed over all its segments (a slope mapped as a line and as an area counts twice). */
  allSegmentsM: number;
  /** Of lengthM, the part off Bavarian elevation data (Copernicus terrain, Tyrol); null when unknown. */
  offBavarianDataM: number | null;
  /** Whether the piste's top point (its highest vertex) lies in a detail area. */
  topInDetail: boolean;
  groomed: boolean;
}

/** Per piste, for the report: how much of it lies in the detail areas, and its longest top-to-bottom chain. */
export interface PisteNote {
  pisteId: string;
  /** Along the piste's longest run: full: no length outside the detail areas; none: no length inside; partial: both. */
  detail: 'full' | 'partial' | 'none';
  topInDetail: boolean;
  /** See longestRun. */
  runM: number;
  /** No segment has a name and none is in a route relation: the name is the generic fallback ("Red run", "Piste 4"). */
  unnamed: boolean;
}

export interface PisteBake {
  pistes: Piste[];
  segments: PisteSegment[];        // paintId 0: the paint table numbers them (paint.ts)
  account: Account;
  /** Pistes with length outside the detail areas, longest first. */
  outsideDetail: OutsideDetail[];
  /** One per piste, in the order of pistes. */
  notes: PisteNote[];
  flags: SegmentFlags;
  /** Elements cut at the map's edge (lines keep their longest piece on the map). */
  clipped: string[];
}

interface Seg {
  osmId: string;
  wayId: number | null;
  route: number | null;            // the route relation it belongs to
  multipolygon: number | null;
  tags: Record<string, string>;    // own tags, plus those inherited from its route relation
  key: string | null;              // normalised name
  difficulty: Difficulty;
  ref: string | null;
  area: boolean;
  line: number[];                  // Line3, downhill (areas: a path inside the outline, highest to lowest point)
  outline: XZ[] | null;
  plan: XZ[];                      // for distances: the line, or an area's outline
  box: Box;
  length: number;
}

export function bakePistes(elements: OsmElement[], terrain: Terrain, areaAt = detailAreaAt, bavariaAt: BavariaAt | null = null): PisteBake {
  const account = newAccount();
  const clipped = new Set<string>();
  const sorted = [...elements].sort((a, b) => cmpOsmId(osmId(a), osmId(b)));
  const routes = sorted.filter((e, i) => e.type === 'relation' && e.tags.type !== 'multipolygon' && sorted.findIndex((f) => osmId(f) === osmId(e)) === i);
  const ownWays = new Set(sorted.filter((e) => e.type === 'way').map((e) => e.id));
  const routeOf = new Map<number, OsmElement>();   // way id -> its (lowest) route relation
  for (const r of routes) for (const m of r.members ?? []) if (m.type === 'way' && !routeOf.has(m.ref)) routeOf.set(m.ref, r);

  const segs: Seg[] = [];
  const addLine = (id: string, wayId: number, tags: Record<string, string>, route: OsmElement | null, lines: XZ[][]): 'kept' | 'outside' | 'small' => {
    if (lines.length === 0) return 'small';
    const pieces = lines.flatMap(clipLine);
    if (pieces.length === 0) return 'outside';
    if (crossesEdge(lines)) clipped.add(id);
    let line = toLine3(longest(pieces)!, terrain);
    if (line.length < 6) return 'small';
    if (line[1] < line[line.length - 2]) line = reverse3(line);
    segs.push(makeSeg(id, wayId, route, null, tags, false, line, null));
    return 'kept';
  };
  const addArea = (id: string, wayId: number | null, multipolygon: number | null, route: OsmElement | null, tags: Record<string, string>,
    rings: XZ[][]): 'kept' | 'outside' | 'small' => {
    let any: 'outside' | 'small' = 'outside';
    let kept = false;
    for (const ring of rings) {
      const cut = clipRing(ring);
      if (!cut) continue;
      if (crossesEdge([ring])) clipped.add(id);
      const outline = cut.map((p) => ({ x: r1(p.x), z: r1(p.z) }));
      if (ringArea(outline) < 1) { any = 'small'; continue; }
      let hi = outline[0];
      let lo = outline[0];
      let hiY = -Infinity;
      let loY = Infinity;
      for (const p of outline) {
        const y = terrain.heightAt(p.x, p.z);
        if (y > hiY) { hiY = y; hi = p; }
        if (y < loY) { loY = y; lo = p; }
      }
      segs.push(makeSeg(id, wayId, route, multipolygon, tags, true, areaLine(outline, hi, lo, terrain), outline));
      kept = true;
    }
    return kept ? 'kept' : any;
  };

  const seen = new Set<string>();
  for (const e of sorted) {
    const id = osmId(e);
    if (seen.has(id)) { drop(account, id, 'duplicate'); continue; }
    seen.add(id);
    if (e.type === 'relation' && e.tags.type !== 'multipolygon') continue;   // route relations: below
    if (e.tags.tunnel && e.tags.tunnel !== 'no') { drop(account, id, 'tunnel'); continue; }
    const route = e.type === 'way' ? routeOf.get(e.id) ?? null : null;
    const tags = inherit(e.tags, route);
    let how: 'kept' | 'outside' | 'small';
    if (e.type === 'relation') {
      const { outer } = ringsOf(e);
      if (outer.length === 0) { drop(account, id, 'unsupported_type', 'multipolygon without a closed outer ring'); continue; }
      how = addArea(id, null, e.id, null, tags, outer);
    } else if (e.type === 'way' && e.tags.area === 'yes' && ringsOf(e).outer.length > 0) {
      how = addArea(id, e.id, null, route, tags, ringsOf(e).outer);
    } else if (e.type === 'way') {
      how = addLine(id, e.id, tags, route, linesOf(e));
    } else {
      drop(account, id, 'unsupported_type');
      continue;
    }
    if (how === 'kept') keep(account);
    else drop(account, id, how === 'outside' ? 'outside_map' : 'too_small');
  }
  // Route relations: members that are not downhill ways themselves become segments with the relation's tags.
  for (const r of routes) {
    const id = osmId(r);
    let mine = 0;
    for (const m of memberLines(r)) {
      if (ownWays.has(m.ref) || routeOf.get(m.ref) !== r) continue;
      if (addLine(`w${m.ref}`, m.ref, inherit({}, r), r, m.lines) === 'kept') mine++;
    }
    mine += segs.filter((s) => s.route === r.id && ownWays.has(s.wayId ?? -1)).length;
    if (mine > 0) keep(account);
    else if ((r.members ?? []).some((m) => m.type === 'way' && routeOf.get(m.ref) !== r)) drop(account, id, 'duplicate', 'its members belong to a lower relation');
    else drop(account, id, 'outside_map', 'no member segment on the map');
  }

  segs.sort((a, b) => cmpOsmId(a.osmId, b.osmId) || a.line[0] - b.line[0] || a.line[2] - b.line[2]);
  return group(segs, account, [...clipped].sort(cmpOsmId), terrain, areaAt, bavariaAt, new Map(routes.map((r) => [r.id, r])));
}

function inherit(own: Record<string, string>, route: OsmElement | null): Record<string, string> {
  if (!route) return own;
  const tags = { ...own };
  for (const k of INHERITED) if (tags[k] === undefined && route.tags[k] !== undefined) tags[k] = route.tags[k];
  return tags;
}

function makeSeg(osmIdStr: string, wayId: number | null, route: OsmElement | null, multipolygon: number | null, tags: Record<string, string>,
  area: boolean, line: number[], outline: XZ[] | null): Seg {
  const plan = outline ?? xzOf(line);
  const ownName = tags['piste:name'] ?? tags.name;
  return {
    osmId: osmIdStr, wayId, route: route?.id ?? null, multipolygon, tags, area, line, outline, plan, box: boxOf(plan), length: length3(line),
    key: nameKey(ownName) ?? nameKey(route ? route.tags.name ?? route.tags['piste:name'] : undefined),
    difficulty: difficultyOf(tags['piste:difficulty']),
    ref: tags['piste:ref']?.trim() || tags.ref?.trim() || null,
  };
}

function reverse3(line: number[]): number[] {
  const out: number[] = [];
  for (let i = line.length - 3; i >= 0; i -= 3) out.push(line[i], line[i + 1], line[i + 2]);
  return out;
}

/** The value covering the most length (ties: the smallest value), or null. */
function byLength<T extends string>(items: [T | null, number][]): T | null {
  const sums = new Map<T, number>();
  for (const [v, l] of items) if (v !== null) sums.set(v, (sums.get(v) ?? 0) + l);
  let best: T | null = null;
  for (const [v, l] of sums) if (best === null || l > sums.get(best)! + 1e-9 || (Math.abs(l - sums.get(best)!) <= 1e-9 && v < best)) best = v;
  return best;
}

export const isGroomed = (difficulty: Difficulty, grooming: string | null): boolean =>
  difficulty !== 'freeride' && grooming !== 'backcountry' && grooming !== 'no';
export const isSnowmaking = (tags: Record<string, string>): boolean => tags.snowmaking === 'yes' || tags['piste:snowmaking'] === 'yes';

function group(segs: Seg[], account: Account, clipped: string[], terrain: Terrain, areaAt: typeof detailAreaAt, bavariaAt: BavariaAt | null,
  routes: Map<number, OsmElement>): PisteBake {
  const parent = segs.map((_, i) => i);
  const keys = segs.map((s) => new Set(s.key ? [s.key] : []));
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a: number, b: number, guard = false): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (guard && new Set([...keys[ra], ...keys[rb]]).size > 1) return;
    const [lo, hi] = ra < rb ? [ra, rb] : [rb, ra];
    parent[hi] = lo;
    for (const k of keys[hi]) keys[lo].add(k);
  };
  // (1) route relations
  const firstOfRoute = new Map<number, number>();
  segs.forEach((s, i) => { if (s.route !== null) { if (firstOfRoute.has(s.route)) union(firstOfRoute.get(s.route)!, i); else firstOfRoute.set(s.route, i); } });
  // (2) same name, within 50 m (within 100 m when of the same difficulty)
  const byKey = new Map<string, number[]>();
  segs.forEach((s, i) => { if (s.key) byKey.set(s.key, [...(byKey.get(s.key) ?? []), i]); });
  for (const list of byKey.values()) {
    for (let a = 0; a < list.length; a++) for (let b = a + 1; b < list.length; b++) {
      const [i, j] = [list[a], list[b]];
      const reach = segs[i].difficulty === segs[j].difficulty ? SAME_NAME_JOIN_M : JOIN_M;
      if (find(i) !== find(j) && linesWithin(segs[i].plan, segs[j].plan, reach, segs[i].box, segs[j].box)) union(i, j);
    }
  }
  // (3) unnamed: same ref and difficulty, within 50 m, never merging two names
  segs.forEach((s, i) => {
    if (s.key || !s.ref) return;
    segs.forEach((t, j) => {
      if (i === j || t.ref !== s.ref || t.difficulty !== s.difficulty) return;
      if (linesWithin(s.plan, t.plan, JOIN_M, s.box, t.box)) union(i, j, true);
    });
  });

  // (4) an unnamed group (no name, no route relation) joins the named piste of its difficulty that it comes within
  // 50 m of; of several, the one with the most line length inside the group's area outlines (an unnamed area joins
  // the run that lies on it), else the one nearest an end of the group's lines (an area's line: its highest and lowest
  // point), else the lowest segment index (OSM id); never one with a different ref. Decided on the groups of (1)-(3),
  // then applied: it joins one piste, never merges two.
  const groupsNow = (): Map<number, number[]> => {
    const g = new Map<number, number[]>();
    segs.forEach((_, i) => g.set(find(i), [...(g.get(find(i)) ?? []), i]));
    return g;
  };
  const before = groupsNow();
  const difficultyOfGroup = (m: number[]) => byLength(m.map((i) => [segs[i].difficulty, segs[i].length])) ?? 'unknown';
  const refOfGroup = (m: number[]) => byLength(m.map((i) => [segs[i].ref, segs[i].length]));
  const named = [...before.entries()].filter(([root]) => keys[root].size > 0);
  const joins: [number, number][] = [];
  for (const [root, members] of before) {
    if (keys[root].size > 0 || members.some((i) => segs[i].route !== null)) continue;
    const difficulty = difficultyOfGroup(members);
    const ref = refOfGroup(members);
    const ends = members.flatMap((i) => { const l = xzOf(segs[i].line); return [l[0], l[l.length - 1]]; });
    const outlines = members.filter((i) => segs[i].outline).map((i) => segs[i].outline!);
    let best: { root: number; inside: number; d: number } | null = null;
    for (const [other, om] of named) {
      if (difficultyOfGroup(om) !== difficulty) continue;
      const oref = refOfGroup(om);
      if (ref && oref && ref !== oref) continue;
      if (!members.some((i) => om.some((j) => linesWithin(segs[i].plan, segs[j].plan, JOIN_M, segs[i].box, segs[j].box)))) continue;
      const inside = r1(om.filter((j) => !segs[j].area).reduce((sum, j) => sum + lengthInside(segs[j].line, outlines), 0));
      const d = Math.min(...ends.flatMap((p) => om.map((j) => pointLineDistance(p, segs[j].plan))));
      const better = !best || inside > best.inside || (inside === best.inside && (d < best.d - 1e-9 || (Math.abs(d - best.d) <= 1e-9 && other < best.root)));
      if (better) best = { root: other, inside, d };
    }
    if (best) joins.push([root, best.root]);
  }
  for (const [a, b] of joins) union(a, b);

  const groups = groupsNow();
  const pistes: Piste[] = [];
  const segOut: PisteSegment[] = segs.map((s) => ({ pisteId: '', osmId: s.osmId, difficulty: s.difficulty, area: s.area,
    widthM: widthOf(s), line: s.line, outline: s.outline ? s.outline.flatMap((p) => [p.x, p.z]) : null, paintId: 0,
    grooming: s.tags['piste:grooming'] ?? null, snowmaking: isSnowmaking(s.tags) }));
  for (const members of groups.values()) {
    const ms = members.map((i) => segs[i]);
    // The id comes from the named members only (unnamed pieces joined by rule (4) never decide it), if there are any.
    const idFrom = ms.some((s) => s.key) ? ms.filter((s) => s.key) : ms;
    const routeIds = [...new Set(idFrom.map((s) => s.route).filter((r): r is number => r !== null))].sort((a, b) => a - b);
    const wayIds = idFrom.map((s) => s.wayId).filter((w): w is number => w !== null).sort((a, b) => a - b);
    const mpIds = idFrom.map((s) => s.multipolygon).filter((r): r is number => r !== null).sort((a, b) => a - b);
    const id = routeIds.length > 0 ? `piste:r${routeIds[0]}` : wayIds.length > 0 ? `piste:w${wayIds[0]}` : `piste:r${mpIds[0]}`;
    const len = (s: Seg) => s.length;
    const trimmed = (v: string | undefined) => v?.trim() || null;
    const routeName = routeIds.map((r) => trimmed(routes.get(r)!.tags.name) ?? trimmed(routes.get(r)!.tags['piste:name'])).find((n) => n) ?? null;
    const mpName = byLength(ms.filter((s) => s.multipolygon !== null).map((s) => [trimmed(s.tags.name) ?? trimmed(s.tags['piste:name']), len(s)]));
    const routeRef = routeIds.map((r) => trimmed(routes.get(r)!.tags['piste:ref']) ?? trimmed(routes.get(r)!.tags.ref)).find((n) => n) ?? null;
    const ref = routeRef ?? byLength(ms.map((s) => [s.ref, len(s)]));
    const difficulty = byLength(ms.map((s) => [s.difficulty, len(s)])) ?? 'unknown';
    const name = routeName ?? mpName ?? byLength(ms.map((s) => [trimmed(s.tags['piste:name']), len(s)]))
      ?? byLength(ms.map((s) => [trimmed(s.tags.name), len(s)])) ?? (ref ? `Piste ${ref}` : FALLBACK_NAME[difficulty]);
    const total = ms.reduce((sum, s) => sum + s.length, 0);
    const groomedLen = ms.filter((s) => isGroomed(s.difficulty, s.tags['piste:grooming'] ?? null)).reduce((sum, s) => sum + s.length, 0);
    const snowLen = ms.filter((s) => isSnowmaking(s.tags)).reduce((sum, s) => sum + s.length, 0);
    let ys: number[] = [];
    for (const s of ms) ys = ys.concat(s.line.filter((_, k) => k % 3 === 1));
    const label = labelOf(ms, terrain);
    const topY = Math.max(...ys);
    const bottomY = Math.min(...ys);
    pistes.push({ id, name, ref, difficulty, segments: [...members].sort((a, b) => a - b), lengthM: r1(total), dropM: r1(topY - bottomY),
      topY, bottomY, label: [label.x, label.y, label.z], groomed: groomedLen >= total / 2, snowmaking: snowLen > 0 && snowLen >= total / 2 });
  }
  pistes.sort((a, b) => cmpOsmId(a.id.slice(6), b.id.slice(6)));
  for (const p of pistes) for (const i of p.segments) segOut[i].pisteId = p.id;

  const outsideDetail: OutsideDetail[] = [];
  const notes: PisteNote[] = [];
  for (const p of pistes) {
    const lines = p.segments.map((i) => segs[i].line);
    let top = { x: 0, y: -Infinity, z: 0 };
    for (const l of lines) for (let k = 0; k < l.length; k += 3) if (l[k + 1] > top.y) top = { x: l[k], y: l[k + 1], z: l[k + 2] };
    const topInDetail = areaAt(top.x, top.z) !== null;
    // Along the longest run (each stretch of slope once, even where it is mapped as a line and as an area) ...
    const run = longestRunChain(lines);
    const along = outsideAlong(run.edges.map(([sIdx, k]) => lines[sIdx].slice(3 * k, 3 * k + 6)), areaAt, bavariaAt);
    // ... and summed over all segments, for the record.
    const summed = outsideAlong(lines.flatMap((l) => Array.from({ length: l.length / 3 - 1 }, (_, k) => l.slice(3 * k, 3 * k + 6))), areaAt, null);
    const unnamed = p.segments.every((i) => !segs[i].key) && !p.segments.some((i) => segs[i].route !== null);
    notes.push({ pisteId: p.id, detail: along.out === 0 ? 'full' : along.inside === 0 ? 'none' : 'partial', topInDetail, runM: r1(run.length), unnamed });
    if (along.out > 0 || summed.out > 0) {
      outsideDetail.push({ pisteId: p.id, lengthM: r1(along.out), allSegmentsM: r1(summed.out), offBavarianDataM: bavariaAt ? r1(along.offBavaria) : null,
        topInDetail, groomed: p.groomed });
    }
  }
  outsideDetail.sort((a, b) => b.lengthM - a.lengthM || b.allSegmentsM - a.allSegmentsM || cmp(a.pisteId, b.pisteId));

  const flags: SegmentFlags = { segments: segs.length, groomed: 0, snowmaking: 0, snowmakingNo: 0, snowmakingUntagged: 0, groomingUntagged: 0, neitherTag: 0 };
  for (const s of segs) {
    const snowTagged = s.tags.snowmaking !== undefined || s.tags['piste:snowmaking'] !== undefined;
    const groomTagged = s.tags['piste:grooming'] !== undefined;
    if (isGroomed(s.difficulty, s.tags['piste:grooming'] ?? null)) flags.groomed++;
    if (isSnowmaking(s.tags)) flags.snowmaking++;
    else if (snowTagged) flags.snowmakingNo++;
    if (!snowTagged) flags.snowmakingUntagged++;
    if (!groomTagged) flags.groomingUntagged++;
    if (!snowTagged && !groomTagged) flags.neitherTag++;
  }
  return { pistes, segments: segOut, account, outsideDetail, notes, flags, clipped };
}

/** How far a chain may climb where it passes from one segment to another (lines are oriented downhill, roughly). */
export const RUN_CLIMB_M = 10;

/**
 * The 3D length of the longest single top-to-bottom chain through a piste's segments (Line3s, oriented downhill): a
 * chain runs down a segment from vertex to vertex and may pass to another segment where they meet, (a) from the
 * vertex of this segment nearest the other's start, when that start lies within joinM, onto the other's start (a
 * branch), or (b) from this segment's end, when it lies within joinM of the other, onto the other's nearest vertex (a
 * merge); never climbing more than RUN_CLIMB_M at a passage and never passing a vertex twice, so a variant that
 * leaves a run and rejoins it further down counts once, by the longer way. Gaps at passages are not counted. A piste
 * of variants (Kandahar 5a/5b) gets the length of one way down, where its lengthM is the sum of all segments.
 * The search is memoised per vertex; where passages form a loop, the loop is cut where the search first meets it, so
 * the result is deterministic and never longer than a real chain.
 */
export function longestRun(lines: number[][], joinM = JOIN_M): number {
  return longestRunChain(lines, joinM).length;
}

/** longestRun with the chain itself: its edges in order, each [segment index, vertex index] (vertex k to k + 1). */
export function longestRunChain(lines: number[][], joinM = JOIN_M): { length: number; edges: [number, number][] } {
  const n = lines.length;
  const count = (s: number): number => lines[s].length / 3;
  const y = (s: number, i: number): number => lines[s][3 * i + 1];
  const edge = (s: number, i: number): number => {
    const l = lines[s];
    const k = 3 * i;
    return Math.hypot(l[k + 3] - l[k], l[k + 4] - l[k + 1], l[k + 5] - l[k + 2]);
  };
  const nearest = (s: number, x: number, z: number): { i: number; d: number } => {
    let best = { i: 0, d: Infinity };
    for (let i = 0; i < count(s); i++) {
      const d = Math.hypot(lines[s][3 * i] - x, lines[s][3 * i + 2] - z);
      if (d < best.d) best = { i, d };
    }
    return best;
  };
  // Passages, keyed by the vertex they leave from ("s:i").
  const passages = new Map<string, [number, number][]>();
  const pass = (s: number, i: number, t: number, j: number): void => {
    if (y(t, j) > y(s, i) + RUN_CLIMB_M) return;
    const key = `${s}:${i}`;
    passages.set(key, [...(passages.get(key) ?? []), [t, j]]);
  };
  for (let s = 0; s < n; s++) {
    const last = count(s) - 1;
    for (let t = 0; t < n; t++) {
      if (t === s) continue;
      const branch = nearest(s, lines[t][0], lines[t][2]);
      if (branch.d <= joinM) pass(s, branch.i, t, 0);
      const merge = nearest(t, lines[s][3 * last], lines[s][3 * last + 2]);
      if (merge.d <= joinM) pass(s, last, t, merge.i);
    }
  }
  const memo = new Map<string, number>();
  const next = new Map<string, [number, number] | null>();   // the step the best chain takes from a vertex
  const onPath = new Set<string>();
  const best = (s: number, i: number): number => {
    const key = `${s}:${i}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    onPath.add(key);
    let r = 0;
    let step: [number, number] | null = null;
    if (i < count(s) - 1) { r = edge(s, i) + best(s, i + 1); step = [s, i + 1]; }
    for (const [t, j] of passages.get(key) ?? []) {
      if (onPath.has(`${t}:${j}`)) continue;
      const v = best(t, j);
      if (v > r) { r = v; step = [t, j]; }
    }
    onPath.delete(key);
    memo.set(key, r);
    next.set(key, step);
    return r;
  };
  let start = -1;
  let run = 0;
  for (let s = 0; s < n; s++) { const v = best(s, 0); if (start < 0 || v > run) { run = v; start = s; } }
  const edges: [number, number][] = [];
  if (start >= 0) {
    const seen = new Set<string>();
    let at: [number, number] | null = [start, 0];
    while (at && !seen.has(`${at[0]}:${at[1]}`)) {
      seen.add(`${at[0]}:${at[1]}`);
      const step: [number, number] | null = next.get(`${at[0]}:${at[1]}`) ?? null;
      if (step && step[0] === at[0] && step[1] === at[1] + 1) edges.push([at[0], at[1]]);
      at = step;
    }
  }
  return { length: run, edges };
}

/** 3D length of a Line3 inside any of the outlines: each edge in pieces of at most OUTSIDE_PIECE_M, by midpoint. */
function lengthInside(line: number[], outlines: XZ[][]): number {
  if (outlines.length === 0) return 0;
  let sum = 0;
  for (let k = 3; k < line.length; k += 3) {
    const n = Math.max(1, Math.ceil(Math.hypot(line[k] - line[k - 3], line[k + 2] - line[k - 1]) / OUTSIDE_PIECE_M));
    const d = Math.hypot(line[k] - line[k - 3], line[k + 1] - line[k - 2], line[k + 2] - line[k - 1]) / n;
    for (let m = 0; m < n; m++) {
      const t = (m + 0.5) / n;
      const p = { x: line[k - 3] + t * (line[k] - line[k - 3]), z: line[k - 1] + t * (line[k + 2] - line[k - 1]) };
      if (outlines.some((o) => insideRing(p, o))) sum += d;
    }
  }
  return sum;
}

/** Pieces an edge is cut into for the outside measure: at most this long (horizontally). */
export const OUTSIDE_PIECE_M = 10;

/**
 * Length of 3D edges ([x, y, z, x, y, z]) inside and outside the detail areas, and off Bavarian data: each edge cut
 * into equal pieces of at most OUTSIDE_PIECE_M, each piece counted by its midpoint.
 */
function outsideAlong(edges: number[][], areaAt: typeof detailAreaAt, bavariaAt: BavariaAt | null): { out: number; inside: number; offBavaria: number } {
  let out = 0;
  let inside = 0;
  let offBavaria = 0;
  for (const e of edges) {
    const n = Math.max(1, Math.ceil(Math.hypot(e[3] - e[0], e[5] - e[2]) / OUTSIDE_PIECE_M));
    const d = Math.hypot(e[3] - e[0], e[4] - e[1], e[5] - e[2]) / n;
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      const mx = e[0] + t * (e[3] - e[0]);
      const mz = e[2] + t * (e[5] - e[2]);
      if (areaAt(mx, mz) !== null) { inside += d; continue; }
      out += d;
      if (bavariaAt && !bavariaAt(mx, mz)) offBavaria += d;
    }
  }
  return { out, inside, offBavaria };
}

/**
 * A piste's label: 40 % along its longest line segment (by 3D length); for a piste of areas only, the pole of
 * inaccessibility of its largest outline (an area's centroid can lie outside a concave outline). On the ground.
 */
function labelOf(ms: Seg[], terrain: Terrain): { x: number; y: number; z: number } {
  const lines = ms.filter((s) => !s.area);
  if (lines.length > 0) return ground(pointAlong3(lines.reduce((a, b) => (b.length > a.length ? b : a)).line, 0.4), terrain);
  const largest = ms.reduce((a, b) => (ringArea(b.outline!) > ringArea(a.outline!) ? b : a));
  return ground(poleOfInaccessibility(largest.outline!), terrain);
}

/** An area's line: from its highest to its lowest outline point along a path inside the outline (interiorPath). */
export function areaLine(outline: XZ[], hi: XZ, lo: XZ, terrain: Terrain): number[] {
  return toLine3(interiorPath(outline, hi, lo), terrain);
}

function widthOf(s: Seg): number {
  const w = Number(s.tags.width);
  return Number.isFinite(w) && w >= PAINT_MIN_WIDTH_M.piste && w <= 120 ? w : DEFAULT_WIDTH[s.difficulty];
}

// ------------------------------------------------------------------------------------------------ nordic

export function nordicStyle(grooming: string | undefined): NordicTrack['style'] {
  const parts = new Set((grooming ?? '').split(/[;+]/).map((p) => p.trim()));
  if (parts.has('classic') && parts.has('skating')) return 'both';
  if (parts.size === 1 && parts.has('classic')) return 'classic';
  if (parts.size === 1 && parts.has('skating')) return 'skating';
  return 'unknown';
}

/**
 * Cross-country tracks: one per nordic way (nordic:w{id}), plus one per member way of a nordic relation that is not a
 * nordic way itself (nordic:w{member id}; the lowest relation id claims a shared member). A way without a name or
 * grooming takes them from the lowest-id relation that has them. Lines keep their OpenStreetMap direction, cut at the
 * map's edge (longest piece). A relation is kept when one of its members is drawn.
 */
export function bakeNordic(elements: OsmElement[], terrain: Terrain): { tracks: NordicTrack[]; account: Account; clipped: string[] } {
  const account = newAccount();
  const clipped: string[] = [];
  const sorted = [...elements].sort((a, b) => cmpOsmId(osmId(a), osmId(b)));
  const seen = new Set<string>();
  const unique = sorted.filter((e) => {
    if (seen.has(osmId(e))) { drop(account, osmId(e), 'duplicate'); return false; }
    seen.add(osmId(e));
    return true;
  });
  const relations = unique.filter((e) => e.type === 'relation');
  const ownWays = new Set(unique.filter((e) => e.type === 'way').map((e) => e.id));
  const relationsOf = new Map<number, OsmElement[]>();
  for (const r of relations) for (const m of r.members ?? []) if (m.type === 'way') relationsOf.set(m.ref, [...(relationsOf.get(m.ref) ?? []), r]);
  const fromRelations = (wayId: number, key: (t: Record<string, string>) => string | undefined): string | undefined =>
    (relationsOf.get(wayId) ?? []).map((r) => key(r.tags)?.trim()).find((v) => v);
  const nameOf = (t: Record<string, string>) => t.name?.trim() || t['piste:name']?.trim() || undefined;

  const tracks: NordicTrack[] = [];
  const drawn = new Set<number>();
  const addTrack = (wayId: number, tags: Record<string, string>, lines: XZ[][]): 'kept' | 'outside' | 'small' => {
    if (lines.length === 0) return 'small';
    const pieces = lines.flatMap(clipLine);
    const piece = longest(pieces);
    if (!piece) return 'outside';
    if (crossesEdge(lines)) clipped.push(`w${wayId}`);
    const line = toLine3(piece, terrain);
    if (line.length < 6) return 'small';
    tracks.push({ id: `nordic:w${wayId}`, name: nameOf(tags) ?? fromRelations(wayId, nameOf) ?? null,
      style: nordicStyle(tags['piste:grooming'] ?? fromRelations(wayId, (t) => t['piste:grooming'])), lengthM: r1(length3(line)), line, paintId: 0 });
    drawn.add(wayId);
    return 'kept';
  };
  for (const e of unique.filter((x) => x.type === 'way')) {
    if (e.tags.tunnel && e.tags.tunnel !== 'no') { drop(account, osmId(e), 'tunnel'); continue; }
    const how = addTrack(e.id, e.tags, linesOf(e));
    if (how === 'kept') keep(account);
    else drop(account, osmId(e), how === 'outside' ? 'outside_map' : 'too_small');
  }
  for (const r of relations) {
    for (const m of memberLines(r)) {
      if (ownWays.has(m.ref) || drawn.has(m.ref) || relationsOf.get(m.ref)?.[0] !== r) continue;
      addTrack(m.ref, r.tags, m.lines);
    }
    if ((r.members ?? []).some((m) => m.type === 'way' && drawn.has(m.ref))) keep(account);
    else drop(account, osmId(r), 'outside_map', 'no member drawn on the map');
  }
  tracks.sort((a, b) => cmpOsmId(a.id.slice(7), b.id.slice(7)));
  return { tracks, account, clipped };
}
