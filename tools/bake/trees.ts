/**
 * Bakes the forest (npm run bake:trees): public/data/landcover.zl (forest share and built-up share per 10 m cell) and
 * public/data/trees/{index.json, tx_tz.bin} (every tree: position, trunk base, height, yaw), formats in
 * src/data/formats.ts, plus tools/bake/reports/trees.json and forest-overview.png (or, with GARMISCH_DATA_DIR=<dir>,
 * into <dir> and <dir>/../reports).
 *
 * Inputs: the forest answer of the OpenStreetMap extract (tools/bake/sources/osm/, or the provisional one while that
 * is incomplete, through lib/osm.ts extractChoice; the report names which and its timestamp), the finest terrain,
 * the level-2 masks, the buildings' far-LOD footprints and matches (buildings/index.json) and features.json (lift supports,
 * stations, POIs).
 *
 * Suitability at a point, 0..1: forest × edge fade × clearing × treeline × slope.
 * - forest: inside the union of the forest polygons (exact);
 * - edge fade: 0 at the union's edge, full EDGE_START_M + EDGE_FADE_M inside, the ramp moved by ± EDGE_NOISE_M of value
 *   noise, so the outermost trees scatter instead of lining up along the polygon;
 * - clearings (0): a non-zero snow id or infrastructure kind in the level-2 mask pixel there; within SNOW_MARGIN_M of
 *   painted snow or INFRA_MARGIN_M of painted infrastructure (bilinear distances); inside a building's far footprint
 *   grown by FOOTPRINT_MARGIN_M; within LIFT_MARGIN_M of a lift's support polyline; within STATION_MARGIN_M of a station;
 * - treeline: 1 up to TREELINE_FULL_M, 0 at TREELINE_ZERO_M ± TREELINE_NOISE_M of value noise; slope: 1 below
 *   SLOPE_FULL_DEG, 0 at SLOPE_ZERO_DEG, measured on the finest terrain over ±1 sample (trees/placement.ts).
 *
 * Trees: one Poisson disc of radius POISSON_R_M over the whole map (seed CANDIDATE_SEED), cut into chunks (a set drawn
 * chunk by chunk left a thin row along every border; placement.ts poissonDisc). Each chunk's candidates are ranked in
 * row-major order (placement.ts rankChunk, seed ORDER_SEED): the even passes run on across the borders, the earlier
 * neighbours' ranked points fixed and the later neighbours' candidates taking part, so no prefix shows a row or a
 * density step along a border. Then each candidate (at its stored, quantised position) is kept with probability =
 * suitability (a hash of its position), and dropped where the land cover cell's forest value is 0 or in the clearing
 * of a model the app adds (MODEL_CLEARING_M: within the radius of its kind of a hut or restaurant POI, or of its lifts'
 * type of a lift station, where buildings/index.json `matches` has no building for it; trees only, the land cover keeps its forest,
 * and every other tree is the same as without the clearing). The trees are
 * written in their candidates' rank, so any prefix keeps the same share of every part of the chunk (closed forest,
 * thin forest) and is evenly spread within each. Height
 * (HEIGHT_BASE_M + HEIGHT_SPREAD_M · u)(HEIGHT_AT_TREELINE + (1 − HEIGHT_AT_TREELINE) · treeline), at least HEIGHT_MIN_M
 * (the format's floor), yaw uniform, trunk base on the finest terrain − TRUNK_SINK_M.
 *
 * Land cover per 10 m cell: forest = 255 × mean suitability over 4 × 4 sub-samples; built-up = 255 × far-footprint
 * coverage (1 m sub-samples), then a 3 × 3 box blur. A pure function of its inputs: re-running gives byte-identical files.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import {
  CHUNK_SIZE, MASK_SAMPLES, SDF_UNIT, SDF_ZERO, levelSpacing, maskInfraKind, maskSnowId, tileKey, type BuildingIndex, type LiftType, type MapFeatures,
  type Poi, type TreeIndex,
} from '../../src/data/formats';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from './lib/dataDir';
import { extractChoice, readExtract, ringsOf, type ExtractChoice, type OsmQueryName } from './lib/osm';
import { FinestTerrain } from './lib/sampler';
import { polygonDistance, polylineDistance } from './lib/sdf';
import { LOGIC } from './lib/world';
import {
  EDGE_FADE_M, EDGE_NOISE_M, EDGE_NOISE_SEED, EDGE_NOISE_WAVELENGTH_M, EDGE_START_M, EVEN_ORDER_SHARES, ForestCover, SLOPE_FULL_DEG,
  SLOPE_ZERO_DEG, TREELINE_FULL_M, TREELINE_NOISE_M, TREELINE_NOISE_SEED, TREELINE_NOISE_WAVELENGTH_M, TREELINE_ZERO_M, edgeFactor, hash01,
  EARLIER_NEIGHBOURS, LATER_NEIGHBOURS, RANK_MARGIN_PER_R, near, poissonDisc, rankChunk, slopeFactor, treelineFactor, valueNoise, type ForestPolygon, type PassPt, type Pt,
} from './trees/placement';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const HALF_W = (LOGIC.W * LOGIC.mPerPx) / 2;
const HALF_H = (LOGIC.H * LOGIC.mPerPx) / 2;
const COLS = (2 * HALF_W) / CHUNK_SIZE;   // 16
const ROWS = (2 * HALF_H) / CHUNK_SIZE;   // 20
const CELLS = CHUNK_SIZE / LOGIC.mPerPx;  // 128 land cover cells per chunk side

/** Poisson disc radius: about 60 m² per candidate, 165 trees per ha in closed forest. */
export const POISSON_R_M = 6;
/** A tree's crown radius, at most (what the app draws). */
export const CROWN_RADIUS_M = 3;
/**
 * Trunks stay this far outside painted snow: level-2 snow is drawn up to −paintThresholdM outside the bilinear edge,
 * 0.5 m for pistes and 1 m for loipen at 5 m pixels; a crown of CROWN_RADIUS_M then still stays off the paint.
 */
