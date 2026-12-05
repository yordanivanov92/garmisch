/**
 * The data side of loading the tree assets: fetch, decode, inflate, parse and build every mip level, with no rendering
 * imports, so it runs in a Worker (treeWorker.ts) and the map's main thread never waits on it. treeAssets.ts turns the
 * result into textures, geometries and materials.
 *
 * Any failure rejects with a TreeAssetError naming the asset that failed (its URL) and why.
 */
import { parseTreeMeshes, type TreeMeshData } from './meshData';
import { boxMipChain, coverageMipChain, type CoverageLevel } from './mips';
import { atlasFrameSizes, ATLAS_SIDE_PX, FRAME_PX } from './textureMemory';

/** One mip level of a texture's data. */
export interface TextureLevel {
  data: Uint8Array;
  width: number;
  height: number;
}

/** What to load: URLs come from treeAssets.ts (Vite resolves them there). */
export interface TreeAssetRequest {
  meshesUrl: string;
  /** Per impostor variant of the plan, in atlas strip order: its a, b and d images (bakeImpostors.ts). */
  atlasUrls: [string, string, string][];
  /** Mip level the atlas is uploaded from (TreePlan.atlasLevel). */
  atlasLevel: number;
  /** Bark textures the plan's meshes use (indices into the mesh data's barks); none, and no needle mask, if no meshes. */
  barks: number[];
}

export interface TreeAssetData {
  meshes: TreeMeshData;
  /** The needle cards' coverage mask, its levels keeping coverage (R8); null if the plan draws no meshes. */
  needleMask: TextureLevel[] | null;
  /** Levels of each bark texture the request named, by bark index. */
  barks: Record<number, TextureLevel[]>;
  /** The atlas from the plan's level: a RGBA8, b R8 (brightness), c RG8 at half size (needle-ness, depth). */
  atlas: { a: TextureLevel[]; b: TextureLevel[]; c: TextureLevel[] };
}

/** A tree asset that could not be loaded: `asset` is its URL. */
export class TreeAssetError extends Error {
  constructor(readonly asset: string, readonly reason: string) {
    super(`tree asset ${asset}: ${reason}`);
    this.name = 'TreeAssetError';
  }
}

export type FetchBytes = (url: string) => Promise<ArrayBuffer>;
export type DecodeImage = (url: string) => Promise<{ width: number; height: number; data: Uint8Array }>;

export const defaultFetch: FetchBytes = async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.arrayBuffer();
};

/** An RGB(A) PNG's pixels, RGBA8, uncorrected (no premultiplying, no colour management); works in a Worker. */
export async function defaultDecode(url: string): Promise<{ width: number; height: number; data: Uint8Array }> {
  const blob = new Blob([await defaultFetch(url)], { type: 'image/png' });
  const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const g = canvas.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(bmp, 0, 0);
  const img = g.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close();
  return { width: img.width, height: img.height, data: new Uint8Array(img.data.buffer) };
}

async function inflate(bytes: ArrayBuffer): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Runs one asset's step, turning any failure into a TreeAssetError naming it. */
async function step<T>(asset: string, run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (e) {
    throw e instanceof TreeAssetError ? e : new TreeAssetError(asset, e instanceof Error ? e.message : String(e));
  }
}

/** The mesh data file, parsed. */
export async function loadTreeMeshData(url: string, fetchBytes: FetchBytes = defaultFetch): Promise<TreeMeshData> {
  return step(url, async () => parseTreeMeshes(await inflate(await fetchBytes(url))));
}

/**
 * The atlas levels: each variant's strip (ATLAS_SIDE_PX square; a = normal and snow catch, b = coverage, brightness,
 * needle-ness; d = depth at half size) stacked, then the coverage-keeping mip chain down to frames of MIN_FRAME_PX,
 * from atlasLevel on; needle-ness and depth from the level below.
 */
