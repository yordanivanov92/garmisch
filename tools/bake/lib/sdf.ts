/**
 * Ground paint as signed distance fields (the mask format of src/data/formats.ts): exact distances to piste, track,
 * road, railway and water shapes, the union of each paint layer, and which code each layer's channel stores at a pixel.
 *
 * Shapes: a ribbon is a set of polylines with a half width (the union of a capsule around every segment, so round
 * ends and joins); an area is a set of rings, filled even-odd (outer rings and holes, either orientation).
 * The two layers, snow (piste, nordic) and infrastructure (everything else), each get the signed distance to the
 * edge of the union of their shapes: an edge of one shape that lies inside another is no edge, so overlapping and
 * touching shapes make one surface without seams. Ribbons enter the union as polygons whose round ends have chords
 * at most CHORD_SAG_M inside the true circle. At each level, car parks lose their parts narrower than CLOSE_GAP_PX
 * pixels (openedPoly; one that level 1 would lose whole is widened there instead, widenedPoly); then each layer's union
 * is closed as drawn (closingRadiusM, drawnMarginM): gaps between its shapes narrower than CLOSE_GAP_PX pixels as the app draws them are filled, and a shape alone keeps its exact distances.
 * A kind not painted at a pixel size (formats.ts paintedAt: streets at levels 1 and 0) is left out of that level altogether:
 * no code, no part in the union or its closing.
 *
 * Each layer has its own code at a pixel, assigned independently (formats.ts): snow stores the paint id of the snow entry
 * on top, infrastructure the INFRA_KINDS code of the kind on top. Within a layer the candidates are the shapes the drawing
 * rule (paintThresholdM) paints at the pixel centre, or if none, those whose own signed distance there exceeds
 * −idReachM(kind) (so every fragment the drawing rule paints finds a code at its nearest pixel); of them first the kind
 * (PAINT_ORDER), then the largest signed distance (deepest inside), then the lowest code. In a gap the closing filled,
 * the shapes beside it (within 2 rho, 1.5 pixels, as drawn) are candidates too (so fragments there find a code). Where
 * no shape is drawn at the centre, the nearest as drawn (its own signed distance plus its drawn margin) wins, pistes
 * first; in a filled gap, of the two candidates nearest as drawn, the lower GAP_CLASS takes it (areas, then streets,
 * then roads, then railways and rivers), and two of one class split it (ORDER, Candidates.inGap): a railway keeps its
 * own drawn width instead of swelling into the gap. A railway or river keeps the pixels its centre line crosses
 * (CENTRE_KINDS), and a gap between two railway tracks is the railway's unless another line is drawn at its centre
 * (OWN_GAP_KINDS). A filled gap pixel whose code would leave an undrawn speck against a line's pixel that the line's
 * lower threshold draws takes the line; a street takes no pixel of a road's closed footprint, nor one between two road
 * pixels (see paint()). Distances are
 * exact, brute force over the edges within SDF_RANGE_M of a pixel. Speckle is then removed per layer: a pixel whose code none of its
 * eight neighbours shares takes the candidate its neighbours carry most, which may be of another kind of the same layer
 * (but a code drawn at the pixel centre only gives way to one the rule also draws there; see Candidates.resolve). Pistes mapped
 * twice over one slope thus never leave single-pixel ids.
 */
import { INFRA_KINDS, MASK_SAMPLES, SDF_UNIT, SDF_ZERO, paintThresholdM, paintedAt, type PaintKind } from '../../../src/data/formats';

export interface Pt { x: number; z: number }

/** Kinds on top first. Snow lies over infrastructure. Streets lie under car parks: a car park is painted whole, so the
 *  service roads and aisles mapped through it cut it into no pieces or slivers, and a street ends at its edge. */
export const PAINT_ORDER: PaintKind[] = ['piste', 'nordic', 'railway', 'road_major', 'road_minor', 'parking', 'road_street', 'river', 'lake'];
export const SNOW_KINDS: PaintKind[] = ['piste', 'nordic'];
/** Lines of a kind's own narrow width (a fixed width, a street's or a river's tagged one): in a pixel no shape is drawn
 *  at, they come last (river polygons with them: a river is one kind). */
export const LINE_KINDS: PaintKind[] = ['nordic', 'railway', 'road_major', 'road_minor', 'road_street', 'river'];
/**
 * Who takes a gap the closing filled, of the two shapes beside it (lower first; equal: split by distance as drawn):
 * kinds that are not lines (areas: car parks, lakes, pistes), then streets, then roads, then the lines that must keep
 * their own width (railways, the darkest and thinnest line; rivers, whose width steps are bounded; cross-country tracks).
 */
export const GAP_CLASS: Record<PaintKind, number> = { none: 0, piste: 0, parking: 0, lake: 0, road_street: 1, road_major: 2, road_minor: 2,
  railway: 3, river: 3, nordic: 3 };
/** The kinds whose closed footprint a crossing street does not enter: a road mapped as two carriageways keeps its median. */
const FOOTPRINT_KINDS: PaintKind[] = ['road_major', 'road_minor'];
/**
 * The kinds that take a gap the closing fills inside their own closed footprint (their drawn union closed alone): the
 * gap between two railway tracks is the railway's, whatever lies beside the tracks. Both tracks are one code, so the
 * two candidates nearest as drawn there would be the railway and a street, road or car park beside the tracks, which
 * would take the gap by GAP_CLASS: a chip of it inside the railway band. A line drawn at the pixel centre (a level
 * crossing) still keeps its pixel.
 */
const OWN_GAP_KINDS: PaintKind[] = ['railway'];
/**
 * Lines of the last GAP_CLASS in the infrastructure channel (railways, rivers) keep every pixel whose cell their centre
 * line crosses, as if drawn at its centre: where a filled gap another kind takes, or a road over it, would leave a thin
 * railway on a diagonal as pixels meeting at their corners, its centre line undrawn between them, it stays drawn
 * throughout.
 */
const CENTRE_KINDS: PaintKind[] = (Object.keys(GAP_CLASS) as PaintKind[]).filter((k) => GAP_CLASS[k] >= 3 && !SNOW_KINDS.includes(k));
/** Distances saturate here: SDF bytes span ±128 units of SDF_UNIT. */
export const SDF_RANGE_M = 128 * SDF_UNIT;
/** How far a pixel centre may lie outside a shape and still carry its id, in pixels, at least. */
export const ID_REACH_PX = 0.75;
/**
 * How far outside a shape of this kind a pixel centre carries its id, in metres: at least ID_REACH_PX, and as far as
 * the drawing rule paints (−paintThresholdM) plus half a pixel diagonal, the farthest a fragment lies from its nearest
 * pixel centre.
 */
export function idReachM(kind: PaintKind, pixelM: number): number {
  return Math.max(ID_REACH_PX * pixelM, (pixelM * Math.SQRT2) / 2 - paintThresholdM(kind, pixelM));
}
/** The largest snow code a mask holds (12 bits). */
const MAX_SNOW_CODE = 4095;
/** Largest gap between a ribbon's polygon and its true round end. */
export const CHORD_SAG_M = 0.02;
/**
 * Gaps in each channel's union narrower than this many pixels of a level, as drawn, are closed at that level (a
 * morphological closing with a disc of radius CLOSE_GAP_PX / 2 pixels of the shapes as the app draws them): bilinear
 * sampling cannot hold a hole thinner than a pixel, and the app would draw it as specks.
 */
export const CLOSE_GAP_PX = 1.5;
/** The closing radius at a level of pixel size s, in metres. */
export const closingRadiusM = (pixelM: number): number => (CLOSE_GAP_PX / 2) * pixelM;
/** How far beyond its edge the app draws a kind at pixel size s (formats.ts paintThresholdM), in metres. */
export const drawnMarginM = (kind: PaintKind, pixelM: number): number => Math.max(0, -paintThresholdM(kind, pixelM));
/** Chord sag of the dilations the closing is built from, per metre of pixel size (finer than the tests' tolerances). */
const DILATION_SAG_PER_PX = 1 / 40;

export interface PaintShape {
  id: number;
  kind: Exclude<PaintKind, 'none'>;
  /** Ribbon: centrelines and half width in metres. */
  lines?: Pt[][];
  halfWidth?: number;
  /** Area: rings, even-odd. */
  rings?: Pt[][];
}

// ------------------------------------------------------------------------------------------------ distances

/** Squared distance from (px, pz) to the segment (ax, az)–(bx, bz). */
function segDist2(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  let t = len2 > 0 ? ((px - ax) * dx + (pz - az) * dz) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = ax + t * dx - px;
  const ez = az + t * dz - pz;
  return ex * ex + ez * ez;
}

/** Unsigned distance to a polyline (a single point counts as one). */
export function polylineDistance(p: Pt, line: Pt[]): number {
  if (line.length === 1) return Math.hypot(p.x - line[0].x, p.z - line[0].z);
  let best = Infinity;
  for (let i = 0; i + 1 < line.length; i++) best = Math.min(best, segDist2(p.x, p.z, line[i].x, line[i].z, line[i + 1].x, line[i + 1].z));
  return Math.sqrt(best);
}

/** Even-odd: is p inside the rings? A ring may be open or closed; a point on an edge counts by the half-open rule. */
function insidePtRings(p: Pt, rings: Pt[][]): boolean {
  let inside = false;
  for (const r of rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const a = r[j];
      const b = r[i];
      if ((a.z > p.z) !== (b.z > p.z) && p.x < ((b.x - a.x) * (p.z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
    }
  }
  return inside;
}

/** Signed distance to the edge of a polygon with holes, positive inside. Rings may be open or closed, either orientation. */
export function polygonDistance(p: Pt, outer: Pt[], holes: Pt[][]): number {
  const rings = [outer, ...holes];
  let best = Infinity;
  for (const r of rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) best = Math.min(best, segDist2(p.x, p.z, r[j].x, r[j].z, r[i].x, r[i].z));
  }
  const d = Math.sqrt(best);
  return insidePtRings(p, rings) ? d : -d;
}

/** A signed distance in metres as a mask byte: clamp(round(d / SDF_UNIT) + SDF_ZERO, 0, 255), halves rounded up. */
export function sdfByte(d: number): number {
  return Math.min(255, Math.max(0, Math.round(d / SDF_UNIT) + SDF_ZERO));
}

// ------------------------------------------------------------------------------------------------ polygons of the union

/**
 * A polygon taking part in a layer's union: its edges as segments [ax, az, bx, bz, ...] that form closed loops (a ring's
 * edges in ring order, each from the previous point to the next), filled even-odd.
 */
interface Poly { e: Float64Array; x0: number; z0: number; x1: number; z1: number;
  /** Where given, decides the inside instead of the edges' even-odd rule (an opened car park, openedPoly). */
  inside?: (x: number, z: number) => boolean }

/** The edges of flat rings [x, z, ...] without the closing point, the last point's edge to the first first. */
function ringEdges(rings: Float64Array[]): Float64Array {
  const out: number[] = [];
  for (const r of rings) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) out.push(r[j], r[j + 1], r[i], r[i + 1]);
  return Float64Array.from(out);
}

