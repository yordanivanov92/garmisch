/**
 * The tree models as the app ships them: assets/treeMeshes.zl, written by tools/models/importTrees.ts from the
 * Quaternius models in tools/models/sources/trees/. Pure parsing, no rendering imports.
 *
 * Layout (little-endian), after zlib inflation:
 *   'GTRM', u16 version = 1, u16 variant count, u16 needle mask size N, u16 bark size B, u16 bark count, u16 0;
 *   the needle mask, N x N u8 (coverage of the needle-card texture, rows from v = 0); the bark textures, B x B u8 each
 *   (linear brightness, its mean at 0.5); then per variant:
 *     16 bytes name (ASCII, zero padded), u8 kind (0 spruce, 1 bare), u8 bark index, u16 0,
 *     f32 source height (m), f32 bounding sphere centre y, f32 its radius, f32 crown radius (all in tree heights),
 *     u32 vertex count V, u32 bark vertices (the first ones; the rest are needle cards), u32 index count I,
 *     u32 bark indices (the first ones),
 *     V x 3 i16 position (x 1/16384), V x 3 i8 normal (x 1/127), V x 2 i16 uv (x 1/1024), V u8 shade (the model's
 *     own vertex colour), V u8 occlusion (share of the sky the vertex sees, importTrees.ts), I u16 index.
 * Positions are in tree heights: the trunk's base ring centred on the y axis, the model's ground plane at y = 0, the
 * top at y = 1; a root flare reaches a few per cent of the height below the ground. Triangles are double-sided.
 */
export const TREE_MESH_MAGIC = 'GTRM';
export const TREE_MESH_VERSION = 1;
export const POSITION_SCALE = 16384;
export const NORMAL_SCALE = 127;
export const UV_SCALE = 1024;
export const NAME_BYTES = 16;
export const KINDS = ['spruce', 'bare'] as const;
export type TreeKind = (typeof KINDS)[number];

export interface TreeMeshVariant {
  name: string;
  kind: TreeKind;
  barkIndex: number;
  /** Height of the source model in metres. */
  sourceHeightM: number;
  /** Bounding sphere about a point on the axis, in tree heights: what each impostor frame shows. */
  sphereCentreY: number;
  sphereRadius: number;
  /** Largest horizontal distance of the crown (needles, or branches for a bare tree) from the axis, in tree heights. */
  crownRadius: number;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  shade: Float32Array;
  occlusion: Float32Array;
  barkVertices: number;
  index: Uint16Array;
  barkIndexCount: number;
}

export interface TreeMeshData {
  variants: TreeMeshVariant[];
  needleMask: { size: number; data: Uint8Array };
  bark: { size: number; data: Uint8Array }[];
}

export function parseTreeMeshes(bytes: Uint8Array): TreeMeshData {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  if (magic !== TREE_MESH_MAGIC) throw new Error(`tree meshes: bad magic ${JSON.stringify(magic)}`);
  if (dv.getUint16(4, true) !== TREE_MESH_VERSION) throw new Error(`tree meshes: version ${dv.getUint16(4, true)}`);
  const count = dv.getUint16(6, true);
  const needleSize = dv.getUint16(8, true);
  const barkSize = dv.getUint16(10, true);
  const barkCount = dv.getUint16(12, true);
  let o = 16;
  const take = (n: number) => { const s = bytes.slice(o, o + n); o += n; return s; };
  const needleMask = { size: needleSize, data: take(needleSize * needleSize) };
  const bark = Array.from({ length: barkCount }, () => ({ size: barkSize, data: take(barkSize * barkSize) }));
  const variants: TreeMeshVariant[] = [];
  for (let k = 0; k < count; k++) {
    const nameBytes = bytes.subarray(o, o + NAME_BYTES);
    const name = String.fromCharCode(...nameBytes.subarray(0, nameBytes.indexOf(0) < 0 ? NAME_BYTES : nameBytes.indexOf(0)));
    o += NAME_BYTES;
    const kind = KINDS[dv.getUint8(o)];
    const barkIndex = dv.getUint8(o + 1);
    o += 4;
    const [sourceHeightM, sphereCentreY, sphereRadius, crownRadius] = [0, 1, 2, 3].map((i) => dv.getFloat32(o + i * 4, true));
    o += 16;
    const [v, barkVertices, ni, barkIndexCount] = [0, 1, 2, 3].map((i) => dv.getUint32(o + i * 4, true));
    o += 16;
    const positions = new Float32Array(v * 3);
    for (let i = 0; i < v * 3; i++, o += 2) positions[i] = dv.getInt16(o, true) / POSITION_SCALE;
    const normals = new Float32Array(v * 3);
    for (let i = 0; i < v * 3; i++, o += 1) normals[i] = dv.getInt8(o) / NORMAL_SCALE;
    const uvs = new Float32Array(v * 2);
    for (let i = 0; i < v * 2; i++, o += 2) uvs[i] = dv.getInt16(o, true) / UV_SCALE;
    const shade = new Float32Array(v);
    for (let i = 0; i < v; i++, o += 1) shade[i] = dv.getUint8(o) / 255;
    const occlusion = new Float32Array(v);
    for (let i = 0; i < v; i++, o += 1) occlusion[i] = dv.getUint8(o) / 255;
    const index = new Uint16Array(ni);
    for (let i = 0; i < ni; i++, o += 2) index[i] = dv.getUint16(o, true);
    variants.push({ name, kind, barkIndex, sourceHeightM, sphereCentreY, sphereRadius, crownRadius, positions, normals, uvs, shade,
      occlusion, barkVertices, index, barkIndexCount });
  }
  if (o !== bytes.length) throw new Error(`tree meshes: ${bytes.length - o} bytes left over`);
  return { variants, needleMask, bark };
}
