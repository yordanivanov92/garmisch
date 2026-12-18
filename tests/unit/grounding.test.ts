import { readFileSync } from 'node:fs';
import { Frustum, Matrix4, PerspectiveCamera, Vector3 } from 'three';
import { describe, expect, test } from 'vitest';
import { placeCamera } from '../../src/app';
import { clampState, FOV_DEG, presetState, type CameraState, type PresetName } from '../../src/camera/mapCamera';
import { CHUNK_SIZE, type BuildingIndex, type MapFeatures, type TerrainIndex, type TreeIndex } from '../../src/data/formats';
import { parseBuildingChunk, parseTreeChunk } from '../../src/data/load';
import { ChunkGrid, gridHeights, SEAT_GRIDS } from '../../src/forest/chunkPrep';
import { buildingSkirt } from '../../src/buildings/buildingMaterial';
import { LIFT_END_M } from '../../src/buildings/buildingView';
import { cableEnds } from '../../src/lifts/liftView';
import { MIN_REACH_M, seatMorph, TREE_MIN_PX, TREE_REF_M } from '../../src/forest/forestView';
import { QUALITY, type Quality } from '../../src/quality';
import { lodRanges, renderedHeightAt, type TileRef } from '../../src/terrain/cdlod';
import { planTerrain } from '../../src/terrain/terrainRenderer';
import { REVIEW_VIEWS, PRESET_NAMES } from '../e2e/views';
import { drawnTerrain } from './drawnTerrain';
import { hf, meta } from './terrain';

// Real data, CPU only: the terrain as drawn (cdlod.ts renderedHeightAt, the vertex shader's mirror) with every tile
// resident, the eye at each preset and review view, every fade done (now = Infinity), and what stands on it, against
// the ground the bake stood it on (the finest baked terrain): the stations and the lifts' support feet, the buildings'
// far blocks at their footprint, and the trees as the forest seats them (forestView.ts: on the 20 m and 40 m grids, by
// the terrain's own morph). Each offset is measured in pixels of the view there (at least 0.3 m): the projects'
// viewports at device scale 1; the trees out to the reach the forest asks for there. Only what is in view counts: out
// of view the terrain is not refined.
//
// What is held here, for every object measured:
// - no building floats: at every sampled footprint vertex its walls, skirt included (buildingMaterial.ts
//   BUILDING_SKIRT), reach down to the drawn ground; and so for every building drawn beyond the ranges where a lift's
//   cables end (buildingView.ts liftEnds);
// - no lift model floats: stations and support feet go down to the lowest drawn ground under them every frame
//   (liftView.ts, the models' sink), so their foot is at min(ground, drawn); their offset as such is reported;
// - the terrain is within a pixel of the bake's ground under nearly every building and tree (shares below).
// What does not hold: every object within a pixel of the bake's ground. The terrain drawn far off on coarse grids is
// metres off it on crests, in gorges and on steep faces (CDLOD's error grows with distance; task-12-report.md, fix round
// 1, gives the numbers). Where it is lower, the buildings' skirts take it up; where it is higher (a gorge filled in, a
// hut in it), the building's foot is under it. Those offsets are logged per class and quality.

const DATA = new URL('../../public/data/', import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, DATA));
const json = <T>(rel: string) => JSON.parse(read(rel).toString('utf8')) as T;

const DEG = Math.PI / 180;
const TAN = Math.tan((FOV_DEG * DEG) / 2);
/** The projects' viewports: CSS pixels upright and on its side (one CSS pixel each: device scale 1). */
const VIEWPORTS = { portrait: [412, 915], landscape: [915, 412] } as const;
const BUILDING_SAMPLES = 2000;
const TREE_SAMPLES = 20_000;
const FLOOR_M = 0.3;

