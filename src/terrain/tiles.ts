/**
 * Terrain tiles and their level of detail. The heightfield is cut into square tiles of
 * TILE_CELLS x TILE_CELLS samples; each tile is drawn as a regular grid that keeps every
 * 2^lod-th sample, with a skirt hanging from its four edges to hide cracks where neighbours
 * are drawn at different levels of detail.
 */
import { BufferAttribute, BufferGeometry } from 'three';
import type { Heightfield } from '../geo/heightfield';

export const TILE_CELLS = 256;
export const MAX_LOD = 4;

/** Skirt depth in metres at lod 0; doubles with each lod. */
const SKIRT_DROP = 60;

/**
 * A tile owns samples [i0, i0 + TILE_CELLS) x [j0, j0 + TILE_CELLS); its geometry runs one
 * sample further east and south so neighbouring tiles share their edge vertices.
 */
export interface Tile {
  /** Tile column (east) and row (south) in the tile grid. */
  ix: number; iz: number;
  /** First sample column and row the tile owns. */
  i0: number; j0: number;
  /** World centre of the tile's block of pixels. */
  cx: number; cz: number;
  /** Lowest and highest sample height in metres, the shared far edge included. */
  minY: number; maxY: number;
  /** Radius of a sphere centred at (cx, (minY + maxY) / 2, cz) holding the geometry at every lod, skirts included. */
  radius: number;
}

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/**
 * World x of sample column i (pixel centre). Column W lies past the last sample: tiles on the
 * east edge reach it with a clamped index, and it is placed on the map's east edge instead.
 */
export function sampleX(hf: Heightfield, i: number): number {
  const half = hf.proj.sizeX / 2;
  return i >= hf.meta.W ? half : (i + 0.5) * hf.meta.mPerPx - half;
}

/** World z of sample row j; row H is placed on the map's south edge, as for sampleX. */
export function sampleZ(hf: Heightfield, j: number): number {
  const half = hf.proj.sizeZ / 2;
  return j >= hf.meta.H ? half : (j + 0.5) * hf.meta.mPerPx - half;
}

/** Cuts the heightfield into tiles, row by row from the north-west corner. */
export function makeTiles(hf: Heightfield): Tile[] {
  const { W, H, mPerPx } = hf.meta;
  if (W % TILE_CELLS !== 0 || H % TILE_CELLS !== 0) {
    throw new Error(`Heightfield ${W}x${H} is not a whole number of ${TILE_CELLS}-sample tiles`);
  }
  const maxDrop = SKIRT_DROP * 2 ** MAX_LOD;
  const tiles: Tile[] = [];
  for (let iz = 0; iz < H / TILE_CELLS; iz++) {
    for (let ix = 0; ix < W / TILE_CELLS; ix++) {
      const i0 = ix * TILE_CELLS;
      const j0 = iz * TILE_CELLS;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let j = j0; j <= j0 + TILE_CELLS; j++) {
        for (let i = i0; i <= i0 + TILE_CELLS; i++) {
          const h = hf.cell(i, j);
          if (h < minY) minY = h;
          if (h > maxY) maxY = h;
        }
      }
      const cx = (i0 + TILE_CELLS / 2) * mPerPx - hf.proj.sizeX / 2;
      const cz = (j0 + TILE_CELLS / 2) * mPerPx - hf.proj.sizeZ / 2;
      const rx = Math.max(cx - sampleX(hf, i0), sampleX(hf, i0 + TILE_CELLS) - cx);
      const rz = Math.max(cz - sampleZ(hf, j0), sampleZ(hf, j0 + TILE_CELLS) - cz);
      const ry = (maxY - minY) / 2 + maxDrop;
      tiles.push({ ix, iz, i0, j0, cx, cz, minY, maxY, radius: Math.hypot(rx, ry, rz) });
    }
  }
  return tiles;
}

/** Level of detail for a tile at this distance: 0 below d0, one more per doubling, capped at MAX_LOD. */
export function lodFor(distance: number, d0: number): number {
  if (Number.isNaN(distance)) return MAX_LOD;
  if (distance < d0) return 0;
  let lod = 1;
  for (let limit = 2 * d0; lod < MAX_LOD && distance >= limit; limit *= 2) lod++;
  return lod;
}

/** Catmull-Rom weights for the point halfway between the middle two of four evenly spaced samples. */
const HALFWAY = [-1 / 16, 9 / 16, 9 / 16, -1 / 16];

