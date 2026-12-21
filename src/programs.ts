/**
 * Programs made off the frame loop, so that no frame waits for them: the live sky's include when a sky first comes
 * (live/skySwitch.ts) and the programs the map draws only near the towns (App's warm-up, after the first complete
 * frame). three makes them in a compile call (its compile, of objects as the frames draw them); they are then waited
 * for: with KHR_parallel_shader_compile until they are ready (polled, between frames), without it by their first use
 * (which waits for the link), all in the call's task, as the frame that first drew them would have waited.
 *
 * Only programs three still holds are waited for: one released meanwhile (its material disposed: a quality change takes
 * the tree assets away) is never ready, and the wait would not end. Nor does a wait go on past MAX_WAIT_MS: then their
 * first use waits for what is left (as a frame would).
 */
import { BackSide, DoubleSide, FrontSide, Mesh, Scene, ShaderMaterial, type BufferGeometry, type Camera, type Material,
  type Object3D, type Texture, type WebGLRenderer, type WebGLRenderTarget } from 'three';

/** The longest a parallel compile is polled for before its programs' first use waits for the rest, ms. */
export const MAX_WAIT_MS = 10_000;

/** A program as three keeps it: ready (KHR_parallel_shader_compile), and its uniforms (its first use, after the link). */
interface Program { isReady(): boolean; getUniforms(): unknown }

/**
 * Makes the programs `compile` makes (its three compile calls), and calls done once they are ready to draw with. Throws
 * nothing: where the compile or a program's first use throws (a lost context, say; the first use may come in a timer,
 * where no caller is left to catch it), it calls done and then failed with the error.
 */
export function compileOffFrame(renderer: WebGLRenderer, compile: () => void, done: () => void, failed: (e: unknown) => void): void {
  const before = new Set(renderer.info.programs ?? []);
  let fresh: Program[];
  try {
    compile();
    fresh = (renderer.info.programs ?? []).filter((p) => !before.has(p)) as unknown as Program[];
  } catch (e) {
    done();
    failed(e);
    return;
  }
  const parallel = renderer.extensions.has('KHR_parallel_shader_compile');
  const start = performance.now();
  const next = (): void => {
    // Those three still holds (a program released meanwhile is never ready).
    const held = new Set(renderer.info.programs ?? []);
    const live = fresh.filter((p) => held.has(p as never));
    if (parallel && performance.now() - start < MAX_WAIT_MS && !live.every((p) => p.isReady())) {
      setTimeout(next, 16);
      return;
    }
    // Each program's first use: at once where it is ready; without parallel compile it waits for the link, all of them
    // in this task, before any frame (a frame between would only wait behind them on the graphics side), as the frame
    // that first drew them used to.
    let error: { e: unknown } | null = null;
    try {
      for (const p of live) p.getUniforms();
    } catch (e) {
      error = { e };
    }
    done();
    if (error) failed(error.e);
  };
  next();
}

/**
 * A compile off the frame that failed: logged, unless the context is lost, when it is expected (the restore relinks
 * everything anyway). Either way the frames make what they need, as they always could.
 */
export function compileFailed(renderer: WebGLRenderer, what: string, e: unknown): void {
  if (!renderer.getContext().isContextLost()) console.warn(`Programs for ${what} could not be made ahead of the frames:`, e);
}

/** three's sides of a caster in the shadow pass, from its object's material (WebGLShadowMap, not VSM). */
const SHADOW_SIDE = { [FrontSide]: BackSide, [BackSide]: FrontSide, [DoubleSide]: DoubleSide } as const;

/**
 * Compiles a mesh's programs as the frames draw it: its material into `target` (the target the scene is drawn into),
 * and, where it casts, its caster material (customDepthMaterial) as the shadow pass takes it (its side from the mesh's
 * material, into a render target: linear, no tone mapping, and no fog), in `scene`'s light (three's compile). The mesh
 * need not be visible.
 */
