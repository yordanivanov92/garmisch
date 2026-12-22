/**
 * Batched meshes on graphics chips without WEBGL_multi_draw. There three draws each instance of a BatchedMesh with a
 * call of its own (up to 250 a frame over the towns, against a budget of 105), so the frame's calls ran out and the
 * trees, which take what is left of them, vanished. A MergedBatchedMesh made to merge draws each pass with one call
 * again, as multi-draw does, and the same triangles in it:
 *   - each vertex knows whose it is (the attribute aCopy: its geometry's id in the mesh), and the mesh's draw list
 *     (three's batchingIdTexture) says which instance that geometry is drawn as now; the shaders read it instead of
 *     gl_DrawID (withCopies);
 *   - the indices of what a pass draws lie together in one stretch of the mesh's index buffer (mergedDraws.ts), and that
 *     stretch is drawn.
 * Instances that share a geometry get a copy of it each while they are shown (a copy is kept for the next to need one).
 * What is drawn, and in which pass, is three's own choice, as with multi-draw (its culling, and its order for a blended
 * mesh): nothing is dropped, and the picture is the same.
 *
 * With the extension (merge null) it is a RowBatchedMesh, unchanged.
 */
import { BufferAttribute, BufferGeometry, DataTexture, DynamicDrawUsage, type BatchedMesh, type Box3, type Camera,
  type Intersection, type Material, type Raycaster, type Sphere, type WebGLRenderer } from 'three';
import { IN_SHADOW, IN_VIEW, OrderedDraws, PagedDraws, type DrawRange } from './mergedDraws';
import { RowBatchedMesh, RowUpdates } from './rowUpdates';

/**
 * How a mesh is drawn without multi-draw: 'paged' (many triangles, opaque: PagedDraws; its geometries are indexed, each
 * with room for whole pages, and drawn as one instance), 'ordered' (few triangles, blended: OrderedDraws; not indexed,
 * and a geometry is not written again once instances have copies of it); null: with multi-draw.
 */
export type Merge = 'paged' | 'ordered' | null;

/**
 * A batched material's vertex shader for a merged mesh: whose a vertex is comes from the vertex, not the draw. After its
 * other changes: what it adds after three's batching functions reads gl_DrawID too.
 */
export function withCopies(vertexShader: string): string {
  return vertexShader.replace('#include <batching_pars_vertex>', `attribute float aCopy;
#include <batching_pars_vertex>
#undef gl_DrawID
#define gl_DrawID int(aCopy + 0.5)`);
}

/** three's own bookkeeping of a batched mesh (not in its types). */
interface Batched {
  _geometryInfo: (DrawRange & { vertexStart: number; vertexCount: number; active: boolean })[];
  _instanceInfo: { geometryIndex: number; visible: boolean; active: boolean }[];
  _indirectTexture: DataTexture;
  _maxVertexCount: number;
  _multiDrawStarts: Int32Array; _multiDrawCounts: Int32Array; _multiDrawCount: number;
  _updateDrawParameters(camera: Camera, geometry: BufferGeometry, material: Material): void;
}

/** What a merged mesh keeps besides (null with multi-draw). */
interface Merged {
  /** The geometries' own indices (never sent), null where they are not indexed. */
  store: BufferAttribute | null;
  /** The index buffer drawn from (mergedDraws.ts): the lists' indices. */
  drawn: BufferAttribute;
  paged: PagedDraws | null;
  ordered: { view: OrderedDraws; shadow: OrderedDraws } | null;
  /** Whether the geometry carries the store now (while three writes a geometry), not the index buffer drawn from. */
  writing: boolean;
  /** By instance: the geometry drawn for it (its own geometry or a copy of it), -1 while it is hidden. */
  copyOf: number[];
  /** By geometry: the geometry it is a copy of (itself where it is none), and the copies of it not in use. */
  sourceOf: number[];
  free: number[][];
  /** By geometry: how often it was written (its indices are laid out again). */
  versions: number[];
  /** Where three writes the draw list of a pass, its instances in order (the mesh's own is by geometry). */
  scratch: DataTexture;
  rows: RowUpdates;
  /** This pass's geometries, by three's list; and for the paged list, each geometry's passes. */
  ids: number[];
  passes: number[];
  /** The geometries in the shadow pass this frame (paged), the first shadowCount: as its pass chose them, until the view is drawn. */
  shadow: number[];
  shadowCount: number;
  /** By geometry: 1 while the shadow pass is chosen, for those left out of it (noShadow); else 0. */
  leftOut: Uint8Array;
}

