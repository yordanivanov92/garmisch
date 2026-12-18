/**
 * What the trees cost on the GPU, and which trees each quality draws how. Pure arithmetic, no rendering imports.
 *
 * Impostor atlas: one strip per variant, stacked vertically in three textures: A, RGBA8 (frame-space normal in two
 * channels, snow catch, coverage); B, RG8 (brightness, and needle-ness, which says which colour, needle or bark, a
 * texel takes); and C, R8 at half A's size (the depth of the surface each frame saw, smooth over a spruce's crown and
 * read only by the near cards' walk; see treeMaterials.ts). So a far card reads two textures per frame, the shadow pass
 * one. A spruce's strip holds 8 x 8 frames of FRAME_PX (ATLAS_SIDE_PX square); the bare tree's, whose card is drawn
 * mostly below TREE_MIDDLE_PX on screen (levels.ts; its pruned mesh is drawn above that), holds its frames at half that
 * size, laid out 16 x 4 (ATLAS_SIDE_PX wide, a quarter as high). Mip levels stop at a spruce's frames of MIN_FRAME_PX
 * (the bare tree's are then half that): below that a frame would bleed into its neighbours, and a tree that small is a
 * handful of pixels, about where the forest hands over to the terrain's tint. A quality may upload the atlas from its
 * half-size level (frames of FRAME_PX / 2) to save memory; the bare tree's strip then keeps its frames of FRAME_PX / 2,
 * laid out 8 x 8 like the spruces' (bare trees past the pruned cap are cards larger than TREE_MIDDLE_PX, and frames of
 * FRAME_PX / 4 there are blobs).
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
/** Bytes per texel of A and B. */
const ATLAS_TEXEL_BYTES = 6;
/** Bytes per texel of C (R8), whose levels are A's from the next level down. */
const DEPTH_TEXEL_BYTES = 1;
export const NEEDLE_MASK_PX = 512;
export const BARK_PX = 256;

/**
 * Whether a variant's strip holds its frames at half the spruces' size, laid out 16 x 4 (from the full-size atlas):
 * the bare tree's, unless the atlas is uploaded from its half-size level (`atlasLevel` 1), where its strip is laid out
 * 8 x 8 and keeps its frames of FRAME_PX / 2, the spruces' size there.
 */
export function halfStrip(variant: number, atlasLevel = 0): boolean {
  return TREE_VARIANTS[variant].kind === 'bare' && atlasLevel === 0;
}

/** Where a strip sits in the atlas: rows from `y` (in texels of the atlas at full size), `height` rows, cols x rows frames. */
export interface StripLayout { y: number; height: number; cols: number; rows: number }

/** The strips of these variants, top first, and the atlas's full-size height, for an atlas uploaded from `atlasLevel`. */
export function atlasLayout(impostors: readonly number[], atlasLevel = 0): { strips: StripLayout[]; height: number } {
  let y = 0;
  const strips = impostors.map((v) => {
    const s = halfStrip(v, atlasLevel) ? { y, height: ATLAS_SIDE_PX / 4, cols: 16, rows: 4 } : { y, height: ATLAS_SIDE_PX, cols: 8, rows: 8 };
    y += s.height;
    return s;
  });
  return { strips, height: y };
}
export const TREE_TEXTURE_CAP_BYTES: Record<Quality, number> = { low: 12e6, medium: 24e6, high: 48e6 };

/** Mip level sizes of the atlas from `level` down to frames of MIN_FRAME_PX, as frame sizes in px. */
export function atlasFrameSizes(level: number): number[] {
  const sizes: number[] = [];
  for (let f = FRAME_PX >> level; f >= MIN_FRAME_PX; f >>= 1) sizes.push(f);
  return sizes;
}

