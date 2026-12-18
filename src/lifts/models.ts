/**
 * The lift models: pylons, stations, the magic carpet's belt and the funicular's track, chalets for the huts without a
 * building, and the carriers (large cabin, cabin, chair, T-bar, J-bar, platter, funicular car). Flat-shaded triangles, each vertex carrying its own face's normal; built
 * here as plain arrays, which liftView.ts puts into its meshes and liftMaterial.ts draws.
 *
 * Every model is made in its own frame: y up from the ground at its foot (0), z along the line (a pylon's or a
 * station's +z points along the lift, uphill at pylons, into the line at stations; a chalet's +z downhill; a carrier's
 * the way it moves), x across. Seen from above, local +x is the left of +z: a carrier's outside (the right of the way
 * it moves) is −x.
 *
 * Per vertex, besides position and normal:
 * - info (x part: a colour of PART; y sink: 1 on vertices at the foot, which go down by the instance's sink depth so the
 *   model reaches the ground as drawn; z snow: 1 where an upward face may carry snow; w pattern: PATTERN);
 * - uv, by pattern: lattice (across, y, half-width of the face there, 0), metres; windows (along the wall, height above
 *   the wall's foot 1 m under the ground, the wall's length, height where plaster gives way to timber); glass (along
 *   the side, height above the body's floor, the side's length, 0).
 *
 * Triangle counts stay within the brief's caps (MODEL_CAPS; models.test.ts checks them): pylon 28, large cabin 48,
 * cabin 40, chair 24, T-bar (J-bar, platter) 8, station 80, chalet 60; a funicular car, which the brief has no cap for,
 * is held to a large cabin's.
 */
import type { LiftType } from '../data/formats';
import { TRACK_HALF_GAUGE } from './cable';
import type { CarrierKind } from './carriers';

export const PART = {
  steel: 0, darkSteel: 1, concrete: 2, roofMetal: 3, interior: 4, timber: 5, plaster: 6, darkWood: 7, stone: 8, belt: 9,
  body: 10, glass: 11, seat: 12, lattice: 13,
} as const;
export const PATTERN = { none: 0, lattice: 1, windows: 2, glass: 3 } as const;

/** Triangle caps of the brief, per model. */
export const MODEL_CAPS = {
  pylon: 28, cabin_large: 48, cabin: 40, chair: 24, tbar: 8, jbar: 8, platter: 8, car: 48, station: 80, chalet: 60,
} as const;

export interface ModelData {
  position: Float32Array; normal: Float32Array; info: Float32Array; uv: Float32Array;
  triangles: number;
  /** Half its width across, m: what its fade measures (see liftView.ts). */
  width: number;
}

type V3 = readonly [number, number, number];
type UV = readonly [number, number, number, number];

