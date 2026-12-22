/**
 * The lifts' materials.
 *
 * Models (models.ts) draw through one lit, flat-shaded material per mesh: each vertex's part picks its colour; upward
 * faces that may carry snow (pylons' cross-arms, roofs, cabin roofs) are snow where they face up more steeply than the
 * buildings' roofs carry it (ROOF_SNOW_MIN_NY), in their snow colour; a lattice tower's bracing is cut out of its faces
 * (LATTICE_GLSL), and where the struts get thinner than half a pixel the face is solid steel: no pixel of it is cut
 * away or blended, so it reads as dark steel, with its legs (the tower's edges) in darker steel; cabins have a glass band with mullions; chalet walls are plastered below and timbered above,
 * with the buildings' lit windows at night (the same windows, light and colour as buildingMaterial.ts, drawn by the
 * same rule; on the gables only those that fit under the roof's rake). Nothing else gives light. The shadow caster
 * cuts the lattice the same way, at the shadow map's own scale.
 *
 * Per instance (the BatchedMesh's instance colour, written by liftView.ts): x its opacity (it fades out as it gets too
 * small to see), y its sink depth (its foot's vertices go down this far, so it reaches the ground as drawn; a carrier, which has no
 * such vertices: how far it has faded from a closed lift's line, 0 to −1, for its shadow), z its seed
 * (0..4095: which windows are lit), w its body colour (an index into BODY_COLOURS).
 *
 * Cables (cableMaterial) are screen-aligned ribbons: each vertex of a cable's strip is pushed across the cable on screen
 * by half the drawn width plus a pixel; the fragment's coverage is worked out from its distance to the centre line, so
 * the line is antialiased and keeps its width and darkness as the camera moves (it neither crawls nor beads). The width
 * is the cable's own, at least MIN_CABLE_PX device pixels; past each lift's fade distances the line fades out, and a
 * lift's cables are drawn only as far as they are shown (CABLE_SHOWN_GLSL: held back, faded in), picked or not.
 */
import { Color, DoubleSide, FrontSide, MeshDepthMaterial, MeshStandardMaterial, ShaderMaterial, UniformsLib, UniformsUtils, Vector2 } from 'three';
import { DARK_BUILDINGS, ROOF_SNOW_COLOUR, ROOF_SNOW_MIN_NY, WALL_COLOURS, WINDOW, WINDOW_COLOUR, WOOD_COLOUR } from '../buildings/buildingMaterial';
import { CHALET_PITCH, PART, PATTERN } from './models';
import { PICK_COLOURS } from '../terrain/paint';
import { addSky, skyMaterial } from '../live/skyGlsl';
import { withCopies } from '../mergedBatch';

/**
 * Colours per part, chosen by how they render after tone mapping against snow, forest and sky: steel mid grey (it
 * reads against snow and against the dark forest), dark steel for wheels, sheaves, hangers and frames, stations in a
 * light concrete with dark metal roofs, chalets in the buildings' timber and plaster; a lattice tower's faces a darker
 * steel than tubes (a mesh of struts against the sky and the rock), its legs dark steel.
 */
export const PART_COLOURS: Record<keyof typeof PART, string> = {
  steel: '#7b8187', darkSteel: '#33373b', concrete: '#c7c2b6', roofMetal: '#4d5359', interior: '#232425', timber: WOOD_COLOUR,
  plaster: WALL_COLOURS[1], darkWood: '#5a4a3d', stone: '#8d8a84', belt: '#222427', body: '#ffffff', glass: '#26313b',
  seat: '#2d3949', lattice: '#62676c',
};
/** Cabin and chair-seat colours, one per lift (liftView picks by the lift's id). */
export const BODY_COLOURS = ['#a8322d', '#b9bec3', '#2f5f8f', '#c8a02c', '#3f6e4e', '#d9d6cf'] as const;
/** Lit window glow, as emitted light: the buildings' own (buildingMaterial.ts WINDOW_INTENSITY). */
const WINDOW_INTENSITY = 1.6;
/** Narrowest a cable is drawn, device pixels. */
export const MIN_CABLE_PX = 1.25;
/** Cables' colour: a dark steel grey, darker than anything it crosses but the night. */
const CABLE_COLOUR = '#1d1f21';
/** A picked lift's cables are drawn this wide, device pixels (in the pick colour, terrain/paint.ts PICK_COLOURS). */
export const PICKED_CABLE_PX = 5;

export interface LiftUniforms {
  /** How far night has come for lit windows (buildingView.ts windowLight). */
  uWindows: { value: number };
  /** Upward faces carry snow where their normal's y exceeds this. */
  uSnowMinNy: { value: number };
}

