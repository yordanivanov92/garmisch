/**
 * How a tree is drawn: as its mesh, or as an impostor card showing the baked frames (frames.ts), both through
 * MeshStandardMaterial so they take the scene's sun, sky, bounce light, shadows, fog and tone mapping exactly as the
 * terrain does, and both shading their surface with the same functions (SURFACE_GLSL), so the two agree:
 *
 * - Albedo: needles in uTreeNeedle, bark in uTreeBark times the bark texture's brightness; both darkened by the
 *   model's own vertex shade and by the occlusion importTrees.ts worked out (the crown's inside and lower boughs).
 *   Both kinds share one brightness (treeAlbedo(bright, needle)); the impostor atlas stores the brightness and the
 *   needle-ness (1 needles, 0 bark) as two channels, so filtering, mip levels and the bake's supersampling mix them as
 *   values and a needle/bark edge becomes a mix of the two colours, never a third.
 * - Snow: one uniform, uTreeSnow (0 green, 1 laden), plus a stable per-tree offset of ±TREE_SNOW_SPREAD from a hash
 *   of where the tree stands. It whitens surfaces by their snow catch: how far the surface faces up (the normal turned
 *   towards the viewer, so a bough seen from below stays green), how bright its albedo code is (darker: deeper in the
 *   crown, less sky), and a little noise fixed to the tree. Meshes work the catch out per pixel; impostors read it from
 *   the atlas, baked by the same function (filtered as a value, so creases between boughs never whiten). Snow is
 *   albedo, so it takes the sun, shade and dusk like the ground snow and never glows.
 * - Self-shadowing: none. Every tree casts its shadow as a card facing the light (2 triangles; meshes too), and a card
 *   is flat, so a tree that looked itself up in the shadow map would find half of itself behind its own card. So a
 *   tree's own shadow lookups are moved towards the light by its bounding radius: the tree sits in the shadow of the
 *   terrain and of its neighbours, not of itself. Its form comes from the occlusion term instead.
 * - Level changes: per instance, treeInstance = (atlas strip, lo, hi): each representation of a tree (its mesh, the
 *   bare tree's pruned mesh, a near or a far card) draws the pixels where a screen-space dither in [0, 1) is in its
 *   window [lo, hi). Windows that split [0, 1) between two representations cross-fade them without holes or overlap
 *   (levels.ts works them out). An empty window (lo >= hi) draws nothing in the view (its vertices collapse, so it
 *   costs no fragments), but a far card still casts the tree's shadow.
 *
 * Impostor card: the screen square round the tree's bounding sphere, built in the tree's own frame so the instance
 * matrix (position, yaw, height and girth) places it, and the forest's shrink-about-the-base fade (TreeShaderHook)
 * scales it like a mesh. A pixel blends the frames its view weighs (frames.ts). The view ray through it (worked out per
 * pixel, so exact under perspective) meets a proxy plane, upright through the trunk's axis (turning to face the view
 * only from near overhead), so every frame shows the trunk where the mesh has it, base included (a bare tree's plane
 * leans back from 45° up; see cardVertexGlsl). In the view the card's corners lie on that plane too, so the card's own
 * depth is the plane's: the trunk's, where it meets the ground. Its coverage is the largest of its frames' for the
 * bare tree, not their mean, so twigs that do not line up between two frames show whole in each instead of thinning
 * out (frames.ts blendCover).
 *
 * Two card programs, and what each reads per pixel per frame it weighs (1 to 4 frames, 2 or so on average):
 * - Far cards (createTreeImpostorMaterial, every tree): read each frame on the plane, A and B (2 reads, at most 8),
 *   and keep the card's own depth, so the GPU's early depth test still runs.
 * - Near cards (near: true; the largest cards on screen, at high and medium only): a spruce's frames are each followed
 *   along the ray to the surface that frame saw, by the depth baked with it (C), so their crowns line up and blend
 *   without ghosts; a bare tree's only round the trunk (TREE_TRUNK_WALK), its thin twigs would break up. They write
 *   the depth of the point each pixel shows (the surface the walk found; a bare tree, one step to the frame's depth
 *   there), so the ground and a wall cut the crown where they cut the mesh. 5 reads (bare tree 6), at most 24.
 * - Shadow pass (createTreeImpostorDepthMaterial): the light-facing card through the sphere's centre, each frame read
 *   on the plane, coverage only (A: 1 read, at most 4); the card's own depth.
 *
 * Alpha: with alpha to coverage, the cards and needle cards leave their partial coverage in the colour buffer's alpha.
 * The app's canvas is opaque, so that alpha is never used; a post-processing pass that renders the scene into its own
 * target must not composite that target by its alpha.
 */
import {
  Color, DoubleSide, FrontSide, MeshDepthMaterial, MeshStandardMaterial, Vector2, Vector3, Vector4, type IUniform, type Texture,
} from 'three';
import { frameWeightsGlsl, TREE_BLEND_COVER_GLSL } from './frames';
import { FRAME_PX, type StripLayout } from './textureMemory';
import { addSky, skyMaterial } from '../../live/skyGlsl';
import { snowGlsl, SNOW_UNIFORMS } from '../../snow/snowGlsl';
import { BARE_COLOURS } from '../../terrain/groundSnow';

