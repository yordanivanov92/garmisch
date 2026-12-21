/**
 * Post-processing: a subtle tilt-shift miniature blur, a colour grade and a gentle vignette over the
 * finished frame.
 *
 * The pipeline works on the display-ready picture: antialiased, tone-mapped and turned to sRGB
 * once, by the scene's own materials. It gets that picture one of two ways (see choosePostPath):
 *
 * - copy (normal): the scene is drawn to the screen as without post, then the screen is copied
 *   into a full-resolution RGB8 texture (copyTexSubImage2D: no draw call, but on a tiled phone
 *   GPU it resolves the multisampled screen mid-frame).
 * - target (fallback): the scene is drawn into a multisampled RGBA8 render target of our own,
 *   which the materials treat as an output surface (tone mapping and sRGB, as for the screen),
 *   so the picture is the same. One more full-resolution target; no more passes.
 *
 * Then:
 * 1. blur x    half resolution: 9 taps across, radius following the tilt-shift band;
 * 2. blur y    half resolution: 9 taps down;
 * 3. combine   full resolution, to the screen: sharp picture and blur mixed by the band, then
 *              grade, vignette and dither; 2 taps. No tone mapping or colour-space conversion:
 *              the scene's materials did both once already.
 *
 * Every target is 8 bits per channel; nothing is allocated per frame, only when the size changes.
 */
import {
  BufferAttribute, BufferGeometry, FramebufferTexture, LinearFilter, Mesh, OrthographicCamera, RGBAFormat, RGBFormat,
  ShaderMaterial, SRGBColorSpace, UnsignedByteType, Vector2, WebGLRenderTarget, type Camera, type Scene, type Texture,
  type WebGLRenderer,
} from 'three';

/** Camera distances in metres over which the tilt-shift fades out as the view zooms out. */
const TILT_FULL_M = 2000;
const TILT_NONE_M = 12000;

/**
 * Share of the screen height either side of the middle that stays sharp (the middle 60%); the
 * blur rises from there to its full radius at the top and bottom edges.
 */
const SHARP_HALF_BAND = 0.3;
/** Blur radius at the very top and bottom edges at full strength, in CSS pixels. */
const MAX_BLUR_CSS_PX = 3;
/**
 * Most blur radius in half-resolution texels: the nine taps then stay at most 1.5 texels apart,
 * so no grid shows. MAX_BLUR_CSS_PX reaches it at a pixel ratio of 4.
 */
const MAX_BLUR_TEXELS = 6;
/**
 * Camera tilt (above the horizon, seen from the target) over which the top of the screen goes from
 * sharp to fully blurred. A low view has the horizon and the main ridges at the top: blurring the
 * far distance there would look like a smeared lens. Looking steeply down, the top is ground as
 * near as the bottom, and both blur.
 */
const TOP_SHARP_TILT_DEG = 30;
const TOP_BLUR_TILT_DEG = 65;
/** Share of full strength the bottom edge (the near foreground) blurs at the lowest tilts. */
const BOTTOM_LOW_TILT = 0.5;

/** Saturation lift of the daytime grade; moonlit frames get none, and no warm highlights. */
const DAY_SATURATION = 0.1;
/** Vignette: darkening at the very corners. */
const VIGNETTE = 0.13;

/** How the pipeline gets the finished scene: copied from the screen, or drawn into its own target. */
export type PostPath = 'copy' | 'target';

/**
 * Which path to use. A path asked for by name is used as it is (for tests: the URL parameter
 * post=copy or post=target). Otherwise the copy, unless the screen is not antialiased (the target
 * then antialiases the scene itself) or copying it has failed.
 */
export function choosePostPath(requested: PostPath | 'auto', screen: { antialias: boolean; copyFailed: boolean }): PostPath {
  if (requested !== 'auto') return requested;
  return screen.antialias && !screen.copyFailed ? 'copy' : 'target';
}

