/**
 * Lights, sky and haze, all driven by lightingFor: one directional light (sun or moon) with soft
 * shadows fitted around the camera target, one hemisphere light, a gradient sky dome with a glow
 * around the sun, and exponential haze.
 */
import {
  BackSide, Color, DirectionalLight, FogExp2, HemisphereLight, Mesh, ShaderMaterial, SphereGeometry, Vector3,
  type OrthographicCamera, type Scene,
} from 'three';
import type { LightingParams } from './sun';

/** Haze density per metre for FogExp2: about a third of the way to the haze colour 25 km out. */
const HAZE_DENSITY = 2.5e-5;
/** Half-size of the shadow box in metres per metre of camera distance, and its limits. */
const SHADOW_SPAN_PER_DISTANCE = 1.25;
const MIN_SHADOW_HALF = 800;
const MAX_SHADOW_HALF = 17_000;
/** Softness of the shadow edge, in shadow-map texels. */
const SHADOW_RADIUS = 3;

const DOME_VERTEX = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const DOME_FRAGMENT = /* glsl */ `
uniform vec3 uTop;
uniform vec3 uHorizon;
uniform vec3 uBelow;
uniform vec3 uSunDir;
uniform vec3 uGlowColour;
uniform float uGlow;
varying vec3 vDir;

float domeHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec3 d = normalize(vDir);
  vec3 colour = d.y >= 0.0
    ? mix(uHorizon, uTop, pow(d.y, 0.55))
    : mix(uHorizon, uBelow, smoothstep(0.0, 0.3, -d.y));
  float s = max(dot(d, uSunDir), 0.0);
  colour += uGlowColour * uGlow * (0.35 * pow(s, 6.0) + 0.6 * pow(s, 60.0) + 1.5 * pow(s, 1200.0));
  gl_FragColor = vec4(colour, 1.0);
  #include <colorspace_fragment>
  // Dither by a fraction of an 8-bit step of the output, so the gradient does not band; done after
  // the colour-space conversion so dark skies do not turn grainy.
  gl_FragColor.rgb += (domeHash(gl_FragCoord.xy) - 0.5) / 255.0;
}`;

export interface SkyView {
  /** Point the camera looks at, and its distance from the camera, in metres. */
  target: { x: number; y: number; z: number };
  distance: number;
  /** Camera position, and the dome's radius around it: beyond all terrain, inside the far plane. */
  cameraPosition: Vector3;
  domeRadius: number;
  /** Terrain height range, for fitting the shadow depth range. */
  minY: number;
  maxY: number;
}

export class SkyRig {
  readonly sun = new DirectionalLight();
  readonly hemi = new HemisphereLight();
  readonly fog = new FogExp2(0xffffff, HAZE_DENSITY);
  readonly dome: Mesh<SphereGeometry, ShaderMaterial>;

  constructor(scene: Scene, shadowMapSize: number) {
    this.sun.castShadow = true;
    this.sun.shadow.radius = SHADOW_RADIUS;
    this.setShadowMapSize(shadowMapSize);
    scene.add(this.sun, this.sun.target, this.hemi);
    scene.fog = this.fog;

    const material = new ShaderMaterial({
      vertexShader: DOME_VERTEX,
      fragmentShader: DOME_FRAGMENT,
      uniforms: {
        uTop: { value: new Color() }, uHorizon: { value: new Color() }, uBelow: { value: new Color() },
        uSunDir: { value: new Vector3(0, 1, 0) }, uGlowColour: { value: new Color() }, uGlow: { value: 0 },
      },
      side: BackSide,
      depthWrite: false,
      fog: false,
    });
    this.dome = new Mesh(new SphereGeometry(1, 48, 24), material);
    // Drawn after the opaque terrain so it only fills pixels the terrain left empty.
    this.dome.renderOrder = 1;
    this.dome.frustumCulled = false;
    scene.add(this.dome);
  }

  get shadowCamera(): OrthographicCamera {
    return this.sun.shadow.camera;
  }

  /** Sets the shadow map resolution, releasing the old map so it is rebuilt at the new size. */
  setShadowMapSize(size: number): void {
    if (this.sun.shadow.mapSize.x === size) return;
    this.sun.shadow.mapSize.set(size, size);
    this.resetShadowMap();
  }

  /** Releases the shadow map; the renderer builds a new one on the next frame. */
  resetShadowMap(): void {
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null;
  }

  /**
   * Applies the lighting and fits light, shadow box and dome to the view. sunDir points at the
   * true sun (it may be below the horizon); the glow follows it, the light follows lightDir.
   */
  update(l: LightingParams, sunDir: { x: number; y: number; z: number }, view: SkyView): void {
    const { target, distance } = view;

    this.sun.color.setHex(l.sunColor);
    this.sun.intensity = l.sunIntensity;
    this.hemi.color.setHex(l.hemiSky);
    this.hemi.groundColor.setHex(l.hemiGround);
    this.hemi.intensity = l.hemiIntensity;
    this.fog.color.setHex(l.fogColor);

    // Shadow box: a square of half-size `half` across the light, centred on the target. Its depth
    // runs from where the light's path first meets terrain height to where it leaves the lowest
    // terrain behind the target; the light sits at the near end.
    const half = Math.min(Math.max(distance * SHADOW_SPAN_PER_DISTANCE, MIN_SHADOW_HALF), MAX_SHADOW_HALF);
    const sinEl = Math.max(l.lightDir.y, 0.05);
    const cosEl = Math.sqrt(1 - sinEl * sinEl);
    const above = (view.maxY - target.y + half * cosEl) / sinEl + half;
    const below = (target.y - view.minY + half * cosEl) / sinEl + half;
    const cam = this.sun.shadow.camera;
    cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half;
    cam.near = 0;
    cam.far = above + below;
    cam.updateProjectionMatrix();
    // Against acne: push the lookup 1.5 texels along the surface normal and 2 m towards the light.
    const texel = (2 * half) / this.sun.shadow.mapSize.x;
    this.sun.shadow.normalBias = 1.5 * texel;
    this.sun.shadow.bias = -2 / cam.far;

    this.sun.target.position.set(target.x, target.y, target.z);
    this.sun.position.set(
      target.x + l.lightDir.x * above, target.y + l.lightDir.y * above, target.z + l.lightDir.z * above);
    this.sun.updateMatrixWorld();
    this.sun.target.updateMatrixWorld();
    this.sun.shadow.updateMatrices(this.sun);

    const u = this.dome.material.uniforms;
    (u.uTop.value as Color).setHex(l.skyTop);
    (u.uHorizon.value as Color).setHex(l.skyHorizon);
    (u.uBelow.value as Color).setHex(l.fogColor);
    (u.uSunDir.value as Vector3).set(sunDir.x, sunDir.y, sunDir.z).normalize();
    (u.uGlowColour.value as Color).setHex(l.sunColor);
    // Full glow from 2 degrees above the horizon, gone 4 degrees below it.
    const elevDeg = Math.asin(Math.max(-1, Math.min(1, sunDir.y))) * (180 / Math.PI);
    u.uGlow.value = Math.min(Math.max((elevDeg + 4) / 6, 0), 1);
    this.dome.position.copy(view.cameraPosition);
    this.dome.scale.setScalar(view.domeRadius);
  }
}
