/**
 * Bakes the 3D buildings (npm run bake:buildings) from the LoD2 CityGML tiles in .cache/sources/lod2/
 * (npm run bake:sources), the baked terrain in public/data/terrain/ (npm run bake:pyramid), public/data/features.json
 * (npm run bake:features: stations and points of interest to highlight) and the building count of the frozen
 * OpenStreetMap extract (reported beside the baked count).
 *
 * Every building is read once (duplicates by gml:id are dropped), meshed at two levels of detail (buildings/mesh.ts)
 * and put into the level-2 tile (CHUNK_SIZE) holding its footprint centroid. Writes public/data/buildings/index.json,
 * public/data/buildings/{tx}_{tz}.bin and tools/bake/reports/buildings.json. A pure function of those inputs:
 * re-running gives byte-identical files.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { BUILDING_FLAG_BRIDGE, CHUNK_SIZE, levelSpacing, tileKey, type BuildingIndex, type MapFeatures } from '../../src/data/formats';
import { parseCityGml } from './buildings/citygml';
import { BRIDGE_FUNCTIONS, CLIFF_EXCESS_TRIGGER_M, CLIFF_KEEP_BELOW_TOP_GROUND_M, PLINTH_M, PLINTH_MAX, buildBuilding, distanceToRing, newTally, pointInRing, ringAreaUp, type BuiltBuilding, type DropReason, type MeshLod, type Terrain } from './buildings/mesh';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from './lib/dataDir';
import { extractChoice, readExtract } from './lib/osm';
import { FinestTerrain } from './lib/sampler';
import { LOGIC, MAP_BOX } from './lib/world';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const LOD2 = join(ROOT, '.cache/sources/lod2');
const MANIFEST = join(ROOT, 'tools/bake/sources/lod2.json');
/** Where the data is read and written: public/data with the report in tools/bake/reports, or, with
 *  GARMISCH_DATA_DIR=<dir>, <dir> and <dir>/../reports (lib/dataDir.ts, shared with the terrain bake). */
export { DATA_DIR };
export const REPORTS_DIR = TERRAIN_REPORTS_DIR;

export const ATTRIBUTION = '3D buildings: Bayerische Vermessungsverwaltung – www.geodaten.bayern.de, LoD2 Bayern, licence CC BY 4.0. '
  + 'Simplified and placed on the terrain for this map.';
/** Matches: a point inside a ground ring, else the nearest ground-ring edge within this distance. */
export const MATCH_RADIUS_M = 20;
/** Quantisation of building vertices (formats.ts): 1/32 m steps from the chunk corner minus this margin. */
const MARGIN = 384;
const Q = 32;
const COLS = (MAP_BOX.east - MAP_BOX.west) / CHUNK_SIZE;    // 16
const ROWS = (MAP_BOX.north - MAP_BOX.south) / CHUNK_SIZE;  // 20
const NEAR_BUDGET = 600;
/** Non-residential structures at least this tall are listed in the report (towers, stadium stands, the ski jump). */
const SPECIAL_MIN_HEIGHT_M = 15;

const round = (v: number, digits = 2): number => Number(v.toFixed(digits));
const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function log(msg: string): void {
  const rss = process.memoryUsage().rss / 2 ** 20;
  process.stdout.write(`[${(performance.now() / 1000).toFixed(1).padStart(6)} s, ${rss.toFixed(0).padStart(5)} MB] ${msg}\n`);
}

/** The level-2 tile (chunk) of a world point; points on the map's east / south edge belong to the last tile. */
export function chunkOf(x: number, z: number): { tx: number; tz: number } {
  return {
    tx: Math.min(COLS - 1, Math.floor((x + (COLS * CHUNK_SIZE) / 2) / CHUNK_SIZE)),
    tz: Math.min(ROWS - 1, Math.floor((z + (ROWS * CHUNK_SIZE) / 2) / CHUNK_SIZE)),
  };
}

export interface ChunkBuilding { gmlId: string; near: MeshLod; far: MeshLod; flags: number }