export function compileMesh(renderer: WebGLRenderer, mesh: Mesh, camera: Camera, scene: Scene,
  target: WebGLRenderTarget | null, shadowTarget: WebGLRenderTarget, which: 'colour' | 'caster' | 'both' = 'both'): void {
  const was = renderer.getRenderTarget();
  const material = mesh.material as Material;
  const fog = scene.fog;
  try {
    if (which !== 'caster') {
      renderer.setRenderTarget(target);
      renderer.compile(mesh, camera, scene);
    }
    const depth = mesh.customDepthMaterial;
    // (Its caster asked for by name: made whether it casts now or not, for a quality it will cast at.)
    if (which !== 'colour' && (mesh.castShadow || which === 'caster') && depth && renderer.shadowMap.enabled) {
      // As WebGLShadowMap's getDepthMaterial sets it for each draw, from the mesh's own material.
      const from = material as Material & { alphaMap?: Texture | null; map?: Texture | null; displacementMap?: Texture | null;
        displacementScale?: number; displacementBias?: number };
      Object.assign(depth, {
        side: material.shadowSide ?? SHADOW_SIDE[material.side],
        alphaMap: from.alphaMap ?? null, alphaTest: material.alphaToCoverage ? 0.5 : material.alphaTest, map: from.map ?? null,
        clipShadows: material.clipShadows, clippingPlanes: material.clippingPlanes, clipIntersection: material.clipIntersection,
        displacementMap: from.displacementMap ?? null, displacementScale: from.displacementScale ?? 1,
        displacementBias: from.displacementBias ?? 0,
      });
      renderer.setRenderTarget(shadowTarget);
      mesh.material = depth;
      // The shadow pass draws its casters in no scene (three's empty one: no fog), in the scene's light.
      scene.fog = null;
      renderer.compile(mesh, camera, scene);
    }
  } finally {
    mesh.material = material;
    scene.fog = fog;
    renderer.setRenderTarget(was);
  }
}

/** Compiles an object's programs (three's compile) as drawn into `target`, in `scene`'s light. */
export function compileInto(renderer: WebGLRenderer, object: Object3D, camera: Camera, scene: Scene, target: WebGLRenderTarget | null): void {
  const was = renderer.getRenderTarget();
  try {
    renderer.setRenderTarget(target);
    renderer.compile(object, camera, scene);
  } finally {
    renderer.setRenderTarget(was);
  }
}

/**
 * Sends a geometry's buffers to the graphics chip now, as they are (the batched meshes' buffers are made at their full
 * size, empty, and filled range by range later): three sends a buffer whole the first time it is drawn, which for the
 * buildings' meshes is tens of MB in one frame. Drawn here, off the frame loop, with nothing drawn: a draw of none of its
 * elements, by a program of its own, made for it and let go at once (the counts of the frame drawn last are kept).
 */
export function primeBuffers(renderer: WebGLRenderer, geometry: BufferGeometry, camera: Camera, target: WebGLRenderTarget,
  textures: readonly Texture[] = []): void {
  // Its textures (the batched meshes' instance textures) go up now too, whole: from then on, by the rows that change.
  for (const t of textures) renderer.initTexture(t);
  const scene = new Scene();
  const material = new ShaderMaterial({ vertexShader: 'void main() { gl_Position = vec4(0.0); }',
    fragmentShader: 'void main() { gl_FragColor = vec4(0.0); }' });
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  scene.add(mesh);
  const range = { start: geometry.drawRange.start, count: geometry.drawRange.count };
  // The last frame's counts (not its frame number: three uploads a geometry once per frame number).
  const { calls, triangles, points, lines } = renderer.info.render;
  const sort = renderer.sortObjects;
  const was = renderer.getRenderTarget();
  try {
    geometry.setDrawRange(0, 0);
    renderer.sortObjects = false;
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
  } finally {
    geometry.setDrawRange(range.start, range.count);
    renderer.sortObjects = sort;
    renderer.setRenderTarget(was);
    Object.assign(renderer.info.render, { calls, triangles, points, lines });
    scene.remove(mesh);
    material.dispose();
  }
}
