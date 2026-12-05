/**
 * The buildings' materials: lit walls and roofs in fixed colours, snow on the shallow roof faces, lit windows at night,
 * and the screen-door fade between the near and far levels (lod.ts). Reads the attributes chunkGeometry.ts packs and,
 * per drawn cell, the BatchedMesh's instance colour: (near arrival fade, far arrival fade, 0, 1).
 *
 * Fading: each building fades as a whole, by the distance from the eye to its reference point (see chunkGeometry.ts).
 * A pixel of a building at near amount a (its near opacity times its cell's arrival fade) draws its near level where
 * the 4 × 4 Bayer threshold t at that pixel is below a, and its far level where t is at least a (and below the far
 * level's own amount): the two patterns are exact complements, stable from frame to frame while the camera stands
 * still. When the ranges change (buildingView.ts eases them over EASE_S), every building goes from its amounts at the
 * old ranges to those at the new ones in its own turn within the ease (EASE_TURN): nothing switches in one frame.
 * The casters draw the same pattern into the shadow map, so a building's shadow fades with it.
 */
import { Color, MeshDepthMaterial, MeshStandardMaterial, Vector2, Vector3, Vector4 } from 'three';
import { KIND_BRIDGE, KIND_WOOD } from './chunkGeometry';
import { FADE_FROM } from './lod';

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
/** Window glow, as emitted light. */
const WINDOW_INTENSITY = 1.6;
/** Windows: width and height, spacing along a wall, storey height, sill height above the storey's floor; share lit at night. */
export const WINDOW = { width: 1.2, height: 1.0, spacing: 3, storey: 2.8, sill: 0.9, lit: 0.4 } as const;
/** Share of buildings with no window lit at night; the others light more, so the town keeps WINDOW.lit on average. */
export const DARK_BUILDINGS = 0.35;
/** The walls' foot lies this far below the ground (the bake's plinth): storeys count from here up. */
const PLINTH_M = 1.0;
/**
 * Share of a fade band (lod.ts) over which each building fades on its own, at a place in the band its seed picks: the
 * opacities of lod.ts hold for the buildings of a band on average, each building passing in its own tenth of it.
 */
export const BUILDING_TURN = 0.1;
/** Share of a range ease (buildingView.ts EASE_S) over which each building goes from the old ranges to the new. */
export const EASE_TURN = 0.4;

export interface BuildingUniforms {
  /** The eye, world metres. */
  uEye: { value: Vector3 };
  /** The ranges eased from and to (see lod.ts): near from, near to, far from, far to, in metres. */
  uRanges: { value: Vector4 };
  /** How far the ease from the old ranges to the new has come, 0..1. */
  uEase: { value: number };
  /**
   * How far the far level casts shadows (eased with the ranges): from, to, in metres. Each far building's shadow
   * fades out over the band below it in its own turn (the far casters' share of the budget, buildingView.ts).
   */
  uCast: { value: Vector2 };
  /** How far night has come for the windows: 0 by day (none lit), 1 at night (WINDOW.lit of them lit). */
  uWindows: { value: number };
  /** The roof snow's slope threshold (see buildingRoofSnow): a later stage drives it from the snow model. */
  uRoofSnowMinNy: { value: number };
}

export function createBuildingUniforms(): BuildingUniforms {
  return { uEye: { value: new Vector3() }, uRanges: { value: new Vector4() }, uEase: { value: 1 }, uCast: { value: new Vector2() }, uWindows: { value: 0 },
    uRoofSnowMinNy: { value: ROOF_SNOW_MIN_NY } };
}

const f = (v: number) => v.toFixed(4);

/**
 * Golden-ratio steps that turn a building's seed into its places in the near and far fade bands and in a range ease.
 * The TS twin (buildingAmounts) uses the same.
 */
const SEED_NEAR = 0.618034;
const SEED_FAR = 0.7548777;
const SEED_EASE = 0.4142136;
const SEED_CAST = 0.3247180;

