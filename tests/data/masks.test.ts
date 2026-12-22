// The baked ground-paint masks (npm run bake:masks): public/data/terrain/{0,1,2}/*.mask.zl and the hasMask flags of
// terrain/index.json against the contract in src/data/formats.ts, features.json, the extract and
// tools/bake/reports/masks.json (or GARMISCH_DATA_DIR's). The extract is the real frozen one (lib/osm.ts extractChoice
// refuses anything else), so lakes, rivers and parking are always checked.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import {
  INFRA_KINDS, MASK_LEVELS, MASK_SAMPLES, SDF_UNIT, SDF_ZERO, TILE_CELLS, levelSpacing, maskInfraKind, maskSnowId, paintThresholdM, paintedAt, tileKey, tileSize,
  type MapFeatures, type PaintKind, type TerrainIndex,
} from '../../src/data/formats';
import { selectInfrastructure, type InfraElement } from '../../tools/bake/features/paint';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from '../../tools/bake/lib/dataDir';
import { extractChoice, linesOf, osmId, readExtract, ringsOf, type OsmElement, type OsmQueryName, type XZ } from '../../tools/bake/lib/osm';
import { PAINT_ORDER, drawnMarginM, idReachM, openedArea, polygonDistance, polylineDistance, type PaintShape } from '../../tools/bake/lib/sdf';
import { EASE_M, riverRibbons, type RiverPolygon } from '../../tools/bake/features/riverWidth';
import { PARKING_PAINT_M2 } from '../../tools/bake/features/paint';
import { paintShapes, riverWidthM, streetWidthM } from '../../tools/bake/masks';
import { LOGIC, insideMap } from '../../tools/bake/lib/world';

const HALF_W = (LOGIC.W * LOGIC.mPerPx) / 2;
const HALF_H = (LOGIC.H * LOGIC.mPerPx) / 2;
const MASK_BYTES = MASK_SAMPLES * MASK_SAMPLES * 4;   // 266 256
const SNOW: PaintKind[] = ['piste', 'nordic'];
const INFRA: PaintKind[] = INFRA_KINDS.slice(1);
/** The sdf byte at the distance outside a shape of this kind up to which pixels carry its code. */
const reachByte = (kind: PaintKind, s: number): number => SDF_ZERO + Math.round(-idReachM(kind, s) / SDF_UNIT);
/** [snow, infrastructure]: above these sdf bytes some shape of the layer reaches the pixel, so it has a code. */
const layerReach = (s: number): [number, number] => [Math.max(...SNOW.map((k) => reachByte(k, s))), Math.max(...INFRA.map((k) => reachByte(k, s)))];