/** Coverage at which a needle card or impostor pixel is opaque (alpha to coverage softens the edge on MSAA). */
export const TREE_ALPHA_CUT = 0.5;
/** Each frame's picture keeps this many texels free at its edges, so mip levels do not bleed between frames. */
export const FRAME_PAD_PX = 2;
/** Share of a frame's side the bounding sphere's diameter spans. */
export const FRAME_CONTENT = (FRAME_PX - 2 * FRAME_PAD_PX) / FRAME_PX;
/** The per-tree snow offset spans ± this. */
export const TREE_SNOW_SPREAD = 0.2;
export const TREE_SNOW_DEFAULT = 0.5;

/** Uniforms shared by every tree material; change them once for all. */
export interface TreeUniforms {
  /** 0 green, 1 fully laden. */
  uTreeSnow: IUniform<number>;
  /** How far the view looks straight down, 0 to 1, the same for every tree in a frame (spruceTopView). */
  uTreeTopView: IUniform<number>;
  uTreeNeedle: IUniform<Color>;
  uTreeBareNeedle: IUniform<Color>;
  uTreeBark: IUniform<Color>;
  uTreeSnowColour: IUniform<Color>;
  [name: string]: IUniform;
}

export function createTreeUniforms(): TreeUniforms {
  return {
    uTreeSnow: { value: TREE_SNOW_DEFAULT },
    uTreeTopView: { value: 0 },
    // A dark winter blue-green; the kit's needles are a saturated summer green.
    uTreeNeedle: { value: new Color('#2b4a36') },
    uTreeBareNeedle: { value: new Color(BARE_COLOURS.canopy) },
    // A calm grey-brown, nearer the app's rock than the kit's warm bark (warmer, lit by a low sun, it read as maroon).
    uTreeBark: { value: new Color('#57524c') },
    // The ground's snow (terrainMaterial.ts uSnowA).
    uTreeSnowColour: { value: new Color('#f6faff') },
  };
}

/**
 * Extra vertex code for every tree material (the forest's shrink-about-the-base fade): `pars` at the top, `vertex`
 * after `transformed` holds the vertex in the tree's own frame (before the instance matrix).
 */
export interface TreeShaderHook {
  pars: string;
  vertex: string;
  uniforms: Record<string, IUniform>;
  /** Distinguishes programs built with different hooks. */
  key: string;
}

const NO_HOOK: TreeShaderHook = { pars: '', vertex: '', uniforms: {}, key: '' };
const f = (v: number) => v.toFixed(6);

/** Surface shading shared by meshes, impostors and the bake. */
export const SURFACE_GLSL = /* glsl */ `
uniform float uTreeSnow;
uniform float uTreeTopView;
// (The needles' colour where the tree stands: TREE_SNOW_GLSL.)
flat varying vec3 vTreeNeedle;
uniform vec3 uTreeBark;
uniform vec3 uTreeSnowColour;

// The darkening the occlusion term gives: the crown's inside keeps a share of the light.
float treeOcclusionShade(float occlusion) {
  return mix(0.32, 1.0, sqrt(occlusion));
}

// Albedo from brightness (needles: the model's shade times occlusion, in [0, 1]; bark: that times twice the bark
// texture, in [0, 2)) and needle-ness (1 needles, 0 bark; between them, at an edge, a mix of the two).
vec3 treeAlbedo(float bright, float needle) {
  return bright * mix(uTreeBark, vTreeNeedle, needle);
}

float treeHash3(ivec3 p) {
  uint h = uint(p.x) * 0x8da6b343u ^ uint(p.y) * 0xd8163841u ^ uint(p.z) * 0xcb1ab31fu;
  h ^= h >> 13u; h *= 0x5bd1e995u; h ^= h >> 15u;
  return float(h & 0xffffffu) / 16777216.0;
}
// Value noise in [0, 1] with unit lattice spacing.
float treeNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 t = p - i;
  t = t * t * (3.0 - 2.0 * t);
  ivec3 c = ivec3(i);
  float a = mix(mix(treeHash3(c), treeHash3(c + ivec3(1, 0, 0)), t.x), mix(treeHash3(c + ivec3(0, 1, 0)), treeHash3(c + ivec3(1, 1, 0)), t.x), t.y);
  float b = mix(mix(treeHash3(c + ivec3(0, 0, 1)), treeHash3(c + ivec3(1, 0, 1)), t.x), mix(treeHash3(c + ivec3(0, 1, 1)), treeHash3(c + ivec3(1, 1, 1)), t.x), t.y);
  return mix(a, b, t.z);
}

// How readily snow lies on a surface, in [0, 1], from its normal (turned to the viewer, in the tree's frame), where it
// is on the tree (p, in the tree's frame, height 1) and its brightness (darker: deeper in the crown, less sky; the
// bark texture averages 0.5 x 2, so bark counts as its shade).
float treeSnowCatch(vec3 n, vec3 p, float bright) {
  float noise = treeNoise(p * 14.0) * 0.6 + treeNoise(p * 37.0) * 0.4;
  return clamp(0.22 + 0.42 * n.y + 0.30 * smoothstep(0.3, 0.9, min(bright, 1.0)) + 0.30 * (noise - 0.5), 0.0, 1.0);
}

// Albedo under snow: uTreeSnow plus the tree's own offset decides from what catch up the surface is white. Spruce
// catch runs from about 0.7 to 0.95 over most of the crown, so 0.25 whitens about a tenth of it, 0.5 a third, 1 four
// fifths (the shaded undersides stay green). The atlas's smaller mip levels keep each frame's spread of catch values
// (mips.ts), so the share of white is the same at every distance.
vec3 treeSnowy(vec3 albedo, float catchValue, float snowOffset) {
  float s = clamp(uTreeSnow + snowOffset, 0.0, 1.0);
  float edge = mix(1.0, 0.68, s);
  return mix(albedo, uTreeSnowColour, smoothstep(edge, edge + 0.05, catchValue) * step(0.001, s));
}
`;

