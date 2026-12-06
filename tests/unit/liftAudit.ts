import { existsSync, readFileSync } from 'node:fs';
import { CHUNK_SIZE, type BuildingIndex, type Lift, type MapFeatures, type MapMeta } from '../../src/data/formats';
import { parseBuildingChunk } from '../../src/data/load';
import { Heightfield } from '../../src/geo/heightfield';
import { cableLine, cableTop, spanOf, supportAxis, TRACK_HALF_GAUGE } from '../../src/lifts/cable';
import { forEachCarrier, HANGER, shuttlePeriod, shuttles, SPACING, SPEED, type CarrierKind } from '../../src/lifts/carriers';
import { carrierModel, carrierVariant, stationModel, type ModelData } from '../../src/lifts/models';
import { boxesOf, cableRuns, CROWD_M, crowded, housesOf, neighboursOf, type HouseShape, type StationFit } from '../../src/lifts/stations';
import { drawnTerrain } from './drawnTerrain';

// An audit of every lift on the real map as drawn: how each station meets its building (what the drawn ropes, station
// models and carriers do there), how near the ground its ropes and carriers come along the whole line, and how much its
// rope breaks at every support. It reads the drawn lift and its stations' fits from `impl` (the view's pipeline), and
// whether a carrier is hidden and which station model is drawn, as the view decides them. Everything it measures, it
// measures on its own:
// - A building's volume is the solid its triangles close (they face out): a point is in it where, of the triangles over
//   it in plan and above it, more face up than down. Its underside counts: under a cantilever is open air.
// - The ground is the terrain's logic grid (what the app gives the lifts as the ground), and at a support its own height
//   from the map (the supports' 1 m values). The terrain as drawn close up (drawnTerrain.ts, from the finest tiles) is
//   measured beside it: under the carriers, and under the station models.
// - The map's edge cuts a lift where an end support stands on the map's boundary (within EDGE_M): that end is no
//   station. A lift is drawn only where its station models keep within the limits (AUDIT_LIMITS: height over the type's
//   default, a bare terminal's height); the view leaves out one that cannot, and the audit lists it.

/** The view's pipeline: the lift as drawn and its stations' fits; how it hides carriers and picks station models. */
export interface AuditImpl {
  drawn(lift: Lift, houses: (HouseShape | null)[], ground: (x: number, z: number) => number,
    carriers: { kind: CarrierKind; hanger: number; box: ArrayLike<number> }[], others: HouseShape[][], meta: MapMeta): { lift: Lift; fits: StationFit[] };
  hidden(fits: StationFit[], x: number, y: number, z: number, yaw: number, model: ModelData): boolean;
  model(lift: Lift, end: 0 | 1, fit: StationFit, matched: boolean, crowded: boolean): 'full' | 'bare' | null;
  /** Why the view leaves the lift out for a station model of this height (null: it draws it). */
  limits(type: Lift['type'], h: number, model: 'full' | 'bare'): string | null;
}

export interface AuditRow {
  station: string; lift: string; liftId: string; type: string; end: 'bot' | 'top';
  cls: 'inside' | 'beside' | 'none';
  /** How far the drawn station point is from the map's, m. */
  moved: number;
  /** The turn the fitting makes at the support before the station (drawn last span against the one to the map's
   *  station point), degrees. */
  turn: number;
  /** The largest bend between neighbouring pieces of rope from that support to the rope's end (not round a wheel), °. */
  bend: number;
  /** Per rope end here: the angle between its last piece and the rope a metre on (the end's change of slope), °. */
  kinks: number[];
  /** The largest angle between neighbouring pieces of the whole, uncut rope over the same span (its sag drawn in
   *  straight pieces), °: an end's change of slope is what its kink adds to that. */
  natural: number;
  /** What the ropes do here: 'wall' (end in the building), 'wheel' (round the bull wheel), 'open' (end in the air). */
  ends: string[];
  model: 'full' | 'bare' | null;
  /** Its building stands over the station's point (beside it, with no model: it houses the wheel). */
  housed: boolean;
  /** The station model's box meets a building of the map. */
  modelHits: boolean;
  /** Carriers (over all times sampled) hidden while clear of every building, and how high over the building's top. */
  hiddenClear: number; hiddenClearOver: number[];
  /** Carriers drawn while in a building. */
  shownInside: number;
  /** Rope pieces crossing the track near an open end. */
  chords: number;
  /** Rope points in a building away from a rope end (over half a metre). */
  ropeInside: number;
  /** The rope's break at the support next to the station (pieces either side of it, as drawn), °; NaN with none. */
  supportBend: number;
  /** Over the half of the line nearer this end: the lowest drawn carrier's lowest point over the ground (and where, m
   *  from the station), and the rope's lowest point over the ground, m. */
  carrierLow: number; carrierLowAt: number; ropeLow: number;
  /** How far that carrier comes nearer the ground than the rule's room (GROUND_ROOM), m (≤ 0: it keeps it). */
  carrierShort: number;
  /** The kind of carrier that came lowest ('' with none). */
  carrierKind: string;
  /** Over the drawn terrain: the lowest drawn carrier's lowest point, away from where they are boarded and there, m. */
  drawnLow: number; drawnLowBoarding: number;
  /** The map's edge cuts the lift here (the audit's own reading), and the view takes it so (its fit). */
  clipped: boolean; fitClipped: boolean;
  /** The lift is drawn (else why not, as the view says). */
  shown: boolean; why: string;
  /** The station model's height (its cable over its ground), m, and that over its type's default height. */
  modelH: number; stretch: number;
  /** Under the station model's box, the drawn terrain's highest point over its ground and lowest under it, m. */
  sunk: number; hang: number;
  /** Carriers drawn past the map's edge (their middle over a metre beyond it); rope points past it (half a metre). */
  pastEdge: number; ropePast: number;
}

/** A support's rope break as drawn: the largest angle between the pieces of rope either side of its top. */
export interface BendRow {
  lift: string; liftId: string; type: string; support: number; last: number;
  /** The break, °; the turn of the line in plan there (the map's corner), °. */
  bend: number; plan: number;
  /** Its height is the map's own (not the bake's default), and so is the station's next to it. */
  mapHeight: boolean;
  /** The drawn rope runs through the support's top (on each cable). */
  onTop: boolean;
  /** The lift is drawn. */
  shown: boolean;
}

// --------------------------------------------------------------------------- buildings

