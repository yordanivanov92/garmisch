/**
 * The ends of a yard's tracks. Side by side, a yard's tracks paint as one surface (the masks close gaps under 1.5
 * pixels), but where several end next to each other, some shorter than others, the gaps left between the longer ones are
 * wider than that and the yard's outline shows as teeth. Here the ground between such ends is railway too.
 */
import type { OsmElement } from '../lib/osm';
import { linesOf } from '../lib/osm';
import type { Pt } from '../lib/sdf';

/** Track ends at most this far apart (m) belong to one yard end. */
const LINK_M = 25;
/** So many ends make a yard; two are a pair of buffer stops. */
const MIN_ENDS = 3;
/** The filled ground reaches this far (m) back along each track from its end: past the end of the shorter ones between. */
const BACK_M = 15;
/** It also reaches across to a track beside an end, running on, at most this far away (m). */
const BESIDE_M = 15;

/** The point `m` metres along a line from its first point (its last, where it is shorter). */
function pointAlong(line: Pt[], m: number): Pt {
  let left = m;
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    if (len >= left && len > 0) return { x: a.x + ((b.x - a.x) * left) / len, z: a.z + ((b.z - a.z) * left) / len };
    left -= len;
  }
  return line[line.length - 1];
}

/** The point of a line nearest to p, and how far it is. */
function nearestOn(line: Pt[], p: Pt): { at: Pt; d: number } {
  let best = { at: line[0], d: Infinity };
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]];
    const dx = b.x - a.x, dz = b.z - a.z, l2 = dx * dx + dz * dz;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / l2)) : 0;
    const at = { x: a.x + t * dx, z: a.z + t * dz };
    const d = Math.hypot(at.x - p.x, at.z - p.z);
    if (d < best.d) best = { at, d };
  }
  return best;
}

/** The convex hull of points (monotone chain), closed. */
function hull(points: Pt[]): Pt[] {
  const pts = [...points].sort((a, b) => a.x - b.x || a.z - b.z);
  const half = (seq: Pt[]): Pt[] => {
    const out: Pt[] = [];
    for (const p of seq) {
      for (; out.length >= 2; out.pop()) {
        const [a, b] = [out[out.length - 2], out[out.length - 1]];
        if ((b.x - a.x) * (p.z - a.z) - (b.z - a.z) * (p.x - a.x) > 0) break;
      }
      out.push(p);
    }
    return out.slice(0, -1);
  };
  const ring = [...half(pts), ...half(pts.reverse())];
  return [...ring, ring[0]];
}

/**
 * The ground between the ends of a yard's tracks: per group of at least MIN_ENDS track ends (a way's end node on no
 * other of the railways) linked by LINK_M, the convex hull of the ends, of the points BACK_M back along their
 * tracks and of the nearest points of the tracks within BESIDE_M of an end, as a closed ring; groups in the order of their first track. A pure function of the railways, given in id order.
 */
export function yardEnds(railways: OsmElement[]): { element: OsmElement; ring: Pt[] }[] {
  const ways = new Map<number, number>();   // node -> railways through it
  for (const e of railways) for (const n of new Set(e.nodes ?? [])) ways.set(n, (ways.get(n) ?? 0) + 1);
  const ends: { element: OsmElement; at: Pt; back: Pt }[] = [];
  for (const element of railways) {
    const line = linesOf(element)[0];
    const nodes = element.nodes ?? [];
    if (!line || line.length < 2 || nodes.length < 2) continue;
    for (const [node, from] of [[nodes[0], line], [nodes[nodes.length - 1], [...line].reverse()]] as const) {
      if (ways.get(node) === 1) ends.push({ element, at: from[0], back: pointAlong(from, BACK_M) });
    }
  }
  const lines = railways.flatMap(linesOf).filter((l) => l.length >= 2);
  const beside = (p: Pt): Pt[] => lines.map((l) => nearestOn(l, p)).filter((q) => q.d <= BESIDE_M).map((q) => q.at);
  const out: { element: OsmElement; ring: Pt[] }[] = [];
  const left = new Set(ends);
  for (const first of ends) {
    if (!left.delete(first)) continue;
    const group = [first];
    for (let k = 0; k < group.length; k++) {
      for (const e of left) if (Math.hypot(e.at.x - group[k].at.x, e.at.z - group[k].at.z) <= LINK_M) { left.delete(e); group.push(e); }
    }
    if (group.length >= MIN_ENDS) out.push({ element: group[0].element, ring: hull(group.flatMap((e) => [e.at, e.back, ...beside(e.at)])) });
  }
  return out;
}