function polyOf(rings: Pt[][]): Poly | null {
  const flat: Float64Array[] = [];
  for (const r of rings) {
    const pts = r.length > 1 && r[0].x === r[r.length - 1].x && r[0].z === r[r.length - 1].z ? r.slice(0, -1) : r;
    if (pts.length >= 3) flat.push(Float64Array.from(pts.flatMap((p) => [p.x, p.z])));
  }
  return flat.length ? withBox(ringEdges(flat)) : null;
}

function withBox(e: Float64Array): Poly {
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < e.length; i += 2) {
    x0 = Math.min(x0, e[i]); x1 = Math.max(x1, e[i]);
    z0 = Math.min(z0, e[i + 1]); z1 = Math.max(z1, e[i + 1]);
  }
  return { e, x0, z0, x1, z1 };
}

/** The polygon of a capsule of radius r around a–b: two half circles with chords at most `sag` (default CHORD_SAG_M) inside. */
function capsule(ax: number, az: number, bx: number, bz: number, r: number, sag = CHORD_SAG_M): Poly {
  const steps = Math.max(4, Math.ceil(Math.PI / (2 * Math.acos(Math.max(-1, 1 - sag / r)))));
  const len = Math.hypot(bx - ax, bz - az);
  const ang = len > 0 ? Math.atan2(bz - az, bx - ax) : 0;
  const out: number[] = [];
  // Around b from −90° to +90° of the direction, then around a from +90° to +270°.
  for (let k = 0; k <= steps; k++) {
    const t = ang - Math.PI / 2 + (Math.PI * k) / steps;
    out.push(bx + r * Math.cos(t), bz + r * Math.sin(t));
  }
  for (let k = 0; k <= steps; k++) {
    const t = ang + Math.PI / 2 + (Math.PI * k) / steps;
    out.push(ax + r * Math.cos(t), az + r * Math.sin(t));
  }
  return withBox(ringEdges([Float64Array.from(out)]));
}

function insidePoly(poly: Poly, x: number, z: number): boolean {
  if (x < poly.x0 || x > poly.x1 || z < poly.z0 || z > poly.z1) return false;
  if (poly.inside) return poly.inside(x, z);
  let inside = false;
  const e = poly.e;
  for (let k = 0; k < e.length; k += 4) {
    const ax = e[k], az = e[k + 1], bx = e[k + 2], bz = e[k + 3];
    if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
  }
  return inside;
}

/** A uniform grid of buckets over bounding boxes. */
class Buckets {
  private readonly cells = new Map<number, number[]>();
  constructor(private readonly size: number) {}
  private key(i: number, j: number): number { return (i + 32768) * 65536 + (j + 32768); }
  add(item: number, x0: number, z0: number, x1: number, z1: number): void {
    for (let j = Math.floor(z0 / this.size); j <= Math.floor(z1 / this.size); j++) {
      for (let i = Math.floor(x0 / this.size); i <= Math.floor(x1 / this.size); i++) {
        const k = this.key(i, j);
        const list = this.cells.get(k);
        if (list) list.push(item); else this.cells.set(k, [item]);
      }
    }
  }
  /** Items in the cells the box touches (each once, in ascending order). */
  query(x0: number, z0: number, x1: number, z1: number, seen: Int32Array, stamp: number): number[] {
    const out: number[] = [];
    for (let j = Math.floor(z0 / this.size); j <= Math.floor(z1 / this.size); j++) {
      for (let i = Math.floor(x0 / this.size); i <= Math.floor(x1 / this.size); i++) {
        for (const item of this.cells.get(this.key(i, j)) ?? []) {
          if (seen[item] === stamp) continue;
          seen[item] = stamp;
          out.push(item);
        }
      }
    }
    return out.sort((a, b) => a - b);
  }
}

const BUCKET_M = 64;
/** Offset of the test point beside an edge when deciding which side is covered. */
const SIDE_M = 1e-3;

/**
 * The edge of a union of polygons, as segments [ax, az, bx, bz, ...]: every polygon edge, cut where other polygons'
 * edges cross it, keeping the pieces whose outer side (SIDE_M away) no other polygon covers. Shared and collinear
 * edges between touching polygons therefore vanish, as do edges inside other polygons.
 */
function unionEdge(polys: Poly[]): Float64Array {
  const buckets = new Buckets(BUCKET_M);
  polys.forEach((p, i) => buckets.add(i, p.x0, p.z0, p.x1, p.z1));
  const seen = new Int32Array(polys.length).fill(-1);
  let stamp = 0;
  const out: number[] = [];
  const ts: number[] = [];
  polys.forEach((A, ai) => {
    const ea = A.e;
    for (let ka = 0; ka < ea.length; ka += 4) {
      const ax = ea[ka], az = ea[ka + 1], bx = ea[ka + 2], bz = ea[ka + 3];
      const dx = bx - ax, dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len === 0) continue;
      const ex0 = Math.min(ax, bx) - SIDE_M, ex1 = Math.max(ax, bx) + SIDE_M;
      const ez0 = Math.min(az, bz) - SIDE_M, ez1 = Math.max(az, bz) + SIDE_M;
      const others = buckets.query(ex0, ez0, ex1, ez1, seen, stamp++).filter((k) => {
        const B = polys[k];
        return k !== ai && B.x0 <= ex1 && B.x1 >= ex0 && B.z0 <= ez1 && B.z1 >= ez0;
      });
      // The outer normal: the side A does not cover.
      let nx = dz / len, nz = -dx / len;
      if (insidePoly(A, (ax + bx) / 2 + SIDE_M * nx, (az + bz) / 2 + SIDE_M * nz)) { nx = -nx; nz = -nz; }
      // Where the other polygons' edges cross or touch this edge.
      ts.length = 0;
      ts.push(0, 1);
      for (const k of others) {
        const eb = polys[k].e;
        for (let p = 0; p < eb.length; p += 4) {
          const cx = eb[p], cz = eb[p + 1], fx = eb[p + 2] - cx, fz = eb[p + 3] - cz;
          const den = dx * fz - dz * fx;
          const wx = cx - ax, wz = cz - az;
          if (Math.abs(den) > 1e-12 * len * Math.hypot(fx, fz)) {
            const t = (wx * fz - wz * fx) / den;
            const u = (wx * dz - wz * dx) / den;
            if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
          } else if (Math.abs(wx * dz - wz * dx) <= 1e-6 * len) {
            // Collinear: the other edge's ends split this one.
            for (const [px, pz] of [[cx, cz], [cx + fx, cz + fz]]) {
              const t = ((px - ax) * dx + (pz - az) * dz) / (len * len);
              if (t > 0 && t < 1) ts.push(t);
            }
          }
        }
      }
      ts.sort((a, b) => a - b);
      let open = -1;   // start of the current run of kept pieces
      for (let k = 0; k + 1 < ts.length; k++) {
        const t0 = ts[k], t1 = ts[k + 1];
        if ((t1 - t0) * len < 1e-9) continue;
        const tm = (t0 + t1) / 2;
        const qx = ax + tm * dx + SIDE_M * nx, qz = az + tm * dz + SIDE_M * nz;
        const covered = others.some((o) => insidePoly(polys[o], qx, qz));
        if (!covered && open < 0) open = t0;
        if (covered && open >= 0) { out.push(ax + open * dx, az + open * dz, ax + t0 * dx, az + t0 * dz); open = -1; }
      }
      if (open >= 0) out.push(ax + open * dx, az + open * dz, bx, bz);
    }
  });
  return Float64Array.from(out);
}

// ------------------------------------------------------------------------------------------------ thin car parks

/** Signed distance from (x, z) to the edge of the even-odd region of edges e (positive inside). */
function edgesSd(e: Float64Array, x: number, z: number): number {
  let d2 = Infinity;
  let inside = false;
  for (let k = 0; k < e.length; k += 4) {
    const ax = e[k], az = e[k + 1], bx = e[k + 2], bz = e[k + 3];
    d2 = Math.min(d2, segDist2(x, z, ax, az, bx, bz));
    if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
  }
  return inside ? Math.sqrt(d2) : -Math.sqrt(d2);
}

/**
 * Two sets of segments cut where they cross each other (properly: inside both segments), each crossing point computed
 * once and shared by the pieces of both sets, so pieces of the two sets that meet there join exactly.
 */
function cutEachOther(A: Float64Array, B: Float64Array): [Float64Array, Float64Array] {
  const tsA: number[][] = [], tsB: number[][] = [];
  for (let i = 0; i < A.length; i += 4) tsA.push([]);
  for (let j = 0; j < B.length; j += 4) tsB.push([]);
  for (let i = 0; i < A.length; i += 4) {
    const ax = A[i], az = A[i + 1], dx = A[i + 2] - ax, dz = A[i + 3] - az;
    const x0 = Math.min(ax, A[i + 2]), x1 = Math.max(ax, A[i + 2]), z0 = Math.min(az, A[i + 3]), z1 = Math.max(az, A[i + 3]);
    for (let j = 0; j < B.length; j += 4) {
      const cx = B[j], cz = B[j + 1], fx = B[j + 2] - cx, fz = B[j + 3] - cz;
      if (Math.max(cx, B[j + 2]) < x0 || Math.min(cx, B[j + 2]) > x1 || Math.max(cz, B[j + 3]) < z0 || Math.min(cz, B[j + 3]) > z1) continue;
      const den = dx * fz - dz * fx;
      if (den === 0) continue;
      const wx = cx - ax, wz = cz - az;
      const t = (wx * fz - wz * fx) / den;
      const u = (wx * dz - wz * dx) / den;
      if (t > 0 && t < 1 && u > 0 && u < 1) {
        const px = ax + t * dx, pz = az + t * dz;
        tsA[i / 4].push(t, px, pz);
        tsB[j / 4].push(u, px, pz);
      }
    }
  }
  const pieces = (S: Float64Array, ts: number[][]): Float64Array => {
    const out: number[] = [];
    for (let i = 0; i < S.length; i += 4) {
      const cuts = ts[i / 4];
      if (cuts.length === 0) { out.push(S[i], S[i + 1], S[i + 2], S[i + 3]); continue; }
      const order = Array.from({ length: cuts.length / 3 }, (_, k) => k).sort((a, b) => cuts[3 * a] - cuts[3 * b]);
      let px = S[i], pz = S[i + 1];
      for (const k of order) { out.push(px, pz, cuts[3 * k + 1], cuts[3 * k + 2]); px = cuts[3 * k + 1]; pz = cuts[3 * k + 2]; }
      out.push(px, pz, S[i + 2], S[i + 3]);
    }
    return Float64Array.from(out);
  };
  return [pieces(A, tsA), pieces(B, tsB)];
}