export function createLiftUniforms(): LiftUniforms {
  return { uWindows: { value: 0 }, uSnowMinNy: { value: ROOF_SNOW_MIN_NY } };
}

const f = (v: number) => v.toFixed(4);

const VERTEX_PARS = /* glsl */ `
attribute vec4 aInfo;
attribute vec4 aUv;
varying vec4 vInfo;
varying vec4 vUv;
varying vec4 vInst;
varying float vNy;`;

const VERTEX_COLOUR = /* glsl */ `
#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
vColor = vec4(1.0);
#endif
#ifdef USE_BATCHING_COLOR
vInst = getBatchingColor(getIndirectIndex(gl_DrawID));
#else
vInst = vec4(1.0, 0.0, 0.0, 0.0);
#endif
vInfo = aInfo;
vUv = aUv;
vNy = normal.y;`;

const SINK = /* glsl */ `
#include <begin_vertex>
transformed.y -= aInfo.y * vInst.y;`;

/**
 * A lattice tower's face, in plain floats (tests/unit/liftMaterial.test.ts runs them): at (across a, up y) metres on a
 * face of half-width hw there, fx and fy metres per pixel across and up the face (a face seen edge-on is fine across,
 * coarse up). Legs at its edges, at least a pixel and a half wide; horizontals every panel and an X of diagonals in each,
 * each antialiased by its own direction's pixel. liftLatticeFar: how far the struts are from being drawn, by the pixel's
 * mean size, from a pixel wide (0) to half a pixel (1). liftLatticeAlpha turns the coverage into opacity: close up as
 * it is (antialiased edges), closing up towards solid steel as the struts thin, solid where they are under half a
 * pixel: there, no pixel of the face is cut out (a cut-out pattern fixed on the screen twinkles as the tower moves).
 */
export const LATTICE_GLSL = /* glsl */ `
const float LATTICE_PANEL = 5.0;
const float LATTICE_LEG = 0.6;
const float LATTICE_STRUT = 0.32;
float liftLatticeFar(float fx, float fy) {
  return smoothstep(1.0, 2.0, sqrt(fx * fy) / LATTICE_STRUT);
}
float liftLatticeLegs(float a, float hw, float fx) {
  float dLeg = max(hw, 0.05) - abs(a) - max(0.5 * LATTICE_LEG, 0.8 * fx);
  return clamp(0.5 - dLeg / fx, 0.0, 1.0);
}
float liftLatticeBracing(float a, float y, float hw, float fx, float fy) {
  float w = max(hw, 0.05);
  float v = fract(y / LATTICE_PANEL);
  float slope = 2.0 * w / LATTICE_PANEL;
  float norm = inversesqrt(1.0 + slope * slope);
  float dH = min(v, 1.0 - v) * LATTICE_PANEL - 0.5 * LATTICE_STRUT;
  float dD = min(abs(a - w * (2.0 * v - 1.0)), abs(a - w * (1.0 - 2.0 * v))) * norm - 0.5 * LATTICE_STRUT;
  return max(clamp(0.5 - dH / fy, 0.0, 1.0), clamp(0.5 - dD / max(fx, fy), 0.0, 1.0));
}
float liftLatticeAlpha(float cover, float far) {
  return far >= 1.0 ? 1.0 : mix(cover, 1.0, far);
}`;

