/**
 * The buildings' materials: lit walls and roofs in fixed colours, snow on the shallow roof faces, lit windows at night,
 * and the screen-door fade between the near and far levels (lod.ts). Reads the attributes chunkGeometry.ts packs and,
 * per drawn cell, the BatchedMesh's instance colour: (near arrival fade, far arrival fade, 0, 1).
 *
 * Fading: each building fades as a whole, by the distance from the eye to its reference point (see chunkGeometry.ts).
 * A pixel of a building at near amount a (near opacity times the cell's arrival fade) draws its near level where the
 * 4 × 4 Bayer threshold t at that pixel is below a, and its far level where t is at least a (and below the far level's
 * own fade-out): the two patterns are exact complements, stable from frame to frame while the camera stands still.
 */
import { Color, MeshDepthMaterial, MeshStandardMaterial, Vector3 } from 'three';
import { KIND_BRIDGE, KIND_WOOD } from './chunkGeometry';
import { FADE_FROM } from './lod';

/** Roof faces whose normal points up more steeply than this (ny) carry snow; steeper ones show their tiles. */
export const ROOF_SNOW_MIN_NY = 0.42;
export const SNOW_COLOUR = '#f4f8fc';
export const TILE_COLOUR = '#6e4b3c';
export const WALL_COLOURS = ['#f2ede4', '#ebe1cf', '#dccbb0', '#cdb796'] as const;
export const WOOD_COLOUR = '#b57a4a';
/** Bridge decks and sides: a neutral concrete grey. */
export const BRIDGE_COLOUR = '#9c9b97';
export const WINDOW_COLOUR = '#ffcf7a';
/** Window glow, as emitted light. */
const WINDOW_INTENSITY = 1.6;
/** Windows: width and height, spacing along a wall, storey height, sill height above the storey's floor; share lit at night. */
export const WINDOW = { width: 1.2, height: 1.0, spacing: 3, storey: 2.8, sill: 0.9, lit: 0.4 } as const;
/** The walls' foot lies this far below the ground (the bake's plinth): storeys count from here up. */
const PLINTH_M = 1.0;
/**
 * Share of a fade band (lod.ts) over which each building fades on its own, at a place in the band its seed picks: the
 * opacities of lod.ts hold for the buildings of a band on average, each building passing in its own tenth of it.
 */
export const BUILDING_TURN = 0.1;
/** The even glow of walls whose windows are too small to draw, as a share of the light those windows give. */
const EVEN_GLOW = 0.6;

export interface BuildingUniforms {
  /** The eye, world metres. */
  uEye: { value: Vector3 };
  /** Near and far ranges in metres (fitted to the budget; see lod.ts). */
  uNearRange: { value: number };
  uFarRange: { value: number };
  /** How far night has come for the windows: 0 by day (none lit), 1 at night (WINDOW.lit of them lit). */
  uWindows: { value: number };
  /** The one place the roof snow is decided (see buildingRoofSnow): a later stage drives it from the snow model. */
  uRoofSnowMinNy: { value: number };
}

export function createBuildingUniforms(): BuildingUniforms {
  return { uEye: { value: new Vector3() }, uNearRange: { value: 0 }, uFarRange: { value: 0 }, uWindows: { value: 0 },
    uRoofSnowMinNy: { value: ROOF_SNOW_MIN_NY } };
}

const f = (v: number) => v.toFixed(4);

/** Fading by distance, both levels and the caster: the GLSL twin of lod.ts nearOpacity and the far fade-out. */
const FADE_PARS = /* glsl */ `
uniform vec3 uEye;
uniform float uNearRange;
uniform float uFarRange;
float buildingNearOpacity(float d) {
  if (uNearRange <= 0.0) return 0.0;
  return clamp((uNearRange - d) / (uNearRange * ${f(1 - FADE_FROM)}), 0.0, 1.0);
}
float buildingFarOut(float d) {
  if (uFarRange <= 0.0) return 0.0;
  return clamp((uFarRange - d) / (uFarRange * ${f(1 - FADE_FROM)}), 0.0, 1.0);
}
// Within a fade band each building takes its turn: its own opacity runs from 1 to 0 over BUILDING_TURN of the band, at
// a place its seed picks (0..1). So at any moment few buildings are part-drawn (screen-door), the rest whole, and a
// band across a town does not show as a dotted ring.
float buildingTurn(float a, float seed) {
  return clamp((a - seed * ${f(1 - BUILDING_TURN)}) / ${f(BUILDING_TURN)}, 0.0, 1.0);
}
// The drawn cell's arrival fades: x near, y far.
vec4 buildingCellState() {
#ifdef USE_BATCHING_COLOR
  return getBatchingColor(getIndirectIndex(gl_DrawID));
#else
  return vec4(1.0);
#endif
}`;

