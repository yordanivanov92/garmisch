/**
 * Post-processing: a tilt-shift miniature blur, a colour grade and a gentle vignette over the
 * finished frame.
 *
 * The scene is drawn to the screen exactly as without post: antialiased, tone-mapped and turned
 * to sRGB by its own materials. The pipeline then works on that display-ready picture:
 *
 * 1. copy      the screen into a full-resolution texture (one copy, no shader);
 * 2. blur x    half resolution: the copy blurred across, 9 taps;
 * 3. blur y    half resolution: that blurred down, 9 taps;
 * 4. combine   full resolution, to the screen: sharp copy and blur mixed by the tilt-shift band,
 *              then grade, vignette and dither; 2 taps. No tone mapping or colour-space
 *              conversion here: the scene's materials did both once already.
 *
 * Every target is 8 bits per channel; nothing is allocated per frame, only when the size changes.
 */
import {
  BufferAttribute, BufferGeometry, FramebufferTexture, LinearFilter, Mesh, OrthographicCamera, RGBAFormat, RGBFormat,
  ShaderMaterial, UnsignedByteType, Vector2, WebGLRenderTarget, type Camera, type Scene, type WebGLRenderer,
} from 'three';

/** Camera distances in metres over which the tilt-shift fades out as the view zooms out. */
const TILT_FULL_M = 2000;
const TILT_NONE_M = 12000;

/**
 * Share of the screen height, either side of the middle, that stays sharp (the middle 40%), and the
 * blur radius at the top and bottom edges as a share of the screen height at full strength.
 */
const SHARP_HALF_BAND = 0.2;
const MAX_BLUR_PER_HEIGHT = 0.011;
/**
 * Most blur radius in half-resolution texels: the nine taps then stay at most 1.5 texels apart,
 * so no grid shows. On tall drawing buffers (over about 1100 pixels) this caps the blur below
 * MAX_BLUR_PER_HEIGHT.
 */
const MAX_BLUR_TEXELS = 6;

/** Saturation lift of the daytime grade; moonlit frames get none, and no warm highlights. */
const DAY_SATURATION = 0.1;
/** Vignette: darkening at the very corners. */
const VIGNETTE = 0.13;

/** How strongly the tilt-shift blurs the view at this camera distance: 1 up close, 0 far out, smooth in between. */
export function tiltShiftAmount(distance: number): number {
  const t = Math.min(Math.max((distance - TILT_FULL_M) / (TILT_NONE_M - TILT_FULL_M), 0), 1);
  return 1 - t * t * (3 - 2 * t);
}

const VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

/** The tilt-shift band: 0 across the sharp middle of the screen, rising to 1 at the top and bottom edges. */
const BAND = /* glsl */ `
float tiltBand(float y) {
  return smoothstep(${SHARP_HALF_BAND.toFixed(3)}, 0.5, abs(y - 0.5));
}`;

/**
 * One direction of a separable Gaussian blur whose radius follows the tilt-shift band: nine taps
 * spread evenly over the radius, weighted for a sigma of half the radius.
 */
