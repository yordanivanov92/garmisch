import { existsSync, readFileSync } from 'node:fs';
import { CHUNK_SIZE, type BuildingIndex, type Lift, type MapFeatures, type MapMeta } from '../../src/data/formats';
import { parseBuildingChunk } from '../../src/data/load';
import { cableLine, spanOf, supportAxis, TRACK_HALF_GAUGE } from '../../src/lifts/cable';
import { forEachCarrier, HANGER, shuttlePeriod, shuttles, SPACING, SPEED, type CarrierKind } from '../../src/lifts/carriers';
import { carrierModel, carrierVariant, stationModel, type ModelData } from '../../src/lifts/models';
import {
  boxesOf, cableRuns, CROWD_M, crowded, fitStation, fittedLift, housesOf, minCableHeight, type HouseShape, type StationFit,
} from '../../src/lifts/stations';

// An audit of how every station of every lift on the real map meets the buildings: what the drawn ropes, station models
// and carriers do there. It reads the drawn lift through stations.ts (fitStation, fittedLift, cableRuns); whether a
// carrier is hidden and which station model is drawn come from `impl`, as the view decides them. Everything it measures
// against a building it measures on its own: a point is in a building where it lies over the building's roof triangles
// in plan and under the roof there (the building stands on the ground below its roof).

/** How the view hides carriers and picks station models (liftView.ts, through stations.ts). */
export interface AuditImpl {
  hidden(fits: StationFit[], x: number, y: number, z: number, yaw: number, model: ModelData): boolean;
  model(lift: Lift, end: 0 | 1, fit: StationFit, matched: boolean, crowded: boolean): 'full' | 'bare' | null;
}

export interface AuditRow {
  station: string; lift: string; type: string; end: 'bot' | 'top';
  cls: 'inside' | 'beside' | 'none';
  /** How far the drawn station point is from the map's, m. */
  moved: number;
  /** The turn the fitting makes at the support before the station (drawn last span against the map's), degrees. */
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
}

/**
 * A building's volume, independently of stations.ts: its roof triangles (plan area over 1 cm²), bucketed on a 2 m grid
 * over its bounds, and its bounds.
 */
interface Vol { roofs: number[][]; cells: number[][]; nx: number; nz: number; x0: number; z0: number; x1: number; z1: number; top: number }

const CELL = 2;

function volume(h: HouseShape): Vol {
  const roofs: number[][] = [];
  const t = h.tris;
  for (let k = 0; k < t.length; k += 9) {
    const area = Math.abs((t[k + 3] - t[k]) * (t[k + 8] - t[k + 2]) - (t[k + 6] - t[k]) * (t[k + 5] - t[k + 2])) / 2;
    if (area > 1e-4) roofs.push(Array.from(t.subarray(k, k + 9)));
  }
  const [x0, z0, x1, z1] = h.box;
  const nx = Math.max(1, Math.ceil((x1 - x0) / CELL));
  const nz = Math.max(1, Math.ceil((z1 - z0) / CELL));
  const cells: number[][] = Array.from({ length: nx * nz }, () => []);
  const cell = (x: number, n: number, o: number) => Math.min(n - 1, Math.max(0, Math.floor((x - o) / CELL)));
  roofs.forEach((r, i) => {
    const ia = cell(Math.min(r[0], r[3], r[6]), nx, x0);
    const ib = cell(Math.max(r[0], r[3], r[6]), nx, x0);
    const ka = cell(Math.min(r[2], r[5], r[8]), nz, z0);
    const kb = cell(Math.max(r[2], r[5], r[8]), nz, z0);
    for (let a = ia; a <= ib; a++) for (let b = ka; b <= kb; b++) cells[b * nx + a].push(i);
  });
  return { roofs, cells, nx, nz, x0, z0, x1, z1, top: h.topY };
}

