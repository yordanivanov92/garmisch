/**
 * A decoded building chunk made ready for drawing: split into CELLS × CELLS cells (by where each building stands), each
 * with its near and far geometry in the attribute layout the building material reads. Pure; runs in the building
 * worker (buildingWorker.ts), or on the page where no worker can be made.
 *
 * Per vertex (29 bytes):
 * - position: Float32 × 3, world metres;
 * - normal: Int8 × 4 normalised (x, y, z, 0), the face's normal;
 * - aInfo: Uint16 × 4: height above the building's lowest vertex × 32; the building's index in its chunk (12 bits:
 *   with the chunk's first id, its id on the map, see buildingSeed) | part << 12 (0 wall, 1 roof) | kind << 13 (KIND_*); on walls, position along its wall from the wall's start × 16 and the wall's
 *   length × 16; on roofs, 1 if the face is raised (see RAISED_M), and 0;
 * - aRef: Int16 × 2: the building's reference point (the middle of its extent) minus the vertex, x and z, × 32;
 * - aEave: Uint8: on walls, metres below the roof line × 4 (0 along the wall's top edge); 0 on roofs.
 * Every vertex of a building, at either level, so names the same reference point (with the lowest vertex under it):
 * the view (buildingView.ts) decides each building's level by that point's distance, and both levels agree on it.
 */
import { BUILDING_FLAG_BRIDGE, CHUNK_SIZE } from '../data/formats';
import type { BuildingChunk, BuildingLod } from '../data/load';
import type { Box } from './lod';

/** Cells per chunk side: 320 m cells. */
export const CELLS = 4;
export const CELL_SIZE = CHUNK_SIZE / CELLS;
/** Wall kinds 0..3 take the palette colour of that index. */
export const KIND_WOOD = 4;
export const KIND_BRIDGE = 5;
/** Flag bit 0: a highlighted building (matched to a station or a place); bit 1: a flat roof. */
const FLAG_HIGHLIGHTED = 1;
const FLAG_FLAT_ROOF = 2;
/**
 * Highlighted buildings take the timber colour only up to this footprint (of their extent, m²): huts. The stations
 * (the Zugspitze's 58 × 62 m, the Hausberg's 27 × 35 m, ...) and highlighted flat-roofed buildings keep plaster walls.
 */
export const HUT_MAX_M2 = 400;
/**
 * A roof face whose lowest point lies more than this above its building's lowest roof point is raised: a tower's
 * roof, a spire, its crown of gables. Raised faces need to be shallower for snow (see buildingMaterial.ts). Steep
 * faces lower down (a nave's upper roof, a stepped roof) keep the ordinary rule: on the Partenkirchen church those
 * lie up to 17 m above the eaves, the tower's crown 26 m and more.
 */
export const RAISED_M = 20;

export interface PackedLod {
  position: Float32Array; normal: Int8Array; info: Uint16Array; ref: Int16Array; eave: Uint8Array; index: Uint32Array;
  /** The extent of its vertices. */
  box: Box;
}

/** What a cell's level holds, packed or not: its triangles, vertices and extent. */
export interface LodSize { triangles: number; vertices: number; box: Box }

export interface PackedCell {
  /** Cell number within the chunk: column + CELLS · row. */
  cell: number;
  /** Each level's data, where it was asked for (PackWant); null otherwise, or where the level is empty. */
  near: PackedLod | null; far: PackedLod | null;
  /** Each level's size (null where empty), packed or not. */
  nearSize: LodSize | null; farSize: LodSize | null;
  /** The extent of both levels. */
  box: Box;
}

/**
 * Which cell levels to pack, in order, and how many bytes (packedLodBytes) to pack at most: the levels are packed in
 * order while they fit, and the first is packed even if it alone does not (so a request always brings what it was
 * made for first).
 */
export interface PackWant { levels: { cell: number; level: 'near' | 'far' }[]; maxBytes: number }

/** Bytes a packed level of this size holds (29 per vertex, 12 per triangle). */
export function packedLodBytes(vertices: number, triangles: number): number {
  return vertices * 29 + triangles * 12;
}

/**
 * A packed chunk: its cells, and each building's reference point and lowest vertex (x, y, z: refs[3i..3i+2]) and cell
 * (cellOf[i]), by its index in the chunk, for the view to decide each building's level.
 */
export interface PackedChunk { key: string; cells: PackedCell[]; refs: Float32Array; cellOf: Uint8Array }

/** Where the chunk lies: its grid cell, and its north-west corner in world metres. */
export interface ChunkPlace { tx: number; tz: number; x0: number; z0: number }

