/**
 * Loaders and parsers for every Stage 2 data file (formats in ./formats.ts). Each one checks the file's format string,
 * magic, version and exact byte length, and throws DataError naming the file and the rule it breaks.
 */
import type { SnowFrame } from '../snow/frames';
import type { Saved, SavedParts } from '../snow/persist';
import type { StationRows } from '../snow/rows';
import {
  MASK_SAMPLES, TILE_SAMPLES, tileKey,
  type Attribution, type BuildingIndex, type MapFeatures, type MapMeta, type TerrainIndex, type TreeIndex,
} from './formats';

/** The map data is missing, unreadable or does not match its description. */
export class DataError extends Error {}

/** Fetches a path; the default is the browser's fetch. Tests pass a file reader. */
export type Fetcher = (path: string) => Promise<Response>;

export interface CoreData { meta: MapMeta; logic: Uint16Array; terrain: TerrainIndex }

export interface BuildingLod { position: Float32Array; normal: Float32Array; part: Uint8Array; building: Uint16Array; index: Uint32Array }
export interface BuildingChunk { key: string; count: number; near: BuildingLod; far: BuildingLod; flags: Uint16Array }
/** 5 floats per tree in stored order: x, y (trunk base), z, height, yaw (radians). */
export interface TreeChunk { key: string; count: number; data: Float32Array }

const DEFAULT_BASE = 'data/';
const defaultFetch: Fetcher = (path) => fetch(path);

const BUILDING_HEADER = 36;
const BUILDING_VERTEX = 12;
const BUILDING_RECORD = 8;
/** Building vertices are stored relative to the chunk's north-west corner minus this margin. */
const BUILDING_MARGIN = 384;
const TREE_HEADER = 24;
const TREE_RECORD = 8;

function joinPath(base: string, rel: string): string {
  return base === '' || base.endsWith('/') ? base + rel : `${base}/${rel}`;
}

async function fetchBytes(base: string, rel: string, get: Fetcher): Promise<ArrayBuffer> {
  const path = joinPath(base, rel);
  let res: Response;
  try {
    res = await get(path);
  } catch (e) {
    throw new DataError(`${path}: could not be fetched (${(e as Error).message})`);
  }
  if (!res.ok) throw new DataError(`${path}: HTTP ${res.status}`);
  try {
    return await res.arrayBuffer();
  } catch (e) {
    throw new DataError(`${path}: could not be read (${(e as Error).message})`);
  }
}

function parseJson(path: string, bytes: ArrayBuffer | Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new DataError(`${path}: not valid JSON`);
  }
}

async function fetchJson<T>(base: string, rel: string, format: string, get: Fetcher): Promise<T> {
  const path = joinPath(base, rel);
  const value = parseJson(path, await fetchBytes(base, rel, get));
  const found = value !== null && typeof value === 'object' ? (value as { format?: unknown }).format : undefined;
  if (found !== format) throw new DataError(`${path}: format is ${JSON.stringify(found)}, expected "${format}"`);
  return value as T;
}

function checkLength(path: string, actual: number, expected: number): void {
  if (actual !== expected) throw new DataError(`${path}: expected ${expected} bytes, got ${actual}`);
}

/** A zlib file, inflated; its inflated length must be `expected` unless that is null. */
async function fetchInflated(base: string, rel: string, expected: number | null, get: Fetcher): Promise<Uint8Array> {
  const path = joinPath(base, rel);
  const bytes = await fetchBytes(base, rel, get);
  let out: Uint8Array;
  try {
    out = await inflate(bytes);
  } catch (e) {
    throw new DataError(`${path}: not a valid zlib stream (${(e as Error).message})`);
  }
  if (expected !== null) checkLength(`${path} (inflated)`, out.length, expected);
  return out;
}

/** Inflates a zlib stream (RFC 1950). */
export async function inflate(bytes: ArrayBuffer): Promise<Uint8Array> {
  return decompress(bytes, 'deflate');
}