const BLUR_FRAGMENT = /* glsl */ `
uniform sampler2D tSource;
uniform vec2 uRadius; // blur radius at full strength, in uv, along the blur direction
uniform float uAmount;
varying vec2 vUv;
${BAND}
void main() {
  float r = uAmount * tiltBand(vUv.y);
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
uniform float uAmount;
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
  float blur = smoothstep(0.0, 0.35, uAmount * tiltBand(vUv.y));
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
  /** The finished scene, copied from the screen; replaced when the size changes. */
  private sceneCopy: FramebufferTexture;
  private readonly blurA: WebGLRenderTarget;
  private readonly blurB: WebGLRenderTarget;
  private readonly quad: Mesh<BufferGeometry, ShaderMaterial>;
  private readonly quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly blurX: ShaderMaterial;
  private readonly blurY: ShaderMaterial;
  private readonly combine: ShaderMaterial;
  private readonly drawingBuffer = new Vector2();
  private sizes: PostSizes = { width: 0, height: 0, blurWidth: 0, blurHeight: 0 };

  constructor(renderer: WebGLRenderer, scene: Scene, camera: Camera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.sceneCopy = makeCopy(1, 1);
    const target = () => new WebGLRenderTarget(1, 1, {
      format: RGBAFormat, type: UnsignedByteType, depthBuffer: false, stencilBuffer: false,
      minFilter: LinearFilter, magFilter: LinearFilter, generateMipmaps: false,
    });
    this.blurA = target();
    this.blurB = target();

    const blur = () => new ShaderMaterial({
      vertexShader: VERTEX, fragmentShader: BLUR_FRAGMENT,
      uniforms: { tSource: { value: null }, uRadius: { value: new Vector2() }, uAmount: { value: 0 } },
      depthTest: false, depthWrite: false, toneMapped: false,
    });
    this.blurX = blur();
    this.blurY = blur();
    this.blurX.uniforms.tSource.value = this.sceneCopy;
    this.blurY.uniforms.tSource.value = this.blurA.texture;
    this.combine = new ShaderMaterial({
      vertexShader: VERTEX, fragmentShader: COMBINE_FRAGMENT,
      uniforms: {
        tScene: { value: this.sceneCopy }, tBlur: { value: this.blurB.texture },
        uAmount: { value: 0 }, uSaturation: { value: 0 }, uWarmth: { value: 0 },
      },
      depthTest: false, depthWrite: false, toneMapped: false,
    });

    // One triangle covering the screen.
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.quad = new Mesh(geometry, this.combine);
    this.quad.frustumCulled = false;
  }

  /** Pixel sizes of the textures, for checks. */
  get size(): PostSizes {
    return { ...this.sizes };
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
   * target, in metres, for the tilt-shift strength. isNight: moonlight, which gets no warm grade.
   */
  render(distance: number, isNight: boolean): void {
    const r = this.renderer;
    // Follow the drawing buffer whatever resized it, so the chain never draws stretched.
    r.getDrawingBufferSize(this.drawingBuffer);
    this.fit(this.drawingBuffer.x, this.drawingBuffer.y);

    r.setRenderTarget(null);
    r.render(this.scene, this.camera);
    r.copyFramebufferToTexture(this.sceneCopy);

    const amount = tiltShiftAmount(distance);
    const { blurWidth, blurHeight } = this.sizes;
    // The radius is a share of the screen height, so the look is the same at any resolution.
    const radius = Math.min(MAX_BLUR_PER_HEIGHT * blurHeight, MAX_BLUR_TEXELS);
    if (amount > 0) {
      this.blurX.uniforms.uAmount.value = amount;
      (this.blurX.uniforms.uRadius.value as Vector2).set(radius / blurWidth, 0);
      this.pass(this.blurX, this.blurA);
      this.blurY.uniforms.uAmount.value = amount;
      (this.blurY.uniforms.uRadius.value as Vector2).set(0, radius / blurHeight);
      this.pass(this.blurY, this.blurB);
    }
    const u = this.combine.uniforms;
    u.uAmount.value = amount;
    u.uSaturation.value = isNight ? 0 : DAY_SATURATION;
    u.uWarmth.value = isNight ? 0 : 1;
    this.pass(this.combine, null);
  }

  dispose(): void {
    this.sceneCopy.dispose();
    this.blurA.dispose();
    this.blurB.dispose();
    this.quad.geometry.dispose();
    this.blurX.dispose();
    this.blurY.dispose();
    this.combine.dispose();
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
    this.sceneCopy.dispose();
    this.sceneCopy = makeCopy(width, height);
    this.blurX.uniforms.tSource.value = this.sceneCopy;
    this.combine.uniforms.tScene.value = this.sceneCopy;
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