/** A 32-bit integer hash (the murmur3 finaliser). */
export function hash32(n: number): number {
  let h = n | 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Buildings a chunk may hold at most (their index in it takes 12 bits of aInfo). */
export const MAX_CHUNK_BUILDINGS = 4096;

/**
 * A building's seed, 0..4095, from its id on the map (its chunk's first id, in index order, plus its index in the
 * chunk): places its hand-over threshold, its turn in a fade, its lit windows. The shader's buildingSeed() is its twin.
 */
export function buildingSeed(id: number): number {
  let h = Math.imul(id ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h & 4095;
}

/** A building's hash, from its chunk and its index in it: the low 12 bits seed its windows, bits 12–13 pick its wall colour. */
export function buildingHash(tx: number, tz: number, b: number): number {
  return hash32(Math.imul(tx + 1, 73856093) ^ Math.imul(tz + 1, 19349663) ^ Math.imul(b + 1, 83492791));
}

/**
 * Wall kind of a building: a bridge; a highlighted hut (timber: highlighted, not flat-roofed, at most HUT_MAX_M2); the
 * first palette colour for the other highlighted buildings and the flat-roofed ones; or one of the four palette colours
 * by hash. A station complex is several buildings side by side (the Hausberg valley station: the highlighted hall and
 * three flat-roofed annexes): by hash, its slabs alternated light and dark; in one colour it reads as one building.
 */
export function buildingKind(flags: number, hash: number, footprintM2: number): number {
  if (flags & BUILDING_FLAG_BRIDGE) return KIND_BRIDGE;
  if (flags & FLAG_HIGHLIGHTED && !(flags & FLAG_FLAT_ROOF) && footprintM2 <= HUT_MAX_M2) return KIND_WOOD;
  if (flags & (FLAG_HIGHLIGHTED | FLAG_FLAT_ROOF)) return 0;
  return (hash >>> 12) & 3;
}

const emptyBox = (): Box => ({ minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity });

function grow(b: Box, x: number, y: number, z: number): void {
  if (x < b.minX) b.minX = x;
  if (x > b.maxX) b.maxX = x;
  if (y < b.minY) b.minY = y;
  if (y > b.maxY) b.maxY = y;
  if (z < b.minZ) b.minZ = z;
  if (z > b.maxZ) b.maxZ = z;
}

function union(a: Box, b: Box): Box {
  return { minX: Math.min(a.minX, b.minX), maxX: Math.max(a.maxX, b.maxX), minY: Math.min(a.minY, b.minY),
    maxY: Math.max(a.maxY, b.maxY), minZ: Math.min(a.minZ, b.minZ), maxZ: Math.max(a.maxZ, b.maxZ) };
}

interface FaceShapes {
  /** Walls: position along the wall from its start, and its length, across the ground along the wall. */
  u: Float32Array; len: Float32Array;
  /** Walls: metres below the roof line. */
  below: Float32Array;
  /** Roofs: 1 on raised faces (RAISED_M). */
  raised: Uint8Array;
}

/**
 * Per vertex, what the material needs of its face. A face is a connected set of triangles of one part (vertices are
 * not shared between faces of different normal): a wall, or a roof face.
 * - Along each wall: the position of every vertex from the start of the wall and the wall's length; and how far below
 *   the roof line it lies (the wall's top vertices are on the roof line; each lower vertex lies below the top vertex
 *   nearest along the wall).
 * - Roof faces: whether raised.
 */
function faceShapes(lod: BuildingLod, buildings: number): FaceShapes {
  const n = lod.part.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  const idx = lod.index;
  for (let t = 0; t < idx.length; t += 3) {
    const a = find(idx[t]);
    for (let k = 1; k < 3; k++) {
      const b = find(idx[t + k]);
      if (b !== a) parent[b] = a;
    }
  }
  // Roof faces: raised where the face's lowest point is well above its building's lowest roof point.
  const roofMin = new Float64Array(buildings).fill(Infinity);
  const faceMin = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    if (lod.part[i] !== 1) continue;
    const y = lod.position[i * 3 + 1];
    const b = lod.building[i];
    if (y < roofMin[b]) roofMin[b] = y;
    const r = find(i);
    faceMin.set(r, Math.min(faceMin.get(r) ?? Infinity, y));
  }
  const raised = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (lod.part[i] === 1 && faceMin.get(find(i))! - roofMin[lod.building[i]] > RAISED_M) raised[i] = 1;
  }
  const u = new Float32Array(n);
  const lo = new Map<number, number>();
  const hi = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    if (lod.part[i] !== 0) continue;
    const nx = lod.normal[i * 3];
    const nz = lod.normal[i * 3 + 2];
    const h = Math.hypot(nx, nz);
    // Along the wall, to the right seen from outside.
    u[i] = h > 1e-3 ? (lod.position[i * 3] * -nz + lod.position[i * 3 + 2] * nx) / h : 0;
    const r = find(i);
    lo.set(r, Math.min(lo.get(r) ?? Infinity, u[i]));
    hi.set(r, Math.max(hi.get(r) ?? -Infinity, u[i]));
  }
  const len = new Float32Array(n);
  const members = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    if (lod.part[i] !== 0) continue;
    const r = find(i);
    u[i] -= lo.get(r)!;
    len[i] = hi.get(r)! - lo.get(r)!;
    let m = members.get(r);
    if (!m) members.set(r, (m = []));
    m.push(i);
  }
  // Below the roof line: a wall's vertices more than half a metre (or half its height) above its lowest are its top.
  const below = new Float32Array(n);
  for (const m of members.values()) {
    let yMin = Infinity;
    let yMax = -Infinity;
    for (const i of m) {
      yMin = Math.min(yMin, lod.position[i * 3 + 1]);
      yMax = Math.max(yMax, lod.position[i * 3 + 1]);
    }
    const topFrom = yMin + Math.min(0.5, 0.5 * (yMax - yMin));
    const tops = m.filter((i) => lod.position[i * 3 + 1] > topFrom);
    for (const i of m) {
      if (lod.position[i * 3 + 1] > topFrom) continue;
      let best = tops[0];
      for (const t of tops) if (Math.abs(u[t] - u[i]) < Math.abs(u[best] - u[i])) best = t;
      below[i] = best === undefined ? 0 : Math.max(0, lod.position[best * 3 + 1] - lod.position[i * 3 + 1]);
    }
  }
  return { u, len, below, raised };
}

