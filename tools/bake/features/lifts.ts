/**
 * Lifts with their stations and supports.
 *
 * Lifts: aerialway ways of a LiftType (other aerialway values, and lifts tagged disused=yes or abandoned=yes, are dropped
 * as unsupported_type) and railway=funicular ways; id lift:w{id}; path = the ground under the OSM line (cut at the map's edge, longest piece), bottom to top.
 * A lift of which less than MIN_ON_MAP_SHARE lies on the map is a stub at its edge and is dropped as outside_map.
 * Stations: the nearest aerialway=station node within 60 m of a path end, else the nearest closed station way's
 * centroid within 60 m (id station:{osmId}, shared by every lift ending there), else one synthesised at the end
 * (station:lift:w{id}:bottom / :top, "{lift name} bottom/top station"). A station is shared only by lift ends within
 * SHARED_STATION_M of it: of several ends, the nearest keeps it and every other end further away gets a station of its
 * own, as if it had no OSM station (splitEnds). A station of one lift stands at that lift's end support (where the
 * cable ends), not at the OSM station's own position; a shared station stays at the OSM position.
 * Supports: the bottom station at the path's first point, the aerialway=pylon nodes of the way in path order, the top
 * station at the path's last point. Heights above ground: the height tag, else PYLON_HEIGHT / STATION_HEIGHT.
 * Stand-ins (osmId null): evenly spaced every STAND_IN_SPACING metres when a lift of such a type has no OSM pylon; then,
 * for every lift drawn with a rope or cable (CLEARANCE_TYPES: cable cars, gondolas, mixed and chair lifts, and the drag
 * lifts: drag_lift, t-bar, j-bar, platter), at the worst point wherever the sagging cable or rope comes closer than 2 m
 * to the ground, one at a time, between the OSM pylons where there are some (mapped pylons are never moved). Cables
 * are checked outside 20 m of a station; drag-lift ropes along their whole length.
 */
import { CABLE_SAG, type Lift, type LiftType, type Station, type Support } from '../../../src/data/formats';
import { linesOf, osmId, pointOf, ringsOf, type OsmElement, type XZ } from '../lib/osm';
import { latLonToWorld } from '../lib/world';
import {
  clipLine, cmpOsmId, crossesEdge, dist, distanceAlong, drop, ground, keep, length2, length3, longest, newAccount, onMap, pointAt2, r1, ringCentroid,
  toLine3, xzOf, type Account, type Terrain,
} from './common';

export const STATION_RADIUS_M = 60;
export const PYLON_HEIGHT: Record<LiftType, number> = { cable_car: 40, gondola: 18, mixed_lift: 15, chair_lift: 11, drag_lift: 6, 't-bar': 6,
  'j-bar': 6, platter: 6, rope_tow: 2, magic_carpet: 0, funicular: 0 };
export const STATION_HEIGHT: Record<LiftType, number> = { cable_car: 12, gondola: 8, mixed_lift: 8, chair_lift: 6, drag_lift: 3, 't-bar': 3,
  'j-bar': 3, platter: 3, rope_tow: 3, magic_carpet: 3, funicular: 3 };
export const STAND_IN_SPACING: Partial<Record<LiftType, number>> = { gondola: 150, mixed_lift: 150, chair_lift: 120, drag_lift: 80, 't-bar': 80,
  'j-bar': 80, platter: 80 };
/** Lifts whose cable must clear the ground. */
export const CABLE_TYPES: LiftType[] = ['cable_car', 'gondola', 'mixed_lift', 'chair_lift'];
/** Drag lifts: the app draws their haul rope with CABLE_SAG too, so it must clear the ground as well. */
export const DRAG_TYPES: LiftType[] = ['drag_lift', 't-bar', 'j-bar', 'platter'];
export const CLEARANCE_TYPES: LiftType[] = [...CABLE_TYPES, ...DRAG_TYPES];
/** Each lift of a shared station should end within this distance of it (horizontally). */
export const SHARED_STATION_M = 15;
/**
 * The share of its length a lift cut by the map's edge must have on the map. Under it only a stub would stand at the
 * edge, a station and a rope to nowhere (the Laber-Bergbahn: 237 of 1873 m); a longer piece shows where the lift runs
 * (the two chair lifts by Ehrwald: 0.38 and 0.68).
 */
