/**
 * Bakes the terrain pyramid and the logic grid (npm run bake:pyramid) from the sources in .cache/sources/
 * (npm run bake:sources) and, once frozen, the OpenStreetMap water extract:
 *
 *   level 2 (5 m, whole map)  DGM5 tent-resampled, Copernicus GLO-30 bicubic at the same samples, fused once on one
 *                             grid, then lakes flattened;
 *   level 3 (2.5 m, detail)   DGM1 tent-resampled, blended into bicubic level 2 where DGM1 stops, lakes flattened at
 *                             level 2's lake levels;
 *   levels 1, 0, logic grid   tent-downsampled from level 2.
 *
 * Writes public/data/map.json, public/data/terrain/{index.json, logic.bin, 0..3/*.bin} and, in tools/bake/reports/,
 * terrain.json, terrain-source.png and join-{1..5}.png. Deterministic: same inputs, byte-identical outputs.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { endianness } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import {
  levelSpacing, tileKey, tileSize, type MapMeta, type TerrainIndex, type TerrainTileEntry,
} from '../../src/data/formats';
import { OSM_DIR, osmId, readExtract, ringsOf, type OsmElement, type XZ } from './lib/osm';
import { fromUtm } from './lib/utm';
import { DETAIL_AREAS, LOGIC, MAP_BOX, ORIGIN, latLonToWorld, utmToWorld, worldToUtm } from './lib/world';
import { cachedDgm1, readCopernicus, readDgm5, type GeoRaster } from './terrain/decode';
import {
  bicubicAt, blendWeight, distanceInside, flattenLakes, fuse, smoothAt, tentResample, BLEND_M, type Grid, type Lake,
} from './terrain/fusion';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from './lib/dataDir';
import { FinestTerrain } from './lib/sampler';
import { cutTile } from './terrain/tiles';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SOURCES = join(ROOT, '.cache/sources');
const MANIFESTS = join(ROOT, 'tools/bake/sources');
const OUT = DATA_DIR;
const REPORTS = TERRAIN_REPORTS_DIR;

const MAP_W = MAP_BOX.east - MAP_BOX.west;    // 20 480
const MAP_H = MAP_BOX.north - MAP_BOX.south;  // 25 600
const SOURCE_LINE = 'DGM1/DGM5 Bayern (Bayerische Vermessungsverwaltung); Copernicus GLO-30 outside Bavaria';
/** Level-3 work grids reach this far beyond their detail area, so DGM1's own edges (not the work grid's) decide the
 *  blend, and touching areas compute identical samples where they meet. More than BLEND_M plus the tent radius. */
const L3_MARGIN_M = 400;
const JOIN_NEAR_M = 100;
const JOIN_PLACES = 5;
const JOIN_PLACE_SEPARATION_M = 1500;
const JOIN_IMAGE_PX = 512;
/** Source gaps up to twice this wide, with data on both sides, are filled (closeGaps). */
const GAP_CLOSE_M = 20;
/** Tile seams (closeSeams) whose runs are all at most this long are filled. */
const SEAM_CLOSE_M = 150;
/** A seam is a straight edge: at least this long along its line. A lone run (a border corner that happens to have data
 *  again further on) is not one, and filling it would push a one-cell finger into the no-data side. */
export const SEAM_MIN_ALONG_M = 25;
/** A seam segment whose longest run is at most this long counts as open (openSeams): a defect the bake must not leave.
 *  Wider gaps against a km line are the real border, or isolated corner data far from the rest. */
export const SEAM_OPEN_M = 250;
/**
 * The Zugspitze: published height and a published position, which lies on the western summit block, 80 m west of the
 * true (eastern) summit. The summit is found as the 1 m model's highest point within searchM of that position; the bake
 * is checked within radiusM of the summit found.
 */
const ZUGSPITZE = { name: 'Zugspitze', lat: 47.42112, lon: 10.98526, publishedM: 2962, searchM: 150, radiusM: 40 };

/** The level grid covering the map at spacing s: (mapW/s + 1) x (mapH/s + 1) samples from the north-west corner. */
function mapGrid(level: number): { x0: number; z0: number; step: number; w: number; h: number } {
  const s = levelSpacing(level);
  return { x0: -MAP_W / 2, z0: -MAP_H / 2, step: s, w: MAP_W / s + 1, h: MAP_H / s + 1 };
}

const round = (v: number, digits = 2): number => Number(v.toFixed(digits));
const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

function log(msg: string): void {
  const rss = process.memoryUsage().rss / 2 ** 20;
  process.stdout.write(`[${(performance.now() / 1000).toFixed(1).padStart(6)} s, ${rss.toFixed(0).padStart(5)} MB] ${msg}\n`);
}

