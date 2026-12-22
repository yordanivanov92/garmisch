import { Box3, BufferAttribute, BufferGeometry, Matrix4, MeshBasicMaterial, MeshDepthMaterial, OrthographicCamera, PerspectiveCamera, Raycaster,
  Vector3, Vector4, type DataTexture, type WebGLRenderer } from 'three';
import { expect, test } from 'vitest';
import { MergedBatchedMesh, withCopies, type Merge } from '../../src/mergedBatch';
import { PAGE } from '../../src/mergedDraws';

// A batched mesh without WEBGL_multi_draw (src/mergedBatch.ts) against the same mesh with it, through the same changes:
// one draw a pass, of the same triangles of the same instances (in the same order, for a blended mesh).

interface Internals {
  _geometryInfo: { vertexStart: number; start: number; count: number }[];
  _instanceInfo: { geometryIndex: number }[];
  _indirectTexture: DataTexture; _multiDrawStarts: Int32Array; _multiDrawCounts: Int32Array; _multiDrawCount: number;
}

const renderer = { properties: { get: () => ({}) } } as unknown as WebGLRenderer;

/** What the mesh's draw calls draw now: each corner by its instance and its position there. */
function corners(mesh: MergedBatchedMesh): string[] {
  const b = mesh as unknown as Internals;
  const list = b._indirectTexture.image.data as Uint32Array;
  const index = mesh.geometry.index;
  const pos = mesh.geometry.getAttribute('position');
  const copy = mesh.geometry.getAttribute('aCopy');
  const out: string[] = [];
  for (let d = 0; d < b._multiDrawCount; d++) {
    const from = b._multiDrawStarts[d] / (index ? index.array.BYTES_PER_ELEMENT : 1);
    for (let i = from; i < from + b._multiDrawCounts[d]; i += 3) {
      const v = [0, 1, 2].map((k) => (index ? index.getX(i + k) : i + k));
      if (v[0] === v[1]) continue;
      out.push(v.map((k) => `${list[copy ? copy.getX(k) : d]}:${pos.getX(k)},${pos.getY(k)}`).join(' '));
    }
  }
  return out;
}

/** A geometry of `triangles` triangles about the origin, its corners told apart by `name`. */
function shape(name: number, triangles: number, indexed: boolean): BufferGeometry {
  const g = new BufferGeometry();
  const at = Float32Array.from({ length: 9 * triangles }, (_, i) => (i % 3 === 0 ? name / 1000 : i % 3 === 1 ? i / 1e6 : 0));
  g.setAttribute('position', new BufferAttribute(at, 3));
  if (indexed) g.setIndex(new BufferAttribute(Uint32Array.from({ length: 3 * triangles }, (_, i) => 3 * triangles - 1 - i), 1));
  return g;
}

const empty = (indexed: boolean) => shape(0, 0, indexed);

function pair(merge: Merge, indexed: boolean, transparent: boolean, vertices = 4000): MergedBatchedMesh[] {
  return [null, merge].map((m) => new MergedBatchedMesh(64, vertices, indexed ? 80 * PAGE : 0, new MeshBasicMaterial({ transparent }), empty(indexed), m));
}

/** Both passes of a frame, as three calls the mesh; what each drew. */
function frame(mesh: MergedBatchedMesh, view: PerspectiveCamera, sun: OrthographicCamera | null): { view: string[]; shadow: string[]; calls: number[] } {
  const calls: number[] = [];
  let shadow: string[] = [];
  const b = mesh as unknown as Internals;
  if (sun) {
    mesh.onBeforeShadow(renderer, mesh as never, view, sun, mesh.geometry, new MeshDepthMaterial(), null as never);
    shadow = corners(mesh);
    calls.push(b._multiDrawCount);
  }
  mesh.onBeforeRender(renderer, null as never, view, mesh.geometry, mesh.material, null as never);
  calls.push(b._multiDrawCount);
  return { view: corners(mesh), shadow, calls };
}

