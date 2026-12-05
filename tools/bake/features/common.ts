/**
 * What the feature bakes (pistes.ts, lifts.ts, points.ts, paint.ts) share: the drop bookkeeping, rounding to the
 * contract's 0.1 m, clipping to the map, and plane geometry in world metres (x east, z south).
 */
import type { Line3 } from '../../../src/data/formats';
import type { XZ } from '../lib/osm';

/** Why an extracted element is not in features.json. */
export type DropReason = 'outside_map' | 'not_on_mountain' | 'private' | 'too_small' | 'tunnel' | 'unsupported_type'
  | 'duplicate' | 'correction';
export const DROP_REASONS: readonly DropReason[] = ['outside_map', 'not_on_mountain', 'private', 'too_small', 'tunnel',
  'unsupported_type', 'duplicate', 'correction'];

export interface Dropped { id: string; reason: DropReason; note?: string }
/** One category's bookkeeping: every extracted element is kept or dropped for a reason. */
export interface Account { extracted: number; kept: number; dropped: Dropped[] }
export const newAccount = (): Account => ({ extracted: 0, kept: 0, dropped: [] });
export function keep(a: Account): void { a.extracted++; a.kept++; }
export function drop(a: Account, id: string, reason: DropReason, note?: string): void {
  a.extracted++;
  a.dropped.push(note === undefined ? { id, reason } : { id, reason, note });
}

/** Height lookup: FinestTerrain, or a function in tests. */
export interface Terrain { heightAt(x: number, z: number): number }

/** Rounds to the contract's 0.1 m (and never gives −0). */
export const r1 = (v: number): number => Math.round(v * 10) / 10 + 0;
export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** OpenStreetMap ids "n1" < "w1" < "r1"; numerically within a type. */
export function cmpOsmId(a: string, b: string): number {
  const order = 'nwr';
  return order.indexOf(a[0]) - order.indexOf(b[0]) || Number(a.slice(1)) - Number(b.slice(1));
}

/** Half the map's extent: |x| ≤ HALF_X and |z| ≤ HALF_Z is on the map. */
export const HALF_X = 10240;
export const HALF_Z = 12800;
export const onMap = (p: XZ): boolean => Math.abs(p.x) <= HALF_X && Math.abs(p.z) <= HALF_Z;

/** Whether a kept element was cut at the map's edge: some of its points lie off the map. */
export const crossesEdge = (lines: XZ[][]): boolean => lines.some((l) => l.some((p) => !onMap(p)));

export const dist = (a: XZ, b: XZ): number => Math.hypot(a.x - b.x, a.z - b.z);

/** A point rounded to 0.1 m with its height from the terrain at the rounded position (also rounded). */
export function ground(p: XZ, terrain: Terrain): { x: number; y: number; z: number } {
  const x = r1(p.x);
  const z = r1(p.z);
  return { x, y: r1(terrain.heightAt(x, z)), z };
}

/** A line as Line3: rounded, its heights from the terrain, repeated points (after rounding) removed. */
export function toLine3(line: XZ[], terrain: Terrain): Line3 {
  const out: number[] = [];
  for (const p of line) {
    const g = ground(p, terrain);
    const n = out.length;
    if (n >= 3 && out[n - 3] === g.x && out[n - 1] === g.z) continue;
    out.push(g.x, g.y, g.z);
  }
  return out;
}

export function length3(line: Line3): number {
  let sum = 0;
  for (let i = 3; i < line.length; i += 3) sum += Math.hypot(line[i] - line[i - 3], line[i + 1] - line[i - 2], line[i + 2] - line[i - 1]);
  return sum;
}

export function length2(line: XZ[]): number {
  let sum = 0;
  for (let i = 1; i < line.length; i++) sum += dist(line[i - 1], line[i]);
  return sum;
}

export const xzOf = (line: Line3): XZ[] => {
  const out: XZ[] = [];
  for (let i = 0; i < line.length; i += 3) out.push({ x: line[i], z: line[i + 2] });
  return out;
};

/** The point at a share (0..1) of a Line3's 3D length. */
export function pointAlong3(line: Line3, share: number): XZ {
  const target = length3(line) * share;
  let run = 0;
  for (let i = 3; i < line.length; i += 3) {
    const d = Math.hypot(line[i] - line[i - 3], line[i + 1] - line[i - 2], line[i + 2] - line[i - 1]);
    if (run + d >= target && d > 0) {
      const t = (target - run) / d;
      return { x: line[i - 3] + t * (line[i] - line[i - 3]), z: line[i - 1] + t * (line[i + 2] - line[i - 1]) };
    }
    run += d;
  }
  return { x: line[line.length - 3], z: line[line.length - 1] };
}

