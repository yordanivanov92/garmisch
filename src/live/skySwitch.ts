/**
 * Puts the live sky's include into the map's materials when the sky or rain comes, and takes it out when they go
 * (skyGlsl.ts setSkyCompiled), so that a start without them compiles none of it, and never so that it shows:
 *
 *   - The programs of the new state are compiled first, off the frame loop: the materials take the new state for one
 *     renderer.compile of the scene (and of the stand-ins of materials kept out of it, addSkyStandIns) into the target
 *     the scene is drawn into, and are put back at once. Then the new programs are waited for: with
 *     KHR_parallel_shader_compile until they are ready, without it by their first use (which waits for the link), all
 *     in one task before the next frame, as the frame that first drew them used to wait.
 *   - Only then does a frame switch, all materials at once: their programs are there, and none is compiled in a frame.
 *     The switch back keeps both: each material holds every program it has had.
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
  /** The state whose programs are being compiled, or null. */
  private compiling: boolean | null = null;
  /** The state whose programs are compiled and in, ready to switch to (null: none). */
  private ready: boolean | null = null;
  /** Programs compiled in the background (for tests). */
  compiled = 0;

  constructor(private readonly host: SkySwitchHost) {}

  /**
   * Before a frame is drawn: whether it should draw the live sky or rain (the include's code in the materials).
   * Switches once the programs of that state are in; until then starts (or awaits) their compile. Afterwards
   * isSkyCompiled() says what this frame draws.
   */
  step(wanted: boolean): void {
    if (wanted === isSkyCompiled()) {
      this.ready = null;
      return;
    }
    if (this.ready === wanted) {
      this.ready = null;
      setSkyCompiled(wanted);
      return;
    }
    if (this.compiling === null) {
      this.compiling = wanted;
      setTimeout(() => this.compile(wanted), 0);
    }
  }

  /** Whether a compile is under way. */
  get busy(): boolean {
    return this.compiling !== null;
  }

  /** Compiles the programs of state `on` for the scene as it is (outside any frame). */
  private compile(on: boolean): void {
    const { renderer, scene, camera } = this.host;
    const before = new Set(renderer.info.programs ?? []);
    const was = isSkyCompiled();
    const target = renderer.getRenderTarget();
    let fresh: Program[] = [];
    try {
      try {
        setSkyCompiled(on);
        renderer.setRenderTarget(this.host.sceneTarget());
        renderer.compile(scene, camera);
        for (const s of standIns) renderer.compile(s, camera, scene);
      } finally {
        renderer.setRenderTarget(target);
        setSkyCompiled(was);
      }
      fresh = (renderer.info.programs ?? []).filter((p) => !before.has(p)) as unknown as Program[];
    } catch (e) {
      // (a lost context, say): the switch goes ahead, and the frame makes what it needs, as it always could
      this.done(on);
      throw e;
    }
    this.compiled += fresh.length;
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
        this.done(on);
      }
    };
    next();
  }

  /** The programs of state `on` are in: the next frame switches. */
  private done(on: boolean): void {
    this.compiling = null;
    this.ready = on;
    this.host.requestFrame();
  }
}
