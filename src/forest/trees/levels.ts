/**
 * Which representation draws a tree at a given height on screen, as dither windows (treeMaterials.ts): from the
 * finest to the coarsest, its mesh, the bare tree's pruned mesh (the middle level), a near card and a far card. Each
 * boundary between two of them is a band of sizes over which the coarser one's share of the dither's [0, 1) rises
 * smoothly from 0 to 1, so the tree cross-fades and never pops. The coarser representation takes the bottom of
 * [0, 1), so as a tree shrinks each pixel changes representation once. Pure.
 *
 * Sizes are the tree's height on screen in pixels (the forest's measure). planTreeLevels sets the three boundaries
 * every frame from the trees in view, largest first, so that no set passes its cap (textureMemory.ts TreePlan):
 * - The swap size, where a mesh hands over to its card (over TREE_SWAP_BAND either side): the largest trees get the
 *   meshes, as many as the full meshes' triangles allow. Those are pooled with the pruned mesh's: the full meshes may
 *   take plan.meshTriangles plus the pruned mesh's triangles (699) for every slot of plan.middle.cap no bare tree
 *   holds, so a forest with no bare tree in view gives the spruces everything. Never below TREE_SWAP_MIN_PX.
 * - The middle size, where the bare tree's pruned mesh hands over to its card (over TREE_MIDDLE_BAND, wider: the card
 *   shows its branches rearranged by the frames' blend, which shows less the smaller it is, and a wide band spreads
 *   what is left over more frames). The pruned slots go to the largest bare trees: the middle size is TREE_MIDDLE_PX
 *   (down to TREE_MIDDLE_STEEP_PX in a steep view, treeMiddleMinPx), or higher when more than plan.middle.cap bare
 *   trees are above it. The bare tree's full mesh hands over to the pruned one at the swap size.
 * - The near size, above which a card is near (walks to its frames' depth and writes it), over TREE_NEAR_BAND either
 *   side: TREE_NEAR_SHARE of the size at which the card takes over (the swap size, or the middle size for the bare
 *   tree), or higher when more than plan.nearCap cards are above that, the largest on screen first. Below it a far
 *   card's own depth (the proxy plane's, the trunk's at the ground) is close enough that no clip line shows.
 * A cap moves its boundary up, so the tree just past it sits at the bottom of the band and comes into the set as the
 * boundary or its size moves, cross-fading like any other level change.
 *
 * Hysteresis: a boundary rises at once to what keeps its cap (the trees in the band then shift their shares a little:
 * the boundary moves by the size gap between two neighbouring trees), but falls only while it is more than
 * TREE_PLAN_HOLD above that, by at most TREE_PLAN_EASE (in log size) a second, and stops TREE_PLAN_HOLD above it. So a
 * count that hovers (a bare tree at the edge of the view, in and out, moving the full meshes' share by 699 triangles)
 * moves a boundary once, up, and not back: nothing flickers.
 */
import type { TreePlan } from './textureMemory';
import { TREE_VARIANTS } from './variants';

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
/** The smallest swap size (px): a mesh hands over to its card no smaller than a frame's full size. */
export const TREE_SWAP_MIN_PX = 128;
/** The smallest middle size (px): where the bare tree's pruned mesh hands over to its card, if the cap allows. */
export const TREE_MIDDLE_PX = 100;
/**
 * The smallest middle size in a steep view: there the bare tree's card shows fewer, fatter limbs than its pruned mesh
 * (a blot where the mesh is a thin star), so the pruned mesh is kept down to this size. Eased in from the first to the
 * second camera pitch of TREE_MIDDLE_STEEP_PITCH (degrees below the horizon); see treeMiddleMinPx.
 */
export const TREE_MIDDLE_STEEP_PX = 60;
export const TREE_MIDDLE_STEEP_PITCH: readonly [number, number] = [40, 55];
/** The pruned mesh's band, as shares of the middle size: the card's share rises from 0 at the second to 1 at the first. */
export const TREE_MIDDLE_BAND: readonly [number, number] = [0.8, 1.25];
/** Near cards: at most those above this share of the size at which the card takes over. */
export const TREE_NEAR_SHARE = 0.6;
/** Half the width of the near-to-far band, as a share of the near size. */
export const TREE_NEAR_BAND = 0.08;
/** How far above what its cap needs a boundary may stay (a share of it) before it falls. */
export const TREE_PLAN_HOLD = 0.05;
/** How fast a boundary falls, in log size a second. */
export const TREE_PLAN_EASE = 0.5;

/** The sizes a variant's windows are cut at. */
export interface TreeLevelSizes {
  /** Height on screen (px) at which the mesh hands over (the middle of its band); Infinity if the variant has no mesh. */
  swapPx: number;
  /** Where the middle level (the plan's pruned mesh, for the bare tree) hands over to the card; null if it has none. */
  middlePx: number | null;
  /** The near size: cards above it are near; null if the plan has no near cards. */
  nearPx: number | null;
}

