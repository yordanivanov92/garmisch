/**
 * Where the busyness figures are: skiers running down the open pistes and queues standing before the lifts' lower
 * stations (figureView.ts draws them). Nothing here is a count of people: the figures are a picture of the busyness
 * estimate (busyness.ts), scaled to what the frame can draw.
 *
 * Pure and deterministic: a figure's position is a function of the time given, never of frames or of calls before;
 * no clock, no randomness, no three.js. A figure's own speed, phase, sway and colour come from a hash of its index.
 *
 * - planFigures: how many figures each piste and each queue gets, within a cap.
 * - pisteLines: the pistes' centre lines as runs a skier can follow (segments joined end to start).
 * - skierAt: a skier's place on its piste at a time: down the run at its own speed, swaying across the width in gentle
 *   turns, round again from the top; it fades in over the first metres of the run and out over the last.
 * - queueEntrance, queueSpot, queueFigureAt: a tidy snake of spots before a lower station, and its people shuffling
 *   forward one spot at a time.
 * - shownStatus: whether a piste or lift is shown open, closed or unknown, from the matched resort status.
 */
import type { MapFeatures } from '../data/formats';
import type { Busyness } from '../overlays/hooks';
import type { State } from './resort';

export interface XYZ { x: number; y: number; z: number }

/**
 * Figures a kilometre of piste holds when it is full (1 in the busyness hook's `pistes`). Judgment: with the map's
 * pistes (about 53 km in Garmisch-Classic, 25 km on the Zugspitze), a full day's skiers on the pistes give about 0.5 on
 * an ordinary run, an easy run on a peak day about 0.9. The live client scales its hook by it (client.ts).
 */
export const FULL_PISTE_PER_KM = 100;

/**
 * The cap at which the figures on a piste are the model's own (FULL_PISTE_PER_KM a kilometre of full piste): at a cap of
 * `max` they are the model's times max / PLAN_FIGURES (planFigures). The plan is made over the pistes in reach of the
 * eye (weights), so a busy slope in view looks busy and a quiet one does not; only a view full of busy pistes reaches
 * the cap. Judgment, from the pictures: the classic preset at "very busy" comes near the cap, a close-up of a busy run
 * shows a few dozen skiers a kilometre.
 */
export const PLAN_FIGURES = 400;

/** Most a turn's track runs across for each metre down the run (2π / SWAY_WAVE[0]). */
const SWAY_SLANT = (2 * Math.PI) / 9;
/** With the ground, a run is followed every this many metres at the ground's height. */
const GROUND_STEP_M = 5;
/** Fastest a skier rises where its line climbs, m/s: there it slows down. */
const MAX_CLIMB_MS = 0.9;
/** Skiers' speeds, m/s (each its own, between these). */
export const SKIER_SPEED: readonly [number, number] = [6, 14];
/**
 * The sway: a skier turns across the piste as far as a share between these of the half width it may use (half the width
 * less SIDE_MARGIN_M), a turn to each side every SWAY_WAVE metres down the run times the reach (at least SWAY_MIN_M),
 * by its own factor between these: its track is never more than about 35° off the way down.
 */
const SWAY_SHARE: readonly [number, number] = [0.3, 0.9];
const SWAY_WAVE: readonly [number, number] = [9, 13];
const SWAY_MIN_M = 30;
/** Room kept between a skier's track and the piste's edge, m. */
const SIDE_MARGIN_M = 2;
/** A skier fades in over this many metres at the top of its run and out over as many at the bottom (at most a third of
 *  the run). */
const END_FADE_M = 25;
/** A piste area's path: its points this far apart, and kept this far inside its outline, m. */
const AREA_STEP_M = 5;
const AREA_EDGE_M = 3;

/**
 * Queues. Spots: perRow abreast across the way to the station, spotM apart, rows rowM apart, walked as a snake (each row
 * the other way); the first row clearM beyond the station's building. At most maxFigures in one queue, and share of the
 * cap for all queues together. People stand still and shuffle forward one spot in the last moveShare of each period.
 */
export const QUEUE = Object.freeze({
  perRow: 5, spotM: 1.0, rowM: 1.3, clearM: 2.5, maxFigures: 60, share: 0.25, moveShare: 0.25, perPerson: 0.25,
});

// ---------------------------------------------------------------- the plan

export interface FigurePlan { pistes: { id: string; count: number }[]; queues: { liftId: string; count: number }[] }

