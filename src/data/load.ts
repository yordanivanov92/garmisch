/**
 * Loaders and parsers for every Stage 2 data file (formats in ./formats.ts). Each one checks the file's format string,
 * magic, version and exact byte length, and throws DataError naming the file and the rule it breaks.
 */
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

async function fetchJson<T>(base: string, rel: string, format: string, get: Fetcher): Promise<T> {
  const path = joinPath(base, rel);
  const bytes = await fetchBytes(base, rel, get);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new DataError(`${path}: not valid JSON`);
  }
  const found = value !== null && typeof value === 'object' ? (value as { format?: unknown }).format : undefined;
  if (found !== format) throw new DataError(`${path}: format is ${JSON.stringify(found)}, expected "${format}"`);
  return value as T;
}

function checkLength(path: string, actual: number, expected: number): void {
  if (actual !== expected) throw new DataError(`${path}: expected ${expected} bytes, got ${actual}`);
}

async function fetchInflated(base: string, rel: string, expected: number, get: Fetcher): Promise<Uint8Array> {
  const path = joinPath(base, rel);
  const bytes = await fetchBytes(base, rel, get);
  let out: Uint8Array;
  try {
    out = await inflate(bytes);
  } catch (e) {
    throw new DataError(`${path}: not a valid zlib stream (${(e as Error).message})`);
  }
  checkLength(`${path} (inflated)`, out.length, expected);
  return out;
}

/** Inflates a zlib stream (RFC 1950). */
export async function inflate(bytes: ArrayBuffer): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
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

export async function fetchBuildingChunk(key: string, base = DEFAULT_BASE, get: Fetcher = defaultFetch): Promise<BuildingChunk> {
  return parseBuildingChunk(key, await fetchBytes(base, `buildings/${key}.bin`, get), joinPath(base, `buildings/${key}.bin`));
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