/** Whether (x, z) lies in any of the polygons (bucketed by their boxes). */
function inAny(polys: Poly[]): (x: number, z: number) => boolean {
  const buckets = new Buckets(BUCKET_M);
  polys.forEach((p, i) => buckets.add(i, p.x0, p.z0, p.x1, p.z1));
  const seen = new Int32Array(polys.length).fill(-1);
  let stamp = 0;
  return (x, z) => buckets.query(x, z, x, z, seen, stamp++).some((i) => insidePoly(polys[i], x, z));
}

/**
 * The part of an area polygon painted at pixel size s when thin parts are dropped (car parks: a shape thinner than a
 * pixel cannot be held by the bilinear distance and draws as dashes). With rho = closingRadiusM(s) and E the area's
 * erosion by rho (the centres of the discs of radius rho that fit inside), the part kept is the area within 2 rho of E:
 * the area's opening by rho (the union of those discs) grown back by rho and clipped to the area. A wide area keeps
 * every edge, and every corner of 60 degrees or more, as it is; a part narrower than 2 rho (1.5 pixels) goes, but for a
 * stub of at most 2 rho where it leaves a wide part. Built from capsules with chords of sag s × DILATION_SAG_PER_PX.
 * Where parts go, pieces of what is kept smaller than minPieceM2 go too. The result's inside is decided by those
 * capsules (Poly.inside), its edges are for distances. null: nothing is kept; 'same': all is kept (the polygon itself,
 * so its distances stay bit-identical).
 */
function openedPoly(P: Poly, s: number, minPieceM2: number): Poly | null | 'same' {
  const rho = closingRadiusM(s);
  const sag = s * DILATION_SAG_PER_PX;
  const e = P.e;
  // The edge of E: the edge of the band of width rho along the area's edges, where it lies inside the area.
  const band: Poly[] = [];
  for (let k = 0; k < e.length; k += 4) band.push(capsule(e[k], e[k + 1], e[k + 2], e[k + 3], rho, sag));
  const bandEdge = unionEdge(band);
  const eE: number[] = [];
  for (let k = 0; k < bandEdge.length; k += 4) {
    if (insidePoly(P, (bandEdge[k] + bandEdge[k + 2]) / 2, (bandEdge[k + 1] + bandEdge[k + 3]) / 2)) eE.push(bandEdge[k], bandEdge[k + 1], bandEdge[k + 2], bandEdge[k + 3]);
  }
  if (eE.length === 0) return null;
  // E grown by 2 rho: capsules of 2 rho round E's edge; of their union's edge, the pieces outside E (those inside E lie
  // at least 3 rho inside the area, those outside less than rho).
  const grown: Poly[] = [];
  for (let k = 0; k < eE.length; k += 4) grown.push(capsule(eE[k], eE[k + 1], eE[k + 2], eE[k + 3], 2 * rho, sag));
  const grownEdge = unionEdge(grown);
  const eB: number[] = [];
  for (let k = 0; k < grownEdge.length; k += 4) {
    if (!(edgesSd(e, (grownEdge[k] + grownEdge[k + 2]) / 2, (grownEdge[k + 1] + grownEdge[k + 3]) / 2) > 2 * rho)) eB.push(grownEdge[k], grownEdge[k + 1], grownEdge[k + 2], grownEdge[k + 3]);
  }
  const inBand = inAny(band), inGrownCaps = inAny(grown);
  /** Inside the area and within 2 rho of E (in a grown capsule, or in E itself: inside the area and off the band). */
  const kept = (x: number, z: number): boolean => insidePoly(P, x, z) && (inGrownCaps(x, z) || !inBand(x, z));
  // The kept part's edge: the area's edge where it lies within 2 rho of E, and the edge of E grown where it lies inside the area.
  const [pa, pb] = cutEachOther(e, Float64Array.from(eB));
  const out: number[] = [];
  let dropped = false;
  for (let k = 0; k < pa.length; k += 4) {
    const mx = (pa[k] + pa[k + 2]) / 2, mz = (pa[k + 1] + pa[k + 3]) / 2;
    if (inGrownCaps(mx, mz) || !inBand(mx, mz)) out.push(pa[k], pa[k + 1], pa[k + 2], pa[k + 3]);
    else dropped = true;
  }
  let cut = false;
  for (let k = 0; k < pb.length; k += 4) {
    if (insidePoly(P, (pb[k] + pb[k + 2]) / 2, (pb[k + 1] + pb[k + 3]) / 2)) { out.push(pb[k], pb[k + 1], pb[k + 2], pb[k + 3]); cut = true; }
  }
  if (!dropped && !cut) return 'same';
  if (out.length === 0) return null;
  const small = minPieceM2 > 0 ? smallPieces(kept, P, s, minPieceM2) : null;
  if (!small) return { ...withBox(Float64Array.from(out)), inside: kept };
  const rest: number[] = [];
  for (let k = 0; k < out.length; k += 4) if (!small((out[k] + out[k + 2]) / 2, (out[k + 1] + out[k + 3]) / 2, true)) rest.push(out[k], out[k + 1], out[k + 2], out[k + 3]);
  if (rest.length === 0) return null;
  return { ...withBox(Float64Array.from(rest)), inside: (x, z) => kept(x, z) && !small(x, z, false) };
}

/**
 * The pieces of a region smaller than minM2: the region (`inside`, within the box) sampled on cells of side h = s/10
 * (coarser where the box would need more than 250,000), its pieces the 8-connected sets of cells inside, their areas
 * the cells' count. null if no piece is small; else whether a point of the region lies in a small piece, and whether
 * an edge's midpoint does (or lies by no cell of the region: an edge of nothing), both by the nearest cell inside
 * within 2h.
 */
function smallPieces(inside: (x: number, z: number) => boolean, box: { x0: number; z0: number; x1: number; z1: number }, s: number, minM2: number):
  ((x: number, z: number, edge: boolean) => boolean) | null {
  const h = Math.max(s / 10, Math.sqrt(((box.x1 - box.x0) * (box.z1 - box.z0)) / 250000));
  const w = Math.ceil((box.x1 - box.x0) / h) + 1, H = Math.ceil((box.z1 - box.z0) / h) + 1;
  const label = new Int32Array(w * H).fill(-2);   // −2 outside, −1 inside unlabelled
  for (let j = 0; j < H; j++) for (let i = 0; i < w; i++) if (inside(box.x0 + (i + 0.5) * h, box.z0 + (j + 0.5) * h)) label[j * w + i] = -1;
  const area: number[] = [];
  for (let k = 0; k < w * H; k++) {
    if (label[k] !== -1) continue;
    const id = area.length;
    let n = 0;
    const stack = [k];
    label[k] = id;
    while (stack.length) {
      const q = stack.pop()!;
      n++;
      const qi = q % w, qj = (q - qi) / w;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ni = qi + di, nj = qj + dj;
        if (ni < 0 || nj < 0 || ni >= w || nj >= H || label[nj * w + ni] !== -1) continue;
        label[nj * w + ni] = id;
        stack.push(nj * w + ni);
      }
    }
    area.push(n * h * h);
  }
  if (!area.some((a) => a < minM2)) return null;
  return (x, z, edge) => {
    const ci = (x - box.x0) / h - 0.5, cj = (z - box.z0) / h - 0.5;
    let best = -1, bestD = Infinity;
    for (let j = Math.max(0, Math.floor(cj - 2)); j <= Math.min(H - 1, Math.ceil(cj + 2)); j++) {
      for (let i = Math.max(0, Math.floor(ci - 2)); i <= Math.min(w - 1, Math.ceil(ci + 2)); i++) {
        const d = (i - ci) ** 2 + (j - cj) ** 2;
        if (label[j * w + i] >= 0 && d < bestD && d <= 4) { best = label[j * w + i]; bestD = d; }
      }
    }
    return best < 0 ? edge : area[best] < minM2;
  };
}

/**
 * The pixel size (m) at which a car park too thin for it, but painted at the next finer level, is painted widened
 * (widenedPoly) instead of dropped: level 1's. Dropped there, it broke into specks on the way from level 2 to level 1,
 * 6 to 9 km off. Level 0 drops its thin car parks: at its distances they are under a screen pixel.
 */
const WIDEN_PARKING_PIXEL_M = 10;
/** The widened car park grows from the centres of the discs of this share of its largest inscribed disc's radius: under
 *  1, so that a strip whose width varies a little is widened along its length, not at its widest spot alone. */
const WIDEN_CORE_SHARE = 0.9;

/**
 * A car park thinner than 1.5 pixels everywhere, widened until it is just over that: its core (the centres of the discs
 * of WIDEN_CORE_SHARE of its largest inscribed radius that fit inside it) grown by closingRadiusM(s). As the drawing rule
 * widens thin roads at coarse levels (paintThresholdM).
 */
function widenedPoly(P: Poly, s: number): Poly | null {
  const h = s / 20;
  let r = 0;
  for (let z = P.z0 + h / 2; z < P.z1; z += h) for (let x = P.x0 + h / 2; x < P.x1; x += h) r = Math.max(r, edgesSd(P.e, x, z));
  r *= WIDEN_CORE_SHARE;
  const sag = s * DILATION_SAG_PER_PX;
  const band: Poly[] = [];
  for (let k = 0; k < P.e.length; k += 4) band.push(capsule(P.e[k], P.e[k + 1], P.e[k + 2], P.e[k + 3], r, sag));
  const bandEdge = unionEdge(band);
  const grown: Poly[] = [];
  for (let k = 0; k < bandEdge.length; k += 4) {
    if (insidePoly(P, (bandEdge[k] + bandEdge[k + 2]) / 2, (bandEdge[k + 1] + bandEdge[k + 3]) / 2)) {
      grown.push(capsule(bandEdge[k], bandEdge[k + 1], bandEdge[k + 2], bandEdge[k + 3], closingRadiusM(s), sag));
    }
  }
  if (grown.length === 0) return null;
  const inBand = inAny(band), inGrown = inAny(grown);
  const edge = unionEdge(grown);
  const out: number[] = [];
  for (let k = 0; k < edge.length; k += 4) {   // but for the edges inside the core
    const mx = (edge[k] + edge[k + 2]) / 2, mz = (edge[k + 1] + edge[k + 3]) / 2;
    if (!insidePoly(P, mx, mz) || inBand(mx, mz)) out.push(edge[k], edge[k + 1], edge[k + 2], edge[k + 3]);
  }
  return { ...withBox(Float64Array.from(out)), inside: (x, z) => inGrown(x, z) || (insidePoly(P, x, z) && !inBand(x, z)) };
}

/** The part of a car park painted at pixel size s: openedPoly, or where that drops a car park whole that the next finer
 *  level paints, at WIDEN_PARKING_PIXEL_M, widenedPoly (`widened`). */