/**
 * How the quad whose north-west corner is sample (i, j), `step` samples on a side, is cut into two
 * triangles: true for the diagonal from its north-west to its south-east corner, false for the
 * one from north-east to south-west. A fixed diagonal draws a narrow ridge or gully that runs
 * across it as a zig-zag. The cut whose midpoint lies closer to the ground's height at the quad's
 * centre wins, which keeps a crest or a gully through the centre in one piece. That height is the
 * sample there when the quad holds one (step >= 2), else a bicubic estimate from the 4 x 4 samples
 * around the quad. On a tie the diagonal joining the two closer heights wins, then north-east to
 * south-west. Diagonals never lie on a tile edge, so neighbouring tiles still meet exactly.
 */
export function cutsNorthWest(hf: Heightfield, i: number, j: number, step: number): boolean {
  const ha = hf.cell(i, j);
  const he = hf.cell(i + step, j);
  const hb = hf.cell(i, j + step);
  const hd = hf.cell(i + step, j + step);
  let hc = 0;
  if (step >= 2) {
    hc = hf.cell(i + step / 2, j + step / 2);
  } else {
    for (let q = 0; q < 4; q++) {
      let row = 0;
      for (let p = 0; p < 4; p++) row += HALFWAY[p] * hf.cell(i - 1 + p, j - 1 + q);
      hc += HALFWAY[q] * row;
    }
  }
  const nw = Math.abs((ha + hd) / 2 - hc);
  const ne = Math.abs((he + hb) / 2 - hc);
  if (nw !== ne) return nw < ne;
  return Math.abs(ha - hd) < Math.abs(he - hb);
}

/**
 * The surface of a tile as drawn at a level of detail, at world (x, z): the height of the triangle
 * of buildTileGeometry's grid that holds the point, and the steepness of that triangle (rise over
 * run). Points outside the tile are clamped onto its edge.
 */
export function surfaceAt(hf: Heightfield, tile: Tile, lod: number, x: number, z: number): { y: number; gradient: number } {
  const n = TILE_CELLS >> lod;
  const step = 1 << lod;
  const pitch = step * hf.meta.mPerPx;
  const c = clamp(Math.floor((x - sampleX(hf, tile.i0)) / pitch), 0, n - 1);
  const r = clamp(Math.floor((z - sampleZ(hf, tile.j0)) / pitch), 0, n - 1);
  const ia = tile.i0 + c * step;
  const ja = tile.j0 + r * step;
  const xa = sampleX(hf, ia);
  const xe = sampleX(hf, ia + step);
  const za = sampleZ(hf, ja);
  const zb = sampleZ(hf, ja + step);
  const u = clamp((x - xa) / (xe - xa), 0, 1);
  const v = clamp((z - za) / (zb - za), 0, 1);
  // The quad's corners as buildTileGeometry names them: a north-west, e north-east, b south-west,
  // d south-east. Its two triangles are (a, b, d) and (a, d, e), meeting along a to d, or
  // (a, b, e) and (e, b, d), meeting along e to b (cutsNorthWest).
  const ha = hf.cell(ia, ja);
  const he = hf.cell(ia + step, ja);
  const hb = hf.cell(ia, ja + step);
  const hd = hf.cell(ia + step, ja + step);
  let y: number;
  let dhdu: number;
  let dhdv: number;
  if (cutsNorthWest(hf, ia, ja, step)) {
    if (v >= u) {
      dhdu = hd - hb;
      dhdv = hb - ha;
    } else {
      dhdu = he - ha;
      dhdv = hd - he;
    }
    y = ha + dhdu * u + dhdv * v;
  } else if (u + v <= 1) {
    dhdu = he - ha;
    dhdv = hb - ha;
    y = ha + dhdu * u + dhdv * v;
  } else {
    dhdu = hd - hb;
    dhdv = hd - he;
    y = hd - dhdu * (1 - u) - dhdv * (1 - v);
  }
  return { y, gradient: Math.hypot(dhdu / (xe - xa), dhdv / (zb - za)) };
}

/** Writes the unit surface normal at sample (i, j), from central differences on the full-resolution field. */
function writeNormal(hf: Heightfield, i: number, j: number, out: Float32Array, o: number): void {
  const { W, H, mPerPx } = hf.meta;
  const ic = clamp(i, 0, W - 1);
  const jc = clamp(j, 0, H - 1);
  const iw = Math.max(ic - 1, 0);
  const ie = Math.min(ic + 1, W - 1);
  const jn = Math.max(jc - 1, 0);
  const js = Math.min(jc + 1, H - 1);
  const dhdx = (hf.cell(ie, jc) - hf.cell(iw, jc)) / ((ie - iw) * mPerPx);
  const dhdz = (hf.cell(ic, js) - hf.cell(ic, jn)) / ((js - jn) * mPerPx);
  const len = Math.hypot(dhdx, 1, dhdz);
  out[o] = -dhdx / len;
  out[o + 1] = 1 / len;
  out[o + 2] = -dhdz / len;
}

