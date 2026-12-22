/**
 * Textures uploaded by the rows that changed, not whole (three's texture update ranges): the buildings' state texture,
 * and the instance textures of the batched meshes (colours, matrices, the draw list). Rows are marked as they change
 * and handed to three just before the draw that uploads them (flush), so a texture's first upload in a graphics context
 * (the first ever, and the first after a lost context is restored) is always whole: three keeps a texture's storage per
 * context, and an update range into new storage would leave the rest of it undefined.
 */
import { BatchedMesh, Color, type BufferGeometry, type DataTexture, type Material, type Matrix4, type Vector4,
  type WebGLRenderer } from 'three';

/** The rows of one texture marked since its last upload. */
export class RowUpdates {
  private marked: Uint8Array = new Uint8Array(0);
  private first = Infinity;
  private last = -1;
  private texture: DataTexture | null = null;

  /** Marks texels [texel, texel + count) of the texture (by its width) as changed. */
  mark(texture: DataTexture, texel: number, count = 1): void {
    const width = texture.image.width;
    if (this.texture !== texture) {
      // A texture made anew (a resize) goes up whole: rows marked on the one before do not apply.
      this.texture = texture;
      this.marked = new Uint8Array(texture.image.height);
      this.first = Infinity;
      this.last = -1;
    }
    const r0 = Math.floor(texel / width);
    const r1 = Math.floor((texel + count - 1) / width);
    for (let r = r0; r <= r1; r++) this.marked[r] = 1;
    if (r0 < this.first) this.first = r0;
    if (r1 > this.last) this.last = r1;
    texture.needsUpdate = true;
  }

  /**
   * Before a draw that may upload the texture: hands the marked rows to three as update ranges (one per row: three
   * uploads each range as a row of its own), where the texture is already on the graphics chip in this context and
   * waits for an upload; where it is not on the chip yet, it goes up whole; where its upload is done (it was sent
   * whole meanwhile: WebGLRenderer.initTexture), nothing is left over for a later one. Clears the marks.
   */
  flush(renderer: WebGLRenderer, texture: DataTexture): void {
    if (this.texture !== texture || this.last < 0) return;
    const p = renderer.properties.get(texture) as { __webglTexture?: unknown; __version?: number };
    if (p.__webglTexture !== undefined && p.__version !== texture.version) {
      const width = texture.image.width;
      for (let r = this.first; r <= this.last; r++) {
        if (!this.marked[r]) continue;
        texture.addUpdateRange(4 * r * width, 4 * width);
        this.marked[r] = 0;
      }
    } else {
      texture.clearUpdateRanges();
      this.marked.fill(0);
    }
    this.first = Infinity;
    this.last = -1;
  }
}

/** three's own textures of a batched mesh (not in its types). */
interface BatchedTextures {
  _matricesTexture: DataTexture; _colorsTexture: DataTexture | null; _indirectTexture: DataTexture;
  _multiDrawCount: number;
}

/**
 * A BatchedMesh whose instance textures go up by the rows that changed: an instance's colour or matrix sets its row,
 * and the draw list (rewritten before every draw) its rows in use. Its colours are there from the start (white), so
 * its programs are made with them once, not first without them. Other textures its materials read may be handed over
 * too (alsoFlush), to go up the same way before its draws.
 */
export class RowBatchedMesh extends BatchedMesh {
  private readonly matrixRows = new RowUpdates();
  private readonly colourRows = new RowUpdates();
  private readonly drawRows = new RowUpdates();
  /** Other textures its materials read, with their rows (flushed before its draws). */
  readonly alsoFlush: { rows: RowUpdates; texture: () => DataTexture }[] = [];

  constructor(maxInstanceCount: number, maxVertexCount: number, maxIndexCount: number, material: Material, template: BufferGeometry) {
    super(maxInstanceCount, maxVertexCount, maxIndexCount, material);
    // The geometry's buffers and the colours, made now (at their size) rather than with the first instance.
    const g = this.addGeometry(template, 0, 0);
    const i = this.addInstance(g);
    this.setColorAt(i, WHITE);
    this.deleteInstance(i);
    this.deleteGeometry(g);
  }

  private get textures(): BatchedTextures {
    return this as unknown as BatchedTextures;
  }

  override addInstance(geometryId: number): number {
    const id = super.addInstance(geometryId);
    // three writes the new instance's matrix (and colour) itself.
    const t = this.textures;
    this.matrixRows.mark(t._matricesTexture, 4 * id, 4);
    if (t._colorsTexture) this.colourRows.mark(t._colorsTexture, id);
    return id;
  }

  override setMatrixAt(instanceId: number, matrix: Matrix4): this {
    super.setMatrixAt(instanceId, matrix);
    this.matrixRows.mark(this.textures._matricesTexture, 4 * instanceId, 4);
    return this;
  }

  override setColorAt(instanceId: number, color: Color | Vector4): this {
    super.setColorAt(instanceId, color);
    this.colourRows.mark(this.textures._colorsTexture!, instanceId);
    return this;
  }

  override onBeforeRender(...args: Parameters<BatchedMesh['onBeforeRender']>): void {
    super.onBeforeRender(...args);
    this.flush(args[0]);
  }

  override onBeforeShadow(...args: Parameters<BatchedMesh['onBeforeShadow']>): void {
    super.onBeforeShadow(...args);
    this.flush(args[0]);
  }

  /** Its instance textures and those it flushes (alsoFlush): what its draws upload. */
  instanceTextures(): DataTexture[] {
    const t = this.textures;
    return [t._matricesTexture, t._indirectTexture, ...(t._colorsTexture ? [t._colorsTexture] : []), ...this.alsoFlush.map((o) => o.texture())];
  }

  /** Hands the rows marked to three, before a draw (see RowUpdates.flush). */
  private flush(renderer: WebGLRenderer): void {
    const t = this.textures;
    // The draw list was just rewritten (the whole of it marked for upload by three): only its rows in use go up.
    this.drawRows.mark(t._indirectTexture, 0, Math.max(1, t._multiDrawCount));
    this.drawRows.flush(renderer, t._indirectTexture);
    this.flushInstances(renderer);
  }

  /** Hands over the rows marked of all but the draw list: the instances' matrices and colours, and alsoFlush. */
  protected flushInstances(renderer: WebGLRenderer): void {
    const t = this.textures;
    this.matrixRows.flush(renderer, t._matricesTexture);
    if (t._colorsTexture) this.colourRows.flush(renderer, t._colorsTexture);
    for (const o of this.alsoFlush) o.rows.flush(renderer, o.texture());
  }
}

const WHITE = new Color(1, 1, 1);