/**
 * Whole numbers for `want` (≥ 0) that add up to at most `cap`: in proportion while the wants add up to more (largest
 * remainders), each want above 0 given at least 1 while there is room for that, the largest wants first.
 */
function share(want: number[], cap: number): number[] {
  const total = want.reduce((s, w) => s + w, 0);
  const n = want.length;
  if (!(total > 0) || cap <= 0) return want.map(() => 0);
  const target = Math.min(cap, Math.round(total));
  const exact = want.map((w) => (w * target) / total);
  const out = exact.map(Math.floor);
  let left = target - out.reduce((s, x) => s + x, 0);
  const order = exact.map((x, i) => ({ frac: x - out[i], i })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i]++;
    left--;
  }
  // never more than wanted, rounded up (the total rounded may give one more than a want that is whole)
  for (let i = 0; i < n; i++) out[i] = Math.min(out[i], Math.ceil(want[i]));
  for (let i = 0; i < n; i++) if (want[i] > 0 && out[i] === 0) out[i] = 1;
  // the ones added may go past the cap: taken off the largest counts, then (more wants than the cap) the smallest wants
  let over = out.reduce((s, x) => s + x, 0) - cap;
  const bySize = out.map((_, i) => i).sort((a, b) => out[b] - out[a] || a - b);
  while (over > 0) {
    let k = bySize.find((i) => out[i] > 1);
    if (k === undefined) {
      k = out.map((_, i) => i).filter((i) => out[i] > 0).sort((a, b) => want[a] - want[b] || b - a)[0];
    }
    out[k]--;
    over--;
    bySize.sort((a, b) => out[b] - out[a] || a - b);
  }
  return out;
}

/**
 * How many figures each piste and queue gets, at most `max` in all. The model's figures, scaled by max / PLAN_FIGURES
 * and by each one's weight (`weights`, piste or lift id -> 0..1: how much of it is in reach of the eye, and how near; an
 * id it does not list has none; without weights, 1 each): a piste's are its share of a full piste (busyness `pistes`)
 * times its length (`lengthsM`, Piste.lengthM; 1 km where not given) times FULL_PISTE_PER_KM; a queue's, the people
 * waiting (busyness `queues`) times QUEUE.perPerson, at most QUEUE.maxFigures. The queues together take at most
 * QUEUE.share of `max`, the pistes the rest; each is scaled down further in proportion when it wants more. A piste or
 * queue with anyone in reach gets at least 1 (unless there are more of them than room). Sorted by id; those with none
 * left out.
 */
export function planFigures(b: Busyness, max: number, lengthsM?: Readonly<Record<string, number>>,
  weights?: Readonly<Record<string, number>>): FigurePlan {
  const cap = Math.max(0, Math.floor(Number.isFinite(max) ? max : 0));
  const scale = cap / PLAN_FIGURES;
  const w = (id: string): number => {
    if (!weights) return 1;
    const x = weights[id];
    return typeof x === 'number' && x > 0 ? Math.min(1, x) : 0;
  };
  const qIds = Object.keys(b.queues).filter((id) => b.queues[id] > 0 && w(id) > 0).sort();
  const qCounts = share(qIds.map((id) => Math.min(b.queues[id] * QUEUE.perPerson * scale * w(id), QUEUE.maxFigures)),
    Math.floor(cap * QUEUE.share));
  const used = qCounts.reduce((s, x) => s + x, 0);
  const pIds = Object.keys(b.pistes).filter((id) => b.pistes[id] > 0 && w(id) > 0).sort();
  const lengthKm = (id: string): number => {
    const m = lengthsM?.[id];
    return typeof m === 'number' && Number.isFinite(m) && m > 0 ? m / 1000 : 1;
  };
  const pCounts = share(pIds.map((id) => b.pistes[id] * lengthKm(id) * FULL_PISTE_PER_KM * scale * w(id)), cap - used);
  return {
    pistes: pIds.map((id, i) => ({ id, count: pCounts[i] })).filter((p) => p.count > 0),
    queues: qIds.map((liftId, i) => ({ liftId, count: qCounts[i] })).filter((q) => q.count > 0),
  };
}

// ---------------------------------------------------------------- piste lines

