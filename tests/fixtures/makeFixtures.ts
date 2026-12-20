/**
 * Writes a small but complete map in the exact Stage 2 formats (src/data/formats.ts), so the app is built and tested
 * before the real bake lands. Everything is analytic or seeded: two runs write byte-identical files.
 *
 * Settled where the contract leaves it open (the bake does the same):
 * - tree chunk header: x0, z0 = the chunk's north-west corner in world metres; y0 = the lowest trunk base in the chunk
 *   (as f32), which the quantised trunk heights qy are relative to;
 * - Piste.label is [x, y, z] in world metres;
 * - PisteSegment.outline repeats its first point at the end;
 * - the signed distance to a union of painted shapes is the largest of the shapes' signed distances;
 * - mask codes follow the real bake's rule (tools/bake/lib/sdf.ts) without its speckle clean-up, which the fixture's
 *   simple shapes do not need.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import type { CameraState } from '../../src/camera/mapCamera';
import {
  CABLE_SAG, CHUNK_SIZE, INFRA_KINDS, MASK_LEVELS, MASK_SAMPLES, SDF_UNIT, SDF_ZERO, TERRAIN_LEVELS, TILE_CELLS, TILE_SAMPLES,
  levelSpacing, maskInfraKind, maskSnowId, paintThresholdM, paintedAt, tileKey, tileSize,
  type Attribution, type BuildingIndex, type CarPark, type Difficulty, type Lift, type LiftType, type MapFeatures,
  type MapMeta, type NordicTrack, type PaintEntry, type PaintKind, type Peak, type Piste, type PisteSegment, type Place,
  type Poi, type Station, type Support, type TerrainIndex, type TerrainTileEntry, type TreeIndex, type WaterLabel,
} from '../../src/data/formats';
import { PAINT_ORDER, idReachM } from '../../tools/bake/lib/sdf';
import { mapTexturesFile } from '../../tools/bake/mapTextures';

/** The repository root. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const FIXTURE: {
  dir: '.cache/fixtures/map'; W: 512; H: 512; mPerPx: 10; originE: 655600; originN: 5258000;
  detail: { name: 'classic'; l2: [1, 1, 2, 2] }; tileCounts: [1, 4, 16, 16];
} = {
  dir: '.cache/fixtures/map', W: 512, H: 512, mPerPx: 10, originE: 655600, originN: 5258000,
  detail: { name: 'classic', l2: [1, 1, 2, 2] }, tileCounts: [1, 4, 16, 16],
};

/** The frozen sources of the fixture map's snow start: a short window cut from a real freeze (see its README). */
export const FIXTURE_SNOW_SOURCES = 'tests/fixtures/snow/start';

const DEG = Math.PI / 180;
/** The map spans ±HALF metres on both axes. */
const HALF = (FIXTURE.W * FIXTURE.mPerPx) / 2;
const SIZE = 2 * HALF;
const LAKE = { x: -1500, z: 1500, level: 1050, clampR: 260, flatR: 220, shoreR: 200 };

// ---------------------------------------------------------------------------------------------- terrain

/** The analytic terrain in metres. */
export function fixtureHeight(x: number, z: number): number {
  let h = 1100 + 700 * Math.exp(-((x - 800) ** 2 + (z + 600) ** 2) / 1e6) + 30 * Math.sin(x / 170) * Math.cos(z / 230);
  if (z >= -2000 && z <= 1500) h += 120 * Math.max(0, 1 - Math.abs(x + 1200) / 100);
  if (Math.hypot(x - LAKE.x, z - LAKE.z) < LAKE.clampR) h = Math.min(h, LAKE.level);
  return h;
}

/** Deterministic per-level offset, |·| ≤ 4 m, so two levels differ by at most 8 m. */
export function levelNoise(level: number, x: number, z: number): number {
  return 4 * Math.sin(x / 61 + 1.3 * level + 0.4) * Math.sin(z / 47 - 2.1 * level + 1.1);
}

/** Level L's height: the terrain plus the level's noise, with the lake flat at its level. */
function levelHeight(level: number, x: number, z: number): number {
  if (Math.hypot(x - LAKE.x, z - LAKE.z) < LAKE.flatR) return LAKE.level;
  return fixtureHeight(x, z) + levelNoise(level, x, z);
}

/** Metres to u16 decimetres, rounded half up. */
const toDm = (h: number) => Math.floor(h * 10 + 0.5);
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** One level's samples over the whole map plus one apron sample each side, in decimetres. */
class LevelGrid {
  readonly s: number;
  /** Cells across the map. */
  readonly n: number;
  private readonly stride: number;
  private readonly dm: Uint16Array;

  constructor(readonly level: number) {
    this.s = levelSpacing(level);
    this.n = SIZE / this.s;
    this.stride = this.n + 3;
    this.dm = new Uint16Array(this.stride * this.stride);
    for (let gr = -1; gr <= this.n + 1; gr++) {
      const z = -HALF + clamp(gr, 0, this.n) * this.s;
      for (let gc = -1; gc <= this.n + 1; gc++) {
        const x = -HALF + clamp(gc, 0, this.n) * this.s;
        this.dm[(gr + 1) * this.stride + gc + 1] = toDm(levelHeight(level, x, z));
      }
    }
  }

  /** Sample (gc, gr), gc, gr ∈ [−1, n + 1], in decimetres. */
  at(gc: number, gr: number): number {
    return this.dm[(gr + 1) * this.stride + gc + 1];
  }

  /** Bilinear height in metres. */
  heightAt(x: number, z: number): number {
    const gx = clamp((x + HALF) / this.s, 0, this.n);
    const gz = clamp((z + HALF) / this.s, 0, this.n);
    const c = Math.min(Math.floor(gx), this.n - 1);
    const r = Math.min(Math.floor(gz), this.n - 1);
    const fx = gx - c;
    const fz = gz - r;
    const top = this.at(c, r) * (1 - fx) + this.at(c + 1, r) * fx;
    const bottom = this.at(c, r + 1) * (1 - fx) + this.at(c + 1, r + 1) * fx;
    return (top * (1 - fz) + bottom * fz) / 10;
  }
}

function inDetailArea(x: number, z: number): boolean {
  const [tx0, tz0, tx1, tz1] = FIXTURE.detail.l2;
  const tx = Math.floor((x + HALF) / tileSize(2));
  const tz = Math.floor((z + HALF) / tileSize(2));
  return tx >= tx0 && tx <= tx1 && tz >= tz0 && tz <= tz1;
}

// ---------------------------------------------------------------------------------------------- geometry helpers

