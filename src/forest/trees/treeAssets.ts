/**
 * Loads the tree assets a quality's plan needs (textureMemory.ts TREE_PLANS) and builds what the forest draws with:
 * per mesh variant an indexed geometry and its material, and one card geometry with the impostor and shadow materials
 * for every variant in the atlas. Everything ships with the app (assets/, bundled by Vite): no network.
 *
 *   const trees = await loadTreeAssets(TREE_PLANS[quality], { hook });
 *   const cards = trees.createImpostors(capacity);          // every tree drawn: view (if impostor) and shadow
 *   const near = trees.createMeshes(variant, capacity);     // the largest trees on screen, view only
 *   trees.uniforms.uTreeSnow.value = 0.5;
 *
 * Per instance, both kinds take instanceMatrix (position of the trunk base, yaw, height; girth as x/z scale) and
 * treeInstance = (atlas strip of the variant, impostor share) — see treeMaterials.ts.
 */
import {
  BufferAttribute, BufferGeometry, ClampToEdgeWrapping, DataTexture, InstancedBufferAttribute, InstancedMesh, LinearFilter,
  LinearMipmapLinearFilter, NoColorSpace, RedFormat, RepeatWrapping, RGBAFormat, Sphere, Box3, Vector3, DynamicDrawUsage,
  type MeshDepthMaterial, type MeshStandardMaterial,
} from 'three';
import { inflate } from '../../data/load';
import { parseTreeMeshes, type TreeMeshData, type TreeMeshVariant } from './meshData';
import { boxMipChain, coverageMipChain, type CoverageLevel } from './mips';
import { atlasFrameSizes, ATLAS_SIDE_PX, FRAME_PX, type TreePlan } from './textureMemory';
import {
  createTreeImpostorDepthMaterial, createTreeImpostorMaterial, createTreeMeshMaterial, createTreeUniforms, FRAME_CONTENT,
  type TreeShaderHook, type TreeUniforms,
} from './treeMaterials';
import { TREE_VARIANTS } from './variants';

const MESHES_URL = new URL('./assets/treeMeshes.zl', import.meta.url).href;
/** Per variant: the atlas's RGB images (frame-space normal and snow catch; coverage and albedo code). */
const ATLAS_URLS: Record<string, [string, string]> = {
  Pine_5: [new URL('./assets/impostor-Pine_5-a.png', import.meta.url).href, new URL('./assets/impostor-Pine_5-b.png', import.meta.url).href],
  Pine_4: [new URL('./assets/impostor-Pine_4-a.png', import.meta.url).href, new URL('./assets/impostor-Pine_4-b.png', import.meta.url).href],
  Pine_1: [new URL('./assets/impostor-Pine_1-a.png', import.meta.url).href, new URL('./assets/impostor-Pine_1-b.png', import.meta.url).href],
  DeadTree_1: [new URL('./assets/impostor-DeadTree_1-a.png', import.meta.url).href, new URL('./assets/impostor-DeadTree_1-b.png', import.meta.url).href],
};

export interface TreeMeshSet {
  geometry: BufferGeometry;
  material: MeshStandardMaterial;
  triangles: number;
}

export interface TreeAssets {
  plan: TreePlan;
  uniforms: TreeUniforms;
  /** The source models' data (heights, crown radius, bounding sphere), by variant. */
  models: readonly TreeMeshVariant[];
  /** Meshes of the plan's mesh variants, by variant index. */
  meshes: ReadonlyMap<number, TreeMeshSet>;
  impostor: { geometry: BufferGeometry; material: MeshStandardMaterial; depthMaterial: MeshDepthMaterial };
  /** The atlas strip a variant's impostor is in, or -1 if the plan has none for it. */
  stripOf(variant: number): number;
  /** An InstancedMesh of impostor cards: casts shadows, receives them; fill instanceMatrix and treeInstance. */
  createImpostors(capacity: number): InstancedMesh;
  /** An InstancedMesh of a variant's mesh: receives shadows, casts none (its card does). */
  createMeshes(variant: number, capacity: number): InstancedMesh;
  /** GPU bytes of the textures uploaded. */
  textureBytes: number;
  dispose(): void;
}

export interface TreeAssetOptions {
  hook?: TreeShaderHook;
  /** Bytes of a URL (default fetch). */
  fetchBytes?: (url: string) => Promise<ArrayBuffer>;
  /** An RGB(A) image's pixels, RGBA8, uncorrected (default: the browser's decoder). */
  decodeImage?: (url: string) => Promise<{ width: number; height: number; data: Uint8Array }>;
}

const defaultFetch = async (url: string) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.arrayBuffer();
};

async function defaultDecode(url: string): Promise<{ width: number; height: number; data: Uint8Array }> {
  const blob = new Blob([await defaultFetch(url)], { type: 'image/png' });
  const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const g = canvas.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(bmp, 0, 0);
  const img = g.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close();
  return { width: img.width, height: img.height, data: new Uint8Array(img.data.buffer) };
}

