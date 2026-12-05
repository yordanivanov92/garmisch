/**
 * Ground paint as signed distance fields (the mask format of src/data/formats.ts): exact distances to piste, track,
 * road, railway and water shapes, the union of each paint layer, and which code each layer's channel stores at a pixel.
 *
 * Shapes: a ribbon is a set of polylines with a half width (the union of a capsule around every segment, so round
 * ends and joins); an area is a set of rings, filled even-odd (outer rings and holes, either orientation).
 * The two layers, snow (piste, nordic) and infrastructure (everything else), each get the signed distance to the
 * edge of the union of their shapes: an edge of one shape that lies inside another is no edge, so overlapping and
 * touching shapes make one surface without seams. Ribbons enter the union as polygons whose round ends have chords
 * at most CHORD_SAG_M inside the true circle. The infrastructure union is then closed at each level (closingRadiusM):
 * gaps between its shapes narrower than CLOSE_GAP_PX pixels are filled, and a shape alone keeps its exact distances.
 *
 * Each layer has its own code at a pixel, assigned independently (formats.ts): snow stores the paint id of the snow entry
 * on top, infrastructure the INFRA_KINDS code of the kind on top. Within a layer the candidates are the shapes the drawing
 * rule (paintThresholdM) paints at the pixel centre, or if none, those whose own signed distance there exceeds
 * −idReachM(kind) (so every fragment the drawing rule paints finds a code at its nearest pixel); of them first the kind
 * (PAINT_ORDER), then the largest signed distance (deepest inside), then the lowest code. Where the closing raised an
 * infrastructure pixel, its shapes reach that much further (so fragments in a filled gap find a code). Distances are exact, brute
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
 * Gaps in the infrastructure union narrower than this many pixels of a level are closed at that level (a morphological
 * closing with a disc of radius CLOSE_GAP_PX / 2 pixels): bilinear sampling cannot hold a negative ridge thinner than
 * a pixel, and the app would draw it as specks.
 */
export const CLOSE_GAP_PX = 1.5;
/** The closing radius at a level of pixel size s, in metres. */
export const closingRadiusM = (pixelM: number): number => (CLOSE_GAP_PX / 2) * pixelM;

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

/** A polygon taking part in a layer's union: rings as flat [x, z, ...] without the closing point, filled even-odd. */
interface Poly { rings: Float64Array[]; x0: number; z0: number; x1: number; z1: number }

function polyOf(rings: Pt[][]): Poly | null {
  const flat: Float64Array[] = [];
  for (const r of rings) {
    const pts = r.length > 1 && r[0].x === r[r.length - 1].x && r[0].z === r[r.length - 1].z ? r.slice(0, -1) : r;
    if (pts.length >= 3) flat.push(Float64Array.from(pts.flatMap((p) => [p.x, p.z])));
  }
  return flat.length ? withBox(flat) : null;
}

function withBox(rings: Float64Array[]): Poly {
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const r of rings) {
    for (let i = 0; i < r.length; i += 2) {
      x0 = Math.min(x0, r[i]); x1 = Math.max(x1, r[i]);
      z0 = Math.min(z0, r[i + 1]); z1 = Math.max(z1, r[i + 1]);
    }
  }
  return { rings, x0, z0, x1, z1 };
}

/** The polygon of a capsule of radius r around a–b: two half circles with chords at most CHORD_SAG_M inside. */
function capsule(ax: number, az: number, bx: number, bz: number, r: number): Poly {
  const steps = Math.max(4, Math.ceil(Math.PI / (2 * Math.acos(Math.max(-1, 1 - CHORD_SAG_M / r)))));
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
  return withBox([Float64Array.from(out)]);
}

