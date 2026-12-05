/**
 * The live engine's per-frame questions (see engine.ts): rain at a place or over the radar grid, and the cloud layers,
 * wind and drift now. Nothing here allocates in steady state; the answers are objects owned by the sampler and
 * overwritten by the next call: read them at once, never keep them.
 */
import { SUMMIT, VALLEY } from '../snow/params';
import type { LiveSnapshot, XZ } from './engine';
import { RADAR_BOX, frameAt, isForecast, rateAt, worldToCell, type RadarSeries } from './radar';
import { SKY, driftAt, skyAt, type CloudLayer, type SkyInputs, type SkyState } from './sky';

const HOUR = 3_600_000;

// ---------------------------------------------------------------------------------------------------- per-frame sampler

/** Precipitation at a place and time. `available` false: no radar data there or then; the rate is then 0 but means
 *  "not known", never "dry". */
export interface PrecipSample { available: boolean; rateMmH: number; forecast: boolean }

/** One cloud layer now, with its kind as weights (they add up to 1): a deck turning from fog into stratus between two
 *  hours carries both, so the renderer can blend instead of switching at the half hour. */
export interface CloudSlot { baseM: number; topM: number; cover: number; fog: number; low: number; mid: number; high: number }

export interface CloudsNow {
  /** False when the sky is not shown (a station's report missing or gone): `count` is then 0. */
  available: boolean;
  timeMs: number;
  /** Layers in `layers[0..count)`, ordered by base. Overlapping layers (one fading out while another fades in)
   *  add in density: draw them additively. */
  count: number;
  layers: CloudSlot[];
  valleyCover: number; summitCover: number;
  /** 0..1, blended between the hours (where SkyState switches at the half hour). */
  summitInCloud: number; seaOfFog: number;
  visibilityValleyM: number; visibilitySummitM: number;
  windValley: XZ; windSummit: XZ;
  /** How far the air at the valley and at the summit station has moved (m, world axes), continuous in time and across
   *  refetches of the weather: offset cloud textures by it. Any height: driftAtHeight. */
  driftValley: XZ; driftSummit: XZ;
  amountSource: 'observed' | 'forecast';
}

export interface LiveSampler {
  /** Rate at world (x, z) at tMs, the newest radar cross-faded with the one it replaced. Reused object. */
  precipAt(snap: LiveSnapshot, x: number, z: number, tMs: number): PrecipSample;
  /** Rates at every radar cell centre (RADAR_BOX rows × cols, north row first) into `out`; false (and zeros) when not
   *  available at tMs. */
  precipFrame(snap: LiveSnapshot, tMs: number, out: Float32Array): boolean;
  /** The cloud layers, wind and drift at tMs. Reused object. Equal to skyAt's layers (kind aside). */
  cloudsAt(snap: LiveSnapshot, tMs: number): CloudsNow;
}

const KINDS: readonly CloudLayer['kind'][] = ['fog', 'low', 'mid', 'high'];
const MAX_SLOTS = SKY.maxLayersBetweenHours;
export const heightShare = (h: number): number => Math.min(1, Math.max(0, (h - VALLEY.elev) / (SUMMIT.elev - VALLEY.elev)));

/** Drift at `heightM` from a CloudsNow, into `out` (returned). */
export function driftAtHeight(c: CloudsNow, heightM: number, out: XZ): XZ {
  const f = heightShare(heightM);
  out.x = c.driftValley.x + (c.driftSummit.x - c.driftValley.x) * f;
  out.z = c.driftValley.z + (c.driftSummit.z - c.driftValley.z) * f;
  return out;
}