export const SNOW_MARGIN_M = CROWN_RADIUS_M + 1;
export const INFRA_MARGIN_M = 2;
export const FOOTPRINT_MARGIN_M = 3;
export const LIFT_MARGIN_M = 12;
export const STATION_MARGIN_M = 6;
/**
 * How far the models the app adds (src/lifts/models.ts: chaletModel by a POI's kind, stationModel by a lift's type) reach
 * from their point: to the farthest corner, eaves included, m, rounded up. tests/data/treeModels.test.ts holds them
 * against the models.
 */
const CHALET_REACH_M: Record<Poi['kind'], number> = { alpine_hut: 10.2, wilderness_hut: 5.6, restaurant: 11.6, cafe: 7.5, bar: 7.5,
  biergarten: 7.5, fast_food: 7.5 };
const STATION_REACH_M: Record<LiftType, number> = { cable_car: 9.2, gondola: 9.5, mixed_lift: 9.5, chair_lift: 8.5, drag_lift: 5.3,
  't-bar': 5.3, 'j-bar': 5.3, platter: 5.3, rope_tow: 4.5, magic_carpet: 1.7, funicular: 7.2 };
/** The crown the app draws in closed forest, m: 0.62 of the trees' mean spacing of 7.8 m, and 12 % (src/forest/chunkPrep.ts). */
const DRAWN_CROWN_M = 5.4;
const withCrown = <K extends string>(reach: Record<K, number>): Record<K, number> =>
  Object.fromEntries(Object.entries<number>(reach).map(([k, m]) => [k, Math.round((m + DRAWN_CROWN_M) * 10) / 10])) as Record<K, number>;
/**
 * Trees are cleared this far round the models the app adds where buildings/index.json has no matched building, so that
 * no crown hangs into one: a chalet at a hut or restaurant POI, by its kind; a station building at a lift station, by
 * the type of its lift (of several, the widest). Read from the matches at every bake, so a later match (a real building)
 * gives its clearing back to the footprint margin.
 */
export const MODEL_CLEARING_M = { poi: withCrown(CHALET_REACH_M), station: withCrown(STATION_REACH_M) } as const;
/** The forest cover of a chunk is computed this far beyond it (edge fade plus its noise, and more). */
const WINDOW_MARGIN_M = 16;
/** Base trunk height (m) and its random spread; the share of it left at the treeline; the format's floor. */
const HEIGHT_BASE_M = 14;
const HEIGHT_SPREAD_M = 12;
const HEIGHT_AT_TREELINE = 0.6;
const HEIGHT_MIN_M = 10;
/** The trunk base lies this far below the finest terrain. */
const TRUNK_SINK_M = 0.5;
/** Seeds: the candidates' Poisson disc, their rank, and the positional hashes. */
const CANDIDATE_SEED = 1;
const ORDER_SEED = 14;
const KEEP_SEED = 11;
const HEIGHT_SEED = 12;
const YAW_SEED = 13;
const Q = 50;   // tree position quantisation, steps per metre (formats.ts)
/** Queries whose paint clears trees through the masks, and what they paint (masks.ts). */
const PAINT_QUERIES: Partial<Record<OsmQueryName, string>> = { pistes: 'pistes', nordic: 'loipen', roads: 'roads', railways: 'railways',
  water: 'lakes and rivers', waterways: 'rivers', parking: 'parking' };