/** A building's volume: its triangles with a footprint, each one's facing (+1 up, −1 down), on a 2 m grid in plan. */
interface Vol { faces: number[][]; sign: number[]; cells: number[][]; nx: number; nz: number; x0: number; z0: number; x1: number; z1: number; top: number }

const CELL = 2;

function volume(h: HouseShape): Vol {
  const faces: number[][] = [];
  const sign: number[] = [];
  const t = h.tris;
  for (let k = 0; k < t.length; k += 9) {
    // Twice the signed plan area; the normal's y is minus that (x east, z south, counter-clockwise seen from outside).
    const a2 = (t[k + 3] - t[k]) * (t[k + 8] - t[k + 2]) - (t[k + 6] - t[k]) * (t[k + 5] - t[k + 2]);
    if (Math.abs(a2) <= 2e-4) continue;
    faces.push(Array.from(t.subarray(k, k + 9)));
    sign.push(a2 < 0 ? 1 : -1);
  }
  const [x0, z0, x1, z1] = h.box;
  const nx = Math.max(1, Math.ceil((x1 - x0) / CELL));
  const nz = Math.max(1, Math.ceil((z1 - z0) / CELL));
  const cells: number[][] = Array.from({ length: nx * nz }, () => []);
  const cell = (x: number, n: number, o: number) => Math.min(n - 1, Math.max(0, Math.floor((x - o) / CELL)));
  faces.forEach((r, i) => {
    const ia = cell(Math.min(r[0], r[3], r[6]), nx, x0);
    const ib = cell(Math.max(r[0], r[3], r[6]), nx, x0);
    const ka = cell(Math.min(r[2], r[5], r[8]), nz, z0);
    const kb = cell(Math.max(r[2], r[5], r[8]), nz, z0);
    for (let a = ia; a <= ib; a++) for (let b = ka; b <= kb; b++) cells[b * nx + a].push(i);
  });
  return { faces, sign, cells, nx, nz, x0, z0, x1, z1, top: h.topY };
}

/** The faces over (x, z): their heights there and facings, highest first. */
function crossings(v: Vol, x: number, z: number): [number, number][] {
  if (x < v.x0 - 1e-6 || x > v.x1 + 1e-6 || z < v.z0 - 1e-6 || z > v.z1 + 1e-6) return [];
  const i = Math.min(v.nx - 1, Math.max(0, Math.floor((x - v.x0) / CELL)));
  const k = Math.min(v.nz - 1, Math.max(0, Math.floor((z - v.z0) / CELL)));
  const out: [number, number][] = [];
  for (const n of v.cells[k * v.nx + i]) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = v.faces[n];
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (Math.abs(d) < 1e-12) continue;
    const l0 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
    const l1 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    const l2 = 1 - l0 - l1;
    if (l0 < -1e-9 || l1 < -1e-9 || l2 < -1e-9) continue;
    out.push([l0 * ay + l1 * by + l2 * cy, v.sign[n]]);
  }
  return out.sort((p, q) => q[0] - p[0]);
}

/** The stretches of height at (x, z) in the building, top down: [hi, lo] pairs (lo −∞ where open underneath). */
function column(v: Vol, x: number, z: number): number[] {
  const out: number[] = [];
  let w = 0;
  for (const [y, s] of crossings(v, x, z)) {
    const was = w > 0;
    w += s;
    if (was !== w > 0) out.push(y);
  }
  if (out.length % 2 === 1) out.push(-Infinity);
  return out;
}

const inside = (v: Vol, x: number, y: number, z: number) => {
  const c = column(v, x, z);
  for (let k = 0; k + 1 < c.length; k += 2) if (y < c[k] && y > c[k + 1]) return true;
  return false;
};

/** The building's roof over (x, z) (its highest point there): −∞ off its footprint. */
function roof(v: Vol, x: number, z: number): number {
  const c = column(v, x, z);
  return c.length ? c[0] : -Infinity;
}

/** A model's bounds in its own frame: x0, y0, z0, x1, y1, z1. */
function bounds(m: ModelData): number[] {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let k = 0; k < m.position.length; k += 3) {
    for (let c = 0; c < 3; c++) {
      b[c] = Math.min(b[c], m.position[k + c]);
      b[c + 3] = Math.max(b[c + 3], m.position[k + c]);
    }
  }
  return b;
}

/**
 * Whether a model's box (bounds, grown by `grow` m every way: negative shrinks it), placed at (x, y, z) turned by yaw
 * as three.js turns it (makeRotationY), meets the building: at some point of its plan, on a `step` m grid, a stretch
 * of the building's column overlaps the box's heights.
 */
function boxIn(v: Vol, b: number[], x: number, y: number, z: number, yaw: number, grow: number, step: number): boolean {
  const y0 = y + b[1] - grow;
  const y1 = y + b[4] + grow;
  if (y0 >= v.top || y1 <= y0) return false;
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const x0 = b[0] - grow, x1 = b[3] + grow, z0 = b[2] - grow, z1 = b[5] + grow;
  if (x1 < x0 || z1 < z0) return false;
  const r = Math.hypot(Math.max(-x0, x1), Math.max(-z0, z1));
  if (x + r < v.x0 || x - r > v.x1 || z + r < v.z0 || z - r > v.z1) return false;
  const nx = Math.max(1, Math.ceil((x1 - x0) / step));
  const nz = Math.max(1, Math.ceil((z1 - z0) / step));
  for (let i = 0; i <= nx; i++) {
    for (let k = 0; k <= nz; k++) {
      const lx = x0 + ((x1 - x0) * i) / nx;
      const lz = z0 + ((z1 - z0) * k) / nz;
      const col = column(v, x + lx * c + lz * s, z - lx * s + lz * c);
      for (let j = 0; j + 1 < col.length; j += 2) if (col[j] > y0 && col[j + 1] < y1) return true;
    }
  }
  return false;
}

// --------------------------------------------------------------------------- geometry

const DEG = 180 / Math.PI;

function angle(a: number[], b: number[]): number {
  const la = Math.hypot(a[0], a[1], a[2]);
  const lb = Math.hypot(b[0], b[1], b[2]);
  if (la < 1e-9 || lb < 1e-9) return 0;
  return Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb)))) * DEG;
}

const pt = (p: number[], i: number) => [p[3 * i], p[3 * i + 1], p[3 * i + 2]];
const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

// --------------------------------------------------------------------------- the map

