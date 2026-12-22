/**
 * Lights, sky and haze, all driven by lightingFor: one directional light (sun or moon) with soft
 * shadows fitted around the camera target, a weak bounce light from the sunlit snow opposite the
 * sun, one hemisphere light, a gradient sky dome with a glow
 * around the sun, exponential haze, and a table the map block stands on that fades into the sky
 * at the horizon.
 */
import {
  BackSide, BufferAttribute, BufferGeometry, Color, DirectionalLight, FogExp2, HemisphereLight, Mesh, ShaderMaterial,
  SphereGeometry, Vector2, Vector3, type OrthographicCamera, type Scene,
} from 'three';
import { SKY_DEFINE, SKY_UNIFORMS, skyGlsl, skyMaterial } from '../live/skyGlsl';
import { FILTER_TEXELS, fitShadowFilter, type ShadowFilter } from './shadowFilter';
import type { LightingParams } from './sun';

/** Haze density per metre for FogExp2: about a third of the way to the haze colour 25 km out. */
const HAZE_DENSITY = 2.5e-5;
/** Half-size of the shadow box in metres per metre of camera distance, and its limits. */
const SHADOW_SPAN_PER_DISTANCE = 1.25;
const MIN_SHADOW_HALF = 800;
const MAX_SHADOW_HALF = 17_000;
/**
 * The bounce light: sunlight thrown back by the snow the sun lights, onto faces turned away from
 * the sun. It comes from opposite the sun's azimuth, BOUNCE_ELEVATION_DEG above the horizon, at
 * this share of the sun's intensity, tinted by the snow; none at night. Without it a backlit face
 * gets only the sky light, which barely depends on which way a rib or gully faces, so the faces
 * every preset looks at into the winter sun read flat.
 */
const BOUNCE_SHARE = 0.22;
const BOUNCE_ELEVATION_DEG = 12;
const BOUNCE_TINT = new Color(0xe8f0ff);
/** The table fades into the sky over this many metres out from the block. */
const TABLE_FADE_M = 9000;
/** The table's colour next to the block, as a share of the haze colour. */
const TABLE_SHADE = 0.86;
/** The table lies this far below the block's floor, so the two never fight for depth. */
const TABLE_DROP_M = 2;

const DOME_VERTEX = /* glsl */ `
varying vec3 vDir;
varying vec3 vWorld;
void main() {
  vDir = position;
  vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

/** The sky's colour in a direction, shared by the dome and the table that fades into it. */
const SKY_COLOUR = /* glsl */ `
uniform vec3 uTop;
uniform vec3 uHorizon;
uniform vec3 uBelow;
uniform vec3 uSunDir;
uniform vec3 uGlowColour;
uniform float uGlow;

float domeHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 skyColour(vec3 d) {
  vec3 colour = d.y >= 0.0
    ? mix(uHorizon, uTop, pow(d.y, 0.55))
    : mix(uHorizon, uBelow, smoothstep(0.0, 0.3, -d.y));
  float s = max(dot(d, uSunDir), 0.0);
  return colour + uGlowColour * uGlow * (0.35 * pow(s, 6.0) + 0.6 * pow(s, 60.0) + 1.5 * pow(s, 1200.0));
}`;

/** Output with dither: done after the colour-space conversion so dark skies do not turn grainy. */
const SKY_OUTPUT = /* glsl */ `
  #include <colorspace_fragment>
  // Dither by a fraction of an 8-bit step of the output, so the gradient does not band.
  gl_FragColor.rgb += (domeHash(gl_FragCoord.xy) - 0.5) / 255.0;`;

/** Rain and snow (src/live/skyGlsl.ts precipVeil) veil the sky and the table as they do the map, so a shower's veil does
 *  not end at the skyline or the block's edge. Nothing changes without them: compiled in only while the live sky or
 *  rain is drawn (skyGlsl.ts skyMaterial). */
const SKY_VEIL = /* glsl */ `
#include <common>
#if ${SKY_DEFINE}
${skyGlsl}
#endif`;
const VEIL = /* glsl */ `
#if ${SKY_DEFINE}
  gl_FragColor.rgb = precipVeil(gl_FragColor.rgb, vWorld, cameraPosition);
#endif`;

