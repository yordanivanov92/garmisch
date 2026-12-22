/**
 * The buildings' materials: lit walls and roofs in fixed colours, snow on the shallow roof faces, lit windows at night,
 * and the screen-door fade between the near and far levels. Reads the attributes chunkGeometry.ts packs; per drawn
 * cell, the BatchedMesh's instance colour: (near arrival fade, far arrival fade, the chunk's first building id, far
 * shadow fade); and per building, its fades in the state texture (uState, written by buildingView.ts): the share of it
 * drawn at the near level (R) and how far it is drawn at all (G), 0..255.
 *
 * Each building is on one level, decided by the view; it goes to the other over a fixed time (buildingView.ts FADE_S)
 * through the screen-door: a pixel of a building at near amount a (its near fade times its cell's arrival fade) draws
 * its near level where the 4 × 4 Bayer threshold t at that pixel is below a, and its far level where t is at least a
 * (and below its far amount). The two patterns are exact complements. Once a fade has run its time, the building is
 * wholly one level: a resting camera shows no building part-drawn. The casters draw the same pattern into the shadow
 * map, so a building's shadow goes with it; a far cell's shadow comes and goes in each building's own turn (SEED_CAST).
 */
import { Color, DataTexture, MeshDepthMaterial, MeshStandardMaterial, NearestFilter, RGBAFormat, UnsignedByteType, Vector3 } from 'three';
import { KIND_BRIDGE, KIND_WOOD } from './chunkGeometry';
import { addSky, skyMaterial } from '../live/skyGlsl';
import { snowGlsl, SNOW_UNIFORMS } from '../snow/snowGlsl';

/** Roof faces whose normal points up more steeply than this (ny) carry snow; steeper ones show their tiles. */
export const ROOF_SNOW_MIN_NY = 0.42;
/** Raised roof faces (a tower's, a spire's: chunkGeometry.ts RAISED_M) carry snow only above this. */
export const RAISED_SNOW_MIN_NY = 0.6;
/**
 * Snow on roofs: a little greyer and cooler than the ground's (#f6faff..#e2eefc), so a roof reads as an object, not as
 * a hole in the town.
 */
export const ROOF_SNOW_COLOUR = '#dfe5ec';
/** Under the roof line, a wall darkens over this many metres (at least about a pixel): the eave's shadow. */
export const EAVE_M = 0.6;
/** How much darker the wall is right under the roof line. */
export const EAVE_DARK = 0.45;
export const TILE_COLOUR = '#6e4b3c';
/**
 * Bare roofs from METAL_FROM_M up (the huts, the lift stations): grey sheet metal. In the valley each roof goes a part of the
 * way there by its seed (METAL_IN_VALLEY), weathered tile, slate and tin side by side. Only with the snow model.
 */
export const METAL_COLOUR = '#787d82';
export const METAL_FROM_M = 1200;
export const METAL_IN_VALLEY: readonly [number, number] = [0.25, 0.8];
/**
 * Roofs do not all lose their snow at once (their pitch, what lies under them): each building reads the water content on
 * its roof as this much more or less than the ground's, by its seed.
 */
export const ROOF_SNOW_SPREAD = 0.35;
export const WALL_COLOURS = ['#f2ede4', '#ebe1cf', '#dccbb0', '#cdb796'] as const;
/**
 * Huts (chunkGeometry.ts buildingKind): weathered timber, a muted grey-brown. Chosen by how it renders, tone mapping
 * and post-processing included: the walls of Garmisch from 1500 m at noon and at a low sun and of Partenkirchen from
 * 400 m, drawn all in this colour and all in the strongest plaster (#cdb796), are less saturated in this colour (median
 * 0.11–0.15 against 0.17–0.20). (#b57a4a rendered as a saturated orange; #8c7b69 was as saturated as the plaster.)
 */
export const WOOD_COLOUR = '#8f8070';
/** Bridge decks and sides: a neutral concrete grey. */
export const BRIDGE_COLOUR = '#9c9b97';
export const WINDOW_COLOUR = '#ffcf7a';
/**
 * The foot of every building reaches the terrain as drawn. The terrain is drawn on coarser grids farther off
 * (cdlod.ts), metres off the ground the bake stood each building on: on a crest or a summit it is drawn lower, and a
 * building there would stand over it on its plinth, in the air. So each building's lowest vertices (its plinth's foot)
 * go down by perM × (distance from the eye − fromM): a skirt. Where the drawn ground is higher, the skirt is under it and
 * hidden (every point under the terrain's height field is, from an eye above it); where it is lower, the skirt reaches
 * down to it, drawn in ROCK_COLOUR, so the summit's buildings stand on rock. perM bounds the terrain's drawn error over
 * the distance. Both numbers are empirical, not derived: perM is 2× the largest error measured, 0.0094 × the distance
 * at any quality, over the views tests/unit/grounding.test.ts samples (the four presets and the review views but
 * classic-night, each portrait and landscape) on the current bake; a re-bake or another view may need it measured
 * again (that test fails if a building's foot ends over the drawn ground). Within fromM the terrain is drawn finely
 * enough (the plinth's metre covers it), and close-up buildings keep their bake. Bridges have none: they stand open
 * underneath.
 */