/** The building's roof over (x, z): −∞ outside its footprint. */
function roof(v: Vol, x: number, z: number): number {
  if (x < v.x0 - 1e-6 || x > v.x1 + 1e-6 || z < v.z0 - 1e-6 || z > v.z1 + 1e-6) return -Infinity;
  const i = Math.min(v.nx - 1, Math.max(0, Math.floor((x - v.x0) / CELL)));
  const k = Math.min(v.nz - 1, Math.max(0, Math.floor((z - v.z0) / CELL)));
  let best = -Infinity;
  for (const n of v.cells[k * v.nx + i]) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = v.roofs[n];
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (Math.abs(d) < 1e-12) continue;
    const l0 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d;
    const l1 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d;
    const l2 = 1 - l0 - l1;
    if (l0 < -1e-9 || l1 < -1e-9 || l2 < -1e-9) continue;
    best = Math.max(best, l0 * ay + l1 * by + l2 * cy);
  }
  return best;
}

const inside = (v: Vol, x: number, y: number, z: number) => y < roof(v, x, z);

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
 * Whether a model's box (bounds, grown by `grow` m in plan: negative shrinks it), placed at (x, y, z) turned by yaw as
 * three.js turns it (makeRotationY), meets the building: some point of its plan, on a `step` m grid, lies under a roof
 * higher than the box's bottom.
 */
function boxIn(v: Vol, b: number[], x: number, y: number, z: number, yaw: number, grow: number, step: number): boolean {
  if (y + b[1] >= v.top) return false;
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
      if (roof(v, x + lx * c + lz * s, z - lx * s + lz * c) > y + b[1]) return true;
    }
  }
  return false;
}

const DEG = 180 / Math.PI;

function angle(a: number[], b: number[]): number {
  const la = Math.hypot(a[0], a[1], a[2]);
  const lb = Math.hypot(b[0], b[1], b[2]);
  if (la < 1e-9 || lb < 1e-9) return 0;
  return Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb)))) * DEG;
}