/** How strongly the tilt-shift blurs the view at this camera distance: 1 up close, 0 far out, smooth in between. */
export function tiltShiftAmount(distance: number): number {
  const t = Math.min(Math.max((distance - TILT_FULL_M) / (TILT_NONE_M - TILT_FULL_M), 0), 1);
  return 1 - t * t * (3 - 2 * t);
}

const smooth = (a: number, b: number, v: number) => {
  const t = Math.min(Math.max((v - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
};

/**
 * Blur strength in [0, 1] at the top and bottom edges of the screen for a camera distance in metres
 * and a tilt in radians: tiltShiftAmount, and at the top also nothing at low tilts (see
 * TOP_SHARP_TILT_DEG); the bottom keeps half at low tilts.
 */
export function tiltShiftEdges(distance: number, tiltRad: number): { top: number; bottom: number } {
  const amount = tiltShiftAmount(distance);
  const steep = smooth(TOP_SHARP_TILT_DEG, TOP_BLUR_TILT_DEG, (tiltRad * 180) / Math.PI);
  return { top: amount * steep, bottom: amount * (BOTTOM_LOW_TILT + (1 - BOTTOM_LOW_TILT) * steep) };
}

/** Blur radius in half-resolution texels at full strength for a drawing buffer of pixelRatio device pixels per CSS pixel. */
export function blurRadiusTexels(pixelRatio: number): number {
  return Math.min((MAX_BLUR_CSS_PX * pixelRatio) / 2, MAX_BLUR_TEXELS);
}

const VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

/**
 * The tilt-shift band: 0 across the sharp middle of the screen, rising to the top and bottom
 * edges' strengths (uEdges: bottom, top).
 */
const BAND = /* glsl */ `
uniform vec2 uEdges;
float tiltBand(float y) {
  return smoothstep(${SHARP_HALF_BAND.toFixed(3)}, 0.5, abs(y - 0.5)) * (y > 0.5 ? uEdges.y : uEdges.x);
}`;

/**
 * One direction of a separable Gaussian blur whose radius follows the tilt-shift band: nine taps
 * spread evenly over the radius, weighted for a sigma of half the radius.
 */
const BLUR_FRAGMENT = /* glsl */ `
uniform sampler2D tSource;
uniform vec2 uRadius; // blur radius at full strength, in uv, along the blur direction
varying vec2 vUv;
${BAND}
void main() {
  float r = tiltBand(vUv.y);
  vec4 c = texture2D(tSource, vUv);
  if (r > 0.001) {
    vec2 step = uRadius * (r * 0.25);
    c *= 0.204164;
    c += (texture2D(tSource, vUv + step) + texture2D(tSource, vUv - step)) * 0.180174;
    c += (texture2D(tSource, vUv + 2.0 * step) + texture2D(tSource, vUv - 2.0 * step)) * 0.123832;
    c += (texture2D(tSource, vUv + 3.0 * step) + texture2D(tSource, vUv - 3.0 * step)) * 0.066282;
    c += (texture2D(tSource, vUv + 4.0 * step) + texture2D(tSource, vUv - 4.0 * step)) * 0.027631;
  }
  gl_FragColor = c;
}`;

const COMBINE_FRAGMENT = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tBlur;
uniform float uSaturation;
uniform float uWarmth;
varying vec2 vUv;
${BAND}

float postHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec3 c = texture2D(tScene, vUv).rgb;
  // The half-resolution blur is a little soft even at a small radius: it only takes over once
  // the band blurs more than that.
  float blur = smoothstep(0.0, 0.35, tiltBand(vUv.y));
  if (blur > 0.0) c = mix(c, texture2D(tBlur, vUv).rgb, blur);

  // Grade: a slight saturation lift, shadows a touch cooler, highlights a touch warmer.
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(luma), c, 1.0 + uSaturation);
  c += vec3(-0.006, 0.000, 0.010) * (1.0 - smoothstep(0.05, 0.55, luma));
  c += vec3(0.014, 0.006, -0.010) * uWarmth * smoothstep(0.55, 1.0, luma);

  // Vignette: the corners darken gently.
  float edge = length(vUv - 0.5) * 1.4142;
  c *= 1.0 - ${VIGNETTE.toFixed(3)} * smoothstep(0.4, 1.0, edge) * smoothstep(0.4, 1.0, edge);

  // Dither by half an 8-bit step so the vignette and the sky do not band.
  c += (postHash(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(c, 1.0);
}`;

/** Pixel sizes of the pipeline's textures. */
export interface PostSizes { width: number; height: number; blurWidth: number; blurHeight: number }

export class PostPipeline {
  private readonly renderer: WebGLRenderer;
  private readonly scene: Scene;
  private readonly camera: Camera;
  private readonly requested: PostPath | 'auto';
  /** The path in use; chosen at the first frame, when the graphics context can be asked. */
  private current: PostPath | null = null;
  /** Copy path: the finished scene, copied from the screen; replaced when the size changes. */
  private sceneCopy: FramebufferTexture | null = null;
  /** The copy of this size has not been checked for errors yet. */
  private copyUnchecked = true;
  /** Target path: the scene drawn into a target of our own. */
  private sceneTarget: WebGLRenderTarget | null = null;
  private readonly blurA: WebGLRenderTarget;
  private readonly blurB: WebGLRenderTarget;
  private readonly quad: Mesh<BufferGeometry, ShaderMaterial>;
  private readonly quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly blurX: ShaderMaterial;
  private readonly blurY: ShaderMaterial;
  private readonly combine: ShaderMaterial;
  private readonly drawingBuffer = new Vector2();
  private sizes: PostSizes = { width: 0, height: 0, blurWidth: 0, blurHeight: 0 };

  /** path: 'auto' chooses by choosePostPath; 'copy' or 'target' forces one (for tests). */
  constructor(renderer: WebGLRenderer, scene: Scene, camera: Camera, path: PostPath | 'auto' = 'auto') {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.requested = path;
    const target = () => new WebGLRenderTarget(1, 1, {
      format: RGBAFormat, type: UnsignedByteType, depthBuffer: false, stencilBuffer: false,
      minFilter: LinearFilter, magFilter: LinearFilter, generateMipmaps: false,
    });
    this.blurA = target();
    this.blurB = target();

    const edges = { value: new Vector2() };
    const blur = () => new ShaderMaterial({
      vertexShader: VERTEX, fragmentShader: BLUR_FRAGMENT,
      uniforms: { tSource: { value: null }, uRadius: { value: new Vector2() }, uEdges: edges },
      depthTest: false, depthWrite: false, toneMapped: false,
    });
    this.blurX = blur();
    this.blurY = blur();
    this.blurY.uniforms.tSource.value = this.blurA.texture;
    this.combine = new ShaderMaterial({
      vertexShader: VERTEX, fragmentShader: COMBINE_FRAGMENT,
      uniforms: {
        tScene: { value: null }, tBlur: { value: this.blurB.texture }, uEdges: edges,
        uSaturation: { value: 0 }, uWarmth: { value: 0 },
      },
      depthTest: false, depthWrite: false, toneMapped: false,
    });

    // One triangle covering the screen.
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.quad = new Mesh(geometry, this.combine);
    this.quad.frustumCulled = false;
  }

  /**
   * Compiles the chain's programs in parallel where the browser can (see App.startCompile), each for the target it
   * draws into, so that the first frame finds them ready. Resolves once they are.
   */
  compileAsync(): Promise<void> {
    const r = this.renderer;
    const was = r.getRenderTarget();
    const ready: Promise<unknown>[] = [];
    for (const [material, target] of [[this.blurX, this.blurA], [this.combine, null]] as const) {
      this.quad.material = material;
      r.setRenderTarget(target);
      ready.push(r.compileAsync(this.quad, this.quadCamera));
    }
    this.quad.material = this.combine;
    r.setRenderTarget(was);
    return Promise.all(ready).then(() => {});
  }

  /**
   * Compiles the blur's program (both directions share it) for the target it draws into, as compileAsync does: the
   * blur is drawn only close to the ground, so a frame there would otherwise make it (App's warm-up waits for it).
   */
  compileBlur(): void {
    const r = this.renderer;
    const was = r.getRenderTarget();
    try {
      this.quad.material = this.blurX;
      r.setRenderTarget(this.blurA);
      r.compile(this.quad, this.quadCamera);
    } finally {
      this.quad.material = this.combine;
      r.setRenderTarget(was);
    }
  }

  /**
   * Compiles every program the chain draws with, for the target each draws into, before its first frame (a quality
   * that turns it on: App.setQuality): the blur, the combine to the screen, and on the target path the scene for its
   * render target (a render target's programs differ from the screen's). The path is chosen here as the first frame
   * would choose it.
   */
  compileAll(): void {
    const r = this.renderer;
    if (this.current === null) {
      this.current = choosePostPath(this.requested, { antialias: r.getContext().getContextAttributes()?.antialias === true, copyFailed: false });
    }
    this.compileBlur();
    const was = r.getRenderTarget();
    try {
      r.setRenderTarget(null);
      r.compile(this.quad, this.quadCamera);
      if (this.current === 'target') {
        // (Any render target: the programs differ by drawing into one, not by which.)
        r.setRenderTarget(this.blurA);
        r.compile(this.scene, this.camera);
      }
    } finally {
      r.setRenderTarget(was);
    }
  }

  /** Pixel sizes of the textures, for checks. */
  get size(): PostSizes {
    return { ...this.sizes };
  }

  /** The path in use, or null before the first frame. */
  get path(): PostPath | null {
    return this.current;
  }

  /** The render target the scene is drawn into: null on the copy path (the canvas) and before the first frame. */
  get sceneDrawTarget(): WebGLRenderTarget | null {
    return this.current === 'target' ? this.sceneTarget : null;
  }

  /**
   * Fits the textures to a canvas of w x h CSS pixels drawn at pixelRatio, as the renderer sizes
   * its drawing buffer. Does nothing if they already fit.
   */
  setSize(w: number, h: number, pixelRatio: number): void {
    this.fit(Math.floor(w * pixelRatio), Math.floor(h * pixelRatio));
  }

  /**
   * Draws the scene through the post chain to the screen. distance: the camera's distance from its
   * target, in metres, and tiltRad: its tilt above the horizon, for the tilt-shift strength (see
   * tiltShiftEdges). isNight: moonlight, which gets no warm grade.
   */
  render(distance: number, isNight: boolean, tiltRad = Math.PI / 2): void {
    const r = this.renderer;
    // Follow the drawing buffer whatever resized it, so the chain never draws stretched.
    r.getDrawingBufferSize(this.drawingBuffer);
    this.fit(this.drawingBuffer.x, this.drawingBuffer.y);
    const source = this.drawScene();

    const edges = tiltShiftEdges(distance, tiltRad);
    (this.combine.uniforms.uEdges.value as Vector2).set(edges.bottom, edges.top);
    const { blurWidth, blurHeight } = this.sizes;
    // The radius is set in CSS pixels, so a phone and the test view look the same.
    const radius = blurRadiusTexels(r.getPixelRatio());
    this.blurX.uniforms.tSource.value = source;
    this.combine.uniforms.tScene.value = source;
    if (edges.top > 0 || edges.bottom > 0) {
      (this.blurX.uniforms.uRadius.value as Vector2).set(radius / blurWidth, 0);
      this.pass(this.blurX, this.blurA);
      (this.blurY.uniforms.uRadius.value as Vector2).set(0, radius / blurHeight);
      this.pass(this.blurY, this.blurB);
    }
    const u = this.combine.uniforms;
    u.uSaturation.value = isNight ? 0 : DAY_SATURATION;
    u.uWarmth.value = isNight ? 0 : 1;
    this.pass(this.combine, null);
  }

  dispose(): void {
    this.sceneCopy?.dispose();
    this.sceneTarget?.dispose();
    this.blurA.dispose();
    this.blurB.dispose();
    this.quad.geometry.dispose();
    this.blurX.dispose();
    this.blurY.dispose();
    this.combine.dispose();
  }

  /** Draws the scene by the path in use and returns the texture holding it. */
  private drawScene(): Texture {
    const r = this.renderer;
    if (this.current === null) {
      this.current = choosePostPath(this.requested, { antialias: r.getContext().getContextAttributes()?.antialias === true, copyFailed: false });
    }
    if (this.current === 'copy') {
      r.setRenderTarget(null);
      r.render(this.scene, this.camera);
      if (this.sceneCopy === null) this.sceneCopy = makeCopy(this.sizes.width, this.sizes.height);
      const gl = r.getContext();
      // The first copy at each size is checked: a screen the copy cannot read (an unexpected
      // format, a driver that refuses) switches to the target path for good.
      if (this.copyUnchecked) gl.getError();
      r.copyFramebufferToTexture(this.sceneCopy);
      if (this.copyUnchecked) {
        this.copyUnchecked = false;
        if (gl.getError() !== gl.NO_ERROR) {
          this.current = choosePostPath(this.requested, { antialias: true, copyFailed: true });
        }
      }
      if (this.current === 'copy') return this.sceneCopy;
      this.sceneCopy.dispose();
      this.sceneCopy = null;
    }
    if (this.sceneTarget === null) this.sceneTarget = makeSceneTarget(this.renderer, this.sizes.width, this.sizes.height);
    r.setRenderTarget(this.sceneTarget);
    r.render(this.scene, this.camera);
    return this.sceneTarget.texture;
  }

  private pass(material: ShaderMaterial, target: WebGLRenderTarget | null): void {
    this.quad.material = material;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quad, this.quadCamera);
  }

  private fit(width: number, height: number): void {
    width = Math.max(width, 1);
    height = Math.max(height, 1);
    if (width === this.sizes.width && height === this.sizes.height) return;
    const blurWidth = Math.max(Math.ceil(width / 2), 1);
    const blurHeight = Math.max(Math.ceil(height / 2), 1);
    this.sizes = { width, height, blurWidth, blurHeight };
    // A copy texture's storage is fixed at its first use, so a new size needs a new texture.
    if (this.sceneCopy !== null) {
      this.sceneCopy.dispose();
      this.sceneCopy = makeCopy(width, height);
      this.copyUnchecked = true;
    }
    this.sceneTarget?.setSize(width, height);
    this.blurA.setSize(blurWidth, blurHeight);
    this.blurB.setSize(blurWidth, blurHeight);
  }
}

/**
 * A texture the screen is copied into. RGB: the drawing buffer has no alpha, and a copy may not
 * add channels its source lacks. Linear filtering, so the half-resolution blur reads a 2 x 2 average.
 */
function makeCopy(width: number, height: number): FramebufferTexture {
  const t = new FramebufferTexture(width, height);
  t.format = RGBFormat;
  t.type = UnsignedByteType;
  t.internalFormat = 'RGB8';
  t.minFilter = LinearFilter;
  t.magFilter = LinearFilter;
  return t;
}

/**
 * The fallback's scene target: multisampled like the screen, RGBA8, with a depth buffer. three.js
 * tone-maps and sRGB-encodes only into the screen and into render targets flagged as XR output
 * surfaces (isXRRenderTarget; a flag read in exactly those two places in three 0.187), so the flag
 * makes the materials write the same display values here as to the screen. The internal format is
 * fixed at RGBA8 so the encoded values are stored as they are, not decoded again on reading.
 */
function makeSceneTarget(renderer: WebGLRenderer, width: number, height: number): WebGLRenderTarget {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) as number);
  const t = new WebGLRenderTarget(width, height, {
    format: RGBAFormat, type: UnsignedByteType, depthBuffer: true, stencilBuffer: false, samples,
    minFilter: LinearFilter, magFilter: LinearFilter, generateMipmaps: false, colorSpace: SRGBColorSpace,
  });
  t.texture.internalFormat = 'RGBA8';
  (t as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
  return t;
}