/** One run down a piste: a centre line a skier follows from its top to its bottom. */
export interface PisteRun {
  /** The centre line, x, y, z, downhill. */
  points: Float64Array;
  /** Distance along the line at each point, m (0 at the top). */
  along: Float64Array;
  /** "Pace" at each point: the distance a skier at SKIER_SPEED[1] would cover on the flat in the time it takes to get
   *  there, slowed where the line climbs so that it never rises faster than MAX_CLIMB_MS (m, 0 at the top). */
  pace: Float64Array;
  /** The line's height at each point, never rising (the lowest so far from the top), m. */
  heights: Float64Array;
  /** At each point: the unit direction down the line (x, z), and the unit across it to the left (x, z), the mean of the
   *  two segments' there. */
  dirs: Float64Array; across: Float64Array;
  /** At each point: how far a skier may sway either side of the line there and stay on the piste, m (blended between
   *  points; 0 where segments join across a gap). */
  reach: Float64Array;
  /** The widest sway on the run, m: the length of its turns scales with it. */
  halfWidthM: number;
  lengthM: number;
}

/** A piste as runs; `seed` makes its figures' speeds, sways and colours its own (from its id). */
export interface PisteLine { id: string; runs: PisteRun[]; lengthM: number; seed: number }

/**
 * A run from a path (x, y, z, downhill, and the sway allowed at each point), or null where it has no length. With the
 * ground (`groundAt`), the path is followed every GROUND_STEP_M at the ground's height, and the sway is narrowed where
 * the ground across the run is so steep that a turn would climb faster than MAX_CLIMB_MS.
 */
function makeRun(line: number[], sway: number[], groundAt?: (x: number, z: number) => number): PisteRun | null {
  if (groundAt) {
    const dense: number[] = [];
    const dsway: number[] = [];
    for (let k = 0, j = 0; k + 2 < line.length; k += 3, j++) {
      if (k + 5 < line.length) {
        const n = Math.max(1, Math.ceil(Math.hypot(line[k + 3] - line[k], line[k + 5] - line[k + 2]) / GROUND_STEP_M));
        for (let i = 0; i < n; i++) {
          const u = i / n;
          const x = line[k] + u * (line[k + 3] - line[k]), z = line[k + 2] + u * (line[k + 5] - line[k + 2]);
          const g = groundAt(x, z);
          dense.push(x, Number.isFinite(g) ? g : line[k + 1] + u * (line[k + 4] - line[k + 1]), z);
          dsway.push(sway[j] + u * (sway[j + 1] - sway[j]));
        }
      } else {
        const g = groundAt(line[k], line[k + 2]);
        dense.push(line[k], Number.isFinite(g) ? g : line[k + 1], line[k + 2]);
        dsway.push(sway[j]);
      }
    }
    line = dense;
    sway = dsway;
  }
  const pts: number[] = [];
  const rs: number[] = [];
  for (let k = 0, j = 0; k + 2 < line.length; k += 3, j++) {
    const n = pts.length;
    if (n >= 3 && Math.hypot(line[k] - pts[n - 3], line[k + 1] - pts[n - 2], line[k + 2] - pts[n - 1]) < 0.01) {
      rs[rs.length - 1] = Math.min(rs[rs.length - 1], sway[j]);
      continue;
    }
    pts.push(line[k], line[k + 1], line[k + 2]);
    rs.push(sway[j]);
  }
  const count = pts.length / 3;
  if (count < 2) return null;
  const points = Float64Array.from(pts);
  const along = new Float64Array(count);
  const heights = new Float64Array(count);
  const seg = new Float64Array(2 * (count - 1));
  for (let i = 0; i < count; i++) {
    heights[i] = i === 0 ? points[1] : Math.min(heights[i - 1], points[3 * i + 1]);
    if (i === 0) continue;
    const dx = points[3 * i] - points[3 * i - 3];
    const dy = points[3 * i + 1] - points[3 * i - 2];
    const dz = points[3 * i + 2] - points[3 * i - 1];
    along[i] = along[i - 1] + Math.hypot(dx, dy, dz);
    const h = Math.hypot(dx, dz);
    seg[2 * i - 2] = h > 0 ? dx / h : 0;
    seg[2 * i - 1] = h > 0 ? dz / h : 0;
  }
  if (!(along[count - 1] > 0)) return null;
  const pace = new Float64Array(count);
  for (let i = 1; i < count; i++) {
    const len = along[i] - along[i - 1];
    const climb = len > 0 ? (points[3 * i + 1] - points[3 * i - 2]) / len : 0;
    pace[i] = pace[i - 1] + len / Math.min(1, MAX_CLIMB_MS / (SKIER_SPEED[1] * Math.max(1e-9, climb)));
  }
  const dirs = new Float64Array(2 * count);
  const across = new Float64Array(2 * count);
  for (let i = 0; i < count; i++) {
    const a = Math.max(0, i - 1), b = Math.min(count - 2, i);
    let dx = seg[2 * a] + seg[2 * b], dz = seg[2 * a + 1] + seg[2 * b + 1];
    let h = Math.hypot(dx, dz);
    // a turn right back on itself: the segment before's direction
    if (h < 1e-6) { dx = seg[2 * a]; dz = seg[2 * a + 1]; h = Math.hypot(dx, dz) || 1; }
    dirs[2 * i] = dx / h;
    dirs[2 * i + 1] = dz / h;
    // left of the way down, seen from above (x east, z south): (dz, −dx)
    across[2 * i] = dz / h;
    across[2 * i + 1] = -dx / h;
  }
  const reach = Float64Array.from(rs, (r) => Math.max(0, r));
  if (groundAt) {
    // a turn's track runs at most SWAY_SLANT across for each metre down; across ground of slope c it climbs by c times
    // that, less the run's own drop: narrowed until that stays under MAX_CLIMB_MS at the fastest speed
    for (let i = 0; i < count; i++) {
      const r = reach[i];
      if (!(r > 0)) continue;
      const x = points[3 * i], z = points[3 * i + 2];
      const ax = across[2 * i], az = across[2 * i + 1];
      // the steepest across it, over the whole sway and its middle half
      const across1 = (q: number) => Math.abs(groundAt(x + q * ax, z + q * az) - groundAt(x - q * ax, z - q * az)) / (2 * q);
      const cross = Math.max(across1(r), across1(r / 2), Math.abs(groundAt(x + r * ax, z + r * az) - groundAt(x, z)) / r,
        Math.abs(groundAt(x, z) - groundAt(x - r * ax, z - r * az)) / r);
      const j = Math.min(count - 1, i + 1), h = Math.max(0, i - 1);
      const drop = along[j] > along[h] ? Math.max(0, (points[3 * h + 1] - points[3 * j + 1]) / (along[j] - along[h])) : 0;
      if (Number.isFinite(cross) && cross > 0) reach[i] = r * Math.min(1, (MAX_CLIMB_MS / SKIER_SPEED[1] + 0.5 * drop) / (SWAY_SLANT * cross));
    }
  }
  return { points, along, pace, heights, dirs, across, reach, halfWidthM: Math.max(...reach), lengthM: along[count - 1] };
}

