/**
 * How many of the baked trees are drawn, by distance from the eye. Pure: no rendering imports.
 *
 * Every chunk's trees are stored so that any prefix is an even thinning of the chunk (formats.ts), so a tree's rank (its
 * index in its chunk) says when it goes: at share s of treeDistance's fade, the trees ranked below about s of the chunk
 * are drawn. Each tree fades over RANK_BAND of the ranks (a screen-door opacity), so the forest thins out rather than
 * losing trees one by one. The share is worked out per tree from its own distance (chunkShare), the same in the
 * shaders (forestView.ts FOREST_HOOK, terrainMaterial.ts's tint): the trees thin out over a ring, not by chunk.
 *
 * The share is scaled by 1 + RANK_BAND before the band is applied, so that share 1 draws every tree whole and share 0
 * none (the brief's form, 1 below (share − RANK_BAND) · count, would leave the last tenth of a chunk half drawn).
 */
import { CHUNK_SIZE, type TreeIndex } from '../data/formats';

/** Share of the ranks over which a tree fades. */
export const RANK_BAND = 0.1;
/** Within this share of treeDistance every tree is drawn; beyond it the share falls smoothly to 0 at treeDistance. */
export const FULL_SHARE_DISTANCE = 0.6;

/** 1 within 0.6 · treeDistance, smoothstep to 0 at treeDistance. */
export function chunkShare(distance: number, treeDistance: number): number {
  const t = Math.min(Math.max((distance - FULL_SHARE_DISTANCE * treeDistance) / ((1 - FULL_SHARE_DISTANCE) * treeDistance), 0), 1);
  return 1 - t * t * (3 - 2 * t);
}

/** The screen-door opacity of the tree of this rank among count, at share: 1 for the lowest ranks, 0 past the share. */
export function treeOpacity(rank: number, count: number, share: number): number {
  return Math.min(Math.max((share * (1 + RANK_BAND) - rank / count) / RANK_BAND, 0), 1);
}

/** How many of a chunk's trees (its prefix) can have any opacity at share. */
export function takeOf(count: number, share: number): number {
  return Math.min(count, Math.ceil(count * Math.min(1, share * (1 + RANK_BAND))));
}

/** The mean of treeOpacity over a chunk at share: what share of the forest the drawn trees stand for (the tint's). */
export function meanOpacity(share: number): number {
  const s = share * (1 + RANK_BAND);
  const b = RANK_BAND;
  if (s <= 0) return 0;
  if (s < b) return (s * s) / (2 * b);
  if (s <= 1) return s - b / 2;
  // Past 1 the band is cut by the last rank: whole up to s − b, then the band's part below 1.
  const lo = s - b;
  return lo + (s * (1 - lo) - (1 - lo * lo) / 2) / b;
}

/**
 * The chunks within treeDistance of the eye, nearest first (by the distance from the eye to the chunk's nearest point),
 * each with the trees it may draw: take = its share at that point times its count, rounded up. Σ take stays within
 * treeCap: the chunk that would pass it takes what is left, and those after it none (they are left out). map: the
 * map's half extents (chunk (tx, tz) has its north-west corner at x = −halfX + tx · CHUNK_SIZE, likewise z).
 */
export function chooseChunks(index: TreeIndex, eye: { x: number; z: number }, treeDistance: number, treeCap: number,
  map: { halfX: number; halfZ: number }): { key: string; take: number }[] {
  const near: { key: string; d: number; count: number }[] = [];
  for (const [tx, tz, count] of index.chunks) {
    const x0 = -map.halfX + tx * CHUNK_SIZE;
    const z0 = -map.halfZ + tz * CHUNK_SIZE;
    const d = Math.hypot(Math.max(x0 - eye.x, 0, eye.x - x0 - CHUNK_SIZE), Math.max(z0 - eye.z, 0, eye.z - z0 - CHUNK_SIZE));
    if (d < treeDistance && count > 0) near.push({ key: `${tx}_${tz}`, d, count });
  }
  near.sort((a, b) => a.d - b.d);
  const out: { key: string; take: number }[] = [];
  let left = treeCap;
  for (const c of near) {
    const take = Math.min(takeOf(c.count, chunkShare(c.d, treeDistance)), left);
    if (take <= 0) break;
    out.push({ key: c.key, take });
    left -= take;
  }
  return out;
}
