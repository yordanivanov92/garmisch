/**
 * Which building chunks are drawn at which level, and how far each level reaches. Pure maths over the building index.
 *
 * Two levels: near (the LoD2 roofs) and far (simplified blocks). Opacity falls with distance d from the eye:
 * near is 1 below FADE_FROM·near and falls linearly to 0 at near; far is 1 − near up to FADE_FROM·far and then falls
 * linearly to 0 at far. These bands are where the view (buildingView.ts) places each building's thresholds: a
 * building is drawn wholly at one level, by the distance of its reference point (both levels of a building agree on
 * it), and goes to the other over a fixed time through complementary screen-door patterns. So the hand-over runs as an
 * irregular ring around the eye and never along chunk or cell edges; a chunk is drawn at a level if any part of it
 * needs that level.
 *
 * The ranges a quality asks for do not fit the frame budget over a town (central Garmisch alone holds 100 000 near
 * triangles): fitBuildingRanges shrinks them until the buildings' expected triangles fit their share.
 */
import { CHUNK_SIZE, type BuildingIndex } from '../data/formats';

/** Each level starts to fade at this share of its range. */
export const FADE_FROM = 0.85;
/**
 * A chunk's box is its square grown by this much on every side: footprints overhang the square by up to about
 * 114 m (a building belongs to the chunk holding its reference point).
 */
export const OVERHANG_M = 128;
/** Share of the frame's triangle budget the buildings may take, both passes. */
export const BUILDING_SHARE = 0.2;
/**
 * Where the budget does not allow a quality's ranges, the far range grows first, alone, to this share of its full
 * range (and the near level is not drawn); beyond, both grow together (see rangesAt).
 */
export const FAR_FIRST_SHARE = 0.4;
/** The point of rangesAt's path where the far range alone has grown to FAR_FIRST_SHARE. */
const FAR_FIRST_K = 0.5;

export interface BuildingLodChoice { key: string; near: number; far: number }   // screen-door opacities 0..1

/** The eye; without y, distances are measured across the ground. */
export interface Eye { x: number; y?: number; z: number }
/** The map's north-west corner in world metres (−sizeX / 2, −sizeZ / 2): chunk (tx, tz) starts tx, tz chunks from it. */
export interface MapCorner { x: number; z: number }

/** Near opacity at distance d for a near range. */
export function nearOpacity(d: number, near: number): number {
  if (near <= 0 || d >= near) return 0;
  const from = FADE_FROM * near;
  return d <= from ? 1 : (near - d) / (near - from);
}

/** Far opacity at distance d: what near leaves, up to FADE_FROM·far, then falling to 0 at far. */
export function farOpacity(d: number, near: number, far: number): number {
  if (far <= 0 || d >= far) return 0;
  const from = FADE_FROM * far;
  const rest = 1 - nearOpacity(d, near);
  return d <= from ? rest : rest * ((far - d) / (far - from));
}

/** An axis-aligned box in world metres. */
export interface Box { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number }

/** Nearest and farthest distance from the eye to a box. */
export function boxReach(b: Box, eye: Eye): { dMin: number; dMax: number } {
  return boxReachInto(b, eye, { dMin: 0.5, dMax: 0.5 });
}

/**
 * boxReach, written into `out` (no allocation: the view takes every chunk's and cell's every frame); returns out. (The
 * nearest and farthest of each axis written out: a helper's fractional result would be boxed at every call.)
 */
export function boxReachInto<T extends { dMin: number; dMax: number }>(b: Box, eye: Eye, out: T): T {
  const x = eye.x;
  const z = eye.z;
  const nx = x < b.minX ? b.minX - x : x > b.maxX ? x - b.maxX : 0;
  const nz = z < b.minZ ? b.minZ - z : z > b.maxZ ? z - b.maxZ : 0;
  const fx = x - b.minX > b.maxX - x ? x - b.minX : b.maxX - x;
  const fz = z - b.minZ > b.maxZ - z ? z - b.minZ : b.maxZ - z;
  let dy = 0;
  let fy = 0;
  if (eye.y !== undefined) {
    const y = eye.y;
    dy = y < b.minY ? b.minY - y : y > b.maxY ? y - b.maxY : 0;
    fy = y - b.minY > b.maxY - y ? y - b.minY : b.maxY - y;
  }
  out.dMin = Math.sqrt(nx * nx + dy * dy + nz * nz);
  out.dMax = Math.sqrt(fx * fx + fy * fy + fz * fz);
  return out;
}

/** A chunk's box before it is loaded: its square grown by OVERHANG_M, between its lowest and highest vertex. */
export function chunkBox(c: BuildingIndex['chunks'][number], corner: MapCorner): Box {
  return {
    minX: corner.x + c.tx * CHUNK_SIZE - OVERHANG_M, maxX: corner.x + (c.tx + 1) * CHUNK_SIZE + OVERHANG_M,
    minY: c.minY, maxY: c.maxY,
    minZ: corner.z + c.tz * CHUNK_SIZE - OVERHANG_M, maxZ: corner.z + (c.tz + 1) * CHUNK_SIZE + OVERHANG_M,
  };
}