interface Look { part: number; snow?: boolean; pattern?: number; uv?: (p: V3) => UV }

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Collects flat-shaded triangles. */
class Builder {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];
  private readonly inf: number[] = [];
  private readonly uvs: number[] = [];
  /** Vertices below this height sink with the instance (they are the model's foot). */
  constructor(private readonly sinkBelow = -0.5) {}

  get triangles(): number {
    return this.pos.length / 9;
  }

  /** A triangle, counter-clockwise seen from outside; facing `out` if given (the winding is turned to match). */
  tri(a: V3, b: V3, c: V3, look: Look, out?: V3): void {
    let n = cross(sub(b, a), sub(c, a));
    if (out && dot(n, out) < 0) {
      [b, c] = [c, b];
      n = [-n[0], -n[1], -n[2]];
    }
    const len = Math.hypot(n[0], n[1], n[2]) || 1;
    for (const p of [a, b, c]) {
      this.pos.push(p[0], p[1], p[2]);
      this.nor.push(n[0] / len, n[1] / len, n[2] / len);
      this.inf.push(look.part, p[1] < this.sinkBelow ? 1 : 0, look.snow ? 1 : 0, look.pattern ?? PATTERN.none);
      const uv = look.uv ? look.uv(p) : [0, 0, 0, 0];
      this.uvs.push(uv[0], uv[1], uv[2], uv[3]);
    }
  }

  /** A planar quad a b c d (in order round it), facing `out` if given. */
  quad(a: V3, b: V3, c: V3, d: V3, look: Look, out?: V3): void {
    this.tri(a, b, c, look, out);
    this.tri(a, c, d, look, out);
  }

  /**
   * Faces of the box [x0, x1] × [y0, y1] × [z0, z1], outward: any of '+x' '-x' '+y' '-y' '+z' '-z'.
   */
  box(x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, faces: string, look: Look | ((face: string) => Look)): void {
    const L = (f: string) => (typeof look === 'function' ? look(f) : look);
    if (faces.includes('+x')) this.quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], L('+x'), [1, 0, 0]);
    if (faces.includes('-x')) this.quad([x0, y0, z0], [x0, y1, z0], [x0, y1, z1], [x0, y0, z1], L('-x'), [-1, 0, 0]);
    if (faces.includes('+y')) this.quad([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], L('+y'), [0, 1, 0]);
    if (faces.includes('-y')) this.quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], L('-y'), [0, -1, 0]);
    if (faces.includes('+z')) this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], L('+z'), [0, 0, 1]);
    if (faces.includes('-z')) this.quad([x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], L('-z'), [0, 0, -1]);
  }

  /**
   * A closed beam along x from x0 to x1 of triangular section: a flat top at y1, depth d across (z), narrowing to an
   * edge at y0 under its middle; both ends closed. 8 triangles.
   */
  beam(x0: number, x1: number, y0: number, y1: number, d: number, look: Look): void {
    const h = d / 2;
    this.quad([x0, y1, -h], [x1, y1, -h], [x1, y1, h], [x0, y1, h], look, [0, 1, 0]);
    for (const zs of [1, -1]) this.quad([x0, y1, zs * h], [x1, y1, zs * h], [x1, y0, 0], [x0, y0, 0], look, [0, -h, zs * (y1 - y0)]);
    for (const [x, xs] of [[x0, -1], [x1, 1]] as const) this.tri([x, y1, -h], [x, y1, h], [x, y0, 0], look, [xs, 0, 0]);
  }

  /**
   * The sides of an n-sided tapering column round the vertical axis at (cx, cz), radius r0 at y0 and r1 at y1, outward.
   */
  column(cx: number, cz: number, y0: number, y1: number, r0: number, r1: number, n: number, look: Look, turn = 0): void {
    for (let k = 0; k < n; k++) {
      const a0 = turn + (2 * Math.PI * k) / n;
      const a1 = turn + (2 * Math.PI * (k + 1)) / n;
      const am = (a0 + a1) / 2;
      const p = (a: number, y: number, r: number): V3 => [cx + r * Math.cos(a), y, cz + r * Math.sin(a)];
      this.quad(p(a0, y0, r0), p(a1, y0, r0), p(a1, y1, r1), p(a0, y1, r1), look, [Math.cos(am), 0, Math.sin(am)]);
    }
  }

  /** A flat wheel (an octagonal disc of radius r and thickness t) round the vertical axis at (0, y, 0). */
  wheel(y: number, r: number, t: number, look: Look, sides = 8): void {
    const p = (k: number, yy: number): V3 => [r * Math.cos((2 * Math.PI * k) / sides), yy, r * Math.sin((2 * Math.PI * k) / sides)];
    for (let k = 1; k + 1 < sides; k++) {
      this.tri(p(0, y + t / 2), p(k, y + t / 2), p(k + 1, y + t / 2), look, [0, 1, 0]);
      this.tri(p(0, y - t / 2), p(k, y - t / 2), p(k + 1, y - t / 2), look, [0, -1, 0]);
    }
    this.column(0, 0, y - t / 2, y + t / 2, r, r, sides, look);
  }

  build(width: number): ModelData {
    return {
      position: new Float32Array(this.pos), normal: new Float32Array(this.nor), info: new Float32Array(this.inf),
      uv: new Float32Array(this.uvs), triangles: this.triangles, width,
    };
  }
}

// ---------------------------------------------------------------- pylons

/**
 * The pylon a lift type stands on: steel lattice towers for cable cars, tubes for the others; none for the belt and the
 * funicular (its track lies on the ground: trackModel).
 */
export type PylonStyle = 'lattice' | 'tube' | 'pole' | null;
export function pylonStyle(type: LiftType): PylonStyle {
  switch (type) {
    case 'cable_car': return 'lattice';
    case 'gondola': case 'mixed_lift': case 'chair_lift': return 'tube';
    case 'magic_carpet': case 'funicular': return null;
    default: return 'pole';
  }
}

/** Tube and pole pylons' sizes, m: column radius at the foot and the top, cross-arm, sheave trains under the cables. */
const TUBE = {
  gondola: { r0: 0.42, r1: 0.3, armH: 0.5, armD: 0.42, over: 0.35, shL: 3.8, shH: 0.5 },
  chair: { r0: 0.34, r1: 0.24, armH: 0.38, armD: 0.32, over: 0.3, shL: 2.6, shH: 0.42 },
  pole: { r0: 0.17, r1: 0.12, armH: 0.2, armD: 0.18, over: 0.2, shL: 1.3, shH: 0.26 },
};

/**
 * A pylon of height h (support top over its ground, where the cables rest on the sheaves), standing 1 m into the
 * ground: a tapering hexagonal tube (or a thin pole for drag lifts) carrying a cross-arm (a closed beam, deeper than the
 * tube, which ends inside it) with a sheave train under each cable; for cable cars a tapering square steel lattice
 * tower (both sides of each face drawn, the bracing cut out by the material) with a head frame (a closed beam) and a
 * saddle under each track. 28 triangles.
 */