/** Signed distance from (x, z) to a closed ring of x, z points (even-odd: a ring round a hole counts it out): negative
 *  inside. */
function ringDistance(x: number, z: number, ring: ArrayLike<number>): number {
  let d = Infinity;
  let inside = false;
  for (let i = 0, j = ring.length - 2; i + 1 < ring.length; j = i, i += 2) {
    const ax = ring[j], az = ring[j + 1], bx = ring[i], bz = ring[i + 1];
    const ux = bx - ax, uz = bz - az;
    const len2 = ux * ux + uz * uz;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * ux + (z - az) * uz) / len2)) : 0;
    d = Math.min(d, Math.hypot(x - ax - t * ux, z - az - t * uz));
    if ((az > z) !== (bz > z) && x < ax + ((z - az) * (bx - ax)) / (bz - az)) inside = !inside;
  }
  return inside ? -d : d;
}

/** A path a skier follows on one segment: x, y, z downhill, and the sway allowed at each point (m). */
interface Path { pts: number[]; sway: number[] }

/**
 * A skier's paths over a piste area (a segment drawn as its outline): its line (highest outline point, centroid,
 * lowest) every AREA_STEP_M, each point that lies outside the outline or within AREA_EDGE_M of it moved that far
 * inside (where it can be), cut where the way between two points leaves the outline; the sway at each point as far as
 * the outline lets the way on either side of it stay inside, at most half the width less SIDE_MARGIN_M.
 */
