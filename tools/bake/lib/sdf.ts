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
 * pixels (openedPoly); then each layer's union is closed as drawn (closingRadiusM, drawnMarginM): gaps between its shapes
 * narrower than CLOSE_GAP_PX pixels as the app draws them are filled, and a shape alone keeps its exact distances.
 *
 * Each layer has its own code at a pixel, assigned independently (formats.ts): snow stores the paint id of the snow entry
 * on top, infrastructure the INFRA_KINDS code of the kind on top. Within a layer the candidates are the shapes the drawing
 * rule (paintThresholdM) paints at the pixel centre, or if none, those whose own signed distance there exceeds
 * −idReachM(kind) (so every fragment the drawing rule paints finds a code at its nearest pixel); of them first the kind
 * (PAINT_ORDER), then the largest signed distance (deepest inside), then the lowest code. In a gap the closing filled,
 * the shapes beside it (within 2 rho, 1.5 pixels) are candidates too (so fragments there find a code). Distances are exact, brute
 * force over the edges within SDF_RANGE_M of a pixel. Speckle is then removed per layer: a pixel whose code none of its
 * eight neighbours shares takes the candidate its neighbours carry most, which may be of another kind of the same layer
 * (but a code drawn at the pixel centre only gives way to one the rule also draws there; see Candidates.resolve). Pistes mapped
 * twice over one slope thus never leave single-pixel ids.
 */
import { INFRA_KINDS, MASK_SAMPLES, SDF_UNIT, SDF_ZERO, paintThresholdM, type PaintKind } from '../../../src/data/formats';

export interface Pt { x: number; z: number }

/** Kinds on top first. Snow lies over infrastructure. */
export const PAINT_ORDER: PaintKind[] = ['piste', 'nordic', 'railway', 'road_major', 'road_minor', 'parking', 'river', 'lake'];
export const SNOW_KINDS: PaintKind[] = ['piste', 'nordic'];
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
 * The part of a parking area the masks paint at pixel size s (see openedPoly; pieces under minPieceM2 dropped): null
 * if nothing; else its edges [ax, az, bx, bz, ...] (for distances), whether the area is kept whole (its own edges), and
 * its inside.
 */