export function pylonModel(type: LiftType, h: number): ModelData {
  const style = pylonStyle(type);
  const g = Math.max(TRACK_HALF_GAUGE[type], 0.3);
  const b = new Builder();
  const steel: Look = { part: PART.steel, snow: true };
  const dark: Look = { part: PART.darkSteel };
  if (style === 'lattice') {
    const wb = Math.max(1.6, 0.075 * h);
    const wt = Math.max(0.9, Math.min(1.3, 0.012 * h));
    const head = h - 0.6 - 1.0;
    const hw = (y: number) => wb + ((wt - wb) * (y + 1)) / (head + 1);
    // Each face: across the face (a) from its centre line, its height, and its half-width there.
    for (let f = 0; f < 4; f++) {
      const ang = (f * Math.PI) / 2;
      const c = Math.cos(ang);
      const s = Math.sin(ang);
      // Face normal (c, 0, s); across it (−s, 0, c).
      const at = (a: number, y: number): V3 => [c * hw(y) - s * a, y, s * hw(y) + c * a];
      const uv = (p: V3): UV => [-s * p[0] + c * p[2], p[1], hw(p[1]), 0];
      const look: Look = { part: PART.lattice, pattern: PATTERN.lattice, uv };
      const q = [at(-hw(-1), -1), at(hw(-1), -1), at(hw(head), head), at(-hw(head), head)] as const;
      b.quad(q[0], q[1], q[2], q[3], look, [c, 0, s]);
      b.quad(q[0], q[1], q[2], q[3], look, [-c, 0, -s]);
    }
    b.beam(-(g + 0.5), g + 0.5, head, head + 1.0, 1.4, steel);
    for (const side of [1, -1]) {
      const x = side * g;
      b.quad([x, head + 1.0, -2.6], [x, h - 0.05, -2.6], [x, h - 0.05, 2.6], [x, head + 1.0, 2.6], dark, [side, 0, 0]);
    }
    return b.build(0.5 * (wb + wt));
  }
  const d = style === 'pole' ? TUBE.pole : type === 'chair_lift' ? TUBE.chair : TUBE.gondola;
  const shTop = h - 0.05;
  const armTop = shTop - d.shH;
  const armBottom = armTop - d.armH;
  // The beam's top is wide enough to cover the tube's top, just under it.
  const beamD = Math.max(d.armD, 2 * d.r1 + 0.12);
  b.column(0, 0, -1, armTop - 0.04, d.r0 + (d.r1 - d.r0) * (-1 / h), d.r1, 6, steel, Math.PI / 6);
  b.beam(-(g + d.over), g + d.over, armBottom, armTop, beamD, steel);
  for (const x of [g, -g]) {
    for (const side of [1, -1]) {
      b.quad([x, armTop, -d.shL / 2], [x, shTop, -d.shL / 2], [x, shTop, d.shL / 2], [x, armTop, d.shL / 2], dark, [side, 0, 0]);
    }
  }
  return b.build(d.r0);
}

// ---------------------------------------------------------------- stations

/**
 * A station at the end of a lift whose cable arrives at height h, +z pointing into the line. Cable cars, gondolas,
 * mixed lifts and funiculars: a hall the cars enter through an opening at its front, dark inside, with the bull wheel
 * (of radius gauge) inside for circulating lifts; chairlifts: the bull wheel open under a canopy on its column, over a
 * boarding deck a chair's seat height under the cable, with the operator's hut beside it; drag lifts and rope tows: the
 * wheel on a post with a small hut; magic carpets: a drive housing at the end of the belt. At most 80 triangles.
 * `bare`: without the operator's hut (a building of the map beside the station is that), where the station has one; for
 * a hall, without the hall: the bare terminal, the bull wheel on its column under a canopy, or a shuttle's rope anchor
 * (a beam on two posts).
 */