function areaPaths(line: ArrayLike<number>, ring: ArrayLike<number>, widthM: number): Path[] {
  const samples: number[] = [];
  for (let k = 0; k + 5 < line.length; k += 3) {
    const len = Math.hypot(line[k + 3] - line[k], line[k + 5] - line[k + 2]);
    const n = Math.max(1, Math.ceil(len / AREA_STEP_M));
    for (let j = 0; j < n; j++) {
      const u = j / n;
      samples.push(line[k] + u * (line[k + 3] - line[k]), line[k + 1] + u * (line[k + 4] - line[k + 1]), line[k + 2] + u * (line[k + 5] - line[k + 2]));
    }
  }
  samples.push(line[line.length - 3], line[line.length - 2], line[line.length - 1]);
  // each point inside, AREA_EDGE_M from the edge
  const inner: (number[] | null)[] = [];
  for (let k = 0; k < samples.length; k += 3) {
    const [x, y, z] = [samples[k], samples[k + 1], samples[k + 2]];
    if (ringDistance(x, z, ring) <= -AREA_EDGE_M) { inner.push([x, y, z]); continue; }
    // the nearest point of the ring, and from it inwards
    let best: number[] | null = null;
    let bestD = Infinity;
    for (let i = 0, j = ring.length - 2; i + 1 < ring.length; j = i, i += 2) {
      const ax = ring[j], az = ring[j + 1], ux = ring[i] - ax, uz = ring[i + 1] - az;
      const len2 = ux * ux + uz * uz;
      if (!(len2 > 0)) continue;
      const t = Math.max(0, Math.min(1, ((x - ax) * ux + (z - az) * uz) / len2));
      const qx = ax + t * ux, qz = az + t * uz;
      const d = Math.hypot(x - qx, z - qz);
      if (d >= bestD) continue;
      const len = Math.sqrt(len2);
      for (const side of [1, -1]) {
        const px = qx + (side * -uz / len) * 1.5 * AREA_EDGE_M, pz = qz + (side * ux / len) * 1.5 * AREA_EDGE_M;
        if (ringDistance(px, pz, ring) <= -AREA_EDGE_M * 0.99) { best = [px, y, pz]; bestD = d; }
      }
    }
    inner.push(best);
  }
  // paths: runs of kept points whose ways between stay inside; the sway each way allows
  const paths: Path[] = [];
  let cur: { pts: number[]; clear: number[] } | null = null;
  const flush = () => {
    if (cur && cur.pts.length >= 6) {
      const n = cur.pts.length / 3;
      const sway = Array.from({ length: n }, (_, i) => Math.min(cur!.clear[Math.max(0, i - 1)], cur!.clear[Math.min(n - 2, i)]));
      paths.push({ pts: cur.pts, sway: sway.map((r) => Math.max(0, Math.min(r - 0.5, widthM / 2 - SIDE_MARGIN_M))) });
    }
    cur = null;
  };
  for (let i = 0; i < inner.length; i++) {
    const p = inner[i];
    if (!p) { flush(); continue; }
    if (!cur) { cur = { pts: [...p], clear: [] }; continue; }
    const n = cur.pts.length;
    const [ax, az] = [cur.pts[n - 3], cur.pts[n - 1]];
    const steps = Math.max(1, Math.ceil(Math.hypot(p[0] - ax, p[2] - az)));
    let clear = Infinity;
    for (let k = 0; k <= steps; k++) {
      const u = k / steps;
      clear = Math.min(clear, -ringDistance(ax + u * (p[0] - ax), az + u * (p[2] - az), ring));
    }
    if (!(clear > 0.5)) { flush(); cur = { pts: [...p], clear: [] }; continue; }
    cur.pts.push(...p);
    cur.clear.push(clear);
  }
  flush();
  return paths;
}

/**
 * A piste as runs: its segments' paths (a line segment's centre line, swaying half its width less SIDE_MARGIN_M; an
 * area's paths inside its outline, areaPaths) joined where one ends within half the narrower width of where another
 * starts (the sway goes to nothing at such a join: the way across the gap stays on the piste), each chain from a path
 * nothing runs into (or, where every one has one, from the highest) to where it ends; every path is in at least one
 * run.
 */