interface Building { refX: number; refZ: number; baseY: number; indexKind: number; cell: number }

const q = (v: number, scale: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(v * scale)));

/** The vertices and triangles of one level that belong to one cell's buildings, packed. */
function packLod(lod: BuildingLod, buildings: Building[], cell: number, faces: FaceShapes): PackedLod | null {
  const n = lod.part.length;
  const map = new Int32Array(n).fill(-1);
  let count = 0;
  for (let v = 0; v < n; v++) if (buildings[lod.building[v]].cell === cell) map[v] = count++;
  if (count === 0) return null;
  const position = new Float32Array(count * 3);
  const normal = new Int8Array(count * 4);
  const info = new Uint16Array(count * 4);
  const ref = new Int16Array(count * 2);
  const eave = new Uint8Array(count);
  const box = emptyBox();
  for (let v = 0; v < n; v++) {
    const o = map[v];
    if (o < 0) continue;
    const b = buildings[lod.building[v]];
    const x = lod.position[v * 3];
    const y = lod.position[v * 3 + 1];
    const z = lod.position[v * 3 + 2];
    position[o * 3] = x;
    position[o * 3 + 1] = y;
    position[o * 3 + 2] = z;
    grow(box, x, y, z);
    for (let k = 0; k < 3; k++) normal[o * 4 + k] = q(lod.normal[v * 3 + k], 127, -127, 127);
    info[o * 4] = q(y - b.baseY, 32, 0, 65535);
    info[o * 4 + 1] = b.indexKind | (lod.part[v] << 12);
    if (lod.part[v] === 0) {
      info[o * 4 + 2] = q(faces.u[v], 16, 0, 65535);
      info[o * 4 + 3] = q(faces.len[v], 16, 0, 65535);
      eave[o] = q(faces.below[v], 4, 0, 255);
    } else {
      info[o * 4 + 2] = faces.raised[v];
    }
    ref[o * 2] = q(b.refX - x, 32, -32768, 32767);
    ref[o * 2 + 1] = q(b.refZ - z, 32, -32768, 32767);
  }
  let triangles = 0;
  for (let t = 0; t < lod.index.length; t += 3) if (map[lod.index[t]] >= 0) triangles++;
  const index = new Uint32Array(triangles * 3);
  let k = 0;
  for (let t = 0; t < lod.index.length; t += 3) {
    if (map[lod.index[t]] < 0) continue;
    index[k++] = map[lod.index[t]];
    index[k++] = map[lod.index[t + 1]];
    index[k++] = map[lod.index[t + 2]];
  }
  return { position, normal, info, ref, eave, index, box };
}

/** Each cell's size of one level (null where it has no vertices). */
function lodSizes(lod: BuildingLod, buildings: Building[]): (LodSize | null)[] {
  const sizes: (LodSize | null)[] = Array.from({ length: CELLS * CELLS }, () => null);
  for (let v = 0; v < lod.part.length; v++) {
    const c = buildings[lod.building[v]].cell;
    const s = (sizes[c] ??= { triangles: 0, vertices: 0, box: emptyBox() });
    s.vertices++;
    grow(s.box, lod.position[v * 3], lod.position[v * 3 + 1], lod.position[v * 3 + 2]);
  }
  for (let t = 0; t < lod.index.length; t += 3) sizes[buildings[lod.building[lod.index[t]]].cell]!.triangles++;
  return sizes;
}

