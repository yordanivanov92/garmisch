/**
 * The terrain as drawn: one mesh per tile, switched each frame to the level of detail its
 * distance calls for, plus a dark base block under the map so its edges read as a clean cut.
 */
import {
  BufferAttribute, BufferGeometry, DoubleSide, Frustum, Group, Matrix4, Mesh, MeshStandardMaterial, Sphere, Vector3, type Camera,
} from 'three';
import { Heightfield } from '../geo/heightfield';
import { QUALITY, type Quality } from '../quality';
import { buildTileGeometry, lodFor, makeTiles, MAX_LOD, sampleX, sampleZ, TILE_CELLS, type Tile } from './tiles';
import { createTerrainDepthMaterial, createTerrainMaterial, type ForestTint } from './terrainMaterial';

/** Triangles in one tile drawn at a level of detail, skirts included. */
export function tileTriangles(lod: number): number {
  const n = TILE_CELLS >> lod;
  return 2 * n * n + 8 * n;
}

/**
 * Tiles coarser than this do not cast shadows. They are far from the camera, and skipping them
 * keeps the shadow pass's draw calls down when the whole map is in view.
 */
export const MAX_SHADOW_LOD = 3;

/**
 * Depth of the base block below the lowest terrain, in metres: deeper than the longest tile skirt
 * (960 m at the coarsest level of detail), so no skirt hangs out below the floor.
 */
export const BASE_DEPTH = 1000;
/**
 * The base walls stand this far outside the terrain edge, clear of the tile skirts behind them.
 * (Multisampled software rendering still lets a skirt seen exactly edge-on prick through as
 * faint dots from very far away.)
 */
const BASE_OUTSET = 20;
/** The base's lid lies this far below the lowest terrain, so the two never fight for depth. */
const LID_DROP = 10;
/** The lid stops this far inside the walls, so its edge does not lie in their plane. */
const LID_INSET = 2;
/** Base walls follow the terrain edge every this many samples. */
const BASE_STEP = 2;

/**
 * A copy of the heightfield at half the resolution: each sample is the mean of a 2 x 2 block, so it
 * covers the same map with W / 2 x H / 2 samples twice as far apart. A stopgap: this view draws the
 * 10 m logic grid through it (1024 x 1280 samples at 20 m, 20 tiles), keeping the draw calls within
 * budget, until the tile pyramid renderer replaces this view.
 */
export function halfResolution(hf: Heightfield): Heightfield {
  const { W, H, mPerPx } = hf.meta;
  if (W % 2 !== 0 || H % 2 !== 0) throw new Error(`Heightfield ${W}x${H} cannot be halved`);
  const w = W / 2;
  const h = H / 2;
  const data = new Uint16Array(w * h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const metres = hf.cell(2 * i, 2 * j) + hf.cell(2 * i + 1, 2 * j) + hf.cell(2 * i, 2 * j + 1) + hf.cell(2 * i + 1, 2 * j + 1);
      data[j * w + i] = Math.round(metres * 2.5); // the mean in decimetres: metres / 4 * 10
    }
  }
  return new Heightfield({ ...hf.meta, W: w, H: h, mPerPx: 2 * mPerPx }, data);
}

export interface TerrainFrame {
  /** Tiles drawn in the camera view and the triangles they hold. */
  tiles: number; triangles: number;
  /** Tiles drawn into the shadow map and the triangles they hold (an upper bound: three.js culls again). */
  shadowTiles: number; shadowTriangles: number;
}

export class TerrainView {
  readonly object = new Group();
  readonly material: MeshStandardMaterial;
  private readonly depthMaterial = createTerrainDepthMaterial();
  private readonly hf: Heightfield;
  private readonly tiles: Tile[];
  private readonly spheres: Sphere[];
  private readonly meshes: Mesh[];
  /** Level of detail each tile was given in the last update, drawn or not. */
  private readonly lods: number[];
  /** Built tile geometries, keyed by tile index * (MAX_LOD + 1) + lod. */
  private readonly cache = new Map<number, BufferGeometry>();
  private readonly base: Mesh<BufferGeometry, MeshStandardMaterial>;
  private lodD0: number;
  private readonly frustum = new Frustum();
  private readonly shadowFrustum = new Frustum();
  private readonly m = new Matrix4();