export function pisteLine(id: string, segments: readonly { line: ArrayLike<number>; widthM: number; area?: boolean;
  outline?: ArrayLike<number> | null }[], groundAt?: (x: number, z: number) => number): PisteLine {
  const paths: (Path & { half: number })[] = [];
  for (const sg of segments) {
    if (sg.line.length < 6) continue;
    if (sg.area && sg.outline && sg.outline.length >= 6) {
      for (const p of areaPaths(sg.line, sg.outline, sg.widthM)) paths.push({ ...p, half: sg.widthM / 2 });
    } else {
      const pts = Array.from(sg.line);
      paths.push({ pts, sway: pts.filter((_, k) => k % 3 === 0).map(() => Math.max(0, sg.widthM / 2 - SIDE_MARGIN_M)), half: sg.widthM / 2 });
    }
  }
  const first = (p: Path) => [p.pts[0], p.pts[2]];
  const last = (p: Path) => [p.pts[p.pts.length - 3], p.pts[p.pts.length - 1]];
  const gap = (a: Path, b: Path) => Math.hypot(last(a)[0] - first(b)[0], last(a)[1] - first(b)[1]);
  const next = paths.map((a) => paths.findIndex((b) => b !== a && gap(a, b) <= Math.min(a.half, b.half)));
  const into = new Set(next.filter((j) => j >= 0));
  const covered = new Set<number>();
  const runs: PisteRun[] = [];
  const chainFrom = (start: number): void => {
    const chain: number[] = [];
    for (let i = start; i >= 0 && !chain.includes(i); i = next[i]) chain.push(i);
    const line: number[] = [];
    const sway: number[] = [];
    chain.forEach((i, c) => {
      covered.add(i);
      const p = paths[i];
      const s = [...p.sway];
      if (c > 0 && gap(paths[chain[c - 1]], p) > 0.5) { sway[sway.length - 1] = 0; s[0] = 0; }
      line.push(...p.pts);
      sway.push(...s);
    });
    const run = makeRun(line, sway, groundAt);
    if (run) runs.push(run);
  };
  paths.forEach((_, i) => { if (!into.has(i)) chainFrom(i); });
  // what no chain reached (paths that all run into one another): from the highest left
  for (;;) {
    const rest = paths.map((_, i) => i).filter((i) => !covered.has(i));
    if (rest.length === 0) break;
    chainFrom(rest.reduce((a, b) => (paths[b].pts[1] > paths[a].pts[1] ? b : a)));
  }
  let seed = 0;
  for (let i = 0; i < id.length; i++) seed = (Math.imul(seed, 31) + id.charCodeAt(i)) | 0;
  return { id, runs, lengthM: runs.reduce((t, r) => t + r.lengthM, 0), seed };
}

/** Every piste of the features as runs (pisteLine), by id; pistes without a usable segment are left out. */
export function pisteLines(f: Pick<MapFeatures, 'pistes' | 'segments'>, groundAt?: (x: number, z: number) => number): Map<string, PisteLine> {
  const out = new Map<string, PisteLine>();
  for (const p of f.pistes) {
    const line = pisteLine(p.id, p.segments.map((i) => f.segments[i]).filter((s) => s !== undefined), groundAt);
    if (line.runs.length > 0) out.set(p.id, line);
  }
  return out;
}

// ---------------------------------------------------------------- skiers

