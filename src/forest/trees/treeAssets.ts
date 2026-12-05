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
 *
 * Loading: fetching, decoding and building the mip levels run in a Worker (treeWorker.ts); the main thread only wraps
 * the result in three.js objects. The forest must not wait for it: draw the map, and the forest as it is drawn
 * without these trees, until the promise resolves. The textures reach the GPU the first time a tree is drawn, all at
 * once, or before that a slice at a time with upload() (once a frame until it returns true). Then compile the
 * materials one InstancedMesh a frame with renderer.compileAsync(mesh, camera, scene), the mesh not yet in the scene,
 * and add it when the promise resolves. Building the impostor program is
 * the largest piece (about 47 ms of main thread at 4x CPU throttling); where the browser compiles in parallel
 * (KHR_parallel_shader_compile) the first frame with trees does not wait for the driver either. The shadow pass builds its program on the first shadow frame.
 *
 * Failure: the promise rejects with a TreeAssetError whose `asset` names the file that failed (a fetch, decode or
 * parse) and `reason` says why. Nothing is half built. The map must still draw: the forest keeps drawing without
 * these trees, so the far forest tint of the terrain stands in for them, and it may log the error; there is no retry.
 *
 * Draw calls: one createImpostors() InstancedMesh for all trees in view (every variant, every tile: the atlas holds all
 * variants, treeInstance.x picks one), drawn once in the view and once in the shadow map, plus one createMeshes()
 * InstancedMesh per mesh variant. Per-tile meshes would multiply those calls by the tiles in view.
 *
 * Ownership: the geometries createImpostors and createMeshes return share their vertex and index buffers with
 * `impostor.geometry` and `meshes` (only treeInstance is their own). Dispose of such a geometry only together with
 * dispose(), which frees the shared ones, the materials and the textures; to drop one InstancedMesh early, remove it
 * from the scene and drop its own treeInstance attribute (geometry.deleteAttribute('treeInstance')), not the geometry.
 */
import {
  BufferAttribute, BufferGeometry, ClampToEdgeWrapping, DataTexture, InstancedBufferAttribute, InstancedMesh, LinearFilter,
  LinearMipmapLinearFilter, NoColorSpace, RedFormat, RepeatWrapping, RGBAFormat, RGFormat, Sphere, Box3, Vector3, DynamicDrawUsage,
  type MeshDepthMaterial, type MeshStandardMaterial, type WebGLRenderer,
} from 'three';
import type { TreeMeshVariant } from './meshData';
import {
  loadTreeAssetData, TreeAssetError, type DecodeImage, type FetchBytes, type TextureLevel, type TreeAssetData,
  type TreeAssetRequest,
} from './treeAssetData';
import { type TreePlan } from './textureMemory';
import {
  createTreeImpostorDepthMaterial, createTreeImpostorMaterial, createTreeMeshMaterial, createTreeUniforms, FRAME_CONTENT,
  type TreeShaderHook, type TreeUniforms,
} from './treeMaterials';
import { TREE_VARIANTS } from './variants';

export { buildAtlasLevels, loadTreeMeshData, TreeAssetError } from './treeAssetData';

export const MESHES_URL = new URL('./assets/treeMeshes.zl', import.meta.url).href;
/** Per variant: the atlas's images (frame-space normal and snow catch; coverage, brightness and needle-ness; depth). */
const ATLAS_URLS: Record<string, [string, string, string]> = {
  Pine_5: [new URL('./assets/impostor-Pine_5-a.png', import.meta.url).href, new URL('./assets/impostor-Pine_5-b.png', import.meta.url).href,
    new URL('./assets/impostor-Pine_5-d.png', import.meta.url).href],
  Pine_4: [new URL('./assets/impostor-Pine_4-a.png', import.meta.url).href, new URL('./assets/impostor-Pine_4-b.png', import.meta.url).href,
    new URL('./assets/impostor-Pine_4-d.png', import.meta.url).href],
  Pine_1: [new URL('./assets/impostor-Pine_1-a.png', import.meta.url).href, new URL('./assets/impostor-Pine_1-b.png', import.meta.url).href,
    new URL('./assets/impostor-Pine_1-d.png', import.meta.url).href],
  DeadTree_1: [new URL('./assets/impostor-DeadTree_1-a.png', import.meta.url).href, new URL('./assets/impostor-DeadTree_1-b.png', import.meta.url).href,
    new URL('./assets/impostor-DeadTree_1-d.png', import.meta.url).href],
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
  /**
   * Sends the textures to the GPU a slice at a time: each call copies bands of rows for about `budgetMs` (default
   * UPLOAD_BUDGET_MS) and returns true once everything is there. Call it once a frame until it does, and draw no tree
   * before that (a texture is allocated by the first call that reaches it, so a tree drawn early would show missing
   * rows). Optional: without it, the first frame that draws a tree uploads all textures at once (about 31 MB at high).
   */
  upload(renderer: WebGLRenderer, budgetMs?: number): boolean;
  dispose(): void;
}