const pt = (p: number[], i: number) => [p[3 * i], p[3 * i + 1], p[3 * i + 2]];
const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** The map's data, or null where it is not baked into public/data. */
export function realMap(): { features: MapFeatures; index: BuildingIndex; meta: MapMeta; chunk(key: string): ReturnType<typeof parseBuildingChunk> } | null {
  const url = (p: string) => new URL(`../../public/data/${p}`, import.meta.url);
  if (!existsSync(url('features.json')) || !existsSync(url('buildings/index.json'))) return null;
  const cache = new Map<string, ReturnType<typeof parseBuildingChunk>>();
  return {
    features: JSON.parse(readFileSync(url('features.json'), 'utf8')) as MapFeatures,
    index: JSON.parse(readFileSync(url('buildings/index.json'), 'utf8')) as BuildingIndex,
    meta: JSON.parse(readFileSync(url('map.json'), 'utf8')) as MapMeta,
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

/** Audits every station of every lift on the map. */
export function auditLifts(map: NonNullable<ReturnType<typeof realMap>>, impl: AuditImpl): AuditRow[] {
  const { features, index, meta } = map;
  const models = new Map<string, { m: ModelData; b: number[] }>();
  const carrier = (v: string, k: CarrierKind) => {
    let m = models.get(v);
    if (!m) {
      const model = carrierModel(v, HANGER[k]);
      models.set(v, (m = { m: model, b: bounds(model) }));
    }
    return m;
  };
  // Every building in the chunks round a station without a match (for its model), and their bounds (crowded).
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

  const rows: AuditRow[] = [];
  for (const lift of features.lifts) {
    const variants = variantsOf(lift);
    let depth = 0;
    for (const [k, v] of variants) depth = Math.max(depth, -carrier(v, k).b[1]);
    const houses = lift.stationIds.map((id) => {
      const m = index.matches[id];
      return m ? housesOf(map.chunk(m.chunk).near, [m.index]).get(m.index) ?? null : null;
    });
    const fits = ([0, 1] as const).map((end) => fitStation(lift, end, houses[end], minCableHeight(lift, depth)));
    const drawn = fittedLift(lift, fits);
    const runs = cableRuns(drawn, fits);
    const vols = houses.map((h) => (h ? volume(h) : null));
    const last = lift.supports.length - 1;
    const g = TRACK_HALF_GAUGE[lift.type];

    // Carriers over a whole loop (or a whole shuttle period): hidden while clear of the buildings, drawn while in one.
    const hiddenClear = [0, 0];
    const over: number[][] = [[], []];
    const shownInside = [0, 0];
    if (variants.size > 0 && vols.some((v) => v)) {
      const dt = shuttles(lift) ? 0.1 : 0.2 / SPEED[lift.type];
      const until = shuttles(lift) ? shuttlePeriod(lift) : SPACING[lift.type] / SPEED[lift.type];
      for (let t = 0; t < until; t += dt) {
        forEachCarrier(drawn, t, (_i, x, y, z, yaw, k) => {
          const { m, b } = carrier(variants.get(k)!, k);
          const hid = impl.hidden(fits, x, y, z, yaw, m);
          // Charged to the nearer station.
          const d = (e: number) => Math.hypot(x - lift.supports[e === 0 ? 0 : last].x, z - lift.supports[e === 0 ? 0 : last].z);
          const end = d(0) <= d(1) ? 0 : 1;
          if (hid) {
            // Clear: not even its box grown by 0.15 m reaches under a roof.
            if (vols.every((v) => !v || !boxIn(v, b, x, y, z, yaw, 0.15, 0.1))) {
              hiddenClear[end]++;
              const h = houses[end] ?? houses[1 - end]!;
              if (over[end].length < 6) over[end].push(Math.round((y + b[1] - h.topY) * 10) / 10);
            }
          } else if (vols.some((v) => v && boxIn(v, b, x, y, z, yaw, -0.15, 0.1))) shownInside[end]++;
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
      // The turn at the support before: the drawn last span's chord against the map's.
      const chord = (l: Lift) => [l.supports[i].x - l.supports[j].x, l.supports[i].topY - l.supports[j].topY, l.supports[i].z - l.supports[j].z];
      const turn = lift.type === 'funicular' || lift.type === 'magic_carpet' ? 0 : angle(chord(lift), chord(drawn));
      // The whole rope's own angles over the last span (its sag in straight pieces).
      let natural = 0;
      if (lift.type !== 'funicular' && lift.type !== 'magic_carpet') {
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
            ends.push(v && inside(v, e[0], e[1], e[2]) ? 'wall' : 'open');
          }
        }
        // Round a wheel here: the run passes behind the station's point.
        for (let k = 0; k < n; k++) {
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
      // The station's model, and whether its box meets a building.
      // Every building near: the model may meet none of them, its station's own or another.
      let crowdedHere = false;
      const others: Vol[] = near(sd.x, sd.z, CROWD_M.chalet + 20 + 100).flatMap((x) => x.vols);
      if (!matched) {
        const a = near(sm.x, sm.z, CROWD_M.chalet + 20 + 100);
        const h = Math.max(1, sm.topY - sm.groundY);
        crowdedHere = a.some((x) => crowded(sm.x, sm.z, stationModel(lift.type, h).width, x.boxes, CROWD_M.station));
      }
      const model = impl.model(drawn, end, fit, matched, crowdedHere);
      let modelHits = false;
      if (model) {
        const h = Math.max(1, sd.topY - sd.groundY);
        const b = bounds(stationModel(lift.type, h, model === 'bare'));
        const ax = supportAxis(drawn, i);
        const into = end === 0 ? 1 : -1;
        const yaw = Math.atan2(into * ax.dx, into * ax.dz);
        for (const w of v ? [v, ...others] : others) if (boxIn(w, b, sd.x, sd.groundY, sd.z, yaw, -0.15, 0.25)) modelHits = true;
      }
      rows.push({
        station: id, lift: lift.name, type: lift.type, end: end === 0 ? 'bot' : 'top', cls,
        moved: Math.round(Math.hypot(sd.x - sm.x, sd.z - sm.z) * 10) / 10, turn: Math.round(turn * 10) / 10,
        bend: Math.round(bend * 10) / 10, kinks, natural: Math.round(natural * 10) / 10, ends: [...new Set(ends)].sort(), model, housed, modelHits,
        hiddenClear: hiddenClear[end], hiddenClearOver: over[end], shownInside: shownInside[end], chords, ropeInside,
      });
    }
  }
  return rows;
}

/**
 * Limits of the rule, degrees: the largest turn or bend; and the most a rope's end may bend beyond the angle between
 * the straight pieces its sag is drawn in.
 */
export const AUDIT_LIMITS = { bend: 10, kink: 0.5 } as const;

/** The audit's failures, by rule: one line per station that breaks it. */
export function auditFailures(rows: AuditRow[]): Record<string, string[]> {
  const name = (r: AuditRow) => `${r.lift} ${r.end} (${r.station}, ${r.cls})`;
  const out: Record<string, string[]> = {
    'a bend over 10°': [], 'a slope change at an end': [], 'a rope end in open air without a terminal': [],
    'a model volume intersecting a building volume': [], 'a carrier hidden while clear of every building': [],
    'a carrier drawn in a building': [], 'a straight piece across the track': [], 'rope through a building': [],
  };
  for (const r of rows) {
    if (r.turn > AUDIT_LIMITS.bend || r.bend > AUDIT_LIMITS.bend) out['a bend over 10°'].push(`${name(r)}: turn ${r.turn}°, bend ${r.bend}°`);
    if (r.kinks.some((k) => k > r.natural + AUDIT_LIMITS.kink)) out['a slope change at an end'].push(`${name(r)}: ${r.kinks.join(', ')}° (the rope's own pieces: ${r.natural}°)`);
    const air = r.ends.includes('open') || (r.ends.includes('wheel') && !r.housed);
    if (air && !r.model) out['a rope end in open air without a terminal'].push(`${name(r)}: ends ${r.ends.join(', ')}`);
    if (r.modelHits) out['a model volume intersecting a building volume'].push(`${name(r)}: ${r.model}`);
    if (r.hiddenClear > 0) out['a carrier hidden while clear of every building'].push(`${name(r)}: ${r.hiddenClear} samples, bottom over the roof by ${r.hiddenClearOver.join(', ')} m`);
    if (r.shownInside > 0) out['a carrier drawn in a building'].push(`${name(r)}: ${r.shownInside} samples`);
    if (r.chords > 0) out['a straight piece across the track'].push(`${name(r)}: ${r.chords}`);
    if (r.ropeInside > 0) out['rope through a building'].push(`${name(r)}: ${r.ropeInside} points`);
  }
  return out;
}

/** The audit as a table, one station a line. */
export function auditTable(rows: AuditRow[]): string {
  const head = '| Station | Lift | End | Class | Moved m | Turn ° | Bend ° | End kink ° (the rope\'s own) | Ends | Model | Model in building | Carriers hidden in air | Carriers drawn in building |';
  const lines = rows.map((r) => `| ${r.station} | ${r.lift} | ${r.end} | ${r.cls} | ${r.moved} | ${r.turn} | ${r.bend} | ${r.kinks.length ? `${r.kinks.join(', ')} (${r.natural})` : '–'} | ${r.ends.join(', ') || '–'} | ${r.model ?? (r.housed ? 'none (housed)' : 'none')} | ${r.modelHits ? 'YES' : 'no'} | ${r.hiddenClear} | ${r.shownInside} |`);
  return [head, `|${' --- |'.repeat(13)}`, ...lines].join('\n');
}
