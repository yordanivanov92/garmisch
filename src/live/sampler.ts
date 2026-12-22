/**
 * The live engine's per-frame questions (see engine.ts): rain at a place or over the radar grid, and the cloud layers,
 * wind and drift now. Nothing here allocates in steady state; the answers are objects owned by the sampler and
 * overwritten by the next call: read them at once, never keep them.
 *
 * Times (`tMs`) are in the engine's clock, never Date.now(): the snapshot's `nowMs` (liveNow, the servers' time while
 * the device clock is known to differ) plus the time since the snapshot was taken, as `sampleTime(snap, elapsedMs)`
 * gives it (elapsed from a monotonic clock such as performance.now()), or a time the user picks on the time control
 * counted from it. With the device clock off, Date.now() would draw the clouds of another hour and put the radar
 * outside its frames ("not available"); while the clocks agree the two are the same, so no test of the ordinary case
 * catches it.
 */
import { SUMMIT, VALLEY } from '../snow/params';
import { lapse } from '../snow/weather';
import { LIVE, NOTICES, type LiveSnapshot, type XZ } from './engine';
import { RADAR_BOX, cellCol, cellRow, frameAt, inBox, inSpan, isForecast, rateInto, type RadarSeries, type RateQuery } from './radar';
import { SKY, betweenStations, driftAt, matchLayers, skyAt, type CloudLayer, type SkyInputs, type SkyState } from './sky';

const HOUR = 3_600_000;

/** The time to sample at, in the engine's clock: the snapshot's time plus `elapsedMs` since it was taken (0: the
 *  snapshot's own time; from a monotonic clock, never Date.now()). */
export function sampleTime(snap: LiveSnapshot, elapsedMs = 0): number {
  return snap.nowMs + elapsedMs;
}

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
  /** Layers in `layers[0..count)` (at most CLOUD_SLOTS), ordered by base. Overlapping layers (one fading out while
   *  another fades in, between two hours or after new weather) add in density: draw them additively. */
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

/** Every `tMs` is a time of the engine's clock (sampleTime(snap, elapsedMs)), never Date.now(): see the module header. */
export interface LiveSampler {
  /** Rate at world (x, z) at tMs (engine's clock: sampleTime), the newest radar cross-faded with the one it replaced.
   *  Reused object. */
  precipAt(snap: LiveSnapshot, x: number, z: number, tMs: number): PrecipSample;
  /** Rates at every radar cell centre (RADAR_BOX rows × cols, north row first) into `out`; false (and zeros) when not
   *  available at tMs (engine's clock: sampleTime). */
  precipFrame(snap: LiveSnapshot, tMs: number, out: Float32Array): boolean;
  /** The cloud layers, wind and drift at tMs (engine's clock: sampleTime). Reused object. Equal to skyAt's layers (kind aside), except while new
   *  weather is faded in (snapshot's skyFading): then the layers of both, cover weighted, and every number blended. */
  cloudsAt(snap: LiveSnapshot, tMs: number): CloudsNow;
}

const KINDS: readonly CloudLayer['kind'][] = ['fog', 'low', 'mid', 'high'];
const MAX_SLOTS = SKY.maxLayersBetweenHours;
/** Skies drawn at once: the newest and those being faded out. */
const MAX_SKIES = 1 + LIVE.maxFadingSkies;
/** Most layers cloudsAt gives. */
export const CLOUD_SLOTS = MAX_SLOTS * MAX_SKIES;

