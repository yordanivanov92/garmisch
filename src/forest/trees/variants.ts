/**
 * The tree models the app draws, in the order of the generated data (assets/treeMeshes.zl, impostor atlases), with
 * what the frame budget needs to know before anything is loaded. Kept equal to the data by
 * tests/unit/treeMeshes.test.ts.
 */
import type { TreeKind } from './meshData';

export interface TreeVariantInfo {
  name: string;
  kind: TreeKind;
  /** Triangles of the mesh, drawn in the view only: every tree casts its shadow as an impostor card (2 triangles). */
  triangles: number;
  /** Which bark texture its mesh uses. */
  bark: number;
  /** For a middle level: the variant it stands in for, between that variant's full mesh and its impostor card. */
  middleOf?: number;
}

export const TREE_VARIANTS: readonly TreeVariantInfo[] = [
  { name: 'Pine_5', kind: 'spruce', triangles: 1646, bark: 0 },
  { name: 'Pine_4', kind: 'spruce', triangles: 3370, bark: 0 },
  { name: 'Pine_1', kind: 'spruce', triangles: 3947, bark: 0 },
  { name: 'DeadTree_1', kind: 'bare', triangles: 6169, bark: 1 },
  { name: 'DeadTree_1_mid', kind: 'bare', triangles: 699, bark: 1, middleOf: 3 },
];

/** Triangles of an impostor card, in the view and again in the shadow map. */
export const IMPOSTOR_TRIANGLES = 2;
