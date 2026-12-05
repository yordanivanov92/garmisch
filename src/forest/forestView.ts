/**
 * The forest as drawn: instanced conifers on the tiles around the camera target. Towards
 * treeDistance the trees shrink away while the terrain's forest tint takes over on the same ring;
 * when more than treeCap trees would be drawn, or trees grow too small on screen, the forest thins
 * out evenly everywhere, each thinned tree shrinking away rather than vanishing. How far it thins
 * changes smoothly as the camera moves, so panning never makes trees pop. Trees stand on the
 * ground they are given (see ForestGround), sunk on slopes so no edge floats. Tiles are
 * placed and grounded one per update, ahead of the camera where it can; nothing is placed while
 * trees are too small on screen to draw.
 */
import {
  BufferAttribute, BufferGeometry, Color, DoubleSide, DynamicDrawUsage, Group, InstancedBufferAttribute, InstancedMesh,
  MeshDepthMaterial, MeshStandardMaterial, Vector4,
} from 'three';
import type { Heightfield } from '../geo/heightfield';
import { QUALITY, type Quality } from '../quality';
import { makeTiles, sampleX, sampleZ, TILE_CELLS, type Tile } from './tiles';
import { placeTrees, type DensityMap } from './placement';

/** Triangles in one tree: three open cones of six sides. */
export const TREE_TRIANGLES = 18;

/**
 * Trees thin out over the outer FADE_SHARE of treeDistance, measured from the camera target: each
 * shrinks away over TREE_FADE_SHARE of that ring, starting at a distance of its own, so the forest
 * gets sparser towards the edge rather than smaller.
 */
export const FADE_SHARE = 0.45;
const TREE_FADE_SHARE = 0.3;
/** Trees are chosen out to MARGIN_M beyond treeDistance, and chosen again once the target has moved half that. */
const MARGIN_M = 160;
/**
 * Ground metres per screen pixel at the camera target below which all trees are drawn, and at
 * which none are: an average tree is then about four and two pixels tall, and the terrain's
 * canopy tint carries the forest on its own.
 */
export const TREES_FULL_MPP = 5;
export const TREES_NONE_MPP = 9;
/**
 * Each tree has a rank in [0, 1), random over the tile. Thinning to threshold s draws the trees
 * ranked below s, each shrinking away over the last RANK_BAND below it; s runs up to 1 + RANK_BAND.
 */
const RANK_BAND = 0.15;
/** Resolution of the rank threshold the tree cap imposes. */
const RANK_BINS = 512;
/**
 * The cap's threshold is worked out on a grid of this spacing in metres and interpolated between
 * grid points, so it changes smoothly with the target. Each grid point counts the trees within
 * reach plus a cell diagonal of it: that disk holds the disk around any target in the four cells
 * next to it, so the largest threshold of a cell's corners keeps the cap anywhere in the cell.
 */
const CAP_GRID_M = 100;
/** Trees ranked up to this far above the current threshold are chosen ahead, at zero size, so zooming in grows them smoothly. */
const RANK_AHEAD = 0.03;
/**
 * How much further than the trees' own reach the cap looks: a corner of the target's grid cell lies
 * up to a cell diagonal away, and counts trees a further diagonal out.
 */
const CAP_REACH_M = 2 * CAP_GRID_M * Math.SQRT2;
/** When an update has no other tile work, it places or grounds a tile this far beyond what is needed, ahead of a moving camera. */
const AHEAD_M = 1000;
/** Placed tiles this far beyond what is placed ahead are let go. */
const RELEASE_M = 4000;
/**
 * In live frames, the trees drawn grow in and thin out over no less than this many seconds for the
 * full range, so a forest that becomes ready, or is no longer covered, never appears or goes at once.
 */
export const TREES_RAMP_S = 0.4;

/**
 * Trees are drawn wider and taller than the heights they are placed with, so they read as chunky
 * toy conifers at map scale: TREE_WIDTH times as wide and TREE_HEIGHT times as tall as the tiers
 * below give for a tree 1 m tall.
 */