/** Smooth 0 to 1 as px falls from hi to lo. */
function coarser(px: number, lo: number, hi: number): number {
  const t = Math.min(Math.max((hi - px) / (hi - lo), 0), 1);
  return t * t * (3 - 2 * t);
}

/** The windows of a tree `px` high on screen. */
export function treeLevels(px: number, s: TreeLevelSizes): TreeLevels {
  // q[k]: the share of [0, 1) taken by every representation coarser than boundary k (mesh | middle | near | far).
  const swap = swapShare(px, s);
  const mid = middleShare(px, s, swap);
  const far = s.nearPx !== null ? coarser(px, s.nearPx * (1 - TREE_NEAR_BAND), s.nearPx * (1 + TREE_NEAR_BAND)) : mid;
  // Coarser shares never exceed finer ones' (bands that overlap, at odd sizes, still split [0, 1) exactly).
  const q2 = far;
  const q1 = Math.max(mid, q2);
  const q0 = Math.max(swap, q1);
  return { mesh: [q0, 1], middle: [q1, q0], near: [q2, q1], far: [0, q2] };
}

function swapShare(px: number, s: TreeLevelSizes): number {
  return Number.isFinite(s.swapPx) ? coarser(px, s.swapPx * (1 - TREE_SWAP_BAND), s.swapPx * (1 + TREE_SWAP_BAND)) : 1;
}
function middleShare(px: number, s: TreeLevelSizes, swap: number): number {
  return s.middlePx !== null ? coarser(px, s.middlePx * TREE_MIDDLE_BAND[0], s.middlePx * TREE_MIDDLE_BAND[1]) : swap;
}

/** Whether a window draws anything. */
export function drawn(w: TreeWindow): boolean {
  return w[0] < w[1];
}

/** A tree in view: its height on screen (px) and variant (an index into TREE_VARIANTS, never a middle level). */
export interface TreeCandidate {
  px: number;
  variant: number;
}

/** The boundaries planTreeLevels chose, kept from frame to frame for the hysteresis. */
export interface TreeLevelState {
  swapPx: number;
  middlePx: number;
  /** The size the near cap needs (0 while it does not bind). */
  nearCapPx: number;
}

export interface TreeLevelPlan {
  state: TreeLevelState;
  /** Per variant (indices into TREE_VARIANTS): its sizes for treeLevels. */
  sizes: TreeLevelSizes[];
  /** Triangles the full meshes may take this frame: plan.meshTriangles and the pruned slots no bare tree holds. */
  meshBudget: number;
  /** A boundary is still easing down towards what its cap needs: the next frame's plan differs with time alone. */
  easing: boolean;
}

export interface TreePlanOptions {
  /** Seconds since the last plan (for the hysteresis's fall; default 0). */
  dt?: number;
  /** The smallest middle size (default TREE_MIDDLE_PX): treeMiddleMinPx of the camera's pitch. */
  middleMinPx?: number;
}

/** The smallest middle size for a camera pitched `pitchDeg` below the horizon: planTreeLevels' middleMinPx. */
export function treeMiddleMinPx(pitchDeg: number): number {
  const steep = 1 - coarser(pitchDeg, TREE_MIDDLE_STEEP_PITCH[0], TREE_MIDDLE_STEEP_PITCH[1]);
  return TREE_MIDDLE_PX + (TREE_MIDDLE_STEEP_PX - TREE_MIDDLE_PX) * steep;
}

/**
 * The boundary for this frame: `prev` held, or eased down towards what the cap needs; never below that or `floor`.
 * eased: whether it is still on its way down (above where it would hold).
 */
function hold(prev: number | undefined, need: number, floor: number, dt: number): { px: number; eased: boolean } {
  const hard = Math.max(floor, need);
  if (prev === undefined || !Number.isFinite(prev) || prev <= hard) return { px: hard, eased: false };
  const top = Math.max(floor, need * (1 + TREE_PLAN_HOLD));
  if (prev <= top) return { px: prev, eased: false };
  const px = Math.max(top, prev * Math.exp(-TREE_PLAN_EASE * dt));
  return { px, eased: px > top };
}

/** The k-th largest (0: the largest) of xs, which it reorders: a selection, linear on average. */
function kthLargest(xs: number[], k: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  while (lo < hi) {
    const pivot = xs[(lo + hi) >> 1];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (xs[i] > pivot) i++;
      while (xs[j] < pivot) j--;
      if (i <= j) { const t = xs[i]; xs[i] = xs[j]; xs[j] = t; i++; j--; }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return xs[k];
  }
  return xs[k];
}

/**
 * The largest near size at which a tree `px` high still has a near card (its near window is not empty), given its
 * other sizes: where no finer level draws it, its size over the bottom of the near band; where one takes a share m of
 * it, the near size at which the far card's share reaches m. 0 if it is no card.
 */
