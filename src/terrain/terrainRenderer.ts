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
 */
import {
  BufferAttribute, BufferGeometry, DataArrayTexture, DynamicDrawUsage, Frustum, Group, InstancedBufferAttribute,
  InstancedBufferGeometry, LinearMipmapLinearFilter, Box3, LinearFilter, Matrix4, Mesh, MeshBasicMaterial, MeshDepthMaterial,
  MeshStandardMaterial,
  NearestFilter, RedIntegerFormat, RGFormat, UnsignedByteType, UnsignedShortType, Vector3, type Camera, type OrthographicCamera,
} from 'three';
import { levelSpacing, tileSize, TILE_SAMPLES, type MapMeta, type TerrainIndex } from '../data/formats';
import { DataError, fetchTerrainTile, type CoreData } from '../data/load';
import { Heightfield } from '../geo/heightfield';
import { QUALITY, type Quality } from '../quality';
import {
  BORN_SETTLED, edgeRamp, FADE_SECONDS, lodRanges, morphStart, NODE0, nodeHeightRange, RENDER_LEVELS, renderedHeightAt,
  selectNodes, type NodeSel, type Selection, type TileRef,
} from './cdlod';
import { CDLOD_INSTANCE_ATTRIBUTES } from './cdlodShader';
import {
  buildMapTextures, createTerrainDepthMaterial, createTerrainMaterial, type CdlodUniforms, type ForestTint,
} from './terrainMaterial';
import { TileCache } from './tileCache';

/** Depth of the block below the lowest terrain, in metres: the walls drop to minElev − BASE_DEPTH. */
export const BASE_DEPTH = 1000;
/** Grid cells per side of a shadow caster node. */
export const SHADOW_GRID = 8;
/** The caster's grid cells are at least this many shadow-map texels across: finer detail would not show. */
export const SHADOW_TEXELS_PER_CELL = 4;
/** Tile loads in flight at once. */
const CONCURRENCY = 4;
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
  const [lo, hi] = nodeHeightRange(index, n);
  min[0] = n.x0; min[1] = n.mapEdge ? floorY : lo; min[2] = n.z0;
  max[0] = n.x0 + n.size; max[1] = hi; max[2] = n.z0 + n.size;
}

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

