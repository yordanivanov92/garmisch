/**
 * The index lists of a batched mesh drawn without WEBGL_multi_draw (mergedBatch.ts): what a pass draws of the mesh's
 * geometries, laid out in one stretch of an index buffer, so that it is one draw call, as multi-draw makes it.
 *
 * Two layouts, for two kinds of mesh:
 *   - PagedDraws, for the buildings (many triangles, opaque: their order does not show). Both passes draw from one list:
 *     first what only the view draws, then what both draw, then what only the shadow pass draws. So each pass is one
 *     stretch of it, and draws nothing it does not need. A geometry's indices lie in pages of PAGE_TRIANGLES triangles,
 *     which may lie anywhere in their part of the list: when a geometry comes, goes or changes its part, only the pages
 *     that no longer lie where they may are written, the rest stay (a few tens of KB as the camera moves, not the whole
 *     list, megabytes over the towns). A geometry's last page is filled up with triangles of no size.
 *   - OrderedDraws, for the lifts (few triangles, blended: their order shows). Each pass has a list of its own, in the
 *     order the pass draws the geometries, written whole when it changes.
 *
 * Nothing is allocated while a list stays as it is. Pure arrays, no rendering.
 */

/** Triangles in a page of PagedDraws. */
export const PAGE_TRIANGLES = 128;
/** Indices in a page. */
export const PAGE = 3 * PAGE_TRIANGLES;
/** Changed pages this near each other (in pages) are sent together: a few kilobytes more, fewer calls. */
const NEAR_PAGES = 4;

/** The passes a geometry is drawn in (bits). */
export const IN_VIEW = 1;
export const IN_SHADOW = 2;

/** A geometry's indices as the mesh keeps them (three's _geometryInfo): [start, start + count) of the source. */
export interface DrawRange { start: number; count: number }

/** Where a source's indices are: an index array, or none (the geometry is not indexed: its vertices in turn). */
export type IndexSource = ArrayLike<number> | null;

/** Triangles a geometry of so many takes in a paged list. */
export function pagedTriangles(triangles: number): number {
  return Math.ceil(triangles / PAGE_TRIANGLES) * PAGE_TRIANGLES;
}

/** An array by geometry id, grown (doubling) to hold `id`; what is new is 0. */
function grown(a: Uint32Array<ArrayBuffer>, id: number): Uint32Array<ArrayBuffer> {
  if (id < a.length) return a;
  const b = new Uint32Array(Math.max(2 * a.length, id + 1));
  b.set(a);
  return b;
}

/** Both passes' geometries in one list of pages (see above). */
export class PagedDraws {
  /** The list. It holds every geometry of the mesh, in pages, where each has room for whole pages (its caller's part). */
  readonly indices: Uint32Array;
  /** The stretches of the list each pass draws, in indices. */
  readonly view = { start: 0, count: 0 };
  readonly shadow = { start: 0, count: 0 };
  /** Pages in the list, and each one's geometry and which of its pages it is. */
  private pages = 0;
  private readonly owner: Int32Array;
  private readonly part: Uint32Array;
  /** By geometry, as laid out: its passes (0: not in the list) and its version; how many geometries are in it. */
  private laidIn = new Uint32Array(64);
  private laidVersion = new Uint32Array(64);
  private laid: number[] = [];
  /** Of a layout under way: each geometry's first number among all its pages, and which of them are in place. */
  private first = new Uint32Array(64);
  private placed = new Uint8Array(1024);
  private readonly kept: Uint8Array;

  constructor(capacity: number) {
    const pages = Math.floor(capacity / PAGE);
    this.indices = new Uint32Array(pages * PAGE);
    this.owner = new Int32Array(pages).fill(-1);
    this.part = new Uint32Array(pages);
    this.kept = new Uint8Array(pages);
  }

