/**
 * The terrain as drawn: a continuous quadtree (cdlod.ts) over the terrain tile pyramid, drawn as one instanced grid
 * per pass. Each frame the selection picks the nodes for the camera; their grids morph smoothly towards their parents'
 * with distance (cdlodShader.ts), so levels blend without cracks or pops. Tiles stream into a fixed set of texture-array
 * layers (TileCache), heights as R16UI decimetres and normals as RG8 computed on load; the level-0 tiles are pinned.
 *
 * Passes:
 * - the main mesh (layer 0): the nodes in the camera frustum, on a terrainGrid grid with one skirt ring, which on the
 *   map's edge drops to the floor as the block's wall;
 * - the shadow caster mesh (layer 1, drawn into the shadow map only): a second selection made with the shadow camera's
 *   frustum but the main camera's eye (so caster and receiver share their level of detail), on resident tiles only, no
 *   finer than SHADOW_TEXELS_PER_CELL shadow texels per grid cell, keeping only nodes whose shadow can fall into view;
 * - the floor closing the block from below.
 *
 * Paint (paint.ts): with the map's features given, the paint masks of levels 0..2 stream into their own texture array
 * (a second TileCache, the same discipline as the heights) as the drawn nodes ask for them, and every node of the main
 * mesh carries its fine and coarse mask (maskSlotsFor): no draw call and no triangle is added. A node whose mask is
 * null draws no paint and fetches nothing.
 */
import {
  BufferAttribute, BufferGeometry, DataArrayTexture, DataTexture, DynamicDrawUsage, Frustum, Group, InstancedBufferAttribute,
  InstancedBufferGeometry, LinearMipmapLinearFilter, Box3, LinearFilter, Matrix4, Mesh, MeshBasicMaterial, MeshDepthMaterial,
  MeshStandardMaterial,
  FloatType, NearestFilter, RedIntegerFormat, RGBAFormat, RGFormat, UnsignedByteType, UnsignedShortType, Vector2, Vector3, type Camera,
  type OrthographicCamera,
} from 'three';
import { levelSpacing, MASK_LEVELS, MASK_SAMPLES, tileSize, TILE_SAMPLES, type MapFeatures, type MapMeta, type PaintKind, type TerrainIndex } from '../data/formats';
import { DataError, fetchMaskTile, fetchTerrainTile, type CoreData } from '../data/load';
import { Heightfield } from '../geo/heightfield';
import { QUALITY, type Quality } from '../quality';
import {
  BORN_SETTLED, edgeRamp, FADE_SECONDS, lodRanges, morphStart, NODE0, nodeHeightRangeInto, RENDER_LEVELS, renderedHeightAt,
  selectNodes, SurfaceStamps, type NodeSel, type Selection, type TileRef,
} from './cdlod';
import { CDLOD_INSTANCE_ATTRIBUTES } from './cdlodShader';
import { drawnInfraKind, drawnSnowId, FREERIDE_MAX_SEGMENTS, PAINT_INSTANCE_ATTRIBUTES, freerideDashLines, paintInfo, streetReach, withClosedStep } from './paint';
import {
  buildMapTextures, createTerrainDepthMaterial, createTerrainMaterial, makeMapTextures, type CdlodUniforms, type ForestTint,
  type MapTextureData, type PaintUniforms,
} from './terrainMaterial';
import { TileCache } from './tileCache';
import { addSky, skyMaterial } from '../live/skyGlsl';

/** Depth of the block below the lowest terrain, in metres: the walls drop to minElev − BASE_DEPTH. */
export const BASE_DEPTH = 1000;
/** Grid cells per side of a shadow caster node. */
export const SHADOW_GRID = 8;
/** The caster's grid cells are at least this many shadow-map texels across: finer detail would not show. */
export const SHADOW_TEXELS_PER_CELL = 4;
/** Tile loads in flight at once, heights and masks. */
const CONCURRENCY = 4;
const MASK_CONCURRENCY = 2;
/** bornAt of a mask tile that is not loaded: far in the future, so it has not faded in at all. */
export const BORN_MISSING = 1e9;
/** The caster test treats the sun as no lower than this (sine of its elevation), as the shadow box does. */
const MIN_SUN_SINE = 0.05;

/** Triangles of one main-pass node: the grid and its skirt ring. */
export function nodeTriangles(grid: number): number {
  return 2 * grid * grid + 8 * grid;
}
/** Triangles of one shadow caster node: the grid alone. */
export const CASTER_TRIANGLES = 2 * SHADOW_GRID * SHADOW_GRID;

// ---------------------------------------------------------------------------------------------- planning (CPU only)

export interface PlanInput {
  index: TerrainIndex; meta: MapMeta; quality: Quality;
  /** The view; its matrices must be up to date. */
  camera: Camera;
  /** The sun's shadow camera with its matrices up to date, or null for no shadow pass. */
  shadowCamera: OrthographicCamera | null;
  resident(ref: TileRef): boolean;
  /** Seconds. */
  now: number; still: boolean;
  /** The previous frame's plan, for fades. */
  previous?: TerrainPlan | null;
  /** The finest level's range, if not the quality's lodD0. */
  lodD0?: number;
}

export interface TerrainPlan {
  /** The selection for the view, and the nodes of it drawn (those in the view frustum). */
  main: Selection; drawn: NodeSel[];
  /** The selection for the shadow pass, and the nodes of it drawn into the shadow map. */
  shadow: Selection | null; casters: NodeSel[];
  /** Triangles drawn in the view and into the shadow map (floor included). */
  triangles: number; shadowTriangles: number;
  /** Draw calls in the view and in the shadow pass. */
  calls: number; shadowCalls: number;
}

const _box = new Box3();
const _m = new Matrix4();
const _v = new Vector3();