function parkingPoly(P: Poly, s: number, minPieceM2: number): { poly: Poly | null | 'same'; widened: boolean } {
  const poly = openedPoly(P, s, minPieceM2);
  if (poly !== null || s !== WIDEN_PARKING_PIXEL_M || openedPoly(P, s / 2, minPieceM2) === null) return { poly, widened: false };
  return { poly: widenedPoly(P, s), widened: true };
}

/**
 * The part of a parking area the masks paint at pixel size s (see parkingPoly; pieces under minPieceM2 dropped): null
 * if nothing; else its edges [ax, az, bx, bz, ...] (for distances), whether the area is kept whole (its own edges), and
 * its inside.
 */
export function openedArea(rings: Pt[][], s: number, minPieceM2 = 0): { edges: Float64Array; same: boolean; inside: (p: Pt) => boolean } | null {
  const P = polyOf(rings);
  if (!P) return null;
  const o = parkingPoly(P, s, minPieceM2).poly;
  if (o === null) return null;
  const q = o === 'same' ? P : o;
  return { edges: q.e, same: o === 'same', inside: (p) => insidePoly(q, p.x, p.z) };
}

// ------------------------------------------------------------------------------------------------ the painter

/** channel 0 snow, 1 infrastructure; value: the code the channel stores (snow: the paint id; infrastructure: INFRA_KINDS index). */
interface Feature { id: number; kind: PaintKind; channel: 0 | 1; value: number; rank: number; area: boolean; r: number; segs: Float64Array; poly: Poly | null;
  x0: number; z0: number; x1: number; z1: number }
interface Layer { polys: Poly[]; edge: Float64Array; edgeBuckets: Buckets; seen: Int32Array }
/** The infrastructure at one pixel size (MaskPainter.infraAt). */
interface InfraAt { layer: Layer; areas: { poly: Poly; rank: number }[]; poly: Map<number, Poly | null>; dropped: number[]; cut: number[]; widened: number[] }
const EMPTY: Poly = { e: new Float64Array(0), x0: 0, z0: 0, x1: 0, z1: 0 };

function layerOf(polys: Poly[]): Layer {
  const edge = unionEdge(polys);
  const edgeBuckets = new Buckets(BUCKET_M);
  for (let i = 0; i < edge.length; i += 4) {
    edgeBuckets.add(i / 4, Math.min(edge[i], edge[i + 2]), Math.min(edge[i + 1], edge[i + 3]), Math.max(edge[i], edge[i + 2]), Math.max(edge[i + 1], edge[i + 3]));
  }
  return { polys, edge, edgeBuckets, seen: new Int32Array(edge.length / 4).fill(-1) };
}
/** The edge of a channel's drawn union grown by the closing radius (its dilation), for one pixel size. */
interface Dilation { rho: number; edge: Float64Array; edgeBuckets: Buckets; seen: Int32Array }

const N = MASK_SAMPLES;
/** Passes of the speckle cleanup; each looks two pixels further beyond the mask, so that aprons still equal their neighbours. */
const CLEAN_PASSES = 3;
/** Passes after the seam pass in which a filled gap pixel left alone with its code takes a line too (paint()). */
const SEAM_LONE_PASSES = 2;
/** The seam test reads this many pixels around the one it decides (paint()), sampled so many times a pixel side. */
const SEAM_WINDOW = 3;
const SEAM_K = [3, 6];
/** Pixels beyond the mask whose codes the cleanup finishes: the seam test reads SEAM_WINDOW pixels further, and each
 *  later pass one more. */
const SEAM_MARGIN = SEAM_WINDOW + SEAM_LONE_PASSES;
/** Passes in which a street's pixel between two road pixels takes the road (paint()); each reads a pixel further out. */
const INROAD_PASSES = 4;
/** Candidates remembered per pixel for the cleanup. */
const SLOTS = 16;

/** A square of pixels (c, r), c, r ∈ [−o, w − o − 1], stored row-major; pixel centres at x0 + (c + 0.5)s. */
interface Grid { w: number; o: number }
const ID_GRID: Grid = { w: N - 2 + 2 * (1 + 2 * CLEAN_PASSES + INROAD_PASSES + SEAM_MARGIN), o: 1 + 2 * CLEAN_PASSES + INROAD_PASSES + SEAM_MARGIN };

/** The paints of a map; paint() renders the mask of one tile. */
export class MaskPainter {
  private readonly features: Feature[] = [];
  private readonly featureBuckets = new Buckets(BUCKET_M * 4);
  private readonly featureSeen: Int32Array;
  private readonly layers: Layer[];
  /** What each channel's union is made of, for its dilations: area polygons with their kind's rank, and ribbon segments [ax, az, bx, bz, r, rank]. */
  private readonly areasOf: { poly: Poly; rank: number }[][] = [[], []];
  private readonly segsOf: number[][] = [[], []];
  private readonly dilations = new Map<string, Dilation>();
  /** The infrastructure polygons (polys of layer 1, in order) and which feature each parking one is. */
  private readonly infraPolys: Poly[];
  /** The kind of each infrastructure polygon (paintedAt). */
  private readonly infraPolyKind: PaintKind[] = [];
  private readonly parking: { feature: number; poly: number; area: number }[] = [];
  private readonly levels = new Map<number, InfraAt>();
  /** The rank (PAINT_ORDER) of each snow paint id. */
  private readonly snowRank = new Map<number, number>();
  private stamp = 0;
  /** Core pixels whose snow id resp. infrastructure kind the last paint() changed to remove single-pixel speckle. */
  cleaned = 0;
  cleanedInfra = 0;
  /** Pixels (both channels, the mask's apron included) where the last paint() gave a filled gap a line for a seam. */
  seams = 0;
  /** Of those, the pixels the later passes gave a line, left alone with their code by the first. */
  seamLone = 0;
  /** Pixels (the mask's apron and margin included) where the last paint() gave a street's pixel in a road's footprint to the road. */
  footprint = 0;
  /** Pixels (the mask's apron and margin included) where the last paint() gave a street's pixel between two road pixels to the road. */
  inroad = 0;
  /** Filled gap pixels (the grid's margin included) inside an OWN_GAP_KINDS' own closed footprint given that kind's key. */
  ownGap = 0;

  /** minParkingPieceM2: where a car park loses thin parts at a level, pieces of the rest smaller than this go too. */
  constructor(shapes: PaintShape[], private readonly minParkingPieceM2 = 0) {
    const polys: Poly[][] = [[], []];
    for (const s of [...shapes].sort((a, b) => a.id - b.id)) {
      const rank = PAINT_ORDER.indexOf(s.kind);
      if (rank < 0) throw new Error(`paint ${s.id}: unknown kind ${s.kind}`);
      const layer: 0 | 1 = SNOW_KINDS.includes(s.kind) ? 0 : 1;
      const value = layer === 0 ? s.id : INFRA_KINDS.indexOf(s.kind);
      if (layer === 0 && !(s.id >= 1 && s.id <= MAX_SNOW_CODE)) throw new Error(`paint ${s.id}: a snow id must lie in 1..${MAX_SNOW_CODE}`);
      if (layer === 0) this.snowRank.set(s.id, rank);
      if (s.rings) {
        const poly = polyOf(s.rings);
        if (!poly) continue;
        if (s.kind === 'parking') this.parking.push({ feature: this.features.length, poly: polys[layer].length, area: this.areasOf[layer].length });
        polys[layer].push(poly);
        if (layer === 1) this.infraPolyKind.push(s.kind);
        this.areasOf[layer].push({ poly, rank });
        this.features.push({ id: s.id, kind: s.kind, channel: layer, value, rank, area: true, r: 0, segs: poly.e, poly, x0: poly.x0, z0: poly.z0, x1: poly.x1, z1: poly.z1 });
      } else {
        const r = s.halfWidth ?? 0;
        if (!(r > 0) || !s.lines) throw new Error(`paint ${s.id}: a ribbon needs lines and a half width`);
        const segs: number[] = [];
        for (const line of s.lines) {
          if (line.length === 1) segs.push(line[0].x, line[0].z, line[0].x, line[0].z);
          for (let i = 0; i + 1 < line.length; i++) segs.push(line[i].x, line[i].z, line[i + 1].x, line[i + 1].z);
        }
        if (segs.length === 0) continue;
        let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
        for (let i = 0; i < segs.length; i += 4) {
          polys[layer].push(capsule(segs[i], segs[i + 1], segs[i + 2], segs[i + 3], r));
          if (layer === 1) this.infraPolyKind.push(s.kind);
          this.segsOf[layer].push(segs[i], segs[i + 1], segs[i + 2], segs[i + 3], r, rank);
          x0 = Math.min(x0, segs[i], segs[i + 2]); x1 = Math.max(x1, segs[i], segs[i + 2]);
          z0 = Math.min(z0, segs[i + 1], segs[i + 3]); z1 = Math.max(z1, segs[i + 1], segs[i + 3]);
        }
        this.features.push({ id: s.id, kind: s.kind, channel: layer, value, rank, area: false, r, segs: Float64Array.from(segs), poly: null,
          x0: x0 - r, z0: z0 - r, x1: x1 + r, z1: z1 + r });
      }
    }
    this.features.forEach((f, i) => this.featureBuckets.add(i, f.x0, f.z0, f.x1, f.z1));
    this.featureSeen = new Int32Array(this.features.length).fill(-1);
    this.infraPolys = polys[1];
    this.layers = [layerOf(polys[0]), layerOf(polys[1])];
  }

  /**
   * The infrastructure at pixel size s, its car parks as painted there (parkingPoly: parts narrower than 1.5 pixels dropped)
   * before the closing: the union's layer, the areas for its dilation, and each parking feature's polygon there (null: dropped).
   */
  private infraAt(s: number): InfraAt {
    let at = this.levels.get(s);
    if (!at) {
      const polys = this.infraPolys.slice();
      const areas = this.areasOf[1].slice();
      const poly = new Map<number, Poly | null>();
      const dropped: number[] = [], cut: number[] = [], widened: number[] = [];
      for (const p of this.parking) {
        const { poly: o, widened: wide } = parkingPoly(this.infraPolys[p.poly], s, this.minParkingPieceM2);
        if (o === 'same') continue;
        poly.set(p.feature, o);
        (o === null ? dropped : wide ? widened : cut).push(this.features[p.feature].id);
        polys[p.poly] = o ?? EMPTY;
        areas[p.area] = { poly: o ?? EMPTY, rank: areas[p.area].rank };
      }
      // Kinds not painted at this pixel size (paintedAt: streets at levels 1 and 0) leave the union.
      const keep = (q: Poly): boolean => q !== EMPTY;
      at = { layer: layerOf(polys.filter((q, i) => keep(q) && paintedAt(this.infraPolyKind[i], s))),
        areas: areas.filter((a) => keep(a.poly) && paintedAt(PAINT_ORDER[a.rank], s)), poly, dropped, cut, widened };
      this.levels.set(s, at);
    }
    return at;
  }

