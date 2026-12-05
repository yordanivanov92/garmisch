/**
 * One LoD2 building -> two meshes in world metres (x east, y up, z south):
 *
 *   near  the LoD2 roof and wall polygons, triangulated with earcut in their own planes, flat normals; walls reach down
 *         to one metre under the lowest terrain along their feet (the plinth), so they never float on a slope, but
 *         at most PLINTH_MAX under the building's own lowest wall; where that cap bites a bottom face closes the
 *         building. Bridges keep their LoD2 geometry, open underneath;
 *   far   the largest ground ring, Douglas–Peucker simplified to at most 12 corners (10 with a bottom face), extruded
 *         from the walls' foot to the area-weighted mean roof height with a flat top.
 *
 * Triangles are counter-clockwise seen from outside (the geometric normal (b − a) × (c − a) points out), as
 * src/data/formats.ts asks. Ground and closure polygons are not drawn.
 */
import earcut from 'earcut';
import { ORIGIN, insideMap } from '../lib/world';
import type { ParsedBuilding } from './citygml';

/** The terrain under the buildings. With `grid`, heightAt is bilinear in the cells of that grid (lines at x0 + i·step,
 *  z0 + j·step), and the lowest point along a wall's foot is found exactly; without, by sampling every metre. */
export interface Terrain {
  heightAt(x: number, z: number): number;
  grid?: { x0: number; z0: number; step: number };
}

/** Lowest terrain along the segment a → b: every metre (ends included) and, given the terrain's grid, also where the
 *  segment crosses a grid line and at the bottom of each cell's bilinear (along a line: quadratic) profile. */
export function lowestAlong(terrain: Terrain, ax: number, az: number, bx: number, bz: number): number {
  const at = (t: number) => terrain.heightAt(ax + (bx - ax) * t, az + (bz - az) * t);
  const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az)));
  let low = Infinity;
  for (let k = 0; k <= steps; k++) low = Math.min(low, at(k / steps));
  const g = terrain.grid;
  if (!g) return low;
  const ts = [0, 1];
  for (const [a, b, o] of [[ax, bx, g.x0], [az, bz, g.z0]]) {
    if (Math.abs(b - a) < 1e-12) continue;
    const i0 = Math.ceil((Math.min(a, b) - o) / g.step);
    const i1 = Math.floor((Math.max(a, b) - o) / g.step);
    for (let i = i0; i <= i1; i++) ts.push((o + i * g.step - a) / (b - a));
  }
  ts.sort((p, q) => p - q);
  for (let k = 0; k + 1 < ts.length; k++) {
    const [t0, t1] = [ts[k], ts[k + 1]];
    const [h0, h1] = [at(t0), at(t1)];
    low = Math.min(low, h0, h1);
    if (t1 - t0 < 1e-9) continue;
    // Inside one cell the profile is a quadratic through h0, hm, h1: its vertex, when it is a minimum inside.
    const hm = at((t0 + t1) / 2);
    // p(u) = h0 + b·u + a·u², a = 2(h0 − 2hm + h1), b = −3h0 + 4hm − h1; vertex at u = −b / 2a.
    const a = 2 * (h0 - 2 * hm + h1);
    if (a > 1e-12) {
      const u = (3 * h0 - 4 * hm + h1) / (2 * a);
      if (u > 0 && u < 1) low = Math.min(low, at(t0 + u * (t1 - t0)));
    }
  }
  return low;
}

/** Highest terrain along the segment a → b, found as lowestAlong finds the lowest. */
export function highestAlong(terrain: Terrain, ax: number, az: number, bx: number, bz: number): number {
  return -lowestAlong({ heightAt: (x, z) => -terrain.heightAt(x, z), grid: terrain.grid }, ax, az, bx, bz);
}

/** Tallest part of a vertical wall ring (normal n) standing above the terrain: per metre along the wall, the ring's top
 *  minus the higher of its bottom and the terrain there. */
export function wallVisibleM(ring: readonly V3[], n: V3, terrain: Terrain): number {
  const h = Math.hypot(n[0], n[2]);
  if (h < 0.5 || ring.length < 3) return 0;
  const d: V2 = [-n[2] / h, n[0] / h];
  const o = ring[0];
  const ss = ring.map((q) => (q[0] - o[0]) * d[0] + (q[2] - o[2]) * d[1]);
  const s0 = Math.min(...ss);
  const s1 = Math.max(...ss);
  const steps = Math.max(1, Math.ceil(s1 - s0));
  let best = 0;
  for (let k = 0; k <= steps; k++) {
    const sv = s0 + (s1 - s0) * Math.min(1 - 1e-6, Math.max(1e-6, k / steps));
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < ring.length; i++) {
      const [sa, sb] = [ss[i], ss[(i + 1) % ring.length]];
      if (Math.abs(sb - sa) < 1e-9) continue;
      const t = (sv - sa) / (sb - sa);
      if (t < 0 || t > 1) continue;
      const y = ring[i][1] + t * (ring[(i + 1) % ring.length][1] - ring[i][1]);
      lo = Math.min(lo, y);
      hi = Math.max(hi, y);
    }
    if (lo > hi) continue;
    best = Math.max(best, hi - Math.max(lo, terrain.heightAt(o[0] + d[0] * sv, o[2] + d[1] * sv)));
  }
  return best;
}

/** The part of a planar ring at or above y0 (Sutherland–Hodgman against one horizontal plane). */
function clipBelow(ring: readonly V3[], y0: number): V3[] {
  const out: V3[] = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const ina = a[1] >= y0;
    const inb = b[1] >= y0;
    if (ina) out.push(a);
    if (ina !== inb) {
      const t = (y0 - a[1]) / (b[1] - a[1]);
      out.push([a[0] + t * (b[0] - a[0]), y0, a[2] + t * (b[2] - a[2])]);
    }
  }
  return out;
}