/** The map's data, or null where it is not baked into public/data. */
export function realMap(): {
  features: MapFeatures; index: BuildingIndex; meta: MapMeta; logic: Uint16Array; ground(x: number, z: number): number;
  chunk(key: string): ReturnType<typeof parseBuildingChunk>;
} | null {
  const url = (p: string) => new URL(`../../public/data/${p}`, import.meta.url);
  for (const p of ['features.json', 'buildings/index.json', 'map.json', 'terrain/logic.bin']) if (!existsSync(url(p))) return null;
  const cache = new Map<string, ReturnType<typeof parseBuildingChunk>>();
  const meta = JSON.parse(readFileSync(url('map.json'), 'utf8')) as MapMeta;
  const bytes = readFileSync(url('terrain/logic.bin'));
  const logic = new Uint16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
  const hf = new Heightfield(meta, logic);
  return {
    logic,
    features: JSON.parse(readFileSync(url('features.json'), 'utf8')) as MapFeatures,
    index: JSON.parse(readFileSync(url('buildings/index.json'), 'utf8')) as BuildingIndex,
    meta,
    ground: (x, z) => hf.heightAt(x, z),
    chunk(key: string) {
      let c = cache.get(key);
      if (!c) {
        const b = readFileSync(url(`buildings/${key}.bin`));
        cache.set(key, (c = parseBuildingChunk(key, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))));
      }
      return c;
    },
  };
}

/** The lift's carrier variants by kind, as the view picks them. */
function variantsOf(lift: Lift): Map<CarrierKind, string> {
  const kinds = new Set<CarrierKind>();
  forEachCarrier(lift, 0, (_i, _x, _y, _z, _yaw, k) => kinds.add(k));
  return new Map([...kinds].map((k) => [k, carrierVariant(k, lift.occupancy, lift.type)]));
}

/**
 * The room the rule keeps under a drawn carrier's lowest point over the logic grid, m: a cabin's floor or a chair's
 * seat, along the line (1 m, and 1 m more for the terrain as drawn, which stands higher than the logic grid in places)
 * and, within BOARDING_M of a station (its point, or where its rope ends in its building), where they come down to be
 * boarded; a drag lift's bar along the line 1 m (for the drawn terrain), at a station down to the ground, never into
 * it. A funicular's car stands on its rail. Over the drawn terrain itself, no carrier comes into it along the line.
 */
export const GROUND_ROOM: Record<CarrierKind, number> = { cabin_large: 1, cabin: 1, chair: 1, tbar: 0, car: -Infinity };
export const BOARDING_ROOM: Record<CarrierKind, number> = { cabin_large: 0.3, cabin: 0.3, chair: 0.3, tbar: 0, car: -Infinity };
export const BOARDING_M = 8;

/** Whether the lift's line is a rope in the air (not a funicular's rail, nor a carpet on the ground). */
const roped = (lift: Lift) => lift.type !== 'funicular' && lift.type !== 'magic_carpet';