  /** The paint ids of the car parks dropped whole, of those cut and of those widened, at pixel size s. */
  thinParking(s: number): { dropped: number[]; cut: number[]; widened: number[] } {
    const at = this.infraAt(s);
    return { dropped: at.dropped, cut: at.cut, widened: at.widened };
  }

  /**
   * A channel's drawn union (each shape grown by its kind's drawn margin at pixel size s; with `only`, of those kinds'
   * shapes alone) dilated by the closing radius: each area with a capsule of margin + radius round every edge, each ribbon segment with its radius grown by
   * both; as union-edge segments, built once per channel and size, with chords of sag s × DILATION_SAG_PER_PX.
   */
  private dilation(layer: 0 | 1, s: number, only?: PaintKind[]): Dilation {
    const key = `${layer}:${s}:${only?.join(',') ?? ''}`;
    const takes = (rank: number) => paintedAt(PAINT_ORDER[rank], s) && (!only || only.includes(PAINT_ORDER[rank]));
    let d = this.dilations.get(key);
    if (!d) {
      const rho = closingRadiusM(s);
      const sag = s * DILATION_SAG_PER_PX;
      const grow = PAINT_ORDER.map((k) => drawnMarginM(k, s) + rho);   // by rank
      const polys: Poly[] = [];
      for (const { poly, rank } of layer === 0 ? this.areasOf[0] : this.infraAt(s).areas) {
        if (!takes(rank)) continue;
        polys.push(poly);
        const e = poly.e;
        for (let k = 0; k < e.length; k += 4) polys.push(capsule(e[k], e[k + 1], e[k + 2], e[k + 3], grow[rank], sag));
      }
      const g = this.segsOf[layer];
      for (let i = 0; i < g.length; i += 6) if (takes(g[i + 5])) polys.push(capsule(g[i], g[i + 1], g[i + 2], g[i + 3], g[i + 4] + grow[g[i + 5]], sag));
      const edge = unionEdge(polys);
      const edgeBuckets = new Buckets(BUCKET_M);
      for (let i = 0; i < edge.length; i += 4) {
        edgeBuckets.add(i / 4, Math.min(edge[i], edge[i + 2]), Math.min(edge[i + 1], edge[i + 3]), Math.max(edge[i], edge[i + 2]), Math.max(edge[i + 1], edge[i + 3]));
      }
      d = { rho, edge, edgeBuckets, seen: new Int32Array(edge.length / 4).fill(-1) };
      this.dilations.set(key, d);
    }
    return d;
  }

  /** Number of union-edge segments per layer [snow, infrastructure]. */
  get edgeCounts(): [number, number] {
    return [this.layers[0].edge.length / 4, this.layers[1].edge.length / 4];
  }

