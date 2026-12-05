import { BufferGeometry, Mesh, PerspectiveCamera, Scene, Vector3 } from 'three';
import { expect, test, vi } from 'vitest';
import { placeCamera } from '../../src/app';
import { ForestView, TREE_TRIANGLES, treesWithin } from '../../src/forest/forestView';
import { buildDensityMap } from '../../src/forest/placement';
import { clampState, PRESETS, presetState, type PresetName } from '../../src/camera/mapCamera';
import { QUALITY, type Quality } from '../../src/quality';
import { SkyRig } from '../../src/sky/skyRig';
import { GARMISCH, lightingFor, sunPosition } from '../../src/sky/sun';
import { MAX_SHADOW_LOD, TerrainView, tileTriangles } from '../../src/terrain/terrainView';
import { buildTileGeometry, lodFor, makeTiles, MAX_LOD } from '../../src/terrain/tiles';
import { drawn, hf } from './terrain';

// Tiles of the map as drawn are 5 km across: placing their forest takes seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const ASPECTS = { portrait: 412 / 915, landscape: 915 / 412 };
/** Canvas heights in pixels of the end-to-end test viewports, by aspect. */
const HEIGHT_PX = new Map([[ASPECTS.portrait, 915], [ASPECTS.landscape, 412]]);

/** Sun times across the year: every hour of the solstices and equinoxes, day and night. */
const TIMES: Date[] = [];
for (const day of ['2026-12-21', '2026-03-20', '2026-06-21', '2026-09-23']) {
  for (let h = 0; h < 24; h++) TIMES.push(new Date(`${day}T${String(h).padStart(2, '0')}:20:00Z`));
}

const density = buildDensityMap(hf);

function frameFor(view: TerrainView, sky: SkyRig, name: PresetName, aspect: number, date: Date) {
  const cam = new PerspectiveCamera(32, aspect, 1, 1000);
  const s = clampState(presetState(name, hf), hf);
  const { target, domeRadius } = placeCamera(cam, s, hf);
  const sun = sunPosition(date, GARMISCH.lat, GARMISCH.lon);
  const l = lightingFor(sun.azimuthRad, sun.elevationRad);
  sky.update(l, l.lightDir, { target, distance: s.distance, cameraPosition: cam.position, domeRadius, minY: hf.meta.minElev, maxY: hf.meta.maxElev });
  return Object.assign(view.update(cam, sky.shadowCamera), { camera: cam, target, distance: s.distance });
}

test('tileTriangles counts the triangles of the built geometry', () => {
  const tile = makeTiles(drawn)[9];
  for (let lod = 0; lod <= MAX_LOD; lod++) {
    expect(buildTileGeometry(drawn, tile, lod).index!.count / 3).toBe(tileTriangles(lod));
  }
});

/**
 * Most of the triangle budget the terrain, shadow pass included, may take in a preset: 40%, leaving
 * the rest to the trees. farchant looks low along the open valley to the mountains and the sky, so
 * it sees far more ground; there the trees get less room (the whole-frame test below holds the
 * budget), which costs little as most of that view is valley floor and distant slopes.
 */
const TERRAIN_SHARE: Record<PresetName, number> = { overview: 0.4, classic: 0.4, zugspitze: 0.4, farchant: 0.6 };

test('terrain stays within its share of the triangle budget in every preset, both orientations, all day and night', () => {
  for (const q of ['low', 'medium', 'high'] as Quality[]) {
    const view = new TerrainView(drawn, q);
    const sky = new SkyRig(new Scene(), QUALITY[q].shadowMap);
    for (const name of Object.keys(PRESETS) as PresetName[]) {
      for (const aspect of Object.values(ASPECTS)) {
        for (const date of TIMES) {
          const f = frameFor(view, sky, name, aspect, date);
          // The terrain is drawn. (The overview sees the whole map from 26 km: on the stand-in
          // half-resolution terrain it draws most tiles at the coarsest levels, under 10 000 triangles
          // at low and medium quality.)
          expect(f.triangles, `${q} ${name} ${aspect}`).toBeGreaterThan(q !== 'high' && name === 'overview' ? 5_000 : 10_000);
          expect(f.triangles + f.shadowTriangles, `${q} ${name} ${aspect} ${date.toISOString()}`)
            .toBeLessThanOrEqual(TERRAIN_SHARE[name] * QUALITY[q].budget.triangles);
          // Tiles in both passes, the base block and the sky dome: within the whole-frame call budget with room to spare.
          expect(f.tiles + f.shadowTiles + 2).toBeLessThanOrEqual(0.7 * QUALITY[q].budget.calls);
        }
      }
    }
    view.dispose();
  }
});