/** The mesh data file, parsed. */
export async function loadTreeMeshData(fetchBytes = defaultFetch): Promise<TreeMeshData> {
  return parseTreeMeshes(await inflate(await fetchBytes(MESHES_URL)));
}

function dataTexture(levels: { data: Uint8Array; width: number; height: number }[], format: typeof RGBAFormat | typeof RedFormat,
  wrap: typeof RepeatWrapping | typeof ClampToEdgeWrapping): DataTexture {
  const t = new DataTexture(levels[0].data, levels[0].width, levels[0].height, format);
  t.mipmaps = levels.map((l) => ({ data: l.data, width: l.width, height: l.height })) as unknown as ImageData[];
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.wrapS = t.wrapT = wrap;
  t.generateMipmaps = false;
  t.colorSpace = NoColorSpace;
  t.unpackAlignment = 1;
  t.flipY = false;
  t.needsUpdate = true;
  return t;
}

/** Mesh geometry: indexed, with treeVertex = (model shade, occlusion, needle card). */
export function treeMeshGeometry(v: TreeMeshVariant): BufferGeometry {
  const g = new BufferGeometry();
  const n = v.positions.length / 3;
  const extra = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    extra[i * 3] = v.shade[i];
    extra[i * 3 + 1] = v.occlusion[i];
    extra[i * 3 + 2] = i >= v.barkVertices ? 1 : 0;
  }
  g.setAttribute('position', new BufferAttribute(v.positions, 3));
  g.setAttribute('normal', new BufferAttribute(v.normals, 3));
  g.setAttribute('uv', new BufferAttribute(v.uvs, 2));
  g.setAttribute('treeVertex', new BufferAttribute(extra, 3));
  g.setIndex(new BufferAttribute(v.index, 1));
  g.boundingSphere = new Sphere(new Vector3(0, v.sphereCentreY, 0), v.sphereRadius);
  g.computeBoundingBox();
  return g;
}

/** The card: a unit square in its own (right, up) plane, wound to face the viewer; bounds cover it whichever way it turns. */
export function impostorGeometry(models: readonly TreeMeshVariant[]): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  const reach = Math.max(...models.map((m) => (Math.SQRT2 * m.sphereRadius) / FRAME_CONTENT + Math.abs(m.sphereCentreY - 0.5)));
  g.boundingSphere = new Sphere(new Vector3(0, 0.5, 0), reach);
  g.boundingBox = new Box3(new Vector3(-reach, 0.5 - reach, -reach), new Vector3(reach, 0.5 + reach, reach));
  return g;
}

/**
 * The atlas levels for a plan: each variant's strip (ATLAS_SIDE_PX square) stacked, then the coverage-keeping mip chain
 * down to frames of MIN_FRAME_PX, from the plan's level on.
 */
export function buildAtlasLevels(strips: { a: Uint8Array; b: Uint8Array }[], atlasLevel: number): CoverageLevel[] {
  const w = ATLAS_SIDE_PX;
  const h = ATLAS_SIDE_PX * strips.length;
  const a = new Uint8Array(w * h * 4);
  const b = new Uint8Array(w * h);
  strips.forEach((s, i) => {
    for (let p = 0; p < w * w; p++) {
      const o = i * w * w + p;
      a[o * 4] = s.a[p * 4];
      a[o * 4 + 1] = s.a[p * 4 + 1];
      a[o * 4 + 2] = s.a[p * 4 + 2];
      a[o * 4 + 3] = s.b[p * 4];
      b[o] = s.b[p * 4 + 1];
    }
  });
  // Channel 2 is the snow catch, which the impostors threshold: ranked, so the share of snow is the same at every level.
  const levels = coverageMipChain({ a, b, width: w, height: h }, FRAME_PX, atlasFrameSizes(0).length - 1, [2]);
  return levels.slice(atlasLevel);
}

/**
 * A geometry sharing src's vertex data (the same attribute objects, so the same GPU buffers) with its own per-instance
 * treeInstance attribute for `capacity` instances.
 */
function withInstances(src: BufferGeometry, capacity: number): BufferGeometry {
  const g = new BufferGeometry();
  for (const [name, attr] of Object.entries(src.attributes)) g.setAttribute(name, attr);
  g.setIndex(src.index);
  g.setAttribute('treeInstance', new InstancedBufferAttribute(new Float32Array(capacity * 2), 2).setUsage(DynamicDrawUsage));
  g.boundingSphere = src.boundingSphere!.clone();
  g.boundingBox = src.boundingBox!.clone();
  return g;
}