/** SURFACE_GLSL's treeAlbedo in JS (linear RGB), for tests and tools. */
export function treeAlbedoOf(u: TreeUniforms, bright: number, needle: number): [number, number, number] {
  const b = u.uTreeBark.value;
  const n = u.uTreeNeedle.value;
  return [bright * (b.r + (n.r - b.r) * needle), bright * (b.g + (n.g - b.g) * needle), bright * (b.b + (n.b - b.b) * needle)];
}

/** Per-instance helpers for the vertex stage. */
const INSTANCE_GLSL = /* glsl */ `
attribute vec3 treeInstance;
mat4 treeWorld() {
  #ifdef USE_INSTANCING
    return modelMatrix * instanceMatrix;
  #else
    return modelMatrix;
  #endif
}
// The tree's stable snow offset, from a hash of where it stands.
float treeSnowOffset() {
  vec2 base = treeWorld()[3].xz;
  ivec3 c = ivec3(floor(base * 8.0), 0);
  uint h = uint(c.x) * 0x9e3779b1u ^ uint(c.y) * 0x85ebca77u;
  h ^= h >> 16u; h *= 0x7feb352du; h ^= h >> 15u;
  return (float(h & 0xffffu) / 65535.0 - 0.5) * ${f(2 * TREE_SNOW_SPREAD)};
}
`;

/**
 * The snow offset as the snow frames have it: uTreeSnow and the tree's own offset, by how much of the new snow there lies on
 * branches (treeSnow, cover.ts), read where the tree stands. 0 new snow: a green tree, its needles a greyer green than under
 * snow (uTreeBareNeedle, as the terrain's canopy); sets vTreeNeedle. After INSTANCE_GLSL.
 */
const TREE_SNOW_GLSL = /* glsl */ `
${snowGlsl}
uniform float uTreeSnow;
uniform vec3 uTreeNeedle;
uniform vec3 uTreeBareNeedle;
flat varying vec3 vTreeNeedle;
float treeSnowHere() {
  float laden = treeSnow(snowAt(treeWorld()[3].xz).z);
  vTreeNeedle = mix(uTreeBareNeedle, uTreeNeedle, laden);
  return (uTreeSnow + treeSnowOffset()) * laden - uTreeSnow;
}
`;

/** Moves this tree's shadow lookups towards the light by its bounding radius (see the header). */
const SHADOW_LOOKUP_GLSL = (radius: string) => /* glsl */ `
#include <worldpos_vertex>
#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
  // Towards the shadowing light: the shadow camera's depth axis, row 2 of its matrix (declared by three's
  // shadowmap_pars_vertex, so only here inside main).
  worldPosition.xyz -= normalize(vec3(directionalShadowMatrix[0][0][2], directionalShadowMatrix[0][1][2],
    directionalShadowMatrix[0][2][2])) * (${radius}) * length(treeWorld()[1].xyz);
#endif`;

/**
 * The forest's instanceColor is not a colour: r rank, g shade, b fade offset (forestView.ts). Three would multiply
 * the albedo by it, so its colour chunks are replaced: the shade (g) scales the albedo under the snow, and the rest is
 * left to the shrink hook. Without instanceColor the shade is 1.
 */
const SHADE_VERTEX_GLSL = /* glsl */ `
#ifdef USE_INSTANCING_COLOR
  vTreeShade = instanceColor.g;
#else
  vTreeShade = 1.0;
#endif`;

/** Screen-space dither in [0, 1) for the cross-fade between levels, and whether this pixel is in a window. */
const DITHER_GLSL = /* glsl */ `
float treeDither() {
  return fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
}
bool treeInWindow(vec2 win) {
  float d = treeDither();
  return d >= win.x && d < win.y;
}`;

/** Hemi-octahedral encoding of a unit vector with z >= 0 into [0, 1]^2, and back. */
export const HEMI_OCT_GLSL = /* glsl */ `
vec2 treeHemiOctEncode(vec3 n) {
  n.z = max(n.z, 0.0);
  vec2 p = n.xy / (abs(n.x) + abs(n.y) + n.z);
  return vec2(p.x + p.y, p.x - p.y) * 0.5 + 0.5;
}
vec3 treeHemiOctDecode(vec2 e) {
  vec2 t = e * 2.0 - 1.0;
  vec2 p = vec2(t.x + t.y, t.x - t.y) * 0.5;
  return normalize(vec3(p, 1.0 - abs(p.x) - abs(p.y)));
}`;