export function stationModel(type: LiftType, h: number, bare = false): ModelData {
  const g = TRACK_HALF_GAUGE[type];
  const b = new Builder();
  const roof: Look = { part: PART.roofMetal, snow: true };
  const wall: Look = { part: PART.concrete };
  const inside: Look = { part: PART.interior };
  const dark: Look = { part: PART.darkSteel };
  const hut = (x: number, z0: number, w: number, d: number, hw: number) => {
    b.box(x - w / 2, x + w / 2, -1, hw, z0, z0 + d, '+x -x +z -z', wall);
    const rise = 0.35 * w;
    const o = 0.3;
    for (const side of [1, -1]) {
      const eave: V3 = [x + side * (w / 2 + o), hw - (o * rise) / (w / 2), 0];
      b.quad([eave[0], eave[1], z0 - o], [x, hw + rise, z0 - o], [x, hw + rise, z0 + d + o], [eave[0], eave[1], z0 + d + o], roof, [side, 1, 0]);
    }
    for (const [z, out] of [[z0, -1], [z0 + d, 1]] as const) b.tri([x - w / 2, hw, z], [x + w / 2, hw, z], [x, hw + rise, z], wall, [0, 0, out]);
  };
  switch (type) {
    case 'cable_car': case 'gondola': case 'mixed_lift': case 'funicular': {
      const shuttle = type === 'cable_car' || type === 'funicular';
      if (bare) {
        // The terminal: the ropes' anchor beam on two posts; or the wheel on its column under a canopy.
        if (shuttle) {
          for (const s of [1, -1]) b.box(s * (g + 0.5) - 0.25, s * (g + 0.5) + 0.25, -1, h + 0.6, -0.25, 0.25, '+x -x +z -z', dark);
          b.box(-(g + 0.75), g + 0.75, h - 0.3, h + 0.6, -0.4, 0.4, '+y -y +z -z', dark);
          // Its foot: a short concrete base under the frame, from post to post (the car docks over it).
          b.box(-(g + 1.1), g + 1.1, -1, 2, -0.9, 0.9, '+x -x +y +z -z', wall);
          return b.build(g + 1.1);
        }
        b.wheel(h, g + 0.15, 0.4, dark);
        b.column(0, 0, -1, h + 1.3, 0.45, 0.35, 6, { part: PART.steel });
        b.box(-(g + 1), g + 1, h + 1.3, h + 1.6, -(g + 1), 1, '+x -x +y -y +z -z', roof);
        return b.build(g + 1);
      }
      const halfW = shuttle ? g + 3.2 : g + 2.6;
      const z0 = shuttle ? -5.5 : -(g + 3.5);
      const z1 = shuttle ? 5.5 : 5;
      const wallTop = h + (shuttle ? 2.6 : 2.2);
      const ridge = wallTop + 0.3 * halfW;
      const opening = shuttle ? g + 2.6 : g + 1.9;
      const lintel = h + (shuttle ? 1.4 : 1.0);
      // Outside: back and side walls, the front round the opening, the gables.
      b.quad([-halfW, -1, z0], [halfW, -1, z0], [halfW, wallTop, z0], [-halfW, wallTop, z0], wall, [0, 0, -1]);
      for (const s of [1, -1]) b.quad([s * halfW, -1, z0], [s * halfW, -1, z1], [s * halfW, wallTop, z1], [s * halfW, wallTop, z0], wall, [s, 0, 0]);
      b.quad([-halfW, lintel, z1], [halfW, lintel, z1], [halfW, wallTop, z1], [-halfW, wallTop, z1], wall, [0, 0, 1]);
      for (const s of [1, -1]) {
        b.quad([s * opening, -1, z1], [s * halfW, -1, z1], [s * halfW, lintel, z1], [s * opening, lintel, z1], wall, [0, 0, 1]);
      }
      for (const [z, out] of [[z0, -1], [z1, 1]] as const) b.tri([-halfW, wallTop, z], [halfW, wallTop, z], [0, ridge, z], wall, [0, 0, out]);
      // The roof, overhanging by 0.6 m.
      for (const s of [1, -1]) {
        const ex = s * (halfW + 0.6);
        const ey = wallTop - 0.6 * (ridge - wallTop) / halfW;
        b.quad([ex, ey, z0 - 0.6], [0, ridge, z0 - 0.6], [0, ridge, z1 + 0.6], [ex, ey, z1 + 0.6], roof, [s, 1, 0]);
      }
      // Inside, seen through the opening: back wall, side walls, ceiling.
      b.quad([-halfW, -1, z0], [halfW, -1, z0], [halfW, wallTop, z0], [-halfW, wallTop, z0], inside, [0, 0, 1]);
      for (const s of [1, -1]) b.quad([s * halfW, -1, z0], [s * halfW, -1, z1], [s * halfW, wallTop, z1], [s * halfW, wallTop, z0], inside, [-s, 0, 0]);
      b.quad([-halfW, wallTop, z0], [halfW, wallTop, z0], [halfW, wallTop, z1], [-halfW, wallTop, z1], inside, [0, -1, 0]);
      if (!shuttle) b.wheel(h, g + 0.15, 0.4, dark);
      return b.build(halfW);
    }
    case 'chair_lift': {
      b.wheel(h, g + 0.1, 0.35, dark);
      b.column(0, 0, -1, h + 1.3, 0.45, 0.35, 6, { part: PART.steel });
      b.box(-(g + 1.8), g + 1.8, h + 1.3, h + 1.6, -(g + 1.8), 1.8, '+x -x +y -y +z -z', roof);
      // The boarding deck, under the seats.
      const deck = Math.max(0.3, h - 3.45);
      b.box(-(g + 1.7), g + 1.7, -1, deck, -(g + 1.5), 6, '+x -x +y +z -z', wall);
      if (!bare) hut(g + 4.2, -1.5, 2.6, 3, Math.max(deck, 0) + 2.6);
      return b.build(bare ? g + 1.8 : g + 4);
    }
    case 'magic_carpet': {
      b.box(-0.8, 0.8, -1, 1.0, -1.4, 0, '+x -x +y -z +z', { part: PART.darkSteel, snow: true });
      return b.build(1);
    }
    default: {
      // Drag lifts and rope tows.
      const r = Math.max(g, 0.4);
      b.wheel(h, r + 0.08, 0.25, dark, 6);
      b.column(0, 0, -1, h - 0.12, 0.22, 0.16, 6, { part: PART.steel });
      if (!bare) hut(r + 2.4, -1, 2.2, 2.2, 2.3);
      return b.build(bare ? r + 0.1 : r + 3);
    }
  }
}

/**
 * A magic carpet's belt along the ground from its foot (0, 0, 0) up the local +z axis to `length`: heights (y relative
 * to the foot) sampled every `step` m; a dark belt 0.9 m wide raised 0.35 m above them, with sides reaching 1.2 m into
 * the ground.
 */
export function beltModel(heights: number[], step: number): ModelData {
  const b = new Builder(Number.NEGATIVE_INFINITY);
  const look: Look = { part: PART.belt };
  const w = 0.45;
  for (let i = 0; i + 1 < heights.length; i++) {
    const z0 = i * step;
    const z1 = (i + 1) * step;
    const y0 = heights[i] + 0.35;
    const y1 = heights[i + 1] + 0.35;
    b.quad([-w, y0, z0], [w, y0, z0], [w, y1, z1], [-w, y1, z1], look, [0, 1, 0]);
    for (const s of [1, -1]) b.quad([s * w, y0 - 1.55, z0], [s * w, y1 - 1.55, z1], [s * w, y1, z1], [s * w, y0, z0], look, [s, 0, 0]);
  }
  return b.build(w);
}

