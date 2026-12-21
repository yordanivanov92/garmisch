/**
 * Puts the live sky's include into the map's materials when a sky or rain first comes (skyGlsl.ts setSkyCompiled), on a
 * page that did not start with it (App's skyAtStart: live data off, no test sky asked for), and never so that it shows:
 *
 *   - The programs with the include are compiled first, off the frame loop: the materials take it for one
 *     renderer.compile of the scene (and of the stand-ins of materials kept out of it, addSkyStandIns) into the target
 *     the scene is drawn into, and are put back at once. Then the new programs are waited for (programs.ts
 *     compileOffFrame): with KHR_parallel_shader_compile until they are ready, without it by their first use (which
 *     waits for the link), all in one task before the next frame, as the frame that first drew them used to wait.
 *   - Only then does a frame switch, all materials at once: their programs are there, and none is compiled in a frame.
 *     A material made meanwhile (new tree assets after a quality change), or compiled meanwhile without the include,
 *     has no program with it: the switch waits for one more compile (once: SKY_RECOMPILES).
 *   - It never switches back within the page's life: with the include and no sky or rain the picture is the same, and
 *     the programs without it would only be made again.
 *   - Meanwhile the sky or rain waits (App.render): a frame is drawn as without them, and does not count as complete,
 *     so a frame waited for (still mode, tests) is the first to show them, whole; and the loop asks for no frame for
 *     them (the compile does, once it is done).
 */
import type { Camera, Material, Object3D, Scene, WebGLRenderer, WebGLRenderTarget } from 'three';
import { compileFailed, compileOffFrame } from '../programs';
import { isSkyCompiled, setSkyCompiled, SKY_DEFINE, skyMaterialsNow } from './skyGlsl';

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

/**
 * Compiles again for materials compiled without the include meanwhile (SkySwitch.missing), at most. Then the frame
 * switches all the same and links what is still missing, as every switch did before the compile ahead: a material the
 * compile cannot reach (in neither the scene nor the stand-ins) would otherwise hold the sky back for ever.
 */
export const SKY_RECOMPILES = 1;

export class SkySwitch {
  /** Whether the programs with the include are being compiled. */
  private compiling = false;
  /** Whether they are compiled and in: the next frame that wants them switches. */
  private ready = false;
  /** Compiles made again for materials missing the include (SKY_RECOMPILES). */
  private recompiles = 0;

  constructor(private readonly host: SkySwitchHost) {}

  /**
   * Before a frame is drawn: whether it wants the live sky or rain. The first time it does on a page without the
   * include, starts its compile, then switches once it is in. Afterwards isSkyCompiled() says what this frame draws.
   */
  step(wanted: boolean): void {
    if (!wanted || isSkyCompiled()) return;
    if (this.ready && this.recompiles < SKY_RECOMPILES && this.missing()) {
      this.ready = false;
      this.recompiles++;
    }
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
    // A compile that fails (a lost context, say) still lets the switch go ahead: the frame makes what it needs, as it
    // always could.
    compileOffFrame(renderer, () => {
      const target = renderer.getRenderTarget();
      try {
        setSkyCompiled(true);
        renderer.setRenderTarget(this.host.sceneTarget());
        renderer.compile(scene, camera);
        for (const s of standIns) renderer.compile(s, camera, scene);
      } finally {
        renderer.setRenderTarget(target);
        setSkyCompiled(false);
      }
    }, () => this.done(), (e) => compileFailed(renderer, 'the live sky', e));
  }

  /**
   * Whether a material with the include has been compiled without it only (made, or compiled, since the compile: new
   * tree assets after a quality change, say): switching now would link its program in the frame.
   */
  private missing(): boolean {
    const { renderer } = this.host;
    for (const m of skyMaterialsNow()) {
      const programs = (renderer.properties.get(m as Material) as { programs?: Map<string, unknown> }).programs;
      if (!programs || programs.size === 0) continue;
      let has = false;
      for (const key of programs.keys()) has ||= key.includes(`${SKY_DEFINE},1`);
      if (!has) return true;
    }
    return false;
  }

  /** The programs with the include are in: the next frame that wants them switches. */
  private done(): void {
    this.compiling = false;
    this.ready = true;
    this.host.requestFrame();
  }
}
