// The 3D buildings (npm run bake:buildings): the mesher and chunk writer on synthetic buildings, then the baked files in
// public/data/buildings/ (or GARMISCH_DATA_DIR's) against the contract in src/data/formats.ts and tools/bake/reports/buildings.json.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { BUILDING_FLAG_BRIDGE, CHUNK_SIZE, type BuildingIndex, type MapFeatures } from '../../src/data/formats';
import { DATA_DIR, LOD2, MATCH_RADIUS_M, REPORTS_DIR, chunkOf, encodeChunk, matchFeatures } from '../../tools/bake/buildings';
import { parseCityGml, type ParsedBuilding } from '../../tools/bake/buildings/citygml';
import { BRIDGE_FUNCTIONS, CLIFF_EXCESS_TRIGGER_M, CLIFF_KEEP_BELOW_TOP_GROUND_M, PLINTH_MAX, buildBuilding, drawnKind, lowestAlong, newellNormal, simplifyRing, trustedKind, type MeshLod } from '../../tools/bake/buildings/mesh';
import { extractChoice, readExtract } from '../../tools/bake/lib/osm';
import { FinestTerrain } from '../../tools/bake/lib/sampler';
import { ORIGIN } from '../../tools/bake/lib/world';

const DIR = join(DATA_DIR, 'buildings');
const REPORT = join(REPORTS_DIR, 'buildings.json');
const FEATURES = join(DATA_DIR, 'features.json');
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

// ------------------------------------------------------------------------------------------------ decoding

interface Lod { pos: Float64Array; n: Float64Array; part: Uint8Array; building: Uint16Array; index: Uint32Array }
interface Chunk { count: number; x0: number; z0: number; y0: number; near: Lod; far: Lod; flags: number[]; crc: number[];
  reserved: number[]; bytes: number; expectedBytes: number; magic: string; version: number }

function decodeLod(dv: DataView, o: number, nv: number, ni: number, x0: number, y0: number, z0: number): { lod: Lod; end: number } {
  const lod: Lod = { pos: new Float64Array(nv * 3), n: new Float64Array(nv * 3), part: new Uint8Array(nv),
    building: new Uint16Array(nv), index: new Uint32Array(ni) };
  for (let v = 0; v < nv; v++, o += 12) {
    lod.pos[3 * v] = x0 - 384 + dv.getUint16(o, true) / 32;
    lod.pos[3 * v + 1] = y0 + dv.getUint16(o + 2, true) / 32;
    lod.pos[3 * v + 2] = z0 - 384 + dv.getUint16(o + 4, true) / 32;
    for (let k = 0; k < 3; k++) lod.n[3 * v + k] = dv.getInt8(o + 6 + k) / 127;
    lod.part[v] = dv.getUint8(o + 9);
    lod.building[v] = dv.getUint16(o + 10, true);
  }
  for (let i = 0; i < ni; i++, o += 4) lod.index[i] = dv.getUint32(o, true);
  return { lod, end: o };
}

function decodeChunk(buf: Buffer): Chunk {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint16(6, true);
  const [x0, z0, y0] = [dv.getFloat32(8, true), dv.getFloat32(12, true), dv.getFloat32(16, true)];
  const [nv, ni, fv, fi] = [20, 24, 28, 32].map((o) => dv.getUint32(o, true));
  const expectedBytes = 36 + 12 * (nv + fv) + 4 * (ni + fi) + 8 * count;
  const chunk = { count, x0, z0, y0, bytes: buf.length, expectedBytes, magic: buf.toString('latin1', 0, 4), version: dv.getUint16(4, true) };
  if (expectedBytes !== buf.length) return { ...chunk, near: decodeLod(dv, 36, 0, 0, 0, 0, 0).lod, far: decodeLod(dv, 36, 0, 0, 0, 0, 0).lod, flags: [], crc: [], reserved: [] };
  const near = decodeLod(dv, 36, nv, ni, x0, y0, z0);
  const far = decodeLod(dv, near.end, fv, fi, x0, y0, z0);
  const flags: number[] = [];
  const crc: number[] = [];
  const reserved: number[] = [];
  for (let b = 0, o = far.end; b < count; b++, o += 8) {
    flags.push(dv.getUint16(o, true));
    reserved.push(dv.getUint16(o + 2, true));
    crc.push(dv.getUint32(o + 4, true));
  }
  return { ...chunk, near: near.lod, far: far.lod, flags, crc, reserved };
}

/** Per building of a chunk, its triangles (first index of each) at one LOD. */
function trianglesByBuilding(lod: Lod, count: number): number[][] {
  const out: number[][] = Array.from({ length: count }, () => []);
  for (let t = 0; t < lod.index.length; t += 3) out[lod.building[lod.index[t]]].push(t);
  return out;
}

// ------------------------------------------------------------------------------------------- synthetic

/** A UTM box house, w x d metres, ground at g, eaves at g + e, ridge at g + r along E; south-west corner E, N. */
function house(id: string, E: number, N: number, w: number, d: number, g: number, e: number, r: number, fn: string | null = null): ParsedBuilding {
  type P = [number, number, number];
  const p = (x: number, y: number, h: number): P => [E + x, N + y, h];
  return { gmlId: id, measuredHeight: r, function: fn, name: null, surfaces: [
    { kind: 'ground', rings: [[p(0, 0, g), p(0, d, g), p(w, d, g), p(w, 0, g)]] },
    { kind: 'roof', rings: [[p(0, 0, g + e), p(w, 0, g + e), p(w, d / 2, g + r), p(0, d / 2, g + r)]] },
    { kind: 'roof', rings: [[p(0, d / 2, g + r), p(w, d / 2, g + r), p(w, d, g + e), p(0, d, g + e)]] },
    { kind: 'wall', rings: [[p(0, 0, g), p(w, 0, g), p(w, 0, g + e), p(0, 0, g + e)]] },
    { kind: 'wall', rings: [[p(w, d, g), p(0, d, g), p(0, d, g + e), p(w, d, g + e)]] },
    { kind: 'wall', rings: [[p(w, 0, g), p(w, d, g), p(w, d, g + e), p(w, d / 2, g + r), p(w, 0, g + e)]] },
    // the west gable wound the wrong way round (facing into the house), as a few LoD2 walls are
    { kind: 'wall', rings: [[p(0, d, g + e), p(0, d / 2, g + r), p(0, 0, g + e), p(0, 0, g), p(0, d, g)]] },
  ] };
}

const BRIDGE = [...BRIDGE_FUNCTIONS][0];

const triNormal = (pos: ArrayLike<number>, a: number, b: number, c: number): [number, number, number] => {
  const u = [pos[3 * b] - pos[3 * a], pos[3 * b + 1] - pos[3 * a + 1], pos[3 * b + 2] - pos[3 * a + 2]];
  const v = [pos[3 * c] - pos[3 * a], pos[3 * c + 1] - pos[3 * a + 1], pos[3 * c + 2] - pos[3 * a + 2]];
  return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
};

