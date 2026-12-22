/**
 * The shadow filter: shadows whose edges go soft with the distance from what casts them. It takes the place of the
 * lookup in three's shadow include (ShaderChunk.shadowmap_pars_fragment), so every material that takes shadows has it,
 * with no code of its own; its one uniform comes with the live sky's include (live/skyGlsl.ts addSky), which they all
 * carry (without it the uniform is 0: three's lookup).
 *
 * three's lookup, 5 compares on a disc FILTER_TEXELS wide, is as sharp for a shadow cast from a kilometre away as for a
 * chimney's. The sun is a disc: a shadow's edge from there is blurred over 9 m, wider than the gaps between crowns, so a
 * forest on a ridge throws one soft shade into the valley. Sharp, every crown and gap of it shows, drawn out several
 * times over by the low sun: long pale feathers on the snow.
 *
 * A compare lookup (sampler2DShadow) does not tell how far the caster is, but a compare for a point moved towards the
 * light sees only what stands beyond it. So a fragment looks twice:
 *   - at the far casters: up to 8 compares on a disc FAR_RADIUS_M wide, each for the point moved towards the light by
 *     FAR_FROM_M (the disc's centre) to FAR_ALL_M (its edge). The ground's own slope lies nearer than that, so a wide
 *     disc brings no acne;
 *   - as three does, at all casters; and where the far ones let part of the light through, there again at those beyond
 *     FAR_ALL_M alone: what this lookup lets through and the other does not, casters nearby hold back.
 * The light is the product. A caster between the two distances is in both, so no light leaks past one: its shadow has
 * its sharp edge and a soft fringe round it.
 *
 * Compares a fragment (three's: 5): `half` 9 where no far caster is near, 4 in the full shade of far ones, 18 along such
 * a shade's soft edge; `whole` 13, 8 and 18; `off` 5. Which is a uniform: every quality draws with the same programs,
 * and a quality change makes none. Off as well where three's disc is as wide as the far one, zoomed out: there it is as
 * soft, and the two are the same.
 */
import { ShaderChunk, Vector4 } from 'three';

/** Radius of three's disc, in shadow-map texels: the softness of a shadow cast from nearby. */
export const FILTER_TEXELS = 3;
/** Radius (m) of the disc the far casters are looked up on: the sun's own at 2 km. Less leaves some of the feathers. */
export const FAR_RADIUS_M = 9;
/** Casters nearer than this (m, towards the light) stay sharp; those beyond FAR_ALL_M are soft altogether. */
export const FAR_FROM_M = 120;
export const FAR_ALL_M = 400;

/** How the far casters are looked up: not; half the disc, and the other half where the first finds an edge; all of it. */
const MODES = { off: 0, half: 1, whole: 2 } as const;
export type ShadowFilter = keyof typeof MODES;

/** x: the far disc's radius, a share of the map's side; y, z: FAR_FROM_M and FAR_ALL_M in the map's depth; w: MODES. */
export const SHADOW_UNIFORMS = { uShadowFar: { value: new Vector4() } };

/** Fits the filter to the shadow box: its half-size and depth (m) and the map's texels a side. */
export function fitShadowFilter(filter: ShadowFilter, half: number, depth: number, mapSize: number): void {
  const on = FILTER_TEXELS * ((2 * half) / mapSize) < FAR_RADIUS_M;
  SHADOW_UNIFORMS.uShadowFar.value.set(FAR_RADIUS_M / (2 * half), FAR_FROM_M / depth, FAR_ALL_M / depth, on ? MODES[filter] : 0);
}

/** shadowLit: the share of the light that reaches a point (at: its place in the map and depth, the bias in it). */
export const SHADOW_GLSL = /* glsl */ `
#if NUM_DIR_LIGHT_SHADOWS > 0
uniform vec4 uShadowFar;
// 4 of the far disc's 8 lookups, every other one, spread all round it: from: 0 or 1.
float shadowFarFour( sampler2DShadow shadowMap, vec3 at, float phi, int from ) {
  float lit = 0.0;
  for ( int i = from; i < 8; i += 2 ) {
    vec2 o = vogelDiskSample( i, 8, phi );
    lit += texture( shadowMap, at + vec3( o * uShadowFar.x, - mix( uShadowFar.y, uShadowFar.z, dot( o, o ) ) ) );
  }
  return lit * 0.25;
}
float shadowLit( sampler2DShadow shadowMap, vec3 at, vec2 radius, float phi ) {
  float farLit = 1.0;
  if ( uShadowFar.w > 0.5 ) {
    farLit = shadowFarFour( shadowMap, at, phi, 1 );
    if ( uShadowFar.w > 1.5 || ( farLit > 0.0 && farLit < 1.0 ) ) farLit = 0.5 * ( farLit + shadowFarFour( shadowMap, at, phi, 0 ) );
    if ( farLit <= 0.0 ) return 0.0;
  }
  float lit = 0.0;
  float beyond = 0.0;
  for ( int i = 0; i < 5; i ++ ) {
    vec3 near = at + vec3( vogelDiskSample( i, 5, phi ) * radius, 0.0 );
    lit += texture( shadowMap, near );
    if ( farLit < 1.0 ) beyond += texture( shadowMap, vec3( near.xy, near.z - uShadowFar.z ) );
  }
  return farLit < 1.0 ? farLit * ( 1.0 - ( beyond - lit ) * 0.2 ) : lit * 0.2;
}
#endif
`;

/** three's shadow include with shadowLit in the place of its lookup; throws if three's no longer has it there. */
export function withShadowFilter(chunk: string): string {
  const fn = chunk.indexOf('float getShadow( sampler2DShadow shadowMap');
  const start = chunk.indexOf('shadow = (', fn);
  const last = ') * 0.2;';
  const end = chunk.indexOf(last, start);
  const lookup = chunk.slice(start, end);
  if (fn < 0 || start < 0 || end < 0 || lookup.split('texture( shadowMap').length !== 6 || !lookup.includes('vogelDiskSample( 4, 5, phi ) * radius')) {
    throw new Error("three's shadow lookup has changed: src/sky/shadowFilter.ts must follow it");
  }
  return `${chunk.slice(0, fn)}${SHADOW_GLSL}${chunk.slice(fn, start)}#if NUM_DIR_LIGHT_SHADOWS > 0
				shadow = shadowLit( shadowMap, shadowCoord.xyz, radius, phi );
				#else
				${lookup}${last}
				#endif${chunk.slice(end + last.length)}`;
}

(ShaderChunk as Record<string, string>).shadowmap_pars_fragment = withShadowFilter(ShaderChunk.shadowmap_pars_fragment);