const TREE_WIDTH = 1.6;
const TREE_HEIGHT = 1.3;
/** Tree tiers, bottom to top, for a tree 1 m tall at the base proportions: base and tip height, base radius, colour. */
const TIERS = [
  { y0: 0, y1: 0.5, r: 0.2, colour: '#1f4a22' },
  { y0: 0.3, y1: 0.76, r: 0.155, colour: '#265a29' },
  { y0: 0.55, y1: 1, r: 0.105, colour: '#2e6a2f' },
];
/** Radius of a tree's bottom rim per metre of its placed height. */
export const TREE_RIM_RADIUS = TIERS[0].r * TREE_WIDTH;
/** Trees stand this far into the ground below the lowest corner of their bottom rim. */
const BASE_SINK_M = 0.3;
/** Along each tier from base (0) to tip (1), snow covers the branches from here up. */
const SNOW_FROM = 0.36;
/**
 * Metres a screen pixel spans at a tree over which the snow on its branches fades out: once a
 * tree is a few pixels tall, white tips would only speckle the forest.
 */
const SNOW_GONE_MPP = [1.5, 3.5] as const;

/**
 * The surface trees stand on. Its version under a forest tile changes when the surface there changes; the trees are
 * then grounded again (one tile per update). heightAt gives the surface of that version.
 */
export interface ForestGround {
  heightAt(x: number, z: number, version: number): number;
}

export interface ForestFrame {
  /** Tile meshes drawn and trees in them (an upper bound: some may be culled or shrunk to nothing). */
  meshes: number; trees: number; triangles: number;
  /** Tile meshes and triangles drawn into the shadow map (an upper bound, as for the view). */
  casters: number; shadowTriangles: number;
  /**
   * Tile work is still needed before the forest is complete here: tiles to place or to ground on a
   * changed ground, done one tile per update. Until then the trees chosen before are kept
   * (none at first, the terrain's tint showing the forest), thinned if the frame's room requires.
   */
  pending: boolean;
  /** The trees drawn are still fading in or out towards what this place calls for (live frames only). */
  fading: boolean;
}

/** Most trees, each drawn in the view and into the shadow map, that fit in a triangle budget of which others are already taken. */
export function treesWithin(budgetTriangles: number, otherTriangles: number): number {
  return Math.max(0, Math.floor((budgetTriangles - otherTriangles) / (2 * TREE_TRIANGLES)));
}

/**
 * The tree model, for a tree placed 1 m tall, as non-indexed flat-shaded triangles: position, face
 * normal, tier colour and snow (0 at a tier's base, 1 at its tip).
 */
export function buildTreeGeometry(): BufferGeometry {
  const position: number[] = [];
  const normal: number[] = [];
  const colour: number[] = [];
  const snow: number[] = [];
  const c = new Color();
  for (const tier of TIERS) {
    c.set(tier.colour);
    const y0 = tier.y0 * TREE_HEIGHT;
    const y1 = tier.y1 * TREE_HEIGHT;
    const r = tier.r * TREE_WIDTH;
    const h = y1 - y0;
    for (let k = 0; k < 6; k++) {
      const a0 = (k * Math.PI) / 3;
      const a1 = ((k + 1) * Math.PI) / 3;
      const am = (a0 + a1) / 2;
      // Seen from outside, tip then rim at a1 then rim at a0 runs anticlockwise.
      // The facet's outward normal: its middle lies r cos 30° from the axis.
      const n = [Math.cos(am) * h, r * Math.cos(Math.PI / 6), Math.sin(am) * h];
      const len = Math.hypot(n[0], n[1], n[2]);
      const pts = [[0, y1, 0, 1], [r * Math.cos(a1), y0, r * Math.sin(a1), 0], [r * Math.cos(a0), y0, r * Math.sin(a0), 0]];
      for (const p of pts) {
        position.push(p[0], p[1], p[2]);
        normal.push(n[0] / len, n[1] / len, n[2] / len);
        colour.push(c.r, c.g, c.b);
        snow.push(p[3]);
      }
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(position), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(normal), 3));
  g.setAttribute('color', new BufferAttribute(new Float32Array(colour), 3));
  g.setAttribute('snow', new BufferAttribute(new Float32Array(snow), 1));
  g.computeBoundingSphere();
  return g;
}