/** A mesh in world metres. Vertices are not shared between polygons, so every vertex carries its face's normal. */
export interface MeshLod {
  positions: number[];   // x, y, z
  normals: number[];     // unit, x, y, z
  parts: number[];       // 0 wall, 1 roof
  indices: number[];
}

export type DropReason = 'no_geometry' | 'outside_map' | 'buried' | 'no_roof' | 'no_walls';

export interface BuiltBuilding {
  gmlId: string;
  centroid: [number, number];          // world x, z of the footprint centroid
  /** Ground outer rings in world [x, z] (the convex hull of all vertices when the building has no ground polygon). */
  footprint: [number, number][][];
  hasGround: boolean;
  groundPolygons: number;
  function: string | null;
  name: string | null;
  heightM: number;                     // highest roof point above the lowest LoD2 wall vertex
  gMin: number;                        // lowest terrain under the walls' feet (lowestAlong)
  footY: number;                       // the walls' foot: gMin − PLINTH_M, capped; a bridge's own lowest wall vertex
  isBridge: boolean;                   // function code in BRIDGE_FUNCTIONS: no plinth
  solidBridge: boolean;                // a bridge LoD2 models as a block down to the valley floor
  capped: boolean;                     // the PLINTH_MAX cap bit: the building has a bottom face
  capDepthM: number;                   // how far the uncapped foot would have gone below the cap
  gMax: number;                        // highest terrain along the footprint edges
  cliffExcessM: number;                // tallest wall visible above the terrain minus (roof top − gMax)
  cliffCut: boolean;                   // cut CLIFF_KEEP_BELOW_TOP_GROUND_M under gMax and closed there
  baseY: number;                       // the bottom of the far LOD and of a closed underside: footY, or the cliff cut
  near: MeshLod;
  far: MeshLod;
  flatRoof: boolean;
  maxRoofY: number;
  /** Ground contact before the plinth: LoD2 ground height minus terrain at each footprint vertex, extremes. */
  sourceGap: { max: number; min: number };
  /** After the plinth: wall foot minus the lowest terrain along each footprint edge (lowestAlong), the largest value. */
  bottomGapMax: number;
  /** After the plinth: deepest wall foot vertex under the terrain. */
  plinthDepthMax: number;
}

/** What happened to the building's polygons, summed over a bake. */
export interface PolygonTally {
  source: number;
  drawnRoof: number;
  drawnWall: number;
  ground: number;
  small: number;              // under MIN_POLYGON_M2
  facingDown: number;         // untyped, ny < −0.25
  degenerate: number;         // fewer than 3 distinct corners or no area after cleaning
  duplicates: number;         // the same polygon again (once turned round), drawn once
  wallsRaised: number;        // walls standing on a lower roof: no plinth, LoD2 bottom kept
  wallsOnRaisedGround: number;   // plinth walls above the building's lowest level that meet the terrain (GROUND_CONTACT_M)
  /** The review's measures of the plinth: walls whose LoD2 bottom is over 3 m above the building's lowest wall vertex
   *  and that the plinth stretches over 3 m (over 10 m), buildings with such walls; source walls under MIN_POLYGON_M2
   *  stretched over 3 m (over 8 m). Counted before the buried / no-walls drops. */
  raisedStretched: { over3m: number; over10m: number; buildings: number; finsOver3m: number; finsOver8m: number };
  wallsFacingIn: number;      // typed or untyped walls whose normal points into the footprint (turned round)
  wallsFacingOut: number;
  wallsUndecided: number;     // both or neither side inside the footprint (inner steps, odd shapes)
  roofsFacingDown: number;    // roof polygons with ny < 0 (turned round)
  roofsVertical: number;      // roof polygons with |ny| ≤ 0.02 (drawn as walls)
  retyped: Record<'wall' | 'roof' | 'ground', number>;   // typed polygons whose normal contradicts the type (trustedKind)
  buildingsRetyped: number;   // buildings with at least one such polygon
}

export const newTally = (): PolygonTally => ({
  source: 0, drawnRoof: 0, drawnWall: 0, ground: 0, small: 0, facingDown: 0, degenerate: 0, duplicates: 0, wallsRaised: 0, wallsOnRaisedGround: 0,
  raisedStretched: { over3m: 0, over10m: 0, buildings: 0, finsOver3m: 0, finsOver8m: 0 },
  wallsFacingIn: 0, wallsFacingOut: 0, wallsUndecided: 0, roofsFacingDown: 0, roofsVertical: 0,
  retyped: { wall: 0, roof: 0, ground: 0 }, buildingsRetyped: 0,
});

export const MIN_POLYGON_M2 = 0.25;
/** Untyped polygons: roof above this normal height, wall within ±, dropped below. */
export const UNTYPED_NY = 0.25;
/** Plinth: wall vertices this close to their wall's lowest vertex move down, the lowest to PLINTH_M under the lowest
 *  terrain at the footprint. */
export const PLINTH_BAND_M = 0.3;
export const PLINTH_M = 1.0;
/** The plinth never reaches more than this under the building's lowest LoD2 wall vertex; below that (a building over
 *  a cliff edge), a bottom face closes the building instead. */
export const PLINTH_MAX = 6;
/** A wall stands at ground level (and gets the plinth) when its lowest vertex is no more than GROUND_LEVEL_M above the
 *  building's lowest LoD2 wall vertex, or no more than GROUND_CONTACT_M above the lowest terrain along its own foot.
 *  Every other wall stands on a lower roof (an upper storey set back, a parapet, a dormer cheek) and keeps its LoD2
 *  bottom. */