export const MIN_ON_MAP_SHARE = 0.25;
export const CLEARANCE_M = 2;
export const CLEARANCE_STEP_M = 1;
export const STATION_EXCLUSION_M = 20;
/** The stretch next to a station left out of the clearance check: cables 20 m, drag-lift ropes none. */
export const exclusionOf = (type: LiftType): number => (DRAG_TYPES.includes(type) ? 0 : STATION_EXCLUSION_M);
const LIFT_TYPES: LiftType[] = ['cable_car', 'gondola', 'mixed_lift', 'chair_lift', 'drag_lift', 't-bar', 'j-bar', 'platter', 'rope_tow',
  'magic_carpet', 'funicular'];
const TYPE_NAME: Record<LiftType, string> = { cable_car: 'Cable car', gondola: 'Gondola', mixed_lift: 'Mixed lift', chair_lift: 'Chair lift',
  drag_lift: 'Drag lift', 't-bar': 'T-bar', 'j-bar': 'J-bar', platter: 'Platter lift', rope_tow: 'Rope tow', magic_carpet: 'Magic carpet',
  funicular: 'Funicular' };

export interface StandIn { liftId: string; count: number; reason: 'no_osm_pylons' | 'clearance' }
/** A lift end at a shared station: its end support's horizontal distance from the station. */
export interface StationOffset { stationId: string; liftId: string; end: 'bottom' | 'top'; metres: number }
export interface SnapshotMismatches {
  /** aerialway nodes on no way of the aerialways answer. */
  orphanNodes: { id: string; aerialway: string; name: string | null; onMap: boolean }[];
  /** Interior nodes of a kept lift's way that the node answer lacks (pylons of one date missing from the other, or plain bends). */
  missingWayNodes: { liftId: string; nodes: string[] }[];
  /** Nodes whose position differs between the two answers by more than 0.5 m. */
  movedNodes: { id: string; wayId: string; metres: number }[];
}
export interface LiftBake {
  lifts: Lift[];
  stations: Station[];
  accounts: { aerialways: Account; pylons: Account; stations: Account };
  /** railway=funicular ways made into lifts (their railway accounting is paint.ts's). */
  funiculars: string[];
  standIns: StandIn[];
  /** Ends of lifts at shared stations (all within SHARED_STATION_M). */
  stationOffsets: StationOffset[];
  /** Lift ends further than SHARED_STATION_M from a station another lift end is nearer to: they got their own station. */
  splitEnds: StationOffset[];
  /** Lifts whose rope or cable still comes closer than 2 m to the ground where no stand-in can help (next to a support). */
  unresolvedClearance: { liftId: string; s: number; clearance: number }[];
  mismatches: SnapshotMismatches;
  clipped: string[];
}

const num = (v: string | undefined): number | null => {
  const n = Number(v?.trim());
  return v !== undefined && v.trim() !== '' && Number.isFinite(n) ? n : null;
};
const int = (v: string | undefined): number | null => (v !== undefined && /^\s*\d+\s*$/.test(v) ? Number(v) : null);

/** aerialway:duration: minutes ("8.5"), or "mm:ss", or "hh:mm:ss". */
export function durationMinutes(v: string | undefined): number | null {
  if (v === undefined) return null;
  const t = v.trim();
  if (/^\d+(\.\d+)?$/.test(t)) return r1(Number(t));
  let m = /^(\d+):(\d{2})$/.exec(t);
  if (m) return r1(Number(m[1]) + Number(m[2]) / 60);
  m = /^(\d+):(\d{2}):(\d{2})$/.exec(t);
  if (m) return r1(Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) / 60);
  return null;
}

interface Candidate { id: string; p: XZ; name: string | null; height: number | null; node: boolean }
interface Placed extends Support { s: number }