/** Audits every lift on the map: each station's row (both ends of every lift), and every support's break. */
export function auditLifts(map: NonNullable<ReturnType<typeof realMap>>, impl: AuditImpl): { rows: AuditRow[]; bends: BendRow[] } {
  const { features, index, meta, ground } = map;
  const models = new Map<string, { m: ModelData; b: number[] }>();
  const carrier = (v: string, k: CarrierKind) => {
    let m = models.get(v);
    if (!m) {
      const model = carrierModel(v, HANGER[k]);
      models.set(v, (m = { m: model, b: bounds(model) }));
    }
    return m;
  };
  // Every building in the chunks round a station (for its model), and their bounds (crowded).
  const ox = -(meta.W * meta.mPerPx) / 2;
  const oz = -(meta.H * meta.mPerPx) / 2;
  const have = new Set(index.chunks.map((c) => c.key));
  const around = new Map<string, { vols: Vol[]; boxes: Float32Array }>();
  const near = (x: number, z: number, r: number) => {
    const out: { vols: Vol[]; boxes: Float32Array }[] = [];
    for (let tx = Math.floor((x - r - ox) / CHUNK_SIZE); tx <= Math.floor((x + r - ox) / CHUNK_SIZE); tx++) {
      for (let tz = Math.floor((z - r - oz) / CHUNK_SIZE); tz <= Math.floor((z + r - oz) / CHUNK_SIZE); tz++) {
        const key = `${tx}_${tz}`;
        if (!have.has(key)) continue;
        let a = around.get(key);
        if (!a) {
          const c = map.chunk(key);
          const all = new Set<number>();
          for (let v = 0; v < c.near.building.length; v++) all.add(c.near.building[v]);
          around.set(key, (a = { vols: [...housesOf(c.near, all).values()].map(volume), boxes: boxesOf(c.near) }));
        }
        out.push(a);
      }
    }
    return out;
  };

  // The map's boundary, and the terrain as drawn.
  const hx = (meta.W * meta.mPerPx) / 2;
  const hz = (meta.H * meta.mPerPx) / 2;
  /** How far (x, z) is past the map's edge, m (negative: inside it). */
  const beyond = (x: number, z: number) => Math.max(Math.abs(x) - hx, Math.abs(z) - hz);
  const seen = drawnTerrain(meta, ground) ?? ground;

  const rows: AuditRow[] = [];
  const bends: BendRow[] = [];
  for (const lift of features.lifts) {
    const variants = variantsOf(lift);
    const houses = lift.stationIds.map((id) => {
      const m = index.matches[id];
      return m ? housesOf(map.chunk(m.chunk).near, [m.index]).get(m.index) ?? null : null;
    });
    const shapes = [...variants].map(([k, v]) => ({ kind: k, hanger: HANGER[k], box: carrier(v, k).b }));
    // The other buildings near each matched station (the view's NEIGHBOUR_M).
    const others = lift.stationIds.map((id, end) => {
      const m = index.matches[id];
      const s = lift.supports[end === 0 ? 0 : lift.supports.length - 1];
      return m ? neighboursOf(map.chunk(m.chunk).near, m.index, s.x, s.z, 60) : [];
    });
    const { lift: drawn, fits } = impl.drawn(lift, houses, ground, shapes, others, meta);
    const runs = cableRuns(drawn, fits);
    const vols = houses.map((h) => (h ? volume(h) : null));
    const last = lift.supports.length - 1;
    // The ends the map's edge cuts: an end support on its boundary.
    const cut = [0, last].map((i) => beyond(lift.supports[i].x, lift.supports[i].z) > -EDGE_M);
    // The station models the view draws, and whether it draws the lift at all.
    const models = ([0, 1] as const).map((end) => {
      const i = end === 0 ? 0 : last;
      const sm = lift.supports[i];
      const matched = index.matches[lift.stationIds[end]] !== undefined;
      let crowdedHere = false;
      if (!matched) {
        const a = near(sm.x, sm.z, CROWD_M.chalet + 20 + 100);
        const h = Math.max(1, sm.topY - sm.groundY);
        crowdedHere = a.some((x) => crowded(sm.x, sm.z, stationModel(lift.type, h).width, x.boxes, CROWD_M.station));
      }
      return impl.model(drawn, end, fits[end], matched, crowdedHere);
    });
    const whys = models.map((m, end) => {
      const sd = drawn.supports[end === 0 ? 0 : last];
      return m ? impl.limits(lift.type, sd.topY - sd.groundY, m) : null;
    });
    const why = whys.map((w, end) => (w ? `${end === 0 ? 'bottom' : 'top'} station: ${w}` : '')).filter(Boolean).join('; ');
    const shown = why === '';
    const g = TRACK_HALF_GAUGE[lift.type];
    // The nearer station of a point.
    const endOf = (x: number, z: number) => {
      const d = (i: number) => Math.hypot(x - drawn.supports[i].x, z - drawn.supports[i].z);
      return d(0) <= d(last) ? 0 : 1;
    };
    // The ground: the logic grid, and at a support (within a metre) its own height from the map.
    const groundAt = (x: number, z: number) => {
      let y = ground(x, z);
      for (const s of drawn.supports) if (Math.abs(s.x - x) < 1 && Math.abs(s.z - z) < 1 && Math.hypot(s.x - x, s.z - z) < 1) y = Math.max(y, s.groundY);
      return y;
    };

    // Where the carriers are boarded: round each rope end in a building, and each station point without one.
    const anchors: number[][] = [];
    for (const r of runs) {
      if (r.closed) continue;
      const n = r.points.length / 3;
      for (const k of [0, n - 1]) {
        const e = pt(r.points, k);
        if (vols.some((v) => v && inside(v, e[0], e[1], e[2]))) anchors.push(e);
      }
    }
    for (const i of [0, last]) {
      const s = drawn.supports[i];
      // Not at an end the map's edge cuts: no station there.
      if (cut[i === 0 ? 0 : 1]) continue;
      if (!anchors.some((a) => Math.hypot(a[0] - s.x, a[2] - s.z) < 60)) anchors.push([s.x, s.topY, s.z]);
    }
    const boarding = (x: number, z: number) => anchors.some((a) => Math.hypot(a[0] - x, a[2] - z) < BOARDING_M);
    // Carriers over a whole loop (or a whole shuttle period): hidden while clear of the buildings, drawn while in one;
    // and, drawn, how near the ground they come (their box's lowest point over the ground under its corners and middle).
    const hiddenClear = [0, 0];
    const over: number[][] = [[], []];
    const shownInside = [0, 0];
    const low = [Infinity, Infinity];
    const lowClear = [Infinity, Infinity];
    const lowAt = [NaN, NaN];
    const lowKind = ['', ''];
    const drawnLow = [Infinity, Infinity];
    const drawnLowBoarding = [Infinity, Infinity];
    const pastEdge = [0, 0];
    if (variants.size > 0) {
      const fine = vols.some((v) => v);
      const dt = shuttles(lift) ? (fine ? 0.1 : 0.5) : (fine ? 0.2 : 1) / SPEED[lift.type];
      const until = shuttles(lift) ? shuttlePeriod(lift) : SPACING[lift.type] / SPEED[lift.type];
      for (let t = 0; t < until; t += dt) {
        forEachCarrier(drawn, t, (_i, x, y, z, yaw, k) => {
          const { m, b } = carrier(variants.get(k)!, k);
          const hid = impl.hidden(fits, x, y, z, yaw, m);
          const end = endOf(x, z);
          if (hid) {
            // At (or past) the map's edge where it cuts the lift: its middle within the gauge and a metre of it.
            if (cut[end] && beyond(x, z) > -(g + 1)) return;
            // Clear: not even its box grown by 0.15 m meets a building.
            if (vols.every((v) => !v || !boxIn(v, b, x, y, z, yaw, 0.15, 0.1))) {
              hiddenClear[end]++;
              const h = houses[end] ?? houses[1 - end]!;
              if (over[end].length < 6) over[end].push(Math.round((y + b[1] - h.topY) * 10) / 10);
            }
            return;
          }
          if (vols.some((v) => v && boxIn(v, b, x, y, z, yaw, -0.15, 0.1))) shownInside[end]++;
          if (beyond(x, z) > 1) pastEdge[end]++;
          if (GROUND_ROOM[k] === -Infinity) return;
          const c = Math.cos(yaw);
          const s = Math.sin(yaw);
          let top = -Infinity;
          let topSeen = -Infinity;
          for (const [lx, lz] of [[0, 0], [b[0], b[2]], [b[3], b[2]], [b[0], b[5]], [b[3], b[5]]]) {
            top = Math.max(top, groundAt(x + lx * c + lz * s, z - lx * s + lz * c));
            topSeen = Math.max(topSeen, seen(x + lx * c + lz * s, z - lx * s + lz * c));
          }
          const clear = y + b[1] - top;
          const boarded = boarding(x, z);
          if (boarded) drawnLowBoarding[end] = Math.min(drawnLowBoarding[end], y + b[1] - topSeen);
          else drawnLow[end] = Math.min(drawnLow[end], y + b[1] - topSeen);
          const room = (boarded ? BOARDING_ROOM : GROUND_ROOM)[k];
          if (clear - room < low[end]) {
            low[end] = clear - room;
            lowClear[end] = clear;
            lowKind[end] = k;
            const st = drawn.supports[end === 0 ? 0 : last];
            lowAt[end] = Math.round(Math.hypot(x - st.x, z - st.z));
          }
        });
      }
    }
    // The ropes' lowest points over the ground, every metre, by nearer station.
    const ropeLow = [Infinity, Infinity];
    const ropePast = [0, 0];
    if (roped(lift)) {
      for (const r of runs) {
        const p = r.points;
        for (let k = 0; k < p.length / 3; k++) if (beyond(p[3 * k], p[3 * k + 2]) > 0.5) ropePast[endOf(p[3 * k], p[3 * k + 2])]++;
        for (let k = 0; k + 1 < p.length / 3; k++) {
          const a = pt(p, k);
          const b = pt(p, k + 1);
          const m = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2])));
          for (let u = 0; u <= m; u++) {
            const f = u / m;
            const x = a[0] + f * (b[0] - a[0]);
            const z = a[2] + f * (b[2] - a[2]);
            const e = endOf(x, z);
            ropeLow[e] = Math.min(ropeLow[e], a[1] + f * (b[1] - a[1]) - groundAt(x, z));
          }
        }
      }
    }

    // Every support's break, as drawn: the pieces either side of its top, on each cable.
    const bendAt: number[] = [];
    if (roped(lift)) {
      for (let i = 1; i < last; i++) {
        let bend = 0;
        let onTop = true;
        for (const side of g > 0 ? [1, -1] as const : [1] as const) {
          const top = cableTop(drawn, i, side);
          let found = false;
          for (const r of runs) {
            const p = r.points;
            const n = p.length / 3;
            for (let k = 0; k < n; k++) {
              const q = pt(p, k);
              if (Math.hypot(q[0] - top.x, q[1] - top.y, q[2] - top.z) > 0.05) continue;
              found = true;
              const prev = r.closed ? (k + n - 1) % n : k - 1;
              const next = r.closed ? (k + 1) % n : k + 1;
              if (prev >= 0 && next < n) bend = Math.max(bend, angle(sub(q, pt(p, prev)), sub(pt(p, next), q)));
            }
          }
          if (!found) onTop = false;
        }
        const s = lift.supports;
        const ax = s[i].x - s[i - 1].x, az = s[i].z - s[i - 1].z, bx = s[i + 1].x - s[i].x, bz = s[i + 1].z - s[i].z;
        const plan = Math.acos(Math.max(-1, Math.min(1, (ax * bx + az * bz) / (Math.hypot(ax, az) * Math.hypot(bx, bz))))) * DEG;
        bendAt[i] = bend;
        bends.push({
          lift: lift.name, liftId: lift.id, type: lift.type, support: i, last, bend: Math.round(bend * 10) / 10,
          plan: Math.round(plan * 10) / 10, mapHeight: mapHeight(lift, i), onTop, shown,
        });
      }
    }

    for (const end of [0, 1] as const) {
      const i = end === 0 ? 0 : last;
      const j = end === 0 ? 1 : last - 1;
      const id = lift.stationIds[end];
      const fit = fits[end];
      const matched = index.matches[id] !== undefined;
      const sm = lift.supports[i];
      const sd = drawn.supports[i];
      const v = vols[end];
      const cls: AuditRow['cls'] = !matched ? 'none' : fit.inside ? 'inside' : 'beside';
      // The turn the fitting makes at the support before: the drawn last span's chord against the chord from the drawn
      // support before to the map's station point (at the map's height where the station is in its building, else at
      // the drawn one: the heights the lift's profile corrects are no turn of the fitting's).
      const dj = drawn.supports[j];
      const mapChord = [sm.x - dj.x, (cls === 'inside' ? sm.topY : sd.topY) - dj.topY, sm.z - dj.z];
      const turn = roped(lift) ? angle(mapChord, [sd.x - dj.x, sd.topY - dj.topY, sd.z - dj.z]) : 0;
      // The whole rope's own angles over the last span (its sag in straight pieces).
      let natural = 0;
      if (roped(lift)) {
        for (const side of [1, -1] as const) {
          const p = cableLine(drawn, side);
          for (let k = 1; k + 1 < p.length / 3; k++) {
            const q = pt(p, k);
            if (Math.hypot(q[0] - sd.x, q[2] - sd.z) > spanOf(drawn.supports[i], drawn.supports[j]) - 0.5) continue;
            natural = Math.max(natural, angle(sub(q, pt(p, k - 1)), sub(pt(p, k + 1), q)));
          }
        }
      }
      // The ropes' ends here, and the bends from the support before on.
      const span = spanOf(drawn.supports[i], drawn.supports[j]);
      let bend = 0;
      const kinks: number[] = [];
      const ends: string[] = [];
      let chords = 0;
      let ropeInside = 0;
      // A building over a station beside it houses its wheel only where the whole of the wheel's arc is in it.
      let housed = cls === 'beside' && v !== null && roof(v, sd.x, sd.z) > -Infinity;
      let wheelOut = 0;
      const { dx, dz } = supportAxis(drawn, i);
      const across = (p: number[]) => -(p[0] - sd.x) * dz + (p[2] - sd.z) * dx;
      const hd = (p: number[]) => Math.hypot(p[0] - sd.x, p[2] - sd.z);
      const so = drawn.supports[end === 0 ? last : 0];
      const mine = (p: number[]) => hd(p) < Math.hypot(p[0] - so.x, p[2] - so.z);
      for (const r of runs) {
        const p = r.points;
        const n = p.length / 3;
        // Bends: at each point within the last span, away from a wheel.
        for (let k = 1; k + 1 < n; k++) {
          const q = pt(p, k);
          if (hd(q) > span - 0.5 || !mine(q)) continue;
          if (cls !== 'inside' && hd(q) < g + 0.05 + 1e-6) continue;
          bend = Math.max(bend, angle(sub(q, pt(p, k - 1)), sub(pt(p, k + 1), q)));
        }
        // Ends here: an open run's ends near the station.
        if (!r.closed) {
          for (const [k0, s] of [[0, 1], [n - 1, -1]] as const) {
            const e = pt(p, k0);
            if (!mine(e) || hd(e) > g + 40) continue;
            // The reviewer's measure: the end's piece against the next piece of over a metre.
            let k = k0 + s;
            while (k + s >= 0 && k + s < n && Math.hypot(...sub(pt(p, k + s), pt(p, k))) < 1) k += s;
            if (k + s >= 0 && k + s < n) kinks.push(Math.round(angle(sub(pt(p, k0 + s), e), sub(pt(p, k + s), pt(p, k))) * 10) / 10);
            ends.push(v && inside(v, e[0], e[1], e[2]) ? 'wall' : cut[end] && Math.abs(beyond(e[0], e[2])) <= EDGE_M ? 'edge' : 'open');
          }
        }
        // Round a wheel here: the run passes behind the station's point (not where the map's edge cuts the lift: there
        // a rope on the far side of the line runs on to the edge, slanting across it; rope past the edge is its own rule).
        for (let k = 0; k < n && !cut[end]; k++) {
          const q = pt(p, k);
          const al = (q[0] - sd.x) * dx + (q[2] - sd.z) * dz;
          if (hd(q) < g + 0.5 && (end === 0 ? al < -0.5 : al > 0.5)) {
            ends.push('wheel');
            break;
          }
        }
        // Pieces across the track near an open end (the wheel's arc crosses it by design).
        if (cls === 'inside') {
          for (let k = 0; k + 1 < n; k++) {
            const a = pt(p, k);
            const b = pt(p, k + 1);
            if (hd(a) > 12 || hd(b) > 12) continue;
            const c0 = across(a);
            const c1 = across(b);
            if (c0 * c1 < 0 && Math.abs(c0 - c1) > 0.5) chords++;
          }
        }
        // Rope in the building away from its ends.
        if (v) {
          let run = 0;
          const len: number[] = [0];
          for (let k = 1; k < n; k++) len.push(len[k - 1] + Math.hypot(...sub(pt(p, k), pt(p, k - 1))));
          const total = len[n - 1];
          for (let k = 0; k + 1 < n; k++) {
            const a = pt(p, k);
            const b = pt(p, k + 1);
            if (Math.min(hd(a), hd(b)) > span + 50) continue;
            const l = len[k + 1] - len[k];
            const m = Math.max(1, Math.ceil(l / 0.25));
            for (let u = 0; u <= m; u++) {
              const f = u / m;
              const s = len[k] + f * l;
              if (!r.closed && (s < 0.5 || s > total - 0.5)) continue;
              const x = a[0] + f * (b[0] - a[0]);
              const z = a[2] + f * (b[2] - a[2]);
              const y = a[1] + f * (b[1] - a[1]);
              // Round a wheel in the building that houses it.
              if (housed && Math.hypot(x - sd.x, z - sd.z) < g + 0.5) {
                if (!inside(v, x, y, z)) wheelOut++;
                continue;
              }
              if (inside(v, x, y, z)) run++;
            }
          }
          ropeInside += run;
        }
      }
      if (wheelOut > 0) housed = false;
      // The station's model, whether its box meets a building, and the drawn terrain under it.
      // Every building near: the model may meet none of them, its station's own or another.
      const others: Vol[] = near(sd.x, sd.z, CROWD_M.chalet + 20 + 100).flatMap((x) => x.vols);
      const model = models[end];
      let modelHits = false;
      let sunk = NaN;
      let hang = NaN;
      if (model) {
        const h = Math.max(1, sd.topY - sd.groundY);
        const b = bounds(stationModel(lift.type, h, model === 'bare'));
        const ax = supportAxis(drawn, i);
        const into = end === 0 ? 1 : -1;
        const yaw = Math.atan2(into * ax.dx, into * ax.dz);
        for (const w of v ? [v, ...others] : others) if (boxIn(w, b, sd.x, sd.groundY, sd.z, yaw, -0.15, 0.25)) modelHits = true;
        // Its box's plan on a 1 m grid, turned as three.js turns it (makeRotationY).
        const c = Math.cos(yaw);
        const sn = Math.sin(yaw);
        let lo = Infinity;
        let hi = -Infinity;
        const nx = Math.max(1, Math.ceil(b[3] - b[0]));
        const nz = Math.max(1, Math.ceil(b[5] - b[2]));
        for (let a = 0; a <= nx; a++) {
          for (let k = 0; k <= nz; k++) {
            const lx = b[0] + ((b[3] - b[0]) * a) / nx;
            const lz = b[2] + ((b[5] - b[2]) * k) / nz;
            const t = seen(sd.x + lx * c + lz * sn, sd.z - lx * sn + lz * c);
            lo = Math.min(lo, t);
            hi = Math.max(hi, t);
          }
        }
        sunk = hi - sd.groundY;
        hang = sd.groundY - lo;
      }
      const r1 = (x: number) => Math.round(x * 10) / 10;
      rows.push({
        station: id, lift: lift.name, liftId: lift.id, type: lift.type, end: end === 0 ? 'bot' : 'top', cls,
        moved: r1(Math.hypot(sd.x - sm.x, sd.z - sm.z)), turn: r1(turn),
        bend: r1(bend), kinks, natural: r1(natural), ends: [...new Set(ends)].sort(), model, housed, modelHits,
        hiddenClear: hiddenClear[end], hiddenClearOver: over[end], shownInside: shownInside[end], chords, ropeInside,
        supportBend: j > 0 && j < last && bendAt[j] !== undefined ? r1(bendAt[j]) : NaN,
        carrierLow: r1(lowClear[end]), carrierShort: r1(-low[end]), carrierLowAt: lowAt[end], ropeLow: r1(ropeLow[end]), carrierKind: lowKind[end],
        drawnLow: r1(drawnLow[end]), drawnLowBoarding: r1(drawnLowBoarding[end]), clipped: cut[end], fitClipped: fit.clipped,
        shown, why, modelH: model ? r1(sd.topY - sd.groundY) : NaN,
        stretch: model ? Math.round(((sd.topY - sd.groundY) / DEFAULTS.station[lift.type]) * 100) / 100 : NaN,
        sunk: r1(sunk), hang: r1(hang), pastEdge: pastEdge[end], ropePast: ropePast[end],
      });
    }
  }
  return { rows, bends };
}