/**
 * A funicular's track along the ground: points (x, y, z) relative to the model's origin, every few metres along the
 * line at the ground; a dark bed 2 × halfWidth wide on top of it at `raise` (the rail), with sides reaching 1.2 m into
 * the ground.
 */
export function trackModel(points: number[], halfWidth: number, raise: number): ModelData {
  const b = new Builder(Number.NEGATIVE_INFINITY);
  const look: Look = { part: PART.belt };
  const n = points.length / 3;
  // Across the line at each point: the right of the mean of the segments' headings there.
  const across: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const p = Math.max(i - 1, 0);
    const q = Math.min(i + 1, n - 1);
    const hx = points[3 * q] - points[3 * p];
    const hz = points[3 * q + 2] - points[3 * p + 2];
    const h = Math.hypot(hx, hz) || 1;
    across.push([-hz / h, hx / h]);
  }
  const at = (i: number, s: number, dy: number): V3 =>
    [points[3 * i] + s * halfWidth * across[i][0], points[3 * i + 1] + raise + dy, points[3 * i + 2] + s * halfWidth * across[i][1]];
  for (let i = 0; i + 1 < n; i++) {
    b.quad(at(i, -1, 0), at(i, 1, 0), at(i + 1, 1, 0), at(i + 1, -1, 0), look, [0, 1, 0]);
    for (const s of [1, -1]) {
      b.quad(at(i, s, -raise - 1.2), at(i + 1, s, -raise - 1.2), at(i + 1, s, 0), at(i, s, 0), look, [s * across[i][0], 0, s * across[i][1]]);
    }
  }
  return b.build(halfWidth);
}

// ---------------------------------------------------------------- chalets

export type HutKind = 'alpine_hut' | 'wilderness_hut' | 'restaurant' | 'cafe' | 'bar' | 'biergarten' | 'fast_food';

/** A chalet roof's pitch: rise per metre across (liftMaterial.ts keeps the gables' windows under it). */
export const CHALET_PITCH = Math.tan((24 * Math.PI) / 180);

/** Chalet sizes by kind, m: width across the ridge, depth along it, wall height, where the plaster gives way to timber. */
const CHALET: Record<HutKind, { w: number; d: number; hw: number; split: number; balcony: boolean }> = {
  wilderness_hut: { w: 5.5, d: 6.5, hw: 2.6, split: 0.9, balcony: false },
  alpine_hut: { w: 11, d: 14, hw: 5.6, split: 3.1, balcony: true },
  restaurant: { w: 13, d: 16, hw: 5.2, split: 3.0, balcony: true },
  cafe: { w: 8, d: 9.5, hw: 3.3, split: 1.6, balcony: false },
  bar: { w: 8, d: 9.5, hw: 3.3, split: 1.6, balcony: false },
  biergarten: { w: 8, d: 9.5, hw: 3.3, split: 1.6, balcony: false },
  fast_food: { w: 8, d: 9.5, hw: 3.3, split: 1.6, balcony: false },
};

/** A chalet's footprint, half-width across and half-depth along its ridge, m. */
export function chaletFootprint(kind: HutKind): { hx: number; hz: number } {
  const c = CHALET[kind];
  return { hx: c.w / 2 + 0.9, hz: c.d / 2 + 0.9 };
}

/**
 * A chalet: a stone plinth, walls plastered on the ground floor and timbered above (lit windows at night, as the
 * buildings' are), a low-pitched gable roof overhanging 0.9 m with snow on it, a chimney, and for huts and restaurants
 * a balcony on the downhill gable (+z). At most 60 triangles.
 */