const FRAGMENT_PARS = /* glsl */ `
varying vec4 vInfo;
varying vec4 vUv;
varying vec4 vInst;
varying float vNy;
uniform vec3 uParts[${Object.keys(PART).length}];
uniform vec3 uBodies[${BODY_COLOURS.length}];
uniform vec3 uSnowColour;
uniform float uSnowMinNy;
uniform float uWindows;
uniform vec3 uWindowColour;
${LATTICE_GLSL}
// The buildings' window rule (buildingMaterial.ts buildingHash, buildingLitShare, buildingWindows), for the chalets.
float liftHash(uint a, uint b, uint c) {
  uint h = (a * 73856093u) ^ (b * 19349663u) ^ (c * 83492791u);
  h ^= h >> 16; h *= 0x85ebca6bu; h ^= h >> 13; h *= 0xc2b2ae35u; h ^= h >> 16;
  return float(h) / 4294967295.0;
}
const float WINDOW_SHARE = ${f((WINDOW.width / WINDOW.spacing) * (WINDOW.height / WINDOW.storey))};
float liftLitShare(float seed, float lit) {
  float h = liftHash(uint(seed + 0.5), 4099u, 4099u);
  return h < ${f(DARK_BUILDINGS)} ? 0.0 : min(1.0, lit * 2.0 * (h - ${f(DARK_BUILDINGS)}) / ${f((1 - DARK_BUILDINGS) ** 2)});
}
// On a chalet's gable (eave > 0: the eaves' height in h's terms) only the windows wholly under the rake are drawn, with
// 0.6 m to spare: the roof overhangs the gable by 0.9 m and hides its top seen from above.
float liftWindows(float u, float len, float h, float seed, float eave) {
  float lit = ${f(WINDOW.lit)} * uWindows;
  if (lit <= 0.0) return 0.0;
  float litHere = liftLitShare(seed, lit);
  if (litHere <= 0.0) return 0.0;
  const vec2 CELL = vec2(${f(WINDOW.spacing)}, ${f(WINDOW.storey)});
  const vec2 SIZE = vec2(${f(WINDOW.width)}, ${f(WINDOW.height)});
  float count = floor((len - 0.6) / CELL.x);
  vec2 p = vec2(u - 0.5 * (len - count * CELL.x), h - 1.0);
  vec2 w = max(fwidth(p), vec2(1e-4));
  float even = WINDOW_SHARE * litHere;
  float blur = smoothstep(0.45, 0.7, max(w.x / CELL.x, w.y / CELL.y));
  if (count < 1.0) return even * blur;
  vec2 cell = floor(p / CELL);
  vec2 drawn = min(max(SIZE, 1.2 * w), 0.8 * CELL);
  float gain = (SIZE.x * SIZE.y) / (drawn.x * drawn.y);
  vec2 off = abs(p - cell * CELL - vec2(0.5 * CELL.x, ${f(WINDOW.sill + WINDOW.height / 2)}));
  vec2 c = clamp((0.5 * drawn - off) / w + 0.5, 0.0, 1.0);
  float inside = cell.x >= 0.0 && cell.x < count && cell.y >= 0.0 ? c.x * c.y : 0.0;
  if (eave > 0.0) {
    float edge = abs((cell.x + 0.5) * CELL.x + 0.5 * (len - count * CELL.x) - 0.5 * len) + 0.5 * SIZE.x;
    float rake = eave - 1.0 + (0.5 * len - edge) * ${f(CHALET_PITCH)};
    if (cell.y * CELL.y + ${f(WINDOW.sill + WINDOW.height)} > rake - 0.6) inside = 0.0;
  }
  float on = liftHash(uint(seed + 0.5), uint(max(cell.x, 0.0)), uint(max(cell.y, 0.0))) < litHere ? 1.0 : 0.0;
  return mix(inside * on * gain, even, blur);
}
// A cabin's glass band at (along the side, up from the floor), on a side of length len and a body of height bh:
// from 38 % to 88 % of the body's height, with a mullion about every 1.1 m (and at the corners).
float liftGlass(vec4 uv) {
  vec2 fw = max(fwidth(uv.xy), vec2(1e-4));
  float h0 = 0.38 * uv.w;
  float h1 = 0.88 * uv.w;
  float band = clamp((uv.y - h0) / fw.y + 0.5, 0.0, 1.0) * clamp((h1 - uv.y) / fw.y + 0.5, 0.0, 1.0);
  float n = max(1.0, floor(uv.z / 1.1 + 0.5));
  float cell = uv.z / n;
  float m = abs(fract(uv.x / cell + 0.5) - 0.5) * cell;
  float pane = clamp((m - 0.05) / fw.x + 0.5, 0.0, 1.0);
  return band * mix(pane, 0.85, smoothstep(0.3, 1.0, fw.x / 0.1));
}`;

const COLOUR = /* glsl */ `
int lPart = int(vInfo.x + 0.5);
float lPattern = vInfo.w;
vec3 lBase = lPart == ${PART.body} ? uBodies[int(vInst.w + 0.5)] : uParts[lPart];
float lAlpha = vInst.x;
float lGlow = 0.0;
float lGlass = 0.0;
if (lPattern > ${f(PATTERN.lattice - 0.5)} && lPattern < ${f(PATTERN.lattice + 0.5)}) {
  float lFx = max(fwidth(vUv.x), 1e-4);
  float lFy = max(fwidth(vUv.y), 1e-4);
  float lLegs = liftLatticeLegs(vUv.x, vUv.z, lFx);
  float lCover = max(lLegs, liftLatticeBracing(vUv.x, vUv.y, vUv.z, lFx, lFy));
  lAlpha *= liftLatticeAlpha(lCover, liftLatticeFar(lFx, lFy));
  lBase = mix(lBase, uParts[${PART.darkSteel}], lLegs);
} else if (lPattern > ${f(PATTERN.windows - 0.5)} && lPattern < ${f(PATTERN.windows + 0.5)}) {
  if (vUv.y < vUv.w) lBase = uParts[${PART.plaster}];
  lGlow = liftWindows(vUv.x, vUv.z, vUv.y, vInst.z, -vUv.w);
} else if (lPattern > ${f(PATTERN.glass - 0.5)}) {
  lGlass = liftGlass(vUv);
  lBase = mix(lBase, uParts[${PART.glass}], lGlass);
}
if (vInfo.z > 0.5 && vNy > uSnowMinNy) lBase = uSnowColour;
diffuseColor.rgb = lBase;
diffuseColor.a *= lAlpha;
if (diffuseColor.a < 0.02) discard;`;