/** The bake's default heights (tools/bake/features/lifts.ts): a support of exactly this height had none from the map. */
const DEFAULTS = {
  pylon: { cable_car: 40, gondola: 18, mixed_lift: 15, chair_lift: 11, drag_lift: 6, 't-bar': 6, 'j-bar': 6, platter: 6, rope_tow: 2 } as Record<string, number>,
  station: { cable_car: 12, gondola: 8, mixed_lift: 8, chair_lift: 6, drag_lift: 3, 't-bar': 3, 'j-bar': 3, platter: 3, rope_tow: 3 } as Record<string, number>,
};

/** Whether support i of the lift has its height from the map, and so has the station next to it (if it is next to one). */
function mapHeight(lift: Lift, i: number): boolean {
  const last = lift.supports.length - 1;
  const own = (k: number) => {
    const d = (k === 0 || k === last ? DEFAULTS.station : DEFAULTS.pylon)[lift.type];
    const s = lift.supports[k];
    return d === undefined || Math.abs(s.topY - s.groundY - d) >= 0.05;
  };
  return own(i) && (i !== 1 || own(0)) && (i !== last - 1 || own(last));
}

/**
 * Limits of the rule, degrees: the largest turn or bend at a station's fitting; the most a rope's end may bend beyond
 * the angle between the straight pieces its sag is drawn in; the most a rope breaks at a support next to a station,
 * and at any support.
 */
