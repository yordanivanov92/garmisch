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
 * The light is the product. A caster between the two distances is in both: its shadow has its sharp edge and a soft
 * fringe round it.
 *
 * The far disc alone would let light into full shade where one long slope is the caster, its far part over the point and
 * its near part, which the moved compare passes by, over the disc's edge: pale streaks on the snow below it. So where
 * three's lookup finds shade, each far compare that finds light looks once more on its way there: at HELD_AT of its place
 * on the disc, moved HELD_FROM as far. A caster there holds it back.
 *
 * Compares a fragment (three's: 5): `half` 9 where no far caster is near, 4 in the full shade of far ones, 13 on the
 * bright side of such a shade's soft edge, 18 and one for each far compare in the light (26 at most) on its dark side;
 * `whole` 13, 8, 13 and the same; `off` 5. Which is a uniform: every quality draws with the same programs, and a quality
 * change makes none. Off as well where three's disc is as wide as the far one, zoomed out: there it is as soft, and the
 * two are the same.
 */
import { ShaderChunk, Vector4 } from 'three';

/** Radius of three's disc, in shadow-map texels: the softness of a shadow cast from nearby. */
export const FILTER_TEXELS = 3;
/** Radius (m) of the disc the far casters are looked up on: the sun's own at 2 km. Less leaves some of the feathers. */
export const FAR_RADIUS_M = 9;
/** Casters nearer than this (m, towards the light) stay sharp; those beyond FAR_ALL_M are soft altogether. */
export const FAR_FROM_M = 300;
export const FAR_ALL_M = 1000;
/** Where on its way a far compare looks once more, on the dark side: shares of its offset and of its move. */
const HELD_AT = 0.6;
const HELD_FROM = 0.1;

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
// A far lookup's place on its disc, and how far it is moved towards the light (z).
vec3 shadowFarRay( int i, float phi ) {
  vec2 o = vogelDiskSample( i, 8, phi );
  return vec3( o * uShadowFar.x, - mix( uShadowFar.y, uShadowFar.z, dot( o, o ) ) );
}
// 4 of the far disc's 8 lookups, every other one, spread all round it: from: 0 or 1.
vec4 shadowFarFour( sampler2DShadow shadowMap, vec3 at, float phi, int from ) {
  vec4 lit;
  for ( int i = 0; i < 4; i ++ ) lit[ i ] = texture( shadowMap, at + shadowFarRay( 2 * i + from, phi ) );
  return lit;
}
// The same 4, each held back by a caster on its way.
vec4 shadowFarHeld( sampler2DShadow shadowMap, vec3 at, float phi, int from, vec4 lit ) {
  for ( int i = 0; i < 4; i ++ ) {
    if ( lit[ i ] <= 0.0 ) continue;
    vec3 ray = shadowFarRay( 2 * i + from, phi );
    lit[ i ] *= texture( shadowMap, at + ray * vec3( vec2( ${HELD_AT} ), ${HELD_FROM} ) );
  }
  return lit;
}
float shadowLit( sampler2DShadow shadowMap, vec3 at, vec2 radius, float phi ) {
  const vec4 EIGHTH = vec4( 0.125 );
  vec4 a = vec4( 1.0 ), b = a;
  if ( uShadowFar.w > 0.5 ) {
    a = shadowFarFour( shadowMap, at, phi, 1 );
    float four = dot( a, vec4( 0.25 ) );
    b = uShadowFar.w > 1.5 || ( four > 0.0 && four < 1.0 ) ? shadowFarFour( shadowMap, at, phi, 0 ) : a;
  }
  float farLit = dot( a + b, EIGHTH );
  if ( farLit <= 0.0 ) return 0.0;
  vec3 near[ 5 ];
  float lit = 0.0;
  for ( int i = 0; i < 5; i ++ ) {
    near[ i ] = at + vec3( vogelDiskSample( i, 5, phi ) * radius, 0.0 );
    lit += texture( shadowMap, near[ i ] );
  }
  if ( farLit >= 1.0 || lit >= 5.0 ) return farLit * lit * 0.2;
  float beyond = 0.0;
  for ( int i = 0; i < 5; i ++ ) beyond += texture( shadowMap, vec3( near[ i ].xy, near[ i ].z - uShadowFar.z ) );
  // Nothing far over the point itself: what holds the light back is nearby.
  if ( beyond >= 5.0 ) return farLit * lit * 0.2;
  farLit = dot( shadowFarHeld( shadowMap, at, phi, 1, a ) + shadowFarHeld( shadowMap, at, phi, 0, b ), EIGHTH );
  return farLit * ( 1.0 - ( beyond - lit ) * 0.2 );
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