/**
 * The models' material: 'static' for pylons, stations, belts and chalets (front faces only: every model is closed or
 * drawn from both sides where it is not), 'carriers' for the carriers (both sides: their thin parts are single quads).
 * Transparent, so that what fades out blends away (each instance's opacity), writing depth as it goes. merged: for a mesh
 * that merges its draws (mergedBatch.ts), as for the caster.
 */
export function createLiftMaterial(kind: 'static' | 'carriers', u: LiftUniforms, merged = false): MeshStandardMaterial {
  const material = new MeshStandardMaterial({ roughness: 0.85, metalness: 0, transparent: true, depthWrite: true,
    side: kind === 'carriers' ? DoubleSide : FrontSide });
  const colours = {
    uParts: { value: (Object.keys(PART) as (keyof typeof PART)[]).sort((a, b) => PART[a] - PART[b]).map((k) => new Color(PART_COLOURS[k])) },
    uBodies: { value: BODY_COLOURS.map((c) => new Color(c)) },
    uSnowColour: { value: new Color(ROOF_SNOW_COLOUR) },
    uWindowColour: { value: new Color(WINDOW_COLOUR) },
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u, colours);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERTEX_PARS}`)
      .replace('#include <color_vertex>', VERTEX_COLOUR)
      .replace('#include <begin_vertex>', SINK);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAGMENT_PARS}`)
      .replace('#include <color_fragment>', COLOUR)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.3, lGlass);`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
totalEmissiveRadiance += uWindowColour * (${f(WINDOW_INTENSITY)} * lGlow);`);
    if (merged) shader.vertexShader = withCopies(shader.vertexShader);
    addSky(shader);
  };
  // One key for both: their programs differ only by what three keys anyway (sides, instance colours), so the carriers'
  // front faces share the models' program.
  material.customProgramCacheKey = () => 'garmisch-lift';
  return skyMaterial(material);
}

/**
 * The models' shadow-caster material: their shapes, sunk as drawn; lattice towers cut as the view cuts them, by the
 * shadow map's texels (struts wider than a texel cast their own shadows; thinner, the whole face casts).
 */
export function createLiftCasterMaterial(merged = false): MeshDepthMaterial {
  const material = new MeshDepthMaterial();
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aInfo;\nattribute vec4 aUv;\nvarying vec4 vLUv;\nvarying float vLPattern;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
vLUv = aUv;
vLPattern = aInfo.w;
#ifdef USE_BATCHING_COLOR
float lSink = getBatchingColor(getIndirectIndex(gl_DrawID)).y;
transformed.y -= aInfo.y * lSink;
// A closed lift's carrier fading away (liftView.ts: y is its presence less 1): its shadow shrinks away with it.
transformed *= 1.0 + min(lSink, 0.0);
#endif`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec4 vLUv;\nvarying float vLPattern;\n${LATTICE_GLSL}`)
      .replace('#include <alphatest_fragment>', `#include <alphatest_fragment>
if (vLPattern > ${f(PATTERN.lattice - 0.5)} && vLPattern < ${f(PATTERN.lattice + 0.5)}) {
  float lFx = max(fwidth(vLUv.x), 1e-4);
  float lFy = max(fwidth(vLUv.y), 1e-4);
  float lCover = max(liftLatticeLegs(vLUv.x, vLUv.z, lFx), liftLatticeBracing(vLUv.x, vLUv.y, vLUv.z, lFx, lFy));
  if (liftLatticeAlpha(lCover, liftLatticeFar(lFx, lFy)) < 0.5) discard;
}`);
    if (merged) shader.vertexShader = withCopies(shader.vertexShader);
  };
  material.customProgramCacheKey = () => 'garmisch-lift-caster';
  return material;
}

/**
 * How much of a cable's line is drawn at dist m from the eye: it fades out between its lift's distances (fadeFrom,
 * fadeTo) unless picked (picked 1: drawn whole at any distance), and never more than its lift's cables are shown
 * (shown, 0..1: liftView.ts holds a lift's cables back, at 0, while a station's building is not in, and fades them in
 * once released). A held lift's cables are not drawn, picked or not.
 */
