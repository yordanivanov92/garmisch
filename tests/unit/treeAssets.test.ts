import { readFileSync } from 'node:fs';
import { PerspectiveCamera, Scene, type InstancedMesh, type Material, type WebGLRenderer } from 'three';
import { describe, expect, it } from 'vitest';
import { ATLAS_SIDE_PX, treeTextureBytes, type TreePlan } from '../../src/forest/trees/textureMemory';
import { COMPILE_ASSET, loadTreeAssets, TreeAssetError, type TreeAssets } from '../../src/forest/trees/treeAssets';

const bytes = readFileSync(new URL('../../src/forest/trees/assets/treeMeshes.zl', import.meta.url));
const fetchBytes = async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
const decodeImage = async (url: string) => {
  const side = url.endsWith('-d.png') ? ATLAS_SIDE_PX / 2 : ATLAS_SIDE_PX;
  return { width: side, height: side, data: new Uint8Array(side * side * 4) };
};
// A small plan with every kind of set: one spruce and the bare tree, a spruce mesh, the pruned mesh, near cards.
const plan: TreePlan = { impostors: [0, 3], atlasLevel: 1, meshes: [0], meshTriangles: 10_000, middle: { variant: 4, cap: 10 }, nearCards: true, nearCap: 10 };

/** A renderer that records what the trees ask of it. */
function mockRenderer() {
  const log = { init: 0, sub: 0, compiled: [] as InstancedMesh[][] };
  let finish: () => void = () => {};
  let fail: (e: Error) => void = () => {};
  const gl = { TEXTURE_2D: 1, RGBA: 2, RG: 3, RED: 4, UNSIGNED_BYTE: 5, texSubImage2D: () => { log.sub++; } };
  const renderer = {
    initTexture: () => { log.init++; },
    getContext: () => gl,
    state: { bindTexture() {}, pixelStorei() {} },
    properties: { get: () => ({ __webglTexture: {} }) },
    compileAsync: (group: { children: InstancedMesh[] }) => {
      log.compiled.push([...group.children]);
      return new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    },
  } as unknown as WebGLRenderer;
  return { renderer, log, finishCompile: () => finish(), failCompile: (e: Error) => fail(e) };
}

const materialsOf = (t: TreeAssets): Material[] =>
  [t.impostor.material, t.impostor.nearMaterial!, ...[...t.meshes.values()].map((m) => m.material)];

