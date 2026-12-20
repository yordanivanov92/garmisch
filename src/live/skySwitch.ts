/**
 * Puts the live sky's include into the map's materials when a sky or rain first comes (skyGlsl.ts setSkyCompiled), on a
 * page that did not start with it (App's skyAtStart: live data off, no test sky asked for), and never so that it shows:
 *
 *   - The programs with the include are compiled first, off the frame loop: the materials take it for one
 *     renderer.compile of the scene (and of the stand-ins of materials kept out of it, addSkyStandIns) into the target
 *     the scene is drawn into, and are put back at once. Then the new programs are waited for: with
 *     KHR_parallel_shader_compile until they are ready, without it by their first use (which waits for the link), all
 *     in one task before the next frame, as the frame that first drew them used to wait.
 *   - Only then does a frame switch, all materials at once: their programs are there, and none is compiled in a frame.
 *   - It never switches back within the page's life: with the include and no sky or rain the picture is the same, and
 *     the programs without it would only be made again.
 *   - Meanwhile the sky or rain waits (App.render): a frame is drawn as without them, and does not count as complete,
 *     so a frame waited for (still mode, tests) is the first to show them, whole; and the loop asks for no frame for
 *     them (the compile does, once it is done).
 */
import type { Camera, Object3D, Scene, WebGLRenderer, WebGLRenderTarget } from 'three';
import { isSkyCompiled, setSkyCompiled } from './skyGlsl';

export interface SkySwitchHost {
  readonly renderer: WebGLRenderer;
  readonly scene: Scene;
  readonly camera: Camera;
  /** The render target the scene is drawn into (the post chain's), or null: the canvas. */
  sceneTarget(): WebGLRenderTarget | null;
  /** Asks for a frame: the switch is ready. */
  requestFrame(): void;
}

/** Objects outside the scene whose materials take the include, compiled with it (the tree assets' stand-ins). */
const standIns = new Set<Object3D>();

/** Adds objects whose materials the scene may not hold at a switch; returns the call that removes them. */
export function addSkyStandIns(objects: Object3D): () => void {
  standIns.add(objects);
  return () => { standIns.delete(objects); };
}

/** A program as three keeps it: ready (KHR_parallel_shader_compile), and its uniforms (its first use, after the link). */
interface Program { isReady(): boolean; getUniforms(): unknown }

export class SkySwitch {
  /** Whether the programs with the include are being compiled. */
  private compiling = false;
  /** Whether they are compiled and in: the next frame that wants them switches. */
  private ready = false;

  constructor(private readonly host: SkySwitchHost) {}

  /**
   * Before a frame is drawn: whether it wants the live sky or rain. The first time it does on a page without the
   * include, starts its compile, then switches once it is in. Afterwards isSkyCompiled() says what this frame draws.
   */
  step(wanted: boolean): void {
    if (!wanted || isSkyCompiled()) return;
    if (this.ready) {
      setSkyCompiled(true);
      return;
    }
    if (!this.compiling) {
      this.compiling = true;
      setTimeout(() => this.compile(), 0);
    }
  }

  /** Compiles the programs with the include for the scene as it is (outside any frame). */
  private compile(): void {
    const { renderer, scene, camera } = this.host;
    const before = new Set(renderer.info.programs ?? []);
    const target = renderer.getRenderTarget();
    let fresh: Program[] = [];
    try {
      try {
        setSkyCompiled(true);
        renderer.setRenderTarget(this.host.sceneTarget());
        renderer.compile(scene, camera);
        for (const s of standIns) renderer.compile(s, camera, scene);
      } finally {
        renderer.setRenderTarget(target);
        setSkyCompiled(false);
      }
      fresh = (renderer.info.programs ?? []).filter((p) => !before.has(p)) as unknown as Program[];
    } catch (e) {
      // (a lost context, say): the switch goes ahead, and the frame makes what it needs, as it always could
      this.done();
      throw e;
    }
    const parallel = renderer.extensions.has('KHR_parallel_shader_compile');
    const next = (): void => {
      if (parallel && !fresh.every((p) => p.isReady())) {
        setTimeout(next, 16);
        return;
      }
      // Each program's first use: at once where it is ready; without parallel compile it waits for the link, all of
      // them in this task, before any frame (a frame between would only wait behind them on the graphics side), as the
      // frame that first drew them used to.
      try {
        for (const p of fresh) p.getUniforms();
      } finally {
        this.done();
      }
    };
    next();
  }

  /** The programs with the include are in: the next frame that wants them switches. */
  private done(): void {
    this.compiling = false;
    this.ready = true;
    this.host.requestFrame();
  }
}