const sha256 = (data: Buffer | Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
function log(msg: string): void {
  const rss = process.memoryUsage().rss / 2 ** 20;
  process.stdout.write(`[${(performance.now() / 1000).toFixed(1).padStart(6)} s, ${rss.toFixed(0).padStart(5)} MB] ${msg}\n`);
}
const chunkX0 = (tx: number): number => -HALF_W + tx * CHUNK_SIZE;
const chunkZ0 = (tz: number): number => -HALF_H + tz * CHUNK_SIZE;

// ------------------------------------------------------------------------------------------------ inputs

interface Boxed { x0: number; z0: number; x1: number; z1: number }
interface Footprint extends Boxed { ring: Pt[] }
interface LiftLine extends Boxed { line: Pt[] }

function boxOf(points: Pt[]): Boxed {
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const p of points) {
    x0 = Math.min(x0, p.x); z0 = Math.min(z0, p.z); x1 = Math.max(x1, p.x); z1 = Math.max(z1, p.z);
  }
  return { x0, z0, x1, z1 };
}
const overlaps = (a: Boxed, x0: number, z0: number, x1: number, z1: number, grow = 0): boolean =>
  a.x1 + grow >= x0 && a.x0 - grow <= x1 && a.z1 + grow >= z0 && a.z0 - grow <= z1;

/** The far-LOD footprint of every building: the top (part 1) vertices of its far LOD, in ring order. */
export function readFootprints(dataDir = DATA_DIR): Footprint[] {
  const index = JSON.parse(readFileSync(join(dataDir, 'buildings/index.json'), 'utf8')) as BuildingIndex;
  const out: Footprint[] = [];
  for (const c of index.chunks) {
    const buf = readFileSync(join(dataDir, 'buildings', `${c.key}.bin`));
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const count = dv.getUint16(6, true);
    const [x0, z0] = [dv.getFloat32(8, true), dv.getFloat32(12, true)];
    const [nv, ni, fv] = [20, 24, 28].map((o) => dv.getUint32(o, true));
    const rings: Pt[][] = Array.from({ length: count }, () => []);
    for (let v = 0, o = 36 + 12 * nv + 4 * ni; v < fv; v++, o += 12) {
      if (dv.getUint8(o + 9) !== 1) continue;
      rings[dv.getUint16(o + 10, true)].push({ x: x0 - 384 + dv.getUint16(o, true) / 32, z: z0 - 384 + dv.getUint16(o + 4, true) / 32 });
    }
    for (const ring of rings) if (ring.length >= 3) out.push({ ring, ...boxOf(ring) });
  }
  return out;
}

interface ForestElement extends Boxed { polygon: ForestPolygon }

export interface TreeInputs {
  choice: ExtractChoice;
  forestTimestamp: string;
  forest: ForestElement[];
  terrain: FinestTerrain;
  footprints: Footprint[];
  lifts: LiftLine[];
  stations: Pt[];
  /** The POIs and stations without a matched building: the app adds a model there. */
  models: ModelSite[];
}
interface ModelSite extends Pt { id: string; r: number }

export function loadInputs(dataDir = DATA_DIR): TreeInputs {
  const choice = extractChoice();
  const { timestamp, elements } = readExtract('forest', choice.dir);
  const forest: ForestElement[] = [];
  for (const e of elements) {
    const { outer, inner } = ringsOf(e);
    if (outer.length === 0) continue;
    forest.push({ polygon: { outer, inner }, ...boxOf(outer.flat()) });
  }
  const features = JSON.parse(readFileSync(join(dataDir, 'features.json'), 'utf8')) as MapFeatures;
  const lifts = features.lifts.map((l) => {
    const line = l.supports.map((s) => ({ x: s.x, z: s.z }));
    return { line, ...boxOf(line) };
  });
  const { matches } = JSON.parse(readFileSync(join(dataDir, 'buildings/index.json'), 'utf8')) as BuildingIndex;
  const typeOf = new Map(features.lifts.map((l) => [l.id, l.type]));
  const models: ModelSite[] = [
    ...features.pois.filter((p) => !(p.id in matches)).map((p) => ({ id: p.id, x: p.x, z: p.z, r: MODEL_CLEARING_M.poi[p.kind] })),
    ...features.stations.filter((s) => !(s.id in matches)).map((s) => ({ id: s.id, x: s.x, z: s.z,
      r: Math.max(...s.liftIds.map((id) => MODEL_CLEARING_M.station[typeOf.get(id)!])) })),
  ];
  return { choice, forestTimestamp: timestamp, forest, terrain: FinestTerrain.load(dataDir), footprints: readFootprints(dataDir), lifts,
    stations: features.stations.map((s) => ({ x: s.x, z: s.z })), models };
}

// ------------------------------------------------------------------------------------------------ suitability

