/**
 * What the trees cost on the GPU, and which trees each quality draws how. Pure arithmetic, no rendering imports.
 *
 * Impostor atlas: one strip per variant, ATLAS_SIDE_PX square (8 x 8 frames of FRAME_PX), stacked vertically in three
 * textures: RGBA8 (frame-space normal in two channels, snow catch, coverage), R8 (brightness) and, at half that size,
 * RG8 (needle-ness, which only says which colour, needle or bark, a texel takes and is soft at edges anyway; and the
 * depth of the surface each frame saw, which is smooth over a spruce's crown; see treeMaterials.ts). Mip levels stop
 * at frames of MIN_FRAME_PX: below that a frame would bleed into its neighbours, and a tree that small is a handful of
 * pixels, about where the forest hands over to the terrain's tint. A quality
 * may upload the atlas from its half-size level (frames of FRAME_PX / 2) to save memory.
 *
 * Mesh textures: the needle cards' coverage mask (512², R8) and each bark's brightness (256², R8), full mip chains.
 *
 * Caps (fixed by the addendum, uncompressed, mips included): 12, 24 and 48 MB (10^6 bytes) at low, medium, high.
 */
import { QUALITY, type Quality } from '../../quality';
import { FRAME_ROWS } from './frames';
import { IMPOSTOR_TRIANGLES, TREE_VARIANTS } from './variants';

export const FRAME_PX = 128;
export const ATLAS_SIDE_PX = 8 * FRAME_PX;
export const MIN_FRAME_PX = 8;
/** Bytes per atlas texel: RGBA8 + R8 (the half-size needle-ness texture is counted apart). */
const ATLAS_TEXEL_BYTES = 5;
/** Bytes per texel of the needle-ness and depth texture (RG8), whose levels are the atlas's from the next level down. */
const NEEDLE_TEXEL_BYTES = 2;
export const NEEDLE_MASK_PX = 512;
export const BARK_PX = 256;

export const TREE_TEXTURE_CAP_BYTES: Record<Quality, number> = { low: 12e6, medium: 24e6, high: 48e6 };

/** Mip level sizes of the atlas from `level` down to frames of MIN_FRAME_PX, as frame sizes in px. */
export function atlasFrameSizes(level: number): number[] {
  const sizes: number[] = [];
  for (let f = FRAME_PX >> level; f >= MIN_FRAME_PX; f >>= 1) sizes.push(f);
  return sizes;
}

/** GPU bytes of the impostor atlas holding `variants` variants, uploaded from mip `level` (0 full size, 1 half). */
export function atlasBytes(variants: number, level: number): number {
  const texels = (sizes: number[]) => sizes.reduce((s, f) => s + variants * (8 * f) * (8 * f), 0);
  return texels(atlasFrameSizes(level)) * ATLAS_TEXEL_BYTES + texels(atlasFrameSizes(level + 1)) * NEEDLE_TEXEL_BYTES;
}

const chain = (n: number) => { let s = 0; for (let k = n; k >= 1; k >>= 1) s += k * k; return s; };

/** GPU bytes of the textures the meshes of these variants need: the needle mask if any has needles, each bark once. */
export function meshTextureBytes(variants: readonly number[]): number {
  if (variants.length === 0) return 0;
  const needles = variants.some((v) => TREE_VARIANTS[v].kind === 'spruce') ? chain(NEEDLE_MASK_PX) : 0;
  const barks = new Set(variants.map((v) => TREE_VARIANTS[v].bark)).size;
  return needles + barks * chain(BARK_PX);
}

export interface TreePlan {
  /** Variants drawn as impostors (atlas strips, in this order), indices into TREE_VARIANTS. */
  impostors: readonly number[];
  /** Mip level the atlas is uploaded from: 0 frames of FRAME_PX, 1 half that. */
  atlasLevel: 0 | 1;
  /** Variants that also have a mesh for the trees largest on screen; the others are impostors at every size. */
  meshes: readonly number[];
  /** Triangles the meshes may take in a frame (view only: every tree casts as an impostor card). */
  meshTriangles: number;
}

/**
 * Per quality. Trees may take half the triangle budget; every tree drawn, up to the quality's treeCap, costs 2
 * triangles in the view and 2 in the shadow map; the meshes get the rest, rounded down.
 *   high: all four variants, full-size frames (31.2 MB with mesh textures); 930,000 mesh triangles, 150 of the
 *     costliest mesh (the bare tree), 565 of the cheapest spruce.
 *   medium: two spruces and the bare tree, full size (23.6 MB); 460,000 mesh triangles.
 *   low: one spruce and the bare tree at half size (4.3 MB with the spruce's mesh textures); meshes only for that
 *     spruce, the cheapest (1646 triangles): 180,000 mesh triangles, 109 meshes.
 */
export const TREE_PLANS: Record<Quality, TreePlan> = {
  high: { impostors: [0, 1, 2, 3], atlasLevel: 0, meshes: [0, 1, 2, 3], meshTriangles: 930_000 },
  medium: { impostors: [0, 1, 3], atlasLevel: 0, meshes: [0, 1, 3], meshTriangles: 460_000 },
  low: { impostors: [0, 3], atlasLevel: 1, meshes: [0], meshTriangles: 180_000 },
};

/** GPU bytes of a plan's tree textures. */
export function treeTextureBytes(p: TreePlan): number {
  return atlasBytes(p.impostors.length, p.atlasLevel) + meshTextureBytes(p.meshes);
}

/** Most triangles the trees take in a frame at quality q, shadow pass included, with meshTriangles spent on meshes. */
export function treeFrameTriangles(q: Quality, meshTriangles: number): number {
  return QUALITY[q].treeCap * IMPOSTOR_TRIANGLES * 2 + meshTriangles;
}

// The layout's frames fill the atlas grid exactly.
if (FRAME_ROWS.reduce((s, r) => s + r.azimuths, 0) !== 64) throw new Error('impostor frames must fill the 8 x 8 atlas');