  /**
   * The mask of the tile whose north-west corner is (x0, z0), with pixels of side s: MASK_SAMPLES² x 4 bytes.
   * `cover`, if given, hears every pixel (c, r) of the mask where a shape's own signed distance is positive, with the
   * shape's paint id and that distance; shapes in id order.
   */
  paint(x0: number, z0: number, s: number, cover?: (c: number, r: number, id: number, sd: number) => void): Uint8Array {
    const out = new Uint8Array(N * N * 4);

    // Signed distance to the edge of each layer's union (snow on the mask's pixels; infrastructure on the code grid,
    // which the closing below needs).
    const R = SDF_RANGE_M;
    const unionSdf = (layer: Layer, g: Grid): Float64Array => {
      const ext = extent(g, x0, z0, s, R);
      const d2 = new Float64Array(g.w * g.w).fill(Infinity);
      for (const k of layer.edgeBuckets.query(ext.x0, ext.z0, ext.x1, ext.z1, layer.seen, this.stamp++)) {
        const e = layer.edge;
        splat(g, d2, e[4 * k], e[4 * k + 1], e[4 * k + 2], e[4 * k + 3], R, x0, z0, s, null);
      }
      const inside = new Uint8Array(g.w * g.w);
      const box = extent(g, x0, z0, s, 0);
      for (const poly of layer.polys) {
        if (poly.x1 < box.x0 || poly.x0 > box.x1 || poly.z1 < box.z0 || poly.z0 > box.z1) continue;
        fill(g, inside, poly, x0, z0, s, null);
      }
      const sd = new Float64Array(g.w * g.w);
      for (let i = 0; i < sd.length; i++) sd[i] = inside[i] ? Math.sqrt(d2[i]) : -Math.sqrt(d2[i]);
      return sd;
    };
    // Each channel is closed as drawn. With U the union of its shapes and U' the union as the app draws it (each shape
    // grown by its kind's drawn margin, drawnMarginM), the closing C' of U' with a disc of radius rho fills every gap
    // of U' narrower than 2 rho. Outside U', U''s signed distance is exact as the largest of the shapes' own distances
    // plus their margins; D', U' dilated by rho, gives C''s signed distance inside D' as dist(p, edge of D') − rho
    // (its sign is exact: outside C' it is ≤ 0; chords only lower it); outside D' C' adds nothing. A pixel the closing
    // raised stores max(U, that distance − the margin of the kind its code has), and inside C' at least that kind's
    // threshold plus one SDF_UNIT (so its byte draws): the app draws it where C' lies, in the drawn margins too, and
    // pixels of kinds with different margins meet without a seam. Every other pixel keeps U's own distance, so a shape
    // alone is unchanged to the bit (inside a shape U' is only known as the largest of the shapes' distances, so where
    // shapes overlap their interiors may be raised too, never lowered). Pixels outside U' that C' contains (the filled gaps) also take the shapes beside the gap as
    // candidates.
    const g = ID_GRID;
    const P = g.w * g.w;
    const rho = closingRadiusM(s);
    const infra = this.infraAt(s);
    const U = [unionSdf(this.layers[0], g), unionSdf(infra.layer, g)];
    const drawnU = [new Float64Array(P).fill(-Infinity), new Float64Array(P).fill(-Infinity)];

    // The codes, one per channel (snow: the paint id; infrastructure: the kind's INFRA_KINDS code), assigned independently:
    // among the shapes of the channel the drawing rule paints at the pixel centre if any, else those reaching it
    // (idReachM; in a filled gap, those within 2 rho as drawn: the shapes beside it), the kind on top, then the deepest inside,
    // then the lowest code.
    const channels = [new Candidates(P), new Candidates(P)];
    const beside = [new Candidates(P), new Candidates(P)];   // within 2 rho as drawn but beyond idReachM: candidates in filled gaps only
    const reachOf = PAINT_ORDER.map((k) => idReachM(k, s));   // by rank
    const marginOf = PAINT_ORDER.map((k) => drawnMarginM(k, s));   // by rank
    const windowOf = PAINT_ORDER.map((_, rank) => Math.max(reachOf[rank], 2 * rho + marginOf[rank]));
    const thresholdOf = PAINT_ORDER.map((k) => paintThresholdM(k, s));   // by rank
    const d2 = new Float64Array(P);
    const inside = new Uint8Array(P);
    // Where streets are painted: the drawn union of the kinds whose closed footprint streets do not enter, and per pixel
    // the nearest of those shapes as drawn (its code and distance).
    const footprints = paintedAt('road_street', s);
    const footDu = new Float64Array(footprints ? P : 0).fill(-Infinity);
    const footCode = new Int32Array(footprints ? P : 0);
    // Per pixel, the CENTRE_KINDS code on top whose centre line crosses its cell (else 0).
    const centreCode = new Int32Array(P);
    // The drawn union of the OWN_GAP_KINDS (infrastructure channel) and per pixel the nearest of those shapes' code.
    const ownDu = new Float64Array(P).fill(-Infinity);
    const ownCode = new Int32Array(P);
    const ext = extent(g, x0, z0, s, Math.max(...windowOf));
    for (const fi of this.featureBuckets.query(ext.x0, ext.z0, ext.x1, ext.z1, this.featureSeen, this.stamp++)) {
      const f = this.features[fi];
      if (!paintedAt(f.kind, s)) continue;
      // A car park's part at this level (thin parts dropped).
      let segs = f.segs, poly = f.poly;
      const opened = infra.poly.get(fi);
      if (opened === null) continue;
      if (opened) { segs = opened.e; poly = opened; }
      const reach = reachOf[f.rank];
      const margin = marginOf[f.rank];
      const wm = windowOf[f.rank];
      const ch = channels[f.channel];
      const du = drawnU[f.channel];
      // The window of pixels the feature may reach.
      const win = {
        c0: Math.max(-g.o, Math.ceil((f.x0 - wm - x0) / s - 0.5)), c1: Math.min(g.w - g.o - 1, Math.floor((f.x1 + wm - x0) / s - 0.5)),
        r0: Math.max(-g.o, Math.ceil((f.z0 - wm - z0) / s - 0.5)), r1: Math.min(g.w - g.o - 1, Math.floor((f.z1 + wm - z0) / s - 0.5)),
      };
      if (win.c0 > win.c1 || win.r0 > win.r1) continue;
      for (let r = win.r0; r <= win.r1; r++) {
        d2.fill(Infinity, (r + g.o) * g.w + win.c0 + g.o, (r + g.o) * g.w + win.c1 + g.o + 1);
        inside.fill(0, (r + g.o) * g.w + win.c0 + g.o, (r + g.o) * g.w + win.c1 + g.o + 1);
      }
      const radius = f.area ? SDF_RANGE_M : f.r + wm;
      for (let i = 0; i < segs.length; i += 4) splat(g, d2, segs[i], segs[i + 1], segs[i + 2], segs[i + 3], radius, x0, z0, s, win);
      if (f.area) fill(g, inside, poly!, x0, z0, s, win);
      if (f.channel === 1 && !f.area && CENTRE_KINDS.includes(f.kind)) {
        const mark = (i: number) => { const o = centreCode[i]; if (o === 0 || PAINT_ORDER.indexOf(INFRA_KINDS[o]) > f.rank) centreCode[i] = f.value; };
        for (let i = 0; i < segs.length; i += 4) crossCells(g, x0, z0, s, segs[i], segs[i + 1], segs[i + 2], segs[i + 3], mark);
      }
      for (let r = win.r0; r <= win.r1; r++) {
        for (let c = win.c0; c <= win.c1; c++) {
          const i = (r + g.o) * g.w + c + g.o;
          const d = Math.sqrt(d2[i]);
          let sd = f.area ? (inside[i] ? d : -d) : f.r - d;
          if (sd > SDF_RANGE_M) sd = SDF_RANGE_M;
          if (sd + margin > du[i]) du[i] = sd + margin;
          if (footprints && FOOTPRINT_KINDS.includes(f.kind) && sd + margin > footDu[i]) { footDu[i] = sd + margin; footCode[i] = f.value; }
          if (f.channel === 1 && OWN_GAP_KINDS.includes(f.kind) && sd + margin > ownDu[i]) { ownDu[i] = sd + margin; ownCode[i] = f.value; }
          // A shape not drawn at the pixel centre is offered with its distance as drawn (keys: ORDER).
          const undrawnSd = sd + margin;
          if (!(sd > -reach)) {
            if (undrawnSd > -2 * rho) beside[f.channel].add(i, f.value, undrawnSd, PAINT_ORDER.length + f.rank);
            continue;
          }
          if (f.channel === 0 && sd > 0 && cover && c >= -1 && c <= N - 2 && r >= -1 && r <= N - 2) cover(c, r, f.id, sd);
          // Paint drawn at the pixel centre (above the drawing threshold, its distance as a byte reads back: the rule
          // reads the byte) before paint that only reaches it, then kind order.
          if ((sdfByte(sd) - SDF_ZERO) * SDF_UNIT > thresholdOf[f.rank]) ch.add(i, f.value, sd, f.rank);
          else ch.add(i, f.value, undrawnSd, PAINT_ORDER.length + f.rank);
        }
      }
    }

    // Pixels inside the OWN_GAP_KINDS' own closed footprint (closed alone, as the channel is), outside their drawn union.
    const ownGap = new Uint8Array(P);
    {
      const dil = this.dilation(1, s, OWN_GAP_KINDS);
      const dExt = extent(g, x0, z0, s, R + rho);
      const dD2 = new Float64Array(P).fill(Infinity);
      for (const k of dil.edgeBuckets.query(dExt.x0, dExt.z0, dExt.x1, dExt.z1, dil.seen, this.stamp++)) {
        const e = dil.edge;
        splat(g, dD2, e[4 * k], e[4 * k + 1], e[4 * k + 2], e[4 * k + 3], R + rho, x0, z0, s, null);
      }
      for (let i = 0; i < P; i++) if (ownDu[i] > -rho && ownDu[i] <= 0 && Math.sqrt(dD2[i]) - rho > 0) ownGap[i] = 1;
    }
    let ownGaps = 0;
    // The closing, per channel: C''s signed distance where the closing raised a pixel outside the shapes (else NaN).
    const closed = [0, 1].map((li) => {
      const dil = this.dilation(li as 0 | 1, s);
      const dExt = extent(g, x0, z0, s, R + rho);
      const dD2 = new Float64Array(P).fill(Infinity);
      for (const k of dil.edgeBuckets.query(dExt.x0, dExt.z0, dExt.x1, dExt.z1, dil.seen, this.stamp++)) {
        const e = dil.edge;
        splat(g, dD2, e[4 * k], e[4 * k + 1], e[4 * k + 2], e[4 * k + 3], R + rho, x0, z0, s, null);
      }
      const du = drawnU[li];
      const out = new Float64Array(P).fill(NaN);
      const b = beside[li];
      for (let i = 0; i < P; i++) {
        if (!(du[i] > -rho)) continue;
        const gc = Math.sqrt(dD2[i]) - rho;
        if (!(gc - du[i] > 1e-6)) continue;
        out[i] = gc;
        if (gc > 0 && du[i] <= 0) {
          for (let q = 0; q < b.slots[i]; q++) channels[li].add(i, b.code[i * SLOTS + q], b.sd[i * SLOTS + q], b.key[i * SLOTS + q]);
          channels[li].inGap(i);
          if (li === 1 && ownGap[i] && channels[li].ownGap(i, ownCode[i], PAINT_ORDER.indexOf(INFRA_KINDS[ownCode[i]]))) ownGaps++;
        }
      }
      return out;
    });

    // Where the closing raised a pixel into the closed union (gc > 0) the rule draws whatever code it ends with (below).
    for (let i = 0; i < P; i++) if (centreCode[i] !== 0) channels[1].promote(i, centreCode[i], PAINT_ORDER.indexOf(INFRA_KINDS[centreCode[i]]));
    const codes = channels.map((ch, li) => ch.resolve(g, thresholdOf, U[li].map((u, i) => (closed[li][i] > 0 ? Infinity : u))));
    // A line drawn at the centre of a pixel between two railway tracks (a level crossing) keeps it: between the tracks the
    // pixel has no neighbour of its code, and the speckle cleanup would give it to the railway.
    for (let i = 0; i < P; i++) {
      if (!ownGap[i] || !(closed[1][i] > 0)) continue;
      const top = channels[1].best(i, () => true);
      if (top !== 0 && top !== codes[1][i] && channels[1].drawnAtCentre(i, top) && !OWN_GAP_KINDS.includes(INFRA_KINDS[top])) codes[1][i] = top;
    }
    const infraRank = INFRA_KINDS.map((k) => PAINT_ORDER.indexOf(k));
    const rankOf = (li: number, cd: number): number => (li === 0 ? this.snowRank.get(cd)! : infraRank[cd]);

    // A street takes no pixel of a road's closed footprint (FOOTPRINT_KINDS: the roads' drawn union closed alone, as the
    // channel is): where a street crosses a road mapped as two carriageways, the median the closing fills stays road and
    // the street ends at the road's edge. Such a pixel takes the nearest road as drawn, and stores at least the closed
    // footprint's distance (raised like the channel's closing), so the road draws there.
    const footClosed = new Float64Array(footprints ? P : 0).fill(NaN);
    let footprint = 0;
    if (footprints) {
      const STREET = INFRA_KINDS.indexOf('road_street');
      const dil = this.dilation(1, s, FOOTPRINT_KINDS);
      const dExt = extent(g, x0, z0, s, R + rho);
      const dD2 = new Float64Array(P).fill(Infinity);
      for (const k of dil.edgeBuckets.query(dExt.x0, dExt.z0, dExt.x1, dExt.z1, dil.seen, this.stamp++)) {
        const e = dil.edge;
        splat(g, dD2, e[4 * k], e[4 * k + 1], e[4 * k + 2], e[4 * k + 3], R + rho, x0, z0, s, null);
      }
      for (let i = 0; i < P; i++) {
        if (!(footDu[i] > -rho)) continue;
        const gc = Math.sqrt(dD2[i]) - rho;
        if (!(gc > 0)) continue;
        footClosed[i] = gc;
        if (codes[1][i] === STREET) { codes[1][i] = footCode[i]; footprint++; }
      }
    }
    // Raised distances of the street pixels given to a road between road pixels (below), else -Infinity.
    const inroad = new Float64Array(footprints ? P : 0).fill(-Infinity);
    let inroadSwaps = 0;
    // The distance a pixel stores with code cd, as its byte reads back.
    const stored = (li: number, i: number, cd: number): number => {
      let v = U[li][i];
      const gc = closed[li][i];
      if (!Number.isNaN(gc) && cd !== 0) {
        const rank = rankOf(li, cd);
        v = Math.max(v, gc - marginOf[rank]);
        if (gc > 0) v = Math.max(v, thresholdOf[rank] + SDF_UNIT);
      }
      if (li === 1 && footprints && footClosed[i] > 0 && FOOTPRINT_KINDS.includes(INFRA_KINDS[cd])) {
        const rank = rankOf(li, cd);
        v = Math.max(v, footClosed[i] - marginOf[rank], thresholdOf[rank] + SDF_UNIT);
      }
      if (li === 1 && inroad[i] > -Infinity) v = Math.max(v, inroad[i]);
      return (sdfByte(v) - SDF_ZERO) * SDF_UNIT;
    };
    // Seams: a filled gap pixel takes a kind that is not a line, or a street or road (above), with its threshold; a
    // line's pixel beside it may hold a distance below that, drawn by the line's lower threshold. Between them, on the gap pixel's side, the rule
    // may leave a speck undrawn that paint drawn by the line's threshold encloses. Where it would (sampled SEAM_K times
    // a pixel side over the pixels around: an undrawn piece in the gap pixel's cell, no bigger than a pixel, that reaches
    // no edge of the window) and the line instead (the nearest as drawn among the lines offered there) leaves none, the
    // gap pixel takes the line; then, in further passes, so does a filled gap pixel of such a kind that no neighbour
    // shares its code with any more. The test reads SEAM_WINDOW pixels around the pixel it decides, a lone pass one, so
    // each pass runs a pixel further beyond the mask than the next (SEAM_MARGIN).
    let seams = 0, lone = 0;
    const dirs = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
    const isLine = (li: number, cd: number) => LINE_KINDS.includes(PAINT_ORDER[rankOf(li, cd)]);
    /** A code of the last GAP_CLASS (railway, river, track): it takes a gap only beside its own class, and seams leave it. */
    const keepsWidth = (li: number, cd: number) => GAP_CLASS[PAINT_ORDER[rankOf(li, cd)]] >= 3;
    for (let li = 0; li < 2; li++) {
      const cs = codes[li];
      for (let pass = 0; pass <= SEAM_LONE_PASSES; pass++) {
        const reach = SEAM_LONE_PASSES - pass + INROAD_PASSES;
        const swap: [number, number][] = [];
        for (let r = -1 - reach; r <= N - 2 + reach; r++) {
          for (let c = -1 - reach; c <= N - 2 + reach; c++) {
            const i = (r + g.o) * g.w + c + g.o;
            const cd = cs[i];
            if (!(closed[li][i] > 0) || cd === 0 || keepsWidth(li, cd)) continue;
            if (li === 1 && ownGap[i] && channels[li].drawnAtCentre(i, cd)) continue;   // a level crossing between two tracks
            const alone = pass > 0 && !dirs.some(([dc, dr]) => cs[i + dr * g.w + dc] === cd);
            if (pass > 0 && !alone) continue;
            const line = channels[li].best(i, (cand) => cand !== 0 && cand !== cd && isLine(li, cand));
            if (line === 0) continue;
            if (pass === 0 && !(besideLowerLine(li, i, cd) && speckAt(li, i, cd) && !speckAt(li, i, line))) continue;
            swap.push([i, line]);
          }
        }
        for (const [i, line] of swap) cs[i] = line;
        if (pass === 0) seams += swap.length; else lone += swap.length;
      }
    }
    this.seams = seams;
    this.seamLone = lone;
    // A street's pixel between two road pixels (in a row, a column or a diagonal: in a median the footprint missed, or in
    // a notch of a diagonal road's pixel staircase where the street meets it) takes the road nearest as drawn among the
    // roads offered at it (if any: a road beyond idReachM does not reach it); one these leave with no street beside it
    // takes the best candidate offered at it that a neighbour carries (as the cleanup would). Drawn as a street at its
    // centre, it stores as much above its new kind's threshold as it did above the street's. Passes repeat over a pixel
    // less each, so aprons agree with their neighbours.
    if (footprints) {
      const STREET = INFRA_KINDS.indexOf('road_street');
      const isRoad = (cd: number) => FOOTPRINT_KINDS.includes(INFRA_KINDS[cd]);
      const cs = codes[1];
      const across = [[1, 0], [0, 1], [1, 1], [1, -1]];
      for (let pass = 0; pass < INROAD_PASSES; pass++) {
        const reach = INROAD_PASSES - 1 - pass;
        const swap: [number, number][] = [];
        for (let r = -1 - reach; r <= N - 2 + reach; r++) {
          for (let c = -1 - reach; c <= N - 2 + reach; c++) {
            const i = (r + g.o) * g.w + c + g.o;
            if (cs[i] !== STREET) continue;
            const between = across.some(([dc, dr]) => isRoad(cs[i + dr * g.w + dc]) && isRoad(cs[i - dr * g.w - dc]));
            // (A street drawn at the centre of a pixel between two railway tracks, at a level crossing, stays: above.)
            const alone = !dirs.some(([dc, dr]) => cs[i + dr * g.w + dc] === STREET) && !(ownGap[i] && channels[1].drawnAtCentre(i, STREET));
            if (!between && !alone) continue;
            const nb = (cand: number) => dirs.some(([dc, dr]) => cs[i + dr * g.w + dc] === cand);
            const to = between ? channels[1].best(i, isRoad) : channels[1].best(i, (cand) => cand !== 0 && cand !== STREET && nb(cand));
            if (to !== 0) swap.push([i, to]);
          }
        }
        for (const [i, to] of swap) {
          const sv = stored(1, i, STREET), thr = thresholdOf[rankOf(1, STREET)];
          if (sv > thr) inroad[i] = sv - thr + thresholdOf[rankOf(1, to)];
          cs[i] = to;
          inroadSwaps++;
        }
      }
    }
    this.footprint = footprint;
    this.inroad = inroadSwaps;
    this.ownGap = ownGaps;
    for (let r = -1; r <= N - 2; r++) {
      for (let c = -1; c <= N - 2; c++) {
        const i = (r + g.o) * g.w + c + g.o;
        const k = 4 * ((r + 1) * N + c + 1);
        out[k] = codes[0][i] & 255;
        out[k + 1] = (codes[0][i] >> 8) | (codes[1][i] << 4);
        for (let li = 0; li < 2; li++) out[k + 2 + li] = sdfByte(stored(li, i, codes[li][i]));
      }
    }
    this.cleaned = channels[0].cleaned;
    this.cleanedInfra = channels[1].cleaned;
    return out;

    /** Has gap pixel i, of code cd, a neighbour of a line whose threshold is lower? */
    function besideLowerLine(li: number, i: number, cd: number): boolean {
      const cs = codes[li];
      const thr = thresholdOf[rankOf(li, cd)];
      return dirs.some(([dc, dr]) => { const n = cs[i + dr * g.w + dc]; return n !== 0 && isLine(li, n) && thresholdOf[rankOf(li, n)] < thr; });
    }

    /** With code cd at pixel i, would the rule leave an enclosed speck (see above) in i's cell, sampled K times a pixel
     *  side for each K of SEAM_K (a coarse sampling also finds a speck that only a hairline joins to bare ground)? */
    function speckAt(li: number, i: number, cd: number): boolean {
      return SEAM_K.some((K) => speckSampled(li, i, cd, K));
    }

    function speckSampled(li: number, i: number, cd: number, K: number): boolean {
      const cs = codes[li];
      const R = SEAM_WINDOW, P2 = 2 * R + 1;
      // The window's pixels: code and stored distance.
      const code = new Int32Array(P2 * P2), val = new Float64Array(P2 * P2);
      for (let dr = -R; dr <= R; dr++) {
        for (let dc = -R; dc <= R; dc++) {
          const j = i + dr * g.w + dc, w = (dr + R) * P2 + dc + R;
          code[w] = j === i ? cd : cs[j];
          val[w] = stored(li, j, code[w]);
        }
      }
      // Samples at offsets (a − ⌊K/2⌋) / K − (R − 1) over the cells of pixels −(R − 1) .. R − 1 (bilinear needs one
      // more): the pixel centres among them, and every third of a pixel at K = 3.
      const S = (2 * R - 1) * K;
      const drawn = new Uint8Array(S * S);
      for (let b = 0; b < S; b++) {
        const v = (b - Math.floor(K / 2)) / K - (R - 1);
        const j0 = Math.floor(v), fv = v - j0;
        for (let a = 0; a < S; a++) {
          const u = (a - Math.floor(K / 2)) / K - (R - 1);
          const i0 = Math.floor(u), fu = u - i0;
          const k = code[(Math.round(v) + R) * P2 + Math.round(u) + R];
          if (k === 0) continue;
          const at = (x: number, y: number) => val[(y + R) * P2 + x + R];
          const f = (at(i0, j0) * (1 - fu) + at(i0 + 1, j0) * fu) * (1 - fv) + (at(i0, j0 + 1) * (1 - fu) + at(i0 + 1, j0 + 1) * fu) * fv;
          // A sample on the threshold (to rounding) counts as drawn: an undrawn piece joined to the rest only there is a speck.
          if (f > thresholdOf[rankOf(li, k)] - 1e-6) drawn[b * S + a] = 1;
        }
      }
      // Undrawn pieces (8-connected) with a sample in the centre cell that reach no edge and are no bigger than a pixel.
      const seen = new Uint8Array(S * S);
      const lo = (R - 1) * K, hi = R * K;   // the centre cell's samples
      for (let b = lo; b < hi; b++) {
        for (let a = lo; a < hi; a++) {
          if (drawn[b * S + a] || seen[b * S + a]) continue;
          const stack = [b * S + a];
          seen[b * S + a] = 1;
          let n = 0, open = false;
          while (stack.length) {
            const p = stack.pop()!;
            n++;
            const pa = p % S, pb = (p - pa) / S;
            if (pa === 0 || pb === 0 || pa === S - 1 || pb === S - 1) open = true;
            for (let db = -1; db <= 1; db++) {
              for (let da = -1; da <= 1; da++) {
                const qa = pa + da, qb = pb + db;
                if (qa < 0 || qb < 0 || qa >= S || qb >= S) continue;
                const q = qb * S + qa;
                if (drawn[q] || seen[q]) continue;
                seen[q] = 1;
                stack.push(q);
              }
            }
          }
          if (!open && n <= K * K) return true;
        }
      }
      return false;
    }
  }
}