export function chaletModel(kind: HutKind): ModelData {
  const c = CHALET[kind];
  const b = new Builder();
  const hx = c.w / 2;
  const hz = c.d / 2;
  const o = 0.9;
  const pitch = CHALET_PITCH;
  const ridge = c.hw + hx * pitch;
  const plinth = 0.6;
  const stone: Look = { part: PART.stone };
  b.box(-hx - 0.12, hx + 0.12, -1, plinth, -hz - 0.12, hz + 0.12, '+x -x +z -z', stone);
  // Walls and gables, with the windows' coordinates: along the wall from its left end seen from outside, height above
  // the wall's foot (1 m under the ground), the wall's length and the plaster's top; on a gable, all timber, instead the
  // eaves' height negated (the material keeps its windows under the rake).
  const walls: [V3, V3, V3][] = [[[hx, 0, hz], [hx, 0, -hz], [1, 0, 0]], [[-hx, 0, -hz], [-hx, 0, hz], [-1, 0, 0]],
    [[-hx, 0, hz], [hx, 0, hz], [0, 0, 1]], [[hx, 0, -hz], [-hx, 0, -hz], [0, 0, -1]]];
  for (const [a, e, out] of walls) {
    const len = Math.hypot(e[0] - a[0], e[2] - a[2]);
    const uv = (p: V3): UV => [Math.hypot(p[0] - a[0], p[2] - a[2]), p[1] + 1, len, c.split + 1];
    const look: Look = { part: PART.timber, pattern: PATTERN.windows, uv };
    b.quad([a[0], plinth, a[2]], [e[0], plinth, e[2]], [e[0], c.hw, e[2]], [a[0], c.hw, a[2]], look, out);
    const gable: Look = { ...look, uv: (p: V3): UV => [Math.hypot(p[0] - a[0], p[2] - a[2]), p[1] + 1, len, -(c.hw + 1)] };
    if (out[2] !== 0) b.tri([a[0], c.hw, a[2]], [e[0], c.hw, e[2]], [0, ridge, a[2]], gable, out);
  }
  // The roof: snowy top, timber underside, its edges.
  const roofTop: Look = { part: PART.darkWood, snow: true };
  const wood: Look = { part: PART.darkWood };
  const t = 0.3;
  const ey = c.hw - o * pitch;
  for (const s of [1, -1]) {
    const ex = s * (hx + o);
    b.quad([ex, ey + t, -hz - o], [0, ridge + t, -hz - o], [0, ridge + t, hz + o], [ex, ey + t, hz + o], roofTop, [s, 1, 0]);
    b.quad([ex, ey, -hz - o], [0, ridge, -hz - o], [0, ridge, hz + o], [ex, ey, hz + o], wood, [-s, -1, 0]);
    b.quad([ex, ey, -hz - o], [ex, ey + t, -hz - o], [ex, ey + t, hz + o], [ex, ey, hz + o], wood, [s, 0, 0]);
    for (const zs of [1, -1]) {
      const z = zs * (hz + o);
      b.quad([ex, ey, z], [0, ridge, z], [0, ridge + t, z], [ex, ey + t, z], wood, [0, 0, zs]);
    }
  }
  // A chimney through the roof, on the uphill half.
  const cx = hx * 0.35;
  const cz = -hz * 0.4;
  const cy0 = c.hw + (hx - cx) * pitch - 0.2;
  b.box(cx - 0.35, cx + 0.35, cy0, ridge + 1.0, cz - 0.35, cz + 0.35, '+x -x +y +z -z', { part: PART.stone, snow: true });
  if (c.balcony) {
    const by = c.split + 0.1;
    b.box(-hx + 0.6, hx - 0.6, by, by + 0.25, hz, hz + 1.5, '+x -x +y -y +z', { part: PART.darkWood, snow: true });
  }
  return b.build(hx);
}

// ---------------------------------------------------------------- carriers

/**
 * Outward offset of each carrier's hanger from the cable, m: it clears the sheaves and the cross-arms' ends. A drag
 * lift's pole hangs straight down from its grip on the rope.
 */
const HANG_OUT: Record<CarrierKind, number> = { cabin_large: 0.7, cabin: 0.45, chair: 0.45, tbar: 0, car: 0 };

/**
 * A carrier's model variants: large cabins and cabins by the lift's occupancy, chairs by seats; drag lifts' by the
 * lift's type (a T-bar for two, a J-bar or a platter for one); a funicular's car. The variant's name is the key liftView
 * uses.
 */
export function carrierVariant(kind: CarrierKind, occupancy: number | null, type: LiftType): string {
  const occ = occupancy ?? 0;
  switch (kind) {
    case 'cabin_large': return occ >= 80 ? 'cabin_large-L' : occ >= 30 ? 'cabin_large-M' : 'cabin_large-S';
    case 'cabin': return occ >= 12 ? 'cabin-L' : occ >= 8 ? 'cabin-M' : 'cabin-S';
    case 'chair': return `chair-${occ >= 8 ? 8 : occ >= 6 ? 6 : occ >= 4 ? 4 : occ === 3 ? 3 : occ === 2 ? 2 : 4}`;
    case 'car': return 'car';
    default: return type === 'platter' ? 'platter' : type === 'j-bar' ? 'jbar' : 'tbar';
  }
}

/** All carrier variants. */
export const CARRIER_VARIANTS = ['cabin_large-L', 'cabin_large-M', 'cabin_large-S', 'cabin-L', 'cabin-M', 'cabin-S',
  'chair-2', 'chair-3', 'chair-4', 'chair-6', 'chair-8', 'tbar', 'jbar', 'platter', 'car'] as const;

/** How far a model reaches from its origin in plan (x, z), m: a carrier is wholly within this of where it is. */
export function planRadius(m: ModelData): number {
  let r = 0;
  for (let k = 0; k < m.position.length; k += 3) r = Math.max(r, Math.hypot(m.position[k], m.position[k + 2]));
  return r;
}