const BAYER = /* glsl */ `
float buildingBayer(vec2 p) {
  const float m[16] = float[16](0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
  ivec2 i = ivec2(mod(floor(p), 4.0));
  return (m[i.x + 4 * i.y] + 0.5) / 16.0;
}`;

const VERTEX_PARS = /* glsl */ `
attribute vec4 aInfo;
attribute vec2 aRef;
uniform float uRoofSnowMinNy;
varying vec2 vDraw;
varying vec4 vBuilding;
varying vec3 vWall;
${FADE_PARS}
// Whether a face carries snow: roof faces, and the top of a bridge deck, that face up more than uRoofSnowMinNy.
float buildingRoofSnow(float ny, float part, float kind) {
  return (part > 0.5 || kind > ${KIND_BRIDGE - 0.5}) && ny > uRoofSnowMinNy ? 1.0 : 0.0;
}`;

const VERTEX = (far: boolean) => /* glsl */ `
#if defined( USE_COLOR_ALPHA ) || defined( USE_COLOR )
vColor = vec4(1.0);
#endif
vec4 bState = buildingCellState();
float bHeight = aInfo.x / 32.0;
vec3 bRef = vec3(position.x + aRef.x / 32.0, position.y - bHeight, position.z + aRef.y / 32.0);
float bDistance = distance(bRef, uEye);
float bSeed = mod(aInfo.y, 4096.0);
float bNear = buildingTurn(buildingNearOpacity(bDistance), fract(bSeed * 0.6180340)) * bState.x;
vDraw = ${far ? 'vec2(bNear, buildingTurn(buildingFarOut(bDistance), fract(bSeed * 0.7548777)) * bState.y)' : 'vec2(0.0, bNear)'};
float bPart = mod(floor(aInfo.y / 4096.0), 2.0);
float bKind = floor(aInfo.y / 8192.0);
vBuilding = vec4(bSeed, bPart, bKind, buildingRoofSnow(normal.y, bPart, bKind));
vWall = vec3(aInfo.z / 16.0, aInfo.w / 16.0, bHeight);`;

const FRAGMENT_PARS = /* glsl */ `
varying vec2 vDraw;
varying vec4 vBuilding;
varying vec3 vWall;
uniform float uWindows;
uniform vec3 uSnowColour;
uniform vec3 uTileColour;
uniform vec3 uWallColours[4];
uniform vec3 uWoodColour;
uniform vec3 uBridgeColour;
uniform vec3 uWindowColour;
${BAYER}
float buildingHash(uint a, uint b, uint c) {
  uint h = (a * 73856093u) ^ (b * 19349663u) ^ (c * 83492791u);
  h ^= h >> 16; h *= 0x85ebca6bu; h ^= h >> 13; h *= 0xc2b2ae35u; h ^= h >> 16;
  return float(h) / 4294967295.0;
}
// Share of the walls' area that glows: windows of the lit share.
const float WINDOW_SHARE = ${f((WINDOW.width / WINDOW.spacing) * (WINDOW.height / WINDOW.storey))};
// Lit window light on a wall at u metres along it (of len), h above the building's lowest vertex: windows centred along
// the wall, one per storey; where a window spans less than about two pixels the wall glows evenly instead, by about the
// share of it that windows of the lit share would cover (no sparkle as the camera moves).
float buildingWindows(float u, float len, float h, float seed) {
  float lit = ${f(WINDOW.lit)} * uWindows;
  if (lit <= 0.0) return 0.0;
  float count = floor((len - 0.6) / ${f(WINDOW.spacing)});
  float x = u - 0.5 * (len - count * ${f(WINDOW.spacing)});
  float y = h - ${f(PLINTH_M)};
  vec2 w = max(fwidth(vec2(x, y)), vec2(1e-4));
  // Each building lights its own share of windows, half to one and a half times the lit share: a town far off, glowing
  // evenly, is then a scatter of brighter and darker houses rather than one wash. The even glow is kept below what its
  // windows give (EVEN_GLOW): spread over a whole wall, their light would read as a painted wall.
  float litHere = lit * (0.5 + buildingHash(uint(seed + 0.5), 4099u, 4099u));
  float even = ${f(EVEN_GLOW)} * WINDOW_SHARE * litHere;
  float blur = smoothstep(0.35, 0.7, max(w.x, w.y));
  if (count < 1.0) return even * blur;
  float cell = floor(x / ${f(WINDOW.spacing)});
  float storey = floor(y / ${f(WINDOW.storey)});
  float fx = x - cell * ${f(WINDOW.spacing)};
  float fy = y - storey * ${f(WINDOW.storey)};
  float halfGap = ${f((WINDOW.spacing - WINDOW.width) / 2)};
  float cx = clamp(min(fx - halfGap, ${f(WINDOW.spacing)} - halfGap - fx) / w.x + 0.5, 0.0, 1.0);
  float cy = clamp(min(fy - ${f(WINDOW.sill)}, ${f(WINDOW.sill + WINDOW.height)} - fy) / w.y + 0.5, 0.0, 1.0);
  float inside = cell >= 0.0 && cell < count && storey >= 0.0 ? cx * cy : 0.0;
  // (The seed arrives interpolated, a hair off its whole value: rounded, or windows would flicker pixel by pixel.)
  float on = buildingHash(uint(seed + 0.5), uint(max(cell, 0.0)), uint(max(storey, 0.0))) < litHere ? 1.0 : 0.0;
  return mix(inside * on, even, blur);
}`;