function applyHook(shader: { uniforms: Record<string, IUniform> }, hook: TreeShaderHook, uniforms: TreeUniforms, extra: Record<string, IUniform>): void {
  Object.assign(shader.uniforms, uniforms, hook.uniforms, extra);
}

export interface TreeMeshTextures { needleMask: Texture; bark: Texture }

/** Material for one variant's mesh (InstancedMesh or Mesh); its geometry comes from treeAssets.ts. */
export function createTreeMeshMaterial(uniforms: TreeUniforms, tex: TreeMeshTextures, sphere: { centreY: number; radius: number },
  hook: TreeShaderHook = NO_HOOK): MeshStandardMaterial {
  const m = new MeshStandardMaterial({
    roughness: 0.92, metalness: 0, side: DoubleSide, alphaTest: TREE_ALPHA_CUT, alphaToCoverage: true,
  });
  const own = { uTreeNeedleMask: { value: tex.needleMask }, uTreeBarkTex: { value: tex.bark }, uTreeSphere: { value: new Vector2(sphere.centreY, sphere.radius) } };
  m.onBeforeCompile = (shader) => {
    applyHook(shader, hook, uniforms, { ...own, ...SNOW_UNIFORMS });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
${INSTANCE_GLSL}
${TREE_SNOW_GLSL}
attribute vec3 treeVertex;
uniform vec2 uTreeSphere;
varying vec3 vTreeObjPos;
varying vec3 vTreeObjNormal;
varying vec3 vTreeVertex;
varying vec2 vTreeUv;
varying float vTreeSnowOffset;
varying vec2 vTreeWindow;
varying float vTreeShade;
${hook.pars}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
vTreeObjPos = position;
vTreeObjNormal = normal;
vTreeVertex = treeVertex;
vTreeUv = uv;
vTreeSnowOffset = treeSnowHere();
vTreeWindow = treeInstance.yz;
// Not drawn at all: no fragments.
if (treeInstance.y >= treeInstance.z) transformed = vec3(0.0);
${hook.vertex}`)
      .replace('#include <color_vertex>', SHADE_VERTEX_GLSL)
      .replace('#include <worldpos_vertex>', SHADOW_LOOKUP_GLSL('uTreeSphere.y'));
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
${SURFACE_GLSL}
${DITHER_GLSL}
uniform sampler2D uTreeNeedleMask;
uniform sampler2D uTreeBarkTex;
varying vec3 vTreeObjPos;
varying vec3 vTreeObjNormal;
varying vec3 vTreeVertex;
varying vec2 vTreeUv;
varying float vTreeSnowOffset;
varying vec2 vTreeWindow;
varying float vTreeShade;`)
      .replace('#include <color_fragment>', '')
      .replace('#include <map_fragment>', `
if (!treeInWindow(vTreeWindow)) discard;
bool treeLeaf = vTreeVertex.z > 0.5;
float treeShade = vTreeVertex.x * treeOcclusionShade(vTreeVertex.y);
float treeBright = treeLeaf ? treeShade : 2.0 * texture2D(uTreeBarkTex, vTreeUv).r * treeShade;
diffuseColor = vec4(treeAlbedo(treeBright, treeLeaf ? 1.0 : 0.0) * vTreeShade, treeLeaf ? texture2D(uTreeNeedleMask, vTreeUv).r : 1.0);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
vec3 treeObjN = normalize(vTreeObjNormal) * faceDirection;
// Snow lies along the tops of bare limbs: bark facing up catches more than its shade alone would give.
float treeBarkTop = treeLeaf ? 0.0 : ${f(TREE_BARK_SNOW)} * smoothstep(0.35, 0.8, treeObjN.y);
// Looking down from high above, needles catch less (TREE_SPRUCE_TOP_CATCH, as on the cards).
float treeTopCatch = treeLeaf ? ${f(TREE_SPRUCE_TOP_CATCH)} * uTreeTopView : 0.0;
diffuseColor.rgb = treeSnowy(diffuseColor.rgb, treeSnowCatch(treeObjN, vTreeObjPos, treeBright) + treeBarkTop - treeTopCatch, vTreeSnowOffset);`);
    addSky(shader);
  };
  m.customProgramCacheKey = () => `garmisch-tree-mesh${hook.key}`;
  return skyMaterial(m);
}

/** What the impostor materials need to know about the atlas. */
export interface TreeAtlas {
  /** RGBA8: frame-space normal (hemi-octahedral), snow catch, coverage. */
  a: Texture;
  /** RG8: brightness / 2 (treeAlbedo), needle-ness. */
  b: Texture;
  /** R8 at half a's size: the depth each frame saw. */
  c: Texture;
  /** Bounding sphere (centre y, radius) of the variant in each strip, top strip first. */
  spheres: { centreY: number; radius: number }[];
  /** Where each strip is, and the atlas's height (textureMemory.ts atlasLayout). */
  layout: { strips: StripLayout[]; height: number };
  /**
   * Per strip: whether a near card walks from the proxy plane to the frame's baked depth (true, for spruces: their
   * crown is a closed surface, which the walk finds), or reads the frame on the plane but round the trunk (false, for a
   * bare tree: the walk would land on the wrong one of its thin crossing branches, and its limbs are near the plane).
   */
  walk: boolean[];
}