function insidePoly(poly: Poly, x: number, z: number): boolean {
  if (x < poly.x0 || x > poly.x1 || z < poly.z0 || z > poly.z1) return false;
  let inside = false;
  for (const r of poly.rings) {
    const n = r.length;
    for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
      const ax = r[j], az = r[j + 1], bx = r[i], bz = r[i + 1];
      if ((az > z) !== (bz > z) && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
    }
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
    for (const r of A.rings) {
      const n = r.length;
      for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
        const ax = r[j], az = r[j + 1], bx = r[i], bz = r[i + 1];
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
          for (const rb of polys[k].rings) {
            const m = rb.length;
            for (let p = 0, q = m - 2; p < m; q = p, p += 2) {
              const cx = rb[q], cz = rb[q + 1], fx = rb[p] - cx, fz = rb[p + 1] - cz;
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
    }
  });
  return Float64Array.from(out);
}

// ------------------------------------------------------------------------------------------------ the painter

/** channel 0 snow, 1 infrastructure; value: the code the channel stores (snow: the paint id; infrastructure: INFRA_KINDS index). */
interface Feature { id: number; kind: PaintKind; channel: 0 | 1; value: number; rank: number; area: boolean; r: number; segs: Float64Array; poly: Poly | null;
  x0: number; z0: number; x1: number; z1: number }
interface Layer { polys: Poly[]; edge: Float64Array; edgeBuckets: Buckets; seen: Int32Array }
/** The edge of the infrastructure union grown by a closing radius (its dilation), for one pixel size. */
interface Dilation { rho: number; edge: Float64Array; edgeBuckets: Buckets; seen: Int32Array }

const N = MASK_SAMPLES;
/** Passes of the speckle cleanup; each looks two pixels further beyond the mask, so that aprons still equal their neighbours. */
const CLEAN_PASSES = 3;
/** Candidates remembered per pixel for the cleanup. */
const SLOTS = 16;

/** A square of pixels (c, r), c, r ∈ [−o, w − o − 1], stored row-major; pixel centres at x0 + (c + 0.5)s. */
interface Grid { w: number; o: number }
const MASK_GRID: Grid = { w: N, o: 1 };
const ID_GRID: Grid = { w: N + 4 * CLEAN_PASSES, o: 1 + 2 * CLEAN_PASSES };

/** The paints of a map; paint() renders the mask of one tile. */
export class MaskPainter {
  private readonly features: Feature[] = [];
  private readonly featureBuckets = new Buckets(BUCKET_M * 4);
  private readonly featureSeen: Int32Array;
  private readonly layers: Layer[];
  /** What the infrastructure union is made of, for its dilations: area polygons, and ribbon segments [ax, az, bx, bz, r]. */
  private readonly infraAreas: Poly[] = [];
  private readonly infraSegs: number[] = [];
  private readonly dilations = new Map<number, Dilation>();
  private stamp = 0;
  /** Core pixels whose snow id resp. infrastructure kind the last paint() changed to remove single-pixel speckle. */
  cleaned = 0;
  cleanedInfra = 0;

  constructor(shapes: PaintShape[]) {
    const polys: Poly[][] = [[], []];
    for (const s of [...shapes].sort((a, b) => a.id - b.id)) {
      const rank = PAINT_ORDER.indexOf(s.kind);
      if (rank < 0) throw new Error(`paint ${s.id}: unknown kind ${s.kind}`);
      const layer: 0 | 1 = SNOW_KINDS.includes(s.kind) ? 0 : 1;
      const value = layer === 0 ? s.id : INFRA_KINDS.indexOf(s.kind);
      if (layer === 0 && !(s.id >= 1 && s.id <= MAX_SNOW_CODE)) throw new Error(`paint ${s.id}: a snow id must lie in 1..${MAX_SNOW_CODE}`);
      if (s.rings) {
        const poly = polyOf(s.rings);
        if (!poly) continue;
        polys[layer].push(poly);
        if (layer === 1) this.infraAreas.push(poly);
        const segs: number[] = [];
        for (const r of poly.rings) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) segs.push(r[j], r[j + 1], r[i], r[i + 1]);
        this.features.push({ id: s.id, kind: s.kind, channel: layer, value, rank, area: true, r: 0, segs: Float64Array.from(segs), poly, x0: poly.x0, z0: poly.z0, x1: poly.x1, z1: poly.z1 });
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
          if (layer === 1) this.infraSegs.push(segs[i], segs[i + 1], segs[i + 2], segs[i + 3], r);
          x0 = Math.min(x0, segs[i], segs[i + 2]); x1 = Math.max(x1, segs[i], segs[i + 2]);
          z0 = Math.min(z0, segs[i + 1], segs[i + 3]); z1 = Math.max(z1, segs[i + 1], segs[i + 3]);
        }
        this.features.push({ id: s.id, kind: s.kind, channel: layer, value, rank, area: false, r, segs: Float64Array.from(segs), poly: null,
          x0: x0 - r, z0: z0 - r, x1: x1 + r, z1: z1 + r });
      }
    }
    this.features.forEach((f, i) => this.featureBuckets.add(i, f.x0, f.z0, f.x1, f.z1));
    this.featureSeen = new Int32Array(this.features.length).fill(-1);
    this.layers = polys.map((p) => {
      const edge = unionEdge(p);
      const edgeBuckets = new Buckets(BUCKET_M);
      for (let i = 0; i < edge.length; i += 4) {
        edgeBuckets.add(i / 4, Math.min(edge[i], edge[i + 2]), Math.min(edge[i + 1], edge[i + 3]), Math.max(edge[i], edge[i + 2]), Math.max(edge[i + 1], edge[i + 3]));
      }
      return { polys: p, edge, edgeBuckets, seen: new Int32Array(edge.length / 4).fill(-1) };
    });
  }

  /**
   * The infrastructure union dilated by the closing radius of pixel size s (each area with a capsule of that radius
   * round every edge, each ribbon segment with its radius grown by it), as union-edge segments; built once per size.
   */
  private dilation(s: number): Dilation {
    let d = this.dilations.get(s);
    if (!d) {
      const rho = closingRadiusM(s);
      const polys: Poly[] = [];
      for (const a of this.infraAreas) {
        polys.push(a);
        for (const r of a.rings) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) polys.push(capsule(r[j], r[j + 1], r[i], r[i + 1], rho));
      }
      const g = this.infraSegs;
      for (let i = 0; i < g.length; i += 5) polys.push(capsule(g[i], g[i + 1], g[i + 2], g[i + 3], g[i + 4] + rho));
      const edge = unionEdge(polys);
      const edgeBuckets = new Buckets(BUCKET_M);
      for (let i = 0; i < edge.length; i += 4) {
        edgeBuckets.add(i / 4, Math.min(edge[i], edge[i + 2]), Math.min(edge[i + 1], edge[i + 3]), Math.max(edge[i], edge[i + 2]), Math.max(edge[i + 1], edge[i + 3]));
      }
      d = { rho, edge, edgeBuckets, seen: new Int32Array(edge.length / 4).fill(-1) };
      this.dilations.set(s, d);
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
    const snowSd = unionSdf(this.layers[0], MASK_GRID);
    for (let i = 0; i < N * N; i++) out[4 * i + 2] = sdfByte(snowSd[i]);

    // Infrastructure: the union closed with a disc of radius rho (closingRadiusM). With U the union and D its dilation
    // by rho, the closing C is the set of points farther than rho from outside D, so inside D its signed distance is
    // dist(p, edge of D) − rho (exact inside C; outside C an upper bound, exact along the normals of the filled arcs);
    // outside D (U's distance −rho or less) it is U's own: no point of C lies nearer there than U. A shape alone is
    // thus unchanged (its dilation's edge lies rho further out), and only gaps under 2 rho fill.
    const gI = ID_GRID;
    const PI = gI.w * gI.w;
    const infraU = unionSdf(this.layers[1], gI);
    const dil = this.dilation(s);
    const rho = dil.rho;
    const dExt = extent(gI, x0, z0, s, R + rho);
    const dD2 = new Float64Array(PI).fill(Infinity);
    for (const k of dil.edgeBuckets.query(dExt.x0, dExt.z0, dExt.x1, dExt.z1, dil.seen, this.stamp++)) {
      const e = dil.edge;
      splat(gI, dD2, e[4 * k], e[4 * k + 1], e[4 * k + 2], e[4 * k + 3], R + rho, x0, z0, s, null);
    }
    const infraC = new Float64Array(PI);
    // C contains U, so its distance is never below U's; the max keeps the dilation's chords (CHORD_SAG_M) from lowering it.
    for (let i = 0; i < PI; i++) infraC[i] = infraU[i] > -rho ? Math.max(infraU[i], Math.sqrt(dD2[i]) - rho) : infraU[i];
    for (let r = -1; r <= N - 2; r++) {
      for (let c = -1; c <= N - 2; c++) out[4 * ((r + 1) * N + c + 1) + 3] = sdfByte(infraC[(r + gI.o) * gI.w + c + gI.o]);
    }
    /** How far the closing raised a pixel of the code grid (at most rho counts): the extra reach of infrastructure codes there. */
    const lift = (i: number): number => (infraC[i] > infraU[i] ? Math.min(rho, infraC[i] - infraU[i]) : 0);

    // The codes, one per channel (snow: the paint id; infrastructure: the kind's INFRA_KINDS code), assigned independently:
    // among the shapes of the channel the drawing rule paints at the pixel centre if any, else those reaching it, the kind
    // on top, then the deepest inside, then the lowest code.
    const g = ID_GRID;
    const P = g.w * g.w;
    const channels = [new Candidates(P), new Candidates(P)];
    const reachOf = PAINT_ORDER.map((k) => idReachM(k, s));   // by rank
    const maxReach = Math.max(...reachOf) + rho;
    const thresholdOf = PAINT_ORDER.map((k) => paintThresholdM(k, s));   // by rank
    const d2 = new Float64Array(P);
    const inside = new Uint8Array(P);
    const ext = extent(g, x0, z0, s, maxReach);
    for (const fi of this.featureBuckets.query(ext.x0, ext.z0, ext.x1, ext.z1, this.featureSeen, this.stamp++)) {
      const f = this.features[fi];
      const reach = reachOf[f.rank] + (f.channel === 1 ? rho : 0);   // infrastructure: up to rho more where the closing filled
      const ch = channels[f.channel];
      // The window of pixels the feature may reach.
      const win = {
        c0: Math.max(-g.o, Math.ceil((f.x0 - reach - x0) / s - 0.5)), c1: Math.min(g.w - g.o - 1, Math.floor((f.x1 + reach - x0) / s - 0.5)),
        r0: Math.max(-g.o, Math.ceil((f.z0 - reach - z0) / s - 0.5)), r1: Math.min(g.w - g.o - 1, Math.floor((f.z1 + reach - z0) / s - 0.5)),
      };
      if (win.c0 > win.c1 || win.r0 > win.r1) continue;
      for (let r = win.r0; r <= win.r1; r++) {
        d2.fill(Infinity, (r + g.o) * g.w + win.c0 + g.o, (r + g.o) * g.w + win.c1 + g.o + 1);
        inside.fill(0, (r + g.o) * g.w + win.c0 + g.o, (r + g.o) * g.w + win.c1 + g.o + 1);
      }
      const radius = f.area ? SDF_RANGE_M : f.r + reach;
      for (let i = 0; i < f.segs.length; i += 4) splat(g, d2, f.segs[i], f.segs[i + 1], f.segs[i + 2], f.segs[i + 3], radius, x0, z0, s, win);
      if (f.area) fill(g, inside, f.poly!, x0, z0, s, win);
      for (let r = win.r0; r <= win.r1; r++) {
        for (let c = win.c0; c <= win.c1; c++) {
          const i = (r + g.o) * g.w + c + g.o;
          const d = Math.sqrt(d2[i]);
          let sd = f.area ? (inside[i] ? d : -d) : f.r - d;
          if (sd > SDF_RANGE_M) sd = SDF_RANGE_M;
          if (!(sd > -(reachOf[f.rank] + (f.channel === 1 ? lift(i) : 0)))) continue;
          if (f.channel === 0 && sd > 0 && cover && c >= -1 && c <= N - 2 && r >= -1 && r <= N - 2) cover(c, r, f.id, sd);
          // Paint drawn at the pixel centre (above the drawing threshold) before paint that only reaches it, then kind order.
          ch.add(i, f.value, sd, (sd > thresholdOf[f.rank] ? 0 : PAINT_ORDER.length) + f.rank);
        }
      }
    }
    const codes = channels.map((ch) => ch.resolve(g, thresholdOf));
    for (let r = -1; r <= N - 2; r++) {
      for (let c = -1; c <= N - 2; c++) {
        const i = (r + g.o) * g.w + c + g.o;
        const k = 4 * ((r + 1) * N + c + 1);
        out[k] = codes[0][i] & 255;
        out[k + 1] = (codes[0][i] >> 8) | (codes[1][i] << 4);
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
  const xs: number[] = [];
  for (let r = rs; r <= re; r++) {
    const z = z0 + (r + 0.5) * s;
    xs.length = 0;
    for (const ring of poly.rings) {
      const n = ring.length;
      for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
        const ax = ring[j], az = ring[j + 1], bx = ring[i], bz = ring[i + 1];
        if ((az > z) !== (bz > z)) xs.push(((bx - ax) * (z - az)) / (bz - az) + ax);
      }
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