function source(kind: string, name: string): string {
  const path = join(SOURCES, kind, name);
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run bake:sources first`);
  return path;
}

function manifestNames(kind: string): string[] {
  const m = JSON.parse(readFileSync(join(MANIFESTS, `${kind}.json`), 'utf8')) as { files: { name: string }[] };
  return m.files.map((f) => f.name).sort();
}

function tileKm(name: string): { E: number; N: number } {
  const m = /^(\d{3})_(\d{4})\./.exec(name);
  if (!m) throw new Error(`${name}: not a Bavarian tile name`);
  return { E: Number(m[1]), N: Number(m[2]) };
}

// ---------------------------------------------------------------------------------------------------------------
// Sources on world grids

/**
 * Every DGM5 tile of the manifest (the map box grown by 1 km) in one 5 m cell-centred grid; NaN where none. Where the
 * manifest has a DGM1 tile but no DGM5 tile (the server's DGM5 file there is on a shifted grid), the 5 m cells are made
 * from DGM1 as DGM5 itself is: the mean of the 5 x 5 metre pixels, here only where all 25 are valid.
 */
export async function dgm5Mosaic(): Promise<{ grid: Grid; fromDgm1: string[] }> {
  const names = manifestNames('dgm5');
  const kms = names.map(tileKm);
  const e0 = Math.min(...kms.map((k) => k.E));
  const e1 = Math.max(...kms.map((k) => k.E));
  const n0 = Math.min(...kms.map((k) => k.N));
  const n1 = Math.max(...kms.map((k) => k.N));
  const w = (e1 - e0 + 1) * 200;
  const h = (n1 - n0 + 1) * 200;
  const data = new Float32Array(w * h).fill(NaN);
  for (let t = 0; t < names.length; t++) {
    const r = readDgm5(source('dgm5', names[t]));
    const c0 = (kms[t].E - e0) * 200;
    const r0 = (n1 - kms[t].N) * 200;
    for (let row = 0; row < r.h; row++) data.set(r.data.subarray(row * r.w, (row + 1) * r.w), (r0 + row) * w + c0);
  }
  const have = new Set(names.map((n) => n.slice(0, -4)));
  const fromDgm1: string[] = [];
  for (const name of manifestNames('dgm1')) {
    const km = tileKm(name);
    const stem = name.slice(0, -4);
    if (have.has(stem) || km.E < e0 || km.E > e1 || km.N < n0 || km.N > n1) continue;
    source('dgm1', name);
    const r = await cachedDgm1(name);
    const c0 = (km.E - e0) * 200;
    const r0 = (n1 - km.N) * 200;
    for (let row = 0; row < 200; row++) {
      for (let col = 0; col < 200; col++) {
        let sum = 0;
        let n = 0;
        for (let dy = 0; dy < 5; dy++) {
          for (let dx = 0; dx < 5; dx++) {
            const v = r.data[(row * 5 + dy) * 1000 + col * 5 + dx];
            if (v === v) { sum += v; n++; }
          }
        }
        if (n === 25) data[(r0 + row) * w + c0 + col] = sum / 25;
      }
    }
    fromDgm1.push(stem);
  }
  return { grid: { x0: e0 * 1000 + 2.5 - ORIGIN.E, z0: ORIGIN.N - ((n1 + 1) * 1000 - 2.5), step: 5, w, h, data }, fromDgm1 };
}

/**
 * Fills the thin no-data gaps of a source mosaic, in place: every NaN cell inside the morphological closing of the valid
 * cells by radius r (gaps up to 2r wide, closed off by data on both sides) takes a Gaussian-weighted (σ = r/2)
 * least-squares plane through the valid cells within 2r. Tiles clipped at slightly different border lines leave such
 * gaps where they meet; left open, the blend would treat each as a border. The real border is wider than 2r and stays
 * open. Returns the cells filled.
 */
export function closeGaps(g: Grid, r: number): number {
  const { w, h, data } = g;
  const n = w * h;
  // Distance from each cell to valid data (NaN marks valid cells), then from each cell to the cells farther than r.
  const toValid = distanceInside({ ...g, data: Float32Array.from(data, (v) => (v === v ? NaN : 0)) });
  const far = new Float32Array(n);
  let anyFar = false;
  for (let i = 0; i < n; i++) {
    if (toValid[i] > r) { far[i] = NaN; anyFar = true; }
  }
  const toFar = anyFar ? distanceInside({ ...g, data: far }) : new Float32Array(n).fill(Infinity);
  const reach = Math.ceil((2 * r) / g.step);
  const sigma2 = 2 * (r / 2) ** 2;
  const fill: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    if (data[i] === data[i] || !(toFar[i] > r)) continue;
    const c = i % w;
    const row = (i - c) / w;
    // Gaussian-weighted least-squares plane through the valid cells around, evaluated here: exact on planes,
    // so a sliver on a steep slope is not pulled towards the side with more data.
    let s0 = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0, sv = 0, sxv = 0, syv = 0;
    for (let dy = Math.max(-reach, -row); dy <= Math.min(reach, h - 1 - row); dy++) {
      for (let dx = Math.max(-reach, -c); dx <= Math.min(reach, w - 1 - c); dx++) {
        const v = data[i + dy * w + dx];
        if (v !== v) continue;
        const k = Math.exp(-((dx * dx + dy * dy) * g.step * g.step) / sigma2);
        s0 += k; sx += k * dx; sy += k * dy; sxx += k * dx * dx; sxy += k * dx * dy; syy += k * dy * dy;
        sv += k * v; sxv += k * dx * v; syv += k * dy * v;
      }
    }
    if (s0 === 0) continue;
    // Solve [s0 sx sy; sx sxx sxy; sy sxy syy] [a b c]' = [sv sxv syv]' for a by Cramer's rule.
    const det = s0 * (sxx * syy - sxy * sxy) - sx * (sx * syy - sxy * sy) + sy * (sx * sxy - sxx * sy);
    const detA = sv * (sxx * syy - sxy * sxy) - sx * (sxv * syy - sxy * syv) + sy * (sxv * sxy - sxx * syv);
    const plane = Math.abs(det) > 1e-9 * s0 * s0 * s0 ? detA / det : NaN;
    fill.push([i, plane === plane ? plane : sv / s0]);
  }
  for (const [i, v] of fill) data[i] = v;
  return fill.length;
}

/**
 * A no-data run against a 1 km tile line: `len` NaN cells in a row (or column) of one tile, starting at the tile's edge
 * cell next to the line, with data on both ends: the neighbouring tile's edge cell across the line, and the tile's own
 * data `len` cells in. That is what two source tiles clipped at different border lines leave where they meet. A real
 * border notch has no data across the line, so it is not a run.
 */
export interface SeamRun {
  /** 'N': a line of constant northing (the run goes north–south); 'E': constant easting. */
  axis: 'N' | 'E';
  /** The line's UTM coordinate in metres (a multiple of 1000). */
  line: number;
  /** +1: the run lies north / east of the line; −1: south / west. */
  side: 1 | -1;
  /** Index along the line: the grid column (axis 'N') or row (axis 'E'). */
  at: number;
  /** The run's first cell (next to the line) as row and column, and its step away from the line. */
  row: number; col: number; dRow: number; dCol: number;
  len: number;
}

/** Every SeamRun of the grid up to maxM long. */
export function kmSeamRuns(g: Grid, maxM: number): SeamRun[] {
  const { w, h, data, step } = g;
  const maxCells = Math.floor(maxM / step + 1e-9);
  const E = (c: number): number => ORIGIN.E + g.x0 + c * step;
  const N = (r: number): number => ORIGIN.N - (g.z0 + r * step);
  const valid = (r: number, c: number): boolean => r >= 0 && r < h && c >= 0 && c < w && data[r * w + c] === data[r * w + c];
  const runs: SeamRun[] = [];
  // From (r, c), the cell next to the line, away from it by (dr, dc): the NaN run's length, or 0 if it has no data end.
  const walk = (r: number, c: number, dr: number, dc: number): number => {
    let len = 0;
    while (len <= maxCells) {
      const rr = r + len * dr;
      const cc = c + len * dc;
      if (rr < 0 || rr >= h || cc < 0 || cc >= w) return 0;
      if (valid(rr, cc)) return len;
      len++;
    }
    return 0;
  };
  for (let r = 0; r + 1 < h; r++) {
    const kA = Math.floor(N(r) / 1000);
    if (kA === Math.floor(N(r + 1) / 1000)) continue;
    const line = kA * 1000;   // row r lies north of it, row r + 1 south
    for (let c = 0; c < w; c++) {
      const north = valid(r, c);
      const south = valid(r + 1, c);
      if (north === south) continue;
      if (south) {
        const len = walk(r, c, -1, 0);
        if (len > 0) runs.push({ axis: 'N', line, side: 1, at: c, row: r, col: c, dRow: -1, dCol: 0, len });
      } else {
        const len = walk(r + 1, c, 1, 0);
        if (len > 0) runs.push({ axis: 'N', line, side: -1, at: c, row: r + 1, col: c, dRow: 1, dCol: 0, len });
      }
    }
  }
  for (let c = 0; c + 1 < w; c++) {
    const kB = Math.floor(E(c + 1) / 1000);
    if (Math.floor(E(c) / 1000) === kB) continue;
    const line = kB * 1000;   // column c lies west of it, column c + 1 east
    for (let r = 0; r < h; r++) {
      const west = valid(r, c);
      const east = valid(r, c + 1);
      if (west === east) continue;
      if (west) {
        const len = walk(r, c + 1, 0, 1);
        if (len > 0) runs.push({ axis: 'E', line, side: 1, at: r, row: r, col: c + 1, dRow: 0, dCol: 1, len });
      } else {
        const len = walk(r, c, 0, -1);
        if (len > 0) runs.push({ axis: 'E', line, side: -1, at: r, row: r, col: c, dRow: 0, dCol: -1, len });
      }
    }
  }
  return runs;
}

/** Runs next to each other along the same line and side: the straight no-data edges a seam leaves. */
export function seamSegments(runs: SeamRun[]): { axis: 'N' | 'E'; line: number; side: 1 | -1; from: number; to: number; count: number; maxLen: number }[] {
  const sorted = [...runs].sort((a, b) => (a.axis < b.axis ? -1 : a.axis > b.axis ? 1 : a.line - b.line || a.side - b.side || a.at - b.at));
  const out: { axis: 'N' | 'E'; line: number; side: 1 | -1; from: number; to: number; count: number; maxLen: number }[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && last.axis === r.axis && last.line === r.line && last.side === r.side && last.to === r.at - 1) {
      last.to = r.at; last.count++; last.maxLen = Math.max(last.maxLen, r.len);
    } else {
      out.push({ axis: r.axis, line: r.line, side: r.side, from: r.at, to: r.at, count: 1, maxLen: r.len });
    }
  }
  return out;
}

/** Runs are looked for up to this long, so a segment's longest run says whether its gap is closed off nearby. */
export const SEAM_SCAN_M = 500;

/**
 * Fills seams in place: every segment (seamSegments of kmSeamRuns up to SEAM_SCAN_M) at least SEAM_MIN_ALONG_M long
 * whose runs are all at most maxM long, each run with a cubic Hermite curve between its two data ends, with the slopes the data has just outside them
 * (the straight line if a slope cannot be read), so the fill meets the data with matching height and slope. A segment
 * with a longer run is left whole: a gap that wide is not a clipping seam to bridge. Runs are found and filled from the
 * grid as it was. Returns segments, runs and cells filled.
 */
export function closeSeams(g: Grid, maxM: number): { segments: number; runs: number; cells: number } {
  const all = kmSeamRuns(g, SEAM_SCAN_M);
  const key = (r: { axis: string; line: number; side: number }): string => `${r.axis}${r.line}${r.side}`;
  const segs = seamSegments(all).filter((sg) => sg.count * g.step >= SEAM_MIN_ALONG_M && sg.maxLen * g.step <= maxM);
  const keep = new Set<string>();
  for (const sg of segs) for (let i = sg.from; i <= sg.to; i++) keep.add(`${key(sg)}@${i}`);
  const runs = all.filter((r) => keep.has(`${key(r)}@${r.at}`));
  const { w, h } = g;
  const src = Float32Array.from(g.data);
  const at = (r: number, c: number): number => (r >= 0 && r < h && c >= 0 && c < w ? src[r * w + c] : NaN);
  let cells = 0;
  for (const run of runs) {
    const { row, col, dRow, dCol, len } = run;
    const v0 = at(row - dRow, col - dCol);
    const v1 = at(row + len * dRow, col + len * dCol);
    const secant = (v1 - v0) / (len + 1);
    const before = at(row - 2 * dRow, col - 2 * dCol);
    const after = at(row + (len + 1) * dRow, col + (len + 1) * dCol);
    const m0 = before === before ? v0 - before : secant;
    const m1 = after === after ? after - v1 : secant;
    const T = len + 1;
    for (let k = 1; k <= len; k++) {
      const t = k / T;
      const t2 = t * t;
      const t3 = t2 * t;
      const v = (2 * t3 - 3 * t2 + 1) * v0 + (t3 - 2 * t2 + t) * T * m0 + (-2 * t3 + 3 * t2) * v1 + (t3 - t2) * T * m1;
      const i = (row + (k - 1) * dRow) * w + col + (k - 1) * dCol;
      if (g.data[i] !== g.data[i]) cells++;
      g.data[i] = v;
    }
  }
  return { segments: segs.length, runs: runs.length, cells };
}

/** Seam segments still open: straight no-data edges (at least SEAM_MIN_ALONG_M) against a km line, closed off by data
 *  within SEAM_OPEN_M. */
export function openSeams(g: Grid): { axis: 'N' | 'E'; line: number; side: 1 | -1; from: number; to: number; count: number; maxLenM: number }[] {
  return seamSegments(kmSeamRuns(g, SEAM_SCAN_M)).filter((sg) => sg.count * g.step >= SEAM_MIN_ALONG_M && sg.maxLen * g.step <= SEAM_OPEN_M)
    .map(({ maxLen, ...sg }) => ({ ...sg, maxLenM: maxLen * g.step }));
}

/** What closeSourceGaps did to a mosaic. */
export interface SourceGaps { gapCells: number; seamSegments: number; seamCells: number; openSeams: number }

/**
 * Closes a source mosaic's no-data slivers and tile seams, in place: closeGaps, then closeSeams, then closeGaps again
 * for the small remnants a seam fill leaves at its ends.
 */
export function closeSourceGaps(g: Grid): SourceGaps {
  const gaps = closeGaps(g, GAP_CLOSE_M);
  const seams = closeSeams(g, SEAM_CLOSE_M);
  const remnants = closeGaps(g, GAP_CLOSE_M);
  return { gapCells: gaps + remnants, seamSegments: seams.segments, seamCells: seams.cells, openSeams: openSeams(g).length };
}

/** The 5 m Bavarian source of level 2: the DGM5 mosaic (with DGM1 where DGM5 is unusable), gaps and seams closed. */
export async function bavarian5m(): Promise<{ grid: Grid; fromDgm1: string[]; gaps: SourceGaps }> {
  const mosaic = await dgm5Mosaic();
  return { grid: mosaic.grid, fromDgm1: mosaic.fromDgm1, gaps: closeSourceGaps(mosaic.grid) };
}

/** DGM1 tiles over the world box [x0, x1] x [z0, z1] in one 1 m cell-centred grid; NaN where there is no tile. */
async function dgm1Mosaic(x0: number, x1: number, z0: number, z1: number): Promise<{ grid: Grid; tiles: number }> {
  const eA = Math.floor(x0 + ORIGIN.E);
  const eB = Math.ceil(x1 + ORIGIN.E);
  const nA = Math.floor(ORIGIN.N - z1);
  const nB = Math.ceil(ORIGIN.N - z0);
  const w = eB - eA;
  const h = nB - nA;
  const data = new Float32Array(w * h).fill(NaN);
  let tiles = 0;
  for (const name of manifestNames('dgm1')) {
    const km = tileKm(name);
    const tE = km.E * 1000;
    const tN = km.N * 1000;
    if (tE >= eB || tE + 1000 <= eA || tN >= nB || tN + 1000 <= nA) continue;
    source('dgm1', name);
    const r = await cachedDgm1(name);
    tiles++;
    // Overlap in pixel columns / rows of the mosaic (row 0 at nB).
    const cA = Math.max(0, tE - eA);
    const cB = Math.min(w, tE + 1000 - eA);
    const rA = Math.max(0, nB - (tN + 1000));
    const rB = Math.min(h, nB - tN);
    for (let row = rA; row < rB; row++) {
      const src = (row - (nB - (tN + 1000))) * 1000 + (eA + cA - tE);
      data.set(r.data.subarray(src, src + (cB - cA)), row * w + cA);
    }
  }
  return { grid: { x0: eA + 0.5 - ORIGIN.E, z0: ORIGIN.N - (nB - 0.5), step: 1, w, h, data }, tiles };
}

/** The Copernicus files the map needs, joined side by side into one lat/lon raster (they share rows and spacing). */
async function copernicusRaster(box: { latS: number; latN: number; lonW: number; lonE: number }): Promise<{ raster: GeoRaster; files: string[] }> {
  const parts: { name: string; r: GeoRaster }[] = [];
  for (const name of manifestNames('copernicus')) {
    const m = /_N(\d\d)_00_E(\d{3})_00_/.exec(name);
    if (!m) throw new Error(`${name}: not a Copernicus tile name`);
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (lat + 1 <= box.latS || lat >= box.latN || lon + 1 <= box.lonW || lon >= box.lonE) continue;
    if (box.latS < lat || box.latN > lat + 1) throw new Error(`the map box ${JSON.stringify(box)} leaves the latitude row of ${name}`);
    parts.push({ name, r: await readCopernicus(source('copernicus', name), box) });
  }
  parts.sort((a, b) => a.r.lon0 - b.r.lon0);
  if (parts.length === 0) throw new Error('no Copernicus file covers the map');
  const first = parts[0].r;
  let w = 0;
  for (const { name, r } of parts) {
    const expectLon = first.lon0 + w * first.dLon;
    if (r.lat0 !== first.lat0 || r.h !== first.h || r.dLat !== first.dLat || r.dLon !== first.dLon || Math.abs(r.lon0 - expectLon) > 1e-9) {
      throw new Error(`${name} does not continue the Copernicus raster: lon0 ${r.lon0} (expected ${expectLon}), lat0 ${r.lat0}, ${r.w} x ${r.h}`);
    }
    w += r.w;
  }
  const data = new Float32Array(w * first.h);
  let c0 = 0;
  for (const { r } of parts) {
    for (let row = 0; row < r.h; row++) data.set(r.data.subarray(row * r.w, (row + 1) * r.w), row * w + c0);
    c0 += r.w;
  }
  return { raster: { ...first, w, data }, files: parts.map((p) => p.name) };
}

/** Copernicus heights at the samples of a world grid: a cubic B-spline (C2, see smoothAt) in the raster's lat/lon
 *  pixel space. Catmull-Rom would pass through the arcsecond samples but crease the surface along every pixel row and
 *  column; Copernicus is the background outside Bavaria, where smooth beats creased. */
export async function copernicusOn(g: { x0: number; z0: number; step: number; w: number; h: number }): Promise<{ grid: Grid; files: string[] }> {
  let latS = Infinity, latN = -Infinity, lonW = Infinity, lonE = -Infinity;
  const xs = [g.x0, g.x0 + (g.w - 1) * g.step];
  const zs = [g.z0, g.z0 + (g.h - 1) * g.step];
  for (const x of [xs[0], (xs[0] + xs[1]) / 2, xs[1]]) {
    for (const z of [zs[0], (zs[0] + zs[1]) / 2, zs[1]]) {
      const u = worldToUtm(x, z);
      const p = fromUtm(u.E, u.N);
      latS = Math.min(latS, p.lat); latN = Math.max(latN, p.lat);
      lonW = Math.min(lonW, p.lon); lonE = Math.max(lonE, p.lon);
    }
  }
  const margin = 4 / 3600;   // the bicubic neighbourhood and the curvature of the box's edges in lat/lon
  const { raster, files } = await copernicusRaster({ latS: latS - margin, latN: latN + margin, lonW: lonW - margin, lonE: lonE + margin });
  const px: Grid = { x0: 0, z0: 0, step: 1, w: raster.w, h: raster.h, data: raster.data };
  const out = new Float32Array(g.w * g.h);
  for (let r = 0; r < g.h; r++) {
    const N = ORIGIN.N - (g.z0 + r * g.step);
    for (let c = 0; c < g.w; c++) {
      const p = fromUtm(g.x0 + c * g.step + ORIGIN.E, N);
      out[r * g.w + c] = smoothAt(px, (p.lon - raster.lon0) / raster.dLon, (raster.lat0 - p.lat) / raster.dLat);
    }
  }
  return { grid: { ...g, data: out }, files };
}

// ---------------------------------------------------------------------------------------------------------------
// Lakes

export interface NamedLake extends Lake { name: string | null }

function insideRing(p: XZ, ring: XZ[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if ((a.z > p.z) !== (b.z > p.z) && p.x < ((b.x - a.x) * (p.z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * The lakes of the water extract: natural=water with water absent or one of lake, reservoir, pond. A multipolygon with
 * several outer rings gives one lake per ring ("r123.0", "r123.1", ...), each with the inner rings that lie in it.
 * Extract order is kept.
 */
export function lakesFromWater(elements: OsmElement[]): NamedLake[] {
  const lakes: NamedLake[] = [];
  for (const e of elements) {
    const t = e.tags ?? {};
    if (t.natural !== 'water' || !(t.water === undefined || ['lake', 'reservoir', 'pond'].includes(t.water))) continue;
    const { outer, inner } = ringsOf(e);
    outer.forEach((ring, k) => {
      lakes.push({
        id: outer.length === 1 ? osmId(e) : `${osmId(e)}.${k}`,
        name: t.name ?? null,
        outer: ring,
        holes: inner.filter((hole) => insideRing(hole[0], ring)),
      });
    });
  }
  return lakes;
}

/** The lakes of the frozen water extract, or null while it is not frozen. */
function readLakes(): NamedLake[] | null {
  if (!existsSync(join(OSM_DIR, 'manifest.json')) || !existsSync(join(OSM_DIR, 'water.json.gz'))) return null;
  return lakesFromWater(readExtract('water').elements);
}

// ---------------------------------------------------------------------------------------------------------------
// Pictures

function writeGreyPng(path: string, w: number, h: number, grey: Uint8Array): Buffer {
  const png = new PNG({ width: w, height: h, colorType: 0, inputColorType: 0, bitDepth: 8 } as ConstructorParameters<typeof PNG>[0]);
  png.data = Buffer.from(grey.buffer, grey.byteOffset, grey.byteLength);
  const buf = PNG.sync.write(png, { colorType: 0, inputColorType: 0 } as Parameters<typeof PNG.sync.write>[1]);
  writeFileSync(path, buf);
  return buf;
}

/** Hillshade (sun from the north-west, 45° up) of w x h samples `height(i, j)` spaced `cell` metres; 8-bit grey. */
export function hillshade(height: (i: number, j: number) => number, w: number, h: number, cell: number): Uint8Array {
  const out = new Uint8Array(w * h);
  const az = (315 * Math.PI) / 180;
  const alt = (45 * Math.PI) / 180;
  const lx = -Math.sin(az) * Math.cos(alt);   // light direction, x east, z south, y up
  const lz = -Math.cos(az) * Math.cos(alt);
  const ly = Math.sin(alt);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const dx = (height(Math.min(w - 1, i + 1), j) - height(Math.max(0, i - 1), j)) / ((Math.min(w - 1, i + 1) - Math.max(0, i - 1)) * cell);
      const dz = (height(i, Math.min(h - 1, j + 1)) - height(i, Math.max(0, j - 1))) / ((Math.min(h - 1, j + 1) - Math.max(0, j - 1)) * cell);
      const shade = (-dx * lx - dz * lz + ly) / Math.sqrt(dx * dx + dz * dz + 1);
      out[j * w + i] = Math.round(255 * Math.max(0, Math.min(1, shade)));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Checks of the fused level 2

interface JoinPlace { x: number; z: number; E: number; N: number; lat: number; lon: number; along: 'x' | 'z';
  stepM: number; beforeM: number; afterM: number; score: number }

/**
 * Steps across the Copernicus–Bavaria join: level-2 rows and columns through band cells (0 < weight byte < 255) and
 * JOIN_NEAR_M around them. A step k → k+1 is flagged when |Δ| > max(3·max(|Δ before|, |Δ after|), 2 m); its score is
 * that ratio. Heights are the decimetres the tiles store. Returns the totals and the worst places, at least
 * JOIN_PLACE_SEPARATION_M apart.
 */
function joinStatistic(l2: Grid, cellWeight: Uint8Array) {
  const { w, h, step } = l2;
  const marks: Grid = { x0: 0, z0: 0, step, w, h, data: new Float32Array(w * h) };
  let bandCells = 0;
  for (let j = 0; j < LOGIC.H; j++) {
    for (let i = 0; i < LOGIC.W; i++) {
      const v = cellWeight[j * LOGIC.W + i];
      if (v > 0 && v < 255) {
        marks.data[(2 * j + 1) * w + 2 * i + 1] = NaN;
        bandCells++;
      }
    }
  }
  const near = distanceInside(marks);
  const dm = (k: number): number => Math.floor(l2.data[k] * 10 + 0.5) / 10;
  let examined = 0;
  let flagged = 0;
  let maxFlagged = 0;
  const candidates: { k: number; along: 'x' | 'z'; step: number; before: number; after: number; score: number }[] = [];
  const scan = (idx: (k: number) => number, n: number, along: 'x' | 'z'): void => {
    for (let k = 1; k + 2 < n; k++) {
      if (!(near[idx(k - 1)] <= JOIN_NEAR_M && near[idx(k)] <= JOIN_NEAR_M && near[idx(k + 1)] <= JOIN_NEAR_M && near[idx(k + 2)] <= JOIN_NEAR_M)) continue;
      examined++;
      const s = Math.abs(dm(idx(k + 1)) - dm(idx(k)));
      const before = Math.abs(dm(idx(k)) - dm(idx(k - 1)));
      const after = Math.abs(dm(idx(k + 2)) - dm(idx(k + 1)));
      const limit = Math.max(3 * Math.max(before, after), 2);
      if (s > limit) {
        flagged++;
        maxFlagged = Math.max(maxFlagged, s);
      }
      if (s / limit > 0.5) candidates.push({ k: idx(k), along, step: s, before, after, score: s / limit });
    }
  };
  for (let r = 0; r < h; r++) scan((k) => r * w + k, w, 'x');
  for (let c = 0; c < w; c++) scan((k) => k * w + c, h, 'z');
  candidates.sort((a, b) => b.score - a.score || a.k - b.k || (a.along < b.along ? -1 : 1));
  const places: JoinPlace[] = [];
  for (const cand of candidates) {
    const x = l2.x0 + (cand.k % w) * step + (cand.along === 'x' ? step / 2 : 0);
    const z = l2.z0 + Math.floor(cand.k / w) * step + (cand.along === 'z' ? step / 2 : 0);
    if (places.some((p) => Math.hypot(p.x - x, p.z - z) < JOIN_PLACE_SEPARATION_M)) continue;
    const u = worldToUtm(x, z);
    const ll = fromUtm(u.E, u.N);
    places.push({ x, z, E: round(u.E, 1), N: round(u.N, 1), lat: round(ll.lat, 5), lon: round(ll.lon, 5), along: cand.along,
      stepM: round(cand.step, 1), beforeM: round(cand.before, 1), afterM: round(cand.after, 1), score: round(cand.score, 3) });
    if (places.length === JOIN_PLACES) break;
  }
  return { bandCells, examined, flagged, flaggedShare: round(flagged / Math.max(1, examined), 6), maxFlaggedJumpM: round(maxFlagged, 1), places };
}

export interface SummitReport {
  name: string;
  publishedM: number;
  /** The published position, and the summit the 1 m model has within searchM of it. */
  reference: { lat: number; lon: number };
  summit: { E: number; N: number; lat: number; lon: number; offsetM: number };
  /** The 1 m model at the summit; how many 1 m cells within 10 m of it lie within 1 m / 2 m of the top (a rock
   *  ridge or plateau, not a single-pixel spike). */
  sourceMaxM: number;
  cellsWithin1M: number;
  cellsWithin2M: number;
  /** The baked finest terrain's highest point within radiusM of the summit, and its shortfall below publishedM. */
  bakedMaxM: number;
  shortfallM: number;
}

/**
 * The Zugspitze summit: the 1 m model's highest point within ZUGSPITZE.searchM of the published position, and the
 * baked finest terrain's highest point (1 m grid over the written tiles) within ZUGSPITZE.radiusM of it.
 */
async function summitCheck(): Promise<SummitReport> {
  const ref = worldToUtm(latLonToWorld(ZUGSPITZE.lat, ZUGSPITZE.lon).x, latLonToWorld(ZUGSPITZE.lat, ZUGSPITZE.lon).z);
  const R = ZUGSPITZE.searchM;
  let top = -Infinity;
  let topE = 0;
  let topN = 0;
  let tile: { E0: number; N0: number; w: number; h: number; data: Float32Array } | null = null;
  const names = new Set(manifestNames('dgm1'));
  for (let e = Math.floor((ref.E - R) / 1000); e <= Math.floor((ref.E + R) / 1000); e++) {
    for (let n = Math.floor((ref.N - R) / 1000); n <= Math.floor((ref.N + R) / 1000); n++) {
      if (!names.has(`${e}_${n}.tif`)) continue;
      const t = await cachedDgm1(`${e}_${n}`);
      for (let row = 0; row < t.h; row++) {
        for (let col = 0; col < t.w; col++) {
          const E = t.E0 + col;
          const N = t.N0 - row;
          const v = t.data[row * t.w + col];
          if ((E - ref.E) ** 2 + (N - ref.N) ** 2 <= R * R && v > top) { top = v; topE = E; topN = N; tile = t; }
        }
      }
    }
  }
  if (!tile) throw new Error('Zugspitze: no DGM1 data near the published position');
  let within1 = 0;
  let within2 = 0;
  const c0 = topE - tile.E0;
  const r0 = tile.N0 - topN;
  for (let dr = -10; dr <= 10; dr++) {
    for (let dc = -10; dc <= 10; dc++) {
      const r = r0 + dr;
      const c = c0 + dc;
      if (dr * dr + dc * dc > 100 || r < 0 || r >= tile.h || c < 0 || c >= tile.w) continue;
      const v = tile.data[r * tile.w + c];
      if (v >= top - 1) within1++;
      if (v >= top - 2) within2++;
    }
  }
  const p = utmToWorld(topE, topN);
  const finest = FinestTerrain.load(OUT);
  const r = ZUGSPITZE.radiusM;
  let baked = -Infinity;
  for (let dz = -r; dz <= r; dz++) {
    for (let dx = -r; dx <= r; dx++) if (dx * dx + dz * dz <= r * r) baked = Math.max(baked, finest.heightAt(p.x + dx, p.z + dz));
  }
  const ll = fromUtm(topE, topN);
  return {
    name: ZUGSPITZE.name, publishedM: ZUGSPITZE.publishedM, reference: { lat: ZUGSPITZE.lat, lon: ZUGSPITZE.lon },
    summit: { E: topE, N: topN, lat: round(ll.lat, 6), lon: round(ll.lon, 6), offsetM: round(Math.hypot(topE - ref.E, topN - ref.N), 1) },
    sourceMaxM: round(top, 2), cellsWithin1M: within1, cellsWithin2M: within2,
    bakedMaxM: round(baked, 2), shortfallM: round(ZUGSPITZE.publishedM - baked, 2),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The bake

interface Written { path: string; sha256: string; bytes: number }

function writeOut(rel: string, data: Uint8Array | string, written: Written[]): void {
  const path = join(OUT, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
  written.push({ path: rel, sha256: sha256(data), bytes });
}

function u16Bytes(a: Uint16Array): Uint8Array {
  return new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
}

function coreMinMax(t: Uint16Array): [number, number] {
  let lo = 0xffff;
  let hi = 0;
  for (let r = 1; r <= 257; r++) {
    for (let c = 1; c <= 257; c++) {
      const v = t[r * 259 + c];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return [lo, hi];
}

/** Level 3 of one detail area on a work grid reaching L3_MARGIN_M beyond it. */
async function bakeLevel3(area: (typeof DETAIL_AREAS)[number], l2: Grid, lakes: NamedLake[] | null, levels: Map<string, number>) {
  const [tx0, tz0, tx1, tz1] = area.l2;
  const s = levelSpacing(3);
  const L2T = tileSize(2);
  const x0 = -MAP_W / 2 + tx0 * L2T - L3_MARGIN_M;
  const x1 = -MAP_W / 2 + (tx1 + 1) * L2T + L3_MARGIN_M;
  const z0 = -MAP_H / 2 + tz0 * L2T - L3_MARGIN_M;
  const z1 = -MAP_H / 2 + (tz1 + 1) * L2T + L3_MARGIN_M;
  const w = (x1 - x0) / s + 1;
  const h = (z1 - z0) / s + 1;
  const mosaic = await dgm1Mosaic(x0 - s, x1 + s, z0 - s, z1 + s);
  const gaps = closeSourceGaps(mosaic.grid);
  const dgm1 = tentResample(mosaic.grid, x0, z0, s, w, h);
  mosaic.grid.data = new Float32Array(0);
  const d = distanceInside(dgm1);
  const out = new Float32Array(w * h);
  let blended = 0;
  let level2Only = 0;
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      const v = dgm1.data[i];
      const wt = v === v ? blendWeight(d[i]) : 0;
      if (wt === 1) {
        out[i] = v;
        continue;
      }
      const under = bicubicAt(l2, x0 + c * s, z0 + r * s);
      if (under !== under) throw new Error(`level 3 ${area.name}: no level 2 under (${x0 + c * s}, ${z0 + r * s})`);
      out[i] = wt === 0 ? under : wt * v + (1 - wt) * under;
      if (wt === 0) level2Only++;
      else blended++;
    }
  }
  const grid: Grid = { x0, z0, step: s, w, h, data: out };
  if (lakes) flattenLakes(grid, lakes, levels);
  return { grid, dgm1Tiles: mosaic.tiles, gaps, samples: w * h, blended, level2Only };
}

async function main(): Promise<void> {
  if (endianness() !== 'LE') throw new Error('this bake writes little-endian files from typed arrays: run it on a little-endian machine');
  const written: Written[] = [];
  const entries: TerrainTileEntry[] = [];
  const levelStats: { level: number; tiles: number; bytes: number; minM: number; maxM: number }[] = [];

  const lakes = readLakes();
  log(lakes ? `lakes: ${lakes.length} from the water extract` : 'lakes: pending (no frozen OpenStreetMap water extract); not flattened');

  // Level 2: one fusion of the whole map.
  const g2 = mapGrid(2);
  const mosaic5 = await bavarian5m();
  const dgm5 = mosaic5.grid;
  const dgm5Gaps = mosaic5.gaps;
  log(`DGM5 mosaic ${dgm5.w} x ${dgm5.h}; from DGM1 where DGM5 is missing: ${mosaic5.fromDgm1.join(', ') || 'none'}; `
    + `gaps and seams: ${JSON.stringify(dgm5Gaps)}`);
  const bav = tentResample(dgm5, g2.x0, g2.z0, g2.step, g2.w, g2.h);
  // Edge check input: Bavarian validity on a grid one blend width beyond the map, from the same mosaic.
  const pad = BLEND_M + 10;
  const bavPadded = tentResample(dgm5, g2.x0 - pad, g2.z0 - pad, g2.step, g2.w + (2 * pad) / g2.step, g2.h + (2 * pad) / g2.step);
  dgm5.data = new Float32Array(0);
  const cop = await copernicusOn(g2);
  log(`Copernicus at level 2 from ${cop.files.join(', ')}`);
  const fused = fuse(bav, cop.grid);
  const l2 = fused.height;   // a fresh buffer: flattening it touches no source
  for (let i = 0; i < l2.data.length; i++) {
    if (l2.data[i] !== l2.data[i]) throw new Error(`level 2 is NaN at sample (${i % g2.w}, ${Math.floor(i / g2.w)})`);
  }
  // How much the blend band bends slopes where Copernicus + bias still misses Bavaria: |w′(d) · (bav − cop − bias)|.
  const distortion = (() => {
    const { distance: d, bias } = fused;   // the field fuse used, not a second computation
    let worst = 0;
    let at = 0;
    for (let i = 0; i < d.length; i++) {
      const wt = fused.weight[i];
      if (!(wt > 0 && wt < 1)) continue;
      const t = d[i] / BLEND_M;
      const dw = (6 * t * (1 - t)) / BLEND_M;   // blendWeight′(d); |∇d| = 1
      const x = g2.x0 + (i % g2.w) * g2.step;
      const z = g2.z0 + Math.floor(i / g2.w) * g2.step;
      const v = Math.abs(dw * (bav.data[i] - cop.grid.data[i] - bias(x, z)));
      if (v > worst) { worst = v; at = i; }
    }
    const u = worldToUtm(g2.x0 + (at % g2.w) * g2.step, g2.z0 + Math.floor(at / g2.w) * g2.step);
    return { maxSlopeChange: round(worst, 3), E: u.E, N: u.N, weight: round(fused.weight[at], 3) };
  })();
  log(`blend slope distortion: max ${distortion.maxSlopeChange} m/m at E ${distortion.E} N ${distortion.N}`);
  const levels = lakes ? flattenLakes(l2, lakes) : new Map<string, number>();
  log(`level 2 fused${lakes ? `, ${levels.size} lakes flattened` : ''}`);

  // Map edges: every edge sample more than BLEND_M inside Bavaria (counting Bavaria beyond the map) has weight 1.
  const dPadded = distanceInside(bavPadded);
  const edgeReport: Record<string, { samples: number; bavaria: number; deepBavaria: number; weightOne: number; maxEdgeKinkM: number }> = {};
  const pw = bavPadded.w;
  const off = pad / g2.step;
  const edgeSides: [string, (k: number) => [number, number], number, (k: number, t: number) => [number, number]][] = [
    ['north', (k) => [k, 0], g2.w, (k, t) => [k, t]],
    ['south', (k) => [k, g2.h - 1], g2.w, (k, t) => [k, g2.h - 1 - t]],
    ['west', (k) => [0, k], g2.h, (k, t) => [t, k]],
    ['east', (k) => [g2.w - 1, k], g2.h, (k, t) => [g2.w - 1 - t, k]],
  ];
  for (const [side, at, n, inward] of edgeSides) {
    let bavaria = 0, deep = 0, one = 0, kink = 0;
    for (let k = 0; k < n; k++) {
      const [c, r] = at(k);
      const i = r * g2.w + c;
      if (bav.data[i] === bav.data[i]) bavaria++;
      if (fused.weight[i] === 1) one++;
      if (dPadded[(r + off) * pw + c + off] > BLEND_M) {
        deep++;
        if (fused.weight[i] !== 1) throw new Error(`map edge ${side}: sample (${c}, ${r}) lies ${dPadded[(r + off) * pw + c + off]} m inside Bavaria but has weight ${fused.weight[i]}`);
        // Second difference across the edge: edge sample against the trend of the next two inward.
        const [c1, r1] = inward(k, 1);
        const [c2, r2] = inward(k, 2);
        kink = Math.max(kink, Math.abs(l2.data[i] - 2 * l2.data[r1 * g2.w + c1] + l2.data[r2 * g2.w + c2]));
      }
    }
    edgeReport[side] = { samples: n, bavaria, deepBavaria: deep, weightOne: one, maxEdgeKinkM: round(kink, 2) };
  }
  bavPadded.data = new Float32Array(0);
  log(`map edges: ${JSON.stringify(edgeReport)}`);

  // Blend weight per logic cell (its centre is a level-2 sample) and the join statistic.
  const cellWeight = new Uint8Array(LOGIC.W * LOGIC.H);
  for (let j = 0; j < LOGIC.H; j++) {
    for (let i = 0; i < LOGIC.W; i++) cellWeight[j * LOGIC.W + i] = Math.round(fused.weight[(2 * j + 1) * g2.w + 2 * i + 1] * 255);
  }
  let l2Bavaria = 0, l2Band = 0, l2Copernicus = 0;
  for (const wt of fused.weight) {
    if (wt === 1) l2Bavaria++;
    else if (wt === 0) l2Copernicus++;
    else l2Band++;
  }
  const joins = joinStatistic(l2, cellWeight);
  log(`join: ${joins.flagged} of ${joins.examined} steps flagged, max flagged ${joins.maxFlaggedJumpM} m`);

  // Levels 1, 0 and the logic grid, from level 2.
  const g1 = mapGrid(1);
  const l1 = tentResample(l2, g1.x0, g1.z0, g1.step, g1.w, g1.h);
  const g0 = mapGrid(0);
  const l0 = tentResample(l1, g0.x0, g0.z0, g0.step, g0.w, g0.h);
  const logicGrid = tentResample(l2, g2.x0 + LOGIC.mPerPx / 2, g2.z0 + LOGIC.mPerPx / 2, LOGIC.mPerPx, LOGIC.W, LOGIC.H);

  // Tiles of levels 0–2: remove stale tile files first.
  for (let level = 0; level < 4; level++) {
    const dir = join(OUT, 'terrain', String(level));
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(dir)) if (f.endsWith('.bin')) rmSync(join(dir, f));
  }
  const writeLevel = (grid: Grid, level: number, keep: (tx: number, tz: number) => boolean): void => {
    const ts = tileSize(level);
    const cols = MAP_W / ts;
    const rows = MAP_H / ts;
    let tiles = 0, bytes = 0, lo = Infinity, hi = -Infinity;
    for (let tz = 0; tz < rows; tz++) {
      for (let tx = 0; tx < cols; tx++) {
        if (!keep(tx, tz)) continue;
        const t = cutTile(grid, level, tx, tz, MAP_W, MAP_H);
        const [mn, mx] = coreMinMax(t);
        entries.push([level, tx, tz, mn, mx, 0]);
        writeOut(`terrain/${level}/${tileKey(tx, tz)}.bin`, u16Bytes(t), written);
        tiles++;
        bytes += t.byteLength;
        lo = Math.min(lo, mn);
        hi = Math.max(hi, mx);
      }
    }
    const stat = levelStats.find((s) => s.level === level);
    if (stat) {
      stat.tiles += tiles; stat.bytes += bytes; stat.minM = Math.min(stat.minM, lo / 10); stat.maxM = Math.max(stat.maxM, hi / 10);
    } else {
      levelStats.push({ level, tiles, bytes, minM: lo / 10, maxM: hi / 10 });
    }
  };
  writeLevel(l0, 0, () => true);
  writeLevel(l1, 1, () => true);
  writeLevel(l2, 2, () => true);
  log('levels 0–2 written');

  // Level 3, area by area.
  const l3Areas: { name: string; dgm1Tiles: number; gaps: SourceGaps; samples: number; blended: number; level2Only: number }[] = [];
  for (const area of DETAIL_AREAS) {
    const r = await bakeLevel3(area, l2, lakes, levels);
    const [tx0, tz0, tx1, tz1] = area.l2;
    writeLevel(r.grid, 3, (tx, tz) => tx >= 2 * tx0 && tx <= 2 * tx1 + 1 && tz >= 2 * tz0 && tz <= 2 * tz1 + 1);
    l3Areas.push({ name: area.name, dgm1Tiles: r.dgm1Tiles, gaps: r.gaps, samples: r.samples, blended: r.blended, level2Only: r.level2Only });
    log(`level 3 ${area.name}: ${r.dgm1Tiles} DGM1 tiles, gaps and seams ${JSON.stringify(r.gaps)}, ${r.blended} blended and ${r.level2Only} level-2-only samples of ${r.samples}`);
  }

  // Logic grid.
  const logic = new Uint16Array(LOGIC.W * LOGIC.H);
  let logicLo = Infinity, logicHi = -Infinity;
  for (let i = 0; i < logic.length; i++) {
    const dmv = Math.floor(logicGrid.data[i] * 10 + 0.5);
    if (!(dmv >= 0 && dmv <= 0xffff)) throw new Error(`logic cell ${i}: height ${logicGrid.data[i]}`);
    logic[i] = dmv;
    logicLo = Math.min(logicLo, dmv);
    logicHi = Math.max(logicHi, dmv);
  }
  writeOut('terrain/logic.bin', u16Bytes(logic), written);

  // index.json and map.json.
  entries.sort((a, b) => a[0] - b[0] || a[2] - b[2] || a[1] - b[1]);
  const index: TerrainIndex = {
    format: 'garmisch-terrain-1',
    grid: [0, 1, 2, 3].map((level) => ({ level, cols: MAP_W / tileSize(level), rows: MAP_H / tileSize(level) })),
    tiles: entries,
    detailAreas: DETAIL_AREAS,
  };
  writeOut('terrain/index.json', `${JSON.stringify(index)}\n`, written);
  const fine = entries.filter((e) => e[0] >= 2);
  const meta: MapMeta = {
    format: 'garmisch-map-2', W: LOGIC.W, H: LOGIC.H, mPerPx: LOGIC.mPerPx, originE: ORIGIN.E, originN: ORIGIN.N, utmZone: 32,
    minElev: Math.min(...fine.map((e) => e[3])) / 10,
    maxElev: Math.max(...fine.map((e) => e[4])) / 10,
    source: SOURCE_LINE,
  };
  writeOut('map.json', `${JSON.stringify(meta, null, 2)}\n`, written);

  const summit = await summitCheck();
  log(`${summit.name}: summit at E ${summit.summit.E} N ${summit.summit.N}, ${summit.summit.offsetM} m from the published position; `
    + `baked ${summit.bakedMaxM} m, 1 m source ${summit.sourceMaxM} m, published ${summit.publishedM} m`);

  // Reports: pictures, then terrain.json.
  mkdirSync(REPORTS, { recursive: true });
  const images: Record<string, string> = {};
  images['terrain-source.png'] = sha256(writeGreyPng(join(REPORTS, 'terrain-source.png'), LOGIC.W, LOGIC.H, cellWeight));
  joins.places.forEach((p, n) => {
    const half = JOIN_IMAGE_PX / 2;
    const ci = Math.min(g2.w - JOIN_IMAGE_PX, Math.max(0, Math.round((p.x - g2.x0) / g2.step) - half));
    const cj = Math.min(g2.h - JOIN_IMAGE_PX, Math.max(0, Math.round((p.z - g2.z0) / g2.step) - half));
    const shade = hillshade((i, j) => l2.data[(cj + j) * g2.w + ci + i], JOIN_IMAGE_PX, JOIN_IMAGE_PX, g2.step);
    images[`join-${n + 1}.png`] = sha256(writeGreyPng(join(REPORTS, `join-${n + 1}.png`), JOIN_IMAGE_PX, JOIN_IMAGE_PX, shade));
  });

  const report = {
    format: 'garmisch-terrain-report-1',
    sources: {
      dgm5: 'DGM5 Bayern, tiles of tools/bake/sources/dgm5.json (the map box grown by 1 km)',
      dgm1Tiles: l3Areas.map((a) => ({ area: a.name, tiles: a.dgm1Tiles, ...a.gaps })),
      dgm5FromDgm1: mosaic5.fromDgm1,
      dgm5Gaps,
      copernicus: cop.files,
    },
    levels: levelStats.map((s) => ({ ...s, minM: round(s.minM, 1), maxM: round(s.maxM, 1) })),
    logic: { W: LOGIC.W, H: LOGIC.H, bytes: logic.byteLength, minM: logicLo / 10, maxM: logicHi / 10 },
    totals: { tiles: entries.length, tileBytes: levelStats.reduce((s, l) => s + l.bytes, 0) },
    lakes: lakes
      ? [...levels.entries()].map(([id, level]) => ({ id, name: lakes.find((l) => l.id === id)?.name ?? null, level: round(level, 2) }))
      : 'pending',
    blend: {
      level2: { samples: fused.weight.length, bavaria: l2Bavaria, band: l2Band, copernicus: l2Copernicus },
      level3: l3Areas.map((a) => ({ area: a.name, samples: a.samples, blended: a.blended, level2Only: a.level2Only })),
      mapEdges: edgeReport,
      slopeDistortion: distortion,
    },
    summits: [summit],
    join: { ...joins, places: joins.places.map((p, n) => ({ image: `join-${n + 1}.png`, ...p })) },
    images,
    sha256: Object.fromEntries(written.map((f) => [f.path, f.sha256]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))),
  };
  writeFileSync(join(REPORTS, 'terrain.json'), `${JSON.stringify(report, null, 2)}\n`);
  log(`done: ${entries.length} tiles, ${written.reduce((s, f) => s + f.bytes, 0)} bytes written; lakes ${lakes ? levels.size : 'pending'}; peak RSS ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MB`);
}


if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