/** Per pixel of a grid, the best SLOTS candidate codes of one channel: [code, signed distance, key]. */
class Candidates {
  readonly slots: Uint8Array;
  readonly code: Int32Array;
  readonly sd: Float64Array;
  readonly key: Uint8Array;
  /** Core pixels whose code resolve() changed to remove single-pixel speckle. */
  cleaned = 0;

  constructor(P: number) {
    this.slots = new Uint8Array(P);
    this.code = new Int32Array(P * SLOTS);
    this.sd = new Float64Array(P * SLOTS);
    this.key = new Uint8Array(P * SLOTS);
  }

  /** The best candidate at pixel i (key, then depth, then the lower code) among those `which` accepts, else 0. */
  best(i: number, which: (code: number) => boolean): number {
    let win = 0, winKey = -1, winSd = -Infinity;
    for (let q = 0; q < this.slots[i]; q++) {
      const cand = this.code[i * SLOTS + q], key = this.key[i * SLOTS + q], sd = this.sd[i * SLOTS + q];
      if (!which(cand)) continue;
      if (winKey < 0 || worse(winKey, winSd, key, sd) || (!worse(key, sd, winKey, winSd) && cand < win)) { win = cand; winKey = key; winSd = sd; }
    }
    return win;
  }

  /** Is code `code` offered at pixel i as paint drawn at the pixel centre? */
  drawnAtCentre(i: number, code: number): boolean {
    for (let q = 0; q < this.slots[i]; q++) if (this.code[i * SLOTS + q] === code) return this.key[i * SLOTS + q] < PAINT_ORDER.length;
    return false;
  }

  /** Code `code`, if offered at pixel i, takes the key of paint drawn at the centre (its kind's rank). */
  promote(i: number, code: number, rank: number): void {
    for (let q = 0; q < this.slots[i]; q++) if (this.code[i * SLOTS + q] === code) this.key[i * SLOTS + q] = Math.min(this.key[i * SLOTS + q], rank);
  }

  /**
   * Pixel i lies in a gap the closing filled: the two candidates nearest as drawn (the shapes on either side of the
   * gap) take their gap keys, ordered by GAP_CLASS (ORDER): a car park beside a line takes the gap, a street or road
   * beside a railway or river takes it; one behind a nearer shape (a street along a car park, then the gap, then a
   * railway) does not reach over it.
   */
  inGap(i: number): void {
    const L = PAINT_ORDER.length;
    const undrawn: number[] = [];
    for (let q = 0; q < this.slots[i]; q++) if (this.key[i * SLOTS + q] >= L && this.key[i * SLOTS + q] < 2 * L) undrawn.push(q);
    undrawn.sort((p, q) => this.sd[i * SLOTS + q] - this.sd[i * SLOTS + p] || this.code[i * SLOTS + p] - this.code[i * SLOTS + q]);
    for (const q of undrawn.slice(0, 2)) this.key[i * SLOTS + q] += L;
  }

  /**
   * Pixel i lies in a filled gap inside the own closed footprint of `code`'s kind (OWN_GAP_KINDS: between two railway
   * tracks): that code, if offered, takes the own-gap key, before every candidate not drawn at the pixel centre.
   */
  ownGap(i: number, code: number, rank: number): boolean {
    for (let q = 0; q < this.slots[i]; q++) if (this.code[i * SLOTS + q] === code) { this.key[i * SLOTS + q] = 3 * PAINT_ORDER.length + rank; return true; }
    return false;
  }

  /** Offers a candidate at pixel i; a code already there keeps its better (key, then depth) offer. */
  add(i: number, code: number, sd: number, key: number): void {
    const n = this.slots[i];
    const base = i * SLOTS;
    for (let q = 0; q < n; q++) {
      if (this.code[base + q] !== code) continue;
      if (worse(this.key[base + q], this.sd[base + q], key, sd)) { this.sd[base + q] = sd; this.key[base + q] = key; }
      return;
    }
    // Keep the SLOTS best candidates (key, then depth); a full list drops its worst.
    let k = n;
    if (n === SLOTS) {
      k = 0;
      for (let q = 1; q < SLOTS; q++) if (worse(this.key[base + q], this.sd[base + q], this.key[base + k], this.sd[base + k])) k = q;
      if (!worse(this.key[base + k], this.sd[base + k], key, sd)) return;
    } else this.slots[i]++;
    this.code[base + k] = code;
    this.sd[base + k] = sd;
    this.key[base + k] = key;
  }