test('terrain and forest together stay within the whole-frame budget in every preset, both orientations, all day and night', () => {
  for (const q of ['low', 'medium', 'high'] as Quality[]) {
    const view = new TerrainView(drawn, q);
    const forest = new ForestView(drawn, density, q);
    const sky = new SkyRig(new Scene(), QUALITY[q].shadowMap);
    for (const name of Object.keys(PRESETS) as PresetName[]) {
      for (const aspect of Object.values(ASPECTS)) {
        for (const date of TIMES) {
          const f = frameFor(view, sky, name, aspect, date);
          // As the app does it: ground metres per pixel at the target, and the room the terrain leaves.
          const mpp = (2 * Math.tan((32 * Math.PI) / 360) * f.distance) / HEIGHT_PX.get(aspect)!;
          const room = treesWithin(QUALITY[q].budget.triangles * 0.97, f.triangles + f.shadowTriangles);
          const label = `${q} ${name} ${aspect} ${date.toISOString()}`;
          // Every frame counts, those drawn while tile work is pending too.
          for (let step = 0; step < 200; step++) {
            const trees = forest.update(f.target, mpp, (k) => view.lodOf(k), room);
            expect(f.triangles + f.shadowTriangles + trees.triangles + trees.shadowTriangles, label)
              .toBeLessThanOrEqual(QUALITY[q].budget.triangles);
            // Terrain tiles and tree meshes in both passes, the base block and the sky dome.
            expect(f.tiles + f.shadowTiles + 2 + trees.meshes + trees.casters, label).toBeLessThanOrEqual(QUALITY[q].budget.calls);
            if (!trees.pending) break;
          }
        }
      }
    }
    view.dispose();
    forest.dispose();
  }
});

test('the forest alone, wherever the camera is, takes at most half the triangle budget and 30% of the calls', () => {
  for (const q of ['low', 'medium', 'high'] as Quality[]) {
    // Every tree drawn twice, once into the shadow map.
    expect(QUALITY[q].treeCap * TREE_TRIANGLES * 2).toBeLessThanOrEqual(0.5 * QUALITY[q].budget.triangles);
    const forest = new ForestView(drawn, density, q);
    let most = 0;
    for (let x = -hf.proj.sizeX / 2; x <= hf.proj.sizeX / 2; x += 800) {
      for (let z = -hf.proj.sizeZ / 2; z <= hf.proj.sizeZ / 2; z += 800) {
        for (let step = 0; step < 200; step++) {
          const trees = forest.update({ x, z }, 1, () => 2);
          expect(trees.trees).toBeLessThanOrEqual(QUALITY[q].treeCap);
          most = Math.max(most, trees.meshes + trees.casters);
          if (!trees.pending) break;
        }
      }
    }
    expect(most).toBeLessThanOrEqual(0.3 * QUALITY[q].budget.calls);
    forest.dispose();
  }
}, 180_000);