/** Fading by distance and by the range ease, levels and casters alike. */
const FADE_PARS = /* glsl */ `
attribute vec4 aInfo;
attribute vec2 aRef;
uniform vec3 uEye;
uniform vec4 uRanges;
uniform float uEase;
uniform vec2 uCast;
// Opacity in a range's fade band: 1 up to FADE_FROM of the range, 0 from the range on.
float buildingBand(float range, float d) {
  if (range <= 0.0) return 0.0;
  return clamp((range - d) / (range * ${f(1 - FADE_FROM)}), 0.0, 1.0);
}
// Within a fade (a band, or the ease) each building takes its turn: its own value runs from 0 to 1 over width of the
// fade, at a place its seed picks (0..1). So at any moment few buildings are part-drawn (screen-door), the rest whole.
float buildingTurn(float a, float seed, float width) {
  return clamp((a - seed * (1.0 - width)) / width, 0.0, 1.0);
}
// The near and far amounts of a building d from the eye: at the old ranges, at the new, and between in its turn.
vec2 buildingAmounts(float d, float seed) {
  float sn = fract(seed * ${SEED_NEAR.toFixed(7)});
  float sf = fract(seed * ${SEED_FAR.toFixed(7)});
  vec2 from = vec2(buildingTurn(buildingBand(uRanges.x, d), sn, ${f(BUILDING_TURN)}), buildingTurn(buildingBand(uRanges.z, d), sf, ${f(BUILDING_TURN)}));
  vec2 to = vec2(buildingTurn(buildingBand(uRanges.y, d), sn, ${f(BUILDING_TURN)}), buildingTurn(buildingBand(uRanges.w, d), sf, ${f(BUILDING_TURN)}));
  return mix(from, to, buildingTurn(uEase, fract(seed * ${SEED_EASE.toFixed(7)}), ${f(EASE_TURN)}));
}
// The drawn cell's arrival fades: x near, y far.
vec4 buildingCellState() {
#ifdef USE_BATCHING_COLOR
  return getBatchingColor(getIndirectIndex(gl_DrawID));
#else
  return vec4(1.0);
#endif
}
// The building's seed (12 bits).
float buildingSeed() { return mod(aInfo.y, 4096.0); }
// Where the vertex's building draws in the Bayer range: from x to y.
vec2 buildingDraw(bool far) {
  vec4 state = buildingCellState();
  vec3 ref = vec3(position.x + aRef.x / 32.0, position.y - aInfo.x / 32.0, position.z + aRef.y / 32.0);
  vec2 a = buildingAmounts(distance(ref, uEye), buildingSeed());
  float near = a.x * state.x;
  return far ? vec2(near, a.y * state.y) : vec2(0.0, near);
}
// A far building's shadow, 0..1: whole within the far casters' reach, fading out in its turn over the band below it.
float buildingCast() {
  vec3 ref = vec3(position.x + aRef.x / 32.0, position.y - aInfo.x / 32.0, position.z + aRef.y / 32.0);
  float d = distance(ref, uEye);
  float sc = fract(buildingSeed() * ${SEED_CAST.toFixed(7)});
  float from = buildingTurn(buildingBand(uCast.x, d), sc, ${f(BUILDING_TURN)});
  float to = buildingTurn(buildingBand(uCast.y, d), sc, ${f(BUILDING_TURN)});
  return mix(from, to, buildingTurn(uEase, fract(buildingSeed() * ${SEED_EASE.toFixed(7)}), ${f(EASE_TURN)}));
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
${FADE_PARS}
// The roof snow, decided here only: which faces carry it. Roof faces facing up more than uRoofSnowMinNy (raised faces,
// a tower's or a spire's, more than RAISED_SNOW_MIN_NY: their steep crowns all show tiles), and the top of a bridge deck.
// Its colour and the eave line under it: buildingRoofLook.
float buildingRoofSnow(float ny, float part, float kind, float raised) {
  if (kind > ${f(KIND_BRIDGE - 0.5)}) return ny > uRoofSnowMinNy ? 1.0 : 0.0;
  return part > 0.5 && ny > (raised > 0.5 ? ${f(RAISED_SNOW_MIN_NY)} : uRoofSnowMinNy) ? 1.0 : 0.0;
}`;

const VERTEX = (far: boolean) => /* glsl */ `
#if defined( USE_COLOR_ALPHA ) || defined( USE_COLOR )
vColor = vec4(1.0);
#endif
vDraw = buildingDraw(${far});
float bPart = mod(floor(aInfo.y / 4096.0), 2.0);
float bKind = floor(aInfo.y / 8192.0);
vBuilding = vec4(buildingSeed(), bPart, bKind, buildingRoofSnow(normal.y, bPart, bKind, bPart > 0.5 ? aInfo.z : 0.0));
vWall = vec4(aInfo.z / 16.0, aInfo.w / 16.0, aInfo.x / 32.0, aEave / 4.0);`;