  /** forest, when given, tints the ground where the forest grows (see createTerrainMaterial). */
  constructor(hf: Heightfield, quality: Quality, forest: ForestTint | null = null) {
    this.hf = hf;
    this.lodD0 = QUALITY[quality].lodD0;
    this.material = createTerrainMaterial(hf, forest);
    this.tiles = makeTiles(hf);
    this.lods = this.tiles.map(() => MAX_LOD);
    this.spheres = this.tiles.map((t) => new Sphere(new Vector3(t.cx, (t.minY + t.maxY) / 2, t.cz), t.radius));
    this.meshes = this.tiles.map((t) => {
      const mesh = new Mesh(new BufferGeometry(), this.material);
      mesh.name = `tile-${t.ix}-${t.iz}`;
      mesh.receiveShadow = true;
      mesh.customDepthMaterial = this.depthMaterial;
      mesh.visible = false;
      mesh.matrixAutoUpdate = false;
      this.object.add(mesh);
      return mesh;
    });
    this.base = buildBase(hf);
    this.object.add(this.base);
  }

  /** Switches level-of-detail distances; built geometries are released and rebuilt on demand. */
  setQuality(q: Quality): void {
    this.lodD0 = QUALITY[q].lodD0;
    this.clearCache();
  }

  /**
   * Chooses, for every tile, whether it is drawn, at which level of detail, and whether it casts
   * a shadow. The level of detail follows the distance from the camera to the tile's centre.
   * Tiles in the camera frustum are drawn; tiles in the shadow camera's frustum that are no
   * coarser than MAX_SHADOW_LOD cast shadows, even when outside the view.
   */
  update(camera: Camera, shadowCamera: Camera | null): TerrainFrame {
    camera.updateMatrixWorld();
    this.frustum.setFromProjectionMatrix(this.m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    if (shadowCamera) {
      this.shadowFrustum.setFromProjectionMatrix(this.m.multiplyMatrices(shadowCamera.projectionMatrix, shadowCamera.matrixWorldInverse));
    }
    const eye = camera.position;
    const out: TerrainFrame = { tiles: 0, triangles: 0, shadowTiles: 0, shadowTriangles: 0 };
    this.spheres.forEach((sphere, k) => {
      const mesh = this.meshes[k];
      const lod = lodFor(eye.distanceTo(sphere.center), this.lodD0);
      this.lods[k] = lod;
      const inView = this.frustum.intersectsSphere(sphere);
      const casts = shadowCamera !== null && lod <= MAX_SHADOW_LOD && this.shadowFrustum.intersectsSphere(sphere);
      mesh.visible = inView || casts;
      mesh.castShadow = casts;
      if (!mesh.visible) return;
      mesh.geometry = this.geometry(k, lod);
      if (inView) { out.tiles++; out.triangles += tileTriangles(lod); }
      if (casts) { out.shadowTiles++; out.shadowTriangles += tileTriangles(lod); }
    });
    return out;
  }

  /** Level of detail of tile k (in makeTiles order) as of the last update, whether or not it is drawn. */
  lodOf(k: number): number {
    return this.lods[k];
  }

  dispose(): void {
    this.clearCache();
    this.material.dispose();
    this.depthMaterial.dispose();
    this.base.geometry.dispose();
    this.base.material.dispose();
  }

  private geometry(k: number, lod: number): BufferGeometry {
    const key = k * (MAX_LOD + 1) + lod;
    let g = this.cache.get(key);
    if (!g) {
      g = buildTileGeometry(this.hf, this.tiles[k], lod);
      g.setAttribute('skirt', skirtDepths(this.hf, g));
      g.boundingSphere = this.spheres[k].clone();
      this.cache.set(key, g);
    }
    return g;
  }

  private clearCache(): void {
    for (const g of this.cache.values()) g.dispose();
    this.cache.clear();
    for (const mesh of this.meshes) {
      mesh.geometry = new BufferGeometry();
      mesh.visible = false;
    }
  }
}

/**
 * Per vertex, how far it hangs below the terrain sample it sits under: 0 on the surface, the skirt
 * drop on skirt bottoms. The terrain material shades skirts as the surface edge above them.
 */
function skirtDepths(hf: Heightfield, g: BufferGeometry): BufferAttribute {
  const { mPerPx } = hf.meta;
  const pos = g.getAttribute('position');
  const out = new Float32Array(pos.count);
  for (let v = 0; v < pos.count; v++) {
    const i = Math.round((pos.getX(v) + hf.proj.sizeX / 2) / mPerPx - 0.5);
    const j = Math.round((pos.getZ(v) + hf.proj.sizeZ / 2) / mPerPx - 0.5);
    const below = hf.cell(i, j) - pos.getY(v);
    out[v] = below > 0.01 ? below : 0; // positions are stored as float32: ignore their rounding
  }
  return new BufferAttribute(out, 1);
}

/**
 * The base block: a lid just under the lowest elevation, a floor BASE_DEPTH below that
 * elevation, and walls that rise above the lid only to meet the terrain's outer edge. Vertex
 * colours darken towards the bottom.
 */
function buildBase(hf: Heightfield): Mesh<BufferGeometry, MeshStandardMaterial> {
  const { W, H, minElev } = hf.meta;
  const bottom = minElev - BASE_DEPTH;
  const west = sampleX(hf, 0) - BASE_OUTSET;
  const east = sampleX(hf, W) + BASE_OUTSET;
  const north = sampleZ(hf, 0) - BASE_OUTSET;
  const south = sampleZ(hf, H) + BASE_OUTSET;
  const cornerX = (i: number) => (i <= 0 ? west : i >= W ? east : sampleX(hf, i));
  const cornerZ = (j: number) => (j <= 0 ? north : j >= H ? south : sampleZ(hf, j));
  const steps = (n: number) => Array.from({ length: Math.floor(n / BASE_STEP) + 1 }, (_, k) => Math.min(k * BASE_STEP, n))
    .concat(n % BASE_STEP === 0 ? [] : [n]);

  // Each edge as a list of top points, walked clockwise seen from above (north, east, south, west),
  // so that seen from outside each wall runs from right to left.
  type P = { x: number; z: number; y: number };
  const edges: { pts: P[]; nx: number; nz: number }[] = [
    { pts: steps(W).map((i) => ({ x: cornerX(i), z: north, y: hf.cell(i, 0) })), nx: 0, nz: -1 },
    { pts: steps(H).map((j) => ({ x: east, z: cornerZ(j), y: hf.cell(W, j) })), nx: 1, nz: 0 },
    { pts: steps(W).reverse().map((i) => ({ x: cornerX(i), z: south, y: hf.cell(i, H) })), nx: 0, nz: 1 },
    { pts: steps(H).reverse().map((j) => ({ x: west, z: cornerZ(j), y: hf.cell(0, j) })), nx: -1, nz: 0 },
  ];

  const positions: number[] = [];
  const normals: number[] = [];
  const colours: number[] = [];
  // A cut through earth and rock: warm grey-brown under the surface, darker towards the floor.
  const top = [0.3, 0.255, 0.22];
  const low = [0.09, 0.075, 0.07];
  const shade = (y: number) => {
    const t = Math.min(Math.max((y - bottom) / (hf.meta.maxElev - bottom), 0), 1) ** 0.5;
    return low.map((c, k) => c + (top[k] - c) * t);
  };
  const push = (x: number, y: number, z: number, nx: number, ny: number, nz: number) => {
    positions.push(x, y, z);
    normals.push(nx, ny, nz);
    colours.push(...(ny < 0 ? low : shade(y)));
  };

  for (const { pts, nx, nz } of edges) {
    for (let k = 0; k + 1 < pts.length; k++) {
      const a = pts[k];
      const b = pts[k + 1];
      // Seen from outside, a is on the right and b on the left: (a-top, b-top, a-bottom) runs anticlockwise.
      push(a.x, a.y, a.z, nx, 0, nz); push(b.x, b.y, b.z, nx, 0, nz); push(a.x, bottom, a.z, nx, 0, nz);
      push(b.x, b.y, b.z, nx, 0, nz); push(b.x, bottom, b.z, nx, 0, nz); push(a.x, bottom, a.z, nx, 0, nz);
    }
  }
  // Floor, facing down.
  push(west, bottom, north, 0, -1, 0); push(east, bottom, north, 0, -1, 0); push(west, bottom, south, 0, -1, 0);
  push(west, bottom, south, 0, -1, 0); push(east, bottom, north, 0, -1, 0); push(east, bottom, south, 0, -1, 0);
  // Lid just under the lowest terrain, facing up: closes the gap between the terrain edge and the walls.
  const lid = minElev - LID_DROP;
  const [lw, le, ln, ls] = [west + LID_INSET, east - LID_INSET, north + LID_INSET, south - LID_INSET];
  push(lw, lid, ln, 0, 1, 0); push(lw, lid, ls, 0, 1, 0); push(le, lid, ln, 0, 1, 0);
  push(le, lid, ln, 0, 1, 0); push(lw, lid, ls, 0, 1, 0); push(le, lid, ls, 0, 1, 0);

  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(normals), 3));
  g.setAttribute('color', new BufferAttribute(new Float32Array(colours), 3));
  g.computeBoundingSphere();
  // Both sides: from inside the map, looking obliquely along an edge past low ground, the line of
  // sight meets the back of a wall standing under higher ground further along; it must not see
  // through it.
  const mesh = new Mesh(g, new MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0, side: DoubleSide }));
  mesh.name = 'base';
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = false;
  return mesh;
}