export const BUILDING_SKIRT = { perM: 0.02, fromM: 500 } as const;
/** How far a building's foot goes down at `distance` metres from the eye (BUILDING_SKIRT). */
export function buildingSkirt(distance: number): number {
  return BUILDING_SKIRT.perM * Math.max(0, distance - BUILDING_SKIRT.fromM);
}
/** The skirt under a building, where the drawn terrain lies below it: the terrain's rock (terrainMaterial.ts uRockA/B). */
export const ROCK_COLOUR = '#857c7a';
/** The same with the snow model: between BARE_COLOURS.rock and rockDark (terrain/groundSnow.ts). */
const BARE_ROCK_COLOUR = '#a3a29c';
/** Window glow, as emitted light. */
const WINDOW_INTENSITY = 1.6;
/** Windows: width and height, spacing along a wall, storey height, sill height above the storey's floor; share lit at night. */
export const WINDOW = { width: 1.2, height: 1.0, spacing: 3, storey: 2.8, sill: 0.9, lit: 0.4 } as const;
/** Share of buildings with no window lit at night; the others light more, so the town keeps WINDOW.lit on average. */
export const DARK_BUILDINGS = 0.35;
/** The walls' foot lies this far below the ground (the bake's plinth): storeys count from here up. */
const PLINTH_M = 1.0;
/** Texels per row of the state texture (one per building, by id). */
export const STATE_WIDTH = 256;

export interface BuildingUniforms {
  /**
   * Each building's fades, by id (texel id % STATE_WIDTH, row id / STATE_WIDTH): R the share drawn at the near level, G
   * how far it is drawn at all, 0..255 (buildingView.ts writes it).
   */
  uState: { value: DataTexture };
  /** How far night has come for the windows: 0 by day (none lit), 1 at night (WINDOW.lit of them lit). */
  uWindows: { value: number };
  /** The roof snow's slope threshold (see buildingRoofSnow): a later stage drives it from the snow model. */
  uRoofSnowMinNy: { value: number };
  /** The view's eye (world): the skirts go by the distance from it, in the shadow pass too (BUILDING_SKIRT). */
  uBuildingEye: { value: Vector3 };
}