export const AUDIT_LIMITS = { bend: 10, kink: 0.5, stationBend: 20, supportBend: 30, stretch: 1.75, bareM: 8, sunk: 0.5, hang: 1 } as const;
/**
 * A station model's limits: its height (its cable over its ground) no more than AUDIT_LIMITS.stretch times its type's
 * default height, and a bare terminal no taller than AUDIT_LIMITS.bareM (or the type's default, where that is taller);
 * the drawn terrain under its box no higher over its ground than AUDIT_LIMITS.sunk of its height (sunk into a slope),
 * nor lower than AUDIT_LIMITS.hang of it (hanging over a drop: its foot reaches down to the ground). Why a model is
 * over them ('' where it is not).
 */
export function overLimits(r: Pick<AuditRow, 'model' | 'modelH' | 'type'>): string {
  if (!r.model) return '';
  const d = DEFAULTS.station[r.type];
  const out: string[] = [];
  if (r.modelH > AUDIT_LIMITS.stretch * d + 0.05) out.push(`${r.modelH} m, ${(r.modelH / d).toFixed(2)} times its default ${d} m`);
  if (r.model === 'bare' && r.modelH > Math.max(AUDIT_LIMITS.bareM, d) + 0.05) out.push(`a bare terminal ${r.modelH} m high`);
  return out.join(', ');
}