/**
 * Splits a decoded chunk into its cells and packs the cell levels asked for (want; all of them without), for
 * drawing; every cell with buildings is listed with its levels' sizes, packed or not.
 */
export function packBuildingChunk(chunk: BuildingChunk, place: ChunkPlace, want?: PackWant | null): PackedChunk {
  if (chunk.count > MAX_CHUNK_BUILDINGS) throw new Error(`chunk ${chunk.key}: ${chunk.count} buildings, more than ${MAX_CHUNK_BUILDINGS}`);
  const boxes = Array.from({ length: chunk.count }, emptyBox);
  for (const lod of [chunk.near, chunk.far]) {
    for (let v = 0; v < lod.building.length; v++) {
      grow(boxes[lod.building[v]], lod.position[v * 3], lod.position[v * 3 + 1], lod.position[v * 3 + 2]);
    }
  }
  const buildings: Building[] = boxes.map((b, i) => {
    // A building with no vertices (none so far) is never drawn: any cell will do.
    const refX = Number.isFinite(b.minX) ? (b.minX + b.maxX) / 2 : place.x0;
    const refZ = Number.isFinite(b.minZ) ? (b.minZ + b.maxZ) / 2 : place.z0;
    const h = buildingHash(place.tx, place.tz, i);
    const col = Math.min(CELLS - 1, Math.max(0, Math.floor((refX - place.x0) / CELL_SIZE)));
    const row = Math.min(CELLS - 1, Math.max(0, Math.floor((refZ - place.z0) / CELL_SIZE)));
    const footprint = Number.isFinite(b.minX) ? (b.maxX - b.minX) * (b.maxZ - b.minZ) : 0;
    return { refX, refZ, baseY: b.minY, indexKind: i | (buildingKind(chunk.flags[i], h, footprint) << 13), cell: col + CELLS * row };
  });
  const sizes = { near: lodSizes(chunk.near, buildings), far: lodSizes(chunk.far, buildings) };
  const all = Array.from({ length: CELLS * CELLS }, (_, c) => [{ cell: c, level: 'near' as const }, { cell: c, level: 'far' as const }]).flat();
  const levels = want?.levels ?? all;
  const maxBytes = want ? want.maxBytes : Infinity;
  // Face shapes only for the levels packed (they look at every triangle of the chunk's level).
  const shapes: { near?: FaceShapes; far?: FaceShapes } = {};
  const packed = new Map<string, PackedLod>();
  let bytes = 0;
  for (const { cell, level } of levels) {
    const size = sizes[level][cell];
    if (!size || packed.has(`${level}${cell}`)) continue;
    const b = packedLodBytes(size.vertices, size.triangles);
    if (packed.size > 0 && bytes + b > maxBytes) break;
    const lod = level === 'near' ? chunk.near : chunk.far;
    const p = packLod(lod, buildings, cell, (shapes[level] ??= faceShapes(lod, chunk.count)));
    if (!p) continue;
    packed.set(`${level}${cell}`, p);
    bytes += b;
  }
  const cells: PackedCell[] = [];
  for (let c = 0; c < CELLS * CELLS; c++) {
    const nearSize = sizes.near[c];
    const farSize = sizes.far[c];
    if (!nearSize && !farSize) continue;
    const box = nearSize && farSize ? union(nearSize.box, farSize.box) : (nearSize ?? farSize)!.box;
    cells.push({ cell: c, near: packed.get(`near${c}`) ?? null, far: packed.get(`far${c}`) ?? null, nearSize, farSize, box });
  }
  const refs = new Float32Array(buildings.length * 3);
  const cellOf = new Uint8Array(buildings.length);
  buildings.forEach((b, i) => {
    refs.set([b.refX, Number.isFinite(b.baseY) ? b.baseY : 0, b.refZ], i * 3);
    cellOf[i] = b.cell;
  });
  return { key: chunk.key, cells, refs, cellOf };
}

/** The buffers of a packed chunk, to hand over to another thread without copying. */
export function packedBuffers(p: PackedChunk): ArrayBuffer[] {
  const out: ArrayBuffer[] = [p.refs.buffer as ArrayBuffer, p.cellOf.buffer as ArrayBuffer];
  for (const c of p.cells) {
    for (const l of [c.near, c.far]) {
      if (l) out.push(l.position.buffer as ArrayBuffer, l.normal.buffer as ArrayBuffer, l.info.buffer as ArrayBuffer,
        l.ref.buffer as ArrayBuffer, l.eave.buffer as ArrayBuffer, l.index.buffer as ArrayBuffer);
    }
  }
  return out;
}