export async function loadTreeAssets(plan: TreePlan, opts: TreeAssetOptions = {}): Promise<TreeAssets> {
  const fetchBytes = opts.fetchBytes ?? defaultFetch;
  const decode = opts.decodeImage ?? defaultDecode;
  const [data, images] = await Promise.all([
    loadTreeMeshData(fetchBytes),
    Promise.all(plan.impostors.map(async (v) => {
      const [a, b] = await Promise.all(ATLAS_URLS[TREE_VARIANTS[v].name].map((u) => decode(u)));
      for (const img of [a, b]) {
        if (img.width !== ATLAS_SIDE_PX || img.height !== ATLAS_SIDE_PX) throw new Error(`${TREE_VARIANTS[v].name} atlas is ${img.width} x ${img.height}`);
      }
      return { a: a.data, b: b.data };
    })),
  ]);
  data.variants.forEach((m, i) => {
    if (m.name !== TREE_VARIANTS[i].name) throw new Error(`tree meshes: variant ${i} is ${m.name}, expected ${TREE_VARIANTS[i].name}`);
  });
  const uniforms = createTreeUniforms();
  const hook = opts.hook;
  const textures: DataTexture[] = [];
  const bytesOf = (levels: { width: number; height: number }[], texel: number) => levels.reduce((s, l) => s + l.width * l.height * texel, 0);
  let textureBytes = 0;

  // Mesh textures, only if the plan draws meshes.
  const meshes = new Map<number, TreeMeshSet>();
  if (plan.meshes.length > 0) {
    const needle = data.needleMask;
    const rgba = new Uint8Array(needle.size * needle.size * 4);
    for (let i = 0; i < needle.data.length; i++) rgba[i * 4 + 3] = needle.data[i];
    const needleLevels = coverageMipChain({ a: rgba, b: null, width: needle.size, height: needle.size }, needle.size, Math.log2(needle.size))
      .map((l) => ({ data: Uint8Array.from({ length: l.width * l.height }, (_, i) => l.a[i * 4 + 3]), width: l.width, height: l.height }));
    const needleMask = dataTexture(needleLevels, RedFormat, ClampToEdgeWrapping);
    textures.push(needleMask);
    textureBytes += bytesOf(needleLevels, 1);
    const barks = new Map<number, DataTexture>();
    for (const v of plan.meshes) {
      const m = data.variants[v];
      let bark = barks.get(m.barkIndex);
      if (!bark) {
        const levels = boxMipChain(data.bark[m.barkIndex].data, data.bark[m.barkIndex].size);
        bark = dataTexture(levels, RedFormat, RepeatWrapping);
        barks.set(m.barkIndex, bark);
        textures.push(bark);
        textureBytes += bytesOf(levels, 1);
      }
      const material = createTreeMeshMaterial(uniforms, { needleMask, bark }, { centreY: m.sphereCentreY, radius: m.sphereRadius }, hook);
      meshes.set(v, { geometry: treeMeshGeometry(m), material, triangles: m.index.length / 3 });
    }
  }

  const levels = buildAtlasLevels(images, plan.atlasLevel);
  const atlasA = dataTexture(levels.map((l) => ({ data: l.a, width: l.width, height: l.height })), RGBAFormat, ClampToEdgeWrapping);
  const atlasB = dataTexture(levels.map((l) => ({ data: l.b!, width: l.width, height: l.height })), RedFormat, ClampToEdgeWrapping);
  textures.push(atlasA, atlasB);
  textureBytes += bytesOf(levels, 5);
  const atlas = {
    a: atlasA, b: atlasB,
    spheres: plan.impostors.map((v) => ({ centreY: data.variants[v].sphereCentreY, radius: data.variants[v].sphereRadius })),
  };
  const impostor = {
    geometry: impostorGeometry(plan.impostors.map((v) => data.variants[v])),
    material: createTreeImpostorMaterial(uniforms, atlas, hook),
    depthMaterial: createTreeImpostorDepthMaterial(atlas, hook),
  };

  return {
    plan,
    uniforms,
    models: data.variants,
    meshes,
    impostor,
    textureBytes,
    stripOf: (variant) => plan.impostors.indexOf(variant),
    createImpostors(capacity) {
      const m = new InstancedMesh(withInstances(impostor.geometry, capacity), impostor.material, capacity);
      m.customDepthMaterial = impostor.depthMaterial;
      m.castShadow = true;
      m.receiveShadow = true;
      m.instanceMatrix.setUsage(DynamicDrawUsage);
      return m;
    },
    createMeshes(variant, capacity) {
      const set = meshes.get(variant);
      if (!set) throw new Error(`no mesh for variant ${variant} in this plan`);
      const m = new InstancedMesh(withInstances(set.geometry, capacity), set.material, capacity);
      m.castShadow = false;
      m.receiveShadow = true;
      m.instanceMatrix.setUsage(DynamicDrawUsage);
      return m;
    },
    dispose() {
      for (const t of textures) t.dispose();
      for (const s of meshes.values()) { s.geometry.dispose(); s.material.dispose(); }
      impostor.geometry.dispose();
      impostor.material.dispose();
      impostor.depthMaterial.dispose();
    },
  };
}
