/**
 * The static snow grid: what the snow model needs to know about every 40 m cell of the map and that never changes in a
 * season — height, the slope's normal, forest, piste share, the horizon in 16 directions and the share of the sky seen.
 * Built once from the map data (src/data/formats.ts) at bake time and shipped packed ('GSNW').
 *
 * Snow cell (c, r) covers SNOW_CELL × SNOW_CELL logic cells; like the logic grid it is row-major from the north-west and
 * spans x ∈ [c·cell − w·cell/2, +cell), z likewise (x east, z south, north is −z).
 */
import { MASK_SAMPLES, SDF_ZERO, TILE_CELLS, levelSpacing, tileSize, type MapFeatures, type MapMeta } from '../data/formats';
import { DataError } from '../data/load';
import { P } from './params';

/** Logic cells per snow cell side: 40 m on the real map. */
export const SNOW_CELL = 4;
/** Horizon directions, k·22.5° clockwise from north. */
export const SECTORS = 16;
/** Cell size (m) of a weather station's site (flatPoint): one snow cell of the real map, whose logic cells are 10 m. */
export const STATION_CELL_M = SNOW_CELL * 10;

export interface SnowGrid {
  w: number; h: number;
  /** Cell size in metres. */
  cell: number;
  /** UTM of world (0, 0), as MapMeta. */
  originE: number; originN: number;
  /** Mean height (m). */
  elev: Float32Array;
  /** Unit surface normal of the 40 m surface, world axes (x east, y up, z south). */
  nx: Float32Array; ny: Float32Array; nz: Float32Array;
  /** Slope (radians). */
  slope: Float32Array;
  /** Forest share, 0..1. */
  forest: Float32Array;
  /** Share of the cell painted as piste (PaintKind 'piste'), 0..1. */
  piste: Float32Array;
  /** Share of the cell that is piste with snowmaking, 0..1. */
  snowmaking: Float32Array;
  /** Share of the sky seen, 0..1: the mean over sectors of cos²(horizon). */
  skyView: Float32Array;
  /** w·h·SECTORS (cell-major): elevation angle of the horizon in each direction, radians ≥ 0. */
  horizon: Float32Array;
}

export interface SnowGridInputs {
  meta: MapMeta; logic: Uint16Array; landcover: Uint8Array;
  /** Already on the snow grid (see pisteShares). */
  pisteShare: Float32Array; snowmakingShare: Float32Array;
}

/** Snow grid size for a map; throws DataError when the logic grid does not divide into snow cells. */
function snowSize(meta: MapMeta): [number, number] {
  if (meta.W % SNOW_CELL !== 0 || meta.H % SNOW_CELL !== 0) {
    throw new DataError(`map.json: logic grid ${meta.W} × ${meta.H} is not a multiple of the ${SNOW_CELL}-cell snow grid`);
  }
  return [meta.W / SNOW_CELL, meta.H / SNOW_CELL];
}

function emptyGrid(w: number, h: number, cell: number, originE: number, originN: number): SnowGrid {
  const n = w * h;
  const f = () => new Float32Array(n);
  return { w, h, cell, originE, originN, elev: f(), nx: f(), ny: f(), nz: f(), slope: f(), forest: f(), piste: f(),
    snowmaking: f(), skyView: f(), horizon: new Float32Array(n * SECTORS) };
}

