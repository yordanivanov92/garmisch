import { BufferGeometry, Mesh, PerspectiveCamera, Scene, Vector3 } from 'three';
import { expect, test } from 'vitest';
import { placeCamera } from '../../src/app';
import { clampState, PRESETS, presetState, type PresetName } from '../../src/camera/mapCamera';
import { QUALITY, type Quality } from '../../src/quality';
import { SkyRig } from '../../src/sky/skyRig';
import { GARMISCH, lightingFor, sunPosition } from '../../src/sky/sun';
import { MAX_SHADOW_LOD, TerrainView, tileTriangles } from '../../src/terrain/terrainView';
import { buildTileGeometry, lodFor, makeTiles, MAX_LOD } from '../../src/terrain/tiles';
import { hf } from './terrain';

const ASPECTS = { portrait: 412 / 915, landscape: 915 / 412 };

/** Sun times across the year: every hour of the solstices and equinoxes, day and night. */
const TIMES: Date[] = [];
for (const day of ['2026-12-21', '2026-03-20', '2026-06-21', '2026-09-23']) {
  for (let h = 0; h < 24; h++) TIMES.push(new Date(`${day}T${String(h).padStart(2, '0')}:20:00Z`));
}

function frameFor(view: TerrainView, sky: SkyRig, name: PresetName, aspect: number, date: Date) {
  const cam = new PerspectiveCamera(32, aspect, 1, 1000);
  const s = clampState(presetState(name, hf), hf);
  const { target, domeRadius } = placeCamera(cam, s, hf);
  const sun = sunPosition(date, GARMISCH.lat, GARMISCH.lon);
  const l = lightingFor(sun.azimuthRad, sun.elevationRad);
  sky.update(l, l.lightDir, { target, distance: s.distance, cameraPosition: cam.position, domeRadius, minY: hf.meta.minElev, maxY: hf.meta.maxElev });
  return Object.assign(view.update(cam, sky.shadowCamera), { camera: cam });
}

test('tileTriangles counts the triangles of the built geometry', () => {
  const tile = makeTiles(hf)[9];
  for (let lod = 0; lod <= MAX_LOD; lod++) {
    expect(buildTileGeometry(hf, tile, lod).index!.count / 3).toBe(tileTriangles(lod));
  }
});

test('terrain stays within 40% of the triangle budget in every preset, both orientations, all day and night', () => {
  for (const q of ['low', 'medium', 'high'] as Quality[]) {
    const view = new TerrainView(hf, q);
    const sky = new SkyRig(new Scene(), QUALITY[q].shadowMap);
    for (const name of Object.keys(PRESETS) as PresetName[]) {
      for (const aspect of Object.values(ASPECTS)) {
        for (const date of TIMES) {
          const f = frameFor(view, sky, name, aspect, date);
          expect(f.triangles).toBeGreaterThan(10_000);
          expect(f.triangles + f.shadowTriangles, `${q} ${name} ${aspect} ${date.toISOString()}`)
            .toBeLessThanOrEqual(0.4 * QUALITY[q].budget.triangles);
          // Tiles in both passes, the base block and the sky dome: within the whole-frame call budget with room to spare.
          expect(f.tiles + f.shadowTiles + 2).toBeLessThanOrEqual(0.7 * QUALITY[q].budget.calls);
        }
      }
    }
    view.dispose();
  }
});

test('only tiles in view or casting a shadow are drawn, at the level of detail their distance calls for', () => {
  const view = new TerrainView(hf, 'medium');
  const sky = new SkyRig(new Scene(), QUALITY.medium.shadowMap);
  const f = frameFor(view, sky, 'zugspitze', ASPECTS.portrait, new Date('2026-12-21T12:30:00Z'));
  const tiles = view.object.children.filter((c): c is Mesh => c.name.startsWith('tile-'));
  expect(tiles).toHaveLength(42);
  const drawn = tiles.filter((m) => m.visible);
  expect(drawn.length).toBeGreaterThan(0);
  expect(drawn.length).toBeLessThan(42);
  expect(f.tiles).toBeLessThanOrEqual(drawn.length);
  // Vertex count of a tile at each lod: the (n + 1)^2 grid and four skirt edges of n + 1.
  const lodOf = (g: BufferGeometry) => {
    const count = g.getAttribute('position').count;
    return [0, 1, 2, 3, 4].find((lod) => { const side = (256 >> lod) + 1; return side * side + 4 * side === count; });
  };
  const lods = drawn.map((m) => lodOf(m.geometry));
  expect(new Set(lods).size).toBeGreaterThan(1);
  const tileList = makeTiles(hf);
  drawn.forEach((m, k) => {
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
  const view = new TerrainView(hf, 'high');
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
  const view = new TerrainView(hf, 'low');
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
    const face = b.cross(c);
    if (face.lengthSq() === 0) continue; // a wall step where the terrain edge meets the bottom
    expect(face.dot(n.fromBufferAttribute(nrm, t))).toBeGreaterThan(0);
  }
  // The floor lies below the lowest terrain; the walls reach up to the terrain edge.
  let lo = Infinity;
  let hi = -Infinity;
  for (let k = 0; k < pos.count; k++) { lo = Math.min(lo, pos.getY(k)); hi = Math.max(hi, pos.getY(k)); }
  expect(lo).toBeLessThan(hf.meta.minElev - 100);
  expect(hi).toBeGreaterThan(hf.meta.minElev + 500);
});

test('tile geometry marks how far each vertex hangs below the surface', () => {
  const view = new TerrainView(hf, 'medium');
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
