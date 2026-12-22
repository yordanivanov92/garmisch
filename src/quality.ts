/** Rendering quality tiers and the per-frame budgets each must stay within. */
import type { ShadowFilter } from './sky/shadowFilter';

export type Quality = 'low' | 'medium' | 'high';

export interface QualityPreset {
  /** Most device pixels a frame may render. */
  maxPixels: number;
  /** Shadow map size in texels per side. */
  shadowMap: number;
  /** How shadows cast from afar are softened (sky/shadowFilter.ts, with what each costs). */
  shadowFilter: ShadowFilter;
  /**
   * Range in metres of the terrain's finest render level (cdlod.ts lodRanges: each coarser level reaches twice as far).
   * At least MIN_LOD_D0, 5 finest nodes. Tuned with terrainGrid so that the terrain, shadow pass included, stays within
   * 40% of the triangle budget in every preset, both orientations, all day (tests/unit/terrainBudget.test.ts).
   */
  lodD0: number;
  /** Grid cells per side of a terrain node. */
  terrainGrid: 16 | 32 | 48;
  /**
   * Render levels drawn (7 or 8 of cdlod.ts's RENDER_LEVELS): the finest is terrainLevels − 1, whose nodes are
   * 5120 / 2^(terrainLevels − 1) m across. Tuned with lodD0: an eye 2 km above the valley floor is still below the
   * highest summits, so it asks for this level under it.
   */
  terrainLevels: 7 | 8;
  /** Texture-array layers for terrain tiles: the most tiles resident at once. */
  terrainLayers: number;
  /**
   * Texture-array layers for the paint mask tiles (258² RGBA8, 266 kB each, held on the GPU and once in the array's CPU
   * copy: 17 / 26 / 34 MB each at low / medium / high): the most resident at once. Enough for the
   * masks of every preset view, both orientations (tests/unit/terrainBudget.test.ts); past it, far nodes paint from a
   * coarser mask level.
   */
  maskLayers: number;
  /**
   * Most trees whose cards are drawn in the view at once; past it the trees' reach comes in (forestView.ts). With every
   * one also in the shadow map, as cards (2 triangles each pass), they take at most 35 % of the triangle budget, what
   * terrain and trees together (75 %) leave after the terrain's most (40 %). At run time the frame's own room bounds
   * them as well.
   */
  treeCap: number;
  /**
   * Farthest the trees reach from the eye (m): they reach to where a tree stands about 9 pixels tall (forestView.ts
   * TREE_MIN_PX; about 6 to 7 km on a phone at every quality, since the drawing buffer's height sets it), at most this,
   * and as far as treeCap and the frame's room allow. Beyond 0.6 of the reach they thin out, each tree at its own
   * distance, and the terrain's crowns stand in for the rest. Bounded by the trees kept loaded (RESIDENT_TREES).
   */
  treeDistance: number;
  /**
   * Most draw calls the trees take in a frame, both passes: a chunk's far cards are a call in each pass it is drawn in,
   * the near cards and each mesh set one. Past it the farthest chunks are left to the terrain's tint (forestView.ts).
   */
  treeCalls: number;
  /**
   * Most bytes the chunks' far-card buffers take on the graphics chip (no copy is kept besides); past it the cards of the
   * chunks out of view longest go (forestView.ts).
   */
  treeCardBytes: number;
  /**
   * Buildings: range in metres of the near level (LoD2 roofs) and of the far level (blocks); each fades out over the
   * last 15% of its range (src/buildings/lod.ts), and both shrink where needed to keep the buildings within their
   * share of the budget.
   */
  buildingNear: number;
  buildingFar: number;
  /** Post-processing on or off. */
  post: boolean;
  /** Most busyness figures (skiers and people queueing, src/live/figureView.ts) drawn at once. */
  figuresMax: number;
  /**
   * Figures drawn for each of the busyness estimate's people in view (live/figures.ts planFigures): one each at high
   * quality, one for every 2 at medium and every 4 at low; never more figures than people.
   */
  figureShare: number;
  /** Cloud shells drawn for each cloud layer (src/live/skyLayer.ts). */
  cloudShells: 2 | 3 | 4;
  /** Cloud layers drawn as shells at most, the thickest covers first; the others only cast their shadows. */
  cloudLayers: 2 | 3;
  /** Rain streaks and snowflakes near the camera's target (src/live/precipLayer.ts): one instanced draw, each instance a streak
   *  and a flake slot of 2 triangles each. */
  precipParticles: number;
  /** Whole-frame budget, shadow pass included. */
  budget: { triangles: number; calls: number };
}

export const QUALITY: Record<Quality, QualityPreset> = {
  low: { maxPixels: 1_200_000, shadowMap: 1024, shadowFilter: 'off', lodD0: 200, terrainGrid: 16, terrainLevels: 7, terrainLayers: 96, maskLayers: 64,
    treeCap: 36_000, treeDistance: 8000, treeCalls: 24, treeCardBytes: 16_000_000, buildingNear: 1200, buildingFar: 3500, post: false, figuresMax: 300, figureShare: 0.25, cloudShells: 2, cloudLayers: 2, precipParticles: 1500,
    budget: { triangles: 420_000, calls: 70 } },
  medium: { maxPixels: 2_500_000, shadowMap: 2048, shadowFilter: 'half', lodD0: 280, terrainGrid: 16, terrainLevels: 8, terrainLayers: 160, maskLayers: 96,
    treeCap: 90_000, treeDistance: 8000, treeCalls: 44, treeCardBytes: 32_000_000, buildingNear: 2000, buildingFar: 6000, post: true, figuresMax: 600, figureShare: 0.5, cloudShells: 3, cloudLayers: 3, precipParticles: 4000,
    budget: { triangles: 1_050_000, calls: 105 } },
  high: { maxPixels: 4_000_000, shadowMap: 4096, shadowFilter: 'whole', lodD0: 480, terrainGrid: 16, terrainLevels: 8, terrainLayers: 256, maskLayers: 128,
    treeCap: 180_000, treeDistance: 8000, treeCalls: 64, treeCardBytes: 64_000_000, buildingNear: 3500, buildingFar: 10_000, post: true, figuresMax: 1000, figureShare: 1, cloudShells: 4, cloudLayers: 3, precipParticles: 8000,
    budget: { triangles: 2_100_000, calls: 150 } },
};

/** Lowest pixel ratio the pixel cap may push a frame down to. */
const MIN_PIXEL_RATIO = 0.5;

/**
 * Renderer pixel ratio for a canvas of cssW x cssH CSS pixels: the device ratio, lowered so the
 * frame renders at most maxPixels device pixels. The cap never pushes it below 0.5, and the
 * result never exceeds the device ratio.
 */
export function pixelRatioFor(cssW: number, cssH: number, devicePixelRatio: number, maxPixels: number): number {
  const capped = Math.sqrt(maxPixels / (cssW * cssH));
  return Math.min(devicePixelRatio, Math.max(MIN_PIXEL_RATIO, capped));
}
