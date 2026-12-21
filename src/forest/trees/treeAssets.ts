/**
 * Loads the tree assets a quality's plan needs (textureMemory.ts TREE_PLANS) and builds what the forest draws with:
 * per mesh variant (the bare tree's pruned middle level included) an indexed geometry and its material, and one card
 * geometry with the far, near and shadow materials for every variant in the atlas. Everything ships with the app
 * (assets/, bundled by Vite): no network.
 *
 *   const trees = await loadTreeAssets(TREE_PLANS[quality], { hook });
 *   const far = trees.createImpostors(capacity);            // every tree drawn: its shadow, and its far card's view
 *   const near = trees.createNearImpostors(capacity);       // the largest cards on screen (high, medium), view only
 *   const meshes = trees.createMeshes(variant, capacity);   // the largest trees on screen, view only
 *   // each frame, before rendering, until it returns true (then add the InstancedMeshes, if not done already):
 *   trees.prepare(renderer, scene, camera);
 *   trees.uniforms.uTreeSnow.value = 0.5;
 *
 * Per instance, every kind takes instanceMatrix (position of the trunk base, yaw, height; girth as x/z scale),
 * instanceColor (the forest's rank, shade, fade offset; created with shade 1) and treeInstance = (atlas strip of the
 * variant, lo, hi): the dither window it draws in (levels.ts planTreeLevels and treeLevels work the windows out from
 * the trees' sizes on screen; treeMaterials.ts says how they cross-fade). How a tree moves between the sets:
 * - The far set holds every tree drawn, whatever its size, and casts its shadow. Its window is the far card's share of
 *   the tree's view: empty while the tree is drawn by anything else, and then it draws nothing in the view.
 * - A tree whose levels give the near card, the pruned mesh or the mesh a window is also an instance of that set,
 *   with that window. A tree crossing a boundary is in both sets for the width of the band, each with its share of
 *   [0, 1), so it cross-fades and never pops; outside the bands it is in one set besides the far one.
 * - So Task 6 keeps one far and one near InstancedMesh for all tiles, plus one per mesh variant, and refills them as
 *   trees cross the bands. Their capacities: the far set every tree drawn (treeCap), the others their caps (a full
 *   mesh: the plan's meshTriangles plus plan.middle.cap x 699, over the variant's triangles; plan.middle.cap;
 *   plan.nearCap).
 * Binding on Task 6, which sorts the trees into these sets: it takes every tree's windows from levels.ts
 * planTreeLevels (each frame, or each time it refills, with the trees in view, the last state and middleMinPx =
 * treeMiddleMinPx of the camera's pitch), and from nowhere else. That is what keeps the caps (the most near cards, pruned meshes and mesh triangles drawn) and gives their
 * slots to the trees largest on screen first: the pruned meshes to the largest bare trees, so only the smallest go to
 * their cards early; the near cards to the largest cards. It pools the pruned mesh's triangles with the full meshes'
 * (the slots no bare tree holds go to the spruces), and holds its boundaries against counts that hover, so no tree
 * flickers between two sets.
 *
 * Loading: fetching, decoding and building the mip levels run in a Worker (treeWorker.ts); the main thread only wraps
 * the result in three.js objects. The forest must not wait for it: draw the map, and the forest as it is drawn
 * without these trees, until the promise resolves. Then prepare() takes it the rest of the way, a little each frame:
 * it sends the textures to the GPU a slice at a time (upload, UPLOAD_BUDGET_MS a frame), then compiles every view
 * program with renderer.compileAsync (parallel where the browser has KHR_parallel_shader_compile), then draws one
 * frame with a single hidden card in the shadow map, so the shadow pass's program is built before any tree casts. Until
 * then every material stays invisible (three draws nothing with it, view or shadow), so a tree added early is never
 * drawn with textures half sent; prepare() returns true once trees draw.
 *
 * Failure: the promise rejects with a TreeAssetError whose `asset` names the file that failed (a fetch, decode or
 * parse) and `reason` says why. Nothing is half built. Should the programs then fail to compile, prepare() throws a
 * TreeAssetError whose `asset` is COMPILE_ASSET; dispose() of the assets then. Either way the map must still draw: the
 * forest keeps drawing without these trees, so the far forest tint of the terrain stands in for them, and it may log
 * the error; there is no retry.
 *
 * Draw calls: the far set (every variant, every tile: the atlas holds all variants, treeInstance.x picks one), drawn
 * once in the view and once in the shadow map; the near set, in the view (high and medium); one InstancedMesh per mesh
 * variant and one for the middle level, in the view. Per-tile meshes would multiply those calls by the tiles in view.
 *
 * Ownership: the geometries the create functions return share their vertex and index buffers with
 * `impostor.geometry` and `meshes` (only treeInstance and instanceColor are their own). Dispose of such a geometry
 * only together with dispose(), which frees the shared ones, the materials and the textures; to drop one InstancedMesh
 * early, remove it from the scene and drop its own treeInstance attribute (geometry.deleteAttribute('treeInstance')),
 * not the geometry.
 */