/**
 * Geometry of one tile at a level of detail: an (n+1) x (n+1) grid with n = TILE_CELLS >> lod,
 * grid vertex (c, r) at index r * (n + 1) + c (c runs east, r runs south), followed by the skirt's
 * bottom vertices, n + 1 per edge for the north, east, south and west edges in turn. Each grid
 * quad is cut along the diagonal cutsNorthWest picks. Triangles face up; skirt triangles face out
 * of the tile. Attributes: position and normal, in world metres.
 */
export function buildTileGeometry(hf: Heightfield, tile: Tile, lod: number): BufferGeometry {
  const n = TILE_CELLS >> lod;
  const step = 1 << lod;
  const drop = SKIRT_DROP * 2 ** lod;
  const side = n + 1;
  const gridCount = side * side;
  const vertexCount = gridCount + 4 * side;
  const position = new Float32Array(vertexCount * 3);
  const normal = new Float32Array(vertexCount * 3);

  for (let r = 0; r <= n; r++) {
    const j = tile.j0 + r * step;
    const z = sampleZ(hf, j);
    for (let c = 0; c <= n; c++) {
      const i = tile.i0 + c * step;
      const o = (r * side + c) * 3;
      position[o] = sampleX(hf, i);
      position[o + 1] = hf.cell(i, j);
      position[o + 2] = z;
      writeNormal(hf, i, j, normal, o);
    }
  }

  // Edge vertices, each edge walked so that its skirt faces out of the tile.
  const grid = (c: number, r: number) => r * side + c;
  const edges: ((k: number) => number)[] = [
    (k) => grid(k, 0), // north, west to east
    (k) => grid(n, k), // east, north to south
    (k) => grid(n - k, n), // south, east to west
    (k) => grid(0, n - k), // west, south to north
  ];
  // Per edge: whether it lies inside the map (between two tiles), and whether its first and last
  // cells (in walking order) touch the map's border. An inner skirt stops one cell short of the
  // border: seen exactly edge-on from outside the map, a skirt reaching the border can prick a
  // line of samples through the base wall in front of it, and the wall covers that last cell's
  // crack anyway. Its two triangles there are kept, collapsed to a point, so the count holds.
  const { W, H } = hf.meta;
  const west = tile.i0 === 0;
  const east = tile.i0 + TILE_CELLS >= W;
  const north = tile.j0 === 0;
  const south = tile.j0 + TILE_CELLS >= H;
  const edgeEnds: { inner: boolean; first: boolean; last: boolean }[] = [
    { inner: !north, first: west, last: east },
    { inner: !east, first: north, last: south },
    { inner: !south, first: east, last: west },
    { inner: !west, first: south, last: north },
  ];

  const index = vertexCount > 65535 ? new Uint32Array(6 * n * n + 24 * n) : new Uint16Array(6 * n * n + 24 * n);
  let t = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const a = grid(c, r);
      const b = grid(c, r + 1);
      const e = grid(c + 1, r);
      const d = grid(c + 1, r + 1);
      if (cutsNorthWest(hf, tile.i0 + c * step, tile.j0 + r * step, step)) {
        index[t++] = a; index[t++] = b; index[t++] = d;
        index[t++] = a; index[t++] = d; index[t++] = e;
      } else {
        index[t++] = a; index[t++] = b; index[t++] = e;
        index[t++] = e; index[t++] = b; index[t++] = d;
      }
    }
  }

  edges.forEach((top, e) => {
    const base = gridCount + e * side;
    for (let k = 0; k <= n; k++) {
      const src = top(k) * 3;
      const dst = (base + k) * 3;
      position[dst] = position[src];
      position[dst + 1] = position[src + 1] - drop;
      position[dst + 2] = position[src + 2];
      normal.copyWithin(dst, src, src + 3);
    }
    const { inner, first, last } = edgeEnds[e];
    for (let k = 0; k < n; k++) {
      const t0 = top(k);
      if (inner && ((k === 0 && first) || (k === n - 1 && last))) {
        for (let q = 0; q < 6; q++) index[t++] = t0;
        continue;
      }
      const t1 = top(k + 1);
      const b0 = base + k;
      const b1 = base + k + 1;
      index[t++] = t0; index[t++] = t1; index[t++] = b0;
      index[t++] = b0; index[t++] = t1; index[t++] = b1;
    }
  });

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(position, 3));
  geometry.setAttribute('normal', new BufferAttribute(normal, 3));
  geometry.setIndex(new BufferAttribute(index, 1));
  return geometry;
}