  /**
   * The code of every pixel: the smallest key, then the largest signed distance, then the lowest code; then speckle
   * removed. A lone pixel (none of its eight neighbours shares its code) takes the candidate that most of its neighbours
   * that are not lone themselves carry (ties: by key, deeper inside, lower code), when there is one; this may change the
   * pixel's kind within the channel, but where the winner is drawn at the pixel centre only candidates the rule also
   * draws there qualify (drawn themselves, or of a kind with a threshold no higher, or more than a distance step below
   * the union's distance at the centre, `centre` (Infinity where the closing raised the pixel into the closed union:
   * there the stored distance clears any code's threshold), which the stored distance never undercuts by more than half
   * a step). Each pass needs two more pixels around the mask: codes come from a grid that much larger.
   */
  resolve(g: Grid, thresholdOf: number[], centre: Float64Array): Int32Array {
    const P = g.w * g.w;
    const { slots, code, sd: slotSd, key: slotKey } = this;
    const best = (i: number, skip: number, score: ((cand: number) => number) | null, allow: (key: number) => boolean): number => {
      let win = 0, winScore = -Infinity, winKey = ORDER.length - 1, winSd = -Infinity;
      for (let q = 0; q < slots[i]; q++) {
        const cand = code[i * SLOTS + q];
        const key = slotKey[i * SLOTS + q];
        if (cand === skip || !allow(key)) continue;
        const sc = score ? score(cand) : 0;
        const sd = slotSd[i * SLOTS + q];
        if (sc > winScore || (sc === winScore && (ORDER[key] < ORDER[winKey] || (ORDER[key] === ORDER[winKey] && (sd > winSd || (sd === winSd && cand < win)))))) {
          win = cand; winScore = sc; winKey = key; winSd = sd;
        }
      }
      return score && winScore <= 0 ? 0 : win;
    };
    const keyOf = (i: number, cand: number): number => {
      for (let q = 0; q < slots[i]; q++) if (code[i * SLOTS + q] === cand) return slotKey[i * SLOTS + q];
      return 255;
    };
    let id = new Int32Array(P);
    for (let i = 0; i < P; i++) id[i] = best(i, 0, null, () => true);
    const first = id;
    const ring8 = [-g.w - 1, -g.w, -g.w + 1, -1, 1, g.w - 1, g.w, g.w + 1];
    const lone = new Uint8Array(P);
    const drawn = PAINT_ORDER.length;   // keys below: drawn at the pixel centre
    for (let pass = 1; pass <= CLEAN_PASSES; pass++) {
      const lo = -g.o + 2 * pass;
      const hi = g.w - g.o - 1 - 2 * pass;
      for (let r = lo - 1; r <= hi + 1; r++) {
        for (let c = lo - 1; c <= hi + 1; c++) {
          const i = (r + g.o) * g.w + c + g.o;
          lone[i] = id[i] !== 0 && !ring8.some((d) => id[i + d] === id[i]) ? 1 : 0;
        }
      }
      const next = id.slice();
      for (let r = lo; r <= hi; r++) {
        for (let c = lo; c <= hi; c++) {
          const i = (r + g.o) * g.w + c + g.o;
          if (!lone[i] || slots[i] < 2) continue;
          const votes = ring8.filter((d) => !lone[i + d]).map((d) => id[i + d]);
          const cur = keyOf(i, id[i]);
          // A code drawn at the pixel centre gives way only to one the rule also draws there: drawn itself, or of a kind
          // whose threshold is no higher (the layer's distance at the centre exceeds it too).
          const allow = cur >= drawn ? () => true
            : (key: number) => key < drawn || thresholdOf[key % drawn] <= thresholdOf[cur % drawn] || thresholdOf[key % drawn] + SDF_UNIT < centre[i];
          const alt = best(i, id[i], (cand) => votes.filter((a) => a === cand).length, allow);
          if (alt !== 0) next[i] = alt;
        }
      }
      id = next;
    }
    this.cleaned = 0;
    for (let r = 0; r < TILE; r++) {
      for (let c = 0; c < TILE; c++) {
        const i = (r + g.o) * g.w + c + g.o;
        if (id[i] !== first[i]) this.cleaned++;
      }
    }
    return id;
  }
}

const TILE = N - 2;

/**
 * A candidate's key: its kind's rank (PAINT_ORDER) if the rule draws it at the pixel centre, else L = PAINT_ORDER.length
 * plus the rank, and in a gap the closing filled 2 L plus the rank for the two nearest as drawn (Candidates.inGap).
 * In a filled gap inside a railway's own closed footprint (between two tracks) the railway takes 3 L plus its rank
 * (Candidates.ownGap), after paint drawn at the centre and before every other candidate.
 * Undrawn candidates are offered with their distance as drawn (their own plus their drawn margin). Candidates are
 * ordered by ORDER[key]: drawn ones by rank; then, undrawn, pistes by rank, and in a filled gap the two nearest by
 * GAP_CLASS (kinds that are not lines by rank, then streets, then roads); then every other undrawn candidate alike, and
 * a gap's railway, river or track with them, so the nearest as drawn wins. A railway or river thus keeps its own drawn
 * width beside a car park, a road or a street instead of taking the gap between them, two lines of one class split a
 * gap, and at the union's outer edge a pixel takes the shape whose drawn edge is nearest.
 */
const ORDER = (() => {
  const L = PAINT_ORDER.length;
  const plain = 2 * L + 2;   // an undrawn candidate outside a gap's two nearest, and a gap's line of the last class
  return Uint8Array.from([...PAINT_ORDER.map((_, rank) => rank),
    ...PAINT_ORDER.map((k, rank) => (k === 'piste' ? L + rank : plain)),
    ...PAINT_ORDER.map((k, rank) => (GAP_CLASS[k] === 0 ? L + rank : Math.min(plain, 2 * L - 1 + GAP_CLASS[k]))),
    // A gap inside the own closed footprint (Candidates.ownGap): after paint drawn at the centre, before every other.
    ...PAINT_ORDER.map(() => L)]);
})();
/** Is candidate (keyA, sdA) worse than (keyB, sdB)? */
const worse = (keyA: number, sdA: number, keyB: number, sdB: number): boolean =>
  ORDER[keyA] > ORDER[keyB] || (ORDER[keyA] === ORDER[keyB] && sdA < sdB);

/** The world box of a grid's pixel centres, grown by `margin` metres. */
function extent(g: Grid, x0: number, z0: number, s: number, margin: number): { x0: number; z0: number; x1: number; z1: number } {
  return { x0: x0 + (-g.o + 0.5) * s - margin, z0: z0 + (-g.o + 0.5) * s - margin,
    x1: x0 + (g.w - g.o - 0.5) * s + margin, z1: z0 + (g.w - g.o - 0.5) * s + margin };
}

/** Lowers d2 (squared distances on grid g) to the segment's for pixels within `radius` of it, inside `win`. */
function splat(g: Grid, d2: Float64Array, ax: number, az: number, bx: number, bz: number, radius: number, x0: number, z0: number, s: number,
  win: { c0: number; c1: number; r0: number; r1: number } | null): void {
  const c0 = Math.max(win ? win.c0 : -g.o, Math.ceil((Math.min(ax, bx) - radius - x0) / s - 0.5));
  const c1 = Math.min(win ? win.c1 : g.w - g.o - 1, Math.floor((Math.max(ax, bx) + radius - x0) / s - 0.5));
  const r0 = Math.max(win ? win.r0 : -g.o, Math.ceil((Math.min(az, bz) - radius - z0) / s - 0.5));
  const r1 = Math.min(win ? win.r1 : g.w - g.o - 1, Math.floor((Math.max(az, bz) + radius - z0) / s - 0.5));
  for (let r = r0; r <= r1; r++) {
    const pz = z0 + (r + 0.5) * s;
    const row = (r + g.o) * g.w + g.o;
    for (let c = c0; c <= c1; c++) {
      const v = segDist2(x0 + (c + 0.5) * s, pz, ax, az, bx, bz);
      if (v < d2[row + c]) d2[row + c] = v;
    }
  }
}

/** Calls mark(i) for every pixel of grid g whose cell (a square of side s round its centre) segment a–b crosses. */
function crossCells(g: Grid, x0: number, z0: number, s: number, ax: number, az: number, bx: number, bz: number, mark: (i: number) => void): void {
  const dx = bx - ax, dz = bz - az, sc = dx > 0 ? 1 : -1, sr = dz > 0 ? 1 : -1;
  let c = Math.floor((ax - x0) / s), r = Math.floor((az - z0) / s);
  const tdx = dx !== 0 ? s / Math.abs(dx) : Infinity, tdz = dz !== 0 ? s / Math.abs(dz) : Infinity;
  let tx = dx !== 0 ? (sc > 0 ? x0 + (c + 1) * s - ax : ax - (x0 + c * s)) / Math.abs(dx) : Infinity;
  let tz = dz !== 0 ? (sr > 0 ? z0 + (r + 1) * s - az : az - (z0 + r * s)) / Math.abs(dz) : Infinity;
  const lo = -g.o, hi = g.w - g.o - 1;
  const at = () => { if (c >= lo && c <= hi && r >= lo && r <= hi) mark((r + g.o) * g.w + c + g.o); };
  at();
  while (Math.min(tx, tz) <= 1) {
    if (tx < tz) { c += sc; tx += tdx; } else { r += sr; tz += tdz; }
    at();
  }
}

/** Sets `inside` at the pixel centres of grid g the polygon covers (even-odd), within `win` (default: the whole grid). */
function fill(g: Grid, inside: Uint8Array, poly: Poly, x0: number, z0: number, s: number,
  win: { c0: number; c1: number; r0: number; r1: number } | null): void {
  const c0 = win ? win.c0 : -g.o, c1 = win ? win.c1 : g.w - g.o - 1;
  const rs = Math.max(win ? win.r0 : -g.o, Math.ceil((poly.z0 - z0) / s - 0.5));
  const re = Math.min(win ? win.r1 : g.w - g.o - 1, Math.floor((poly.z1 - z0) / s - 0.5));
  if (poly.inside) {
    const ca = Math.max(c0, Math.ceil((poly.x0 - x0) / s - 0.5)), cb = Math.min(c1, Math.floor((poly.x1 - x0) / s - 0.5));
    for (let r = rs; r <= re; r++) {
      for (let c = ca; c <= cb; c++) if (poly.inside(x0 + (c + 0.5) * s, z0 + (r + 0.5) * s)) inside[(r + g.o) * g.w + g.o + c] = 1;
    }
    return;
  }
  const xs: number[] = [];
  for (let r = rs; r <= re; r++) {
    const z = z0 + (r + 0.5) * s;
    xs.length = 0;
    const e = poly.e;
    for (let k = 0; k < e.length; k += 4) {
      const ax = e[k], az = e[k + 1], bx = e[k + 2], bz = e[k + 3];
      if ((az > z) !== (bz > z)) xs.push(((bx - ax) * (z - az)) / (bz - az) + ax);
    }
    xs.sort((a, b) => a - b);
    const row = (r + g.o) * g.w + g.o;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      // Centres x with xs[k] <= x < xs[k + 1], as insidePoly decides (a crossing to the right of x toggles).
      const ca = Math.max(c0, Math.ceil((xs[k] - x0) / s - 0.5));
      const cb = Math.min(c1, Math.ceil((xs[k + 1] - x0) / s - 0.5) - 1);
      for (let c = ca; c <= cb; c++) inside[row + c] = 1;
    }
  }
}