/** A model's bounds in its own frame: x0, y0, z0, x1, y1, z1 (m). */
export function modelBounds(m: ModelData): Float32Array {
  const b = Float32Array.from([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  for (let k = 0; k < m.position.length; k += 3) {
    for (let c = 0; c < 3; c++) {
      b[c] = Math.min(b[c], m.position[k + c]);
      b[c + 3] = Math.max(b[c + 3], m.position[k + c]);
    }
  }
  return b;
}

/** A variant's kind (HANGER's key). */
export function variantKind(variant: string): CarrierKind {
  return variant === 'jbar' || variant === 'platter' ? 'tbar' : (variant.split('-')[0] as CarrierKind);
}

/** Body sizes of the cabins, m: width (across), length (along), body height. */
const CABIN_SIZE: Record<string, [number, number, number]> = {
  'cabin_large-L': [3.4, 7.2, 3.0], 'cabin_large-M': [2.8, 5.0, 2.7], 'cabin_large-S': [2.3, 3.4, 2.4],
  'cabin-L': [2.2, 2.8, 2.3], 'cabin-M': [2.0, 2.3, 2.2], 'cabin-S': [1.8, 1.9, 2.1],
};

/**
 * A carrier variant's model, its origin at the hanger's foot, HANGER of its kind below the cable it grips at (0, hanger,
 * 0); it moves along +z and hangs outward (−x).
 * - Cabins: a body with a glass band round it, a roof that narrows, a hanger, and a grip (large cabins: a carriage
 *   riding on the track rope, and a shallow keel). Cabins 40, large cabins 48 triangles at most.
 * - Chairs: seat, backrest, safety bar and footrest on a bent hanger; 24 at most.
 * - T-bars: a pole straight down from the rope and its bar across both ways, each two crossed quads; J-bars the same
 *   with the bar out to one side (outward); platters a pole with a disc at its foot, facing along the line. 8 each.
 * - Funicular cars (hanger 0): the origin is the middle of the floor on the rail; a chassis, a body with its glass band
 *   and a flat-topped roof. 28.
 */
export function carrierModel(variant: string, hanger: number): ModelData {
  const b = new Builder(Number.NEGATIVE_INFINITY);
  const dark: Look = { part: PART.darkSteel };
  if (variant === 'tbar' || variant === 'jbar' || variant === 'platter') {
    const x = -HANG_OUT.tbar;
    const r = 0.04;
    const foot = variant === 'platter' ? 0.2 : 0;
    b.quad([x - r, foot, 0], [x + r, foot, 0], [x + r, hanger, 0], [x - r, hanger, 0], dark);
    b.quad([x, foot, -r], [x, foot, r], [x, hanger, r], [x, hanger, -r], dark);
    if (variant === 'platter') {
      // A disc of radius 0.2 m (a hexagon), upright across the line.
      const p = (k: number): V3 => [x + 0.2 * Math.sin((k * Math.PI) / 3), 0.2 * Math.cos((k * Math.PI) / 3), 0];
      for (let k = 1; k < 5; k++) b.tri(p(0), p(k), p(k + 1), dark);
      return b.build(0.2);
    }
    // A T-bar's bar reaches 0.55 m both ways; a J-bar's 0.6 m outward (−x) only.
    const x0 = variant === 'jbar' ? x - 0.6 : x - 0.55;
    const x1 = variant === 'jbar' ? x : x + 0.55;
    b.quad([x0, -0.03, 0], [x1, -0.03, 0], [x1, 0.05, 0], [x0, 0.05, 0], dark);
    b.quad([x0, 0, -0.06], [x1, 0, -0.06], [x1, 0, 0.06], [x0, 0, 0.06], dark);
    return b.build(variant === 'jbar' ? 0.6 : 0.55);
  }
  if (variant === 'car') {
    const hx = 1.3;
    const hz = 4.5;
    const floor = 0.5;
    const top = 3.1;
    b.box(-hx + 0.15, hx - 0.15, 0, floor, -hz + 0.4, hz - 0.4, '+x -x -y +z -z', dark);
    const sides: [V3, V3, V3][] = [[[hx, 0, hz], [hx, 0, -hz], [1, 0, 0]], [[-hx, 0, -hz], [-hx, 0, hz], [-1, 0, 0]],
      [[-hx, 0, hz], [hx, 0, hz], [0, 0, 1]], [[hx, 0, -hz], [-hx, 0, -hz], [0, 0, -1]]];
    for (const [a, e, out] of sides) {
      const len = Math.hypot(e[0] - a[0], e[2] - a[2]);
      const uv = (p: V3): UV => [Math.hypot(p[0] - a[0], p[2] - a[2]), p[1] - floor, len, top - floor];
      b.quad([a[0], floor, a[2]], [e[0], floor, e[2]], [e[0], top, e[2]], [a[0], top, a[2]], { part: PART.body, pattern: PATTERN.glass, uv }, out);
    }
    const roof: Look = { part: PART.body, snow: true };
    const rx = hx - 0.35;
    const ry = top + 0.3;
    b.quad([hx, top, hz], [hx, top, -hz], [rx, ry, -hz], [rx, ry, hz], roof, [1, 1, 0]);
    b.quad([-hx, top, -hz], [-hx, top, hz], [-rx, ry, hz], [-rx, ry, -hz], roof, [-1, 1, 0]);
    b.quad([-rx, ry, -hz], [rx, ry, -hz], [rx, ry, hz], [-rx, ry, hz], roof, [0, 1, 0]);
    for (const zs of [1, -1]) b.quad([-hx, top, zs * hz], [hx, top, zs * hz], [rx, ry, zs * hz], [-rx, ry, zs * hz], roof, [0, 0, zs]);
    return b.build(hz);
  }
  if (variant.startsWith('chair')) {
    const seats = Number(variant.split('-')[1]);
    const x = -HANG_OUT.chair;
    const hw = 0.29 * seats;
    const seat: Look = { part: PART.seat };
    const frame: Look = { part: PART.darkSteel };
    // Seat: a slab from the back (z −0.15) to the front edge (z 0.4), 0.12 thick: top, underside and front edge.
    b.quad([x - hw, 0, -0.15], [x + hw, 0, -0.15], [x + hw, 0, 0.4], [x - hw, 0, 0.4], seat, [0, 1, 0]);
    b.quad([x - hw, -0.12, -0.15], [x + hw, -0.12, -0.15], [x + hw, -0.12, 0.4], [x - hw, -0.12, 0.4], frame, [0, -1, 0]);
    b.quad([x - hw, -0.12, 0.4], [x + hw, -0.12, 0.4], [x + hw, 0, 0.4], [x - hw, 0, 0.4], seat, [0, 0, 1]);
    // Backrest, leaning back.
    b.quad([x - hw, 0.02, -0.15], [x + hw, 0.02, -0.15], [x + hw, 0.75, -0.3], [x - hw, 0.75, -0.3], seat, [0, 0.2, 1]);
    // Safety bar, up over the riders, and the footrest under the front.
    b.quad([x - hw, 0.62, 0.55], [x + hw, 0.62, 0.55], [x + hw, 0.68, 0.55], [x - hw, 0.68, 0.55], frame, [0, 0, 1]);
    b.quad([x - hw, -0.45, 0.55], [x + hw, -0.45, 0.55], [x + hw, -0.45, 0.75], [x - hw, -0.45, 0.75], frame, [0, 1, 0]);
    // Hanger: up from the backrest's top, over to the grip on the cable.
    b.column(x, -0.3, 0.75, hanger + 0.08, 0.045, 0.045, 3, frame);
    b.quad([x, hanger + 0.02, -0.06], [0.05, hanger + 0.02, -0.06], [0.05, hanger + 0.14, 0.06], [x, hanger + 0.14, 0.06], frame);
    return b.build(hw);
  }
  const [w, l, bh] = CABIN_SIZE[variant];
  const large = variant.startsWith('cabin_large');
  const x = -(large ? HANG_OUT.cabin_large : HANG_OUT.cabin);
  const hx = w / 2;
  const hz = l / 2;
  const floor = -bh;
  const body: Look = { part: PART.body };
  // Body sides with the glass band (pattern glass): coordinates along the side and up from the floor.
  const sides: [V3, V3, V3][] = [[[x + hx, 0, hz], [x + hx, 0, -hz], [1, 0, 0]], [[x - hx, 0, -hz], [x - hx, 0, hz], [-1, 0, 0]],
    [[x - hx, 0, hz], [x + hx, 0, hz], [0, 0, 1]], [[x + hx, 0, -hz], [x - hx, 0, -hz], [0, 0, -1]]];
  for (const [a, e, out] of sides) {
    const len = Math.hypot(e[0] - a[0], e[2] - a[2]);
    const uv = (p: V3): UV => [Math.hypot(p[0] - a[0], p[2] - a[2]), p[1] - floor, len, bh];
    b.quad([a[0], floor, a[2]], [e[0], floor, e[2]], [e[0], 0, e[2]], [a[0], 0, a[2]], { part: PART.body, pattern: PATTERN.glass, uv }, out);
  }
  // Floor: a shallow keel under large cabins, flat under the others.
  if (large) {
    const k = floor - 0.45;
    for (const s of [1, -1]) b.quad([x + s * hx, floor, -hz], [x, k, -hz + 0.6], [x, k, hz - 0.6], [x + s * hx, floor, hz], body, [s, -1, 0]);
    for (const zs of [1, -1]) b.tri([x - hx, floor, zs * hz], [x + hx, floor, zs * hz], [x, k, zs * (hz - 0.6)], body, [0, -0.3, zs]);
  } else {
    b.quad([x - hx, floor, -hz], [x + hx, floor, -hz], [x + hx, floor, hz], [x - hx, floor, hz], body, [0, -1, 0]);
  }
  // Roof: narrowing to a flat top.
  const rx = hx * 0.7;
  const rz = hz * 0.8;
  const top = large ? 0.45 : 0.35;
  const roof: Look = { part: PART.body, snow: true };
  b.quad([x + hx, 0, hz], [x + hx, 0, -hz], [x + rx, top, -rz], [x + rx, top, rz], roof, [1, 1, 0]);
  b.quad([x - hx, 0, -hz], [x - hx, 0, hz], [x - rx, top, rz], [x - rx, top, -rz], roof, [-1, 1, 0]);
  b.quad([x - hx, 0, hz], [x + hx, 0, hz], [x + rx, top, rz], [x - rx, top, rz], roof, [0, 1, 1]);
  b.quad([x + hx, 0, -hz], [x - hx, 0, -hz], [x - rx, top, -rz], [x + rx, top, -rz], roof, [0, 1, -1]);
  b.quad([x - rx, top, -rz], [x + rx, top, -rz], [x + rx, top, rz], [x - rx, top, rz], roof, [0, 1, 0]);
  // Hanger from the roof to the grip, and the grip (large cabins: a carriage on the track rope).
  b.column(x, 0, top, hanger + 0.1, large ? 0.12 : 0.07, large ? 0.1 : 0.06, 3, dark);
  if (large) b.box(x - 0.15, 0.3, hanger - 0.1, hanger + 0.7, -1.6, 1.6, '+x -x +y -y +z -z', dark);
  else b.box(x - 0.1, 0.12, hanger - 0.05, hanger + 0.3, -0.25, 0.25, '+x -x +y -y +z -z', dark);
  return b.build(Math.max(hx, hz));
}