/**
 * Vertex code shared by the tree and its shadow: shrink the tree about its base as it nears the
 * edge of the trees drawn (each at its own distance there) and as thinning reaches its rank.
 */
const SHRINK = /* glsl */ `
vec2 treeBase = vec2(instanceMatrix[3][0], instanceMatrix[3][2]);
float treeRing = uForestFade.w - uForestFade.z;
float treeGone = uForestFade.z + instanceColor.b * ${(1 - TREE_FADE_SHARE).toFixed(3)} * treeRing;
float treeScale = 1.0 - smoothstep(treeGone, treeGone + ${TREE_FADE_SHARE.toFixed(3)} * treeRing, distance(treeBase, uForestFade.xy));
treeScale *= clamp((uTreeThreshold - instanceColor.r) / ${RANK_BAND.toFixed(3)}, 0.0, 1.0);
transformed *= treeScale;
`;
const SHRINK_PARS = 'uniform vec4 uForestFade;\nuniform float uTreeThreshold;';

/**
 * Per tile: its trees in rank order (x, y, z, height, yaw each); where each stands on each version
 * of the ground, worked out on first need; its mesh while it has trees chosen and the ground
 * version they were stood on.
 */
interface TileForest { trees: Float32Array; count: number; bases: Map<number, Float32Array>; mesh: InstancedMesh | null; version: number }

export class ForestView {
  readonly object = new Group();
  /** Centre x and z of the trees drawn, inner and outer fade radius; shared with the terrain's tint. */
  readonly fade = { value: new Vector4() };
  /** Share of the forest drawn as trees inside the fade; shared with the terrain's tint. */
  readonly share = { value: 0 };
  /** The rank threshold drawn; see RANK_BAND. */
  private readonly threshold = { value: 0 };
  /** The threshold the trees chosen allow here, which the one drawn moves towards. */
  private goal = 0;
  private readonly hf: Heightfield;
  private readonly ground: ForestGround;
  private readonly density: DensityMap;
  private readonly tiles: Tile[];
  private readonly forests = new Map<number, TileForest>();
  private readonly geometry = buildTreeGeometry();
  private readonly material: MeshStandardMaterial;
  private readonly depthMaterial: MeshDepthMaterial;
  private cap: number;
  private distance: number;
  /** The cap's rank threshold at grid points, keyed by gridKey; 1 + RANK_BAND where the cap does not bind. */
  private readonly capThresholds = new Map<number, number>();
  /** The last choice of trees: where and in which grid cell it was centred, the rank limit it used, and how many trees it took. */
  private chosen: { x: number; z: number; cell: number; limit: number; wanted: number; room: number; roomBound: boolean; trees: number } | null = null;

