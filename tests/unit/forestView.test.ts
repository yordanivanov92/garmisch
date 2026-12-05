import { InstancedMesh, Matrix4, Vector3 } from 'three';
import { expect, test, vi } from 'vitest';
import { presetState } from '../../src/camera/mapCamera';
import { buildTreeGeometry, FADE_SHARE, ForestView, TREE_RIM_RADIUS, TREE_TRIANGLES, TREES_FULL_MPP, TREES_NONE_MPP, TREES_RAMP_S, treesWithin } from '../../src/forest/forestView';
import { buildDensityMap, placeTrees } from '../../src/forest/placement';
import { QUALITY, type Quality } from '../../src/quality';
import { makeTiles } from '../../src/forest/tiles';
import { drawn, hf } from './terrain';

// Tiles of the map as drawn are 5 km across: placing their forest takes seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

// placeTrees is watched (and still runs) to see how many tiles each update places.
vi.mock('../../src/forest/placement', async (original) => {
  const m = await original<typeof import('../../src/forest/placement')>();
  return { ...m, placeTrees: vi.fn(m.placeTrees) };
});
const placed = vi.mocked(placeTrees);
// The ground: the logic grid, each version 0.5 m lower than the one before so that a new version moves every tree.
// Watched to count the grounding each update does (seven surface reads per tree).
const surfaceAt = (x: number, z: number, version: number) => hf.heightAt(x, z) - 0.5 * version;
const ground = { heightAt: vi.fn(surfaceAt) };
const surfaceReads = ground.heightAt;

const density = buildDensityMap(hf);
const tiles = makeTiles(drawn);
/** A thickly wooded basin under the Kreuzeck (where the classic preset looked before it was re-framed). */
const centre = hf.proj.toWorld(47.456, 11.064);
/** Ground metres per pixel at the target: close enough for every tree to be drawn. */
const MPP = 2;

type Update = Parameters<ForestView['update']>;
/** Updates until the forest has finished its tile work, as the app does before a frame counts as complete. */
function settle(f: ForestView, ...args: Update) {
  for (let i = 0; i < 200; i++) {
    const frame = f.update(...args);
    if (!frame.pending) return frame;
  }
  throw new Error('the forest never settled');
}

const meshesOf = (f: ForestView) => f.object.children.filter((c): c is InstancedMesh => c instanceof InstancedMesh);
const tileOf = (m: InstancedMesh) => tiles.findIndex((t) => m.name === `trees-${t.ix}-${t.iz}`);

test('the tree model has 18 triangles', () => {
  const g = buildTreeGeometry();
  expect(g.getAttribute('position').count / 3).toBe(TREE_TRIANGLES);
  expect(TREE_TRIANGLES).toBeLessThanOrEqual(18);
});

test('tree faces point outwards and up', () => {
  const g = buildTreeGeometry();
  const pos = g.getAttribute('position');
  const nrm = g.getAttribute('normal');
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  for (let t = 0; t < pos.count; t += 3) {
    a.fromBufferAttribute(pos, t);
    b.fromBufferAttribute(pos, t + 1).sub(a);
    c.fromBufferAttribute(pos, t + 2).sub(a);
    const n = new Vector3().fromBufferAttribute(nrm, t);
    expect(b.clone().cross(c).normalize().dot(n)).toBeCloseTo(1, 5);
    expect(n.y).toBeGreaterThan(0);
  }
});

test('never more trees than the cap, thinned evenly over the tiles', () => {
  for (const q of ['low', 'medium', 'high'] as const) {
    const f = new ForestView(drawn, density, q, ground);
    const frame = settle(f, centre, MPP, () => 1);
    expect(frame.trees).toBeLessThanOrEqual(QUALITY[q].treeCap);
    // The basin is wooded enough to reach the cap; the cap is kept with some room to spare
    // (see CAP_GRID_M), so the forest is thinned to a little under it.
    expect(frame.trees).toBeGreaterThan(QUALITY[q].treeCap * 0.8);
    expect(frame.triangles).toBe(frame.trees * TREE_TRIANGLES);
    // Every tile keeps the same share of its trees: the drawn trees of each tile are those ranked below one threshold.
    const ranks = meshesOf(f).map((m) => {
      const col = m.instanceColor!.array;
      let hi = 0;
      for (let i = 0; i < m.count; i++) hi = Math.max(hi, col[i * 3]);
      return hi;
    });
    for (const r of ranks) expect(r).toBeLessThan(f.share.value + 0.2);
    if (meshesOf(f).length > 1) expect(Math.max(...ranks) - Math.min(...ranks)).toBeLessThan(0.05);
  }
});