describe('buildings: mesher and writer on synthetic input', () => {
  // Terrain rising 0.3 m per metre to the east, 700 m at E 656000.
  const slope = { heightAt: (x: number) => 700 + 0.3 * (x - (656000 - ORIGIN.E)) };

  test('a house on a slope: plinth, winding, far LOD', () => {
    const built = buildBuilding(house('H1', 656000, 5260000, 10, 8, 701, 6, 9), slope);
    if ('drop' in built) throw new Error(built.drop);
    expect(built.gMin).toBeCloseTo(700, 6);   // lowest terrain at the footprint corners: the west side
    for (const lod of [built.near, built.far]) {
      // Every wall vertex at a footprint corner is at gMin − 1 = 699 or deeper.
      for (const [x, z] of built.footprint[0]) {
        let low = Infinity;
        for (let v = 0; v < lod.parts.length; v++) {
          if (lod.parts[v] === 0 && Math.hypot(lod.positions[3 * v] - x, lod.positions[3 * v + 2] - z) < 1e-6) low = Math.min(low, lod.positions[3 * v + 1]);
        }
        expect(low).toBeCloseTo(699, 6);
      }
      // Counter-clockwise seen from outside: the geometric normal agrees with the vertex normal, walls point away from
      // the house's middle, roofs up.
      for (let t = 0; t < lod.indices.length; t += 3) {
        const [a, b, c] = [lod.indices[t], lod.indices[t + 1], lod.indices[t + 2]];
        const g = triNormal(lod.positions, a, b, c);
        expect(g[0] * lod.normals[3 * a] + g[1] * lod.normals[3 * a + 1] + g[2] * lod.normals[3 * a + 2]).toBeGreaterThan(0);
        if (lod.parts[a] === 1) expect(lod.normals[3 * a + 1]).toBeGreaterThan(0);
        else {
          const mx = (lod.positions[3 * a] + lod.positions[3 * b] + lod.positions[3 * c]) / 3 - built.centroid[0];
          const mz = (lod.positions[3 * a + 2] + lod.positions[3 * b + 2] + lod.positions[3 * c + 2]) / 3 - built.centroid[1];
          expect(mx * lod.normals[3 * a] + mz * lod.normals[3 * a + 2]).toBeGreaterThan(0);
        }
      }
    }
    expect(built.far.indices.length / 3).toBe(4 * 2 + 2);
    // Far top: area-weighted mean roof height, eaves 707, ridge 710 -> 708.5.
    const tops = built.far.positions.filter((_, i) => i % 3 === 1 && built.far.parts[(i - 1) / 3] === 1);
    expect(tops.every((y) => Math.abs(y - 708.5) < 1e-9)).toBe(true);
    expect(built.flatRoof).toBe(false);
  });

  /** Wall (part 0) vertices of a LOD whose normal is horizontal, their lowest y; down-facing (bottom face) triangles' area. */
  const wallLow = (lod: MeshLod) => {
    let low = Infinity;
    for (let v = 0; v < lod.parts.length; v++) if (lod.parts[v] === 0 && Math.abs(lod.normals[3 * v + 1]) < 0.5) low = Math.min(low, lod.positions[3 * v + 1]);
    return low;
  };
  const bottom = (lod: MeshLod) => {
    let area = 0;
    const ys = new Set<number>();
    for (let t = 0; t < lod.indices.length; t += 3) {
      const a = lod.indices[t];
      if (lod.normals[3 * a + 1] > -0.99) continue;
      expect(lod.parts[a]).toBe(0);
      const g = triNormal(lod.positions, a, lod.indices[t + 1], lod.indices[t + 2]);
      expect(g[1]).toBeLessThan(0);   // counter-clockwise seen from below
      area += Math.hypot(...g) / 2;
      for (let k = 0; k < 3; k++) ys.add(lod.positions[3 * lod.indices[t + k] + 1]);
    }
    return { area, ys: [...ys] };
  };

  test('walls follow the ground along their feet, not only at the corners', () => {
    // Flat at 700 but for a 0.8 m wide, 3 m deep ditch under the middle of the house: no corner sees it.
    const ditch = { heightAt: (x: number) => (Math.abs(x - (656005 - ORIGIN.E)) < 0.4 ? 697 : 700) };
    const built = buildBuilding(house('D1', 656000, 5260000, 10, 8, 700, 4, 7), ditch);
    if ('drop' in built) throw new Error(built.drop);
    expect(built.gMin).toBe(697);
    expect([built.capped, wallLow(built.near), wallLow(built.far)]).toEqual([false, 696, 696]);
  });

  test('lowest terrain along a wall foot, between the samples too', () => {
    // A kink on a grid line between two 1 m samples, and the bottom of a bilinear cell's (here quadratic) profile.
    const kink = { heightAt: (x: number) => 2 * Math.abs(x - 2.5), grid: { x0: 0, z0: 0, step: 2.5 } };
    expect(lowestAlong({ heightAt: kink.heightAt }, 0.2, 0, 4.2, 0)).toBeCloseTo(0.6, 9);
    expect(lowestAlong(kink, 0.2, 0, 4.2, 0)).toBeCloseTo(0, 9);
    const bowl = { heightAt: (x: number) => (x - 1) ** 2, grid: { x0: 0, z0: 0, step: 2.5 } };
    expect(lowestAlong({ heightAt: bowl.heightAt }, 0.3, 0, 2.3, 0)).toBeCloseTo(0.09, 9);
    expect(lowestAlong(bowl, 0.3, 0, 2.3, 0)).toBeCloseTo(0, 9);
    expect(lowestAlong(bowl, 0.3, 5, 0.3, 9)).toBeCloseTo(0.49, 9);   // along z: no x line crossed
  });

  test('plinths on a cliff stop PLINTH_MAX under the lowest wall and a bottom face closes the building', () => {
    // A house on a cliff edge: its west half over a 20 m drop.
    const cliff = { heightAt: (x: number) => (x < 656005 - ORIGIN.E ? 680 : 700) };
    const built = buildBuilding(house('C1', 656000, 5260000, 10, 8, 701, 6, 9), cliff);
    if ('drop' in built) throw new Error(built.drop);
    expect(PLINTH_MAX).toBe(6);
    expect([built.capped, built.footY, built.capDepthM]).toEqual([true, 701 - PLINTH_MAX, 701 - PLINTH_MAX - 679]);
    for (const lod of [built.near, built.far]) {
      expect(wallLow(lod)).toBe(695);
      const { area, ys } = bottom(lod);
      expect(area).toBeCloseTo(80, 6);
      expect(ys).toEqual([695]);
    }
    expect(built.far.indices.length / 3).toBeLessThanOrEqual(40);
    // The same house on the flat keeps its ordinary plinth and has no bottom.
    const flat = buildBuilding(house('C2', 656000, 5260000, 10, 8, 701, 6, 9), { heightAt: () => 700 });
    if ('drop' in flat) throw new Error(flat.drop);
    expect([flat.capped, bottom(flat.near).area, bottom(flat.far).area]).toEqual([false, 0, 0]);
  });

  /** A vertical UTM rectangle from (a) to (b) (metres east, north of E, N), bottom h0, top h1; it faces right of a → b. */
  const quad = (E: number, N: number, a: [number, number], b: [number, number], h0: number, h1: number): [number, number, number][] =>
    [[E + a[0], N + a[1], h0], [E + b[0], N + b[1], h0], [E + b[0], N + b[1], h1], [E + a[0], N + a[1], h1]];

  test('walls standing on a lower roof keep their LoD2 bottom', () => {
    // Two storeys on flat ground at 700: the lower one 10 x 8 m up to 703, the upper one set back to E 4..10 up to 706
    // (its south, east and north walls flush with the lower storey's, its west wall standing on the lower roof), a 0.9 m
    // parapet on the lower roof's west edge, and a 0.2 m² sliver of wall on the upper roof.
    const [E, N] = [656000, 5260000];
    const b: ParsedBuilding = { gmlId: 'U1', measuredHeight: 6, function: null, name: null, surfaces: [
      { kind: 'ground', rings: [[[E, N, 700], [E, N + 8, 700], [E + 10, N + 8, 700], [E + 10, N, 700]]] },
      { kind: 'wall', rings: [quad(E, N, [0, 0], [10, 0], 700, 703)] },
      { kind: 'wall', rings: [quad(E, N, [10, 0], [10, 8], 700, 703)] },
      { kind: 'wall', rings: [quad(E, N, [10, 8], [0, 8], 700, 703)] },
      { kind: 'wall', rings: [quad(E, N, [0, 8], [0, 0], 700, 703)] },
      { kind: 'wall', rings: [quad(E, N, [4, 0], [10, 0], 703, 706)] },
      { kind: 'wall', rings: [quad(E, N, [10, 0], [10, 8], 703, 706)] },
      { kind: 'wall', rings: [quad(E, N, [10, 8], [4, 8], 703, 706)] },
      { kind: 'wall', rings: [quad(E, N, [4, 8], [4, 0], 703, 706)] },
      { kind: 'wall', rings: [quad(E, N, [0, 8], [0, 0], 703, 703.9)] },
      { kind: 'wall', rings: [quad(E, N, [5, 4], [6, 4], 706, 706.2)] },
      { kind: 'roof', rings: [[[E, N, 703], [E + 4, N, 703], [E + 4, N + 8, 703], [E, N + 8, 703]]] },
      { kind: 'roof', rings: [[[E + 4, N, 706], [E + 10, N, 706], [E + 10, N + 8, 706], [E + 4, N + 8, 706]]] },
    ] };
    const built = buildBuilding(b, { heightAt: () => 700 });
    if ('drop' in built) throw new Error(built.drop);
    const lod = built.near;
    let lower = 0;
    let upper = 0;
    for (let t = 0; t < lod.indices.length; t += 3) {
      const a = lod.indices[t];
      if (lod.parts[a] !== 0) continue;
      const ys = [0, 1, 2].map((k) => lod.positions[3 * lod.indices[t + k] + 1]);
      const [lo, hi] = [Math.min(...ys), Math.max(...ys)];
      expect(hi).toBeLessThanOrEqual(706 + 1e-9);   // the sliver is gone
      if (hi > 703 + 1e-9) { upper++; expect(lo).toBeGreaterThanOrEqual(703 - 1e-9); } else { lower++; expect(lo).toBeCloseTo(699, 9); }
    }
    expect([lower, upper]).toEqual([8, 10]);   // 4 lower walls, 4 upper walls and the parapet, 2 triangles each
  });

  test('a cliff-edge extrusion is cut 10 m under its highest ground and closed there', () => {
    // LoD2 extrudes a 10 x 8 m house (eaves 709, ridge 712) from 650, the foot of the cliff under its west 3 m; the rest
    // stands on rock at 700. 62 m of west gable would show for a house 12 m tall.
    const cliff = { heightAt: (x: number) => (x < 656003 - ORIGIN.E ? 650 : 700) };
    const built = buildBuilding(house('K1', 656000, 5260000, 10, 8, 650, 59, 62), cliff);
    if ('drop' in built) throw new Error(built.drop);
    expect([CLIFF_EXCESS_TRIGGER_M, CLIFF_KEEP_BELOW_TOP_GROUND_M]).toEqual([20, 10]);
    expect(built.cliffExcessM).toBeCloseTo(62 - 12, 6);   // 62 m shown above the cliff's foot against 12 m
    expect([built.cliffCut, built.baseY]).toEqual([true, 690]);
    for (const lod of [built.near, built.far]) {
      expect(wallLow(lod)).toBe(690);
      const { area, ys } = bottom(lod);
      expect(area).toBeCloseTo(80, 6);
      expect(ys).toEqual([690]);
    }
    expect(built.far.indices.length / 3).toBeLessThanOrEqual(40);
    // A downhill house showing 15 m more wall than its own height is left alone: ground at 685, the uphill side at 700,
    // ridge 706.
    const hill = { heightAt: (x: number) => (x < 656003 - ORIGIN.E ? 685 : 700) };
    const plain = buildBuilding(house('K2', 656000, 5260000, 10, 8, 685, 18, 21), hill);
    if ('drop' in plain) throw new Error(plain.drop);
    expect(plain.cliffExcessM).toBeCloseTo(21 - 6, 6);
    expect([plain.cliffCut, wallLow(plain.near), bottom(plain.near).area]).toEqual([false, 684, 0]);
  });

  test('bridges keep their LoD2 geometry: no plinth, open underneath', () => {
    // A deck 11 m above the valley floor.
    const valley = { heightAt: () => 690 };
    const bridge = buildBuilding(house('BR1', 656000, 5260000, 10, 8, 701, 2, 3, BRIDGE), valley);
    if ('drop' in bridge) throw new Error(bridge.drop);
    expect([bridge.isBridge, bridge.capped, bridge.solidBridge]).toEqual([true, false, false]);
    expect([wallLow(bridge.near), wallLow(bridge.far), bottom(bridge.near).area, bottom(bridge.far).area]).toEqual([701, 701, 0, 0]);
    // A bridge modelled down to the valley floor is reported as such.
    const block = buildBuilding(house('BR2', 656000, 5260000, 10, 8, 690.5, 10, 11, BRIDGE), valley);
    if ('drop' in block) throw new Error(block.drop);
    expect(block.solidBridge).toBe(true);
  });

  test('buried, flat roofs, small polygons', () => {
    const flat = { heightAt: () => 700 };
    expect(buildBuilding(house('B1', 656000, 5260000, 10, 8, 698, 2, 3.9), flat)).toEqual({ drop: 'buried', roofAboveTerrainM: expect.closeTo(1.9, 6), heightM: expect.closeTo(3.9, 6) });
    const box = buildBuilding(house('F1', 656000, 5260000, 10, 8, 700, 4, 4), flat);
    if ('drop' in box) throw new Error(box.drop);
    expect(box.flatRoof).toBe(true);
    // A 0.4 m x 0.4 m roof polygon (0.16 m²) is dropped; a 0.6 m x 0.6 m one (0.36 m²) is kept.
    const tiny = (s: number): ParsedBuilding => {
      const b = house('S1', 656000, 5260000, 10, 8, 700, 4, 4);
      b.surfaces.push({ kind: 'roof', rings: [[[656020, 5260000, 705], [656020 + s, 5260000, 705], [656020 + s, 5260000 + s, 705], [656020, 5260000 + s, 705]]] });
      return b;
    };
    const roofTris = (b: ParsedBuilding) => {
      const r = buildBuilding(b, flat);
      if ('drop' in r) throw new Error(r.drop);
      return r.near.indices.filter((_, k) => k % 3 === 0).filter((i) => r.near.parts[i] === 1).length;
    };
    expect(roofTris(tiny(0.4))).toBe(4);
    expect(roofTris(tiny(0.6))).toBe(6);
  });

  test('footprint simplification', () => {
    const circle: [number, number][] = Array.from({ length: 40 }, (_, i) => [30 * Math.cos((2 * Math.PI * i) / 40), 30 * Math.sin((2 * Math.PI * i) / 40)]);
    const s = simplifyRing(circle);
    expect(s.length).toBeLessThanOrEqual(12);
    expect(s.length).toBeGreaterThanOrEqual(8);
    expect(s.every((p) => circle.includes(p))).toBe(true);
    const shed: [number, number][] = [[0, 0], [1.5, 0], [1.5, 1.2], [0.75, 1.21], [0, 1.2]];
    expect(simplifyRing(shed)).toHaveLength(4);
    const box: [number, number][] = [[0, 0], [10, 0], [10, 8], [0, 8]];
    expect(simplifyRing(box)).toEqual(box);
  });

  test('matching stations and huts to buildings', () => {
    const sq = (x: number, z: number, s: number): { footprint: [number, number][][] } => ({ footprint: [[[x, z], [x + s, z], [x + s, z + s], [x, z + s]]] });
    const buildings = [sq(0, 0, 10), sq(100, 0, 30), sq(105, 5, 5), sq(300, 0, 10)];
    const found = matchFeatures([
      { id: 'inside', x: 5, z: 5 },
      { id: 'inside-smallest', x: 107, z: 7 },       // in both building 1 and its small neighbour 2
      { id: 'near', x: 5, z: 10 + MATCH_RADIUS_M - 1 },
      { id: 'too-far', x: 5, z: 10 + MATCH_RADIUS_M + 1 },
      { id: 'nearest', x: 200, z: 5 },              // nearest edge 70 m away: no match
      { id: 'between', x: 289.5, z: 5 },             // 10.5 m from building 3, far from the others
    ], buildings);
    expect(Object.fromEntries(found)).toEqual({ inside: 0, 'inside-smallest': 2, near: 0, between: 3 });
  });

  test('chunk round trip', () => {
    const built = buildBuilding(house('DEBY_LOD2_1', 656000, 5260000, 10, 8, 701, 6, 9), slope);
    const built2 = buildBuilding(house('DEBY_LOD2_2', 655990, 5260000, 6, 6, 702, 3, 5), slope);
    if ('drop' in built || 'drop' in built2) throw new Error('dropped');
    const { tx, tz } = chunkOf(built.centroid[0], built.centroid[1]);
    const { bytes, minY, maxY } = encodeChunk(tx, tz, [
      { gmlId: 'DEBY_LOD2_1', near: built.near, far: built.far, flags: 3 },
      { gmlId: 'DEBY_LOD2_2', near: built2.near, far: built2.far, flags: 0 },
    ]);
    const c = decodeChunk(bytes);
    expect([c.magic, c.version, c.count, c.bytes]).toEqual(['GBLD', 1, 2, c.expectedBytes]);
    expect([c.x0, c.z0]).toEqual([-10240 + tx * CHUNK_SIZE, -12800 + tz * CHUNK_SIZE]);
    expect(c.flags).toEqual([3, 0]);
    expect(c.crc).toEqual([crc32(Buffer.from('DEBY_LOD2_1')), crc32(Buffer.from('DEBY_LOD2_2'))]);
    const check = (got: Lod, a: MeshLod, b: MeshLod) => {
      const n = a.parts.length;
      expect(got.part.length).toBe(n + b.parts.length);
      expect(got.index.length).toBe(a.indices.length + b.indices.length);
      for (let v = 0; v < got.part.length; v++) {
        const src = v < n ? a : b;
        const k = v < n ? v : v - n;
        expect(got.building[v]).toBe(v < n ? 0 : 1);
        expect(got.part[v]).toBe(src.parts[k]);
        for (let d = 0; d < 3; d++) {
          expect(Math.abs(got.pos[3 * v + d] - src.positions[3 * k + d])).toBeLessThanOrEqual(1 / 64 + 1e-4);
          expect(Math.abs(got.n[3 * v + d] - src.normals[3 * k + d])).toBeLessThanOrEqual(0.5 / 127 + 1e-9);
        }
      }
      for (let i = 0; i < a.indices.length; i++) expect(got.index[i]).toBe(a.indices[i]);
      for (let i = 0; i < b.indices.length; i++) expect(got.index[a.indices.length + i]).toBe(n + b.indices[i]);
    };
    check(c.near, built.near, built2.near);
    check(c.far, built.far, built2.far);
    expect(minY).toBeLessThanOrEqual(c.y0 + 0.1);
    expect(maxY).toBeGreaterThan(709);
  });
});