/** The static snow grid from the map's logic grid and land cover; 3 × 3 plane fit for the normal; horizons to 12 km. */
export function buildSnowGrid(inp: SnowGridInputs): SnowGrid {
  const { meta, logic, landcover, pisteShare, snowmakingShare } = inp;
  const [w, h] = snowSize(meta);
  const n = w * h;
  const W = meta.W;
  if (logic.length !== W * meta.H) throw new DataError(`terrain/logic.bin: ${logic.length} cells, expected ${W * meta.H}`);
  if (landcover.length !== W * meta.H * 2) throw new DataError(`landcover.zl: ${landcover.length} bytes, expected ${W * meta.H * 2}`);
  for (const [name, a] of [['pisteShare', pisteShare], ['snowmakingShare', snowmakingShare]] as const) {
    if (a.length !== n) throw new DataError(`${name}: ${a.length} cells, expected ${n} (${w} × ${h})`);
  }
  const g = emptyGrid(w, h, SNOW_CELL * meta.mPerPx, meta.originE, meta.originN);
  const per = SNOW_CELL * SNOW_CELL;
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      let dm = 0;
      let forest = 0;
      for (let b = 0; b < SNOW_CELL; b++) {
        const row = (r * SNOW_CELL + b) * W + c * SNOW_CELL;
        for (let a = 0; a < SNOW_CELL; a++) {
          dm += logic[row + a];
          forest += landcover[(row + a) * 2];
        }
      }
      g.elev[r * w + c] = dm / (10 * per);
      g.forest[r * w + c] = forest / (255 * per);
    }
  }
  g.piste.set(pisteShare);
  g.snowmaking.set(snowmakingShare);
  fitNormals(g);
  searchHorizons(g);
  computeSkyView(g);
  return g;
}

/** Normal and slope of each cell from a least-squares plane through its 3 × 3 neighbourhood (fewer at the map's edge). */
function fitNormals(g: SnowGrid): void {
  const { w, h, elev } = g;
  for (let r = 0; r < h; r++) {
    const r0 = Math.max(0, r - 1);
    const r1 = Math.min(h - 1, r + 1);
    for (let c = 0; c < w; c++) {
      const c0 = Math.max(0, c - 1);
      const c1 = Math.min(w - 1, c + 1);
      // The window is a rectangle of cells, so the x and z offsets are uncorrelated and the two gradients fit apart.
      let cnt = 0, sx = 0, sz = 0, sxx = 0, szz = 0, sh = 0, sxh = 0, szh = 0;
      for (let rr = r0; rr <= r1; rr++) {
        for (let cc = c0; cc <= c1; cc++) {
          const v = elev[rr * w + cc];
          const dx = cc - c;
          const dz = rr - r;
          cnt++; sx += dx; sz += dz; sxx += dx * dx; szz += dz * dz; sh += v; sxh += dx * v; szh += dz * v;
        }
      }
      const varX = sxx - (sx * sx) / cnt;
      const varZ = szz - (sz * sz) / cnt;
      const gx = varX > 0 ? (sxh - (sx * sh) / cnt) / (varX * g.cell) : 0;   // ∂height/∂x
      const gz = varZ > 0 ? (szh - (sz * sh) / cnt) / (varZ * g.cell) : 0;   // ∂height/∂z
      const len = Math.hypot(gx, 1, gz);
      const i = r * w + c;
      g.nx[i] = -gx / len;
      g.ny[i] = 1 / len;
      g.nz[i] = -gz / len;
      g.slope[i] = Math.acos(1 / len);
    }
  }
}

/**
 * Horizon of every cell in every sector: the largest elevation angle, seen from P.horizonEyeM above the cell, to the
 * centre of any snow cell met along the ray, stepped one cell at a time from 2 cells out to P.horizonRangeM; nothing
 * beyond the map's edge. A ray stops early once no cell further out could rise above the angle found so far.
 */
function searchHorizons(g: SnowGrid): void {
  const { w, h, elev, cell } = g;
  const steps = Math.floor(P.horizonRangeM / cell);
  const len = Math.max(0, steps - 1);              // t = 2..steps
  let maxElev = -Infinity;
  for (let i = 0; i < elev.length; i++) if (elev[i] > maxElev) maxElev = elev[i];
  const di = new Int32Array(len);
  const dj = new Int32Array(len);
  const invDist = new Float64Array(len);
  const bound = new Float64Array(len);             // the largest 1/distance from this step on
  for (let k = 0; k < SECTORS; k++) {
    const az = (k * 2 * Math.PI) / SECTORS;
    const ex = Math.sin(az);
    const ez = -Math.cos(az);
    for (let s = 0; s < len; s++) {
      const t = s + 2;
      di[s] = Math.round(t * ex);
      dj[s] = Math.round(t * ez);
      invDist[s] = 1 / (cell * Math.hypot(di[s], dj[s]));
    }
    let most = 0;
    for (let s = len - 1; s >= 0; s--) bound[s] = most = Math.max(most, invDist[s]);
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const i = r * w + c;
        const eye = elev[i] + P.horizonEyeM;
        const room = maxElev - eye;
        let tan = 0;
        for (let s = 0; s < len; s++) {
          if (room * bound[s] <= tan) break;
          const cc = c + di[s];
          const rr = r + dj[s];
          if (cc < 0 || cc >= w || rr < 0 || rr >= h) break;   // rounded steps are monotone: the ray does not come back
          const v = (elev[rr * w + cc] - eye) * invDist[s];
          if (v > tan) tan = v;
        }
        g.horizon[i * SECTORS + k] = Math.atan(tan);
      }
    }
  }
}