export function bakeLifts(aerialways: OsmElement[], nodes: OsmElement[], railways: OsmElement[], terrain: Terrain): LiftBake {
  const accounts = { aerialways: newAccount(), pylons: newAccount(), stations: newAccount() };
  // Each answer once, in id order; an element listed twice is dropped as a duplicate.
  const isStation = (e: OsmElement) => e.tags.aerialway === 'station';
  const unique = (es: OsmElement[], accountOf: (e: OsmElement) => Account | null): OsmElement[] => {
    const seen = new Set<string>();
    return [...es].sort((a, b) => cmpOsmId(osmId(a), osmId(b))).filter((e) => {
      const id = osmId(e);
      if (!seen.has(id)) { seen.add(id); return true; }
      const a = accountOf(e);
      if (a) drop(a, id, 'duplicate');
      return false;
    });
  };
  aerialways = unique(aerialways, (e) => (isStation(e) ? accounts.stations : accounts.aerialways));
  nodes = unique(nodes, (e) => (isStation(e) ? accounts.stations : accounts.pylons));
  railways = unique(railways, () => null);

  // Station candidates: nodes, and closed station ways' centroids.
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const stationWays = aerialways.filter(isStation);
  const candidates: Candidate[] = [];
  for (const n of nodes) {
    if (n.tags.aerialway !== 'station') continue;
    const p = pointOf(n);
    if (p && onMap(p)) candidates.push({ id: osmId(n), p, name: n.tags.name?.trim() || null, height: num(n.tags.height), node: true });
  }
  for (const w of stationWays) {
    const ring = ringsOf(w).outer[0];
    if (!ring) continue;
    const p = ringCentroid(ring);
    if (onMap(p)) candidates.push({ id: osmId(w), p, name: w.tags.name?.trim() || null, height: num(w.tags.height), node: false });
  }
  candidates.sort((a, b) => cmpOsmId(a.id, b.id));
  const nearStation = (end: XZ): Candidate | null => {
    let best: Candidate | null = null;
    for (const c of candidates) {
      const d = dist(c.p, end);
      if (d > STATION_RADIUS_M) continue;
      if (!best || (c.node && !best.node) || (c.node === best.node && d < dist(best.p, end))) best = c;
    }
    return best;
  };

  const lifts: Lift[] = [];
  const stations = new Map<string, Station & { ground: XZ }>();
  const standIns: StandIn[] = [];
  const clipped: string[] = [];
  const usedPylons = new Map<number, string>();
  const liftOfNode = new Map<number, { liftId: string; kept: boolean; reason?: 'unsupported_type' | 'outside_map'; note?: string }>();
  const missingWayNodes: SnapshotMismatches['missingWayNodes'] = [];
  const movedNodes: SnapshotMismatches['movedNodes'] = [];
  const funiculars: string[] = [];
  const nearEnds = new Set<string>();   // candidates within the radius of some kept lift's end
  const unresolvedClearance: LiftBake['unresolvedClearance'] = [];

  const liftWays = aerialways.filter((e) => !isStation(e)).concat(railways.filter((e) => e.tags.railway === 'funicular'));
  for (const e of liftWays) {
    const id = osmId(e);
    const isFunicular = e.tags.railway === 'funicular' && e.tags.aerialway === undefined;
    const account = accounts.aerialways;
    const type = (isFunicular ? 'funicular' : e.tags.aerialway) as LiftType;
    const markNodes = (kept: boolean, reason?: 'unsupported_type' | 'outside_map', note?: string) => {
      for (const n of e.nodes ?? []) if (!liftOfNode.has(n)) liftOfNode.set(n, { liftId: `lift:${id}`, kept, reason, note });
    };
    if (e.tags.disused === 'yes' || e.tags.abandoned === 'yes') {
      drop(account, id, 'unsupported_type', 'disused');
      markNodes(false, 'unsupported_type', `on ${id}, disused`);
      continue;
    }
    if (!LIFT_TYPES.includes(type) || e.type !== 'way') {
      drop(account, id, 'unsupported_type', `aerialway=${e.tags.aerialway}`);
      markNodes(false, 'unsupported_type', `on ${id}, aerialway=${e.tags.aerialway}`);
      continue;
    }
    const lines = linesOf(e);
    const pieces = lines.flatMap(clipLine);
    const piece = longest(pieces);
    if (!piece || length2(piece) < 1) {
      if (!isFunicular) drop(account, id, 'outside_map');
      markNodes(false, 'outside_map', `on ${id}, off the map`);
      continue;
    }
    if (crossesEdge(lines)) clipped.push(id);
    const fullM = lines.reduce((sum, l) => sum + length2(l), 0);
    if (length2(piece) < MIN_ON_MAP_SHARE * fullM) {
      const note = `a stub: ${Math.round(length2(piece))} of ${Math.round(fullM)} m on the map`;
      if (!isFunicular) drop(account, id, 'outside_map', note);
      markNodes(false, 'outside_map', `on ${id}, ${note}`);
      continue;
    }
    let path = toLine3(piece, terrain);
    if (path[1] > path[path.length - 2]) path = reversed(path);
    const plan = xzOf(path);
    const liftId = `lift:${id}`;
    if (isFunicular) funiculars.push(id); else keep(account);
    markNodes(true);

    const name = e.tags.name?.trim() || TYPE_NAME[type];
    // Pylons: the way's pylon nodes on the (clipped) path, in path order; positions from the way's own geometry.
    const pylons: Placed[] = [];
    const interiorMissing: string[] = [];
    (e.nodes ?? []).forEach((nid, k) => {
      const n = nodeById.get(nid);
      const g = e.geometry?.[k];
      const atWay = g ? latLonToWorld(g.lat, g.lon) : null;
      const atNode = n ? pointOf(n) : null;
      if (atWay && atNode && dist(atWay, atNode) > 0.5) movedNodes.push({ id: `n${nid}`, wayId: id, metres: r1(dist(atWay, atNode)) });
      if (!n && k > 0 && k < (e.nodes?.length ?? 0) - 1) interiorMissing.push(`n${nid}`);
      if (n?.tags.aerialway !== 'pylon') return;
      const p = atWay ?? atNode;
      if (!p) return;
      const s = distanceAlong(plan, p);
      const onPath = dist(pointAt2(plan, s), p) < 1 && s > 0.5 && s < length2(plan) - 0.5;
      if (!onPath) return;
      usedPylons.set(nid, liftId);
      const g2 = ground(pointAt2(plan, s), terrain);
      pylons.push({ x: g2.x, z: g2.z, groundY: g2.y, topY: r1(g2.y + (num(n.tags.height) ?? PYLON_HEIGHT[type])), kind: 'pylon', osmId: `n${nid}`, s: 0 });
    });
    if (interiorMissing.length > 0 && !isFunicular) missingWayNodes.push({ liftId, nodes: interiorMissing });

    // Stations at both ends.
    const ends = [{ p: plan[0], role: 'bottom' as const }, { p: plan[plan.length - 1], role: 'top' as const }];
    const stationIds: string[] = [];
    const stationSupports: Placed[] = [];
    for (const { p, role } of ends) {
      for (const c of candidates) if (dist(c.p, p) <= STATION_RADIUS_M) nearEnds.add(c.id);
      const c = nearStation(p);
      const sid = c ? `station:${c.id}` : `station:${liftId}:${role}`;
      const at = c ? c.p : p;
      const g = ground(p, terrain);
      stationSupports.push({ x: g.x, z: g.z, groundY: g.y, topY: r1(g.y + (c?.height ?? STATION_HEIGHT[type])), kind: 'station',
        osmId: c ? c.id : null, s: 0 });
      stationIds.push(sid);
      const st = stations.get(sid);
      if (st) st.liftIds.push(liftId);
      else {
        const sg = ground(at, terrain);
        stations.set(sid, { id: sid, name: c?.name ?? `${name} ${role} station`, x: sg.x, y: sg.y, z: sg.z, liftIds: [liftId], ground: at });
      }
    }
    let supports: Placed[] = [stationSupports[0], ...pylons, stationSupports[1]];
    for (const sp of supports) sp.s = distanceAlong(plan, sp);
    supports[0].s = 0;
    supports[supports.length - 1].s = length2(plan);
    supports.sort((a, b) => a.s - b.s);

    // Stand-ins where OpenStreetMap has no pylons.
    const spacing = STAND_IN_SPACING[type];
    if (spacing && pylons.length === 0) {
      const L = length2(plan);
      const n = Math.ceil(L / spacing);
      const added: Placed[] = [];
      for (let k = 1; k < n; k++) added.push(standIn(plan, (L * k) / n, type, terrain));
      if (added.length > 0) {
        supports = [supports[0], ...added, supports[supports.length - 1]];
        standIns.push({ liftId, count: added.length, reason: 'no_osm_pylons' });
      }
    }
    // Stand-ins where the cable or rope would come too close to the ground.
    if (CLEARANCE_TYPES.includes(type)) {
      let added = 0;
      for (;;) {
        const worst = worstClearance(plan, supports, type, terrain);
        if (!worst || worst.clearance >= CLEARANCE_M) break;
        if (supports.some((sp) => Math.abs(sp.s - worst.s) < 1)) {
          unresolvedClearance.push({ liftId, s: r1(worst.s), clearance: r1(worst.clearance) });
          break;
        }
        const p = standIn(plan, worst.s, type, terrain);
        supports.push(p);
        supports.sort((a, b) => a.s - b.s);
        if (++added > 1000) throw new Error(`${liftId}: more than 1000 clearance stand-ins`);
      }
      if (added > 0) standIns.push({ liftId, count: added, reason: 'clearance' });
    }

    lifts.push({
      id: liftId, name, ref: e.tags.ref?.trim() || null, type,
      occupancy: int(e.tags['aerialway:occupancy']), capacityPerHour: int(e.tags['aerialway:capacity']),
      durationMin: durationMinutes(e.tags['aerialway:duration']),
      path, supports: supports.map(({ s: _s, ...sp }) => sp), lengthM: r1(length3(path)), riseM: r1(path[path.length - 2] - path[1]),
      stationIds: [stationIds[0], stationIds[1]],
    });
  }

  // Station positions: a station of one lift at that lift's end support; a shared one stays, its ends measured.
  const endsAt = new Map<string, { liftId: string; end: 'bottom' | 'top'; sup: Support }[]>();
  for (const l of lifts) {
    l.stationIds.forEach((sid, k) => {
      const sup = k === 0 ? l.supports[0] : l.supports[l.supports.length - 1];
      endsAt.set(sid, [...(endsAt.get(sid) ?? []), { liftId: l.id, end: k === 0 ? 'bottom' : 'top', sup }]);
    });
  }
  // A station is shared only by lift ends within SHARED_STATION_M of it: of several ends, the nearest keeps it, and
  // each other end further away gets a station of its own at its end support, named like one without an OSM station.
  const splitEnds: { stationId: string; liftId: string; end: 'bottom' | 'top'; metres: number }[] = [];
  for (const [sid, ends] of [...endsAt]) {
    if (ends.length < 2) continue;
    const st = stations.get(sid)!;
    const byDistance = [...ends].sort((a, b) => dist(st, a.sup) - dist(st, b.sup) || cmpLift(a.liftId, b.liftId) || (a.end < b.end ? -1 : 1));
    const keepHere = [byDistance[0], ...byDistance.slice(1).filter((e) => dist(st, e.sup) <= SHARED_STATION_M)];
    for (const e of byDistance.filter((x) => !keepHere.includes(x))) {
      const lift = lifts.find((l) => l.id === e.liftId)!;
      const own = `station:${lift.id}:${e.end}`;
      lift.stationIds[e.end === 'bottom' ? 0 : 1] = own;
      e.sup.osmId = null;
      stations.set(own, { id: own, name: `${lift.name} ${e.end} station`, x: e.sup.x, y: e.sup.groundY, z: e.sup.z, liftIds: [lift.id],
        ground: { x: e.sup.x, z: e.sup.z } });
      endsAt.set(own, [e]);
      st.liftIds = st.liftIds.filter((id) => id !== lift.id || lift.stationIds.includes(sid));
      splitEnds.push({ stationId: sid, liftId: lift.id, end: e.end, metres: r1(dist(st, e.sup)) });
    }
    endsAt.set(sid, keepHere);
  }
  const stationOffsets: StationOffset[] = [];
  for (const [sid, ends] of endsAt) {
    const st = stations.get(sid)!;
    if (ends.length === 1) {
      const { sup } = ends[0];
      Object.assign(st, { x: sup.x, y: sup.groundY, z: sup.z });
      continue;
    }
    for (const e of ends) stationOffsets.push({ stationId: sid, liftId: e.liftId, end: e.end, metres: r1(dist(st, e.sup)) });
  }
  stationOffsets.sort((a, b) => (a.stationId < b.stationId ? -1 : a.stationId > b.stationId ? 1 : cmpLift(a.liftId, b.liftId) || (a.end < b.end ? -1 : 1)));

  // Station accounting: node candidates and station ways.
  const usedStations = new Set([...stations.keys()].filter((k) => !k.startsWith('station:lift:')).map((k) => k.slice('station:'.length)));
  const stationElements = nodes.filter(isStation).concat(stationWays);
  for (const s of stationElements) {
    const id = osmId(s);
    if (usedStations.has(id)) { keep(accounts.stations); continue; }
    const p = s.type === 'node' ? pointOf(s) : ringsOf(s).outer[0] ? ringCentroid(ringsOf(s).outer[0]) : null;
    if (!p) drop(accounts.stations, id, 'too_small', 'no closed outline');
    else if (!onMap(p)) drop(accounts.stations, id, 'outside_map');
    else if (nearEnds.has(id)) drop(accounts.stations, id, 'duplicate', 'a nearer or node station serves that lift end');
    else drop(accounts.stations, id, 'unsupported_type', liftOfNode.get(s.id)?.note ?? 'at no end of a kept lift');
  }
  // Pylons and other aerialway nodes.
  const orphanNodes: SnapshotMismatches['orphanNodes'] = [];
  for (const n of nodes.filter((x) => !isStation(x))) {
    const id = osmId(n);
    const p = pointOf(n);
    const of = liftOfNode.get(n.id);
    if (!of) orphanNodes.push({ id, aerialway: n.tags.aerialway, name: n.tags.name ?? null, onMap: !!p && onMap(p) });
    if (usedPylons.has(n.id)) keep(accounts.pylons);
    else if (!p || !onMap(p)) drop(accounts.pylons, id, 'outside_map');
    else if (n.tags.aerialway !== 'pylon') drop(accounts.pylons, id, 'unsupported_type', `aerialway=${n.tags.aerialway}`);
    else if (!of) drop(accounts.pylons, id, 'unsupported_type', 'on no way of the aerialways answer (snapshot mismatch)');
    else if (!of.kept) drop(accounts.pylons, id, of.reason ?? 'unsupported_type', of.note);
    else drop(accounts.pylons, id, 'outside_map', `off the clipped path of ${of.liftId}`);
  }
  for (const n of nodes.filter(isStation)) {
    if (!liftOfNode.has(n.id)) {
      const p = pointOf(n);
      orphanNodes.push({ id: osmId(n), aerialway: 'station', name: n.tags.name ?? null, onMap: !!p && onMap(p) });
    }
  }
  orphanNodes.sort((a, b) => cmpOsmId(a.id, b.id));

  const stationList = [...stations.values()].map(({ ground: _g, ...s }) => ({ ...s, liftIds: [...s.liftIds].sort(cmpLift) }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  lifts.sort((a, b) => cmpLift(a.id, b.id));
  return { lifts, stations: stationList, accounts, funiculars, standIns: standIns.sort((a, b) => cmpLift(a.liftId, b.liftId) || (a.reason < b.reason ? -1 : 1)),
    stationOffsets, splitEnds: splitEnds.sort((a, b) => cmpLift(a.liftId, b.liftId) || (a.end < b.end ? -1 : 1)), unresolvedClearance: unresolvedClearance.sort((a, b) => cmpLift(a.liftId, b.liftId)),
    mismatches: { orphanNodes, missingWayNodes, movedNodes }, clipped };
}

const cmpLift = (a: string, b: string): number => cmpOsmId(a.slice(5), b.slice(5));

function reversed(line: number[]): number[] {
  const out: number[] = [];
  for (let i = line.length - 3; i >= 0; i -= 3) out.push(line[i], line[i + 1], line[i + 2]);
  return out;
}

function standIn(plan: XZ[], s: number, type: LiftType, terrain: Terrain): Placed {
  const g = ground(pointAt2(plan, s), terrain);
  return { x: g.x, z: g.z, groundY: g.y, topY: r1(g.y + PYLON_HEIGHT[type]), kind: 'pylon', osmId: null, s: distanceAlong(plan, g) };
}

/**
 * The lowest cable clearance over the ground at CLEARANCE_STEP_M steps from each span's lower support, outside
 * exclusionOf(type) of a station; the cable runs straight between support tops, sagging CABLE_SAG × span at mid-span
 * (a parabola). Null when no step is checked.
 */
export function worstClearance(plan: XZ[], supports: { s: number; topY: number; kind: string }[], type: LiftType, terrain: Terrain):
  { s: number; clearance: number } | null {
  const exclusion = exclusionOf(type);
  const stationS = exclusion > 0 ? supports.filter((p) => p.kind === 'station').map((p) => p.s) : [];
  let worst: { s: number; clearance: number } | null = null;
  for (let i = 1; i < supports.length; i++) {
    const a = supports[i - 1];
    const b = supports[i];
    const span = b.s - a.s;
    if (span <= 0) continue;
    for (let s = a.s + CLEARANCE_STEP_M; s < b.s; s += CLEARANCE_STEP_M) {
      if (stationS.some((st) => Math.abs(s - st) <= exclusion)) continue;
      const t = (s - a.s) / span;
      const cable = a.topY + t * (b.topY - a.topY) - 4 * CABLE_SAG[type] * span * t * (1 - t);
      const p = pointAt2(plan, s);
      const c = cable - terrain.heightAt(p.x, p.z);
      if (!worst || c < worst.clearance) worst = { s, clearance: c };
    }
  }
  return worst;
}