/** The card's vertex code, shared by the view and the shadow pass: sets treeCardPos, treeCardDir and the frame varyings. */
function cardVertexGlsl(strips: number): { pars: string; main: string } {
  const pars = /* glsl */ `
${frameWeightsGlsl()}
uniform vec3 uTreeSpheres[${strips}];
uniform vec4 uTreeStrips[${strips}];
varying vec3 vTreeRayPos;
varying vec3 vTreeRayDir;
flat varying ivec4 vTreeFrames;
varying vec4 vTreeWeights;
flat varying vec4 vTreeStrip;
flat varying vec3 vTreeSphere;
flat varying vec3 vTreeProxyN;
`;
  const main = /* glsl */ `
int treeStrip = int(treeInstance.x + 0.5);
vTreeStrip = uTreeStrips[treeStrip];
vec3 treeSphere = uTreeSpheres[treeStrip];
vec3 treeC = vec3(0.0, treeSphere.x, 0.0);
mat4 treeW = treeWorld();
bool treePersp = isPerspectiveMatrix(projectionMatrix);
vec3 treeCamL = (inverse(treeW) * vec4(cameraPosition, 1.0)).xyz;
// Towards the viewer, in the tree's frame; an orthographic camera (the shadow pass) looks along its own axis.
vec3 treeCardDir = treePersp ? normalize(treeCamL - treeC)
  : normalize(inverse(mat3(treeW)) * vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]));
float treeFlat = length(treeCardDir.xz);
vec3 treeRight = treeFlat > 1e-5 ? vec3(treeCardDir.z, 0.0, -treeCardDir.x) / treeFlat : vec3(1.0, 0.0, 0.0);
vec3 treeUp = cross(treeCardDir, treeRight);
vec3 treeCardPos = treeC + (position.x * treeRight + position.y * treeUp) * (treeSphere.y / ${f(FRAME_CONTENT)});
ivec4 treeFr;
vec4 treeWt;
treeFrames(treeCardDir, treeFr, treeWt);
vTreeFrames = treeFr;
vTreeWeights = treeWt;
vTreeSphere = treeSphere;
// The proxy plane every frame is reprojected from, through the sphere's centre. For a spruce: upright through the
// axis, facing the view, so the trunk (on the axis) is where every frame shows it; it turns to face the view only near
// overhead, where an upright plane would run along the view ray. For a bare tree (read on the plane): upright too up
// to 45°, then leaning back half as far as the view by 60° and facing it from overhead, since its branches spread far
// from the axis and an upright plane seen from high above stretches them.
float treeSteep = smoothstep(${f(Math.sin((50 * Math.PI) / 180))}, ${f(Math.sin((80 * Math.PI) / 180))}, treeCardDir.y);
float treeLean = treeSphere.z > 0.5
  ? smoothstep(${f(Math.sin((62 * Math.PI) / 180))}, ${f(Math.sin((82 * Math.PI) / 180))}, treeCardDir.y)
  : smoothstep(${f(Math.sin((45 * Math.PI) / 180))}, ${f(Math.sin((60 * Math.PI) / 180))}, treeCardDir.y) * mix(0.5, 1.0, treeSteep);
vTreeProxyN = normalize(vec3(treeCardDir.x, treeCardDir.y * treeLean, treeCardDir.z));
// In the view, each corner slides along its view ray onto the proxy plane: the card covers the same pixels, and its
// depth is the plane's (the trunk's at the base). Clamped where a corner's ray runs nearly along the plane.
if (treePersp) {
  vec3 treeD = treeCardPos - treeCamL;
  float treeDn = dot(treeD, vTreeProxyN);
  float treeT = treeDn < -1e-6 ? dot(treeC - treeCamL, vTreeProxyN) / treeDn : ${f(TREE_CARD_SLIDE[1])};
  treeCardPos = treeCamL + treeD * clamp(treeT, ${f(TREE_CARD_SLIDE[0])}, ${f(TREE_CARD_SLIDE[1])});
}
// The view ray through this corner, in the tree's frame (both linear across the card, so exact when interpolated).
vTreeRayPos = treeCardPos;
vTreeRayDir = treePersp ? treeCardPos - treeCamL : -treeCardDir;
`;
  return { pars, main };
}

/** How far along its view ray a card corner may slide onto the proxy plane (times its distance on the square). */
export const TREE_CARD_SLIDE: readonly [number, number] = [0.5, 2];

/** Steps of the near cards' walk from the proxy plane to the surface a frame saw (see cardFragmentGlsl). */
export const TREE_DEPTH_STEPS = 2;
/** How far (in sphere radii) the walk may end from the depth the frame holds there and still count as a hit. */
export const TREE_DEPTH_TOLERANCE = 0.08;
/**
 * A near card of a strip that reads on the plane (the bare tree) still walks its trunk: fully where the walk ends
 * below the first of these heights (tree heights; its branches spread from about 0.32), not at all above the second,
 * eased between. Read on the plane, the trunk's base is far from it and lands low and wide when the view is between
 * frames.
 */
export const TREE_TRUNK_WALK: readonly [number, number] = [0.2, 0.32];