/** A state texture for this many buildings, all 0. */
export function createBuildingStateTexture(buildings: number): DataTexture {
  const rows = Math.max(1, Math.ceil(buildings / STATE_WIDTH));
  const t = new DataTexture(new Uint8Array(STATE_WIDTH * rows * 4), STATE_WIDTH, rows, RGBAFormat, UnsignedByteType);
  t.magFilter = NearestFilter;
  t.minFilter = NearestFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

export function createBuildingUniforms(): BuildingUniforms {
  return { uState: { value: createBuildingStateTexture(1) }, uWindows: { value: 0 }, uRoofSnowMinNy: { value: ROOF_SNOW_MIN_NY },
    uBuildingEye: { value: new Vector3() } };
}

const f = (v: number) => v.toFixed(4);

/**
 * Golden-ratio steps that turn a building's seed into its place in the near and far hand-over bands (buildingView.ts)
 * and its turn as a far cell's shadow comes or goes.
 */
export const SEED_NEAR = 0.618034;
export const SEED_FAR = 0.7548777;
export const SEED_CAST = 0.3247180;

/** The vertex's world position, after begin_vertex (the batching matrix is main()'s, from batching_vertex). */
const SKIRT_WORLD = /* glsl */ `
#ifdef USE_BATCHING
vec3 bWorld = (modelMatrix * batchingMatrix * vec4(transformed, 1.0)).xyz;
#else
vec3 bWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;
#endif`;

/** A building's draw range from its fades and its cell's, levels and casters alike. */
const FADE_PARS = /* glsl */ `
attribute vec4 aInfo;
attribute vec2 aRef;
uniform sampler2D uState;
// The drawn cell: x its near arrival fade, y its far one, z its chunk's first building id, w its far shadow fade.
vec4 buildingCellState() {
#ifdef USE_BATCHING_COLOR
  return getBatchingColor(getIndirectIndex(gl_DrawID));
#else
  return vec4(1.0, 1.0, 0.0, 1.0);
#endif
}
// The vertex's building id on the map: its chunk's first id plus its index in the chunk (12 bits of aInfo.y).
float buildingId(vec4 cell) { return cell.z + mod(aInfo.y, 4096.0); }
// Its seed, 0..4095 (chunkGeometry.ts buildingSeed is the twin).
float buildingSeedOf(float id) {
  uint h = (uint(id + 0.5) ^ 0x9e3779b9u) * 0x85ebca6bu;
  h ^= h >> 13u;
  h *= 0xc2b2ae35u;
  h ^= h >> 16u;
  return float(h & 4095u);
}
uniform vec3 uBuildingEye;
// The level drawn: 1 far, 0 near (a uniform, so that both levels share one program).
uniform float uBuildingFar;
// How far below its place a vertex is drawn: a building's lowest vertices (aInfo.x 0) go down by its skirt
// (BUILDING_SKIRT); not a bridge's (kind ${KIND_BRIDGE}).
// world: the vertex's world position (SKIRT_WORLD).
float buildingSkirtAt(vec3 world) {
  if (aInfo.x > 0.5 || floor(aInfo.y / 8192.0) > ${f(KIND_BRIDGE - 0.5)}) return 0.0;
  return ${f(BUILDING_SKIRT.perM)} * max(0.0, distance(world, uBuildingEye) - ${f(BUILDING_SKIRT.fromM)});
}
// Where the vertex's building draws in the Bayer range: from x to y.
vec2 buildingDraw(bool far, vec4 cell, float id) {
  int i = int(id + 0.5);
  vec2 a = texelFetch(uState, ivec2(i % ${STATE_WIDTH}, i / ${STATE_WIDTH}), 0).rg;
  float near = a.x * cell.x;
  return far ? vec2(near, a.y * cell.y) : vec2(0.0, near);
}`;

const BAYER = /* glsl */ `
float buildingBayer(vec2 p) {
  const float m[16] = float[16](0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
  ivec2 i = ivec2(mod(floor(p), 4.0));
  return (m[i.x + 4 * i.y] + 0.5) / 16.0;
}`;

const DISCARD = /* glsl */ `
float bThreshold = buildingBayer(gl_FragCoord.xy);
if (bThreshold < vDraw.x || bThreshold >= vDraw.y) discard;`;

const VERTEX_PARS = /* glsl */ `
attribute float aEave;
uniform float uRoofSnowMinNy;
varying vec2 vDraw;
varying vec4 vBuilding;
varying vec4 vWall;
varying float vMetal;
${FADE_PARS}
${snowGlsl}
// The roof snow, decided here only: which faces carry it. Roof faces facing up more than uRoofSnowMinNy (raised faces,
// a tower's or a spire's, more than RAISED_SNOW_MIN_NY: their steep crowns all show tiles), and the top of a bridge deck.
// Its colour and the eave line under it: buildingRoofLook.
float buildingRoofSnow(float ny, float part, float kind, float raised) {
  if (kind > ${f(KIND_BRIDGE - 0.5)}) return ny > uRoofSnowMinNy ? 1.0 : 0.0;
  return part > 0.5 && ny > (raised > 0.5 ? ${f(RAISED_SNOW_MIN_NY)} : uRoofSnowMinNy) ? 1.0 : 0.0;
}`;

const VERTEX = /* glsl */ `
#if defined( USE_COLOR_ALPHA ) || defined( USE_COLOR )
vColor = vec4(1.0);
#endif
vec4 bCell = buildingCellState();
float bId = buildingId(bCell);
vDraw = buildingDraw(uBuildingFar > 0.5, bCell, bId);
float bPart = mod(floor(aInfo.y / 4096.0), 2.0);
float bKind = floor(aInfo.y / 8192.0);
vBuilding = vec4(buildingSeedOf(bId), bPart, bKind, buildingRoofSnow(normal.y, bPart, bKind, bPart > 0.5 ? aInfo.z : 0.0));
vWall = vec4(aInfo.z / 16.0, aInfo.w / 16.0, aInfo.x / 32.0, aEave / 4.0);`;

const FRAGMENT_PARS = /* glsl */ `
varying vec2 vDraw;
varying vec4 vBuilding;
varying vec4 vWall;
varying float vMetal;
uniform float uWindows;
uniform vec3 uMetalColour;
uniform vec3 uRoofSnowColour;
uniform vec3 uTileColour;
uniform vec3 uWallColours[4];
uniform vec3 uWoodColour;
uniform vec3 uBridgeColour;
uniform vec3 uWindowColour;
uniform vec3 uRockColour;
uniform vec3 uBareRockColour;
uniform float uSnowModel;
${BAYER}
float buildingHash(uint a, uint b, uint c) {
  uint h = (a * 73856093u) ^ (b * 19349663u) ^ (c * 83492791u);
  h ^= h >> 16; h *= 0x85ebca6bu; h ^= h >> 13; h *= 0xc2b2ae35u; h ^= h >> 16;
  return float(h) / 4294967295.0;
}
// The roof snow's look (which faces carry it: buildingRoofSnow): the surface under snow amount snow, and on walls the
// eave line, darker over the EAVE_M (at least about a pixel) under the roof line, below metres under it.
vec3 buildingRoofLook(vec3 surface, float snow, float wall, float below) {
  float line = max(${f(EAVE_M)}, 1.2 * fwidth(below));
  float eave = wall * (1.0 - smoothstep(0.5 * line, line, below));
  return mix(surface, uRoofSnowColour, snow) * (1.0 - ${f(EAVE_DARK)} * eave);
}
// Share of the walls' area that windows cover.
const float WINDOW_SHARE = ${f((WINDOW.width / WINDOW.spacing) * (WINDOW.height / WINDOW.storey))};
// The share of its windows a building lights at night: none in DARK_BUILDINGS of them, the others more (up to all),
// WINDOW.lit times lit on average over the town. (The seed arrives interpolated, a hair off its whole value: rounded.)
float buildingLitShare(float seed, float lit) {
  float h = buildingHash(uint(seed + 0.5), 4099u, 4099u);
  return h < ${f(DARK_BUILDINGS)} ? 0.0 : min(1.0, lit * 2.0 * (h - ${f(DARK_BUILDINGS)}) / ${f((1 - DARK_BUILDINGS) ** 2)});
}
// Lit window light on a wall at u metres along it (of len), h above the building's lowest vertex: windows centred along
// the wall, one per storey, lit by the building's hash. A window smaller than about 1.2 pixels is drawn that big, with
// its light spread over what it covers: far off, the lit windows stay points of light holding the light they give,
// stable as the camera moves. Where the windows' cells themselves shrink under about two pixels, the wall glows
// evenly instead, with all of its windows' light.
float buildingWindows(float u, float len, float h, float seed) {
  float lit = ${f(WINDOW.lit)} * uWindows;
  if (lit <= 0.0) return 0.0;
  float litHere = buildingLitShare(seed, lit);
  if (litHere <= 0.0) return 0.0;
  const vec2 CELL = vec2(${f(WINDOW.spacing)}, ${f(WINDOW.storey)});
  const vec2 SIZE = vec2(${f(WINDOW.width)}, ${f(WINDOW.height)});
  float count = floor((len - 0.6) / CELL.x);
  vec2 p = vec2(u - 0.5 * (len - count * CELL.x), h - ${f(PLINTH_M)});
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
  float on = buildingHash(uint(seed + 0.5), uint(max(cell.x, 0.0)), uint(max(cell.y, 0.0))) < litHere ? 1.0 : 0.0;
  return mix(inside * on * gain, even, blur);
}`;

const COLOUR = /* glsl */ `
float bKind = vBuilding.z;
float bWallPart = vBuilding.y < 0.5 && bKind < ${f(KIND_BRIDGE - 0.5)} ? 1.0 : 0.0;
vec3 bWall = bKind < 3.5 ? uWallColours[int(bKind + 0.5)] : (bKind < ${f(KIND_WOOD + 0.5)} ? uWoodColour : uBridgeColour);
vec3 bSurface = vBuilding.y > 0.5 && bKind < ${f(KIND_BRIDGE - 0.5)} ? mix(uTileColour, uMetalColour, vMetal) : bWall;
diffuseColor.rgb = buildingRoofLook(bSurface, vBuilding.w, bWallPart, vWall.w);
// Under the building's lowest vertex: its skirt, rock (BUILDING_SKIRT).
float bRock = 1.0 - step(0.0, vWall.z);
diffuseColor.rgb = mix(diffuseColor.rgb, mix(uRockColour, uBareRockColour, uSnowModel), bRock);
// Windows on walls only: not on roofs, snow, bridges or the skirt.
float bGlow = bWallPart > 0.5 && bRock < 0.5 ? buildingWindows(vWall.x, vWall.y, vWall.z, vBuilding.x) : 0.0;
`;

const linear = (hex: string) => new Color(hex);

/** The material of one level: 'near' or 'far' (which also draws its share of the hand-over and fades out at its range).
 *  Both levels share one program: the level is a uniform of each material (uBuildingFar). */
export function createBuildingMaterial(level: 'near' | 'far', u: BuildingUniforms): MeshStandardMaterial {
  const material = new MeshStandardMaterial({ roughness: 0.92, metalness: 0 });
  const colours = {
    uBuildingFar: { value: level === 'far' ? 1 : 0 },
    uRoofSnowColour: { value: linear(ROOF_SNOW_COLOUR) }, uTileColour: { value: linear(TILE_COLOUR) }, uMetalColour: { value: linear(METAL_COLOUR) },
    uWallColours: { value: WALL_COLOURS.map(linear) }, uWoodColour: { value: linear(WOOD_COLOUR) },
    uBridgeColour: { value: linear(BRIDGE_COLOUR) }, uWindowColour: { value: linear(WINDOW_COLOUR) },
    uRockColour: { value: linear(ROCK_COLOUR) }, uBareRockColour: { value: linear(BARE_ROCK_COLOUR) },
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u, colours, SNOW_UNIFORMS);
    shader.vertexShader = shader.vertexShader
      // After the batching functions, which the fade reads.
      .replace('#include <batching_pars_vertex>', `#include <batching_pars_vertex>\n${VERTEX_PARS}`)
      .replace('#include <color_vertex>', VERTEX)
      // The skirt (BUILDING_SKIRT): the foot goes down, and its height above the building's lowest vertex goes below 0.
      .replace('#include <begin_vertex>', `#include <begin_vertex>
${SKIRT_WORLD}
float bSkirt = buildingSkirtAt(bWorld);
// The roof's snow by the snow frames where the building stands, and what a bare one is of (METAL_FROM_M, by its lowest vertex).
vec4 bSnow = snowAt(bWorld.xz);
vBuilding.w *= roofSnow(bSnow.x * (1.0 + ${f(ROOF_SNOW_SPREAD)} * (vBuilding.x / 2047.5 - 1.0)));
vMetal = uSnowModel * (bWorld.y - vWall.z >= ${f(METAL_FROM_M)} ? 1.0 : mix(${f(METAL_IN_VALLEY[0])}, ${f(METAL_IN_VALLEY[1])}, fract(vBuilding.x * 0.6180)));
transformed.y -= bSkirt;
vWall.z -= bSkirt;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAGMENT_PARS}`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${DISCARD}`)
      .replace('#include <color_fragment>', COLOUR)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
totalEmissiveRadiance += uWindowColour * (${f(WINDOW_INTENSITY)} * bGlow);`);
    addSky(shader);
  };
  material.customProgramCacheKey = () => 'garmisch-building';
  return skyMaterial(material);
}