type P2 = [number, number];
type P3 = [number, number, number];

/** Seeded uniform random numbers in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const r1 = (v: number) => Math.round(v * 10) / 10;

function segmentDistance(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz;
  const t = len2 > 0 ? clamp(((px - ax) * dx + (pz - az) * dz) / len2, 0, 1) : 0;
  return Math.hypot(px - (ax + t * dx), pz - (az + t * dz));
}

function polylineDistance(px: number, pz: number, line: P2[]): number {
  let d = Infinity;
  for (let i = 0; i + 1 < line.length; i++) d = Math.min(d, segmentDistance(px, pz, ...line[i], ...line[i + 1]));
  return d;
}

/** Signed distance to a closed ring (first point repeated at the end), positive inside. */
function polygonDistance(px: number, pz: number, ring: P2[]): number {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length - 1; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if ((zi > pz) !== (zj > pz) && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi) inside = !inside;
  }
  const d = polylineDistance(px, pz, ring);
  return inside ? d : -d;
}

/** The points of a polyline, each leg split into equal steps of at most `step` metres. */
function densify(points: P2[], step: number): P2[] {
  const out: P2[] = [points[0]];
  for (let i = 0; i + 1 < points.length; i++) {
    const [ax, az] = points[i];
    const [bx, bz] = points[i + 1];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / step));
    for (let k = 1; k <= n; k++) out.push([ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n]);
  }
  return out;
}

/** A closed ring, counter-clockwise seen from above (x east, z south), of a rectangle centred at (cx, cz). */
function rectRing(cx: number, cz: number, w: number, d: number): P2[] {
  const [x0, x1, z0, z1] = [cx - w / 2, cx + w / 2, cz - d / 2, cz + d / 2];
  return [[x0, z0], [x0, z1], [x1, z1], [x1, z0], [x0, z0]];
}

/** A closed ring, counter-clockwise seen from above, approximating a circle. */
function circleRing(cx: number, cz: number, r: number, n: number): P2[] {
  const ring: P2[] = [];
  for (let k = 0; k <= n; k++) {
    const a = ((k % n) / n) * 2 * Math.PI;
    ring.push([r1(cx + r * Math.cos(a)), r1(cz - r * Math.sin(a))]);
  }
  return ring;
}