export const GROUND_LEVEL_M = 1.0;
export const GROUND_CONTACT_M = 0.5;
/** Cliff-edge extrusions: LoD2 extrudes a few buildings from the lowest terrain point of the footprint, which on a cliff
 *  edge is tens of metres under the rest. When the tallest wall visible above the terrain exceeds the building's own
 *  height (roof top − highest ground under the footprint) by more than CLIFF_EXCESS_TRIGGER_M, the body is cut
 *  CLIFF_KEEP_BELOW_TOP_GROUND_M under that highest ground point and closed underneath there. */
export const CLIFF_EXCESS_TRIGGER_M = 20;
export const CLIFF_KEEP_BELOW_TOP_GROUND_M = 10;
/** ALKIS function codes of bridges (LoD2 models bridge decks as buildings): no plinth, open underneath. */
export const BRIDGE_FUNCTIONS: ReadonlySet<string> = new Set(['53001_1800']);
/** A building whose highest roof point is less than this above the terrain at its centroid is buried. */
export const MIN_ROOF_ABOVE_M = 2;
export const FAR_MAX_VERTICES = 12;
/** Far corners of a building with a bottom face (walls + top + bottom ≤ 36 triangles). */
export const FAR_MAX_VERTICES_CLOSED = 10;
export const FAR_TOLERANCE_M = 1.0;
/** Flag bit 1: every roof polygon flatter than this. */
export const FLAT_ROOF_NY = 0.97;
/** A typed roof this close to vertical is drawn as a wall (a roof with no up-facing side). */
const VERTICAL_ROOF_NY = 0.02;

type V3 = [number, number, number];
type V2 = [number, number];

/** Unit Newell normal of a ring of 3D points (any frame; [0, 0, 0] when the ring has no area). */
export function newellNormal(ring: readonly (readonly number[])[]): V3 {
  const n = newell(ring);
  const len = Math.hypot(n[0], n[1], n[2]);
  return len > 0 ? [n[0] / len, n[1] / len, n[2] / len] : [0, 0, 0];
}

/** Newell vector: twice the vector area of the ring; relative to the first point for precision. */
function newell(ring: readonly (readonly number[])[]): V3 {
  let nx = 0;
  let ny = 0;
  let nz = 0;
  const [ox, oy, oz] = ring[0];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const ax = a[0] - ox, ay = a[1] - oy, az = a[2] - oz;
    const bx = b[0] - ox, by = b[1] - oy, bz = b[2] - oz;
    nx += (ay - by) * (az + bz);
    ny += (az - bz) * (ax + bx);
    nz += (ax - bx) * (ay + by);
  }
  return [nx, ny, nz];
}

/** The class a polygon is drawn as, from its LoD2 kind and the up component of its unit normal; null: not drawn. */
export function drawnKind(kind: ParsedBuilding['surfaces'][number]['kind'], up: number): 'roof' | 'wall' | null {
  if (kind === 'roof' || kind === 'wall') return kind;
  if (kind === 'ground') return null;
  if (up > UNTYPED_NY) return 'roof';
  if (up >= -UNTYPED_NY) return 'wall';
  return null;
}

/** A typed polygon whose normal contradicts its type (the LoD2 data has buildings whose surface types are shuffled:
 *  a "WallSurface" facing the sky, a "RoofSurface" that is a copy of the ground) counts as untyped: 'other'.
 *  Contradictions: a wall with |ny| > UNTYPED_NY, a roof with ny < −UNTYPED_NY, a ground with ny > −UNTYPED_NY. */
export function trustedKind(kind: ParsedBuilding['surfaces'][number]['kind'], up: number): ParsedBuilding['surfaces'][number]['kind'] {
  if (kind === 'wall' && Math.abs(up) > UNTYPED_NY) return 'other';
  if (kind === 'roof' && up < -UNTYPED_NY) return 'other';
  if (kind === 'ground' && up > -UNTYPED_NY) return 'other';
  return kind;
}

/** World point of a UTM [E, N, h]. */
const toWorld = (p: readonly number[]): V3 => [p[0] - ORIGIN.E, p[2], ORIGIN.N - p[1]];

/** Drops consecutive repeats (closer than 1 mm) and a closing repeat. */
function cleanRing(ring: V3[]): V3[] {
  const out: V3[] = [];
  for (const p of ring) {
    const q = out[out.length - 1];
    if (!q || Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) >= 1e-3) out.push(p);
  }
  while (out.length > 1) {
    const a = out[0];
    const b = out[out.length - 1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) >= 1e-3) break;
    out.pop();
  }
  return out;
}

/** Signed area of an [x, z] ring; positive when counter-clockwise seen from above (+y), i.e. clockwise in x/z. */
export function ringAreaUp(r: readonly V2[]): number {
  let s = 0;
  for (let i = 0; i < r.length; i++) {
    const a = r[i];
    const b = r[(i + 1) % r.length];
    s += (a[1] - b[1]) * (a[0] + b[0]);
  }
  return s / 2;
}

/** Area centroid of an [x, z] ring (its vertex mean when it has no area). */
function ringCentroid(r: readonly V2[]): { c: V2; area: number } {
  let a = 0;
  let cx = 0;
  let cz = 0;
  const [ox, oz] = r[0];
  for (let i = 0; i < r.length; i++) {
    const p = r[i];
    const q = r[(i + 1) % r.length];
    const px = p[0] - ox, pz = p[1] - oz, qx = q[0] - ox, qz = q[1] - oz;
    const cr = px * qz - qx * pz;
    a += cr;
    cx += (px + qx) * cr;
    cz += (pz + qz) * cr;
  }
  if (Math.abs(a) < 1e-9) {
    const mx = r.reduce((s, p) => s + p[0], 0) / r.length;
    const mz = r.reduce((s, p) => s + p[1], 0) / r.length;
    return { c: [mx, mz], area: 0 };
  }
  return { c: [ox + cx / (3 * a), oz + cz / (3 * a)], area: Math.abs(a) / 2 };
}

