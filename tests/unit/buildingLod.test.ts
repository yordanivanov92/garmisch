import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { CELLS, packBuildingChunk } from '../../src/buildings/chunkGeometry';
import {
  BUILDING_SHARE, boxReach, chooseBuildingLods, expectedTriangles, FADE_FROM, farOpacity, fitBuildingRanges, nearOpacity,
  type Box, type LodItem,
} from '../../src/buildings/lod';
import { cameraPosition, presetState, type CameraState } from '../../src/camera/mapCamera';
import { CHUNK_SIZE, type BuildingIndex } from '../../src/data/formats';
import { parseBuildingChunk } from '../../src/data/load';
import { QUALITY, type Quality } from '../../src/quality';
import { hf } from './terrain';

const QUALITIES: Quality[] = ['low', 'medium', 'high'];

test('near and far cross-fade without a gap', () => {
  for (const q of QUALITIES) {
    const { buildingNear: near, buildingFar: far } = QUALITY[q];
    expect(near).toBeLessThanOrEqual(FADE_FROM * far);
    let prev: { n: number; f: number } | null = null;
    for (let d = 0; d <= far; d += 1) {
      const n = nearOpacity(d, near);
      const f = farOpacity(d, near, far);
      expect(n).toBeGreaterThanOrEqual(0);
      expect(f).toBeLessThanOrEqual(1);
      if (d <= FADE_FROM * far) expect(n + f, `${q} at ${d} m`).toBeGreaterThanOrEqual(1 - 1e-9);
      if (d < FADE_FROM * near) expect(n).toBe(1);
      if (d >= near) expect(n).toBe(0);
      // Continuous: in a metre neither changes by more than its fade band allows.
      if (prev) {
        expect(Math.abs(n - prev.n)).toBeLessThanOrEqual(1 / ((1 - FADE_FROM) * near) + 1e-9);
        expect(Math.abs(f - prev.f)).toBeLessThanOrEqual(1 / ((1 - FADE_FROM) * near) + 1 / ((1 - FADE_FROM) * far) + 1e-9);
      }
      prev = { n, f };
    }
    expect(farOpacity(far, near, far)).toBe(0);
  }
});

test('a chunk takes the opacities of its nearest point, and its far level what any part of it needs', () => {
  const corner = { x: 0, z: 0 };
  const index: BuildingIndex = { format: 'garmisch-buildings-1', count: 1, matches: {},
    chunks: [{ key: '0_0', tx: 0, tz: 0, buildings: 1, nearTriangles: 10, farTriangles: 5, minY: 0, maxY: 10 }] };
  const [near, far] = [2000, 6000];
  for (let d = 0; d <= far + 500; d += 50) {
    // The eye d metres west of the chunk's box (its square grown by the overhang), at the height of its buildings.
    const eye = { x: -128 - d, y: 5, z: 640 };
    const choice = chooseBuildingLods(index, eye, near, far, corner);
    const n = nearOpacity(d, near);
    if (d >= far) { expect(choice).toEqual([]); continue; }
    expect(choice).toHaveLength(1);
    expect(choice[0].near).toBeCloseTo(n, 9);
    if (d <= FADE_FROM * far) expect(choice[0].near + choice[0].far).toBeGreaterThanOrEqual(1 - 1e-9);
    // Its far side lies 1536 m further: past the full-near zone the chunk needs its far level.
    if (d + 1536 > FADE_FROM * near) expect(choice[0].far).toBeGreaterThan(0);
  }
});

// Every chunk of the real map, decoded into cells: their boxes and triangles at each level.
interface Cell { box: Box; near: number; far: number }
const index = JSON.parse(readFileSync(new URL('../../public/data/buildings/index.json', import.meta.url), 'utf8')) as BuildingIndex;
const corner = { x: -hf.proj.sizeX / 2, z: -hf.proj.sizeZ / 2 };
let cellsCache: Cell[] | null = null;
function cells(): Cell[] {
  if (cellsCache) return cellsCache;
  cellsCache = [];
  for (const c of index.chunks) {
    const b = readFileSync(new URL(`../../public/data/buildings/${c.key}.bin`, import.meta.url));
    const packed = packBuildingChunk(parseBuildingChunk(c.key, b.buffer.slice(b.byteOffset, b.byteOffset + b.length)),
      { tx: c.tx, tz: c.tz, x0: corner.x + c.tx * CHUNK_SIZE, z0: corner.z + c.tz * CHUNK_SIZE });
    for (const p of packed.cells) {
      cellsCache.push({ box: p.box, near: p.near ? p.near.index.length / 3 : 0, far: p.far ? p.far.index.length / 3 : 0 });
    }
  }
  return cellsCache;
}