test('only tiles in view or casting a shadow are drawn, at the level of detail their distance calls for', () => {
  const view = new TerrainView(drawn, 'medium');
  const sky = new SkyRig(new Scene(), QUALITY.medium.shadowMap);
  const f = frameFor(view, sky, 'zugspitze', ASPECTS.portrait, new Date('2026-12-21T12:30:00Z'));
  const tiles = view.object.children.filter((c): c is Mesh => c.name.startsWith('tile-'));
  expect(tiles).toHaveLength(20);
  const shown = tiles.filter((m) => m.visible);
  expect(shown.length).toBeGreaterThan(0);
  expect(shown.length).toBeLessThan(20);
  expect(f.tiles).toBeLessThanOrEqual(shown.length);
  // Vertex count of a tile at each lod: the (n + 1)^2 grid and four skirt edges of n + 1.
  const lodOf = (g: BufferGeometry) => {
    const count = g.getAttribute('position').count;
    return [0, 1, 2, 3, 4].find((lod) => { const side = (256 >> lod) + 1; return side * side + 4 * side === count; });
  };
  const lods = shown.map((m) => lodOf(m.geometry));
  expect(new Set(lods).size).toBeGreaterThan(1);
  const tileList = makeTiles(drawn);
  shown.forEach((m, k) => {
    const t = tileList.find((tile) => m.name === `tile-${tile.ix}-${tile.iz}`)!;
    const centre = new Vector3(t.cx, (t.minY + t.maxY) / 2, t.cz);
    expect(lods[k]).toBe(lodFor(f.camera.position.distanceTo(centre), QUALITY.medium.lodD0));
  });
  for (const m of tiles) {
    if (m.castShadow) {
      expect(m.visible).toBe(true);
      expect(lodOf(m.geometry)).toBeLessThanOrEqual(MAX_SHADOW_LOD);
    }
  }
});

test('changing quality releases built geometry', () => {
  const view = new TerrainView(drawn, 'high');
  const sky = new SkyRig(new Scene(), QUALITY.high.shadowMap);
  frameFor(view, sky, 'classic', ASPECTS.landscape, new Date('2026-12-21T12:30:00Z'));
  const tiles = view.object.children.filter((c): c is Mesh => c.name.startsWith('tile-'));
  const built = tiles.filter((m) => m.visible).map((m) => m.geometry);
  let disposed = 0;
  for (const g of built) g.addEventListener('dispose', () => disposed++);
  view.setQuality('low');
  expect(disposed).toBe(built.length);
  expect(tiles.every((m) => !m.visible)).toBe(true);
});

test('base block walls and floor face outwards', () => {
  const view = new TerrainView(drawn, 'low');
  const base = view.object.getObjectByName('base') as Mesh;
  const pos = base.geometry.getAttribute('position');
  const nrm = base.geometry.getAttribute('normal');
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const n = new Vector3();
  for (let t = 0; t < pos.count; t += 3) {
    a.fromBufferAttribute(pos, t);
    b.fromBufferAttribute(pos, t + 1).sub(a);
    c.fromBufferAttribute(pos, t + 2).sub(a);
    expect(b.cross(c).dot(n.fromBufferAttribute(nrm, t))).toBeGreaterThan(0);
  }
  // The floor lies below the lowest terrain; the walls reach up to the terrain edge.
  let lo = Infinity;
  let hi = -Infinity;
  for (let k = 0; k < pos.count; k++) { lo = Math.min(lo, pos.getY(k)); hi = Math.max(hi, pos.getY(k)); }
  expect(lo).toBeLessThan(hf.meta.minElev - 100);
  expect(hi).toBeGreaterThan(hf.meta.minElev + 500);
});

test('tile geometry marks how far each vertex hangs below the surface', () => {
  const view = new TerrainView(drawn, 'medium');
  const sky = new SkyRig(new Scene(), QUALITY.medium.shadowMap);
  frameFor(view, sky, 'classic', ASPECTS.portrait, new Date('2026-12-21T12:30:00Z'));
  const mesh = view.object.children.find((c): c is Mesh => c.name.startsWith('tile-') && c.visible)!;
  const skirt = mesh.geometry.getAttribute('skirt');
  const pos = mesh.geometry.getAttribute('position');
  const side = Math.sqrt(pos.count + 4) - 2; // pos.count = side^2 + 4 side
  for (let v = 0; v < side * side; v++) expect(skirt.getX(v)).toBe(0);
  for (let v = side * side; v < pos.count; v++) expect(skirt.getX(v)).toBeGreaterThanOrEqual(59.9);
  expect(mesh.customDepthMaterial).toBeDefined();
});