const emptyIndex = (capacity: number): BufferAttribute => new BufferAttribute(new Uint32Array(capacity), 1).setUsage(DynamicDrawUsage);

/** Gives a geometry to be added its vertices' aCopy (each mesh geometry has it), all `id`. */
function markCopies(g: BufferGeometry, id: number): BufferGeometry {
  return g.setAttribute('aCopy', new BufferAttribute(new Uint16Array(g.getAttribute('position').count).fill(id), 1));
}

export class MergedBatchedMesh extends RowBatchedMesh {
  /** Instances drawn in the view but left out of the shadow pass (by a merged mesh; with multi-draw, its user hides them). */
  noShadow: number[] = [];
  private readonly merged: Merged | null = null;

  constructor(maxInstanceCount: number, maxVertexCount: number, maxIndexCount: number, material: Material, template: BufferGeometry,
    readonly merge: Merge = null) {
    super(maxInstanceCount, maxVertexCount, maxIndexCount, material, merge ? markCopies(template, 0) : template);
    if (!merge) return;
    const b = this.internals;
    this.merged = { store: this.geometry.index as BufferAttribute | null, drawn: emptyIndex(0), paged: null, ordered: null,
      writing: false, copyOf: [], sourceOf: [], free: [], versions: [], scratch: new DataTexture(new Uint32Array(maxInstanceCount)),
      rows: new RowUpdates(), ids: [], passes: [], shadow: [], shadowCount: 0, leftOut: new Uint8Array(maxInstanceCount) };
    this.makeLists();
    // (Its order does not show, and three need not sort it.)
    this.sortObjects = merge === 'ordered';
    b._indirectTexture.needsUpdate = true;
  }

  private get internals(): Batched {
    return this as unknown as Batched;
  }

  /** The index buffer drawn from, with room for everything the mesh may hold, and its lists, empty. */
  private makeLists(): void {
    const m = this.merged!;
    if (m.store) {
      m.paged = new PagedDraws(m.store.count);
      m.drawn = new BufferAttribute(m.paged.indices, 1).setUsage(DynamicDrawUsage);
    } else {
      const room = this.internals._maxVertexCount;
      m.drawn = emptyIndex(2 * room);
      const indices = m.drawn.array as Uint32Array;
      m.ordered = { view: new OrderedDraws(indices, 0), shadow: new OrderedDraws(indices, room) };
    }
    this.geometry.index = m.drawn;
  }

  /** Runs what reads or writes the geometries' own indices (three's, or a compaction): on the store. */
  protected withStore<T>(run: () => T): T {
    const m = this.merged;
    if (!m || m.writing) return run();
    m.writing = true;
    this.geometry.index = m.store;
    try {
      return run();
    } finally {
      m.writing = false;
      // (Never sent: what was marked for it is let go.)
      m.store?.clearUpdateRanges();
      this.geometry.index = m.drawn;
    }
  }

  /** A geometry's indices, or where they are, changed: they are laid out again. */
  protected rewritten(geometryId: number): void {
    const v = this.merged?.versions;
    if (v) v[geometryId] = (v[geometryId] ?? 0) + 1;
  }

  override addGeometry(geometry: BufferGeometry, reservedVertices = -1, reservedIndices = -1): number {
    const m = this.merged;
    if (!m) return super.addGeometry(geometry, reservedVertices, reservedIndices);
    const room = reservedVertices < 0 ? geometry.getAttribute('position').count : reservedVertices;
    // The copies take room its user does not know of.
    if (m.ordered && this.unusedVertexCount < room) this.setGeometrySize(2 * this.internals._maxVertexCount + room, 0);
    const id = this.withStore(() => super.addGeometry(markCopies(geometry, 0), reservedVertices, reservedIndices));
    // (The draw list has a place for each geometry too.)
    if (id >= this.maxInstanceCount) this.setInstanceCount(2 * this.maxInstanceCount);
    m.sourceOf[id] = id;
    m.free[id] = [id];
    return id;
  }

  override setGeometryAt(geometryId: number, geometry: BufferGeometry): number {
    if (!this.merged) return super.setGeometryAt(geometryId, geometry);
    this.rewritten(geometryId);
    return this.withStore(() => super.setGeometryAt(geometryId, markCopies(geometry, geometryId)));
  }

