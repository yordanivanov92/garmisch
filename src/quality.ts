/** Rendering quality tiers and the per-frame budgets each must stay within. */
export type Quality = 'low' | 'medium' | 'high';

export interface QualityPreset {
  /** Most device pixels a frame may render. */
  maxPixels: number;
  /** Shadow map size in texels per side. */
  shadowMap: number;
  /**
   * Camera distance in metres at which terrain tiles leave full detail (see lodFor). Tuned so that
   * terrain, shadow pass included, stays within about 40% of the triangle budget in every preset
   * (60% at farchant, which looks low along the open valley).
   */
  lodD0: number;
  /**
   * Most trees drawn at once; past it the forest thins out evenly. Tuned so that trees, each also
   * drawn into the shadow map, take at most half the triangle budget.
   */
  treeCap: number;
  /** Trees further than this many metres from the camera target are not drawn; they shrink away over the last 45%, each tree at its own distance. */
  treeDistance: number;
  /** Post-processing on or off. */
  post: boolean;
  /** Whole-frame budget, shadow pass included. */
  budget: { triangles: number; calls: number };
}

export const QUALITY: Record<Quality, QualityPreset> = {
  low: { maxPixels: 1_200_000, shadowMap: 1024, lodD0: 1000, treeCap: 5800, treeDistance: 1600, post: false,
    budget: { triangles: 420_000, calls: 70 } },
  medium: { maxPixels: 2_500_000, shadowMap: 2048, lodD0: 1800, treeCap: 14_500, treeDistance: 2000, post: true,
    budget: { triangles: 1_050_000, calls: 105 } },
  high: { maxPixels: 4_000_000, shadowMap: 4096, lodD0: 2400, treeCap: 29_000, treeDistance: 3000, post: true,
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