/** One chunk file as formats.ts describes it (buildings in the given order). */
export function encodeChunk(tx: number, tz: number, buildings: readonly ChunkBuilding[]): { bytes: Buffer; minY: number; maxY: number } {
  if (buildings.length > 0xffff) throw new Error(`chunk ${tileKey(tx, tz)}: ${buildings.length} buildings, more than 65535`);
  const x0 = -(COLS * CHUNK_SIZE) / 2 + tx * CHUNK_SIZE;
  const z0 = -(ROWS * CHUNK_SIZE) / 2 + tz * CHUNK_SIZE;
  let lo = Infinity;
  let hi = -Infinity;
  for (const b of buildings) {
    for (const lod of [b.near, b.far]) {
      for (let i = 1; i < lod.positions.length; i += 3) {
        lo = Math.min(lo, lod.positions[i]);
        hi = Math.max(hi, lod.positions[i]);
      }
    }
  }
  const y0 = Math.fround(lo);
  const count = (pick: (b: ChunkBuilding) => MeshLod) => {
    let v = 0;
    let i = 0;
    for (const b of buildings) { v += pick(b).parts.length; i += pick(b).indices.length; }
    return { v, i };
  };
  const nearN = count((b) => b.near);
  const farN = count((b) => b.far);
  const bytes = Buffer.alloc(36 + 12 * (nearN.v + farN.v) + 4 * (nearN.i + farN.i) + 8 * buildings.length);
  bytes.write('GBLD', 0, 'latin1');
  bytes.writeUInt16LE(1, 4);
  bytes.writeUInt16LE(buildings.length, 6);
  bytes.writeFloatLE(x0, 8);
  bytes.writeFloatLE(z0, 12);
  bytes.writeFloatLE(y0, 16);
  bytes.writeUInt32LE(nearN.v, 20);
  bytes.writeUInt32LE(nearN.i, 24);
  bytes.writeUInt32LE(farN.v, 28);
  bytes.writeUInt32LE(farN.i, 32);
  const key = tileKey(tx, tz);
  const q = (v: number, what: string): number => {
    const k = Math.round(v * Q);
    if (k < 0 || k > 0xffff) throw new Error(`chunk ${key}: ${what} ${v.toFixed(2)} m from the quantisation origin, outside 0..2048 m`);
    return k;
  };
  let o = 36;
  let qLo = Infinity;
  let qHi = -Infinity;
  for (const pick of [(b: ChunkBuilding) => b.near, (b: ChunkBuilding) => b.far]) {
    let base = 0;
    const indexStart: number[] = [];
    for (let bi = 0; bi < buildings.length; bi++) {
      const lod = pick(buildings[bi]);
      indexStart.push(base);
      for (let v = 0; v < lod.parts.length; v++) {
        const qy = q(lod.positions[3 * v + 1] - y0, 'height');
        bytes.writeUInt16LE(q(lod.positions[3 * v] - (x0 - MARGIN), 'x'), o);
        bytes.writeUInt16LE(qy, o + 2);
        bytes.writeUInt16LE(q(lod.positions[3 * v + 2] - (z0 - MARGIN), 'z'), o + 4);
        bytes.writeInt8(Math.round(lod.normals[3 * v] * 127), o + 6);
        bytes.writeInt8(Math.round(lod.normals[3 * v + 1] * 127), o + 7);
        bytes.writeInt8(Math.round(lod.normals[3 * v + 2] * 127), o + 8);
        bytes.writeUInt8(lod.parts[v], o + 9);
        bytes.writeUInt16LE(bi, o + 10);
        qLo = Math.min(qLo, y0 + qy / Q);
        qHi = Math.max(qHi, y0 + qy / Q);
        o += 12;
      }
      base += lod.parts.length;
    }
    for (let bi = 0; bi < buildings.length; bi++) {
      for (const i of pick(buildings[bi]).indices) {
        bytes.writeUInt32LE(indexStart[bi] + i, o);
        o += 4;
      }
    }
  }
  for (const b of buildings) {
    bytes.writeUInt16LE(b.flags, o);
    bytes.writeUInt16LE(0, o + 2);
    bytes.writeUInt32LE(crc32(Buffer.from(b.gmlId, 'utf8')), o + 4);
    o += 8;
  }
  if (o !== bytes.length) throw new Error(`chunk ${key}: wrote ${o} of ${bytes.length} bytes`);
  return { bytes, minY: Math.floor(qLo * 10) / 10, maxY: Math.ceil(qHi * 10) / 10 };
}