function length3(line: number[]): number {
  let l = 0;
  for (let i = 3; i < line.length; i += 3) l += Math.hypot(line[i] - line[i - 3], line[i + 1] - line[i - 2], line[i + 2] - line[i - 1]);
  return l;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(text: string): number {
  let c = 0xffffffff;
  for (const b of Buffer.from(text, 'utf8')) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------------------------- the map

/** Ground under everything baked: bilinear in level 3 inside the detail area, else level 2. */
class Finest {
  constructor(private readonly l2: LevelGrid, private readonly l3: LevelGrid) {}
  heightAt(x: number, z: number): number {
    return (inDetailArea(x, z) ? this.l3 : this.l2).heightAt(x, z);
  }
  /** Slope in degrees over ±1 sample of the level used at (x, z). */
  slopeDeg(x: number, z: number): number {
    const g = inDetailArea(x, z) ? this.l3 : this.l2;
    const gx = (g.heightAt(x + g.s, z) - g.heightAt(x - g.s, z)) / (2 * g.s);
    const gz = (g.heightAt(x, z + g.s) - g.heightAt(x, z - g.s)) / (2 * g.s);
    return Math.atan(Math.hypot(gx, gz)) / DEG;
  }
}

/** The cross-country track's width (m): narrower than a 5 m mask pixel, so its pixel centres lie outside it. */
export const FIXTURE_NORDIC_WIDTH_M = 4;

/** An infrastructure shape: a ribbon (line, width in metres) or an area (closed ring), world metres. */
export interface FixtureInfrastructure { kind: Exclude<PaintKind, 'none' | 'piste' | 'nordic'>; line?: P2[]; width?: number; ring?: P2[] }
/**
 * The fixture's infrastructure paint. It has no paint entries (a mask stores only its kind) and is drawn under snow:
 * the minor road crosses the Fixture Kandahar at z = 1150; the river leaves the lake southwards to the map edge; a
 * street runs from the minor road to the car park (painted at level 2 only, formats.ts paintedAt).
 */
export const FIXTURE_INFRASTRUCTURE: readonly FixtureInfrastructure[] = [
  { kind: 'road_major', line: [[-2300, -HALF], [-2300, HALF]], width: 9 },
  { kind: 'road_minor', line: [[-600, 1150], [200, 1150]], width: 7 },
  { kind: 'railway', line: [[2300, -HALF], [2300, HALF]], width: 4 },
  { kind: 'lake', ring: circleRing(LAKE.x, LAKE.z, LAKE.shoreR, 64) },
  { kind: 'river', line: [[-1500, LAKE.z + LAKE.shoreR], [-1500, HALF]], width: 16 },
  { kind: 'parking', ring: rectRing(-300, 1350, 60, 40) },
  { kind: 'road_street', line: [[-300, 1150], [-300, 1340]], width: 5 },
];

/**
 * A painted shape. code: what its channel stores, for snow (piste, nordic) the paint id, for infrastructure the
 * INFRA_KINDS code; rank: its kind's place in PAINT_ORDER (on top first).
 */
interface Shape { kind: PaintKind; code: number; snow: boolean; rank: number; box: [number, number, number, number]; sd: (x: number, z: number) => number }

const isSnowKind = (kind: PaintKind) => kind === 'piste' || kind === 'nordic';
const codeOf = (kind: PaintKind, paintId: number) => (isSnowKind(kind) ? paintId : INFRA_KINDS.indexOf(kind));

/** paintId: the snow entry's index in MapFeatures.paint; unused for infrastructure. */
function lineShape(paintId: number, kind: PaintKind, line: P2[], width: number): Shape {
  const hw = width / 2;
  const xs = line.map((p) => p[0]);
  const zs = line.map((p) => p[1]);
  return { kind, code: codeOf(kind, paintId), snow: isSnowKind(kind), rank: PAINT_ORDER.indexOf(kind),
    box: [Math.min(...xs) - hw, Math.min(...zs) - hw, Math.max(...xs) + hw, Math.max(...zs) + hw],
    sd: (x, z) => hw - polylineDistance(x, z, line) };
}

function polygonShape(paintId: number, kind: PaintKind, ring: P2[]): Shape {
  const xs = ring.map((p) => p[0]);
  const zs = ring.map((p) => p[1]);
  return { kind, code: codeOf(kind, paintId), snow: isSnowKind(kind), rank: PAINT_ORDER.indexOf(kind),
    box: [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)], sd: (x, z) => polygonDistance(x, z, ring) };
}

interface House { gmlId: string; cx: number; cz: number; yaw: number; w: number; d: number; eave: number; ridge: number; highlighted: boolean }

/** A house's footprint corners and local frame: u across the ridge, v along it. */
function houseFrame(h: House) {
  const u: P2 = [Math.cos(h.yaw), Math.sin(h.yaw)];
  const v: P2 = [-Math.sin(h.yaw), Math.cos(h.yaw)];
  const at = (lu: number, lv: number): P2 => [h.cx + lu * u[0] + lv * v[0], h.cz + lu * u[1] + lv * v[1]];
  const local = (x: number, z: number): P2 => [(x - h.cx) * u[0] + (z - h.cz) * u[1], (x - h.cx) * v[0] + (z - h.cz) * v[1]];
  return { u, v, at, local };
}

interface MeshVertex { p: P3; n: P3; part: 0 | 1; building: number }
interface Mesh { vertices: MeshVertex[]; indices: number[] }

/** Adds a planar convex polygon as a fan, wound counter-clockwise seen from the side `outward` points to. */
function addFace(mesh: Mesh, pts: P3[], outward: P3, part: 0 | 1, building: number): void {
  const [a, b, c] = pts;
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  let n: P3 = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
  const ordered = n[0] * outward[0] + n[1] * outward[1] + n[2] * outward[2] >= 0 ? pts : [...pts].reverse();
  if (ordered !== pts) n = [-n[0], -n[1], -n[2]];
  const len = Math.hypot(...n);
  n = [n[0] / len, n[1] / len, n[2] / len];
  const base = mesh.vertices.length;
  for (const p of ordered) mesh.vertices.push({ p, n, part, building });
  for (let k = 1; k + 1 < ordered.length; k++) mesh.indices.push(base, base + k, base + k + 1);
}

/** Near (gable roof) and far (flat-topped block) meshes of a house. */
function addHouse(near: Mesh, far: Mesh, h: House, index: number, ground: Finest): { roofTop: number } {
  const f = houseFrame(h);
  const [hw, hd] = [h.w / 2, h.d / 2];
  const corners: P2[] = [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]];
  const gMin = Math.min(...corners.map(([lu, lv]) => ground.heightAt(...f.at(lu, lv))));
  const base = ground.heightAt(h.cx, h.cz);
  const bottom = gMin - 1;
  const eaveY = base + h.eave;
  const ridgeY = base + h.ridge;
  const p = (lu: number, lv: number, y: number): P3 => { const [x, z] = f.at(lu, lv); return [x, y, z]; };
  const dir = (du: number, dv: number, dy: number): P3 => [du * f.u[0] + dv * f.v[0], dy, du * f.u[1] + dv * f.v[1]];
  for (const s of [-1, 1]) {
    addFace(near, [p(s * hw, -hd, bottom), p(s * hw, hd, bottom), p(s * hw, hd, eaveY), p(s * hw, -hd, eaveY)], dir(s, 0, 0), 0, index);
    addFace(near, [p(-hw, s * hd, bottom), p(hw, s * hd, bottom), p(hw, s * hd, eaveY), p(0, s * hd, ridgeY), p(-hw, s * hd, eaveY)],
      dir(0, s, 0), 0, index);
    addFace(near, [p(s * hw, -hd, eaveY), p(s * hw, hd, eaveY), p(0, hd, ridgeY), p(0, -hd, ridgeY)], dir(s, 0, 1), 1, index);
  }
  const top = (eaveY + ridgeY) / 2;
  for (let k = 0; k < 4; k++) {
    const [a, b] = [corners[k], corners[(k + 1) % 4]];
    addFace(far, [p(a[0], a[1], bottom), p(b[0], b[1], bottom), p(b[0], b[1], top), p(a[0], a[1], top)],
      dir((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, 0), 0, index);
  }
  addFace(far, corners.map(([lu, lv]) => p(lu, lv, top)), [0, 1, 0], 1, index);
  return { roofTop: ridgeY };
}

function buildingChunkBytes(tx: number, tz: number, near: Mesh, far: Mesh, houses: House[]): { bytes: Buffer; minY: number; maxY: number } {
  const x0 = -HALF + tx * CHUNK_SIZE;
  const z0 = -HALF + tz * CHUNK_SIZE;
  const all = [...near.vertices, ...far.vertices];
  const y0 = Math.fround(Math.min(...all.map((v) => v.p[1])));
  const nv = near.vertices.length;
  const fv = far.vertices.length;
  const ni = near.indices.length;
  const fi = far.indices.length;
  const buf = Buffer.alloc(36 + 12 * (nv + fv) + 4 * (ni + fi) + 8 * houses.length);
  buf.write('GBLD', 0, 'latin1');
  buf.writeUInt16LE(1, 4);
  buf.writeUInt16LE(houses.length, 6);
  buf.writeFloatLE(x0, 8);
  buf.writeFloatLE(z0, 12);
  buf.writeFloatLE(y0, 16);
  buf.writeUInt32LE(nv, 20);
  buf.writeUInt32LE(ni, 24);
  buf.writeUInt32LE(fv, 28);
  buf.writeUInt32LE(fi, 32);
  let o = 36;
  let minY = Infinity;
  let maxY = -Infinity;
  const q = (v: number) => { const k = Math.round(v * 32); if (k < 0 || k > 65535) throw new Error(`building vertex out of range: ${v}`); return k; };
  for (const mesh of [near, far]) {
    for (const v of mesh.vertices) {
      const qy = q(Math.max(0, v.p[1] - y0));
      buf.writeUInt16LE(q(v.p[0] - (x0 - 384)), o);
      buf.writeUInt16LE(qy, o + 2);
      buf.writeUInt16LE(q(v.p[2] - (z0 - 384)), o + 4);
      buf.writeInt8(Math.round(v.n[0] * 127), o + 6);
      buf.writeInt8(Math.round(v.n[1] * 127), o + 7);
      buf.writeInt8(Math.round(v.n[2] * 127), o + 8);
      buf.writeUInt8(v.part, o + 9);
      buf.writeUInt16LE(v.building, o + 10);
      o += 12;
      minY = Math.min(minY, y0 + qy / 32);
      maxY = Math.max(maxY, y0 + qy / 32);
    }
    for (const i of mesh.indices) { buf.writeUInt32LE(i, o); o += 4; }
  }
  for (const h of houses) {
    buf.writeUInt16LE(h.highlighted ? 1 : 0, o);
    buf.writeUInt16LE(0, o + 2);
    buf.writeUInt32LE(crc32(h.gmlId), o + 4);
    o += 8;
  }
  return { bytes: buf, minY: Math.floor(minY * 10) / 10, maxY: Math.ceil(maxY * 10) / 10 };
}

/** Camera views of the fixture map's landmarks. */
export const FIXTURE_VIEWS: Record<'overview' | 'peak' | 'kandaharTop' | 'village', CameraState> = {
  overview: { tx: 0, tz: 0, distance: 7000, azimuth: 200 * DEG, tilt: 35 * DEG },
  peak: { tx: 800, tz: -600, distance: 1500, azimuth: 225 * DEG, tilt: 30 * DEG },
  kandaharTop: { tx: 600, tz: -287.5, distance: 700, azimuth: 212 * DEG, tilt: 25 * DEG },
  village: { tx: -1800, tz: -1800, distance: 800, azimuth: 160 * DEG, tilt: 35 * DEG },
};

const ATTRIBUTION: Attribution = { format: 'garmisch-attribution-1', lines: [
  { id: 'bvv', text: 'Terrain and 3D buildings: Bayerische Vermessungsverwaltung – www.geodaten.bayern.de, licence CC BY 4.0. '
    + 'Resampled, merged and simplified for this map.', url: 'https://www.geodaten.bayern.de' },
  { id: 'osm', text: 'Pistes, lifts, huts, forest, water and roads: © OpenStreetMap contributors, ODbL.',
    url: 'https://www.openstreetmap.org/copyright' },
  { id: 'copernicus', text: 'Terrain outside Bavaria produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence '
    + 'and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.',
  url: 'https://spacedata.copernicus.eu' },
] };

/** Line widths by difficulty (Plan 2A Task 6). */
const WIDTH: Record<Difficulty, number> = { novice: 35, easy: 35, intermediate: 30, advanced: 25, expert: 25, freeride: 15, unknown: 25 };
/** Heights above ground of pylons and stations (Plan 2A Task 6). */
const PYLON_HEIGHT: Partial<Record<LiftType, number>> = { gondola: 18, chair_lift: 11 };
const STATION_HEIGHT: Partial<Record<LiftType, number>> = { gondola: 8, chair_lift: 6 };

function buildFeatures(ground: Finest) {
  const pt3 = (x: number, z: number): P3 => { const [rx, rz] = [r1(x), r1(z)]; return [rx, r1(ground.heightAt(rx, rz)), rz]; };
  const line3 = (pts: P2[]): number[] => pts.flatMap(([x, z]) => pt3(x, z));
  const paint: PaintEntry[] = [{ kind: 'none', ref: null }];
  const shapes: Shape[] = [];

  // Piste segments, in downhill order.
  const segments: PisteSegment[] = [];
  const addLine = (pisteId: string, osmId: string, difficulty: Difficulty, pts: P2[]) => {
    const line = line3(densify(pts, 20));
    if (line[1] <= line[line.length - 2]) throw new Error(`${osmId} does not run downhill`);
    const paintId = paint.push({ kind: 'piste', ref: `seg:${segments.length}` }) - 1;
    shapes.push(lineShape(paintId, 'piste', pts, WIDTH[difficulty]));
    segments.push({ pisteId, osmId, difficulty, area: false, widthM: WIDTH[difficulty], line, outline: null, paintId, grooming: null, snowmaking: false });
  };
  const kandahar: P2[] = [[700, -450], [300, 200], [0, 800], [-250, 1300]];
  for (let i = 0; i < 3; i++) addLine('piste:fixture-kandahar', `w${101 + i}`, 'advanced', [kandahar[i], kandahar[i + 1]]);
  {
    const ring = rectRing(1200, 200, 300, 150);
    const corners = ring.slice(0, -1).map(([x, z]) => pt3(x, z));
    const highest = corners.reduce((a, b) => (b[1] > a[1] ? b : a));
    const lowest = corners.reduce((a, b) => (b[1] < a[1] ? b : a));
    const paintId = paint.push({ kind: 'piste', ref: `seg:${segments.length}` }) - 1;
    shapes.push(polygonShape(paintId, 'piste', ring));
    segments.push({ pisteId: 'piste:fixture-red-area', osmId: 'w104', difficulty: 'intermediate', area: true, widthM: WIDTH.intermediate,
      line: [...highest, ...pt3(1200, 200), ...lowest], outline: ring.flat(), paintId, grooming: null, snowmaking: false });
  }
  addLine('piste:fixture-blue', 'w105', 'easy', [[900, -300], [1500, 900]]);

  const piste = (id: string, name: string, difficulty: Difficulty, idx: number[]): Piste => {
    const lines = idx.map((i) => segments[i].line);
    const ys = lines.flatMap((l) => l.filter((_, k) => k % 3 === 1));
    const topY = Math.max(...ys);
    const bottomY = Math.min(...ys);
    const longest = lines.reduce((a, b) => (length3(b) > length3(a) ? b : a));
    let target = 0.4 * length3(longest);
    let label: P3 = [longest[0], longest[1], longest[2]];
    for (let k = 3; k < longest.length; k += 3) {
      const leg = Math.hypot(longest[k] - longest[k - 3], longest[k + 1] - longest[k - 2], longest[k + 2] - longest[k - 1]);
      if (target <= leg) {
        const t = target / leg;
        label = pt3(longest[k - 3] + t * (longest[k] - longest[k - 3]), longest[k - 1] + t * (longest[k + 2] - longest[k - 1]));
        break;
      }
      target -= leg;
    }
    return { id, name, ref: null, difficulty, segments: idx, lengthM: r1(lines.reduce((s, l) => s + length3(l), 0)),
      dropM: r1(topY - bottomY), topY, bottomY, label, groomed: true, snowmaking: false };
  };
  const pistes = [
    piste('piste:fixture-kandahar', 'Fixture Kandahar', 'advanced', [0, 1, 2]),
    piste('piste:fixture-red-area', 'Fixture Red Area', 'intermediate', [3]),
    piste('piste:fixture-blue', 'Fixture Blue', 'easy', [4]),
  ];

  const loipe: P2[] = [[-2200, -2000], [-200, -2000]];
  const nordicId = 'nordic:fixture-loipe';
  const nordicPaint = paint.push({ kind: 'nordic', ref: nordicId }) - 1;
  shapes.push(lineShape(nordicPaint, 'nordic', loipe, FIXTURE_NORDIC_WIDTH_M));
  const loipeLine = line3(densify(loipe, 20));
  const nordic: NordicTrack[] = [{ id: nordicId, name: 'Fixture Loipe', style: 'classic', lengthM: r1(length3(loipeLine)), line: loipeLine, paintId: nordicPaint }];

  // Infrastructure: no paint entries; the masks store its kind.
  for (const f of FIXTURE_INFRASTRUCTURE) shapes.push(f.ring ? polygonShape(0, f.kind, f.ring) : lineShape(0, f.kind, f.line!, f.width!));

  // Lifts.
  const stations: Station[] = [];
  const lifts: Lift[] = [];
  const addLift = (slug: string, name: string, type: LiftType, bottom: P2, top: P2, osmPylons: string[] | null, standInSpacing: number,
    extra: Pick<Lift, 'occupancy' | 'capacityPerHour' | 'durationMin'>) => {
    const id = `lift:${slug}`;
    const support = (x: number, z: number, kind: 'station' | 'pylon', osmId: string | null): Support => {
      const [rx, groundY, rz] = pt3(x, z);
      const above = kind === 'station' ? STATION_HEIGHT[type]! : PYLON_HEIGHT[type]!;
      return { x: rx, z: rz, groundY, topY: r1(groundY + above), kind, osmId };
    };
    const along = (t: number): P2 => [bottom[0] + t * (top[0] - bottom[0]), bottom[1] + t * (top[1] - bottom[1])];
    const span = Math.hypot(top[0] - bottom[0], top[1] - bottom[1]);
    const n = osmPylons ? osmPylons.length + 1 : Math.ceil(span / standInSpacing);
    const supports: Support[] = [support(...bottom, 'station', null)];
    for (let k = 1; k < n; k++) supports.push(support(...along(k / n), 'pylon', osmPylons ? osmPylons[k - 1] : null));
    supports.push(support(...top, 'station', null));
    // The ground under the OSM line: its nodes are the stations and the OSM pylons.
    const path = supports.filter((s) => s.kind === 'station' || s.osmId !== null).flatMap((s) => [s.x, s.groundY, s.z]);
    // Clearance: the sagging cable stays 2 m above the ground, except 20 m next to stations; otherwise a stand-in goes
    // in at the worst point, and the check repeats.
    for (;;) {
      let worst: { i: number; x: number; z: number; clearance: number } | null = null;
      for (let i = 0; i + 1 < supports.length; i++) {
        const [a, b] = [supports[i], supports[i + 1]];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        for (let d = 0; d <= len; d += 5) {
          if ((a.kind === 'station' && d < 20) || (b.kind === 'station' && len - d < 20)) continue;
          const t = d / len;
          const cable = a.topY + t * (b.topY - a.topY) - 4 * CABLE_SAG[type] * len * t * (1 - t);
          const x = a.x + t * (b.x - a.x);
          const z = a.z + t * (b.z - a.z);
          const clearance = cable - ground.heightAt(x, z);
          if (clearance < 2 && (!worst || clearance < worst.clearance)) worst = { i, x, z, clearance };
        }
      }
      if (!worst) break;
      supports.splice(worst.i + 1, 0, support(worst.x, worst.z, 'pylon', null));
    }
    const ends = [supports[0], supports[supports.length - 1]];
    const stationIds = ['bottom', 'top'].map((end, k) => {
      const s = ends[k];
      const sid = `station:${slug}-${end}`;
      stations.push({ id: sid, name: `${name} ${end} station`, x: s.x, y: s.groundY, z: s.z, liftIds: [id] });
      return sid;
    }) as [string, string];
    lifts.push({ id, name, ref: null, type, ...extra, path, supports, lengthM: r1(length3(path)), riseM: r1(ends[1].groundY - ends[0].groundY), stationIds });
  };
  addLift('fixture-gondola', 'Fixture Gondola', 'gondola', [-200, 1200], [760, -540], ['n311', 'n312', 'n313'], 150,
    { occupancy: 8, capacityPerHour: 2000, durationMin: 8 });
  addLift('fixture-chair', 'Fixture Chair', 'chair_lift', [300, 900], [850, 350], null, 120,
    { occupancy: 4, capacityPerHour: null, durationMin: null });

  const point = (x: number, z: number) => { const [rx, y, rz] = pt3(x, z); return { x: rx, y, z: rz }; };
  const pois: Poi[] = [
    { id: 'poi:fixture-hut', name: 'Fixture Hut', ...point(780, -500), ele: null, kind: 'alpine_hut' },
    { id: 'poi:fixture-restaurant', name: 'Fixture Restaurant', ...point(-160, 1160), ele: null, kind: 'restaurant' },
  ];
  const peaks: Peak[] = [
    { id: 'peak:fixture-peak', name: 'Fixture Peak', ...point(800, -600), ele: 1800, rank: 1 },
    { id: 'peak:fixture-ridge', name: 'Fixture Ridge', ...point(-1200, 0), ele: null, rank: 2 },
  ];
  const places: Place[] = [{ id: 'place:fixture-village', name: 'Fixture Village', kind: 'village', ...point(-1800, -1800) }];
  const parkingAt = point(-300, 1350);
  const carParks: CarPark[] = [{ id: 'parking:fixture-parking', name: 'Fixture Parking', ...parkingAt, capacity: 150,
    nearLiftIds: lifts.filter((l) => stations.some((s) => l.stationIds.includes(s.id)
      && Math.hypot(s.x - parkingAt.x, s.z - parkingAt.z) <= 300)).map((l) => l.id) }];
  const waters: WaterLabel[] = [{ id: 'water:fixture-lake', name: 'Fixture Lake', kind: 'lake', ...point(LAKE.x, LAKE.z), level: LAKE.level }];

  const features: MapFeatures = { format: 'garmisch-features-1', osmTimestamp: '2026-12-01T00:00:00Z', pistes, segments, nordic, lifts,
    stations, pois, peaks, places, carParks, waters, paint };
  return { features, shapes };
}

/**
 * Per level 0..2: the paint mask over the whole map plus one apron pixel each side, in the two-code layout of
 * formats.ts: [b0, b1, sdfSnow, sdfInfra], the snow code (paint id) in b0 and b1's low nibble, the infrastructure code
 * (INFRA_KINDS) in b1's high nibble. Each channel's code is set independently where a shape of the channel reaches the
 * pixel centre (idReachM): a shape the drawing rule paints there (paintThresholdM) first, then the kind on top
 * (PAINT_ORDER), then the deepest inside, then the lowest code.
 */
function paintMask(level: number, shapes: Shape[]): { n: number; bytes: Uint8Array } {
  const s = levelSpacing(level);
  const n = SIZE / s;
  const stride = n + 2;
  const count = stride * stride;
  const sdf = [new Float32Array(count).fill(-Infinity), new Float32Array(count).fill(-Infinity)];   // snow, infrastructure
  const bestKey = [new Uint8Array(count).fill(255), new Uint8Array(count).fill(255)];
  const bestDistance = [new Float32Array(count), new Float32Array(count)];
  const bestCode = [new Uint16Array(count), new Uint16Array(count)];
  const reach = SDF_UNIT * SDF_ZERO;            // distances saturate here
  for (const shape of shapes) {
    if (!paintedAt(shape.kind, s)) continue;      // streets: level 2 only, no code and no distance elsewhere
    const ch = shape.snow ? 0 : 1;
    const idReach = idReachM(shape.kind, s);
    const drawnAbove = paintThresholdM(shape.kind, s);
    const [bx0, bz0, bx1, bz1] = shape.box;
    const c0 = clamp(Math.floor((bx0 - reach + HALF) / s), -1, n);
    const c1 = clamp(Math.ceil((bx1 + reach + HALF) / s), -1, n);
    const r0 = clamp(Math.floor((bz0 - reach + HALF) / s), -1, n);
    const r1_ = clamp(Math.ceil((bz1 + reach + HALF) / s), -1, n);
    for (let r = r0; r <= r1_; r++) {
      const z = -HALF + (r + 0.5) * s;
      for (let c = c0; c <= c1; c++) {
        const x = -HALF + (c + 0.5) * s;
        const d = shape.sd(x, z);
        const k = (r + 1) * stride + c + 1;
        sdf[ch][k] = Math.max(sdf[ch][k], d);
        if (!(d > -idReach)) continue;
        const key = (d > drawnAbove ? 0 : PAINT_ORDER.length) + shape.rank;
        const better = key < bestKey[ch][k] || (key === bestKey[ch][k]
          && (d > bestDistance[ch][k] || (d === bestDistance[ch][k] && shape.code < bestCode[ch][k])));
        if (better) {
          bestKey[ch][k] = key;
          bestDistance[ch][k] = d;
          bestCode[ch][k] = shape.code;
        }
      }
    }
  }
  const byte = (d: number) => (d === -Infinity ? 0 : clamp(Math.round(d / SDF_UNIT) + SDF_ZERO, 0, 255));
  const bytes = new Uint8Array(count * 4);
  for (let k = 0; k < count; k++) {
    const snowCode = bestCode[0][k];
    if (snowCode > 0xfff) throw new Error(`fixture: snow code ${snowCode} does not fit 12 bits`);
    bytes[k * 4] = snowCode & 255;
    bytes[k * 4 + 1] = (snowCode >> 8) | (bestCode[1][k] << 4);
    bytes[k * 4 + 2] = byte(sdf[0][k]);
    bytes[k * 4 + 3] = byte(sdf[1][k]);
  }
  return { n, bytes };
}

/** Writes the fixture map into dir (default FIXTURE.dir under the repository root), replacing what was there. */
export function makeFixtureMap(dir: string = resolve(ROOT, FIXTURE.dir)): void {
  if (existsSync(dir) && readdirSync(dir).length > 0 && !existsSync(join(dir, 'map.json'))) {
    throw new Error(`${dir} is not empty and holds no map; refusing to replace it`);
  }
  rmSync(dir, { recursive: true, force: true });
  const write = (rel: string, data: string | Uint8Array) => {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  };

  // Terrain samples and the ground everything stands on.
  const grids = Array.from({ length: TERRAIN_LEVELS }, (_, level) => new LevelGrid(level));
  const ground = new Finest(grids[2], grids[3]);
  const { features, shapes } = buildFeatures(ground);
  const masks = Array.from({ length: MASK_LEVELS }, (_, level) => paintMask(level, shapes));

  // Terrain tiles and masks.
  const tiles: TerrainTileEntry[] = [];
  const grid: TerrainIndex['grid'] = [];
  let minDm = Infinity;
  let maxDm = -Infinity;
  for (let level = 0; level < TERRAIN_LEVELS; level++) {
    const g = grids[level];
    const cols = SIZE / tileSize(level);
    grid.push({ level, cols, rows: cols });
    for (let tz = 0; tz < cols; tz++) {
      for (let tx = 0; tx < cols; tx++) {
        if (level === 3) {
          const [ax0, az0, ax1, az1] = FIXTURE.detail.l2;
          const [px, pz] = [Math.floor(tx / 2), Math.floor(tz / 2)];
          if (px < ax0 || px > ax1 || pz < az0 || pz > az1) continue;
        }
        const samples = new Uint16Array(TILE_SAMPLES * TILE_SAMPLES);
        let lo = Infinity;
        let hi = -Infinity;
        for (let r = -1; r <= TILE_CELLS + 1; r++) {
          for (let c = -1; c <= TILE_CELLS + 1; c++) {
            const v = g.at(tx * TILE_CELLS + c, tz * TILE_CELLS + r);
            samples[(r + 1) * TILE_SAMPLES + c + 1] = v;
            if (c >= 0 && c <= TILE_CELLS && r >= 0 && r <= TILE_CELLS) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
          }
        }
        write(`terrain/${level}/${tileKey(tx, tz)}.bin`, new Uint8Array(samples.buffer));
        if (level >= 2) { minDm = Math.min(minDm, lo); maxDm = Math.max(maxDm, hi); }
        let hasMask: 0 | 1 = 0;
        if (level < MASK_LEVELS) {
          const m = masks[level];
          const stride = m.n + 2;
          const out = new Uint8Array(MASK_SAMPLES * MASK_SAMPLES * 4);
          for (let r = -1; r <= TILE_CELLS; r++) {
            const from = ((tz * TILE_CELLS + r + 1) * stride + tx * TILE_CELLS) * 4;
            out.set(m.bytes.subarray(from, from + MASK_SAMPLES * 4), (r + 1) * MASK_SAMPLES * 4);
          }
          for (let p = 0; p < out.length && !hasMask; p += 4) {
            if (maskSnowId(out[p], out[p + 1]) !== 0 || maskInfraKind(out[p + 1]) !== 0) hasMask = 1;
          }
          if (hasMask) write(`terrain/${level}/${tileKey(tx, tz)}.mask.zl`, deflateSync(out, { level: 9 }));
        }
        tiles.push([level, tx, tz, lo, hi, hasMask]);
      }
    }
  }
  const index: TerrainIndex = { format: 'garmisch-terrain-1', grid, tiles, detailAreas: [{ name: FIXTURE.detail.name, l2: [...FIXTURE.detail.l2] }] };
  write('terrain/index.json', JSON.stringify(index));

  // Logic grid: the mean of the bilinear level-2 surface over each 10 m cell (a tent filter around the cell centre sample).
  const { W, H, mPerPx } = FIXTURE;
  const logic = new Uint16Array(W * H);
  const l2 = grids[2];
  const tent = [0.25, 0.5, 0.25];
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const [gc, gr] = [2 * i + 1, 2 * j + 1];
      let sum = 0;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) sum += tent[a + 1] * tent[b + 1] * l2.at(gc + b, gr + a);
      logic[j * W + i] = Math.floor(sum + 0.5);
    }
  }
  write('terrain/logic.bin', new Uint8Array(logic.buffer));

  const meta: MapMeta = { format: 'garmisch-map-2', W, H, mPerPx, originE: FIXTURE.originE, originN: FIXTURE.originN, utmZone: 32,
    minElev: minDm / 10, maxElev: maxDm / 10, source: 'Analytic fixture terrain for tests' };
  write('map.json', JSON.stringify(meta));
  write('features.json', JSON.stringify(features));
  write('attribution.json', JSON.stringify(ATTRIBUTION));

  // Buildings: twelve village houses in chunk 0_0, the hut in chunk 2_1.
  const village: House[] = [];
  for (let j = 0; j < 3; j++) {
    for (let i = 0; i < 4; i++) {
      const k = j * 4 + i;
      village.push({ gmlId: `DEBY_FIXTURE_VILLAGE_${String(k + 1).padStart(2, '0')}`, cx: -1845 + 30 * i, cz: -1830 + 30 * j,
        yaw: ((i + j) % 2) * (Math.PI / 2) + 0.15 * ((k % 3) - 1), w: 10, d: 12, eave: 6, ridge: 9, highlighted: false });
    }
  }
  const hut: House = { gmlId: 'DEBY_FIXTURE_HUT', cx: 783, cz: -503, yaw: 0.3, w: 8, d: 10, eave: 5, ridge: 8, highlighted: true };
  const hutPoi = features.pois.find((p) => p.id === 'poi:fixture-hut')!;
  const [hu, hv] = houseFrame(hut).local(hutPoi.x, hutPoi.z);
  if (Math.abs(hu) > hut.w / 2 || Math.abs(hv) > hut.d / 2) throw new Error('the hut poi is not inside its building');
  const chunks: { tx: number; tz: number; houses: House[] }[] = [{ tx: 0, tz: 0, houses: village }, { tx: 2, tz: 1, houses: [hut] }];
  const buildingIndex: BuildingIndex = { format: 'garmisch-buildings-1', count: 0, chunks: [], matches: { 'poi:fixture-hut': { chunk: '2_1', index: 0 } } };
  for (const { tx, tz, houses } of chunks) {
    const near: Mesh = { vertices: [], indices: [] };
    const far: Mesh = { vertices: [], indices: [] };
    houses.forEach((h, k) => {
      const { roofTop } = addHouse(near, far, h, k, ground);
      if (roofTop < ground.heightAt(h.cx, h.cz) + 2) throw new Error(`${h.gmlId} is buried`);
      if (Math.floor((h.cx + HALF) / CHUNK_SIZE) !== tx || Math.floor((h.cz + HALF) / CHUNK_SIZE) !== tz) throw new Error(`${h.gmlId} is in the wrong chunk`);
    });
    const { bytes, minY, maxY } = buildingChunkBytes(tx, tz, near, far, houses);
    write(`buildings/${tileKey(tx, tz)}.bin`, bytes);
    buildingIndex.count += houses.length;
    buildingIndex.chunks.push({ key: tileKey(tx, tz), tx, tz, buildings: houses.length, nearTriangles: near.indices.length / 3,
      farTriangles: far.indices.length / 3, minY, maxY });
  }
  write('buildings/index.json', JSON.stringify(buildingIndex));

  // Trees and land cover: suitable ground is 1150–1600 m, under 35°, unpainted (level-2 mask: both codes 0 and both SDFs ≤ −2 m),
  // at least 3 m from a building, 12 m from a lift line and 6 m from a station.
  const houses = chunks.flatMap((c) => c.houses);
  const frames = houses.map(houseFrame);
  const liftLines = features.lifts.map((l) => l.supports.map((s): P2 => [s.x, s.z]));
  const mask2 = masks[2];
  const insideHouse = (x: number, z: number, grow: number) => houses.some((h, k) => {
    if (Math.abs(x - h.cx) > 20 || Math.abs(z - h.cz) > 20) return false;
    const [lu, lv] = frames[k].local(x, z);
    return Math.abs(lu) <= h.w / 2 + grow && Math.abs(lv) <= h.d / 2 + grow;
  });
  const sdfLimit = SDF_ZERO + Math.round(-2 / SDF_UNIT);
  const suitable = (x: number, z: number): boolean => {
    const y = ground.heightAt(x, z);
    if (y <= 1150 || y >= 1600) return false;
    const c = clamp(Math.floor((x + HALF) / 5), 0, mask2.n - 1);
    const r = clamp(Math.floor((z + HALF) / 5), 0, mask2.n - 1);
    const k = ((r + 1) * (mask2.n + 2) + c + 1) * 4;
    const px = mask2.bytes;
    if (maskSnowId(px[k], px[k + 1]) !== 0 || maskInfraKind(px[k + 1]) !== 0) return false;
    if (px[k + 2] > sdfLimit || px[k + 3] > sdfLimit) return false;
    if (ground.slopeDeg(x, z) >= 35) return false;
    if (insideHouse(x, z, 3)) return false;
    if (liftLines.some((line) => polylineDistance(x, z, line) < 12)) return false;
    if (features.stations.some((s) => Math.hypot(x - s.x, z - s.z) < 6)) return false;
    return true;
  };
  const landcover = new Uint8Array(W * H * 2);
  const built = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      let forest = 0;
      let covered = 0;
      for (let b = 0; b < 4; b++) {
        for (let a = 0; a < 4; a++) {
          const x = -HALF + i * mPerPx + (a + 0.5) * (mPerPx / 4);
          const z = -HALF + j * mPerPx + (b + 0.5) * (mPerPx / 4);
          if (suitable(x, z)) forest++;
          if (insideHouse(x, z, 0)) covered++;
        }
      }
      landcover[(j * W + i) * 2] = Math.round((255 * forest) / 16);
      built[j * W + i] = (255 * covered) / 16;
    }
  }
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      let sum = 0;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) sum += built[clamp(j + b, 0, H - 1) * W + clamp(i + a, 0, W - 1)];
      landcover[(j * W + i) * 2 + 1] = Math.round(sum / 9);
    }
  }
  write('landcover.zl', deflateSync(landcover, { level: 9 }));
  // The terrain's whole-map textures, as the bake writes them (tools/bake/mapTextures.ts).
  write('mapTextures.zl', mapTexturesFile(meta, logic, landcover));

  // Trees on a 15 m jittered grid, kept where the ground is suitable and the land cover holds forest.
  const rand = mulberry32(2026);
  const perChunk = new Map<string, { tx: number; tz: number; trees: { x: number; y: number; z: number; h: number; yaw: number }[] }>();
  const step = 15;
  const cells = Math.floor(SIZE / step);
  for (let gz = 0; gz < cells; gz++) {
    for (let gx = 0; gx < cells; gx++) {
      const x = -HALF + (gx + 0.5 + 0.7 * (rand() - 0.5)) * step;
      const z = -HALF + (gz + 0.5 + 0.7 * (rand() - 0.5)) * step;
      const h = Math.round(40 + 120 * rand());
      const yaw = Math.floor(256 * rand());
      const cell = Math.floor((z + HALF) / mPerPx) * W + Math.floor((x + HALF) / mPerPx);
      if (landcover[cell * 2] === 0 || !suitable(x, z)) continue;
      const tx = Math.floor((x + HALF) / CHUNK_SIZE);
      const tz = Math.floor((z + HALF) / CHUNK_SIZE);
      const key = tileKey(tx, tz);
      if (!perChunk.has(key)) perChunk.set(key, { tx, tz, trees: [] });
      perChunk.get(key)!.trees.push({ x, y: ground.heightAt(x, z) - 0.5, z, h, yaw });
    }
  }
  const treeIndex: TreeIndex = { format: 'garmisch-trees-1', total: 0, chunks: [] };
  for (const { tx, tz, trees } of [...perChunk.values()].sort((a, b) => a.tz - b.tz || a.tx - b.tx)) {
    const shuffle = mulberry32(tx * 1000 + tz);
    for (let i = trees.length - 1; i > 0; i--) {
      const k = Math.floor(shuffle() * (i + 1));
      [trees[i], trees[k]] = [trees[k], trees[i]];
    }
    const x0 = -HALF + tx * CHUNK_SIZE;
    const z0 = -HALF + tz * CHUNK_SIZE;
    const y0 = Math.fround(Math.min(...trees.map((t) => t.y)));
    const buf = Buffer.alloc(24 + 8 * trees.length);
    buf.write('GTRE', 0, 'latin1');
    buf.writeUInt16LE(1, 4);
    buf.writeUInt16LE(0, 6);
    buf.writeUInt32LE(trees.length, 8);
    buf.writeFloatLE(x0, 12);
    buf.writeFloatLE(z0, 16);
    buf.writeFloatLE(y0, 20);
    trees.forEach((t, i) => {
      const o = 24 + 8 * i;
      buf.writeUInt16LE(Math.round((t.x - x0) * 50), o);
      buf.writeUInt16LE(Math.round((t.z - z0) * 50), o + 2);
      buf.writeUInt16LE(Math.round(Math.max(0, t.y - y0) * 20), o + 4);
      buf.writeUInt8(t.h, o + 6);
      buf.writeUInt8(t.yaw, o + 7);
    });
    write(`trees/${tileKey(tx, tz)}.bin`, buf);
    treeIndex.total += trees.length;
    treeIndex.chunks.push([tx, tz, trees.length]);
  }
  write('trees/index.json', JSON.stringify(treeIndex));

  bakeFixtureSnow(dir);
}