const DOME_FRAGMENT = /* glsl */ `
${SKY_COLOUR}
${SKY_VEIL}
varying vec3 vDir;
varying vec3 vWorld;

void main() {
  gl_FragColor = vec4(skyColour(normalize(vDir)), 1.0);
  ${VEIL}
  ${SKY_OUTPUT}
}`;

const TABLE_VERTEX = /* glsl */ `
varying vec3 vWorld;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

/**
 * The table: a flat surface in the haze colour, a little darker than the sky below the horizon so
 * the block reads as standing on it, fading into that sky by the time it reaches the horizon (the
 * dome) and with distance from the block.
 */
const TABLE_FRAGMENT = /* glsl */ `
${SKY_COLOUR}
${SKY_VEIL}
uniform vec2 uMapHalf;     // half-size of the map block in x and z
uniform float uFadeEnd;    // distance from the camera by which the table is all sky
varying vec3 vWorld;

void main() {
  vec3 toTable = vWorld - cameraPosition;
  vec3 sky = skyColour(normalize(toTable));
  vec2 outside = max(abs(vWorld.xz) - uMapHalf, 0.0);
  float fade = max(smoothstep(0.0, ${TABLE_FADE_M.toFixed(1)}, length(outside)),
    smoothstep(0.55 * uFadeEnd, uFadeEnd, length(toTable.xz)));
  gl_FragColor = vec4(mix(uBelow * ${TABLE_SHADE.toFixed(3)}, sky, fade), 1.0);
  ${VEIL}
  ${SKY_OUTPUT}
}`;

/**
 * The weather's effect on the light (src/live/skyLayer.ts skyLight): the direct light's scale, how far the sky's
 * colours move towards grey, and the haze's density as a multiple of its clear value. CLEAR_WEATHER changes nothing.
 */
export interface SkyWeather { sunScale: number; grey: number; haze: number }
export const CLEAR_WEATHER: SkyWeather = Object.freeze({ sunScale: 1, grey: 0, haze: 1 });

/** Moves colour c towards a grey of its own brightness, lifted a little towards the grey of an overcast sky. */
function towardsGrey(c: Color, share: number): Color {
  if (!(share > 0)) return c;
  const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  const g = lum * 1.1;
  return c.lerp(GREY.setRGB(g, g, g * 1.03), share);
}
const GREY = new Color();

/** Where the map block stands: the height of its floor and its half-size in x and z, in metres. */
export interface TableFootprint { floorY: number; halfX: number; halfZ: number }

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
  readonly bounce = new DirectionalLight();
  readonly hemi = new HemisphereLight();
  readonly fog = new FogExp2(0xffffff, HAZE_DENSITY);
  readonly dome: Mesh<SphereGeometry, ShaderMaterial>;
  /** The table the map block stands on, if the rig was given its footprint. */
  readonly table: Mesh<BufferGeometry, ShaderMaterial> | null = null;
  /** How far casters' shadows are softened (shadowFilter.ts); taken up by the next update. */
  shadowFilter: ShadowFilter = 'off';

  constructor(scene: Scene, shadowMapSize: number, footprint: TableFootprint | null = null) {
    this.sun.castShadow = true;
    this.sun.shadow.radius = FILTER_TEXELS;
    this.setShadowMapSize(shadowMapSize);
    scene.add(this.sun, this.sun.target, this.bounce, this.bounce.target, this.hemi);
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
    // the rain and snow's veil (shared uniforms by reference; the table takes them with the dome's)
    Object.assign(material.uniforms, SKY_UNIFORMS);
    this.dome = new Mesh(new SphereGeometry(1, 48, 24), skyMaterial(material));
    // Drawn after the opaque terrain so it only fills pixels the terrain left empty.
    this.dome.renderOrder = 1;
    this.dome.frustumCulled = false;
    scene.add(this.dome);

    if (footprint) {
      // Two triangles, a square of half-size 1 around the camera, scaled to the dome each frame.
      const g = new BufferGeometry();
      g.setAttribute('position', new BufferAttribute(new Float32Array([-1, 0, -1, -1, 0, 1, 1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0, -1]), 3));
      const tableMaterial = new ShaderMaterial({
        vertexShader: TABLE_VERTEX,
        fragmentShader: TABLE_FRAGMENT,
        // The sky's colours are the dome's own uniforms, so the table meets it seamlessly.
        uniforms: { ...material.uniforms, uMapHalf: { value: new Vector2(footprint.halfX, footprint.halfZ) }, uFadeEnd: { value: 1 } },
        fog: false,
      });
      this.table = new Mesh(g, skyMaterial(tableMaterial));
      this.table.name = 'table';
      this.table.position.y = footprint.floorY - TABLE_DROP_M;
      this.table.frustumCulled = false;
      scene.add(this.table);
    }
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
  update(l: LightingParams, sunDir: { x: number; y: number; z: number }, view: SkyView, weather: SkyWeather = CLEAR_WEATHER): void {
    const { target, distance } = view;
    const grey = weather.grey;

    this.sun.color.setHex(l.sunColor);
    this.sun.intensity = l.sunIntensity * weather.sunScale;
    towardsGrey(this.hemi.color.setHex(l.hemiSky), grey);
    this.hemi.groundColor.setHex(l.hemiGround);
    this.hemi.intensity = l.hemiIntensity;
    towardsGrey(this.fog.color.setHex(l.fogColor), grey);
    this.fog.density = HAZE_DENSITY * weather.haze;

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
    fitShadowFilter(this.shadowFilter, half, cam.far, this.sun.shadow.mapSize.x);
    // Against acne: push the lookup along the surface normal and 2 m towards the light. 1.5 texels
    // serve the sun; the fixed moon from the south-east grazes the long north-west slopes and the
    // gullies the sun never lights, which streak unless the push is doubled.
    const texel = (2 * half) / this.sun.shadow.mapSize.x;
    this.sun.shadow.normalBias = (l.isNight ? 3 : 1.5) * texel;
    this.sun.shadow.bias = -2 / cam.far;

    this.sun.target.position.set(target.x, target.y, target.z);
    this.sun.position.set(
      target.x + l.lightDir.x * above, target.y + l.lightDir.y * above, target.z + l.lightDir.z * above);
    this.sun.updateMatrixWorld();
    this.sun.target.updateMatrixWorld();
    this.sun.shadow.updateMatrices(this.sun);

    const h = Math.hypot(l.lightDir.x, l.lightDir.z) || 1;
    const be = BOUNCE_ELEVATION_DEG * Math.PI / 180;
    this.bounce.color.setHex(l.sunColor).multiply(BOUNCE_TINT);
    this.bounce.intensity = l.isNight ? 0 : BOUNCE_SHARE * l.sunIntensity * weather.sunScale;
    this.bounce.target.position.set(target.x, target.y, target.z);
    this.bounce.position.set(
      target.x - (l.lightDir.x / h) * Math.cos(be) * 1000, target.y + Math.sin(be) * 1000, target.z - (l.lightDir.z / h) * Math.cos(be) * 1000);
    this.bounce.updateMatrixWorld();
    this.bounce.target.updateMatrixWorld();

    const u = this.dome.material.uniforms;
    towardsGrey((u.uTop.value as Color).setHex(l.skyTop), grey);
    towardsGrey((u.uHorizon.value as Color).setHex(l.skyHorizon), grey);
    towardsGrey((u.uBelow.value as Color).setHex(l.fogColor), grey);
    (u.uSunDir.value as Vector3).set(sunDir.x, sunDir.y, sunDir.z).normalize();
    (u.uGlowColour.value as Color).setHex(l.sunColor);
    // Full glow from 2 degrees above the horizon, gone 4 degrees below it.
    const elevDeg = Math.asin(Math.max(-1, Math.min(1, sunDir.y))) * (180 / Math.PI);
    u.uGlow.value = Math.min(Math.max((elevDeg + 4) / 6, 0), 1) * (1 - grey);
    this.dome.position.copy(view.cameraPosition);
    this.dome.scale.setScalar(view.domeRadius);
    if (this.table) {
      this.table.position.x = view.cameraPosition.x;
      this.table.position.z = view.cameraPosition.z;
      this.table.scale.set(view.domeRadius, 1, view.domeRadius);
      // All sky a little inside the dome, at the height the table is seen at there.
      const below = view.cameraPosition.y - this.table.position.y;
      this.table.material.uniforms.uFadeEnd.value = 0.95 * Math.sqrt(Math.max(view.domeRadius ** 2 - below ** 2, 1));
    }
  }
}