export const ZERO_REASONS = ['notForest', 'edge', 'snow', 'infrastructure', 'building', 'lift', 'station', 'treeline', 'slope'] as const;
export type ZeroReason = (typeof ZERO_REASONS)[number];

/** Everything suitability needs around one chunk. */
export class ChunkSite {
  readonly x0: number;
  readonly z0: number;
  readonly cover: ForestCover;
  private readonly mask: Uint8Array | null;
  private readonly footprints: Footprint[];
  private readonly lifts: LiftLine[];
  private readonly stations: Pt[];
  private readonly grid = new Map<number, Footprint[]>();
  /** Set by `at`: the treeline factor, the ground height and why the suitability is 0 (null when it is not). */
  treeline = 0;
  ground = 0;
  reason: ZeroReason | null = null;

  constructor(private readonly inputs: TreeInputs, readonly tx: number, readonly tz: number, dataDir = DATA_DIR) {
    this.x0 = chunkX0(tx);
    this.z0 = chunkZ0(tz);
    const m = WINDOW_MARGIN_M;
    const [wx0, wz0, wx1, wz1] = [this.x0 - m, this.z0 - m, this.x0 + CHUNK_SIZE + m, this.z0 + CHUNK_SIZE + m];
    this.cover = new ForestCover(inputs.forest.filter((f) => overlaps(f, wx0, wz0, wx1, wz1)).map((f) => f.polygon), wx0, wz0, CHUNK_SIZE + 2 * m);
    const path = join(dataDir, 'terrain/2', `${tileKey(tx, tz)}.mask.zl`);
    this.mask = existsSync(path) ? new Uint8Array(inflateSync(readFileSync(path))) : null;
    this.footprints = inputs.footprints.filter((f) => overlaps(f, wx0, wz0, wx1, wz1, FOOTPRINT_MARGIN_M));
    for (const f of this.footprints) {
      for (let i = Math.floor((f.x0 - FOOTPRINT_MARGIN_M) / 32); i <= Math.floor((f.x1 + FOOTPRINT_MARGIN_M) / 32); i++) {
        for (let j = Math.floor((f.z0 - FOOTPRINT_MARGIN_M) / 32); j <= Math.floor((f.z1 + FOOTPRINT_MARGIN_M) / 32); j++) {
          const k = i * 100_000 + j;
          const list = this.grid.get(k);
          if (list) list.push(f); else this.grid.set(k, [f]);
        }
      }
    }
    this.lifts = inputs.lifts.filter((l) => overlaps(l, wx0, wz0, wx1, wz1, LIFT_MARGIN_M));
    this.stations = inputs.stations.filter((s) => s.x > wx0 - STATION_MARGIN_M && s.x < wx1 + STATION_MARGIN_M && s.z > wz0 - STATION_MARGIN_M
      && s.z < wz1 + STATION_MARGIN_M);
  }

  /** Why the level-2 mask clears (x, z), or null: a code in the pixel containing it, or paint within the margins. */
  private maskClears(x: number, z: number): ZeroReason | null {
    const m = this.mask;
    if (!m) return null;
    const s = levelSpacing(2);
    const lx = (x - this.x0) / s;
    const lz = (z - this.z0) / s;
    const at = (c: number, r: number) => 4 * ((r + 1) * MASK_SAMPLES + c + 1);
    const k = at(Math.min(255, Math.floor(lx)), Math.min(255, Math.floor(lz)));
    if (maskSnowId(m[k], m[k + 1]) !== 0) return 'snow';
    if (maskInfraKind(m[k + 1]) !== 0) return 'infrastructure';
    const i = Math.floor(lx - 0.5);
    const j = Math.floor(lz - 0.5);
    const fu = lx - 0.5 - i;
    const fv = lz - 0.5 - j;
    const k00 = at(i, j), k10 = at(i + 1, j), k01 = at(i, j + 1), k11 = at(i + 1, j + 1);
    const bil = (ch: number) => ((m[k00 + ch] * (1 - fu) + m[k10 + ch] * fu) * (1 - fv) + (m[k01 + ch] * (1 - fu) + m[k11 + ch] * fu) * fv
      - SDF_ZERO) * SDF_UNIT;
    if (bil(2) > -SNOW_MARGIN_M) return 'snow';
    if (bil(3) > -INFRA_MARGIN_M) return 'infrastructure';
    return null;
  }