function cameras(x: number): { view: PerspectiveCamera; sun: OrthographicCamera } {
  const view = new PerspectiveCamera(30, 0.5, 0.1, 100);
  view.position.set(x, 0, 30);
  view.updateMatrixWorld();
  const sun = new OrthographicCamera(-6, 6, 6, -6, 0, 100);
  sun.position.set(x + 5, 0, 40);
  sun.updateProjectionMatrix();
  sun.updateMatrixWorld();
  return { view, sun };
}

const place = (k: number) => new Matrix4().setPosition((k * 7) % 24 - 12, (k * 5) % 8 - 4, (k * 3) % 11);

test('a blended mesh whose instances share geometries: the same triangles in the same order, in one draw a pass', () => {
  const meshes = pair('ordered', false, true, 400);
  const runs: string[][][] = [];
  for (const mesh of meshes) {
    const kinds = [5, 11, 2].map((n, k) => mesh.addGeometry(shape(k + 1, n, false)));
    for (let k = 0; k < 40; k++) {
      const i = mesh.addInstance(kinds[k % 3]);
      mesh.setMatrixAt(i, place(k));
      mesh.setColorAt(i, new Vector4(1, 0, k, 0));
      mesh.setVisibleAt(i, k % 4 !== 0);
    }
    const out: string[][] = [];
    for (let step = 0; step < 30; step++) {
      // They come and go, and change their geometry (the carriers' pool).
      mesh.setVisibleAt((step * 11) % 40, step % 2 === 0);
      mesh.setGeometryIdAt((step * 7) % 40, kinds[step % 3]);
      mesh.setMatrixAt((step * 13) % 40, place(step + 50));
      const { view, sun } = cameras(step / 3 - 5);
      const f = frame(mesh, view, step % 5 === 4 ? null : sun);
      if (mesh !== meshes[0]) expect(Math.max(...f.calls), `draws, step ${step}`).toBe(1);
      out.push(f.view, f.shadow);
    }
    runs.push(out);
  }
  expect(runs[1]).toEqual(runs[0]);
  expect(Math.max(...runs[0].map((o) => o.length))).toBeGreaterThan(50);
});

test('an opaque mesh of large slots: the same triangles in one draw a pass, slots left out of the shadow pass left out', () => {
  const runs = pair('paged', true, false, 40_000).map((mesh, which) => {
    const slots: { g: number; i: number }[] = [];
    const out: string[][] = [];
    for (let step = 0; step < 40; step++) {
      if (step < 20) {
        const g = mesh.addGeometry(shape(step + 1, 100 + 17 * step, true), 1400, 4 * PAGE);
        const i = mesh.addInstance(g);
        mesh.setMatrixAt(i, place(step));
        slots.push({ g, i });
      } else {
        // A slot goes, another geometry takes its room.
        const s = slots[(step * 3) % 20];
        mesh.deleteInstance(s.i);
        mesh.setGeometryAt(s.g, shape(100 + step, 60 + step, true));
        s.i = mesh.addInstance(s.g);
        mesh.setMatrixAt(s.i, place(step));
      }
      const { view, sun } = cameras(step / 4 - 5);
      const hidden = which === 0 ? slots.filter((_, k) => k % 6 === 1).map((s) => s.i) : [];
      mesh.noShadow = slots.filter((_, k) => k % 6 === 1).map((s) => s.i);
      // (With multi-draw the buildings' mesh hides them itself, buildingView.ts CastingMesh.)
      const both = { view: [] as string[], shadow: [] as string[], calls: [] as number[] };
      for (const i of hidden) mesh.setVisibleAt(i, false);
      if (which === 0) both.shadow = frame(mesh, view, sun).shadow;
      for (const i of hidden) mesh.setVisibleAt(i, true);
      const f = frame(mesh, view, sun);
      if (which === 1) both.shadow = f.shadow;
      out.push(f.view.sort(), both.shadow.sort());
      if (which === 1) expect(f.calls.every((c) => c <= 1), `draws, step ${step}`).toBe(true);
    }
    return out;
  });
  expect(runs[1]).toEqual(runs[0]);
  expect(Math.max(...runs[0].map((o) => o.length))).toBeGreaterThan(1000);
});