test('panning thins the forest smoothly: the share drawn changes a little at a time, the cap always kept', () => {
  const f = new ForestView(drawn, density, 'low', ground);
  settle(f, centre, MPP, () => 1);
  let last = -1;
  let thinned = 0;
  for (let step = 0; step <= 300; step++) {
    // One update per frame, as in the app: tiles ahead are placed in time, so the pan never waits on them.
    const frame = f.update({ x: centre.x + 10 * step, z: centre.z - 4 * step }, MPP, () => 1);
    expect(frame.pending).toBe(false);
    expect(frame.trees).toBeLessThanOrEqual(QUALITY.low.treeCap);
    // Steps of about 11 m: the threshold follows the target continuously, with no jump where trees are chosen again.
    if (last >= 0) expect(Math.abs(f.share.value - last)).toBeLessThan(0.025);
    if (f.share.value < 1) thinned++;
    last = f.share.value;
  }
  expect(thinned).toBeGreaterThan(50); // the path crosses woods dense enough to thin
});

test('trees are chosen within reach of the target and fade out over the outer ring', () => {
  const f = new ForestView(drawn, density, 'medium', ground);
  settle(f, centre, MPP, () => 1);
  const r = QUALITY.medium.treeDistance;
  expect(f.fade.value.toArray()).toEqual([centre.x, centre.z, r * (1 - FADE_SHARE), r]);
  const m = new Matrix4();
  for (const mesh of meshesOf(f)) {
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, m);
      const e = m.elements;
      expect(Math.hypot(e[12] - centre.x, e[14] - centre.z)).toBeLessThan(r + 200);
    }
  }
});