function frustumOf(camera: Camera): Frustum {
  return new Frustum().setFromProjectionMatrix(_m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
}

function boxIn(f: Frustum, min: ArrayLike<number>, max: ArrayLike<number>): boolean {
  _box.min.set(min[0], min[1], min[2]);
  _box.max.set(max[0], max[1], max[2]);
  return f.intersectsBox(_box);
}

/** A node's box: its terrain's height range, down to the floor where it carries the block's wall. */
function nodeBox(index: TerrainIndex, floorY: number, n: NodeSel, min: number[], max: number[]): void {
  nodeHeightRangeInto(index, n, _range);
  min[0] = n.x0; min[1] = n.mapEdge ? floorY : _range[0]; min[2] = n.z0;
  max[0] = n.x0 + n.size; max[1] = _range[1]; max[2] = n.z0 + n.size;
}
const _range = [0, 0];

/**
 * The terrain's plan for a frame: both selections, the nodes each pass draws and what they cost. Pure apart from three's
 * maths; the renderer draws exactly this, and the budget test checks it.
 */
export function planTerrain(input: PlanInput): TerrainPlan {
  const { index, meta, camera, shadowCamera } = input;
  const preset = QUALITY[input.quality];
  const lodD0 = input.lodD0 ?? preset.lodD0;
  const floorY = meta.minElev - BASE_DEPTH;
  camera.getWorldPosition(_v);
  const eye = { x: _v.x, y: _v.y, z: _v.z };
  const view = frustumOf(camera);
  const inView = (min: ArrayLike<number>, max: ArrayLike<number>) => boxIn(view, min, max);
  const main = selectNodes({
    index, meta, eye, inFrustum: inView, lodD0, resident: input.resident, capacity: preset.terrainLayers,
    now: input.now, still: input.still, maxLevel: preset.terrainLevels - 1,
  }, input.previous?.main);
  const min = [0, 0, 0];
  const max = [0, 0, 0];
  const drawn = main.nodes.filter((n) => { nodeBox(index, floorY, n, min, max); return inView(min, max); });

  let shadow: Selection | null = null;
  let casters: NodeSel[] = [];
  if (shadowCamera) {
    const sf = frustumOf(shadowCamera);
    // Towards the light: the shadow camera looks along the light's travel.
    shadowCamera.getWorldDirection(_v);
    const lx = -_v.x;
    const ly = Math.max(-_v.y, MIN_SUN_SINE);
    const lz = -_v.z;
    const lo = [0, 0, 0];
    const hi = [0, 0, 0];
    // A box casts into view if it is in the shadow box and the volume its shadow sweeps, down to the lowest terrain,
    // meets the view frustum.
    const casts = (bmin: ArrayLike<number>, bmax: ArrayLike<number>) => {
      if (!boxIn(sf, bmin, bmax)) return false;
      const t = (bmax[1] - meta.minElev) / ly;
      const dx = -lx * t;
      const dz = -lz * t;
      lo[0] = bmin[0] + Math.min(dx, 0); lo[1] = meta.minElev; lo[2] = bmin[2] + Math.min(dz, 0);
      hi[0] = bmax[0] + Math.max(dx, 0); hi[1] = bmax[1]; hi[2] = bmax[2] + Math.max(dz, 0);
      return inView(lo, hi);
    };
    const texel = (shadowCamera.right - shadowCamera.left) / preset.shadowMap;
    let maxLevel = 0;
    while (maxLevel + 1 < RENDER_LEVELS && NODE0 / 2 ** (maxLevel + 1) / SHADOW_GRID >= SHADOW_TEXELS_PER_CELL * texel) maxLevel++;
    maxLevel = Math.min(maxLevel, preset.terrainLevels - 1);
    shadow = selectNodes({
      index, meta, eye, inFrustum: casts, lodD0, resident: input.resident, capacity: preset.terrainLayers,
      now: input.now, still: true, maxLevel,
    });
    casters = shadow.nodes.filter((n) => { nodeBox(index, floorY, n, min, max); return casts(min, max); });
  }
  const grid = preset.terrainGrid;
  return {
    main, drawn, shadow, casters,
    triangles: drawn.length * nodeTriangles(grid) + 2,
    shadowTriangles: shadowCamera ? casters.length * CASTER_TRIANGLES + 2 : 0,
    calls: (drawn.length > 0 ? 1 : 0) + 1,
    shadowCalls: shadowCamera ? (casters.length > 0 ? 1 : 0) + 1 : 0,
  };
}

/**
 * Whether the picture of this plan still changes with time alone, with the camera standing still: the loop must draw
 * on until it does not. Every selected node counts, not only those drawn: a node just outside the view fading in holds
 * its drawn neighbour's edge at the coarser level (exactly 1 at birth) and blocks that neighbour's split, so its fade
 * changes what is on screen.
 */
export function planChanging(plan: TerrainPlan, now: number): boolean {
  return plan.main.nodes.some((n) => n.bornAt !== BORN_SETTLED && now - n.bornAt < FADE_SECONDS)
    || plan.drawn.some((n) => n.edgeMorph.some((e) => e > 0 && e < 1) || n.cornerMorph.some((e) => e > 0 && e < 1));
}

// ---------------------------------------------------------------------------------------------- geometry

/**
 * The node grid: (grid + 1)² surface vertices, vertex (i, j) at index j·(grid + 1) + i, then the skirt ring: for the
 * north, east, south and west edges in turn, grid + 1 top vertices then grid + 1 bottom vertices (see cdlodShader.ts
 * for `position`). Surface quads split along their north-west to south-east diagonal, as nodeHeightAt does, facing up;
 * skirt triangles face out of the node.
 */
export function buildNodeGeometry(grid: number, skirts: boolean): InstancedBufferGeometry {
  if (!(grid > 0 && grid % 2 === 0)) throw new RangeError(`grid must be even (got ${grid})`);
  const side = grid + 1;
  const surface = side * side;
  const count = surface + (skirts ? 8 * side : 0);
  const position = new Float32Array(count * 3);
  for (let j = 0; j <= grid; j++) {
    for (let i = 0; i <= grid; i++) {
      const o = (j * side + i) * 3;
      position[o] = i;
      position[o + 1] = j;
    }
  }
  const index: number[] = [];
  const at = (i: number, j: number) => j * side + i;
  for (let j = 0; j < grid; j++) {
    for (let i = 0; i < grid; i++) {
      const a = at(i, j);
      const b = at(i + 1, j);
      const d = at(i + 1, j + 1);
      const e = at(i, j + 1);
      index.push(a, d, b, a, e, d);
    }
  }
  if (skirts) {
    // Each edge walked clockwise seen from above, so that seen from outside its skirt runs from right to left.
    const edges: ((k: number) => [number, number])[] = [
      (k) => [k, 0], (k) => [grid, k], (k) => [grid - k, grid], (k) => [0, grid - k],
    ];
    edges.forEach((edge, e) => {
      const top = surface + e * 2 * side;
      const bottom = top + side;
      for (let k = 0; k <= grid; k++) {
        const [i, j] = edge(k);
        for (const [v, s] of [[top + k, e + 1], [bottom + k, e + 5]]) {
          position[v * 3] = i;
          position[v * 3 + 1] = j;
          position[v * 3 + 2] = s;
        }
      }
      for (let k = 0; k < grid; k++) index.push(top + k, top + k + 1, bottom + k, bottom + k, top + k + 1, bottom + k + 1);
    });
  }
  const g = new InstancedBufferGeometry();
  g.setAttribute('position', new BufferAttribute(position, 3));
  g.setIndex(index);
  return g;
}

/** The main mesh's per-instance attributes: the node's, and its paint masks'. */
const MAIN_ATTRIBUTES: readonly string[] = [...CDLOD_INSTANCE_ATTRIBUTES, ...PAINT_INSTANCE_ATTRIBUTES];

/** Per-instance attribute buffers (vec4 each) for `capacity` nodes. */
function instanceAttributes(g: InstancedBufferGeometry, capacity: number,
  names: readonly string[] = CDLOD_INSTANCE_ATTRIBUTES): Record<string, InstancedBufferAttribute> {
  const out: Record<string, InstancedBufferAttribute> = {};
  for (const name of names) {
    const a = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    a.setUsage(DynamicDrawUsage);
    g.setAttribute(name, a);
    out[name] = a;
  }
  g.instanceCount = 0;
  return out;
}

/** The floor closing the block from below: one quad over the map, facing down. */
function buildFloor(meta: MapMeta, y: number): BufferGeometry {
  const hx = (meta.W * meta.mPerPx) / 2;
  const hz = (meta.H * meta.mPerPx) / 2;
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array([-hx, y, -hz, hx, y, -hz, hx, y, hz, -hx, y, hz]), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array([0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0]), 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.computeBoundingSphere();
  return g;
}

/**
 * Normals of a tile from its samples (apron included), as RG8 on the same 259 x 259 layout: east and south components
 * of the unit normal from central differences, mapped from [-1, 1] to [0, 255].
 */
export function tileNormals(heights: Uint16Array, spacing: number, out: Uint8Array, offset: number): void {
  const S = TILE_SAMPLES;
  const k = 1 / (10 * spacing);
  for (let r = 0; r < S; r++) {
    const rn = r > 0 ? r - 1 : r;
    const rs = r < S - 1 ? r + 1 : r;
    for (let c = 0; c < S; c++) {
      const cw = c > 0 ? c - 1 : c;
      const ce = c < S - 1 ? c + 1 : c;
      const dx = ((heights[r * S + ce] - heights[r * S + cw]) * k) / (ce - cw);
      const dz = ((heights[rs * S + c] - heights[rn * S + c]) * k) / (rs - rn);
      const inv = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
      const o = offset + (r * S + c) * 2;
      out[o] = Math.round((-dx * inv * 0.5 + 0.5) * 255);
      out[o + 1] = Math.round((-dz * inv * 0.5 + 0.5) * 255);
    }
  }
}

// ---------------------------------------------------------------------------------------------- masks

/** A mask a node samples: its tile (null: no paint), texture layer (−1: none or not loaded) and when it arrived. */
export interface MaskSlot { ref: TileRef | null; layer: number; born: number }
/** A node's two masks; morph: whether they are two levels the vertex morph blends (else the coarse one stands in). */
export interface MaskSlots { fine: MaskSlot; coarse: MaskSlot; morph: boolean }
export interface MaskLookup {
  /** The tile's layer and arrival time if resident, else null. */
  slot(ref: TileRef): { slot: number; born: number } | null;
  /** Whether the tile exists (holds paint). */
  hasMask(ref: TileRef): boolean;
}

const NO_PAINT: MaskSlot = { ref: null, layer: -1, born: BORN_SETTLED };
/** A node's masks where it has none. */
const NO_SLOTS: MaskSlots = { fine: NO_PAINT, coarse: NO_PAINT, morph: false };

/**
 * The masks a node samples (see paint.ts maskBlend for how the shader combines them). Where its mask level and its
 * parent's differ, both, blended by the morph; a tile not loaded is drawn as absent and fades in when it arrives. Where
 * they are one tile, that tile; until it is loaded and has faded in, the nearest coarser tile at hand stands in for it,
 * so paint fades from the coarser level to the finer, never from nothing (a level without a tile here is no paint).
 */
export function maskSlotsFor(node: Pick<NodeSel, 'mask' | 'parentMask'>, lookup: MaskLookup, now: number): MaskSlots {
  const slotOf = (r: TileRef | null): MaskSlot => {
    if (!r) return NO_PAINT;
    const s = lookup.slot(r);
    return s ? { ref: r, layer: s.slot, born: s.born } : { ref: r, layer: -1, born: BORN_MISSING };
  };
  const f = node.mask;
  const c = node.parentMask;
  const same = f !== null && c !== null && f.level === c.level && f.tx === c.tx && f.tz === c.tz;
  if (!same) return { fine: slotOf(f), coarse: slotOf(c), morph: true };
  const fine = slotOf(f);
  if (fine.layer >= 0 && now - fine.born >= FADE_SECONDS) return { fine, coarse: fine, morph: false };
  let coarse: MaskSlot = { ref: null, layer: -1, born: BORN_MISSING };
  for (let level = f.level - 1; level >= 0; level--) {
    const ref = { level, tx: f.tx >> (f.level - level), tz: f.tz >> (f.level - level) };
    if (!lookup.hasMask(ref)) { coarse = NO_PAINT; break; }
    const s = lookup.slot(ref);
    if (s) { coarse = { ref, layer: s.slot, born: s.born }; break; }
  }
  return { fine, coarse, morph: false };
}

/** One number per tile, as TileCache keys them. */
const tileKeyOf = (r: TileRef): number => (r.level * 1024 + r.tz) * 1024 + r.tx;

// ---------------------------------------------------------------------------------------------- renderer

export interface TerrainStats {
  /** Nodes the selection picked in the view, and per render level. */
  nodes: number; perLevel: number[];
  /** Of those, the nodes actually drawn: a node whose tiles are not in the arrays is left out. */
  instances: number;
  /** Nodes drawn that are still fading in from their parent. */
  fading: number;
  /** Texture-array layers holding tiles, and how many there are. */
  layersUsed: number; layersCap: number;
  /** Tiles the view relies on this frame, and tiles resident, per data level (0..3). */
  inUsePerLevel: number[]; residentPerLevel: number[];
  /** Tile loads pending and tiles that failed. */
  pending: number; failed: number;
  /** Paint masks: layers holding tiles and how many there are, loads pending, tiles failed (all 0 without paint). */
  masks: { used: number; cap: number; pending: number; failed: number };
  /** The whole-map textures: read from the bake (mapTextures.zl), or computed at start-up (buildMapTextures). */
  mapTextures: 'baked' | 'computed';
}

export interface TerrainRendererOptions {
  /** Tints forest ground (see createTerrainMaterial). */
  forest?: ForestTint | null;
  /** Land cover (landcover.zl: W x H x [forest, builtUp]) for the forest stage; none if null. */
  landcover?: Uint8Array | null;
  /** The whole-map textures' bytes as baked (mapTextures.zl), for this logic grid and land cover; computed here if
   *  null (buildMapTextures: seconds). */
  mapTextures?: MapTextureData | null;
  /** Loads a tile's heights; the default fetches it from data/. */
  load?: (ref: TileRef) => Promise<Uint16Array>;
  /** The map's features: with them the ground is painted (paint.ts); without, it is not. */
  paint?: MapFeatures | null;
  /** Loads a tile's paint mask; the default fetches it from data/. */
  loadMask?: (ref: TileRef) => Promise<Uint8Array>;
}

export class TerrainRenderer {
  readonly object = new Group();
  private readonly index: TerrainIndex;
  private readonly meta: MapMeta;
  private still: boolean;
  private quality: Quality;
  private cache: TileCache<Uint16Array>;
  private readonly load: (ref: TileRef) => Promise<Uint16Array>;
  private readonly pinned: TileRef[];
  private heights: DataArrayTexture;
  private normals: DataArrayTexture;
  private readonly uniforms: CdlodUniforms;
  private readonly casterUniforms: CdlodUniforms;
  private readonly material: MeshStandardMaterial;
  private readonly depthMaterial: MeshDepthMaterial;
  private readonly mainMesh: Mesh<InstancedBufferGeometry, MeshStandardMaterial>;
  private readonly casterMesh: Mesh<InstancedBufferGeometry, MeshBasicMaterial>;
  readonly floor: Mesh<BufferGeometry, MeshStandardMaterial>;
  private mainAttrs: Record<string, InstancedBufferAttribute>;
  private casterAttrs: Record<string, InstancedBufferAttribute>;
  private plan: TerrainPlan | null = null;
  /**
   * For tests: scales every level's range (1: the quality's). Changing it changes the level of detail without moving
   * the camera, so whatever a change does to the picture is the levels' doing.
   */
  lodScale = 1;
  /** For tests: scales the streets' reach (1: the quality's, paint.ts streetReach), so they can be seen where level 1 draws. */
  streetReachScale = 1;
  /** The buildings' far range as they are drawn (m; null: the quality's), from which the streets' reach is taken. */
  private buildingFar: number | null = null;
  private eye = { x: 0, y: 0, z: 0 };
  private now = 0;
  /** The ranges of the last update (lodRanges), and the tile getter heightAt reads with: made once, not per query. */
  private ranges: number[] = [];
  private readonly tileOf = (r: TileRef): Uint16Array | null => this.cache.get(r);
  /** Which parts of the drawn surface changed since an earlier update (surfaceToken). */
  private readonly stamps = new SurfaceStamps();
  private readonly hasTile = (r: TileRef): boolean => this.cache.get(r) !== null;
  private settled = false;
  private waiters: (() => void)[] = [];
  private readonly mapTextures: { normal: { dispose(): void }; cover: { dispose(): void } };
  /** Whether the whole-map textures came from the bake (TerrainOptions.mapTextures). */
  private readonly mapTexturesBaked: boolean;
  /** Paint: the mask tiles (null without features), the tiles that exist, and when each resident tile arrived (NaN:
   *  just now, stamped at the next update). */
  private maskCache: TileCache<MaskTile> | null = null;
  private readonly loadMask: (ref: TileRef) => Promise<Uint8Array>;
  private readonly maskExists = new Set<number>();
  private readonly maskBorn = new Map<number, number>();
  private masks: DataArrayTexture;
  private readonly paintInfoTexture: DataTexture;
  /** The paint-info table's bytes (its alpha the highlight), the features it was made from, and the ids highlighted. */
  private readonly paintInfoData: Uint8Array;
  private readonly paintFeatures: MapFeatures | null;
  private highlighted: readonly number[] = [];
  private readonly freerideTexture: DataTexture;
  private readonly paintUniforms: PaintUniforms;
  /** The main pass's nodes' masks this frame. */
  private maskSlots = new Map<NodeSel, MaskSlots>();

  /** Leaves still mode (App.goLive, for tests): from the next update on, levels and masks fade in over time. */
  goLive(): void {
    this.still = false;
  }

  constructor(core: CoreData, quality: Quality, still: boolean, opts: TerrainRendererOptions = {}) {
    this.index = core.terrain;
    this.meta = core.meta;
    this.still = still;
    this.quality = quality;
    this.load = opts.load ?? ((r) => fetchTerrainTile(r.level, r.tx, r.tz));
    this.pinned = core.terrain.tiles.filter((t) => t[0] === 0).map(([level, tx, tz]) => ({ level, tx, tz }));
    const layers = QUALITY[quality].terrainLayers;
    this.heights = makeHeightArray(layers);
    this.normals = makeNormalArray(layers);
    this.cache = this.makeCache(layers);
    const floorY = core.meta.minElev - BASE_DEPTH;
    this.uniforms = {
      uHeights: { value: this.heights }, uNormals: { value: this.normals }, uEye: { value: new Vector3() },
      uEyeLift: { value: 0 }, uNow: { value: 0 }, uGrid: { value: QUALITY[quality].terrainGrid }, uFloorY: { value: floorY },
    };
    this.casterUniforms = { ...this.uniforms, uGrid: { value: SHADOW_GRID } };

    this.loadMask = opts.loadMask ?? ((r) => fetchMaskTile(r.level, r.tx, r.tz));
    const paint = opts.paint ?? null;
    const info = paint ? paintInfo(paint) : { width: 1, height: 1, data: new Uint8Array(4) };
    this.paintInfoTexture = makePaintInfoTexture(info);
    this.paintInfoData = info.data;
    this.paintFeatures = paint;
    const freeride = paint ? freerideDashLines(paint) : { count: 0, data: new Float32Array(8), overCap: false };
    if (freeride.overCap) console.warn(`freeride pistes exceed ${FREERIDE_MAX_SEGMENTS} segments: their bands are drawn even, without dashes`);
    this.freerideTexture = makeFreerideTexture(freeride.data);
    this.masks = makeMaskArray(paint ? QUALITY[quality].maskLayers : 1);
    if (paint) {
      for (const [level, tx, tz, , , hasMask] of core.terrain.tiles) if (hasMask) this.maskExists.add(tileKeyOf({ level, tx, tz }));
      this.maskCache = this.makeMaskCache(QUALITY[quality].maskLayers);
    }
    this.paintUniforms = { uMasks: { value: this.masks }, uPaintInfo: { value: this.paintInfoTexture },
      uPaintDetail: { value: paintDetail(quality) }, uPaintNight: { value: 0 },
      uStreetReach: { value: new Vector2(...streetReach(QUALITY[quality].buildingFar)) }, uFreeride: { value: this.freerideTexture },
      uFreerideCount: { value: freeride.count } };

    const hf = new Heightfield(core.meta, core.logic);
    const map = opts.mapTextures ? makeMapTextures(opts.mapTextures, core.meta.W, core.meta.H) : buildMapTextures(hf, opts.landcover ?? null);
    this.mapTextures = map;
    this.mapTexturesBaked = !!opts.mapTextures;
    this.material = createTerrainMaterial(hf, this.uniforms, map, opts.forest ?? null, this.paintUniforms);
    this.depthMaterial = createTerrainDepthMaterial(this.casterUniforms);

    const mainGeometry = buildNodeGeometry(QUALITY[quality].terrainGrid, true);
    this.mainAttrs = instanceAttributes(mainGeometry, 256, MAIN_ATTRIBUTES);
    this.mainMesh = new Mesh(mainGeometry, this.material);
    this.mainMesh.name = 'terrain';
    this.mainMesh.frustumCulled = false;
    this.mainMesh.receiveShadow = true;
    this.mainMesh.matrixAutoUpdate = false;

    const casterGeometry = buildNodeGeometry(SHADOW_GRID, false);
    this.casterAttrs = instanceAttributes(casterGeometry, 1024);
    // Drawn into the shadow map only (layer 1). A front-side material: the shadow pass draws its back faces.
    this.casterMesh = new Mesh(casterGeometry, new MeshBasicMaterial());
    this.casterMesh.name = 'terrain-caster';
    this.casterMesh.layers.set(1);
    this.casterMesh.castShadow = true;
    this.casterMesh.frustumCulled = false;
    this.casterMesh.matrixAutoUpdate = false;
    this.casterMesh.customDepthMaterial = this.depthMaterial;

    const floorMaterial = new MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 });
    floorMaterial.color.setRGB(0.09, 0.075, 0.07);
    // The block's sides take the live sky's shadows and fog as the terrain does.
    floorMaterial.onBeforeCompile = (shader) => addSky(shader);
    skyMaterial(floorMaterial);
    floorMaterial.customProgramCacheKey = () => 'garmisch-floor';
    this.floor = new Mesh(buildFloor(core.meta, floorY), floorMaterial);
    this.floor.name = 'floor';
    this.floor.castShadow = true;
    this.floor.matrixAutoUpdate = false;

    this.object.name = 'terrain';
    this.object.add(this.mainMesh, this.casterMesh, this.floor);
  }

  /** Resolves once the level-0 tiles are loaded; rejects with a DataError if one cannot be. */
  async ready(): Promise<void> {
    await this.cache.whenIdle();
    const missing = this.pinned.filter((r) => !this.cache.resident(r));
    if (missing.length > 0) {
      throw new DataError(`Terrain tiles could not be loaded: ${missing.map((r) => `${r.level}/${r.tx}_${r.tz}`).join(', ')}`);
    }
  }

  /**
   * The buildings' far range as drawn this frame (m; BuildingView's fitted range, which the triangle budget may make
   * shorter than the quality's): the streets end before the buildings do from it where it is the shorter (streetReach).
   * null or 0: the quality's.
   */
  setBuildingFar(far: number | null): void {
    this.buildingFar = far !== null && far > 0 ? far : null;
    this.setStreetReach();
  }

  private setStreetReach(): void {
    const [from, to] = streetReach(Math.min(QUALITY[this.quality].buildingFar, this.buildingFar ?? Infinity));
    this.paintUniforms.uStreetReach.value.set(from * this.streetReachScale, to * this.streetReachScale);
  }

  /** The finest level's range: the quality's, scaled for tests by lodScale. */
  private get lodD0(): number {
    return QUALITY[this.quality].lodD0 * this.lodScale;
  }

  /**
   * Selects and lays out the nodes for this frame: both passes, from the camera (and the shadow camera's frustum, if
   * given). now: seconds, on a clock that only moves forward; night: how far the paint has gone over to its night tones
   * (paint.ts paintNightShare). Returns the triangles of both passes and the nodes drawn.
   */
  update(camera: Camera, shadowCamera: OrthographicCamera | null, now: number, night = 0): { triangles: number; nodes: number } {
    camera.updateMatrixWorld();
    this.paintUniforms.uPaintNight.value = night;
    this.setStreetReach();
    if (shadowCamera) {
      // The shadow pass draws layer 1 (the caster) as well as layer 0.
      shadowCamera.layers.enable(1);
      shadowCamera.updateMatrixWorld();
    }
    const plan = planTerrain({
      index: this.index, meta: this.meta, quality: this.quality, camera, shadowCamera,
      resident: (r) => this.cache.resident(r), now, still: this.still, previous: this.plan, lodD0: this.lodD0,
    });
    this.plan = plan;
    const inUse = plan.shadow ? plan.main.inUse.concat(plan.shadow.inUse) : plan.main.inUse;
    this.cache.use(inUse, plan.main.wanted);

    camera.getWorldPosition(_v);
    const masksFading = this.updateMasks(plan.drawn, _v, now);
    this.eye = { x: _v.x, y: _v.y, z: _v.z };
    this.now = now;
    (this.uniforms.uEye.value as Vector3).copy(_v);
    this.uniforms.uEyeLift.value = plan.main.eyeLift;
    this.uniforms.uNow.value = now;

    const ranges = lodRanges(this.lodD0);
    this.ranges = ranges;
    this.stamps.update(plan.main, this.eye, ranges, QUALITY[this.quality].terrainGrid, now, this.hasTile);
    this.mainAttrs = this.layout(this.mainMesh, this.mainAttrs, plan.drawn, QUALITY[this.quality].terrainGrid, ranges);
    this.casterAttrs = this.layout(this.casterMesh, this.casterAttrs, plan.casters, SHADOW_GRID, ranges);
    this.casterMesh.visible = shadowCamera !== null && plan.casters.length > 0;

    this.settled = this.cache.idle() && (this.maskCache?.idle() ?? true) && !masksFading && !planChanging(plan, now);
    if (this.settled) for (const w of this.waiters.splice(0)) w();
    return { triangles: plan.triangles + plan.shadowTriangles, nodes: plan.drawn.length };
  }

  /** Whether, as of the last update, nothing is loading and nothing is fading. */
  get isSettled(): boolean {
    return this.settled;
  }

  /** Resolves at the first update with nothing loading and nothing fading (at once if the last one was such). */
  whenSettled(): Promise<void> {
    if (this.settled) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Switches grid, ranges and layer count; the tiles at hand carry over into the new layers (as many as fit). */
  setQuality(q: Quality): void {
    if (q === this.quality) return;
    const before = QUALITY[this.quality];
    const after = QUALITY[q];
    this.quality = q;
    if (after.terrainGrid !== before.terrainGrid) {
      this.mainMesh.geometry.dispose();
      const g = buildNodeGeometry(after.terrainGrid, true);
      this.mainAttrs = instanceAttributes(g, 256, MAIN_ATTRIBUTES);
      this.mainMesh.geometry = g;
      this.uniforms.uGrid.value = after.terrainGrid;
    }
    if (after.terrainLayers !== before.terrainLayers) {
      // The tiles at hand move into the new arrays, the level-0 ones and those in use first, so the terrain keeps
      // drawing through the switch instead of vanishing until they load again.
      const oldCache = this.cache;
      const oldHeights = this.heights;
      const oldNormals = this.normals;
      const inUse = this.plan ? this.plan.main.inUse.concat(this.plan.shadow?.inUse ?? []) : [];
      const seed: { ref: TileRef; value: Uint16Array }[] = [];
      for (const ref of this.pinned.concat(inUse, oldCache.residents())) {
        const value = oldCache.get(ref);
        if (value) seed.push({ ref, value });
      }
      this.heights = makeHeightArray(after.terrainLayers);
      this.normals = makeNormalArray(after.terrainLayers);
      this.cache = this.makeCache(after.terrainLayers, seed);
      const n = TILE_SAMPLES * TILE_SAMPLES;
      for (const ref of this.cache.residents()) {
        const from = oldCache.slotOf(ref);
        const to = this.cache.slotOf(ref);
        (this.heights.image.data as Uint16Array).set((oldHeights.image.data as Uint16Array).subarray(from * n, (from + 1) * n), to * n);
        (this.normals.image.data as Uint8Array).set((oldNormals.image.data as Uint8Array).subarray(from * n * 2, (from + 1) * n * 2), to * n * 2);
        // Listed for upload: once any layer is listed (a tile loading before the first draw), three uploads only the
        // listed ones, and a carried-over layer left out would reach the graphics chip as zeros.
        this.heights.addLayerUpdate(to);
        this.normals.addLayerUpdate(to);
      }
      oldHeights.dispose();
      oldNormals.dispose();
      oldCache.close();
      this.uniforms.uHeights.value = this.heights;
      this.uniforms.uNormals.value = this.normals;
    }
    if (this.maskCache && after.maskLayers !== before.maskLayers) {
      // The mask tiles at hand move over likewise, keeping their arrival times (nothing fades in again).
      const oldCache = this.maskCache;
      const oldMasks = this.masks;
      const seed: { ref: TileRef; value: MaskTile }[] = [];
      const inUse = [...this.maskSlots.values()].flatMap((m) => [m.fine.ref, m.coarse.ref]).filter((r): r is TileRef => r !== null);
      for (const ref of inUse.concat(oldCache.residents())) {
        const value = oldCache.get(ref);
        if (value) seed.push({ ref, value });
      }
      this.masks = makeMaskArray(after.maskLayers);
      this.maskCache = this.makeMaskCache(after.maskLayers, seed);
      const n = MASK_SAMPLES * MASK_SAMPLES * 4;
      for (const ref of this.maskCache.residents()) {
        const from = oldCache.slotOf(ref);
        const to = this.maskCache.slotOf(ref);
        (this.masks.image.data as Uint8Array).set((oldMasks.image.data as Uint8Array).subarray(from * n, (from + 1) * n), to * n);
        this.masks.addLayerUpdate(to);
      }
      this.forgetEvicted();
      oldMasks.dispose();
      oldCache.close();
      this.paintUniforms.uMasks.value = this.masks;
    }
    this.paintUniforms.uPaintDetail.value = paintDetail(q);
    this.maskSlots = new Map();
    this.plan = null;
    this.settled = false;
  }

  /** After the graphics context is restored: every resident layer is uploaded again from the CPU copies. */
  restoreAfterContextLoss(): void {
    this.paintInfoTexture.needsUpdate = true;
    this.freerideTexture.needsUpdate = true;
    for (const t of [this.heights, this.normals, this.masks]) {
      t.clearLayerUpdates();
      t.needsUpdate = true;
    }
  }

  stats(): TerrainStats {
    const perLevel = new Array<number>(RENDER_LEVELS).fill(0);
    for (const n of this.plan?.drawn ?? []) perLevel[n.n]++;
    const inUsePerLevel = [0, 0, 0, 0];
    for (const r of this.plan?.main.inUse ?? []) inUsePerLevel[r.level]++;
    const residentPerLevel = [0, 0, 0, 0];
    for (const r of this.cache.residents()) residentPerLevel[r.level]++;
    const s = this.cache.stats();
    const fading = (this.plan?.drawn ?? []).filter((n) => n.bornAt !== BORN_SETTLED && this.now - n.bornAt < FADE_SECONDS).length;
    const m = this.maskCache?.stats() ?? { resident: 0, capacity: 0, pending: 0, failed: 0 };
    return { nodes: this.plan?.drawn.length ?? 0, perLevel, instances: this.mainMesh.geometry.instanceCount, fading, layersUsed: s.resident, layersCap: s.capacity, inUsePerLevel, residentPerLevel,
      pending: s.pending, failed: s.failed, masks: { used: m.resident, cap: m.capacity, pending: m.pending, failed: m.failed },
      mapTextures: this.mapTexturesBaked ? 'baked' : 'computed' };
  }

  /**
   * The snow paint id drawn at world (x, z) (an index into MapFeatures.paint; 0: none), read from the CPU copy of the
   * finest mask resident there (paint.ts drawnSnowId): level 2 where its tile is in, else level 1, else level 0. A tile
   * with no mask holds no paint: 0. Without paint, or where no mask is in yet: 0.
   */
  paintIdAt(x: number, z: number): number {
    const f = this.paintFeatures;
    const m = this.maskAt(x, z);
    return m && f ? drawnSnowId(this.masks.image.data as Uint8Array, m.offset, m.pixelM, m.x0, m.z0, x, z, (id) => f.paint[id]?.kind ?? 'none') : 0;
  }

  /**
   * The infrastructure drawn at world (x, z), under any snow paint, read as paintIdAt reads the snow paint, and the pixel
   * size of the mask it is read from, m (the lines of a coarse mask are drawn wider than they are).
   */
  infraAt(x: number, z: number): { kind: PaintKind; pixelM: number } {
    const m = this.maskAt(x, z);
    return m ? { kind: drawnInfraKind(this.masks.image.data as Uint8Array, m.offset, m.pixelM, m.x0, m.z0, x, z), pixelM: m.pixelM }
      : { kind: 'none', pixelM: levelSpacing(MASK_LEVELS - 1) };
  }

  /** The finest mask resident at world (x, z): where its bytes start, its pixel size and north-west corner; null for none. */
  private maskAt(x: number, z: number): { offset: number; pixelM: number; x0: number; z0: number } | null {
    const cache = this.maskCache;
    if (!cache || !this.paintFeatures) return null;
    const x0 = -(this.meta.W * this.meta.mPerPx) / 2;
    const z0 = -(this.meta.H * this.meta.mPerPx) / 2;
    const bytesPerTile = MASK_SAMPLES * MASK_SAMPLES * 4;
    for (let level = MASK_LEVELS - 1; level >= 0; level--) {
      const size = tileSize(level);
      const ref = { level, tx: Math.floor((x - x0) / size), tz: Math.floor((z - z0) / size) };
      if (!this.maskExists.has(tileKeyOf(ref))) return null;
      const slot = cache.slotOf(ref);
      if (slot < 0) continue;
      return { offset: slot * bytesPerTile, pixelM: levelSpacing(level), x0: x0 + ref.tx * size, z0: z0 + ref.tz * size };
    }
    return null;
  }

  /**
   * Highlights a picked piste or track: its snow paint ids (the paint-info table's alpha, paint.ts), none for []. Drawn
   * from the next frame on (the caller asks for it).
   */
  highlight(paintIds: readonly number[]): void {
    const data = this.paintInfoData;
    const ids = this.paintFeatures ? paintIds.filter((id) => id > 0 && 4 * id + 3 < data.length) : [];
    if (ids.join() === this.highlighted.join()) return;
    for (const id of this.highlighted) data[4 * id + 3] = 0;
    for (const id of ids) data[4 * id + 3] = 255;
    this.highlighted = ids;
    this.paintInfoTexture.needsUpdate = true;
  }

  /**
   * Draws pistes (their snow paint ids) as closed by `step` of PISTE_CLOSED_STEPS (paint.ts withClosedStep; 0: open).
   * Drawn from the next frame on (the caller asks for it).
   */
  setClosed(paintIds: readonly number[], step: number): void {
    if (!this.paintFeatures) return;
    const data = this.paintInfoData;
    for (const id of paintIds) if (id > 0 && 4 * id + 2 < data.length) data[4 * id + 2] = withClosedStep(data[4 * id + 2], step);
    this.paintInfoTexture.needsUpdate = true;
  }

  /**
   * A token for the surface drawn at world (x, z) as of the last update: equal to one taken at an earlier update only
   * where heightAt(x, z) is the same now (cdlod.ts SurfaceStamps). Whatever stands on the drawn ground reads its height
   * again only where the token changed.
   */
  surfaceToken(x: number, z: number): number {
    return this.plan ? this.stamps.token(x, z) : NaN;
  }

  /** Height in metres of the surface drawn at world (x, z) as of the last update (NaN before the first or off the map). */
  heightAt(x: number, z: number): number {
    if (!this.plan) return NaN;
    return renderedHeightAt(this.plan.main, x, z, this.eye, this.ranges, QUALITY[this.quality].terrainGrid, this.now, this.tileOf);
  }

  dispose(): void {
    this.mainMesh.geometry.dispose();
    this.casterMesh.geometry.dispose();
    this.casterMesh.material.dispose();
    this.floor.geometry.dispose();
    this.floor.material.dispose();
    this.material.dispose();
    this.depthMaterial.dispose();
    this.heights.dispose();
    this.normals.dispose();
    this.masks.dispose();
    this.paintInfoTexture.dispose();
    this.freerideTexture.dispose();
    this.mapTextures.normal.dispose();
    this.mapTextures.cover.dispose();
    this.cache.clear();
    this.maskCache?.close();
  }

  private makeCache(layers: number, seed: { ref: TileRef; value: Uint16Array }[] = []): TileCache<Uint16Array> {
    const cache = new TileCache<Uint16Array>(layers, this.load, { pinned: this.pinned, concurrency: CONCURRENCY, seed });
    // A cache replaced by setQuality may still finish loads: they belong to the old arrays.
    cache.onLoaded((ref, value, slot) => { if (cache === this.cache) this.upload(ref, value, slot); });
    return cache;
  }

  private makeMaskCache(layers: number, seed: { ref: TileRef; value: MaskTile }[] = []): TileCache<MaskTile> {
    const load = async (ref: TileRef): Promise<MaskTile> => ({ bytes: await this.loadMask(ref) });
    const cache = new TileCache<MaskTile>(layers, load, { pinned: [], concurrency: MASK_CONCURRENCY, seed });
    cache.onLoaded((ref, tile, slot) => {
      const bytes = tile.bytes;
      tile.bytes = null;
      if (cache !== this.maskCache || !bytes) return;
      (this.masks.image.data as Uint8Array).set(bytes, slot * MASK_SAMPLES * MASK_SAMPLES * 4);
      this.masks.addLayerUpdate(slot);
      this.masks.needsUpdate = true;
      this.maskBorn.set(tileKeyOf(ref), NaN);
    });
    return cache;
  }

  /**
   * The drawn nodes' masks for this frame (maskSlotsFor), and the mask cache told which tiles are in use and which are
   * wanted: coarser levels first (they stand in for finer ones), nearest first within a level. Returns whether a mask
   * is still fading in.
   */
  private updateMasks(drawn: NodeSel[], eye: Vector3, now: number): boolean {
    this.maskSlots = new Map();
    const cache = this.maskCache;
    if (!cache) return false;
    // Tiles that arrived since the last frame start their fade now (in still mode they are there at once).
    for (const [k, born] of this.maskBorn) if (Number.isNaN(born)) this.maskBorn.set(k, this.still ? BORN_SETTLED : now);
    const lookup: MaskLookup = {
      slot: (r) => {
        const slot = cache.slotOf(r);
        return slot < 0 ? null : { slot, born: this.maskBorn.get(tileKeyOf(r)) ?? BORN_SETTLED };
      },
      hasMask: (r) => this.maskExists.has(tileKeyOf(r)),
    };
    const inUse: TileRef[] = [];
    const wanted = new Map<number, { ref: TileRef; dist: number }>();
    let fading = false;
    for (const node of drawn) {
      const slots = maskSlotsFor(node, lookup, now);
      this.maskSlots.set(node, slots);
      const cx = node.x0 + node.size / 2 - eye.x;
      const cz = node.z0 + node.size / 2 - eye.z;
      const dist = Math.sqrt(cx * cx + cz * cz);
      // (Each of the two by itself: no list per node, every frame.)
      for (let k = 0; k < 2; k++) {
        const m = k === 0 ? slots.fine : slots.coarse;
        if (m.ref && m.layer >= 0) {
          inUse.push(m.ref);
          if (now - m.born < FADE_SECONDS) fading = true;
        }
        const ref = k === 0 ? node.mask : node.parentMask;
        if (!ref || cache.resident(ref)) continue;
        const key = tileKeyOf(ref);
        const w = wanted.get(key);
        if (!w || dist < w.dist) wanted.set(key, { ref, dist });
      }
    }
    const order = [...wanted.values()].sort((a, b) => a.ref.level - b.ref.level || a.dist - b.dist).map((w) => w.ref);
    cache.use(inUse, order);
    this.forgetEvicted();
    return fading || [...this.maskBorn.values()].some((b) => Number.isNaN(b));
  }

  /** Drops the arrival times of mask tiles no longer resident. */
  private forgetEvicted(): void {
    const resident = new Set((this.maskCache?.residents() ?? []).map(tileKeyOf));
    for (const k of [...this.maskBorn.keys()]) if (!resident.has(k)) this.maskBorn.delete(k);
  }

  /** Copies a tile into its layer of both arrays (heights, and normals computed from them). */
  private upload(ref: TileRef, value: Uint16Array, slot: number): void {
    const n = TILE_SAMPLES * TILE_SAMPLES;
    (this.heights.image.data as Uint16Array).set(value, slot * n);
    tileNormals(value, levelSpacing(ref.level), this.normals.image.data as Uint8Array, slot * n * 2);
    for (const t of [this.heights, this.normals]) {
      t.addLayerUpdate(slot);
      t.needsUpdate = true;
    }
  }

  /** Writes the nodes' instance attributes into the mesh (growing its buffers if needed); returns the buffers. */
  private layout(mesh: Mesh<InstancedBufferGeometry>, attrs: Record<string, InstancedBufferAttribute>, nodes: NodeSel[],
    grid: number, ranges: number[]): Record<string, InstancedBufferAttribute> {
    let g = mesh.geometry;
    if (nodes.length > attrs.aNode.count) {
      const fresh = new InstancedBufferGeometry();
      fresh.setAttribute('position', g.getAttribute('position'));
      fresh.setIndex(g.getIndex());
      g.dispose();
      attrs = instanceAttributes(fresh, Math.max(nodes.length, 2 * attrs.aNode.count), Object.keys(attrs));
      mesh.geometry = g = fresh;
    }
    const ox = -(this.meta.W * this.meta.mPerPx) / 2;
    const oz = -(this.meta.H * this.meta.mPerPx) / 2;
    const A = {
      node: attrs.aNode.array as Float32Array, morph: attrs.aMorph.array as Float32Array,
      edge: attrs.aEdge.array as Float32Array, corner: attrs.aCorner.array as Float32Array,
      data: attrs.aData.array as Float32Array, parent: attrs.aParent.array as Float32Array,
    };
    const paint = attrs.aMask ? {
      fine: attrs.aMask.array as Float32Array, coarse: attrs.aParentMask.array as Float32Array, born: attrs.aMaskBorn.array as Float32Array,
    } : null;
    let k = 0;
    for (const node of nodes) {
      const dataSlot = this.cache.slotOf(node.data);
      const parentSlot = this.cache.slotOf(node.parentData);
      if (dataSlot < 0 || parentSlot < 0) continue;
      const o = k * 4;
      A.node[o] = node.x0; A.node[o + 1] = node.z0; A.node[o + 2] = node.size; A.node[o + 3] = node.mapEdge;
      A.morph[o] = ranges[node.n]; A.morph[o + 1] = morphStart(node.n, ranges); A.morph[o + 2] = edgeRamp(node.n, ranges);
      A.morph[o + 3] = node.bornAt;
      for (let s = 0; s < 4; s++) { A.edge[o + s] = node.edgeMorph[s]; A.corner[o + s] = node.cornerMorph[s]; }
      // (Each by itself, no list per node: this runs over every node, every frame.)
      tileAttribute(A.data, o, node, node.data, dataSlot, ox, oz, grid);
      tileAttribute(A.parent, o, node, node.parentData, parentSlot, ox, oz, grid);
      if (paint) {
        const m = this.maskSlots.get(node) ?? NO_SLOTS;
        maskAttribute(paint.fine, o, m.fine, ox, oz);
        maskAttribute(paint.coarse, o, m.coarse, ox, oz);
        paint.born[o] = m.fine.born; paint.born[o + 1] = m.coarse.born; paint.born[o + 2] = m.morph ? 1 : 0; paint.born[o + 3] = 0;
      }
      k++;
    }
    for (const a of Object.values(attrs)) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, k * 4);
      a.needsUpdate = true;
    }
    g.instanceCount = k;
    return attrs;
  }
}