/**
 * A level's caster depth material: each fragment is kept where its building draws that level (the same pattern as the
 * level's material, at the shadow map's pixels), so a building's shadow goes with its building, whichever level it is
 * drawn at. It reads position, the building's index, the state texture and the cell's fades: no normals. A far cell's
 * shadow comes and goes with its cell's far shadow fade (instance colour w), each building in its own turn.
 */
export function createBuildingCasterMaterial(level: 'near' | 'far', u: BuildingUniforms): MeshDepthMaterial {
  const material = new MeshDepthMaterial();
  // the level as a uniform: both levels' casters share one program
  const own = { uBuildingFar: { value: level === 'far' ? 1 : 0 } };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u, own);
    shader.vertexShader = shader.vertexShader
      .replace('#include <batching_pars_vertex>', `#include <batching_pars_vertex>\n${FADE_PARS}\nvarying vec2 vDraw;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
vec4 bCell = buildingCellState();
float bId = buildingId(bCell);
vDraw = buildingDraw(uBuildingFar > 0.5, bCell, bId);
if (uBuildingFar > 0.5 && fract(buildingSeedOf(bId) * ${SEED_CAST.toFixed(7)}) >= bCell.w) vDraw.y = vDraw.x;
${SKIRT_WORLD}
transformed.y -= buildingSkirtAt(bWorld);`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${BAYER}\nvarying vec2 vDraw;`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${DISCARD}`);
  };
  material.customProgramCacheKey = () => 'garmisch-building-caster';
  return material;
}