function nearLimit(px: number, s: TreeLevelSizes): number {
  // The far card's share without a near band (treeLevels' q2 with nearPx null).
  const m = s.nearPx === null ? middleShare(px, s, swapShare(px, s)) : treeLevels(px, { ...s, nearPx: null }).far[1];
  if (!(m > 0)) return 0;
  // Inverse smoothstep: where it reaches m.
  const t = m >= 1 ? 1 : 0.5 - Math.sin(Math.asin(1 - 2 * m) / 3);
  return px / (1 + TREE_NEAR_BAND - 2 * TREE_NEAR_BAND * t);
}

/** The size that leaves at most `cap` of these above the bottom of its band (`low` of it); 0 if they all fit. */
function capSize(px: number[], cap: number, low: number): number {
  if (px.length <= cap) return 0;
  return kthLargest(px, cap) / low;
}

/**
 * Sets the boundaries for the trees in view (every one, at its size on screen, whatever draws it now) so that every
 * cap holds, the largest trees first; treeLevels(px, plan.sizes[variant]) then gives each tree its windows. `prev` is
 * the last frame's state (null on the first: the boundaries then sit exactly at the caps). What it bounds, counting
 * the trees whose window is not empty: the full meshes' triangles by meshBudget, the pruned meshes by
 * plan.middle.cap, the near cards by plan.nearCap.
 */
export function planTreeLevels(trees: readonly TreeCandidate[], plan: TreePlan, prev: TreeLevelState | null,
  options: TreePlanOptions = {}): TreeLevelPlan {
  const dt = options.dt ?? 0;
  const midOf = plan.middle ? TREE_VARIANTS[plan.middle.variant].middleOf ?? -1 : -1;
  const hasMesh = TREE_VARIANTS.map((_, v) => plan.meshes.includes(v));

  // The pruned slots: the largest bare trees above the middle size's band (a slot is held whatever else draws it too).
  const middleMin = options.middleMinPx ?? TREE_MIDDLE_PX;
  let middlePx = middleMin;
  let pruned = 0;
  let easing = false;
  if (plan.middle) {
    const bare = trees.filter((t) => t.variant === midOf).map((t) => t.px);
    const h = hold(prev?.middlePx, capSize(bare, plan.middle.cap, TREE_MIDDLE_BAND[0]), middleMin, dt);
    middlePx = h.px;
    easing ||= h.eased;
    for (const px of bare) if (px > middlePx * TREE_MIDDLE_BAND[0]) pruned++;
  }

  // The full meshes, largest first, within the pooled triangles.
  const meshBudget = plan.meshTriangles + (plan.middle ? (plan.middle.cap - pruned) * TREE_VARIANTS[plan.middle.variant].triangles : 0);
  // Every mesh costs at least the fewest triangles of any: the budget runs out within the largest `most`, so only they
  // are sorted.
  const meshed = trees.filter((t) => hasMesh[t.variant]);
  const fewest = Math.min(...plan.meshes.map((v) => TREE_VARIANTS[v].triangles));
  const most = Math.floor(meshBudget / fewest) + 1;
  let largest = meshed;
  if (meshed.length > most) {
    const sizes = meshed.map((t) => t.px);
    const cut = kthLargest(sizes, most - 1);
    largest = meshed.filter((t) => t.px > cut);
    for (const t of meshed) if (largest.length < most && t.px === cut) largest.push(t);
  }
  largest.sort((a, b) => b.px - a.px);
  let spent = 0;
  let swapNeed = 0;
  for (const t of largest) {
    spent += TREE_VARIANTS[t.variant].triangles;
    if (spent > meshBudget) { swapNeed = t.px / (1 - TREE_SWAP_BAND); break; }
  }
  const swapHold = hold(prev?.swapPx, swapNeed, TREE_SWAP_MIN_PX, dt);
  const swapPx = swapHold.px;
  easing ||= swapHold.eased;

  // Each variant's sizes but the near size, and its own near size: TREE_NEAR_SHARE of where its card takes over.
  const sizes = TREE_VARIANTS.map((_, v): TreeLevelSizes => ({
    swapPx: hasMesh[v] ? swapPx : Infinity,
    middlePx: v === midOf ? middlePx : null,
    nearPx: null,
  }));
  const ownNear = sizes.map((s) => TREE_NEAR_SHARE * (s.middlePx ?? (Number.isFinite(s.swapPx) ? s.swapPx : swapPx)));

  // The near cards: the largest cards on screen (each by the largest near size it would still be near at: its size
  // over the bottom of the band, less where a finer level takes part of it), at most plan.nearCap.
  let nearCapPx = 0;
  if (plan.nearCards) {
    const limits: number[] = [];
    for (const t of trees) {
      const l = nearLimit(t.px, sizes[t.variant]);
      if (l > ownNear[t.variant]) limits.push(l);
    }
    // (A hair above the limit of the first card left out, so rounding never leaves it a sliver.)
    const h = hold(prev?.nearCapPx, capSize(limits, plan.nearCap, 1) * (1 + 1e-9), 0, dt);
    nearCapPx = h.px;
    easing ||= h.eased;
    sizes.forEach((s, v) => { s.nearPx = Math.max(ownNear[v], nearCapPx); });
  }
  return { state: { swapPx, middlePx, nearCapPx }, sizes, meshBudget, easing };
}
