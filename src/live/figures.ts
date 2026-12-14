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
export const PLAN_FIGURES = 1000;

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
/** Segments of one piste whose end and start lie this close are one run, m. */
const JOIN_M = 30;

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
  /** The line's height at each point, never rising (the lowest so far from the top), m. */
  heights: Float64Array;
  /** At each point: the unit direction down the line (x, z), and the unit across it to the left (x, z), the mean of the
   *  two segments' there. */
  dirs: Float64Array; across: Float64Array;
  /** Half the narrowest width of the segments joined into it, m. */
  halfWidthM: number;
  lengthM: number;
}

export interface PisteLine { id: string; runs: PisteRun[]; lengthM: number }

/** A run from a centre line (x, y, z, downhill), or null where it has no length. */
function makeRun(line: number[], halfWidthM: number): PisteRun | null {
  const pts: number[] = [];
  for (let k = 0; k + 2 < line.length; k += 3) {
    const n = pts.length;
    if (n >= 3 && Math.hypot(line[k] - pts[n - 3], line[k + 1] - pts[n - 2], line[k + 2] - pts[n - 1]) < 0.01) continue;
    pts.push(line[k], line[k + 1], line[k + 2]);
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
  return { points, along, heights, dirs, across, halfWidthM, lengthM: along[count - 1] };
}

/**
 * A piste as runs: its segments (centre lines downhill, widths) joined where one ends within JOIN_M of where another
 * starts, each chain from a segment nothing runs into (or, where every one has one, from the highest) to where it
 * ends; every segment is in at least one run.
 */
export function pisteLine(id: string, segments: readonly { line: ArrayLike<number>; widthM: number }[]): PisteLine {
  const segs = segments.filter((s) => s.line.length >= 6);
  const first = (s: { line: ArrayLike<number> }) => [s.line[0], s.line[2]];
  const last = (s: { line: ArrayLike<number> }) => [s.line[s.line.length - 3], s.line[s.line.length - 1]];
  const next = segs.map((a) => segs.findIndex((b) => b !== a && Math.hypot(last(a)[0] - first(b)[0], last(a)[1] - first(b)[1]) <= JOIN_M));
  const into = new Set(next.filter((j) => j >= 0));
  const covered = new Set<number>();
  const runs: PisteRun[] = [];
  const chainFrom = (start: number): void => {
    const chain: number[] = [];
    for (let i = start; i >= 0 && !chain.includes(i); i = next[i]) chain.push(i);
    const line: number[] = [];
    let half = Infinity;
    for (const i of chain) {
      covered.add(i);
      line.push(...Array.from(segs[i].line));
      half = Math.min(half, segs[i].widthM / 2);
    }
    const run = makeRun(line, Number.isFinite(half) && half > 0 ? half : SIDE_MARGIN_M);
    if (run) runs.push(run);
  };
  segs.forEach((_, i) => { if (!into.has(i)) chainFrom(i); });
  // what no chain reached (segments that all run into one another): from the highest left
  for (;;) {
    const rest = segs.map((_, i) => i).filter((i) => !covered.has(i));
    if (rest.length === 0) break;
    chainFrom(rest.reduce((a, b) => (segs[b].line[1] > segs[a].line[1] ? b : a)));
  }
  return { id, runs, lengthM: runs.reduce((s, r) => s + r.lengthM, 0) };
}

/** Every piste of the features as runs (pisteLine), by id; pistes without a usable segment are left out. */
export function pisteLines(f: Pick<MapFeatures, 'pistes' | 'segments'>): Map<string, PisteLine> {
  const out = new Map<string, PisteLine>();
  for (const p of f.pistes) {
    const line = pisteLine(p.id, p.segments.map((i) => f.segments[i]).filter((s) => s !== undefined));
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
  const run = runOf(piste, index);
  const L = run.lengthM;
  const v = SKIER_SPEED[0] + (SKIER_SPEED[1] - SKIER_SPEED[0]) * figureHash(index, 1);
  let s = (figureHash(index, 2) * L + v * tSec) % L;
  if (s < 0) s += L;
  // the point of the line at s
  const { along, points, heights, dirs, across } = run;
  let lo = 0, hi = along.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (along[mid] <= s) lo = mid;
    else hi = mid;
  }
  const span = along[hi] - along[lo];
  const u = span > 0 ? (s - along[lo]) / span : 0;
  const cx = points[3 * lo] + u * (points[3 * hi] - points[3 * lo]);
  const cz = points[3 * lo + 2] + u * (points[3 * hi + 2] - points[3 * lo + 2]);
  // across: the points' own, blended along the segment (no turn at a point), as a unit vector
  let ax = across[2 * lo] + u * (across[2 * hi] - across[2 * lo]);
  let az = across[2 * lo + 1] + u * (across[2 * hi + 1] - across[2 * lo + 1]);
  const al = Math.hypot(ax, az);
  if (al > 1e-6) { ax /= al; az /= al; } else { ax = across[2 * lo]; az = across[2 * lo + 1]; }
  // the sway
  const reach = Math.max(0, run.halfWidthM - SIDE_MARGIN_M) * (SWAY_SHARE[0] + (SWAY_SHARE[1] - SWAY_SHARE[0]) * figureHash(index, 3));
  const wave = Math.max(SWAY_MIN_M, reach * (SWAY_WAVE[0] + (SWAY_WAVE[1] - SWAY_WAVE[0]) * figureHash(index, 4)));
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