/** An end support this near the map's boundary: the map's edge cuts the lift there, m. */
export const EDGE_M = 1;

/**
 * Breaks next to a station over AUDIT_LIMITS.stationBend that the terrain makes (no correction of the default heights
 * there keeps the carriers clear of the ground), by lift id and support: each bounded by what it is now.
 */
export const TERRAIN_BENDS: Record<string, { support: number; max: number; why: string }> = {
  'lift:w23943074': { support: 1, max: 36, why: 'Graseckbahn: one tower on a ridge between two stations; within the default heights\' range the least break is 21°' },
  'lift:w23948605': { support: 1, max: 24.5, why: 'Hochalmbahn: one tower, both stations in their buildings; the tower low enough for 20° puts the cabins within 1.5 m of the slope' },
  'lift:w24952444': { support: 12, max: 30.5, why: 'Hausbergbahn: the top station\'s building is 6.7 m high, its cable comes in 2–3 m under the bake\'s height; lowering the pylon breaks the rope over 25° at the one before' },
  'lift:w30100450': { support: 6, max: 31.5, why: 'Sonnenkar: a 29° slope meets the flat top station in its building; 20° needs both pylons at the ends of their range, where the chairs come within 1.5 m of the slope' },
  'lift:w51036445': { support: 8, max: 31, why: 'Gaistal: a crest; its pylon is raised 5 m for the chairs to clear the ground, raising the one before instead breaks the rope at 38° there' },
};

/**
 * Station models without a building of their own that stand on steeper or rougher drawn terrain than the rule allows
 * (fix round 5: found by it), by station id: each bounded by what it is now (sunk, hang, m; and the lowest carrier
 * over the drawn terrain there, m, where that is under 0).
 */
export const TERRAIN_STATIONS: Record<string, { sunk: number; hang: number; carrier?: number; why: string }> = {
  'station:n4985695634': { sunk: 6.4, hang: 5.4, carrier: -2.3, why: 'Tiroler Zugspitzbahn top: a 12 m hall on the summit ridge, the 10 m logic grid 5–8 m under the drawn rock; its cabin waits in the hall with the rock 2.3 m over its floor' },
  'station:n294251655': { sunk: 3.6, hang: 6, why: 'Längenfelderbahn bottom: on a steep bank, its foot reaches 6 m down to the drawn ground' },
  'station:n2154998959': { sunk: 4.6, hang: 0.6, why: 'Hexenkesselbahn top: built into a slope, the drawn ground 4.6 m up its 7.5 m on the uphill side' },
  'station:n7057824719': { sunk: 0.7, hang: 3.1, why: 'Drag lift (w208146099) top: a 3 m terminal on a bank, its foot reaches 3.1 m down' },
};