export interface MatchPoint { id: string; x: number; z: number }
export interface MatchTarget { footprint: readonly (readonly [number, number])[][] }

/** Each point matches the building whose ground ring holds it (the smallest such ring), else the building with the
 *  nearest ground-ring edge within MATCH_RADIUS_M; ties go to the earlier building. Returns point id -> building
 *  index; unmatched points are absent. */
export function matchFeatures(points: readonly MatchPoint[], buildings: readonly MatchTarget[]): Map<string, number> {
  const boxes = buildings.map((b) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const r of b.footprint) for (const [x, z] of r) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    return { x0, z0, x1, z1 };
  });
  const out = new Map<string, number>();
  for (const p of points) {
    let inside = -1;
    let insideArea = Infinity;
    let near = -1;
    let nearD = Infinity;
    buildings.forEach((b, i) => {
      const box = boxes[i];
      if (p.x < box.x0 - MATCH_RADIUS_M || p.x > box.x1 + MATCH_RADIUS_M || p.z < box.z0 - MATCH_RADIUS_M || p.z > box.z1 + MATCH_RADIUS_M) return;
      for (const r of b.footprint) {
        const ring = r as [number, number][];
        if (pointInRing(p.x, p.z, ring)) {
          const a = Math.abs(ringAreaUp(ring));
          if (a < insideArea) { inside = i; insideArea = a; }
        }
        const d = distanceToRing(p.x, p.z, ring);
        if (d < nearD) { near = i; nearD = d; }
      }
    });
    if (inside >= 0) out.set(p.id, inside);
    else if (near >= 0 && nearD <= MATCH_RADIUS_M) out.set(p.id, near);
  }
  return out;
}

/** Percentiles of a list, rounded. */
function spread(values: number[]): Record<string, number> {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b);
  const at = (q: number) => round(s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))], 2);
  return { n: s.length, min: at(0), p01: at(0.01), p10: at(0.1), p50: at(0.5), p90: at(0.9), p99: at(0.99), max: at(1) };
}

const triangles = (l: MeshLod): number => l.indices.length / 3;

interface Placed { b: BuiltBuilding; tx: number; tz: number; flags: number }