export const CABLE_SHOWN_GLSL = /* glsl */ `
float liftCableFade(float dist, float fadeFrom, float fadeTo, float picked, float shown) {
  return max(1.0 - smoothstep(fadeFrom, fadeTo, dist), picked) * shown;
}`;

const CABLE_VERTEX = /* glsl */ `
attribute vec3 aPrev;
attribute vec3 aNext;
attribute float aSide;
// The cable's diameter (m), the distances (m) its line fades out between, and how much of its lift's cables is shown.
attribute vec4 aCable;
uniform vec2 uResolution;
uniform float uMinPx;
// The picked lift's vertices [first, end): drawn wider, in the pick colour, unfaded by distance.
uniform vec2 uPicked;
${CABLE_SHOWN_GLSL}
varying float vEdge;
varying float vHalf;
varying float vFade;
varying float vPicked;
varying vec3 vViewPosition;
#include <fog_pars_vertex>
void main() {
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  vViewPosition = -mvPosition.xyz;
  vec4 clip = projectionMatrix * mvPosition;
  // The cable's direction on screen: from this point to one a little further along it.
  float dist = length(mvPosition.xyz);
  vec3 along = aNext - aPrev;
  along = length(along) > 1e-6 ? normalize(along) : vec3(1.0, 0.0, 0.0);
  vec4 ahead = projectionMatrix * (modelViewMatrix * vec4(position + along * max(0.002 * dist, 0.01), 1.0));
  vec2 half_ = 0.5 * uResolution;
  vec2 dir = ahead.xy / ahead.w - clip.xy / clip.w;
  dir *= half_;
  dir = length(dir) > 1e-9 ? normalize(dir) : vec2(1.0, 0.0);
  // Its own width in device pixels there, at least uMinPx; pushed out by half of it plus a pixel for the antialiasing.
  float px = aCable.x * projectionMatrix[1][1] * half_.y / max(clip.w, 1e-3);
  float id = float(gl_VertexID);
  vPicked = id >= uPicked.x && id < uPicked.y ? 1.0 : 0.0;
  vHalf = 0.5 * max(px, mix(uMinPx, ${PICKED_CABLE_PX.toFixed(1)}, vPicked));
  float out_ = vHalf + 1.0;
  vEdge = aSide * out_;
  clip.xy += vec2(-dir.y, dir.x) * aSide * out_ / half_ * clip.w;
  gl_Position = clip;
  vFade = liftCableFade(dist, aCable.y, aCable.z, vPicked, aCable.w);
  #include <fog_vertex>
}`;

const CABLE_FRAGMENT = /* glsl */ `
uniform vec3 uColour;
uniform vec3 uPickColour;
varying float vEdge;
varying float vHalf;
varying float vFade;
varying float vPicked;
varying vec3 vViewPosition;
#include <common>
#include <fog_pars_fragment>
void main() {
  float cover = clamp(vHalf + 0.5 - abs(vEdge), 0.0, 1.0) * vFade;
  if (cover < 0.004) discard;
  // Picked: the pick colour inside a dark rim of about a pixel, which keeps it clear over snow and sky alike.
  float rim = smoothstep(vHalf - 1.5, vHalf - 0.5, abs(vEdge));
  gl_FragColor = vec4(mix(uColour, mix(uPickColour, uColour, rim), vPicked), cover);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

/** The cables' material: dark antialiased ribbons, blended, writing no depth, hazed like everything else. */
export function createCableMaterial(): ShaderMaterial {
  const material = new ShaderMaterial({
    uniforms: UniformsUtils.merge([UniformsLib.fog, {
      uResolution: { value: new Vector2(1, 1) }, uMinPx: { value: MIN_CABLE_PX }, uColour: { value: new Color(CABLE_COLOUR) },
      uPicked: { value: new Vector2(0, 0) }, uPickColour: { value: new Color(PICK_COLOURS.ring) },
    }]),
    vertexShader: CABLE_VERTEX, fragmentShader: CABLE_FRAGMENT,
    // Both faces: a ribbon's winding on screen depends on which way its cable runs across the view.
    transparent: true, depthWrite: false, fog: true, side: DoubleSide,
  });
  // The live sky's slab fog, as on everything else (live/skyGlsl.ts; the cables take no light, so no cloud shadow).
  material.onBeforeCompile = (shader) => addSky(shader);
  material.customProgramCacheKey = () => 'garmisch-lift-cable';
  return skyMaterial(material);
}