/** The audit's failures, by rule: one line per station (or support) that breaks it. */
export function auditFailures({ rows, bends }: { rows: AuditRow[]; bends: BendRow[] }): Record<string, string[]> {
  const name = (r: AuditRow) => `${r.lift} ${r.end} (${r.station}, ${r.cls})`;
  const out: Record<string, string[]> = {
    'a bend over 10°': [], 'a slope change at an end': [], 'a rope end in open air without a terminal': [],
    'a model volume intersecting a building volume': [], 'a carrier hidden while clear of every building': [],
    'a carrier drawn in a building': [], 'a straight piece across the track': [], 'rope through a building': [],
    'a rope in the ground': [], 'a carrier too near the ground': [], 'a break over 20° next to a station': [],
    'a break over 30° at a support': [], 'a corner not on a support': [],
    'a station model over its limits': [], 'a lift left out within the limits': [], 'an end at the map\'s edge drawn as a station': [],
    'a carrier drawn past the map\'s edge': [], 'rope past the map\'s edge': [], 'a carrier into the drawn terrain': [],
    'a station model sunk into the ground or hanging over it': [],
  };
  // A lift left out must have a station model over the limits.
  for (const r of rows) {
    if (r.shown || r.end !== 'bot') continue;
    const both = rows.filter((q) => q.liftId === r.liftId);
    if (!both.some((q) => overLimits(q))) out['a lift left out within the limits'].push(`${r.lift} (${r.liftId}): ${r.why}`);
  }
  for (const r of rows) {
    if (!r.shown) continue;
    const over = overLimits(r);
    if (over) out['a station model over its limits'].push(`${name(r)}: ${r.model} ${over}`);
    if (r.clipped !== r.fitClipped || (r.clipped && r.model)) {
      out['an end at the map\'s edge drawn as a station'].push(`${name(r)}: cut ${r.clipped}, taken as cut ${r.fitClipped}, model ${r.model}`);
    }
    if (r.pastEdge > 0) out['a carrier drawn past the map\'s edge'].push(`${name(r)}: ${r.pastEdge} samples`);
    if (r.ropePast > 0) out['rope past the map\'s edge'].push(`${name(r)}: ${r.ropePast} points`);
    const known = TERRAIN_STATIONS[r.station];
    if (r.drawnLow < Math.min(0, known?.carrier ?? 0)) out['a carrier into the drawn terrain'].push(`${name(r)}: ${r.drawnLow} m`);
    const sunkMax = Math.max(AUDIT_LIMITS.sunk * r.modelH, known?.sunk ?? 0);
    const hangMax = Math.max(AUDIT_LIMITS.hang * r.modelH, known?.hang ?? 0);
    if (r.model && (r.sunk > sunkMax || r.hang > hangMax)) {
      out['a station model sunk into the ground or hanging over it'].push(`${name(r)}: ${r.model} ${r.modelH} m, the drawn terrain ${r.sunk} m over its ground, ${r.hang} m under it`);
    }
    if (r.turn > AUDIT_LIMITS.bend || r.bend > AUDIT_LIMITS.bend) out['a bend over 10°'].push(`${name(r)}: turn ${r.turn}°, bend ${r.bend}°`);
    if (r.kinks.some((k) => k > r.natural + AUDIT_LIMITS.kink)) out['a slope change at an end'].push(`${name(r)}: ${r.kinks.join(', ')}° (the rope's own pieces: ${r.natural}°)`);
    const air = r.ends.includes('open') || (r.ends.includes('wheel') && !r.housed);
    if (air && !r.model) out['a rope end in open air without a terminal'].push(`${name(r)}: ends ${r.ends.join(', ')}`);
    if (r.modelHits) out['a model volume intersecting a building volume'].push(`${name(r)}: ${r.model}`);
    if (r.hiddenClear > 0) out['a carrier hidden while clear of every building'].push(`${name(r)}: ${r.hiddenClear} samples, bottom over the roof by ${r.hiddenClearOver.join(', ')} m`);
    if (r.shownInside > 0) out['a carrier drawn in a building'].push(`${name(r)}: ${r.shownInside} samples`);
    if (r.chords > 0) out['a straight piece across the track'].push(`${name(r)}: ${r.chords}`);
    if (r.ropeInside > 0) out['rope through a building'].push(`${name(r)}: ${r.ropeInside} points`);
    if (r.ropeLow < 0) out['a rope in the ground'].push(`${name(r)}: ${r.ropeLow} m`);
    if (r.carrierShort > 0) out['a carrier too near the ground'].push(`${name(r)}: ${r.carrierKind} ${r.carrierLow} m over the ground, ${r.carrierLowAt} m from the station`);
  }
  for (const b of bends) {
    if (!b.shown) continue;
    const tag = `${b.lift} support ${b.support} of ${b.last} (${b.liftId})`;
    const next = b.support === 1 || b.support === b.last - 1;
    const known = TERRAIN_BENDS[b.liftId];
    const allowed = known && known.support === b.support ? known.max : AUDIT_LIMITS.stationBend;
    const bounded = allowed > AUDIT_LIMITS.stationBend ? ` (bounded at ${allowed}°)` : '';
    if (next && !b.mapHeight && b.plan < 1 && b.bend > allowed) out['a break over 20° next to a station'].push(`${tag}: ${b.bend}°${bounded}`);
    if (b.bend > Math.max(AUDIT_LIMITS.supportBend, allowed)) out['a break over 30° at a support'].push(`${tag}: ${b.bend}°${b.mapHeight ? ', map heights' : ''}${b.plan >= 1 ? `, a corner of ${b.plan}° in plan` : ''}`);
    if (b.plan >= 1 && !b.onTop) out['a corner not on a support'].push(`${tag}: ${b.plan}° in plan`);
  }
  return out;
}

const num = (x: number) => (Number.isFinite(x) ? String(x) : '–');

/** The audit as a table, one station a line. */
export function auditTable(rows: AuditRow[]): string {
  const head = '| Lift | Station | End | Class | Ends | Moved m | Turn ° | Bend ° | Break at the support next ° | Lowest carrier over the ground m (kind; m from the station) | Over the drawn terrain m (boarded) | Lowest rope over the ground m | End kink ° (the rope\'s own) | Model | Model m (× default) | Drawn terrain under the model: over, under its ground m | Model in building | Carriers hidden in air | Carriers drawn in building |';
  const lines = rows.map((r) => (r.shown ? `| ${r.lift} | ${r.station} | ${r.end} | ${r.clipped ? 'cut by the edge' : r.cls} | ${r.ends.join(', ') || '–'} | ${r.moved} | ${r.turn} | ${r.bend} | ${num(r.supportBend)} | ${r.carrierKind ? `${num(r.carrierLow)} ${r.carrierKind} (${r.carrierLowAt})` : '–'} | ${num(r.drawnLow)} (${num(r.drawnLowBoarding)}) | ${num(r.ropeLow)} | ${r.kinks.length ? `${r.kinks.join(', ')} (${r.natural})` : '–'} | ${r.model ?? (r.housed ? 'none (housed)' : 'none')} | ${r.model ? `${r.modelH} (${r.stretch})` : '–'} | ${r.model ? `${r.sunk}, ${r.hang}` : '–'} | ${r.modelHits ? 'YES' : 'no'} | ${r.hiddenClear} | ${r.shownInside} |`
    : `| ${r.lift} | ${r.station} | ${r.end} | ${r.clipped ? 'cut by the edge' : r.cls} | not drawn: ${r.why} |${' |'.repeat(14)}`));
  return [head, `|${' --- |'.repeat(19)}`, ...lines].join('\n');
}

/** The lifts the map's edge cuts, and those not drawn: whether each is drawn, and why. */
export function edgeTable(rows: AuditRow[]): string {
  const head = '| Lift | Cut by the edge at | Drawn | Why |';
  const lifts = [...new Set(rows.filter((r) => r.clipped || !r.shown).map((r) => r.liftId))];
  const lines = lifts.map((id) => {
    const both = rows.filter((r) => r.liftId === id);
    const at = both.filter((r) => r.clipped).map((r) => r.end).join(', ') || '–';
    const r = both[0];
    const why = r.shown
      ? `its stations within the limits (${both.filter((q) => q.model).map((q) => `${q.end} ${q.model} ${q.modelH} m, ${q.stretch}×`).join('; ') || 'no model'}); its ropes end at the edge, its carriers vanish there`
      : r.why;
    return `| ${r.lift} (${id}) | ${at} | ${r.shown ? 'yes' : 'NO'} | ${why} |`;
  });
  return [head, `|${' --- |'.repeat(4)}`, ...lines].join('\n');
}

/** Every support's break over `from` degrees, as a table. */
export function bendTable(bends: BendRow[], from = 15): string {
  const head = '| Lift | Support | Break ° | Corner in plan ° | Heights | Rope on its top |';
  const lines = bends.filter((b) => b.bend > from || b.plan >= 1).map((b) => `| ${b.lift} (${b.liftId}) | ${b.support} of ${b.last} | ${b.bend} | ${b.plan} | ${b.mapHeight ? 'map' : 'default'} | ${b.onTop ? 'yes' : 'NO'} |`);
  return [head, `|${' --- |'.repeat(6)}`, ...lines].join('\n');
}