describe('tree assets', () => {
  it('draws nothing until the textures are up, every program compiled and the shadow program built', async () => {
    const trees = await loadTreeAssets(plan, { fetchBytes, decodeImage, worker: false });
    const far = trees.createImpostors(4);
    const near = trees.createNearImpostors(4);
    const middle = trees.createMeshes(4, 4);
    const spruce = trees.createMeshes(0, 4);
    for (const m of [far, near, middle, spruce]) expect((m.material as Material).visible).toBe(false);
    expect(trees.ready).toBe(false);

    const { renderer, log, finishCompile } = mockRenderer();
    const scene = new Scene();
    const camera = new PerspectiveCamera();
    // Upload: a step a call (budget 0), materials invisible the whole time.
    let calls = 0;
    while (log.compiled.length === 0) {
      expect(trees.prepare(renderer, scene, camera, 0)).toBe(false);
      for (const m of materialsOf(trees)) expect(m.visible).toBe(false);
      if (++calls > 10_000) throw new Error('upload never finished');
    }
    // Every texture was allocated and filled before compiling: 3 atlas textures, the needle mask, two barks.
    expect(log.init).toBe(6);
    expect(log.sub).toBeGreaterThan(6);
    const sub = log.sub;
    // One compile for everything: the far, near, spruce-mesh and pruned-mesh programs, and the shadow caster.
    expect(log.compiled).toHaveLength(1);
    const dummies = log.compiled[0];
    expect(dummies.map((d) => (d.material as Material).type)).toEqual(
      ['MeshBasicMaterial', 'MeshStandardMaterial', 'MeshStandardMaterial', 'MeshStandardMaterial', 'MeshStandardMaterial']);
    expect(dummies.filter((d) => d.castShadow).every((d) => d.customDepthMaterial === trees.impostor.depthMaterial)).toBe(true);
    // Each with the forest's attributes, so the programs are the ones it draws with.
    for (const d of dummies) {
      expect(d.instanceColor).not.toBeNull();
      expect(d.geometry.getAttribute('treeInstance').itemSize).toBe(3);
    }
    // Waiting for the compile: still nothing.
    expect(trees.prepare(renderer, scene, camera, 0)).toBe(false);
    finishCompile();
    await new Promise((r) => setTimeout(r, 0));
    // The shadow frame: the hidden caster is in the scene, the trees still invisible.
    expect(trees.prepare(renderer, scene, camera, 0)).toBe(false);
    const caster = dummies[0];
    // Its view material hands the shadow pass the far cards' alpha test and culling, so the program built is theirs.
    for (const k of ['side', 'shadowSide', 'alphaToCoverage', 'alphaTest'] as const) {
      expect((caster.material as Material)[k]).toBe(trees.impostor.material[k]);
    }
    expect(caster.parent).toBe(scene);
    expect(caster.castShadow).toBe(true);
    expect(caster.frustumCulled).toBe(false);
    for (const m of materialsOf(trees)) expect(m.visible).toBe(false);
    // Then the trees.
    expect(trees.prepare(renderer, scene, camera, 0)).toBe(true);
    expect(caster.parent).toBeNull();
    for (const m of materialsOf(trees)) expect(m.visible).toBe(true);
    expect(trees.ready).toBe(true);
    expect(log.sub).toBe(sub);
    trees.dispose();
  }, 120_000);

  it('throws a TreeAssetError from prepare() if the programs fail to compile, and never draws', async () => {
    const trees = await loadTreeAssets(plan, { fetchBytes, decodeImage, worker: false });
    const { renderer, log, failCompile } = mockRenderer();
    const scene = new Scene();
    const camera = new PerspectiveCamera();
    while (log.compiled.length === 0) trees.prepare(renderer, scene, camera, 1000);
    expect(trees.prepare(renderer, scene, camera)).toBe(false);
    failCompile(new Error('link failed'));
    await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 2; i++) {
      let thrown: unknown = null;
      try { trees.prepare(renderer, scene, camera); } catch (e) { thrown = e; }
      expect(thrown).toBeInstanceOf(TreeAssetError);
      expect((thrown as TreeAssetError).asset).toBe(COMPILE_ASSET);
      expect((thrown as TreeAssetError).reason).toBe('link failed');
    }
    expect(trees.ready).toBe(false);
    for (const m of materialsOf(trees)) expect(m.visible).toBe(false);
    // The fallback: dispose of the assets (the forest draws on without them).
    trees.dispose();
  }, 120_000);

  it('casts every tree\'s shadow from the far set only; the near set and the meshes are view only', async () => {
    const trees = await loadTreeAssets(plan, { fetchBytes, decodeImage, worker: false });
    const far = trees.createImpostors(2);
    // The bare tree's strip at the half-size level keeps its frames of FRAME_PX / 2 (8 x 8, as high as a spruce's).
    expect(trees.textureBytes).toBe(treeTextureBytes(plan));
    expect(far.castShadow).toBe(true);
    expect(far.customDepthMaterial).toBe(trees.impostor.depthMaterial);
    for (const m of [trees.createNearImpostors(2), trees.createMeshes(0, 2), trees.createMeshes(4, 2)]) {
      expect(m.castShadow).toBe(false);
      expect(m.receiveShadow).toBe(true);
    }
    const low = await loadTreeAssets({ ...plan, nearCards: false }, { fetchBytes, decodeImage, worker: false });
    expect(() => low.createNearImpostors(2)).toThrow(/no near cards/);
    trees.dispose();
    low.dispose();
  }, 120_000);
});
