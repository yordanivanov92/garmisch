/**
 * Which representation draws a tree at a given height on screen, as dither windows (treeMaterials.ts): from the
 * finest to the coarsest, its mesh, the bare tree's pruned mesh (the middle level), a near card and a far card. Each
 * boundary between two of them is a band of sizes over which the coarser one's share of the dither's [0, 1) rises
 * smoothly from 0 to 1, so the tree cross-fades and never pops. The coarser representation takes the bottom of
 * [0, 1), so as a tree shrinks each pixel changes representation once. Pure.
 *
 * Sizes are the tree's height on screen in pixels (the forest's measure). The swap size (the mesh's end) comes from
 * the triangle budget and is the forest's (Task 6); the rest is fixed here:
 * - A spruce's card takes over at the swap size, over TREE_SWAP_BAND either side of it.
 * - The bare tree's full mesh hands over to its pruned mesh at the swap size (the same band), and the pruned mesh to
 *   the card at TREE_MIDDLE_PX, over the wider TREE_MIDDLE_BAND: the card shows its branches rearranged by the frames'
 *   blend, which shows less the smaller it is, and a wide band spreads what is left over more frames.
 * - A card is near (walks to its frames' depth and writes it) above TREE_NEAR_SHARE of the size where the card takes
 *   over, far below, over TREE_NEAR_BAND either side. Below that, a far card's own depth (the proxy plane's, the
 *   trunk's at the ground) is close enough that no clip line shows against a slope or a wall.
 */

/** A dither window [lo, hi): the representation draws the pixels whose dither is in it. Empty if lo >= hi. */
export type TreeWindow = readonly [number, number];

export interface TreeLevels {
  mesh: TreeWindow;
  middle: TreeWindow;
  near: TreeWindow;
  far: TreeWindow;
}

/** Half the width of the mesh-to-card band, as a share of the swap size (the card's share rises from 1.1 to 0.9 of it). */
export const TREE_SWAP_BAND = 0.1;
/** Height on screen (px) at which the bare tree's pruned mesh hands over to its card. */
export const TREE_MIDDLE_PX = 100;
/** The pruned mesh's band, as shares of TREE_MIDDLE_PX: the card's share rises from 0 at the second to 1 at the first. */
export const TREE_MIDDLE_BAND: readonly [number, number] = [0.8, 1.25];
/** Near cards: those above this share of the size at which the card takes over. */
export const TREE_NEAR_SHARE = 0.4;
/** Half the width of the near-to-far band, as a share of the near size. */
export const TREE_NEAR_BAND = 0.15;

export interface TreeLevelSizes {
  /** Height on screen (px) at which the mesh hands over (the middle of its band); Infinity if the variant has no mesh. */
  swapPx: number;
  /** Whether the variant has a middle level (the plan's middle, for the bare tree), drawn down to TREE_MIDDLE_PX. */
  middle: boolean;
  /** Whether the plan has near cards. */
  nearCards: boolean;
}

/** Smooth 0 to 1 as px falls from hi to lo. */
function coarser(px: number, lo: number, hi: number): number {
  const t = Math.min(Math.max((hi - px) / (hi - lo), 0), 1);
  return t * t * (3 - 2 * t);
}

/** The size at which a variant's card takes over: its swap size, or TREE_MIDDLE_PX below a middle level. */
export function cardTopPx(s: TreeLevelSizes): number {
  return s.middle ? Math.min(TREE_MIDDLE_PX, s.swapPx) : s.swapPx;
}

/**
 * The size above which a card is near: TREE_NEAR_SHARE of where the card takes over. A variant without a mesh (card at
 * every size) uses `fallbackPx` there, the plan's largest finite swap size (Infinity: every card of it is near).
 */
export function nearPx(s: TreeLevelSizes, fallbackPx: number): number {
  const top = cardTopPx(s);
  return TREE_NEAR_SHARE * (Number.isFinite(top) ? top : fallbackPx);
}

/** The windows of a tree `px` high on screen. `near` from nearPx. */
export function treeLevels(px: number, s: TreeLevelSizes, near: number): TreeLevels {
  // q[k]: the share of [0, 1) taken by every representation coarser than boundary k (mesh | middle | near | far).
  const swap = Number.isFinite(s.swapPx) ? coarser(px, s.swapPx * (1 - TREE_SWAP_BAND), s.swapPx * (1 + TREE_SWAP_BAND)) : 1;
  const mid = s.middle ? coarser(px, TREE_MIDDLE_PX * TREE_MIDDLE_BAND[0], TREE_MIDDLE_PX * TREE_MIDDLE_BAND[1]) : swap;
  const far = s.nearCards ? coarser(px, near * (1 - TREE_NEAR_BAND), near * (1 + TREE_NEAR_BAND)) : mid;
  // Coarser shares never exceed finer ones' (bands that overlap, at odd swap sizes, still split [0, 1) exactly).
  const q2 = far;
  const q1 = Math.max(mid, q2);
  const q0 = Math.max(swap, q1);
  return { mesh: [q0, 1], middle: [q1, q0], near: [q2, q1], far: [0, q2] };
}

/** Whether a window draws anything. */
export function drawn(w: TreeWindow): boolean {
  return w[0] < w[1];
}