  override setGeometrySize(maxVertexCount: number, maxIndexCount: number): void {
    const m = this.merged;
    if (!m) {
      super.setGeometrySize(maxVertexCount, maxIndexCount);
      return;
    }
    // (With the index buffer drawn from, which goes with it.)
    this.geometry.dispose();
    m.writing = true;
    this.geometry.index = m.store;
    super.setGeometrySize(Math.max(maxVertexCount, this.internals._maxVertexCount), maxIndexCount);
    m.writing = false;
    m.store = this.geometry.index as BufferAttribute | null;
    this.makeLists();
  }

  override setInstanceCount(maxInstanceCount: number): void {
    super.setInstanceCount(maxInstanceCount);
    if (!this.merged) return;
    this.merged.scratch = new DataTexture(new Uint32Array(maxInstanceCount));
    this.merged.leftOut = new Uint8Array(maxInstanceCount);
    // (Made anew, and not all marked again by what comes next, as the draw list is before every draw with multi-draw.)
    for (const t of this.instanceTextures()) t.needsUpdate = true;
  }

  // What reads the geometries by where they are kept reads their own indices, not the list drawn from.

  override getBoundingBoxAt(geometryId: number, target: Box3): Box3 | null {
    // (Worked out the first time, and kept.)
    if (!this.merged || this.merged.writing) return super.getBoundingBoxAt(geometryId, target);
    return this.withStore(() => super.getBoundingBoxAt(geometryId, target));
  }

  override getBoundingSphereAt(geometryId: number, target: Sphere): Sphere | null {
    if (!this.merged || this.merged.writing) return super.getBoundingSphereAt(geometryId, target);
    return this.withStore(() => super.getBoundingSphereAt(geometryId, target));
  }

  override raycast(raycaster: Raycaster, intersects: Intersection[]): void {
    this.withStore(() => super.raycast(raycaster, intersects));
  }

  override addInstance(geometryId: number): number {
    const id = super.addInstance(geometryId);
    this.take(id);
    return id;
  }

  override deleteInstance(instanceId: number): this {
    this.give(instanceId);
    return super.deleteInstance(instanceId);
  }

  override setVisibleAt(instanceId: number, visible: boolean): this {
    super.setVisibleAt(instanceId, visible);
    if (visible) this.take(instanceId);
    else this.give(instanceId);
    return this;
  }

  override setGeometryIdAt(instanceId: number, geometryId: number): this {
    super.setGeometryIdAt(instanceId, geometryId);
    if (this.merged && this.merged.copyOf[instanceId] >= 0) {
      this.give(instanceId);
      this.take(instanceId);
    }
    return this;
  }

  /** Gives a shown instance a geometry of its own to be drawn as: a free one of its geometry's copies, or a new one. */
  private take(instanceId: number): void {
    const m = this.merged;
    if (!m || m.copyOf[instanceId] >= 0) return;
    const b = this.internals;
    const source = b._instanceInfo[instanceId].geometryIndex;
    const copy = m.free[source].pop() ?? this.addCopy(source);
    m.copyOf[instanceId] = copy;
    const list = b._indirectTexture.image.data as Uint32Array;
    if (list[copy] !== instanceId) {
      list[copy] = instanceId;
      m.rows.mark(b._indirectTexture, copy);
    }
  }

  private give(instanceId: number): void {
    const m = this.merged;
    const copy = m?.copyOf[instanceId] ?? -1;
    if (!m || copy < 0) return;
    m.free[m.sourceOf[copy]].push(copy);
    m.copyOf[instanceId] = -1;
  }

  /** Adds a copy of a geometry (its vertices again, told apart by their aCopy). */
  private addCopy(source: number): number {
    const m = this.merged!;
    const { vertexStart, vertexCount } = this.internals._geometryInfo[source];
    if (this.unusedVertexCount < vertexCount) this.setGeometrySize(2 * this.internals._maxVertexCount, 0);
    const g = new BufferGeometry();
    for (const [name, a] of Object.entries(this.geometry.attributes)) {
      const n = a.itemSize;
      g.setAttribute(name, new BufferAttribute((a.array as Float32Array).subarray(vertexStart * n, (vertexStart + vertexCount) * n), n, a.normalized));
    }
    const id = this.addGeometry(g);
    m.sourceOf[id] = source;
    m.free[id] = [];
    return id;
  }