/** A figure's k-th number in [0, 1), from its index alone. */
export function figureHash(index: number, k: number): number {
  let h = Math.imul((index | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(k + 1, 0xc2b2ae35);
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const smooth = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
const TAU = 2 * Math.PI;

/** The run a figure follows: one of the piste's, chosen by its index in proportion to their lengths. */
function runOf(piste: PisteLine, index: number): PisteRun {
  const runs = piste.runs;
  if (runs.length === 1) return runs[0];
  let left = figureHash(index, 0) * piste.lengthM;
  for (const r of runs) {
    if (left < r.lengthM) return r;
    left -= r.lengthM;
  }
  return runs[runs.length - 1];
}

/**
 * Skier `index` on its piste at time tSec (s, any origin): writes its place to `out` (x, z on the piste, y the run's
 * height there, which never rises: the drawing stands it on the ground as drawn) and, when given, its heading to
 * `heading` (a unit vector, x and z). It runs down one of the piste's runs at its own speed (SKIER_SPEED, along the
 * run), swaying across the width in turns of its own length, no farther than half the width less SIDE_MARGIN_M from the centre line,
 * and starts again at the top when it reaches the bottom. Returns how present it is, 0..1: it fades in over the top
 * END_FADE_M of the run and out over the bottom ones, so the loop shows no jump. A piste without runs: 0, nothing
 * written.
 */
export function skierAt(piste: PisteLine, index: number, tSec: number, out: XYZ, heading?: { x: number; z: number }): number {
  if (piste.runs.length === 0) return 0;
  // the piste's own figures: not the same runs, speeds and sways on every piste
  index = (index + piste.seed) | 0;
  const run = runOf(piste, index);
  const L = run.lengthM;
  const v = SKIER_SPEED[0] + (SKIER_SPEED[1] - SKIER_SPEED[0]) * figureHash(index, 1);
  // where on the run, by its pace (slower where it climbs)
  const { along, pace, points, heights, dirs, across } = run;
  const P = pace[pace.length - 1];
  let tau = (figureHash(index, 2) * P + v * tSec) % P;
  if (tau < 0) tau += P;
  let lo = 0, hi = along.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (pace[mid] <= tau) lo = mid;
    else hi = mid;
  }
  const u = pace[hi] > pace[lo] ? (tau - pace[lo]) / (pace[hi] - pace[lo]) : 0;
  const span = along[hi] - along[lo];
  const s = along[lo] + u * span;
  const cx = points[3 * lo] + u * (points[3 * hi] - points[3 * lo]);
  const cz = points[3 * lo + 2] + u * (points[3 * hi + 2] - points[3 * lo + 2]);
  // across: the points' own, blended along the segment (no turn at a point), as a unit vector
  let ax = across[2 * lo] + u * (across[2 * hi] - across[2 * lo]);
  let az = across[2 * lo + 1] + u * (across[2 * hi + 1] - across[2 * lo + 1]);
  const al = Math.hypot(ax, az);
  if (al > 1e-6) { ax /= al; az /= al; } else { ax = across[2 * lo]; az = across[2 * lo + 1]; }
  // the sway
  const share = SWAY_SHARE[0] + (SWAY_SHARE[1] - SWAY_SHARE[0]) * figureHash(index, 3);
  const reach = (run.reach[lo] + u * (run.reach[hi] - run.reach[lo])) * share;
  const wave = Math.max(SWAY_MIN_M, run.halfWidthM * share * (SWAY_WAVE[0] + (SWAY_WAVE[1] - SWAY_WAVE[0]) * figureHash(index, 4)));
  const angle = TAU * (s / wave + figureHash(index, 5));
  const side = reach * Math.sin(angle);
  out.x = cx + side * ax;
  out.z = cz + side * az;
  out.y = heights[lo] + u * (heights[hi] - heights[lo]);
  if (heading) {
    const dx = dirs[2 * lo] + u * (dirs[2 * hi] - dirs[2 * lo]);
    const dz = dirs[2 * lo + 1] + u * (dirs[2 * hi + 1] - dirs[2 * lo + 1]);
    const slant = (reach * TAU * Math.cos(angle)) / wave;
    const hx = dx + slant * ax, hz = dz + slant * az;
    const h = Math.hypot(hx, hz) || 1;
    heading.x = hx / h;
    heading.z = hz / h;
  }
  const fade = Math.min(END_FADE_M, L / 3);
  return smooth(s / fade) * smooth((L - s) / fade);
}

// ---------------------------------------------------------------- queues

/**
 * Where a queue starts: from the station's point `station` along `bearing` (radians clockwise from north, −z), past
 * its building (a circle of radius footprintM round the point; 0 where there is none) by QUEUE.clearM; at the station's
 * height.
 */
export function queueEntrance(station: XYZ, footprintM: number, bearing: number, out: XYZ): void {
  const d = Math.max(0, footprintM) + QUEUE.clearM;
  out.x = station.x + d * Math.sin(bearing);
  out.y = station.y;
  out.z = station.z - d * Math.cos(bearing);
}

/**
 * Spot `index` (0: the front) of a queue starting at `station` (queueEntrance) and growing along `bearing` (radians
 * clockwise from north): QUEUE.perRow spots abreast in each row, walked as a snake, rows QUEUE.rowM apart; at the
 * start's height.
 */
export function queueSpot(station: XYZ, bearing: number, index: number, out: XYZ): void {
  const per = QUEUE.perRow;
  const row = Math.floor(index / per);
  const c = index - row * per;
  const col = row % 2 === 1 ? per - 1 - c : c;
  const side = (col - (per - 1) / 2) * QUEUE.spotM;
  const back = row * QUEUE.rowM;
  const dx = Math.sin(bearing), dz = -Math.cos(bearing);
  // across: the bearing turned a quarter clockwise
  const ax = -dz, az = dx;
  out.x = station.x + back * dx + side * ax;
  out.y = station.y;
  out.z = station.z + back * dz + side * az;
}

/** The point `p` spots back along a queue's spots (x, y, z each; at least one): between spots, and before the first
 *  as far again as the second is behind it. */
export function alongSpots(spots: ArrayLike<number>, p: number, out: XYZ): void {
  const n = Math.floor(spots.length / 3);
  if (n === 1 || p <= 0) {
    const t = n === 1 ? 0 : -p;
    out.x = spots[0] + t * (spots[0] - spots[3]);
    out.y = spots[1] + t * (spots[1] - spots[4]);
    out.z = spots[2] + t * (spots[2] - spots[5]);
    return;
  }
  const i = Math.min(Math.floor(p), n - 1);
  const j = Math.min(i + 1, n - 1);
  const u = Math.min(1, p - i);
  out.x = spots[3 * i] + u * (spots[3 * j] - spots[3 * i]);
  out.y = spots[3 * i + 1] + u * (spots[3 * j + 1] - spots[3 * i + 1]);
  out.z = spots[3 * i + 2] + u * (spots[3 * j + 2] - spots[3 * i + 2]);
}

/**
 * Where in its queue place `k` stands at tSec, in spots from the front (fractional while moving up; −1: gone into the
 * station): k, less the move up in the last QUEUE.moveShare of every `periodS`.
 */
export function queuePlace(k: number, tSec: number, periodS: number): number {
  const u = tSec / periodS - Math.floor(tSec / periodS);
  return k - smooth((u - (1 - QUEUE.moveShare)) / QUEUE.moveShare);
}

/**
 * How present the person standing `p` spots back (queuePlace) is in a queue `n` long (n may be fractional, while its
 * count changes): the front one fades out as it walks into the station, the one at the back in as far as the length
 * reaches it; continuous in p and in n.
 */
export function queuePresence(n: number, p: number): number {
  const c = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x);
  // (a queue shorter than one person: that one, as much as there is of it)
  return c(n - p) * c(1 + p) * c(n);
}

/**
 * Place `k` (0..ceil(n)) of a queue of `n` people (n may be fractional) at time tSec: in the spots (x, y, z each, the
 * front first; the queue fills as many as there are), each person standing on a spot and moving up one spot in the last
 * QUEUE.moveShare of every `periodS` (queuePlace): the front one walks into the station and fades out, a new one fades
 * in at the back, so n stand in it all the time (queuePresence). Writes the place to `out` and, when given, the way the
 * person faces (along the snake, to the front) to `heading`; returns how present the person is, 0..1. The person at
 * place k is queueIdentity(k, tSec, periodS): after each move the same people stand one place further forward.
 */
export function queueFigureAt(spots: ArrayLike<number>, n: number, k: number, tSec: number, periodS: number, out: XYZ,
  heading?: { x: number; z: number }): number {
  if (!(n > 0) || k < 0 || k > Math.ceil(n) || spots.length < 3) return 0;
  const p = queuePlace(k, tSec, periodS);
  alongSpots(spots, p, out);
  if (heading) {
    const ahead: XYZ = { x: 0, y: 0, z: 0 };
    const behind: XYZ = { x: 0, y: 0, z: 0 };
    alongSpots(spots, Math.max(-1, Math.ceil(p) - 1), ahead);
    alongSpots(spots, Math.ceil(p), behind);
    const hx = ahead.x - behind.x, hz = ahead.z - behind.z;
    const h = Math.hypot(hx, hz);
    if (h > 1e-9) { heading.x = hx / h; heading.z = hz / h; }
  }
  return queuePresence(n, p);
}

/** Who stands at place k of a queue at tSec (queueFigureAt): a number that moves forward with the person. */
export function queueIdentity(k: number, tSec: number, periodS: number): number {
  return k + Math.floor(tSec / periodS);
}

// ---------------------------------------------------------------- status

/**
 * Whether a piste or lift (its map id) is shown open, closed or unknown: from the matched resort status (LiveMatches
 * `pistes` or `lifts`), null when the status is switched off. 'limited' is open; an id the status does not name is
 * unknown. The figures take unknown as open: only 'closed' takes them off.
 */
export function shownStatus(states: ReadonlyMap<string, State> | null, id: string): 'open' | 'closed' | 'unknown' {
  const s = states?.get(id);
  return s === 'open' || s === 'limited' ? 'open' : s === 'closed' ? 'closed' : 'unknown';
}