export interface ChunkReach {
  key: string; nearTriangles: number; farTriangles: number;
  /** Nearest and farthest distance from the eye to the chunk's box. */
  dMin: number; dMax: number;
}

/** Distances from the eye to every chunk's box (see chunkBox). */
export function chunkReaches(index: BuildingIndex, eye: Eye, corner: MapCorner): ChunkReach[] {
  return index.chunks.map((c) => ({ key: c.key, nearTriangles: c.nearTriangles, farTriangles: c.farTriangles,
    ...boxReach(chunkBox(c, corner), eye) }));
}

/** Whether a chunk draws its near level: some part of it lies within the near range. */
export function drawsNear(r: { dMin: number }, near: number): boolean {
  return r.dMin < near;
}

/** Whether a chunk draws its far level: some part of it lies within the far range but beyond the full-near zone. */
export function drawsFar(r: { dMin: number; dMax: number }, near: number, far: number): boolean {
  return r.dMin < far && r.dMax > FADE_FROM * near;
}

/**
 * The chunks within reach and their levels' opacities at their nearest point (near) and the most any point of them
 * needs (far); chunks that draw neither are left out.
 */
export function chooseBuildingLods(index: BuildingIndex, eye: Eye, near: number, far: number, corner: MapCorner): BuildingLodChoice[] {
  const out: BuildingLodChoice[] = [];
  for (const r of chunkReaches(index, eye, corner)) {
    const n = nearOpacity(r.dMin, near);
    const f = farOpacityOver(r, near, far);
    if (n > 0 || f > 0) out.push({ key: r.key, near: n, far: f });
  }
  return out;
}

/** The far opacity a chunk at these distances needs: it rises with distance up to FADE_FROM·far and falls beyond, so its largest value over the chunk. */
function farOpacityOver(r: { dMin: number; dMax: number }, near: number, far: number): number {
  return farOpacity(Math.min(Math.max(FADE_FROM * far, r.dMin), r.dMax), near, far);
}

/** Whether chooseBuildingLods picks a chunk at these distances (its box's, boxReach), without making the list. */
export function choosesChunk(r: { dMin: number; dMax: number }, near: number, far: number): boolean {
  return nearOpacity(r.dMin, near) > 0 || farOpacityOver(r, near, far) > 0;
}

/**
 * Something drawn at one level: a cell of a chunk (or a whole chunk not yet loaded), its distances, and what it costs
 * once drawn: its triangles times the passes that draw it (see fitBuildingRanges).
 */
export interface LodItem { dMin: number; dMax: number; triangles: number }

/** Triangles drawn with these ranges: the near items within the near range, the far items drawsFar picks. */
export function expectedTriangles(near: LodItem[], far: LodItem[], nearRange: number, farRange: number): number {
  let t = 0;
  for (const r of near) if (drawsNear(r, nearRange)) t += r.triangles;
  for (const r of far) if (drawsFar(r, nearRange, farRange)) t += r.triangles;
  return t;
}

export interface FittedRanges { near: number; far: number; triangles: number }

/** fitBuildingRanges' events: k, and the change there of the near and far levels' ramping cost per metre; their order. */
let evK = new Float64Array(1024);
let evN = new Float64Array(1024);
let evF = new Float64Array(1024);
let evOrder = new Uint32Array(1024);
function growEvents(): void {
  const grow = <T extends Float64Array | Uint32Array>(a: T, make: (n: number) => T): T => { const b = make(2 * a.length); b.set(a); return b; };
  evK = grow(evK, (n) => new Float64Array(n));
  evN = grow(evN, (n) => new Float64Array(n));
  evF = grow(evF, (n) => new Float64Array(n));
  evOrder = new Uint32Array(2 * evOrder.length);
}
/**
 * By k, then in the order added (as a stable sort of the events would take them). (A sign, not the difference: the sort
 * would box a fractional result at every comparison.)
 */
const byEventK = (a: number, b: number): number => (evK[a] < evK[b] ? -1 : evK[a] > evK[b] ? 1 : a - b);

/**
 * In the fit, an item's cost comes in over the last RAMP_M before a range reaches it: the cost of the ranges then
 * changes continuously as they grow, and an item is counted whole before it is drawn.
 */
export const RAMP_M = 150;

/**
 * The path the fit takes from no buildings to the quality's ranges, k from 0 to 1: first the far range alone grows
 * to FAR_FIRST_SHARE of its full range; then near and far grow together to their full ranges. Each range starts at
 * −RAMP_M (drawn as 0), so that even the items around the eye come in over a ramp.
 */