/** Convex hull of [x, z] points (Andrew's monotone chain), counter-clockwise in x/z, no repeats. */
export function convexHull(points: readonly V2[]): V2[] {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: V2, a: V2, b: V2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: V2[] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper: V2[] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

export function pointInRing(x: number, z: number, r: readonly V2[]): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, zi] = r[i];
    const [xj, zj] = r[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** Distance from (x, z) to the nearest edge of a closed ring. */
export function distanceToRing(x: number, z: number, r: readonly V2[]): number {
  let best = Infinity;
  for (let i = 0; i < r.length; i++) {
    const [ax, az] = r[i];
    const [bx, bz] = r[(i + 1) % r.length];
    const dx = bx - ax;
    const dz = bz - az;
    const l2 = dx * dx + dz * dz;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - (ax + t * dx), z - (az + t * dz)));
  }
  return best;
}

function segmentDistance(p: V2, a: V2, b: V2): number {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / l2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dz));
}

/** Douglas–Peucker on the open chain r[i0..i1] (indices into r, cyclic), keeping the farthest interior point when
 *  `keepOne`, so a ring never collapses below four corners. Pushes kept interior indices to `keep`. */
function dpChain(r: readonly V2[], idx: number[], tol: number, keepOne: boolean, keep: Set<number>): void {
  if (idx.length < 3) return;
  const a = r[idx[0]];
  const b = r[idx[idx.length - 1]];
  let worst = -1;
  let dMax = -1;
  for (let k = 1; k < idx.length - 1; k++) {
    const d = segmentDistance(r[idx[k]], a, b);
    if (d > dMax) { dMax = d; worst = k; }
  }
  if (dMax > tol || keepOne) {
    keep.add(idx[worst]);
    dpChain(r, idx.slice(0, worst + 1), tol, false, keep);
    dpChain(r, idx.slice(worst), tol, false, keep);
  }
}

/** Douglas–Peucker simplification of a closed [x, z] ring: tolerance FAR_TOLERANCE_M, × 1.5 until at most
 *  `maxVertices` corners remain. Anchors are the corner farthest from the vertex mean and the corner farthest from it;
 *  each of the two chains between them keeps at least its farthest corner. Keeps the ring's order. */
export function simplifyRing(r: readonly V2[], maxVertices = FAR_MAX_VERTICES, tol0 = FAR_TOLERANCE_M): V2[] {
  const n = r.length;
  if (n <= 4) return [...r];
  const mx = r.reduce((s, p) => s + p[0], 0) / n;
  const mz = r.reduce((s, p) => s + p[1], 0) / n;
  let a = 0;
  for (let i = 1; i < n; i++) if (Math.hypot(r[i][0] - mx, r[i][1] - mz) > Math.hypot(r[a][0] - mx, r[a][1] - mz)) a = i;
  let b = a;
  for (let i = 0; i < n; i++) if (Math.hypot(r[i][0] - r[a][0], r[i][1] - r[a][1]) > Math.hypot(r[b][0] - r[a][0], r[b][1] - r[a][1])) b = i;
  const chain = (from: number, to: number): number[] => {
    const out = [from];
    for (let i = (from + 1) % n; i !== to; i = (i + 1) % n) out.push(i);
    out.push(to);
    return out;
  };
  for (let tol = tol0; ; tol *= 1.5) {
    const keep = new Set<number>([a, b]);
    dpChain(r, chain(a, b), tol, true, keep);
    dpChain(r, chain(b, a), tol, true, keep);
    if (keep.size <= maxVertices) return [...keep].sort((p, q) => p - q).map((i) => r[i]);
  }
}

function emptyLod(): MeshLod {
  return { positions: [], normals: [], parts: [], indices: [] };
}

/** Appends a planar polygon (outer ring + holes, world 3D) with unit normal n: earcut in the polygon's plane, every
 *  triangle turned so that it is counter-clockwise seen from the side n points to. Returns the triangles added. */
function addPolygon(lod: MeshLod, rings: V3[][], n: V3, part: 0 | 1): number {
  // Basis (u, v, n), right-handed: u × v = n.
  const a: V3 = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  let u: V3 = [a[1] * n[2] - a[2] * n[1], a[2] * n[0] - a[0] * n[2], a[0] * n[1] - a[1] * n[0]];
  const ul = Math.hypot(u[0], u[1], u[2]);
  u = [u[0] / ul, u[1] / ul, u[2] / ul];
  const v: V3 = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
  const o = rings[0][0];
  const flat: number[] = [];
  const holes: number[] = [];
  const pts: V3[] = [];
  for (let k = 0; k < rings.length; k++) {
    if (k > 0) holes.push(pts.length);
    for (const p of rings[k]) {
      const d: V3 = [p[0] - o[0], p[1] - o[1], p[2] - o[2]];
      flat.push(d[0] * u[0] + d[1] * u[1] + d[2] * u[2], d[0] * v[0] + d[1] * v[1] + d[2] * v[2]);
      pts.push(p);
    }
  }
  const tris = earcut(flat, holes.length ? holes : undefined, 2);
  const base = lod.positions.length / 3;
  let added = 0;
  for (let t = 0; t < tris.length; t += 3) {
    let [i, j, k] = [tris[t], tris[t + 1], tris[t + 2]];
    const area2 = (flat[2 * j] - flat[2 * i]) * (flat[2 * k + 1] - flat[2 * i + 1])
      - (flat[2 * k] - flat[2 * i]) * (flat[2 * j + 1] - flat[2 * i + 1]);
    if (Math.abs(area2) < 2e-6) continue;   // under 1 mm²
    if (area2 < 0) [j, k] = [k, j];
    lod.indices.push(base + i, base + j, base + k);
    added++;
  }
  for (const p of pts) {
    lod.positions.push(p[0], p[1], p[2]);
    lod.normals.push(n[0], n[1], n[2]);
    lod.parts.push(part);
  }
  return added;
}