function fitAt(eye: { x: number; y: number; z: number }, q: Quality) {
  const reach = cells().map((c) => ({ ...boxReach(c.box, eye), c }));
  // Every cell in both passes' frustums: the near level counts twice (view and shadow caster).
  const near: LodItem[] = reach.map((r) => ({ dMin: r.dMin, dMax: r.dMax, triangles: 2 * r.c.near }));
  const far: LodItem[] = reach.map((r) => ({ dMin: r.dMin, dMax: r.dMax, triangles: r.c.far }));
  const budget = BUILDING_SHARE * QUALITY[q].budget.triangles;
  const fit = fitBuildingRanges(near, far, QUALITY[q].buildingNear, QUALITY[q].buildingFar, budget);
  return { fit, near, far, budget };
}

const DEG = Math.PI / 180;
const at = (lat: number, lon: number, distance: number, azimuthDeg: number, tiltDeg: number): CameraState => {
  const t = hf.proj.toWorld(lat, lon);
  return { tx: t.x, tz: t.z, distance, azimuth: azimuthDeg * DEG, tilt: tiltDeg * DEG };
};

describe('on the real map', () => {
  test('the buildings split into cells that keep every triangle', () => {
    let near = 0;
    let far = 0;
    for (const c of cells()) { near += c.near; far += c.far; }
    expect(near).toBe(index.chunks.reduce((t, c) => t + c.nearTriangles, 0));
    expect(far).toBe(index.chunks.reduce((t, c) => t + c.farTriangles, 0));
    expect(cells().length).toBeLessThanOrEqual(index.chunks.length * CELLS * CELLS);
  }, 60_000);

  test('the fitted ranges keep the buildings within their share of the budget, both passes', () => {
    let r = 7;
    const rnd = () => { r = (r * 1103515245 + 12345) % 2147483648; return r / 2147483648; };
    const views: CameraState[] = (['overview', 'classic', 'zugspitze', 'farchant'] as const).map((p) => presetState(p, hf));
    views.push(at(47.4925, 11.0955, 1500, 200, 35), at(47.4975, 11.1075, 400, 200, 30), at(47.529, 11.111, 800, 200, 30),
      at(47.4925, 11.0955, 700, 250, 15));
    for (let k = 0; k < 40; k++) {
      views.push({ tx: (rnd() * 2 - 1) * hf.proj.sizeX * 0.45, tz: (rnd() * 2 - 1) * hf.proj.sizeZ * 0.45,
        distance: 300 + rnd() * 6000, azimuth: rnd() * 2 * Math.PI, tilt: (12 + rnd() * 60) * DEG });
    }
    for (const v of views) {
      const eye = cameraPosition(v, hf);
      for (const q of QUALITIES) {
        const { fit, near, far, budget } = fitAt(eye, q);
        expect(fit.triangles).toBeLessThanOrEqual(budget);
        expect(fit.triangles).toBe(expectedTriangles(near, far, fit.near, fit.far));
        expect(fit.near).toBeLessThanOrEqual(QUALITY[q].buildingNear);
        expect(fit.far).toBeLessThanOrEqual(QUALITY[q].buildingFar);
        expect(fit.near).toBeLessThanOrEqual(FADE_FROM * fit.far + 1e-9);
      }
    }
  }, 120_000);

  // Across Garmisch and Partenkirchen at 1 m steps, at three heights and headings: the ranges follow the camera
  // without jumps (a jump would pop the hand-over ring).
  test('the fitted ranges change smoothly as the camera pans across the towns', () => {
    const a = hf.proj.toWorld(47.4925, 11.06);
    const b = hf.proj.toWorld(47.4925, 11.13);
    const steps = 2500;
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    for (const q of QUALITIES) {
      let worst = 0;
      for (const [az, tilt, dist] of [[200, 35, 1500], [90, 25, 800], [0, 15, 500]]) {
        let prev: { near: number; far: number } | null = null;
        for (let k = 0; k <= steps; k++) {
          const t = k / steps;
          const s = { tx: a.x + (b.x - a.x) * t, tz: a.z + (b.z - a.z) * t, distance: dist, azimuth: az * DEG, tilt: tilt * DEG };
          const { fit } = fitAt(cameraPosition(s, hf), q);
          if (prev) worst = Math.max(worst, Math.abs(fit.near - prev.near), Math.abs(fit.far - prev.far));
          prev = fit;
        }
      }
      // A step moves the target about 2 m; the ranges move at most about as much as the distances they stop at.
      expect(worst, `${q}: largest change of a range in one step of ${(len / steps).toFixed(1)} m`).toBeLessThan(3 * (len / steps));
    }
  }, 300_000);
});