function rawRangesAt(k: number, near: number, far: number): { near: number; far: number } {
  const farFirst = FAR_FIRST_SHARE * far;
  if (k <= FAR_FIRST_K) return { near: -RAMP_M, far: -RAMP_M + (Math.max(k, 0) / FAR_FIRST_K) * (farFirst + RAMP_M) };
  const s = Math.min(1, (k - FAR_FIRST_K) / (1 - FAR_FIRST_K));
  return { near: -RAMP_M + s * (near + RAMP_M), far: farFirst + s * (far - farFirst) };
}

/** The ranges drawn at k along the path. */
export function rangesAt(k: number, near: number, far: number): { near: number; far: number } {
  const r = rawRangesAt(k, near, far);
  return { near: Math.max(0, r.near), far: Math.max(0, r.far) };
}

/** The k at which the raw near range reaches x: null if never (x past near); FAR_FIRST_K if it starts there. */
function kNear(x: number, near: number): number | null {
  if (x <= -RAMP_M) return FAR_FIRST_K;
  return x <= near ? FAR_FIRST_K + (1 - FAR_FIRST_K) * ((x + RAMP_M) / (near + RAMP_M)) : null;
}

/** The k at which the raw far range reaches x: null if never; 0 if it starts there. */
function kFar(x: number, far: number): number | null {
  const farFirst = FAR_FIRST_SHARE * far;
  if (x <= -RAMP_M) return 0;
  if (x < farFirst) return FAR_FIRST_K * ((x + RAMP_M) / (farFirst + RAMP_M));
  return x <= far ? FAR_FIRST_K + (1 - FAR_FIRST_K) * ((x - farFirst) / (far - farFirst)) : null;
}

/**
 * The ranges to draw with: as far along rangesAt's path towards the quality's ranges (near ≤ FADE_FROM·far) as the
 * budget allows. Each item costs its `triangles` (the caller weighs them by the passes that may draw them) once the
 * range of its level passes its nearest point, coming in linearly over the RAMP_M before that; the near level of an
 * item stays counted once the near range covers it, and so does its far level, though no longer drawn there: the cost
 * only grows along the path, and the fit stops where it reaches the budget. Every item drawn is counted whole, so
 * what is drawn stays within the budget; and the cost changes continuously with the eye and the weights, so the
 * ranges do too, and nothing pops as the camera moves. The triangles returned are those drawn by expectedTriangles.
 */
export function fitBuildingRanges(near: LodItem[], far: LodItem[], nearRange: number, farRange: number, budget: number): FittedRanges {
  const n0 = Math.min(nearRange, FADE_FROM * farRange);
  const farFirst = FAR_FIRST_SHARE * farRange;
  // d(raw range)/dk of each level, on each side of FAR_FIRST_K.
  const slopeN = (k: number) => (k < FAR_FIRST_K ? 0 : (n0 + RAMP_M) / (1 - FAR_FIRST_K));
  const slopeF = (k: number) => (k < FAR_FIRST_K ? (farFirst + RAMP_M) / FAR_FIRST_K : (farRange - farFirst) / (1 - FAR_FIRST_K));
  // Where the ramping cost per metre of each range changes: the events, in scratch arrays (this runs every frame, over
  // every cell), taken in order of k (in the order they were added where k is equal).
  let count = 0;
  const event = (k: number, dn: number, df: number) => {
    if (count === evK.length) growEvents();
    evK[count] = k;
    evN[count] = dn;
    evF[count] = df;
    count++;
  };
  event(FAR_FIRST_K, 0, 0);
  event(1, 0, 0);
  const add = (items: LodItem[], nearLevel: boolean) => {
    for (let i = 0; i < items.length; i++) {
      const r = items[i];
      if (r.triangles <= 0) continue;
      const per = r.triangles / RAMP_M;
      const k0 = nearLevel ? kNear(r.dMin - RAMP_M, n0) : kFar(r.dMin - RAMP_M, farRange);
      if (k0 === null) continue;
      const k1 = nearLevel ? kNear(r.dMin, n0) : kFar(r.dMin, farRange);
      event(k0, nearLevel ? per : 0, nearLevel ? 0 : per);
      if (k1 !== null) event(k1, nearLevel ? -per : 0, nearLevel ? 0 : -per);
    }
  };
  add(near, true);
  add(far, false);
  const order = evOrder.subarray(0, count);
  for (let i = 0; i < count; i++) order[i] = i;
  order.sort(byEventK);
  let cost = 0;
  let rampN = 0;
  let rampF = 0;
  let k = 0;
  let stop = 1;
  for (let i = 0; i < count; i++) {
    const e = order[i];
    const slope = rampN * slopeN(k) + rampF * slopeF(k);
    const next = cost + slope * (evK[e] - k);
    if (next > budget) { stop = k + (budget - cost) / slope; break; }
    cost = next;
    k = evK[e];
    rampN += evN[e];
    rampF += evF[e];
  }
  const r = rangesAt(stop, n0, farRange);
  return { near: r.near, far: r.far, triangles: expectedTriangles(near, far, r.near, r.far) };
}