  /**
   * Lays out the geometries `ids` (the first `n`), each drawn in the passes passes[id] (IN_VIEW, IN_SHADOW; 0 for every
   * geometry not listed), with its indices at infos[id] of the source, unchanged since the last layout where its version
   * is the same. Tells `sent` the stretches written (first index, count).
   */
  lay(ids: ArrayLike<number>, n: number, passes: ArrayLike<number>, infos: ArrayLike<DrawRange>, versions: ArrayLike<number>,
    source: IndexSource, sent: (start: number, count: number) => void): void {
    let same = n === this.laid.length;
    for (let k = 0; k < n && same; k++) {
      const id = ids[k];
      same = id < this.laidIn.length && this.laidIn[id] === passes[id] && this.laidVersion[id] === versions[id];
    }
    if (same) return;

    // The parts' sizes in pages, and every page numbered.
    let onlyView = 0;
    let both = 0;
    let total = 0;
    for (let k = 0; k < n; k++) {
      const id = ids[k];
      this.first = grown(this.first, id);
      const p = Math.ceil(infos[id].count / PAGE);
      this.first[id] = total;
      total += p;
      if (passes[id] === IN_VIEW) onlyView += p;
      else if (passes[id] === (IN_VIEW | IN_SHADOW)) both += p;
    }
    if (total > this.owner.length) throw new Error(`PagedDraws: ${total} pages in room for ${this.owner.length}`);
    const upTo = (inPasses: number): number => (inPasses === IN_VIEW ? onlyView : inPasses === IN_SHADOW ? total : onlyView + both);
    const from = (inPasses: number): number => (inPasses === IN_VIEW ? 0 : inPasses === IN_SHADOW ? onlyView + both : onlyView);

    // The pages that lie where they may, of geometries drawn as they were laid out, stay.
    if (this.placed.length < total) this.placed = new Uint8Array(Math.max(total, 2 * this.placed.length));
    this.placed.fill(0, 0, total);
    this.kept.fill(0, 0, total);
    for (let at = 0; at < Math.min(this.pages, total); at++) {
      const id = this.owner[at];
      if (passes[id] === 0 || this.laidVersion[id] !== versions[id]) continue;
      if (at < from(passes[id]) || at >= upTo(passes[id])) continue;
      this.kept[at] = 1;
      this.placed[this.first[id] + this.part[at]] = 1;
    }

    // The others are written into the places left in their part, part by part: so in rising order.
    let runFrom = -1;
    let runTo = -1;
    for (const which of PARTS) {
      let at = from(which);
      for (let k = 0; k < n; k++) {
        const id = ids[k];
        if (passes[id] !== which) continue;
        const p = Math.ceil(infos[id].count / PAGE);
        for (let j = 0; j < p; j++) {
          if (this.placed[this.first[id] + j]) continue;
          while (this.kept[at]) at++;
          this.write(at, id, j, infos[id], source);
          if (runTo >= 0 && at - runTo <= NEAR_PAGES) runTo = at + 1;
          else {
            if (runTo >= 0) sent(runFrom * PAGE, (runTo - runFrom) * PAGE);
            runFrom = at;
            runTo = at + 1;
          }
          at++;
        }
      }
    }
    if (runTo >= 0) sent(runFrom * PAGE, (runTo - runFrom) * PAGE);

    for (const id of this.laid) this.laidIn[id] = 0;
    this.laid.length = n;
    for (let k = 0; k < n; k++) {
      const id = ids[k];
      this.laid[k] = id;
      this.laidIn = grown(this.laidIn, id);
      this.laidVersion = grown(this.laidVersion, id);
      this.laidIn[id] = passes[id];
      this.laidVersion[id] = versions[id];
    }
    this.pages = total;
    this.view.start = 0;
    this.view.count = (onlyView + both) * PAGE;
    this.shadow.start = onlyView * PAGE;
    this.shadow.count = (total - onlyView) * PAGE;
  }

  /** Writes a geometry's j-th page at page `at`: its indices there, and past its end a point (no triangle). */
  private write(at: number, id: number, j: number, info: DrawRange, source: IndexSource): void {
    const to = at * PAGE;
    const s = info.start + j * PAGE;
    const n = Math.min(PAGE, info.count - j * PAGE);
    for (let i = 0; i < n; i++) this.indices[to + i] = source ? source[s + i] : s + i;
    this.indices.fill(this.indices[to], to + n, to + PAGE);
    this.owner[at] = id;
    this.part[at] = j;
  }
}

/** The list's parts, in its order. */
const PARTS = [IN_VIEW, IN_VIEW | IN_SHADOW, IN_SHADOW] as const;

/** One pass's geometries in the order it draws them, in its own stretch of a list (see above). */
export class OrderedDraws {
  /** Indices in the list now. */
  count = 0;
  private n = 0;
  private ids = new Uint32Array(64);
  private versions = new Uint32Array(64);

  /** indices: the list the pass's stretch lies in, from `start` on, with room for every geometry of the mesh. */
  constructor(private readonly indices: Uint32Array, readonly start: number) {}

  /** Lays out the geometries `ids` (the first `n`), in that order; else as PagedDraws.lay. */
  lay(ids: ArrayLike<number>, n: number, infos: ArrayLike<DrawRange>, versions: ArrayLike<number>, source: IndexSource,
    sent: (start: number, count: number) => void): void {
    let same = n === this.n;
    for (let k = 0; k < n && same; k++) same = this.ids[k] === ids[k] && this.versions[k] === versions[ids[k]];
    if (same) return;
    this.ids = grown(this.ids, n);
    this.versions = grown(this.versions, n);
    let to = this.start;
    for (let k = 0; k < n; k++) {
      const id = ids[k];
      const { start, count } = infos[id];
      for (let i = 0; i < count; i++) this.indices[to + i] = source ? source[start + i] : start + i;
      to += count;
      this.ids[k] = id;
      this.versions[k] = versions[id];
    }
    this.n = n;
    this.count = to - this.start;
    if (this.count > 0) sent(this.start, this.count);
  }
}