/** A bare tree's card coverage is multiplied by this (see cardFragmentGlsl). */
export const TREE_BARE_COVER_GAIN = 1.3;
/** Catch added to bark facing up on the meshes (snow along the tops of bare limbs). */
export const TREE_BARK_SNOW = 0.14;
/** Catch taken from a bare tree's card seen from straight above (its limbs all face up there). */
export const TREE_BARE_TOP_CATCH = 0.25;
/**
 * Catch taken from a spruce's needles when the view looks down from high above, cards and meshes alike: from overhead
 * the needles all face up and the frame is mostly snow, a flat pale star with no crown to it; with less of it white the
 * crown's dark mass and its lit and shaded sides show, snow dusting its tiers. It goes by the camera's tilt
 * (uTreeTopView, spruceTopView), the same for every tree in a frame, so a stand never shades from snowy far trees to
 * green ones under the eye.
 */
export const TREE_SPRUCE_TOP_CATCH = 0.07;
/** The camera's tilt (degrees above the horizon, seen from its target) over which TREE_SPRUCE_TOP_CATCH comes in. */
export const TREE_SPRUCE_TOP_TILT_DEG: readonly [number, number] = [60, 85];

/** uTreeTopView for a camera tilt (degrees): 0 up to TREE_SPRUCE_TOP_TILT_DEG[0], 1 from the second, smooth between. */
export function spruceTopView(tiltDeg: number): number {
  const [a, b] = TREE_SPRUCE_TOP_TILT_DEG;
  const t = Math.min(1, Math.max(0, (tiltDeg - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Which card program: far (read on the plane), near (walk, depth written), shadow (coverage only, on the plane). */
export type CardPass = 'far' | 'near' | 'shadow';

/**
 * The atlas lookup: sets treeCover, treeX (the point shown, from the sphere's centre; near only) and, but for the
 * shadow pass, treeAlbedoValue, treeN (in the tree's frame) and treeCatch. `early` runs once the derivatives are taken
 * (the view's window discard), so every texture read has its gradients from pixels that were all still running.
 */
function cardFragmentGlsl(pass: CardPass, early = ''): { pars: string; main: string } {
  const surface = pass !== 'shadow';
  const pars = /* glsl */ `
${frameWeightsGlsl()}
${HEMI_OCT_GLSL}
uniform sampler2D uTreeAtlasA;
${surface ? 'uniform sampler2D uTreeAtlasB;' : ''}
${pass === 'near' ? 'uniform sampler2D uTreeAtlasC;' : ''}
varying vec3 vTreeRayPos;
varying vec3 vTreeRayDir;
flat varying ivec4 vTreeFrames;
varying vec4 vTreeWeights;
flat varying vec4 vTreeStrip;
flat varying vec3 vTreeSphere;
flat varying vec3 vTreeProxyN;
${TREE_BLEND_COVER_GLSL}
// A frame's texel in the atlas: its slot in the strip (vTreeStrip: top and height as shares of the atlas, columns,
// rows), uv across the frame.
vec2 treeAtlasUv(int frame, vec2 uv) {
  float cols = vTreeStrip.z;
  vec2 cell = (vec2(mod(float(frame), cols), floor(float(frame) / cols)) + clamp(uv, 0.0, 1.0)) / vTreeStrip.zw;
  return vec2(cell.x, vTreeStrip.x + cell.y * vTreeStrip.y);
}
// Where the view ray through this pixel meets the plane through the sphere's centre with normal pn, from the centre.
vec3 treeOnPlane(vec3 c, vec3 pn) {
  return vTreeRayPos + vTreeRayDir * (dot(c - vTreeRayPos, pn) / dot(vTreeRayDir, pn)) - c;
}
`;
  // Each frame with a weight is read where the view ray meets the proxy plane. A near card then follows it along the
  // ray to the surface that frame saw (for the bare tree only round its trunk, TREE_TRUNK_WALK): TREE_DEPTH_STEPS times
  // to the depth the frame holds where the ray then is. Texture gradients come from the plane, which moves smoothly
  // across the pixels. Coverage: see treeBlendCover.
  const near = /* glsl */ `
  vec3 x = treePlaneX;
  float along = dot(vTreeRayDir, dk);
  for (int i = 0; i < ${TREE_DEPTH_STEPS}; i++) {
    vec2 at = treeAtlasUv(fr, 0.5 + vec2(dot(x, rk), dot(x, uk)) * treeUvScale);
    x += vTreeRayDir * (((textureGrad(uTreeAtlasC, at, gx, gy).r * 2.0 - 1.0) * vTreeSphere.y - dot(x, dk)) / along);
  }
  vec2 at = treeAtlasUv(fr, 0.5 + vec2(dot(x, rk), dot(x, uk)) * treeUvScale);
  float depth = (textureGrad(uTreeAtlasC, at, gx, gy).r * 2.0 - 1.0) * vTreeSphere.y;
  // Where the walk ends on a surface at another depth than the ray's, it did not find what the frame saw along this
  // ray (the frame does not see it: under the lowest boughs, round the crown's edge): read the frame on the plane.
  bool hit = abs(depth - dot(x, dk)) <= ${f(TREE_DEPTH_TOLERANCE)} * vTreeSphere.y;
  // The share of the walk this strip takes: all of it, or (reading on the plane) only round the trunk.
  float keep = hit ? (treeWalk ? 1.0 : 1.0 - smoothstep(${f(TREE_TRUNK_WALK[0])}, ${f(TREE_TRUNK_WALK[1])}, x.y + vTreeSphere.x)) : 0.0;
  if (keep < 1.0) {
    x = mix(treePlaneX, x, keep);
    at = treeAtlasUv(fr, 0.5 + vec2(dot(x, rk), dot(x, uk)) * treeUvScale);
    if (!treeWalk) depth = (textureGrad(uTreeAtlasC, at, gx, gy).r * 2.0 - 1.0) * vTreeSphere.y;
  }`;
  const main = /* glsl */ `
vec3 treeC = vec3(0.0, vTreeSphere.x, 0.0);
float treeUvScale = ${f(FRAME_CONTENT)} * 0.5 / vTreeSphere.y;
vec3 treePlaneX = treeOnPlane(treeC, vTreeProxyN);
vec3 treeXx = dFdx(treePlaneX);
vec3 treeXy = dFdy(treePlaneX);
${early}
bool treeWalk = vTreeSphere.z > 0.5;
vec2 treeGs = vec2(1.0 / vTreeStrip.z, vTreeStrip.y / vTreeStrip.w) * treeUvScale;
float treeCover = 0.0;
float treeSum = 0.0;
${pass === 'near' ? 'vec3 treeX = vec3(0.0);' : ''}
${surface ? 'vec3 treeAlbedoValue = vec3(0.0); vec3 treeN = vec3(0.0); float treeCatch = 0.0;' : ''}
for (int k = 0; k < 4; k++) {
  float w = vTreeWeights[k];
  if (w <= 0.0) continue;
  int fr = vTreeFrames[k];
  vec3 dk; vec3 rk; vec3 uk;
  treeFrameBasis(fr, dk, rk, uk);
  vec2 gx = vec2(dot(treeXx, rk), dot(treeXx, uk)) * treeGs;
  vec2 gy = vec2(dot(treeXy, rk), dot(treeXy, uk)) * treeGs;
  ${pass === 'near' ? near : 'vec2 at = treeAtlasUv(fr, 0.5 + vec2(dot(treePlaneX, rk), dot(treePlaneX, uk)) * treeUvScale);'}
  vec4 a = textureGrad(uTreeAtlasA, at, gx, gy);
  treeCover = treeBlendCover(treeWalk, treeCover, a.a, w);
  float c = a.a * w + 1e-6;
  treeSum += c;
  ${pass === 'near' ? `// Read on the plane, the picture's depth is still the frame's: one step to it gives the point for the depth buffer.
  treeX += (treeWalk ? x : x + vTreeRayDir * ((depth - dot(x, dk)) / along)) * c;` : ''}
  ${surface ? `vec3 nf = treeHemiOctDecode(a.xy);
  vec2 bn = textureGrad(uTreeAtlasB, at, gx, gy).rg;
  treeAlbedoValue += treeAlbedo(2.0 * bn.r, bn.g) * c;
  treeN += (rk * nf.x + uk * nf.y + dk * nf.z) * c;
  treeCatch += a.z * c;` : ''}
}
// A bare tree's limbs are a texel or two wide in its frames; magnified, their coverage dips under the cut between
// texels and a limb breaks into dashes, thinner than the pruned mesh it takes over from. Its coverage is raised.
if (!treeWalk) treeCover = min(1.0, treeCover * ${f(TREE_BARE_COVER_GAIN)});
${surface ? `// Seen from high above, every limb of a bare tree faces up and its frame is nearly all snow: a white star on the
// ground. Its catch is lowered as the view steepens, so the limbs stay mostly bark.
// A spruce's needles likewise, less (see TREE_SPRUCE_TOP_CATCH).
treeCatch -= treeWalk ? ${f(TREE_SPRUCE_TOP_CATCH)} * uTreeTopView
  : ${f(TREE_BARE_TOP_CATCH)} * smoothstep(0.5, 0.9, -normalize(vTreeRayDir).y);` : ''}
${pass === 'near' ? 'treeX /= treeSum;' : ''}
${surface ? 'treeAlbedoValue /= treeSum; treeCatch /= treeSum;' : ''}
`;
  return { pars, main };
}

/** The uniforms the card lookup reads from the atlas. */
function atlasUniforms(atlas: TreeAtlas): Record<string, IUniform> {
  const h = atlas.layout.height;
  return {
    uTreeAtlasA: { value: atlas.a }, uTreeAtlasB: { value: atlas.b }, uTreeAtlasC: { value: atlas.c },
    uTreeSpheres: { value: atlas.spheres.map((sp, i) => new Vector3(sp.centreY, sp.radius, atlas.walk[i] ? 1 : 0)) },
    uTreeStrips: { value: atlas.layout.strips.map((st) => new Vector4(st.y / h, st.height / h, st.cols, st.rows)) },
  };
}

/**
 * Material for the impostor cards of every variant in the atlas (one InstancedMesh, the geometry from
 * createImpostorGeometry). Per instance: treeInstance = (atlas strip, lo, hi). Far cards by default; `near` for the
 * near cards, which walk to each frame's depth and write the depth of what they show (see the header).
 */
export function createTreeImpostorMaterial(uniforms: TreeUniforms, atlas: TreeAtlas, hook: TreeShaderHook = NO_HOOK,
  near = false): MeshStandardMaterial {
  const strips = atlas.spheres.length;
  const m = new MeshStandardMaterial({
    roughness: 0.92, metalness: 0, side: FrontSide, alphaTest: TREE_ALPHA_CUT, alphaToCoverage: true,
    // The shadow pass takes its culling from this material (three turns FrontSide into BackSide there), not from the
    // depth material: the light-facing card must not be culled.
    shadowSide: DoubleSide,
  });
  const own = atlasUniforms(atlas);
  const v = cardVertexGlsl(strips);
  const fr = cardFragmentGlsl(near ? 'near' : 'far', 'if (!treeInWindow(vTreeWindow)) discard;');
  // The depth of the point this pixel shows, not of the card: the ground hides the root flare below it as it hides the
  // mesh's, and a card on a slope or by a building meets them where the tree does. Along the view ray, view depth
  // grows with the distance from the camera (the card's point is at 1).
  const depth = /* glsl */ `
if (isOrthographic) {
  gl_FragDepth = gl_FragCoord.z;
} else {
  vec3 treeCamL = vTreeRayPos - vTreeRayDir;
  float treeViewZ = -vViewPosition.z * dot(treeX + treeC - treeCamL, vTreeRayDir) / dot(vTreeRayDir, vTreeRayDir);
  vec2 treeClipZw = vec2(projectionMatrix[2][2], projectionMatrix[2][3]) * treeViewZ + vec2(projectionMatrix[3][2], projectionMatrix[3][3]);
  gl_FragDepth = clamp(0.5 + 0.5 * treeClipZw.x / treeClipZw.y, 0.0, 1.0);
}`;
  m.onBeforeCompile = (shader) => {
    applyHook(shader, hook, uniforms, { ...own, ...SNOW_UNIFORMS });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
${INSTANCE_GLSL}
${TREE_SNOW_GLSL}
${v.pars}
varying mat3 vTreeToView;
varying float vTreeSnowOffset;
varying vec2 vTreeWindow;
varying float vTreeShade;
${hook.pars}`)
      .replace('#include <beginnormal_vertex>', `${v.main}
vec3 objectNormal = treeCardDir;
#ifdef USE_TANGENT
  vec3 objectTangent = vec3(1.0, 0.0, 0.0);
#endif`)
      .replace('#include <begin_vertex>', `vec3 transformed = treeCardPos;
// Not drawn in the view (an empty window): no fragments.
if (treeInstance.y >= treeInstance.z) transformed = vec3(0.0);
// treeW holds the model matrix already.
vTreeToView = mat3(viewMatrix) * transpose(inverse(mat3(treeW)));
vTreeSnowOffset = treeSnowHere();
vTreeWindow = treeInstance.yz;
${hook.vertex}`)
      .replace('#include <color_vertex>', SHADE_VERTEX_GLSL)
      .replace('#include <worldpos_vertex>', SHADOW_LOOKUP_GLSL('treeSphere.y'));
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
${SURFACE_GLSL}
${DITHER_GLSL}
${fr.pars}
${near ? 'uniform mat4 projectionMatrix;' : ''}
varying mat3 vTreeToView;
varying float vTreeSnowOffset;
varying vec2 vTreeWindow;
varying float vTreeShade;`)
      .replace('#include <color_fragment>', '')
      .replace('#include <map_fragment>', `
${fr.main}
${near ? depth : ''}
diffuseColor = vec4(treeAlbedoValue * vTreeShade, treeCover);
vec3 treeObjN = normalize(treeN + vec3(0.0, 1e-5, 0.0));`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
normal = normalize(vTreeToView * treeObjN);
diffuseColor.rgb = treeSnowy(diffuseColor.rgb, treeCatch, vTreeSnowOffset);`);
    addSky(shader);
  };
  m.customProgramCacheKey = () => `garmisch-tree-impostor-${near ? 'near' : 'far'}-${strips}${hook.key}`;
  return skyMaterial(m);
}

/**
 * Shadow caster for the impostor cards (the far set's customDepthMaterial): each card faces the light and shows the
 * frames for the light's direction, read on the plane, coverage only. Every tree casts, whatever its window.
 */
export function createTreeImpostorDepthMaterial(atlas: TreeAtlas, hook: TreeShaderHook = NO_HOOK): MeshDepthMaterial {
  const strips = atlas.spheres.length;
  const m = new MeshDepthMaterial({ side: DoubleSide });
  const own = atlasUniforms(atlas);
  const v = cardVertexGlsl(strips);
  const fr = cardFragmentGlsl('shadow');
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, hook.uniforms, own);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
${INSTANCE_GLSL}
${v.pars}
${hook.pars}`)
      .replace('#include <begin_vertex>', `${v.main}
vec3 transformed = treeCardPos;
${hook.vertex}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
${fr.pars}`)
      .replace('#include <alphatest_fragment>', `${fr.main}
if (treeCover < ${f(TREE_ALPHA_CUT)}) discard;`);
  };
  m.customProgramCacheKey = () => `garmisch-tree-impostor-depth-${strips}${hook.key}`;
  return m;
}