/** A roof of 2 x 2 m in two pages and more of triangles, `up` m above its instance; its indices start past its first vertices. */
function roof(up: number, indexed: boolean): BufferGeometry {
  const n = 12;
  const tiles: number[] = [];
  const index: number[] = [];
  const at = (x: number, y: number) => [2 * x / n - 1, 2 * y / n - 1, up];
  for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) {
    const corners = [at(x, y), at(x + 1, y), at(x + 1, y + 1), at(x, y + 1)];
    if (indexed) index.unshift(...[0, 1, 2, 0, 2, 3].map((k) => tiles.length / 3 + k));
    for (const k of indexed ? [0, 1, 2, 3] : [0, 1, 2, 0, 2, 3]) tiles.push(...corners[k]);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(tiles), 3));
  if (indexed) g.setIndex(index);
  return g;
}

/** Straight down on every instance's place, a little off its middle: what is hit, by whose it is and where. */
function hits(mesh: MergedBatchedMesh): string[] {
  const out: string[] = [];
  for (let k = 0; k < 30; k++) {
    const from = new Vector3().setFromMatrixPosition(place(k)).add(new Vector3(0.3, -0.45, 0)).setZ(40);
    for (const h of new Raycaster(from, new Vector3(0, 0, -1)).intersectObject(mesh)) {
      out.push(`${k}: ${h.batchId} ${h.distance.toFixed(4)} ${h.point.toArray().map((v) => v.toFixed(4)).join(',')} ${h.faceIndex}`);
    }
  }
  return out;
}

for (const merge of ['paged', 'ordered'] as const) {
  test(`${merge}: a ray hits what it hits with multi-draw, before a draw, after one, and after the geometries changed`, () => {
    const indexed = merge === 'paged';
    const runs = pair(merge, indexed, !indexed, 40_000).map((mesh) => {
      const kinds = [1, 2, 3].map((up) => mesh.addGeometry(roof(up, indexed), 900, indexed ? 3 * PAGE : -1));
      // (A paged mesh's geometries are drawn as one instance each.)
      for (let k = 3; k < 12; k++) kinds.push(indexed ? mesh.addGeometry(roof(1 + k / 10, true), 900, 3 * PAGE) : kinds[k % 3]);
      kinds.forEach((g, k) => mesh.setMatrixAt(mesh.addInstance(g), place(k)));
      mesh.setVisibleAt(4, false);
      const { view, sun } = cameras(0);
      const out = [hits(mesh)];
      frame(mesh, view, sun);
      out.push(hits(mesh));
      // Another geometry in a slot already hit, or for an instance; then the view moved on: the list is laid out otherwise.
      if (indexed) mesh.setGeometryAt(kinds[1], roof(5, true));
      else mesh.setGeometryIdAt(1, kinds[2]);
      frame(mesh, cameras(4).view, null);
      out.push(hits(mesh));
      const box = new Box3();
      out.push(kinds.map((g) => mesh.getBoundingBoxAt(g, box)!.max.toArray().join(',')));
      // (And the rays changed nothing of what is drawn; the paged list's order is its own.)
      return { out, drawn: frame(mesh, view, sun).view.sort() };
    });
    expect(runs[1]).toEqual(runs[0]);
    expect(runs[0].out[0].length).toBeGreaterThanOrEqual(11);
  });
}

test('with multi-draw the mesh is left as it was: no attribute of ours, three\'s own draws', () => {
  const [mesh] = pair('paged', true, false);
  expect(mesh.geometry.getAttribute('aCopy')).toBeUndefined();
  for (let k = 0; k < 3; k++) mesh.addInstance(mesh.addGeometry(shape(k + 1, 4, true)));
  mesh.onBeforeRender(renderer, null as never, cameras(0).view, mesh.geometry, mesh.material, null as never);
  expect((mesh as unknown as Internals)._multiDrawCount).toBe(3);
});

test('the shaders read whose a vertex is from the vertex, in whatever they add after three\'s batching functions too', () => {
  const s = withCopies('#include <batching_pars_vertex>\nfloat ours() { return float(gl_DrawID); }');
  expect(s.indexOf('#define gl_DrawID int(aCopy')).toBeGreaterThan(s.indexOf('#include <batching_pars_vertex>'));
  expect(s.indexOf('float ours')).toBeGreaterThan(s.indexOf('#define gl_DrawID'));
});