import {
  BufferAttribute, BufferGeometry, ClampToEdgeWrapping, DataTexture, InstancedBufferAttribute, InstancedMesh, LinearFilter,
  LinearMipmapLinearFilter, NoColorSpace, RedFormat, RepeatWrapping, RGBAFormat, RGFormat, Sphere, Box3, Vector3, DynamicDrawUsage,
  Group, Matrix4, MeshBasicMaterial, WebGLRenderTarget, type Camera, type Material, type MeshDepthMaterial, type MeshStandardMaterial, type Scene,
  type WebGLRenderer,
} from 'three';
import type { TreeMeshVariant } from './meshData';
import {
  loadTreeAssetData, TreeAssetError, type DecodeImage, type FetchBytes, type TextureLevel, type TreeAssetData,
  type TreeAssetRequest,
} from './treeAssetData';
import { atlasLayout, halfStrip, meshVariants, type TreePlan } from './textureMemory';
import {
  createTreeImpostorDepthMaterial, createTreeImpostorMaterial, createTreeMeshMaterial, createTreeUniforms, FRAME_CONTENT,
  TREE_ALPHA_CUT, TREE_BARE_COVER_GAIN, TREE_CARD_SLIDE, type TreeShaderHook, type TreeUniforms,
} from './treeMaterials';
import { TREE_VARIANTS } from './variants';
import { addSkyStandIns } from '../../live/skySwitch';
import { compileInto, compileMesh, compileOffFrame } from '../../programs';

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
  /** Meshes of the plan's mesh variants and its middle level, by variant index. */
  meshes: ReadonlyMap<number, TreeMeshSet>;
  impostor: {
    geometry: BufferGeometry; material: MeshStandardMaterial; nearMaterial: MeshStandardMaterial | null; depthMaterial: MeshDepthMaterial;
  };
  /** The atlas strip a variant's impostor is in, or -1 if the plan has none for it. */
  stripOf(variant: number): number;
  /** The far set: an InstancedMesh of cards for every tree drawn; casts shadows, receives them. */
  createImpostors(capacity: number): InstancedMesh;
  /** The near set (only if plan.nearCards): cards that follow each frame to its depth and write it; view only. */
  createNearImpostors(capacity: number): InstancedMesh;
  /** An InstancedMesh of a variant's mesh (or the middle level's): receives shadows, casts none (its far card does). */
  createMeshes(variant: number, capacity: number): InstancedMesh;
  /** GPU bytes of the textures uploaded. */
  textureBytes: number;
  /**
   * Gets the trees ready to draw, a step a frame: call it once a frame before rendering until it returns true (see
   * the header). `scene` and `camera` are the ones the trees are drawn with (their lights and fog decide the programs).
   * Every material stays invisible until it returns true. Throws a TreeAssetError (asset COMPILE_ASSET) once the
   * programs have failed to compile, on every call from then on; the materials then never draw.
   */
  prepare(renderer: WebGLRenderer, scene: Scene, camera: Camera, budgetMs?: number, target?: WebGLRenderTarget | null): boolean;
  /** Whether prepare() has finished: the materials draw. */
  readonly ready: boolean;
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
    atlasHalf: plan.impostors.map((v) => halfStrip(v, plan.atlasLevel)),
    // The strips read on the plane (the bare tree's): its cards' coverage is raised by TREE_BARE_COVER_GAIN.
    atlasSpeckCut: plan.impostors.map((v) => (TREE_VARIANTS[v].kind === 'bare' ? TREE_ALPHA_CUT / TREE_BARE_COVER_GAIN : null)),
    atlasLevel: plan.atlasLevel,
    barks: [...new Set(meshVariants(plan).map((v) => TREE_VARIANTS[v].bark))],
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