const FRAGMENT_PARS = /* glsl */ `
varying vec2 vDraw;
varying vec4 vBuilding;
varying vec4 vWall;
uniform float uWindows;
uniform vec3 uRoofSnowColour;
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
vec3 bSurface = vBuilding.y > 0.5 && bKind < ${f(KIND_BRIDGE - 0.5)} ? uTileColour : bWall;
diffuseColor.rgb = buildingRoofLook(bSurface, vBuilding.w, bWallPart, vWall.w);
// Windows on walls only: not on roofs, snow or bridges.
float bGlow = bWallPart > 0.5 ? buildingWindows(vWall.x, vWall.y, vWall.z, vBuilding.x) : 0.0;
`;

const linear = (hex: string) => new Color(hex);

/** The material of one level: 'near' or 'far' (which also draws its share of the hand-over and fades out at its range). */
export function createBuildingMaterial(level: 'near' | 'far', u: BuildingUniforms): MeshStandardMaterial {
  const far = level === 'far';
  const material = new MeshStandardMaterial({ roughness: 0.92, metalness: 0 });
  const colours = {
    uRoofSnowColour: { value: linear(ROOF_SNOW_COLOUR) }, uTileColour: { value: linear(TILE_COLOUR) },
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
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${DISCARD}`)
      .replace('#include <color_fragment>', COLOUR)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
totalEmissiveRadiance += uWindowColour * (${f(WINDOW_INTENSITY)} * bGlow);`);
  };
  material.customProgramCacheKey = () => `garmisch-building-${level}`;
  return material;
}

/**
 * A level's caster depth material: each fragment is kept where its building draws that level (the same pattern as the
 * level's material, at the shadow map's pixels), so a building's shadow fades with its building, whichever level it is
 * drawn at. It reads position, the building's height and seed, its reference point and the cell's fades: no normals.
 * The far level's shadows also end at the far casters' reach (uCast), each building's in its own turn.
 */
export function createBuildingCasterMaterial(level: 'near' | 'far', u: BuildingUniforms): MeshDepthMaterial {
  const material = new MeshDepthMaterial();
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.vertexShader = shader.vertexShader
      .replace('#include <batching_pars_vertex>', `#include <batching_pars_vertex>\n${FADE_PARS}\nvarying vec2 vDraw;`)
      .replace('#include <begin_vertex>', level === 'far'
        ? '#include <begin_vertex>\nvDraw = buildingDraw(true);\nvDraw.y = mix(vDraw.x, vDraw.y, buildingCast());'
        : '#include <begin_vertex>\nvDraw = buildingDraw(false);');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${BAYER}\nvarying vec2 vDraw;`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\n${DISCARD}`);
  };
  material.customProgramCacheKey = () => `garmisch-building-caster-${level}`;
  return material;
}

/** The TS twin of the shader's buildingTurn. */
export function buildingTurn(a: number, seed: number, width: number): number {
  return Math.min(1, Math.max(0, (a - seed * (1 - width)) / width));
}

/** The TS twin of the shader's buildingBand. */
function band(range: number, d: number): number {
  return range <= 0 ? 0 : Math.min(1, Math.max(0, (range - d) / (range * (1 - FADE_FROM))));
}

/**
 * The TS twin of the shader's buildingAmounts: a building's near and far amounts (before its cell's arrival fades) at
 * distance d, with its 12-bit seed, ranges as uRanges (near from, near to, far from, far to), at ease 0..1.
 */
export function buildingAmounts(d: number, seed: number, ranges: { x: number; y: number; z: number; w: number }, ease: number): { near: number; far: number } {
  const fr = (v: number) => v - Math.floor(v);
  const sn = fr(seed * SEED_NEAR);
  const sf = fr(seed * SEED_FAR);
  const t = buildingTurn(ease, fr(seed * SEED_EASE), EASE_TURN);
  const at = (n: number, fa: number) => ({ near: buildingTurn(band(n, d), sn, BUILDING_TURN), far: buildingTurn(band(fa, d), sf, BUILDING_TURN) });
  const a = at(ranges.x, ranges.z);
  const b = at(ranges.y, ranges.w);
  return { near: a.near + (b.near - a.near) * t, far: a.far + (b.far - a.far) * t };
}