export function openedArea(rings: Pt[][], s: number, minPieceM2 = 0): { edges: Float64Array; same: boolean; inside: (p: Pt) => boolean } | null {
  const P = polyOf(rings);
  if (!P) return null;
  const o = openedPoly(P, s, minPieceM2);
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
interface InfraAt { layer: Layer; areas: { poly: Poly; rank: number }[]; poly: Map<number, Poly | null>; dropped: number[]; cut: number[] }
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
/** Candidates remembered per pixel for the cleanup. */
const SLOTS = 16;

/** A square of pixels (c, r), c, r ∈ [−o, w − o − 1], stored row-major; pixel centres at x0 + (c + 0.5)s. */
interface Grid { w: number; o: number }
const ID_GRID: Grid = { w: N + 4 * CLEAN_PASSES, o: 1 + 2 * CLEAN_PASSES };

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
  private readonly parking: { feature: number; poly: number; area: number }[] = [];
  private readonly levels = new Map<number, InfraAt>();
  /** The rank (PAINT_ORDER) of each snow paint id. */
  private readonly snowRank = new Map<number, number>();
  private stamp = 0;
  /** Core pixels whose snow id resp. infrastructure kind the last paint() changed to remove single-pixel speckle. */
  cleaned = 0;
  cleanedInfra = 0;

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
   * The infrastructure at pixel size s, its car parks opened (openedPoly: parts narrower than 1.5 pixels dropped) before
   * the closing: the union's layer, the areas for its dilation, and each parking feature's polygon there (null: dropped).
   */
  private infraAt(s: number): InfraAt {
    let at = this.levels.get(s);
    if (!at) {
      const polys = this.infraPolys.slice();
      const areas = this.areasOf[1].slice();
      const poly = new Map<number, Poly | null>();
      const dropped: number[] = [], cut: number[] = [];
      for (const p of this.parking) {
        const o = openedPoly(this.infraPolys[p.poly], s, this.minParkingPieceM2);
        if (o === 'same') continue;
        poly.set(p.feature, o);
        (o === null ? dropped : cut).push(this.features[p.feature].id);
        polys[p.poly] = o ?? EMPTY;
        areas[p.area] = { poly: o ?? EMPTY, rank: areas[p.area].rank };
      }
      const keep = (q: Poly): boolean => q !== EMPTY;
      at = { layer: layerOf(polys.filter(keep)), areas: areas.filter((a) => keep(a.poly)), poly, dropped, cut };
      this.levels.set(s, at);
    }
    return at;
  }

  /** The paint ids of the car parks dropped whole, and of those cut, at pixel size s. */
  thinParking(s: number): { dropped: number[]; cut: number[] } {
    const at = this.infraAt(s);
    return { dropped: at.dropped, cut: at.cut };
  }

  /**
   * A channel's drawn union (each shape grown by its kind's drawn margin at pixel size s) dilated by the closing
   * radius: each area with a capsule of margin + radius round every edge, each ribbon segment with its radius grown by
   * both; as union-edge segments, built once per channel and size, with chords of sag s × DILATION_SAG_PER_PX.
   */
  private dilation(layer: 0 | 1, s: number): Dilation {
    const key = `${layer}:${s}`;
    let d = this.dilations.get(key);
    if (!d) {
      const rho = closingRadiusM(s);
      const sag = s * DILATION_SAG_PER_PX;
      const grow = PAINT_ORDER.map((k) => drawnMarginM(k, s) + rho);   // by rank
      const polys: Poly[] = [];
      for (const { poly, rank } of layer === 0 ? this.areasOf[0] : this.infraAt(s).areas) {
        polys.push(poly);
        const e = poly.e;
        for (let k = 0; k < e.length; k += 4) polys.push(capsule(e[k], e[k + 1], e[k + 2], e[k + 3], grow[rank], sag));
      }
      const g = this.segsOf[layer];
      for (let i = 0; i < g.length; i += 6) polys.push(capsule(g[i], g[i + 1], g[i + 2], g[i + 3], g[i + 4] + grow[g[i + 5]], sag));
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
    // (idReachM; in a filled gap, those within 2 rho: the shapes beside it), the kind on top, then the deepest inside,
    // then the lowest code.
    const channels = [new Candidates(P), new Candidates(P)];
    const beside = [new Candidates(P), new Candidates(P)];   // within 2 rho but beyond idReachM: candidates in filled gaps only
    const reachOf = PAINT_ORDER.map((k) => idReachM(k, s));   // by rank
    const marginOf = PAINT_ORDER.map((k) => drawnMarginM(k, s));   // by rank
    const windowOf = PAINT_ORDER.map((_, rank) => Math.max(reachOf[rank], 2 * rho, rho + marginOf[rank]));
    const thresholdOf = PAINT_ORDER.map((k) => paintThresholdM(k, s));   // by rank
    const d2 = new Float64Array(P);
    const inside = new Uint8Array(P);
    const ext = extent(g, x0, z0, s, Math.max(...windowOf));
    for (const fi of this.featureBuckets.query(ext.x0, ext.z0, ext.x1, ext.z1, this.featureSeen, this.stamp++)) {
      const f = this.features[fi];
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
      for (let r = win.r0; r <= win.r1; r++) {
        for (let c = win.c0; c <= win.c1; c++) {
          const i = (r + g.o) * g.w + c + g.o;
          const d = Math.sqrt(d2[i]);
          let sd = f.area ? (inside[i] ? d : -d) : f.r - d;
          if (sd > SDF_RANGE_M) sd = SDF_RANGE_M;
          if (sd + margin > du[i]) du[i] = sd + margin;
          if (!(sd > -reach)) {
            if (sd > -2 * rho) beside[f.channel].add(i, f.value, sd, PAINT_ORDER.length + f.rank);
            continue;
          }
          if (f.channel === 0 && sd > 0 && cover && c >= -1 && c <= N - 2 && r >= -1 && r <= N - 2) cover(c, r, f.id, sd);
          // Paint drawn at the pixel centre (above the drawing threshold) before paint that only reaches it, then kind order.
          ch.add(i, f.value, sd, (sd > thresholdOf[f.rank] ? 0 : PAINT_ORDER.length) + f.rank);
        }
      }
    }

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
        if (gc > 0 && du[i] <= 0) for (let q = 0; q < b.slots[i]; q++) channels[li].add(i, b.code[i * SLOTS + q], b.sd[i * SLOTS + q], b.key[i * SLOTS + q]);
      }
      return out;
    });

    const codes = channels.map((ch) => ch.resolve(g, thresholdOf));
    const infraRank = INFRA_KINDS.map((k) => PAINT_ORDER.indexOf(k));
    for (let r = -1; r <= N - 2; r++) {
      for (let c = -1; c <= N - 2; c++) {
        const i = (r + g.o) * g.w + c + g.o;
        const k = 4 * ((r + 1) * N + c + 1);
        out[k] = codes[0][i] & 255;
        out[k + 1] = (codes[0][i] >> 8) | (codes[1][i] << 4);
        for (let li = 0; li < 2; li++) {
          let v = U[li][i];
          const gc = closed[li][i];
          const cd = codes[li][i];
          if (!Number.isNaN(gc) && cd !== 0) {
            const rank = li === 0 ? this.snowRank.get(cd)! : infraRank[cd];
            v = Math.max(v, gc - marginOf[rank]);
            if (gc > 0) v = Math.max(v, thresholdOf[rank] + SDF_UNIT);
          }
          out[k + 2 + li] = sdfByte(v);
        }
      }
    }
    this.cleaned = channels[0].cleaned;
    this.cleanedInfra = channels[1].cleaned;
    return out;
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
   * draws there qualify (drawn themselves, or of a kind with a threshold no higher). Each pass needs two more pixels
   * around the mask: codes come from a grid that much larger.
   */
  resolve(g: Grid, thresholdOf: number[]): Int32Array {
    const P = g.w * g.w;
    const { slots, code, sd: slotSd, key: slotKey } = this;
    const best = (i: number, skip: number, score: ((cand: number) => number) | null, allow: (key: number) => boolean): number => {
      let win = 0, winScore = -Infinity, winKey = 255, winSd = -Infinity;
      for (let q = 0; q < slots[i]; q++) {
        const cand = code[i * SLOTS + q];
        const key = slotKey[i * SLOTS + q];
        if (cand === skip || !allow(key)) continue;
        const sc = score ? score(cand) : 0;
        const sd = slotSd[i * SLOTS + q];
        if (sc > winScore || (sc === winScore && (key < winKey || (key === winKey && (sd > winSd || (sd === winSd && cand < win)))))) {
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
          const allow = cur >= drawn ? () => true : (key: number) => key < drawn || thresholdOf[key % drawn] <= thresholdOf[cur % drawn];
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

/** Is candidate (keyA, sdA) worse than (keyB, sdB)? */
const worse = (keyA: number, sdA: number, keyB: number, sdB: number): boolean => keyA > keyB || (keyA === keyB && sdA < sdB);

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