/**
 * Sky view: the mean over sectors of cos²(horizon). The horizons already hold the slope's own tilt (the ground rising
 * uphill), so a 30° plane gets (1 + cos 30°)/2 from them alone.
 */
function computeSkyView(g: SnowGrid): void {
  const n = g.w * g.h;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = 0; k < SECTORS; k++) sum += Math.cos(g.horizon[i * SECTORS + k]) ** 2;
    g.skyView[i] = sum / SECTORS;
  }
}

/**
 * Piste and snowmaking share of every snow cell, counted over the level-2 mask's 5 m pixels (core pixels only): a pixel
 * counts as piste when it lies inside the snow paint (sdfSnow ≥ SDF_ZERO; the paint id alone also reaches up to 0.75
 * pixel beyond an edge) and its paint entry is of kind 'piste'; for snowmaking when, in addition, the piste that entry's
 * segment ("seg:{index}") belongs to has snowmaking. `level2Mask` gives a level-2 mask tile, or null where none exists.
 * Throws DataError for a paint id or a piste entry's reference that the features do not hold.
 */
export function pisteShares(meta: MapMeta, features: MapFeatures, level2Mask: (tx: number, tz: number) => Uint8Array | null):
  { pisteShare: Float32Array; snowmakingShare: Float32Array } {
  const [w, h] = snowSize(meta);
  const per = (SNOW_CELL * meta.mPerPx) / levelSpacing(2);      // mask pixels per snow cell side
  if (!Number.isInteger(per)) {
    throw new DataError(`map.json: a ${SNOW_CELL * meta.mPerPx} m snow cell is not a whole number of ${levelSpacing(2)} m mask pixels`);
  }
  // Per paint id: 0 not piste, 1 piste, 2 piste with snowmaking.
  const pisteById = new Map(features.pistes.map((p) => [p.id, p]));
  const flag = new Uint8Array(features.paint.length);
  features.paint.forEach((entry, id) => {
    if (entry.kind !== 'piste') return;
    const m = entry.ref === null ? null : /^seg:(\d+)$/.exec(entry.ref);
    const segment = m ? features.segments[Number(m[1])] : undefined;
    const piste = segment ? pisteById.get(segment.pisteId) : undefined;
    if (!piste) {
      throw new DataError(`features.json: piste paint entry ${id} refers to ${JSON.stringify(entry.ref)}, not a segment of a known piste`);
    }
    flag[id] = piste.snowmaking ? 2 : 1;
  });

  const pxW = w * per;
  const pxH = h * per;
  const cols = Math.ceil((meta.W * meta.mPerPx) / tileSize(2));
  const rows = Math.ceil((meta.H * meta.mPerPx) / tileSize(2));
  const piste = new Uint16Array(w * h);
  const snowmaking = new Uint16Array(w * h);
  for (let tz = 0; tz < rows; tz++) {
    for (let tx = 0; tx < cols; tx++) {
      const mask = level2Mask(tx, tz);
      if (mask === null) continue;
      if (mask.length !== MASK_SAMPLES * MASK_SAMPLES * 4) {
        throw new DataError(`terrain/2/${tx}_${tz}.mask.zl: ${mask.length} bytes, expected ${MASK_SAMPLES * MASK_SAMPLES * 4}`);
      }
      for (let r = 0; r < TILE_CELLS; r++) {
        const gr = tz * TILE_CELLS + r;
        if (gr >= pxH) break;
        const rowBase = Math.floor(gr / per) * w;
        for (let c = 0; c < TILE_CELLS; c++) {
          const gc = tx * TILE_CELLS + c;
          if (gc >= pxW) break;
          const k = ((r + 1) * MASK_SAMPLES + c + 1) * 4;
          const id = mask[k] | (mask[k + 1] << 8);
          if (id >= flag.length) {
            throw new DataError(`terrain/2/${tx}_${tz}.mask.zl: pixel (${c}, ${r}) has paint id ${id}, past ${flag.length} entries`);
          }
          const f = flag[id];
          if (f === 0 || mask[k + 2] < SDF_ZERO) continue;
          const i = rowBase + Math.floor(gc / per);
          piste[i]++;
          if (f === 2) snowmaking[i]++;
        }
      }
    }
  }
  const pisteShare = new Float32Array(w * h);
  const snowmakingShare = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    pisteShare[i] = piste[i] / (per * per);
    snowmakingShare[i] = snowmaking[i] / (per * per);
  }
  return { pisteShare, snowmakingShare };
}