const COLOUR = /* glsl */ `
float bKind = vBuilding.z;
vec3 bWall = bKind < 3.5 ? uWallColours[int(bKind + 0.5)] : (bKind < ${f(KIND_WOOD + 0.5)} ? uWoodColour : uBridgeColour);
vec3 bSurface = vBuilding.y > 0.5 && bKind < ${f(KIND_BRIDGE - 0.5)} ? uTileColour : bWall;
diffuseColor.rgb = mix(bSurface, uSnowColour, vBuilding.w);
// Windows on walls only: not on roofs, snow or bridges.
float bGlow = vBuilding.y < 0.5 && bKind < ${f(KIND_BRIDGE - 0.5)} ? buildingWindows(vWall.x, vWall.y, vWall.z, vBuilding.x) : 0.0;
`;

const linear = (hex: string) => new Color(hex);

/** The material of one level: 'near' or 'far' (which also draws its share of the hand-over and fades out at its range). */
export function createBuildingMaterial(level: 'near' | 'far', u: BuildingUniforms): MeshStandardMaterial {
  const far = level === 'far';
  const material = new MeshStandardMaterial({ roughness: 0.92, metalness: 0 });
  const colours = {
    uSnowColour: { value: linear(SNOW_COLOUR) }, uTileColour: { value: linear(TILE_COLOUR) },
    uWallColours: { value: WALL_COLOURS.map(linear) }, uWoodColour: { value: linear(WOOD_COLOUR) },
    uBridgeColour: { value: linear(BRIDGE_COLOUR) }, uWindowColour: { value: linear(WINDOW_COLOUR) },
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u, colours);
    shader.vertexShader = shader.vertexShader
      // After the batching functions, which the fade reads.
      .replace('#include <batching_pars_vertex>', `#include <batching_pars_vertex>\n${VERTEX_PARS}`)
      .replace('#include <color_vertex>', VERTEX(far));
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAGMENT_PARS}`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
float bThreshold = buildingBayer(gl_FragCoord.xy);
if (bThreshold < vDraw.x || bThreshold >= vDraw.y) discard;`)
      .replace('#include <color_fragment>', COLOUR)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
totalEmissiveRadiance += uWindowColour * (${f(WINDOW_INTENSITY)} * bGlow);`);
  };
  material.customProgramCacheKey = () => `garmisch-building-${level}`;
  return material;
}

/**
 * The near caster's depth material: each fragment is kept in the screen-door pattern of its near opacity (by its own
 * distance from the eye) times its cell's arrival fade, so a building's shadow fades out with its near level and the
 * far level casts none.
 */
export function createBuildingCasterMaterial(u: BuildingUniforms): MeshDepthMaterial {
  const material = new MeshDepthMaterial();
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.vertexShader = shader.vertexShader
      .replace('#include <batching_pars_vertex>', `#include <batching_pars_vertex>\n${FADE_PARS}\nvarying float vCasterNear;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
vCasterNear = buildingNearOpacity(distance(position, uEye)) * buildingCellState().x;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${BAYER}\nvarying float vCasterNear;`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
if (buildingBayer(gl_FragCoord.xy) >= vCasterNear) discard;`);
  };
  material.customProgramCacheKey = () => 'garmisch-building-caster';
  return material;
}