const need = (path: string, bake: string): string => {
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run ${bake} first`);
  return path;
};
const readJson = <T>(path: string, bake: string): T => JSON.parse(readFileSync(need(path, bake), 'utf8')) as T;
const index = (): TerrainIndex => readJson<TerrainIndex>(join(DATA_DIR, 'terrain/index.json'), 'bake:pyramid');
let featuresCache: MapFeatures | null = null;
const features = (): MapFeatures => (featuresCache ??= readJson<MapFeatures>(join(DATA_DIR, 'features.json'), 'bake:features'));

const CHOICE = extractChoice();
const elements = (q: OsmQueryName): OsmElement[] => readExtract(q, CHOICE.dir).elements;
let infraCache: InfraElement[] | null = null;
/** The infrastructure the masks bake paints (features/paint.ts selectInfrastructure on the extract). */
const infrastructure = (): InfraElement[] => (infraCache ??= selectInfrastructure({ roads: elements('roads'), railways: elements('railways'),
  water: elements('water'), waterways: elements('waterways'), parking: elements('parking'), streets: elements('streets') }).painted);
const code = (kind: PaintKind): number => INFRA_KINDS.indexOf(kind);

// ------------------------------------------------------------------------------------------------ reading masks

const maskPath = (level: number, tx: number, tz: number): string => join(DATA_DIR, 'terrain', String(level), `${tileKey(tx, tz)}.mask.zl`);
const maskCache = new Map<string, Uint8Array | null>();
/** The inflated mask of a tile, or null when it has none. */
function mask(level: number, tx: number, tz: number): Uint8Array | null {
  const key = `${level}/${tx}_${tz}`;
  if (!maskCache.has(key)) {
    const path = maskPath(level, tx, tz);
    maskCache.set(key, existsSync(path) ? new Uint8Array(inflateSync(readFileSync(path))) : null);
  }
  return maskCache.get(key)!;
}
const offset = (c: number, r: number): number => 4 * ((r + 1) * MASK_SAMPLES + c + 1);
/** [snowId, infraKind] at byte offset k. */
const codes = (m: Uint8Array, k: number): [number, number] => [maskSnowId(m[k], m[k + 1]), maskInfraKind(m[k + 1])];
type Pixel = [number, number, number, number];

/** One level's masks as a map-wide pixel grid: pixel (i, j) is centred at (−HALF_W + (i + 0.5)s, −HALF_H + (j + 0.5)s). */
class Level {
  readonly s: number;
  readonly cols: number;
  readonly rows: number;
  constructor(readonly level: number) {
    this.s = levelSpacing(level);
    this.cols = (2 * HALF_W) / this.s;
    this.rows = (2 * HALF_H) / this.s;
  }

  /** [snowId, infraKind, sdfSnow, sdfInfra] of the pixel; zeros where the tile has no mask. */
  pixel(i: number, j: number, ti = Math.floor(i / TILE_CELLS), tj = Math.floor(j / TILE_CELLS)): Pixel {
    const m = mask(this.level, ti, tj);
    if (!m) return [0, 0, 0, 0];
    const k = offset(i - ti * TILE_CELLS, j - tj * TILE_CELLS);
    return [...codes(m, k), m[k + 2], m[k + 3]];
  }

  /** The pixel containing (x, z). */
  at(x: number, z: number): Pixel {
    return this.pixel(Math.floor((x + HALF_W) / this.s), Math.floor((z + HALF_H) / this.s));
  }

  /** Bilinear signed distance in metres (channel 2 snow, 3 infrastructure), read from one tile with its aprons. */
  sdf(x: number, z: number, channel: 2 | 3): number {
    const u = (x + HALF_W) / this.s - 0.5;
    const v = (z + HALF_H) / this.s - 0.5;
    const i = Math.floor(u);
    const j = Math.floor(v);
    const ti = Math.min(this.cols / TILE_CELLS - 1, Math.max(0, Math.floor(i / TILE_CELLS)));
    const tj = Math.min(this.rows / TILE_CELLS - 1, Math.max(0, Math.floor(j / TILE_CELLS)));
    const fu = u - i;
    const fv = v - j;
    const g = (a: number, b: number) => (this.pixel(a, b, ti, tj)[channel] - SDF_ZERO) * SDF_UNIT;
    const top = g(i, j) + fu * (g(i + 1, j) - g(i, j));
    const bottom = g(i, j + 1) + fu * (g(i + 1, j + 1) - g(i, j + 1));
    return top + fv * (bottom - top);
  }
}
const levels = [0, 1, 2].map((l) => new Level(l));
const L2 = levels[2];

/** Points every `step` metres along a line (its first point included), on the map only. */
function along(line: XZ[], step: number): XZ[] {
  const out: XZ[] = [];
  let next = 0;
  let done = 0;
  for (let k = 0; k + 1 < line.length; k++) {
    const a = line[k];
    const b = line[k + 1];
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    for (; len > 0 && next <= done + len; next += step) {
      const t = (next - done) / len;
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
    }
    done += len;
  }
  return out.filter((p) => insideMap(p.x, p.z));
}
const plan = (line: number[]): XZ[] => {
  const out: XZ[] = [];
  for (let i = 0; i < line.length; i += 3) out.push({ x: line[i], z: line[i + 2] });
  return out;
};
const ringOf = (flat: number[]): XZ[] => {
  const out: XZ[] = [];
  for (let i = 0; i < flat.length; i += 2) out.push({ x: flat[i], z: flat[i + 1] });
  return out;
};
const ringArea = (r: XZ[]): number => Math.abs(r.slice(1).reduce((s, p, i) => s + r[i].x * p.z - p.x * r[i].z, 0)) / 2;
function insideRings(p: XZ, rings: XZ[][]): boolean {
  let inside = false;
  for (const r of rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      if ((r[i].z > p.z) !== (r[j].z > p.z) && p.x < ((r[j].x - r[i].x) * (p.z - r[i].z)) / (r[j].z - r[i].z) + r[i].x) inside = !inside;
    }
  }
  return inside;
}
/** Pixels of level 2 whose centre lies inside the rings, with their pixel indices. */
function pixelsInside(rings: XZ[][]): [number, number][] {
  const xs = rings.flat().map((p) => p.x);
  const zs = rings.flat().map((p) => p.z);
  const s = L2.s;
  const out: [number, number][] = [];
  for (let j = Math.floor((Math.min(...zs) + HALF_H) / s); j <= Math.floor((Math.max(...zs) + HALF_H) / s); j++) {
    for (let i = Math.floor((Math.min(...xs) + HALF_W) / s); i <= Math.floor((Math.max(...xs) + HALF_W) / s); i++) {
      const c = { x: -HALF_W + (i + 0.5) * s, z: -HALF_H + (j + 0.5) * s };
      if (i >= 0 && j >= 0 && i < L2.cols && j < L2.rows && insideRings(c, rings)) out.push([i, j]);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ the tests

// ------------------------------------------------------------------------------------------------ the closing, as drawn

const CHANNEL = ['snow', 'infrastructure'];
/** Pairs of opposite neighbours: across a pixel horizontally, vertically and diagonally. */
const PAIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];

/** Calls f for every core pixel of every mask of a level, with its centre (x, z). */
function forEachPixel(level: number, f: (m: Uint8Array, x: number, z: number, c: number, r: number) => void): void {
  const s = levelSpacing(level);
  for (const [l, tx, tz, , , hasMask] of index().tiles) {
    if (l !== level || !hasMask) continue;
    const m = mask(level, tx, tz)!;
    for (let r = 0; r < TILE_CELLS; r++) {
      for (let c = 0; c < TILE_CELLS; c++) f(m, -HALF_W + tx * tileSize(level) + (c + 0.5) * s, -HALF_H + tz * tileSize(level) + (r + 0.5) * s, c, r);
    }
  }
}

/** The kind of a channel's code. */
const kindOfCode = (ch: number, v: number): PaintKind => (ch === 0 ? features().paint[v].kind : INFRA_KINDS[v]);
/** Whether the app draws a channel at the centre of pixel (c, r) of a mask: a code, and a distance above its kind's threshold. */
const drawnAt = (m: Uint8Array, ch: number, s: number) => (c: number, r: number): boolean => {
  const k = offset(c, r);
  const v = codes(m, k)[ch];
  return v !== 0 && (m[k + 2 + ch] - SDF_ZERO) * SDF_UNIT > paintThresholdM(kindOfCode(ch, v), s);
};

/** The shapes of one channel as segments with radii (area edges 0), for exact distances near a point. */
interface ChannelGeometry {
  /** Distance from (x, z) to the nearest shape of the channel as drawn at pixel size s (negative inside one). */
  drawnDistance(x: number, z: number, s: number): number;
  /**
   * Whether (x, z) lies in a disc of radius 0.75 s that no shape as drawn enters, searched on a grid of step h = rho/16:
   * a centre counts if every shape as drawn is at least rho − h away (lenient: open when in doubt), or with `strict`,
   * rho + h (a disc clearly clear: filled when in doubt).
   */
  clearDisc(x: number, z: number, s: number, strict?: boolean): boolean;
  /** Distance from (x, z) to the edge of the nearest shape with this code (negative inside a ribbon). */
  codeDistance(x: number, z: number, code: number): number;
  /** Whether (x, z) lies inside an area with this code. */
  insideCode(x: number, z: number, code: number): boolean;
}
const geometryCache = new Map<string, ChannelGeometry>();
/** A channel's shapes as the masks of pixel size s paint them: car parks opened there (thin parts dropped, sdf.ts openedArea).
 *  With `only`, those of these kinds alone. */
function channelGeometry(ch: 0 | 1, s: number, only?: PaintKind[]): ChannelGeometry {
  const cacheKey = `${ch}:${s}:${only?.join(',') ?? ''}`;
  const cached = geometryCache.get(cacheKey);
  if (cached) return cached;
  const all = paintShapes(features(), infrastructure()).filter((sh) => SNOW.includes(sh.kind) === (ch === 0) && paintedAt(sh.kind, s)
    && (!only || only.includes(sh.kind)));
  const codeOf = (sh: PaintShape): number => (ch === 0 ? sh.id : INFRA_KINDS.indexOf(sh.kind));
  // Each area at this level: its edges [ax, az, bx, bz, ...] and inside (null: a car park dropped here).
  const edgesOf = all.map((sh): { e: Float64Array; inside: (p: { x: number; z: number }) => boolean } | null => {
    if (!sh.rings) return null;
    if (sh.kind === 'parking') { const o = openedArea(sh.rings, s, PARKING_PAINT_M2); return o && { e: o.edges, inside: o.inside }; }
    const out: number[] = [];
    for (const rg of sh.rings) for (let i = 0; i < rg.length; i++) { const a = rg[i], b = rg[(i + 1) % rg.length]; out.push(a.x, a.z, b.x, b.z); }
    return { e: Float64Array.from(out), inside: (p) => polygonDistance(p, sh.rings![0], sh.rings!.slice(1)) > 0 };
  });
  // Segments [ax, az, bx, bz, radius, shape index].
  const segs: number[] = [];
  all.forEach((sh, si) => {
    if (sh.rings) {
      const e = edgesOf[si]?.e;
      if (e) for (let k = 0; k < e.length; k += 4) segs.push(e[k], e[k + 1], e[k + 2], e[k + 3], 0, si);
      return;
    }
    for (const l of sh.lines!) {
      if (l.length === 1) segs.push(l[0].x, l[0].z, l[0].x, l[0].z, sh.halfWidth!, si);
      for (let i = 0; i + 1 < l.length; i++) segs.push(l[i].x, l[i].z, l[i + 1].x, l[i + 1].z, sh.halfWidth!, si);
    }
  });
  const areas = all.map((sh, si) => ({ sh, si, a: edgesOf[si] })).filter((q) => q.a).map(({ sh, si, a }) => {
    const e = a!.e;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < e.length; k += 2) { x0 = Math.min(x0, e[k]); x1 = Math.max(x1, e[k]); z0 = Math.min(z0, e[k + 1]); z1 = Math.max(z1, e[k + 1]); }
    return { sh, si, inside: a!.inside, x0, x1, z0, z1 };
  });
  const CELL = 100;
  const grid = new Map<string, number[]>();
  for (let k = 0; k < segs.length; k += 6) {
    const pad = segs[k + 4];
    for (let gx = Math.floor((Math.min(segs[k], segs[k + 2]) - pad) / CELL); gx <= Math.floor((Math.max(segs[k], segs[k + 2]) + pad) / CELL); gx++) {
      for (let gz = Math.floor((Math.min(segs[k + 1], segs[k + 3]) - pad) / CELL); gz <= Math.floor((Math.max(segs[k + 1], segs[k + 3]) + pad) / CELL); gz++) {
        const key = `${gx},${gz}`;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key)!.push(k);
      }
    }
  }
  const near = (x: number, z: number, reach: number): number[] => {
    const out = new Set<number>();
    for (let gx = Math.floor((x - reach) / CELL); gx <= Math.floor((x + reach) / CELL); gx++) {
      for (let gz = Math.floor((z - reach) / CELL); gz <= Math.floor((z + reach) / CELL); gz++) for (const k of grid.get(`${gx},${gz}`) ?? []) out.add(k);
    }
    return [...out];
  };
  /** Distance from (x, z) to segment k's shape part, minus its radius. */
  const segDist = (x: number, z: number, k: number): number => {
    const ax = segs[k], az = segs[k + 1], dx = segs[k + 2] - ax, dz = segs[k + 3] - az;
    const L = dx * dx + dz * dz;
    const t = L > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L)) : 0;
    return Math.hypot(x - ax - t * dx, z - az - t * dz) - segs[k + 4];
  };
  const inArea = (x: number, z: number, which: (si: number) => boolean): boolean => areas.some((a) => which(a.si) && x >= a.x0 && x <= a.x1 && z >= a.z0 && z <= a.z1
    && a.inside({ x, z }));
  const margin = (k: number, s: number): number => -paintThresholdM(all[segs[k + 5]].kind, s);
  const RANGE = 80;   // beyond every reach and 2 rho of interest (2 x 15 m + 10 m margin + 7 m half width)
  const g: ChannelGeometry = {
    drawnDistance(x, z, s) {
      if (inArea(x, z, () => true)) return -1;
      let d = Infinity;
      for (const k of near(x, z, RANGE)) d = Math.min(d, segDist(x, z, k) - margin(k, s));
      return d;
    },
    clearDisc(x, z, s, strict = false) {
      const rho = 0.75 * s;
      const h = rho / 16;
      const ks = near(x, z, 2 * rho + 20).filter((k) => segDist(x, z, k) - margin(k, s) < 2 * rho + 2 * h);
      const need = strict ? rho + h : rho - h;
      for (let a = -16; a <= 16; a++) {
        for (let b = -16; b <= 16; b++) {
          if (a * a + b * b > 256) continue;
          const qx = x + a * h, qz = z + b * h;
          // A disc centre must lie outside every area too, not only far from its edges.
          if (ks.every((k) => segDist(qx, qz, k) - margin(k, s) >= need) && !inArea(qx, qz, () => true)) return true;
        }
      }
      return false;
    },
    codeDistance(x, z, code) {
      let d = Infinity;
      for (const k of near(x, z, RANGE)) if (codeOf(all[segs[k + 5]]) === code) d = Math.min(d, segDist(x, z, k));
      return d;
    },
    insideCode(x, z, code) {
      return inArea(x, z, (si) => codeOf(all[si]) === code);
    },
  };
  geometryCache.set(cacheKey, g);
  return g;
}

/**
 * The app's drawing of one channel of a mask, sampled K x K times per pixel: samples u = a/K − 1 ∈ [−1, 256] (from the
 * first apron column to the last), likewise rows; drawn[b W + a] is the code of the nearest pixel where the bilinear
 * distance exceeds its kind's threshold, else 0.
 */
const K_SAMPLES = 3;
const W_SAMPLES = (TILE_CELLS + 1) * K_SAMPLES + 1;
function drawnSamples(m: Uint8Array, ch: 0 | 1, s: number): Int32Array {
  const K = K_SAMPLES, W = W_SAMPLES;
  const drawn = new Int32Array(W * W);
  // The last sample row and column lie on the apron's centres (u, v = 256): their bilinear weight on pixel 257, which no
  // mask stores, is 0, so read pixel 256 there rather than past the array (NaN, drawn as nothing).
  const val = (c: number, r: number) => (m[offset(Math.min(c, TILE_CELLS), Math.min(r, TILE_CELLS)) + 2 + ch] - SDF_ZERO) * SDF_UNIT;
  for (let b = 0; b < W; b++) {
    const v = b / K - 1;
    const j = Math.floor(v), fv = v - j;
    for (let a = 0; a < W; a++) {
      const u = a / K - 1;
      const i = Math.floor(u), fu = u - i;
      const ni = Math.round(u), nj = Math.round(v);
      const code = codes(m, offset(ni, nj))[ch];
      if (code === 0) continue;
      const f = (val(i, j) * (1 - fu) + val(i + 1, j) * fu) * (1 - fv) + (val(i, j + 1) * (1 - fu) + val(i + 1, j + 1) * fu) * fv;
      if (f > paintThresholdM(kindOfCode(ch, code), s)) drawn[b * W + a] = code;
    }
  }
  return drawn;
}

/**
 * Parking the app draws thinner than a pixel at one level: 8-connected components of samples drawn as parking
 * (drawnSamples) that keep off the sampled border, none of whose samples has every sample within 2/3 px parking (no
 * disc of a pixel's diameter, to the sampling's resolution, fits); counted in the tile whose core holds their first
 * sample, with their centroids and sizes in samples. Two classes are no dash on bare ground: `squeezed`, parking that
 * other infrastructure kinds drawn over it (paint order) narrow (counting their samples as parking, a disc fits); and
 * `fringe`, at most a pixel's samples (9) within 2/3 px of a parking component that is not thin (a sliver of a wide
 * car park's edge that the sampling cuts off).
 */
type ThinParking = { x: number; z: number; n: number; squeezed: boolean; fringe: boolean; pixels: [number, number][]; what: string };
function thinParkingOf(level: number): ThinParking[] {
  const s = levelSpacing(level);
  const K = K_SAMPLES, W = W_SAMPLES;
  const PARK = INFRA_KINDS.indexOf('parking');
  const disc: [number, number][] = [];
  for (let db = -2; db <= 2; db++) for (let da = -2; da <= 2; da++) if (da * da + db * db <= 4) disc.push([da, db]);
  const out: ThinParking[] = [];
  for (const [l, tx, tz, , , hasMask] of index().tiles) {
    if (l !== level || !hasMask) continue;
    const drawn = drawnSamples(mask(level, tx, tz)!, 1, s);
    const park = (a: number, b: number) => a >= 0 && b >= 0 && a < W && b < W && drawn[b * W + a] === PARK;
    const paint = (a: number, b: number) => a >= 0 && b >= 0 && a < W && b < W && drawn[b * W + a] !== 0;
    // Label the components.
    const label = new Int32Array(W * W).fill(-1);
    const comps: { samples: number[]; open: boolean; wide: boolean; squeezed: boolean }[] = [];
    for (let start = 0; start < W * W; start++) {
      if (drawn[start] !== PARK || label[start] >= 0) continue;
      const c = { samples: [] as number[], open: false, wide: false, squeezed: false };
      const stack = [start];
      label[start] = comps.length;
      while (stack.length) {
        const p = stack.pop()!;
        c.samples.push(p);
        const pa = p % W, pb = (p - pa) / W;
        if (pa === 0 || pb === 0 || pa === W - 1 || pb === W - 1) c.open = true;
        if (!c.wide && disc.every(([da, db]) => park(pa + da, pb + db))) c.wide = true;
        if (!c.squeezed && disc.every(([da, db]) => paint(pa + da, pb + db))) c.squeezed = true;
        for (let db = -1; db <= 1; db++) {
          for (let da = -1; da <= 1; da++) {
            const qa = pa + da, qb = pb + db;
            if (!park(qa, qb) || label[qb * W + qa] >= 0) continue;
            label[qb * W + qa] = comps.length;
            stack.push(qb * W + qa);
          }
        }
      }
      comps.push(c);
    }
    for (const c of comps) {
      if (c.open || c.wide) continue;
      const first = c.samples[0];
      const fa = first % W, fb = (first - fa) / W;
      if (fa < K || fb < K || fa >= (TILE_CELLS + 1) * K || fb >= (TILE_CELLS + 1) * K) continue;
      const fringe = c.samples.length <= K * K && c.samples.some((p) => {
        const pa = p % W, pb = (p - pa) / W;
        return disc.some(([da, db]) => {
          const qa = pa + da, qb = pb + db;
          if (!park(qa, qb)) return false;
          const o = comps[label[qb * W + qa]];
          return o !== c && (o.wide || o.open);
        });
      });
      const ma = c.samples.reduce((t, p) => t + (p % W), 0) / c.samples.length, mb = c.samples.reduce((t, p) => t + Math.floor(p / W), 0) / c.samples.length;
      const x = -HALF_W + tx * tileSize(level) + (ma / K - 1 + 0.5) * s, z = -HALF_H + tz * tileSize(level) + (mb / K - 1 + 0.5) * s;
      const why = c.squeezed ? ', narrowed by other kinds' : fringe ? ', a fringe of a wide car park' : '';
      // The centres of the pixels whose codes the samples take.
      const keys = new Set(c.samples.map((p) => { const pa = p % W, pb = (p - pa) / W; return `${Math.round(pa / K - 1)},${Math.round(pb / K - 1)}`; }));
      const pixels = [...keys].map((k): [number, number] => { const [pc, pr] = k.split(',').map(Number);
        return [-HALF_W + tx * tileSize(level) + (pc + 0.5) * s, -HALF_H + tz * tileSize(level) + (pr + 0.5) * s]; });
      out.push({ x, z, n: c.samples.length, squeezed: c.squeezed, fringe, pixels, what: `level ${level} (${x.toFixed(1)}, ${z.toFixed(1)}) ${c.samples.length} samples${why}` });
    }
  }
  return out;
}

/** Speck-like holes the app draws in one channel at one level (see the test), with their centroids. */
function specksOf(level: number, ch: 0 | 1): { x: number; z: number; what: string }[] {
  const s = levelSpacing(level);
  const K = K_SAMPLES, W = W_SAMPLES;
  const out: { x: number; z: number; what: string }[] = [];
  for (const [l, tx, tz, , , hasMask] of index().tiles) {
    if (l !== level || !hasMask) continue;
    const drawn = drawnSamples(mask(level, tx, tz)!, ch, s);
    // Undrawn components of at most K² samples that touch neither the sampled border nor anything larger; counted in the
    // tile whose core holds their first sample.
    const seen = new Uint8Array(W * W);
    const stack: number[] = [];
    const comp: number[] = [];
    for (let start = 0; start < W * W; start++) {
      if (drawn[start] || seen[start]) continue;
      stack.length = 0; comp.length = 0;
      stack.push(start); seen[start] = 1;
      let open = false;
      while (stack.length) {
        const p = stack.pop()!;
        comp.push(p);
        const pa = p % W, pb = (p - pa) / W;
        if (pa === 0 || pb === 0 || pa === W - 1 || pb === W - 1) open = true;
        for (let db = -1; db <= 1; db++) {
          for (let da = -1; da <= 1; da++) {
            const qa = pa + da, qb = pb + db;
            if (qa < 0 || qb < 0 || qa >= W || qb >= W) continue;
            const q = qb * W + qa;
            if (drawn[q] || seen[q]) continue;
            seen[q] = 1;
            stack.push(q);
          }
        }
        if (comp.length > K * K) open = true;
        if (open && comp.length > K * K) break;
      }
      if (open || comp.length > K * K) {
        // Mark the rest of a large component seen without exploring it further each time.
        while (stack.length) { const p = stack.pop()!; const pa = p % W, pb = (p - pa) / W;
          for (let db = -1; db <= 1; db++) for (let da = -1; da <= 1; da++) { const qa = pa + da, qb = pb + db; if (qa < 0 || qb < 0 || qa >= W || qb >= W) continue; const q = qb * W + qa; if (!drawn[q] && !seen[q]) { seen[q] = 1; stack.push(q); } } }
        continue;
      }
      const first = Math.min(...comp);
      const fa = first % W, fb = (first - fa) / W;
      // Counted where its first sample lies in this tile's core (u, v ∈ [0, 256)).
      if (fa < K || fb < K || fa >= (TILE_CELLS + 1) * K || fb >= (TILE_CELLS + 1) * K) continue;
      const ma = comp.reduce((t, p) => t + (p % W), 0) / comp.length, mb = comp.reduce((t, p) => t + Math.floor(p / W), 0) / comp.length;
      const x = -HALF_W + tx * tileSize(level) + (ma / K - 1 + 0.5) * s, z = -HALF_H + tz * tileSize(level) + (mb / K - 1 + 0.5) * s;
      out.push({ x, z, what: `${CHANNEL[ch]} level ${level} (${x.toFixed(1)}, ${z.toFixed(1)}) ${comp.length} samples` });
    }
  }
  return out;
}

describe('ground-paint masks', () => {
  test('mask files match the index', () => {
    const idx = index();
    let masks = 0;
    for (const [level, tx, tz, , , hasMask] of idx.tiles) {
      const path = maskPath(level, tx, tz);
      if (level >= MASK_LEVELS) {
        expect(hasMask, `${level}/${tx}_${tz}`).toBe(0);
        continue;
      }
      expect(existsSync(path), `${level}/${tx}_${tz}.mask.zl vs hasMask ${hasMask}`).toBe(hasMask === 1);
      if (hasMask) {
        masks++;
        expect(inflateSync(readFileSync(path)).length).toBe(MASK_BYTES);
      }
    }
    expect(masks).toBeGreaterThan(0);
    for (let level = 0; level < 4; level++) {
      const listed = new Set(idx.tiles.filter((t) => t[0] === level && t[5] === 1).map((t) => `${tileKey(t[1], t[2])}.mask.zl`));
      for (const f of readdirSync(join(DATA_DIR, 'terrain', String(level)))) {
        if (f.endsWith('.mask.zl')) expect(listed.has(f), `${level}/${f} is not flagged in the index`).toBe(true);
      }
    }
  });

  test('codes are valid', () => {
    const paint = features().paint;
    // The paint table holds snow entries only (and entry 0); infrastructure is stored by kind.
    expect(paint[0]).toEqual({ kind: 'none', ref: null });
    for (const p of paint.slice(1)) expect(SNOW, `${p.kind} ${p.ref}`).toContain(p.kind);
    expect(paint.length).toBeLessThanOrEqual(4096);
    for (const [level, tx, tz, , , hasMask] of index().tiles) {
      if (!hasMask) continue;
      const m = mask(level, tx, tz)!;
      const s = levelSpacing(level);
      const [snowReach, infraReach] = layerReach(s);
      let any = 0;
      for (let k = 0; k < m.length; k += 4) {
        const [id, kind] = codes(m, k);
        const snow = m[k + 2];
        const infra = m[k + 3];
        const where = `${level}/${tx}_${tz} pixel ${k / 4}`;
        if (!(id < paint.length)) expect.fail(`${where}: snowId ${id}`);
        if (!(kind < INFRA_KINDS.length)) expect.fail(`${where}: infraKind ${kind}`);
        // A pixel inside paint, or as near it as codes reach, always has its channel's code; a code lies within its reach.
        if (id === 0 && snow > snowReach) expect.fail(`${where}: no snowId at sdf ${snow}`);
        if (kind === 0 && infra > infraReach) expect.fail(`${where}: no infraKind at sdf ${infra}`);
        if (id !== 0 && snow < reachByte(paint[id].kind, s)) expect.fail(`${where}: snowId ${id} (${paint[id].kind}) at sdf ${snow}`);
        if (kind !== 0 && infra < reachByte(INFRA_KINDS[kind], s)) expect.fail(`${where}: ${INFRA_KINDS[kind]} at sdf ${infra}`);
        if (id !== 0 || kind !== 0) any++;
      }
      expect(any, `${level}/${tx}_${tz} has a mask without codes`).toBeGreaterThan(0);
    }
  });

  test('mask aprons equal neighbours', () => {
    for (const lv of levels) {
      const [snowReach, infraReach] = layerReach(lv.s);
      const tilesX = lv.cols / TILE_CELLS;
      const tilesZ = lv.rows / TILE_CELLS;
      for (let tz = 0; tz < tilesZ; tz++) {
        for (let tx = 0; tx < tilesX; tx++) {
          const own = mask(lv.level, tx, tz);
          if (!own) continue;
          for (let dz = -1; dz <= 1; dz++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = tx + dx;
              const nz = tz + dz;
              if ((dx === 0 && dz === 0) || nx < 0 || nz < 0 || nx >= tilesX || nz >= tilesZ) continue;
              const other = mask(lv.level, nx, nz);
              // Global pixel indices both tiles hold (cores and aprons).
              const i0 = Math.max(tx, nx) * TILE_CELLS - 1;
              const i1 = Math.min(tx, nx) * TILE_CELLS + TILE_CELLS;
              const j0 = Math.max(tz, nz) * TILE_CELLS - 1;
              const j1 = Math.min(tz, nz) * TILE_CELLS + TILE_CELLS;
              for (let j = j0; j <= j1; j++) {
                for (let i = i0; i <= i1; i++) {
                  const a = offset(i - tx * TILE_CELLS, j - tz * TILE_CELLS);
                  const where = `level ${lv.level} tile ${tx}_${tz} pixel (${i - tx * TILE_CELLS}, ${j - tz * TILE_CELLS}) vs ${nx}_${nz}`;
                  if (other) {
                    const b = offset(i - nx * TILE_CELLS, j - nz * TILE_CELLS);
                    if (own[a] !== other[b] || own[a + 1] !== other[b + 1] || own[a + 2] !== other[b + 2] || own[a + 3] !== other[b + 3]) {
                      expect.fail(`${where}: ${[...own.subarray(a, a + 4)]} != ${[...other.subarray(b, b + 4)]}`);
                    }
                  } else if (own[a] !== 0 || own[a + 1] !== 0 || own[a + 2] > snowReach || own[a + 3] > infraReach) {
                    // The neighbour has no mask, so none of its pixels carries an id: paint does not reach them.
                    expect.fail(`${where} (no mask): ${[...own.subarray(a, a + 4)]}`);
                  }
                }
              }
            }
          }
        }
      }
    }
  });

  test('every piste is painted', () => {
    const f = features();
    const s = L2.s;
    const segOfId = new Map(f.segments.map((sg, i) => [sg.paintId, i]));
    const covers = (i: number, p: XZ): boolean => {
      const sg = f.segments[i];
      const d = sg.area ? polygonDistance(p, ringOf(sg.outline!), []) : sg.widthM / 2 - polylineDistance(p, plan(sg.line));
      return d > -0.75 * s;
    };
    const failures: string[] = [];
    f.segments.forEach((sg, i) => {
      // Lines: their centreline. (An area's line is a path along its outline, so areas are judged by area below.)
      const points = sg.area ? [] : along(plan(sg.line), 2.5);
      let good = 0;
      for (const p of points) {
        const [id] = L2.at(p.x, p.z);
        const other = segOfId.get(id);
        const ok = L2.sdf(p.x, p.z, 2) > 0 && other !== undefined && (f.segments[other].pisteId === sg.pisteId || covers(other, p));
        if (ok) good++;
      }
      if (points.length > 0 && good < 0.97 * points.length) failures.push(`${sg.pisteId} seg ${i} (${sg.osmId}): ${good}/${points.length}`);
      if (sg.area) {
        const outline = ringOf(sg.outline!);
        const area = ringArea(outline);
        // Painted: pixels whose id is this segment, plus pixels inside the outline that another overlapping piste won.
        // Areas under 2 000 m² (a few dozen level-2 pixels) only need some pixel painted with their id.
        let painted = 0;
        const counted = new Set<string>();
        const xs = outline.map((p) => p.x);
        const zs = outline.map((p) => p.z);
        for (let j = Math.floor((Math.min(...zs) - 10 + HALF_H) / s); j <= Math.floor((Math.max(...zs) + 10 + HALF_H) / s); j++) {
          for (let k = Math.floor((Math.min(...xs) - 10 + HALF_W) / s); k <= Math.floor((Math.max(...xs) + 10 + HALF_W) / s); k++) {
            const [id, , snow] = L2.pixel(k, j);
            if (snow < SDF_ZERO || id === 0) continue;
            if (id === sg.paintId) { painted++; counted.add(`${k},${j}`); }
          }
        }
        if (area < 2000) {
          if (painted === 0) failures.push(`${sg.pisteId} area ${sg.osmId} (${area.toFixed(0)} m²): no pixel has its id`);
          return;
        }
        for (const [k, j] of pixelsInside([outline])) {
          const [id, , snow] = L2.pixel(k, j);
          if (counted.has(`${k},${j}`) || snow < SDF_ZERO) continue;
          if (segOfId.has(id)) painted++;
        }
        const ratio = (painted * s * s) / area;
        if (Math.abs(ratio - 1) > 0.1) failures.push(`${sg.pisteId} area ${sg.osmId}: painted ${(painted * s * s).toFixed(0)} m² of ${area.toFixed(0)} m²`);
      }
    });
    expect(failures).toEqual([]);
  });

  test('tracks, roads and railways are painted (and piste lines at levels 0 and 1)', () => {
    // At every level with masks, with the app's drawing rule, centreline points every half pixel:
    // - drawn: bilinear sdf above paintThresholdM(kind, pixel) at ≥ 95 %, every kind and level;
    // - right kind at the nearest pixel (its channel's code) at ≥ 95 %; except roads and railways at level 0, where one
    //   20 m pixel often holds a road and a railway (formats.ts: not told apart at level 0): there a point counts when
    //   the pixel has any infrastructure kind (≥ 95 %), and the own kind must still hold ≥ 85 %, so a collapse of the
    //   kind order fails.
    const f = features();
    const lines: [PaintKind, XZ[], 2 | 3, number[]][] = [];
    for (const t of f.nordic) lines.push(['nordic', plan(t.line), 2, [0, 1, 2]]);
    for (const { kind, element, polygon } of infrastructure()) {
      if (polygon || (kind !== 'road_major' && kind !== 'road_minor' && kind !== 'railway')) continue;
      for (const line of linesOf(element)) lines.push([kind, line, 3, [0, 1, 2]]);
    }
    for (const sg of f.segments) if (!sg.area) lines.push(['piste', plan(sg.line), 2, [0, 1]]);   // level 2: 'every piste is painted'
    const tally = new Map<string, { all: number; drawn: number; kind: number; anyPaint: number }>();
    for (const [kind, line, channel, lvls] of lines) {
      for (const level of lvls) {
        const lv = levels[level];
        const threshold = paintThresholdM(kind, lv.s);
        const key = `${kind} L${level}`;
        const t = tally.get(key) ?? { all: 0, drawn: 0, kind: 0, anyPaint: 0 };
        for (const p of along(line, lv.s / 2)) {
          t.all++;
          if (lv.sdf(p.x, p.z, channel) > threshold) t.drawn++;
          const [id, infraKind] = lv.at(p.x, p.z);
          const got = channel === 2 ? f.paint[id].kind : INFRA_KINDS[infraKind];
          if (got === kind) t.kind++;
          if (got !== 'none') t.anyPaint++;
        }
        tally.set(key, t);
      }
    }
    const pct = (n: number, all: number) => `${(100 * n / all).toFixed(1)} %`;
    const shares = [...tally].map(([k, t]) => `${k}: drawn ${pct(t.drawn, t.all)}, kind ${pct(t.kind, t.all)}, any ${pct(t.anyPaint, t.all)} of ${t.all}`).join('; ');
    expect(tally.size).toBe(14);
    const low: string[] = [];
    for (const [k, t] of tally) {
      expect(t.all, k).toBeGreaterThan(500);
      if (t.drawn < 0.95 * t.all) low.push(`${k} drawn`);
      const infraL0 = k.endsWith(' L0') && !k.startsWith('nordic') && !k.startsWith('piste');
      if (infraL0) {
        if (t.anyPaint < 0.95 * t.all) low.push(`${k} any infrastructure kind`);
        if (t.kind < 0.85 * t.all) low.push(`${k} own kind (85 %)`);
      } else if (t.kind < 0.95 * t.all) low.push(`${k} kind`);
    }
    expect(low, shares).toEqual([]);
  });

  test('an untagged street is painted no wider than the median width tagged on its highway kind', () => {
    // masks.ts STREET_WIDTH_M against the frozen extract: for every highway value with at least 10 width-tagged streets
    // (service ways counted by highway alone), the default width does not exceed their median, so an untagged lane
    // between houses is not painted onto their walls.
    const tagged = new Map<string, number[]>();
    for (const e of elements('streets')) {
      const w = Number.parseFloat((e.tags.width ?? '').replace(',', '.'));
      if (!(Number.isFinite(w) && w > 0) || e.tags.service) continue;
      tagged.set(e.tags.highway, [...(tagged.get(e.tags.highway) ?? []), w]);
    }
    const checked: string[] = [];
    for (const [highway, ws] of tagged) {
      if (ws.length < 10) continue;
      ws.sort((a, b) => a - b);
      const median = ws.length % 2 ? ws[ws.length >> 1] : (ws[ws.length / 2 - 1] + ws[ws.length / 2]) / 2;
      checked.push(`${highway}: ${ws.length} tagged, median ${median} m, default ${streetWidthM({ highway })} m`);
      expect(streetWidthM({ highway }), checked.at(-1)).toBeLessThanOrEqual(median);
    }
    console.log(`street widths: ${checked.join('; ')}`);
    expect(checked.length).toBeGreaterThan(0);
  });

  test('streets are painted at level 2, under nothing but the kinds on top of them', () => {
    // formats.ts paintedAt: streets at level 2. Centreline points of every painted street (a car park's access
    // road: its pieces outside car parks) every half pixel, with the app's rule: drawn (bilinear sdf above the street's
    // threshold) at >= 95 %; the code at the nearest pixel is road_street or a kind painted over streets (railway, roads,
    // car parks: PAINT_ORDER) at >= 99 %, so no street is lost to a river or to nothing; road_street itself at >= 85 %
    // (a street's ends lie inside the roads it joins, and streets run into and through car parks).
    const tally = new Map<number, { all: number; drawn: number; own: number; onTop: number }>();
    const above = new Set(PAINT_ORDER.slice(0, PAINT_ORDER.indexOf('road_street') + 1).map(String));
    const lost: string[] = [];
    for (const { kind, element, lines } of infrastructure()) {
      if (kind !== 'road_street') continue;
      for (const level of [2]) {
        const lv = levels[level];
        const t = tally.get(level) ?? { all: 0, drawn: 0, own: 0, onTop: 0 };
        const threshold = paintThresholdM('road_street', lv.s);
        for (const line of lines ?? linesOf(element)) {
          for (const p of along(line, lv.s / 2)) {
            t.all++;
            if (lv.sdf(p.x, p.z, 3) > threshold) t.drawn++;
            const got = INFRA_KINDS[lv.at(p.x, p.z)[1]];
            if (got === 'road_street') t.own++;
            if (above.has(got)) t.onTop++;
            else if (lost.length < 10) lost.push(`L${level} ${osmId(element)} (${p.x.toFixed(1)}, ${p.z.toFixed(1)}): ${got}`);
          }
        }
        tally.set(level, t);
      }
    }
    const pct = (n: number, all: number) => `${(100 * n / all).toFixed(2)} %`;
    const shares = [...tally].map(([l, t]) => `L${l}: drawn ${pct(t.drawn, t.all)}, on top ${pct(t.onTop, t.all)}, own ${pct(t.own, t.all)} of ${t.all}`).join('; ');
    console.log(`streets: ${shares}`);
    expect(tally.size).toBe(1);
    for (const [l, t] of tally) {
      expect(t.all, `L${l}`).toBeGreaterThan(10_000);
      expect(t.drawn / t.all, `L${l} drawn; ${shares}`).toBeGreaterThanOrEqual(0.95);
      expect(t.onTop / t.all, `L${l} on top; ${shares}; ${lost.join('; ')}`).toBeGreaterThanOrEqual(0.99);
      expect(t.own / t.all, `L${l} own; ${shares}`).toBeGreaterThanOrEqual(0.85);
    }
  });

  test('levels 1 and 0 hold no street: no code, and nothing drawn where only a street lies', () => {
    const street = code('road_street');
    for (const level of [0, 1]) {
      const lv = levels[level];
      let pixels = 0;
      forEachPixel(level, (m, _x, _z, c, r) => { if (codes(m, offset(c, r))[1] === street) pixels++; });
      expect(pixels, `level-${level} pixels with the street code`).toBe(0);
      // Street centre lines farther than 3 pixels from every other painted shape: the level draws nothing there.
      const geo = channelGeometry(1, lv.s);
      let checked = 0;
      const drawn: string[] = [];
      for (const { kind, element, lines } of infrastructure()) {
        if (kind !== 'road_street') continue;
        for (const p of (lines ?? linesOf(element)).flatMap((line) => along(line, 20))) {
          if (geo.drawnDistance(p.x, p.z, lv.s) < 3 * lv.s) continue;
          checked++;
          const [, k] = lv.at(p.x, p.z);
          if (k !== 0 && lv.sdf(p.x, p.z, 3) > paintThresholdM(INFRA_KINDS[k], lv.s)) drawn.push(`(${p.x.toFixed(0)}, ${p.z.toFixed(0)})`);
        }
      }
      expect(checked, `level ${level}`).toBeGreaterThan(100);
      expect(drawn.slice(0, 10), `level ${level}: ${drawn.length} of ${checked}`).toEqual([]);
    }
  });

  test('no street pixel lies inside a road: none between road pixels on opposite sides (level 2)', () => {
    // sdf.ts FOOTPRINT_KINDS and the passes after the seams: a street takes no pixel of a road's closed footprint, so
    // where it crosses a road mapped as two carriageways the median stays road; and a street pixel whose two neighbours
    // in a row, a column or a diagonal both carry road_major or road_minor (a grey patch inside the road, or a notch of a
    // diagonal road's staircase) takes the road, wherever a road reaches it (idReachM: a road's code goes no further).
    const STREET = code('road_street');
    const roads = [code('road_major'), code('road_minor')];
    const road = new Set(roads);
    const geo = channelGeometry(1, L2.s);
    const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
    const found: string[] = [];
    let streets = 0, unreached = 0;
    forEachPixel(2, (m, x, z, c, r) => {
      if (codes(m, offset(c, r))[1] !== STREET) return;
      streets++;
      if (!dirs.some(([dc, dr]) => road.has(codes(m, offset(c + dc, r + dr))[1]) && road.has(codes(m, offset(c - dc, r - dr))[1]))) return;
      if (roads.every((k) => geo.codeDistance(x, z, k) >= idReachM(INFRA_KINDS[k], L2.s))) unreached++;
      else found.push(`(${x}, ${z})`);
    });
    console.log(`street pixels inside a road: ${found.length} of ${streets}; between road pixels but beyond every road's reach: ${unreached}`);
    // One such pixel: (−8892.5, −10182.5), where two streets meet a road at an acute angle, the road 4.3 m off.
    expect(unreached).toBeLessThanOrEqual(1);
    expect(streets).toBeGreaterThan(100_000);
    expect(found.slice(0, 20), `${found.length} street pixels inside a road`).toEqual([]);
  });

  test('no street or road pixel lies inside a railway: between railway pixels on opposite sides only where it crosses the tracks', () => {
    // sdf.ts OWN_GAP_KINDS: a gap the closing fills inside the railways' own closed footprint (between two tracks) is the
    // railway's; a street, road or car park beside the tracks does not take it (a grey or yellow chip in the dark band).
    // A street or road pixel between two railway pixels (in a row, a column or a diagonal) whose centre lies inside the
    // railways' own closing (drawn railway, or no disc of radius rho clear of every railway as drawn holds it, searched
    // as clearDisc does: open when in doubt, within rho/16 of the closing's edge) is left only where that line is drawn
    // at the pixel centre on its crossing with a railway (a level crossing or bridge across two tracks, drawn as
    // before): its own shape is drawn there, and a railway line crosses one of its kind within 10 m. A street or road
    // pixel between railway pixels outside that closing is at the railway band's edge, beside one track: at a crossing's
    // corner, at the end of the line or of a track, or a notch of a track's pixel staircase where the line beside takes
    // the filled gap (sdf.ts GAP_CLASS, ruled in round 1). Those are counted and named, not failed.
    const RAIL = code('railway');
    const kinds = ['road_street', 'road_major', 'road_minor'] as const;
    const railLinesAll = infrastructure().filter((p) => p.kind === 'railway' && !p.polygon).flatMap((p) => p.lines ?? linesOf(p.element));
    const crossingsOf = new Map<number, XZ[]>();
    const endsOf = new Map<number, XZ[]>();
    const railEnds = railLinesAll.flatMap((l) => [l[0], l[l.length - 1]]);
    for (const kind of kinds) {
      const pts: XZ[] = [];
      const others = infrastructure().filter((p) => p.kind === kind && !p.polygon).flatMap((p) => p.lines ?? linesOf(p.element));
      endsOf.set(code(kind), [...railEnds, ...others.flatMap((l) => [l[0], l[l.length - 1]])]);
      for (const l of railLinesAll) for (let i = 0; i + 1 < l.length; i++) for (const o of others) for (let k = 0; k + 1 < o.length; k++) {
        const a = l[i], b = l[i + 1], c = o[k], d = o[k + 1];
        const rx = b.x - a.x, rz = b.z - a.z, qx = d.x - c.x, qz = d.z - c.z, den = rx * qz - rz * qx;
        if (Math.abs(den) < 1e-12) continue;
        const t = ((c.x - a.x) * qz - (c.z - a.z) * qx) / den, u = ((c.x - a.x) * rz - (c.z - a.z) * rx) / den;
        if (t >= 0 && t <= 1 && u >= 0 && u <= 1) pts.push({ x: a.x + t * rx, z: a.z + t * rz });
      }
      crossingsOf.set(code(kind), pts);
    }
    const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
    const found: string[] = [];
    const crossing: string[] = [];
    const edge: string[] = [];
    const near = (pts: XZ[], x: number, z: number) => pts.some((q) => Math.hypot(q.x - x, q.z - z) < 10);
    for (const level of [0, 1, 2]) {
      const s = levels[level].s;
      const geo = channelGeometry(1, s);
      const railGeo = channelGeometry(1, s, ['railway']);
      forEachPixel(level, (m, x, z, c, r) => {
        const k = codes(m, offset(c, r))[1];
        if (!crossingsOf.has(k)) return;
        if (!dirs.some(([dc, dr]) => codes(m, offset(c + dc, r + dr))[1] === RAIL && codes(m, offset(c - dc, r - dr))[1] === RAIL)) return;
        const atCrossing = near(crossingsOf.get(k)!, x, z);
        if (railGeo.drawnDistance(x, z, s) >= 0 && railGeo.clearDisc(x, z, s)) {
          edge.push(`L${level} ${INFRA_KINDS[k]} (${x}, ${z}) ${atCrossing ? 'crossing corner' : near(endsOf.get(k)!, x, z) ? 'line end' : 'notch'}`);
          return;
        }
        const drawnHere = geo.codeDistance(x, z, k) < drawnMarginM(INFRA_KINDS[k], s);
        (drawnHere && atCrossing ? crossing : found).push(`L${level} ${INFRA_KINDS[k]} (${x}, ${z})${drawnHere ? '' : ' undrawn'}`);
      });
    }
    console.log(`street or road pixels between railway pixels: inside the railways' own closing ${crossing.length + found.length}, of them at a level crossing ${crossing.length} (${crossing.join('; ')}); at the band's edge ${edge.length} (${edge.join('; ')})`);
    expect(found.slice(0, 30), `${found.length} street or road pixels inside a railway`).toEqual([]);
  });

  // ---- railway widths: the railway-coded drawn width across the line by formats.ts's rule (the nearest pixel's code is
  // railway, the bilinear infrastructure distance exceeds railway's threshold), walked both ways along the normal.
  const railwayWidth = (lv: Level, p: XZ, n: XZ): number => {
    const thr = paintThresholdM('railway', lv.s);
    const drawn = (x: number, z: number) => lv.at(x, z)[1] === code('railway') && lv.sdf(x, z, 3) > thr;
    let w = 0;
    for (const sign of [1, -1]) for (let k = sign === 1 ? 0 : 0.25; k < 150; k += 0.25) { if (!drawn(p.x + sign * k * n.x, p.z + sign * k * n.z)) break; w += 0.25; }
    return w;
  };
  const railLines = (): { id: string; lines: XZ[][] }[] => infrastructure().filter((p) => p.kind === 'railway')
    .map((p) => ({ id: osmId(p.element), lines: p.lines ?? linesOf(p.element) }));
  const segDistance = (p: XZ, a: XZ, b: XZ): number => polylineDistance(p, [a, b]);

  test('a single railway track is drawn no wider than 8 m at level 2 clear of other paint, and beside paint no wider than its kind boundary allows', () => {
    // Every 5 m along every painted railway line (the full sample), a point is on a single track when no other railway
    // element lies within 15 m (two tracks closer than that form a yard by the closing, which is fine), and is measured
    // unless another painted line crosses the railway within 12 m (there the walk across runs along the crossing road)
    // or it lies within 10 m of the map's edge. A single track is drawn about 6 m wide at level 2 (4 m and the drawing
    // rule's metre each side). Clear of other paint (no other kind's drawn edge within 2 pixels of the railway's: beyond
    // the closing's reach) it is drawn no wider than 8 m. Beside paint the closing joins to it (a filled gap, which the
    // road, street or car park takes: sdf.ts GAP_CLASS) or over it, the railway's edge there is the kind boundary between
    // pixels, which formats.ts's rule (the nearest pixel's code) puts up to about half a pixel's diagonal beyond the
    // railway's last pixel on either side. There the test caps it at its 6 m and a pixel's diagonal (13.07 m): an
    // empirical cap, not a geometric bound derived from the rule (the widest measured is 11.75 m; ruled in round 2).
    // Its centre line is drawn throughout (sdf.ts CENTRE_KINDS).
    const rails = railLines();
    const crossers = infrastructure().filter((p) => !p.polygon && p.kind !== 'railway').flatMap((p) => p.lines ?? linesOf(p.element));
    const crossings: XZ[] = [];
    const cross = (a: XZ, b: XZ, c: XZ, d: XZ): XZ | null => {
      const rx = b.x - a.x, rz = b.z - a.z, qx = d.x - c.x, qz = d.z - c.z, den = rx * qz - rz * qx;
      if (Math.abs(den) < 1e-12) return null;
      const t = ((c.x - a.x) * qz - (c.z - a.z) * qx) / den, u = ((c.x - a.x) * rz - (c.z - a.z) * rx) / den;
      return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? { x: a.x + t * rx, z: a.z + t * rz } : null;
    };
    for (const { lines } of rails) for (const l of lines) for (let i = 0; i + 1 < l.length; i++) for (const o of crossers) for (let k = 0; k + 1 < o.length; k++) {
      if (Math.max(o[k].x, o[k + 1].x) < Math.min(l[i].x, l[i + 1].x) || Math.min(o[k].x, o[k + 1].x) > Math.max(l[i].x, l[i + 1].x)) continue;
      const c = cross(l[i], l[i + 1], o[k], o[k + 1]);
      if (c) crossings.push(c);
    }
    const widths: { p: XZ; w: number }[] = [];
    for (const { id, lines } of rails) for (const l of lines) {
      let next = 0;
      for (let i = 0; i + 1 < l.length; i++) {
        const a = l[i], b = l[i + 1], len = Math.hypot(b.x - a.x, b.z - a.z);
        if (!len) continue;
        const n = { x: -(b.z - a.z) / len, z: (b.x - a.x) / len };
        for (; next < len; next += 5) {
          const p = { x: a.x + ((b.x - a.x) * next) / len, z: a.z + ((b.z - a.z) * next) / len };
          if (Math.abs(p.x) > HALF_W - 10 || Math.abs(p.z) > HALF_H - 10) continue;
          if (rails.some((o) => o.id !== id && o.lines.some((m) => m.some((_, k) => k + 1 < m.length && segDistance(p, m[k], m[k + 1]) < 15)))) continue;
          if (crossings.some((c) => Math.hypot(c.x - p.x, c.z - p.z) < 12)) continue;
          widths.push({ p, w: railwayWidth(L2, p, n) });
        }
        next -= len;
      }
    }
    // Beside other paint: another kind's drawn edge within 2 pixels of the railway's drawn edge (3 m from its centre line).
    const geo = channelGeometry(1, L2.s);
    const half = 2 - paintThresholdM('railway', L2.s);
    const others = INFRA_KINDS.map((_, k) => k).filter((k) => k !== 0 && INFRA_KINDS[k] !== 'railway');
    const beside = (p: XZ) => others.some((k) => geo.insideCode(p.x, p.z, k) || geo.codeDistance(p.x, p.z, k) - drawnMarginM(INFRA_KINDS[k], L2.s) < half + 2 * L2.s);
    const bound = 2 * half + L2.s * Math.SQRT2;
    const at = (q: { p: XZ; w: number }) => `${q.w} m at (${q.p.x.toFixed(0)}, ${q.p.z.toFixed(0)})`;
    const [near, clear] = [widths.filter((q) => beside(q.p)), widths.filter((q) => !beside(q.p))];
    const over = (set: typeof widths, b: number) => set.filter((q) => q.w > b).sort((a, b2) => b2.w - a.w);
    const bands = [6.5, 8].map((b) => widths.filter((q) => q.w > 0 && q.w <= b).length);
    console.log(`single track at level 2: ${widths.length} points, ${bands[0]} at most 6.5 m, ${bands[1] - bands[0]} 6.5–8 m, ${over(widths, 8).length} over 8 m; ` +
      `clear of other paint ${clear.length} (over 8 m: ${over(clear, 8).length}); beside paint ${near.length} (over 8 m: ${over(near, 8).length}, widest ${over(near, 8).slice(0, 5).map(at).join(', ')})`);
    expect(widths.length).toBeGreaterThan(7000);
    expect(clear.length).toBeGreaterThan(5000);
    expect(over(clear, 8).slice(0, 20).map(at), `${over(clear, 8).length} clear of other paint over 8 m`).toEqual([]);
    expect(over(near, bound).slice(0, 20).map(at), `${over(near, bound).length} beside paint over ${bound.toFixed(2)} m`).toEqual([]);
    const undrawn = widths.filter((q) => q.w === 0);
    expect(undrawn.map((q) => `(${q.p.x.toFixed(0)}, ${q.p.z.toFixed(0)})`)).toEqual([]);
  });

  test('the five named railway places are drawn no wider than before streets (c70960c), at every level', () => {
    // The width across the line at the railway point nearest each place, by the rule above. The c70960c widths, measured
    // so on its masks: Kreuzeck's rack railway past the car parks, the Zugspitzbahn at Eibsee, the Garmisch station
    // yard (a yard: parallel tracks closed), the Mittenwaldbahn through Farchant, and the Hausberg stop (two tracks).
    const PLACES: [string, XZ, [number, number, number]][] = [
      ['Kreuzeck valley station', { x: -830, z: 180 }, [26.5, 6.8, 10.8]],
      ['Zugspitzbahn at Eibsee', { x: -5958.6, z: 2024.1 }, [32.3, 21.0, 22.0]],
      ['Garmisch station yard', { x: 1685, z: -2093 }, [113.5, 84.0, 72.3]],
      ['Farchant line', { x: 2911, z: -6329 }, [23.5, 12.3, 5.3]],
      ['Hausberg stop', { x: 1477, z: -1243 }, [29.3, 18.0, 12.0]],
    ];
    // At level 2 two of them lie beside streets the closing joins to the railway, so the railway's edge there is a kind
    // boundary on the pixel grid (see the single-track test): the Farchant line between a service road 3 m west of its
    // drawn edge and Partenkirchner Straße east of it (7.75 m; 5–6.25 m along the line 10 m and more either way, as at
    // c70960c), and the Hausberg stop, where Am Petersbad overlaps the two tracks' corridor (12.5 m). They are held to
    // those widths: wider than c70960c by the kind boundary, not by a swell into a gap.
    const BESIDE_L2: Record<string, number> = { 'Farchant line': 7.75, 'Hausberg stop': 12.5 };
    // At level 1 the railway at Eibsee has a car park on its other side too since thin car parks are held there (sdf.ts
    // widenedPoly), so both its edges are kind boundaries on the 10 m grid.
    const BESIDE_L1: Record<string, number> = { 'Zugspitzbahn at Eibsee': 25.25 };
    const lines = railLines().flatMap((r) => r.lines);
    const report: string[] = [];
    for (const [name, at, before] of PLACES) {
      let best = { d: Infinity, p: at, n: { x: 1, z: 0 } };
      for (const l of lines) for (let i = 0; i + 1 < l.length; i++) {
        const a = l[i], b = l[i + 1], ex = b.x - a.x, ez = b.z - a.z, len2 = ex * ex + ez * ez;
        if (!len2) continue;
        const t = Math.max(0, Math.min(1, ((at.x - a.x) * ex + (at.z - a.z) * ez) / len2));
        const q = { x: a.x + t * ex, z: a.z + t * ez }, d = Math.hypot(q.x - at.x, q.z - at.z);
        if (d < best.d) { const len = Math.sqrt(len2); best = { d, p: q, n: { x: -ez / len, z: ex / len } }; }
      }
      expect(best.d, name).toBeLessThan(10);
      const w = levels.map((lv) => railwayWidth(lv, best.p, best.n));
      report.push(`${name} ${w.join(' / ')} (c70960c ${before.join(' / ')})`);
      for (let l = 0; l < 3; l++) expect(w[l], `${name}, level ${l}`).toBeLessThanOrEqual((l === 2 ? BESIDE_L2 : l === 1 ? BESIDE_L1 : {})[name] ?? before[l]);
    }
    console.log(`railway widths, levels 0 / 1 / 2: ${report.join('; ')}`);
  });

  test('no street the app draws breaks into beads (level 2)', () => {
    // Per tile, the app's drawing (drawnSamples, 3 x 3 samples a pixel, the code of the nearest pixel): 8-connected
    // components of samples drawn as road_street that touch no sample drawn as another kind and no sampled border, of
    // at most two pixels' samples, with no other paint within a pixel (a speck of a third of a pixel in the ragged edge
    // where a street meets a river or a car park is no dot on bare ground; counted), are beads (a street broken into
    // dots). None.
    const STREET = code('road_street');
    const K = K_SAMPLES, W = W_SAMPLES;
    const beads: string[] = [];
    const counts: string[] = [];
    let edgeSpecks = 0;
    for (const level of [2]) {
      const s = levelSpacing(level);
      let components = 0;
      for (const [l, tx, tz, , , hasMask] of index().tiles) {
        if (l !== level || !hasMask) continue;
        const drawn = drawnSamples(mask(level, tx, tz)!, 1, s);
        const seen = new Uint8Array(W * W);
        for (let start = 0; start < W * W; start++) {
          if (drawn[start] !== STREET || seen[start]) continue;
          components++;
          const comp: number[] = [];
          let touches = false;
          const stack = [start];
          seen[start] = 1;
          while (stack.length) {
            const p = stack.pop()!;
            comp.push(p);
            const pa = p % W, pb = (p - pa) / W;
            if (pa === 0 || pb === 0 || pa === W - 1 || pb === W - 1) touches = true;
            for (let db = -1; db <= 1; db++) {
              for (let da = -1; da <= 1; da++) {
                const qa = pa + da, qb = pb + db;
                if (qa < 0 || qb < 0 || qa >= W || qb >= W) continue;
                const q = qb * W + qa;
                if (drawn[q] !== 0 && drawn[q] !== STREET) touches = true;
                if (drawn[q] !== STREET || seen[q]) continue;
                seen[q] = 1;
                stack.push(q);
              }
            }
          }
          if (touches || comp.length > 2 * K * K) continue;
          const own = new Set(comp);
          const nearPaint = comp.some((p) => {
            const pa = p % W, pb = (p - pa) / W;
            for (let db = -K; db <= K; db++) for (let da = -K; da <= K; da++) {
              const qa = pa + da, qb = pb + db;
              if (qa >= 0 && qb >= 0 && qa < W && qb < W && drawn[qb * W + qa] !== 0 && !own.has(qb * W + qa)) return true;
            }
            return false;
          });
          if (nearPaint) { edgeSpecks++; continue; }
          const ma = comp.reduce((t, p) => t + (p % W), 0) / comp.length, mb = comp.reduce((t, p) => t + Math.floor(p / W), 0) / comp.length;
          beads.push(`level ${level} (${(-HALF_W + tx * tileSize(level) + (ma / K - 0.5) * s).toFixed(1)}, ${(-HALF_H + tz * tileSize(level) + (mb / K - 0.5) * s).toFixed(1)}) ${comp.length} samples`);
        }
      }
      counts.push(`L${level} ${components} street components`);
    }
    console.log(`street beads: ${beads.length}; specks within a pixel of other paint: ${edgeSpecks}; ${counts.join(', ')}`);
    expect(beads.slice(0, 20), `${beads.length} beads; ${counts.join(', ')}`).toEqual([]);
  });

  test('every fragment the drawing rule paints finds a code at its nearest pixel', () => {
    const shapes = paintShapes(features(), infrastructure());
    const shapesOf = (ch: number): PaintShape[] => shapes.filter((sh) => SNOW.includes(sh.kind) === (ch === 0));
    /** A shape's own signed distance at p, positive inside (ribbons: half width minus the distance to the centreline). */
    const ownSd = (sh: PaintShape, p: XZ): number => (sh.rings
      ? polygonDistance(p, sh.rings[0], sh.rings.slice(1))
      : sh.halfWidth! - Math.min(...sh.lines!.map((l) => polylineDistance(p, l))));
    // Per level, 4 x 4 points per core pixel of every mask: where the bilinear distance of a channel exceeds the
    // threshold of any kind of that channel present among the 4 pixels the bilinear reads (none present: the most
    // negative of the channel), the rule may paint there, and the nearest pixel (the one containing the point) must
    // have a code of that channel. That bound mixes kinds: beside an area (threshold 0) a thin line's code in a
    // neighbouring pixel (threshold down to -10 m at level 0) lends its threshold to a bilinear value the area raised.
    // So a point found without a code is checked against the shapes themselves: it fails only if some shape of the
    // channel has its own signed distance there above its kind's threshold (paint belongs there and would be missing);
    // a car park by its part painted at the level (thin parts dropped: openedArea).
    const opened = new Map<string, ReturnType<typeof openedArea>>();
    const owes = (sh: PaintShape, p: XZ, s: number): boolean => {
      if (sh.kind !== 'parking') return ownSd(sh, p) > paintThresholdM(sh.kind, s);
      const key = `${sh.id}:${s}`;
      if (!opened.has(key)) opened.set(key, openedArea(sh.rings!, s, PARKING_PAINT_M2));
      return opened.get(key)?.inside(p) ?? false;
    };
    const paint = features().paint;
    const summary: string[] = [];
    const short: string[] = [];
    for (const lv of levels) {
      const s = lv.s;
      const kindsOf = [SNOW, INFRA];
      const threshold = (kind: PaintKind) => paintThresholdM(kind, s);
      const minThreshold = kindsOf.map((ks) => Math.min(...ks.map(threshold)));
      const tally = [{ painted: 0, coded: 0 }, { painted: 0, coded: 0 }];
      for (const [level, tx, tz, , , hasMask] of index().tiles) {
        if (level !== lv.level || !hasMask) continue;
        const m = mask(level, tx, tz)!;
        const sd = (c: number, r: number, ch: number) => (m[offset(c, r) + 2 + ch] - SDF_ZERO) * SDF_UNIT;
        const kindAt = (c: number, r: number, ch: number): PaintKind => {
          const [id, kind] = codes(m, offset(c, r));
          return ch === 0 ? paint[id].kind : INFRA_KINDS[kind];
        };
        for (let r = 0; r < TILE_CELLS; r++) {
          for (let c = 0; c < TILE_CELLS; c++) {
            for (let ch = 0; ch < 2; ch++) {
              // No point near this pixel can be painted if none of the 3 x 3 pixels around it reaches the lowest threshold.
              let hi = -Infinity;
              for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) hi = Math.max(hi, sd(c + dc, r + dr, ch));
              if (hi <= minThreshold[ch]) continue;
              const nearCoded = codes(m, offset(c, r))[ch] !== 0;
              for (let a = 0; a < 4; a++) {
                for (let b = 0; b < 4; b++) {
                  // The point at (c + (a + 0.5)/4, r + (b + 0.5)/4) in pixel units from the tile corner.
                  const u = c + (a + 0.5) / 4 - 0.5;
                  const v = r + (b + 0.5) / 4 - 0.5;
                  const i = Math.floor(u), j = Math.floor(v);
                  const fu = u - i, fv = v - j;
                  const val = (sd(i, j, ch) * (1 - fu) + sd(i + 1, j, ch) * fu) * (1 - fv) + (sd(i, j + 1, ch) * (1 - fu) + sd(i + 1, j + 1, ch) * fu) * fv;
                  const present = [kindAt(i, j, ch), kindAt(i + 1, j, ch), kindAt(i, j + 1, ch), kindAt(i + 1, j + 1, ch)].filter((k) => k !== 'none');
                  const t = present.length ? Math.min(...present.map(threshold)) : minThreshold[ch];
                  if (!(val > t)) continue;
                  if (!nearCoded) {
                    const at = { x: -HALF_W + tx * tileSize(level) + (c + (a + 0.5) / 4) * s, z: -HALF_H + tz * tileSize(level) + (r + (b + 0.5) / 4) * s };
                    const owed = shapesOf(ch).find((sh) => paintedAt(sh.kind, s) && owes(sh, at, s));
                    // A gap the closing filled owes paint too: outside every shape as drawn, inside the closed union.
                    const geo = channelGeometry(ch as 0 | 1, s);
                    const gap = !owed && geo.drawnDistance(at.x, at.z, s) >= 0 && !geo.clearDisc(at.x, at.z, s);
                    if (!owed && !gap) continue;   // nothing paints here: the bound above was too wide, nothing is missing
                    if (short.length < 20) {
                      short.push(`level ${level} ${tx}_${tz} (${c}, ${r}) ${ch ? 'infrastructure' : 'snow'} sdf ${val.toFixed(2)} > ${t}; ${owed ? `${owed.kind} ${owed.id} reaches it` : 'in a filled gap'}`);
                    }
                  }
                  tally[ch].painted++;
                  if (nearCoded) tally[ch].coded++;
                }
              }
            }
          }
        }
      }
      tally.forEach((t, ch) => {
        summary.push(`L${lv.level} ${ch ? 'infrastructure' : 'snow'}: ${t.coded}/${t.painted} = ${(100 * t.coded / t.painted).toFixed(4)} %`);
        expect(t.painted).toBeGreaterThan(10_000);
      });
    }
    console.log(`coded paint: ${summary.join('; ')}`);
    expect(short, summary.join('; ')).toEqual([]);
  });

  test('rivers are painted', () => {
    let good = 0;
    let all = 0;
    for (const { kind, element, polygon } of infrastructure()) {
      if (kind !== 'river' || polygon) continue;
      for (const q of along(linesOf(element).flat(), 2.5)) {
        all++;
        if (L2.sdf(q.x, q.z, 3) > 0 && L2.at(q.x, q.z)[1] === code('river')) good++;
      }
    }
    expect(all).toBeGreaterThan(1000);
    expect(good / all).toBeGreaterThanOrEqual(0.95);
  });

  test('parking is painted', () => {
    let painted = 0;
    let area = 0;
    for (const { kind, element } of infrastructure()) {
      if (kind !== 'parking') continue;
      const { outer, inner } = ringsOf(element);
      area += outer.reduce((s, r) => s + ringArea(r), 0) - inner.reduce((s, r) => s + ringArea(r), 0);
      for (const [i, j] of pixelsInside([...outer, ...inner])) {
        const [, kindCode, , infra] = L2.pixel(i, j);
        if (infra >= SDF_ZERO && kindCode !== 0) painted++;
      }
    }
    expect(Math.abs((painted * L2.s * L2.s) / area - 1)).toBeLessThanOrEqual(0.1);
  });

  test('Eibsee is ice', () => {
    const eibsee = elements('water').filter((e) => e.tags.name === 'Eibsee' && ringsOf(e).outer.length > 0);
    expect(eibsee.length).toBe(1);
    // By id: infrastructure() selects from its own read of the extract, so the element objects differ.
    expect(infrastructure().find((p) => osmId(p.element) === osmId(eibsee[0]))?.kind).toBe('lake');
    const { outer, inner } = ringsOf(eibsee[0]);
    const area = outer.reduce((s, r) => s + ringArea(r), 0) - inner.reduce((s, r) => s + ringArea(r), 0);
    // Painted: pixels inside infrastructure paint whose kind is lake (a track across the ice keeps its own channel).
    let painted = 0;
    const xs = outer.flat().map((p) => p.x);
    const zs = outer.flat().map((p) => p.z);
    for (let j = Math.floor((Math.min(...zs) - 10 + HALF_H) / L2.s); j <= Math.floor((Math.max(...zs) + 10 + HALF_H) / L2.s); j++) {
      for (let i = Math.floor((Math.min(...xs) - 10 + HALF_W) / L2.s); i <= Math.floor((Math.max(...xs) + 10 + HALF_W) / L2.s); i++) {
        const [, kind, , infra] = L2.pixel(i, j);
        if (infra >= SDF_ZERO && kind === code('lake')) painted++;
      }
    }
    expect(Math.abs((painted * L2.s * L2.s) / area - 1), `painted ${painted * 25} m² of ${area.toFixed(0)} m²`).toBeLessThanOrEqual(0.05);
  });

  // ---- river width (features/riverWidth.ts): measured on level 2 across the line, every 20 m.
  /** Neighbouring samples may differ by at most this (the ruled continuity bound). */
  const RIVER_STEP_M = 3;
  const riverPolygons = (): RiverPolygon[] => infrastructure().filter((e) => e.kind === 'river' && e.polygon)
    .map((e) => ({ ...ringsOf(e.element), rivers: e.rivers }));
  const inRiverPolygon = (q: XZ, polys: RiverPolygon[]) => polys.some((g) => insideRings(q, g.outer) && !(g.inner.length && insideRings(q, g.inner)));
  const lineAt = (line: XZ[]) => {
    const cum = [0];
    for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + Math.hypot(line[i].x - line[i - 1].x, line[i].z - line[i - 1].z));
    const at = (d: number): XZ => {
      const c = Math.max(0, Math.min(cum.at(-1)!, d));
      let i = 1;
      while (i < line.length - 1 && cum[i] < c) i++;
      const t = (c - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
      return { x: line[i - 1].x + t * (line[i].x - line[i - 1].x), z: line[i - 1].z + t * (line[i].z - line[i - 1].z) };
    };
    return { at, length: cum.at(-1)! };
  };
  /**
   * The painted river width across the line at distance s along it: walk both ways along the normal while the
   * infrastructure distance is positive. Null when the walk meets another painted kind (a bridge, a road on the bank),
   * or, with `alone`, another river shape: a river polygon (`alone.polys`, e.g. where a tributary meets its main river
   * at an angle) or another river line (`alone.lines`, within its half width and a pixel). With `coded`, the river's own
   * width: the walk ends where the nearest pixel's code stops being river (a street or road on the bank that took the
   * gap between them), and is null only where the sample itself is not river (a bridge over it).
   */
  const riverWidthAcross = (line: XZ[], s: number, alone?: { polys: RiverPolygon[]; lines: { line: XZ[]; half: number }[] }, coded = false): number | null => {
    const { at } = lineAt(line);
    const p = at(s);
    const a = at(s - 5), b = at(s + 5);
    const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    const n = { x: -(b.z - a.z) / len, z: (b.x - a.x) / len };
    const near = alone?.lines.filter((o) => o.line.some((q) => Math.abs(q.x - p.x) < 400 && Math.abs(q.z - p.z) < 400)) ?? [];
    let width = 0;
    for (const sign of [1, -1]) {
      for (let k = sign === 1 ? 0 : 0.25; k < 300; k += 0.25) {
        const q = { x: p.x + sign * k * n.x, z: p.z + sign * k * n.z };
        if (L2.sdf(q.x, q.z, 3) <= 0) break;
        const kind = L2.at(q.x, q.z)[1];
        if (coded && kind !== code('river')) { if (k === 0) return null; break; }
        if (kind !== 0 && kind !== code('river')) return null;
        if (alone && (inRiverPolygon(q, alone.polys) || near.some((o) => polylineDistance(q, o.line) < o.half + L2.s))) return null;
        width += 0.25;
      }
    }
    return width;
  };
  const steps = (widths: (number | null)[]): { worst: number; at: number; skipped: number } => {
    let worst = 0, at = -1;
    for (let i = 1; i < widths.length; i++) {
      const [u, v] = [widths[i - 1], widths[i]];
      if (u === null || v === null) continue;
      if (Math.abs(u - v) > worst) { worst = Math.abs(u - v); at = i; }
    }
    return { worst, at, skipped: widths.filter((w) => w === null).length };
  };

  /** The length of the cut through p along n that lies inside the river polygons (0 when p is outside them). */
  const polygonCut = (p: XZ, n: XZ, polys: RiverPolygon[]): number => {
    if (!inRiverPolygon(p, polys)) return 0;
    let cut = 0;
    for (const sign of [1, -1]) {
      for (let k = sign === 1 ? 0 : 0.25; k < 300 && inRiverPolygon({ x: p.x + sign * k * n.x, z: p.z + sign * k * n.z }, polys); k += 0.25) cut += 0.25;
    }
    return cut;
  };
  const normalAt = (line: XZ[], s: number): XZ => {
    const { at } = lineAt(line);
    const a = at(s - 5), b = at(s + 5);
    const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    return { x: -(b.z - a.z) / len, z: (b.x - a.x) / len };
  };
  /** Painted-width resolution: the bilinear distance on 5 m pixels reads a plain 14 m ribbon as 13.75 to 14.25 m. */
  const WIDTH_RESOLUTION_M = 0.5;

  test('river width is continuous where a river line meets a riverbank polygon', () => {
    // Every junction, from 100 m inside the polygon to 100 m past the easing (or the piece's other end), every 20 m,
    // painted widths across the line. Asserted: never below the line's own width, no gap, and neighbouring samples
    // within 3 m. A bigger step is excused only when the exact drawn width (the run through the line point of the
    // polygons, the line's ribbon and its eased ribbon, computed from the geometry) steps by more than 3 m too and a
    // polygon's outline is wider than the ribbon at one of the two samples: then the mapped outline changes there.
    // The painted width is checked against that exact width at every sample.
    const polys = riverPolygons();
    const lines = infrastructure().filter((e) => e.kind === 'river' && !e.polygon)
      .flatMap((e) => linesOf(e.element).map((line) => ({ id: osmId(e.element), line, half: riverWidthM(e.element.tags) / 2 })));
    const report: string[] = [];
    let ends = 0, skipped = 0, sampled = 0, tributaries = 0, polygonLed = 0, worstMismatch = 0;
    const excused: string[] = [];
    for (const { kind, element, polygon } of infrastructure()) {
      if (kind !== 'river' || polygon) continue;
      const own = riverWidthM(element.tags);
      for (const line of linesOf(element)) {
        const others = lines.filter((o) => o.id !== osmId(element));
        const { length, at } = lineAt(line);
        const pieces = riverRibbons(line, polys, own, EASE_M, riverWidthM({}), element.tags.name);
        /** The eased ribbon at s, across the line: its width and its centre's offset along the normal (0 inside). */
        const easedAt = (q: number): { width: number; offset: number } => {
          for (const p of pieces) {
            if (q < p.s[0] || q > p.s.at(-1)! || p.s.length < 2) continue;
            const i = Math.min(p.s.length - 2, Math.max(0, p.s.findIndex((x) => x >= q) - 1));
            const t = (q - p.s[i]) / (p.s[i + 1] - p.s[i] || 1);
            const c = { x: p.centre[i].x + t * (p.centre[i + 1].x - p.centre[i].x), z: p.centre[i].z + t * (p.centre[i + 1].z - p.centre[i].z) };
            const n = normalAt(line, q), o = at(q);
            return { width: 2 * (p.halfWidth[i] + t * (p.halfWidth[i + 1] - p.halfWidth[i])), offset: (c.x - o.x) * n.x + (c.z - o.z) * n.z };
          }
          return { width: 0, offset: 0 };
        };
        const ribbonAt = (q: number): number => Math.max(own, easedAt(q).width);
        /** The exact width of the river drawn across the line at s: the run through the line point of the polygons, the
         *  line's own ribbon and its eased ribbon. */
        const unionAt = (q: number): number => {
          const p = at(q), n = normalAt(line, q), e2 = easedAt(q);
          const inside = (k: number) => Math.abs(k) <= own / 2 || Math.abs(k - e2.offset) <= e2.width / 2
            || inRiverPolygon({ x: p.x + k * n.x, z: p.z + k * n.z }, polys);
          let w = 0;
          for (const sign of [1, -1]) for (let k = sign === 1 ? 0 : 0.25; k < 300 && inside(sign * k); k += 0.25) w += 0.25;
          return w;
        };
        for (const piece of pieces) {
          piece.atPolygon.forEach((touches, e) => {
            if (!touches) return;
            ends++;
            const tributary = !piece.eased[e];
            if (tributary) tributaries++;
            const s0 = e === 0 ? piece.s[0] : piece.s.at(-1)!;
            const out = e === 0 ? 1 : -1;
            const span = Math.min(EASE_M + 100, piece.s.at(-1)! - piece.s[0]);
            const rows: { d: number; w: number | null; ribbon: number; cut: number; union: number }[] = [];
            for (let d = -100; d <= span; d += 20) {
              const q = s0 + out * d;
              if (q < 0 || q > length || !insideMap(at(q).x, at(q).z)) continue;
              const inside = inRiverPolygon(at(q), polys);
              // Outside, a cut that runs into a polygon or another river line is not this ribbon's width.
              const w = riverWidthAcross(line, q, { polys: inside ? [] : polys, lines: others });
              rows.push({ d, w, ribbon: ribbonAt(q), cut: polygonCut(at(q), normalAt(line, q), polys), union: unionAt(q) });
            }
            const led = (r: { ribbon: number; cut: number }) => (r.cut > r.ribbon ? 'polygon' : 'ribbon');
            skipped += rows.filter((r) => r.w === null).length;
            sampled += rows.length;
            polygonLed += rows.filter((r) => led(r) === 'polygon').length;
            report.push(`${osmId(element)} ${element.tags.name ?? '(unnamed)'}${tributary ? ' (tributary)' : ''} ${e ? 'end' : 'start'} at ${s0.toFixed(0)} m: `
              + rows.map((r) => `${r.d}:${r.w === null ? '-' : r.w.toFixed(1)}${led(r) === 'polygon' ? 'P' : ''}`).join(' '));
            for (const r of rows) {
              if (r.w === null) continue;
              if (r.w === 0) report.push(`  GAP at ${r.d} m`);
              else if (r.w < own - WIDTH_RESOLUTION_M) report.push(`  NARROW ${r.w} m at ${r.d} m`);
              if (tributary && r.d > 0 && Math.abs(r.w - own) > RIVER_STEP_M) report.push(`  TRIBUTARY ${r.w} m at ${r.d} m, not its own ${own} m`);
            }
            for (let i = 1; i < rows.length; i++) {
              const [u, v] = [rows[i - 1], rows[i]];
              if (u.w === null || v.w === null || Math.abs(u.w - v.w) <= RIVER_STEP_M) continue;
              // Excused only when the exact drawn width (polygons and ribbons) steps as much and a polygon's outline is
              // part of it at one of the two samples: the mapped outline changes there.
              const outline = Math.abs(u.union - v.union) > RIVER_STEP_M && (u.union > u.ribbon || v.union > v.ribbon);
              if (outline) excused.push(`${osmId(element)} ${u.d}..${v.d} m: painted ${u.w} -> ${v.w}, outline ${u.union} -> ${v.union}`);
              else report.push(`  STEP ${Math.abs(u.w - v.w).toFixed(1)} m between ${u.d} and ${v.d} m`);
            }
            for (const r of rows) if (r.w !== null) worstMismatch = Math.max(worstMismatch, Math.abs(r.w - r.union));
          });
        }
      }
    }
    console.log(`${ends} ends (${tributaries} tributaries), ${sampled} samples: ${polygonLed} polygon-led, ${skipped} beside another river shape or at a bridge; `
      + `worst |painted - exact| ${worstMismatch} m; steps over ${RIVER_STEP_M} m excused as the mapped outline's: ${excused.length}\n${excused.join('\n')}\n${report.join('\n')}`);
    expect(ends).toBeGreaterThanOrEqual(10);
    expect(skipped / sampled).toBeLessThanOrEqual(0.25);
    // The painted width is the exact drawn geometry's within half a pixel (measured 1 m), so the excuse above rests on
    // the geometry the mask carries.
    expect(worstMismatch).toBeLessThanOrEqual(L2.s / 2);
    expect(report.filter((r) => r.startsWith('  ')), report.join('\n')).toEqual([]);
  });

  test('no painted river is interrupted', () => {
    // Every waterway=river centre line on the map (painted lines and those dropped inside river polygons, but not the
    // tunnels and culverts the bake drops on purpose): at every 10 m, level 2 draws there (bilinear infrastructure
    // distance > 0) with river or lake paint, or with a road, street or railway drawn over it at a crossing (one kind per
    // pixel: the crossing is on top, the water is not interrupted by a gap).
    const verdicts = selectInfrastructure({ roads: [], railways: [], water: elements('water'), waterways: elements('waterways'), parking: [], streets: [] })
      .verdicts.waterways;
    const over = new Set([code('road_major'), code('road_minor'), code('road_street'), code('railway')]);
    const ok = new Set([code('river'), code('lake')]);
    const bad: string[] = [];
    let samples = 0, crossings = 0;
    for (const e of elements('waterways')) {
      const v = verdicts.get(osmId(e));
      if (e.tags.waterway !== 'river' || (v !== true && v?.reason !== 'duplicate')) continue;
      for (const q of along(linesOf(e).flat(), 10)) {
        samples++;
        const kind = L2.at(q.x, q.z)[1];
        const drawn = L2.sdf(q.x, q.z, 3) > 0;
        if (drawn && over.has(kind)) crossings++;
        else if (!drawn || !ok.has(kind)) bad.push(`${osmId(e)} ${e.tags.name ?? ''} (${q.x.toFixed(0)}, ${q.z.toFixed(0)}) sdf ${L2.sdf(q.x, q.z, 3).toFixed(1)} kind ${kind}`);
      }
    }
    console.log(`${samples} samples, ${crossings} under a road or railway, ${bad.length} interrupted`);
    expect(samples).toBeGreaterThan(5000);
    expect(bad.slice(0, 40), `${bad.length} interrupted`).toEqual([]);
  });

  test('the Lahnenwiesgraben keeps its own width in its last 400 m before the Loisach', () => {
    const e = infrastructure().find((p) => p.kind === 'river' && !p.polygon && p.element.tags.name === 'Lahnenwiesgraben')!;
    expect(e).toBeDefined();
    const loisach = infrastructure().filter((p) => p.kind === 'river' && p.polygon && p.rivers?.includes('Loisach'));
    expect(loisach.length).toBeGreaterThan(0);
    const line = linesOf(e.element).flat();
    const { length } = lineAt(line);
    // Where it meets the Loisach polygon: the last ribbon piece's end.
    const pieces = riverRibbons(line, riverPolygons(), riverWidthM(e.element.tags), EASE_M, riverWidthM({}), 'Lahnenwiesgraben');
    const last = pieces.at(-1)!;
    expect(last.atPolygon[1]).toBe(true);
    expect(last.eased[1]).toBe(false);
    const end = last.s.at(-1)!;
    const own = riverWidthM(e.element.tags);
    const polys = riverPolygons();
    const widths: (number | null)[] = [];
    // Streets run along its banks in Garmisch: the brook's own (river-coded) width is measured beside them too; the gap
    // between brook and street goes to the street (sdf.ts GAP_CLASS), so the brook keeps its width.
    for (let d = 20; d <= 400; d += 20) if (end - d >= 0 && end - d <= length) widths.push(riverWidthAcross(line, end - d, { polys, lines: [] }, true));
    console.log(`Lahnenwiesgraben, last 400 m: ${widths.map((w) => (w === null ? '-' : w.toFixed(1))).join(' ')}`);
    const ok = widths.filter((w): w is number => w !== null);
    expect(ok.length).toBeGreaterThanOrEqual(15);
    for (const w of ok) expect(Math.abs(w - own)).toBeLessThanOrEqual(RIVER_STEP_M);
    for (let i = 1; i < widths.length; i++) {
      const [u, v] = [widths[i - 1], widths[i]];
      if (u !== null && v !== null) expect(Math.abs(u - v), `step at sample ${i}`).toBeLessThanOrEqual(RIVER_STEP_M);
    }
  });

  test('the Loisach below Farchant: its riverbank polygon as mapped, never narrower than the centre line\'s 14 m', () => {
    // From Farchant (z = -6391) to the map's north edge the Loisach is the riverbank multipolygon r574941, with its
    // centre lines w157957174 and w157287573 inside it. The width follows the mapped outline (ruled to stay as mapped,
    // follow-up 2), so steps between 20 m samples are measured for the report, not asserted; the centre lines are
    // painted at their own width, so where the outline narrows the river does not.
    const verdicts = selectInfrastructure({ roads: [], railways: [], water: elements('water'), waterways: elements('waterways'), parking: [], streets: [] })
      .verdicts;
    for (const id of ['w157957174', 'w157287573']) expect(verdicts.waterways.get(id)).toBe(true);
    const r574941 = ringsOf(infrastructure().find((e) => osmId(e.element) === 'r574941')!.element);
    const line = ['w157957174', 'w157287573'].flatMap((id) => linesOf(elements('waterways').find((e) => osmId(e) === id)!).flat());
    const pts = along(line, 20).filter((q) => q.z <= -6391);
    expect(pts.length).toBeGreaterThan(300);
    expect(pts.filter((q) => !inRiverPolygon(q, [r574941])).length / pts.length).toBeLessThanOrEqual(0.02);
    // The measurement for the report (painted width across the centre line, every 20 m).
    const { length } = lineAt(line);
    const widths: (number | null)[] = [];
    for (let s = 0; s <= length; s += 20) if (lineAt(line).at(s).z <= -6391) widths.push(riverWidthAcross(line, s));
    const st = steps(widths);
    const ok = widths.filter((w): w is number => w !== null).sort((x, y) => x - y);
    const big = widths.filter((w, i) => i > 0 && w !== null && widths[i - 1] !== null && Math.abs(w - widths[i - 1]!) > RIVER_STEP_M).length;
    console.log(`below Farchant: ${widths.length} samples, ${st.skipped} at bridges; width ${ok[0]}..${ok.at(-1)} m, median ${ok[Math.floor(ok.length / 2)]} m; `
      + `worst step ${st.worst} m; ${big} of ${widths.length - 1} neighbouring pairs differ by more than ${RIVER_STEP_M} m`);
    expect(ok[0]).toBeGreaterThanOrEqual(riverWidthM({}) - WIDTH_RESOLUTION_M);
  });

  // ---- parking (features/paint.ts PARKING_PAINT_M2): small car parks are not painted.
  test('no painted parking area is under 500 m², and one just over it is painted', () => {
    const parking = infrastructure().filter((e) => e.kind === 'parking');
    const areaOf = (e: OsmElement) => { const { outer, inner } = ringsOf(e); return outer.reduce((s, r) => s + ringArea(r), 0) - inner.reduce((s, r) => s + ringArea(r), 0); };
    expect(parking.filter((e) => areaOf(e.element) < PARKING_PAINT_M2).map((e) => osmId(e.element))).toEqual([]);
    // Connected parking pixels on level 2 (8 neighbours, as features/paint.ts footprintPieces), seeded from every
    // painted parking polygon.
    const seen = new Set<number>();
    const isParking = (i: number, j: number) => { const [, kind, , infra] = L2.pixel(i, j); return infra >= SDF_ZERO && kind === code('parking'); };
    const components: { area: number; ids: string[] }[] = [];
    const owner = new Map<number, string>();
    for (const e of parking) for (const [i, j] of pixelsInside(ringsOf(e.element).outer)) owner.set(j * L2.cols + i, osmId(e.element));
    for (const e of parking) {
      for (const [i0, j0] of pixelsInside(ringsOf(e.element).outer)) {
        const key0 = j0 * L2.cols + i0;
        if (seen.has(key0) || !isParking(i0, j0)) continue;
        let n = 0;
        const ids = new Set<string>();
        const stack = [key0];
        seen.add(key0);
        while (stack.length) {
          const key = stack.pop()!;
          const i = key % L2.cols, j = Math.floor(key / L2.cols);
          n++;
          if (owner.has(key)) ids.add(owner.get(key)!);
          for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
            const ni = i + di, nj = j + dj;
            const nk = nj * L2.cols + ni;
            if (ni < 0 || nj < 0 || ni >= L2.cols || nj >= L2.rows || seen.has(nk) || !isParking(ni, nj)) continue;
            seen.add(nk);
            stack.push(nk);
          }
        }
        components.push({ area: n * L2.s * L2.s, ids: [...ids] });
      }
    }
    const small = components.filter((c) => c.area < PARKING_PAINT_M2);
    console.log(`parking: ${parking.length} painted polygons, ${components.length} components on level 2, ${small.length} under ${PARKING_PAINT_M2} m²: ${small.slice(0, 20).map((c) => `${c.ids.join('+')} ${c.area} m²`).join(', ')}`);
    expect(small.map((c) => `${c.ids.join('+')} ${c.area} m²`)).toEqual([]);
    // The painted polygon nearest 600 m² that level 2 covers is painted.
    const near600 = parking.filter((e) => pixelsInside(ringsOf(e.element).outer).some(([i, j]) => L2.pixel(i, j)[3] !== 0 || L2.pixel(i, j)[2] !== 0))
      .sort((a, b) => Math.abs(areaOf(a.element) - 600) - Math.abs(areaOf(b.element) - 600))[0];
    const px = pixelsInside(ringsOf(near600.element).outer);
    const painted = px.filter(([i, j]) => isParking(i, j)).length;
    console.log(`near 600 m²: ${osmId(near600.element)} ${areaOf(near600.element).toFixed(0)} m², ${painted} of ${px.length} pixels painted parking`);
    expect(painted).toBeGreaterThanOrEqual(Math.ceil(px.length / 2));
    // Real car parks of 1,000 to 1,550 m² whose footprint has a pixel touching the rest only at a corner are painted.
    for (const id of ['w250720630', 'w864951870', 'w268281426', 'w678827149']) {
      const e = parking.find((p) => osmId(p.element) === id);
      expect(e, `${id} painted`).toBeDefined();
      const inside = pixelsInside(ringsOf(e!.element).outer);
      expect(inside.filter(([i, j]) => isParking(i, j)).length, id).toBeGreaterThanOrEqual(Math.ceil(inside.length / 2));
    }
  });

  test('a car park level 2 shows is not lost at level 1', () => {
    // In the blend from level 2 to level 1 a car park only level 2 holds breaks into specks. The one at (1222, -2112), a
    // 12 m strip, among them.
    const lost: string[] = [];
    let seen = 0;
    for (const { kind, element } of infrastructure()) {
      if (kind !== 'parking') continue;
      const { outer, inner } = ringsOf(element);
      const px = pixelsInside([...outer, ...inner]);
      const shown = px.filter(([i, j]) => { const p = L2.pixel(i, j); return INFRA_KINDS[p[1]] === 'parking' && p[3] > SDF_ZERO; });
      if (shown.length * L2.s * L2.s < PARKING_PAINT_M2 / 2) continue;
      seen++;
      const L1 = levels[1];
      const held = shown.some(([i, j]) => { const p = L1.pixel(i >> 1, j >> 1); return p[1] !== 0 && p[3] > SDF_ZERO; });
      if (!held) lost.push(`${osmId(element)} at (${outer[0][0].x.toFixed(0)}, ${outer[0][0].z.toFixed(0)})`);
    }
    expect(seen).toBeGreaterThan(130);
    expect(lost).toEqual([]);
  });

  test('a yard\'s outline is not notched between the ends of its tracks', () => {
    // The Garmisch station yard's five tracks that end at its southern end, and the Grainau depot's nine: every point
    // between two neighbouring ends (x, z, in order across the yard) is drawn as railway at levels 2 and 1.
    const ENDS: Record<string, [number, number][]> = {
      'Garmisch station': [[1749.8, -1970.2], [1745, -1960.5], [1768.1, -1953.6], [1772.6, -1956.9]],
      'Grainau depot': [[-4193.9, 298.7], [-4200.1, 308.3], [-4194.2, 328.1], [-4194.5, 344.1]],
    };
    const open: string[] = [];
    for (const [name, ends] of Object.entries(ENDS)) {
      for (const lv of [levels[1], L2]) {
        for (let k = 0; k + 1 < ends.length; k++) {
          for (let t = 0; t <= 20; t++) {
            const [x, z] = [0, 1].map((c) => ends[k][c] + ((ends[k + 1][c] - ends[k][c]) * t) / 20);
            if (INFRA_KINDS[lv.at(x, z)[1]] !== 'railway' || lv.sdf(x, z, 3) <= paintThresholdM('railway', lv.s)) open.push(`${name}, level ${lv.level}: (${x.toFixed(1)}, ${z.toFixed(1)})`);
          }
        }
      }
    }
    expect(open).toEqual([]);
  });

  test('coarse levels keep wide features', () => {
    // Streets are painted at level 2 only: where level 2's depth may come from a street (one within that depth and a
    // pixel), the coarse levels owe nothing; counted.
    const failures: string[] = [];
    const fineGeo = channelGeometry(1, L2.s);
    const STREET = code('road_street');
    let streetDepth = 0;
    for (const lv of [levels[0], levels[1]]) {
      for (let j = 0; j < lv.rows; j++) {
        for (let i = 0; i < lv.cols; i++) {
          const x = -HALF_W + (i + 0.5) * lv.s;
          const z = -HALF_H + (j + 0.5) * lv.s;
          const px = lv.pixel(i, j);
          for (const channel of [2, 3] as const) {
            if (px[channel] > SDF_ZERO) continue;
            const fine = L2.sdf(x, z, channel);
            if (fine > 2 * lv.s && channel === 3 && !paintedAt('road_street', lv.s) && fineGeo.codeDistance(x, z, STREET) < fine + L2.s) { streetDepth++; continue; }
            if (fine > 2 * lv.s) failures.push(`level ${lv.level} (${x}, ${z}) channel ${channel}: level 2 says ${fine.toFixed(2)} m, here ${px[channel]}`);
          }
        }
      }
    }
    console.log(`coarse levels: ${streetDepth} pixels deep at level 2 by a street, not owed`);
    expect(failures.slice(0, 20)).toEqual([]);
  });

  test('no single-pixel codes inside paint', () => {
    // Speckle, per channel: a pixel inside the channel's paint whose code none of its eight neighbours shares. None at
    // levels 1 and 2. At level 0 a 20 m pixel can hold several ways of one kind (a station's tracks), so there only the
    // look counts: no pixel's look (difficulty for pistes, else the kind) differs from all its neighbours'.
    const paint = features().paint;
    const segOf = new Map(features().segments.map((sg) => [sg.paintId, sg]));
    const look = (ch: number, v: number): string => (ch === 1 ? INFRA_KINDS[v] : segOf.has(v) ? `piste ${segOf.get(v)!.difficulty}` : paint[v].kind);
    const lone: string[] = [];
    const odd: string[] = [];
    const counts = [0, 0];
    for (const [level, tx, tz, , , hasMask] of index().tiles) {
      if (!hasMask || level >= MASK_LEVELS) continue;
      const m = mask(level, tx, tz)!;
      for (let r = 0; r < TILE_CELLS; r++) {
        for (let c = 0; c < TILE_CELLS; c++) {
          for (let ch = 0; ch < 2; ch++) {
            const k = offset(c, r);
            const v = codes(m, k)[ch];
            if (v === 0 || m[k + 2 + ch] < SDF_ZERO) continue;
            const around: number[] = [];
            for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) if (dr || dc) around.push(codes(m, offset(c + dc, r + dr))[ch]);
            if (around.includes(v)) continue;
            counts[ch]++;
            const what = `${level}/${tx}_${tz} (${c}, ${r}) ${ch ? 'infrastructure' : 'snow'} ${v} ${look(ch, v)}`;
            if (level > 0) lone.push(what);
            if (!around.some((n) => n !== 0 && look(ch, n) === look(ch, v))) odd.push(what);
          }
        }
      }
    }
    expect(lone.slice(0, 20), `${lone.length} lone pixels`).toEqual([]);
    expect(odd.slice(0, 20), `${odd.length} pixels of a look no neighbour shares`).toEqual([]);
  });

  test('no gap narrower than 1.5 pixels as drawn stays open (both channels)', () => {
    // Each channel's union is closed as drawn (formats.ts): a gap between its shapes as the app draws them (each shape
    // grown by its kind's drawn margin) narrower than 1.5 px is filled. Candidates: pixels the app does not draw at their
    // centre while it draws both neighbours across them (horizontally, vertically or diagonally). Each must lie in a disc
    // of radius rho = 0.75 px clear of every shape as drawn: the closing's own definition of outside.
    const failures: string[] = [];
    const counts: string[] = [];
    for (const ch of [0, 1] as const) {
      for (const lv of levels) {
        const geo = channelGeometry(ch, lv.s);
        let n = 0;
        forEachPixel(lv.level, (m, x, z, c, r) => {
          const drawn = drawnAt(m, ch, lv.s);
          if (drawn(c, r)) return;
          if (!PAIRS.some(([dc, dr]) => drawn(c + dc, r + dr) && drawn(c - dc, r - dr))) return;
          n++;
          if (!geo.clearDisc(x, z, lv.s)) failures.push(`${CHANNEL[ch]} level ${lv.level} (${x}, ${z})`);
        });
        counts.push(`${CHANNEL[ch]} L${lv.level} ${n}`);
      }
    }
    console.log(`gaps across a pixel: candidates ${counts.join(', ')}; ${failures.length} in no clear disc`);
    expect(failures.slice(0, 20), `${failures.length} in no clear disc; candidates ${counts.join(', ')}`).toEqual([]);
  });

  test('the app draws no hole smaller than a pixel inside paint (both channels)', () => {
    // In the app's own terms: per tile, the drawing rule (formats.ts) sampled 3 x 3 times per pixel (on the pixel
    // centre and a third and two thirds of the way to the next), with the code of the nearest pixel. A hole is a set
    // of undrawn samples, 8-connected, enclosed by drawn samples; one of at most 9 samples (a pixel) is a speck. The
    // one class allowed: a speck whose centre lies in a disc of radius rho clear of every shape as drawn, i.e. in a gap
    // at least 1.5 px wide as drawn, which the rule keeps open (the app's bilinear drawing makes it a pixel or less).
    const specks: string[] = [];
    const counts: string[] = [];
    for (const ch of [0, 1] as const) {
      for (const lv of levels) {
        const geo = channelGeometry(ch, lv.s);
        const found = specksOf(lv.level, ch);
        const open = found.filter((h) => geo.clearDisc(h.x, h.z, lv.s));
        counts.push(`${CHANNEL[ch]} L${lv.level} ${found.length} (${open.length} in gaps open by the rule)`);
        specks.push(...found.filter((h) => !open.includes(h)).slice(0, 5).map((h) => h.what));
      }
    }
    console.log(`specks: ${counts.join(', ')}`);
    expect(specks, counts.join(', ')).toEqual([]);
  });

  test('the app draws no car park thinner than a pixel', () => {
    // Car parks narrower than 1.5 px are dropped per level (sdf.ts openedArea), so no parking the app paints is a dash.
    // Three classes allowed: parking that kinds drawn over it (roads, railways, rivers: paint order) narrow, slivers of
    // at most a pixel at the edge of a wide car park (thinParkingOf), and paint in a gap the closing filled between a
    // car park and another kind (outside every shape as drawn; the gap takes parking by paint order).
    const thin: string[] = [];
    const counts: string[] = [];
    for (const lv of levels) {
      const geo = channelGeometry(1, lv.s);
      const found = thinParkingOf(lv.level);
      const gap = found.filter((t) => !t.squeezed && !t.fringe && t.pixels.some(([px, pz]) => geo.drawnDistance(px, pz, lv.s) >= 0 && !geo.clearDisc(px, pz, lv.s, true)));
      counts.push(`L${lv.level} ${found.length} (${found.filter((t) => t.squeezed).length} narrowed by other kinds, ${found.filter((t) => !t.squeezed && t.fringe).length} fringes, ${gap.length} in filled gaps)`);
      thin.push(...found.filter((t) => !t.squeezed && !t.fringe && !gap.includes(t)).slice(0, 5).map((t) => t.what));
    }
    console.log(`parking thinner than a pixel: ${counts.join(', ')}`);
    expect(thin, counts.join(', ')).toEqual([]);
  });

  test('every pixel inside a channel\'s paint carries a code of that channel', () => {
    const bad: string[] = [];
    for (const lv of levels) {
      forEachPixel(lv.level, (m, x, z, c, r) => {
        const k = offset(c, r);
        const cs = codes(m, k);
        for (const ch of [0, 1]) if (m[k + 2 + ch] > SDF_ZERO && cs[ch] === 0) bad.push(`${CHANNEL[ch]} level ${lv.level} (${x}, ${z})`);
      });
    }
    expect(bad.slice(0, 20), `${bad.length} uncoded`).toEqual([]);
  });

  test('a code reaches no further than idReachM, or 2 rho into a gap the closing filled', () => {
    // A pixel's code is of a shape whose own signed distance there exceeds −idReachM (its kind, the level), except in a
    // gap the closing filled (outside every shape as drawn, inside the closed union): there the shapes beside the gap,
    // within 2 rho = 1.5 px of it as drawn (their own distance less their kind's drawn margin), qualify too.
    const bad: string[] = [];
    const filled = [0, 0];
    for (const ch of [0, 1] as const) {
      for (const lv of levels) {
        const geo = channelGeometry(ch, lv.s);
        forEachPixel(lv.level, (m, x, z, c, r) => {
          const v = codes(m, offset(c, r))[ch];
          if (v === 0) return;
          const kind = ch === 0 ? features().paint[v].kind : INFRA_KINDS[v];
          const d = geo.codeDistance(x, z, v);
          if (d < idReachM(kind, lv.s)) return;
          if (geo.insideCode(x, z, v)) return;
          const inGap = geo.drawnDistance(x, z, lv.s) >= -1e-6 && !geo.clearDisc(x, z, lv.s, true);
          if (inGap) filled[ch]++;
          if (!(inGap && d - drawnMarginM(kind, lv.s) < 1.5 * lv.s + 1e-6)) bad.push(`${CHANNEL[ch]} level ${lv.level} (${x}, ${z}) ${kind} ${v} at ${d.toFixed(2)} m${inGap ? ' in a filled gap' : ''}`);
        });
      }
    }
    console.log(`codes: ${bad.length} too far; beyond idReachM in filled gaps: snow ${filled[0]}, infrastructure ${filled[1]}`);
    expect(bad.slice(0, 20), `${bad.length} codes too far; codes beyond idReachM in filled gaps: snow ${filled[0]}, infrastructure ${filled[1]}`).toEqual([]);
  });

  test('size', () => {
    let bytes = 0;
    for (const [level, tx, tz, , , hasMask] of index().tiles) if (hasMask) bytes += statSync(maskPath(level, tx, tz)).size;
    expect(bytes).toBeLessThanOrEqual(20_000_000);
  });

  test('the report names the frozen extract and the sha-256 of every mask', () => {
    const r = readJson<{ extract: string; sha256: Record<string, string>; levels: { level: number; masks: number; bytes: number }[] }>(
      join(TERRAIN_REPORTS_DIR, 'masks.json'), 'bake:masks');
    expect(r.extract).toBe('frozen');
    expect(Object.keys(r).filter((k) => /pending|missing/i.test(k))).toEqual([]);
    const files = index().tiles.filter((t) => t[5] === 1).map(([level, tx, tz]) => `terrain/${level}/${tileKey(tx, tz)}.mask.zl`);
    expect(Object.keys(r.sha256).filter((k) => k.endsWith('.mask.zl')).sort()).toEqual([...files].sort());
    for (const f of files) expect(createHash('sha256').update(readFileSync(join(DATA_DIR, f))).digest('hex'), f).toBe(r.sha256[f]);
    for (const l of r.levels) {
      expect(l.masks).toBe(files.filter((f) => f.startsWith(`terrain/${l.level}/`)).length);
      expect(l.bytes).toBe(files.filter((f) => f.startsWith(`terrain/${l.level}/`)).reduce((s, f) => s + statSync(join(DATA_DIR, f)).size, 0));
    }
  });
});