// ---------------------------------------------------------------------------------------------- packing

// 'GSNW', u16 version = 1, u16 SECTORS, u16 w, u16 h, f32 cell, f64 originE, f64 originN (32 bytes, little-endian); then,
// each over all w·h cells in grid order: u16 elev (dm, rounded); i8 nx, i8 ny, i8 nz (× 127); u8 forest, u8 piste,
// u8 snowmaking (× 255); u8 horizon (0.5° steps, cell-major, SECTORS per cell). Slope and sky view follow from these.
const MAGIC = 'GSNW';
const VERSION = 1;
const HEADER = 32;
/** Bytes per cell after the header. */
const PER_CELL = 2 + 3 + 3 + SECTORS;
const HALF_DEG = Math.PI / 360;

/** The snow grid as shipped ('GSNW', version 1); throws RangeError, naming the cell, for what unpack would refuse. */
export function packSnowGrid(g: SnowGrid): Uint8Array {
  const n = g.w * g.h;
  if (!(g.w >= 1 && g.w <= 0xffff && g.h >= 1 && g.h <= 0xffff)) throw new RangeError(`snow grid ${g.w} × ${g.h} cannot be packed`);
  if (!(g.cell > 0) || !Number.isFinite(g.originE) || !Number.isFinite(g.originN)) {
    throw new RangeError(`snow grid: cell ${g.cell} m at origin ${g.originE}, ${g.originN} cannot be packed`);
  }
  const bad = (i: number, what: string, v: number) => new RangeError(`snow grid cell ${i}: ${what} ${v} cannot be packed`);
  const out = new Uint8Array(HEADER + PER_CELL * n);
  const dv = new DataView(out.buffer);
  for (let k = 0; k < 4; k++) out[k] = MAGIC.charCodeAt(k);
  dv.setUint16(4, VERSION, true);
  dv.setUint16(6, SECTORS, true);
  dv.setUint16(8, g.w, true);
  dv.setUint16(10, g.h, true);
  dv.setFloat32(12, g.cell, true);
  dv.setFloat64(16, g.originE, true);
  dv.setFloat64(24, g.originN, true);
  let o = HEADER;
  for (let i = 0; i < n; i++, o += 2) {
    const dm = Math.round(g.elev[i] * 10);
    if (!(dm >= 0 && dm <= 0xffff)) throw bad(i, 'height (m)', g.elev[i]);
    dv.setUint16(o, dm, true);
  }
  for (const [name, a] of [['nx', g.nx], ['ny', g.ny], ['nz', g.nz]] as const) {
    for (let i = 0; i < n; i++) {
      const q = Math.round(a[i] * 127);
      if (!(q >= -127 && q <= 127)) throw bad(i, name, a[i]);
      if (name === 'ny' && q <= 0) throw bad(i, 'ny (must stay above 0 after quantisation)', a[i]);
      dv.setInt8(o++, q);
    }
  }
  for (const [name, a] of [['forest', g.forest], ['piste', g.piste], ['snowmaking', g.snowmaking]] as const) {
    for (let i = 0; i < n; i++) {
      if (!(a[i] >= 0 && a[i] <= 1)) throw bad(i, name, a[i]);
      out[o++] = Math.round(a[i] * 255);
    }
  }
  for (let i = 0; i < n * SECTORS; i++) {
    const q = Math.round(g.horizon[i] / HALF_DEG);
    if (!(q >= 0 && q <= 180)) throw bad(Math.floor(i / SECTORS), `horizon (rad) in sector ${i % SECTORS}`, g.horizon[i]);
    out[o++] = q;
  }
  return out;
}