/** The point at a plan distance s along a line (clamped to its ends). */
export function pointAt2(line: XZ[], s: number): XZ {
  let run = 0;
  for (let i = 1; i < line.length; i++) {
    const d = dist(line[i - 1], line[i]);
    if (run + d >= s && d > 0) {
      const t = Math.max(0, (s - run) / d);
      return { x: line[i - 1].x + t * (line[i].x - line[i - 1].x), z: line[i - 1].z + t * (line[i].z - line[i - 1].z) };
    }
    run += d;
  }
  return line[line.length - 1];
}

/** Plan distance along a line to its point nearest p. */
export function distanceAlong(line: XZ[], p: XZ): number {
  let best = Infinity;
  let at = 0;
  let run = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    const d = dist(a, b);
    const t = d > 0 ? Math.min(1, Math.max(0, ((p.x - a.x) * (b.x - a.x) + (p.z - a.z) * (b.z - a.z)) / (d * d))) : 0;
    const q = { x: a.x + t * (b.x - a.x), z: a.z + t * (b.z - a.z) };
    const e = dist(p, q);
    if (e < best) { best = e; at = run + t * d; }
    run += d;
  }
  return at;
}

// ------------------------------------------------------------------------------------------------ clipping

/** The parts of a line on the map, each of two points or more, cut exactly at the map's edge (Liang–Barsky). */
export function clipLine(line: XZ[]): XZ[][] {
  const pieces: XZ[][] = [];
  let piece: XZ[] = [];
  const flush = () => { if (piece.length >= 2) pieces.push(piece); piece = []; };
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    const c = clipSegment(a, b);
    if (!c) { flush(); continue; }
    const [p, q] = c;
    const last = piece[piece.length - 1];
    if (!last || last.x !== p.x || last.z !== p.z) { flush(); piece.push(p); }
    piece.push(q);
    if (q !== b) flush();
  }
  flush();
  return pieces;
}

function clipSegment(a: XZ, b: XZ): [XZ, XZ] | null {
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  for (const [p, q] of [[-dx, a.x + HALF_X], [dx, HALF_X - a.x], [-dz, a.z + HALF_Z], [dz, HALF_Z - a.z]]) {
    if (p === 0) { if (q < 0) return null; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return null; if (t > t0) t0 = t; } else { if (t < t0) return null; if (t < t1) t1 = t; }
  }
  return [t0 === 0 ? a : { x: a.x + t0 * dx, z: a.z + t0 * dz }, t1 === 1 ? b : { x: a.x + t1 * dx, z: a.z + t1 * dz }];
}

/** The longest piece (by plan length; the first of equals), or null. */
export function longest(pieces: XZ[][]): XZ[] | null {
  let best: XZ[] | null = null;
  let bestLen = -1;
  for (const p of pieces) { const l = length2(p); if (l > bestLen) { best = p; bestLen = l; } }
  return best;
}

/** A closed ring cut to the map (Sutherland–Hodgman), closed again; null when nothing is left. */
export function clipRing(ring: XZ[]): XZ[] | null {
  let pts = ring.slice(0, -1);
  const edges: [(p: XZ) => boolean, (a: XZ, b: XZ) => XZ][] = [
    [(p) => p.x >= -HALF_X, (a, b) => cutX(a, b, -HALF_X)],
    [(p) => p.x <= HALF_X, (a, b) => cutX(a, b, HALF_X)],
    [(p) => p.z >= -HALF_Z, (a, b) => cutZ(a, b, -HALF_Z)],
    [(p) => p.z <= HALF_Z, (a, b) => cutZ(a, b, HALF_Z)],
  ];
  for (const [inside, cut] of edges) {
    const out: XZ[] = [];
    for (let i = 0; i < pts.length; i++) {
      const cur = pts[i];
      const prev = pts[(i + pts.length - 1) % pts.length];
      if (inside(cur)) { if (!inside(prev)) out.push(cut(prev, cur)); out.push(cur); } else if (inside(prev)) out.push(cut(prev, cur));
    }
    pts = out;
    if (pts.length < 3) return null;
  }
  return [...pts, pts[0]];
}
const cutX = (a: XZ, b: XZ, x: number): XZ => ({ x, z: a.z + ((x - a.x) / (b.x - a.x)) * (b.z - a.z) });
const cutZ = (a: XZ, b: XZ, z: number): XZ => ({ x: a.x + ((z - a.z) / (b.z - a.z)) * (b.x - a.x), z });