// ------------------------------------------------------------------------------------------- the bake

interface Report {
  attribution: string;
  buildings: { source: number; baked: number; dropped: Record<string, number> };
  osmBuildingCount: { ways: number; timestamp: string; bakedPerOsmWay: number } | 'pending';
  triangles: { nearOutliers: { gmlId: string; chunk: string; index: number; near: number }[] };
  bridges: { count: number; ids: string[] };
  cappedPlinths: { buildings: { gmlId: string }[] };
  cliffEdgeExtrusions: { count: number; cut: { gmlId: string; name: string | null }[]; over10m: { gmlId: string }[] };
  sha256: Record<string, string>;
}

function need(path: string): string {
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run bake:buildings first`);
  return path;
}

let cache: { index: BuildingIndex; report: Report; chunks: Map<string, Chunk> } | null = null;
function baked(): { index: BuildingIndex; report: Report; chunks: Map<string, Chunk> } {
  if (!cache) {
    const index = readJson<BuildingIndex>(need(join(DIR, 'index.json')));
    const report = readJson<Report>(need(REPORT));
    const chunks = new Map<string, Chunk>();
    for (const c of index.chunks) chunks.set(c.key, decodeChunk(readFileSync(need(join(DIR, `${c.key}.bin`)))));
    cache = { index, report, chunks };
  }
  return cache;
}

/** Calls fn(chunkKey, chunk, building, nearTriangles, farTriangles) for every baked building. */
function eachBuilding(fn: (key: string, c: Chunk, b: number, near: number[], far: number[]) => void): void {
  for (const [key, c] of baked().chunks) {
    const near = trianglesByBuilding(c.near, c.count);
    const far = trianglesByBuilding(c.far, c.count);
    for (let b = 0; b < c.count; b++) fn(key, c, b, near[b], far[b]);
  }
}

/** Far LOD footprint of a building: its top (part 1) vertices, x and z, in ring order (the writer keeps it). */
function farFootprint(c: Chunk, b: number): [number, number][] {
  const out: [number, number][] = [];
  for (let v = 0; v < c.far.part.length; v++) if (c.far.building[v] === b && c.far.part[v] === 1) out.push([c.far.pos[3 * v], c.far.pos[3 * v + 2]]);
  return out;
}

/** A building's wall triangles (part 0, not the closed underside) grouped by plane: the same stored normal and a plane
 *  offset within 5 cm, offsets taken from the building's first vertex (a stored normal is only good to 1/127). Per
 *  plane: its triangles (first index), its horizontal unit direction along the wall, its lowest vertex. */
interface WallPlane { tris: number[]; n: [number, number, number]; d: [number, number]; lowest: number }
function wallPlanes(lod: Lod, tris: number[]): WallPlane[] {
  const byNormal = new Map<string, { t: number; off: number }[]>();
  if (tris.length === 0) return [];
  const o = lod.index[tris[0]];
  const [ox, oy, oz] = [lod.pos[3 * o], lod.pos[3 * o + 1], lod.pos[3 * o + 2]];
  for (const t of tris) {
    const a = lod.index[t];
    if (lod.part[a] !== 0 || Math.abs(lod.n[3 * a + 1]) > 0.5) continue;
    const key = `${Math.round(lod.n[3 * a] * 127)},${Math.round(lod.n[3 * a + 1] * 127)},${Math.round(lod.n[3 * a + 2] * 127)}`;
    let off = 0;
    for (let k = 0; k < 3; k++) {
      const v = lod.index[t + k];
      off += ((lod.pos[3 * v] - ox) * lod.n[3 * a] + (lod.pos[3 * v + 1] - oy) * lod.n[3 * a + 1] + (lod.pos[3 * v + 2] - oz) * lod.n[3 * a + 2]) / 3;
    }
    if (!byNormal.has(key)) byNormal.set(key, []);
    byNormal.get(key)!.push({ t, off });
  }
  const out: WallPlane[] = [];
  for (const list of byNormal.values()) {
    list.sort((p, q) => p.off - q.off);
    let g: WallPlane | null = null;
    let lastOff = -Infinity;
    for (const { t, off } of list) {
      const a = lod.index[t];
      if (!g || off - lastOff > 0.05) {
        const [nx, ny, nz] = [lod.n[3 * a], lod.n[3 * a + 1], lod.n[3 * a + 2]];
        const h = Math.hypot(nx, nz);
        g = { tris: [], n: [nx, ny, nz], d: [-nz / h, nx / h], lowest: Infinity };
        out.push(g);
      }
      lastOff = off;
      g.tris.push(t);
      for (let k = 0; k < 3; k++) g.lowest = Math.min(g.lowest, lod.pos[3 * lod.index[t + k] + 1]);
    }
  }
  return out;
}

/** Columns along a wall plane, every `step` metres: per column a point at its foot (x, z) and the y intervals of the
 *  plane's triangles there. */
function planeColumns(lod: Lod, g: WallPlane, step: number, fn: (x: number, z: number, intervals: [number, number][]) => void): void {
  const sOf = (v: number) => lod.pos[3 * v] * g.d[0] + lod.pos[3 * v + 2] * g.d[1];
  let s0 = Infinity;
  let s1 = -Infinity;
  for (const t of g.tris) for (let k = 0; k < 3; k++) { const s = sOf(lod.index[t + k]); s0 = Math.min(s0, s); s1 = Math.max(s1, s); }
  for (let sv = s0 + step / 2; sv < s1; sv += step) {
    const intervals: [number, number][] = [];
    let x = NaN;
    let z = NaN;
    for (const t of g.tris) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let k = 0; k < 3; k++) {
        const p = lod.index[t + k];
        const q = lod.index[t + ((k + 1) % 3)];
        const [sa, sb] = [sOf(p), sOf(q)];
        if (Math.abs(sb - sa) < 1e-9) continue;
        const u = (sv - sa) / (sb - sa);
        if (u < 0 || u > 1) continue;
        const y = lod.pos[3 * p + 1] + u * (lod.pos[3 * q + 1] - lod.pos[3 * p + 1]);
        x = lod.pos[3 * p] + u * (lod.pos[3 * q] - lod.pos[3 * p]);
        z = lod.pos[3 * p + 2] + u * (lod.pos[3 * q + 2] - lod.pos[3 * p + 2]);
        lo = Math.min(lo, y);
        hi = Math.max(hi, y);
      }
      if (hi - lo > 1e-6) intervals.push([lo, hi]);
    }
    if (intervals.length > 0) fn(x, z, intervals);
  }
}

/** Overlap area of two triangles given in 2D (convex clipping of a by b); 0 for an overlap under 10 cm across. */
function triangleOverlap(a: [number, number][], b: [number, number][]): number {
  const area2 = (p: [number, number][]) => p.reduce((s, q, i) => { const r = p[(i + 1) % p.length]; return s + q[0] * r[1] - r[0] * q[1]; }, 0) / 2;
  const ccw = (p: [number, number][]) => (area2(p) < 0 ? [...p].reverse() : p);
  let poly = ccw(a);
  const clip = ccw(b);
  for (let i = 0; i < 3 && poly.length > 0; i++) {
    const [c, d] = [clip[i], clip[(i + 1) % 3]];
    const side = (p: [number, number]) => (d[0] - c[0]) * (p[1] - c[1]) - (d[1] - c[1]) * (p[0] - c[0]);
    const next: [number, number][] = [];
    poly.forEach((p, k) => {
      const q = poly[(k + 1) % poly.length];
      const [sp, sq] = [side(p), side(q)];
      if (sp >= 0) next.push(p);
      if ((sp >= 0) !== (sq >= 0)) { const t = sp / (sp - sq); next.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]); }
    });
    poly = next;
  }
  if (poly.length < 3) return 0;
  // A strip under 10 cm across is two walls' shared corner a few centimetres apart in LoD2, not two walls on one spot.
  const span = (k: 0 | 1) => Math.max(...poly.map((p) => p[k])) - Math.min(...poly.map((p) => p[k]));
  return span(0) < 0.1 || span(1) < 0.1 ? 0 : Math.abs(area2(poly));
}

/** Area centroid of a ring of [x, z]. */
function centroid(r: [number, number][]): [number, number] {
  let a = 0;
  let cx = 0;
  let cz = 0;
  for (let i = 0; i < r.length; i++) {
    const [px, pz] = r[i];
    const [qx, qz] = r[(i + 1) % r.length];
    const cr = px * qz - qx * pz;
    a += cr;
    cx += (px + qx) * cr;
    cz += (pz + qz) * cr;
  }
  return [cx / (3 * a), cz / (3 * a)];
}

describe('baked buildings', () => {
  test('every LoD2 building in the map is baked or dropped for a reason', () => {
    const { index, report } = baked();
    const dropped = Object.values(report.buildings.dropped).reduce((s, v) => s + v, 0);
    expect(Object.keys(report.buildings.dropped).sort()).toEqual(['buried', 'duplicate', 'no_geometry', 'no_roof', 'no_walls', 'outside_map']);
    expect(report.buildings.source).toBe(report.buildings.baked + dropped);
    expect(index.count).toBe(report.buildings.baked);
    expect(index.chunks.reduce((s, c) => s + c.buildings, 0)).toBe(index.count);
    expect(index.format).toBe('garmisch-buildings-1');
    expect(report.attribution).toMatch(/Bayerische Vermessungsverwaltung.*CC BY 4\.0/);
    // The towns are there: Garmisch-Partenkirchen and Farchant alone have well over 10 000 buildings.
    expect(index.count).toBeGreaterThan(15000);
  });

  test('files match the index', () => {
    const { index, report } = baked();
    const files = readdirSync(DIR).sort();
    expect(files).toEqual([...index.chunks.map((c) => `${c.key}.bin`), 'index.json'].sort());
    const keys = index.chunks.map((c) => [c.tz, c.tx]);
    expect(keys).toEqual([...keys].sort((a, b) => a[0] - b[0] || a[1] - b[1]));
    for (const e of index.chunks) {
      const c = baked().chunks.get(e.key)!;
      expect(e.key).toBe(`${e.tx}_${e.tz}`);
      expect([c.magic, c.version, c.bytes]).toEqual(['GBLD', 1, c.expectedBytes]);
      expect([c.count, c.near.index.length / 3, c.far.index.length / 3]).toEqual([e.buildings, e.nearTriangles, e.farTriangles]);
      expect([c.x0, c.z0]).toEqual([-10240 + e.tx * CHUNK_SIZE, -12800 + e.tz * CHUNK_SIZE]);
      expect(c.reserved.every((r) => r === 0)).toBe(true);
      expect(c.flags.every((f) => (f & ~(3 | BUILDING_FLAG_BRIDGE)) === 0)).toBe(true);
      expect(new Set(c.crc).size).toBe(c.count);
      for (const lod of [c.near, c.far]) {
        const nv = lod.part.length;
        expect(lod.index.every((i) => i < nv)).toBe(true);
        expect(lod.building.every((b) => b < c.count)).toBe(true);
      }
      let lo = Infinity;
      let hi = -Infinity;
      for (const lod of [c.near, c.far]) for (let v = 1; v < lod.pos.length; v += 3) { lo = Math.min(lo, lod.pos[v]); hi = Math.max(hi, lod.pos[v]); }
      expect(lo).toBeCloseTo(c.y0, 4);
      expect([e.minY, e.maxY]).toEqual([Math.floor(lo * 10) / 10, Math.ceil(hi * 10) / 10]);
    }
    for (const f of files) expect(createHash('sha256').update(readFileSync(join(DIR, f))).digest('hex')).toBe(report.sha256[`buildings/${f}`]);
  });

  test('bridges carry the bridge flag, and nothing else does', () => {
    const { report } = baked();
    const bridges = new Set(report.bridges.ids.map((id) => crc32(Buffer.from(id))));
    let flagged = 0;
    const wrong: string[] = [];
    eachBuilding((key, c, b) => {
      const isBridge = (c.flags[b] & BUILDING_FLAG_BRIDGE) !== 0;
      if (isBridge) flagged++;
      if (isBridge !== bridges.has(c.crc[b])) wrong.push(`${key}#${b}: flag ${isBridge}, bridge ${bridges.has(c.crc[b])}`);
    });
    expect(wrong).toEqual([]);
    expect([flagged, report.bridges.count]).toEqual([109, 109]);
  });

  test('walls and roofs', () => {
    const bad: string[] = [];
    let flipped = 0;
    let checked = 0;
    eachBuilding((key, c, b, near, far) => {
      for (const [name, lod, tris] of [['near', c.near, near], ['far', c.far, far]] as const) {
        let roof = 0;
        let wall = 0;
        for (const t of tris) {
          const [i, j, k] = [lod.index[t], lod.index[t + 1], lod.index[t + 2]];
          const part = lod.part[i];
          if (lod.part[j] !== part || lod.part[k] !== part || lod.building[j] !== b || lod.building[k] !== b) bad.push(`${key}#${b} ${name}: mixed triangle ${t}`);
          for (const v of [i, j, k]) {
            if (lod.part[v] > 1) bad.push(`${key}#${b} ${name}: part ${lod.part[v]}`);
            const len = Math.hypot(lod.n[3 * v], lod.n[3 * v + 1], lod.n[3 * v + 2]);
            if (Math.abs(len - 1) > 0.02) bad.push(`${key}#${b} ${name}: |n| ${len.toFixed(3)}`);
          }
          if (part === 1) {
            roof++;
            if (!(lod.n[3 * i + 1] > 0)) bad.push(`${key}#${b} ${name}: roof ny ${lod.n[3 * i + 1]}`);
          } else wall++;
          // Counter-clockwise seen from outside, wherever 1/32 m quantisation leaves the triangle a clear direction:
          // not on slivers (earcut's thin triangles along nearly straight edges) under 0.1 m across.
          const g = triNormal(lod.pos, i, j, k);
          const area = Math.hypot(g[0], g[1], g[2]) / 2;
          const longest = Math.max(...[[i, j], [j, k], [k, i]].map(([p, q]) =>
            Math.hypot(lod.pos[3 * p] - lod.pos[3 * q], lod.pos[3 * p + 1] - lod.pos[3 * q + 1], lod.pos[3 * p + 2] - lod.pos[3 * q + 2])));
          if ((2 * area) / longest >= 0.1) {
            checked++;
            if ((g[0] * lod.n[3 * i] + g[1] * lod.n[3 * i + 1] + g[2] * lod.n[3 * i + 2]) / (2 * area) < 0.5) flipped++;
          }
        }
        if (roof < 1 || wall < 3) bad.push(`${key}#${b} ${name}: ${roof} roof and ${wall} wall triangles`);
      }
    });
    expect(bad.slice(0, 20)).toEqual([]);
    expect(checked).toBeGreaterThan(100000);
    expect(flipped).toBe(0);
  });

  test('walls reach below the ground', () => {
    // Every metre along the walls' feet, ends included: 0.95 m or more under the terrain (one metre in the bake, less
    // 1/32 m quantisation and terrain changing between the bake's samples). Not bridges (function code, as modelled,
    // open underneath) and not the buildings whose plinth the report lists as capped (closed by a bottom face instead).
    const { report } = baked();
    const skip = new Set([...report.bridges.ids, ...report.cappedPlinths.buildings.map((b) => b.gmlId),
      ...report.cliffEdgeExtrusions.cut.map((b) => b.gmlId)].map((id) => crc32(Buffer.from(id))));
    expect(report.bridges.count).toBe(report.bridges.ids.length);
    const terrain = FinestTerrain.load(DATA_DIR);
    const bad: string[] = [];
    let corners = 0;
    let samples = 0;
    let skipped = 0;
    const along = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, what: string) => {
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az)));
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        const [x, y, z] = [ax + t * (bx - ax), ay + t * (by - ay), az + t * (bz - az)];
        samples++;
        const ground = terrain.heightAt(x, z);
        if (!(y <= ground - 0.95)) bad.push(`${what} at (${x.toFixed(1)}, ${z.toFixed(1)}): wall foot ${y.toFixed(2)}, ground ${ground.toFixed(2)}`);
      }
    };
    eachBuilding((key, c, b, near, far) => {
      if (skip.has(c.crc[b])) { skipped++; return; }
      const ring = farFootprint(c, b);
      // At the far footprint's corners, the lowest wall vertex of each LOD.
      for (const [x, z] of ring) {
        corners++;
        const ground = terrain.heightAt(x, z);
        for (const [name, lod, tris] of [['near', c.near, near], ['far', c.far, far]] as const) {
          let low = Infinity;
          for (const t of tris) {
            for (let k = 0; k < 3; k++) {
              const v = lod.index[t + k];
              if (lod.part[v] === 0 && Math.abs(lod.pos[3 * v] - x) < 0.05 && Math.abs(lod.pos[3 * v + 2] - z) < 0.05) low = Math.min(low, lod.pos[3 * v + 1]);
            }
          }
          if (!(low <= ground - 0.95)) bad.push(`${key}#${b} ${name} corner (${x.toFixed(1)}, ${z.toFixed(1)}): lowest wall ${low.toFixed(2)}, ground ${ground.toFixed(2)}`);
        }
      }
      // Far: the walls' foot along the ring's edges.
      let farFoot = Infinity;
      for (const t of far) for (let k = 0; k < 3; k++) { const v = c.far.index[t + k]; if (c.far.part[v] === 0) farFoot = Math.min(farFoot, c.far.pos[3 * v + 1]); }
      ring.forEach(([ax, az], i) => {
        const [bx, bz] = ring[(i + 1) % ring.length];
        along(ax, farFoot, az, bx, farFoot, bz, `${key}#${b} far`);
      });
      // Near: wall by wall (a plane of same-facing wall triangles), every wall that reaches the far foot, whether the
      // plinth took it there or LoD2 already goes deeper: every triangle edge joining two of its foot vertices (within
      // 0.35 m of that wall's lowest; the plinth's band is 0.3 m). Walls on a lower roof keep their LoD2 bottom and
      // are not walked.
      for (const g of wallPlanes(c.near, near)) {
        if (g.lowest > farFoot + 0.05) continue;
        const foot = (v: number) => c.near.pos[3 * v + 1] <= g.lowest + 0.35;
        for (const t of g.tris) {
          for (let k = 0; k < 3; k++) {
            const p = c.near.index[t + k];
            const q = c.near.index[t + ((k + 1) % 3)];
            if (foot(p) && foot(q)) {
              along(c.near.pos[3 * p], c.near.pos[3 * p + 1], c.near.pos[3 * p + 2], c.near.pos[3 * q], c.near.pos[3 * q + 1], c.near.pos[3 * q + 2], `${key}#${b} near`);
            }
          }
        }
      }
    });
    expect(skipped).toBe(report.bridges.count + report.cappedPlinths.buildings.length + report.cliffEdgeExtrusions.cut.length);
    expect(corners).toBeGreaterThan(4 * (baked().index.count - skipped));
    expect(samples).toBeGreaterThan(10 * corners);
    expect(bad.slice(0, 20)).toEqual([]);
  });

  test('no building shows more than its own height + 20 m of wall', () => {
    // Own height: roof top minus the highest terrain along the far footprint (every 0.5 m). Shown wall: per wall plane,
    // every metre, its top minus the higher of its bottom and the terrain. A cliff-edge extrusion is cut 10 m under
    // the highest ground, so what it shows stays within this.
    const terrain = FinestTerrain.load(DATA_DIR);
    const bad: string[] = [];
    let worst = -Infinity;
    eachBuilding((key, c, b, near) => {
      let roofTop = -Infinity;
      for (const t of near) for (let k = 0; k < 3; k++) { const v = c.near.index[t + k]; if (c.near.part[v] === 1) roofTop = Math.max(roofTop, c.near.pos[3 * v + 1]); }
      const ring = farFootprint(c, b);
      let gMax = -Infinity;
      ring.forEach(([ax, az], i) => {
        const [bx, bz] = ring[(i + 1) % ring.length];
        const n = Math.max(1, Math.ceil(2 * Math.hypot(bx - ax, bz - az)));
        for (let k = 0; k <= n; k++) gMax = Math.max(gMax, terrain.heightAt(ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n));
      });
      let shown = 0;
      for (const g of wallPlanes(c.near, near)) {
        planeColumns(c.near, g, 1, (x, z, iv) => {
          if (iv.length === 0) return;
          const lo = Math.min(...iv.map((i) => i[0]));
          const hi = Math.max(...iv.map((i) => i[1]));
          shown = Math.max(shown, hi - Math.max(lo, terrain.heightAt(x, z)));
        });
      }
      const excess = shown - (roofTop - gMax);
      worst = Math.max(worst, excess);
      if (excess > 20) bad.push(`${key}#${b}: ${shown.toFixed(1)} m of wall shown, own height ${(roofTop - gMax).toFixed(1)} m`);
    });
    expect(bad).toEqual([]);
    expect(worst).toBeGreaterThan(5);   // the measure sees the hillside houses' downhill façades
  });

  test('no coplanar overlapping walls', () => {
    // Same-facing wall triangles in one plane (every vertex of one within 5 cm of the other's plane) that cover the same
    // spot flicker. Their overlap, summed per building: the four buildings the first plinth gave such overlaps are named,
    // and none may have more than 0.5 m².
    const named = new Map(['DEBY_LOD2_3243275', 'DEBY_LOD2_3420297', 'DEBY_LOD2_107584923', 'DEBY_LOD2_3465548'].map((id) => [crc32(Buffer.from(id)), id]));
    const found = new Map<string, number>();
    const bad: string[] = [];
    eachBuilding((key, c, b, near) => {
      const lod = c.near;
      // Not earcut's slivers (under 0.1 m across), which 1/32 m quantisation can turn over onto a neighbour, as in the
      // 'walls and roofs' winding check.
      const slim = (t: number) => {
        const g = triNormal(lod.pos, lod.index[t], lod.index[t + 1], lod.index[t + 2]);
        const longest = Math.max(...[[0, 1], [1, 2], [2, 0]].map(([p, q]) => {
          const [a, b2] = [lod.index[t + p], lod.index[t + q]];
          return Math.hypot(lod.pos[3 * a] - lod.pos[3 * b2], lod.pos[3 * a + 1] - lod.pos[3 * b2 + 1], lod.pos[3 * a + 2] - lod.pos[3 * b2 + 2]);
        }));
        return Math.hypot(...g) / longest < 0.1;
      };
      const list = near.filter((t) => lod.part[lod.index[t]] === 0 && Math.abs(lod.n[3 * lod.index[t] + 1]) <= 0.5 && !slim(t));
      const P = (t: number, k: number): [number, number, number] => { const v = lod.index[t + k]; return [lod.pos[3 * v], lod.pos[3 * v + 1], lod.pos[3 * v + 2]]; };
      const facing = (t: number, u: number) => {
        const [a, b2] = [lod.index[t], lod.index[u]];
        return lod.n[3 * a] * lod.n[3 * b2] + lod.n[3 * a + 1] * lod.n[3 * b2 + 1] + lod.n[3 * a + 2] * lod.n[3 * b2 + 2] > 0.995;
      };
      let area = 0;
      {
        for (let i = 0; i < list.length; i++) {
          const A = [0, 1, 2].map((k) => P(list[i], k));
          const g = triNormal(A.flat(), 0, 1, 2);
          const len = Math.hypot(...g);
          if (len < 0.2) continue;   // under 0.1 m²: too small to give a plane
          const n = g.map((v) => v / len);
          const h = Math.hypot(n[0], n[2]);
          const d = [-n[2] / h, n[0] / h];
          const to2 = (p: number[]): [number, number] => [(p[0] - A[0][0]) * d[0] + (p[2] - A[0][2]) * d[1], p[1]];
          for (let j = 0; j < list.length; j++) {
            if (j === i || !facing(list[i], list[j])) continue;
            const B = [0, 1, 2].map((k) => P(list[j], k));
            if (B.some((p) => Math.abs((p[0] - A[0][0]) * n[0] + (p[1] - A[0][1]) * n[1] + (p[2] - A[0][2]) * n[2]) > 0.05)) continue;
            // each pair once, unless only one of them can serve as the reference plane
            const gb = triNormal(B.flat(), 0, 1, 2);
            if (Math.hypot(...gb) >= 0.2 && j < i) continue;
            area += triangleOverlap(A.map(to2), B.map(to2));
          }
        }
      }
      if (named.has(c.crc[b])) found.set(named.get(c.crc[b])!, area);
      if (area > 0.5) bad.push(`${key}#${b}: ${area.toFixed(2)} m²`);
    });
    expect([...found.keys()].sort()).toEqual([...named.values()].sort());
    // 0.07 m² stays in DEBY_LOD2_3243275: a 0.2 m notch in one LoD2 ring (x 1200.1 / 1200.3 at 881.0 / 880.8 m) that
    // 1/32 m quantisation folds over. The first plinth gave it 232 m².
    expect([...found.entries()].filter(([, a]) => a > 0.1)).toEqual([]);
    expect(bad).toEqual([]);
  });

  test('no wall reaches lower than its LoD2 wall plus the plinth it is entitled to', () => {
    // From the source again: a wall at ground level (its lowest vertex within 1 m of the building's lowest wall vertex,
    // or within 0.5 m (+0.1 m for sampling) of the lowest terrain along its foot) may reach down to the far LOD's foot;
    // any other wall (on a lower roof) keeps its LoD2 bottom. Each baked wall triangle is held to the source walls of its
    // plane whose extent along the wall covers it and whose top reaches its top.
    const terrain = FinestTerrain.load(DATA_DIR);
    const where = new Map<number, [string, number]>();
    for (const [key, c] of baked().chunks) c.crc.forEach((crc, b) => where.set(crc, [key, b]));
    const near = new Map<string, number[][]>();
    for (const [key, c] of baked().chunks) near.set(key, trianglesByBuilding(c.near, c.count));
    const bad: string[] = [];
    let checked = 0;
    let raised = 0;
    const toW = (p: readonly number[]): [number, number, number] => [p[0] - ORIGIN.E, p[2], ORIGIN.N - p[1]];
    for (const file of readdirSync(need(LOD2)).filter((f) => f.endsWith('.gml')).sort()) {
      for (const pb of parseCityGml(readFileSync(join(LOD2, file), 'utf8'))) {
        const at = where.get(crc32(Buffer.from(pb.gmlId)));
        if (!at) continue;
        const [key, b] = at;
        const c = baked().chunks.get(key)!;
        if (c.flags[b] & BUILDING_FLAG_BRIDGE) continue;
        let farFoot = Infinity;
        for (let v = 0; v < c.far.part.length; v++) if (c.far.building[v] === b && c.far.part[v] === 0) farFoot = Math.min(farFoot, c.far.pos[3 * v + 1]);
        const walls: { n: [number, number, number]; off: number; s0: number; s1: number; low: number; high: number; allowed: number }[] = [];
        for (const s of pb.surfaces) {
          if (s.kind === 'ground') continue;
          const ring = s.rings[0].map(toW);
          const nv = newellNormal(s.rings[0]);
          const len = Math.hypot(...nv);
          if (len === 0) continue;
          const kind = drawnKind(trustedKind(s.kind, nv[2] / len), nv[2] / len);
          if (!(kind === 'wall' || (kind === 'roof' && Math.abs(nv[2] / len) <= 0.02))) continue;
          const n: [number, number, number] = [nv[0] / len, nv[2] / len, -nv[1] / len];
          const h = Math.hypot(n[0], n[2]);
          if (h < 0.5) continue;
          const d = [-n[2] / h, n[0] / h];
          const ss = ring.map((q) => q[0] * d[0] + q[2] * d[1]);
          const ys = ring.map((q) => q[1]);
          walls.push({ n, off: (ring[0][0] * n[0] + ring[0][2] * n[2]) / h, s0: Math.min(...ss), s1: Math.max(...ss), low: Math.min(...ys), high: Math.max(...ys), allowed: NaN });
          // terrain along the wall's bottom band edges, every 0.25 m
          const band = Math.min(...ys) + Math.min(0.3, (Math.max(...ys) - Math.min(...ys)) / 2);
          let foot = Infinity;
          ring.forEach((p, i) => {
            const q = ring[(i + 1) % ring.length];
            if (p[1] > band) return;
            foot = Math.min(foot, terrain.heightAt(p[0], p[2]));
            if (q[1] > band) return;
            const m = Math.max(1, Math.ceil(4 * Math.hypot(q[0] - p[0], q[2] - p[2])));
            for (let k = 0; k <= m; k++) foot = Math.min(foot, terrain.heightAt(p[0] + ((q[0] - p[0]) * k) / m, p[2] + ((q[2] - p[2]) * k) / m));
          });
          walls[walls.length - 1].allowed = foot;   // for now the foot terrain; resolved below
        }
        if (walls.length === 0) continue;
        const lowest = Math.min(...walls.map((w) => w.low));
        for (const w of walls) {
          const ground = w.low <= lowest + 1 + 1e-6 || w.low <= w.allowed + 0.6;
          w.allowed = ground ? Math.min(w.low, farFoot - 0.3) : w.low;   // the plinth's band reaches 0.3 m under the foot
          if (!ground) raised++;
        }
        for (const t of near.get(key)![b]) {
          const a = c.near.index[t];
          if (c.near.part[a] !== 0 || Math.abs(c.near.n[3 * a + 1]) > 0.5) continue;
          const n = [c.near.n[3 * a], c.near.n[3 * a + 1], c.near.n[3 * a + 2]];
          const h = Math.hypot(n[0], n[2]);
          const vs = [0, 1, 2].map((k) => c.near.index[t + k]);
          const px = vs.map((v) => c.near.pos[3 * v]);
          const py = vs.map((v) => c.near.pos[3 * v + 1]);
          const pz = vs.map((v) => c.near.pos[3 * v + 2]);
          const [tLow, tHigh] = [Math.min(...py), Math.max(...py)];
          let allowed = Infinity;
          for (const w of walls) {
            if (Math.abs(w.n[0] * n[0] + w.n[2] * n[2]) / h < 0.99) continue;
            const ss = px.map((x, k) => x * -w.n[2] / Math.hypot(w.n[0], w.n[2]) + pz[k] * w.n[0] / Math.hypot(w.n[0], w.n[2]));
            const off = px.reduce((s, x, k) => s + (x * w.n[0] + pz[k] * w.n[2]) / Math.hypot(w.n[0], w.n[2]), 0) / 3;
            if (Math.abs(off - w.off) > 0.1) continue;
            if (Math.min(...ss) < w.s0 - 0.1 || Math.max(...ss) > w.s1 + 0.1 || w.high < tHigh - 0.05) continue;
            allowed = Math.min(allowed, w.allowed);
          }
          checked++;
          if (!(tLow >= allowed - 0.05)) bad.push(`${pb.gmlId} ${key}#${b}: wall triangle down to ${tLow.toFixed(2)}, entitled to ${allowed.toFixed(2)}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(300000);
    expect(raised).toBeGreaterThan(5000);
    expect(bad.slice(0, 20)).toEqual([]);
  });

  test('roofs are above the ground', () => {
    const terrain = FinestTerrain.load(DATA_DIR);
    const bad: string[] = [];
    eachBuilding((key, c, b, near) => {
      let top = -Infinity;
      for (const t of near) for (let k = 0; k < 3; k++) { const v = c.near.index[t + k]; if (c.near.part[v] === 1) top = Math.max(top, c.near.pos[3 * v + 1]); }
      const [x, z] = centroid(farFootprint(c, b));
      // 1/32 m quantisation, and the simplified far footprint's centroid stands in for the ground-ring centroid
      if (!(top >= terrain.heightAt(x, z) + 2 - 0.05)) bad.push(`${key}#${b}: roof top ${top.toFixed(2)}, ground ${terrain.heightAt(x, z).toFixed(2)}`);
    });
    expect(bad.slice(0, 20)).toEqual([]);
  });

  test('far is cheap', () => {
    const { report } = baked();
    const far: string[] = [];
    const over: string[] = [];
    eachBuilding((key, _c, b, near, farTris) => {
      if (farTris.length > 40) far.push(`${key}#${b}: ${farTris.length}`);
      if (near.length > 600) over.push(`${key}#${b}: ${near.length}`);
    });
    expect(far).toEqual([]);
    // Near meshes over 600 triangles are kept (a few large or intricate buildings) but must be listed in the report.
    expect(over.sort()).toEqual(report.triangles.nearOutliers.map((o) => `${o.chunk}#${o.index}: ${o.near}`).sort());
    expect(over.length).toBeLessThanOrEqual(20);
  });

  test('highlights', () => {
    const { index, chunks } = baked();
    if (!existsSync(FEATURES)) throw new Error(`${FEATURES} is missing: run npm run bake:features, then npm run bake:buildings`);
    const features = readJson<MapFeatures>(FEATURES);
    const flagged = new Set<string>();
    for (const [id, m] of Object.entries(index.matches)) {
      const c = chunks.get(m.chunk);
      expect(c, id).toBeDefined();
      expect(m.index).toBeLessThan(c!.count);
      expect(c!.flags[m.index] & 1).toBe(1);
      flagged.add(`${m.chunk}#${m.index}`);
    }
    for (const [key, c] of chunks) c.flags.forEach((f, b) => { if (f & 1) expect(flagged.has(`${key}#${b}`)).toBe(true); });
    // "Inside Bavaria", without a border line in the data: LoD2 (Bavaria only) has a baked building within 300 m.
    const centres: [number, number][] = [];
    eachBuilding((_k, c, b) => centres.push(centroid(farFootprint(c, b))));
    const inBavaria = (x: number, z: number) => centres.some(([cx, cz]) => Math.abs(cx - x) < 300 && Math.abs(cz - z) < 300 && Math.hypot(cx - x, cz - z) < 300);
    const named = [...features.stations, ...features.pois.filter((p) => p.kind === 'alpine_hut' || p.kind === 'wilderness_hut')]
      .filter((p) => p.name && inBavaria(p.x, p.z));
    const matched = named.filter((p) => p.id in index.matches);
    expect(named.length).toBeGreaterThan(0);
    expect(matched.length / named.length).toBeGreaterThanOrEqual(0.5);
  });

  test('the report compares the baked buildings with the OpenStreetMap building count', () => {
    const { report } = baked();
    const answer = readExtract('buildingCount', extractChoice().dir);
    const ways = Number(answer.elements[0].tags.ways);
    expect(ways).toBeGreaterThan(1000);
    expect(report.osmBuildingCount).not.toBe('pending');
    const c = report.osmBuildingCount as { ways: number; timestamp: string; bakedPerOsmWay: number };
    expect({ ways: c.ways, timestamp: c.timestamp }).toEqual({ ways, timestamp: answer.timestamp });
    expect(Math.abs(c.bakedPerOsmWay - report.buildings.baked / ways)).toBeLessThanOrEqual(0.005);
  });

  test('size', () => {
    const total = readdirSync(need(DIR)).reduce((s, f) => s + statSync(join(DIR, f)).size, 0);
    expect(total).toBeLessThanOrEqual(60_000_000);
  });
});