/** Drift at `heightM` from a CloudsNow, into `out` (returned): as driftAt, between the stations and held beyond. */
export function driftAtHeight(c: CloudsNow, heightM: number, out: XZ): XZ {
  const h = betweenStations(heightM);
  out.x = lapse(c.driftValley.x, c.driftSummit.x, h);
  out.z = lapse(c.driftValley.z, c.driftSummit.z, h);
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

/** How long outside the stations' hours the sky drawn takes to fade out (ms). */
const HELD_MS = 3 * HOUR;

/**
 * How much of the sky at tMs (engine's clock) the stations' rows know, 0..1: whole over the hours they cover, and none
 * HELD_MS before and after them, falling evenly between; without rows none. cloudsAt holds the sky of the first and the
 * last hour outside them for ever, which is no forecast: what draws the clouds of a day the rows do not reach fades them
 * by this.
 */
export function skyKnown(snap: Pick<LiveSnapshot, 'skyInputs'>, tMs: number): number {
  const g = snap.skyInputs ? grid(snap.skyInputs) : null;
  if (!g || g.n === 0) return 0;
  const outside = Math.max(tMs - (g.t0 + g.n * HOUR), g.t0 - tMs);
  return outside <= 0 ? 1 : Math.max(0, 1 - outside / HELD_MS);
}

/** Whether there are no rows yet because a station's first report is still on its way (none has failed to come). */
export function skyAwaited(snap: Pick<LiveSnapshot, 'skyInputs' | 'ages' | 'notices'>): boolean {
  return snap.skyInputs === null && !snap.notices.includes(NOTICES.weatherUnavailable)
    && (snap.ages['weather-valley'].state === 'never' || snap.ages['weather-summit'].state === 'never');
}

/** The layers of two whole hours matched as skyAt does it (matchLayers), kept as numbers per slot. */
interface Plan {
  inp: SkyInputs | null; i: number; held: boolean; tA: number;
  n: number;
  base0: Float64Array; base1: Float64Array; top0: Float64Array; top1: Float64Array; cov0: Float64Array; cov1: Float64Array;
  kind0: Int8Array; kind1: Int8Array;
  A: SkyState | null; B: SkyState | null;
  driftV: XZ; driftS: XZ;
}

function makePlan(p: Plan, inp: SkyInputs, i: number, held: boolean): void {
  const g = grid(inp);
  const tA = g.t0 + i * HOUR;
  const A = skyAt(inp, tA);
  const B = held ? A : skyAt(inp, tA + HOUR);
  const la = A.layers, lb = held ? [] : B.layers;
  const match = matchLayers(la, lb);
  let n = 0;
  const put = (p0: CloudLayer, p1: CloudLayer, c0: number, c1: number): void => {
    if (n >= MAX_SLOTS) return;
    p.base0[n] = p0.baseM; p.base1[n] = p1.baseM; p.top0[n] = p0.topM; p.top1[n] = p1.topM;
    p.cov0[n] = c0; p.cov1[n] = c1; p.kind0[n] = KINDS.indexOf(p0.kind); p.kind1[n] = KINDS.indexOf(p1.kind);
    n++;
  };
  la.forEach((a, k) => {
    const j = match[k];
    if (held) put(a, a, a.cover, a.cover);
    else if (j < 0) put(a, a, a.cover, 0);
    else put(a, lb[j], a.cover, lb[j].cover);
  });
  lb.forEach((q, k) => { if (!match.includes(k)) put(q, q, 0, q.cover); });
  p.inp = inp; p.i = i; p.held = held; p.tA = tA; p.n = n; p.A = A; p.B = B;
  p.driftV = driftAt(inp, VALLEY.elev, tA);
  p.driftS = driftAt(inp, SUMMIT.elev, tA);
}

const emptyClouds = (): CloudsNow => ({
  available: false, timeMs: 0, count: 0,
  layers: Array.from({ length: CLOUD_SLOTS }, () => ({ baseM: 0, topM: 0, cover: 0, fog: 0, low: 0, mid: 0, high: 0 })),
  valleyCover: 0, summitCover: 0, summitInCloud: 0, seaOfFog: 0, visibilityValleyM: 0, visibilitySummitM: 0,
  windValley: { x: 0, z: 0 }, windSummit: { x: 0, z: 0 }, driftValley: { x: 0, z: 0 }, driftSummit: { x: 0, z: 0 },
  amountSource: 'forecast',
});

/** A sampler for the per-frame questions. Keep one per renderer; its answers are reused objects. */
export function createSampler(): LiveSampler {
  const sample: PrecipSample = { available: false, rateMmH: 0, forecast: false };
  const query: RateQuery = { col: 0, row: 0, tMs: 0, rateMmH: 0 };
  let scratch = new Float32Array(RADAR_BOX.rows * RADAR_BOX.cols);
  const clouds = emptyClouds();
  const newPlan = (): Plan => ({
    inp: null, i: -1, held: false, tA: 0, n: 0,
    base0: new Float64Array(MAX_SLOTS), base1: new Float64Array(MAX_SLOTS), top0: new Float64Array(MAX_SLOTS),
    top1: new Float64Array(MAX_SLOTS), cov0: new Float64Array(MAX_SLOTS), cov1: new Float64Array(MAX_SLOTS),
    kind0: new Int8Array(MAX_SLOTS), kind1: new Int8Array(MAX_SLOTS), A: null, B: null,
    driftV: { x: 0, z: 0 }, driftS: { x: 0, z: 0 },
  });
  const plans: Plan[] = Array.from({ length: MAX_SKIES }, newPlan);
  const planTaken = new Uint8Array(MAX_SKIES);
  // every slot of every sky drawn, before ordering by base
  const vals = {
    n: 0, base: new Float64Array(CLOUD_SLOTS), top: new Float64Array(CLOUD_SLOTS), cov: new Float64Array(CLOUD_SLOTS),
    k0: new Int8Array(CLOUD_SLOTS), k1: new Int8Array(CLOUD_SLOTS), w1: new Float64Array(CLOUD_SLOTS),
  };
  const taken = new Uint8Array(CLOUD_SLOTS);
  // the numbers of one call, kept in an object: V8 boxes a fractional number passed to a call it does not inline
  const job = { tMs: 0, weight: 0 };

  /** The plan for a sky's inputs: the one already made for them, else one no other sky of this call uses. */
  const planFor = (inp: SkyInputs, snap: LiveSnapshot): Plan => {
    for (let k = 0; k < MAX_SKIES; k++) if (!planTaken[k] && plans[k].inp === inp) { planTaken[k] = 1; return plans[k]; }
    for (let k = 0; k < MAX_SKIES; k++) {
      const q = plans[k].inp;
      if (planTaken[k] || (q !== null && (q === snap.skyInputs || snap.skyFading.some((f) => f.inputs === q)))) continue;
      planTaken[k] = 1;
      return plans[k];
    }
    for (let k = 0; k < MAX_SKIES; k++) if (!planTaken[k]) { planTaken[k] = 1; return plans[k]; }
    return plans[0];
  };

  /** Adds one sky, weighted by job.weight, to the slots and to the blended numbers. */
  const addSky = (inp: SkyInputs, off: { valley: XZ; summit: XZ }, snap: LiveSnapshot): void => {
    const tMs = job.tMs, wt = job.weight;
    const g = grid(inp);
    if (g.n === 0) return;
    const x = (tMs - g.t0) / HOUR;
    const i = !(x > 0) ? 0 : x >= g.n - 1 ? g.n - 1 : Math.floor(x);
    const held = !(x > 0) || x >= g.n - 1;
    const plan = planFor(inp, snap);
    if (plan.inp !== inp || plan.i !== i || plan.held !== held) makePlan(plan, inp, i, held);
    const A = plan.A as SkyState, B = plan.B as SkyState;
    const a = held ? 0 : (tMs - plan.tA) / HOUR;            // as skyAt: the fraction from the hour itself
    for (let k = 0; k < plan.n; k++) {
      const cov = lerpA(plan.cov0[k], plan.cov1[k], a) * wt;
      if (!(cov > 0)) continue;
      const m = vals.n++;
      vals.base[m] = lerpA(plan.base0[k], plan.base1[k], a);
      vals.top[m] = lerpA(plan.top0[k], plan.top1[k], a);
      vals.cov[m] = cov;
      vals.k0[m] = plan.kind0[k]; vals.k1[m] = plan.kind1[k];
      // a fading layer is entirely its own kind; a matched pair moves from A's kind to B's
      vals.w1[m] = plan.cov0[k] === 0 ? 1 : plan.cov1[k] === 0 ? 0 : a;
    }
    clouds.valleyCover += wt * lerpA(A.valleyCover, B.valleyCover, a);
    clouds.summitCover += wt * lerpA(A.summitCover, B.summitCover, a);
    clouds.summitInCloud += wt * lerpA(A.summitInCloud ? 1 : 0, B.summitInCloud ? 1 : 0, a);
    clouds.seaOfFog += wt * lerpA(A.seaOfFog ? 1 : 0, B.seaOfFog ? 1 : 0, a);
    clouds.visibilityValleyM += wt * lerpA(A.visibilityValleyM, B.visibilityValleyM, a);
    clouds.visibilitySummitM += wt * lerpA(A.visibilitySummitM, B.visibilitySummitM, a);
    clouds.windValley.x += wt * lerpA(A.windValley.x, B.windValley.x, a);
    clouds.windValley.z += wt * lerpA(A.windValley.z, B.windValley.z, a);
    clouds.windSummit.x += wt * lerpA(A.windSummit.x, B.windSummit.x, a);
    clouds.windSummit.z += wt * lerpA(A.windSummit.z, B.windSummit.z, a);
    // drift: driftAt's integral of the piecewise-linear wind, from the plan's hour on (held: straight on), plus offset
    const f = held ? x - i : a;
    addDrift(plan.driftV, A.windValley, B.windValley, off.valley, f, wt, clouds.driftValley);
    addDrift(plan.driftS, A.windSummit, B.windSummit, off.summit, f, wt, clouds.driftSummit);
  };

  return {
    precipAt(snap, x, z, tMs) {
      const s = snap.radar, p = snap.radarPrevious;
      query.col = cellCol(x, z); query.row = cellRow(x, z); query.tMs = tMs;
      const onBox = inBox(query.col, query.row);
      const hasNew = onBox && s !== null && inSpan(s, tMs);
      const hasOld = onBox && p !== null && inSpan(p, tMs);
      sample.available = hasNew || hasOld;
      if (!sample.available) { sample.rateMmH = 0; sample.forecast = false; return sample; }
      const w = hasNew && hasOld ? snap.radarWeight : hasNew ? 1 : 0;
      let rate = 0;
      if (hasNew) { rateInto(s as RadarSeries, query); rate += w * query.rateMmH; }
      if (hasOld) { rateInto(p as RadarSeries, query); rate += (1 - w) * query.rateMmH; }
      sample.rateMmH = rate;
      sample.forecast = isForecast((hasNew ? s : p) as RadarSeries, tMs);
      return sample;
    },
    precipFrame(snap, tMs, out) {
      const s = snap.radar, p = snap.radarPrevious;
      const hasNew = s !== null && inSpan(s, tMs), hasOld = p !== null && inSpan(p, tMs);
      if (!hasNew && !hasOld) { out.fill(0); return false; }
      if (hasNew) frameAt(s as RadarSeries, tMs, out);
      if (!hasOld) return true;
      if (!hasNew) { frameAt(p as RadarSeries, tMs, out); return true; }
      if (scratch.length !== out.length) scratch = new Float32Array(out.length);
      frameAt(p as RadarSeries, tMs, scratch);
      const w = snap.radarWeight;
      for (let k = 0; k < out.length; k++) out[k] = w * out[k] + (1 - w) * scratch[k];
      return true;
    },
    cloudsAt(snap, tMs) {
      const inp = snap.skyInputs;
      clouds.timeMs = tMs;
      if (!inp || grid(inp).n === 0 || !Number.isFinite(tMs)) {
        clouds.available = false; clouds.count = 0;
        return clouds;
      }
      clouds.available = true;
      clouds.valleyCover = 0; clouds.summitCover = 0; clouds.summitInCloud = 0; clouds.seaOfFog = 0;
      clouds.visibilityValleyM = 0; clouds.visibilitySummitM = 0;
      clouds.windValley.x = 0; clouds.windValley.z = 0; clouds.windSummit.x = 0; clouds.windSummit.z = 0;
      clouds.driftValley.x = 0; clouds.driftValley.z = 0; clouds.driftSummit.x = 0; clouds.driftSummit.z = 0;
      vals.n = 0;
      planTaken.fill(0);
      const fading = snap.skyFading;
      const w = fading.length > 0 ? snap.skyWeight : 1;
      job.tMs = tMs;
      job.weight = w;
      addSky(inp, snap.driftOffset, snap);
      for (let k = 0; k < fading.length && k < MAX_SKIES - 1; k++) {
        job.weight = (1 - w) * fading[k].share;
        addSky(fading[k].inputs, fading[k].offset, snap);
      }
      // ordered by base (then top) without allocating
      const n = vals.n;
      taken.fill(0, 0, n);
      for (let o = 0; o < n; o++) {
        let m = -1;
        for (let k = 0; k < n; k++) {
          if (taken[k]) continue;
          if (m < 0 || vals.base[k] < vals.base[m] || (vals.base[k] === vals.base[m] && vals.top[k] < vals.top[m])) m = k;
        }
        taken[m] = 1;
        const l = clouds.layers[o];
        l.baseM = vals.base[m]; l.topM = vals.top[m]; l.cover = vals.cov[m];
        l.fog = 0; l.low = 0; l.mid = 0; l.high = 0;
        addKind(l, vals.k0[m], 1 - vals.w1[m]);
        addKind(l, vals.k1[m], vals.w1[m]);
      }
      clouds.count = n;
      clouds.amountSource = tMs < inp.observedUntilMs ? 'observed' : 'forecast';
      return clouds;
    },
  };
}

const lerpA = (u: number, v: number, a: number): number => u + (v - u) * a;

/** Adds wt × (driftAt's integral of the piecewise-linear wind p → q over the fraction f of an hour from c, plus the
 *  offset) to out. */
function addDrift(c: XZ, p: XZ, q: XZ, off: XZ, f: number, wt: number, out: XZ): void {
  const k = HOUR / 1000;
  out.x += wt * (c.x + k * (f * p.x + ((f * f) / 2) * (q.x - p.x)) + off.x);
  out.z += wt * (c.z + k * (f * p.z + ((f * f) / 2) * (q.z - p.z)) + off.z);
}

function addKind(l: CloudSlot, kind: number, w: number): void {
  if (kind === 0) l.fog += w; else if (kind === 1) l.low += w; else if (kind === 2) l.mid += w; else l.high += w;
}