/** GPU bytes of the impostor atlas holding these variants, uploaded from mip `level` (0 full size, 1 half). */
export function atlasBytes(impostors: readonly number[], level: number): number {
  const { height } = atlasLayout(impostors, level);
  const texels = (from: number) => atlasFrameSizes(from).reduce((s, _, k) => s + (ATLAS_SIDE_PX >> (from + k)) * (height >> (from + k)), 0);
  return texels(level) * ATLAS_TEXEL_BYTES + texels(level + 1) * DEPTH_TEXEL_BYTES;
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
  /** The bare tree's middle level (its pruned mesh), and the most drawn at once; its triangles are not in meshTriangles. */
  middle: { variant: number; cap: number } | null;
  /** Whether the near card set (cards that follow each frame to its depth and write it) exists. */
  nearCards: boolean;
  /** The most near cards drawn at once (0 without near cards); the largest cards on screen (levels.ts). */
  nearCap: number;
}

/** Every variant the plan draws as a mesh: the full meshes, then the middle level. */
export function meshVariants(p: TreePlan): number[] {
  return p.middle ? [...p.meshes, p.middle.variant] : [...p.meshes];
}

/**
 * Per quality. Trees may take half the triangle budget; every tree drawn, up to the quality's treeCap, costs 2
 * triangles in the view and 2 in the shadow map; the bare tree's pruned mesh (699 triangles) gets its cap; the full
 * meshes get the rest, rounded down, plus the pruned slots no bare tree holds (pooled, levels.ts planTreeLevels: the
 * frame's bound stays cards + meshTriangles + cap x 699). Textures (atlas and mesh textures, mips included):
 *   high: all four variants, spruces' frames full size, the bare tree's half (28.9 MB); 755,000 mesh triangles (122 of
 *     the costliest mesh, the bare tree; 458 of the cheapest spruce), up to 929,750 with no bare tree in view; 250
 *     pruned bare trees; near cards, at most 1,000.
 *   medium: two spruces and the bare tree (20.2 MB); 325,000 mesh triangles (up to 464,800), 200 pruned bare trees;
 *     near cards, at most 600.
 *   low: one spruce and the bare tree from the half-size level, the bare tree's frames kept at FRAME_PX / 2 (4.8 MB
 *     with the mesh textures); meshes only for that spruce, the cheapest (1646 triangles): 81,000 mesh triangles (49
 *     meshes; up to 185,850, 112 meshes); 150 pruned bare trees; far cards only.
 */
export const TREE_PLANS: Record<Quality, TreePlan> = {
  high: { impostors: [0, 1, 2, 3], atlasLevel: 0, meshes: [0, 1, 2, 3], meshTriangles: 755_000, middle: { variant: 4, cap: 250 }, nearCards: true, nearCap: 1000 },
  medium: { impostors: [0, 1, 3], atlasLevel: 0, meshes: [0, 1, 3], meshTriangles: 325_000, middle: { variant: 4, cap: 200 }, nearCards: true, nearCap: 600 },
  low: { impostors: [0, 3], atlasLevel: 1, meshes: [0], meshTriangles: 81_000, middle: { variant: 4, cap: 150 }, nearCards: false, nearCap: 0 },
};

/** GPU bytes of a plan's tree textures. */
export function treeTextureBytes(p: TreePlan): number {
  return atlasBytes(p.impostors, p.atlasLevel) + meshTextureBytes(meshVariants(p));
}

/**
 * Most triangles the trees take in a frame at quality q, shadow pass included, with meshTriangles spent on meshes and
 * the middle level drawn up to its cap.
 */
export function treeFrameTriangles(q: Quality, meshTriangles: number, middle: TreePlan['middle'] = null): number {
  return QUALITY[q].treeCap * IMPOSTOR_TRIANGLES * 2 + meshTriangles + (middle ? middle.cap * TREE_VARIANTS[middle.variant].triangles : 0);
}

// The layout's frames fill the atlas grid exactly.
if (FRAME_ROWS.reduce((s, r) => s + r.azimuths, 0) !== 64) throw new Error('impostor frames must fill the 8 x 8 atlas');