/** Drops vertices of a mesh that no triangle uses and renumbers (keeps the order). */
function compact(lod: MeshLod): MeshLod {
  const used = new Int32Array(lod.positions.length / 3).fill(-1);
  const out = emptyLod();
  for (const i of lod.indices) {
    if (used[i] < 0) {
      used[i] = out.parts.length;
      out.positions.push(lod.positions[3 * i], lod.positions[3 * i + 1], lod.positions[3 * i + 2]);
      out.normals.push(lod.normals[3 * i], lod.normals[3 * i + 1], lod.normals[3 * i + 2]);
      out.parts.push(lod.parts[i]);
    }
    out.indices.push(used[i]);
  }
  return out;
}

interface Poly { rings: V3[][]; n: V3; area: number; kind: 'roof' | 'wall' | 'ground' | 'other' }

/** Inside the footprint: inside a ground outer ring and outside its holes (or inside the hull). */
function insideFootprint(x: number, z: number, grounds: V2[][][]): boolean {
  for (const g of grounds) {
    if (!pointInRing(x, z, g[0])) continue;
    if (g.slice(1).some((h) => pointInRing(x, z, h))) continue;
    return true;
  }
  return false;
}

/** heightM (buried only): highest roof point above the building's lowest LoD2 vertex. */
export interface Dropped { drop: DropReason; roofAboveTerrainM?: number; heightM?: number }