  /** Suitability at (x, z), a point of this chunk; also sets treeline, ground and reason. */
  at(x: number, z: number): number {
    this.reason = null;
    const d = this.cover.edgeDistance(x, z);
    if (d <= 0) return this.zero('notForest');
    const edge = edgeFactor(d, valueNoise(x, z, EDGE_NOISE_WAVELENGTH_M, EDGE_NOISE_SEED));
    if (edge === 0) return this.zero('edge');
    if (!this.cover.inside(x, z)) return this.zero('notForest');
    const cleared = this.maskClears(x, z);
    if (cleared) return this.zero(cleared);
    const p = { x, z };
    const near = this.grid.get(Math.floor(x / 32) * 100_000 + Math.floor(z / 32));
    if (near) for (const f of near) if (polygonDistance(p, f.ring, []) > -FOOTPRINT_MARGIN_M) return this.zero('building');
    for (const l of this.lifts) if (overlaps(l, x, z, x, z, LIFT_MARGIN_M) && polylineDistance(p, l.line) < LIFT_MARGIN_M) return this.zero('lift');
    for (const s of this.stations) if (Math.hypot(s.x - x, s.z - z) < STATION_MARGIN_M) return this.zero('station');
    const t = this.inputs.terrain;
    this.ground = t.heightAt(x, z);
    this.treeline = treelineFactor(this.ground, TREELINE_NOISE_M * valueNoise(x, z, TREELINE_NOISE_WAVELENGTH_M, TREELINE_NOISE_SEED));
    if (this.treeline === 0) return this.zero('treeline');
    const sp = levelSpacing(t.levelAt(x, z));
    const dx = (t.heightAt(x + sp, z) - t.heightAt(x - sp, z)) / (2 * sp);
    const dz = (t.heightAt(x, z + sp) - t.heightAt(x, z - sp)) / (2 * sp);
    const slope = slopeFactor((Math.atan(Math.hypot(dx, dz)) * 180) / Math.PI);
    if (slope === 0) return this.zero('slope');
    return edge * this.treeline * slope;
  }

  private zero(reason: ZeroReason): number {
    this.reason = reason;
    return 0;
  }

  /** Built-up share of each land cover cell of the chunk, 0..1, from far footprints sampled every metre. */
  builtUp(): Float64Array {
    const hit = new Uint8Array(CHUNK_SIZE * CHUNK_SIZE);
    for (const f of this.footprints) {
      const i0 = Math.max(0, Math.ceil(f.x0 - this.x0 - 0.5));
      const i1 = Math.min(CHUNK_SIZE - 1, Math.floor(f.x1 - this.x0 - 0.5));
      const j0 = Math.max(0, Math.ceil(f.z0 - this.z0 - 0.5));
      const j1 = Math.min(CHUNK_SIZE - 1, Math.floor(f.z1 - this.z0 - 0.5));
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) if (!hit[j * CHUNK_SIZE + i] && polygonDistance({ x: this.x0 + i + 0.5, z: this.z0 + j + 0.5 }, f.ring, []) > 0) hit[j * CHUNK_SIZE + i] = 1;
      }
    }
    const share = new Float64Array(CELLS * CELLS);
    for (let j = 0; j < CHUNK_SIZE; j++) for (let i = 0; i < CHUNK_SIZE; i++) if (hit[j * CHUNK_SIZE + i]) share[Math.floor(j / 10) * CELLS + Math.floor(i / 10)] += 0.01;
    return share;
  }
}

let shared: { inputs: TreeInputs; sites: Map<string, ChunkSite> } | null = null;
/** Suitability (0..1) at a world point, from the baked inputs in public/data (sites of the last few chunks kept). */
export function suitability(x: number, z: number): number {
  shared ??= { inputs: loadInputs(), sites: new Map() };
  const tx = Math.min(COLS - 1, Math.max(0, Math.floor((x + HALF_W) / CHUNK_SIZE)));
  const tz = Math.min(ROWS - 1, Math.max(0, Math.floor((z + HALF_H) / CHUNK_SIZE)));
  const key = tileKey(tx, tz);
  let site = shared.sites.get(key);
  if (!site) {
    if (shared.sites.size >= 4) shared.sites.delete(shared.sites.keys().next().value!);
    site = new ChunkSite(shared.inputs, tx, tz);
    shared.sites.set(key, site);
  }
  return site.at(x, z);
}

// ------------------------------------------------------------------------------------------------ the bake

export interface TreeRecord { qx: number; qz: number; y: number; h: number; yaw: number }

/** A 'GTRE' chunk (formats.ts): header, then the trees in the given order. */
export function encodeTrees(tx: number, tz: number, trees: readonly TreeRecord[]): Buffer {
  let low = Infinity;
  for (const t of trees) low = Math.min(low, t.y);
  let y0 = Math.fround(Math.floor(low * 20) / 20);
  if (y0 > low) y0 = Math.fround(y0 - 0.05);
  const buf = Buffer.alloc(24 + 8 * trees.length);
  buf.write('GTRE', 0, 'latin1');
  buf.writeUInt16LE(1, 4);
  buf.writeUInt16LE(0, 6);
  buf.writeUInt32LE(trees.length, 8);
  buf.writeFloatLE(chunkX0(tx), 12);
  buf.writeFloatLE(chunkZ0(tz), 16);
  buf.writeFloatLE(y0, 20);
  trees.forEach((t, i) => {
    const o = 24 + 8 * i;
    const qy = Math.round((t.y - y0) * 20);
    if (qy < 0 || qy > 65535) throw new Error(`chunk ${tx}_${tz}: trunk base ${t.y} out of range from ${y0}`);
    buf.writeUInt16LE(t.qx, o);
    buf.writeUInt16LE(t.qz, o + 2);
    buf.writeUInt16LE(qy, o + 4);
    buf.writeUInt8(t.h, o + 6);
    buf.writeUInt8(t.yaw, o + 7);
  });
  return buf;
}

