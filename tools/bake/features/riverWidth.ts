/**
 * The painted width of a river line (waterway=river) where it meets riverbank polygons, so that polygon and line join
 * without a step: outside the polygons the line is painted as ribbon pieces whose width eases (smoothstep, no kink)
 * from the polygon's local width where the line leaves or enters a polygon to the line's own width over EASE_M; between
 * two polygons less than 2 * EASE_M apart along the line it runs from one polygon's width to the other's. Where the line
 * runs off-centre in the polygon, the ribbon's centre eases from the middle of the polygon's cross-section back onto the
 * line the same way, so the ribbon's edges meet the polygon's edges. Inside the polygons the line is not painted (the
 * polygon is). A tributary — a named line meeting a polygon whose river (the names of the centre lines inside it) is
 * named otherwise — is not eased: it starts at its own width.
 */
import type { XZ } from '../lib/osm';
import { insideRing } from './common';

export const EASE_M = 400;
/** Spacing of the ribbon's points along the line. */
export const RIBBON_STEP_M = 10;
/**
 * Distances inside a polygon, back from where the line crosses its edge, at which its cross-section is measured: close
 * to the edge, so the ribbon starts at the polygon's width where they meet (cuts 10 to 40 m in read a confluence or a
 * widening further in: 4, 8, 31 and 159 m at the Loisach w27002959).
 */
const SECTION_AT_M = [2.5, 5, 7.5, 10];
/** How far a cross-section is followed on each side. */
const SECTION_MAX_M = 250;
const SECTION_STEP_M = 0.25;
/** How far past its own end a line may stop short of a polygon and still be taken to meet it. */
const TOUCH_M = 1.5;

/** A riverbank polygon; `rivers`: the names of the river centre lines inside it (the polygon's river), if any. */
export interface RiverPolygon { outer: XZ[][]; inner: XZ[][]; rivers?: string[] }
/**
 * One painted piece of a river line: centre points and half widths, the distance along the line of each point,
 * whether its start and its end meet a polygon, and whether they ease to it (not where the line is a tributary).
 */
export interface RibbonPiece { centre: XZ[]; halfWidth: number[]; s: number[]; atPolygon: [boolean, boolean]; eased: [boolean, boolean] }

const smoothstep = (t: number): number => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

const insideOne = (p: XZ, g: RiverPolygon): boolean => g.outer.some((r) => insideRing(p, r)) && !g.inner.some((r) => insideRing(p, r));
function insideAny(p: XZ, polys: RiverPolygon[]): boolean {
  return polys.some((g) => insideOne(p, g));
}

/** The line as cumulative distances, and the point and unit direction at a distance along it. */
class Walk {
  readonly cum: number[] = [0];
  constructor(readonly line: XZ[]) {
    for (let i = 1; i < line.length; i++) this.cum.push(this.cum[i - 1] + Math.hypot(line[i].x - line[i - 1].x, line[i].z - line[i - 1].z));
  }
  get length(): number { return this.cum[this.cum.length - 1]; }
  private seg(s: number): number {
    let i = 1;
    while (i < this.line.length - 1 && this.cum[i] < s) i++;
    return i;
  }
  /** The point at distance s; beyond either end, on the end segment's straight extension. */
  at(s: number): XZ {
    const i = this.seg(s);
    const a = this.line[i - 1], b = this.line[i];
    const len = this.cum[i] - this.cum[i - 1];
    const t = len > 0 ? (s - this.cum[i - 1]) / len : 0;
    return { x: a.x + t * (b.x - a.x), z: a.z + t * (b.z - a.z) };
  }
  /** Unit direction around s, from points a few metres either side (smooth across vertices). */
  dir(s: number): XZ {
    const c = Math.max(0, Math.min(this.length, s));   // beyond an end: the end segment's direction
    const a = this.at(Math.max(0, c - 5)), b = this.at(Math.min(this.length, c + 5));
    const n = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    return { x: (b.x - a.x) / n, z: (b.z - a.z) / n };
  }
}

/** Distances along the line where it crosses a polygon edge, sorted. */
function crossings(walk: Walk, polys: RiverPolygon[]): number[] {
  const out: number[] = [];
  const { line, cum } = walk;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const dx = b.x - a.x, dz = b.z - a.z;
    for (const g of polys) {
      for (const r of [...g.outer, ...g.inner]) {
        for (let k = 1; k < r.length; k++) {
          const c = r[k - 1], fx = r[k].x - c.x, fz = r[k].z - c.z;
          const den = dx * fz - dz * fx;
          if (den === 0) continue;
          const wx = c.x - a.x, wz = c.z - a.z;
          const t = (wx * fz - wz * fx) / den;
          const u = (wx * dz - wz * dx) / den;
          if (t >= 0 && t < 1 && u >= 0 && u < 1) out.push(cum[i - 1] + t * (cum[i] - cum[i - 1]));
        }
      }
    }
  }
  return out.sort((p, q) => p - q);
}

/**
 * The polygon's cross-section where the line crosses its edge at distance s, `inward` (+1 or −1) pointing along the
 * line into the polygon: the medians, over a few points inside, of the distances to the polygon's edge to the left and
 * to the right of the line. Null when no point inside gives one.
 */