/** The hour grid skyAt uses for a set of inputs: first whole hour and number of hours. */
const GRIDS = new WeakMap<SkyInputs, { t0: number; n: number }>();
function grid(inp: SkyInputs): { t0: number; n: number } {
  let g = GRIDS.get(inp);
  if (g) return g;
  let lo = Infinity, hi = -Infinity;
  for (const r of [...inp.valley, ...inp.summit]) {
    const t = Math.floor(Date.parse(r.timestamp) / HOUR) * HOUR;
    if (!Number.isFinite(t)) continue;
    lo = Math.min(lo, t); hi = Math.max(hi, t);
  }
  g = Number.isFinite(lo) ? { t0: lo, n: (hi - lo) / HOUR + 1 } : { t0: 0, n: 0 };
  GRIDS.set(inp, g);
  return g;
}

/** Matching of the layers of two whole hours, as sky.ts's blendLayers does it, kept as numbers per slot. */
interface Plan {
  inp: SkyInputs | null; i: number; held: boolean; tA: number;
  n: number;
  base0: Float64Array; base1: Float64Array; top0: Float64Array; top1: Float64Array; cov0: Float64Array; cov1: Float64Array;
  kind0: Int8Array; kind1: Int8Array;
  A: SkyState | null; B: SkyState | null;
  driftV: XZ; driftS: XZ;
}

const sameDeck = (a: CloudLayer['kind'], b: CloudLayer['kind']): boolean =>
  a === b || (a === 'fog' && b === 'low') || (a === 'low' && b === 'fog');

function makePlan(p: Plan, inp: SkyInputs, i: number, held: boolean): void {
  const g = grid(inp);
  const tA = g.t0 + i * HOUR;
  const A = skyAt(inp, tA);
  const B = held ? A : skyAt(inp, tA + HOUR);
  const la = A.layers, lb = held ? [] : B.layers;
  let n = 0;
  const put = (p0: CloudLayer, p1: CloudLayer, c0: number, c1: number): void => {
    if (n >= MAX_SLOTS) return;
    p.base0[n] = p0.baseM; p.base1[n] = p1.baseM; p.top0[n] = p0.topM; p.top1[n] = p1.topM;
    p.cov0[n] = c0; p.cov1[n] = c1; p.kind0[n] = KINDS.indexOf(p0.kind); p.kind1[n] = KINDS.indexOf(p1.kind);
    n++;
  };
  const used = new Set<number>();
  for (const a of la) {
    if (held) { put(a, a, a.cover, a.cover); continue; }
    const close = (q: CloudLayer): boolean =>
      Math.abs(q.baseM - a.baseM) <= SKY.crossfadeJumpM && Math.abs(q.topM - a.topM) <= SKY.crossfadeJumpM;
    let j = lb.findIndex((q, k) => !used.has(k) && q.kind === a.kind && close(q));
    if (j < 0) j = lb.findIndex((q, k) => !used.has(k) && sameDeck(a.kind, q.kind) && close(q));
    if (j < 0) { put(a, a, a.cover, 0); continue; }
    used.add(j);
    put(a, lb[j], a.cover, lb[j].cover);
  }
  lb.forEach((q, k) => { if (!used.has(k)) put(q, q, 0, q.cover); });
  p.inp = inp; p.i = i; p.held = held; p.tA = tA; p.n = n; p.A = A; p.B = B;
  p.driftV = driftAt(inp, VALLEY.elev, tA);
  p.driftS = driftAt(inp, SUMMIT.elev, tA);
}

const emptyClouds = (): CloudsNow => ({
  available: false, timeMs: 0, count: 0,
  layers: Array.from({ length: MAX_SLOTS }, () => ({ baseM: 0, topM: 0, cover: 0, fog: 0, low: 0, mid: 0, high: 0 })),
  valleyCover: 0, summitCover: 0, summitInCloud: 0, seaOfFog: 0, visibilityValleyM: 0, visibilitySummitM: 0,
  windValley: { x: 0, z: 0 }, windSummit: { x: 0, z: 0 }, driftValley: { x: 0, z: 0 }, driftSummit: { x: 0, z: 0 },
  amountSource: 'forecast',
});