/** Reads a packed snow grid; throws DataError unless magic, version, sectors and length are exactly right. */
export function unpackSnowGrid(bytes: Uint8Array): SnowGrid {
  const name = 'snow grid';
  if (bytes.length < HEADER) throw new DataError(`${name}: ${bytes.length} bytes, shorter than the ${HEADER}-byte header`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== MAGIC) throw new DataError(`${name}: magic is ${JSON.stringify(magic)}, expected "${MAGIC}"`);
  const version = dv.getUint16(4, true);
  if (version !== VERSION) throw new DataError(`${name}: version ${version}, expected ${VERSION}`);
  const sectors = dv.getUint16(6, true);
  if (sectors !== SECTORS) throw new DataError(`${name}: ${sectors} horizon sectors, expected ${SECTORS}`);
  const w = dv.getUint16(8, true);
  const h = dv.getUint16(10, true);
  const cell = dv.getFloat32(12, true);
  if (w === 0 || h === 0 || !(cell > 0)) throw new DataError(`${name}: grid ${w} × ${h} of ${cell} m cells is empty`);
  const n = w * h;
  if (bytes.length !== HEADER + PER_CELL * n) {
    throw new DataError(`${name}: expected ${HEADER + PER_CELL * n} bytes, got ${bytes.length}`);
  }
  const g = emptyGrid(w, h, cell, dv.getFloat64(16, true), dv.getFloat64(24, true));
  let o = HEADER;
  for (let i = 0; i < n; i++, o += 2) g.elev[i] = dv.getUint16(o, true) / 10;
  for (let i = 0; i < n; i++) {
    const x = dv.getInt8(o + i);
    const y = dv.getInt8(o + n + i);
    const z = dv.getInt8(o + 2 * n + i);
    if (y <= 0) throw new DataError(`${name}: cell ${i} has a normal that does not point up`);
    const len = Math.hypot(x, y, z);
    g.nx[i] = x / len;
    g.ny[i] = y / len;
    g.nz[i] = z / len;
    g.slope[i] = Math.acos(y / len);
  }
  o += 3 * n;
  for (const a of [g.forest, g.piste, g.snowmaking]) for (let i = 0; i < n; i++) a[i] = bytes[o++] / 255;
  for (let i = 0; i < n * SECTORS; i++) {
    const v = bytes[o++];
    if (v > 180) throw new DataError(`${name}: horizon ${v / 2}° of cell ${Math.floor(i / SECTORS)} is above the zenith`);
    g.horizon[i] = v * HALF_DEG;
  }
  computeSkyView(g);
  return g;
}

// ---------------------------------------------------------------------------------------------- lookups

/** Index of the snow cell holding world point (x, z), or −1 outside the grid. */
export function cellAt(g: SnowGrid, x: number, z: number): number {
  const c = Math.floor(x / g.cell + g.w / 2);
  const r = Math.floor(z / g.cell + g.h / 2);
  return c >= 0 && c < g.w && r >= 0 && r < g.h ? r * g.w + c : -1;
}

/**
 * A 1 × 1 grid at height `elev`: flat, open, no forest, no piste, no horizon — a weather station's site. World (0, 0) is
 * the cell's centre.
 */
export function flatPoint(elev: number, cellM = STATION_CELL_M): SnowGrid {
  const g = emptyGrid(1, 1, cellM, 0, 0);
  g.elev[0] = elev;
  g.ny[0] = 1;
  g.skyView[0] = 1;
  return g;
}