function section(walk: Walk, s: number, inward: number, polys: RiverPolygon[]): { left: number; right: number } | null {
  const lefts: number[] = [], rights: number[] = [];
  for (const d of SECTION_AT_M) {
    const p = walk.at(s + inward * d);
    if (!insideAny(p, polys)) continue;
    const t = walk.dir(s + inward * d);
    const n = { x: -t.z, z: t.x };   // left of the line's direction
    const reach = (sign: number): number => {
      let k = 0;
      while (k < SECTION_MAX_M && insideAny({ x: p.x + sign * (k + SECTION_STEP_M) * n.x, z: p.z + sign * (k + SECTION_STEP_M) * n.z }, polys)) k += SECTION_STEP_M;
      return k;
    };
    lefts.push(reach(1));
    rights.push(reach(-1));
  }
  if (!lefts.length) return null;
  const median = (v: number[]) => { const q = [...v].sort((a, b) => a - b); return q.length % 2 ? q[(q.length - 1) / 2] : (q[q.length / 2 - 1] + q[q.length / 2]) / 2; };
  return { left: median(lefts), right: median(rights) };
}

/**
 * The painted pieces of a river line (world metres, in line order) outside the river polygons, with half widths:
 * `ownWidthM` away from polygons, eased to a polygon's cross-section where a piece starts or ends at one, but never
 * under `minWidthM` (the masks bake passes PAINT_MIN_WIDTH_M.river: a narrower ribbon would not survive the app's
 * drawing threshold, so where a polygon is narrower the ribbon starts at the minimum and still covers it).
 */
export function riverRibbons(line: XZ[], polys: RiverPolygon[], ownWidthM: number, easeM = EASE_M, minWidthM = 0,
  name?: string): RibbonPiece[] {
  const walk = new Walk(line);
  const L = walk.length;
  if (!(L > 0)) return [];
  const cuts = [0, ...crossings(walk, polys).filter((s) => s > 0 && s < L), L];
  const pieces: RibbonPiece[] = [];
  const own = ownWidthM / 2;
  for (let k = 0; k + 1 < cuts.length; k++) {
    const s0 = cuts[k], s1 = cuts[k + 1];
    if (s1 - s0 <= 1e-6 || insideAny(walk.at((s0 + s1) / 2), polys)) continue;
    // Each end: the polygon's half width and the offset of its cross-section's middle (left positive), or the own width.
    const end = (s: number, inward: number) => {
      // A line's own end touches a polygon when the line, continued straight for TOUCH_M, is inside one (a shared node).
      const free = ((inward < 0 && s === 0) || (inward > 0 && s === L)) && !insideAny(walk.at(s + inward * TOUCH_M), polys);
      // A tributary (named, meeting a polygon whose river has other names) starts at its own width: no easing.
      const met = free ? undefined : polys.find((g) => insideOne(walk.at(s + inward * TOUCH_M), g));
      const tributary = !!name && !!met?.rivers?.length && !met.rivers.includes(name);
      const sec = free || tributary ? null : section(walk, s, inward, polys);
      return sec ? { h: Math.max(minWidthM / 2, (sec.left + sec.right) / 2), o: (sec.left - sec.right) / 2, polygon: true, touches: true }
        : { h: own, o: 0, polygon: false, touches: !free };
    };
    const A = end(s0, -1), B = end(s1, 1);
    const D = s1 - s0;
    const value = (s: number, pick: (e: { h: number; o: number }) => number, base: number): number => {
      const u = s - s0;
      if (A.polygon && B.polygon && D < 2 * easeM) return pick(A) + (pick(B) - pick(A)) * smoothstep(u / D);
      // One eased end: over EASE_M, or over the whole piece when it is shorter (a stub ends at its own width).
      const ease = Math.min(easeM, D);
      let v = base;
      if (A.polygon && u < ease) v = pick(A) + (base - pick(A)) * smoothstep(u / ease);
      if (B.polygon && D - u < ease) v = pick(B) + (base - pick(B)) * smoothstep((D - u) / ease);
      return v;
    };
    const n = Math.max(1, Math.ceil(D / RIBBON_STEP_M));
    const piece: RibbonPiece = { centre: [], halfWidth: [], s: [], atPolygon: [A.touches, B.touches], eased: [A.polygon, B.polygon] };
    for (let i = 0; i <= n; i++) {
      const s = s0 + (D * i) / n;
      const p = walk.at(s);
      const t = walk.dir(s);
      const o = value(s, (e) => e.o, 0);
      piece.centre.push({ x: p.x - t.z * o, z: p.z + t.x * o });
      piece.halfWidth.push(value(s, (e) => e.h, own));
      piece.s.push(s);
    }
    pieces.push(piece);
  }
  return pieces;
}

/**
 * The outline of the union of two discs (centres a, b; radii ra, rb) and the band tangent to both: a closed,
 * counter-clockwise-in-x/z ring with arcs of at most `sag` metres chord error. One disc inside the other gives that disc.
 */
export function taperedCapsule(a: XZ, ra: number, b: XZ, rb: number, sag = 0.02): XZ[] {
  const dx = b.x - a.x, dz = b.z - a.z;
  const d = Math.hypot(dx, dz);
  const arc = (c: XZ, r: number, from: number, to: number): XZ[] => {
    const steps = Math.max(2, Math.ceil(Math.abs(to - from) / (2 * Math.acos(Math.max(-1, 1 - sag / r)))));
    return Array.from({ length: steps + 1 }, (_, k) => {
      const t = from + ((to - from) * k) / steps;
      return { x: c.x + r * Math.cos(t), z: c.z + r * Math.sin(t) };
    });
  };
  if (d <= Math.abs(ra - rb)) {
    const [c, r] = ra >= rb ? [a, ra] : [b, rb];
    const ring = arc(c, r, 0, 2 * Math.PI);
    ring[ring.length - 1] = ring[0];
    return ring;
  }
  const ang = Math.atan2(dz, dx);
  const phi = Math.acos((ra - rb) / d);   // angle from the a→b direction to the tangent points' radii
  const ring = [...arc(b, rb, ang - phi, ang + phi), ...arc(a, ra, ang + phi, ang + 2 * Math.PI - phi)];
  ring.push(ring[0]);
  return ring;
}