// The real map is needed (tests/unit/terrain.ts and views.ts read it at import, and throw without it).
describe('grounding on the real map', () => {
  const index = json<TerrainIndex>('terrain/index.json');
  const exists = new Set(index.tiles.map(([l, x, z]) => `${l}/${x}_${z}`));
  const tiles = new Map<string, Uint16Array | null>();
  const tile = (r: TileRef): Uint16Array | null => {
    const key = `${r.level}/${r.tx}_${r.tz}`;
    if (!tiles.has(key)) {
      const b = exists.has(key) ? read(`terrain/${key}.bin`) : null;
      tiles.set(key, b ? new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)) : null);
    }
    return tiles.get(key)!;
  };
  const finest = drawnTerrain(meta, (x, z) => hf.heightAt(x, z))!;
  const features = json<MapFeatures>('features.json');
  const buildingIndex = json<BuildingIndex>('buildings/index.json');
  const treeIndex = json<TreeIndex>('trees/index.json');
  const x0 = -(meta.W * meta.mPerPx) / 2;
  const z0 = -(meta.H * meta.mPerPx) / 2;

  const views: [string, CameraState][] = [
    ...PRESET_NAMES.map((n) => [n, clampState(presetState(n, hf), hf)] as [string, CameraState]),
    ...Object.entries(REVIEW_VIEWS).filter(([n]) => n !== 'classic-night').map(([n, v]) => [n, v.state] as [string, CameraState]),
  ];

  /** The terrain drawn for a view at a quality, the eye, the view's frustum and the metres a pixel spans at a point. */
  function drawn(q: Quality, s: CameraState, [w, h]: readonly [number, number]) {
    const camera = new PerspectiveCamera(FOV_DEG, w / h, 1, 1000);
    placeCamera(camera, s, hf);
    camera.updateMatrixWorld();
    const plan = planTerrain({ index, meta, quality: q, camera, shadowCamera: null, resident: (r) => exists.has(`${r.level}/${r.tx}_${r.tz}`),
      now: Infinity, still: true });
    const eye = camera.position.clone();
    const ranges = lodRanges(QUALITY[q].lodD0);
    const grid = QUALITY[q].terrainGrid;
    const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const p = new Vector3();
    return {
      eye, eyeLift: plan.main.eyeLift,
      at: (x: number, z: number) => renderedHeightAt(plan.main, x, z, eye, ranges, grid, Infinity, tile),
      inView: (x: number, y: number, z: number) => frustum.containsPoint(p.set(x, y, z)),
      tolerance: (x: number, y: number, z: number) => Math.max(FLOOR_M, (p.set(x, y, z).distanceTo(eye) * 2 * TAN) / h),
    };
  }

  /**
   * Every building chunk's far blocks' footprint: per building its lowest vertices (x, y, z); and how far it is drawn
   * for a lift's end (buildingView.ts keepFor: its station's building, or one within LIFT_END_M of the end, as far as
   * the cables and LIFT_END_M more), m, 0 where the ranges alone decide.
   */
  const footprints: { x: number; y: number; z: number }[][] = [];
  const keptTo: number[] = [];
  const ends = cableEnds(features);
  for (const c of buildingIndex.chunks) {
    const b = read(`buildings/${c.key}.bin`);
    const chunk = parseBuildingChunk(c.key, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    const { position, building } = chunk.far;
    const low = new Float64Array(chunk.count).fill(Infinity);
    const box = Array.from({ length: chunk.count }, () => [Infinity, -Infinity, Infinity, -Infinity]);
    for (let v = 0; v < building.length; v++) {
      const [x, z, k] = [position[v * 3], position[v * 3 + 2], box[building[v]]];
      low[building[v]] = Math.min(low[building[v]], position[v * 3 + 1]);
      [k[0], k[1], k[2], k[3]] = [Math.min(k[0], x), Math.max(k[1], x), Math.min(k[2], z), Math.max(k[3], z)];
    }
    const feet: { x: number; y: number; z: number }[][] = Array.from({ length: chunk.count }, () => []);
    for (let v = 0; v < building.length; v++) {
      if (position[v * 3 + 1] <= low[building[v]] + 0.01) feet[building[v]].push({ x: position[v * 3], y: position[v * 3 + 1], z: position[v * 3 + 2] });
    }
    for (const [i, f] of feet.entries()) {
      if (f.length === 0) continue;
      footprints.push(f);
      const [cx, cz] = [(box[i][0] + box[i][1]) / 2, (box[i][2] + box[i][3]) / 2];
      let keep = 0;
      for (const e of ends) {
        const own = buildingIndex.matches[e.station];
        if ((own?.chunk === c.key && own.index === i) || Math.hypot(cx - e.x, cz - e.z) <= LIFT_END_M) keep = Math.max(keep, e.reach + LIFT_END_M);
      }
      keptTo.push(keep);
    }
  }

  /** Trees of the chunks within reach of a point: x, base y, z. */
  const treeCache = new Map<string, Float32Array>();
  const treesNear = (x: number, z: number, reach: number): Float32Array[] => {
    const out: Float32Array[] = [];
    for (const [tx, tz] of treeIndex.chunks) {
      const cx = x0 + (tx + 0.5) * CHUNK_SIZE;
      const cz = z0 + (tz + 0.5) * CHUNK_SIZE;
      if (Math.hypot(cx - x, cz - z) > reach + CHUNK_SIZE) continue;
      const key = `${tx}_${tz}`;
      if (!treeCache.has(key)) {
        const b = read(`trees/${key}.bin`);
        treeCache.set(key, parseTreeChunk(key, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)).data);
      }
      out.push(treeCache.get(key)!);
    }
    return out;
  };
  /** The forest's seat grids (on the map's height, as the app gives it), by chunk. */
  const seatGrids = new Map<string, [ChunkGrid, ChunkGrid]>();
  const seats = (x: number, z: number): [ChunkGrid, ChunkGrid] => {
    const cx = x0 + Math.floor((x - x0) / CHUNK_SIZE) * CHUNK_SIZE;
    const cz = z0 + Math.floor((z - z0) / CHUNK_SIZE) * CHUNK_SIZE;
    const key = `${cx}_${cz}`;
    if (!seatGrids.has(key)) {
      const g = (s: number) => new ChunkGrid(gridHeights((a, b) => hf.heightAt(a, b), s, cx, cz), s, cx, cz);
      seatGrids.set(key, [g(SEAT_GRIDS[0]), g(SEAT_GRIDS[1])]);
    }
    return seatGrids.get(key)!;
  };

  /**
   * Least share of each class whose ground is drawn within a pixel of the bake's (per-object, it does not hold: see the
   * header). Trees: the forest seats each tree on the 20 m and 40 m grids by the terrain's own morph (forestView.ts), an
   * approximation of the surface drawn there; the rest of the offset is the drawn terrain's own error. At low the terrain
   * is drawn on 80 m cells from 2.2 km, which no seat grid follows: measured 88.8 % there (worst 15 px, trees 3 km off in
   * the classic preset), 99.4 % and 99.5 % at medium and high.
   */
  const WITHIN = {
    buildings: { low: 0.985, medium: 0.985, high: 0.985 },
    trees: { low: 0.88, medium: 0.99, high: 0.99 },
  } as const;

  for (const q of ['low', 'medium', 'high'] as Quality[]) {
    test(`objects sit on the drawn terrain, ${q}`, { timeout: 600_000 }, () => {
      const offs: Record<'stations' | 'feet' | 'buildings' | 'walls' | 'trees', number[]> = { stations: [], feet: [], buildings: [], walls: [], trees: [] };
      const worst: string[] = [];
      const floating: string[] = [];
      /** Without the skirts: how far the walls would end over the drawn ground (beyond the bake's own overhangs), px. */
      const unskirted: number[] = [];
      /** Footprint vertices of buildings drawn beyond the ranges for a lift's end, checked. */
      let keptVertices = 0;
      for (const [name, view] of views) {
        for (const [orientation, size] of Object.entries(VIEWPORTS)) {
          // A preset as framed for this shape of view (upright, or on its side).
          const s = (PRESET_NAMES as string[]).includes(name) ? clampState(presetState(name as PresetName, hf, size[0] / size[1]), hf) : view;
          const d = drawn(q, s, size);
          const label = `${q} ${name} ${orientation}`;
          const away = (x: number, z: number) => `${Math.round(Math.hypot(x - d.eye.x, z - d.eye.z))} m away`;
          /** The offset of an object at (x, y, z) standing on `ground`, in pixels; NaN where nothing is drawn. */
          const check = (kind: keyof typeof offs, x: number, y: number, z: number, ground: number, what: string) => {
            const h = d.at(x, z);
            if (!Number.isFinite(h)) return;
            const off = Math.abs(h - ground) / d.tolerance(x, y, z);
            offs[kind].push(off);
            if (off > 3) worst.push(`${label}: ${what} at ${x.toFixed(1)}, ${z.toFixed(1)}, ${away(x, z)}: drawn ${h.toFixed(2)}, ground ${ground.toFixed(2)} (${off.toFixed(2)} px)`);
          };
          for (const st of features.stations) {
            if (d.inView(st.x, st.y, st.z)) check('stations', st.x, st.y, st.z, finest(st.x, st.z), `station ${st.id}`);
          }
          for (const l of features.lifts) {
            for (const sp of l.supports) {
              if (d.inView(sp.x, sp.groundY, sp.z)) check('feet', sp.x, sp.groundY, sp.z, finest(sp.x, sp.z), `${l.name} support ${sp.osmId ?? '(stand-in)'}`);
            }
          }
          // Buildings within the far level's range, in view: 2000 of them, evenly.
          const seen = footprints.filter((f) => Math.hypot(f[0].x - d.eye.x, f[0].z - d.eye.z) < QUALITY[q].buildingFar
            && f.some((p) => d.inView(p.x, p.y, p.z)));
          const step = Math.max(1, seen.length / BUILDING_SAMPLES);
          /** Its walls with their skirt reach the drawn ground: their foot is at or under it. */
          const walls = (p: { x: number; y: number; z: number }, ground: number) => {
            const h = d.at(p.x, p.z);
            if (!Number.isFinite(h)) return;
            const foot = p.y - buildingSkirt(Math.hypot(p.x - d.eye.x, p.y - d.eye.y, p.z - d.eye.z));
            const over = Math.max(0, foot - h);
            offs.walls.push(over);
            unskirted.push(Math.max(0, p.y - h - Math.max(0, p.y - ground)) / d.tolerance(p.x, p.y, p.z));
            if (over > 0) floating.push(`${label}: building walls end ${over.toFixed(2)} m over the drawn ground at ${p.x.toFixed(1)}, ${p.z.toFixed(1)}, ${away(p.x, p.z)}`);
          };
          for (let k = 0; k < seen.length; k += step) {
            for (const p of seen[Math.floor(k)]) {
              const ground = finest(p.x, p.z);
              check('buildings', p.x, p.y, p.z, ground, 'building footprint');
              walls(p, ground);
            }
          }
          // The buildings drawn beyond the ranges where a lift's cables end, in view: every one (their offsets are not
          // among the shares: they are few, and far).
          for (const [k, f] of footprints.entries()) {
            const dist = Math.hypot(f[0].x - d.eye.x, f[0].z - d.eye.z);
            if (keptTo[k] === 0 || dist < QUALITY[q].buildingFar || dist >= keptTo[k] || !f.some((p) => d.inView(p.x, p.y, p.z))) continue;
            for (const p of f) walls(p, finest(p.x, p.z));
            keptVertices += f.length;
          }
          // Trees within the forest's reach (where one 20 m tall stands 9 pixels tall: forestView.ts), in view: 20 000
          // of them, evenly; seated as the forest's shader seats them.
          const reach = Math.min(QUALITY[q].treeDistance, Math.max(MIN_REACH_M, (TREE_REF_M * size[1]) / (2 * TAN) / TREE_MIN_PX));
          const morph = seatMorph(QUALITY[q].lodD0);
          const all: number[] = [];
          for (const data of treesNear(d.eye.x, d.eye.z, reach)) {
            for (let i = 0; i < data.length; i += 5) {
              const [x, y, z] = [data[i], data[i + 1], data[i + 2]];
              if (Math.hypot(x - d.eye.x, z - d.eye.z) <= reach && d.inView(x, y, z)) all.push(x, y, z);
            }
          }
          const tstep = Math.max(1, all.length / 3 / TREE_SAMPLES);
          for (let k = 0; k < all.length / 3; k += tstep) {
            const i = Math.floor(k) * 3;
            const [x, y, z] = [all[i], all[i + 1], all[i + 2]];
            const [g20, g40] = seats(x, z);
            const s20 = g20.at(x, z) - (y + 0.5);
            const s40 = g40.at(x, z) - (y + 0.5);
            const lod = Math.hypot(Math.max(Math.abs(x - d.eye.x), Math.abs(z - d.eye.z)), d.eyeLift);
            const m5 = Math.min(Math.max((lod - morph.x) * morph.y, 0), 1);
            const m4 = Math.min(Math.max((lod - morph.z) * morph.w, 0), 1);
            // The base is stored 0.5 m under the finest ground: the ground it is seated on is 0.5 m over it.
            const base = y + s20 * m5 + (s40 - s20 * m5) * m4;
            check('trees', x, base, z, base + 0.5, 'tree');
          }
        }
      }
      const share = (v: number[]) => v.filter((o) => o <= 1).length / v.length;
      for (const [k, v] of Object.entries(offs)) {
        const sorted = [...v].sort((a, b) => a - b);
        const at = (f: number) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))].toFixed(2);
        // The walls' are metres over the drawn ground; the others' pixels off the bake's ground.
        const [unit, within] = k === 'walls' ? ['m', 'a metre'] : ['px', 'a pixel'];
        console.log(`${q} ${k}: ${v.length} measured, ${(100 * share(v)).toFixed(1)} % within ${within}, p90 ${at(0.9)} ${unit}, `
          + `p99 ${at(0.99)} ${unit}, most ${at(1)} ${unit}`);
      }
      const lifted = unskirted.filter((o) => o > 1);
      console.log(`${q}: without the skirts ${lifted.length} footprint vertices would end more than a pixel over the drawn ground `
        + `(most ${Math.max(0, ...unskirted).toFixed(2)} px); with them, ${floating.length}; of buildings drawn for the lifts' ends `
        + `beyond the ranges, ${keptVertices} vertices checked`);
      console.log(`${q}: more than 3 px off\n${worst.join('\n')}`);
      expect(offs.buildings.length).toBeGreaterThan(1000);
      expect(offs.trees.length).toBeGreaterThan(10_000);
      // Every building: no wall ends over the drawn ground.
      expect(floating, `${q} buildings over the drawn ground`).toEqual([]);
      expect(share(offs.buildings), `${q} building footprints within a pixel`).toBeGreaterThanOrEqual(WITHIN.buildings[q]);
      expect(share(offs.trees), `${q} trees within a pixel`).toBeGreaterThanOrEqual(WITHIN.trees[q]);
    });
  }
});