/**
 * The snow start of the map in `dir` (into dir/snow), by the snow bake itself (tools/bake/snow.ts) from
 * FIXTURE_SNOW_SOURCES. The bake reads station files with the engine's parsers, which are asynchronous, so it runs as a
 * process of its own and this stays synchronous.
 */
function bakeFixtureSnow(dir: string): void {
  try {
    execFileSync(process.execPath, ['--import', 'tsx', 'tools/bake/snow.ts', 'bake', '--map', dir,
      '--sources', FIXTURE_SNOW_SOURCES, '--out', join(dir, 'snow')], { cwd: ROOT, stdio: 'pipe' });
  } catch (e) {
    const err = e as { stderr?: Buffer; message: string };
    throw new Error(`fixture snow bake failed: ${err.stderr?.toString().trim() || err.message}`);
  }
}

/** Hash of the generator's sources, the snow bake's code and the snow start's frozen sources: the fixture map is rebuilt when one changes. */
function sourceHash(): string {
  const hash = createHash('sha256');
  const snow = readdirSync(resolve(ROOT, 'src/snow')).filter((f) => f.endsWith('.ts')).sort().map((f) => `src/snow/${f}`);
  const frozen = readdirSync(resolve(ROOT, FIXTURE_SNOW_SOURCES)).sort().map((f) => `${FIXTURE_SNOW_SOURCES}/${f}`);
  // src/sky/sun.ts: solar.ts takes the sun's position from it. tools/bake/features/pistes.ts: the snow bake's isGroomed.
  // tools/bake/lib/sdf.ts: the masks' code rule (PAINT_ORDER, idReachM).
  // tools/bake/mapTextures.ts and what it reads: the whole-map textures (src/terrain/terrainMaterial.ts buildMapTextures).
  const code = ['tests/fixtures/makeFixtures.ts', 'src/data/formats.ts', 'src/data/load.ts', 'src/sky/sun.ts', 'tools/bake/snow.ts',
    'tools/bake/features/pistes.ts', 'tools/bake/lib/sdf.ts', 'tools/bake/mapTextures.ts', 'src/terrain/mapTextures.ts',
    'src/terrain/terrainMaterial.ts', 'src/geo/heightfield.ts'];
  for (const f of [...code, ...snow, ...frozen]) {
    hash.update(f).update(readFileSync(resolve(ROOT, f)));
  }
  return hash.digest('hex');
}

/** Writes the fixture map to FIXTURE.dir unless it is already there from the current generator. */
export function ensureFixtureMap(): void {
  const dir = resolve(ROOT, FIXTURE.dir);
  const stamp = `${dir}.stamp`;
  const hash = sourceHash();
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') === hash && existsSync(join(dir, 'map.json'))) return;
  const tmp = `${dir}.tmp-${process.pid}`;
  makeFixtureMap(tmp);
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  writeFileSync(stamp, hash);
}
