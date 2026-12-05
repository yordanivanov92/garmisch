/**
 * The tree models the app draws, in the order the generated data holds them, and the source each comes from
 * (tools/models/sources/trees/, from Quaternius' "Stylized Nature MegaKit", CC0). Chosen by look and cost:
 * three slender spruces (Pine_5 1646 triangles, Pine_4 3370, Pine_1 3947; Pine_2 is broad, Pine_3 has a long bare
 * trunk and costs 4964) and the leafless broadleaf DeadTree_1 (6169; DeadTree_3 to 5 are dead conifers).
 */
export interface TreeSource {
  /** Source file name without extension (glTF + bin). */
  file: string;
  /** Name in the data, if not the file's (at most 16 ASCII characters). */
  name?: string;
  /** If set, the model pruned to this many triangles (pruneTree.ts): a bare tree's middle level. */
  prune?: number;
  kind: 'spruce' | 'bare';
  /** The bark texture, shrunk to 512² by copyTreeSources.ts. */
  bark: string;
}

export const TREE_SOURCES: readonly TreeSource[] = [
  { file: 'Pine_5', kind: 'spruce', bark: 'Bark_NormalTree_512.png' },
  { file: 'Pine_4', kind: 'spruce', bark: 'Bark_NormalTree_512.png' },
  { file: 'Pine_1', kind: 'spruce', bark: 'Bark_NormalTree_512.png' },
  { file: 'DeadTree_1', kind: 'bare', bark: 'Bark_DeadTree_512.png' },
  { file: 'DeadTree_1', name: 'DeadTree_1_mid', kind: 'bare', bark: 'Bark_DeadTree_512.png', prune: 700 },
];