export async function main(): Promise<void> {
  if (!existsSync(join(DATA_DIR, 'terrain/index.json'))) throw new Error(`${join(DATA_DIR, 'terrain/index.json')} is missing: run npm run bake:pyramid first`);
  const featuresPath = join(DATA_DIR, 'features.json');
  if (!existsSync(featuresPath)) throw new Error(`${featuresPath} is missing: run npm run bake:features first`);
  const osmCount = readExtract('buildingCount', extractChoice().dir);
  const osmWays = Number(osmCount.elements[0]?.tags.ways);
  if (!Number.isSafeInteger(osmWays)) throw new Error('the buildingCount answer of the OpenStreetMap extract has no way count');
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { files: { name: string; size: number }[] };
  const files = manifest.files.map((f) => f.name).sort(cmp);
  for (const f of files) if (!existsSync(join(LOD2, f))) throw new Error(`${join(LOD2, f)} is missing: run npm run bake:sources first`);
  const finest = FinestTerrain.load(DATA_DIR);
  // Bilinear on the level-3 grid (2.5 m) in the detail areas and level 2 (5 m, every other level-3 line) elsewhere.
  const terrain: Terrain = {
    heightAt: (x, z) => finest.heightAt(x, z),
    grid: { x0: -(LOGIC.W * LOGIC.mPerPx) / 2, z0: -(LOGIC.H * LOGIC.mPerPx) / 2, step: levelSpacing(3) },
  };

  const tally = newTally();
  const dropped: Record<'duplicate' | DropReason, number> = {
    duplicate: 0, no_geometry: 0, outside_map: 0, buried: 0, no_roof: 0, no_walls: 0,
  };
  const buried: { gmlId: string; heightM: number; roofAboveTerrainM: number }[] = [];
  const otherDrops: string[] = [];   // gml ids dropped for no roof / no walls
  const seen = new Set<string>();
  const placed: Placed[] = [];
  let source = 0;
  let sourceBytes = 0;
  for (const [n, file] of files.entries()) {
    const path = join(LOD2, file);
    sourceBytes += statSync(path).size;
    let parsed;
    try {
      parsed = parseCityGml(readFileSync(path, 'utf8'));
    } catch (err) {
      throw new Error(`${file}: ${(err as Error).message}`);
    }
    for (const pb of parsed) {
      source++;
      if (seen.has(pb.gmlId)) { dropped.duplicate++; continue; }
      seen.add(pb.gmlId);
      const built = buildBuilding(pb, terrain, tally);
      if ('drop' in built) {
        dropped[built.drop]++;
        if (built.drop === 'buried') buried.push({ gmlId: pb.gmlId, heightM: round(built.heightM!, 2), roofAboveTerrainM: round(built.roofAboveTerrainM!, 2) });
        if (built.drop === 'no_roof' || built.drop === 'no_walls') otherDrops.push(`${pb.gmlId} ${built.drop}`);
        continue;
      }
      const { tx, tz } = chunkOf(built.centroid[0], built.centroid[1]);
      placed.push({ b: built, tx, tz, flags: (built.flatRoof ? 2 : 0) | (built.isBridge ? BUILDING_FLAG_BRIDGE : 0) });
    }
    if ((n + 1) % 10 === 0 || n === files.length - 1) log(`${n + 1}/${files.length} tiles, ${source} buildings read, ${placed.length} kept`);
  }

  // Chunk order: tz, then tx; inside a chunk by gml:id.
  placed.sort((a, b) => a.tz - b.tz || a.tx - b.tx || cmp(a.b.gmlId, b.b.gmlId));
  const chunkIndexOf = new Map<Placed, number>();
  {
    let key = '';
    let k = 0;
    for (const p of placed) {
      const pk = tileKey(p.tx, p.tz);
      if (pk !== key) { key = pk; k = 0; }
      chunkIndexOf.set(p, k++);
    }
  }

  // Highlights: stations and points of interest from features.json.
  const matches: BuildingIndex['matches'] = {};
  let featuresReport: unknown;
  {
    const features = JSON.parse(readFileSync(featuresPath, 'utf8')) as MapFeatures;
    const points = [
      ...features.stations.map((s) => ({ id: s.id, x: s.x, z: s.z, name: s.name, kind: 'station' })),
      ...features.pois.map((p) => ({ id: p.id, x: p.x, z: p.z, name: p.name, kind: p.kind })),
    ].sort((a, b) => cmp(a.id, b.id));
    const found = matchFeatures(points, placed.map((p) => p.b));
    for (const pt of points) {
      const i = found.get(pt.id);
      if (i === undefined) continue;
      const p = placed[i];
      p.flags |= 1;
      matches[pt.id] = { chunk: tileKey(p.tx, p.tz), index: chunkIndexOf.get(p)! };
    }
    const unmatched = points.filter((p) => !found.has(p.id) && (p.kind === 'station' || p.kind.endsWith('hut')))
      .map((p) => ({ id: p.id, name: p.name, kind: p.kind, x: round(p.x, 0), z: round(p.z, 0) }));
    featuresReport = { stations: features.stations.length, pois: features.pois.length, matched: found.size, unmatchedStationsAndHuts: unmatched };
  }

  // Write the chunks (the directory holds only this bake's files).
  const outDir = join(DATA_DIR, 'buildings');
  if (existsSync(outDir)) for (const f of readdirSync(outDir)) if (/^\d+_\d+\.bin$|^index\.json$/.test(f)) rmSync(join(outDir, f));
  mkdirSync(outDir, { recursive: true });
  const index: BuildingIndex = { format: 'garmisch-buildings-1', count: placed.length, chunks: [], matches: {} };
  const hashes: [string, string][] = [];
  const chunkSizes: { key: string; bytes: number; buildings: number; nearTriangles: number; nearVertices: number }[] = [];
  let overhang = 0;   // how far any vertex lies outside its chunk's square
  let totalBytes = 0;
  for (let s = 0; s < placed.length;) {
    let e = s;
    while (e < placed.length && placed[e].tx === placed[s].tx && placed[e].tz === placed[s].tz) e++;
    const group = placed.slice(s, e);
    const { tx, tz } = group[0];
    const key = tileKey(tx, tz);
    const { bytes, minY, maxY } = encodeChunk(tx, tz, group.map((p) => ({ gmlId: p.b.gmlId, near: p.b.near, far: p.b.far, flags: p.flags })));
    writeFileSync(join(outDir, `${key}.bin`), bytes);
    hashes.push([`buildings/${key}.bin`, sha256(bytes)]);
    totalBytes += bytes.length;
    chunkSizes.push({ key, bytes: bytes.length, buildings: group.length,
      nearTriangles: group.reduce((t, p) => t + triangles(p.b.near), 0), nearVertices: group.reduce((t, p) => t + p.b.near.parts.length, 0) });
    const [cx0, cz0] = [-(COLS * CHUNK_SIZE) / 2 + tx * CHUNK_SIZE, -(ROWS * CHUNK_SIZE) / 2 + tz * CHUNK_SIZE];
    for (const p of group) {
      for (const l of [p.b.near, p.b.far]) {
        for (let v = 0; v < l.positions.length; v += 3) {
          const [x, z] = [l.positions[v], l.positions[v + 2]];
          overhang = Math.max(overhang, cx0 - x, x - cx0 - CHUNK_SIZE, cz0 - z, z - cz0 - CHUNK_SIZE);
        }
      }
    }
    index.chunks.push({
      key, tx, tz, buildings: group.length,
      nearTriangles: group.reduce((t, p) => t + triangles(p.b.near), 0),
      farTriangles: group.reduce((t, p) => t + triangles(p.b.far), 0),
      minY, maxY,
    });
    s = e;
  }
  index.matches = Object.fromEntries(Object.entries(matches).sort((a, b) => cmp(a[0], b[0])));
  const indexText = `${JSON.stringify(index)}\n`;
  writeFileSync(join(outDir, 'index.json'), indexText);
  hashes.push(['buildings/index.json', sha256(indexText)]);
  totalBytes += Buffer.byteLength(indexText);

  // Report.
  const near = placed.map((p) => triangles(p.b.near));
  const far = placed.map((p) => triangles(p.b.far));
  const withGround = placed.filter((p) => p.b.hasGround);
  const bridges = placed.filter((p) => p.b.isBridge);
  const capped = placed.filter((p) => p.b.capped);
  const regular = placed.filter((p) => !p.b.isBridge && !p.b.capped && !p.b.cliffCut);
  const where = (p: Placed) => ({ gmlId: p.b.gmlId, chunk: tileKey(p.tx, p.tz), x: round(p.b.centroid[0], 0), z: round(p.b.centroid[1], 0) });
  const byId = (a: Placed, b: Placed) => cmp(a.b.gmlId, b.b.gmlId);
  const functions: Record<string, number> = {};
  for (const p of [...placed].sort((a, b) => cmp(a.b.function ?? '', b.b.function ?? ''))) functions[p.b.function ?? 'none'] = (functions[p.b.function ?? 'none'] ?? 0) + 1;
  const special = placed.filter((p) => !p.b.isBridge && p.b.function !== null && !p.b.function.startsWith('31001_') && p.b.heightM >= SPECIAL_MIN_HEIGHT_M);
  const worst = (score: (p: Placed) => number, unit: string) => placed.filter((p) => Number.isFinite(score(p)))
    .sort((a, b) => score(b) - score(a) || cmp(a.b.gmlId, b.b.gmlId)).slice(0, 20)
    .map((p) => ({ gmlId: p.b.gmlId, chunk: tileKey(p.tx, p.tz), x: round(p.b.centroid[0], 0), z: round(p.b.centroid[1], 0), [unit]: round(score(p), 2) }));
  const report = {
    format: 'garmisch-buildings-report-1',
    attribution: ATTRIBUTION,
    sources: {
      lod2: 'LoD2 Bayern CityGML 1.0, tiles of tools/bake/sources/lod2.json; urn:adv:crs:ETRS89_UTM32*DE_DHHN2016_NH read as EPSG:25832 with DHHN2016 heights',
      tiles: files.length, bytes: sourceBytes,
    },
    buildings: {
      source, baked: placed.length, dropped,
      withoutGroundPolygon: placed.length - withGround.length,
      withSeveralGroundPolygons: placed.filter((p) => p.b.groundPolygons > 1).length,
      flatRoofs: placed.filter((p) => p.flags & 2).length,
      buriedByHeight: {
        under2m: buried.filter((b) => b.heightM < 2).length,
        from2to4m: buried.filter((b) => b.heightM >= 2 && b.heightM < 4).length,
        over4m: buried.filter((b) => b.heightM >= 4).length,
      },
      buriedTallest: buried.sort((a, b) => b.heightM - a.heightM || cmp(a.gmlId, b.gmlId)).slice(0, 20),
      noRoofOrWalls: otherDrops.sort(cmp),
    },
    osmBuildingCount: { ways: osmWays, timestamp: osmCount.timestamp, bakedPerOsmWay: round(placed.length / osmWays, 2) },
    polygons: tally,
    groundContact: {
      note: 'm; sourceGround: LoD2 ground height minus terrain at each footprint vertex, per building its extremes (positive: the '
        + 'source would float, negative: sunk); bottomGap: wall foot minus the lowest terrain along the footprint edges after '
        + 'the plinth, per building its largest value (positive would be a visible gap; bridges, capped and cliff-cut buildings '
        + 'counted apart); plinthDepth: terrain minus wall foot at wall vertices, per building its largest value (bridges have none)',
      sourceGroundMax: spread(withGround.map((p) => p.b.sourceGap.max)),
      sourceGroundMin: spread(withGround.map((p) => p.b.sourceGap.min)),
      bottomGap: spread(regular.map((p) => p.b.bottomGapMax)),
      bottomGapOver0m: regular.filter((p) => p.b.bottomGapMax > 0).length,
      bottomGapOverMinus1m: regular.filter((p) => p.b.bottomGapMax > -PLINTH_M + 1e-9).length,
      bottomGapOver0mCapped: capped.filter((p) => p.b.bottomGapMax > 0).length,
      bottomGapOver0mCliffCut: placed.filter((p) => p.b.cliffCut && p.b.bottomGapMax > 0).length,
      bottomGapOver0mBridges: bridges.filter((p) => p.b.bottomGapMax > 0).length,
      plinthDepth: spread(placed.filter((p) => !p.b.isBridge).map((p) => p.b.plinthDepthMax)),
      worstFloatingSource: worst((p) => (p.b.hasGround ? p.b.sourceGap.max : -Infinity), 'aboveTerrainM'),
      worstSunkSource: worst((p) => (p.b.hasGround ? -p.b.sourceGap.min : -Infinity), 'belowTerrainM'),
      worstBottomGap: worst((p) => p.b.bottomGapMax, 'gapM'),
      deepestPlinth: worst((p) => (p.b.isBridge ? -Infinity : p.b.plinthDepthMax), 'depthM'),
    },
    cappedPlinths: {
      note: `the plinth stops PLINTH_MAX = ${PLINTH_MAX} m under the building's lowest LoD2 wall vertex and a bottom face (part 0, `
        + 'facing down) closes the building there, at both LODs; capDepthM: how much deeper the uncapped plinth would have gone',
      plinthMaxM: PLINTH_MAX, count: capped.length,
      buildings: [...capped].sort((a, b) => b.b.capDepthM - a.b.capDepthM || byId(a, b))
        .map((p) => ({ ...where(p), name: p.b.name, capDepthM: round(p.b.capDepthM, 2) })),
    },
    cliffEdgeExtrusions: {
      note: `excessM: the tallest wall visible above the terrain minus the building's own height (roof top − highest ground `
        + `along the footprint edges). Over CLIFF_EXCESS_TRIGGER_M = ${CLIFF_EXCESS_TRIGGER_M} m the body is cut `
        + `CLIFF_KEEP_BELOW_TOP_GROUND_M = ${CLIFF_KEEP_BELOW_TOP_GROUND_M} m under that highest ground and closed underneath there, `
        + 'at both LODs (only where every roof lies above the cut); over10m: every non-bridge building with more than 10 m, cut or not',
      triggerM: CLIFF_EXCESS_TRIGGER_M, keepBelowTopGroundM: CLIFF_KEEP_BELOW_TOP_GROUND_M,
      count: placed.filter((p) => p.b.cliffCut).length,
      cut: placed.filter((p) => p.b.cliffCut).sort(byId)
        .map((p) => ({ ...where(p), name: p.b.name, function: p.b.function, excessM: round(p.b.cliffExcessM, 1), cutY: round(p.b.baseY, 2) })),
      over10m: placed.filter((p) => !p.b.isBridge && p.b.cliffExcessM > 10).sort((a, b) => b.b.cliffExcessM - a.b.cliffExcessM || byId(a, b))
        .map((p) => ({ ...where(p), name: p.b.name, function: p.b.function, excessM: round(p.b.cliffExcessM, 1), cut: p.b.cliffCut })),
    },
    bridges: {
      note: `function ${[...BRIDGE_FUNCTIONS].join(', ')}: LoD2 geometry as modelled, no plinth, open underneath (far LOD from the `
        + 'lowest wall vertex); solidToFloor: modelled as a block 3 m or taller reaching within 1 m of the terrain at its middle',
      count: bridges.length,
      ids: bridges.map((p) => p.b.gmlId).sort(cmp),
      solidToFloor: bridges.filter((p) => p.b.solidBridge).sort(byId).map((p) => ({ ...where(p), heightM: round(p.b.heightM, 1) })),
    },
    specialStructures: {
      note: `function codes of the baked buildings; list: non-residential (not 31001_*) structures other than bridges, ${SPECIAL_MIN_HEIGHT_M} m `
        + 'or taller (roof top above the lowest wall vertex), and every building whose name says tower, stadium or ski jump; '
        + 'geometry as modelled',
      functions,
      skiJump: 'DEBY_LOD2_8302683', iceStadium: 'DEBY_LOD2_3298735',
      tall: [...special].sort(byId).map((p) => ({ ...where(p), function: p.b.function, name: p.b.name, heightM: round(p.b.heightM, 1) })),
      named: placed.filter((p) => p.b.name !== null && /stadion|schanze|turm/i.test(p.b.name)).sort(byId)
        .map((p) => ({ ...where(p), function: p.b.function, name: p.b.name, heightM: round(p.b.heightM, 1) })),
      churches: placed.filter((p) => p.b.function === '31001_3041').map((p) => p.b.gmlId).sort(cmp),
    },
    triangles: {
      near: near.reduce((a, b) => a + b, 0), far: far.reduce((a, b) => a + b, 0),
      nearPerBuilding: spread(near), farPerBuilding: spread(far),
      nearBudget: NEAR_BUDGET,
      nearOutliers: placed.filter((p) => triangles(p.b.near) > NEAR_BUDGET)
        .map((p) => ({ gmlId: p.b.gmlId, chunk: tileKey(p.tx, p.tz), index: chunkIndexOf.get(p)!, near: triangles(p.b.near) })),
    },
    size: {
      bytes: totalBytes, chunks: index.chunks.length,
      biggest: [...chunkSizes].sort((a, b) => b.bytes - a.bytes || cmp(a.key, b.key)).slice(0, 10),
      densest: [...chunkSizes].sort((a, b) => b.buildings - a.buildings || cmp(a.key, b.key)).slice(0, 5),
      mostNearTriangles: [...chunkSizes].sort((a, b) => b.nearTriangles - a.nearTriangles || cmp(a.key, b.key)).slice(0, 3),
      notesForTheApp: `chunk bounds for culling and LOD switching must grow by the overhang: buildings belong to the chunk of `
        + `their footprint centroid, and their vertices reach up to overhangM outside its ${CHUNK_SIZE} m square`,
      overhangM: round(overhang, 1),
    },
    features: featuresReport,
    sha256: Object.fromEntries(hashes.sort((a, b) => cmp(a[0], b[0]))),
  };
  mkdirSync(REPORTS_DIR, { recursive: true });
  writeFileSync(join(REPORTS_DIR, 'buildings.json'), `${JSON.stringify(report, null, 2)}\n`);
  log(`done: ${placed.length} of ${source} buildings baked in ${index.chunks.length} chunks, ${totalBytes} bytes; `
    + `dropped ${JSON.stringify(dropped)}; near ${report.triangles.near}, far ${report.triangles.far} triangles; `
    + `peak RSS ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MB`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