export function buildAtlasLevels(strips: { a: Uint8Array; b: Uint8Array; d: Uint8Array }[], atlasLevel: number): TreeAssetData['atlas'] {
  const w = ATLAS_SIDE_PX;
  const h = ATLAS_SIDE_PX * strips.length;
  const half = w >> 1;
  const a = new Uint8Array(w * h * 4);
  const b = new Uint8Array(w * h);
  const needle = new Uint8Array(w * h);
  const depth = new Uint8Array(w * h);
  strips.forEach((s, i) => {
    for (let y = 0; y < w; y++) {
      for (let x = 0; x < w; x++) {
        const p = y * w + x;
        const o = i * w * w + p;
        a[o * 4] = s.a[p * 4];
        a[o * 4 + 1] = s.a[p * 4 + 1];
        a[o * 4 + 2] = s.a[p * 4 + 2];
        a[o * 4 + 3] = s.b[p * 4];
        b[o] = s.b[p * 4 + 1];
        needle[o] = s.b[p * 4 + 2];
        // The half-size depth, repeated: the chain's first level down averages it back to itself.
        depth[o] = s.d[((y >> 1) * half + (x >> 1)) * 4];
      }
    }
  });
  // Channel 2 is the snow catch, which the impostors threshold: ranked, so the share of snow is the same at every level.
  const levels: CoverageLevel[] = coverageMipChain({ a, b, extra: [needle, depth], width: w, height: h }, FRAME_PX,
    atlasFrameSizes(0).length - 1, [2]);
  const level = (l: CoverageLevel, data: Uint8Array) => ({ data, width: l.width, height: l.height });
  const rg = (l: CoverageLevel) => {
    const [n, d] = l.extra!;
    const out = new Uint8Array(n.length * 2);
    for (let i = 0; i < n.length; i++) { out[i * 2] = n[i]; out[i * 2 + 1] = d[i]; }
    return level(l, out);
  };
  return {
    a: levels.slice(atlasLevel).map((l) => level(l, l.a)),
    b: levels.slice(atlasLevel).map((l) => level(l, l.b!)),
    c: levels.slice(atlasLevel + 1).map(rg),
  };
}

/** Loads and prepares everything a request needs. */
export async function loadTreeAssetData(req: TreeAssetRequest, fetchBytes: FetchBytes = defaultFetch,
  decodeImage: DecodeImage = defaultDecode): Promise<TreeAssetData> {
  const decode = (url: string, side: number) => step(url, async () => {
    const img = await decodeImage(url);
    if (img.width !== side || img.height !== side) throw new Error(`${img.width} x ${img.height}, expected ${side} square`);
    return img.data;
  });
  const [meshes, strips] = await Promise.all([
    loadTreeMeshData(req.meshesUrl, fetchBytes),
    Promise.all(req.atlasUrls.map(async ([ua, ub, ud]) => {
      const [a, b, d] = await Promise.all([decode(ua, ATLAS_SIDE_PX), decode(ub, ATLAS_SIDE_PX), decode(ud, ATLAS_SIDE_PX / 2)]);
      return { a, b, d };
    })),
  ]);
  let needleMask: TextureLevel[] | null = null;
  const barks: Record<number, TextureLevel[]> = {};
  if (req.barks.length > 0) {
    const needle = meshes.needleMask;
    const rgba = new Uint8Array(needle.size * needle.size * 4);
    for (let i = 0; i < needle.data.length; i++) rgba[i * 4 + 3] = needle.data[i];
    needleMask = coverageMipChain({ a: rgba, b: null, width: needle.size, height: needle.size }, needle.size, Math.log2(needle.size))
      .map((l) => ({ data: Uint8Array.from({ length: l.width * l.height }, (_, i) => l.a[i * 4 + 3]), width: l.width, height: l.height }));
    for (const k of req.barks) {
      if (!meshes.bark[k]) throw new TreeAssetError(req.meshesUrl, `no bark texture ${k}`);
      barks[k] = boxMipChain(meshes.bark[k].data, meshes.bark[k].size);
    }
  }
  const atlas = await step(req.atlasUrls.map((u) => u.join(' + ')).join(', '), () => buildAtlasLevels(strips, req.atlasLevel));
  return { meshes, needleMask, barks, atlas };
}

/** Every distinct buffer under the data, to transfer it from a Worker without copying. */
export function transferables(d: TreeAssetData): ArrayBuffer[] {
  const out = new Set<ArrayBuffer>();
  const add = (v: ArrayBufferView) => out.add(v.buffer as ArrayBuffer);
  for (const v of d.meshes.variants) [v.positions, v.normals, v.uvs, v.shade, v.occlusion, v.index].forEach(add);
  add(d.meshes.needleMask.data);
  d.meshes.bark.forEach((b) => add(b.data));
  d.needleMask?.forEach((l) => add(l.data));
  Object.values(d.barks).forEach((ls) => ls.forEach((l) => add(l.data)));
  [d.atlas.a, d.atlas.b, d.atlas.c].forEach((ls) => ls.forEach((l) => add(l.data)));
  return [...out];
}