export function buildBuilding(b: ParsedBuilding, terrain: Terrain, tally: PolygonTally = newTally()): BuiltBuilding | Dropped {
  // Polygons in world metres, cleaned, with normals and areas.
  const polys: Poly[] = [];
  let retyped = false;
  for (const s of b.surfaces) {
    tally.source++;
    const outer = cleanRing(s.rings[0].map(toWorld));
    if (outer.length < 3) { tally.degenerate++; continue; }
    const rings = [outer, ...s.rings.slice(1).map((r) => cleanRing(r.map(toWorld))).filter((r) => r.length >= 3)];
    const nv = newell(rings[0]);
    let area = Math.hypot(nv[0], nv[1], nv[2]) / 2;
    const len = 2 * area;
    if (len === 0) { tally.degenerate++; continue; }
    const n: V3 = [nv[0] / len, nv[1] / len, nv[2] / len];
    for (const h of rings.slice(1)) {
      const hn = newell(h);
      area -= Math.abs(hn[0] * n[0] + hn[1] * n[1] + hn[2] * n[2]) / 2;
    }
    const kind = trustedKind(s.kind, n[1]);
    if (kind !== s.kind) { tally.retyped[s.kind as 'wall' | 'roof' | 'ground']++; retyped = true; }
    polys.push({ rings, n, area, kind });
  }
  if (retyped) tally.buildingsRetyped++;
  if (polys.length === 0) return { drop: 'no_geometry' };

  // Footprint: ground polygons (outer ring + holes) in x/z, else the convex hull of every vertex.
  const grounds: V2[][][] = polys.filter((p) => p.kind === 'ground').map((p) => p.rings.map((r) => r.map((q): V2 => [q[0], q[2]])));
  const hasGround = grounds.length > 0;
  const footprintPolys: V2[][][] = hasGround ? grounds
    : [[convexHull(polys.flatMap((p) => p.rings[0].map((q): V2 => [q[0], q[2]])))]];
  if (footprintPolys[0][0].length < 3) return { drop: 'no_geometry' };
  let cx = 0;
  let cz = 0;
  let total = 0;
  for (const g of footprintPolys) {
    for (let k = 0; k < g.length; k++) {
      const { c, area } = ringCentroid(g[k]);
      const w = k === 0 ? area : -area;
      cx += c[0] * w;
      cz += c[1] * w;
      total += w;
    }
  }
  const centroid: V2 = total > 1e-9 ? [cx / total, cz / total] : ringCentroid(footprintPolys[0][0]).c;
  if (!insideMap(centroid[0], centroid[1])) return { drop: 'outside_map' };

  const isBridge = b.function !== null && BRIDGE_FUNCTIONS.has(b.function);

  // Ground contact of the source, for the report: LoD2 ground height minus terrain at each footprint vertex.
  const sourceGap = { max: -Infinity, min: Infinity };
  for (const p of polys) {
    if (p.kind !== 'ground') continue;
    for (const r of p.rings) {
      for (const q of r) {
        const d = q[1] - terrain.heightAt(q[0], q[2]);
        sourceGap.max = Math.max(sourceGap.max, d);
        sourceGap.min = Math.min(sourceGap.min, d);
      }
    }
  }

  // Pass 1: what is drawn, as what, facing which way.
  const drawn: { kind: 'roof' | 'wall'; n: V3; rings: V3[][]; ground: boolean }[] = [];
  const seenPolygons = new Set<string>();
  for (const p of polys) {
    if (p.kind === 'ground') { tally.ground++; continue; }
    let kind = drawnKind(p.kind, p.n[1]);
    if (kind === null) { tally.facingDown++; continue; }
    // Walls are measured after the plinth (a 10 cm kerb along a terrace becomes a real wall), or as in the source when
    // they get no plinth.
    if (kind === 'roof' && p.area < MIN_POLYGON_M2) { tally.small++; continue; }
    let n = p.n;
    let rings = p.rings;
    const flip = () => {
      n = [-n[0], -n[1], -n[2]];
      rings = rings.map((r) => [...r].reverse());
    };
    if (kind === 'roof') {
      if (Math.abs(n[1]) <= VERTICAL_ROOF_NY) {
        tally.roofsVertical++;
        kind = 'wall';
      } else if (n[1] < 0) {
        tally.roofsFacingDown++;
        flip();
      }
    }
    if (kind === 'wall') {
      // Which side of the wall is the building? Test a point 0.3 m to either side of the wall's middle.
      const h = Math.hypot(n[0], n[2]);
      if (h > 0.5) {
        const r0 = rings[0];
        const mx = r0.reduce((s, q) => s + q[0], 0) / r0.length;
        const mz = r0.reduce((s, q) => s + q[2], 0) / r0.length;
        const ox = (0.3 * n[0]) / h;
        const oz = (0.3 * n[2]) / h;
        const front = insideFootprint(mx + ox, mz + oz, footprintPolys);
        const back = insideFootprint(mx - ox, mz - oz, footprintPolys);
        if (front && !back) { tally.wallsFacingIn++; flip(); }
        else if (!front && back) tally.wallsFacingOut++;
        else tally.wallsUndecided++;
      } else {
        tally.wallsUndecided++;
      }
    }
    // LoD2 repeats a few polygons, sometimes wound the other way; turned round, the copy would lie on the original.
    const key = rings.map((r) => r.map((q) => q.map((v) => Math.round(v * 100)).join(',')).sort().join(';')).join('|');
    if (seenPolygons.has(key)) { tally.duplicates++; continue; }
    seenPolygons.add(key);
    drawn.push({ kind, n, rings, ground: false });
  }

  // Far LOD footprint: the largest ground ring (else the hull), simplified.
  let largest = footprintPolys[0][0];
  for (const g of footprintPolys) if (Math.abs(ringAreaUp(g[0])) > Math.abs(ringAreaUp(largest))) largest = g[0];
  const farRing = (maxVertices: number): V2[] => {
    const r = simplifyRing(dedupe2(largest), maxVertices);
    return ringAreaUp(r) < 0 ? [...r].reverse() : r;
  };
  let ring = farRing(FAR_MAX_VERTICES);

  // The wall's bottom band: vertices within PLINTH_BAND_M of its lowest one, at most half its height.
  const bandOf = (rings: V3[][]) => {
    let low = Infinity;
    let high = -Infinity;
    for (const r of rings) for (const q of r) { low = Math.min(low, q[1]); high = Math.max(high, q[1]); }
    return { low, top: low + Math.min(PLINTH_BAND_M, (high - low) / 2) };
  };

  // Which walls stand at ground level (GROUND_LEVEL_M, GROUND_CONTACT_M), and gMin: the lowest terrain under their
  // feet. Sampled every metre (ends included) and exactly (lowestAlong) along each ground-level wall's foot edges (ring
  // edges between two bottom-band vertices), along the footprint and far-LOD rings, and at every footprint vertex where
  // the chunk writer's 1/32 m grid puts it (on a summit cliff that differs by centimetres).
  const snap = (v: number) => Math.round(v * 32) / 32;
  let gMin = Infinity;
  const sampleRing = (r: readonly V2[]) => {
    for (let i = 0; i < r.length; i++) {
      const [ax, az] = r[i];
      const [bx, bz] = r[(i + 1) % r.length];
      gMin = Math.min(gMin, lowestAlong(terrain, ax, az, bx, bz), terrain.heightAt(snap(ax), snap(az)));
    }
  };
  let lowestWall = Infinity;
  const footLow = new Map<number, number>();
  drawn.forEach((d, k) => {
    if (d.kind !== 'wall') return;
    const { low, top } = bandOf(d.rings);
    lowestWall = Math.min(lowestWall, low);
    let g = Infinity;
    for (const r of d.rings) {
      for (let i = 0; i < r.length; i++) {
        const a = r[i];
        const c = r[(i + 1) % r.length];
        if (a[1] <= top) g = Math.min(g, terrain.heightAt(a[0], a[2]));
        if (a[1] <= top && c[1] <= top) g = Math.min(g, lowestAlong(terrain, a[0], a[2], c[0], c[2]));
      }
    }
    footLow.set(k, g);
  });
  // Another wall in the same plane (every vertex within 15 cm of this wall's plane: LoD2 walls are not quite planar;
  // normals within 5.7°), overlapping
  // this one along the wall by more than 5 cm, that reaches lower: it already closes the building below this wall.
  const coveredBelow = (k: number) => {
    const a = drawn[k];
    const h = Math.hypot(a.n[0], a.n[2]);
    if (h < 0.5) return false;
    const [nx, nz] = [a.n[0] / h, a.n[2] / h];
    const [ox, oz] = [a.rings[0][0][0], a.rings[0][0][2]];
    const along = (r: readonly V3[]) => r.map((q) => -nz * (q[0] - ox) + nx * (q[2] - oz));
    const sa = along(a.rings[0]);
    const low = bandOf(a.rings).low;
    return drawn.some((b2, j) => {
      if (j === k || b2.kind !== 'wall' || bandOf(b2.rings).low > low - 0.05) return false;
      const hb = Math.hypot(b2.n[0], b2.n[2]);
      if (hb < 0.5 || Math.abs(nx * b2.n[0] + nz * b2.n[2]) / hb < 0.995) return false;
      if (b2.rings[0].some((q) => Math.abs(nx * (q[0] - ox) + nz * (q[2] - oz)) > 0.15)) return false;
      const sb = along(b2.rings[0]);
      return Math.min(Math.max(...sa), Math.max(...sb)) - Math.max(Math.min(...sa), Math.min(...sb)) > 0.05;
    });
  };
  drawn.forEach((d, k) => {
    if (d.kind !== 'wall') return;
    const { low } = bandOf(d.rings);
    if (low <= lowestWall + GROUND_LEVEL_M) d.ground = true;
    else if (low <= footLow.get(k)! + GROUND_CONTACT_M && !coveredBelow(k)) { d.ground = true; tally.wallsOnRaisedGround++; }
    else tally.wallsRaised++;
    if (d.ground) gMin = Math.min(gMin, footLow.get(k)!);
  });
  for (const g of footprintPolys) for (const r of g) sampleRing(r);
  sampleRing(ring);
  if (lowestWall === Infinity) for (const p of polys) for (const r of p.rings) for (const q of r) lowestWall = Math.min(lowestWall, q[1]);

  // The walls' foot: PLINTH_M under gMin, but never more than PLINTH_MAX under the building's lowest LoD2 wall
  // vertex. Where that cap bites, a bottom face closes the building at the foot. Bridges keep their LoD2 geometry.
  const capY = lowestWall - PLINTH_MAX;
  const capped = !isBridge && gMin - PLINTH_M < capY;
  const footY = isBridge ? lowestWall : Math.max(gMin - PLINTH_M, capY);

  // Pass 2: the plinth, on ground-level walls only. The bottom band moves down as one, its highest vertex onto footY, so
  // the 10-30 cm steps LoD2 has where a terrace slab meets a wall keep their shape; nothing goes under capY.
  let plinthDepthMax = -Infinity;
  let parts: { kind: 'roof' | 'wall'; n: V3; rings: V3[][] }[] = [];
  let stretchedRaised = false;
  const areaOf = (rings: V3[][], n: V3) => {
    let area = 0;
    for (const [k, r] of rings.entries()) {
      const v = newell(r);
      area += ((k === 0 ? 1 : -1) * Math.abs(v[0] * n[0] + v[1] * n[1] + v[2] * n[2])) / 2;
    }
    return area;
  };
  for (const d of drawn) {
    let rings = d.rings;
    if (d.kind === 'wall' && d.ground && !isBridge) {
      const { top } = bandOf(rings);
      let bandHigh = -Infinity;
      for (const r of rings) for (const q of r) if (q[1] <= top) bandHigh = Math.max(bandHigh, q[1]);
      const drop = Math.max(0, bandHigh - footY);
      rings = rings.map((r) => r.map((q): V3 => (q[1] <= top ? [q[0], Math.max(q[1] - drop, capY), q[2]] : q)));
      const stretch = bandOf(d.rings).low - bandOf(rings).low;
      if (bandOf(d.rings).low - lowestWall > 3 && stretch > 3) {
        tally.raisedStretched.over3m++;
        if (stretch > 10) tally.raisedStretched.over10m++;
        stretchedRaised = true;
      }
      if (areaOf(d.rings, d.n) < MIN_POLYGON_M2 && stretch > 3) {
        tally.raisedStretched.finsOver3m++;
        if (stretch > 8) tally.raisedStretched.finsOver8m++;
      }
    }
    if (d.kind === 'wall' && areaOf(rings, d.n) < MIN_POLYGON_M2) { tally.small++; continue; }
    parts.push({ kind: d.kind, n: d.n, rings });
  }
  if (stretchedRaised) tally.raisedStretched.buildings++;

  // Cliff-edge extrusion: the tallest wall visible above the terrain against the building's own height above its
  // highest ground. Cut and closed only where every roof lies above the cut, so the cut's cross-section is the footprint.
  let gMax = -Infinity;
  for (const g of footprintPolys) {
    for (const r of g) {
      for (let i = 0; i < r.length; i++) gMax = Math.max(gMax, highestAlong(terrain, r[i][0], r[i][1], r[(i + 1) % r.length][0], r[(i + 1) % r.length][1]));
    }
  }
  let roofTop = -Infinity;
  let roofBottom = Infinity;
  let visibleWallM = 0;
  for (const p of parts) {
    if (p.kind === 'roof') for (const r of p.rings) for (const q of r) { roofTop = Math.max(roofTop, q[1]); roofBottom = Math.min(roofBottom, q[1]); }
    else visibleWallM = Math.max(visibleWallM, wallVisibleM(p.rings[0], p.n, terrain));
  }
  const cliffExcessM = visibleWallM - (roofTop - gMax);
  const cutY = gMax - CLIFF_KEEP_BELOW_TOP_GROUND_M;
  const cliffCut = !isBridge && cliffExcessM > CLIFF_EXCESS_TRIGGER_M && cutY > footY && roofBottom > cutY;
  if (cliffCut) {
    parts = parts.flatMap((p) => {
      const rings = p.rings.map((r) => clipBelow(r, cutY));
      if (rings[0].length < 3) return [];
      const kept = [rings[0], ...rings.slice(1).filter((r) => r.length >= 3)];
      if (p.kind === 'wall' && areaOf(kept, p.n) < MIN_POLYGON_M2) { tally.small++; return []; }
      return [{ ...p, rings: kept }];
    });
  }
  const baseY = cliffCut ? cutY : footY;
  const closed = capped || cliffCut;

  const near = emptyLod();
  let roofTris = 0;
  let wallTris = 0;
  let maxRoofY = -Infinity;
  let flatRoof = true;
  let roofWeight = 0;
  let roofHeightSum = 0;
  for (const { kind, n, rings } of parts) {
    if (kind === 'wall') {
      if (!isBridge) {
        for (const r of rings) for (const q of r) if (q[1] <= footY) plinthDepthMax = Math.max(plinthDepthMax, terrain.heightAt(q[0], q[2]) - q[1]);
      }
      const added = addPolygon(near, rings, n, 0);
      if (added > 0) tally.drawnWall++;
      wallTris += added;
    } else {
      const added = addPolygon(near, rings, n, 1);
      if (added === 0) continue;
      tally.drawnRoof++;
      roofTris += added;
      for (const r of rings) for (const q of r) maxRoofY = Math.max(maxRoofY, q[1]);
      if (n[1] <= FLAT_ROOF_NY) flatRoof = false;
      // Mean height over the roof's horizontal projection: the plane's height at the projected-area centroid.
      let pa = 0;
      let px = 0;
      let pz = 0;
      rings.forEach((r, k) => {
        const { c, area } = ringCentroid(r.map((q): V2 => [q[0], q[2]]));
        const w = k === 0 ? area : -area;
        pa += w;
        px += c[0] * w;
        pz += c[1] * w;
      });
      if (pa > 1e-6) {
        const o = rings[0][0];
        const y = o[1] - (n[0] * (px / pa - o[0]) + n[2] * (pz / pa - o[2])) / n[1];
        roofWeight += pa;
        roofHeightSum += pa * y;
      }
    }
  }

  if (roofTris === 0) return { drop: 'no_roof' };
  const centroidY = terrain.heightAt(centroid[0], centroid[1]);
  if (maxRoofY < centroidY + MIN_ROOF_ABOVE_M) {
    let lowest = Infinity;
    for (const p of polys) for (const r of p.rings) for (const q of r) lowest = Math.min(lowest, q[1]);
    return { drop: 'buried', roofAboveTerrainM: maxRoofY - centroidY, heightM: maxRoofY - lowest };
  }
  if (wallTris < 3) return { drop: 'no_walls' };

  // Closed underside where the cap bites or a cliff-edge extrusion is cut: the footprint at baseY, facing down, as wall.
  const DOWN: V3 = [0, -1, 0];
  if (closed) {
    for (const g of footprintPolys) addPolygon(near, g.map((r) => r.map(([x, z]): V3 => [x, baseY, z])), DOWN, 0);
    // Walls + top + bottom stay within the far budget: 10 corners -> 20 + 8 + 8 triangles.
    ring = farRing(FAR_MAX_VERTICES_CLOSED);
  }

  // Far LOD: the simplified ring extruded from the walls' foot to the mean roof height, flat top (and bottom if capped).
  const top = Math.max(roofWeight > 0 ? roofHeightSum / roofWeight : maxRoofY, baseY + 1);
  const far = emptyLod();
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i];
    const [bx, bz] = ring[(i + 1) % ring.length];
    const dx = bx - ax;
    const dz = bz - az;
    const len = Math.hypot(dx, dz);
    if (len < 1e-3) continue;
    const n: V3 = [-dz / len, 0, dx / len];
    const base = far.parts.length;
    for (const [x, y, z] of [[ax, baseY, az], [bx, baseY, bz], [bx, top, bz], [ax, top, az]]) {
      far.positions.push(x, y, z);
      far.normals.push(n[0], n[1], n[2]);
      far.parts.push(0);
    }
    far.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  addPolygon(far, [ring.map(([x, z]): V3 => [x, top, z])], [0, 1, 0], 1);
  if (closed) addPolygon(far, [ring.map(([x, z]): V3 => [x, baseY, z])], DOWN, 0);

  // Gaps under walls: wall foot minus the lowest terrain along each footprint edge; the largest value.
  let bottomGapMax = -Infinity;
  for (const g of footprintPolys) {
    for (const r of g) {
      for (let i = 0; i < r.length; i++) {
        const [ax, az] = r[i];
        const [bx, bz] = r[(i + 1) % r.length];
        bottomGapMax = Math.max(bottomGapMax, baseY - lowestAlong(terrain, ax, az, bx, bz));
      }
    }
  }

  // A bridge modelled as a solid block down to the valley floor: 3 m or more tall and its LoD2 bottom no more than a
  // metre above the terrain at its middle.
  const solidBridge = isBridge && maxRoofY - lowestWall >= 3 && lowestWall <= centroidY + 1;

  return {
    gmlId: b.gmlId, function: b.function, name: b.name, heightM: maxRoofY - lowestWall,
    centroid, footprint: footprintPolys.map((g) => g[0]), hasGround, groundPolygons: grounds.length, gMin, footY,
    isBridge, solidBridge, capped, capDepthM: capped ? capY - (gMin - PLINTH_M) : 0,
    gMax, cliffExcessM, cliffCut, baseY,
    near: compact(near), far, flatRoof, maxRoofY,
    sourceGap: hasGround ? sourceGap : { max: NaN, min: NaN }, bottomGapMax, plinthDepthMax,
  };
}

/** Drops consecutive repeats (closer than 1 mm) of an [x, z] ring, closing one included. */
function dedupe2(r: readonly V2[]): V2[] {
  const out: V2[] = [];
  for (const p of r) {
    const q = out[out.length - 1];
    if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) >= 1e-3) out.push(p);
  }
  while (out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) < 1e-3) out.pop();
  return out;
}