test('trees stand on the ground: sunk just below their lowest rim corner, never floating', () => {
  const f = new ForestView(drawn, density, 'medium', ground);
  for (const lod of [0, 2, 4]) {
    settle(f, centre, MPP, () => lod);
    const m = new Matrix4();
    let checked = 0;
    for (const mesh of meshesOf(f)) {
      for (let i = 0; i < mesh.count; i += 7) {
        mesh.getMatrixAt(i, m);
        const e = m.elements;
        const h = e[5];
        expect(h).toBeGreaterThanOrEqual(14);
        expect(h).toBeLessThanOrEqual(26);
        const centreY = surfaceAt(e[12], e[14], lod);
        expect(e[13]).toBeLessThanOrEqual(centreY);
        // Each corner of the bottom rim, placed through the instance matrix, is at or below the surface under it.
        let lowest = Infinity;
        for (let c = 0; c < 6; c++) {
          const a = (c * Math.PI) / 3;
          const p = new Vector3(TREE_RIM_RADIUS * Math.cos(a), 0, TREE_RIM_RADIUS * Math.sin(a)).applyMatrix4(m);
          const under = surfaceAt(p.x, p.z, lod);
          expect(p.y).toBeLessThanOrEqual(under + 1e-3);
          lowest = Math.min(lowest, under);
        }
        // ...and the tree is sunk no deeper than needed for that.
        expect(lowest - e[13]).toBeLessThan(0.31);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(500);
  }
});

test('a tile whose ground changes puts its trees back on it', () => {
  const f = new ForestView(drawn, density, 'medium', ground);
  settle(f, centre, MPP, () => 0);
  const mesh = meshesOf(f)[0];
  const k = tileOf(mesh);
  const before = mesh.instanceMatrix.array[13];
  settle(f, centre, MPP, (j) => (j === k ? 3 : 0));
  const m = new Matrix4();
  mesh.getMatrixAt(0, m);
  expect(m.elements[13]).not.toBe(before);
  expect(m.elements[13]).toBeLessThanOrEqual(surfaceAt(m.elements[12], m.elements[14], 3));
});

test('as trees shrink on screen the forest thins to none, and the tint takes over', () => {
  const f = new ForestView(drawn, density, 'high', ground);
  const near = settle(f, centre, TREES_FULL_MPP, () => 2);
  expect(near.trees).toBeGreaterThan(0);
  const mid = settle(f, centre, (TREES_FULL_MPP + TREES_NONE_MPP) / 2, () => 2);
  expect(mid.trees).toBeGreaterThan(0);
  expect(mid.trees).toBeLessThan(near.trees);
  expect(f.share.value).toBeGreaterThan(0);
  expect(f.share.value).toBeLessThan(1);
  const far = settle(f, centre, TREES_NONE_MPP, () => 2);
  expect(far).toEqual({ meshes: 0, trees: 0, triangles: 0, casters: 0, shadowTriangles: 0, pending: false, fading: false });
  expect(f.share.value).toBe(0);
  expect(meshesOf(f)).toHaveLength(0);
});

test('small moves keep the chosen trees; larger ones choose again', () => {
  const f = new ForestView(drawn, density, 'medium', ground);
  settle(f, centre, MPP, () => 1);
  const mesh = meshesOf(f)[0];
  const version = mesh.instanceMatrix.version;
  settle(f, { x: centre.x + 30, z: centre.z }, MPP, () => 1);
  expect(mesh.instanceMatrix.version).toBe(version);
  settle(f, { x: centre.x + 300, z: centre.z }, MPP, () => 1);
  expect(mesh.instanceMatrix.version).toBeGreaterThan(version);
});

test('changing quality releases the tree meshes and applies the new cap', () => {
  const f = new ForestView(drawn, density, 'high', ground);
  settle(f, centre, MPP, () => 1);
  const meshes = meshesOf(f);
  let disposed = 0;
  for (const m of meshes) m.addEventListener('dispose', () => disposed++);
  f.setQuality('low');
  expect(disposed).toBe(meshes.length);
  expect(meshesOf(f)).toHaveLength(0);
  expect(settle(f, centre, MPP, () => 1).trees).toBeLessThanOrEqual(QUALITY.low.treeCap);
});

test('the forest keeps within the room the frame leaves it, thinning evenly', () => {
  expect(treesWithin(1000, 280)).toBe(20);
  expect(treesWithin(1000, 2000)).toBe(0);
  const f = new ForestView(drawn, density, 'high', ground);
  const full = settle(f, centre, MPP, () => 1);
  const tight = settle(f, centre, MPP, () => 1, 5000);
  expect(tight.trees).toBeLessThanOrEqual(5000);
  expect(tight.trees).toBeGreaterThan(4500);
  expect(tight.meshes).toBe(full.meshes);
  expect(settle(f, centre, MPP, () => 1, 0).trees).toBe(0);
  // Room grows back: so do the trees.
  expect(settle(f, centre, MPP, () => 1).trees).toBe(full.trees);
});

test('trees too small to see: no tile is placed, nothing is drawn, the tint carries the forest', () => {
  placed.mockClear();
  const f = new ForestView(drawn, density, 'high', ground);
  for (const mpp of [TREES_NONE_MPP, 40, 400]) {
    expect(f.update(centre, mpp, () => 4)).toEqual({ meshes: 0, trees: 0, triangles: 0, casters: 0, shadowTriangles: 0, pending: false, fading: false });
    expect(f.share.value).toBe(0);
  }
  expect(placed).not.toHaveBeenCalled();
  // Zooming out from trees drops their meshes, again without placing anything.
  settle(f, centre, MPP, () => 2);
  expect(meshesOf(f).length).toBeGreaterThan(0);
  placed.mockClear();
  expect(f.update({ x: centre.x + 5000, z: centre.z }, TREES_NONE_MPP, () => 4).trees).toBe(0);
  expect(meshesOf(f)).toHaveLength(0);
  expect(placed).not.toHaveBeenCalled();
});

test('tiles are placed at most one per update, and the forest is drawn complete once they are', () => {
  for (const q of ['low', 'high'] as const) {
    placed.mockClear();
    const f = new ForestView(drawn, density, q, ground);
    let updates = 0;
    let frame;
    do {
      const before = placed.mock.calls.length;
      frame = f.update(centre, MPP, () => 1);
      expect(placed.mock.calls.length - before).toBeLessThanOrEqual(1);
      updates++;
    } while (frame.pending && updates < 200);
    expect(frame.pending).toBe(false);
    expect(updates).toBeGreaterThan(2); // several tiles were needed: the work was spread
    expect(frame.trees).toBeGreaterThan(QUALITY[q].treeCap * 0.8);
    expect(frame).toEqual(f.update(centre, MPP, () => 1));
  }
});

test('a jump across the map places one tile per update, and a change of ground grounds one tile per update', () => {
  const f = new ForestView(drawn, density, 'medium', ground);
  settle(f, centre, MPP, () => 1);
  const far = { x: centre.x - 9000, z: centre.z + 6000 };
  placed.mockClear();
  let frame;
  let updates = 0;
  do {
    const before = placed.mock.calls.length;
    frame = f.update(far, MPP, () => 1);
    expect(placed.mock.calls.length - before).toBeLessThanOrEqual(1);
    updates++;
  } while (frame.pending && updates < 200);
  expect(frame.pending).toBe(false);
  expect(placed).toHaveBeenCalled();
  // The ground of every tile in reach changes at once: the trees are grounded again over several
  // updates, one tile's trees per update, and only then all stand on the new surface.
  const mostTrees = Math.max(...tiles.map((t) => placeTrees(drawn, density, t, Number.MAX_SAFE_INTEGER).length));
  updates = 0;
  do {
    const before = surfaceReads.mock.calls.length;
    frame = f.update(far, MPP, () => 3);
    expect(surfaceReads.mock.calls.length - before).toBeLessThanOrEqual(7 * mostTrees);
    updates++;
  } while (frame.pending && updates < 200);
  expect(frame.pending).toBe(false);
  expect(updates).toBeGreaterThan(1); // two wooded tiles in reach there: one each
  const m = new Matrix4();
  for (const mesh of meshesOf(f)) {
    mesh.getMatrixAt(0, m);
    expect(m.elements[13]).toBeLessThanOrEqual(surfaceAt(m.elements[12], m.elements[14], 3));
  }
});

test('placed tiles far behind are released', () => {
  const f = new ForestView(drawn, density, 'medium', ground);
  settle(f, centre, MPP, () => 1);
  settle(f, { x: centre.x - 12000, z: centre.z + 9000 }, MPP, () => 1);
  placed.mockClear();
  settle(f, centre, MPP, () => 1);
  // Coming back, the tiles around the start are placed afresh: they had been let go.
  expect(placed).toHaveBeenCalled();
});

/** Live frames at 60 per second. */
const DT = 1 / 60;
/** Most the shown share may change in one live frame: the full range over no less than 0.3 s. */
const MAX_STEP = DT / 0.3 + 1e-9;

test('a jump in live mode: the tint covers until the trees there are ready, then they grow in over a short time', () => {
  expect(TREES_RAMP_S).toBeGreaterThanOrEqual(0.3);
  expect(TREES_RAMP_S).toBeLessThanOrEqual(0.5);
  const farchant = presetState('farchant', hf);
  const there = { x: farchant.tx, z: farchant.tz };
  // The settled look there, as in still mode.
  const still = new ForestView(drawn, density, 'high', ground);
  settle(still, there, MPP, () => 1);
  const final = still.share.value;
  expect(final).toBeGreaterThan(0.5);

  const f = new ForestView(drawn, density, 'high', ground);
  settle(f, centre, MPP, () => 1);
  expect(f.share.value).toBeGreaterThan(0.5);
  let frame;
  let pending = 0;
  do {
    frame = f.update(there, MPP, () => 1, Infinity, DT);
    // The trees chosen at the old view do not reach here: the canopy tint shows the forest, not bare floor.
    if (frame.pending) { expect(f.share.value).toBe(0); pending++; }
  } while (frame.pending && pending < 200);
  expect(pending).toBeGreaterThan(1);
  // Ready: the trees grow in, no faster than over 0.3 s, and are all there within 0.5 s.
  const shares = [f.share.value];
  for (let i = 0; i < 40; i++) {
    f.update(there, MPP, () => 1, Infinity, DT);
    shares.push(f.share.value);
  }
  expect(shares[0]).toBeLessThan(0.1);
  for (let i = 1; i < shares.length; i++) expect(Math.abs(shares[i] - shares[i - 1])).toBeLessThanOrEqual(MAX_STEP);
  expect(shares[30]).toBeCloseTo(final, 6);
  expect(f.update(there, MPP, () => 1, Infinity, DT)).toEqual(still.update(there, MPP, () => 1));
  // And back: on the update that chooses the trees there, they start growing in from none.
  while (f.update(centre, MPP, () => 1, Infinity, DT).pending) expect(f.share.value).toBe(0);
  expect(f.share.value).toBeLessThanOrEqual(MAX_STEP);
  for (let i = 0; i < 40; i++) {
    const before = f.share.value;
    f.update(centre, MPP, () => 1, Infinity, DT);
    expect(Math.abs(f.share.value - before)).toBeLessThanOrEqual(MAX_STEP);
  }
  expect(f.share.value).toBeGreaterThan(0.5);
});

test('in live mode, zooming out past the last trees fades them out rather than cutting them', () => {
  const f = new ForestView(drawn, density, 'medium', ground);
  settle(f, centre, MPP, () => 1);
  let last = f.share.value;
  expect(last).toBeGreaterThan(0.5);
  placed.mockClear();
  let steps = 0;
  while (meshesOf(f).length > 0 && steps < 200) {
    f.update(centre, TREES_NONE_MPP, () => 1, Infinity, DT);
    expect(last - f.share.value).toBeLessThanOrEqual(MAX_STEP);
    expect(f.share.value).toBeLessThanOrEqual(last);
    last = f.share.value;
    steps++;
  }
  expect(steps).toBeGreaterThan(10);
  expect(f.share.value).toBe(0);
  expect(placed).not.toHaveBeenCalled();
  // Zoomed out, the terrain may leave less room: trees still fading keep within it on every frame.
  settle(f, centre, MPP, () => 1);
  for (let i = 0; i < 30; i++) expect(f.update(centre, TREES_NONE_MPP, () => 1, 3000, DT).trees).toBeLessThanOrEqual(3000);
});

test('in live mode a pan stays smooth: the share drawn changes a little at a time', () => {
  const f = new ForestView(drawn, density, 'low', ground);
  settle(f, centre, MPP, () => 1);
  let last = f.share.value;
  for (let step = 0; step <= 300; step++) {
    f.update({ x: centre.x + 10 * step, z: centre.z - 4 * step }, MPP, () => 1, Infinity, DT);
    expect(Math.abs(f.share.value - last)).toBeLessThan(0.025);
    last = f.share.value;
  }
});

test('the forest alone, wherever the camera is, takes at most half the triangle budget and 30% of the calls', () => {
  for (const q of ['low', 'medium', 'high'] as Quality[]) {
    // Every tree drawn twice, once into the shadow map.
    expect(QUALITY[q].treeCap * TREE_TRIANGLES * 2).toBeLessThanOrEqual(0.5 * QUALITY[q].budget.triangles);
    // An unwatched ground: watching would record millions of reads.
    const forest = new ForestView(drawn, density, q, { heightAt: surfaceAt });
    let most = 0;
    for (let x = -hf.proj.sizeX / 2; x <= hf.proj.sizeX / 2; x += 800) {
      for (let z = -hf.proj.sizeZ / 2; z <= hf.proj.sizeZ / 2; z += 800) {
        for (let step = 0; step < 200; step++) {
          const trees = forest.update({ x, z }, 1, () => 0);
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

test('a live frame says while the trees are still fading in, and stops saying so once they are all there', () => {
  const f = new ForestView(drawn, density, 'medium', { heightAt: surfaceAt });
  const centre = hf.proj.toWorld(47.456, 11.064);
  // Place everything first (still frames), then jump out of sight and come back with live frames.
  for (let k = 0; k < 400 && f.update(centre, 1, () => 0).pending; k++);
  f.update({ x: centre.x + 50_000, z: centre.z }, 1, () => 0, Infinity, 0.016);
  const steps: boolean[] = [];
  for (let k = 0; k < 200; k++) {
    const frame = f.update(centre, 1, () => 0, Infinity, 0.016);
    if (frame.pending) continue;
    steps.push(frame.fading);
    if (!frame.fading) break;
  }
  expect(steps[0]).toBe(true);
  expect(steps.at(-1)).toBe(false);
});