/** Per-instance attribute buffers for `capacity` nodes. */
function instanceAttributes(g: InstancedBufferGeometry, capacity: number): Record<string, InstancedBufferAttribute> {
  const out: Record<string, InstancedBufferAttribute> = {};
  for (const name of CDLOD_INSTANCE_ATTRIBUTES) {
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
}

export interface TerrainRendererOptions {
  /** Tints forest ground (see createTerrainMaterial). */
  forest?: ForestTint | null;
  /** Loads a tile's heights; the default fetches it from data/. */
  load?: (ref: TileRef) => Promise<Uint16Array>;
}

export class TerrainRenderer {
  readonly object = new Group();
  private readonly index: TerrainIndex;
  private readonly meta: MapMeta;
  private readonly still: boolean;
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
  private eye = { x: 0, y: 0, z: 0 };
  private now = 0;
  private settled = false;
  private waiters: (() => void)[] = [];
  private readonly mapTextures: { normal: { dispose(): void }; cover: { dispose(): void } };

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

    const hf = new Heightfield(core.meta, core.logic);
    const map = buildMapTextures(hf);
    this.mapTextures = map;
    this.material = createTerrainMaterial(hf, this.uniforms, map, opts.forest ?? null);
    this.depthMaterial = createTerrainDepthMaterial(this.casterUniforms);

    const mainGeometry = buildNodeGeometry(QUALITY[quality].terrainGrid, true);
    this.mainAttrs = instanceAttributes(mainGeometry, 256);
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

  /** The finest level's range: the quality's, scaled for tests by lodScale. */
  private get lodD0(): number {
    return QUALITY[this.quality].lodD0 * this.lodScale;
  }

  /**
   * Selects and lays out the nodes for this frame: both passes, from the camera (and the shadow camera's frustum, if
   * given). now: seconds, on a clock that only moves forward. Returns the triangles of both passes and the nodes drawn.
   */
  update(camera: Camera, shadowCamera: OrthographicCamera | null, now: number): { triangles: number; nodes: number } {
    camera.updateMatrixWorld();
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
    this.eye = { x: _v.x, y: _v.y, z: _v.z };
    this.now = now;
    (this.uniforms.uEye.value as Vector3).copy(_v);
    this.uniforms.uEyeLift.value = plan.main.eyeLift;
    this.uniforms.uNow.value = now;

    const ranges = lodRanges(this.lodD0);
    this.mainAttrs = this.layout(this.mainMesh, this.mainAttrs, plan.drawn, QUALITY[this.quality].terrainGrid, ranges);
    this.casterAttrs = this.layout(this.casterMesh, this.casterAttrs, plan.casters, SHADOW_GRID, ranges);
    this.casterMesh.visible = shadowCamera !== null && plan.casters.length > 0;

    this.settled = this.cache.idle() && !planChanging(plan, now);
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
      this.mainAttrs = instanceAttributes(g, 256);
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
    this.plan = null;
    this.settled = false;
  }

  /** After the graphics context is restored: every resident layer is uploaded again from the CPU copies. */
  restoreAfterContextLoss(): void {
    for (const t of [this.heights, this.normals]) {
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
    return { nodes: this.plan?.drawn.length ?? 0, perLevel, instances: this.mainMesh.geometry.instanceCount, fading, layersUsed: s.resident, layersCap: s.capacity, inUsePerLevel, residentPerLevel,
      pending: s.pending, failed: s.failed };
  }

  /** Height in metres of the surface drawn at world (x, z) as of the last update (NaN before the first or off the map). */
  heightAt(x: number, z: number): number {
    if (!this.plan) return NaN;
    return renderedHeightAt(this.plan.main, x, z, this.eye, lodRanges(this.lodD0),
      QUALITY[this.quality].terrainGrid, this.now, (r) => this.cache.get(r));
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
    this.mapTextures.normal.dispose();
    this.mapTextures.cover.dispose();
    this.cache.clear();
  }

  private makeCache(layers: number, seed: { ref: TileRef; value: Uint16Array }[] = []): TileCache<Uint16Array> {
    const cache = new TileCache<Uint16Array>(layers, this.load, { pinned: this.pinned, concurrency: CONCURRENCY, seed });
    // A cache replaced by setQuality may still finish loads: they belong to the old arrays.
    cache.onLoaded((ref, value, slot) => { if (cache === this.cache) this.upload(ref, value, slot); });
    return cache;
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
      attrs = instanceAttributes(fresh, Math.max(nodes.length, 2 * attrs.aNode.count));
      mesh.geometry = g = fresh;
    }
    const ox = -(this.meta.W * this.meta.mPerPx) / 2;
    const oz = -(this.meta.H * this.meta.mPerPx) / 2;
    const A = {
      node: attrs.aNode.array as Float32Array, morph: attrs.aMorph.array as Float32Array,
      edge: attrs.aEdge.array as Float32Array, corner: attrs.aCorner.array as Float32Array,
      data: attrs.aData.array as Float32Array, parent: attrs.aParent.array as Float32Array,
    };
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
      for (const [arr, ref, slot] of [[A.data, node.data, dataSlot], [A.parent, node.parentData, parentSlot]] as const) {
        const s = levelSpacing(ref.level);
        const ts = tileSize(ref.level);
        arr[o] = slot;
        arr[o + 1] = (node.x0 - (ox + ref.tx * ts)) / s;
        arr[o + 2] = (node.z0 - (oz + ref.tz * ts)) / s;
        arr[o + 3] = node.size / grid / s;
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