/** The `asset` of the TreeAssetError prepare() throws when the trees' programs fail to compile. */
export const COMPILE_ASSET = 'tree shader programs';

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
  // A corner slides along its view ray onto the proxy plane by up to TREE_CARD_SLIDE[1] times its distance from the
  // camera: that far from the camera, it may reach that much further from the tree (bounds only need to hold it).
  const reach = Math.max(...models.map((m) => (Math.SQRT2 * m.sphereRadius) / FRAME_CONTENT + Math.abs(m.sphereCentreY - 0.5))) * TREE_CARD_SLIDE[1] * 2;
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
  g.setAttribute('treeInstance', new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage));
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
  if (meshVariants(plan).length > 0 && data.needleMask) {
    const needleMask = dataTexture(data.needleMask, RedFormat, ClampToEdgeWrapping);
    textures.push(needleMask);
    textureBytes += bytesOf(data.needleMask, 1);
    const barks = new Map<number, DataTexture>();
    for (const v of meshVariants(plan)) {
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
  const atlasB = dataTexture(data.atlas.b, RGFormat, ClampToEdgeWrapping);
  const atlasC = dataTexture(data.atlas.c, RedFormat, ClampToEdgeWrapping);
  // Largest first, so upload() sends the atlas before the mesh textures.
  textures.unshift(atlasA, atlasB, atlasC);
  textureBytes += bytesOf(data.atlas.a, 4) + bytesOf(data.atlas.b, 2) + bytesOf(data.atlas.c, 1);
  const atlas = {
    a: atlasA, b: atlasB, c: atlasC,
    spheres: plan.impostors.map((v) => ({ centreY: data.meshes.variants[v].sphereCentreY, radius: data.meshes.variants[v].sphereRadius })),
    layout: atlasLayout(plan.impostors, plan.atlasLevel),
    walk: plan.impostors.map((v) => TREE_VARIANTS[v].kind === 'spruce'),
  };
  const impostor = {
    geometry: impostorGeometry(plan.impostors.map((v) => data.meshes.variants[v])),
    material: createTreeImpostorMaterial(uniforms, atlas, hook),
    nearMaterial: plan.nearCards ? createTreeImpostorMaterial(uniforms, atlas, hook, true) : null,
    depthMaterial: createTreeImpostorDepthMaterial(atlas, hook),
  };
  const steps = uploadSteps(textures);
  let uploaded = 0;
  // The gate: nothing draws until prepare() has finished.
  const materials: Material[] = [impostor.material, ...(impostor.nearMaterial ? [impostor.nearMaterial] : []), ...[...meshes.values()].map((m) => m.material)];
  for (const m of materials) m.visible = false;
  const upload = (renderer: WebGLRenderer, budgetMs: number) => {
    const start = performance.now();
    while (uploaded < steps.length) {
      steps[uploaded++](renderer);
      if (performance.now() - start >= budgetMs) break;
    }
    return uploaded >= steps.length;
  };
  const instanced = (geometry: BufferGeometry, material: MeshStandardMaterial, capacity: number, shadow: boolean): InstancedMesh => {
    // (Made empty and given its buffers: three would write an identity matrix into every instance, a long task for a
    // large buffer; the forest writes each instance before it is drawn.)
    const m = new InstancedMesh(withInstances(geometry, capacity), material, 0);
    m.instanceMatrix = new InstancedBufferAttribute(new Float32Array(capacity * 16), 16).setUsage(DynamicDrawUsage);
    m.count = capacity;
    if (shadow) m.customDepthMaterial = impostor.depthMaterial;
    m.castShadow = shadow;
    m.receiveShadow = true;
    // The forest's instanceColor (rank, shade, seat), present from the start so the programs prepare() builds are the
    // ones the forest draws with; shade 1.
    const colour = new Float32Array(capacity * 3);
    for (let i = 1; i < colour.length; i += 3) colour[i] = 1;
    m.instanceColor = new InstancedBufferAttribute(colour, 3).setUsage(DynamicDrawUsage);
    return m;
  };
  // What prepare() compiles: one instance of each set and mesh, the trees' shadow caster among them (its view material
  // draws nothing, so the frame that builds the shadow program shows no tree), all with empty windows.
  const dummies = new Group();
  const shadowCaster = instanced(impostor.geometry, impostor.material, 1, true);
  // The shadow pass takes its depth material's alpha test and culling from the view material: the far cards'.
  shadowCaster.material = new MeshBasicMaterial({
    colorWrite: false, depthWrite: false, side: impostor.material.side, shadowSide: impostor.material.shadowSide,
    alphaToCoverage: impostor.material.alphaToCoverage, alphaTest: impostor.material.alphaTest,
  });
  shadowCaster.frustumCulled = false;
  // Far below anything: outside every view and shadow camera, so it is clipped whole.
  shadowCaster.setMatrixAt(0, new Matrix4().makeTranslation(0, -1e6, 0));
  let stage: 'upload' | 'compile' | 'compiling' | 'shadow' | 'ready' | 'failed' = 'upload';
  let failure: TreeAssetError | null = null;
  let leaveStandIns: (() => void) | null = null;

  return {
    plan,
    uniforms,
    models: data.meshes.variants,
    meshes,
    impostor,
    textureBytes,
    stripOf: (variant) => plan.impostors.indexOf(variant),
    get ready() { return stage === 'ready'; },
    createImpostors: (capacity) => instanced(impostor.geometry, impostor.material, capacity, true),
    createNearImpostors(capacity) {
      if (!impostor.nearMaterial) throw new Error('this plan has no near cards');
      return instanced(impostor.geometry, impostor.nearMaterial, capacity, false);
    },
    createMeshes(variant, capacity) {
      const set = meshes.get(variant);
      if (!set) throw new Error(`no mesh for variant ${variant} in this plan`);
      return instanced(set.geometry, set.material, capacity, false);
    },
    prepare(renderer, scene, camera, budgetMs = UPLOAD_BUDGET_MS, target = null) {
      switch (stage) {
        case 'upload':
          if (upload(renderer, budgetMs)) stage = 'compile';
          return false;
        case 'compile': {
          dummies.add(shadowCaster, instanced(impostor.geometry, impostor.material, 1, true));
          if (impostor.nearMaterial) dummies.add(instanced(impostor.geometry, impostor.nearMaterial, 1, false));
          for (const s of meshes.values()) dummies.add(instanced(s.geometry, s.material, 1, false));
          // The live sky's switch compiles the trees' programs through them too: the scene may hold no trees then.
          leaveStandIns = addSkyStandIns(dummies);
          stage = 'compiling';
          // Off the frame, in a task of its own (programs.ts compileOffFrame): the view programs into the target the scene
          // is drawn into, the shadow program as the shadow pass takes it, and each waited for (its first use, or ready
          // with KHR_parallel_shader_compile), so no frame waits for one: not at the start, nor after a quality change.
          setTimeout(() => {
            if (stage !== 'compiling') return;
            const shadowTarget = new WebGLRenderTarget(1, 1);
            compileOffFrame(renderer, () => {
              compileInto(renderer, dummies, camera, scene, target);
              compileMesh(renderer, shadowCaster, camera, scene, target, shadowTarget, 'caster');
            }, () => {
              shadowTarget.dispose();
              if (stage === 'compiling') stage = 'shadow';
            }, (e) => {
              // Dropped meanwhile; or the context is lost: the frames after its restore make them.
              if (stage !== 'shadow' || renderer.getContext().isContextLost()) return;
              failure = new TreeAssetError(COMPILE_ASSET, e instanceof Error ? e.message : String(e));
              stage = 'failed';
            });
          }, 0);
          return false;
        }
        case 'compiling':
          return false;
        case 'shadow':
          // This frame draws the hidden caster into the shadow map, which builds the shadow program; the next one the trees.
          if (shadowCaster.parent !== scene) { scene.add(shadowCaster); return false; }
          scene.remove(shadowCaster);
          for (const m of materials) m.visible = true;
          stage = 'ready';
          return true;
        case 'ready':
          return true;
        case 'failed':
          throw failure!;
      }
    },
    dispose() {
      leaveStandIns?.();
      uploaded = steps.length;
      stage = 'ready';
      shadowCaster.removeFromParent();
      (shadowCaster.material as Material).dispose();
      for (const d of dummies.children) (d as InstancedMesh).geometry.deleteAttribute('treeInstance');
      for (const t of textures) t.dispose();
      for (const s of meshes.values()) { s.geometry.dispose(); s.material.dispose(); }
      impostor.geometry.dispose();
      impostor.material.dispose();
      impostor.nearMaterial?.dispose();
      impostor.depthMaterial.dispose();
    },
  };
}