/** A node's tile in its instance attribute (aData, aParent): its layer, the node's corner in it, its cell, in samples. */
function tileAttribute(arr: Float32Array, o: number, node: NodeSel, ref: TileRef, slot: number, ox: number, oz: number, grid: number): void {
  const s = levelSpacing(ref.level);
  const ts = tileSize(ref.level);
  arr[o] = slot;
  arr[o + 1] = (node.x0 - (ox + ref.tx * ts)) / s;
  arr[o + 2] = (node.z0 - (oz + ref.tz * ts)) / s;
  arr[o + 3] = node.size / grid / s;
}

/** A node's mask tile in its instance attribute (aMask, aParentMask): its layer, its corner, its spacing. */
function maskAttribute(arr: Float32Array, o: number, slot: MaskSlot, ox: number, oz: number): void {
  const ref = slot.ref;
  arr[o] = slot.layer;
  arr[o + 1] = ref ? ox + ref.tx * tileSize(ref.level) : 0;
  arr[o + 2] = ref ? oz + ref.tz * tileSize(ref.level) : 0;
  arr[o + 3] = ref ? levelSpacing(ref.level) : levelSpacing(3);
}

function makeHeightArray(layers: number): DataArrayTexture {
  const t = new DataArrayTexture(new Uint16Array(TILE_SAMPLES * TILE_SAMPLES * layers), TILE_SAMPLES, TILE_SAMPLES, layers);
  t.format = RedIntegerFormat;
  t.type = UnsignedShortType;
  t.internalFormat = 'R16UI';
  t.minFilter = NearestFilter;
  t.magFilter = NearestFilter;
  t.generateMipmaps = false;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

function makeNormalArray(layers: number): DataArrayTexture {
  const t = new DataArrayTexture(new Uint8Array(TILE_SAMPLES * TILE_SAMPLES * 2 * layers), TILE_SAMPLES, TILE_SAMPLES, layers);
  t.format = RGFormat;
  t.type = UnsignedByteType;
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

/**
 * A mask tile as the mask cache holds it: its bytes only until they are copied into the masks' array (whose CPU copy
 * restores the layers after a context loss and moves them on a quality change); after that the entry is a marker.
 */
interface MaskTile { bytes: Uint8Array | null }

/** The paint masks: RGBA8 [b0, b1, sdfSnow, sdfInfra], filtered for the distances, fetched as bytes for the codes. */
function makeMaskArray(layers: number): DataArrayTexture {
  const t = new DataArrayTexture(new Uint8Array(MASK_SAMPLES * MASK_SAMPLES * 4 * layers), MASK_SAMPLES, MASK_SAMPLES, layers);
  t.format = RGBAFormat;
  t.type = UnsignedByteType;
  t.minFilter = LinearFilter;
  t.magFilter = LinearFilter;
  t.generateMipmaps = false;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

function makePaintInfoTexture(info: { width: number; height: number; data: Uint8Array }): DataTexture {
  const t = new DataTexture(info.data, info.width, info.height, RGBAFormat, UnsignedByteType);
  t.minFilter = NearestFilter;
  t.magFilter = NearestFilter;
  t.generateMipmaps = false;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

/** The freeride centrelines (paint.ts freerideDashLines): RGBA float texels in one row, read with texelFetch. */
function makeFreerideTexture(data: Float32Array): DataTexture {
  const t = new DataTexture(data, data.length / 4, 1, RGBAFormat, FloatType);
  t.minFilter = NearestFilter;
  t.magFilter = NearestFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

/** The paint's fine detail is drawn at every quality but low. */
const paintDetail = (q: Quality): number => (q === 'low' ? 0 : 1);