function forestOverview(lc: Uint8Array): PNG {
  const W = LOGIC.W / 4;
  const H = LOGIC.H / 4;
  const png = new PNG({ width: W, height: H });
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let f = 0, b = 0;
      for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
        const k = (4 * y + j) * LOGIC.W + 4 * x + i;
        f += lc[2 * k];
        b += lc[2 * k + 1];
      }
      const v = f / 16 / 255;
      const u = Math.min(1, b / 16 / 128);
      const o = 4 * (y * W + x);
      png.data[o] = Math.round((250 - 220 * v) * (1 - u) + 200 * u);
      png.data[o + 1] = Math.round((250 - 140 * v) * (1 - u) + 60 * u);
      png.data[o + 2] = Math.round((245 - 200 * v) * (1 - u) + 50 * u);
      png.data[o + 3] = 255;
    }
  }
  return png;
}

export function bakeTrees(): void {
  const inputs = loadInputs();
  const dir = relative(ROOT, inputs.choice.dir);
  log(`extract: ${inputs.choice.kind} (${dir}), forest answer of ${inputs.forestTimestamp}: ${inputs.forest.length} polygons; `
    + `${inputs.footprints.length} footprints, ${inputs.lifts.length} lifts, ${inputs.stations.length} stations, `
    + `${inputs.models.length} models the app adds`);

  const lc = new Uint8Array(LOGIC.W * LOGIC.H * 2);
  const built = new Float64Array(LOGIC.W * LOGIC.H);
  // The candidates: one Poisson disc over the map, cut into chunks.
  const candidates = new Map<string, Pt[]>();
  let candidateCount = 0;
  for (const p of poissonDisc(-HALF_W, -HALF_H, 2 * HALF_W, 2 * HALF_H, POISSON_R_M, CANDIDATE_SEED)) {
    const k = tileKey(Math.floor((p.x + HALF_W) / CHUNK_SIZE), Math.floor((p.z + HALF_H) / CHUNK_SIZE));
    const list = candidates.get(k);
    if (list) list.push(p); else candidates.set(k, [p]);
    candidateCount++;
  }
  log(`candidates: ${candidateCount}`);
  const ranked = new Map<string, PassPt[]>();
  const index: TreeIndex = { format: 'garmisch-trees-1', total: 0, chunks: [] };
  const treeDir = join(DATA_DIR, 'trees');
  mkdirSync(treeDir, { recursive: true });
  const shaOut: Record<string, string> = {};
  const zero: Record<ZeroReason, number> = Object.fromEntries(ZERO_REASONS.map((r) => [r, 0])) as Record<ZeroReason, number>;
  let thinned = 0, droppedForestZero = 0, heightFloored = 0, treeBytes = 0;
  const clearedAtModels: Record<string, number> = {};
  let fullCells = 0, treesInFullCells = 0;
  const heights: number[] = new Array(27).fill(0);
  const S = LOGIC.mPerPx / 4;
  for (let tz = 0; tz < ROWS; tz++) {
    for (let tx = 0; tx < COLS; tx++) {
      const site = new ChunkSite(inputs, tx, tz);
      const { x0, z0 } = site;
      // Land cover of the chunk.
      const cellBuilt = site.builtUp();
      const forestCell = new Uint8Array(CELLS * CELLS);
      for (let cj = 0; cj < CELLS; cj++) {
        for (let ci = 0; ci < CELLS; ci++) {
          let sum = 0;
          if (site.cover.anyForest) {
            for (let b = 0; b < 4; b++) for (let a = 0; a < 4; a++) sum += site.at(x0 + ci * 10 + (a + 0.5) * S, z0 + cj * 10 + (b + 0.5) * S);
          }
          const f = Math.round((255 * sum) / 16);
          forestCell[cj * CELLS + ci] = f;
          const k = (tz * CELLS + cj) * LOGIC.W + tx * CELLS + ci;
          lc[2 * k] = f;
          built[k] = cellBuilt[cj * CELLS + ci];
          if (f === 255) fullCells++;
        }
      }
      // Ranked first, then thinned: the trees keep their candidates' rank.
      const own = candidates.get(tileKey(tx, tz)) ?? [];
      const m = RANK_MARGIN_PER_R * POISSON_R_M;
      const fixed = EARLIER_NEIGHBOURS.flatMap(([dx, dz]) => near(ranked.get(tileKey(tx + dx, tz + dz)) ?? [], x0, z0, CHUNK_SIZE, m));
      const later = LATER_NEIGHBOURS.flatMap(([dx, dz]) => near(candidates.get(tileKey(tx + dx, tz + dz)) ?? [], x0, z0, CHUNK_SIZE, m));
      const order = rankChunk(own, later, fixed, POISSON_R_M, ORDER_SEED);
      ranked.set(tileKey(tx, tz), order);
      candidates.delete(tileKey(tx, tz));       // the chunks that read it as a later neighbour are done
      ranked.delete(tileKey(tx - 1, tz - 1));   // its last later neighbour, (tx, tz), is done
      const trees: TreeRecord[] = [];
      const models = inputs.models.filter((m) => m.x > x0 - m.r && m.x < x0 + CHUNK_SIZE + m.r
        && m.z > z0 - m.r && m.z < z0 + CHUNK_SIZE + m.r);
      for (const p of site.cover.anyForest ? order : []) {
        const qx = Math.min(CHUNK_SIZE * Q - 1, Math.round((p.x - x0) * Q));
        const qz = Math.min(CHUNK_SIZE * Q - 1, Math.round((p.z - z0) * Q));
        const s = site.at(x0 + qx / Q, z0 + qz / Q);
        if (s === 0) {
          zero[site.reason!]++;
          continue;
        }
        const gx = tx * CHUNK_SIZE * Q + qx;
        const gz = tz * CHUNK_SIZE * Q + qz;
        if (hash01(gx, gz, KEEP_SEED) >= s) {
          thinned++;
          continue;
        }
        const cell = Math.floor(qz / Q / 10) * CELLS + Math.floor(qx / Q / 10);
        if (forestCell[cell] === 0) {
          droppedForestZero++;
          continue;
        }
        const model = models.find((m) => Math.hypot(m.x - (x0 + qx / Q), m.z - (z0 + qz / Q)) < m.r);
        if (model) {
          clearedAtModels[model.id] = (clearedAtModels[model.id] ?? 0) + 1;
          continue;
        }
        if (forestCell[cell] === 255) treesInFullCells++;
        const height = (HEIGHT_BASE_M + HEIGHT_SPREAD_M * hash01(gx, gz, HEIGHT_SEED))
          * (HEIGHT_AT_TREELINE + (1 - HEIGHT_AT_TREELINE) * site.treeline);
        if (height < HEIGHT_MIN_M) heightFloored++;
        const h = Math.min(255, Math.max(0, Math.round((height - HEIGHT_MIN_M) * 10)));
        heights[Math.floor(h / 10)]++;
        trees.push({ qx, qz, y: site.ground - TRUNK_SINK_M, h, yaw: Math.floor(hash01(gx, gz, YAW_SEED) * 256) });
      }
      const rel = `trees/${tileKey(tx, tz)}.bin`;
      if (trees.length > 0) {
        const bytes = encodeTrees(tx, tz, trees);
        writeFileSync(join(DATA_DIR, rel), bytes);
        shaOut[rel] = sha256(bytes);
        treeBytes += bytes.length;
        index.chunks.push([tx, tz, trees.length]);
        index.total += trees.length;
      }
    }
    log(`row ${tz}: ${index.total} trees so far`);
  }
  for (const f of readdirSync(treeDir)) if (f.endsWith('.bin') && !shaOut[`trees/${f}`]) rmSync(join(treeDir, f));
  const indexText = `${JSON.stringify(index)}\n`;
  writeFileSync(join(treeDir, 'index.json'), indexText);

  // Built-up: coverage, then a 3 × 3 box blur (cells off the map left out of the mean).
  for (let j = 0; j < LOGIC.H; j++) {
    for (let i = 0; i < LOGIC.W; i++) {
      let sum = 0, n = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = i + di, jj = j + dj;
        if (ii < 0 || jj < 0 || ii >= LOGIC.W || jj >= LOGIC.H) continue;
        sum += built[jj * LOGIC.W + ii];
        n++;
      }
      lc[2 * (j * LOGIC.W + i) + 1] = Math.round((255 * sum) / n);
    }
  }
  const lcBytes = deflateSync(lc, { level: 9 });
  writeFileSync(join(DATA_DIR, 'landcover.zl'), lcBytes);

  mkdirSync(TERRAIN_REPORTS_DIR, { recursive: true });
  const pngBytes = PNG.sync.write(forestOverview(lc));
  writeFileSync(join(TERRAIN_REPORTS_DIR, 'forest-overview.png'), pngBytes);

  let forestSum = 0, forestCells = 0, builtCells = 0;
  for (let k = 0; k < LOGIC.W * LOGIC.H; k++) {
    forestSum += lc[2 * k];
    if (lc[2 * k] > 0) forestCells++;
    if (lc[2 * k + 1] > 0) builtCells++;
  }
  const mapHa = (4 * HALF_W * HALF_H) / 10_000;
  const pendingPaint = (Object.entries(PAINT_QUERIES) as [OsmQueryName, string][]).filter(([q]) => inputs.choice.missing.includes(q));
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const report = {
    format: 'garmisch-trees-report-1',
    extract: { kind: inputs.choice.kind, dir, forestTimestamp: inputs.forestTimestamp, missing: inputs.choice.missing },
    // Clearings that are not in the masks yet: the paint of queries the extract has no answer for.
    pending: pendingPaint.length === 0 ? 'none'
      : `${pendingPaint.map(([q]) => q).join(', ')} unanswered, so ${[...new Set(pendingPaint.map(([, k]) => k))].join(', ')} `
        + 'not painted in the masks yet: trees may stand there until a re-bake on a complete extract',
    parameters: {
      poissonRadiusM: POISSON_R_M, crownRadiusM: CROWN_RADIUS_M, snowMarginM: SNOW_MARGIN_M, infraMarginM: INFRA_MARGIN_M,
      footprintMarginM: FOOTPRINT_MARGIN_M, liftMarginM: LIFT_MARGIN_M, stationMarginM: STATION_MARGIN_M,
      modelClearingM: MODEL_CLEARING_M,
      edgeFade: { startM: EDGE_START_M, fadeM: EDGE_FADE_M, noiseM: EDGE_NOISE_M, noiseWavelengthM: EDGE_NOISE_WAVELENGTH_M,
        noiseSeed: EDGE_NOISE_SEED },
      treeline: { fullM: TREELINE_FULL_M, zeroM: TREELINE_ZERO_M, noiseM: TREELINE_NOISE_M, noiseWavelengthM: TREELINE_NOISE_WAVELENGTH_M,
        noiseSeed: TREELINE_NOISE_SEED },
      slope: { fullDeg: SLOPE_FULL_DEG, zeroDeg: SLOPE_ZERO_DEG },
      height: { baseM: HEIGHT_BASE_M, spreadM: HEIGHT_SPREAD_M, atTreeline: HEIGHT_AT_TREELINE, minM: HEIGHT_MIN_M },
      trunkSinkM: TRUNK_SINK_M,
      seeds: { candidates: CANDIDATE_SEED, order: ORDER_SEED, keep: KEEP_SEED, height: HEIGHT_SEED, yaw: YAW_SEED },
      order: { rule: 'one Poisson set over the map, cut into chunks; ranked by even passes across the chunk borders (rankChunk), then thinned; trees keep their rank', evenOrderShares: EVEN_ORDER_SHARES },
    },
    forestPolygons: inputs.forest.length,
    total: index.total,
    chunks: index.chunks.length,
    candidates: candidateCount,
    candidatesPerHa: r1(candidateCount / mapHa),
    treesPerHaInFullForestCells: r1(fullCells ? treesInFullCells / (fullCells * 0.01) : 0),
    fullForestCells: fullCells,
    zeroSuitability: zero,
    thinnedByProbability: thinned,
    droppedInForestZeroCells: droppedForestZero,
    // Trees cleared round the models the app adds, by POI or station id (MODEL_CLEARING_M).
    modelSites: inputs.models.length,
    clearedAtModels: Object.fromEntries(Object.entries(clearedAtModels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    heightFlooredTo10m: heightFloored,
    heightHistogramM: Object.fromEntries(heights.map((n, i) => [`${10 + i}`, n]).filter(([, n]) => n !== 0)),
    landcover: { forestCells, forestHa: r1((forestSum / 255) * 0.01), meanForest: r1(forestSum / (LOGIC.W * LOGIC.H)), builtUpCells: builtCells },
    bytes: { trees: treeBytes, landcover: lcBytes.length },
    images: { 'forest-overview.png': sha256(pngBytes) },
    sha256: { 'landcover.zl': sha256(lcBytes), 'trees/index.json': sha256(indexText),
      ...Object.fromEntries(Object.entries(shaOut).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) },
  };
  writeFileSync(join(TERRAIN_REPORTS_DIR, 'trees.json'), `${JSON.stringify(report, null, 2)}\n`);
  log(`done: ${index.total} trees in ${index.chunks.length} chunks, ${treeBytes} bytes; landcover.zl ${lcBytes.length} bytes`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    bakeTrees();
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
}
