/**
 * The drawing rule: how much of the ground, the trees and the roofs a given amount of snow covers. Mirrored line for line
 * by the GLSL in snowGlsl.ts, so it uses only arithmetic, clamp, max and smoothstep, with GLSL's meaning.
 *
 * Thin snow is patchy, not see-through: below a cell's threshold (which the noise moves between 0.5 and 1.5 times
 * `thresholdMm`) the ground shows through in patches; from `deepMm` of water content all of it is white.
 */

export const COVER = {
  /** Water content (mm) around which ground turns from bare to covered, at noise 0.5. */
  thresholdMm: 8,
  /** The patchy band runs from lo · T to hi · T, T the noise-moved threshold. */
  lo: 0.35, hi: 1.65,
  /** Water content (mm) from which the ground is covered in full at any noise; it starts to fill in from 0.6 of it. */
  deepMm: 40,
  /** New-snow depth (mm) from which snow shows on trees, and from which they are white in full. */
  freshOnTreesFromMm: 20, freshOnTreesFullMm: 80,
  /** Water content (mm) from which snow shows on roofs, and from which they are white in full. */
  roofFromMm: 4, roofFullMm: 15,
} as const;

/** GLSL's smoothstep: 0 at or below e0, 1 at or above e1, 3t² − 2t³ between. */
export function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/**
 * Share of ground covered, 0..1. noise in 0..1 (clamped, so the band never collapses). 0 for sweMm = 0 by construction:
 * the band starts at lo · T ≥ 1.4 mm and the deep ramp at 24 mm. 1 from deepMm at any noise.
 */
export function coverShare(sweMm: number, noise: number): number {
  const T = COVER.thresholdMm * (0.5 + Math.min(1, Math.max(0, noise)));
  return Math.max(smoothstep(COVER.lo * T, COVER.hi * T, sweMm), smoothstep(0.6 * COVER.deepMm, COVER.deepMm, sweMm));
}

/** Snow on trees, 0..1, from the new-snow depth of the last 48 h (mm). */
export function treeSnow(freshMm: number): number {
  return smoothstep(COVER.freshOnTreesFromMm, COVER.freshOnTreesFullMm, freshMm);
}

/** Snow on roofs, 0..1, from the water content (mm). */
export function roofSnow(sweMm: number): number {
  return smoothstep(COVER.roofFromMm, COVER.roofFullMm, sweMm);
}