/** A sampler for the per-frame questions. Keep one per renderer; its answers are reused objects. */
export function createSampler(): LiveSampler {
  const sample: PrecipSample = { available: false, rateMmH: 0, forecast: false };
  let scratch = new Float32Array(RADAR_BOX.rows * RADAR_BOX.cols);
  const clouds = emptyClouds();
  const plan: Plan = {
    inp: null, i: -1, held: false, tA: 0, n: 0,
    base0: new Float64Array(MAX_SLOTS), base1: new Float64Array(MAX_SLOTS), top0: new Float64Array(MAX_SLOTS),
    top1: new Float64Array(MAX_SLOTS), cov0: new Float64Array(MAX_SLOTS), cov1: new Float64Array(MAX_SLOTS),
    kind0: new Int8Array(MAX_SLOTS), kind1: new Int8Array(MAX_SLOTS), A: null, B: null,
    driftV: { x: 0, z: 0 }, driftS: { x: 0, z: 0 },
  };
  const vals = { base: new Float64Array(MAX_SLOTS), top: new Float64Array(MAX_SLOTS), cov: new Float64Array(MAX_SLOTS) };
  const taken = new Uint8Array(MAX_SLOTS);

  /** Whether series s has data at (col, row, tMs): inside the box and within its frames. */
  const covers = (s: RadarSeries, x: number, z: number, tMs: number): boolean => {
    if (!(tMs >= s.timesMs[0] && tMs <= s.timesMs[s.timesMs.length - 1])) return false;
    const c = worldToCell(x, z);
    return c.col >= -0.5 && c.col <= RADAR_BOX.cols - 0.5 && c.row >= -0.5 && c.row <= RADAR_BOX.rows - 0.5;
  };

  return {
    precipAt(snap, x, z, tMs) {
      const s = snap.radar, p = snap.radarPrevious;
      const hasNew = s !== null && covers(s, x, z, tMs);
      const hasOld = p !== null && covers(p, x, z, tMs);
      sample.available = hasNew || hasOld;
      if (!sample.available) { sample.rateMmH = 0; sample.forecast = false; return sample; }
      const w = hasNew && hasOld ? snap.radarWeight : hasNew ? 1 : 0;
      const a = hasNew ? rateAt(s as RadarSeries, x, z, tMs) : 0;
      const b = hasOld ? rateAt(p as RadarSeries, x, z, tMs) : 0;
      sample.rateMmH = w * a + (1 - w) * b;
      sample.forecast = isForecast((hasNew ? s : p) as RadarSeries, tMs);
      return sample;
    },
    precipFrame(snap, tMs, out) {
      const s = snap.radar, p = snap.radarPrevious;
      const inSpan = (q: RadarSeries | null): q is RadarSeries =>
        q !== null && tMs >= q.timesMs[0] && tMs <= q.timesMs[q.timesMs.length - 1];
      const hasNew = inSpan(s), hasOld = inSpan(p);
      if (!hasNew && !hasOld) { out.fill(0); return false; }
      if (hasNew) frameAt(s, tMs, out);
      if (!hasOld) return true;
      if (!hasNew) { frameAt(p, tMs, out); return true; }
      if (scratch.length !== out.length) scratch = new Float32Array(out.length);
      frameAt(p, tMs, scratch);
      const w = snap.radarWeight;
      for (let k = 0; k < out.length; k++) out[k] = w * out[k] + (1 - w) * scratch[k];
      return true;
    },
    cloudsAt(snap, tMs) {
      const inp = snap.skyInputs;
      clouds.timeMs = tMs;
      const g = inp ? grid(inp) : null;
      if (!inp || !g || g.n === 0 || !Number.isFinite(tMs)) {
        clouds.available = false; clouds.count = 0;
        return clouds;
      }
      clouds.available = true;
      const x = (tMs - g.t0) / HOUR;
      const i = !(x > 0) ? 0 : x >= g.n - 1 ? g.n - 1 : Math.floor(x);
      const held = !(x > 0) || x >= g.n - 1;
      if (plan.inp !== inp || plan.i !== i || plan.held !== held) makePlan(plan, inp, i, held);
      const A = plan.A as SkyState, B = plan.B as SkyState;
      const a = held ? 0 : (tMs - plan.tA) / HOUR;            // as skyAt: the fraction from the hour itself
      // layers, then ordered by base (then top) without allocating
      let n = 0;
      for (let k = 0; k < plan.n; k++) {
        const cov = lerpA(plan.cov0[k], plan.cov1[k], a);
        vals.base[k] = lerpA(plan.base0[k], plan.base1[k], a);
        vals.top[k] = lerpA(plan.top0[k], plan.top1[k], a);
        vals.cov[k] = cov;
        taken[k] = cov > 0 ? 0 : 1;
        if (cov > 0) n++;
      }
      for (let o = 0; o < n; o++) {
        let m = -1;
        for (let k = 0; k < plan.n; k++) {
          if (taken[k]) continue;
          if (m < 0 || vals.base[k] < vals.base[m] || (vals.base[k] === vals.base[m] && vals.top[k] < vals.top[m])) m = k;
        }
        taken[m] = 1;
        const l = clouds.layers[o];
        l.baseM = vals.base[m]; l.topM = vals.top[m]; l.cover = vals.cov[m];
        l.fog = 0; l.low = 0; l.mid = 0; l.high = 0;
        const k0 = plan.kind0[m], k1 = plan.kind1[m];
        // a fading layer is entirely its own kind; a matched pair moves from A's kind to B's
        const w1 = plan.cov0[m] === 0 ? 1 : plan.cov1[m] === 0 ? 0 : a;
        addKind(l, k0, 1 - w1);
        addKind(l, k1, w1);
      }
      clouds.count = n;
      clouds.valleyCover = lerpA(A.valleyCover, B.valleyCover, a);
      clouds.summitCover = lerpA(A.summitCover, B.summitCover, a);
      clouds.summitInCloud = lerpA(A.summitInCloud ? 1 : 0, B.summitInCloud ? 1 : 0, a);
      clouds.seaOfFog = lerpA(A.seaOfFog ? 1 : 0, B.seaOfFog ? 1 : 0, a);
      clouds.visibilityValleyM = lerpA(A.visibilityValleyM, B.visibilityValleyM, a);
      clouds.visibilitySummitM = lerpA(A.visibilitySummitM, B.visibilitySummitM, a);
      clouds.windValley.x = lerpA(A.windValley.x, B.windValley.x, a); clouds.windValley.z = lerpA(A.windValley.z, B.windValley.z, a);
      clouds.windSummit.x = lerpA(A.windSummit.x, B.windSummit.x, a); clouds.windSummit.z = lerpA(A.windSummit.z, B.windSummit.z, a);
      // drift: driftAt's integral of the piecewise-linear wind, from the plan's hour on (held: straight on), plus offset
      const f = held ? x - i : a;
      integrate(plan.driftV, A.windValley, B.windValley, snap.driftOffset.valley, f, clouds.driftValley);
      integrate(plan.driftS, A.windSummit, B.windSummit, snap.driftOffset.summit, f, clouds.driftSummit);
      clouds.amountSource = tMs < inp.observedUntilMs ? 'observed' : 'forecast';
      return clouds;
    },
  };
}

const lerpA = (u: number, v: number, a: number): number => u + (v - u) * a;

/** driftAt's integral of the piecewise-linear wind p → q over the fraction f of an hour from c, plus the offset. */
function integrate(c: XZ, p: XZ, q: XZ, off: XZ, f: number, out: XZ): void {
  const k = HOUR / 1000;
  out.x = c.x + k * (f * p.x + ((f * f) / 2) * (q.x - p.x)) + off.x;
  out.z = c.z + k * (f * p.z + ((f * f) / 2) * (q.z - p.z)) + off.z;
}

function addKind(l: CloudSlot, kind: number, w: number): void {
  if (kind === 0) l.fog += w; else if (kind === 1) l.low += w; else if (kind === 2) l.mid += w; else l.high += w;
}