  /** three's choice of a pass's instances (its culling, its order), as the geometries drawn for them: ids, how many. */
  private choose(camera: Camera, material: Material): number {
    const m = this.merged!;
    const b = this.internals;
    const own = b._indirectTexture;
    // (On the geometries' own indices, from which it works out their bounds the first time.)
    b._indirectTexture = m.scratch;
    this.geometry.index = m.store;
    m.writing = true;
    try {
      b._updateDrawParameters(camera, this.geometry, material);
    } finally {
      m.writing = false;
      this.geometry.index = m.drawn;
      b._indirectTexture = own;
    }
    const chosen = m.scratch.image.data as Uint32Array;
    for (let k = 0; k < b._multiDrawCount; k++) m.ids[k] = m.copyOf[chosen[k]];
    return b._multiDrawCount;
  }

  private readonly sent = (start: number, count: number): void => {
    this.merged!.drawn.addUpdateRange(start, count);
    this.merged!.drawn.needsUpdate = true;
  };

  /** Sets the one draw of this pass: a stretch of the index buffer (none where it is empty). */
  private drawOne(renderer: WebGLRenderer, start: number, count: number): void {
    const b = this.internals;
    b._multiDrawStarts[0] = start * Uint32Array.BYTES_PER_ELEMENT;
    b._multiDrawCounts[0] = count;
    b._multiDrawCount = count > 0 ? 1 : 0;
    this.flushInstances(renderer);
    this.merged!.rows.flush(renderer, b._indirectTexture);
  }

  /** Lays out the paged list for the view's camera, with this frame's shadow pass (m.shadow). */
  private layPages(camera: Camera): PagedDraws {
    const m = this.merged!;
    let n = this.choose(camera, this.material as Material);
    m.passes.fill(0);
    for (let k = m.passes.length; k < m.versions.length; k++) m.passes[k] = 0;
    for (let k = 0; k < n; k++) m.passes[m.ids[k]] = IN_VIEW;
    for (let k = 0; k < m.shadowCount; k++) {
      const id = m.shadow[k];
      if (m.passes[id] === 0) m.ids[n++] = id;
      m.passes[id] |= IN_SHADOW;
    }
    m.paged!.lay(m.ids, n, m.passes, this.internals._geometryInfo, m.versions, m.store!.array, this.sent);
    return m.paged!;
  }

  override onBeforeShadow(...args: Parameters<BatchedMesh['onBeforeShadow']>): void {
    const m = this.merged;
    if (!m) {
      super.onBeforeShadow(...args);
      return;
    }
    const [renderer, , camera, shadowCamera, , depthMaterial] = args;
    const n = this.choose(shadowCamera, depthMaterial);
    if (m.ordered) {
      m.ordered.shadow.lay(m.ids, n, this.internals._geometryInfo, m.versions, null, this.sent);
      this.drawOne(renderer, m.ordered.shadow.start, m.ordered.shadow.count);
      return;
    }
    const { copyOf, leftOut } = m;
    for (const id of this.noShadow) if (copyOf[id] >= 0) leftOut[copyOf[id]] = 1;
    m.shadowCount = 0;
    for (let k = 0; k < n; k++) if (leftOut[m.ids[k]] === 0) m.shadow[m.shadowCount++] = m.ids[k];
    for (const id of this.noShadow) if (copyOf[id] >= 0) leftOut[copyOf[id]] = 0;
    // Both passes' at once: the view's follows, and finds its list laid out.
    const { shadow } = this.layPages(camera);
    this.drawOne(renderer, shadow.start, shadow.count);
  }

  override onBeforeRender(...args: Parameters<BatchedMesh['onBeforeRender']>): void {
    const m = this.merged;
    if (!m) {
      super.onBeforeRender(...args);
      return;
    }
    const [renderer, , camera, , material] = args;
    if (m.ordered) {
      const n = this.choose(camera, material);
      m.ordered.view.lay(m.ids, n, this.internals._geometryInfo, m.versions, null, this.sent);
      this.drawOne(renderer, m.ordered.view.start, m.ordered.view.count);
      return;
    }
    const { view } = this.layPages(camera);
    this.drawOne(renderer, view.start, view.count);
    // (The next frame's shadow pass, if there is one, chooses again.)
    m.shadowCount = 0;
  }
}