// ------------------------------------------------------------------------------------------------ distances and areas

function pointSegment(p: XZ, a: XZ, b: XZ): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.z - a.z) * dz) / l2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.z - (a.z + t * dz));
}

const cross = (o: XZ, a: XZ, b: XZ): number => (a.x - o.x) * (b.z - o.z) - (a.z - o.z) * (b.x - o.x);

function segmentSegment(a: XZ, b: XZ, c: XZ, d: XZ): number {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  return Math.min(pointSegment(a, c, d), pointSegment(b, c, d), pointSegment(c, a, b), pointSegment(d, a, b));
}

/** Smallest plan distance from a point to a line (a single point counts as a line of one point). */
export function pointLineDistance(p: XZ, line: XZ[]): number {
  if (line.length === 1) return dist(p, line[0]);
  let best = Infinity;
  for (let i = 1; i < line.length; i++) best = Math.min(best, pointSegment(p, line[i - 1], line[i]));
  return best;
}

export interface Box { x0: number; z0: number; x1: number; z1: number }
export function boxOf(line: XZ[]): Box {
  const b = { x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity };
  for (const p of line) { b.x0 = Math.min(b.x0, p.x); b.z0 = Math.min(b.z0, p.z); b.x1 = Math.max(b.x1, p.x); b.z1 = Math.max(b.z1, p.z); }
  return b;
}

/** Whether two lines come within d of each other (plan). */
export function linesWithin(l1: XZ[], l2: XZ[], d: number, b1 = boxOf(l1), b2 = boxOf(l2)): boolean {
  if (b1.x0 - d > b2.x1 || b2.x0 - d > b1.x1 || b1.z0 - d > b2.z1 || b2.z0 - d > b1.z1) return false;
  if (l1.length === 1 || l2.length === 1) return l1.length === 1 ? pointLineDistance(l1[0], l2) <= d : pointLineDistance(l2[0], l1) <= d;
  for (let i = 1; i < l1.length; i++) for (let j = 1; j < l2.length; j++) if (segmentSegment(l1[i - 1], l1[i], l2[j - 1], l2[j]) <= d) return true;
  return false;
}

/** Area of a closed ring in m² (always positive). */
export function ringArea(ring: XZ[]): number {
  let s = 0;
  for (let i = 0; i + 1 < ring.length; i++) s += ring[i].x * ring[i + 1].z - ring[i + 1].x * ring[i].z;
  return Math.abs(s) / 2;
}

/** Area centroid of a closed ring (the vertex mean for a degenerate one). */
export function ringCentroid(ring: XZ[]): XZ {
  let a = 0;
  let cx = 0;
  let cz = 0;
  const o = ring[0];
  for (let i = 0; i + 1 < ring.length; i++) {
    const p = { x: ring[i].x - o.x, z: ring[i].z - o.z };
    const q = { x: ring[i + 1].x - o.x, z: ring[i + 1].z - o.z };
    const c = p.x * q.z - q.x * p.z;
    a += c;
    cx += (p.x + q.x) * c;
    cz += (p.z + q.z) * c;
  }
  if (Math.abs(a) < 1e-9) {
    const n = ring.length - 1;
    return { x: ring.slice(0, n).reduce((s, p) => s + p.x, 0) / n, z: ring.slice(0, n).reduce((s, p) => s + p.z, 0) / n };
  }
  return { x: o.x + cx / (3 * a), z: o.z + cz / (3 * a) };
}