  /**
   * hf: the heightfield the forest is placed on (its tiles are the forest's tiles). ground: the surface the trees
   * stand on.
   */
  constructor(hf: Heightfield, density: DensityMap, quality: Quality, ground: ForestGround) {
    this.hf = hf;
    this.ground = ground;
    this.density = density;
    this.tiles = makeTiles(hf);
    this.cap = QUALITY[quality].treeCap;
    this.distance = QUALITY[quality].treeDistance;
    this.object.name = 'forest';

    this.material = new MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.9, metalness: 0, side: DoubleSide });
    const snowColour = { value: new Color('#eef3f8') };
    this.material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, { uForestFade: this.fade, uTreeThreshold: this.threshold, uTreeSnow: snowColour });
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${SHRINK_PARS}\nattribute float snow;\nvarying float vTreeSnow;`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${SHRINK}`)
        // instanceColor carries rank, shade and where in the ring the tree fades, not a colour.
        .replace('#include <color_vertex>', 'vColor = vec4(color * instanceColor.g, 1.0);\nvTreeSnow = snow;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uTreeSnow;\nvarying float vTreeSnow;')
        // Snow on the branches fades out where a pixel spans metres (see SNOW_GONE_MPP).
        .replace('#include <color_fragment>', `#include <color_fragment>
float treeSnow = smoothstep(${SNOW_FROM.toFixed(3)}, ${(SNOW_FROM + 0.06).toFixed(3)}, vTreeSnow);
treeSnow *= 1.0 - smoothstep(${SNOW_GONE_MPP[0].toFixed(2)}, ${SNOW_GONE_MPP[1].toFixed(2)}, length(fwidth(vViewPosition)));
diffuseColor.rgb = mix(diffuseColor.rgb, uTreeSnow, treeSnow);`);
    };
    this.material.customProgramCacheKey = () => 'garmisch-tree';

    this.depthMaterial = new MeshDepthMaterial();
    this.depthMaterial.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, { uForestFade: this.fade, uTreeThreshold: this.threshold });
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${SHRINK_PARS}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${SHRINK}`);
    };
    this.depthMaterial.customProgramCacheKey = () => 'garmisch-tree-depth';
  }

  /** Switches tree cap and distance; trees are chosen again on the next update. */
  setQuality(q: Quality): void {
    this.cap = QUALITY[q].treeCap;
    this.distance = QUALITY[q].treeDistance;
    // Meshes are sized for the old cap, and its thresholds for the old cap and distance.
    for (const f of this.forests.values()) this.dropMesh(f);
    this.capThresholds.clear();
    this.chosen = null;
  }

  /**
   * Places the forest for a frame. target: the camera target. metresPerPixel: ground metres one
   * screen pixel spans at the target. versionOf: the version of the ground under each forest tile
   * (makeTiles order; see ForestGround), so trees stand on the surface as it is now. maxTrees: most
   * trees the frame has room for, if fewer than the quality's tree cap.
   *
   * Placing a tile's trees or grounding them on a new ground takes several milliseconds, so
   * each update does at most one such tile job: first what the trees here need, otherwise a tile
   * ahead. The frame says whether needed work remains (pending). While the trees chosen before do
   * not reach the target, none are drawn there and the terrain's canopy tint shows the forest.
   *
   * dtSeconds: time since the previous live frame; the trees drawn then change at most at the
   * TREES_RAMP_S rate. Infinity, the default and still mode's, shows the final state at once.
   */
  update(target: { x: number; z: number }, metresPerPixel: number, versionOf: (k: number) => number, maxTrees = Infinity,
    dtSeconds = Infinity): ForestFrame {
    const inner = this.distance * (1 - FADE_SHARE);
    this.fade.value.set(target.x, target.z, inner, this.distance);
    const wanted = (1 - smoothstep(TREES_FULL_MPP, TREES_NONE_MPP, metresPerPixel)) * (1 + RANK_BAND);
    const room = Math.max(0, Math.floor(maxTrees));
    // How far the target is from where the trees drawn were chosen. Past treeDistance it has jumped:
    // the trees left behind are out of sight, and the tint takes over at once.
    const from = this.chosen;
    const off = from === null ? Infinity : Math.hypot(target.x - from.x, target.z - from.z);
    if (wanted === 0) {
      // Too small on screen to draw: the tint carries the forest, and no tile is placed. Trees
      // still drawn fade out first, within the frame's room.
      if (this.chosen !== null && this.chosen.trees > room) this.trimTo(room);
      this.goal = 0;
      this.show(dtSeconds, off > this.distance);
      if (this.threshold.value === 0) {
        for (const f of this.forests.values()) this.dropMesh(f);
        this.chosen = null;
      }
      return this.frame(false);
    }
    const reach = this.distance + MARGIN_M;
    let worked = false;
    let pending = false;
    let cap: { cell: number; here: number; most: number } | null = null;

    // The cap here counts every tree within reach of the corners of the target's cell.
    const unplaced = this.tilesWithin(target, reach + CAP_REACH_M).filter((k) => !this.forests.has(k));
    if (unplaced.length > 0) {
      this.forestOf(this.nearest(unplaced, target));
      worked = true;
      pending = unplaced.length > 1;
    }
    if (!pending) {
      cap = this.capAt(target);
      const c = this.chosen;
      let stale = c === null || c.cell !== cap.cell
        || Math.hypot(target.x - c.x, target.z - c.z) > MARGIN_M / 2
        || (Math.min(wanted, cap.here) > c.limit + 1e-9 && !c.roomBound) || wanted < c.wanted - 2 * RANK_AHEAD
        // Over the room this frame leaves, or held back by a room that has since grown well.
        || c.trees > room || (c.room < this.cap && room > c.room * 1.1);
      // A tile whose ground changed needs its trees put back on it.
      for (const [k, f] of this.forests) if (f.mesh !== null && f.version !== versionOf(k)) stale = true;
      if (stale) {
        const ungrounded = this.tilesWithin(target, reach).filter((k) => !this.grounded(k, versionOf(k)));
        if (ungrounded.length > 0 && !worked) {
          const k = this.nearest(ungrounded, target);
          this.basesOf(k, versionOf(k));
          worked = true;
          ungrounded.splice(ungrounded.indexOf(k), 1);
        }
        if (ungrounded.length === 0) this.choose(target, wanted, cap, room, versionOf);
        else pending = true;
      }
    }
    // Meanwhile the trees chosen before stay, within the room this frame leaves.
    if (this.chosen !== null && this.chosen.trees > room) this.trimTo(room);
    if (!worked) this.workAhead(target, reach, versionOf);

    // The threshold drawn: as far as screen size and the cap allow here, never past the trees
    // chosen, and nothing where the trees chosen do not reach.
    const c = this.chosen;
    const reaches = c !== null && Math.hypot(target.x - c.x, target.z - c.z) <= MARGIN_M;
    this.goal = reaches ? Math.min(wanted, cap === null ? this.goal : cap.here, c.limit) : 0;
    this.show(dtSeconds, off > this.distance);
    return this.frame(pending);
  }

  /**
   * Moves the threshold drawn towards the goal: at once for still frames (dt Infinity), else at
   * most at the TREES_RAMP_S rate, after a jump starting again from none. Never past the trees
   * chosen. Sets the tint's share to match.
   */
  private show(dtSeconds: number, jump: boolean): void {
    const step = ((1 + RANK_BAND) / TREES_RAMP_S) * dtSeconds;
    const t = jump ? 0 : this.threshold.value;
    let next = t + Math.min(Math.max(this.goal - t, -step), step);
    if (this.chosen !== null) next = Math.min(next, this.chosen.limit);
    this.threshold.value = Math.max(next, 0);
    this.share.value = Math.min(Math.max(this.threshold.value - RANK_BAND / 2, 0), 1);
  }

  /** Counts what is drawn. */
  private frame(pending: boolean): ForestFrame {
    const out: ForestFrame = { meshes: 0, trees: 0, triangles: 0, casters: 0, shadowTriangles: 0, pending,
      fading: Math.abs(this.threshold.value - this.goal) > 1e-9 };
    for (const f of this.forests.values()) {
      if (f.mesh === null) continue;
      out.meshes++;
      out.casters++;
      out.trees += f.mesh.count;
    }
    out.triangles = out.trees * TREE_TRIANGLES;
    out.shadowTriangles = out.triangles;
    return out;
  }

  /**
   * One tile job ahead of a moving camera, if any is left: place the nearest unplaced tile within
   * AHEAD_M of what is needed, or else ground the nearest placed one in reach of that on its
   * tile's ground version.
   */
  private workAhead(target: { x: number; z: number }, reach: number, versionOf: (k: number) => number): void {
    const near = this.tilesWithin(target, reach + CAP_REACH_M + AHEAD_M);
    const unplaced = near.filter((k) => !this.forests.has(k));
    if (unplaced.length > 0) {
      this.forestOf(this.nearest(unplaced, target));
      return;
    }
    const ungrounded = this.tilesWithin(target, reach + AHEAD_M).filter((k) => !this.grounded(k, versionOf(k)));
    if (ungrounded.length > 0) {
      const k = this.nearest(ungrounded, target);
      this.basesOf(k, versionOf(k));
    }
  }

  /** Whether tile k is placed and its trees grounded on ground version v (a tile without trees needs neither). */
  private grounded(k: number, v: number): boolean {
    const f = this.forests.get(k);
    return f !== undefined && (f.count === 0 || f.bases.has(v));
  }

  /** Of these tiles, the one whose ground is nearest p. */
  private nearest(tiles: number[], p: { x: number; z: number }): number {
    let best = tiles[0];
    let bestD = Infinity;
    for (const k of tiles) {
      const d = this.footprintDistance(this.tiles[k], p);
      if (d < bestD) { bestD = d; best = k; }
    }
    return best;
  }

  /**
   * Thins the trees chosen to at most most, without choosing again: each mesh holds its trees in
   * rank order, so the trees ranked below one threshold are a prefix of every mesh.
   */
  private trimTo(most: number): void {
    const meshes = [...this.forests.values()].flatMap((f) => (f.mesh === null ? [] : [f.mesh]));
    const bins = new Uint32Array(RANK_BINS);
    for (const m of meshes) {
      const col = m.instanceColor!.array;
      for (let i = 0; i < m.count; i++) bins[Math.min(Math.floor(col[i * 3] * RANK_BINS), RANK_BINS - 1)]++;
    }
    let t = 1 + RANK_BAND;
    for (let b = 0, total = 0; b < RANK_BINS; b++) {
      total += bins[b];
      if (total > most) { t = b / RANK_BINS; break; }
    }
    let trees = 0;
    for (const m of meshes) {
      const col = m.instanceColor!.array;
      let n = 0;
      while (n < m.count && col[n * 3] < t) n++;
      m.count = n;
      trees += n;
    }
    this.chosen = { ...this.chosen!, limit: Math.min(this.chosen!.limit, t), roomBound: true, room: most, trees };
  }

  dispose(): void {
    for (const f of this.forests.values()) this.dropMesh(f);
    this.forests.clear();
    this.geometry.dispose();
    this.material.dispose();
    this.depthMaterial.dispose();
  }

  /**
   * Chooses the trees to draw around target, out to treeDistance plus a margin: those ranked below
   * the wanted threshold plus a look-ahead, no further than the cap allows anywhere in the target's
   * grid cell, nor than the room this frame leaves. Writes them into their tiles' meshes, and drops
   * meshes of tiles left without trees.
   */
  private choose(target: { x: number; z: number }, wanted: number, cap: { cell: number; most: number }, room: number,
    versionOf: (k: number) => number): void {
    const reach = this.distance + MARGIN_M;
    let limit = wanted > 0 ? Math.min(wanted + RANK_AHEAD, cap.most) : 0;
    const near = limit > 0 ? this.tilesWithin(target, reach) : [];
    let roomBound = false;
    if (room < this.cap) {
      const fits = this.rankThreshold(target, reach, room, near);
      roomBound = fits < limit;
      limit = Math.min(limit, fits);
    }

    const keep = new Set(near);
    for (const [k, f] of this.forests) if (!keep.has(k)) this.dropMesh(f);
    // Placed tiles well behind a moving camera are let go.
    for (const k of [...this.forests.keys()]) {
      if (this.footprintDistance(this.tiles[k], target) > reach + CAP_REACH_M + AHEAD_M + RELEASE_M) this.forests.delete(k);
    }
    let trees = 0;
    for (const k of near) trees += this.write(k, target, reach, limit, versionOf(k));
    this.chosen = { x: target.x, z: target.z, cell: cap.cell, limit, wanted, room, roomBound, trees };
  }

  /**
   * The cap's rank threshold at target, interpolated between the corners of its grid cell, and the
   * largest of the four, which keeps the cap for any target in the cell.
   */
  private capAt(target: { x: number; z: number }): { cell: number; here: number; most: number } {
    const gx = target.x / CAP_GRID_M;
    const gz = target.z / CAP_GRID_M;
    const i = Math.floor(gx);
    const j = Math.floor(gz);
    const u = gx - i;
    const v = gz - j;
    const t00 = this.capThresholdAt(i, j);
    const t10 = this.capThresholdAt(i + 1, j);
    const t01 = this.capThresholdAt(i, j + 1);
    const t11 = this.capThresholdAt(i + 1, j + 1);
    const here = (t00 * (1 - u) + t10 * u) * (1 - v) + (t01 * (1 - u) + t11 * u) * v;
    return { cell: gridKey(i, j), here, most: Math.max(t00, t10, t01, t11) };
  }

  /** The cap's rank threshold at grid point (i, j), worked out on first need. */
  private capThresholdAt(i: number, j: number): number {
    const key = gridKey(i, j);
    let t = this.capThresholds.get(key);
    if (t === undefined) {
      const p = { x: i * CAP_GRID_M, z: j * CAP_GRID_M };
      const reach = this.distance + MARGIN_M + CAP_GRID_M * Math.SQRT2;
      t = this.rankThreshold(p, reach, this.cap, this.tilesWithin(p, reach));
      this.capThresholds.set(key, t);
    }
    return t;
  }

  /**
   * The highest rank threshold at which no more than most trees within reach of p are ranked
   * below it; 1 + RANK_BAND when even all of them fit.
   */
  private rankThreshold(p: { x: number; z: number }, reach: number, most: number, tiles: number[]): number {
    const bins = new Uint32Array(RANK_BINS);
    for (const k of tiles) {
      const f = this.forestOf(k);
      for (let i = 0; i < f.count; i++) {
        if ((f.trees[i * 5] - p.x) ** 2 + (f.trees[i * 5 + 2] - p.z) ** 2 >= reach * reach) continue;
        bins[Math.min(Math.floor(((i + 0.5) / f.count) * RANK_BINS), RANK_BINS - 1)]++;
      }
    }
    for (let b = 0, total = 0; b < RANK_BINS; b++) {
      total += bins[b];
      if (total > most) return b / RANK_BINS;
    }
    return 1 + RANK_BAND;
  }

  /** Indices of the tiles whose ground comes within reach of p. */
  private tilesWithin(p: { x: number; z: number }, reach: number): number[] {
    return this.tiles.flatMap((t, k) => (this.footprintDistance(t, p) < reach ? [k] : []));
  }

  /**
   * Writes the trees of tile k ranked below take and within reach of target into its mesh,
   * standing on ground version v. Returns how many.
   */
  private write(k: number, target: { x: number; z: number }, reach: number, take: number, v: number): number {
    const f = this.forestOf(k);
    const tile = this.tiles[k];
    const n = Math.min(f.count, Math.ceil(take * f.count));
    const bases = this.basesOf(k, v);
    let mesh = f.mesh;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 5;
      const x = f.trees[o];
      const z = f.trees[o + 2];
      if ((i + 0.5) / f.count >= take) break;
      if ((x - target.x) ** 2 + (z - target.z) ** 2 >= reach * reach) continue;
      if (mesh === null) mesh = f.mesh = this.makeMesh(Math.min(f.count, this.cap), tile);
      const h = f.trees[o + 3];
      const yaw = f.trees[o + 4];
      const y = bases[i];
      const cs = Math.cos(yaw) * h;
      const sn = Math.sin(yaw) * h;
      const m = mesh.instanceMatrix.array as Float32Array;
      const e = count * 16;
      m[e] = cs; m[e + 1] = 0; m[e + 2] = -sn; m[e + 3] = 0;
      m[e + 4] = 0; m[e + 5] = h; m[e + 6] = 0; m[e + 7] = 0;
      m[e + 8] = sn; m[e + 9] = 0; m[e + 10] = cs; m[e + 11] = 0;
      m[e + 12] = x; m[e + 13] = y; m[e + 14] = z; m[e + 15] = 1;
      const col = mesh.instanceColor!.array as Float32Array;
      col[count * 3] = (i + 0.5) / f.count;
      col[count * 3 + 1] = 0.84 + 0.24 * ((yaw * 7.31) % 1);
      col[count * 3 + 2] = (yaw * 13.7) % 1;
      count++;
    }
    f.version = v;
    if (mesh === null) return 0;
    if (count === 0) { this.dropMesh(f); return 0; }
    mesh.count = count;
    for (const attr of [mesh.instanceMatrix, mesh.instanceColor!]) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, count * attr.itemSize);
      attr.needsUpdate = true;
    }
    mesh.computeBoundingSphere();
    return count;
  }

  private makeMesh(capacity: number, tile: Tile): InstancedMesh {
    const mesh = new InstancedMesh(this.geometry, this.material, capacity);
    mesh.name = `trees-${tile.ix}-${tile.iz}`;
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
    mesh.customDepthMaterial = this.depthMaterial;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    this.object.add(mesh);
    return mesh;
  }

  private dropMesh(f: TileForest): void {
    if (f.mesh === null) return;
    this.object.remove(f.mesh);
    f.mesh.dispose();
    f.mesh = null;
  }

  /** The placed trees of tile k, placed on first use. */
  private forestOf(k: number): TileForest {
    let f = this.forests.get(k);
    if (!f) {
      const placed = placeTrees(this.hf, this.density, this.tiles[k], Number.MAX_SAFE_INTEGER);
      const trees = new Float32Array(placed.length * 5);
      placed.forEach((t, i) => trees.set([t.x, t.y, t.z, t.height, t.yaw], i * 5));
      f = { trees, count: placed.length, bases: new Map(), mesh: null, version: -1 };
      this.forests.set(k, f);
    }
    return f;
  }

  /**
   * Base heights of tile k's trees on ground version v: each sunk so that no corner of
   * its bottom rim floats above a slope.
   */
  private basesOf(k: number, v: number): Float32Array {
    const f = this.forestOf(k);
    let bases = f.bases.get(v);
    if (!bases) {
      bases = new Float32Array(f.count);
      for (let i = 0; i < f.count; i++) {
        const x = f.trees[i * 5];
        const z = f.trees[i * 5 + 2];
        const rim = TREE_RIM_RADIUS * f.trees[i * 5 + 3];
        const yaw = f.trees[i * 5 + 4];
        let y = this.ground.heightAt(x, z, v);
        for (let c = 0; c < 6; c++) {
          const a = (c * Math.PI) / 3 - yaw;
          y = Math.min(y, this.ground.heightAt(x + rim * Math.cos(a), z + rim * Math.sin(a), v));
        }
        bases[i] = y - BASE_SINK_M;
      }
      f.bases.set(v, bases);
    }
    return bases;
  }

  /** Horizontal distance from p to the ground tile t's trees stand on (0 inside it). */
  private footprintDistance(t: Tile, p: { x: number; z: number }): number {
    const x0 = sampleX(this.hf, t.i0);
    const x1 = sampleX(this.hf, t.i0 + TILE_CELLS);
    const z0 = sampleZ(this.hf, t.j0);
    const z1 = sampleZ(this.hf, t.j0 + TILE_CELLS);
    return Math.hypot(Math.max(x0 - p.x, 0, p.x - x1), Math.max(z0 - p.z, 0, p.z - z1));
  }
}

/** One number per grid point, for map keys. */
function gridKey(i: number, j: number): number {
  return (i + 0x8000) * 0x10000 + (j + 0x8000);
}

function smoothstep(a: number, b: number, v: number): number {
  const t = Math.min(Math.max((v - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
}