export interface TreeAssetOptions {
  hook?: TreeShaderHook;
  /** Bytes of a URL (default fetch). Given this or decodeImage, the loading runs on the calling thread. */
  fetchBytes?: FetchBytes;
  /** An RGB(A) image's pixels, RGBA8, uncorrected (default: the browser's decoder). */
  decodeImage?: DecodeImage;
  /** Load in a Worker (default: when Worker exists and neither fetchBytes nor decodeImage is given). */
  worker?: boolean;
}

/** The request for a plan. */
export function treeAssetRequest(plan: TreePlan): TreeAssetRequest {
  return {
    meshesUrl: MESHES_URL,
    atlasUrls: plan.impostors.map((v) => ATLAS_URLS[TREE_VARIANTS[v].name]),
    atlasLevel: plan.atlasLevel,
    barks: [...new Set(plan.meshes.map((v) => TREE_VARIANTS[v].bark))],
  };
}

function loadInWorker(req: TreeAssetRequest): Promise<TreeAssetData> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./treeWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ ok: true; data: TreeAssetData } | { ok: false; asset: string; reason: string }>) => {
      worker.terminate();
      if (e.data.ok) resolve(e.data.data); else reject(new TreeAssetError(e.data.asset, e.data.reason));
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new TreeAssetError('treeWorker.ts', e.message || 'the worker failed to start'));
    };
    worker.postMessage(req);
  });
}

/** Main-thread time upload() spends per call, by default. */
export const UPLOAD_BUDGET_MS = 4;
/** Bytes copied per texSubImage2D call: small enough that one slice never takes long, even on a slow phone. */
const UPLOAD_SLICE_BYTES = 256 * 1024;

/** A level's bands of rows, each at most UPLOAD_SLICE_BYTES (or one row, if a row is larger), covering every row once. */
export function uploadBands(width: number, height: number, texelBytes: number, sliceBytes = UPLOAD_SLICE_BYTES): { y: number; rows: number }[] {
  const per = Math.max(1, Math.floor(sliceBytes / (width * texelBytes)));
  const out: { y: number; rows: number }[] = [];
  for (let y = 0; y < height; y += per) out.push({ y, rows: Math.min(per, height - y) });
  return out;
}

/** The steps that upload textures a slice at a time: allocate each, then fill its levels in bands of rows. */
function uploadSteps(textures: DataTexture[]): ((renderer: WebGLRenderer) => void)[] {
  const steps: ((renderer: WebGLRenderer) => void)[] = [];
  for (const t of textures) {
    // Allocate the storage for every level and set the sampler, with no data (three skips the copy while dataReady is
    // false, and counts the texture as uploaded, so it does not upload it again on the first draw).
    steps.push((renderer) => {
      t.source.dataReady = false;
      renderer.initTexture(t);
      t.source.dataReady = true;
    });
    const texel = t.format === RGBAFormat ? 4 : t.format === RGFormat ? 2 : 1;
    (t.mipmaps as unknown as TextureLevel[]).forEach((l, level) => {
      for (const { y, rows: n } of uploadBands(l.width, l.height, texel)) {
        steps.push((renderer) => {
          const gl = renderer.getContext() as WebGL2RenderingContext;
          const state = renderer.state;
          const glFormat = t.format === RGBAFormat ? gl.RGBA : t.format === RGFormat ? gl.RG : gl.RED;
          state.bindTexture(gl.TEXTURE_2D, (renderer.properties.get(t) as { __webglTexture: WebGLTexture }).__webglTexture);
          state.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
          state.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          state.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
          state.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
          state.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
          state.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
          gl.texSubImage2D(gl.TEXTURE_2D, level, 0, y, l.width, n, glFormat, gl.UNSIGNED_BYTE,
            l.data.subarray(y * l.width * texel, (y + n) * l.width * texel));
        });
      }
    });
  }
  return steps;
}