export function insideRing(p: XZ, ring: XZ[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length - 1; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if ((a.z > p.z) !== (b.z > p.z) && p.x < ((b.x - a.x) * (p.z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * The interior point farthest from the shore of a polygon with holes ("pole of inaccessibility"), to within
 * `precision` metres: quadtree search over cells, best bound first (the polylabel method). Deterministic.
 */
export function poleOfInaccessibility(outer: XZ[], holes: XZ[][] = [], precision = 1): XZ {
  const b = boxOf(outer);
  const signed = (p: XZ): number => {
    const inside = insideRing(p, outer) && !holes.some((h) => insideRing(p, h));
    const d = Math.min(pointLineDistance(p, outer), ...holes.map((h) => pointLineDistance(p, h)));
    return inside ? d : -d;
  };
  type Cell = { x: number; z: number; h: number; d: number; max: number };
  const cell = (x: number, z: number, h: number): Cell => {
    const d = signed({ x, z });
    return { x, z, h, d, max: d + h * Math.SQRT2 };
  };
  const size = Math.min(b.x1 - b.x0, b.z1 - b.z0);
  const c0 = ringCentroid(outer);
  let best = cell(c0.x, c0.z, 0);
  if (size <= 0) return c0;
  const queue: Cell[] = [];
  const h0 = size / 2;
  for (let x = b.x0; x < b.x1; x += size) for (let z = b.z0; z < b.z1; z += size) queue.push(cell(x + h0, z + h0, h0));
  while (queue.length > 0) {
    let k = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i].max > queue[k].max) k = i;
    const c = queue.splice(k, 1)[0];
    if (c.d > best.d) best = c;
    if (c.max - best.d <= precision) continue;
    const h = c.h / 2;
    queue.push(cell(c.x - h, c.z - h, h), cell(c.x + h, c.z - h, h), cell(c.x - h, c.z + h, h), cell(c.x + h, c.z + h, h));
  }
  return { x: best.x, z: best.z };
}

/** Grid step of interiorPath: a twentieth of the ring box's smaller side, clamped to 1…5 m. */
const interiorStep = (b: Box): number => Math.min(5, Math.max(1, Math.min(b.x1 - b.x0, b.z1 - b.z0) / 20));

/**
 * A path from `from` to `to` (points on or in a closed ring) that stays inside the ring: the cheapest 8-neighbour
 * path over the grid cells whose centres lie inside, where a step costs its length × (1 + 10 m / (distance to the
 * shore + one step)), so it keeps to the middle of the area (an approximate medial line); then shortened by joining
 * points whose straight chord stays on inside cells. The ends are `from` and `to` themselves. Deterministic. Where the
 * grid cannot connect them (a neck narrower than the step) the step is halved, down to 0.5 m; failing that, the path
 * is the shorter way along the outline from the ring vertex nearest `from` to the one nearest `to`.
 */
export function interiorPath(ring: XZ[], from: XZ, to: XZ): XZ[] {
  const b = boxOf(ring);
  for (let h = interiorStep(b); h >= 0.5; h /= 2) {
    const path = gridPath(ring, b, h, from, to);
    if (path) return path;
  }
  // Along the outline (ring closed: last point = first).
  const n = ring.length - 1;
  const nearestVertex = (p: XZ): number => {
    let best = 0;
    for (let i = 1; i < n; i++) if (dist(ring[i], p) < dist(ring[best], p)) best = i;
    return best;
  };
  const i0 = nearestVertex(from);
  const i1 = nearestVertex(to);
  const walk = (step: number): XZ[] => {
    const out: XZ[] = [];
    for (let i = i0; ; i = (i + step + n) % n) { out.push(ring[i]); if (i === i1) break; }
    return out;
  };
  const a = walk(1);
  const c = walk(-1);
  return [from, ...(length2(a) <= length2(c) ? a : c), to].filter((p, i, all) => i === 0 || p.x !== all[i - 1].x || p.z !== all[i - 1].z);
}

function gridPath(ring: XZ[], b: Box, h: number, from: XZ, to: XZ): XZ[] | null {
  const w = Math.max(1, Math.ceil((b.x1 - b.x0) / h));
  const hh = Math.max(1, Math.ceil((b.z1 - b.z0) / h));
  const inside = new Uint8Array(w * hh);
  // Scanline fill at the cell centres.
  for (let r = 0; r < hh; r++) {
    const z = b.z0 + (r + 0.5) * h;
    const xs: number[] = [];
    for (let i = 0; i + 1 < ring.length; i++) {
      const p = ring[i];
      const q = ring[i + 1];
      if ((p.z > z) !== (q.z > z)) xs.push(p.x + ((z - p.z) * (q.x - p.x)) / (q.z - p.z));
    }
    xs.sort((a, c) => a - c);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil((xs[k] - b.x0) / h - 0.5));
      const c1 = Math.min(w - 1, Math.floor((xs[k + 1] - b.x0) / h - 0.5));
      for (let c = c0; c <= c1; c++) inside[r * w + c] = 1;
    }
  }
  // Distance to the shore (cells), two-pass chamfer from the outside cells and the box edge.
  const far = 1e9;
  const d = new Float64Array(w * hh);
  for (let i = 0; i < d.length; i++) d[i] = inside[i] ? far : 0;
  const at = (c: number, r: number): number => (c < 0 || r < 0 || c >= w || r >= hh ? 0 : d[r * w + c]);
  for (let r = 0; r < hh; r++) for (let c = 0; c < w; c++) {
    const i = r * w + c;
    if (d[i] === 0) continue;
    d[i] = Math.min(d[i], at(c - 1, r) + 1, at(c, r - 1) + 1, at(c - 1, r - 1) + Math.SQRT2, at(c + 1, r - 1) + Math.SQRT2);
  }
  for (let r = hh - 1; r >= 0; r--) for (let c = w - 1; c >= 0; c--) {
    const i = r * w + c;
    if (d[i] === 0) continue;
    d[i] = Math.min(d[i], at(c + 1, r) + 1, at(c, r + 1) + 1, at(c + 1, r + 1) + Math.SQRT2, at(c - 1, r + 1) + Math.SQRT2);
  }
  const centre = (i: number): XZ => ({ x: b.x0 + ((i % w) + 0.5) * h, z: b.z0 + (Math.floor(i / w) + 0.5) * h });
  const nearestInside = (p: XZ): number => {
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < inside.length; i++) {
      if (!inside[i]) continue;
      const q = centre(i);
      const dd = Math.hypot(q.x - p.x, q.z - p.z);
      if (dd < bd) { bd = dd; best = i; }
    }
    return best;
  };
  const start = nearestInside(from);
  const goal = nearestInside(to);
  if (start < 0 || goal < 0) return null;
  // Dijkstra with a binary heap of [cost, cell].
  const cost = new Float64Array(w * hh).fill(Infinity);
  const prev = new Int32Array(w * hh).fill(-1);
  const heap: [number, number][] = [];
  const push = (e: [number, number]): void => {
    heap.push(e);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] < e[0] || (heap[p][0] === e[0] && heap[p][1] <= e[1])) break;
      heap[i] = heap[p];
      i = p;
    }
    heap[i] = e;
  };
  const pop = (): [number, number] => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= heap.length) break;
        const rr = l + 1;
        const less = (a: [number, number], c: [number, number]) => a[0] < c[0] || (a[0] === c[0] && a[1] < c[1]);
        const m = rr < heap.length && less(heap[rr], heap[l]) ? rr : l;
        if (!less(heap[m], last)) break;
        heap[i] = heap[m];
        i = m;
      }
      heap[i] = last;
    }
    return top;
  };
  cost[start] = 0;
  push([0, start]);
  const steps = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  while (heap.length > 0) {
    const [c0, i] = pop();
    if (c0 > cost[i]) continue;
    if (i === goal) break;
    const c = i % w;
    const r = Math.floor(i / w);
    for (const [dc, dr] of steps) {
      const nc = c + dc;
      const nr = r + dr;
      if (nc < 0 || nr < 0 || nc >= w || nr >= hh) continue;
      const j = nr * w + nc;
      if (!inside[j]) continue;
      const len = Math.hypot(dc, dr) * h;
      const shore = ((d[i] + d[j]) / 2) * h;
      const next = c0 + len * (1 + 10 / (shore + h));
      if (next < cost[j]) { cost[j] = next; prev[j] = i; push([next, j]); }
    }
  }
  if (cost[goal] === Infinity) return null;
  const cells: number[] = [];
  for (let i = goal; i >= 0; i = prev[i]) cells.push(i);
  cells.reverse();
  // Shorten: from each kept cell, go on to later cells while the chord to them stays on inside cells.
  const onInside = (p: XZ): boolean => {
    const c = Math.floor((p.x - b.x0) / h);
    const r = Math.floor((p.z - b.z0) / h);
    return c >= 0 && r >= 0 && c < w && r < hh && inside[r * w + c] === 1;
  };
  const clear = (p: XZ, q: XZ): boolean => {
    const n = Math.ceil(Math.hypot(q.x - p.x, q.z - p.z) / (h / 2));
    for (let k = 1; k < n; k++) if (!onInside({ x: p.x + ((q.x - p.x) * k) / n, z: p.z + ((q.z - p.z) * k) / n })) return false;
    return true;
  };
  const pts = cells.map(centre);
  const out: XZ[] = [from];
  let k = 0;
  out.push(pts[0]);
  while (k < pts.length - 1) {
    let j = k + 1;
    while (j + 1 < pts.length && clear(pts[k], pts[j + 1])) j++;
    out.push(pts[j]);
    k = j;
  }
  out.push(to);
  // Drop repeated points.
  return out.filter((p, i) => i === 0 || p.x !== out[i - 1].x || p.z !== out[i - 1].z);
}