/**
 * A `.gz` member's content, judged by its bytes, not its name: a server that maps the extension to an encoding (Vite's
 * dev server: Content-Encoding: gzip) has the browser decode it before the app sees it. Bytes that begin with the gzip
 * magic (1f 8b, which no JSON text begins with) are inflated; any others are taken as already decoded. DataError naming
 * `path` for a broken gzip stream.
 */
async function gzipMember(path: string, bytes: ArrayBuffer): Promise<Uint8Array> {
  const head = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
  if (head.length < 2 || head[0] !== 0x1f || head[1] !== 0x8b) return new Uint8Array(bytes);
  try {
    return await decompress(bytes, 'gzip');
  } catch (e) {
    // A stream error surfaces from Response.arrayBuffer() as a TypeError, in Chrome "Failed to fetch".
    throw new DataError(`${path}: not a valid gzip stream (${(e as Error).message})`);
  }
}

async function decompress(bytes: ArrayBuffer, format: 'deflate' | 'gzip'): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** map.json, terrain/logic.bin and terrain/index.json: what the app cannot start without. */
export async function loadCore(base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<CoreData> {
  const [meta, logicBytes, terrain] = await Promise.all([
    fetchJson<MapMeta>(base, 'map.json', 'garmisch-map-2', get),
    fetchBytes(base, 'terrain/logic.bin', get),
    fetchJson<TerrainIndex>(base, 'terrain/index.json', 'garmisch-terrain-1', get),
  ]);
  const mapPath = joinPath(base, 'map.json');
  for (const k of ['W', 'H'] as const) {
    if (!Number.isInteger(meta[k]) || meta[k] <= 0) throw new DataError(`${mapPath}: ${k} must be a positive integer`);
  }
  if (!(meta.mPerPx > 0)) throw new DataError(`${mapPath}: mPerPx must be positive`);
  checkLength(joinPath(base, 'terrain/logic.bin'), logicBytes.byteLength, meta.W * meta.H * 2);
  const indexPath = joinPath(base, 'terrain/index.json');
  if (!Array.isArray(terrain.grid) || !Array.isArray(terrain.tiles) || !Array.isArray(terrain.detailAreas)) {
    throw new DataError(`${indexPath}: grid, tiles and detailAreas must be arrays`);
  }
  if (terrain.tiles.some((t) => !Array.isArray(t) || t.length !== 6)) throw new DataError(`${indexPath}: every tile entry has 6 fields`);
  return { meta, logic: new Uint16Array(logicBytes), terrain };
}

export function loadFeatures(base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<MapFeatures> {
  return fetchJson<MapFeatures>(base, 'features.json', 'garmisch-features-1', get);
}

export function loadBuildingIndex(base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<BuildingIndex> {
  return fetchJson<BuildingIndex>(base, 'buildings/index.json', 'garmisch-buildings-1', get);
}

export function loadTreeIndex(base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<TreeIndex> {
  return fetchJson<TreeIndex>(base, 'trees/index.json', 'garmisch-trees-1', get);
}

export function loadAttribution(base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<Attribution> {
  return fetchJson<Attribution>(base, 'attribution.json', 'garmisch-attribution-1', get);
}

/** Land cover on the logic grid: W*H pairs [forest, builtUp]. */
export function loadLandcover(meta: MapMeta, base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<Uint8Array> {
  return fetchInflated(base, 'landcover.zl', meta.W * meta.H * 2, get);
}

/** mapTextures.zl, inflated (src/terrain/mapTextures.ts reads it). */
export function loadMapTextures(base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<Uint8Array> {
  return fetchInflated(base, 'mapTextures.zl', null, get);
}

/** TILE_SAMPLES² heights in decimetres, apron included. */
export async function fetchTerrainTile(level: number, tx: number, tz: number, base = DEFAULT_BASE,
  get: Fetcher = defaultFetch): Promise<Uint16Array> {
  const rel = `terrain/${level}/${tileKey(tx, tz)}.bin`;
  const bytes = await fetchBytes(base, rel, get);
  checkLength(joinPath(base, rel), bytes.byteLength, TILE_SAMPLES * TILE_SAMPLES * 2);
  return new Uint16Array(bytes);
}

/** MASK_SAMPLES² pixels of 4 bytes: paint id (low, high), sdfSnow, sdfInfra. */
export function fetchMaskTile(level: number, tx: number, tz: number, base = DEFAULT_BASE,
  get: Fetcher = defaultFetch): Promise<Uint8Array> {
  return fetchInflated(base, `terrain/${level}/${tileKey(tx, tz)}.mask.zl`, MASK_SAMPLES * MASK_SAMPLES * 4, get);
}

/** A building chunk's bytes, undecoded (parseBuildingChunk decodes them, anywhere), and the path they came from. */
export async function fetchBuildingBytes(key: string, base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<{ bytes: ArrayBuffer; path: string }> {
  return { bytes: await fetchBytes(base, `buildings/${key}.bin`, get), path: joinPath(base, `buildings/${key}.bin`) };
}

export async function fetchBuildingChunk(key: string, base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<BuildingChunk> {
  const { bytes, path } = await fetchBuildingBytes(key, base, get);
  return parseBuildingChunk(key, bytes, path);
}

export async function fetchTreeChunk(key: string, base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<TreeChunk> {
  return parseTreeChunk(key, await fetchBytes(base, `trees/${key}.bin`, get), joinPath(base, `trees/${key}.bin`));
}

function checkMagic(path: string, dv: DataView, magic: string): void {
  const found = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (found !== magic) throw new DataError(`${path}: magic is ${JSON.stringify(found)}, expected "${magic}"`);
}

function checkVersion(path: string, dv: DataView): void {
  const version = dv.getUint16(4, true);
  if (version !== 1) throw new DataError(`${path}: version ${version}, expected 1`);
}

function readBuildingLod(path: string, name: string, dv: DataView, vertexOffset: number, vertices: number, indexOffset: number,
  indices: number, x0: number, y0: number, z0: number, buildings: number): BuildingLod {
  const position = new Float32Array(vertices * 3);
  const normal = new Float32Array(vertices * 3);
  const part = new Uint8Array(vertices);
  const building = new Uint16Array(vertices);
  for (let v = 0; v < vertices; v++) {
    const o = vertexOffset + v * BUILDING_VERTEX;
    position[v * 3] = x0 - BUILDING_MARGIN + dv.getUint16(o, true) / 32;
    position[v * 3 + 1] = y0 + dv.getUint16(o + 2, true) / 32;
    position[v * 3 + 2] = z0 - BUILDING_MARGIN + dv.getUint16(o + 4, true) / 32;
    const nx = dv.getInt8(o + 6);
    const ny = dv.getInt8(o + 7);
    const nz = dv.getInt8(o + 8);
    const len = Math.hypot(nx, ny, nz) || 1;
    normal[v * 3] = nx / len;
    normal[v * 3 + 1] = ny / len;
    normal[v * 3 + 2] = nz / len;
    part[v] = dv.getUint8(o + 9);
    if (part[v] > 1) throw new DataError(`${path}: ${name} vertex ${v} has part ${part[v]}, expected 0 or 1`);
    building[v] = dv.getUint16(o + 10, true);
    if (building[v] >= buildings) throw new DataError(`${path}: ${name} vertex ${v} names building ${building[v]} of ${buildings}`);
  }
  const index = new Uint32Array(indices);
  for (let i = 0; i < indices; i++) {
    index[i] = dv.getUint32(indexOffset + i * 4, true);
    if (index[i] >= vertices) throw new DataError(`${path}: ${name} index ${i} is ${index[i]}, past ${vertices} vertices`);
  }
  return { position, normal, part, building, index };
}

/** Parses buildings/{key}.bin. */
export function parseBuildingChunk(key: string, buf: ArrayBuffer, path = `buildings/${key}.bin`): BuildingChunk {
  if (buf.byteLength < BUILDING_HEADER) throw new DataError(`${path}: ${buf.byteLength} bytes, shorter than the ${BUILDING_HEADER}-byte header`);
  const dv = new DataView(buf);
  checkMagic(path, dv, 'GBLD');
  checkVersion(path, dv);
  const count = dv.getUint16(6, true);
  const x0 = dv.getFloat32(8, true);
  const z0 = dv.getFloat32(12, true);
  const y0 = dv.getFloat32(16, true);
  const nearVertices = dv.getUint32(20, true);
  const nearIndices = dv.getUint32(24, true);
  const farVertices = dv.getUint32(28, true);
  const farIndices = dv.getUint32(32, true);
  checkLength(path, buf.byteLength, BUILDING_HEADER + BUILDING_VERTEX * (nearVertices + farVertices)
    + 4 * (nearIndices + farIndices) + BUILDING_RECORD * count);
  if (nearIndices % 3 || farIndices % 3) throw new DataError(`${path}: index counts ${nearIndices}, ${farIndices} are not whole triangles`);
  let o = BUILDING_HEADER;
  const nearIndexOffset = o + nearVertices * BUILDING_VERTEX;
  const near = readBuildingLod(path, 'near', dv, o, nearVertices, nearIndexOffset, nearIndices, x0, y0, z0, count);
  o = nearIndexOffset + nearIndices * 4;
  const farIndexOffset = o + farVertices * BUILDING_VERTEX;
  const far = readBuildingLod(path, 'far', dv, o, farVertices, farIndexOffset, farIndices, x0, y0, z0, count);
  o = farIndexOffset + farIndices * 4;
  const flags = new Uint16Array(count);
  for (let b = 0; b < count; b++) {
    flags[b] = dv.getUint16(o + b * BUILDING_RECORD, true);
    if (dv.getUint16(o + b * BUILDING_RECORD + 2, true) !== 0) throw new DataError(`${path}: building ${b}: reserved field is not 0`);
  }
  return { key, count, near, far, flags };
}

/** Parses trees/{key}.bin. */
export function parseTreeChunk(key: string, buf: ArrayBuffer, path = `trees/${key}.bin`): TreeChunk {
  if (buf.byteLength < TREE_HEADER) throw new DataError(`${path}: ${buf.byteLength} bytes, shorter than the ${TREE_HEADER}-byte header`);
  const dv = new DataView(buf);
  checkMagic(path, dv, 'GTRE');
  checkVersion(path, dv);
  if (dv.getUint16(6, true) !== 0) throw new DataError(`${path}: reserved field is not 0`);
  const count = dv.getUint32(8, true);
  checkLength(path, buf.byteLength, TREE_HEADER + TREE_RECORD * count);
  const x0 = dv.getFloat32(12, true);
  const z0 = dv.getFloat32(16, true);
  const y0 = dv.getFloat32(20, true);
  const data = new Float32Array(count * 5);
  for (let i = 0; i < count; i++) {
    const o = TREE_HEADER + i * TREE_RECORD;
    data[i * 5] = x0 + dv.getUint16(o, true) / 50;
    data[i * 5 + 1] = y0 + dv.getUint16(o + 4, true) / 20;
    data[i * 5 + 2] = z0 + dv.getUint16(o + 2, true) / 50;
    data[i * 5 + 3] = 10 + dv.getUint8(o + 6) / 10;
    data[i * 5 + 4] = (dv.getUint8(o + 7) / 256) * 2 * Math.PI;
  }
  return { key, count, data };
}

// ---------------------------------------------------------------------------------------------- the baked snow start

/**
 * snow/start.json: the snow state baked with the app (tools/bake/snow.ts), as of `computedUntil`. Beside it:
 * snow/grid.zl (the packed snow grid, 'GSNW', zlib), snow/start/current.zl and snow/start/snap-{id}.zl (the engine's
 * saved parts, zlib), snow/start/rows.json.gz (StartRows, gzip; read by its content, as a server may send it decoded:
 * gzipMember) and snow/start/frame.bin (the display frame at computedUntil, w · h · 4 bytes, as is).
 */
export interface SnowStartMeta {
  version: 1;
  /** The snow grid's fingerprint (persist.ts gridFingerprint); the saved parts are for this grid only. */
  fingerprint: string;
  /** Snow grid size in cells. */
  w: number; h: number;
  /** Epoch ms the weather and the station readings were frozen (fetched). */
  builtAt: number;
  /** Epoch ms, a whole hour: the hour the start state is at. */
  computedUntil: number;
  /** What the bake had to do without: missing map inputs or sources, in plain words. Empty when nothing is missing. */
  provisional: string[];
  /** The snapshot parts, oldest first: start/snap-{id}.zl each. */
  keep: { at: number; id: string }[];
  /** The number of rows of each station in start/rows.json.gz. */
  rows: { valley: number; summit: number };
}

/** Both stations' weather rows from the season start to the end of the forecast, each with its first forecast hour. */
export interface StartRows { valley: StationRows; summit: StationRows }

/** What the main thread needs of the baked start: the packed snow grid (inflated), its description, and its frame. */
export interface SnowStart { grid: Uint8Array; meta: SnowStartMeta; frame: SnowFrame }

/**
 * The saved parts of the baked start in both forms they are taken in: SavedParts (SnowEngine.restore) and Saved
 * (SnowStore.writeState: every snapshot is new to an empty store).
 */
export type StartParts = SavedParts & Saved;

const GRID_MAGIC = 'GSNW';
const GRID_HEADER = 32;
const HOUR = 3_600_000;

/** snow/start.json's content checked; DataError naming `path` when it is not a snow start. */
export function checkSnowStartMeta(path: string, v: unknown): SnowStartMeta {
  const fail = (why: string): never => { throw new DataError(`${path}: ${why}`); };
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return fail('not an object');
  const m = v as Record<string, unknown>;
  if (m.version !== 1) fail(`version is ${JSON.stringify(m.version)}, expected 1`);
  if (typeof m.fingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(m.fingerprint)) fail('fingerprint must be 16 hex digits');
  for (const k of ['w', 'h'] as const) {
    if (!Number.isInteger(m[k]) || (m[k] as number) <= 0 || (m[k] as number) > 0xffff) fail(`${k} must be a positive integer`);
  }
  if (typeof m.builtAt !== 'number' || !Number.isFinite(m.builtAt)) fail('builtAt must be epoch ms');
  if (typeof m.computedUntil !== 'number' || !Number.isFinite(m.computedUntil) || m.computedUntil % HOUR !== 0) {
    fail('computedUntil must be epoch ms of a whole hour');
  }
  if (!Array.isArray(m.provisional) || m.provisional.some((p) => typeof p !== 'string')) fail('provisional must be a list of strings');
  if (!Array.isArray(m.keep) || m.keep.length === 0) fail('keep must list at least one snapshot');
  (m.keep as unknown[]).forEach((k, i) => {
    const s = k as { at?: unknown; id?: unknown } | null;
    if (typeof s?.at !== 'number' || typeof s.id !== 'string' || !/^\d+-[0-9a-f]{8}$/.test(s.id)) {
      fail(`keep entry ${i} is ${JSON.stringify(k)}`);
    }
  });
  const rows = m.rows as Record<string, unknown> | null;
  for (const k of ['valley', 'summit']) {
    if (!Number.isInteger(rows?.[k]) || (rows![k] as number) < 0) fail(`rows.${k} must be a count`);
  }
  return v as SnowStartMeta;
}

/** The baked snow start for the main thread: snow/start.json, snow/grid.zl and snow/start/frame.bin. */
export async function loadSnowStart(base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<SnowStart> {
  const metaPath = joinPath(base, 'snow/start.json');
  const [metaBytes, grid, frameBytes] = await Promise.all([
    fetchBytes(base, 'snow/start.json', get),
    fetchInflated(base, 'snow/grid.zl', null, get),
    fetchBytes(base, 'snow/start/frame.bin', get),
  ]);
  const meta = checkSnowStartMeta(metaPath, parseJson(metaPath, metaBytes));
  const gridPath = joinPath(base, 'snow/grid.zl');
  if (grid.length < GRID_HEADER) throw new DataError(`${gridPath}: ${grid.length} bytes, shorter than the ${GRID_HEADER}-byte header`);
  const magic = String.fromCharCode(grid[0], grid[1], grid[2], grid[3]);
  if (magic !== GRID_MAGIC) throw new DataError(`${gridPath}: magic is ${JSON.stringify(magic)}, expected "${GRID_MAGIC}"`);
  const dv = new DataView(grid.buffer, grid.byteOffset, grid.byteLength);
  const [w, h] = [dv.getUint16(8, true), dv.getUint16(10, true)];
  if (w !== meta.w || h !== meta.h) throw new DataError(`${gridPath}: grid is ${w} × ${h}, start.json says ${meta.w} × ${meta.h}`);
  checkLength(joinPath(base, 'snow/start/frame.bin'), frameBytes.byteLength, meta.w * meta.h * 4);
  return { grid, meta, frame: { at: meta.computedUntil, w: meta.w, h: meta.h, rgba: new Uint8Array(frameBytes) } };
}

/** A saved part (persist.ts), inflated; checks its magic and its stated length. */
async function fetchPart(base: string, rel: string, magic: string, get: Fetcher): Promise<Uint8Array> {
  const path = joinPath(base, rel);
  const bytes = await fetchInflated(base, rel, null, get);
  const found = bytes.length >= 12 ? String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) : '';
  if (found !== magic) throw new DataError(`${path}: magic is ${JSON.stringify(found)}, expected "${magic}"`);
  const stated = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
  checkLength(`${path} (inflated)`, bytes.length, stated);
  return bytes;
}

function checkStationRows(path: string, name: string, v: unknown, count: number): StationRows {
  const fail = (why: string): never => { throw new DataError(`${path}: ${name} ${why}`); };
  const s = v as { rows?: unknown; firstForecastAt?: unknown } | null;
  if (s === null || typeof s !== 'object') return fail('is missing');
  if (!Array.isArray(s.rows)) fail('rows are not a list');
  const rows = s.rows as unknown[];
  if (rows.length !== count) fail(`has ${rows.length} rows, start.json says ${count}`);
  rows.forEach((r, i) => {
    const t = (r as { timestamp?: unknown } | null)?.timestamp;
    if (typeof t !== 'string' || Number.isNaN(Date.parse(t))) fail(`row ${i} has no valid timestamp`);
  });
  if (s.firstForecastAt !== null && (typeof s.firstForecastAt !== 'number' || !Number.isFinite(s.firstForecastAt))) {
    fail(`firstForecastAt is ${JSON.stringify(s.firstForecastAt)}, expected epoch ms or null`);
  }
  return s as StationRows;
}

/**
 * The baked start state for the snow worker: the engine's saved parts (start/current.zl and the snapshots of
 * meta.keep) and both stations' rows (start/rows.json.gz). The parts are checked here only as far as naming the broken
 * file needs; SnowEngine.restore checks them in full.
 */
export async function loadSnowStartState(base: string, meta: SnowStartMeta, get: Fetcher = defaultFetch):
  Promise<{ parts: StartParts; rows: StartRows }> {
  const rowsPath = joinPath(base, 'snow/start/rows.json.gz');
  const [current, snapshots, rowsBytes] = await Promise.all([
    fetchPart(base, 'snow/start/current.zl', 'GSNC', get),
    Promise.all(meta.keep.map(async ({ at, id }) => ({ at, id, bytes: await fetchPart(base, `snow/start/snap-${id}.zl`, 'GSNS', get) }))),
    fetchBytes(base, 'snow/start/rows.json.gz', get),
  ]);
  const value = parseJson(rowsPath, await gzipMember(rowsPath, rowsBytes)) as { valley?: unknown; summit?: unknown } | null;
  const rows: StartRows = {
    valley: checkStationRows(rowsPath, 'valley', value?.valley, meta.rows.valley),
    summit: checkStationRows(rowsPath, 'summit', value?.summit, meta.rows.summit),
  };
  const grid = { w: meta.w, h: meta.h, fingerprint: meta.fingerprint };
  const parts: StartParts = { version: 2, grid, current, snapshots, keep: meta.keep.map(({ at, id }) => ({ at, id })), newSnapshots: snapshots };
  return { parts, rows };
}