function dataTexture(levels: TextureLevel[], format: typeof RGBAFormat | typeof RGFormat | typeof RedFormat,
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
  const req = treeAssetRequest(plan);
  const useWorker = opts.worker ?? (typeof Worker !== 'undefined' && !opts.fetchBytes && !opts.decodeImage);
  const data = useWorker ? await loadInWorker(req) : await loadTreeAssetData(req, opts.fetchBytes, opts.decodeImage);
  data.meshes.variants.forEach((m, i) => {
    if (m.name !== TREE_VARIANTS[i].name) throw new TreeAssetError(req.meshesUrl, `variant ${i} is ${m.name}, expected ${TREE_VARIANTS[i].name}`);
  });
  const uniforms = createTreeUniforms();
  const hook = opts.hook;
  const textures: DataTexture[] = [];
  const bytesOf = (levels: TextureLevel[], texel: number) => levels.reduce((s, l) => s + l.width * l.height * texel, 0);
  let textureBytes = 0;

  // Mesh textures, only if the plan draws meshes.
  const meshes = new Map<number, TreeMeshSet>();
  if (plan.meshes.length > 0 && data.needleMask) {
    const needleMask = dataTexture(data.needleMask, RedFormat, ClampToEdgeWrapping);
    textures.push(needleMask);
    textureBytes += bytesOf(data.needleMask, 1);
    const barks = new Map<number, DataTexture>();
    for (const v of plan.meshes) {
      const m = data.meshes.variants[v];
      let bark = barks.get(m.barkIndex);
      if (!bark) {
        const levels = data.barks[m.barkIndex];
        bark = dataTexture(levels, RedFormat, RepeatWrapping);
        barks.set(m.barkIndex, bark);
        textures.push(bark);
        textureBytes += bytesOf(levels, 1);
      }
      const material = createTreeMeshMaterial(uniforms, { needleMask, bark }, { centreY: m.sphereCentreY, radius: m.sphereRadius }, hook);
      meshes.set(v, { geometry: treeMeshGeometry(m), material, triangles: m.index.length / 3 });
    }
  }

  const atlasA = dataTexture(data.atlas.a, RGBAFormat, ClampToEdgeWrapping);
  const atlasB = dataTexture(data.atlas.b, RedFormat, ClampToEdgeWrapping);
  const atlasC = dataTexture(data.atlas.c, RGFormat, ClampToEdgeWrapping);
  // Largest first, so upload() sends the atlas before the mesh textures.
  textures.unshift(atlasA, atlasB, atlasC);
  textureBytes += bytesOf(data.atlas.a, 4) + bytesOf(data.atlas.b, 1) + bytesOf(data.atlas.c, 2);
  const atlas = {
    a: atlasA, b: atlasB, c: atlasC,
    spheres: plan.impostors.map((v) => ({ centreY: data.meshes.variants[v].sphereCentreY, radius: data.meshes.variants[v].sphereRadius })),
    walk: plan.impostors.map((v) => TREE_VARIANTS[v].kind === 'spruce'),
  };
  const impostor = {
    geometry: impostorGeometry(plan.impostors.map((v) => data.meshes.variants[v])),
    material: createTreeImpostorMaterial(uniforms, atlas, hook),
    depthMaterial: createTreeImpostorDepthMaterial(atlas, hook),
  };
  const steps = uploadSteps(textures);
  let uploaded = 0;

  return {
    plan,
    uniforms,
    models: data.meshes.variants,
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
    upload(renderer, budgetMs = UPLOAD_BUDGET_MS) {
      const start = performance.now();
      while (uploaded < steps.length) {
        steps[uploaded++](renderer);
        if (performance.now() - start >= budgetMs) break;
      }
      return uploaded >= steps.length;
    },
    dispose() {
      uploaded = steps.length;
      for (const t of textures) t.dispose();
      for (const s of meshes.values()) { s.geometry.dispose(); s.material.dispose(); }
      impostor.geometry.dispose();
      impostor.material.dispose();
      impostor.depthMaterial.dispose();
    },
  };
}
